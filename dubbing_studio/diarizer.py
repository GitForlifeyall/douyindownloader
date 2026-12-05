#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/diarizer.py
==========================
Multi-Speaker Diarization, Acoustic Male/Female Gender Detection, and
TTS Provider Voice Roster Mapping for Dubbing Studio Mode.

Supports:
  1. Primary: pyannote.audio (`pyannote/speaker-diarization-3.1`) on CUDA or CPU.
     (Note: AMD Radeon RX 6550M on Windows has no PyTorch CUDA/ROCm support, so
      pyannote runs safely on CPU using pre-loaded float32 waveform tensors.)
  2. Automatic Offline Fallback: Acoustic speaker clustering (MFCC + Spectral + F0
     embeddings via librosa + scikit-learn AgglomerativeClustering) when HF_TOKEN
     is missing or pyannote weights cannot be fetched.
  3. Acoustic Male/Female Detection (`librosa.yin` F0 + spectral centroid) and
     non-colliding voice assignment across ElevenLabs, Google Gemini, Sarvam,
     OmniVoice, and Kokoro.
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import soundfile as sf

from .env_loader import configure_runtime_environment

configure_runtime_environment()


# Curated Male / Female voice rosters per TTS provider
PROVIDER_VOICE_ROSTERS: Dict[str, Dict[str, List[str]]] = {
    "elevenlabs": {
        "male": ["roger", "brian", "adam", "daniel", "george", "callum", "liam", "bill", "eric", "chris", "charlie"],
        "female": ["sarah", "laura", "jessica", "lily"],
    },
    "google": {
        "male": ["Ludo", "Enzo", "Charon", "Puck", "Fenrir", "Orus"],
        "female": ["Aoede", "Kore", "Leda", "Zephyr"],
    },
    "sarvam": {
        "male": ["shubh", "arvind", "amartya"],
        "female": ["anushka", "manisha", "vidya", "arya"],
    },
    "omnivoice": {
        "male": ["male_deep", "male_energetic", "male_mature"],
        "female": ["female_engaging"],
    },
    "kokoro": {
        "male": ["am_michael", "am_adam", "hm_omega", "hm_psi"],
        "female": ["af_bella", "af_sarah", "hf_alpha", "hf_beta"],
    },
}


