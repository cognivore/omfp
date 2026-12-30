/**
 * Shared types and defaults for OMFP's opt-in GPU-pooled Whisper speech-to-text and speaker diarization
 * (`@omfp/flavor`'s `voice` part, DMN-2120..DMN-2122, DMN-2124, DMN-2128, DMN-2130..DMN-2132, AGT-559, AGT-560, UI-2170..UI-2172).
 *
 * Inference runs strictly on GPU nodes — Apple Silicon MLX MacBooks (`mlx-community/whisper-large-v3-mlx`) and
 * CUDA/ROCm GPU peers (`large-v3`, `~/whisper-mlx` style) — pooled across reachable OMFP buddy peers and configured
 * GPU HTTP workers. Speakers are diarized with NVIDIA Nemotron 3 Diarization, with
 * `pyannote/speaker-diarization-community-1` for what Nemotron cannot serve. CPU-only hosts (such as Dune with
 * `local: false`) delegate exclusively to GPU peers and never run Whisper locally.
 */

/** Default Whisper model: the latest and largest full Whisper model (1.55B parameters, 32 decoder layers). */
export const DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-mlx";

/**
 * Default speaker diarization model: NVIDIA Nemotron 3 Diarization (open weights, no HuggingFace token, at most
 * {@link NEMOTRON_MAX_SPEAKERS} speakers). Workers load its `mlx-community` conversion on Apple Silicon.
 */
export const DEFAULT_DIARIZATION_MODEL = "nvidia/Nemotron-3-Diarization";

/**
 * pyannote pipeline a worker uses when Nemotron cannot serve a request (more speakers than it tracks, or no
 * Nemotron runtime installed); also selectable as `diarizationModel` (`~/whisper-mlx/diarize.py` style).
 */
export const FALLBACK_DIARIZATION_MODEL = "pyannote/speaker-diarization-community-1";

/** Most speakers Nemotron 3 Diarization tells apart in one recording. */
export const NEMOTRON_MAX_SPEAKERS = 8;

/** Default Rageveil secret path storing the HuggingFace token used for gated pyannote models. */
export const DEFAULT_HF_TOKEN_RAGEVEIL_PATH = "huggingface.co/doma@doma.dev/Big_Token_Doma";

/** Default maximum audio size accepted for transcription (256 MiB). */
export const DEFAULT_MAX_AUDIO_BYTES = 256 * 1024 * 1024;

/** Default per-request transcription timeout (10 minutes, allowing long recordings + diarization). */
export const DEFAULT_VOICE_TIMEOUT_MS = 10 * 60_000;

/** Default raw byte chunk size when streaming audio over OMFP WebSocket `voice.job_chunk` RPCs (1.5 MiB). */
export const DEFAULT_VOICE_CHUNK_BYTES = 1_536 * 1024;

/** Maximum long-poll wait per `voice.job_poll` RPC so user-host calls stay well beneath the 10s deadline. */
export const MAX_JOB_POLL_WAIT_MS = 4_000;

/** Output formatting choices supported by both the worker and the `transcribe_audio` agent tool. */
export type VoiceFormat = "text" | "timestamped" | "json";

/** Whisper inference task. */
export type VoiceTask = "transcribe" | "translate";

/** Detected GPU acceleration backend on a worker node. */
export type VoiceGpuBackend = "mlx" | "cuda" | "rocm" | "none";

/** Hardware GPU metadata reported by a local or peered voice worker. */
export interface VoiceGpuInfo {
  readonly available: boolean;
  readonly backend: VoiceGpuBackend;
  readonly name: string;
  readonly vramMb?: number;
  readonly computeCapability?: string;
  readonly reason?: string;
}

/** A GPU Whisper HTTP server endpoint (local LaunchAgent, NixOS systemd unit, or SSH-tunneled worker). */
export interface VoiceEndpoint {
  readonly baseUrl: string;
  /** Optional bearer token for the server's `POST /v1/transcribe` route. */
  readonly apiKey?: string;
  /** Optional path to a mode-0600 file holding the bearer token (read at call time). */
  readonly tokenFile?: string;
}

/** A remote GPU peer participating in the pooled voice scheduler. */
export interface VoicePeerConfig {
  /** Human-readable node label (e.g. `"septnesis"`, `"electabuzz"`, `"togepi"`). */
  readonly name: string;
  /**
   * Transport used to reach this peer:
   * - `"omfp"` (default when loaded from `buddy.json`): connects to the peer's OMFP WebSocket `user.call` API;
   * - `"http"`: connects directly to a `whisper_mlx_server.py` HTTP worker (`GET /health`, `POST /v1/transcribe`).
   */
  readonly kind?: "omfp" | "http";
  /** Primary URL (e.g. `http://127.0.0.1:7420` for an OMFP peer or `http://127.0.0.1:7471` for an HTTP worker). */
  readonly url?: string;
  /** Additional candidate URLs tried in order on connection failure. */
  readonly urls?: readonly string[];
  /** Path to a mode-0600 file holding the OMFP daemon token or HTTP bearer token. */
  readonly tokenFile?: string;
  /** Optional inline bearer token (for HTTP workers or test harnesses). */
  readonly apiKey?: string;
  /** Relative capacity weight for load balancing (default `1`; higher weight absorbs more concurrent work). */
  readonly weight?: number;
}

