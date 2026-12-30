#!/usr/bin/env python3
"""Persistent loopback HTTP server for GPU Whisper (MLX/CUDA/ROCm) + speaker diarization.

Pure Python stdlib (`http.server.ThreadingHTTPServer`) with zero extra web dependencies so it
runs directly inside `~/whisper-mlx/.venv` on MacBook or a CUDA venv on Linux GPU peers
(`electabuzz`, `togepi`, etc.).

Endpoints:
  GET  /health         - liveness, GPU backend/name/VRAM, models, diarization readiness and runtime, queue depth
  POST /v1/transcribe  - transcribe a local file (`path`) or uploaded audio (`audioBase64`)

Models are loaded by the first request that needs them and unloaded again after `--idle-unload-seconds`
(`OMFP_WHISPER_IDLE_UNLOAD_SECONDS`, default 600, 0 never) without a request, so an idle worker on a shared
machine holds no GPU or unified memory.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hmac
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import math
import os
from pathlib import Path
import platform
import signal
import sys
import tempfile
import threading
import time
from typing import Any, Callable

_HERE = str(Path(__file__).resolve().parent)
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from whisper_mlx_worker import (  # noqa: E402
    DEFAULT_DIARIZATION_MODEL,
    DEFAULT_HF_RAGEVEIL_PATH,
    DEFAULT_WHISPER_MODEL,
    AuthRejectedError,
    DependencyError,
    InvalidInputError,
    MissingHfTokenError,
    PlatformError,
    WhisperMlxEngine,
    WhisperWorkerError,
    check_diarization_ready,
    diarization_runtime,
    extension_for_audio,
    is_apple_silicon,
    require_gpu,
    resolve_model_for_backend,
)

DEFAULT_HOST = "127.0.0.1"
DEFAULT_PORT = 7469
DEFAULT_MAX_BODY_BYTES = 384 * 1024 * 1024  # ~256 MiB raw audio encoded as base64
DEFAULT_IDLE_UNLOAD_SECONDS = 600.0
IDLE_UNLOAD_ENV = "OMFP_WHISPER_IDLE_UNLOAD_SECONDS"


def parse_idle_unload_seconds(raw: str) -> float:
    """Read how long the server may sit without a request before it unloads its models; 0 keeps them."""
    try:
        seconds = float(raw)
    except ValueError:
        seconds = math.nan
    if not math.isfinite(seconds) or seconds < 0:
        raise InvalidInputError(
            "The idle unload time must be a number of seconds, 0 or more (0 keeps the models loaded); "
            f"got {raw!r}."
        )
    return seconds


def idle_unload_due(
    *,
    now: float,
    last_activity: float,
    idle_unload_seconds: float,
    active_jobs: int,
    queue_depth: int,
    models_resident: bool,
) -> bool:
    """Whether a server that holds models has been without a request for the configured time."""
    return (
        idle_unload_seconds > 0
        and models_resident
        and active_jobs == 0
        and queue_depth == 0
        and now - last_activity >= idle_unload_seconds
    )


def load_bearer_token(
    *,
    token_env: str | None = "OMFP_WHISPER_API_KEY",
    token_file: str | None = None,
) -> str | None:
    if token_file:
        content = Path(token_file).read_text(encoding="utf-8").strip()
        if content:
            return content
    if token_env:
        value = os.environ.get(token_env, "").strip()
        if value:
            return value
    return None


def _status_for_error(exc: WhisperWorkerError) -> int:
    if isinstance(exc, InvalidInputError):
        return int(HTTPStatus.BAD_REQUEST)
    if isinstance(exc, PlatformError):
        return int(HTTPStatus.SERVICE_UNAVAILABLE)
    if isinstance(exc, (MissingHfTokenError, AuthRejectedError)):
        return int(HTTPStatus.UNAUTHORIZED)
    if isinstance(exc, DependencyError):
        return int(HTTPStatus.SERVICE_UNAVAILABLE)
    return int(HTTPStatus.INTERNAL_SERVER_ERROR)


class WhisperHttpServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(
        self,
        server_address: tuple[str, int],
        *,
        engine: WhisperMlxEngine,
        bearer_token: str | None = None,
        max_body_bytes: int = DEFAULT_MAX_BODY_BYTES,
        diarization_ready: bool | None = None,
        idle_unload_seconds: float = DEFAULT_IDLE_UNLOAD_SECONDS,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.engine = engine
        self.bearer_token = bearer_token
        self.max_body_bytes = max_body_bytes
        self.inference_lock = threading.Lock()
        self._state_lock = threading.Lock()
        self.busy = False
        self.active_jobs = 0
        self.queue_depth = 0
        self._diarization_ready = diarization_ready
        self.idle_unload_seconds = idle_unload_seconds
        self._clock = clock
        self.last_activity = clock()
        super().__init__(server_address, _WhisperRequestHandler)

    def note_activity(self) -> None:
        """A request arrived or finished: the quiet spell before an unload starts over."""
        with self._state_lock:
            self.last_activity = self._clock()

    def unload_if_idle(self) -> bool:
        """Unload every model when no request has come for `idle_unload_seconds`; says whether it did."""
        resident = any(self.engine.resident_models().values())
        with self._state_lock:
            due = idle_unload_due(
                now=self._clock(),
                last_activity=self.last_activity,
                idle_unload_seconds=self.idle_unload_seconds,
                active_jobs=self.active_jobs,
                queue_depth=self.queue_depth,
                models_resident=resident,
            )
        if not due or not self.inference_lock.acquire(blocking=False):
            return False
        try:
            with self._state_lock:
                # A request that arrived since the check waits for this lock and loads its models afresh.
                if self.active_jobs or self.queue_depth:
                    return False
            self.engine.unload_models()
        finally:
            self.inference_lock.release()
        sys.stderr.write(
            f"[whisper-gpu-server] No request for {self.idle_unload_seconds:g} s: models unloaded.\n"
        )
        sys.stderr.flush()
        return True

    def diarization_ready(self) -> bool:
        if self._diarization_ready is not None:
            return self._diarization_ready
        return check_diarization_ready(
            self.engine.hf_rageveil_path,
            diarization_model=self.engine.default_diarization_model,
            backend=self.engine.gpu.backend,
            environment=self.engine.environment,
        )

    def diarization_runtime(self) -> str | None:
        return diarization_runtime(
            self.engine.default_diarization_model,
            backend=self.engine.gpu.backend,
            environment=self.engine.environment,
        )


class _WhisperRequestHandler(BaseHTTPRequestHandler):
    server: WhisperHttpServer

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
        sys.stderr.write(f"[whisper-gpu-server] {format % args}\n")
        sys.stderr.flush()

    def _write_json(self, status: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _authorized(self) -> bool:
        expected = self.server.bearer_token
        if not expected:
            return True
        header = self.headers.get("Authorization", "")
        if not header.startswith("Bearer "):
            return False
        provided = header[7:].strip()
        return hmac.compare_digest(provided, expected)

    def do_GET(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path != "/health":
            self._write_json(int(HTTPStatus.NOT_FOUND), {"error": {"code": "not_found", "message": "Unknown route"}})
            return

        gpu = self.server.engine.gpu
        runtime = self.server.diarization_runtime()
        with self.server._state_lock:
            busy = self.server.busy
            active_jobs = self.server.active_jobs
            queue_depth = self.server.queue_depth

        self._write_json(
            int(HTTPStatus.OK),
            {
                "ok": True,
                "platform": platform.system().lower(),
                "arch": platform.machine().lower(),
                "appleSilicon": is_apple_silicon(),
                "backend": gpu.backend,
                "gpuAvailable": gpu.available,
                "gpuName": gpu.name,
                **({"vramMb": gpu.vram_mb} if gpu.vram_mb is not None else {}),
                **({"computeCapability": gpu.compute_capability} if gpu.compute_capability is not None else {}),
                "model": resolve_model_for_backend(self.server.engine.default_model, gpu.backend),
                "diarizationModel": self.server.engine.default_diarization_model,
                "diarizationReady": self.server.diarization_ready(),
                **({"diarizationRuntime": runtime} if runtime is not None else {}),
                "whisperLoadedModels": sorted(self.server.engine.whisper_loaded_models),
                "nemotronLoadedModels": self.server.engine.nemotron_loaded_models,
                "pyannoteLoadedModels": self.server.engine.pyannote_loaded_models,
                "idleUnloadSeconds": self.server.idle_unload_seconds,
                "busy": busy,
                "activeJobs": active_jobs,
                "queueDepth": queue_depth,
            },
        )

    def do_POST(self) -> None:  # noqa: N802
        path = self.path.split("?", 1)[0]
        if path != "/v1/transcribe":
            self._write_json(int(HTTPStatus.NOT_FOUND), {"error": {"code": "not_found", "message": "Unknown route"}})
            return

        if not self._authorized():
            self._write_json(
                int(HTTPStatus.UNAUTHORIZED),
                {"error": {"code": "unauthorized", "message": "Missing or invalid bearer token."}},
            )
            return

        content_length_raw = self.headers.get("Content-Length")
        if content_length_raw is None:
            self._write_json(
                int(HTTPStatus.LENGTH_REQUIRED),
                {"error": {"code": "bad_request", "message": "Content-Length header is required."}},
            )
            return

        try:
            content_length = int(content_length_raw)
        except ValueError:
            self._write_json(
                int(HTTPStatus.BAD_REQUEST),
                {"error": {"code": "bad_request", "message": "Invalid Content-Length header."}},
            )
            return

        if content_length <= 0:
            self._write_json(
                int(HTTPStatus.BAD_REQUEST),
                {"error": {"code": "bad_request", "message": "Request body is empty."}},
            )
            return

        if content_length > self.server.max_body_bytes:
            self._write_json(
                int(HTTPStatus.REQUEST_ENTITY_TOO_LARGE),
                {
                    "error": {
                        "code": "payload_too_large",
                        "message": f"Request exceeds maximum allowed size ({self.server.max_body_bytes} bytes).",
                    }
                },
            )
            return

        raw_body = self.rfile.read(content_length)
        try:
            body = json.loads(raw_body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            self._write_json(
                int(HTTPStatus.BAD_REQUEST),
                {"error": {"code": "bad_request", "message": f"Invalid JSON body: {exc}"}},
            )
            return

        if not isinstance(body, dict):
            self._write_json(
                int(HTTPStatus.BAD_REQUEST),
                {"error": {"code": "bad_request", "message": "JSON body must be an object."}},
            )
            return

        temp_file: Path | None = None
        try:
            audio_b64 = body.get("audioBase64")
            file_path = body.get("path")
            seed_name: str | None = None

            if isinstance(audio_b64, str) and audio_b64.strip():
                try:
                    raw_audio = base64.b64decode(audio_b64, validate=True)
                except (binascii.Error, ValueError) as exc:
                    raise InvalidInputError(f"audioBase64 is not valid base64: {exc}") from exc
                if not raw_audio:
                    raise InvalidInputError("audioBase64 decoded to empty audio.")
                mime_type = body.get("mimeType") if isinstance(body.get("mimeType"), str) else None
                filename = body.get("filename") if isinstance(body.get("filename"), str) else None
                suffix = extension_for_audio(mime_type, filename)
                fd, temp_name = tempfile.mkstemp(prefix="omfp-whisper-http-", suffix=suffix)
                os.chmod(temp_name, 0o600)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(raw_audio)
                temp_file = Path(temp_name)
                resolved_path = str(temp_file)
                seed_name = filename or "uploaded-audio"
            elif isinstance(file_path, str) and file_path.strip():
                resolved_path = file_path.strip()
            else:
                raise InvalidInputError("Provide either `path` or `audioBase64`.")

            diarize = bool(body.get("diarize", False))
            raw_num = body.get("numSpeakers")
            if raw_num is not None and (isinstance(raw_num, bool) or not isinstance(raw_num, int)):
                raise InvalidInputError("numSpeakers must be an integer.")
            word_level = bool(body.get("wordLevel", False))
            fmt = body.get("format", "text")
            if not isinstance(fmt, str):
                raise InvalidInputError("format must be a string.")
            language = body.get("language")
            if language is not None and not isinstance(language, str):
                raise InvalidInputError("language must be a string.")
            task = body.get("task", "transcribe")
            if not isinstance(task, str):
                raise InvalidInputError("task must be a string.")
            model = body.get("model")
            if model is not None and not isinstance(model, str):
                raise InvalidInputError("model must be a string.")
            diarization_model = body.get("diarizationModel")
            if diarization_model is not None and not isinstance(diarization_model, str):
                raise InvalidInputError("diarizationModel must be a string.")
            hf_rageveil_path = body.get("hfTokenRageveilPath")
            if hf_rageveil_path is not None and not isinstance(hf_rageveil_path, str):
                raise InvalidInputError("hfTokenRageveilPath must be a string.")

            self.server.note_activity()
            with self.server._state_lock:
                self.server.queue_depth += 1
            try:
                with self.server.inference_lock:
                    with self.server._state_lock:
                        self.server.queue_depth = max(0, self.server.queue_depth - 1)
                        self.server.active_jobs += 1
                        self.server.busy = True
                    try:
                        result = self.server.engine.transcribe(
                            resolved_path,
                            diarize=diarize,
                            num_speakers=raw_num,
                            word_level=word_level,
                            fmt=fmt,
                            language=language,
                            task=task,
                            model=model,
                            diarization_model=diarization_model,
                            hf_rageveil_path=hf_rageveil_path,
                            seed_name=seed_name,
                        )
                    finally:
                        with self.server._state_lock:
                            self.server.active_jobs = max(0, self.server.active_jobs - 1)
                            self.server.busy = self.server.active_jobs > 0
                        self.server.note_activity()
            except Exception:
                # If an error happened before acquiring the lock, undo queue_depth.
                with self.server._state_lock:
                    if not self.server.busy and self.server.queue_depth > 0:
                        self.server.queue_depth -= 1
                raise

            if temp_file is not None:
                try:
                    temp_file.unlink(missing_ok=True)
                except OSError:
                    pass
                temp_file = None

            self._write_json(int(HTTPStatus.OK), result)
        except WhisperWorkerError as exc:
            self._write_json(_status_for_error(exc), {"error": {"code": exc.code, "message": exc.message}})
        except Exception as exc:
            self._write_json(
                int(HTTPStatus.INTERNAL_SERVER_ERROR),
                {"error": {"code": "internal", "message": str(exc)}},
            )
        finally:
            if temp_file is not None:
                try:
                    temp_file.unlink(missing_ok=True)
                except OSError:
                    pass


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Run the persistent loopback Whisper GPU (MLX/CUDA/ROCm) + speaker diarization HTTP server.",
    )
    parser.add_argument("--host", default=DEFAULT_HOST, help=f"Bind address (default: {DEFAULT_HOST})")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT, help=f"Bind port; 0 for ephemeral (default: {DEFAULT_PORT})")
    parser.add_argument("--model", default=DEFAULT_WHISPER_MODEL, help=f"Default Whisper model (default: {DEFAULT_WHISPER_MODEL})")
    parser.add_argument(
        "--diarization-model",
        default=DEFAULT_DIARIZATION_MODEL,
        help=f"Default diarization model (default: {DEFAULT_DIARIZATION_MODEL})",
    )
    parser.add_argument(
        "--hf-rageveil-path",
        default=DEFAULT_HF_RAGEVEIL_PATH,
        help=f"Default Rageveil path for HF token (default: {DEFAULT_HF_RAGEVEIL_PATH})",
    )
    parser.add_argument("--token-file", default=None, help="Optional file containing bearer auth token (mode 0600)")
    parser.add_argument(
        "--token-env",
        default="OMFP_WHISPER_API_KEY",
        help="Optional env var holding bearer auth token (default: OMFP_WHISPER_API_KEY)",
    )
    parser.add_argument(
        "--max-body-bytes",
        type=int,
        default=DEFAULT_MAX_BODY_BYTES,
        help=f"Maximum HTTP request body size in bytes (default: {DEFAULT_MAX_BODY_BYTES})",
    )
    parser.add_argument(
        "--idle-unload-seconds",
        default=None,
        help=(
            "Unload every model after this many seconds without a request; 0 keeps them loaded "
            f"(default: ${IDLE_UNLOAD_ENV}, else {DEFAULT_IDLE_UNLOAD_SECONDS:g})"
        ),
    )
    parser.add_argument(
        "--allow-non-apple-silicon",
        "--allow-no-gpu",
        dest="allow_no_gpu",
        action="store_true",
        help="Allow starting without GPU check (tests only).",
    )
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)

    if not args.allow_no_gpu:
        try:
            require_gpu()
        except PlatformError as exc:
            print(json.dumps({"error": {"code": exc.code, "message": exc.message}}), file=sys.stderr)
            return 1

    idle_setting = args.idle_unload_seconds
    if idle_setting is None:
        idle_setting = os.environ.get(IDLE_UNLOAD_ENV, "").strip() or None
    try:
        idle_unload_seconds = (
            DEFAULT_IDLE_UNLOAD_SECONDS if idle_setting is None else parse_idle_unload_seconds(idle_setting)
        )
    except InvalidInputError as exc:
        print(json.dumps({"error": {"code": exc.code, "message": exc.message}}), file=sys.stderr)
        return 1

    bearer_token = load_bearer_token(token_env=args.token_env, token_file=args.token_file)
    engine = WhisperMlxEngine(
        default_model=args.model,
        default_diarization_model=args.diarization_model,
        hf_rageveil_path=args.hf_rageveil_path,
        enforce_gpu=not args.allow_no_gpu,
    )
    server = WhisperHttpServer(
        (args.host, args.port),
        engine=engine,
        bearer_token=bearer_token,
        max_body_bytes=args.max_body_bytes,
        idle_unload_seconds=idle_unload_seconds,
    )
    host, port = server.server_address[:2]

    stopping = threading.Event()

    def _watch_idle() -> None:
        # Checking a quarter of the idle time apart keeps a model at most a quarter longer than configured.
        interval = max(1.0, min(30.0, idle_unload_seconds / 4))
        while not stopping.wait(interval):
            server.unload_if_idle()

    if idle_unload_seconds > 0:
        threading.Thread(target=_watch_idle, name="idle-unload", daemon=True).start()

    def _shutdown(_signum: int, _frame: Any) -> None:
        stopping.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    gpu = engine.gpu
    print(
        json.dumps(
            {
                "ready": True,
                "url": f"http://{host}:{port}",
                "host": host,
                "port": port,
                "pid": os.getpid(),
                "backend": gpu.backend,
                "gpuName": gpu.name,
                "model": resolve_model_for_backend(args.model, gpu.backend),
                "diarizationModel": args.diarization_model,
                "idleUnloadSeconds": idle_unload_seconds,
            }
        ),
        flush=True,
    )
    try:
        server.serve_forever()
    finally:
        stopping.set()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
