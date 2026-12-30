#!/usr/bin/env python3
"""Unit and loopback HTTP tests for whisper_mlx_worker.py and whisper_mlx_server.py."""

from __future__ import annotations

import base64
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
from urllib.error import HTTPError
from urllib.request import Request, urlopen

_PY_DIR = str((Path(__file__).resolve().parent / "../../src/voice/python").resolve())
if _PY_DIR not in sys.path:
    sys.path.insert(0, _PY_DIR)

import whisper_mlx_server as srv  # noqa: E402
import whisper_mlx_worker as worker  # noqa: E402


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
                transcribe_fn=lambda _p, **_kw: {"text": "ok", "segments": []},
                diarize_fn=bad_diarize,
                token_resolver=lambda _p: "hf_super_secret",
                enforce_apple_silicon=False,
            )
            with self.assertRaises(worker.AuthRejectedError) as err:
                engine.transcribe(str(audio), diarize=True)
            self.assertEqual(err.exception.code, "hf_auth_rejected")
            self.assertNotIn("hf_super_secret", err.exception.message)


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
