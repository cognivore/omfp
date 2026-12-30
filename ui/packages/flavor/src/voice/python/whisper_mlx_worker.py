#!/usr/bin/env python3
"""Local GPU speech-to-text and speaker diarization worker (~/whisper-mlx style + CUDA/ROCm).

Supports heterogeneous GPU fleets without ever falling back to CPU-only hosts like Dune:
  - Apple Silicon MacBook (darwin/arm64): `mlx_whisper` (`mlx-community/whisper-large-v3-mlx`).
  - Linux NVIDIA CUDA (e.g. older Turing/Pascal laptop GPUs): `faster-whisper` (`large-v3` with
    VRAM/compute-aware `float16` or `int8_float16`) or `openai-whisper` on CUDA.
  - Linux AMD ROCm: PyTorch GPU `openai-whisper` (`large-v3`).

Speaker diarization uses NVIDIA Nemotron 3 Diarization (`nvidia/Nemotron-3-Diarization`, open weights,
no HuggingFace token, at most eight speakers): its MLX conversion through `mlx-audio` on Apple Silicon and
the original weights through `transformers` + torch on CUDA/ROCm. It takes seconds per hour of audio, so
it runs before Whisper. `pyannote/speaker-diarization-community-1` remains for what Nemotron cannot
serve (more than eight requested speakers, or no Nemotron runtime installed) and when it is the configured
model. It runs on CUDA with >= 7.5 GB VRAM, otherwise on the CPU, with an automatic out-of-memory fallback.

Whisper on CUDA runs through CTranslate2, which cannot use GPU memory that PyTorch holds. A diarization model
therefore borrows the GPU for its run only, and on a card under 12 GB pyannote finishes before Whisper starts.

HuggingFace tokens for the gated pyannote models are resolved only when pyannote runs, from:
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
import gc
import hashlib
import importlib.util
import json
import math
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import threading
from typing import IO, Any, Callable, Iterable, Iterator, Literal, Mapping, NamedTuple, Protocol, Sequence

# --- Constants ---

DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-mlx"
DEFAULT_CUDA_WHISPER_MODEL = "large-v3"
NEMOTRON_DIARIZATION_MODEL = "nvidia/Nemotron-3-Diarization"
NEMOTRON_MLX_DIARIZATION_MODEL = "mlx-community/Nemotron-3-Diarization"
# The model has eight output channels, one per speaker in order of first arrival.
NEMOTRON_MAX_SPEAKERS = 8
# Nemotron merges voices once a recording is crowded: it reported six speakers on a thirteen-speaker earnings
# call. From this many detected speakers on, pyannote counts them as well (see `needs_speaker_recount`).
NEMOTRON_CROWDED_SPEAKERS = 6
DEFAULT_DIARIZATION_MODEL = NEMOTRON_DIARIZATION_MODEL
DEFAULT_PYANNOTE_MODEL = "pyannote/speaker-diarization-community-1"
DEFAULT_HF_RAGEVEIL_PATH = "huggingface.co/doma@doma.dev/Big_Token_Doma"
DIARIZATION_SAMPLE_RATE = 16000
# How far from a speaker turn recognised speech may lie and still belong to it (see `align_segments`).
NEAREST_TURN_SECONDS = 1.0
# Below this much VRAM pyannote stays on the CPU, next to Whisper on the GPU.
PYANNOTE_GPU_MIN_VRAM_MB = 7_500
# From this much VRAM on, pyannote and Whisper large-v3 fit on the GPU together (see `pyannote_schedule`).
SHARED_GPU_MIN_VRAM_MB = 12_000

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


# --- Speaker Diarization Engines ---

NemotronRuntime = Literal["mlx-audio", "transformers"]
DiarizationRuntime = Literal["mlx-audio", "transformers", "pyannote.audio"]
DiarizationFamily = Literal["nemotron", "pyannote"]
FallbackReason = Literal["speaker_limit", "runtime_missing"]


class SpeakerTurn(NamedTuple):
    """One stretch of a single speaker's activity, in seconds from the start of the recording."""

    start: float
    end: float
    speaker: str


@dataclass(frozen=True, slots=True)
class DiarizationFallback:
    """Why pyannote diarizes a request whose configured model is Nemotron 3 Diarization.

    `message` is a full sentence stating the cause; callers append what happened next.
    """

    requested_model: str
    reason: FallbackReason
    message: str


@dataclass(frozen=True, slots=True)
class UseNemotron:
    """Diarize with these Nemotron 3 Diarization weights on this runtime."""

    model: str
    runtime: NemotronRuntime


@dataclass(frozen=True, slots=True)
class UsePyannote:
    """Diarize with this pyannote pipeline; `fallback` is set when the request asked for Nemotron."""

    model: str
    fallback: DiarizationFallback | None


class DiarizationEnvironment(Protocol):
    """Which diarization engines a worker's Python environment can run."""

    def nemotron_runtime(self, backend: GpuBackend) -> NemotronRuntime | None: ...

    def pyannote_installed(self) -> bool: ...


def diarization_family(model_id: str) -> DiarizationFamily:
    """Nemotron when the model's own name says so; any other id or path is a pyannote pipeline, as before."""
    name = model_id.strip().rstrip("/").rsplit("/", 1)[-1].lower()
    return "nemotron" if "nemotron" in name and "diariz" in name else "pyannote"