/** Identifies which node and GPU executed a transcription request. */
export interface VoiceWorkerAttribution {
  readonly name: string;
  readonly transport: "local" | "omfp-peer" | "http";
  readonly backend: VoiceGpuBackend | "remote";
  readonly gpuName?: string;
}

/** Live health and load snapshot of one worker in the voice GPU pool. */
export interface VoicePeerStatus {
  readonly name: string;
  readonly transport: "local" | "omfp-peer" | "http";
  readonly ready: boolean;
  readonly backend: VoiceGpuBackend | "remote";
  readonly gpuName?: string;
  readonly vramMb?: number;
  readonly diarizationReady?: boolean;
  readonly activeJobs: number;
  readonly queueDepth: number;
  readonly busy: boolean;
  readonly endpoint?: string;
  readonly reason?: string;
}

/**
 * Opt-in configuration for `@omfp/flavor`'s GPU-pooled Whisper voice recognition and diarization.
 * Off by default: pass `voice: true` or `voice: { ... }` to `flavor`, or load `voicePlugin` directly.
 */
export interface VoiceOptions {
  /** Whisper model repo or local path; default {@link DEFAULT_WHISPER_MODEL} (`OMFP_WHISPER_MODEL`). */
  readonly model?: string;
  /**
   * Diarization model repo or local path; default {@link DEFAULT_DIARIZATION_MODEL}
   * (`OMFP_WHISPER_DIARIZATION_MODEL`). A pyannote pipeline such as {@link FALLBACK_DIARIZATION_MODEL} makes
   * pyannote the engine for every request.
   */
  readonly diarizationModel?: string;
  /** Rageveil secret path for the HuggingFace token (diarization); default {@link DEFAULT_HF_TOKEN_RAGEVEIL_PATH}. */
  readonly hfTokenRageveilPath?: string;
  /**
   * Controls whether this host may run local GPU inference:
   * - `"auto"` (default): runs locally only when a supported GPU (Apple Silicon MLX, NVIDIA CUDA, AMD ROCm) and
   *   Python venv are available; never runs CPU-only;
   * - `false` (or `OMFP_WHISPER_LOCAL=0`): strictly disables local execution (for CPU-only hosts like Dune so they
   *   always delegate to GPU peers);
   * - `true`: enable local GPU auto-detection explicitly.
   */
  readonly local?: boolean | "auto";
  /** Display name for this host in worker attribution (defaults to `buddy.json` `self.name` or hostname). */
  readonly selfName?: string;
  /**
   * Single GPU Whisper HTTP server (`http://127.0.0.1:7469` or `{ baseUrl, apiKey?, tokenFile? }`; default from
   * `OMFP_WHISPER_ENDPOINT` and `OMFP_WHISPER_API_KEY`).
   */
  readonly endpoint?: string | VoiceEndpoint;
  /**
   * Path to OMFP's `buddy.json` for automatic peer GPU discovery (default `~/.config/omfp/buddy.json`).
   * Pass `false` to disable automatic buddy peering.
   */
  readonly buddyConfigPath?: string | false;
  /** Explicit OMFP or HTTP GPU peers to include in the load-balanced GPU pool. */
  readonly peers?: readonly VoicePeerConfig[];
  /**
   * Optional JSON file listing extra GPU peers (`~/.config/omfp/voice-peers.json`, hot-reloaded by mtime).
   * Pass `false` to disable loading a peers file.
   */
  readonly peersFile?: string | false;
  /** Explicit Python executable in a Whisper MLX/CUDA venv (default from `OMFP_WHISPER_PYTHON`). */
  readonly python?: string;
  /** Path to a `~/whisper-mlx`-style checkout (default `OMFP_WHISPER_DIR`, else `~/whisper-mlx`). */
  readonly whisperDir?: string;
  /**
   * Local GPU execution strategy when running on this host:
   * - `"server"` (default): lazily start one shared loopback HTTP server keeping models warm until disposal;
   * - `"subprocess"`: run `whisper_mlx_worker.py` per call.
   */
  readonly execution?: "server" | "subprocess";
  /**
   * Seconds without a request after which the local GPU server unloads its models and gives their memory back
   * (`OMFP_WHISPER_IDLE_UNLOAD_SECONDS`; the server's default is 600). `0` keeps them loaded.
   */
  readonly idleUnloadSeconds?: number;
  /** Maximum audio bytes accepted per call (default 256 MiB). */
  readonly maxAudioBytes?: number;
  /** Per-call timeout in ms (default 10 minutes). */
  readonly timeoutMs?: number;
  /** Raw byte chunk size for chunked peer/browser uploads (default 1.5 MiB). */
  readonly chunkBytes?: number;
  /** Set `false` to omit the composer mic button and `:dictate` command (default `true`). */
  readonly composer?: boolean;
  /** Set `false` to omit the `transcribe_audio` agent tool (default `true`). */
  readonly tool?: boolean;
}