def _load_mono_16k(audio_path: Path) -> Tuple[np.ndarray, int]:
    """Load audio file as 1D float32 mono array at 16 kHz."""
    import librosa

    data, sr = sf.read(str(audio_path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1).astype(np.float32)
    if sr != 16000:
        mono = librosa.resample(mono, orig_sr=sr, target_sr=16000).astype(np.float32)
        sr = 16000
    return mono, sr


def _get_hf_token() -> Optional[str]:
    for env_key in ("HF_TOKEN", "HUGGINGFACE_HUB_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        val = (os.getenv(env_key) or "").strip()
        if val:
            return val
    return None


def _run_pyannote_diarization(
    audio_16k: np.ndarray,
    sr: int,
    num_speakers: Optional[int] = None,
) -> Optional[List[Tuple[float, float, str]]]:
    """
    Run pyannote.audio speaker diarization using an in-memory waveform tensor.
    Uses CUDA when available; otherwise runs cleanly on CPU (e.g., AMD Windows systems).
    """
    hf_token = _get_hf_token()
    try:
        import torch
        from pyannote.audio import Pipeline
    except ImportError:
        return None

    model_candidates = [
        "pyannote/speaker-diarization-3.1",
        "pyannote/speaker-diarization-community-1",
    ]

    pipeline = None
    last_err = None
    if not hf_token:
        # Try local HuggingFace cache only so we don't stall on gated 401 HTTP requests
        for model_id in model_candidates:
            try:
                pipeline = Pipeline.from_pretrained(model_id, local_files_only=True)
                if pipeline is not None:
                    print(f"[Diarizer] Loaded cached pyannote pipeline: {model_id}")
                    break
            except Exception:
                pipeline = None
        if pipeline is None:
            print("[Diarizer] HF_TOKEN not set and no cached pyannote weights found; checking sherpa-onnx neural diarizer...")
            return None
    else:
        for model_id in model_candidates:
            try:
                try:
                    pipeline = Pipeline.from_pretrained(model_id, token=hf_token)
                except TypeError:
                    pipeline = Pipeline.from_pretrained(model_id, use_auth_token=hf_token)
                if pipeline is not None:
                    print(f"[Diarizer] Loaded pyannote pipeline: {model_id}")
                    break
            except Exception as exc:
                last_err = exc
                pipeline = None

    if pipeline is None:
        if last_err:
            print(f"[Diarizer] Pyannote model unavailable ({str(last_err)[:140]}); using acoustic clustering fallback.")
        return None

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    if device.type == "cpu":
        print("[Diarizer] Running pyannote.audio on CPU (AMD GPU does not support PyTorch CUDA).")
    else:
        print(f"[Diarizer] Running pyannote.audio on GPU ({torch.cuda.get_device_name(0)}).")

    try:
        pipeline.to(device)
    except Exception:
        pass

    waveform = torch.from_numpy(audio_16k).unsqueeze(0).float()
    audio_input = {"waveform": waveform, "sample_rate": sr}

    diarize_kwargs: Dict[str, Any] = {}
    if num_speakers and num_speakers > 0:
        diarize_kwargs["num_speakers"] = int(num_speakers)
    else:
        diarize_kwargs["min_speakers"] = 1
        diarize_kwargs["max_speakers"] = 8

    t0 = time.perf_counter()
    output = pipeline(audio_input, **diarize_kwargs)
    elapsed = time.perf_counter() - t0
    print(f"[Diarizer] Pyannote finished in {elapsed:.1f}s.")

    # Normalize pyannote 3.x Annotation vs 4.x DiarizeOutput
    annotation = getattr(output, "speaker_diarization", output)
    turns: List[Tuple[float, float, str]] = []
    if hasattr(annotation, "itertracks"):
        for turn, _, speaker in annotation.itertracks(yield_label=True):
            if float(turn.end) - float(turn.start) >= 0.08:
                turns.append((float(turn.start), float(turn.end), str(speaker)))
    return turns or None


def _run_sherpa_onnx_diarization(
    audio_16k: np.ndarray,
    sr: int,
    num_speakers: Optional[int] = None,
) -> Optional[List[Tuple[float, float, str]]]:
    """
    Open-access neural diarization via sherpa-onnx:
      Pyannote Segmentation 3.0 ONNX + 3D-Speaker ERes2Net ONNX.
    Requires no HuggingFace gated token and runs fast on Windows CPU.
    """
    try:
        import sherpa_onnx
    except ImportError:
        return None

    root = Path(__file__).resolve().parent.parent
    onnx_dir = root / "tools" / "diarizer_onnx"
    seg_cands = [
        onnx_dir / "sherpa-onnx-pyannote-segmentation-3-0" / "model.onnx",
        onnx_dir / "sherpa-onnx-pyannote-segmentation-3-0" / "model.int8.onnx",
    ]
    seg_model = next((p for p in seg_cands if p.exists()), None)
    emb_cands = [
        onnx_dir / "3dspeaker_eres2net_zh.onnx",
        *sorted(onnx_dir.glob("*.onnx")),
    ]
    emb_model = next((p for p in emb_cands if p.exists()), None)
    if not seg_model or not emb_model:
        return None

    try:
        cfg = sherpa_onnx.OfflineSpeakerDiarizationConfig(
            segmentation=sherpa_onnx.OfflineSpeakerSegmentationModelConfig(
                pyannote=sherpa_onnx.OfflineSpeakerSegmentationPyannoteModelConfig(
                    model=str(seg_model)
                )
            ),
            embedding=sherpa_onnx.SpeakerEmbeddingExtractorConfig(
                model=str(emb_model)
            ),
            clustering=sherpa_onnx.FastClusteringConfig(
                num_clusters=int(num_speakers) if (num_speakers and num_speakers > 0) else 0,
                threshold=0.90,
            ),
            min_duration_on=0.25,
            min_duration_off=0.35,
        )
        if not cfg.validate():
            return None
        diar = sherpa_onnx.OfflineSpeakerDiarization(cfg)
        t0 = time.perf_counter()
        segs = diar.process(audio_16k).sort_by_start_time()
        print(f"[Diarizer] Sherpa-ONNX (Pyannote 3.0 + 3D-Speaker) finished in {time.perf_counter() - t0:.1f}s.")
        turns = [
            (float(s.start), float(s.end), f"SPEAKER_{int(s.speaker):02d}")
            for s in segs
            if float(s.end) - float(s.start) >= 0.08
        ]
        return turns or None
    except Exception as exc:
        print(f"[Diarizer] Sherpa-ONNX fallback notice ({str(exc)[:120]}); using acoustic clustering.")
        return None


def _run_acoustic_clustering_fallback(
    audio_16k: np.ndarray,
    sr: int,
    blocks: List[Dict[str, Any]],
    num_speakers: Optional[int] = None,
) -> List[Tuple[float, float, str]]:
    """
    Offline fallback diarizer when pyannote.audio or HF_TOKEN is unavailable.
    Extracts MFCC + spectral + pitch embeddings per SRT block and clusters speakers.
    """
    import librosa
    from sklearn.cluster import AgglomerativeClustering
    from sklearn.metrics import silhouette_score

    feats: List[Optional[np.ndarray]] = []
    for b in blocks:
        i0 = max(0, int(b["start"] * sr))
        i1 = min(len(audio_16k), int(b["end"] * sr))
        seg = audio_16k[i0:i1]
        if len(seg) < int(0.20 * sr) or float(np.sqrt(np.mean(seg ** 2) + 1e-12)) < 1e-4:
            feats.append(None)
            continue
        try:
            mfcc = librosa.feature.mfcc(y=seg, sr=sr, n_mfcc=20, n_fft=512, hop_length=160)
            cent = float(np.mean(librosa.feature.spectral_centroid(y=seg, sr=sr))) / 1000.0
            bw = float(np.mean(librosa.feature.spectral_bandwidth(y=seg, sr=sr))) / 1000.0
            f0 = librosa.yin(seg, fmin=65.0, fmax=320.0, sr=sr)
            voiced = f0[(f0 >= 70.0) & (f0 <= 310.0)]
            med_f0 = float(np.median(voiced)) / 100.0 if len(voiced) > 2 else 1.5
            vec = np.concatenate([np.mean(mfcc, axis=1), np.std(mfcc, axis=1) * 0.5, [cent, bw, med_f0 * 3.0]])
            norm = max(float(np.linalg.norm(vec)), 1e-6)
            feats.append((vec / norm).astype(np.float32))
        except Exception:
            feats.append(None)

    valid_indices = [idx for idx, v in enumerate(feats) if v is not None]
    if len(valid_indices) < 2:
        return [(float(b["start"]), float(b["end"]), "SPEAKER_00") for b in blocks]

    mat = np.stack([feats[idx] for idx in valid_indices], axis=0)
    if num_speakers and num_speakers >= 1:
        k = min(int(num_speakers), len(valid_indices))
        labels = (
            np.zeros(len(valid_indices), dtype=int)
            if k == 1
            else AgglomerativeClustering(n_clusters=k, metric="cosine", linkage="average").fit_predict(mat)
        )
    else:
        best_k = 1
        best_score = 0.22  # minimum silhouette threshold to split into multiple speakers
        best_labels = np.zeros(len(valid_indices), dtype=int)
        max_k = min(6, len(valid_indices) - 1)
        for cand_k in range(2, max_k + 1):
            cand_labels = AgglomerativeClustering(n_clusters=cand_k, metric="cosine", linkage="average").fit_predict(mat)
            if len(set(cand_labels)) < 2:
                continue
            score = float(silhouette_score(mat, cand_labels, metric="cosine"))
            if score > best_score:
                best_score = score
                best_k = cand_k
                best_labels = cand_labels
        labels = best_labels
        print(f"[Diarizer] Acoustic fallback detected {best_k} speaker(s) (silhouette={best_score:.2f}).")

    label_map = {idx: f"SPEAKER_{int(lbl):02d}" for idx, lbl in zip(valid_indices, labels)}
    turns: List[Tuple[float, float, str]] = []
    last_spk = "SPEAKER_00"
    for idx, b in enumerate(blocks):
        spk = label_map.get(idx, last_spk)
        last_spk = spk
        turns.append((float(b["start"]), float(b["end"]), spk))
    return turns


def _dominant_speaker_for_span(
    st: float,
    en: float,
    turns: List[Tuple[float, float, str]],
) -> str:
    overlap_by_spk: Dict[str, float] = {}
    for t_st, t_en, spk in turns:
        ov = min(en, t_en) - max(st, t_st)
        if ov > 0:
            overlap_by_spk[spk] = overlap_by_spk.get(spk, 0.0) + ov
    if overlap_by_spk:
        return max(overlap_by_spk.items(), key=lambda kv: kv[1])[0]
    mid = 0.5 * (st + en)
    return min(turns, key=lambda t: abs(0.5 * (t[0] + t[1]) - mid))[2] if turns else "SPEAKER_00"


def _join_word_tokens(tokens: List[str]) -> str:
    """Join Whisper word tokens preserving natural spacing across CJK and Latin scripts."""
    if not tokens:
        return ""
    if any(t.startswith(" ") for t in tokens[1:]):
        return "".join(tokens).strip()
    joined = "".join(tokens).strip()
    # If tokens are bare Latin words without spaces, join with spaces
    if " " not in joined and len(tokens) > 1 and all(tok.isascii() and tok.isalpha() for tok in tokens[:3]):
        return " ".join(t.strip() for t in tokens if t.strip())
    return joined


def resplit_blocks_by_word_speakers(
    blocks: List[Dict[str, Any]],
    turns: List[Tuple[float, float, str]],
    words: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    """
    VoiceStudio-style word-level speaker re-split:
      - Keeps single-speaker blocks byte-for-byte unchanged.
      - Splits any block whose words span multiple speakers at the word-level boundary.
      - Denoises isolated 1-word mid-sentence speaker blips without sentence punctuation.
    """
    sent_punct = (".", "!", "?", "。", "！", "？")
    split_raw: List[Tuple[Dict[str, Any], str]] = []

    for b in blocks:
        st, en = float(b["start"]), float(b["end"])
        block_words = [
            w for w in (words or [])
            if (st - 0.05) <= 0.5 * (float(w["start"]) + float(w["end"])) <= (en + 0.05)
            and str(w.get("word", "")).strip()
        ]
        if len(block_words) < 2 or not turns:
            split_raw.append((dict(b), _dominant_speaker_for_span(st, en, turns)))
            continue

        w_spks = [
            _dominant_speaker_for_span(float(w["start"]), float(w["end"]), turns)
            for w in block_words
        ]

        # Denoise 1-word mid-sentence blips surrounded by the same other speaker
        if len(w_spks) >= 3:
            cleaned_spks = list(w_spks)
            for wi in range(1, len(w_spks) - 1):
                if w_spks[wi - 1] == w_spks[wi + 1] and w_spks[wi] != w_spks[wi - 1]:
                    prev_tok = str(block_words[wi - 1].get("word", "")).strip()
                    cur_dur = float(block_words[wi]["end"]) - float(block_words[wi]["start"])
                    if cur_dur < 0.65 and not prev_tok.endswith(sent_punct):
                        cleaned_spks[wi] = w_spks[wi - 1]
            w_spks = cleaned_spks

        if len(set(w_spks)) <= 1:
            split_raw.append((dict(b), w_spks[0]))
            continue

        # Group consecutive words by speaker and split cleanly at interior boundaries
        runs: List[Tuple[str, List[Dict[str, Any]]]] = []
        for w, spk in zip(block_words, w_spks):
            if runs and runs[-1][0] == spk:
                runs[-1][1].append(w)
            else:
                runs.append((spk, [w]))

        # Prevent micro-splits inside single words or short blips (<0.70s or <4 alphanum/CJK chars)
        def _is_viable_run(rw: List[Dict[str, Any]]) -> bool:
            dur = float(rw[-1]["end"]) - float(rw[0]["start"])
            tok_txt = _join_word_tokens([str(x.get("word", "")) for x in rw])
            compact = re.sub(r"[\s\W_]+", "", tok_txt)
            return dur >= 0.70 and len(compact) >= 4

        while len(runs) > 1:
            short_idx = next((ri for ri, (_, rw) in enumerate(runs) if not _is_viable_run(rw)), None)
            if short_idx is None:
                break
            if short_idx == 0:
                target_idx = 1
            elif short_idx == len(runs) - 1:
                target_idx = len(runs) - 2
            else:
                left_dur = float(runs[short_idx - 1][1][-1]["end"]) - float(runs[short_idx - 1][1][0]["start"])
                right_dur = float(runs[short_idx + 1][1][-1]["end"]) - float(runs[short_idx + 1][1][0]["start"])
                target_idx = short_idx - 1 if left_dur >= right_dur else short_idx + 1
            if target_idx < short_idx:
                runs[target_idx] = (runs[target_idx][0], runs[target_idx][1] + runs[short_idx][1])
            else:
                runs[target_idx] = (runs[target_idx][0], runs[short_idx][1] + runs[target_idx][1])
            runs.pop(short_idx)

        if len(runs) <= 1:
            split_raw.append((dict(b), runs[0][0] if runs else w_spks[0]))
            continue

        for r_idx, (spk, r_words) in enumerate(runs):
            if r_idx == 0:
                sub_st = st
            else:
                prev_last_end = float(runs[r_idx - 1][1][-1]["end"])
                cur_first_st = float(r_words[0]["start"])
                sub_st = max(st, min(en, round(0.5 * (prev_last_end + cur_first_st), 3)))

            if r_idx == len(runs) - 1:
                sub_en = en
            else:
                cur_last_end = float(r_words[-1]["end"])
                next_first_st = float(runs[r_idx + 1][1][0]["start"])
                sub_en = max(sub_st + 0.1, min(en, round(0.5 * (cur_last_end + next_first_st), 3)))

            sub_txt = _join_word_tokens([str(w["word"]) for w in r_words])
            if not sub_txt:
                continue
            sub_b = dict(b)
            sub_b["start"] = sub_st
            sub_b["end"] = sub_en
            sub_b["duration"] = round(sub_en - sub_st, 3)
            sub_b["text"] = sub_txt
            split_raw.append((sub_b, spk))

    # Canonicalize speaker IDs as SPEAKER_00, SPEAKER_01, ... in order of appearance
    canonical_map: Dict[str, str] = {}
    enriched: List[Dict[str, Any]] = []
    for idx, (b, raw_spk) in enumerate(split_raw, 1):
        if raw_spk not in canonical_map:
            canonical_map[raw_spk] = f"SPEAKER_{len(canonical_map):02d}"
        b["index"] = idx
        b["speaker_id"] = canonical_map[raw_spk]
        enriched.append(b)
    if len(enriched) > len(blocks):
        print(f"[Diarizer] Word-level speaker re-split expanded {len(blocks)} -> {len(enriched)} speaker-pure clips.")
    return enriched


def _assign_speakers_to_blocks(
    blocks: List[Dict[str, Any]],
    turns: List[Tuple[float, float, str]],
) -> List[Dict[str, Any]]:
    """Assign dominant diarized speaker ID to each SRT block and normalize IDs by first appearance."""
    return resplit_blocks_by_word_speakers(blocks, turns, words=None)


def merge_short_same_speaker_blocks(
    blocks: List[Dict[str, Any]],
    max_gap: float = 1.20,
    min_dur: float = 1.40,
    min_compact_chars: int = 7,
    max_merged_dur: float = 14.50,
) -> List[Dict[str, Any]]:
    """
    VoiceStudio segmentation rule + sparse-clause continuity smoothing:
      1. Smooth tiny incomplete fragments (<=5 chars, no sentence-ending punctuation)
         that get cut across speaker IDs mid-sentence into the continuing speaker.
      2. Fold short or sparse fragments (< min_dur or < min_compact_chars) into an
         adjacent same-speaker neighbor when gap <= max_gap and total <= max_merged_dur.
    """
    if len(blocks) < 2:
        return blocks

    sent_end = (".", "!", "?", "。", "！", "？")
    merged = [dict(b) for b in blocks]

    # Step 1: Smooth mid-sentence speaker cuts on tiny incomplete trailing/leading fragments
    for i in range(len(merged) - 1):
        cur = merged[i]
        nxt = merged[i + 1]
        if cur["speaker_id"] != nxt["speaker_id"]:
            cur_txt = str(cur.get("text", "")).strip()
            nxt_txt = str(nxt.get("text", "")).strip()
            cur_compact = re.sub(r"[\s\W_]+", "", cur_txt)
            nxt_compact = re.sub(r"[\s\W_]+", "", nxt_txt)
            gap = float(nxt["start"]) - float(cur["end"])
            if gap <= 0.35 and not cur_txt.endswith(sent_end):
                # If both sides are short fragments of one split phrase, unify to the completing speaker
                if len(cur_compact) <= 5 and len(nxt_compact) <= 6:
                    cur["speaker_id"] = nxt["speaker_id"]
                elif len(nxt_compact) <= 5 and nxt_txt.endswith(sent_end):
                    nxt["speaker_id"] = cur["speaker_id"]

    # Step 2: Merge short or sparse same-speaker fragments
    def _needs_merge(blk: Dict[str, Any]) -> bool:
        dur = max(0.0, float(blk["end"]) - float(blk["start"]))
        compact = re.sub(r"[\s\W_]+", "", str(blk.get("text", "")))
        return dur < min_dur or len(compact) < min_compact_chars

    changed = True
    while changed and len(merged) > 1:
        changed = False
        for i in range(len(merged)):
            cur = merged[i]
            if not _needs_merge(cur):
                continue
            cand_indices = []
            if i > 0 and merged[i - 1]["speaker_id"] == cur["speaker_id"]:
                gap_prev = float(cur["start"]) - float(merged[i - 1]["end"])
                span_prev = float(cur["end"]) - float(merged[i - 1]["start"])
                if gap_prev <= max_gap and span_prev <= max_merged_dur:
                    cand_indices.append((gap_prev, i - 1, "prev"))
            if i + 1 < len(merged) and merged[i + 1]["speaker_id"] == cur["speaker_id"]:
                gap_next = float(merged[i + 1]["start"]) - float(cur["end"])
                span_next = float(merged[i + 1]["end"]) - float(cur["start"])
                if gap_next <= max_gap and span_next <= max_merged_dur:
                    cand_indices.append((gap_next, i + 1, "next"))
            if not cand_indices:
                continue
            cand_indices.sort(key=lambda x: x[0])
            _, tgt_i, direction = cand_indices[0]
            tgt = merged[tgt_i]
            if direction == "prev":
                tgt["end"] = cur["end"]
                tgt["text"] = _join_word_tokens([str(tgt["text"]), str(cur["text"])])
                tgt["duration"] = round(float(tgt["end"]) - float(tgt["start"]), 3)
                merged.pop(i)
            else:
                cur["end"] = tgt["end"]
                cur["text"] = _join_word_tokens([str(cur["text"]), str(tgt["text"])])
                cur["duration"] = round(float(cur["end"]) - float(cur["start"]), 3)
                merged.pop(tgt_i)
            changed = True
            break

    for idx, blk in enumerate(merged, 1):
        blk["index"] = idx
    return merged


def detect_speaker_genders(
    speech_wav: Path,
    speaker_blocks: List[Dict[str, Any]],
) -> Dict[str, Dict[str, Any]]:
    """
    Detect Male vs Female and pitch tier per speaker using F0 (YIN) + spectral centroid
    across each speaker's turns in isolated `speech.wav`.
    """
    import librosa

    audio_16k, sr = _load_mono_16k(Path(speech_wav))
    by_speaker: Dict[str, List[Dict[str, Any]]] = {}
    for b in speaker_blocks:
        by_speaker.setdefault(b["speaker_id"], []).append(b)

    profiles: Dict[str, Dict[str, Any]] = {}
    for spk_id, spk_blocks in sorted(by_speaker.items()):
        segs: List[np.ndarray] = []
        total_dur = 0.0
        for b in spk_blocks:
            dur = max(0.0, float(b["end"]) - float(b["start"]))
            total_dur += dur
            i0 = max(0, int(b["start"] * sr))
            i1 = min(len(audio_16k), int(b["end"] * sr))
            if i1 - i0 >= int(0.25 * sr):
                segs.append(audio_16k[i0:i1])

        all_f0: List[np.ndarray] = []
        centroids: List[float] = []
        sampled_sec = 0.0
        for seg in segs:
            if sampled_sec > 24.0:
                break
            rms = librosa.feature.rms(y=seg, frame_length=512, hop_length=160)[0]
            if float(np.max(rms)) < 1e-4:
                continue
            f0 = librosa.yin(seg, fmin=65.0, fmax=320.0, sr=sr, frame_length=1024, hop_length=160)
            n = min(len(f0), len(rms))
            f0 = f0[:n]
            rms = rms[:n]
            rms_thresh = max(1e-4, float(np.percentile(rms, 30)))
            voiced = f0[(rms >= rms_thresh) & (f0 >= 70.0) & (f0 <= 310.0)]
            if len(voiced) > 0:
                all_f0.append(voiced)
            cent = float(np.mean(librosa.feature.spectral_centroid(y=seg, sr=sr)))
            centroids.append(cent)
            sampled_sec += len(seg) / float(sr)

        if all_f0:
            merged_f0 = np.concatenate(all_f0)
            med_f0 = float(np.median(merged_f0))
            p25_f0 = float(np.percentile(merged_f0, 25))
            p75_f0 = float(np.percentile(merged_f0, 75))
        else:
            med_f0, p25_f0, p75_f0 = 140.0, 120.0, 165.0

        med_cent = float(np.median(centroids)) if centroids else 1800.0

        if med_f0 < 156.0:
            gender = "male"
            conf = min(0.99, 0.72 + (156.0 - med_f0) / 100.0)
        elif p25_f0 < 142.0 and med_f0 < 200.0:
            # Dramatic/yelling male speakers raise median F0 but still dip into male chest register (<142 Hz)
            gender = "male"
            conf = 0.78
        elif med_f0 > 172.0:
            gender = "female"
            conf = min(0.99, 0.72 + (med_f0 - 172.0) / 100.0)
        else:
            # Overlap band (156-172 Hz): resolve with lower quartile pitch + brightness
            gender = "female" if (p25_f0 > 148.0 and med_cent >= 1850.0) else "male"
            conf = 0.65

        if gender == "male":
            pitch_tier = "deep" if med_f0 < 130.0 else "mid"
        else:
            pitch_tier = "warm" if med_f0 < 205.0 else "bright"

        profiles[spk_id] = {
            "speaker_id": spk_id,
            "gender": gender,
            "pitch_tier": pitch_tier,
            "median_f0_hz": round(med_f0, 1),
            "p25_f0_hz": round(p25_f0, 1),
            "spectral_centroid_hz": round(med_cent, 1),
            "confidence": round(float(conf), 2),
            "turn_count": len(spk_blocks),
            "total_sec": round(total_dur, 2),
        }
        print(
            f"[GenderDetector] {spk_id}: {gender.upper()} ({pitch_tier}) | "
            f"F0={med_f0:.1f}Hz (p25={p25_f0:.1f}Hz) | Centroid={med_cent:.0f}Hz | "
            f"Turns={len(spk_blocks)} ({total_dur:.1f}s) | Conf={conf:.2f}"
        )
    return profiles


def _refine_genders_with_context(
    tagged_blocks: List[Dict[str, Any]],
    gender_profiles: Dict[str, Dict[str, Any]],
) -> Dict[str, Dict[str, Any]]:
    """
    Use Gemini context as a quick tie-breaker/verifier alongside acoustic F0
    (catches yelling male actors or pitched AI voices from dialogue context).
    """
    from .key_pool import get_active_gemini_keys
    if len(gender_profiles) < 1 or not get_active_gemini_keys():
        return gender_profiles
    try:
        from google import genai
        from google.genai import types

        by_spk: Dict[str, List[str]] = {}
        for b in tagged_blocks:
            by_spk.setdefault(b["speaker_id"], []).append(str(b.get("text", "")).strip())

        summary_lines = []
        for sid, prof in sorted(gender_profiles.items()):
            samples = " / ".join(by_spk.get(sid, [])[:4])[:240]
            summary_lines.append(
                f"{sid}: acoustic={prof['gender']} (F0_med={prof['median_f0_hz']}Hz, "
                f"F0_p25={prof.get('p25_f0_hz', prof['median_f0_hz'])}Hz, conf={prof['confidence']}) | lines: {samples}"
            )

        prompt = (
            "Classify each speaker's voice gender ('male' or 'female') for dubbing casting, "
            "combining the acoustic pitch telemetry (note: yelling males can hit 175-190Hz median F0 "
            "while females are usually >175Hz calm) with the dialogue role/context "
            "(e.g. male protagonist vs female system AI / female news anchor).\n"
            "Return ONLY valid JSON mapping speaker_id to 'male' or 'female'.\n\n"
            + "\n".join(summary_lines)
        )
        key = get_active_gemini_keys()[0]
        client = genai.Client(api_key=key)
        resp = client.models.generate_content(
            model="gemini-3.5-flash-lite",
            contents=prompt,
            config=types.GenerateContentConfig(temperature=0.1),
        )
        raw = (resp.text or "").strip()
        raw = raw.replace("```json", "").replace("```", "").strip()
        verdict = json.loads(raw)
        for sid, g in verdict.items():
            g_low = str(g).strip().lower()
            if sid in gender_profiles and g_low in ("male", "female"):
                old_g = gender_profiles[sid]["gender"]
                if old_g != g_low:
                    print(f"[GenderDetector] Context refined {sid}: {old_g} -> {g_low}")
                    gender_profiles[sid]["gender"] = g_low
                    gender_profiles[sid]["pitch_tier"] = "mid" if g_low == "male" else "warm"
    except Exception:
        pass
    return gender_profiles


def assign_voices_for_speakers(
    speaker_profiles: Dict[str, Dict[str, Any]],
    engine: str = "elevenlabs",
    override_voices: Optional[Dict[str, str]] = None,
) -> Dict[str, Dict[str, Any]]:
    """
    Map each speaker ID to a distinct, non-colliding male/female voice for the selected TTS engine.
    """
    eng = (engine or "elevenlabs").strip().lower()
    if eng in ("11labs", "eleven_labs"):
        eng = "elevenlabs"
    elif eng in ("gemini",):
        eng = "google"
    elif eng in ("bulbul", "sarvamai"):
        eng = "sarvam"
    elif eng in ("omni",):
        eng = "omnivoice"

    roster = PROVIDER_VOICE_ROSTERS.get(eng, PROVIDER_VOICE_ROSTERS["elevenlabs"])
    male_idx = 0
    female_idx = 0
    overrides = override_voices or {}

    assigned: Dict[str, Dict[str, Any]] = {}
    for spk_id in sorted(speaker_profiles.keys()):
        prof = dict(speaker_profiles[spk_id])
        gender = prof.get("gender", "male")

        if spk_id in overrides and overrides[spk_id]:
            chosen_voice = overrides[spk_id]
        elif gender == "female":
            pool = roster["female"]
            chosen_voice = pool[female_idx % len(pool)]
            female_idx += 1
        else:
            pool = roster["male"]
            # Prefer deeper male voice for deep pitch tier when first assigning
            if male_idx == 0 and prof.get("pitch_tier") == "deep" and len(pool) > 1 and eng == "elevenlabs":
                chosen_voice = "brian"
                male_idx += 1
            else:
                chosen_voice = pool[male_idx % len(pool)]
                male_idx += 1

        prof["voice"] = chosen_voice
        prof["engine"] = eng
        prof["label"] = f"{'Female' if gender == 'female' else 'Male'} Speaker {spk_id.split('_')[-1]}"
        assigned[spk_id] = prof
        print(f"[VoiceMapper] {spk_id} ({gender}) -> {eng}:{chosen_voice}")
    return assigned


def diarize_and_profile_speakers(
    speech_wav: Path,
    blocks: List[Dict[str, Any]],
    engine: str = "elevenlabs",
    num_speakers: Optional[int] = None,
    cache_json: Optional[Path] = None,
    force: bool = False,
    words_json: Optional[Path] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, Dict[str, Any]]]:
    """
    End-to-end diarization + word-level speaker re-split + Male/Female gender detection + TTS voice assignment.
    Returns `(speaker_tagged_blocks, speaker_profiles)`.
    """
    speech_p = Path(speech_wav)
    if cache_json and not force and Path(cache_json).exists():
        try:
            cached = json.loads(Path(cache_json).read_text(encoding="utf-8"))
            if cached.get("blocks") and cached.get("speakers"):
                print(f"[Diarizer] Loaded cached diarization & speaker profiles from {Path(cache_json).name}")
                return cached["blocks"], cached["speakers"]
        except Exception:
            pass

    words_list: Optional[List[Dict[str, Any]]] = None
    if words_json and Path(words_json).exists():
        try:
            w_data = json.loads(Path(words_json).read_text(encoding="utf-8"))
            words_list = w_data.get("words") or None
        except Exception:
            words_list = None

    audio_16k, sr = _load_mono_16k(speech_p)
    from .onset_align import snap_segments_to_speech
    aligned_input = [dict(b) for b in blocks]
    snap_segments_to_speech(aligned_input, audio_16k, sr, separated_vocals=True)

    turns = _run_pyannote_diarization(audio_16k, sr, num_speakers=num_speakers)
    backend_used = "pyannote.audio"
    if turns and num_speakers and num_speakers >= 2 and len({s for _, _, s in turns}) < 2 and len(aligned_input) >= 2:
        turns = None
    if not turns:
        turns = _run_sherpa_onnx_diarization(audio_16k, sr, num_speakers=num_speakers)
        backend_used = "sherpa_onnx"
    if turns and num_speakers and num_speakers >= 2 and len({s for _, _, s in turns}) < 2 and len(aligned_input) >= 2:
        print(f"[Diarizer] {backend_used} collapsed speakers despite --speakers {num_speakers}; retrying acoustic clustering...")
        turns = None
    if not turns:
        turns = _run_acoustic_clustering_fallback(audio_16k, sr, aligned_input, num_speakers=num_speakers)
        backend_used = "acoustic_clustering"

    tagged_blocks = resplit_blocks_by_word_speakers(aligned_input, turns, words=words_list)
    tagged_blocks = merge_short_same_speaker_blocks(tagged_blocks)
    gender_profiles = detect_speaker_genders(speech_p, tagged_blocks)
    gender_profiles = _refine_genders_with_context(tagged_blocks, gender_profiles)
    speaker_profiles = assign_voices_for_speakers(gender_profiles, engine=engine)
    for spk_prof in speaker_profiles.values():
        spk_prof["diarizer_backend"] = backend_used

    if cache_json:
        Path(cache_json).parent.mkdir(parents=True, exist_ok=True)
        Path(cache_json).write_text(
            json.dumps(
                {
                    "backend": backend_used,
                    "speakers": speaker_profiles,
                    "blocks": tagged_blocks,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )

    return tagged_blocks, speaker_profiles
