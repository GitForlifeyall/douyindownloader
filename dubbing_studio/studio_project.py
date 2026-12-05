#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/studio_project.py
================================
Persistent ElevenLabs-style Dubbing Studio Project State & Per-Clip Synthesizer.

Stores `project.json` with:
  - Media & Demucs HT (`htdemucs_ft`) stems (`speech.wav`, `music.wav`, `sfx.wav`, `no_vocals.wav`)
  - Speaker Cards (`SPEAKER_00`, `SPEAKER_01`, ...) with Male/Female gender & voice selection
  - Timeline Clips (`id`, `speaker_id`, `start`, `end`, `source_text`, `target_text`, `clip_wav`, `status`)
  - Single-clip regeneration, speaker reassignment, split/merge, and batch synthesis.
"""

from __future__ import annotations

import hashlib
import json
import os
import subprocess
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple, Union

import numpy as np
import soundfile as sf

from .diarizer import PROVIDER_VOICE_ROSTERS, assign_voices_for_speakers
from .key_pool import (
    get_active_elevenlabs_keys,
    get_active_gemini_keys,
    get_active_sarvam_keys,
    is_sarvam_dead_error,
    mark_sarvam_key_dead,
)
from .tts_google import extract_audio_tags_and_clean_text

STUDIO_SAMPLE_RATE = 44100


def _trim_silence(audio: np.ndarray, threshold: float = 0.010, pad_samples: int = 240) -> np.ndarray:
    if audio.size == 0:
        return audio
    mask = np.abs(audio) > threshold
    if not np.any(mask):
        return audio
    first = max(0, int(np.argmax(mask) - pad_samples))
    last = min(len(audio), int(len(mask) - np.argmax(mask[::-1]) + pad_samples))
    return audio[first:last]


def _resample_to_44k(audio: np.ndarray, orig_sr: int) -> np.ndarray:
    import librosa

    arr = np.asarray(audio, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=1)
    if orig_sr == STUDIO_SAMPLE_RATE:
        return arr.astype(np.float32)
    return librosa.resample(arr, orig_sr=orig_sr, target_sr=STUDIO_SAMPLE_RATE).astype(np.float32)


def _lang_to_iso(target_lang: str) -> str:
    tl = (target_lang or "hi").strip().lower()
    if tl.startswith("en"):
        return "en"
    if tl.startswith("es"):
        return "es"
    if tl.startswith("fr"):
        return "fr"
    if tl.startswith("de"):
        return "de"
    if tl.startswith("ja"):
        return "ja"
    if tl.startswith("ko"):
        return "ko"
    if tl.startswith("id"):
        return "id"
    if any(k in tl for k in ("fil", "tagalog")):
        return "fil"
    return "hi"


class StudioProject:
    """Manages an editable multi-speaker Dubbing Studio project on disk."""

    def __init__(self, project_dir: Union[str, Path]):
        self.project_dir = Path(project_dir)
        self.project_dir.mkdir(parents=True, exist_ok=True)
        self.clips_dir = self.project_dir / "clips"
        self.clips_dir.mkdir(parents=True, exist_ok=True)
        self.project_file = self.project_dir / "project.json"
        self._lock = threading.Lock()
        self.data: Dict[str, Any] = {}
        if self.project_file.exists():
            self.load()

    def load(self) -> Dict[str, Any]:
        self.data = json.loads(self.project_file.read_text(encoding="utf-8"))
        return self.data

    def save(self) -> Path:
        with self._lock:
            self.data["updated_at"] = datetime.now().isoformat(timespec="seconds")
            self.project_file.write_text(
                json.dumps(self.data, ensure_ascii=False, indent=2),
                encoding="utf-8",
            )
        return self.project_file

    @classmethod
    def create_or_load(
        cls,
        project_dir: Union[str, Path],
        project_id: str,
        title: str,
        source_video: Path,
        clean_video: Path,
        stems: Dict[str, Path],
        speakers: Dict[str, Dict[str, Any]],
        clips: List[Dict[str, Any]],
        target_lang: str = "Hindi",
        engine: str = "elevenlabs",
        ratio: str = "reel",
        movie: bool = False,
        force: bool = False,
        translation_context: Optional[Dict[str, Any]] = None,
    ) -> "StudioProject":
        proj = cls(project_dir)
        if proj.project_file.exists() and not force and proj.data.get("clips"):
            return proj

        formatted_clips: List[Dict[str, Any]] = []
        for idx, c in enumerate(clips, 1):
            spk_id = c.get("speaker_id", "SPEAKER_00")
            formatted_clips.append({
                "id": idx,
                "index": int(c.get("index", idx)),
                "speaker_id": spk_id,
                "start": round(float(c["start"]), 3),
                "end": round(float(c["end"]), 3),
                "source_text": str(c.get("source_text", "")).strip(),
                "target_text": str(c.get("target_text", "")).strip(),
                "voice": None,
                "speed": 1.0,
                "clip_wav": "",
                "raw_duration": 0.0,
                "fit_speed": 1.0,
                "duration_warning": False,
                "status": "pending",
                "locked": False,
            })

        proj.data = {
            "schema_version": 1,
            "project_id": project_id,
            "title": title,
            "created_at": datetime.now().isoformat(timespec="seconds"),
            "updated_at": datetime.now().isoformat(timespec="seconds"),
            "target_lang": target_lang,
            "engine": engine,
            "ratio": ratio,
            "movie": bool(movie),
            "source_video": str(Path(source_video).resolve()),
            "clean_video": str(Path(clean_video).resolve()),
            "stems": {k: str(Path(v).resolve()) for k, v in stems.items() if v},
            "speakers": speakers,
            "clips": formatted_clips,
            "translation_context": translation_context or {},
            "final_video": "",
        }
        # Extract clean per-speaker and per-segment voice clones from isolated vocals (VoiceStudio speaker_clone)
        vocals_p = stems.get("speech")
        if vocals_p and Path(vocals_p).exists():
            try:
                from .speaker_clone import extract_segment_refs, extract_speaker_clones

                clone_dir = proj.project_dir / "voice_clones"
                labels_src = "pyannote"
                for spk_p in (speakers or {}).values():
                    if spk_p.get("diarizer_backend") == "acoustic_clustering":
                        labels_src = "heuristic"
                        break
                spk_clones = extract_speaker_clones(vocals_p, formatted_clips, clone_dir, labels_source=labels_src)
                seg_clones = extract_segment_refs(vocals_p, formatted_clips, clone_dir)
                for spk_id, cinfo in spk_clones.items():
                    if spk_id in proj.data["speakers"]:
                        proj.data["speakers"][spk_id]["ref_audio"] = cinfo["ref_audio"]
                        proj.data["speakers"][spk_id]["ref_text"] = cinfo["ref_text"]
                for clp in proj.data["clips"]:
                    sref = seg_clones.get(str(clp["id"]))
                    if sref:
                        clp["ref_audio"] = sref["ref_audio"]
                        clp["ref_text"] = sref["ref_text"]
            except Exception as clone_err:
                print(f"[StudioProject] Speaker clone extraction notice ({clone_err}); using preset voices.")
        proj.save()
        return proj

    def _resolve_active_engine(self) -> str:
        eng = (self.data.get("engine") or "elevenlabs").strip().lower()
        if eng in ("11labs", "eleven_labs"):
            eng = "elevenlabs"
        if eng == "elevenlabs" and not get_active_elevenlabs_keys():
            if get_active_gemini_keys():
                return "google"
            if get_active_sarvam_keys():
                return "sarvam"
        if eng == "google" and not get_active_gemini_keys():
            if get_active_elevenlabs_keys():
                return "elevenlabs"
            if get_active_sarvam_keys():
                return "sarvam"
        if eng == "sarvam" and not get_active_sarvam_keys():
            if get_active_elevenlabs_keys():
                return "elevenlabs"
            if get_active_gemini_keys():
                return "google"
        return eng

    def _synth_waveform(
        self,
        text: str,
        voice: str,
        engine: str,
        target_lang: str,
        previous_text: Optional[str] = None,
        next_text: Optional[str] = None,
        ref_audio: Optional[str] = None,
        ref_text: Optional[str] = None,
    ) -> np.ndarray:
        eng = engine.lower()
        iso = _lang_to_iso(target_lang)

        if eng == "elevenlabs":
            from .tts_elevenlabs import ElevenLabsTTS

            tts = ElevenLabsTTS(default_voice=voice, language_code=iso, model="eleven_v4_turbo")
            audio, sr = tts.synthesize_single_block(
                text=text,
                voice=voice,
                language_code=iso,
                previous_text=previous_text,
                next_text=next_text,
            )
            return _trim_silence(_resample_to_44k(audio, sr), threshold=0.012, pad_samples=180)

        if eng == "google":
            from .tts_google import GoogleGeminiTTS

            spoken, _ = extract_audio_tags_and_clean_text(text)
            tts = GoogleGeminiTTS(default_speaker=voice, model="gemini-3.8-flash-tts", style="narration")
            audio, sr = tts.synthesize_single_block(spoken or text, voice=voice)
            return _trim_silence(_resample_to_44k(audio, sr), threshold=0.010, pad_samples=180)

        if eng == "sarvam":
            from .tts import generate_sarvam_tts

            spoken, _ = extract_audio_tags_and_clean_text(text)
            spoken = spoken or text
            sarvam_lang = "en-IN" if iso == "en" else "hi-IN"
            tmp_wav = self.clips_dir / f"_tmp_sarvam_{threading.get_ident()}.wav"
            keys = get_active_sarvam_keys()
            if not keys:
                raise RuntimeError("No active Sarvam API keys.")
            last_err = None
            for attempt in range(min(5, len(keys) + 2)):
                cur_keys = get_active_sarvam_keys()
                if not cur_keys:
                    break
                k = cur_keys[attempt % len(cur_keys)]
                try:
                    generate_sarvam_tts(
                        text=spoken,
                        output_path=str(tmp_wav),
                        speaker=voice,
                        language_code=sarvam_lang,
                        model="bulbul:v4-flash" if ("_hi_" in voice or "_en_" in voice) else "bulbul:v3",
                        speech_sample_rate=48000,
                        api_key=k,
                    )
                    audio, sr = sf.read(str(tmp_wav))
                    tmp_wav.unlink(missing_ok=True)
                    return _trim_silence(_resample_to_44k(audio, sr), threshold=0.010, pad_samples=180)
                except Exception as exc:
                    last_err = exc
                    if is_sarvam_dead_error(str(exc)):
                        mark_sarvam_key_dead(k, reason=str(exc)[:100])
            raise RuntimeError(f"Sarvam synthesis failed: {last_err}")

        if eng == "omnivoice":
            from .tts_omnivoice import OmniVoiceTTS

            tts = OmniVoiceTTS(default_voice=voice)
            audio, sr = tts.synthesize_single_block(
                text=text,
                voice=voice,
                lang=target_lang,
                ref_audio=ref_audio,
                ref_text=ref_text,
            )
            return _trim_silence(_resample_to_44k(audio, sr), threshold=0.008, pad_samples=180)

        if eng == "kokoro":
            from .tts_engine import KokoroTTS

            kokoro = KokoroTTS()
            engine_obj = kokoro._load_engine()
            spoken, _ = extract_audio_tags_and_clean_text(text)
            k_lang = kokoro.detect_kokoro_language(target_lang, voice)
            samples, k_sr = engine_obj.create(spoken or text, voice=voice, speed=1.0, lang=k_lang)
            return _trim_silence(_resample_to_44k(samples, k_sr), threshold=0.008, pad_samples=180)

        raise ValueError(f"Unsupported Studio TTS engine: {engine}")

    def _compute_clip_timing_fit(self, clip: Dict[str, Any], raw_dur: float, next_start: Optional[float]) -> Tuple[float, bool]:
        slot_dur = max(0.25, float(clip["end"]) - float(clip["start"]))
        # Allow spilling slightly into silent gap before the next speaker turn
        max_window = slot_dur
        if next_start is not None and next_start > float(clip["start"]) + slot_dur:
            max_window = max(slot_dur, min(slot_dur + 0.65, next_start - float(clip["start"]) - 0.05))
        user_speed = max(0.7, min(1.5, float(clip.get("speed") or 1.0)))
        eff_dur = raw_dur / user_speed
        if eff_dur <= max_window:
            # VoiceStudio Underrun Fill (fit_planner.py): gently slow short dubs down to 0.85x
            # when they finish well before the visual speech slot (<95% fill), reducing dead air.
            need_slot = eff_dur / slot_dur
            if 0.0 < need_slot < 0.95:
                fill_speed = round(max(0.85, user_speed * need_slot), 3)
                return fill_speed, False
            return round(user_speed, 3), False
        needed_scale = eff_dur / max_window
        fit_speed = round(min(1.22, user_speed * needed_scale), 3)
        warning = (user_speed * needed_scale) > 1.22
        return fit_speed, warning

    def synthesize_clip(self, clip_id: int, force: bool = False) -> Dict[str, Any]:
        clips = self.data.get("clips", [])
        idx = next((i for i, c in enumerate(clips) if int(c["id"]) == int(clip_id)), None)
        if idx is None:
            raise KeyError(f"Clip #{clip_id} not found")

        clip = clips[idx]
        speakers = self.data.get("speakers", {})
        spk_prof = speakers.get(clip["speaker_id"], {})
        engine = self._resolve_active_engine()
        target_lang = self.data.get("target_lang", "Hindi")

        roster = PROVIDER_VOICE_ROSTERS.get(engine, PROVIDER_VOICE_ROSTERS["elevenlabs"])
        default_pool = roster["female"] if spk_prof.get("gender") == "female" else roster["male"]
        voice = clip.get("voice") or spk_prof.get("voice") or default_pool[0]
        if voice not in roster["male"] and voice not in roster["female"] and engine != "elevenlabs":
            voice = default_pool[0]

        text = str(clip.get("target_text") or "").strip()
        if not text:
            clip["status"] = "empty"
            self.save()
            return clip

        prev_text = clips[idx - 1]["target_text"] if idx > 0 and clips[idx - 1]["speaker_id"] == clip["speaker_id"] else None
        nxt_text = clips[idx + 1]["target_text"] if idx + 1 < len(clips) and clips[idx + 1]["speaker_id"] == clip["speaker_id"] else None
        nxt_start = float(clips[idx + 1]["start"]) if idx + 1 < len(clips) else None

        ref_audio = clip.get("ref_audio") or spk_prof.get("ref_audio")
        ref_text = clip.get("ref_text") or spk_prof.get("ref_text") or ""
        ref_tag = Path(ref_audio).name if ref_audio else "preset"
        sig = hashlib.md5(f"{engine}:{voice}:{target_lang}:{ref_tag}:{text}".encode("utf-8")).hexdigest()[:10]
        wav_path = self.clips_dir / f"clip_{int(clip['id']):04d}_{clip['speaker_id']}_{voice}_{sig}.wav"

        if not force and wav_path.exists() and wav_path.stat().st_size > 1000:
            audio, sr = sf.read(str(wav_path), dtype="float32")
            raw_dur = len(audio) / float(sr)
        else:
            audio = self._synth_waveform(
                text=text,
                voice=voice,
                engine=engine,
                target_lang=target_lang,
                previous_text=prev_text,
                next_text=nxt_text,
                ref_audio=ref_audio,
                ref_text=ref_text,
            )
            sf.write(str(wav_path), audio, STUDIO_SAMPLE_RATE)
            raw_dur = len(audio) / float(STUDIO_SAMPLE_RATE)

        fit_speed, warn = self._compute_clip_timing_fit(clip, raw_dur, nxt_start)
        with self._lock:
            clip["clip_wav"] = str(wav_path.resolve())
            clip["raw_duration"] = round(raw_dur, 3)
            clip["fit_speed"] = fit_speed
            clip["duration_warning"] = warn
            clip["status"] = "ready"
            clip["resolved_voice"] = voice
            clip["resolved_engine"] = engine
        self.save()
        return clip

    def synthesize_all_clips(self, force: bool = False, max_workers: int = 6) -> List[Dict[str, Any]]:
        clips = self.data.get("clips", [])
        pending_ids = [
            int(c["id"])
            for c in clips
            if force or c.get("status") != "ready" or not c.get("clip_wav") or not Path(c["clip_wav"]).exists()
        ]
        if not pending_ids:
            print("[StudioProject] All clips already synthesized and cached.")
            return clips

        engine = self._resolve_active_engine()
        if engine == "omnivoice":
            workers = 1
        elif engine == "elevenlabs":
            from .key_pool import get_active_elevenlabs_keys
            # ElevenLabs Free/Starter tiers allow <=2 concurrent requests per key; avoid burst 429/401 blocks
            workers = min(max_workers, max(1, min(3, len(get_active_elevenlabs_keys()))))
        else:
            workers = min(max_workers, max(1, len(pending_ids)))
        print(f"[StudioProject] Synthesizing {len(pending_ids)}/{len(clips)} clips via {engine} (workers={workers})...")

        if workers == 1:
            for cid in pending_ids:
                self.synthesize_clip(cid, force=force)
        else:
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futs = {pool.submit(self.synthesize_clip, cid, force): cid for cid in pending_ids}
                for fut in as_completed(futs):
                    fut.result()

        self.save()
        return self.data["clips"]

    def update_speaker(
        self,
        speaker_id: str,
        gender: Optional[str] = None,
        voice: Optional[str] = None,
        label: Optional[str] = None,
        speed: Optional[float] = None,
    ) -> Dict[str, Any]:
        speakers = self.data.get("speakers", {})
        if speaker_id not in speakers:
            raise KeyError(f"Speaker '{speaker_id}' not found")
        prof = speakers[speaker_id]
        changed_voice = False

        if gender and gender.lower() in ("male", "female"):
            new_gender = gender.lower()
            if prof.get("gender") != new_gender:
                prof["gender"] = new_gender
                if not voice:
                    # Auto-pick first voice of new gender
                    eng = self._resolve_active_engine()
                    roster = PROVIDER_VOICE_ROSTERS.get(eng, PROVIDER_VOICE_ROSTERS["elevenlabs"])
                    prof["voice"] = roster[new_gender][0]
                    changed_voice = True

        if voice and prof.get("voice") != voice:
            prof["voice"] = voice
            changed_voice = True
        if label is not None:
            prof["label"] = label.strip() or prof.get("label", speaker_id)
        if speed is not None:
            prof["speed"] = max(0.7, min(1.5, float(speed)))

        if changed_voice or speed is not None:
            for c in self.data.get("clips", []):
                if c["speaker_id"] == speaker_id and not c.get("locked"):
                    if speed is not None:
                        c["speed"] = prof["speed"]
                    if changed_voice and not c.get("voice"):
                        c["status"] = "dirty"
        self.save()
        return prof

    def update_clip(
        self,
        clip_id: int,
        target_text: Optional[str] = None,
        speaker_id: Optional[str] = None,
        start: Optional[float] = None,
        end: Optional[float] = None,
        voice: Optional[str] = None,
        speed: Optional[float] = None,
        locked: Optional[bool] = None,
    ) -> Dict[str, Any]:
        clips = self.data.get("clips", [])
        clip = next((c for c in clips if int(c["id"]) == int(clip_id)), None)
        if clip is None:
            raise KeyError(f"Clip #{clip_id} not found")

        needs_regen = False
        if target_text is not None and target_text.strip() != clip.get("target_text"):
            clip["target_text"] = target_text.strip()
            needs_regen = True
        if speaker_id is not None and speaker_id != clip.get("speaker_id"):
            clip["speaker_id"] = speaker_id
            needs_regen = True
        if voice is not None and voice != clip.get("voice"):
            clip["voice"] = voice or None
            needs_regen = True
        if start is not None:
            clip["start"] = round(max(0.0, float(start)), 3)
        if end is not None:
            clip["end"] = round(max(clip["start"] + 0.2, float(end)), 3)
        if speed is not None:
            clip["speed"] = round(max(0.7, min(1.5, float(speed))), 3)
        if locked is not None:
            clip["locked"] = bool(locked)

        if needs_regen:
            clip["status"] = "dirty"
        elif clip.get("raw_duration", 0.0) > 0:
            idx = clips.index(clip)
            nxt_start = float(clips[idx + 1]["start"]) if idx + 1 < len(clips) else None
            fit_sp, warn = self._compute_clip_timing_fit(clip, float(clip["raw_duration"]), nxt_start)
            clip["fit_speed"] = fit_sp
            clip["duration_warning"] = warn

        self.save()
        return clip

    def split_clip(self, clip_id: int, split_time: Optional[float] = None) -> List[Dict[str, Any]]:
        clips = self.data.get("clips", [])
        idx = next((i for i, c in enumerate(clips) if int(c["id"]) == int(clip_id)), None)
        if idx is None:
            raise KeyError(f"Clip #{clip_id} not found")
        c = clips[idx]
        mid = float(split_time) if split_time is not None else round(0.5 * (c["start"] + c["end"]), 3)
        if mid <= c["start"] + 0.15 or mid >= c["end"] - 0.15:
            mid = round(0.5 * (c["start"] + c["end"]), 3)

        words_t = c["target_text"].split()
        words_s = c["source_text"].split()
        t_cut = max(1, len(words_t) // 2) if len(words_t) > 1 else len(words_t)
        s_cut = max(1, len(words_s) // 2) if len(words_s) > 1 else len(words_s)

        first = dict(c)
        first["end"] = mid
        first["target_text"] = " ".join(words_t[:t_cut]) or c["target_text"]
        first["source_text"] = " ".join(words_s[:s_cut]) or c["source_text"]
        first["status"] = "dirty"
        first["clip_wav"] = ""

        next_id = max((int(x["id"]) for x in clips), default=0) + 1
        second = dict(c)
        second["id"] = next_id
        second["start"] = mid
        second["target_text"] = " ".join(words_t[t_cut:]) or c["target_text"]
        second["source_text"] = " ".join(words_s[s_cut:]) or c["source_text"]
        second["status"] = "dirty"
        second["clip_wav"] = ""

        clips[idx : idx + 1] = [first, second]
        for i, item in enumerate(clips, 1):
            item["index"] = i
        self.save()
        return [first, second]

    def merge_with_next(self, clip_id: int) -> Dict[str, Any]:
        clips = self.data.get("clips", [])
        idx = next((i for i, c in enumerate(clips) if int(c["id"]) == int(clip_id)), None)
        if idx is None or idx + 1 >= len(clips):
            raise ValueError(f"Cannot merge clip #{clip_id} with next clip")
        a = clips[idx]
        b = clips[idx + 1]
        a["end"] = max(a["end"], b["end"])
        a["source_text"] = f"{a['source_text']} {b['source_text']}".strip()
        a["target_text"] = f"{a['target_text']} {b['target_text']}".strip()
        a["status"] = "dirty"
        a["clip_wav"] = ""
        clips.pop(idx + 1)
        for i, item in enumerate(clips, 1):
            item["index"] = i
        self.save()
        return a

    def autofit_overflow_clips(self, gemini_model: str = "gemini-3.5-flash-lite") -> int:
        """
        Shorten clips flagged with `duration_warning=True` via Gemini Autofit and
        re-synthesize only those updated clips. Returns number of clips tightened.
        """
        overflow = [
            c for c in self.data.get("clips", [])
            if c.get("duration_warning") and not c.get("locked")
        ]
        if not overflow or not get_active_gemini_keys():
            return 0

        from .translator import SRTDubTranslator

        speakers = self.data.get("speakers", {})
        for c in overflow:
            c["gender"] = (speakers.get(c["speaker_id"]) or {}).get("gender", "male")

        ctx_clause = ((self.data.get("translation_context") or {}).get("context_clause")) or ""
        translator = SRTDubTranslator(model=gemini_model)
        rewrites = translator.autofit_overflow_clips(
            overflow_clips=overflow,
            target_language=self.data.get("target_lang", "Hindi"),
            context_clause=ctx_clause,
        )
        updated_ids: List[int] = []
        for c in overflow:
            cid = int(c["id"])
            new_txt = rewrites.get(cid)
            if new_txt and new_txt != c.get("target_text"):
                c["target_text"] = new_txt
                c["status"] = "dirty"
                updated_ids.append(cid)

        if updated_ids:
            self.save()
            for cid in updated_ids:
                self.synthesize_clip(cid, force=True)
            print(f"[StudioProject] Autofit tightened and re-synthesized {len(updated_ids)} overflow clip(s).")
        return len(updated_ids)