def resolve_nemotron_model(model_id: str, runtime: NemotronRuntime) -> str:
    """Pick the published weights each runtime loads; other repositories and local paths stay as given."""
    cleaned = model_id.strip()
    if runtime == "mlx-audio" and cleaned == NEMOTRON_DIARIZATION_MODEL:
        return NEMOTRON_MLX_DIARIZATION_MODEL
    if runtime == "transformers" and cleaned == NEMOTRON_MLX_DIARIZATION_MODEL:
        return NEMOTRON_DIARIZATION_MODEL
    return cleaned


def choose_diarizer(
    requested_model: str,
    num_speakers: int | None,
    nemotron_runtime: NemotronRuntime | None,
) -> UseNemotron | UsePyannote:
    """Decide which engine diarizes one request, from the configured model and what this worker can run.

    Nemotron 3 Diarization serves every request it can. pyannote takes over, with the reason recorded, when
    the caller names more speakers than Nemotron has output channels or when no Nemotron runtime is installed.
    """
    requested = requested_model.strip() or DEFAULT_DIARIZATION_MODEL
    if diarization_family(requested) == "pyannote":
        return UsePyannote(model=requested, fallback=None)
    if num_speakers is not None and num_speakers > NEMOTRON_MAX_SPEAKERS:
        return UsePyannote(
            model=DEFAULT_PYANNOTE_MODEL,
            fallback=DiarizationFallback(
                requested_model=requested,
                reason="speaker_limit",
                message=(
                    f"Nemotron 3 Diarization tracks at most {NEMOTRON_MAX_SPEAKERS} speakers and numSpeakers is "
                    f"{num_speakers}."
                ),
            ),
        )
    if nemotron_runtime is None:
        return UsePyannote(
            model=DEFAULT_PYANNOTE_MODEL,
            fallback=DiarizationFallback(
                requested_model=requested,
                reason="runtime_missing",
                message=(
                    "No Nemotron 3 Diarization runtime is installed in this worker's Python environment "
                    "(mlx-audio on Apple Silicon, transformers with torch on CUDA/ROCm)."
                ),
            ),
        )
    return UseNemotron(model=resolve_nemotron_model(requested, nemotron_runtime), runtime=nemotron_runtime)


def _describe_observed(value: object) -> str:
    text = repr(value)
    return text if len(text) <= 60 else f"{text[:57]}..."


def checked_speaker_turns(raw: Iterable[Sequence[object]], *, source: str) -> list[SpeakerTurn]:
    """Admit speaker activity reported by a model runtime as speaker turns.

    A turn needs finite start and end seconds with 0 <= start <= end and a speaker label. A span of no
    duration carries no speech and is left out. Anything else means the runtime is defective, and its
    output must not label a transcript.
    """
    turns: list[SpeakerTurn] = []
    for index, item in enumerate(raw):
        fields = tuple(item)
        problem: str | None = None
        if len(fields) != 3:
            problem = f"it has {len(fields)} fields instead of start, end and speaker"
        else:
            start, end, speaker = fields
            if type(start) not in (int, float) or type(end) not in (int, float):
                problem = "its start and end are not plain numbers"
            elif not (math.isfinite(start) and math.isfinite(end)):
                problem = "its start or end is not finite"
            elif start < 0 or end < start:
                problem = "it starts before the recording or ends before it starts"
            elif type(speaker) is not str or speaker == "":
                problem = "it has no speaker label"
            elif end > start:
                turns.append(SpeakerTurn(float(start), float(end), speaker))
        if problem is not None:
            raise WhisperWorkerError(
                "diarization_failed",
                f"{source} reported speaker activity that cannot be a speaker turn: entry {index} is "
                f"{_describe_observed(fields)} and {problem}. A turn needs finite start and end seconds with "
                "0 <= start <= end and a speaker label, so the transcript was not attributed to speakers.",
            )
    return turns


def limit_speakers(turns: Sequence[SpeakerTurn], max_speakers: int) -> list[SpeakerTurn]:
    """Keep the `max_speakers` speakers who spoke longest (the earlier arrival wins a tie), in order."""
    activity: dict[str, float] = {}
    arrival: dict[str, int] = {}
    for position, turn in enumerate(turns):
        activity[turn.speaker] = activity.get(turn.speaker, 0.0) + (turn.end - turn.start)
        arrival.setdefault(turn.speaker, position)
    if len(activity) <= max_speakers:
        return list(turns)
    ranked = sorted(activity, key=lambda speaker: (-activity[speaker], arrival[speaker]))
    kept = frozenset(ranked[:max_speakers])
    return [turn for turn in turns if turn.speaker in kept]


def needs_speaker_recount(turns: Sequence[SpeakerTurn], num_speakers: int | None) -> bool:
    """Whether Nemotron's turns are crowded enough that more people may have spoken than it can tell apart.

    A caller who states the speaker count has settled the question.
    """
    return num_speakers is None and len({turn.speaker for turn in turns}) >= NEMOTRON_CROWDED_SPEAKERS


PyannoteSchedule = Literal["with-whisper", "before-whisper"]


