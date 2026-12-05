#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
dubbing_studio/studio_renderer.py
=================================
Renders an editable StudioProject into a broadcast-mastered (-14 LUFS) dubbed video:
  1. Synthesizes any pending/dirty clips (preserving cached clips for instant re-renders).
  2. Places every speaker clip at its exact visual timestamp with gentle atempo fitting.
  3. Mixes dubbed dialogue with Meta HTDemucs `no_vocals.wav` (or `sfx + music`) using
     smooth per-turn envelope ducking so original SFX & score breathe naturally.
  4. Burns optional zero-overlap ASS captions and encodes via h264_amf / h264_nvenc / libx264.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np
import soundfile as sf

from .block_aligner import (
    _ffmpeg_has_amf,
    _ffmpeg_has_nvenc,
    _generate_word_synced_movie_ass,
    build_atempo_filter,
    get_media_duration,
    load_detected_margin_v,
)
from .fit_planner import FitParams, MIN_ATEMPO_S, normalize_clip_safe, plan_fit
from .studio_project import STUDIO_SAMPLE_RATE, StudioProject


def _apply_atempo_np(audio: np.ndarray, sr: int, speed: float) -> np.ndarray:
    dur_s = len(audio) / float(sr) if sr > 0 else 0.0
    if abs(speed - 1.0) < 0.02 or audio.size < 100 or dur_s < MIN_ATEMPO_S:
        return audio
    safe_sp = max(0.75, min(1.35, float(speed)))
    import io

    buf = io.BytesIO()
    sf.write(buf, audio, sr, format="WAV")
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "wav", "-i", "pipe:0",
        "-filter:a", build_atempo_filter(safe_sp),
        "-f", "wav", "pipe:1",
    ]
    proc = subprocess.run(cmd, input=buf.getvalue(), stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if proc.returncode == 0 and len(proc.stdout) > 44:
        out_arr, _ = sf.read(io.BytesIO(proc.stdout), dtype="float32")
        if out_arr.ndim > 1:
            out_arr = out_arr.mean(axis=1)
        return out_arr.astype(np.float32)
    return audio


def _smooth_fade(audio: np.ndarray, sr: int, fade_ms: float = 10.0) -> np.ndarray:
    n_fade = min(len(audio) // 4, int(sr * (fade_ms / 1000.0)))
    if n_fade <= 1:
        return audio
    out = audio.copy()
    ramp = np.linspace(0.0, 1.0, n_fade, dtype=np.float32)
    out[:n_fade] *= ramp
    out[-n_fade:] *= ramp[::-1]
    return out


def _load_44k_mono(wav_path: Path, target_samples: int) -> np.ndarray:
    import librosa

    data, sr = sf.read(str(wav_path), dtype="float32", always_2d=True)
    mono = data.mean(axis=1).astype(np.float32)
    if sr != STUDIO_SAMPLE_RATE:
        mono = librosa.resample(mono, orig_sr=sr, target_sr=STUDIO_SAMPLE_RATE).astype(np.float32)
    if len(mono) > target_samples:
        return mono[:target_samples]
    if len(mono) < target_samples:
        return np.pad(mono, (0, target_samples - len(mono)), mode="constant")
    return mono


def _extract_source_audio_44k(video_path: Path, target_samples: int, temp_wav: Path) -> Optional[np.ndarray]:
    """Extract untouched original video audio at 44.1 kHz mono float32, or None if silent/missing."""
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(video_path),
        "-vn", "-ac", "1", "-ar", str(STUDIO_SAMPLE_RATE),
        "-acodec", "pcm_f32le",
        str(temp_wav),
    ]
    res = subprocess.run(cmd, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if res.returncode != 0 or not temp_wav.exists() or temp_wav.stat().st_size < 100:
        return None
    try:
        arr = _load_44k_mono(temp_wav, target_samples)
        return arr
    finally:
        temp_wav.unlink(missing_ok=True)


def _active_speech_intervals(
    speech_wav: Optional[Path],
    frame_ms: float = 25.0,
    abs_floor: float = 0.008,
    min_gap: float = 0.25,
) -> List[tuple[float, float]]:
    """Detect intervals in separated `speech.wav` where original speech actually occurs."""
    if not speech_wav or not Path(speech_wav).exists():
        return []
    try:
        audio, sr = sf.read(str(speech_wav), dtype="float32")
        if audio.ndim > 1:
            audio = audio.mean(axis=1)
        hop = max(1, int(sr * (frame_ms / 1000.0)))
        n_frames = len(audio) // hop
        if n_frames <= 0:
            return []
        rms = np.sqrt(np.mean(audio[: n_frames * hop].reshape(n_frames, hop) ** 2, axis=1))
        thresh = max(abs_floor, 0.05 * float(np.max(rms)))
        active = rms >= thresh
        intervals: List[tuple[float, float]] = []
        in_seg = False
        seg_s = 0.0
        step_s = hop / float(sr)
        for idx, flag in enumerate(active):
            t = idx * step_s
            if flag and not in_seg:
                in_seg = True
                seg_s = max(0.0, t - 0.04)
            elif not flag and in_seg:
                in_seg = False
                seg_e = t + 0.04
                if intervals and seg_s - intervals[-1][1] <= min_gap:
                    intervals[-1] = (intervals[-1][0], seg_e)
                else:
                    intervals.append((seg_s, seg_e))
        if in_seg:
            seg_e = n_frames * step_s
            if intervals and seg_s - intervals[-1][1] <= min_gap:
                intervals[-1] = (intervals[-1][0], seg_e)
            else:
                intervals.append((seg_s, seg_e))
        return intervals
    except Exception:
        return []


def build_surgical_background(
    orig_audio: Optional[np.ndarray],
    bg_bed: np.ndarray,
    dialogue_intervals: List[tuple[float, float]],
    sr: int = STUDIO_SAMPLE_RATE,
    crossfade_ms: float = 10.0,
    merge_gap_sec: float = 0.20,
) -> np.ndarray:
    """
    VoiceStudio-style surgical background preservation:
      - Outside dialogue intervals: keep 100% untouched original audio.
      - Inside dialogue intervals: crossfade cleanly (contained within interval boundaries)
        to the Demucs `no_vocals.wav` bed so original speech is gone while music/SFX stays crisp.
    """
    if orig_audio is None or orig_audio.size != bg_bed.size:
        return bg_bed
    if not dialogue_intervals:
        return orig_audio

    sorted_iv = sorted((max(0.0, float(s)), max(0.0, float(e))) for s, e in dialogue_intervals if e > s)
    if not sorted_iv:
        return orig_audio

    merged: List[List[float]] = [[sorted_iv[0][0], sorted_iv[0][1]]]
    for s, e in sorted_iv[1:]:
        if s - merged[-1][1] <= merge_gap_sec:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])

    n = bg_bed.size
    bed_weight = np.zeros(n, dtype=np.float32)
    fade_n = max(1, int(round(sr * (crossfade_ms / 1000.0))))

    for s, e in merged:
        i0 = max(0, min(n, int(round(s * sr))))
        i1 = max(i0, min(n, int(round(e * sr))))
        if i1 <= i0:
            continue
        bed_weight[i0:i1] = 1.0
        span = i1 - i0
        fn = min(fade_n, span // 2)
        if fn > 1:
            ramp = np.linspace(0.0, 1.0, fn, dtype=np.float32)
            bed_weight[i0 : i0 + fn] = ramp
            bed_weight[i1 - fn : i1] = ramp[::-1]

    return (orig_audio * (1.0 - bed_weight) + bg_bed * bed_weight).astype(np.float32)


def _compute_duck_envelope(dialogue: np.ndarray, sr: int, duck_gain: float = 0.40) -> np.ndarray:
    """Compute smooth 0.40..1.00 background gain curve triggered by dubbed dialogue."""
    win = max(1, int(0.18 * sr))
    env_sq = np.convolve(dialogue * dialogue, np.ones(win, dtype=np.float32) / float(win), mode="same")
    rms = np.sqrt(np.maximum(env_sq, 0.0))
    active = np.clip((rms - 0.008) / 0.025, 0.0, 1.0)
    # Smooth release so background recovers organically between turns
    rel_win = max(1, int(0.35 * sr))
    smooth_active = np.convolve(active, np.ones(rel_win, dtype=np.float32) / float(rel_win), mode="same")
    smooth_active = np.clip(smooth_active * 1.4, 0.0, 1.0)
    return (1.0 - smooth_active * (1.0 - duck_gain)).astype(np.float32)


def render_studio_project(
    project: StudioProject,
    output_video_path: Optional[Path] = None,
    burn_subtitles: bool = True,
    mirror: bool = False,
    watermark: Optional[str] = None,
    bgm_path: Optional[Path] = None,
    bgm_volume: float = 1.0,
    duck_gain: float = 0.42,
    force_synth: bool = False,
    crop_spec_path: Optional[Path] = None,
    autofit: bool = True,
) -> Path:
    """
    Assemble multi-speaker dialogue, surgically splice original audio outside dialogue
    with Demucs `htdemucs_ft` `no_vocals.wav` inside dialogue, master audio,
    and mux final video for a Dubbing Studio project.
    """
    t0 = time.perf_counter()
    project.synthesize_all_clips(force=force_synth)
    if autofit:
        try:
            project.autofit_overflow_clips()
        except Exception as af_err:
            print(f"[StudioRenderer] Autofit notice ({af_err}); keeping synthesized clips.")

    data = project.data
    src_video = Path(data.get("clean_video") or data["source_video"])
    if not src_video.exists():
        src_video = Path(data["source_video"])
    vid_dur = max(1.0, get_media_duration(src_video))
    total_samples = int(round(vid_dur * STUDIO_SAMPLE_RATE))

    out_path = Path(output_video_path) if output_video_path else (
        project.project_dir.parent.parent / f"{data['project_id']}_studio_dubbed.mp4"
    )
    out_path.parent.mkdir(parents=True, exist_ok=True)

    # 1. Build per-turn timeline audio track using Smart Fit planner (slack + underrun fill)
    clips_list = [c for c in data.get("clips", []) if c.get("clip_wav") and Path(c["clip_wav"]).exists()]
    natural_durs: List[float] = []
    loaded_clips: List[tuple[Dict[str, Any], np.ndarray]] = []
    for clip in clips_list:
        clip_audio, clip_sr = sf.read(clip["clip_wav"], dtype="float32")
        if clip_audio.ndim > 1:
            clip_audio = clip_audio.mean(axis=1)
        if clip_sr != STUDIO_SAMPLE_RATE:
            import librosa
            clip_audio = librosa.resample(clip_audio, orig_sr=clip_sr, target_sr=STUDIO_SAMPLE_RATE).astype(np.float32)
        loaded_clips.append((clip, clip_audio))
        natural_durs.append(len(clip_audio) / float(STUDIO_SAMPLE_RATE))

    fit_plan = plan_fit(
        clips_list,
        natural_durs,
        vid_dur,
        FitParams(allow_video_retime=False),
    )

    dialogue_buf = np.zeros(total_samples, dtype=np.float32)
    aligned_plan: List[Dict[str, Any]] = []
    cursor_sample = 0

    for (clip, clip_audio), seg_fit in zip(loaded_clips, fit_plan.segments):
        fit_speed = float(clip.get("fit_speed") or seg_fit.audio_rate or 1.0)
        clip_audio = _apply_atempo_np(clip_audio, STUDIO_SAMPLE_RATE, fit_speed)
        clip_audio = _smooth_fade(clip_audio, STUDIO_SAMPLE_RATE, fade_ms=10.0)

        target_start_sample = max(cursor_sample, int(round(float(clip["start"]) * STUDIO_SAMPLE_RATE)))
        if target_start_sample >= total_samples:
            continue

        avail_samples = total_samples - target_start_sample
        if len(clip_audio) > avail_samples:
            clip_audio = _smooth_fade(clip_audio[:avail_samples], STUDIO_SAMPLE_RATE, fade_ms=12.0)

        end_sample = target_start_sample + len(clip_audio)
        dialogue_buf[target_start_sample:end_sample] += clip_audio
        cursor_sample = end_sample + int(0.03 * STUDIO_SAMPLE_RATE)

        aligned_plan.append({
            "index": int(clip.get("index", clip["id"])),
            "raw_start": target_start_sample / float(STUDIO_SAMPLE_RATE),
            "raw_end": end_sample / float(STUDIO_SAMPLE_RATE),
            "text": clip.get("target_text", ""),
            "speaker_id": clip.get("speaker_id", "SPEAKER_00"),
        })

    # Clip-safe peak attenuation (no amplification)
    dialogue_buf = normalize_clip_safe(dialogue_buf)

    # 2. Load non-vocal stem (`no_vocals.wav` from Meta HTDemucs `htdemucs_ft`) and splice surgically
    #    with untouched original video audio outside dialogue intervals.
    stems = data.get("stems", {})
    bg_bed = np.zeros(total_samples, dtype=np.float32)
    no_vocals_p = Path(stems["no_vocals"]) if stems.get("no_vocals") else None
    sfx_p = Path(stems["sfx"]) if stems.get("sfx") else None
    music_p = Path(stems["music"]) if stems.get("music") else None

    if no_vocals_p and no_vocals_p.exists():
        bg_bed += _load_44k_mono(no_vocals_p, total_samples)
    else:
        if sfx_p and sfx_p.exists():
            bg_bed += _load_44k_mono(sfx_p, total_samples)
        if music_p and music_p.exists():
            bg_bed += _load_44k_mono(music_p, total_samples)

    orig_src_video = Path(data.get("source_video") or src_video)
    orig_audio = _extract_source_audio_44k(
        orig_src_video,
        total_samples,
        project.project_dir / "_tmp_orig_44k.wav",
    )
    speech_p = Path(stems["speech"]) if stems.get("speech") else None
    speech_iv = _active_speech_intervals(speech_p)
    if speech_iv:
        dialogue_intervals: List[tuple[float, float]] = speech_iv + [
            (float(p["raw_start"]), float(p["raw_end"])) for p in aligned_plan
        ]
    else:
        dialogue_intervals = [
            (float(p["raw_start"]), float(p["raw_end"])) for p in aligned_plan
        ] or [
            (float(c["start"]), float(c["end"])) for c in data.get("clips", [])
        ]
    bg_mix = build_surgical_background(
        orig_audio=orig_audio,
        bg_bed=bg_bed,
        dialogue_intervals=dialogue_intervals,
        sr=STUDIO_SAMPLE_RATE,
        crossfade_ms=10.0,
        merge_gap_sec=0.20,
    )

    if bgm_path and Path(bgm_path).exists():
        # Loop optional royalty-free BGM to fill duration
        import librosa
        b_arr, b_sr = sf.read(str(bgm_path), dtype="float32", always_2d=True)
        b_mono = b_arr.mean(axis=1).astype(np.float32)
        if b_sr != STUDIO_SAMPLE_RATE:
            b_mono = librosa.resample(b_mono, orig_sr=b_sr, target_sr=STUDIO_SAMPLE_RATE).astype(np.float32)
        if len(b_mono) > 0:
            reps = int(np.ceil(total_samples / float(len(b_mono))))
            tiled = np.tile(b_mono, reps)[:total_samples]
            bg_mix += tiled * (0.16 * float(bgm_volume))

    duck_env = _compute_duck_envelope(dialogue_buf, STUDIO_SAMPLE_RATE, duck_gain=duck_gain)
    mixed_raw = dialogue_buf + (bg_mix * duck_env)

    # Soft peak safety (clip-safe)
    mixed_raw = normalize_clip_safe(mixed_raw)

    dialogue_wav = project.project_dir / "studio_dialogue.wav"
    mixed_raw_wav = project.project_dir / "studio_mix_raw.wav"
    mastered_wav = project.project_dir / "studio_master_14lufs.wav"
    sf.write(str(dialogue_wav), dialogue_buf, STUDIO_SAMPLE_RATE)
    sf.write(str(mixed_raw_wav), mixed_raw, STUDIO_SAMPLE_RATE)

    # 2b. Second-pass ASR QC (tools/whisper_vulkan primary, CPU faster-whisper fallback)
    if aligned_plan:
        try:
            from .dub_qc import score_dub, transcribe_for_qc
            from .studio_project import _lang_to_iso

            qc_lang = _lang_to_iso(data.get("target_lang", "Hindi"))
            rec_segs = transcribe_for_qc(dialogue_wav, lang_iso=qc_lang)
            if rec_segs:
                qc_input = [
                    {"id": p["index"], "start": p["raw_start"], "end": p["raw_end"], "text": p["text"]}
                    for p in aligned_plan
                ]
                qc_report = score_dub(qc_input, rec_segs)
                flagged = [q for q in qc_report if q.flagged]
                qc_json = project.project_dir / "dub_qc_report.json"
                qc_json.write_text(
                    json.dumps([q.__dict__ for q in qc_report], ensure_ascii=False, indent=2),
                    encoding="utf-8",
                )
                print(f"[DubQC] Verified {len(qc_report)} clip(s); flagged={len(flagged)} -> {qc_json.name}")
        except Exception as qc_err:
            print(f"[DubQC] QC check skipped ({qc_err}).")

    # Broadcast -14 LUFS mastering via FFmpeg loudnorm
    subprocess.run(
        [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
            "-i", str(mixed_raw_wav),
            "-af", "loudnorm=I=-14:TP=-1.5:LRA=11",
            "-ar", "44100", "-ac", "2",
            str(mastered_wav),
        ],
        check=True,
    )

    # 3. Determine video dimensions & filtergraph
    ratio = (data.get("ratio") or "reel").lower()
    is_movie = bool(data.get("movie", False))
    probe_v = subprocess.run(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", str(src_video)],
        capture_output=True, text=True, check=True,
    )
    v_streams = json.loads(probe_v.stdout).get("streams", [{}])
    src_w = int(v_streams[0].get("width", 1080))
    src_h = int(v_streams[0].get("height", 1920))

    if ratio == "square":
        target_w, target_h = 1080, 1080
    elif is_movie or src_w > src_h:
        target_w, target_h = 1080, 1920
    else:
        target_w, target_h = src_w, src_h

    vf_parts: List[str] = []
    if crop_spec_path and Path(crop_spec_path).exists():
        try:
            spec = json.loads(Path(crop_spec_path).read_text(encoding="utf-8"))
            crop_f = spec.get("crop_filter")
            if crop_f:
                vf_parts.append(crop_f)
        except Exception:
            pass

    if mirror:
        vf_parts.append("hflip")

    # Aspect ratio canvas formatting
    if (target_w, target_h) == (1080, 1920) and (src_w > src_h or is_movie):
        vf_parts.append(
            "split=2[bg][fg];"
            "[bg]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,boxblur=25:5[bg_b];"
            "[fg]scale=1080:-2:force_original_aspect_ratio=decrease[fg_s];"
            "[bg_b][fg_s]overlay=(W-w)/2:(H-h)/2"
        )
    elif (target_w, target_h) == (1080, 1080) and (src_w != 1080 or src_h != 1080):
        vf_parts.append("scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080")

    # 4. Generate ASS captions (relative POSIX path for Windows FFmpeg filter safety)
    ass_path = project.project_dir / "studio_captions.ass"
    if burn_subtitles and aligned_plan:
        margin_v = load_detected_margin_v(src_video)
        _generate_word_synced_movie_ass(
            aligned_voice_wav=dialogue_wav,
            aligned_plan=aligned_plan,
            ass_path=ass_path,
            uniform_audio_tempo=1.0,
            target_lang=data.get("target_lang", "Hindi"),
            target_w=target_w,
            target_h=target_h,
            margin_v=margin_v,
            ratio=ratio,
        )
        rel_ass = os.path.relpath(ass_path, Path.cwd()).replace("\\", "/")
        fonts_dir = Path(__file__).resolve().parent.parent / "assets" / "fonts"
        if fonts_dir.exists():
            rel_fonts = os.path.relpath(fonts_dir, Path.cwd()).replace("\\", "/")
            vf_parts.append(f"subtitles='{rel_ass}':fontsdir='{rel_fonts}'")
        else:
            vf_parts.append(f"subtitles='{rel_ass}'")

    # Choose encoder: AMD AMF -> NVIDIA NVENC -> libx264
    if _ffmpeg_has_amf():
        v_codec = ["-c:v", "h264_amf", "-quality", "quality", "-rc", "cqp", "-qp_i", "19", "-qp_p", "20"]
    elif _ffmpeg_has_nvenc():
        v_codec = ["-c:v", "h264_nvenc", "-preset", "p5", "-cq", "19"]
    else:
        v_codec = ["-c:v", "libx264", "-preset", "medium", "-crf", "19"]

    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(src_video),
        "-i", str(mastered_wav),
        "-map", "0:v:0",
        "-map", "1:a:0",
    ]
    if vf_parts:
        # Join filter chain: if split/overlay complex graph is present, use -filter_complex on [0:v]
        if any("split=2" in p for p in vf_parts):
            pre = [p for p in vf_parts if "split=2" not in p and not p.startswith("subtitles=")]
            mid = [p for p in vf_parts if "split=2" in p]
            post = [p for p in vf_parts if p.startswith("subtitles=")]
            chain = []
            cur_label = "[0:v]"
            if pre:
                chain.append(f"{cur_label}{','.join(pre)}[v_pre]")
                cur_label = "[v_pre]"
            # Replace split=2 input
            split_expr = mid[0].replace("split=2", f"{cur_label}split=2", 1) + "[v_mid]"
            chain.append(split_expr)
            cur_label = "[v_mid]"
            if post:
                chain.append(f"{cur_label}{','.join(post)}[v_out]")
                cur_label = "[v_out]"
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-i", str(src_video),
                "-i", str(mastered_wav),
                "-filter_complex", ";".join(chain),
                "-map", cur_label,
                "-map", "1:a:0",
            ]
        else:
            cmd.extend(["-vf", ",".join(vf_parts)])

    cmd.extend(v_codec)
    cmd.extend([
        "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "192k",
        "-shortest",
        "-movflags", "+faststart",
        str(out_path),
    ])

    print(f"[StudioRenderer] Muxing final dubbed video -> {out_path.name}...")
    subprocess.run(cmd, check=True)

    if watermark and out_path.exists():
        from .watermark import apply_watermark_to_video
        wm_tmp = out_path.with_name(f"{out_path.stem}_wmtmp.mp4")
        apply_watermark_to_video(out_path, wm_tmp, watermark.strip(), work_dir=project.project_dir)
        wm_tmp.replace(out_path)

    data["final_video"] = str(out_path.resolve())
    project.save()
    print(f"[StudioRenderer] Complete in {time.perf_counter() - t0:.1f}s -> {out_path}")
    return out_path
