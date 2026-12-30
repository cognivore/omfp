#!/usr/bin/env python3
"""Unit and loopback HTTP tests for whisper_mlx_worker.py and whisper_mlx_server.py."""

from __future__ import annotations

import base64
import contextlib
from dataclasses import dataclass
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import types
import unittest
from unittest import mock
from urllib.error import HTTPError
from urllib.request import Request, urlopen

_PY_DIR = str((Path(__file__).resolve().parent / "../../src/voice/python").resolve())
if _PY_DIR not in sys.path:
    sys.path.insert(0, _PY_DIR)

import whisper_mlx_server as srv  # noqa: E402
import whisper_mlx_worker as worker  # noqa: E402


@dataclass(frozen=True)
class FakeEnvironment:
    """Deterministic stand-in for the installed diarization packages of a worker."""

    nemotron: str | None = None
    pyannote: bool = False

    def nemotron_runtime(self, backend: str) -> str | None:
        del backend
        return self.nemotron

    def pyannote_installed(self) -> bool:
        return self.pyannote


def never_resolve_token(_path: str | None) -> str:
    raise AssertionError("a HuggingFace token must not be requested for Nemotron 3 Diarization")


class TestPlatformAndToken(unittest.TestCase):
    def test_apple_silicon_guard(self) -> None:
        self.assertTrue(worker.is_apple_silicon("Darwin", "arm64"))
        self.assertFalse(worker.is_apple_silicon("Darwin", "x86_64"))
        self.assertFalse(worker.is_apple_silicon("Linux", "x86_64"))
        self.assertFalse(worker.is_apple_silicon("Linux", "aarch64"))
        worker.require_apple_silicon("Darwin", "arm64")
        with self.assertRaises(worker.PlatformError) as ctx:
            worker.require_apple_silicon("Linux", "x86_64")
        self.assertEqual(ctx.exception.code, "unsupported_platform")
        self.assertIn("Apple Silicon MacBook", ctx.exception.message)

    def test_gpu_model_alias_and_cuda_precision_selection(self) -> None:
        self.assertEqual(
            worker.resolve_model_for_backend("mlx-community/whisper-large-v3-mlx", "mlx"),
            "mlx-community/whisper-large-v3-mlx",
        )
        self.assertEqual(
            worker.resolve_model_for_backend("mlx-community/whisper-large-v3-mlx", "cuda"),
            "large-v3",
        )
        self.assertEqual(
            worker.resolve_model_for_backend("mlx-community/whisper-large-v3-mlx", "rocm"),
            "large-v3",
        )
        # Older Pascal/Maxwell GPU or low-VRAM laptop GPU -> int8_float16 to fit full large-v3 cleanly
        self.assertEqual(worker.select_cuda_compute_type(8192, "6.1"), "int8_float16")
        self.assertEqual(worker.select_cuda_compute_type(4096, "7.5"), "int8_float16")
        # Turing/Ampere+ with >= 6 GB VRAM -> float16
        self.assertEqual(worker.select_cuda_compute_type(8192, "7.5"), "float16")
        # CPU-only host rejected by require_gpu
        with self.assertRaises(worker.PlatformError) as err:
            worker.require_gpu(worker.GpuInfo(available=False, backend="none", name="CPU-only"))
        self.assertEqual(err.exception.code, "unsupported_platform")

    def test_hf_token_resolution_order_and_zero_leak(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            cache_file = home / ".cache" / "huggingface" / "token"
            cache_file.parent.mkdir(parents=True, exist_ok=True)
            cache_file.write_text("hf_from_cache\n", encoding="utf-8")

            # 1. HF_TOKEN env wins.
            tok = worker.resolve_hf_token(
                env={"HF_TOKEN": "hf_from_env"},
                home=home,
                rageveil_runner=lambda _p: (0, "hf_from_rageveil\n", ""),
            )
            self.assertEqual(tok, "hf_from_env")

            # 2. Rageveil wins over cache when HF_TOKEN absent.
            seen_paths: list[str] = []

            def fake_rageveil(entry: str) -> tuple[int, str, str]:
                seen_paths.append(entry)
                return (0, "hf_from_rageveil_secret\n", "")

            tok2 = worker.resolve_hf_token(env={}, home=home, rageveil_runner=fake_rageveil)
            self.assertEqual(tok2, "hf_from_rageveil_secret")
            self.assertEqual(seen_paths, [worker.DEFAULT_HF_RAGEVEIL_PATH])

            # 3. Cache file fallback when rageveil fails.
            tok3 = worker.resolve_hf_token(
                env={},
                home=home,
                rageveil_runner=lambda _p: (1, "", "not found"),
            )
            self.assertEqual(tok3, "hf_from_cache")

            # 4. Clear error when all sources are absent, without leaking secrets.
            cache_file.unlink()
            with self.assertRaises(worker.MissingHfTokenError) as err:
                worker.resolve_hf_token(
                    "custom/hf/path",
                    env={},
                    home=home,
                    rageveil_runner=lambda _p: (1, "", "locked"),
                )
            self.assertIn("custom/hf/path", err.exception.message)
            self.assertIn("pyannote/speaker-diarization-community-1", err.exception.message)


class TestAlignmentAndEngine(unittest.TestCase):
    def test_parallel_diarization_and_segment_alignment(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "meeting.m4a"
            audio.write_bytes(b"fake-m4a-data")

            started = {"whisper": 0.0, "diarize": 0.0}
            barrier = threading.Barrier(2, timeout=2.0)

            def fake_whisper(audio_path: str, **kwargs: object) -> dict[str, object]:
                self.assertEqual(audio_path, str(audio))
                self.assertEqual(kwargs["model"], worker.DEFAULT_WHISPER_MODEL)
                started["whisper"] = time.monotonic()
                barrier.wait()
                return {
                    "language": "en",
                    "text": "Hello everyone. Let us begin.",
                    "segments": [
                        {"start": 0.0, "end": 2.0, "text": " Hello everyone."},
                        {"start": 2.2, "end": 4.5, "text": " Let us begin."},
                    ],
                }

            def fake_diarize(audio_path: str, **kwargs: object) -> list[tuple[float, float, str]]:
                self.assertEqual(audio_path, str(audio))
                self.assertEqual(kwargs["hf_token"], "hf_secret_never_printed")
                started["diarize"] = time.monotonic()
                barrier.wait()
                return [
                    (0.0, 2.1, "SPEAKER_00"),
                    (2.1, 5.0, "SPEAKER_01"),
                ]

            engine = worker.WhisperMlxEngine(
                default_diarization_model=worker.DEFAULT_PYANNOTE_MODEL,
                transcribe_fn=fake_whisper,
                diarize_fn=fake_diarize,
                token_resolver=lambda _p: "hf_secret_never_printed",
                enforce_apple_silicon=False,
            )
            res = engine.transcribe(str(audio), diarize=True, fmt="timestamped")
            # Both ran concurrently past the barrier.
            self.assertGreater(started["whisper"], 0.0)
            self.assertGreater(started["diarize"], 0.0)

            self.assertTrue(res["diarized"])
            self.assertEqual(res["model"], worker.DEFAULT_WHISPER_MODEL)
            self.assertEqual(res["diarizationModel"], worker.DEFAULT_PYANNOTE_MODEL)
            self.assertEqual(res["diarizationRuntime"], "pyannote.audio")
            self.assertNotIn("diarizationFallback", res)
            self.assertEqual(res["language"], "en")
            self.assertEqual(res["durationSeconds"], 4.5)
            self.assertEqual(len(res["speakers"]), 2)
            self.assertNotIn("hf_secret_never_printed", json.dumps(res))

            s0 = res["speakers"]["SPEAKER_00"]
            s1 = res["speakers"]["SPEAKER_01"]
            self.assertIn(f"[00:00.000 --> 00:02.000] {s0}: Hello everyone.", res["formatted"])
            self.assertIn(f"[00:02.200 --> 00:04.500] {s1}: Let us begin.", res["formatted"])

    def test_word_level_alignment_merges_same_speaker_spans(self) -> None:
        segments = [
            {
                "start": 0.0,
                "end": 3.0,
                "text": "Hi there thanks",
                "words": [
                    {"start": 0.0, "end": 0.8, "word": " Hi"},
                    {"start": 0.8, "end": 1.5, "word": " there"},
                    {"start": 1.8, "end": 2.9, "word": " thanks"},
                ],
            }
        ]
        turns = [(0.0, 1.6, "SPEAKER_00"), (1.7, 3.0, "SPEAKER_01")]
        aligned = worker.align_segments(segments, turns, word_level=True)
        self.assertEqual(len(aligned), 2)
        self.assertEqual(aligned[0]["speaker"], "SPEAKER_00")
        self.assertEqual(aligned[0]["text"].strip(), "Hi there")
        self.assertEqual(aligned[1]["speaker"], "SPEAKER_01")
        self.assertEqual(aligned[1]["text"].strip(), "thanks")

    def test_word_level_spans_stay_inside_their_whisper_segment(self) -> None:
        segments = [
            {
                "start": 0.0,
                "end": 2.0,
                "text": " One two",
                "words": [{"start": 0.0, "end": 0.9, "word": " One"}, {"start": 1.0, "end": 1.9, "word": " two"}],
            },
            {
                "start": 2.0,
                "end": 4.0,
                "text": " three four",
                "words": [{"start": 2.0, "end": 2.9, "word": " three"}, {"start": 3.0, "end": 3.9, "word": " four"}],
            },
        ]
        turns = [(0.0, 3.0, "SPEAKER_00"), (3.0, 4.0, "SPEAKER_01")]
        aligned = worker.align_segments(segments, turns, word_level=True)
        # One speaker across two segments keeps both timestamps; a change inside a segment splits it.
        self.assertEqual(
            [(seg["start"], seg["end"], seg["text"].strip(), seg["speaker"]) for seg in aligned],
            [
                (0.0, 1.9, "One two", "SPEAKER_00"),
                (2.0, 2.9, "three", "SPEAKER_00"),
                (3.0, 3.9, "four", "SPEAKER_01"),
            ],
        )

    def test_speech_just_outside_a_turn_joins_the_nearest_turn(self) -> None:
        turns = [(0.0, 2.0, "SPEAKER_00"), (5.0, 8.0, "SPEAKER_01")]
        segments = [
            {"start": 2.2, "end": 2.6, "text": " right."},  # 0.2 s after SPEAKER_00, 2.4 s before SPEAKER_01
            {"start": 4.3, "end": 4.9, "text": " Well,"},  # 0.1 s before SPEAKER_01
            {"start": 3.2, "end": 3.6, "text": " (cough)"},  # more than a second from both
            {"start": 9.0, "end": 9.0, "text": " ok"},  # a point exactly one second after SPEAKER_01
            {"start": 6.0, "end": 6.0, "text": " mm"},  # a point inside SPEAKER_01
        ]
        speakers = [seg["speaker"] for seg in worker.align_segments(segments, turns)]
        self.assertEqual(speakers, ["SPEAKER_00", "SPEAKER_01", "Unknown", "SPEAKER_01", "SPEAKER_01"])
        # Equally near turns (a quarter second each side, exact in binary): the earlier one.
        tie = worker.align_segments([{"start": 3.0, "end": 4.0, "text": " hm"}], [(2.5, 2.75, "A"), (4.25, 5.0, "B")])
        self.assertEqual(tie[0]["speaker"], "A")
        # Overlap always beats nearness, and the tolerance can be turned off.
        both = worker.align_segments([{"start": 1.9, "end": 2.6, "text": " yes"}], turns)
        self.assertEqual(both[0]["speaker"], "SPEAKER_00")
        strict = worker.align_segments(segments[:1], turns, nearest_turn_seconds=-1.0)
        self.assertEqual(strict[0]["speaker"], "Unknown")

    def test_plain_stt_never_requests_hf_token(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "note.wav"
            audio.write_bytes(b"RIFF0000")

            def fail_if_called(_path: str | None) -> str:
                raise AssertionError("HF token must not be requested when diarize=False")

            engine = worker.WhisperMlxEngine(
                transcribe_fn=lambda _p, **_kw: {
                    "language": "en",
                    "text": "Quick dictation",
                    "segments": [{"start": 0.0, "end": 1.2, "text": "Quick dictation"}],
                },
                token_resolver=fail_if_called,
                enforce_apple_silicon=False,
            )
            res = engine.transcribe(str(audio), diarize=False)
            self.assertFalse(res["diarized"])
            self.assertEqual(res["formatted"], "Quick dictation")
            self.assertNotIn("speakers", res)

    def test_pyannote_403_maps_to_auth_rejected_without_leaking_token(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "call.mp3"
            audio.write_bytes(b"ID3")

            def bad_diarize(_p: str, **_kw: object) -> list[tuple[float, float, str]]:
                raise RuntimeError("403 Forbidden: gated repo")

            engine = worker.WhisperMlxEngine(
                default_diarization_model=worker.DEFAULT_PYANNOTE_MODEL,
                transcribe_fn=lambda _p, **_kw: {"text": "ok", "segments": []},
                diarize_fn=bad_diarize,
                token_resolver=lambda _p: "hf_super_secret",
                enforce_apple_silicon=False,
            )
            with self.assertRaises(worker.AuthRejectedError) as err:
                engine.transcribe(str(audio), diarize=True)
            self.assertEqual(err.exception.code, "hf_auth_rejected")
            self.assertNotIn("hf_super_secret", err.exception.message)


class TestDiarizerChoice(unittest.TestCase):
    def test_model_family_and_backend_specific_weights(self) -> None:
        self.assertEqual(worker.DEFAULT_DIARIZATION_MODEL, "nvidia/Nemotron-3-Diarization")
        self.assertEqual(worker.diarization_family("nvidia/Nemotron-3-Diarization"), "nemotron")
        self.assertEqual(worker.diarization_family("mlx-community/Nemotron-3-Diarization"), "nemotron")
        self.assertEqual(worker.diarization_family("/srv/model-backups/Nemotron-3-Diarization/"), "nemotron")
        self.assertEqual(worker.diarization_family("pyannote/speaker-diarization-community-1"), "pyannote")
        # Any other pipeline id keeps reaching pyannote, as before Nemotron became the default.
        self.assertEqual(worker.diarization_family("acme/meeting-diarizer"), "pyannote")

        self.assertEqual(
            worker.resolve_nemotron_model("nvidia/Nemotron-3-Diarization", "mlx-audio"),
            "mlx-community/Nemotron-3-Diarization",
        )
        self.assertEqual(
            worker.resolve_nemotron_model("mlx-community/Nemotron-3-Diarization", "transformers"),
            "nvidia/Nemotron-3-Diarization",
        )
        self.assertEqual(
            worker.resolve_nemotron_model("/srv/model-backups/Nemotron-3-Diarization", "transformers"),
            "/srv/model-backups/Nemotron-3-Diarization",
        )

    def test_nemotron_serves_requests_within_its_eight_speakers(self) -> None:
        self.assertEqual(
            worker.choose_diarizer(worker.DEFAULT_DIARIZATION_MODEL, None, "mlx-audio"),
            worker.UseNemotron(model="mlx-community/Nemotron-3-Diarization", runtime="mlx-audio"),
        )
        self.assertEqual(
            worker.choose_diarizer(worker.DEFAULT_DIARIZATION_MODEL, worker.NEMOTRON_MAX_SPEAKERS, "transformers"),
            worker.UseNemotron(model="nvidia/Nemotron-3-Diarization", runtime="transformers"),
        )

    def test_more_than_eight_speakers_needs_pyannote(self) -> None:
        choice = worker.choose_diarizer(worker.DEFAULT_DIARIZATION_MODEL, 9, "mlx-audio")
        self.assertIsInstance(choice, worker.UsePyannote)
        self.assertEqual(choice.model, worker.DEFAULT_PYANNOTE_MODEL)
        self.assertEqual(choice.fallback.reason, "speaker_limit")
        self.assertEqual(choice.fallback.requested_model, worker.DEFAULT_DIARIZATION_MODEL)
        self.assertIn("at most 8 speakers", choice.fallback.message)
        self.assertIn("numSpeakers is 9", choice.fallback.message)

    def test_missing_nemotron_runtime_needs_pyannote(self) -> None:
        choice = worker.choose_diarizer(worker.DEFAULT_DIARIZATION_MODEL, 2, None)
        self.assertIsInstance(choice, worker.UsePyannote)
        self.assertEqual(choice.model, worker.DEFAULT_PYANNOTE_MODEL)
        self.assertEqual(choice.fallback.reason, "runtime_missing")
        self.assertIn("mlx-audio", choice.fallback.message)
        self.assertIn("transformers", choice.fallback.message)

    def test_configured_pyannote_is_a_choice_not_a_fallback(self) -> None:
        self.assertEqual(
            worker.choose_diarizer("pyannote/speaker-diarization-community-1", 3, "mlx-audio"),
            worker.UsePyannote(model="pyannote/speaker-diarization-community-1", fallback=None),
        )


class TestSpeakerTurns(unittest.TestCase):
    def test_checked_turns_keep_valid_activity_and_skip_empty_spans(self) -> None:
        turns = worker.checked_speaker_turns(
            [(0.0, 1.5, "SPEAKER_00"), (2.0, 2.0, "SPEAKER_01"), (3, 4, "SPEAKER_01")],
            source="test model",
        )
        self.assertEqual(
            turns,
            [worker.SpeakerTurn(0.0, 1.5, "SPEAKER_00"), worker.SpeakerTurn(3.0, 4.0, "SPEAKER_01")],
        )
        self.assertEqual(worker.checked_speaker_turns([], source="test model"), [])

    def test_checked_turns_reject_what_a_sound_model_cannot_return(self) -> None:
        for bad in (
            [(float("nan"), 1.0, "SPEAKER_00")],
            [(-0.5, 1.0, "SPEAKER_00")],
            [(0.0, float("inf"), "SPEAKER_00")],
            [(0.0, 1.0, "")],
            [("0.0", 1.0, "SPEAKER_00")],
            [(True, 1.0, "SPEAKER_00")],
        ):
            with self.assertRaises(worker.WhisperWorkerError) as err:
                worker.checked_speaker_turns(bad, source="test model")
            self.assertEqual(err.exception.code, "diarization_failed")
            self.assertIn("test model", err.exception.message)

    def test_limit_speakers_keeps_the_most_active(self) -> None:
        turns = [
            worker.SpeakerTurn(0.0, 10.0, "SPEAKER_00"),
            worker.SpeakerTurn(10.0, 11.0, "SPEAKER_01"),
            worker.SpeakerTurn(11.0, 20.0, "SPEAKER_02"),
            worker.SpeakerTurn(20.0, 21.5, "SPEAKER_01"),
        ]
        self.assertEqual(worker.limit_speakers(turns, 3), turns)
        self.assertEqual(
            worker.limit_speakers(turns, 2),
            [worker.SpeakerTurn(0.0, 10.0, "SPEAKER_00"), worker.SpeakerTurn(11.0, 20.0, "SPEAKER_02")],
        )
        # Equal activity: the earlier arrival stays.
        tie = [worker.SpeakerTurn(0.0, 1.0, "SPEAKER_01"), worker.SpeakerTurn(1.0, 2.0, "SPEAKER_00")]
        self.assertEqual(worker.limit_speakers(tie, 1), [worker.SpeakerTurn(0.0, 1.0, "SPEAKER_01")])


class TestNemotronDiarization(unittest.TestCase):
    def _two_speaker_whisper(self, _path: str, **_kw: object) -> dict[str, object]:
        return {
            "language": "en",
            "text": "Hello everyone. Let us begin.",
            "segments": [
                {"start": 0.0, "end": 2.0, "text": " Hello everyone."},
                {"start": 2.2, "end": 4.5, "text": " Let us begin."},
            ],
        }

    def test_nemotron_is_the_default_and_runs_before_whisper_without_a_token(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "meeting.m4a"
            audio.write_bytes(b"fake-m4a-data")
            order: list[str] = []
            seen: dict[str, object] = {}

            def fake_whisper(path: str, **kwargs: object) -> dict[str, object]:
                order.append("whisper")
                return self._two_speaker_whisper(path, **kwargs)

            def fake_nemotron(path: str, **kwargs: object) -> list[tuple[float, float, str]]:
                order.append("diarize")
                seen.update(kwargs, path=path)
                return [(0.0, 2.1, "SPEAKER_00"), (2.1, 5.0, "SPEAKER_01")]

            engine = worker.WhisperMlxEngine(
                transcribe_fn=fake_whisper,
                nemotron_fn=fake_nemotron,
                environment=FakeEnvironment(nemotron="mlx-audio"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
            )
            res = engine.transcribe(str(audio), diarize=True, fmt="timestamped")

            self.assertEqual(order, ["diarize", "whisper"])
            self.assertEqual(seen, {"path": str(audio), "model": "mlx-community/Nemotron-3-Diarization", "runtime": "mlx-audio"})
            self.assertTrue(res["diarized"])
            self.assertEqual(res["diarizationModel"], "mlx-community/Nemotron-3-Diarization")
            self.assertEqual(res["diarizationRuntime"], "mlx-audio")
            self.assertNotIn("diarizationFallback", res)
            s0, s1 = res["speakers"]["SPEAKER_00"], res["speakers"]["SPEAKER_01"]
            self.assertIn(f"[00:00.000 --> 00:02.000] {s0}: Hello everyone.", res["formatted"])
            self.assertIn(f"[00:02.200 --> 00:04.500] {s1}: Let us begin.", res["formatted"])

    def test_one_detected_speaker_reads_as_a_plain_transcript(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "memo.m4a"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._two_speaker_whisper,
                nemotron_fn=lambda _p, **_kw: [(0.0, 5.0, "SPEAKER_00")],
                environment=FakeEnvironment(nemotron="transformers"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
            )
            text = engine.transcribe(str(audio), diarize=True, fmt="text")
            self.assertEqual(text["formatted"], "Hello everyone.\nLet us begin.")
            self.assertTrue(text["diarized"])
            self.assertEqual(list(text["speakers"]), ["SPEAKER_00"])
            self.assertEqual(text["segments"][0]["speakerId"], "SPEAKER_00")
            stamped = engine.transcribe(str(audio), diarize=True, fmt="timestamped")
            self.assertEqual(
                stamped["formatted"],
                "[00:00.000 --> 00:02.000] Hello everyone.\n[00:02.200 --> 00:04.500] Let us begin.",
            )

    def test_num_speakers_caps_the_speakers_nemotron_reports(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "interview.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._two_speaker_whisper,
                nemotron_fn=lambda _p, **_kw: [
                    (0.0, 2.1, "SPEAKER_00"),
                    (2.1, 2.3, "SPEAKER_02"),
                    (2.3, 5.0, "SPEAKER_01"),
                ],
                environment=FakeEnvironment(nemotron="mlx-audio"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
            )
            res = engine.transcribe(str(audio), diarize=True, num_speakers=2)
            self.assertEqual(sorted(res["speakers"]), ["SPEAKER_00", "SPEAKER_01"])

    def test_speaker_limit_fallback_reports_the_model_used_and_why(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "all-hands.mp3"
            audio.write_bytes(b"fake")
            seen: dict[str, object] = {}

            def fake_pyannote(_path: str, **kwargs: object) -> list[tuple[float, float, str]]:
                seen.update(kwargs)
                return [(0.0, 2.1, "SPEAKER_00"), (2.1, 5.0, "SPEAKER_11")]

            def fail_nemotron(_path: str, **_kw: object) -> list[tuple[float, float, str]]:
                raise AssertionError("Nemotron cannot label twelve speakers and must not run")

            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._two_speaker_whisper,
                nemotron_fn=fail_nemotron,
                diarize_fn=fake_pyannote,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=lambda _p: "hf_secret_never_printed",
                enforce_gpu=False,
            )
            res = engine.transcribe(str(audio), diarize=True, num_speakers=12)
            self.assertEqual(seen["diarization_model"], worker.DEFAULT_PYANNOTE_MODEL)
            self.assertEqual(seen["num_speakers"], 12)
            self.assertEqual(res["diarizationModel"], worker.DEFAULT_PYANNOTE_MODEL)
            self.assertEqual(res["diarizationRuntime"], "pyannote.audio")
            self.assertEqual(res["diarizationFallback"]["requestedModel"], worker.DEFAULT_DIARIZATION_MODEL)
            self.assertEqual(res["diarizationFallback"]["reason"], "speaker_limit")
            self.assertIn("at most 8 speakers", res["diarizationFallback"]["message"])
            self.assertNotIn("hf_secret_never_printed", json.dumps(res))

    def test_no_usable_engine_names_both_ways_out(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "call.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._two_speaker_whisper,
                environment=FakeEnvironment(nemotron=None, pyannote=False),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
            )
            with self.assertRaises(worker.DependencyError) as err:
                engine.transcribe(str(audio), diarize=True)
            self.assertEqual(err.exception.code, "missing_dependency")
            self.assertIn("mlx-audio", err.exception.message)
            self.assertIn("pyannote-audio", err.exception.message)

    def test_fallback_token_failure_keeps_the_reason_for_the_fallback(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "panel.wav"
            audio.write_bytes(b"fake")

            def no_token(_path: str | None) -> str:
                raise worker.MissingHfTokenError("HuggingFace token required for pyannote speaker diarization.")

            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._two_speaker_whisper,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=no_token,
                enforce_gpu=False,
            )
            with self.assertRaises(worker.MissingHfTokenError) as err:
                engine.transcribe(str(audio), diarize=True, num_speakers=10)
            self.assertEqual(err.exception.code, "missing_hf_token")
            self.assertIn("at most 8 speakers", err.exception.message)
            self.assertIn("HuggingFace token required", err.exception.message)
            self.assertIsInstance(err.exception.__cause__, worker.MissingHfTokenError)

    def test_nemotron_failure_keeps_its_cause_and_says_what_ran(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "standup.wav"
            audio.write_bytes(b"fake")

            def broken(_path: str, **_kw: object) -> list[tuple[float, float, str]]:
                raise RuntimeError("Metal device lost")

            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._two_speaker_whisper,
                nemotron_fn=broken,
                environment=FakeEnvironment(nemotron="mlx-audio"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
            )
            with self.assertRaises(worker.WhisperWorkerError) as err:
                engine.transcribe(str(audio), diarize=True)
            self.assertEqual(err.exception.code, "diarization_failed")
            self.assertIn("mlx-community/Nemotron-3-Diarization", err.exception.message)
            self.assertIn("mlx-audio", err.exception.message)
            self.assertIn("Metal device lost", err.exception.message)
            self.assertIsInstance(err.exception.__cause__, RuntimeError)

    def _crowd(self, speakers: int) -> list[tuple[float, float, str]]:
        return [(float(i), float(i) + 0.9, f"SPEAKER_{i:02d}") for i in range(speakers)]

    def _crowded_engine(
        self,
        *,
        nemotron_speakers: int,
        pyannote: object,
        environment: FakeEnvironment,
        token_resolver: object,
    ) -> worker.WhisperMlxEngine:
        return worker.WhisperMlxEngine(
            transcribe_fn=self._two_speaker_whisper,
            nemotron_fn=lambda _p, **_kw: self._crowd(nemotron_speakers),
            diarize_fn=pyannote,
            environment=environment,
            token_resolver=token_resolver,
            enforce_gpu=False,
        )

    def test_recount_is_asked_only_of_crowded_uncounted_recordings(self) -> None:
        crowded = [worker.SpeakerTurn(*turn) for turn in self._crowd(worker.NEMOTRON_CROWDED_SPEAKERS)]
        self.assertTrue(worker.needs_speaker_recount(crowded, None))
        self.assertFalse(worker.needs_speaker_recount(crowded[:-1], None))
        # The caller's own count settles it.
        self.assertFalse(worker.needs_speaker_recount(crowded, worker.NEMOTRON_MAX_SPEAKERS))

    def test_crowded_recording_is_recounted_and_pyannote_takes_over_past_eight_speakers(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "all-hands.m4a"
            audio.write_bytes(b"fake")
            seen: list[dict[str, object]] = []

            def pyannote(_path: str, **kwargs: object) -> list[tuple[float, float, str]]:
                seen.append(kwargs)
                return self._crowd(11)

            engine = self._crowded_engine(
                nemotron_speakers=6,
                pyannote=pyannote,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=lambda _p: "hf_secret_never_printed",
            )
            res = engine.transcribe(str(audio), diarize=True)
            self.assertEqual(len(seen), 1)
            self.assertEqual(seen[0]["diarization_model"], worker.DEFAULT_PYANNOTE_MODEL)
            self.assertIsNone(seen[0]["num_speakers"])
            self.assertEqual(res["diarizationModel"], worker.DEFAULT_PYANNOTE_MODEL)
            self.assertEqual(res["diarizationRuntime"], "pyannote.audio")
            self.assertEqual(res["diarizationFallback"]["reason"], "speaker_limit")
            self.assertEqual(res["diarizationFallback"]["requestedModel"], worker.DEFAULT_DIARIZATION_MODEL)
            self.assertIn("pyannote counted 11", res["diarizationFallback"]["message"])
            self.assertNotIn("hf_secret_never_printed", json.dumps(res))

    def test_recount_within_eight_speakers_keeps_nemotron(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "workshop.m4a"
            audio.write_bytes(b"fake")
            calls: list[str] = []

            def pyannote(path: str, **_kw: object) -> list[tuple[float, float, str]]:
                calls.append(path)
                return self._crowd(worker.NEMOTRON_MAX_SPEAKERS)

            engine = self._crowded_engine(
                nemotron_speakers=7,
                pyannote=pyannote,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=lambda _p: "hf_token",
            )
            res = engine.transcribe(str(audio), diarize=True)
            self.assertEqual(calls, [str(audio)])
            self.assertEqual(res["diarizationModel"], "mlx-community/Nemotron-3-Diarization")
            self.assertEqual(res["diarizationRuntime"], "mlx-audio")
            self.assertNotIn("diarizationFallback", res)

    def test_recount_is_skipped_quietly_when_pyannote_cannot_run(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "town-hall.m4a"
            audio.write_bytes(b"fake")

            def must_not_run(_path: str, **_kw: object) -> list[tuple[float, float, str]]:
                raise AssertionError("pyannote must not run without its token")

            def no_token(_path: str | None) -> str:
                raise worker.MissingHfTokenError("HuggingFace token required for pyannote speaker diarization.")

            without_token = self._crowded_engine(
                nemotron_speakers=8,
                pyannote=must_not_run,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=no_token,
            )
            res = without_token.transcribe(str(audio), diarize=True)
            self.assertEqual(res["diarizationModel"], "mlx-community/Nemotron-3-Diarization")
            self.assertNotIn("diarizationFallback", res)

            not_installed = self._crowded_engine(
                nemotron_speakers=8,
                pyannote=None,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=False),
                token_resolver=never_resolve_token,
            )
            res = not_installed.transcribe(str(audio), diarize=True)
            self.assertEqual(res["diarizationModel"], "mlx-community/Nemotron-3-Diarization")
            self.assertEqual(len(res["speakers"]), 2)

    def test_stated_speaker_count_and_failed_recount_keep_nemotron(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "offsite.m4a"
            audio.write_bytes(b"fake")

            def must_not_run(_path: str, **_kw: object) -> list[tuple[float, float, str]]:
                raise AssertionError("a stated speaker count needs no recount")

            counted = self._crowded_engine(
                nemotron_speakers=7,
                pyannote=must_not_run,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=never_resolve_token,
            )
            res = counted.transcribe(str(audio), diarize=True, num_speakers=7)
            self.assertEqual(res["diarizationModel"], "mlx-community/Nemotron-3-Diarization")

            def broken(_path: str, **_kw: object) -> list[tuple[float, float, str]]:
                raise RuntimeError("403 Forbidden: gated repo")

            failing = self._crowded_engine(
                nemotron_speakers=8,
                pyannote=broken,
                environment=FakeEnvironment(nemotron="mlx-audio", pyannote=True),
                token_resolver=lambda _p: "hf_token",
            )
            res = failing.transcribe(str(audio), diarize=True)
            self.assertEqual(res["diarizationModel"], "mlx-community/Nemotron-3-Diarization")
            self.assertNotIn("diarizationFallback", res)
            self.assertTrue(res["diarized"])

    def test_readiness_follows_the_engine_that_would_serve(self) -> None:
        def locked_vault(_entry: str) -> tuple[int, str, str]:
            raise AssertionError("readiness for Nemotron must not open the secret store")

        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            # Nemotron installed: ready without any token lookup.
            self.assertTrue(
                worker.check_diarization_ready(
                    backend="mlx",
                    environment=FakeEnvironment(nemotron="mlx-audio"),
                    env={},
                    home=home,
                    rageveil_runner=locked_vault,
                )
            )
            self.assertEqual(
                worker.diarization_runtime(backend="mlx", environment=FakeEnvironment(nemotron="mlx-audio")),
                "mlx-audio",
            )
            # No Nemotron runtime: pyannote and its token decide.
            fallback_env = FakeEnvironment(nemotron=None, pyannote=True)
            self.assertTrue(
                worker.check_diarization_ready(
                    backend="cuda",
                    environment=fallback_env,
                    env={"HF_TOKEN": "hf_from_env"},
                    home=home,
                    rageveil_runner=lambda _p: (1, "", "locked"),
                )
            )
            self.assertEqual(worker.diarization_runtime(backend="cuda", environment=fallback_env), "pyannote.audio")
            self.assertFalse(
                worker.check_diarization_ready(
                    backend="cuda",
                    environment=fallback_env,
                    env={},
                    home=home,
                    rageveil_runner=lambda _p: (1, "", "locked"),
                )
            )
            # Nothing installed: not ready, and no runtime to name.
            nothing = FakeEnvironment(nemotron=None, pyannote=False)
            self.assertFalse(worker.check_diarization_ready(backend="cuda", environment=nothing, env={}, home=home))
            self.assertIsNone(worker.diarization_runtime(backend="cuda", environment=nothing))


def fake_torch(events: list[str], *, cuda: bool = True) -> types.ModuleType:
    """A torch whose device moves and cache releases are recorded instead of performed."""
    torch = types.ModuleType("torch")
    torch.cuda = types.SimpleNamespace(
        is_available=lambda: cuda,
        empty_cache=lambda: events.append("cuda.empty_cache"),
    )
    torch.backends = types.SimpleNamespace(mps=types.SimpleNamespace(is_available=lambda: False))
    torch.inference_mode = contextlib.nullcontext
    torch.device = lambda name: name
    return torch


class FakeNemotronModel:
    def __init__(self, events: list[str], *, fail_on: str | None = None) -> None:
        self.events = events
        self.device = "cpu"
        self.dtype = "float32"
        self.fail_on = fail_on

    def to(self, device: str) -> "FakeNemotronModel":
        self.events.append(f"nemotron.to({device})")
        self.device = device
        return self

    def eval(self) -> "FakeNemotronModel":
        return self

    def __call__(self, **_inputs: object) -> object:
        self.events.append(f"nemotron runs on {self.device}")
        if self.device == self.fail_on:
            raise RuntimeError("CUDA out of memory. Tried to allocate 1.20 GiB")
        return types.SimpleNamespace(logits="logits")


class FakeNemotronInputs(dict):
    attention_mask = "mask"

    def to(self, _device: str, dtype: object = None) -> "FakeNemotronInputs":
        del dtype
        return self


class FakeNemotronProcessor:
    def __call__(self, _pcm: object, sampling_rate: int) -> FakeNemotronInputs:
        del sampling_rate
        return FakeNemotronInputs()

    def extract_speaker_dict(self, _logits: object, _mask: object) -> list[list[dict[str, object]]]:
        return [[{"Start": 0.0, "End": 2.1, "Speaker": 0}, {"Start": 2.1, "End": 5.0, "Speaker": 1}]]


def fake_transformers(model: FakeNemotronModel) -> types.ModuleType:
    transformers = types.ModuleType("transformers")
    transformers.AutoProcessor = types.SimpleNamespace(from_pretrained=lambda _id: FakeNemotronProcessor())
    transformers.AutoModelForAudioFrameClassification = types.SimpleNamespace(from_pretrained=lambda _id: model)
    return transformers


class FakePyannotePipeline:
    def __init__(self, events: list[str]) -> None:
        self.events = events
        self.device = "cpu"

    def to(self, device: str) -> "FakePyannotePipeline":
        self.events.append(f"pyannote.to({device})")
        self.device = device
        return self

    def __call__(self, _audio: object, num_speakers: int | None = None) -> object:
        del num_speakers
        self.events.append(f"pyannote runs on {self.device}")
        turn = types.SimpleNamespace
        tracks = [(turn(start=0.0, end=2.1), None, "SPEAKER_00"), (turn(start=2.1, end=5.0), None, "SPEAKER_01")]
        return types.SimpleNamespace(itertracks=lambda yield_label: tracks)


def fake_pyannote(pipeline: FakePyannotePipeline) -> dict[str, types.ModuleType]:
    package = types.ModuleType("pyannote")
    audio = types.ModuleType("pyannote.audio")
    audio.Pipeline = types.SimpleNamespace(from_pretrained=lambda _id, token: pipeline)
    package.audio = audio
    return {"pyannote": package, "pyannote.audio": audio}


RTX_2070_SUPER = worker.GpuInfo(
    available=True, backend="cuda", name="NVIDIA GeForce RTX 2070 SUPER", vram_mb=8192, compute_capability="7.5"
)


class TestSharedGpuMemory(unittest.TestCase):
    """Whisper (CTranslate2) cannot use GPU memory that PyTorch holds, so diarizers must hand the GPU back."""

    def _whisper(self, events: list[str]) -> object:
        def whisper(_path: str, **_kw: object) -> dict[str, object]:
            events.append("whisper")
            return {
                "language": "en",
                "text": "Hello everyone. Let us begin.",
                "segments": [
                    {"start": 0.0, "end": 2.0, "text": " Hello everyone."},
                    {"start": 2.2, "end": 4.5, "text": " Let us begin."},
                ],
            }

        return whisper

    def test_nemotron_leaves_the_gpu_before_whisper_starts(self) -> None:
        events: list[str] = []
        model = FakeNemotronModel(events)
        modules = {"torch": fake_torch(events), "transformers": fake_transformers(model)}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(sys.modules, modules),
            mock.patch.object(worker, "decode_audio_pcm", lambda _path, _rate=16000: [0.0]),
        ):
            audio = Path(tmp) / "meeting.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._whisper(events),
                environment=FakeEnvironment(nemotron="transformers"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
                gpu_info=RTX_2070_SUPER,
            )
            first = engine.transcribe(str(audio), diarize=True)
            one_request = [
                "nemotron.to(cuda)",
                "nemotron runs on cuda",
                "nemotron.to(cpu)",
                "cuda.empty_cache",
                "whisper",
            ]
            self.assertEqual(events, one_request)
            self.assertEqual(len(first["speakers"]), 2)
            # The model is kept, off the GPU, and the next request borrows the GPU again.
            engine.transcribe(str(audio), diarize=True)
            self.assertEqual(events, one_request * 2)

    def test_nemotron_out_of_gpu_memory_finishes_on_the_cpu_and_still_frees_the_gpu(self) -> None:
        events: list[str] = []
        model = FakeNemotronModel(events, fail_on="cuda")
        modules = {"torch": fake_torch(events), "transformers": fake_transformers(model)}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(sys.modules, modules),
            mock.patch.object(worker, "decode_audio_pcm", lambda _path, _rate=16000: [0.0]),
        ):
            audio = Path(tmp) / "meeting.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                transcribe_fn=self._whisper(events),
                environment=FakeEnvironment(nemotron="transformers"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
                gpu_info=RTX_2070_SUPER,
            )
            res = engine.transcribe(str(audio), diarize=True)
            self.assertEqual(
                events,
                [
                    "nemotron.to(cuda)",
                    "nemotron runs on cuda",
                    "nemotron.to(cpu)",
                    "cuda.empty_cache",
                    "nemotron runs on cpu",
                    "cuda.empty_cache",
                    "whisper",
                ],
            )
            self.assertEqual(len(res["speakers"]), 2)

    def test_pyannote_shares_a_gpu_with_whisper_only_when_it_is_large(self) -> None:
        def gpu(backend: str, vram_mb: int | None) -> worker.GpuInfo:
            return worker.GpuInfo(available=True, backend=backend, name="gpu", vram_mb=vram_mb)

        self.assertEqual(worker.pyannote_schedule(gpu("cuda", 8192)), "before-whisper")
        self.assertEqual(worker.pyannote_schedule(gpu("rocm", 11_000)), "before-whisper")
        self.assertEqual(worker.pyannote_schedule(gpu("cuda", 24_576)), "with-whisper")
        # Below 7.5 GB pyannote runs on the CPU, where it competes with nothing; so does unified memory.
        self.assertEqual(worker.pyannote_schedule(gpu("cuda", 6144)), "with-whisper")
        self.assertEqual(worker.pyannote_schedule(gpu("cuda", None)), "with-whisper")
        self.assertEqual(worker.pyannote_schedule(gpu("mlx", 131_072)), "with-whisper")

    def test_pyannote_on_an_8gb_gpu_runs_before_whisper_and_is_not_left_on_it(self) -> None:
        events: list[str] = []
        pipeline = FakePyannotePipeline(events)
        modules = {"torch": fake_torch(events), **fake_pyannote(pipeline)}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(sys.modules, modules),
            mock.patch.object(worker, "load_audio_as_waveform", lambda _path, _rate=16000: {"waveform": None}),
        ):
            audio = Path(tmp) / "all-hands.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                default_diarization_model=worker.DEFAULT_PYANNOTE_MODEL,
                transcribe_fn=self._whisper(events),
                environment=FakeEnvironment(pyannote=True),
                token_resolver=lambda _p: "hf_token",
                enforce_gpu=False,
                gpu_info=RTX_2070_SUPER,
            )
            res = engine.transcribe(str(audio), diarize=True)
            one_request = [
                "pyannote.to(cuda)",
                "pyannote runs on cuda",
                "pyannote.to(cpu)",
                "cuda.empty_cache",
                "whisper",
            ]
            self.assertEqual(events, one_request)
            self.assertEqual(res["diarizationRuntime"], "pyannote.audio")
            engine.transcribe(str(audio), diarize=True)
            self.assertEqual(events, one_request * 2)

    def test_whisper_out_of_gpu_memory_retries_once_in_the_smaller_precision(self) -> None:
        loads: list[str] = []
        events: list[str] = []

        class FakeWhisperModel:
            def __init__(self, _model: str, device: str, compute_type: str) -> None:
                self.compute_type = compute_type
                loads.append(f"{device}:{compute_type}")

            def transcribe(self, _path: str, **_kw: object) -> tuple[list[object], object]:
                if self.compute_type == "float16":
                    raise RuntimeError("CUDA failed with error out of memory")
                segment = types.SimpleNamespace(start=0.0, end=1.5, text=" Hello.", words=None)
                return [segment], types.SimpleNamespace(language="en")

        faster_whisper = types.ModuleType("faster_whisper")
        faster_whisper.WhisperModel = FakeWhisperModel
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(sys.modules, {"faster_whisper": faster_whisper, "torch": fake_torch(events)}),
        ):
            audio = Path(tmp) / "note.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(enforce_gpu=False, gpu_info=RTX_2070_SUPER)
            res = engine.transcribe(str(audio))
            self.assertEqual(res["text"], "Hello.")
            self.assertEqual(loads, ["cuda:float16", "cuda:int8_float16"])
            self.assertEqual(events, ["cuda.empty_cache"])
            # The smaller model stays for the next request; the one that did not fit is gone.
            engine.transcribe(str(audio))
            self.assertEqual(loads, ["cuda:float16", "cuda:int8_float16"])

    def test_whisper_that_fits_in_no_precision_fails_with_the_cause(self) -> None:
        class NeverFits:
            def __init__(self, *_args: object, **_kw: object) -> None:
                pass

            def transcribe(self, _path: str, **_kw: object) -> tuple[list[object], object]:
                raise RuntimeError("CUDA failed with error out of memory")

        faster_whisper = types.ModuleType("faster_whisper")
        faster_whisper.WhisperModel = NeverFits
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(sys.modules, {"faster_whisper": faster_whisper, "torch": fake_torch([])}),
        ):
            audio = Path(tmp) / "note.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(enforce_gpu=False, gpu_info=RTX_2070_SUPER)
            with self.assertRaises(worker.WhisperWorkerError) as err:
                engine.transcribe(str(audio))
            self.assertEqual(err.exception.code, "gpu_out_of_memory")
            self.assertIn("NVIDIA GeForce RTX 2070 SUPER", err.exception.message)
            self.assertIn("int8_float16", err.exception.message)
            self.assertIsInstance(err.exception.__cause__, RuntimeError)


class TestIdleUnload(unittest.TestCase):
    """A worker on a shared machine gives its memory back once nobody has asked for a transcript for a while."""

    def test_unload_is_due_only_after_a_quiet_spell_with_models_resident(self) -> None:
        def due(**changes: object) -> bool:
            facts = {
                "now": 1600.0,
                "last_activity": 1000.0,
                "idle_unload_seconds": 600.0,
                "active_jobs": 0,
                "queue_depth": 0,
                "models_resident": True,
            }
            return srv.idle_unload_due(**{**facts, **changes})

        self.assertTrue(due())
        self.assertFalse(due(now=1599.9))
        self.assertFalse(due(active_jobs=1))
        self.assertFalse(due(queue_depth=1))
        self.assertFalse(due(models_resident=False))
        # Zero keeps the models for good.
        self.assertFalse(due(idle_unload_seconds=0.0, now=10**9))

    def test_idle_time_setting_is_a_number_of_seconds(self) -> None:
        self.assertEqual(srv.parse_idle_unload_seconds("300"), 300.0)
        self.assertEqual(srv.parse_idle_unload_seconds("0"), 0.0)
        for bad in ("soon", "-5", "nan", "inf", ""):
            with self.assertRaises(worker.InvalidInputError) as err:
                srv.parse_idle_unload_seconds(bad)
            self.assertIn("number of seconds", err.exception.message)
            self.assertIn(repr(bad), err.exception.message)

    def test_unload_drops_every_model_and_the_next_request_loads_again(self) -> None:
        events: list[str] = []
        loads: list[str] = []

        class FakeWhisperModel:
            def __init__(self, _model: str, device: str, compute_type: str) -> None:
                loads.append(f"whisper {device}:{compute_type}")

            def transcribe(self, _path: str, **_kw: object) -> tuple[list[object], object]:
                segment = types.SimpleNamespace(start=0.0, end=1.5, text=" Hello.", words=None)
                return [segment], types.SimpleNamespace(language="en")

        faster_whisper = types.ModuleType("faster_whisper")
        faster_whisper.WhisperModel = FakeWhisperModel

        def nemotron_model(_id: str) -> FakeNemotronModel:
            loads.append("nemotron")
            return FakeNemotronModel(events)

        transformers = types.ModuleType("transformers")
        transformers.AutoProcessor = types.SimpleNamespace(from_pretrained=lambda _id: FakeNemotronProcessor())
        transformers.AutoModelForAudioFrameClassification = types.SimpleNamespace(from_pretrained=nemotron_model)

        # mlx-whisper keeps its last model in a class of its transcribe module; MLX caches freed buffers.
        holder = type("ModelHolder", (), {"model": object(), "model_path": "mlx-community/whisper-large-v3-mlx"})
        mlx_whisper_transcribe = types.ModuleType("mlx_whisper.transcribe")
        mlx_whisper_transcribe.ModelHolder = holder
        mlx_core = types.ModuleType("mlx.core")
        mlx_core.clear_cache = lambda: events.append("mlx.clear_cache")

        modules = {
            "torch": fake_torch(events),
            "transformers": transformers,
            "faster_whisper": faster_whisper,
            "mlx_whisper.transcribe": mlx_whisper_transcribe,
            "mlx.core": mlx_core,
        }
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.dict(sys.modules, modules),
            mock.patch.object(worker, "decode_audio_pcm", lambda _path, _rate=16000: [0.0]),
        ):
            audio = Path(tmp) / "meeting.wav"
            audio.write_bytes(b"fake")
            engine = worker.WhisperMlxEngine(
                environment=FakeEnvironment(nemotron="transformers"),
                token_resolver=never_resolve_token,
                enforce_gpu=False,
                gpu_info=RTX_2070_SUPER,
            )
            self.assertEqual(engine.resident_models(), {"whisper": [], "nemotron": [], "pyannote": []})
            engine.transcribe(str(audio), diarize=True)
            self.assertEqual(loads, ["nemotron", "whisper cuda:float16"])
            self.assertEqual(
                engine.resident_models(),
                {"whisper": ["large-v3"], "nemotron": ["nvidia/Nemotron-3-Diarization"], "pyannote": []},
            )

            events.clear()
            engine.unload_models()
            self.assertEqual(engine.resident_models(), {"whisper": [], "nemotron": [], "pyannote": []})
            self.assertIsNone(holder.model)
            self.assertIsNone(holder.model_path)
            self.assertEqual(events, ["cuda.empty_cache", "mlx.clear_cache"])

            engine.transcribe(str(audio), diarize=True)
            self.assertEqual(loads, ["nemotron", "whisper cuda:float16"] * 2)

    def test_server_unloads_after_the_idle_period_and_never_under_a_request(self) -> None:
        now = [1000.0]
        engine = worker.WhisperMlxEngine(
            transcribe_fn=lambda _p, **_kw: {
                "language": "en",
                "text": "Hello.",
                "segments": [{"start": 0.0, "end": 1.0, "text": "Hello."}],
            },
            environment=FakeEnvironment(nemotron="mlx-audio"),
            enforce_gpu=False,
        )
        server = srv.WhisperHttpServer(
            ("127.0.0.1", 0), engine=engine, idle_unload_seconds=600.0, clock=lambda: now[0]
        )
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()

        def health() -> dict[str, object]:
            with urlopen(f"http://127.0.0.1:{port}/health") as resp:
                return json.loads(resp.read().decode("utf-8"))

        try:
            self.assertEqual(health()["idleUnloadSeconds"], 600.0)
            self.assertFalse(server.unload_if_idle(), "nothing is loaded yet")

            now[0] = 2000.0
            request = Request(
                f"http://127.0.0.1:{port}/v1/transcribe",
                data=json.dumps({"audioBase64": base64.b64encode(b"audio").decode()}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with urlopen(request) as resp:
                self.assertEqual(json.loads(resp.read().decode("utf-8"))["text"], "Hello.")
            self.assertEqual(health()["whisperLoadedModels"], [worker.DEFAULT_WHISPER_MODEL])

            # The quiet spell counts from the end of the last request.
            now[0] = 2599.0
            self.assertFalse(server.unload_if_idle())
            self.assertEqual(health()["whisperLoadedModels"], [worker.DEFAULT_WHISPER_MODEL])

            # A request in progress keeps its models however long it takes.
            now[0] = 9000.0
            with server._state_lock:
                server.active_jobs = 1
            self.assertFalse(server.unload_if_idle())
            with server._state_lock:
                server.active_jobs = 0

            self.assertTrue(server.unload_if_idle())
            self.assertEqual(health()["whisperLoadedModels"], [])
            self.assertFalse(server.unload_if_idle(), "already unloaded")
        finally:
            server.shutdown()
            server.server_close()


class TestCommandLine(unittest.TestCase):
    def test_standard_output_carries_only_the_result(self) -> None:
        # The caller parses the worker's standard output as one JSON document, while Whisper and model
        # libraries print progress there, from Python and from native code.
        driver = textwrap.dedent(
            f"""
            import os, sys
            sys.path.insert(0, {_PY_DIR!r})
            import whisper_mlx_worker as worker

            def chatty_whisper(_path, **_kw):
                print("Detected language: English")
                sys.stdout.flush()
                os.write(1, b"native progress\\n")
                return {{"language": "en", "text": "Hello.", "segments": [{{"start": 0.0, "end": 1.0, "text": "Hello."}}]}}

            engine = worker.WhisperMlxEngine(transcribe_fn=chatty_whisper, enforce_gpu=False)
            raise SystemExit(worker.main([sys.argv[1]], engine=engine))
            """
        )
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "note.wav"
            audio.write_bytes(b"RIFF0000")
            proc = subprocess.run(
                [sys.executable, "-B", "-c", driver, str(audio)],
                capture_output=True,
                text=True,
                timeout=60,
                check=False,
            )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = proc.stdout.splitlines()
        self.assertEqual(len(lines), 1, proc.stdout)
        self.assertEqual(json.loads(lines[0])["text"], "Hello.")
        self.assertIn("Detected language: English", proc.stderr)
        self.assertIn("native progress", proc.stderr)

    def test_probe_prints_the_gpu_fields_at_the_top_level(self) -> None:
        report = worker.probe_report(
            worker.DEFAULT_WHISPER_MODEL,
            worker.DEFAULT_DIARIZATION_MODEL,
            None,
            gpu=worker.GpuInfo(
                available=True, backend="cuda", name="NVIDIA GeForce RTX 2070 SUPER", vram_mb=8192, compute_capability="7.5"
            ),
            environment=FakeEnvironment(nemotron="transformers"),
        )
        self.assertEqual(
            {key: report[key] for key in ("available", "backend", "name", "vramMb", "computeCapability")},
            {
                "available": True,
                "backend": "cuda",
                "name": "NVIDIA GeForce RTX 2070 SUPER",
                "vramMb": 8192,
                "computeCapability": "7.5",
            },
        )
        self.assertEqual(report["model"], "large-v3")
        self.assertEqual(report["diarizationModel"], "nvidia/Nemotron-3-Diarization")
        self.assertTrue(report["diarizationReady"])
        self.assertEqual(report["diarizationRuntime"], "transformers")
        self.assertNotIn("gpu", report)


class TestHttpServer(unittest.TestCase):
    def test_health_auth_base64_and_path_transcribe(self) -> None:
        seen_paths: list[str] = []

        def fake_whisper(audio_path: str, **kwargs: object) -> dict[str, object]:
            seen_paths.append(audio_path)
            content = Path(audio_path).read_bytes()
            return {
                "language": kwargs.get("language") or "en",
                "text": f"decoded {len(content)} bytes",
                "segments": [{"start": 0.0, "end": 1.5, "text": f"decoded {len(content)} bytes"}],
            }

        engine = worker.WhisperMlxEngine(
            transcribe_fn=fake_whisper,
            environment=FakeEnvironment(nemotron="mlx-audio"),
            enforce_apple_silicon=False,
        )
        server = srv.WhisperHttpServer(("127.0.0.1", 0), engine=engine, bearer_token="tok-123", max_body_bytes=4096)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            # GET /health works without bearer auth and includes GPU & queue telemetry.
            with urlopen(f"http://127.0.0.1:{port}/health") as resp:
                health = json.loads(resp.read().decode("utf-8"))
                self.assertTrue(health["ok"])
                self.assertIn("backend", health)
                self.assertIn("gpuAvailable", health)
                self.assertIn("activeJobs", health)
                self.assertIn("queueDepth", health)
                self.assertEqual(health["activeJobs"], 0)
                self.assertEqual(health["diarizationModel"], "nvidia/Nemotron-3-Diarization")
                self.assertEqual(health["diarizationRuntime"], "mlx-audio")
                self.assertTrue(health["diarizationReady"])

            # POST /v1/transcribe rejects missing bearer token.
            req_unauth = Request(
                f"http://127.0.0.1:{port}/v1/transcribe",
                data=json.dumps({"audioBase64": base64.b64encode(b"abc").decode()}).encode(),
                headers={"Content-Type": "application/json"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as err:
                urlopen(req_unauth)
            self.assertEqual(err.exception.code, 401)

            # POST /v1/transcribe with base64 writes temp file and cleans it up.
            req_b64 = Request(
                f"http://127.0.0.1:{port}/v1/transcribe",
                data=json.dumps(
                    {
                        "audioBase64": base64.b64encode(b"hello-audio").decode(),
                        "mimeType": "audio/webm;codecs=opus",
                        "filename": "clip.webm",
                    }
                ).encode(),
                headers={"Content-Type": "application/json", "Authorization": "Bearer tok-123"},
                method="POST",
            )
            with urlopen(req_b64) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                self.assertEqual(body["text"], "decoded 11 bytes")
            self.assertFalse(Path(seen_paths[-1]).exists(), "temp audio file must be removed after request")

            # POST /v1/transcribe rejects payloads exceeding max_body_bytes.
            req_big = Request(
                f"http://127.0.0.1:{port}/v1/transcribe",
                data=b"x" * 5000,
                headers={"Content-Type": "application/json", "Authorization": "Bearer tok-123"},
                method="POST",
            )
            with self.assertRaises(HTTPError) as err_big:
                urlopen(req_big)
            self.assertEqual(err_big.exception.code, 413)
        finally:
            server.shutdown()
            server.server_close()


if __name__ == "__main__":
    unittest.main()