def pyannote_schedule(gpu: GpuInfo) -> PyannoteSchedule:
    """Whether pyannote may run while Whisper transcribes, or must finish and free the GPU first.

    Whisper runs through CTranslate2, which cannot use memory PyTorch has taken, and the two together need
    more than a small card has. On a CUDA/ROCm card large enough for pyannote but under
    `SHARED_GPU_MIN_VRAM_MB`, pyannote goes first. Elsewhere they run together: on a large card, on unified
    memory, and when pyannote is on the CPU anyway (a card under `PYANNOTE_GPU_MIN_VRAM_MB`).
    """
    if gpu.backend not in ("cuda", "rocm") or gpu.vram_mb is None:
        return "with-whisper"
    if PYANNOTE_GPU_MIN_VRAM_MB <= gpu.vram_mb < SHARED_GPU_MIN_VRAM_MB:
        return "before-whisper"
    return "with-whisper"


def release_torch_memory() -> None:
    """Give back the GPU memory PyTorch keeps cached after its tensors are freed.

    Another allocator on the same GPU (CTranslate2 for Whisper, any other program) cannot use those blocks
    until PyTorch lets go of them. Does nothing in a process that has not imported torch.
    """
    gc.collect()
    torch = sys.modules.get("torch")
    if torch is None:
        return
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    if torch.backends.mps.is_available():
        torch.mps.empty_cache()


def release_accelerator_memory() -> None:
    """Give back the cached GPU memory of every framework this process has imported: PyTorch and MLX.

    For a worker with no model in use. MLX is left alone between the steps of one request, since Whisper
    on Apple Silicon reuses what the diarizer freed.
    """
    release_torch_memory()
    mlx_core = sys.modules.get("mlx.core")
    clear_cache = getattr(mlx_core, "clear_cache", None)
    if clear_cache is None:
        # MLX releases before `mlx.core.clear_cache` kept it under `mlx.core.metal`.
        clear_cache = getattr(getattr(mlx_core, "metal", None), "clear_cache", None)
    if clear_cache is not None:
        clear_cache()


def _module_available(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, AttributeError, ValueError):
        # A missing or broken parent package means the engine cannot be imported either.
        return False


