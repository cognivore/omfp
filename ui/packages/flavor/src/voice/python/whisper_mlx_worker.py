#!/usr/bin/env python3
"""Local GPU speech-to-text and speaker diarization worker (~/whisper-mlx style + CUDA/ROCm).

Supports heterogeneous GPU fleets without ever falling back to CPU-only hosts like Dune:
  - Apple Silicon MacBook (darwin/arm64): `mlx_whisper` (`mlx-community/whisper-large-v3-mlx`)
    + parallel `pyannote/speaker-diarization-community-1` on MPS/CPU.
  - Linux NVIDIA CUDA (e.g. older Turing/Pascal laptop GPUs): `faster-whisper` (`large-v3` with
    VRAM/compute-aware `float16` or `int8_float16`) or `openai-whisper` on CUDA + parallel
    `pyannote/speaker-diarization-community-1` (CUDA on >= 7.5 GB VRAM, CPU in parallel on
    smaller GPUs with automatic OOM fallback).
  - Linux AMD ROCm: PyTorch GPU `openai-whisper` (`large-v3`) + parallel pyannote.

HuggingFace tokens for gated pyannote models are resolved at runtime from:
  1. `HF_TOKEN` environment variable
  2. `rageveil show <hf_rageveil_path>` (default: `huggingface.co/doma@doma.dev/Big_Token_Doma`)
  3. `huggingface_hub` / `~/.cache/huggingface/token`

Token values are never printed, logged, or passed on command-line arguments.
"""

from __future__ import annotations

import argparse
from concurrent.futures import Future, ThreadPoolExecutor
import contextlib
from dataclasses import asdict, dataclass
import hashlib
import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import threading
from typing import IO, Any, Callable, Iterator, Literal, Mapping

# --- Constants ---

DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-mlx"
DEFAULT_CUDA_WHISPER_MODEL = "large-v3"
DEFAULT_PYANNOTE_MODEL = "pyannote/speaker-diarization-community-1"
DEFAULT_HF_RAGEVEIL_PATH = "huggingface.co/doma@doma.dev/Big_Token_Doma"

# Map MLX repo IDs to the equivalent full OpenAI Whisper checkpoint for CUDA/ROCm peers.
MLX_TO_CUDA_MODEL_ALIASES: dict[str, str] = {
    "mlx-community/whisper-large-v3-mlx": "large-v3",
    "mlx-community/whisper-large-v3-asr-fp16": "large-v3",
    "mlx-community/whisper-large-v3-turbo": "large-v3-turbo",
    "mlx-community/whisper-medium-mlx": "medium",
    "mlx-community/whisper-small-mlx": "small",
    "mlx-community/whisper-base-mlx": "base",
    "mlx-community/whisper-tiny-mlx": "tiny",
}

VALID_FORMATS = ("text", "timestamped", "json")
VALID_TASKS = ("transcribe", "translate")
GpuBackend = Literal["mlx", "cuda", "rocm", "none"]

MIME_EXTENSIONS: dict[str, str] = {
    "audio/webm": ".webm",
    "video/webm": ".webm",
    "audio/ogg": ".ogg",
    "audio/opus": ".opus",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/wave": ".wav",
    "audio/mpeg": ".mp3",
    "audio/mp3": ".mp3",
    "audio/mp4": ".m4a",
    "audio/m4a": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/aac": ".aac",
    "audio/flac": ".flac",
    "video/mp4": ".mp4",
    "video/quicktime": ".mov",
    "video/x-matroska": ".mkv",
}

ADJECTIVES = [
    "Skittish", "Contemplative", "Effervescent", "Wistful", "Rambunctious",
    "Pensive", "Jubilant", "Laconic", "Spirited", "Mellow",
    "Intrepid", "Whimsical", "Steadfast", "Luminous", "Candid",
    "Dapper", "Serene", "Vivacious", "Plucky", "Cryptic",
    "Breezy", "Earnest", "Zesty", "Coy", "Gallant",
    "Nimble", "Quaint", "Buoyant", "Wry", "Tenacious",
    "Gentle", "Fierce", "Dreamy", "Brisk", "Sly",
    "Jolly", "Demure", "Radiant", "Spry", "Balmy",
]

NOUNS = [
    "Banana", "Owl", "Teapot", "Cactus", "Narwhal",
    "Zeppelin", "Porcupine", "Umbrella", "Flamingo", "Cobalt",
    "Biscuit", "Pangolin", "Gondola", "Walrus", "Origami",
    "Tangerine", "Capybara", "Quasar", "Hedgehog", "Pretzel",
    "Anchovy", "Platypus", "Sextant", "Kumquat", "Toucan",
    "Piccolo", "Armadillo", "Gazelle", "Lantern", "Mongoose",
    "Crouton", "Ibex", "Macaroon", "Starling", "Turnip",
    "Okapi", "Waffle", "Chameleon", "Thimble", "Yak",
]


# --- Errors ---