/** One transcribed speech segment, optionally attributed to a speaker. */
export interface TranscribeSegment {
  readonly start: number;
  readonly end: number;
  readonly text: string;
  readonly speakerId?: string;
  readonly speaker?: string;
}

/** Why a worker diarized with pyannote although Nemotron 3 Diarization was the configured model. */
export interface VoiceDiarizationFallback {
  readonly requestedModel: string;
  /** `speaker_limit` or `runtime_missing` today; other workers may report further reasons. */
  readonly reason: string;
  /** The worker's explanation, ready to show. */
  readonly message: string;
}

/** Structured result returned by the Whisper backend/pool, `voice.transcribe`, `voice.job_poll`, and `transcribe_audio`. */
export interface TranscribeResult {
  readonly model: string;
  /** The diarization weights that produced the speaker turns. */
  readonly diarizationModel?: string;
  /** The engine that ran them: `mlx-audio`, `transformers` or `pyannote.audio`. */
  readonly diarizationRuntime?: string;
  readonly diarizationFallback?: VoiceDiarizationFallback;
  readonly diarized: boolean;
  readonly format: VoiceFormat;
  readonly text: string;
  readonly formatted: string;
  readonly language?: string;
  readonly durationSeconds: number;
  readonly speakers?: Readonly<Record<string, string>>;
  readonly segments: readonly TranscribeSegment[];
  readonly worker?: VoiceWorkerAttribution;
}

/** Backend and GPU pool availability reported by `voice.status` (`user.call`). */
export interface VoiceStatus {
  readonly enabled: true;
  readonly mode: "local-server" | "local-subprocess" | "remote" | "pooled" | "unavailable";
  readonly ready: boolean;
  readonly platform: string;
  readonly arch: string;
  readonly model: string;
  readonly diarizationModel: string;
  readonly node?: string;
  readonly localReady?: boolean;
  readonly backend?: VoiceGpuBackend | "remote";
  readonly gpu?: VoiceGpuInfo;
  readonly diarizationReady?: boolean;
  /** The engine this node diarizes ordinary requests with: `mlx-audio`, `transformers` or `pyannote.audio`. */
  readonly diarizationRuntime?: string;
  readonly activeJobs?: number;
  readonly queueDepth?: number;
  readonly busy?: boolean;
  readonly endpoint?: string;
  readonly python?: string;
  readonly peers?: readonly VoicePeerStatus[];
  readonly reason?: string;
}

/** Parameters accepted by the user-host `voice.transcribe` RPC (short browser dictation clips / backwards compat). */
export interface VoiceTranscribeParams {
  readonly audioBase64: string;
  readonly mimeType?: string;
  readonly filename?: string;
  readonly diarize?: boolean;
  readonly numSpeakers?: number;
  readonly wordLevel?: boolean;
  readonly format?: VoiceFormat;
  readonly language?: string;
  readonly task?: VoiceTask;
  readonly model?: string;
  /** When true, execute strictly on this node's local GPU without forwarding to peers (loop guard). */
  readonly localOnly?: boolean;
}

/** Lifecycle state of an asynchronous transcription job managed by the user host. */
export type VoiceJobState = "uploading" | "queued" | "running" | "succeeded" | "failed" | "cancelled";

/** Parameters accepted by `voice.job_start` (`user.call`). */
export interface VoiceJobStartParams {
  /** Inline base64 audio for small clips; omit when `chunked: true`. */
  readonly audioBase64?: string;
  /** When true, the caller uploads audio via one or more `voice.job_chunk` RPCs ending with `eof: true`. */
  readonly chunked?: boolean;
  readonly totalBytes?: number;
  readonly mimeType?: string;
  readonly filename?: string;
  readonly diarize?: boolean;
  readonly numSpeakers?: number;
  readonly wordLevel?: boolean;
  readonly format?: VoiceFormat;
  readonly language?: string;
  readonly task?: VoiceTask;
  readonly model?: string;
  /** When true, execute strictly on this node's local GPU without forwarding to peers (loop guard). */
  readonly localOnly?: boolean;
}

/** Parameters accepted by `voice.job_chunk` (`user.call`). */
export interface VoiceJobChunkParams {
  readonly jobId: string;
  readonly seq: number;
  readonly dataBase64: string;
  readonly eof?: boolean;
}

/** Parameters accepted by `voice.job_poll` (`user.call`). */
export interface VoiceJobPollParams {
  readonly jobId: string;
  /** Optional long-poll duration in ms (clamped to {@link MAX_JOB_POLL_WAIT_MS}). */
  readonly waitMs?: number;
}

/** Parameters accepted by `voice.job_cancel` (`user.call`). */
export interface VoiceJobCancelParams {
  readonly jobId: string;
}

/** Snapshot returned by `voice.job_start`, `voice.job_chunk`, `voice.job_poll`, and `voice.job_cancel`. */
export interface VoiceJobSnapshot {
  readonly jobId: string;
  readonly state: VoiceJobState;
  readonly worker?: VoiceWorkerAttribution;
  readonly progress?: string;
  readonly result?: TranscribeResult;
  readonly error?: { readonly code: string; readonly message: string };
}
