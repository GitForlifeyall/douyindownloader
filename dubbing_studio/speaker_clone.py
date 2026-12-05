#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/speaker_clone.py
===============================
Clean per-speaker & per-segment voice-clone reference extraction from isolated
`speech.wav` (`vocals.wav`), adapted from VoiceStudio's `speaker_clone.py`.

Features:
  - Extracts 5-15s clean reference WAVs + aligned `ref_text` per `speaker_id`.
  - Adjacency bleed guard (`ADJACENT_TURN_GUARD_S = 0.3s`) avoids slicing near
    other speakers' boundaries.
  - Short-turn pooling fallback (`>= 0.8s` slices) when a speaker has no long turn.
  - Per-segment reference slicing (`>= 3.0s`) for emotion/prosody-matched cloning.
"""
from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np
import soundfile as sf

logger = logging.getLogger("dubbing_studio.speaker_clone")

MIN_REF_DURATION_S = 5.0
MAX_REF_DURATION_S = 15.0
IDEAL_REF_DURATION_S = 8.0
MIN_SEGMENT_REF_DURATION_S = 3.0
MIN_SLICE_DURATION_S = 1.5
ADJACENT_TURN_GUARD_S = 0.3
FALLBACK_MIN_SLICE_S = 0.8


def _safe_name(speaker_id: str) -> str:
    cleaned = []
    for ch in str(speaker_id).lower():
        if ch.isalnum():
            cleaned.append(ch)
        elif ch in (" ", "-"):
            cleaned.append("_")
    return "".join(cleaned) or "speaker"


def _adjacent_to_other_speaker(
    seg: Dict[str, Any],
    speaker_id: str,
    all_segments: Optional[List[Dict[str, Any]]],
) -> bool:
    if not all_segments:
        return False
    s0 = float(seg.get("start", 0.0))
    s1 = float(seg.get("end", 0.0))
    for other in all_segments:
        if other is seg:
            continue
        if (other.get("speaker_id") or "SPEAKER_00") == speaker_id:
            continue
        o0 = float(other.get("start", 0.0))
        o1 = float(other.get("end", 0.0))
        if max(o0 - s1, s0 - o1) < ADJACENT_TURN_GUARD_S:
            return True
    return False


def _overlaps_other_speaker(seg: Dict[str, Any], all_segments: List[Dict[str, Any]]) -> bool:
    speaker_id = seg.get("speaker_id") or "SPEAKER_00"
    s0 = float(seg.get("start", 0.0))
    s1 = float(seg.get("end", 0.0))
    for other in all_segments:
        if other is seg or (other.get("speaker_id") or "SPEAKER_00") == speaker_id:
            continue
        if min(s1, float(other.get("end", 0.0))) - max(s0, float(other.get("start", 0.0))) > 1e-3:
            return True
    return False


def _guarded_span(
    seg: Dict[str, Any],
    speaker_id: str,
    all_segments: Optional[List[Dict[str, Any]]],
) -> Optional[Tuple[float, float]]:
    s0 = float(seg.get("start", 0.0))
    s1 = float(seg.get("end", 0.0))
    start, end = s0, s1
    for other in all_segments or []:
        if other is seg or (other.get("speaker_id") or "SPEAKER_00") == speaker_id:
            continue
        o0 = float(other.get("start", 0.0))
        o1 = float(other.get("end", 0.0))
        if o1 <= s0 - ADJACENT_TURN_GUARD_S or o0 >= s1 + ADJACENT_TURN_GUARD_S:
            continue
        if o0 <= s0:
            start = max(start, o1 + ADJACENT_TURN_GUARD_S)
        elif o1 >= s1:
            end = min(end, o0 - ADJACENT_TURN_GUARD_S)
        else:
            return None
    return (start, end) if end > start else None


def _text_within(seg: Dict[str, Any], span: Tuple[float, float]) -> Optional[str]:
    words = seg.get("words") or []
    timed = [
        w for w in words
        if isinstance(w, dict)
        and isinstance(w.get("start"), (int, float))
        and isinstance(w.get("end"), (int, float))
    ]
    if not timed or len(timed) != len(words):
        return None
    eps = 1e-6
    kept = [
        str(w.get("text", w.get("word", ""))).strip()
        for w in timed
        if w["start"] >= span[0] - eps and w["end"] <= span[1] + eps
    ]
    return " ".join(t for t in kept if t)


def _pick_short_turn_slices(
    items: List[Tuple[int, Dict[str, Any]]],
    *,
    speaker_id: str,
    all_segments: Optional[List[Dict[str, Any]]],
) -> List[Tuple[int, Dict[str, Any]]]:
    candidates = []
    for idx, seg in items:
        span = _guarded_span(seg, speaker_id, all_segments)
        if span and span[1] - span[0] >= FALLBACK_MIN_SLICE_S:
            trimmed = {**seg, "start": span[0], "end": span[1]}
            if span != (float(seg.get("start", 0.0)), float(seg.get("end", 0.0))):
                trimmed["text"] = _text_within(seg, span)
                if trimmed["text"] == "":
                    continue
            candidates.append((idx, trimmed))
    candidates.sort(key=lambda pair: -(pair[1]["end"] - pair[1]["start"]))
    picked: List[Tuple[int, Dict[str, Any]]] = []
    total = 0.0
    for idx, seg in candidates:
        dur = seg["end"] - seg["start"]
        if total + dur > MAX_REF_DURATION_S and picked:
            continue
        picked.append((idx, seg))
        total += dur
        if total >= IDEAL_REF_DURATION_S:
            break
    if total < MIN_SEGMENT_REF_DURATION_S:
        return []
    picked.sort(key=lambda pair: pair[0])
    return picked


def _pick_reference_slices(
    items: List[Tuple[int, Dict[str, Any]]],
    *,
    speaker_id: Optional[str] = None,
    all_segments: Optional[List[Dict[str, Any]]] = None,
    labels_source: Optional[str] = None,
) -> List[Tuple[int, Dict[str, Any]]]:
    if not items or labels_source == "heuristic":
        return []
    if speaker_id is None:
        speaker_id = items[0][1].get("speaker_id") or "SPEAKER_00"

    def _dur(pair: Tuple[int, Dict[str, Any]]) -> float:
        return max(0.0, float(pair[1].get("end", 0.0)) - float(pair[1].get("start", 0.0)))

    ranked = sorted(
        items,
        key=lambda pair: (
            _adjacent_to_other_speaker(pair[1], speaker_id, all_segments),
            -_dur(pair),
        ),
    )

    picked: List[Tuple[int, Dict[str, Any]]] = []
    total = 0.0
    for idx, seg in ranked:
        dur = _dur((idx, seg))
        if dur < MIN_SLICE_DURATION_S:
            continue
        if total + dur > MAX_REF_DURATION_S and picked:
            continue
        picked.append((idx, seg))
        total += dur
        if total >= IDEAL_REF_DURATION_S:
            break

    if total < MIN_REF_DURATION_S:
        return _pick_short_turn_slices(items, speaker_id=speaker_id, all_segments=all_segments)

    picked.sort(key=lambda pair: pair[0])
    return picked


def _concat_slices(audio: np.ndarray, sr: int, picked: List[Tuple[int, Dict[str, Any]]]) -> np.ndarray:
    parts: List[np.ndarray] = []
    for _, seg in picked:
        start = max(0, int(float(seg.get("start", 0.0)) * sr))
        end = min(audio.size, int(float(seg.get("end", 0.0)) * sr))
        if end <= start:
            continue
        parts.append(audio[start:end])
    if not parts:
        return np.zeros(0, dtype=np.float32)
    gap = np.zeros(int(0.02 * sr), dtype=np.float32)
    out: List[np.ndarray] = []
    for i, part in enumerate(parts):
        if i > 0:
            out.append(gap)
        out.append(part.astype(np.float32, copy=False))
    return np.concatenate(out)


def extract_speaker_clones(
    vocals_path: str | Path,
    segments: List[Dict[str, Any]],
    out_dir: str | Path,
    *,
    labels_source: Optional[str] = None,
) -> Dict[str, Dict[str, Any]]:
    """Build per-speaker clean reference WAVs + aligned `ref_text` from isolated vocals."""
    if labels_source == "heuristic":
        logger.info("speaker_clone: skipping auto-clone extraction on heuristic labels")
        return {}
    vocals_s = str(vocals_path) if vocals_path else ""
    if not vocals_s or not os.path.exists(vocals_s) or not segments:
        return {}
    try:
        audio, sr = sf.read(vocals_s, dtype="float32", always_2d=False)
    except Exception as exc:
        logger.warning("speaker_clone: failed to read %s: %s", vocals_s, exc)
        return {}
    if audio.ndim > 1:
        audio = audio.mean(axis=1)

    by_speaker: Dict[str, List[Tuple[int, Dict[str, Any]]]] = {}
    for idx, seg in enumerate(segments):
        spk = seg.get("speaker_id") or "SPEAKER_00"
        by_speaker.setdefault(spk, []).append((idx, seg))

    out_dir_s = str(out_dir)
    os.makedirs(out_dir_s, exist_ok=True)
    out: Dict[str, Dict[str, Any]] = {}

    for speaker_id, items in by_speaker.items():
        chosen = _pick_reference_slices(
            items,
            speaker_id=speaker_id,
            all_segments=segments,
            labels_source=labels_source,
        )
        if not chosen:
            continue

        ref_audio_np = _concat_slices(audio, sr, chosen)
        if ref_audio_np.size == 0:
            continue

        ref_path = os.path.join(out_dir_s, f"voice_{_safe_name(speaker_id)}.wav")
        try:
            sf.write(ref_path, ref_audio_np, sr)
        except Exception as exc:
            logger.warning("speaker_clone: failed to write %s: %s", ref_path, exc)
            continue

        if any(seg.get("text") is None for _, seg in chosen):
            ref_text = ""
        else:
            ref_text = " ".join((seg.get("text") or "").strip() for _, seg in chosen).strip()
        out[speaker_id] = {
            "ref_audio": str(Path(ref_path).resolve()),
            "ref_text": ref_text,
            "duration": round(float(ref_audio_np.size) / float(sr), 3),
            "source_count": len(chosen),
        }
        print(
            f"[SpeakerClone] {speaker_id}: extracted {out[speaker_id]['duration']:.2f}s "
            f"clean reference from {len(chosen)} turn(s) -> {Path(ref_path).name}"
        )

    return out


def extract_segment_refs(
    vocals_path: str | Path,
    segments: List[Dict[str, Any]],
    out_dir: str | Path,
    *,
    seg_ids: Optional[List[Any]] = None,
) -> Dict[str, Dict[str, Any]]:
    """Cut per-segment clean references (>= 3.0s, non-overlapping) for prosody-matched cloning."""
    vocals_s = str(vocals_path) if vocals_path else ""
    if not vocals_s or not os.path.exists(vocals_s) or not segments:
        return {}
    try:
        audio, sr = sf.read(vocals_s, dtype="float32", always_2d=False)
    except Exception:
        return {}
    if audio.ndim > 1:
        audio = audio.mean(axis=1)

    out_dir_s = str(out_dir)
    os.makedirs(out_dir_s, exist_ok=True)
    out: Dict[str, Dict[str, Any]] = {}
    for i, seg in enumerate(segments):
        seg_id = str(seg_ids[i]) if (seg_ids and i < len(seg_ids)) else str(seg.get("id", f"seg_{i}"))
        start = float(seg.get("start", 0.0))
        end = float(seg.get("end", 0.0))
        if end - start < MIN_SEGMENT_REF_DURATION_S:
            continue
        if _overlaps_other_speaker(seg, segments):
            continue
        s = max(0, int(start * sr))
        e = min(audio.size, int(end * sr))
        if e <= s:
            continue
        clip = audio[s:e].astype(np.float32, copy=False)
        ref_path = os.path.join(out_dir_s, f"seg_ref_{_safe_name(seg_id)}.wav")
        try:
            sf.write(ref_path, clip, sr)
        except Exception:
            continue
        ref_text = str(seg.get("source_text") or seg.get("text_original") or seg.get("text") or "").strip()
        out[seg_id] = {
            "ref_audio": str(Path(ref_path).resolve()),
            "ref_text": ref_text,
            "duration": round(float(clip.size) / float(sr), 3),
        }
    return out