class WhisperWorkerError(RuntimeError):
    """Base error with a machine-readable error code."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


class PlatformError(WhisperWorkerError):
    def __init__(self, message: str) -> None:
        super().__init__("unsupported_platform", message)


class MissingHfTokenError(WhisperWorkerError):
    def __init__(self, message: str) -> None:
        super().__init__("missing_hf_token", message)


class AuthRejectedError(WhisperWorkerError):
    def __init__(self, message: str) -> None:
        super().__init__("hf_auth_rejected", message)


class DependencyError(WhisperWorkerError):
    def __init__(self, message: str) -> None:
        super().__init__("missing_dependency", message)


class InvalidInputError(WhisperWorkerError):
    def __init__(self, message: str) -> None:
        super().__init__("bad_request", message)


# --- GPU Detection & Backend Selection ---


@dataclass(frozen=True)
class GpuInfo:
    available: bool
    backend: GpuBackend
    name: str
    vram_mb: int | None = None
    compute_capability: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "available": self.available,
            "backend": self.backend,
            "name": self.name,
            **({"vramMb": self.vram_mb} if self.vram_mb is not None else {}),
            **({"computeCapability": self.compute_capability} if self.compute_capability is not None else {}),
        }


def is_apple_silicon(
    system_name: str | None = None,
    machine_name: str | None = None,
) -> bool:
    sys_name = (system_name if system_name is not None else platform.system()).lower()
    mach = (machine_name if machine_name is not None else platform.machine()).lower()
    return sys_name == "darwin" and mach in ("arm64", "aarch64")


def _macos_apple_silicon_info() -> GpuInfo:
    name = "Apple Silicon GPU (MLX)"
    vram_mb: int | None = None
    try:
        brand = subprocess.run(
            ["sysctl", "-n", "machdep.cpu.brand_string"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if brand.returncode == 0 and brand.stdout.strip():
            name = f"{brand.stdout.strip()} (MLX)"
    except OSError:
        pass
    try:
        mem = subprocess.run(
            ["sysctl", "-n", "hw.memsize"],
            capture_output=True,
            text=True,
            timeout=3,
            check=False,
        )
        if mem.returncode == 0 and mem.stdout.strip().isdigit():
            vram_mb = int(mem.stdout.strip()) // (1024 * 1024)
    except OSError:
        pass
    return GpuInfo(available=True, backend="mlx", name=name, vram_mb=vram_mb)


def _probe_nvidia_smi() -> GpuInfo | None:
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,compute_cap",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            timeout=4,
            check=False,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError):
        return None
    if proc.returncode != 0:
        return None
    for line in proc.stdout.splitlines():
        parts = [p.strip() for p in line.split(",")]
        if len(parts) >= 2 and parts[0]:
            vram = int(float(parts[1])) if parts[1].replace(".", "", 1).isdigit() else None
            cc = parts[2] if len(parts) >= 3 and parts[2] else None
            return GpuInfo(available=True, backend="cuda", name=parts[0], vram_mb=vram, compute_capability=cc)
    return None


def detect_gpu(
    system_name: str | None = None,
    machine_name: str | None = None,
) -> GpuInfo:
    """Detect a supported local GPU (Apple Silicon MLX, NVIDIA CUDA, or AMD ROCm)."""
    if is_apple_silicon(system_name, machine_name):
        return _macos_apple_silicon_info()

    sys_name = (system_name if system_name is not None else platform.system()).lower()
    if sys_name != "linux":
        return GpuInfo(available=False, backend="none", name=f"CPU-only ({sys_name})")

    # Probe PyTorch CUDA / ROCm first (covers both NVIDIA CUDA and AMD ROCm).
    try:
        import torch  # type: ignore[import-not-found]

        if torch.cuda.is_available() and torch.cuda.device_count() > 0:
            props = torch.cuda.get_device_properties(0)
            vram_mb = int(props.total_memory // (1024 * 1024))
            is_rocm = bool(getattr(torch.version, "hip", None))
            cc = f"{props.major}.{props.minor}" if not is_rocm else None
            return GpuInfo(
                available=True,
                backend="rocm" if is_rocm else "cuda",
                name=str(props.name),
                vram_mb=vram_mb,
                compute_capability=cc,
            )
    except Exception:
        pass

    # Fallback: CTranslate2 CUDA + nvidia-smi (when faster-whisper is installed without full CUDA torch).
    try:
        import ctranslate2  # type: ignore[import-not-found]

        if ctranslate2.get_cuda_device_count() > 0:
            smi = _probe_nvidia_smi()
            if smi is not None:
                return smi
            return GpuInfo(available=True, backend="cuda", name="NVIDIA CUDA GPU")
    except Exception:
        pass

    return GpuInfo(available=False, backend="none", name="No supported GPU detected")


def select_cuda_compute_type(vram_mb: int | None, compute_capability: str | None) -> str:
    """Pick the best faster-whisper CTranslate2 compute type for older and newer NVIDIA GPUs."""
    major = 0
    if compute_capability:
        try:
            major = int(compute_capability.split(".", 1)[0])
        except ValueError:
            major = 0
    # Older Pascal/Maxwell cards (cc < 7.0) or smaller <= 6 GB laptop GPUs benefit from int8_float16
    # so full Whisper large-v3 (1.55B params) fits cleanly in ~2.5 GB VRAM.
    if major > 0 and major < 7:
        return "int8_float16"
    if vram_mb is not None and vram_mb < 6_000:
        return "int8_float16"
    return "float16"


def resolve_model_for_backend(model: str, backend: GpuBackend) -> str:
    """Translate MLX repo IDs to equivalent Whisper checkpoints on CUDA/ROCm peers."""
    cleaned = model.strip()
    if backend == "mlx":
        return cleaned or DEFAULT_WHISPER_MODEL
    if not cleaned:
        return DEFAULT_CUDA_WHISPER_MODEL
    return MLX_TO_CUDA_MODEL_ALIASES.get(cleaned, cleaned)


def require_apple_silicon(
    system_name: str | None = None,
    machine_name: str | None = None,
) -> None:
    if not is_apple_silicon(system_name, machine_name):
        sys_name = system_name if system_name is not None else platform.system()
        mach = machine_name if machine_name is not None else platform.machine()
        raise PlatformError(
            f"Whisper MLX requires an Apple Silicon MacBook (darwin/arm64), not {sys_name}/{mach}. "
            "Run the Whisper MLX server on your MacBook or a CUDA GPU peer and point voice peers/endpoint at it."
        )


def require_gpu(gpu: GpuInfo | None = None) -> GpuInfo:
    info = gpu if gpu is not None else detect_gpu()
    if not info.available or info.backend == "none":
        raise PlatformError(
            f"Local Whisper requires a supported GPU (Apple Silicon MLX, NVIDIA CUDA, or AMD ROCm); "
            f"this host reports: {info.name}. Delegate transcription to peered GPU nodes instead."
        )
    return info


# --- HuggingFace Token Resolution ---


def _default_rageveil_runner(entry_path: str) -> tuple[int, str, str]:
    try:
        proc = subprocess.run(
            ["rageveil", "show", entry_path],
            capture_output=True,
            text=True,
            timeout=15,
            check=False,
        )
        return proc.returncode, proc.stdout, proc.stderr
    except (FileNotFoundError, subprocess.TimeoutExpired, OSError) as exc:
        return 127, "", str(exc)


def resolve_hf_token(
    rageveil_path: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
    rageveil_runner: Callable[[str], tuple[int, str, str]] | None = None,
) -> str:
    """Resolve a HuggingFace token for pyannote diarization without logging plaintext."""
    environ = env if env is not None else os.environ
    env_token = environ.get("HF_TOKEN", "").strip()
    if env_token:
        return env_token

    token_file_env = environ.get("OMFP_WHISPER_HF_TOKEN_FILE", "").strip()
    if token_file_env:
        try:
            content = Path(token_file_env).read_text(encoding="utf-8").strip()
            if content:
                return content
        except OSError:
            pass

    entry_path = (
        (rageveil_path or "").strip()
        or environ.get("OMFP_WHISPER_HF_RAGEVEIL_PATH", "").strip()
        or DEFAULT_HF_RAGEVEIL_PATH
    )

    if entry_path:
        runner = rageveil_runner if rageveil_runner is not None else _default_rageveil_runner
        rc, stdout, _stderr = runner(entry_path)
        if rc == 0:
            candidate = stdout.strip()
            if candidate:
                return candidate

    try:
        from huggingface_hub import HfFolder  # type: ignore[import-not-found]

        cached = HfFolder.get_token()
        if isinstance(cached, str) and cached.strip():
            return cached.strip()
    except Exception:
        pass

    base_home = home if home is not None else Path.home()
    token_file = base_home / ".cache" / "huggingface" / "token"
    if token_file.is_file():
        try:
            cached = token_file.read_text(encoding="utf-8").strip()
            if cached:
                return cached
        except OSError:
            pass

    raise MissingHfTokenError(
        "HuggingFace token required for pyannote speaker diarization. "
        f"Store it in rageveil at '{entry_path}' (on a host where your rageveil vault is unlocked), "
        "set HF_TOKEN / OMFP_WHISPER_HF_TOKEN_FILE in the GPU worker environment, or run `huggingface-cli login`. "
        f"Also accept model terms at https://huggingface.co/{DEFAULT_PYANNOTE_MODEL} "
        "and https://huggingface.co/pyannote/segmentation-3.0."
    )


def check_diarization_ready(
    rageveil_path: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
    rageveil_runner: Callable[[str], tuple[int, str, str]] | None = None,
) -> bool:
    """Check whether pyannote is installed and a HuggingFace token is resolvable (never prints token)."""
    try:
        import importlib.util

        if importlib.util.find_spec("pyannote") is None:
            return False
    except Exception:
        return False
    try:
        resolve_hf_token(rageveil_path, env=env, home=home, rageveil_runner=rageveil_runner)
        return True
    except MissingHfTokenError:
        return False


# --- Speaker Naming ---


def generate_speaker_name(speaker_id: str, seed: str) -> str:
    digest = hashlib.sha256(f"{seed}:{speaker_id}".encode("utf-8")).digest()
    adj_idx = int.from_bytes(digest[0:4], "big") % len(ADJECTIVES)
    noun_idx = int.from_bytes(digest[4:8], "big") % len(NOUNS)
    return f"{ADJECTIVES[adj_idx]} {NOUNS[noun_idx]}"


def build_speaker_map(speaker_ids: list[str], seed: str) -> dict[str, str]:
    name_map: dict[str, str] = {}
    used_names: set[str] = set()
    for sid in sorted(speaker_ids):
        base_name = generate_speaker_name(sid, seed)
        name = base_name
        attempt = 0
        while name in used_names:
            attempt += 1
            name = f"{base_name} {attempt}"
        used_names.add(name)
        name_map[sid] = name
    return name_map


# --- Audio Loading ---


def extension_for_audio(mime_type: str | None = None, filename: str | None = None) -> str:
    if filename:
        suffix = Path(filename).suffix.lower()
        if suffix and len(suffix) <= 10 and suffix[1:].isalnum():
            return suffix
    if mime_type:
        base_mime = mime_type.split(";", 1)[0].strip().lower()
        if base_mime in MIME_EXTENSIONS:
            return MIME_EXTENSIONS[base_mime]
    return ".audio"


def load_audio_as_waveform(audio_path: str, sample_rate: int = 16000) -> dict[str, Any]:
    """Load audio via ffmpeg as a pyannote-compatible waveform dict (bypasses torchcodec)."""
    try:
        import numpy as np  # type: ignore[import-not-found]
        import torch  # type: ignore[import-not-found]
    except ImportError as exc:
        raise DependencyError(
            f"Missing Python dependency for speaker diarization: {exc}. "
            "Install pyannote-audio, torch, and numpy in your GPU worker venv."
        ) from exc

    cmd = [
        "ffmpeg",
        "-i",
        audio_path,
        "-f",
        "f32le",
        "-acodec",
        "pcm_f32le",
        "-ar",
        str(sample_rate),
        "-ac",
        "1",
        "-loglevel",
        "error",
        "pipe:1",
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, check=False)
    except FileNotFoundError as exc:
        raise DependencyError("ffmpeg is not installed or not on PATH on this GPU worker.") from exc

    if result.returncode != 0:
        detail = result.stderr.decode("utf-8", errors="replace").strip() or f"exit {result.returncode}"
        raise InvalidInputError(f"ffmpeg could not decode audio: {detail}")

    audio = np.frombuffer(result.stdout, dtype=np.float32).copy()
    waveform = torch.from_numpy(audio).unsqueeze(0)
    return {"waveform": waveform, "sample_rate": sample_rate}


# --- Alignment & Formatting ---


def align_segments(
    whisper_segments: list[dict[str, Any]],
    speaker_turns: list[tuple[float, float, str]],
    *,
    word_level: bool = False,
) -> list[dict[str, Any]]:
    """Assign speakers to Whisper segments (or words) by majority temporal overlap."""

    def find_speaker(start: float, end: float) -> str:
        overlap_by_speaker: dict[str, float] = {}
        for turn_start, turn_end, speaker in speaker_turns:
            overlap_start = max(start, turn_start)
            overlap_end = min(end, turn_end)
            if overlap_end > overlap_start:
                overlap_by_speaker[speaker] = overlap_by_speaker.get(speaker, 0.0) + (
                    overlap_end - overlap_start
                )
        if not overlap_by_speaker:
            return "Unknown"
        return max(overlap_by_speaker.items(), key=lambda item: item[1])[0]

    if not word_level:
        aligned: list[dict[str, Any]] = []
        for seg in whisper_segments:
            copy = dict(seg)
            copy["speaker"] = find_speaker(float(seg.get("start", 0.0)), float(seg.get("end", 0.0)))
            aligned.append(copy)
        return aligned

    merged: list[dict[str, Any]] = []
    for seg in whisper_segments:
        words = seg.get("words") or []
        if not words:
            copy = dict(seg)
            copy["speaker"] = find_speaker(float(seg.get("start", 0.0)), float(seg.get("end", 0.0)))
            merged.append(copy)
            continue
        for word_info in words:
            w_start = float(word_info["start"])
            w_end = float(word_info["end"])
            word_text = str(word_info["word"])
            speaker = find_speaker(w_start, w_end)
            if merged and merged[-1]["speaker"] == speaker:
                merged[-1]["text"] += word_text
                merged[-1]["end"] = w_end
            else:
                merged.append(
                    {
                        "start": w_start,
                        "end": w_end,
                        "text": word_text,
                        "speaker": speaker,
                    }
                )
    return merged


def format_time(seconds: float) -> str:
    minutes, secs = divmod(max(0.0, float(seconds)), 60.0)
    hours, mins = divmod(int(minutes), 60)
    if hours > 0:
        return f"{hours}:{mins:02d}:{secs:06.3f}"
    return f"{mins:02d}:{secs:06.3f}"


def normalize_segments(
    raw_segments: list[dict[str, Any]],
    speaker_map: dict[str, str],
    *,
    diarized: bool,
) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for seg in raw_segments:
        text = str(seg.get("text", "")).strip()
        if not text:
            continue
        entry: dict[str, Any] = {
            "start": round(float(seg.get("start", 0.0)), 3),
            "end": round(float(seg.get("end", 0.0)), 3),
            "text": text,
        }
        if diarized:
            speaker_id = str(seg.get("speaker", "Unknown"))
            entry["speakerId"] = speaker_id
            entry["speaker"] = speaker_map.get(speaker_id, speaker_id)
        normalized.append(entry)
    return normalized


def format_transcript(
    segments: list[dict[str, Any]],
    *,
    fmt: str,
    diarized: bool,
    payload: dict[str, Any] | None = None,
) -> str:
    if fmt == "json":
        return json.dumps(payload or {"segments": segments}, indent=2, ensure_ascii=False)

    lines: list[str] = []
    prev_speaker: str | None = None
    for seg in segments:
        text = seg["text"].strip()
        if not text:
            continue
        speaker = seg.get("speaker") if diarized else None
        if speaker is not None and prev_speaker is not None and speaker != prev_speaker:
            lines.append("")
        if fmt == "timestamped":
            ts = f"[{format_time(seg['start'])} --> {format_time(seg['end'])}]"
            if speaker is not None:
                lines.append(f"{ts} {speaker}: {text}")
            else:
                lines.append(f"{ts} {text}")
        else:
            if speaker is not None:
                lines.append(f"{speaker}: {text}")
            else:
                lines.append(text)
        prev_speaker = speaker

    return "\n".join(lines)


# --- Engine ---


class WhisperMlxEngine:
    """Runs Whisper GPU transcription (MLX, CUDA, or ROCm) and optional parallel pyannote diarization."""

    def __init__(
        self,
        *,
        default_model: str = DEFAULT_WHISPER_MODEL,
        default_diarization_model: str = DEFAULT_PYANNOTE_MODEL,
        hf_rageveil_path: str = DEFAULT_HF_RAGEVEIL_PATH,
        transcribe_fn: Callable[..., dict[str, Any]] | None = None,
        diarize_fn: Callable[..., list[tuple[float, float, str]]] | None = None,
        token_resolver: Callable[[str | None], str] | None = None,
        enforce_gpu: bool | None = None,
        enforce_apple_silicon: bool | None = None,
        gpu_info: GpuInfo | None = None,
    ) -> None:
        self.default_model = default_model
        self.default_diarization_model = default_diarization_model
        self.hf_rageveil_path = hf_rageveil_path
        self._transcribe_fn = transcribe_fn
        self._diarize_fn = diarize_fn
        self._token_resolver = token_resolver
        if enforce_gpu is not None:
            self._enforce_gpu = enforce_gpu
        elif enforce_apple_silicon is not None:
            self._enforce_gpu = enforce_apple_silicon
        else:
            self._enforce_gpu = True
        self._gpu_info = gpu_info
        self._pyannote_lock = threading.Lock()
        self._whisper_lock = threading.Lock()
        self._pyannote_pipelines: dict[str, Any] = {}
        self._faster_whisper_models: dict[tuple[str, str], Any] = {}
        self._torch_whisper_models: dict[str, Any] = {}
        self.whisper_loaded_models: set[str] = set()

    @property
    def gpu(self) -> GpuInfo:
        if self._gpu_info is None:
            self._gpu_info = detect_gpu()
        return self._gpu_info

    @property
    def pyannote_loaded_models(self) -> list[str]:
        return sorted(self._pyannote_pipelines.keys())

    def _run_whisper_mlx(
        self,
        audio_path: str,
        *,
        model: str,
        word_level: bool,
        language: str | None,
        task: str,
    ) -> dict[str, Any]:
        try:
            import mlx_whisper  # type: ignore[import-not-found]
        except ImportError as exc:
            raise DependencyError(
                "mlx-whisper is not installed in the configured Python environment. "
                "Install it on your Apple Silicon MacBook (e.g. `pip install mlx-whisper` in ~/whisper-mlx/.venv)."
            ) from exc

        print(f"  [whisper:mlx] Transcribing with {model}...", file=sys.stderr, flush=True)
        kwargs: dict[str, Any] = {
            "path_or_hf_repo": model,
            "condition_on_previous_text": False,
            "hallucination_silence_threshold": 1.0,
            "word_timestamps": word_level,
            "task": task,
            "verbose": False,
        }
        if language:
            kwargs["language"] = language
        result = mlx_whisper.transcribe(audio_path, **kwargs)
        self.whisper_loaded_models.add(model)
        return dict(result)

    def _run_whisper_cuda(
        self,
        audio_path: str,
        *,
        model: str,
        word_level: bool,
        language: str | None,
        task: str,
        gpu: GpuInfo,
    ) -> dict[str, Any]:
        # Prefer faster-whisper (CTranslate2 CUDA) — fits full large-v3 in ~2.5-3.2 GB VRAM on old GPUs.
        try:
            from faster_whisper import WhisperModel  # type: ignore[import-not-found]

            compute_type = select_cuda_compute_type(gpu.vram_mb, gpu.compute_capability)
            cache_key = (model, compute_type)
            with self._whisper_lock:
                fw_model = self._faster_whisper_models.get(cache_key)
                if fw_model is None:
                    print(
                        f"  [whisper:cuda] Loading faster-whisper {model} ({compute_type}) on {gpu.name}...",
                        file=sys.stderr,
                        flush=True,
                    )
                    fw_model = WhisperModel(model, device="cuda", compute_type=compute_type)
                    self._faster_whisper_models[cache_key] = fw_model

            print(f"  [whisper:cuda] Transcribing with {model}...", file=sys.stderr, flush=True)
            seg_iter, info = fw_model.transcribe(
                audio_path,
                language=language,
                task=task,
                condition_on_previous_text=False,
                hallucination_silence_threshold=1.0,
                word_timestamps=word_level,
                vad_filter=True,
            )
            segments: list[dict[str, Any]] = []
            text_parts: list[str] = []
            for seg in seg_iter:
                item: dict[str, Any] = {
                    "start": float(seg.start),
                    "end": float(seg.end),
                    "text": str(seg.text),
                }
                if word_level and getattr(seg, "words", None):
                    item["words"] = [
                        {"start": float(w.start), "end": float(w.end), "word": str(w.word)} for w in seg.words
                    ]
                segments.append(item)
                if seg.text.strip():
                    text_parts.append(seg.text.strip())
            self.whisper_loaded_models.add(model)
            return {
                "language": getattr(info, "language", None) or language,
                "text": " ".join(text_parts),
                "segments": segments,
            }
        except ImportError:
            pass

        return self._run_whisper_torch_gpu(
            audio_path,
            model=model,
            word_level=word_level,
            language=language,
            task=task,
            gpu=gpu,
        )

    def _run_whisper_torch_gpu(
        self,
        audio_path: str,
        *,
        model: str,
        word_level: bool,
        language: str | None,
        task: str,
        gpu: GpuInfo,
    ) -> dict[str, Any]:
        try:
            import whisper  # type: ignore[import-not-found]
        except ImportError as exc:
            raise DependencyError(
                f"Neither faster-whisper nor openai-whisper is installed on this {gpu.backend.upper()} GPU worker. "
                "Install `faster-whisper` (recommended for NVIDIA CUDA) or `openai-whisper`."
            ) from exc

        with self._whisper_lock:
            loaded = self._torch_whisper_models.get(model)
            if loaded is None:
                print(
                    f"  [whisper:{gpu.backend}] Loading openai-whisper {model} on {gpu.name}...",
                    file=sys.stderr,
                    flush=True,
                )
                loaded = whisper.load_model(model, device="cuda")
                self._torch_whisper_models[model] = loaded

        kwargs: dict[str, Any] = {
            "condition_on_previous_text": False,
            "word_timestamps": word_level,
            "task": task,
            "fp16": True,
            "verbose": False,
        }
        if language:
            kwargs["language"] = language
        result = loaded.transcribe(audio_path, **kwargs)
        self.whisper_loaded_models.add(model)
        return dict(result)

    def _run_whisper(
        self,
        audio_path: str,
        *,
        model: str,
        word_level: bool,
        language: str | None,
        task: str,
        gpu: GpuInfo,
    ) -> dict[str, Any]:
        if self._transcribe_fn is not None:
            result = self._transcribe_fn(
                audio_path,
                model=model,
                word_level=word_level,
                language=language,
                task=task,
            )
            self.whisper_loaded_models.add(model)
            return result

        resolved_model = resolve_model_for_backend(model, gpu.backend)
        if gpu.backend == "mlx":
            return self._run_whisper_mlx(
                audio_path,
                model=resolved_model,
                word_level=word_level,
                language=language,
                task=task,
            )
        if gpu.backend == "cuda":
            return self._run_whisper_cuda(
                audio_path,
                model=resolved_model,
                word_level=word_level,
                language=language,
                task=task,
                gpu=gpu,
            )
        if gpu.backend == "rocm":
            return self._run_whisper_torch_gpu(
                audio_path,
                model=resolved_model,
                word_level=word_level,
                language=language,
                task=task,
                gpu=gpu,
            )
        raise PlatformError(f"Unsupported local GPU backend: {gpu.backend}")

    def _choose_pyannote_device(self, gpu: GpuInfo) -> str:
        import torch  # type: ignore[import-not-found]

        if gpu.backend == "mlx":
            return "mps" if torch.backends.mps.is_available() else "cpu"
        # On older < 7.5 GB VRAM CUDA/ROCm laptop GPUs, keep pyannote on CPU so it runs in parallel
        # with Whisper large-v3 on the GPU without triggering CUDA OOM.
        if gpu.backend in ("cuda", "rocm") and torch.cuda.is_available():
            if gpu.vram_mb is None or gpu.vram_mb >= 7_500:
                return "cuda"
        return "cpu"

    def _get_pyannote_pipeline(self, model_id: str, hf_token: str, gpu: GpuInfo) -> Any:
        with self._pyannote_lock:
            cached = self._pyannote_pipelines.get(model_id)
            if cached is not None:
                return cached
            try:
                import torch  # type: ignore[import-not-found]
                from pyannote.audio import Pipeline  # type: ignore[import-not-found]
            except ImportError as exc:
                raise DependencyError(
                    "pyannote-audio is not installed in the configured Python environment. "
                    "Install it on your GPU worker (`pip install pyannote-audio`)."
                ) from exc

            device_name = self._choose_pyannote_device(gpu)
            print(f"  [diarize] Loading pyannote pipeline {model_id} on {device_name}...", file=sys.stderr, flush=True)
            pipeline = Pipeline.from_pretrained(model_id, token=hf_token)
            pipeline.to(torch.device(device_name))
            self._pyannote_pipelines[model_id] = pipeline
            return pipeline

    def _run_diarization(
        self,
        audio_path: str,
        *,
        diarization_model: str,
        hf_token: str,
        num_speakers: int | None,
        gpu: GpuInfo,
    ) -> list[tuple[float, float, str]]:
        if self._diarize_fn is not None:
            return self._diarize_fn(
                audio_path,
                diarization_model=diarization_model,
                hf_token=hf_token,
                num_speakers=num_speakers,
            )

        print("  [diarize] Loading audio via ffmpeg...", file=sys.stderr, flush=True)
        audio_data = load_audio_as_waveform(audio_path)
        pipeline = self._get_pyannote_pipeline(diarization_model, hf_token, gpu)
        print("  [diarize] Running speaker diarization...", file=sys.stderr, flush=True)
        try:
            output = pipeline(audio_data, num_speakers=num_speakers)
        except RuntimeError as exc:
            # Graceful fallback for older GPUs that OOM when Whisper and pyannote share VRAM.
            if "out of memory" in str(exc).lower():
                import torch  # type: ignore[import-not-found]

                print("  [diarize] GPU OOM detected; retrying pyannote on CPU...", file=sys.stderr, flush=True)
                pipeline.to(torch.device("cpu"))
                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
                output = pipeline(audio_data, num_speakers=num_speakers)
            else:
                raise

        diarization = getattr(output, "speaker_diarization", output)

        turns: list[tuple[float, float, str]] = []
        for turn, _, speaker in diarization.itertracks(yield_label=True):
            turns.append((float(turn.start), float(turn.end), str(speaker)))
        print(
            f"  [diarize] Found {len({t[2] for t in turns})} speakers, {len(turns)} turns",
            file=sys.stderr,
            flush=True,
        )
        return turns

    def transcribe(
        self,
        audio_path: str,
        *,
        diarize: bool = False,
        num_speakers: int | None = None,
        word_level: bool = False,
        fmt: str = "text",
        language: str | None = None,
        task: str = "transcribe",
        model: str | None = None,
        diarization_model: str | None = None,
        hf_rageveil_path: str | None = None,
        seed_name: str | None = None,
    ) -> dict[str, Any]:
        if fmt not in VALID_FORMATS:
            raise InvalidInputError(f"format must be one of {', '.join(VALID_FORMATS)}")
        if task not in VALID_TASKS:
            raise InvalidInputError(f"task must be one of {', '.join(VALID_TASKS)}")
        if num_speakers is not None and (not isinstance(num_speakers, int) or num_speakers < 1 or num_speakers > 32):
            raise InvalidInputError("numSpeakers must be an integer between 1 and 32")

        audio = Path(audio_path)
        if not audio.exists():
            raise InvalidInputError(f"Audio file not found: {audio_path}")
        if not audio.is_file():
            raise InvalidInputError(f"Audio path is not a regular file: {audio_path}")

        gpu = self.gpu
        if self._enforce_gpu and self._transcribe_fn is None:
            gpu = require_gpu(gpu)

        requested_model = (model or "").strip() or self.default_model
        effective_model = (
            requested_model
            if self._transcribe_fn is not None
            else resolve_model_for_backend(requested_model, gpu.backend)
        )
        pyannote_model = (diarization_model or "").strip() or self.default_diarization_model
        lang = (language or "").strip() or None

        speaker_turns: list[tuple[float, float, str]] = []
        if diarize:
            rageveil_entry = (hf_rageveil_path or "").strip() or self.hf_rageveil_path
            if self._token_resolver is not None:
                hf_token = self._token_resolver(rageveil_entry)
            else:
                hf_token = resolve_hf_token(rageveil_entry)

            with ThreadPoolExecutor(max_workers=2) as pool:
                diarize_future: Future[list[tuple[float, float, str]]] = pool.submit(
                    self._run_diarization,
                    str(audio),
                    diarization_model=pyannote_model,
                    hf_token=hf_token,
                    num_speakers=num_speakers,
                    gpu=gpu,
                )
                whisper_future: Future[dict[str, Any]] = pool.submit(
                    self._run_whisper,
                    str(audio),
                    model=requested_model,
                    word_level=word_level,
                    language=lang,
                    task=task,
                    gpu=gpu,
                )

                try:
                    speaker_turns = diarize_future.result()
                except WhisperWorkerError:
                    raise
                except Exception as exc:
                    err_text = str(exc)
                    if "401" in err_text or "403" in err_text or "gated" in err_text.lower():
                        raise AuthRejectedError(
                            "HuggingFace rejected the token for pyannote diarization. "
                            f"Accept model terms at https://huggingface.co/{pyannote_model} "
                            "and https://huggingface.co/pyannote/segmentation-3.0."
                        ) from exc
                    raise WhisperWorkerError("diarization_failed", f"pyannote diarization failed: {err_text}") from exc

                whisper_result = whisper_future.result()
        else:
            whisper_result = self._run_whisper(
                str(audio),
                model=requested_model,
                word_level=word_level,
                language=lang,
                task=task,
                gpu=gpu,
            )

        raw_segments = list(whisper_result.get("segments") or [])
        plain_text = str(whisper_result.get("text") or "").strip()
        if not raw_segments and plain_text:
            raw_segments = [{"start": 0.0, "end": 0.0, "text": plain_text}]

        speaker_map: dict[str, str] = {}
        if diarize:
            if speaker_turns:
                raw_segments = align_segments(raw_segments, speaker_turns, word_level=word_level)
                speaker_ids = sorted({str(s.get("speaker", "Unknown")) for s in raw_segments} - {"Unknown"})
                seed = seed_name if seed_name is not None else str(audio.resolve())
                speaker_map = build_speaker_map(speaker_ids, seed)
            else:
                for seg in raw_segments:
                    seg["speaker"] = "Unknown"

        segments = normalize_segments(raw_segments, speaker_map, diarized=diarize)
        if not plain_text:
            plain_text = " ".join(seg["text"] for seg in segments).strip()

        duration_seconds = round(max((seg["end"] for seg in segments), default=0.0), 3)
        detected_language = whisper_result.get("language") or lang

        payload: dict[str, Any] = {
            "model": effective_model,
            "diarized": diarize,
            "format": fmt,
            "text": plain_text,
            "segments": segments,
            "durationSeconds": duration_seconds,
            "gpu": asdict(gpu) if False else gpu.to_dict(),
        }
        if detected_language:
            payload["language"] = str(detected_language)
        if diarize:
            payload["diarizationModel"] = pyannote_model
            payload["speakers"] = speaker_map

        payload["formatted"] = format_transcript(
            segments,
            fmt=fmt,
            diarized=diarize,
            payload=payload,
        )
        return payload


# --- CLI ---


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Transcribe audio with Whisper (large-v3 on MLX/CUDA/ROCm GPU) and optional pyannote diarization.",
    )
    parser.add_argument("audio", nargs="?", help="Path to audio file (or use --stdin-mime to read bytes on stdin)")
    parser.add_argument("--probe-gpu", action="store_true", help="Print detected GPU info and diarization readiness as JSON and exit")
    parser.add_argument("--stdin-mime", default=None, help="Read raw audio bytes from stdin with this MIME type")
    parser.add_argument("--filename", default=None, help="Optional original filename when reading from stdin")
    parser.add_argument("--model", default=DEFAULT_WHISPER_MODEL, help=f"Whisper model (default: {DEFAULT_WHISPER_MODEL})")
    parser.add_argument("--diarize", action="store_true", help="Enable pyannote speaker diarization in parallel")
    parser.add_argument(
        "--diarization-model",
        default=DEFAULT_PYANNOTE_MODEL,
        help=f"pyannote diarization model (default: {DEFAULT_PYANNOTE_MODEL})",
    )
    parser.add_argument("--num-speakers", type=int, default=None, help="Exact speaker count when --diarize is set")
    parser.add_argument("--word-level", action="store_true", help="Word-level timestamps for finer speaker alignment")
    parser.add_argument("--format", choices=VALID_FORMATS, default="text", help="Formatted output style")
    parser.add_argument("--language", default=None, help="Optional ISO language code (auto-detected if omitted)")
    parser.add_argument("--task", choices=VALID_TASKS, default="transcribe", help="Whisper task")
    parser.add_argument(
        "--hf-rageveil-path",
        default=DEFAULT_HF_RAGEVEIL_PATH,
        help=f"Rageveil secret path for HF token (default: {DEFAULT_HF_RAGEVEIL_PATH})",
    )
    return parser


@contextlib.contextmanager
def result_channel() -> Iterator[IO[str]]:
    """Keep the process's standard output for the one JSON document its caller parses.

    Whisper and the model libraries print progress to standard output, from Python and from native code.
    Inside the block both `sys.stdout` and file descriptor 1 lead to standard error; the yielded stream is
    the original standard output.
    """
    sys.stdout.flush()
    original_fd = os.dup(1)
    original_stdout = sys.stdout
    try:
        os.dup2(2, 1)
        sys.stdout = sys.stderr
        with os.fdopen(original_fd, "w", encoding="utf-8", closefd=False) as channel:
            yield channel
    finally:
        sys.stdout = original_stdout
        os.dup2(original_fd, 1)
        os.close(original_fd)


def main(argv: list[str] | None = None, *, engine: WhisperMlxEngine | None = None) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(argv)
    with result_channel() as channel:
        return _run_command(args, channel, engine)


def _run_command(args: argparse.Namespace, channel: IO[str], engine: WhisperMlxEngine | None) -> int:
    if args.probe_gpu:
        gpu = detect_gpu()
        print(
            json.dumps(
                {
                    **gpu.to_dict(),
                    "platform": platform.system().lower(),
                    "arch": platform.machine().lower(),
                    "model": resolve_model_for_backend(args.model, gpu.backend),
                    "diarizationModel": args.diarization_model,
                    "diarizationReady": check_diarization_ready(args.hf_rageveil_path),
                }
            ),
            file=channel,
        )
        return 0

    temp_file: Path | None = None
    try:
        if args.stdin_mime is not None:
            raw_bytes = sys.stdin.buffer.read()
            if not raw_bytes:
                raise InvalidInputError("No audio bytes received on stdin.")
            suffix = extension_for_audio(args.stdin_mime, args.filename)
            fd, temp_name = tempfile.mkstemp(prefix="omfp-whisper-", suffix=suffix)
            os.chmod(temp_name, 0o600)
            with os.fdopen(fd, "wb") as handle:
                handle.write(raw_bytes)
            temp_file = Path(temp_name)
            audio_path = str(temp_file)
            seed_name = args.filename or "stdin-audio"
        elif args.audio:
            audio_path = args.audio
            seed_name = None
        else:
            raise InvalidInputError("Provide an audio path or --stdin-mime.")

        if engine is None:
            engine = WhisperMlxEngine(
                default_model=args.model,
                default_diarization_model=args.diarization_model,
                hf_rageveil_path=args.hf_rageveil_path,
            )
        result = engine.transcribe(
            audio_path,
            diarize=args.diarize,
            num_speakers=args.num_speakers,
            word_level=args.word_level,
            fmt=args.format,
            language=args.language,
            task=args.task,
            model=args.model,
            diarization_model=args.diarization_model,
            hf_rageveil_path=args.hf_rageveil_path,
            seed_name=seed_name,
        )
        print(json.dumps(result, ensure_ascii=False), file=channel)
        return 0
    except WhisperWorkerError as exc:
        print(json.dumps({"error": {"code": exc.code, "message": exc.message}}), file=sys.stderr)
        return 1
    except Exception as exc:
        print(json.dumps({"error": {"code": "internal", "message": str(exc)}}), file=sys.stderr)
        return 1
    finally:
        if temp_file is not None:
            try:
                temp_file.unlink(missing_ok=True)
            except OSError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