class InstalledDiarizationPackages:
    """Reads which diarization engines this interpreter can import; a process asks once per package."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._known: dict[str, bool] = {}

    def _has(self, module: str) -> bool:
        with self._lock:
            known = self._known.get(module)
            if known is None:
                known = _module_available(module)
                self._known[module] = known
            return known

    def nemotron_runtime(self, backend: GpuBackend) -> NemotronRuntime | None:
        if backend == "mlx" and self._has("mlx_audio.vad"):
            return "mlx-audio"
        if self._has("torch") and self._has("transformers.models.nemotron3_diarization"):
            return "transformers"
        return None

    def pyannote_installed(self) -> bool:
        return self._has("pyannote.audio")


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


def diarization_runtime(
    diarization_model: str = DEFAULT_DIARIZATION_MODEL,
    *,
    backend: GpuBackend,
    environment: DiarizationEnvironment | None = None,
) -> DiarizationRuntime | None:
    """The engine that diarizes an ordinary request on this worker, or None when none is installed."""
    installed = environment if environment is not None else InstalledDiarizationPackages()
    choice = choose_diarizer(diarization_model, None, installed.nemotron_runtime(backend))
    if isinstance(choice, UseNemotron):
        return choice.runtime
    return "pyannote.audio" if installed.pyannote_installed() else None


def check_diarization_ready(
    rageveil_path: str | None = None,
    *,
    diarization_model: str = DEFAULT_DIARIZATION_MODEL,
    backend: GpuBackend | None = None,
    environment: DiarizationEnvironment | None = None,
    env: Mapping[str, str] | None = None,
    home: Path | None = None,
    rageveil_runner: Callable[[str], tuple[int, str, str]] | None = None,
) -> bool:
    """Whether this worker can diarize an ordinary request with its configured model.

    Nemotron 3 Diarization needs only its runtime. pyannote also needs a resolvable HuggingFace token,
    which is looked up (and never printed) only when pyannote is the engine that would run.
    """
    runtime = diarization_runtime(
        diarization_model,
        backend=backend if backend is not None else detect_gpu().backend,
        environment=environment,
    )
    if runtime is None:
        return False
    if runtime != "pyannote.audio":
        return True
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


def decode_audio_pcm(audio_path: str, sample_rate: int = DIARIZATION_SAMPLE_RATE) -> Any:
    """Decode any recording ffmpeg reads into mono float32 PCM (a numpy array) at `sample_rate`."""
    try:
        import numpy as np  # type: ignore[import-not-found]
    except ImportError as exc:
        raise DependencyError(
            f"Missing Python dependency for speaker diarization: {exc}. Install numpy in your GPU worker venv."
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

    return np.frombuffer(result.stdout, dtype=np.float32).copy()


def load_audio_as_waveform(audio_path: str, sample_rate: int = DIARIZATION_SAMPLE_RATE) -> dict[str, Any]:
    """Load audio via ffmpeg as a pyannote-compatible waveform dict (bypasses torchcodec)."""
    try:
        import torch  # type: ignore[import-not-found]
    except ImportError as exc:
        raise DependencyError(
            f"Missing Python dependency for pyannote speaker diarization: {exc}. "
            "Install pyannote-audio and torch in your GPU worker venv."
        ) from exc

    audio = decode_audio_pcm(audio_path, sample_rate)
    waveform = torch.from_numpy(audio).unsqueeze(0)
    return {"waveform": waveform, "sample_rate": sample_rate}


# --- Alignment & Formatting ---


def align_segments(
    whisper_segments: list[dict[str, Any]],
    speaker_turns: Sequence[tuple[float, float, str]],
    *,
    word_level: bool = False,
    nearest_turn_seconds: float = NEAREST_TURN_SECONDS,
) -> list[dict[str, Any]]:
    """Assign speakers to Whisper segments (or words) by majority temporal overlap.

    Whisper's timestamps and a diarizer's turn edges disagree by fractions of a second, so speech that
    overlaps no turn goes to the turn that starts or ends within `nearest_turn_seconds` of it; speech
    farther from every turn stays "Unknown".

    With `word_level`, each Whisper segment is split where its speaker changes; a span never outgrows its
    segment, so the transcript keeps Whisper's timestamps.
    """

    def find_speaker(start: float, end: float) -> str:
        overlap_by_speaker: dict[str, float] = {}
        nearest_gap = nearest_turn_seconds
        nearest_speaker = "Unknown"
        for turn_start, turn_end, speaker in speaker_turns:
            overlap_start = max(start, turn_start)
            overlap_end = min(end, turn_end)
            if overlap_end > overlap_start:
                overlap_by_speaker[speaker] = overlap_by_speaker.get(speaker, 0.0) + (
                    overlap_end - overlap_start
                )
            elif not overlap_by_speaker and overlap_start - overlap_end <= nearest_gap:
                # Strictly closer turns replace an earlier candidate; the first turn wins a tie.
                if nearest_speaker == "Unknown" or overlap_start - overlap_end < nearest_gap:
                    nearest_gap = overlap_start - overlap_end
                    nearest_speaker = speaker
        if not overlap_by_speaker:
            return nearest_speaker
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
        span: dict[str, Any] | None = None
        for word_info in words:
            w_start = float(word_info["start"])
            w_end = float(word_info["end"])
            word_text = str(word_info["word"])
            speaker = find_speaker(w_start, w_end)
            if span is not None and span["speaker"] == speaker:
                span["text"] += word_text
                span["end"] = w_end
            else:
                span = {
                    "start": w_start,
                    "end": w_end,
                    "text": word_text,
                    "speaker": speaker,
                }
                merged.append(span)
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

    # A recording with one voice reads as a plain transcript; the structured result still names its speaker.
    labelled = diarized and len({seg.get("speaker") for seg in segments if seg.get("speaker") is not None}) >= 2
    lines: list[str] = []
    prev_speaker: str | None = None
    for seg in segments:
        text = seg["text"].strip()
        if not text:
            continue
        speaker = seg.get("speaker") if labelled else None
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
    """Runs Whisper GPU transcription (MLX, CUDA, or ROCm) and optional speaker diarization.

    Tests replace the effects, never the decisions: `transcribe_fn` stands in for Whisper, `nemotron_fn` for a
    Nemotron runtime, `diarize_fn` for the pyannote pipeline, `token_resolver` for the HuggingFace token
    lookup and `environment` for the packages installed on the worker.
    """

    def __init__(
        self,
        *,
        default_model: str = DEFAULT_WHISPER_MODEL,
        default_diarization_model: str = DEFAULT_DIARIZATION_MODEL,
        hf_rageveil_path: str = DEFAULT_HF_RAGEVEIL_PATH,
        transcribe_fn: Callable[..., dict[str, Any]] | None = None,
        diarize_fn: Callable[..., list[tuple[float, float, str]]] | None = None,
        nemotron_fn: Callable[..., Iterable[Sequence[object]]] | None = None,
        environment: DiarizationEnvironment | None = None,
        token_resolver: Callable[[str | None], str] | None = None,
        enforce_gpu: bool | None = None,
        enforce_apple_silicon: bool | None = None,
        gpu_info: GpuInfo | None = None,
    ) -> None:
        self.default_model = default_model
        self.default_diarization_model = default_diarization_model
        self.hf_rageveil_path = hf_rageveil_path
        self.environment: DiarizationEnvironment = (
            environment if environment is not None else InstalledDiarizationPackages()
        )
        self._transcribe_fn = transcribe_fn
        self._diarize_fn = diarize_fn
        self._nemotron_fn = nemotron_fn
        self._token_resolver = token_resolver
        if enforce_gpu is not None:
            self._enforce_gpu = enforce_gpu
        elif enforce_apple_silicon is not None:
            self._enforce_gpu = enforce_apple_silicon
        else:
            self._enforce_gpu = True
        self._gpu_info = gpu_info
        self._pyannote_lock = threading.Lock()
        self._nemotron_lock = threading.Lock()
        self._whisper_lock = threading.Lock()
        self._pyannote_pipelines: dict[str, Any] = {}
        self._nemotron_models: dict[tuple[NemotronRuntime, str], Any] = {}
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

    @property
    def nemotron_loaded_models(self) -> list[str]:
        return sorted(model for _runtime, model in self._nemotron_models)

    def resident_models(self) -> dict[str, list[str]]:
        """The models this engine currently holds in memory, by kind."""
        return {
            "whisper": sorted(self.whisper_loaded_models),
            "nemotron": self.nemotron_loaded_models,
            "pyannote": self.pyannote_loaded_models,
        }

    def unload_models(self) -> None:
        """Drop every loaded model and give its memory back; the next request loads what it needs again.

        The caller makes sure no request is running.
        """
        with self._whisper_lock:
            self._faster_whisper_models.clear()
            self._torch_whisper_models.clear()
            self.whisper_loaded_models.clear()
        with self._nemotron_lock:
            self._nemotron_models.clear()
        with self._pyannote_lock:
            self._pyannote_pipelines.clear()
        # mlx-whisper keeps the model it used last in a class of its transcribe module.
        holder = getattr(sys.modules.get("mlx_whisper.transcribe"), "ModelHolder", None)
        if holder is not None:
            holder.model = None
            holder.model_path = None
        release_accelerator_memory()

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
        except ImportError:
            return self._run_whisper_torch_gpu(
                audio_path,
                model=model,
                word_level=word_level,
                language=language,
                task=task,
                gpu=gpu,
            )

        # A GPU shared with a desktop or another job can lack the memory its size promises: when the
        # preferred precision does not fit, everything this worker holds is released and the smaller one tried.
        preferred = select_cuda_compute_type(gpu.vram_mb, gpu.compute_capability)
        compute_types = [preferred] if preferred == "int8_float16" else [preferred, "int8_float16"]
        # A precision an earlier request settled on for lack of memory is used again without a new attempt.
        resident = [kind for kind in compute_types if (model, kind) in self._faster_whisper_models]
        attempts = compute_types[compute_types.index(resident[0]) :] if resident else compute_types
        for compute_type in attempts:
            try:
                return self._transcribe_faster_whisper(
                    WhisperModel,
                    audio_path,
                    model=model,
                    compute_type=compute_type,
                    word_level=word_level,
                    language=language,
                    task=task,
                    gpu=gpu,
                )
            except RuntimeError as exc:
                if "out of memory" not in str(exc).lower():
                    raise
                with self._whisper_lock:
                    self._faster_whisper_models.clear()
                self.whisper_loaded_models.discard(model)
                release_torch_memory()
                if compute_type == compute_types[-1]:
                    raise WhisperWorkerError(
                        "gpu_out_of_memory",
                        f"Whisper {model} ran out of GPU memory on {gpu.name} as {compute_type}, the smallest "
                        "precision this worker uses, after it released every other model it held. Another "
                        "program is using the GPU: free it or send the recording to another GPU worker. "
                        "No transcript was produced.",
                    ) from exc
                print(
                    f"  [whisper:cuda] GPU out of memory as {compute_type}; retrying as {compute_types[-1]}...",
                    file=sys.stderr,
                    flush=True,
                )
        raise AssertionError("unreachable: the last precision either returns or raises")

    def _transcribe_faster_whisper(
        self,
        whisper_model_class: Any,
        audio_path: str,
        *,
        model: str,
        compute_type: str,
        word_level: bool,
        language: str | None,
        task: str,
        gpu: GpuInfo,
    ) -> dict[str, Any]:
        cache_key = (model, compute_type)
        with self._whisper_lock:
            fw_model = self._faster_whisper_models.get(cache_key)
            if fw_model is None:
                print(
                    f"  [whisper:cuda] Loading faster-whisper {model} ({compute_type}) on {gpu.name}...",
                    file=sys.stderr,
                    flush=True,
                )
                fw_model = whisper_model_class(model, device="cuda", compute_type=compute_type)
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
            if gpu.vram_mb is None or gpu.vram_mb >= PYANNOTE_GPU_MIN_VRAM_MB:
                return "cuda"
        return "cpu"

    def _get_pyannote_pipeline(self, model_id: str, hf_token: str) -> Any:
        """The pipeline, loaded once and kept off the GPU; a run borrows its device (`_run_diarization`)."""
        with self._pyannote_lock:
            cached = self._pyannote_pipelines.get(model_id)
            if cached is not None:
                return cached
            try:
                from pyannote.audio import Pipeline  # type: ignore[import-not-found]
            except ImportError as exc:
                raise DependencyError(
                    "pyannote-audio is not installed in the configured Python environment. "
                    "Install it on your GPU worker (`pip install pyannote-audio`)."
                ) from exc

            print(f"  [diarize] Loading pyannote pipeline {model_id}...", file=sys.stderr, flush=True)
            pipeline = Pipeline.from_pretrained(model_id, token=hf_token)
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
        pipeline = self._get_pyannote_pipeline(diarization_model, hf_token)
        import torch  # type: ignore[import-not-found]

        device_name = self._choose_pyannote_device(gpu)
        print(f"  [diarize] Running speaker diarization on {device_name}...", file=sys.stderr, flush=True)
        pipeline.to(torch.device(device_name))
        try:
            try:
                output = pipeline(audio_data, num_speakers=num_speakers)
            except RuntimeError as exc:
                # Graceful fallback for a GPU that another model or program has filled.
                if device_name == "cpu" or "out of memory" not in str(exc).lower():
                    raise
                print("  [diarize] GPU OOM detected; retrying pyannote on CPU...", file=sys.stderr, flush=True)
                pipeline.to(torch.device("cpu"))
                device_name = "cpu"
                release_torch_memory()
                output = pipeline(audio_data, num_speakers=num_speakers)
        finally:
            # The pipeline is not left on the GPU: Whisper and other programs get the memory back.
            if device_name != "cpu":
                pipeline.to(torch.device("cpu"))
            release_torch_memory()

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

    def _choose_diarizer(
        self,
        requested_model: str,
        num_speakers: int | None,
        gpu: GpuInfo,
    ) -> UseNemotron | UsePyannote:
        """Choose the engine for one request and refuse early when the chosen engine is not installed."""
        choice = choose_diarizer(requested_model, num_speakers, self.environment.nemotron_runtime(gpu.backend))
        if isinstance(choice, UseNemotron) or self._diarize_fn is not None or self.environment.pyannote_installed():
            return choice
        if choice.fallback is None:
            raise DependencyError(
                f"{choice.model} is the configured diarization model, but pyannote-audio is not installed in this "
                "worker's Python environment. Install it on your GPU worker (`pip install pyannote-audio`)."
            )
        if choice.fallback.reason == "speaker_limit":
            raise DependencyError(
                f"{choice.fallback.message} More speakers need {choice.model}, but pyannote-audio is not "
                "installed in this worker's Python environment. Install pyannote-audio and provide a HuggingFace "
                f"token, or omit numSpeakers to diarize up to {NEMOTRON_MAX_SPEAKERS} speakers."
            )
        raise DependencyError(
            f"{choice.fallback.message} {choice.model} could diarize instead, but pyannote-audio is not installed "
            "either. Install mlx-audio (Apple Silicon) or transformers with torch (CUDA/ROCm) for Nemotron 3 "
            "Diarization, or pyannote-audio with a HuggingFace token."
        )

    def _pyannote_token(self, choice: UsePyannote, rageveil_entry: str) -> str:
        """Resolve the HuggingFace token pyannote needs, keeping why pyannote was needed in the failure."""
        try:
            if self._token_resolver is not None:
                return self._token_resolver(rageveil_entry)
            return resolve_hf_token(rageveil_entry)
        except MissingHfTokenError as exc:
            if choice.fallback is None:
                raise
            raise MissingHfTokenError(
                f"{choice.fallback.message} {choice.model} must diarize this recording instead, and it needs a "
                f"token: {exc.message}"
            ) from exc

    def _choose_torch_device(self) -> str:
        import torch  # type: ignore[import-not-found]

        if torch.cuda.is_available():
            return "cuda"
        if torch.backends.mps.is_available():
            return "mps"
        return "cpu"

    def _nemotron_mlx_turns(self, audio_path: str, model_id: str) -> list[tuple[float, float, str]]:
        try:
            from mlx_audio.vad import load  # type: ignore[import-not-found]
        except ImportError as exc:
            raise DependencyError(
                "mlx-audio is not installed in the configured Python environment. "
                "Install it on your Apple Silicon MacBook (`pip install mlx-audio`)."
            ) from exc

        with self._nemotron_lock:
            model = self._nemotron_models.get(("mlx-audio", model_id))
            if model is None:
                print(f"  [diarize] Loading {model_id} with mlx-audio...", file=sys.stderr, flush=True)
                model = load(model_id, strict=True)
                self._nemotron_models[("mlx-audio", model_id)] = model

        print("  [diarize] Loading audio via ffmpeg...", file=sys.stderr, flush=True)
        pcm = decode_audio_pcm(audio_path)
        print("  [diarize] Running Nemotron 3 Diarization...", file=sys.stderr, flush=True)
        output = model.generate(pcm, sample_rate=DIARIZATION_SAMPLE_RATE)
        return [
            (float(segment.start), float(segment.end), f"SPEAKER_{int(segment.speaker):02d}")
            for segment in output.segments
        ]

    def _nemotron_transformers_turns(self, audio_path: str, model_id: str) -> list[tuple[float, float, str]]:
        try:
            import torch  # type: ignore[import-not-found]
            from transformers import (  # type: ignore[import-not-found]
                AutoModelForAudioFrameClassification,
                AutoProcessor,
            )
        except ImportError as exc:
            raise DependencyError(
                "transformers with torch is not installed in the configured Python environment. "
                "Install them on your GPU worker (`pip install 'transformers>=5.18' torch`)."
            ) from exc

        with self._nemotron_lock:
            loaded = self._nemotron_models.get(("transformers", model_id))
            if loaded is None:
                print(f"  [diarize] Loading {model_id} with transformers...", file=sys.stderr, flush=True)
                processor = AutoProcessor.from_pretrained(model_id)
                # Kept on the CPU between requests; a run borrows the GPU below.
                model = AutoModelForAudioFrameClassification.from_pretrained(model_id)
                model.eval()
                loaded = (processor, model)
                self._nemotron_models[("transformers", model_id)] = loaded
        processor, model = loaded

        print("  [diarize] Loading audio via ffmpeg...", file=sys.stderr, flush=True)
        pcm = decode_audio_pcm(audio_path)

        def infer() -> Any:
            inputs = processor(pcm, sampling_rate=DIARIZATION_SAMPLE_RATE).to(model.device, dtype=model.dtype)
            with torch.inference_mode():
                logits = model(**inputs).logits
            return processor.extract_speaker_dict(logits, inputs.attention_mask)[0]

        device = self._choose_torch_device()
        print(f"  [diarize] Running Nemotron 3 Diarization on {device}...", file=sys.stderr, flush=True)
        model.to(device)
        try:
            try:
                segments = infer()
            except RuntimeError as exc:
                # A GPU still holding Whisper can run out of memory; the model is small enough for the CPU.
                if device == "cpu" or "out of memory" not in str(exc).lower():
                    raise
                print(
                    "  [diarize] GPU OOM detected; retrying Nemotron 3 Diarization on CPU...",
                    file=sys.stderr,
                    flush=True,
                )
                model.to("cpu")
                device = "cpu"
                release_torch_memory()
                segments = infer()
        finally:
            # Whisper runs next through CTranslate2, which cannot use memory PyTorch still holds.
            if device != "cpu":
                model.to("cpu")
            release_torch_memory()
        return [
            (float(segment["Start"]), float(segment["End"]), f"SPEAKER_{int(segment['Speaker']):02d}")
            for segment in segments
        ]

    def _run_nemotron(
        self,
        audio_path: str,
        choice: UseNemotron,
        num_speakers: int | None,
    ) -> list[SpeakerTurn]:
        source = f"{choice.model} ({choice.runtime})"
        try:
            if self._nemotron_fn is not None:
                reported = self._nemotron_fn(audio_path, model=choice.model, runtime=choice.runtime)
            elif choice.runtime == "mlx-audio":
                reported = self._nemotron_mlx_turns(audio_path, choice.model)
            else:
                reported = self._nemotron_transformers_turns(audio_path, choice.model)
            turns = checked_speaker_turns(reported, source=source)
        except WhisperWorkerError:
            raise
        except Exception as exc:
            raise WhisperWorkerError(
                "diarization_failed",
                f"Nemotron 3 Diarization failed while diarizing with {source}: {type(exc).__name__}: {exc}. "
                "The request stopped before transcription, so no transcript was produced.",
            ) from exc
        if num_speakers is not None:
            turns = limit_speakers(turns, num_speakers)
        print(
            f"  [diarize] Found {len({turn.speaker for turn in turns})} speakers, {len(turns)} turns",
            file=sys.stderr,
            flush=True,
        )
        return turns

    def _recount_token(
        self,
        turns: Sequence[SpeakerTurn],
        num_speakers: int | None,
        rageveil_entry: str,
    ) -> str | None:
        """The HuggingFace token for a pyannote recount; None when none is due or pyannote cannot run here."""
        if not needs_speaker_recount(turns, num_speakers):
            return None
        if self._diarize_fn is None and not self.environment.pyannote_installed():
            return None
        try:
            if self._token_resolver is not None:
                return self._token_resolver(rageveil_entry)
            return resolve_hf_token(rageveil_entry)
        except MissingHfTokenError:
            # The recount is a second opinion; without it Nemotron's speakers stand.
            print(
                "  [diarize] Crowded recording, but pyannote has no HuggingFace token to recount its speakers.",
                file=sys.stderr,
                flush=True,
            )
            return None

    def _pyannote_alongside_whisper(
        self,
        audio_path: str,
        *,
        pyannote_model: str,
        hf_token: str,
        num_speakers: int | None,
        gpu: GpuInfo,
        required: bool,
        run_whisper: Callable[[], dict[str, Any]],
    ) -> tuple[list[tuple[float, float, str]] | None, dict[str, Any]]:
        """Diarize with pyannote while Whisper transcribes, or before it on a small GPU (`pyannote_schedule`).

        A required diarization that fails ends the request with its cause. An optional one (a recount) is
        given up, and the transcript is kept: the turns come back as None.
        """
        together = pyannote_schedule(gpu) == "with-whisper"
        with ThreadPoolExecutor(max_workers=2) as pool:
            diarize_future: Future[list[tuple[float, float, str]]] = pool.submit(
                self._run_diarization,
                audio_path,
                diarization_model=pyannote_model,
                hf_token=hf_token,
                num_speakers=num_speakers,
                gpu=gpu,
            )
            if together:
                whisper_future: Future[dict[str, Any]] = pool.submit(run_whisper)

            turns: list[tuple[float, float, str]] | None
            try:
                turns = diarize_future.result()
            except Exception as exc:
                if isinstance(exc, WhisperWorkerError):
                    failure = exc
                else:
                    err_text = str(exc)
                    if "401" in err_text or "403" in err_text or "gated" in err_text.lower():
                        failure = AuthRejectedError(
                            "HuggingFace rejected the token for pyannote diarization. "
                            f"Accept model terms at https://huggingface.co/{pyannote_model} "
                            "and https://huggingface.co/pyannote/segmentation-3.0."
                        )
                    else:
                        failure = WhisperWorkerError("diarization_failed", f"pyannote diarization failed: {err_text}")
                if required:
                    if failure is exc:
                        raise
                    raise failure from exc
                print(
                    f"  [diarize] pyannote could not recount the speakers: {failure.message}",
                    file=sys.stderr,
                    flush=True,
                )
                turns = None

            if not together:
                # pyannote has finished and freed the GPU; a failed optional recount still gets its transcript.
                whisper_future = pool.submit(run_whisper)
            return turns, whisper_future.result()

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
        requested_diarization_model = (diarization_model or "").strip() or self.default_diarization_model
        lang = (language or "").strip() or None

        rageveil_entry = (hf_rageveil_path or "").strip() or self.hf_rageveil_path

        def run_whisper() -> dict[str, Any]:
            return self._run_whisper(
                str(audio),
                model=requested_model,
                word_level=word_level,
                language=lang,
                task=task,
                gpu=gpu,
            )

        speaker_turns: Sequence[tuple[float, float, str]] = []
        diarizer: UseNemotron | UsePyannote | None = None
        if diarize:
            diarizer = self._choose_diarizer(requested_diarization_model, num_speakers, gpu)

        if isinstance(diarizer, UseNemotron):
            # Nemotron needs seconds per hour of audio: finishing it first keeps a single model on the GPU
            # at a time and leaves MLX to one thread.
            nemotron_turns = self._run_nemotron(str(audio), diarizer, num_speakers)
            recount_token = self._recount_token(nemotron_turns, num_speakers, rageveil_entry)
            if recount_token is None:
                speaker_turns = nemotron_turns
                whisper_result = run_whisper()
            else:
                print("  [diarize] Crowded recording; pyannote recounts its speakers...", file=sys.stderr, flush=True)
                recounted, whisper_result = self._pyannote_alongside_whisper(
                    str(audio),
                    pyannote_model=DEFAULT_PYANNOTE_MODEL,
                    hf_token=recount_token,
                    num_speakers=None,
                    gpu=gpu,
                    required=False,
                    run_whisper=run_whisper,
                )
                counted = len({speaker for _start, _end, speaker in recounted}) if recounted is not None else 0
                if recounted is not None and counted > NEMOTRON_MAX_SPEAKERS:
                    speaker_turns = recounted
                    diarizer = UsePyannote(
                        model=DEFAULT_PYANNOTE_MODEL,
                        fallback=DiarizationFallback(
                            requested_model=requested_diarization_model,
                            reason="speaker_limit",
                            message=(
                                f"Nemotron 3 Diarization tracks at most {NEMOTRON_MAX_SPEAKERS} speakers and "
                                f"pyannote counted {counted} in this recording."
                            ),
                        ),
                    )
                else:
                    speaker_turns = nemotron_turns
        elif isinstance(diarizer, UsePyannote):
            required_turns, whisper_result = self._pyannote_alongside_whisper(
                str(audio),
                pyannote_model=diarizer.model,
                hf_token=self._pyannote_token(diarizer, rageveil_entry),
                num_speakers=num_speakers,
                gpu=gpu,
                required=True,
                run_whisper=run_whisper,
            )
            speaker_turns = required_turns if required_turns is not None else []
        else:
            whisper_result = run_whisper()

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
        if diarizer is not None:
            payload["diarizationModel"] = diarizer.model
            payload["diarizationRuntime"] = diarizer.runtime if isinstance(diarizer, UseNemotron) else "pyannote.audio"
            if isinstance(diarizer, UsePyannote) and diarizer.fallback is not None:
                payload["diarizationFallback"] = {
                    "requestedModel": diarizer.fallback.requested_model,
                    "reason": diarizer.fallback.reason,
                    "message": f"{diarizer.fallback.message} {diarizer.model} diarized this recording instead.",
                }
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
        description="Transcribe audio with Whisper (large-v3 on MLX/CUDA/ROCm GPU) and optional speaker diarization.",
    )
    parser.add_argument("audio", nargs="?", help="Path to audio file (or use --stdin-mime to read bytes on stdin)")
    parser.add_argument("--probe-gpu", action="store_true", help="Print detected GPU info and diarization readiness as JSON and exit")
    parser.add_argument("--stdin-mime", default=None, help="Read raw audio bytes from stdin with this MIME type")
    parser.add_argument("--filename", default=None, help="Optional original filename when reading from stdin")
    parser.add_argument("--model", default=DEFAULT_WHISPER_MODEL, help=f"Whisper model (default: {DEFAULT_WHISPER_MODEL})")
    parser.add_argument("--diarize", action="store_true", help="Attribute the transcript to speakers")
    parser.add_argument(
        "--diarization-model",
        default=DEFAULT_DIARIZATION_MODEL,
        help=(
            f"Diarization model (default: {DEFAULT_DIARIZATION_MODEL}; a pyannote pipeline such as "
            f"{DEFAULT_PYANNOTE_MODEL} selects pyannote)"
        ),
    )
    parser.add_argument(
        "--num-speakers",
        type=int,
        default=None,
        help=(
            f"Speaker count when --diarize is set: at most this many speakers with Nemotron (up to "
            f"{NEMOTRON_MAX_SPEAKERS}), exactly this many with pyannote"
        ),
    )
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


def probe_report(
    model: str,
    diarization_model: str,
    hf_rageveil_path: str | None,
    *,
    gpu: GpuInfo | None = None,
    environment: DiarizationEnvironment | None = None,
) -> dict[str, Any]:
    """What `--probe-gpu` prints: the GPU's fields at the top level, then models and diarization readiness."""
    detected = gpu if gpu is not None else detect_gpu()
    installed = environment if environment is not None else InstalledDiarizationPackages()
    runtime = diarization_runtime(diarization_model, backend=detected.backend, environment=installed)
    return {
        **detected.to_dict(),
        "platform": platform.system().lower(),
        "arch": platform.machine().lower(),
        "model": resolve_model_for_backend(model, detected.backend),
        "diarizationModel": diarization_model,
        "diarizationReady": check_diarization_ready(
            hf_rageveil_path,
            diarization_model=diarization_model,
            backend=detected.backend,
            environment=installed,
        ),
        **({"diarizationRuntime": runtime} if runtime is not None else {}),
    }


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
        print(json.dumps(probe_report(args.model, args.diarization_model, args.hf_rageveil_path)), file=channel)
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
