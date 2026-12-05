#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/fit_planner.py
=============================
Smart Fit planner & FFmpeg DSP safety helpers, adapted from VoiceStudio's `fit_planner.py`.

Reconciles original visual slot durations against natural TTS durations:
  1. Slack absorption into silent gap before next segment (`gap_guard_s = 0.05`).
  2. Underrun fill (`min_audio_rate = 0.85`): gently slows short dubs so mouths don't
     move over dead air.
  3. Mild audio-only compression up to `max_audio_only_rate = 1.2x`.
  4. Geometric 50/50 split between audio speedup (`<= 1.5x`) and video slowdown
     (`<= 2.0x`) when `need > 1.2x`.
  5. Safe `MIN_ATEMPO_S = 0.05` guard and clip-safe PCM scaling (`prevent_clipping`).
"""
from __future__ import annotations

import heapq
import math
from dataclasses import dataclass, field
from typing import Dict, List, Optional, Tuple

import numpy as np

MAX_AUDIO_RATE_HARD = 1.8
UNDERRUN_TOLERANCE = 0.95
MIN_ATEMPO_S = 0.05
_EPS = 1e-9


@dataclass(frozen=True)
class FitParams:
    max_audio_only_rate: float = 1.2
    audio_rate_cap: float = 1.5
    video_slow_cap: float = 2.0
    gap_guard_s: float = 0.05
    allow_video_retime: bool = True
    min_audio_rate: float = 0.85


@dataclass
class SegmentFit:
    index: int
    seg_id: str
    audio_rate: float
    video_ratio: float
    new_start: float
    new_end: float
    orig_start: float
    orig_end: float
    effective_end: float
    status: str
    overflow_s: float


@dataclass
class FitPlan:
    segments: List[SegmentFit] = field(default_factory=list)
    video_plan: List[Dict] = field(default_factory=list)
    total_duration: float = 0.0
    orig_duration: float = 0.0
    params: FitParams = field(default_factory=FitParams)

    @property
    def needs_video_retime(self) -> bool:
        return any(s.video_ratio > 1.0 + 1e-6 for s in self.segments)


def _fit_one(need: float, params: FitParams) -> Tuple[float, float, str]:
    if need <= 1.0 + _EPS:
        if need > _EPS and need < UNDERRUN_TOLERANCE and params.min_audio_rate < 1.0 - _EPS:
            return max(need, params.min_audio_rate), 1.0, "audio_slowed"
        return 1.0, 1.0, "fits"
    if need <= params.max_audio_only_rate + _EPS:
        return need, 1.0, "audio_stretched"
    if not params.allow_video_retime:
        audio_rate = min(need, MAX_AUDIO_RATE_HARD)
        status = "audio_stretched" if audio_rate >= need - _EPS else "overflow_trimmed"
        return audio_rate, 1.0, status
    audio_rate = min(math.sqrt(need), params.audio_rate_cap)
    video_ratio = min(need / audio_rate, params.video_slow_cap)
    if audio_rate * video_ratio >= need - _EPS:
        return audio_rate, video_ratio, "hybrid"
    return audio_rate, video_ratio, "overflow_trimmed"


def _shared_timeline(plan: FitPlan, natural_durs_s: List[float]) -> FitPlan:
    starts: Dict[float, List[Tuple[float, float, int]]] = {}
    boundaries = set()
    for i, segment in enumerate(plan.segments):
        a, b = segment.orig_start, segment.effective_end
        boundaries.update((a, b))
        if b > a:
            starts.setdefault(a, []).append((-segment.video_ratio, b, i))
    points = sorted(boundaries)
    active: List[Tuple[float, float, int]] = []
    cursor = points[0]
    mapped = {points[0]: cursor}
    chunks: List[Dict] = []
    for a, b in zip(points, points[1:]):
        for entry in starts.get(a, ()):
            heapq.heappush(active, entry)
        while active and active[0][1] <= a:
            heapq.heappop(active)
        ratio = -active[0][0] if active else 1.0
        end = cursor + (b - a) * ratio
        if chunks and chunks[-1]["stretch_ratio"] == ratio:
            chunks[-1]["orig_end"] = b
            chunks[-1]["new_end"] = round(end, 4)
        else:
            chunks.append(dict(
                orig_start=a, orig_end=b, new_start=round(cursor, 4),
                new_end=round(end, 4), stretch_ratio=ratio,
            ))
        mapped[b] = end
        cursor = end

    for segment, natural in zip(plan.segments, natural_durs_s):
        start = mapped[segment.orig_start]
        end = mapped[segment.effective_end]
        slot = segment.effective_end - segment.orig_start
        segment.new_start = round(start, 4)
        segment.new_end = round(end, 4)
        segment.video_ratio = round((end - start) / slot, 6) if slot > 0 else 1.0
        overflow = max(0.0, max(0.0, float(natural)) / segment.audio_rate - (end - start))
        segment.overflow_s = round(overflow, 4)
        if overflow > 1e-6:
            segment.status = "overflow_trimmed"
        elif segment.video_ratio > 1.0 + 1e-6:
            segment.status = "hybrid"
        elif segment.audio_rate > 1.0 + 1e-6:
            segment.status = "audio_stretched"
        elif segment.audio_rate < 1.0 - 1e-6:
            segment.status = "audio_slowed"
        else:
            segment.status = "fits"
    plan.video_plan = chunks
    plan.total_duration = round(cursor + max(0.0, plan.orig_duration - points[-1]), 4)
    return plan


def plan_fit(
    segments: List[Dict],
    natural_durs_s: List[float],
    total_dur_s: float,
    params: Optional[FitParams] = None,
) -> FitPlan:
    params = params or FitParams()
    n = len(segments)
    if len(natural_durs_s) != n:
        raise ValueError(f"segments ({n}) and natural_durs_s ({len(natural_durs_s)}) must be parallel")

    plan = FitPlan(params=params, orig_duration=round(float(total_dur_s), 4))
    if n == 0:
        plan.total_duration = round(max(0.0, float(total_dur_s)), 4)
        return plan

    cursor = 0.0
    for i, seg in enumerate(segments):
        start = float(seg["start"])
        end = float(seg["end"])
        natural = max(0.0, float(natural_durs_s[i]))

        if i + 1 < n:
            next_start = float(segments[i + 1]["start"])
            effective_end = max(end, next_start - params.gap_guard_s)
            effective_end = min(max(effective_end, start), max(next_start, end))
        else:
            effective_end = max(end, float(total_dur_s)) if total_dur_s > 0 else end
        slot = max(effective_end - start, 1e-3)

        need = natural / slot if natural > 0 else 0.0
        audio_rate, video_ratio, status = _fit_one(need, params)

        if i == 0:
            cursor = start
        new_start = cursor
        new_end = new_start + slot * video_ratio
        cursor = new_end
        if i + 1 < n:
            cursor += max(0.0, float(segments[i + 1]["start"]) - effective_end)

        stretched = natural / audio_rate if audio_rate > 0 else natural
        overflow_s = max(0.0, stretched - slot * video_ratio)
        if overflow_s <= 1e-6:
            overflow_s = 0.0
        elif status != "overflow_trimmed":
            status = "overflow_trimmed"

        plan.segments.append(SegmentFit(
            index=i,
            seg_id=str(seg.get("id", f"seg_{i}")),
            audio_rate=round(audio_rate, 6),
            video_ratio=round(video_ratio, 6),
            new_start=round(new_start, 4),
            new_end=round(new_end, 4),
            orig_start=round(start, 4),
            orig_end=round(end, 4),
            effective_end=round(effective_end, 4),
            status=status,
            overflow_s=round(overflow_s, 4),
        ))
        plan.video_plan.append({
            "orig_start": round(start, 4),
            "orig_end": round(effective_end, 4),
            "new_start": round(new_start, 4),
            "new_end": round(new_end, 4),
            "stretch_ratio": round(video_ratio, 4),
        })

    last_eff = float(plan.segments[-1].effective_end)
    cursor += max(0.0, float(total_dur_s) - last_eff)
    plan.total_duration = round(max(cursor, float(total_dur_s)), 4)

    covered_until = float("-inf")
    for segment in plan.segments:
        if segment.orig_start < covered_until - _EPS:
            return _shared_timeline(plan, natural_durs_s)
        covered_until = max(covered_until, segment.effective_end)
    return plan


def normalize_clip_safe(samples: np.ndarray) -> np.ndarray:
    """Global peak attenuation (no amplification) to prevent PCM16 clipping."""
    arr = np.nan_to_num(np.asarray(samples, dtype=np.float32), nan=0.0, posinf=1.0, neginf=-1.0)
    peak = float(np.max(np.abs(arr))) if arr.size else 0.0
    if peak > 1.0:
        arr = arr * (0.98 / peak)
    return arr
