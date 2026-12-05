#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/dub_qc.py
========================
Second-pass ASR quality control for dubbed clips, adapted from VoiceStudio's `dub_qc.py`.

Uses `tools/whisper_vulkan` (RX 6550M GPU via Vulkan) first, with CPU `faster-whisper`
(`int8`) fallback, to verify synthesized TTS clips against target text and catch
hallucinations, dropped words, or spoken bracketed tags via script-agnostic WER/CER.
"""
from __future__ import annotations

import json
import re
import subprocess
import tempfile
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Dict, List, Optional

_NO_SPACE_SCRIPT = (
    "\u3005-\u3007\u303b"
    "\u3041-\u3096\u3099-\u309f"
    "\u30a1-\u30fa\u30fc-\u30ff"
    "\u3400-\u4dbf"
    "\u4e00-\u9fff"
    "\uf900-\ufaff"
    "\uff66-\uff9f"
    "\U00020000-\U000323af"
    "\u0e01-\u0e3a\u0e40-\u0e4e"
    "\u0e81-\u0ece\u0edc-\u0edf"
    "\u1000-\u103f\u1050-\u108f\u109a-\u109d"
    "\u1780-\u17d3\u17d7\u17dc\u17dd"
)
_TOKEN_RE = re.compile(rf"[{_NO_SPACE_SCRIPT}]|[^\W{_NO_SPACE_SCRIPT}]+")


def _tokens(text: str) -> List[str]:
    text = text or ""
    if text:
        text = unicodedata.normalize("NFC", text).lower().strip()
    if not text:
        return []
    words = _TOKEN_RE.findall(text)
    return words or list(text.replace(" ", ""))


def _edit_distance(a: List[str], b: List[str]) -> int:
    if not a:
        return len(b)
    if not b:
        return len(a)
    prev = list(range(len(b) + 1))
    for i, ta in enumerate(a, 1):
        cur = [i]
        for j, tb in enumerate(b, 1):
            cost = 0 if ta == tb else 1
            cur.append(min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost))
        prev = cur
    return prev[-1]


def word_error_rate(reference: str, hypothesis: str) -> float:
    """Normalized token edit distance in [0.0, 1.0+]."""
    ref = _tokens(reference)
    hyp = _tokens(hypothesis)
    if not ref and not hyp:
        return 0.0
    if not ref:
        return 1.0
    return _edit_distance(ref, hyp) / len(ref)


@dataclass
class SegmentQC:
    seg_id: str
    target_text: str
    recognized_text: str
    drift: float
    flagged: bool
    new_start: Optional[float]
    new_end: Optional[float]


def _overlap(a0: float, a1: float, b0: float, b1: float) -> float:
    return max(0.0, min(a1, b1) - max(a0, b0))


def score_dub(
    dub_segments: List[Dict[str, Any]],
    recognized: List[Dict[str, Any]],
    *,
    drift_threshold: float = 0.55,
    seg_ids: Optional[List[Any]] = None,
) -> List[SegmentQC]:
    results: List[SegmentQC] = []
    for i, seg in enumerate(dub_segments):
        sid = str(seg_ids[i]) if (seg_ids and i < len(seg_ids)) else str(seg.get("id", i))
        s0, s1 = float(seg.get("start", 0.0)), float(seg.get("end", 0.0))
        hits = [
            r for r in recognized
            if _overlap(s0, s1, float(r.get("start", 0.0)), float(r.get("end", 0.0))) > 0
        ]
        hyp = " ".join((r.get("text") or "").strip() for r in hits).strip()
        target = str(seg.get("text") or seg.get("target_text") or "").strip()
        drift = word_error_rate(target, hyp)
        new_start = min((float(r.get("start", 0.0)) for r in hits), default=None)
        new_end = max((float(r.get("end", 0.0)) for r in hits), default=None)
        results.append(SegmentQC(
            seg_id=sid,
            target_text=target,
            recognized_text=hyp,
            drift=round(drift, 3),
            flagged=drift >= drift_threshold,
            new_start=new_start,
            new_end=new_end,
        ))
    return results


def transcribe_for_qc(audio_path: Path, lang_iso: str = "auto") -> List[Dict[str, Any]]:
    """
    Transcribe a dubbed track using `tools/whisper_vulkan` (Vulkan GPU) first,
    falling back to CPU `faster-whisper` (`int8`).
    """
    from .transcriber import _find_vulkan_whisper

    audio_p = Path(audio_path)
    if not audio_p.exists() or audio_p.stat().st_size < 1000:
        return []

    vulkan_cfg = _find_vulkan_whisper()
    if vulkan_cfg is not None:
        cli_exe, model_bin, dev_id = vulkan_cfg
        try:
            with tempfile.TemporaryDirectory(prefix="qc_vk_") as tmpd:
                tmp_dir = Path(tmpd)
                wav_16k = tmp_dir / "qc_16k.wav"
                out_prefix = tmp_dir / "qc_out"
                subprocess.run(
                    [
                        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
                        "-i", str(audio_p), "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav_16k),
                    ],
                    check=True,
                )
                subprocess.run(
                    [
                        str(cli_exe),
                        "-dev", str(dev_id),
                        "-m", str(model_bin),
                        "-l", lang_iso or "auto",
                        "-bs", "1",
                        "-oj",
                        "-of", str(out_prefix),
                        "-f", str(wav_16k),
                    ],
                    capture_output=True,
                    text=True,
                    check=True,
                )
                jdata = json.loads((tmp_dir / "qc_out.json").read_text(encoding="utf-8"))
                segs: List[Dict[str, Any]] = []
                for seg in jdata.get("transcription", []):
                    off = seg.get("offsets") or {}
                    txt = str(seg.get("text", "")).strip()
                    if txt:
                        segs.append({
                            "start": float(off.get("from", 0)) / 1000.0,
                            "end": float(off.get("to", 0)) / 1000.0,
                            "text": txt,
                        })
                if segs:
                    return segs
        except Exception as exc:
            print(f"[DubQC] Vulkan Whisper fallback to CPU faster-whisper ({exc})...")

    try:
        from faster_whisper import WhisperModel

        model = WhisperModel("base", device="cpu", compute_type="int8", cpu_threads=6)
        fw_lang = None if not lang_iso or lang_iso == "auto" else lang_iso
        segments, _ = model.transcribe(str(audio_p), language=fw_lang, beam_size=1, vad_filter=True)
        return [
            {"start": float(s.start), "end": float(s.end), "text": s.text.strip()}
            for s in segments
            if s.text.strip()
        ]
    except Exception as exc:
        print(f"[DubQC] QC ASR unavailable ({exc}); skipping QC.")
        return []
