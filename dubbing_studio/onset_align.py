#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/onset_align.py
=============================
VoiceStudio-aligned speech-onset and speech-end alignment for ASR segments.

Whisper-family ASR models routinely stretch segment `start` backward over
leading silence/music and `end` forward over trailing silence/breaths.
When placed on the separated `speech.wav` stem (`separated_vocals=True`),
`snap_segments_to_speech` scans each `[start, end]` window for sustained voiced
speech (70-400 Hz autocorrelation + RMS energy) and:
  1. Moves `start` forward to just before the real speech onset (keeping a
     short consonant lead).
  2. Pulls `end` back to the last voiced speech frame (+ tail pad).

This eliminates bloated multi-second silent padding inside dialogue slots and
lets `build_surgical_background` keep 100% original audio during real pauses.
"""
from __future__ import annotations

import logging
from typing import Sequence

import numpy as np

logger = logging.getLogger("dubbing_studio.onset_align")

FRAME_S = 0.02
PRE_ROLL_S = 0.05
MIN_SHIFT_S = 0.15
MIN_SEG_DUR_S = 0.35
RELATIVE_THRESHOLD = 0.10
ABS_RMS_FLOOR = 1e-3
SUSTAIN_WINDOW_S = 0.30
SUSTAIN_MIN_S = 0.16
MAX_SNAP_S = 1.5
SKIPPED_AUDIBLE_FRAC = 0.10
SKIPPED_FLOOR_PEAK_FRAC = 0.02

F0_MIN_HZ = 70.0
F0_MAX_HZ = 400.0
VOICING_THRESHOLD = 0.45
VOICED_MIN_S = 0.06
CONSONANT_LEAD_S = 0.15
TAIL_PAD_S = 0.15
_VOICING_BLOCK = 512


def _frame_rms(audio: np.ndarray, frame_len: int) -> np.ndarray:
    n = (len(audio) // frame_len) * frame_len
    if n <= 0:
        return np.zeros(0, dtype=np.float32)
    frames = audio[:n].reshape(-1, frame_len)
    return np.sqrt(np.mean(frames.astype(np.float64) ** 2, axis=1)).astype(np.float32)


def _voiced_frames(x: np.ndarray, sr: int, frame_len: int, n_frames: int) -> np.ndarray:
    if n_frames <= 0:
        return np.zeros(0, dtype=bool)
    win = 2 * frame_len
    lo = max(1, int(sr / F0_MAX_HZ))
    hi = min(win - 2, int(sr / F0_MIN_HZ))
    if hi <= lo:
        return np.zeros(n_frames, dtype=bool)
    need = n_frames * frame_len + frame_len
    data = np.asarray(x[:need], dtype=np.float64)
    if data.size < need:
        data = np.pad(data, (0, need - data.size))
    data = np.concatenate(([data[0]], data[1:] - 0.97 * data[:-1]))
    hann = np.hanning(win)
    nfft = 1 << (win + hi + 1).bit_length()
    w_acf = np.fft.irfft(np.abs(np.fft.rfft(hann, nfft)) ** 2, nfft)[: hi + 1]
    w_norm = w_acf / max(float(w_acf[0]), 1e-12)
    out = np.zeros(n_frames, dtype=bool)
    for b0 in range(0, n_frames, _VOICING_BLOCK):
        b1 = min(n_frames, b0 + _VOICING_BLOCK)
        frames = np.lib.stride_tricks.sliding_window_view(
            data[b0 * frame_len : b1 * frame_len + frame_len], win
        )[::frame_len][: b1 - b0]
        centred = (frames - frames.mean(axis=1, keepdims=True)) * hann
        acf = np.fft.irfft(np.abs(np.fft.rfft(centred, nfft, axis=1)) ** 2, nfft, axis=1)[:, : hi + 1]
        energy = acf[:, :1]
        acf = np.divide(acf, energy, out=np.zeros_like(acf), where=energy > 0)
        corr = acf[:, lo:] / w_norm[lo:]
        out[b0:b1] = corr.max(axis=1) >= VOICING_THRESHOLD
    return out


def _window_frames(audio: np.ndarray, sr: int, start_s: float, end_s: float):
    if sr <= 0 or end_s <= start_s:
        return None
    i0 = max(0, int(start_s * sr))
    i1 = min(len(audio), int(end_s * sr))
    if i1 <= i0:
        return None
    window = audio[i0:i1]
    frame_len = max(1, int(FRAME_S * sr))
    rms = _frame_rms(window, frame_len)
    if rms.size == 0:
        return None
    peak = float(rms.max())
    if peak < ABS_RMS_FLOOR:
        return None
    above = rms >= max(RELATIVE_THRESHOLD * peak, ABS_RMS_FLOOR)
    voiced = _voiced_frames(window, sr, frame_len, rms.size)
    return rms, voiced, above, frame_len / float(sr)


def _region_mostly_silent(audio: np.ndarray, sr: int, start_s: float, end_s: float) -> bool:
    i0 = max(0, int(start_s * sr))
    i1 = min(len(audio), int(end_s * sr))
    if i1 <= i0:
        return True
    rms = _frame_rms(audio[i0:i1], max(1, int(FRAME_S * sr)))
    if rms.size == 0:
        return True
    floor = max(ABS_RMS_FLOOR, SKIPPED_FLOOR_PEAK_FRAC * float(rms.max()))
    return float((rms >= floor).mean()) <= SKIPPED_AUDIBLE_FRAC


def _region_has_voiced_speech(audio: np.ndarray, sr: int, start_s: float, end_s: float) -> bool:
    frames = _window_frames(audio, sr, start_s, end_s)
    if frames is None:
        return False
    _rms, voiced, above, frame_s = frames
    need = max(1, int(round(VOICED_MIN_S / frame_s)))
    return int(np.count_nonzero(voiced & above)) >= need


def _find_onset(audio: np.ndarray, sr: int, start_s: float, end_s: float) -> float | None:
    frames = _window_frames(audio, sr, start_s, end_s)
    if frames is None:
        return None
    _rms, voiced, above, frame_s = frames
    win_f = max(1, int(round(SUSTAIN_WINDOW_S / frame_s)))
    min_f = max(1, int(round(SUSTAIN_MIN_S / frame_s)))
    cs = np.concatenate(([0], np.cumsum(above.astype(np.int32))))
    hi = np.minimum(above.size, np.arange(above.size) + win_f)
    sustained = np.nonzero(above & ((cs[hi] - cs[:-1]) >= min_f))[0]
    if not sustained.size:
        return None

    speech = voiced & above
    v_need = max(1, int(round(VOICED_MIN_S / frame_s)))
    if int(np.count_nonzero(speech)) >= v_need:
        vcs = np.concatenate(([0], np.cumsum(speech.astype(np.int32))))
        v_ok = sustained[(vcs[np.minimum(speech.size, sustained + win_f)] - vcs[sustained]) >= v_need]
        if v_ok.size:
            first = int(v_ok[0])
            lead = max(0, int(round(CONSONANT_LEAD_S / frame_s)))
            k = first
            while k > 0 and first - k < lead and above[k - 1]:
                k -= 1
            return start_s + float(k) * frame_s
    return start_s + float(sustained[0]) * frame_s


def snap_segment_starts(
    segments: Sequence[dict],
    audio: np.ndarray,
    sr: int,
    *,
    min_shift_s: float = MIN_SHIFT_S,
    separated_vocals: bool = True,
) -> int:
    if not separated_vocals or sr <= 0 or audio is None or len(audio) == 0:
        return 0
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    moved = 0
    for seg in segments:
        try:
            start = float(seg.get("start", 0.0))
            end = float(seg.get("end", 0.0))
        except (TypeError, ValueError):
            continue
        if end - start < MIN_SEG_DUR_S + min_shift_s:
            continue
        onset = _find_onset(audio, sr, start, end)
        if onset is None:
            continue
        new_start = max(start, onset - PRE_ROLL_S)
        new_start = min(new_start, end - MIN_SEG_DUR_S)
        shift = new_start - start
        if shift < min_shift_s:
            continue
        if shift > MAX_SNAP_S and not (
            _region_mostly_silent(audio, sr, start, new_start)
            or (
                _region_has_voiced_speech(audio, sr, new_start, end)
                and not _region_has_voiced_speech(audio, sr, start, new_start)
            )
        ):
            continue
        seg["start"] = round(new_start, 3)
        if "start_sec" in seg:
            seg["start_sec"] = seg["start"]
        moved += 1
    return moved


def trim_segment_ends(
    segments: Sequence[dict],
    audio: np.ndarray,
    sr: int,
    *,
    min_shift_s: float = MIN_SHIFT_S,
    separated_vocals: bool = True,
) -> int:
    if not separated_vocals or sr <= 0 or audio is None or len(audio) == 0:
        return 0
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    adjusted = 0
    for seg in segments:
        try:
            start = float(seg.get("start", 0.0))
            end = float(seg.get("end", 0.0))
        except (TypeError, ValueError):
            continue
        if end - start < MIN_SEG_DUR_S + min_shift_s:
            continue
        frames = _window_frames(audio, sr, start, end)
        if frames is None:
            continue
        _rms, voiced, above, frame_s = frames
        speech = voiced & above
        need = max(1, int(round(VOICED_MIN_S / frame_s)))
        if int(np.count_nonzero(speech)) < need:
            continue
        last = int(np.nonzero(speech)[0][-1])
        lead = max(0, int(round(CONSONANT_LEAD_S / frame_s)))
        k = last
        while k + 1 < above.size and k - last < lead and above[k + 1]:
            k += 1
        new_end = start + (k + 1) * frame_s + TAIL_PAD_S
        new_end = max(new_end, start + MIN_SEG_DUR_S)
        if end - new_end < min_shift_s:
            continue
        seg["end"] = round(new_end, 3)
        if "end_sec" in seg:
            seg["end_sec"] = seg["end"]
        adjusted += 1
    return adjusted


def snap_segments_to_speech(
    segments: Sequence[dict],
    audio: np.ndarray,
    sr: int,
    *,
    separated_vocals: bool = True,
) -> int:
    """Trim leading and trailing non-speech from ASR segments on separated vocals."""
    moved = snap_segment_starts(segments, audio, sr, separated_vocals=separated_vocals)
    trimmed = trim_segment_ends(segments, audio, sr, separated_vocals=separated_vocals)
    if moved or trimmed:
        print(f"[OnsetAlign] Snapped {moved} start(s) and trimmed {trimmed} end(s) to real speech onsets.")
    return moved + trimmed
