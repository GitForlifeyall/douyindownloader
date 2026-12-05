#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Verification suite for Dubbing Studio mode (Phases 1-6)."""

import shutil
import sys
from pathlib import Path

import numpy as np
import soundfile as sf

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

ARTIFACTS = ROOT / "tests" / "test_artifacts" / "studio_mode_test"


def _make_voiced_tone(freq_hz: float, dur_sec: float, sr: int = 16000) -> np.ndarray:
    t = np.linspace(0.0, dur_sec, int(sr * dur_sec), endpoint=False, dtype=np.float32)
    # Harmonics make YIN pitch + MFCC clustering realistic
    sig = (
        0.55 * np.sin(2.0 * np.pi * freq_hz * t)
        + 0.25 * np.sin(2.0 * np.pi * (2.0 * freq_hz) * t)
        + 0.12 * np.sin(2.0 * np.pi * (3.0 * freq_hz) * t)
    )
    return (sig * 0.4).astype(np.float32)


def test_all():
    if ARTIFACTS.exists():
        shutil.rmtree(ARTIFACTS, ignore_errors=True)
    ARTIFACTS.mkdir(parents=True, exist_ok=True)

    # 1. Verify imports including pyannote.audio and dashboard server
    import pyannote.audio  # noqa: F401
    from dubbing_studio.separator import AudioStemSeparator
    from dubbing_studio.diarizer import diarize_and_profile_speakers
    from dubbing_studio.studio_project import StudioProject
    from dubbing_studio import studio_renderer  # noqa: F401
    from dubbing_studio import pipeline as dp  # noqa: F401
    from tools import dashboard_server  # noqa: F401

    assert AudioStemSeparator._normalize_demucs_model("htdemucs_max") == "htdemucs_ft"
    assert AudioStemSeparator._normalize_demucs_model("htdemucs_ft") == "htdemucs_ft"

    # 2. Verify diarization + Male/Female detection + ElevenLabs voice mapping
    sr = 16000
    male_a = _make_voiced_tone(112.0, 2.0, sr)
    sil = np.zeros(int(0.4 * sr), dtype=np.float32)
    fem_b = _make_voiced_tone(222.0, 2.0, sr)
    speech = np.concatenate([male_a, sil, fem_b, sil, male_a])
    speech_wav = ARTIFACTS / "speech.wav"
    sf.write(str(speech_wav), speech, sr)

    blocks = [
        {"index": 1, "start": 0.0, "end": 2.0, "text": "Wait, who turned off the power?"},
        {"index": 2, "start": 2.4, "end": 4.4, "text": "I did, check the backup room."},
        {"index": 3, "start": 4.8, "end": 6.8, "text": "We have less than ten seconds!"},
    ]
    tagged, speakers = diarize_and_profile_speakers(
        speech_wav=speech_wav,
        blocks=blocks,
        engine="elevenlabs",
        num_speakers=2,
        force=True,
    )
    assert len(tagged) == 3
    assert len(speakers) == 2
    genders = {s["gender"] for s in speakers.values()}
    voices = {s["voice"] for s in speakers.values()}
    assert genders == {"male", "female"}, f"Expected male & female, got {speakers}"
    assert len(voices) == 2, f"Expected distinct voices, got {voices}"

    # 3. Verify StudioProject CRUD (create, update_speaker, update_clip, split, merge)
    proj_dir = ARTIFACTS / "proj"
    dummy_vid = ARTIFACTS / "src.mp4"
    dummy_vid.write_bytes(b"fake")
    proj = StudioProject.create_or_load(
        project_dir=proj_dir,
        project_id="test_studio",
        title="Test Studio",
        source_video=dummy_vid,
        clean_video=dummy_vid,
        stems={"speech": speech_wav},
        speakers=speakers,
        clips=[
            {"index": 1, "start": 0.0, "end": 2.0, "speaker_id": tagged[0]["speaker_id"], "source_text": "Hello", "target_text": "नमस्ते"},
            {"index": 2, "start": 2.4, "end": 4.4, "speaker_id": tagged[1]["speaker_id"], "source_text": "Stop", "target_text": "रुको"},
        ],
        target_lang="Hindi",
        engine="elevenlabs",
        force=True,
    )
    assert len(proj.data["clips"]) == 2
    proj.update_clip(1, target_text="अरे रुको")
    assert proj.data["clips"][0]["status"] == "dirty"
    parts = proj.split_clip(1)
    assert len(parts) == 2 and len(proj.data["clips"]) == 3
    merged = proj.merge_with_next(1)
    assert len(proj.data["clips"]) == 2 and "अरे" in merged["target_text"]

    # 4. Verify VoiceStudio Word-Level Speaker Re-Split & 1-word blip denoising
    from dubbing_studio.diarizer import resplit_blocks_by_word_speakers
    multi_spk_blocks = [
        {"index": 1, "start": 0.0, "end": 4.0, "text": "Wait right there! Who goes there?"},
        {"index": 2, "start": 4.5, "end": 6.0, "text": "Only me."},
    ]
    words = [
        {"start": 0.0, "end": 0.5, "word": "Wait"},
        {"start": 0.5, "end": 1.0, "word": " right"},
        {"start": 1.0, "end": 1.6, "word": " there!"},
        {"start": 2.2, "end": 2.7, "word": " Who"},
        {"start": 2.7, "end": 3.2, "word": " goes"},
        {"start": 3.2, "end": 3.9, "word": " there?"},
        {"start": 4.5, "end": 5.2, "word": "Only"},
        {"start": 5.2, "end": 5.9, "word": " me."},
    ]
    turns = [
        (0.0, 1.8, "SPEAKER_A"),
        (2.1, 4.0, "SPEAKER_B"),
        (4.4, 6.0, "SPEAKER_A"),
    ]
    resplit = resplit_blocks_by_word_speakers(multi_spk_blocks, turns, words=words)
    assert len(resplit) == 3, f"Expected 3 clips after word-level split, got {resplit}"
    assert resplit[0]["speaker_id"] == "SPEAKER_00" and "Wait right there!" in resplit[0]["text"]
    assert resplit[1]["speaker_id"] == "SPEAKER_01" and "Who goes there?" in resplit[1]["text"]
    assert resplit[2]["speaker_id"] == "SPEAKER_00"

    # 5. Verify VoiceStudio Surgical Background Preservation
    from dubbing_studio.studio_renderer import build_surgical_background, STUDIO_SAMPLE_RATE
    n_tot = STUDIO_SAMPLE_RATE * 4
    orig_sig = np.ones(n_tot, dtype=np.float32) * 0.8
    bed_sig = np.ones(n_tot, dtype=np.float32) * 0.2
    spliced = build_surgical_background(orig_sig, bed_sig, dialogue_intervals=[(1.0, 2.0)], sr=STUDIO_SAMPLE_RATE)
    # Outside dialogue (0.5s): untouched original audio (0.8)
    assert abs(float(spliced[int(0.5 * STUDIO_SAMPLE_RATE)]) - 0.8) < 1e-4
    # Deep inside dialogue (1.5s): Demucs no_vocals bed (0.2)
    assert abs(float(spliced[int(1.5 * STUDIO_SAMPLE_RATE)]) - 0.2) < 1e-4
    # Outside dialogue after (3.0s): untouched original audio (0.8)
    assert abs(float(spliced[int(3.0 * STUDIO_SAMPLE_RATE)]) - 0.8) < 1e-4

    # 6. Verify VoiceStudio Onset Alignment, Underrun Fill, Translation helpers & stems.cpp
    from dubbing_studio.onset_align import snap_segments_to_speech
    sr_oa = 16000
    padded_wav = np.concatenate([
        np.zeros(int(1.0 * sr_oa), dtype=np.float32),
        _make_voiced_tone(150.0, 1.2, sr_oa),
        np.zeros(int(1.0 * sr_oa), dtype=np.float32),
    ])
    oa_segs = [{"start": 0.0, "end": 3.2, "text": "Hello there"}]
    moved_n = snap_segments_to_speech(oa_segs, padded_wav, sr_oa, separated_vocals=True)
    assert moved_n >= 1 and oa_segs[0]["start"] > 0.7 and oa_segs[0]["end"] < 2.6, f"Onset align failed: {oa_segs}"
    fit_sp, fit_warn = proj._compute_clip_timing_fit({"start": 0.0, "end": 3.0, "speed": 1.0}, 2.4, None)
    assert 0.84 <= fit_sp <= 0.86 and fit_warn is False, f"Underrun fill expected ~0.85, got {fit_sp}"

    from dubbing_studio.translator import SRTDubTranslator
    from dubbing_studio.separator import _find_stems_vulkan
    assert SRTDubTranslator.resolve_lang_code_and_name("hi") == ("hi", "Hindi")
    assert SRTDubTranslator._looks_like_target("अरे रुको, सिस्टम बंद हो गया!", "hi") is True
    assert SRTDubTranslator._looks_like_target("System is offline right now", "hi") is False
    assert SRTDubTranslator._refine_output_ok("नमस्ते", "अरे नमस्ते", "hi", "Make it natural") is True
    assert SRTDubTranslator._refine_output_ok("नमस्ते", "Make it natural", "hi", "Make it natural") is False
    assert "[REDACTED_KEY]" in SRTDubTranslator.scrub_provider_error("err sk_1234567890abcdef")
    fp1 = SRTDubTranslator.transcript_fingerprint([{"text": "Hello"}, {"text": "World"}])
    fp2 = SRTDubTranslator.transcript_fingerprint([{"text": "Hello"}, {"text": "World"}])
    assert fp1 == fp2 and len(fp1) == 16
    assert _find_stems_vulkan("htdemucs") is not None

    # 7. Verify FastAPI studio endpoints
    from fastapi.testclient import TestClient
    client = TestClient(dashboard_server.app)
    r = client.get("/api/studio/projects")
    assert r.status_code == 200 and "projects" in r.json()

    print("ALL STUDIO MODE TESTS PASSED")


if __name__ == "__main__":
    test_all()
