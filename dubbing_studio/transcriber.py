#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/transcriber.py
=============================
Audio transcription engine supporting:
  1. Default Studio ASR (`FunASRTranscriber`):
     - Primary Mandarin ASR: FunASR `paraformer-zh` + `fsmn-vad` + `ct-punc` + timestamps
       (prefers `funasr-onnx` with `DmlExecutionProvider` on RX 6550M, CPU fallback)
     - Cantonese (`yue`) routing + default Stage 5 Emotion/Event pass: `SenseVoiceSmall`
     - 2nd-pass Mandarin refiner: `FireRedASR-AED-L` (preserving Paraformer timestamps)
     - Safe tag mapper for OmniVoice (`[laughter]`, `[sigh]`, etc.) vs `direction` metadata
  2. Whisper ASR (`Transcriber`, `-whisper` flag & Hindi/Hinglish):
     - Primary: `tools/whisper_vulkan/whisper-cli.exe` (RX 6550M GPU via Vulkan)
     - Fallback: `faster-whisper` (`device="cpu", compute_type="int8"` when CUDA unavailable)
"""

import gc
import json
import re
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple, Union

from .env_loader import configure_runtime_environment

configure_runtime_environment()

OMNIVOICE_ALLOWED_TAGS = {
    "[laughter]",
    "[sigh]",
    "[confirmation-en]",
    "[question-en]",
    "[question-ah]",
    "[question-oh]",
    "[question-ei]",
    "[question-yi]",
    "[surprise-ah]",
    "[surprise-oh]",
    "[surprise-wa]",
    "[surprise-yo]",
    "[dissatisfaction-hnn]",
}

SENSEVOICE_EMOTION_TO_DIRECTION = {
    "HAPPY": "cheerful",
    "SAD": "sad",
    "ANGRY": "angry",
    "NEUTRAL": "",
    "FEARFUL": "tense",
    "DISGUSTED": "disgusted",
    "SURPRISED": "surprised",
}

SENSEVOICE_EVENT_TO_OMNIVOICE_TAG = {
    "LAUGHTER": "[laughter]",
    "SIGH": "[sigh]",
}


def map_sensevoice_tags(raw_text: str) -> Dict[str, Any]:
    """
    Parse SenseVoice special tokens (e.g. `<|zh|><|HAPPY|><|Laughter|>...`)
    into clean text, `direction` metadata, `omnivoice_tags`, and `audio_events`.
    """
    tokens = re.findall(r"<\|([^|>]+)\|>", str(raw_text or ""))
    clean = re.sub(r"<\|[^|>]+?\|>", "", str(raw_text or "")).strip()

    language = ""
    emotion = "NEUTRAL"
    direction = ""
    omnivoice_tags: List[str] = []
    audio_events: List[str] = []

    for tok in tokens:
        up = tok.strip().upper()
        low = tok.strip().lower()
        if low in ("zh", "yue", "en", "ja", "ko", "nospeech", "auto"):
            if low not in ("nospeech", "auto"):
                language = low
        elif up in SENSEVOICE_EMOTION_TO_DIRECTION:
            emotion = up
            direction = SENSEVOICE_EMOTION_TO_DIRECTION[up]
        elif up in SENSEVOICE_EVENT_TO_OMNIVOICE_TAG:
            tag = SENSEVOICE_EVENT_TO_OMNIVOICE_TAG[up]
            if tag not in omnivoice_tags:
                omnivoice_tags.append(tag)
            audio_events.append(up)
        elif up in ("APPLAUSE", "MUSIC", "CRYING", "SNEEZE", "COUGH", "BGM"):
            audio_events.append(up)

    return {
        "text": clean,
        "language": language,
        "emotion": emotion,
        "direction": direction,
        "omnivoice_tags": omnivoice_tags,
        "audio_events": audio_events,
    }


def sanitize_omnivoice_text(text: str) -> str:
    """
    Strip unsupported bracketed emotion tags (like `[excited]`, `[sad]`, `[angry]`)
    that OmniVoice would otherwise speak aloud as words, preserving only
    OmniVoice's supported non-verbal tag set (`[laughter]`, `[sigh]`, etc.).
    """
    if not text:
        return ""

    def _keep_or_drop(match: re.Match) -> str:
        tok = match.group(0).strip().lower()
        return match.group(0) if tok in OMNIVOICE_ALLOWED_TAGS else ""

    cleaned = re.sub(r"\[[^\[\]]+\]", _keep_or_drop, str(text))
    return re.sub(r"\s{2,}", " ", cleaned).strip()


def _split_words_to_blocks(
    words_iter: Iterable[Tuple[float, float, str]],
    fallback_segments: Optional[List[Tuple[float, float, str]]] = None,
) -> List[Tuple[float, float, str]]:
    """Split word/token timestamps into granular clause-level SRT blocks."""
    sentence_punct = {"。", "！", "？", "!", "?"}
    clause_punct = {"，", "、", ",", "；", ";"}
    split_blocks: List[Tuple[float, float, str]] = []
    current_words: List[str] = []
    current_start: Optional[float] = None
    last_end: float = 0.0

    for w_start, w_end, w_text in words_iter:
        if current_start is None:
            current_start = w_start
        current_words.append(w_text)
        last_end = w_end
        dur = w_end - current_start
        has_sent = any(p in w_text for p in sentence_punct)
        has_clause = any(p in w_text for p in clause_punct)

        if (has_sent and dur >= 1.6) or (has_clause and dur >= 2.8) or dur >= 3.8:
            text_chunk = "".join(current_words).strip()
            if text_chunk:
                split_blocks.append((current_start, w_end, text_chunk))
            current_words = []
            current_start = None

    if current_words and current_start is not None:
        text_chunk = "".join(current_words).strip()
        if text_chunk:
            split_blocks.append((current_start, last_end, text_chunk))

    if not split_blocks and fallback_segments:
        for st, en, txt in fallback_segments:
            if txt.strip():
                split_blocks.append((st, en, txt.strip()))
    return split_blocks


def _find_vulkan_whisper() -> Optional[Tuple[Path, Path, int]]:
    """Return (whisper_cli_exe, ggml_model_bin, vulkan_dev_id) if local Vulkan Whisper is ready."""
    root = Path(__file__).resolve().parent.parent
    cli = root / "tools" / "whisper_vulkan" / "whisper-cli.exe"
    models_dir = root / "tools" / "whisper_vulkan" / "models"
    if not cli.exists() or not models_dir.exists():
        return None
    bins = sorted(models_dir.glob("ggml-*.bin"), key=lambda p: ("turbo" not in p.name.lower(), p.name))
    if not bins:
        return None
    dev_id = 0
    try:
        probe = subprocess.run([str(cli), "-h"], capture_output=True, text=True, timeout=5)
        out = (probe.stdout or "") + "\n" + (probe.stderr or "")
        for m in re.finditer(r"ggml_vulkan:\s*(\d+)\s*=.*?\|\s*uma:\s*(\d+)", out):
            if m.group(2) == "0":
                dev_id = int(m.group(1))
                break
    except Exception:
        pass
    return cli, bins[0], dev_id


def format_timestamp(seconds: float) -> str:
    """Format total seconds to standard SRT timestamp format (HH:MM:SS,mmm)."""
    hrs = int(seconds // 3600)
    mins = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    millis = int(round((seconds - int(seconds)) * 1000))
    if millis >= 1000:
        secs += 1
        millis -= 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{millis:03d}"


def _resolve_audio_target(v_path: Path) -> str:
    """Ensure input has an audio stream, falling back to stems/input if video is muted."""
    audio_target = str(v_path)
    try:
        probe_p = subprocess.run(
            ["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=codec_type", "-of", "json", str(v_path)],
            capture_output=True, text=True, check=True,
        )
        has_audio = bool(json.loads(probe_p.stdout).get("streams"))
    except Exception:
        has_audio = False

    if not has_audio:
        print(f"[Transcriber] Input '{v_path.name}' has no audio track. Checking candidate audio stems/sources...")
        candidates = [
            v_path.parent.parent / "audio_stems" / f"stems_{v_path.stem.replace('_clean', '')}" / "speech.wav",
            v_path.parent.parent / "audio_stems" / f"stems_{v_path.stem.replace('_clean', '')}" / "no_vocals.wav",
            v_path.parent.parent.parent / "input" / f"{v_path.stem.replace('_clean', '')}.mp4",
            Path("input") / f"{v_path.stem.replace('_clean', '')}.mp4",
        ]
        input_dir = Path("input")
        if input_dir.exists():
            for p in input_dir.glob("*.mp4"):
                if any(part in p.name for part in v_path.stem.split(" - ")):
                    candidates.append(p)

        for cand in candidates:
            if cand.exists() and cand.stat().st_size > 10000:
                print(f"[Transcriber] Found source audio track from: {cand.name}")
                audio_target = str(cand)
                break
    return audio_target


def _extract_16k_mono_wav(audio_target: str, wav_path: Path) -> Path:
    subprocess.run(
        [
            "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
            "-i", audio_target, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav_path),
        ],
        check=True,
    )
    return wav_path


def _write_srt_and_words(
    out_srt: Path,
    split_blocks: List[Tuple[float, float, str]],
    words_list: List[Tuple[float, float, str]],
    fallback_segs: List[Tuple[float, float, str]],
    detected_language: str,
    segment_meta: Optional[List[Dict[str, Any]]] = None,
) -> Path:
    srt_lines = []
    for i, (st, en, txt) in enumerate(split_blocks, 1):
        srt_lines.append(f"{i}\n{format_timestamp(st)} --> {format_timestamp(en)}\n{txt}\n")

    out_srt.parent.mkdir(parents=True, exist_ok=True)
    out_srt.write_text("\n".join(srt_lines), encoding="utf-8")
    words_json_path = out_srt.with_name(f"{out_srt.stem}_words.json")
    try:
        words_payload: Dict[str, Any] = {
            "language": detected_language,
            "words": [{"start": round(float(s), 3), "end": round(float(e), 3), "word": w} for s, e, w in words_list],
            "segments": [{"start": round(float(s), 3), "end": round(float(e), 3), "text": t} for s, e, t in fallback_segs],
        }
        if segment_meta:
            words_payload["segment_meta"] = segment_meta
        words_json_path.write_text(json.dumps(words_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:
        pass
    return out_srt


class Transcriber:
    """Whisper transcription engine (`tools/whisper_vulkan` primary, CPU `faster-whisper int8` fallback)."""

    def __init__(self, model_size: str = "large-v3-turbo", device: str = "cuda"):
        self.model_size = model_size
        self.device = device
        self._model = None

    def _load_model(self):
        if self._model is not None:
            return self._model

        from faster_whisper import WhisperModel

        cuda_ok = False
        try:
            import torch
            cuda_ok = bool(torch.cuda.is_available())
        except Exception:
            cuda_ok = False

        if self.device == "cuda" and cuda_ok:
            for compute_type in ["int8_float16", "float16"]:
                try:
                    print(f"[Transcriber] Initializing Faster-Whisper {self.model_size} on NVIDIA GPU ({compute_type})...")
                    self._model = WhisperModel(self.model_size, device="cuda", compute_type=compute_type)
                    print(f"[Transcriber] Successfully loaded on CUDA ({compute_type})!")
                    return self._model
                except Exception as e:
                    print(f"[Transcriber] CUDA {compute_type} initialization warning: {e}")

        print("[Transcriber] Using Faster-Whisper CPU execution (int8, 8 threads)...")
        self._model = WhisperModel(self.model_size, device="cpu", compute_type="int8", cpu_threads=8)
        print("[Transcriber] Successfully loaded on CPU!")
        return self._model

    def transcribe(
        self,
        video_path: Union[str, Path],
        output_srt: Optional[Union[str, Path]] = None,
        beam_size: int = 1,
        force: bool = False,
    ) -> Path:
        v_path = Path(video_path)
        if not v_path.exists():
            raise FileNotFoundError(f"Video file not found: {v_path}")

        out_srt = Path(output_srt) if output_srt else v_path.parent / f"{v_path.stem}.srt"
        if not force and out_srt.exists() and out_srt.stat().st_size > 100:
            print(f"[Transcriber] Existing transcript found: {out_srt.name}. Skipping transcription.")
            return out_srt

        print("\n==========================================")
        print("[Transcriber] Transcribing Video Audio to SRT (Whisper)")
        print(f"Video: {v_path.name}")
        print(f"Model: {self.model_size}")
        print("==========================================")

        audio_target = _resolve_audio_target(v_path)
        start_t = time.time()
        split_blocks: List[Tuple[float, float, str]] = []

        cuda_ok = False
        try:
            import torch
            cuda_ok = bool(torch.cuda.is_available())
        except Exception:
            cuda_ok = False

        detected_language = "auto"
        words_list: List[Tuple[float, float, str]] = []
        fallback_segs: List[Tuple[float, float, str]] = []

        vulkan_cfg = _find_vulkan_whisper() if (self.device != "cpu" and not cuda_ok) else None
        if vulkan_cfg is not None:
            cli_exe, model_bin, dev_id = vulkan_cfg
            try:
                print(f"[Transcriber] Using Vulkan GPU (device {dev_id}, {model_bin.name})...")
                with tempfile.TemporaryDirectory(prefix="wvk_") as tmpd:
                    tmp_dir = Path(tmpd)
                    wav_path = _extract_16k_mono_wav(audio_target, tmp_dir / "audio_16k.wav")
                    out_prefix = tmp_dir / "transcript"
                    subprocess.run(
                        [
                            str(cli_exe),
                            "-dev", str(dev_id),
                            "-m", str(model_bin),
                            "-l", "auto",
                            "-bs", str(max(1, beam_size)),
                            "-ojf",
                            "-of", str(out_prefix),
                            "-f", str(wav_path),
                        ],
                        capture_output=True,
                        text=True,
                        check=True,
                    )
                    jdata = json.loads((tmp_dir / "transcript.json").read_text(encoding="utf-8"))
                    detected_language = (jdata.get("result") or {}).get("language", "auto")
                    print(f"[Transcriber] Vulkan detected source language: {detected_language}")
                    words_list = []
                    fallback_segs = []
                    for seg in jdata.get("transcription", []):
                        seg_off = seg.get("offsets") or {}
                        s_st = float(seg_off.get("from", 0)) / 1000.0
                        s_en = float(seg_off.get("to", 0)) / 1000.0
                        s_txt = str(seg.get("text", "")).strip()
                        if s_txt:
                            fallback_segs.append((s_st, s_en, s_txt))
                        for tok in seg.get("tokens", []):
                            t_txt = str(tok.get("text", ""))
                            if not t_txt or (t_txt.startswith("[_") and t_txt.endswith("]")):
                                continue
                            t_off = tok.get("offsets") or {}
                            t_st = float(t_off.get("from", seg_off.get("from", 0))) / 1000.0
                            t_en = float(t_off.get("to", seg_off.get("to", 0))) / 1000.0
                            words_list.append((t_st, t_en, t_txt))
                    split_blocks = _split_words_to_blocks(words_list, fallback_segs)
            except Exception as e:
                print(f"[Transcriber] Vulkan GPU fallback to Faster-Whisper ({e})...")
                split_blocks = []

        if not split_blocks:
            model = self._load_model()
            segments, info = model.transcribe(
                audio_target,
                beam_size=beam_size,
                word_timestamps=True,
                vad_filter=True,
                vad_parameters=dict(min_silence_duration_ms=250),
            )
            detected_language = str(getattr(info, "language", "auto") or "auto")
            print(f"[Transcriber] Detected source language: {detected_language} (Probability: {info.language_probability:.2f})")
            words_list = []
            fallback_segs = []
            for s in segments:
                if s.text.strip():
                    fallback_segs.append((s.start, s.end, s.text.strip()))
                for w in (getattr(s, "words", None) or []):
                    words_list.append((w.start, w.end, w.word))
            split_blocks = _split_words_to_blocks(words_list, fallback_segs)

        _write_srt_and_words(out_srt, split_blocks, words_list, fallback_segs, detected_language)
        print(f"[Transcriber] Transcription complete in {time.time() - start_t:.1f}s ({len(split_blocks)} blocks) -> {out_srt.name}")
        return out_srt


class FunASRTranscriber:
    """
    Default Studio ASR engine:
      - Stage 2: FunASR `Paraformer-zh` + `fsmn-vad` + `ct-punc` + timestamps
        (prefers `funasr-onnx` with `DmlExecutionProvider` -> CPU `funasr.AutoModel`).
        Routes Cantonese (`yue`) to `SenseVoiceSmall`.
      - Stage 3: `FireRedASR-AED-L` 2nd-pass Mandarin text refiner (preserving Paraformer timestamps).
      - Stage 5 (Default): `SenseVoiceSmall` emotion & audio-event pass mapped safely to
        `direction` metadata + OmniVoice-safe tags (`[laughter]`, `[sigh]`).
      - Graceful fallback to `Transcriber` (`tools/whisper_vulkan`) for non-CJK or missing packages.
    """

    def __init__(self, prefer_gpu_dml: bool = True, hotwords: str = ""):
        self.prefer_gpu_dml = prefer_gpu_dml
        self.hotwords = hotwords
        self._whisper_fallback = Transcriber(device="cuda")

    def _has_dml_provider(self) -> bool:
        if not self.prefer_gpu_dml:
            return False
        try:
            import onnxruntime as ort
            return "DmlExecutionProvider" in ort.get_available_providers()
        except Exception:
            return False

    def _detect_language_quick(self, wav_16k: Path) -> str:
        """Quickly check if clip is Cantonese (`yue`), Mandarin (`zh`), or non-CJK."""
        try:
            from funasr import AutoModel
            sv = AutoModel(model="iic/SenseVoiceSmall", device="cpu", disable_update=True)
            res = sv.generate(input=str(wav_16k), language="auto", use_itn=True)
            del sv
            gc.collect()
            if res and isinstance(res, list):
                info = map_sensevoice_tags(res[0].get("text", ""))
                if info["language"]:
                    return info["language"]
        except Exception:
            pass
        return "zh"

    def _run_paraformer_pipeline(self, wav_16k: Path) -> Tuple[List[Tuple[float, float, str]], List[Tuple[float, float, str]]]:
        """Run Paraformer-zh + fsmn-vad + ct-punc + timestamp prediction, returning (words_list, fallback_segs)."""
        words_list: List[Tuple[float, float, str]] = []
        fallback_segs: List[Tuple[float, float, str]] = []

        # Attempt 1: funasr-onnx with DirectML (RX 6550M GPU) if available
        if self._has_dml_provider():
            try:
                from funasr_onnx import Paraformer, Fsmn_vad, CT_Punctuation

                print("[FunASR] Running Paraformer-zh + FSMN-VAD + CT-Punc on GPU (DirectML)...")
                vad_model = Fsmn_vad("damo/speech_fsmn_vad_zh-cn-16k-common-pytorch", device_id=0)
                asr_model = Paraformer("damo/speech_paraformer-large-vad-punc_asr_nat-zh-cn-16k-common-vocab8404-pytorch", device_id=0)
                punc_model = CT_Punctuation("damo/punc_ct-transformer_cn-en-common-vocab471067-large-onnx", device_id=0)

                import soundfile as sf
                audio, sr = sf.read(str(wav_16k), dtype="float32")
                vad_res = vad_model(audio)
                segments_ms = vad_res[0] if vad_res else [[0, int(len(audio) / float(sr) * 1000)]]
                for st_ms, en_ms in segments_ms:
                    s0 = max(0, int(st_ms * sr / 1000.0))
                    s1 = min(len(audio), int(en_ms * sr / 1000.0))
                    if s1 <= s0:
                        continue
                    out = asr_model(audio[s0:s1])
                    raw_txt = str(out[0].get("preds", [""])[0] if isinstance(out[0], dict) else out[0]).strip()
                    if not raw_txt:
                        continue
                    try:
                        punc_out = punc_model(raw_txt)
                        raw_txt = str(punc_out[0] if isinstance(punc_out, list) else raw_txt).strip()
                    except Exception:
                        pass
                    st_s, en_s = st_ms / 1000.0, en_ms / 1000.0
                    fallback_segs.append((st_s, en_s, raw_txt))
                    chars = list(raw_txt)
                    step = (en_s - st_s) / max(1, len(chars))
                    for ci, ch in enumerate(chars):
                        words_list.append((st_s + ci * step, st_s + (ci + 1) * step, ch))

                del vad_model, asr_model, punc_model
                gc.collect()
                if fallback_segs:
                    return words_list, fallback_segs
            except Exception as exc:
                print(f"[FunASR] funasr-onnx DirectML fallback to PyTorch FunASR ({exc})...")

        # Attempt 2: PyTorch FunASR AutoModel (full VAD + Paraformer-zh + Punc + Timestamps)
        from funasr import AutoModel

        print("[FunASR] Running Paraformer-zh + fsmn-vad + ct-punc + timestamps...")
        model = AutoModel(
            model="paraformer-zh",
            vad_model="fsmn-vad",
            punc_model="ct-punc",
            device="cpu",
            ncpu=6,
            disable_update=True,
        )
        gen_kwargs: Dict[str, Any] = {"input": str(wav_16k), "batch_size_s": 300}
        if self.hotwords:
            gen_kwargs["hotword"] = self.hotwords
        res = model.generate(**gen_kwargs)
        del model
        gc.collect()

        for item in res or []:
            text = str(item.get("text", "")).strip()
            ts_list = item.get("timestamp") or []
            if not text:
                continue
            if ts_list and len(ts_list) > 0:
                chars = [c for c in text if not c.isspace()]
                n = min(len(chars), len(ts_list))
                for ci in range(n):
                    t0, t1 = float(ts_list[ci][0]) / 1000.0, float(ts_list[ci][1]) / 1000.0
                    words_list.append((t0, max(t0 + 0.02, t1), chars[ci]))
                st_s = float(ts_list[0][0]) / 1000.0
                en_s = float(ts_list[-1][1]) / 1000.0
                fallback_segs.append((st_s, en_s, text))
            else:
                fallback_segs.append((0.0, 0.0, text))

        return words_list, fallback_segs

    def _run_firered_refiner(
        self,
        wav_16k: Path,
        split_blocks: List[Tuple[float, float, str]],
    ) -> List[Tuple[float, float, str]]:
        """
        Stage 3: 2nd-pass Mandarin text refiner using `FireRedASR-AED-L`
        (prefers `torch-directml` GPU when available, CPU fallback), preserving Paraformer timestamps.
        """
        if not split_blocks:
            return split_blocks
        try:
            from fireredasr.models.fireredasr import FireRedAsr
        except ImportError:
            return split_blocks

        fr_cache = Path.home() / ".cache" / "modelscope" / "hub" / "models" / "pengzhendong" / "FireRedASR-AED-L"
        if not fr_cache.exists() and os.environ.get("FIREREDASR_AUTO_DOWNLOAD", "0") != "1":
            print("[FireRedASR-AED-L] Not cached locally; skipping 2nd-pass refinement (set FIREREDASR_AUTO_DOWNLOAD=1 to fetch).")
            return split_blocks

        device_target = "cpu"
        try:
            import torch_directml  # type: ignore
            device_target = torch_directml.device()
        except Exception:
            fr_cache = Path.home() / ".cache" / "modelscope" / "hub" / "models" / "pengzhendong" / "FireRedASR-AED-L"
        if not fr_cache.exists() and os.environ.get("FIREREDASR_AUTO_DOWNLOAD", "0") != "1":
            print("[FireRedASR-AED-L] Not cached locally; skipping 2nd-pass refinement (set FIREREDASR_AUTO_DOWNLOAD=1 to fetch).")
            return split_blocks

        device_target = "cpu"

        model = None
        try:
            print(f"[FireRedASR-AED-L] Running 2nd-pass Mandarin refinement ({device_target})...")
            model = FireRedAsr.from_pretrained("aed")
            import soundfile as sf
            audio, sr = sf.read(str(wav_16k), dtype="float32")
            refined: List[Tuple[float, float, str]] = []
            with tempfile.TemporaryDirectory(prefix="fr_asr_") as tmpd:
                for idx, (st, en, old_txt) in enumerate(split_blocks):
                    s0 = max(0, int(st * sr))
                    s1 = min(len(audio), int(en * sr))
                    if s1 - s0 < int(0.4 * sr):
                        refined.append((st, en, old_txt))
                        continue
                    seg_wav = Path(tmpd) / f"seg_{idx:04d}.wav"
                    sf.write(str(seg_wav), audio[s0:s1], sr)
                    try:
                        out = model.transcribe([f"seg_{idx}"], [str(seg_wav)], {"use_gpu": 0, "beam_size": 3})
                        new_txt = str(out[0].get("text", "") if out else "").strip()
                        refined.append((st, en, new_txt or old_txt))
                    except Exception:
                        refined.append((st, en, old_txt))
            return refined
        except Exception as exc:
            print(f"[FireRedASR-AED-L] Skipping 2nd-pass refinement ({exc}).")
            return split_blocks
        finally:
            if model is not None:
                del model
            gc.collect()

    def _run_qwen3_forced_aligner(
        self,
        wav_16k: Path,
        split_blocks: List[Tuple[float, float, str]],
        language: str = "zh",
    ) -> Tuple[List[Tuple[float, float, str]], List[Tuple[float, float, str]]]:
        """
        Refine word/character and block timestamps using `Qwen/Qwen3-ForcedAligner-0.6B`
        (via `qwen-asr`), preserving existing Paraformer timestamps if unavailable.
        """
        if not split_blocks:
            return split_blocks, []
        try:
            import sys
            import types
            import transformers.utils.generic as _t_gen
            from transformers import AutoConfig, AutoModel, AutoProcessor

            if not getattr(_t_gen, "_qwen3_compat_patched", False):
                _orig_cmi = _t_gen.check_model_inputs
                _t_gen.check_model_inputs = (
                    lambda func=None, *a, **kw: _orig_cmi(func) if callable(func) else (lambda f: _orig_cmi(f))
                )
                for _cls in (AutoConfig, AutoModel, AutoProcessor):
                    _orig_reg = _cls.register
                    _cls.register = lambda k, v, exist_ok=True, _r=_orig_reg: _r(k, v, exist_ok=True)
                _t_gen._qwen3_compat_patched = True
            if "nagisa" not in sys.modules:
                sys.modules["nagisa"] = types.SimpleNamespace(
                    tagging=lambda t: types.SimpleNamespace(words=list(str(t)))
                )
            from qwen_asr.core.transformers_backend import (
                Qwen3ASRConfig,
                Qwen3ASRForConditionalGeneration,
                Qwen3ASRProcessor,
            )
            from qwen_asr.inference.qwen3_forced_aligner import (
                Qwen3ForceAlignProcessor,
                Qwen3ForcedAligner,
            )
            import torch
        except ImportError:
            return split_blocks, []

        lang_map = {
            "zh": "Chinese",
            "cn": "Chinese",
            "yue": "Cantonese",
            "en": "English",
            "ja": "Japanese",
            "ko": "Korean",
        }
        qwen_lang = lang_map.get((language or "zh").lower(), "Chinese")

        aligner = None
        try:
            import soundfile as sf
            audio, sr = sf.read(str(wav_16k), dtype="float32")
            dev_map = "cuda:0" if torch.cuda.is_available() else "cpu"
            dtype = torch.float16 if torch.cuda.is_available() else torch.float32
            print(f"[Qwen3-ForcedAligner-0.6B] Aligning {len(split_blocks)} block(s) ({qwen_lang}, {dev_map})...")
            if not getattr(Qwen3ASRConfig, "_gtc_patched", False):
                _orig_gtc = Qwen3ASRConfig.get_text_config
                Qwen3ASRConfig.get_text_config = (
                    lambda self, *a, **kw: _orig_gtc(self, *a, **kw) if hasattr(self, "thinker_config") else self
                )
                Qwen3ASRConfig._gtc_patched = True
            q_cfg = Qwen3ASRConfig.from_pretrained("Qwen/Qwen3-ForcedAligner-0.6B")
            q_model = Qwen3ASRForConditionalGeneration.from_pretrained(
                "Qwen/Qwen3-ForcedAligner-0.6B",
                config=q_cfg,
                torch_dtype=dtype,
                device_map=dev_map,
            )
            q_proc = Qwen3ASRProcessor.from_pretrained("Qwen/Qwen3-ForcedAligner-0.6B", fix_mistral_regex=True)
            aligner = Qwen3ForcedAligner(
                model=q_model,
                processor=q_proc,
                aligner_processor=Qwen3ForceAlignProcessor(),
            )

            refined_blocks: List[Tuple[float, float, str]] = []
            aligned_words: List[Tuple[float, float, str]] = []
            for st, en, txt in split_blocks:
                clean_txt = str(txt or "").strip()
                if not clean_txt:
                    continue
                s0 = max(0, int(max(0.0, st - 0.15) * sr))
                s1 = min(len(audio), int((en + 0.15) * sr))
                if s1 - s0 < int(0.15 * sr):
                    refined_blocks.append((st, en, clean_txt))
                    continue
                offset_s = s0 / float(sr)
                with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tf:
                    tmp_wav = Path(tf.name)
                try:
                    sf.write(str(tmp_wav), audio[s0:s1], sr)
                    res = aligner.align(audio=str(tmp_wav), text=clean_txt, language=qwen_lang)
                except AttributeError:
                    res = aligner.generate(audio=str(tmp_wav), text=clean_txt, language=qwen_lang)
                finally:
                    tmp_wav.unlink(missing_ok=True)

                items = res[0] if (isinstance(res, list) and res and isinstance(res[0], list)) else (res or [])
                blk_words: List[Tuple[float, float, str]] = []
                for w in items:
                    w_txt = str(getattr(w, "text", None) or (w.get("text") if isinstance(w, dict) else "")).strip()
                    w_st = getattr(w, "start_time", None) if not isinstance(w, dict) else w.get("start_time", w.get("start"))
                    w_en = getattr(w, "end_time", None) if not isinstance(w, dict) else w.get("end_time", w.get("end"))
                    if w_txt and w_st is not None and w_en is not None:
                        abs_st = round(offset_s + float(w_st), 3)
                        abs_en = round(max(abs_st + 0.02, offset_s + float(w_en)), 3)
                        blk_words.append((abs_st, abs_en, w_txt))
                if blk_words:
                    aligned_words.extend(blk_words)
                    refined_blocks.append((blk_words[0][0], blk_words[-1][1], clean_txt))
                else:
                    refined_blocks.append((st, en, clean_txt))

            return refined_blocks or split_blocks, aligned_words
        except Exception as exc:
            print(f"[Qwen3-ForcedAligner-0.6B] Skipping forced alignment ({exc}); keeping Paraformer timestamps.")
            return split_blocks, []
        finally:
            if aligner is not None:
                del aligner
            gc.collect()

    def _run_sensevoice_pass(
        self,
        wav_16k: Path,
        split_blocks: List[Tuple[float, float, str]],
        language: str = "zh",
    ) -> List[Dict[str, Any]]:
        """
        Stage 5 (Default): Run `SenseVoiceSmall` to extract emotion/event hints
        and safely map them to `direction` metadata + allowed OmniVoice tags.
        """
        meta: List[Dict[str, Any]] = []
        sv_model = None
        try:
            import soundfile as sf
            audio, sr = sf.read(str(wav_16k), dtype="float32")
        except Exception:
            return meta

        # Try funasr-onnx SenseVoice (DirectML GPU) or PyTorch FunASR SenseVoiceSmall
        use_onnx = False
        if self._has_dml_provider():
            try:
                from funasr_onnx import SenseVoiceSmall
                sv_model = SenseVoiceSmall("iic/SenseVoiceSmall", device_id=0, quantize=True)
                use_onnx = True
                print("[SenseVoice] Running Stage 5 emotion/event pass on GPU (DirectML)...")
            except Exception:
                sv_model = None

        if sv_model is None:
            try:
                from funasr import AutoModel
                sv_model = AutoModel(model="iic/SenseVoiceSmall", device="cpu", disable_update=True)
                print("[SenseVoice] Running Stage 5 emotion/event pass...")
            except Exception as exc:
                print(f"[SenseVoice] Stage 5 skipped ({exc}).")
                return meta

        try:
            with tempfile.TemporaryDirectory(prefix="sv_pass_") as tmpd:
                for idx, (st, en, txt) in enumerate(split_blocks, 1):
                    s0 = max(0, int(st * sr))
                    s1 = min(len(audio), int(en * sr))
                    if s1 - s0 < int(0.25 * sr):
                        meta.append({"index": idx, "emotion": "NEUTRAL", "direction": "", "omnivoice_tags": [], "audio_events": []})
                        continue
                    chunk = audio[s0:s1]
                    if use_onnx:
                        raw_out = sv_model(chunk, language=language, textnorm="withitn")
                        raw_txt = str(raw_out[0] if isinstance(raw_out, list) else raw_out)
                    else:
                        seg_wav = Path(tmpd) / f"sv_{idx:04d}.wav"
                        sf.write(str(seg_wav), chunk, sr)
                        res = sv_model.generate(input=str(seg_wav), language=language, use_itn=True)
                        raw_txt = str(res[0].get("text", "") if res else "")
                    parsed = map_sensevoice_tags(raw_txt)
                    meta.append({
                        "index": idx,
                        "emotion": parsed["emotion"],
                        "direction": parsed["direction"],
                        "omnivoice_tags": parsed["omnivoice_tags"],
                        "audio_events": parsed["audio_events"],
                        "sensevoice_text": parsed["text"],
                    })
        except Exception as exc:
            print(f"[SenseVoice] Stage 5 partial notice ({exc}).")
        finally:
            if sv_model is not None:
                del sv_model
            gc.collect()
        return meta

    def transcribe(
        self,
        video_path: Union[str, Path],
        output_srt: Optional[Union[str, Path]] = None,
        beam_size: int = 1,
        force: bool = False,
        language_hint: str = "auto",
        run_emotion_pass: bool = True,
        run_firered_second_pass: bool = True,
    ) -> Path:
        v_path = Path(video_path)
        if not v_path.exists():
            raise FileNotFoundError(f"Video file not found: {v_path}")

        out_srt = Path(output_srt) if output_srt else v_path.parent / f"{v_path.stem}.srt"
        if not force and out_srt.exists() and out_srt.stat().st_size > 100:
            print(f"[FunASR] Existing transcript found: {out_srt.name}. Skipping transcription.")
            return out_srt

        print("\n==========================================")
        print("[FunASR] Studio ASR Pipeline (Paraformer-zh + FireRedASR + SenseVoice)")
        print(f"Video: {v_path.name}")
        print("==========================================")

        t0 = time.time()
        audio_target = _resolve_audio_target(v_path)

        try:
            with tempfile.TemporaryDirectory(prefix="funasr_") as tmpd:
                wav_16k = _extract_16k_mono_wav(audio_target, Path(tmpd) / "audio_16k.wav")
                detected_lang = language_hint if language_hint != "auto" else self._detect_language_quick(wav_16k)

                if detected_lang not in ("zh", "yue", "cn"):
                    print(f"[FunASR] Detected non-Chinese language '{detected_lang}'; routing to Whisper Vulkan...")
                    return self._whisper_fallback.transcribe(v_path, output_srt=out_srt, beam_size=beam_size, force=force)

                words_list, fallback_segs = self._run_paraformer_pipeline(wav_16k)
                split_blocks = _split_words_to_blocks(words_list, fallback_segs)

                if not split_blocks:
                    raise RuntimeError("FunASR returned zero segments")

                if detected_lang == "yue":
                    print("[FunASR] Cantonese ('yue') detected -> refining text via SenseVoiceSmall...")
                    sv_meta = self._run_sensevoice_pass(wav_16k, split_blocks, language="yue")
                    if len(sv_meta) == len(split_blocks):
                        split_blocks = [
                            (st, en, m.get("sensevoice_text") or txt)
                            for (st, en, txt), m in zip(split_blocks, sv_meta)
                        ]
                else:
                    if run_firered_second_pass:
                        split_blocks = self._run_firered_refiner(wav_16k, split_blocks)
                    sv_meta = self._run_sensevoice_pass(wav_16k, split_blocks, language="zh") if run_emotion_pass else []

                split_blocks, qwen_words = self._run_qwen3_forced_aligner(
                    wav_16k,
                    split_blocks,
                    language=detected_lang,
                )
                if qwen_words:
                    words_list = qwen_words

                _write_srt_and_words(
                    out_srt,
                    split_blocks,
                    words_list,
                    fallback_segs,
                    detected_lang,
                    segment_meta=sv_meta or None,
                )
                print(f"[FunASR] Transcription complete in {time.time() - t0:.1f}s ({len(split_blocks)} blocks) -> {out_srt.name}")
                return out_srt
        except Exception as exc:
            print(f"[FunASR] Falling back to Whisper Vulkan ({exc})...")
            return self._whisper_fallback.transcribe(v_path, output_srt=out_srt, beam_size=beam_size, force=force)
