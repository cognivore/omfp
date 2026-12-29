/**
 * Shared types and defaults for OMFP's opt-in local Whisper MLX voice recognition and speaker diarization
 * (`@omfp/flavor`'s `voice` part, DMN-2120..DMN-2124, AGT-556, UI-2163..UI-2165).
 *
 * Inference runs strictly on an Apple Silicon MacBook (`darwin/arm64`) using `mlx-community/whisper-large-v3-mlx`
 * (the largest full OpenAI Whisper model) and optional `pyannote/speaker-diarization-community-1` diarization
 * (`~/whisper-mlx` style), either locally on the MacBook or over a configured MacBook HTTP endpoint.
 */

/** Default MLX Whisper model: the latest and largest full Whisper model (1.55B parameters, 32 decoder layers). */
export const DEFAULT_WHISPER_MODEL = "mlx-community/whisper-large-v3-mlx";

/** Default pyannote speaker diarization pipeline (`~/whisper-mlx/diarize.py` style). */
export const DEFAULT_DIARIZATION_MODEL = "pyannote/speaker-diarization-community-1";

/** Default Rageveil secret path storing the HuggingFace token used for gated pyannote models. */
export const DEFAULT_HF_TOKEN_RAGEVEIL_PATH = "huggingface.co/doma@doma.dev/Big_Token_Doma";

/** Default maximum audio size accepted for transcription (256 MiB). */
export const DEFAULT_MAX_AUDIO_BYTES = 256 * 1024 * 1024;

/** Default per-request transcription timeout (10 minutes, allowing long recordings + diarization). */
export const DEFAULT_VOICE_TIMEOUT_MS = 10 * 60_000;

/** Output formatting choices supported by both the worker and the `transcribe_audio` agent tool. */
export type VoiceFormat = "text" | "timestamped" | "json";

/** Whisper inference task. */
export type VoiceTask = "transcribe" | "translate";

/** A MacBook Whisper MLX HTTP server endpoint (local LaunchAgent or SSH-tunneled from a remote host). */
export interface VoiceEndpoint {
  readonly baseUrl: string;
  /** Optional bearer token for the server's `POST /v1/transcribe` route. */
  readonly apiKey?: string;
  /** Optional path to a mode-0600 file holding the bearer token (read at call time). */
  readonly tokenFile?: string;
}

/**
 * Opt-in configuration for `@omfp/flavor`'s Whisper MLX voice recognition and diarization.
 * Off by default: pass `voice: true` or `voice: { ... }` to `flavor`, or load `voicePlugin` directly.
 */
export interface VoiceOptions {
  /** MLX Whisper model repo or local path; default {@link DEFAULT_WHISPER_MODEL} (`OMFP_WHISPER_MODEL`). */
  readonly model?: string;
  /** pyannote diarization pipeline repo; default {@link DEFAULT_DIARIZATION_MODEL}. */
  readonly diarizationModel?: string;
  /** Rageveil secret path for the HuggingFace token (diarization); default {@link DEFAULT_HF_TOKEN_RAGEVEIL_PATH}. */
  readonly hfTokenRageveilPath?: string;
  /**
   * MacBook Whisper MLX HTTP server (`http://127.0.0.1:7469` or `{ baseUrl, apiKey?, tokenFile? }`; default from
   * `OMFP_WHISPER_ENDPOINT` and `OMFP_WHISPER_API_KEY`). Required on non-MacBook hosts so the model always runs on
   * Apple Silicon.
   */
  readonly endpoint?: string | VoiceEndpoint;
  /** Explicit Python executable in a Whisper MLX venv on the MacBook (default from `OMFP_WHISPER_PYTHON`). */
  readonly python?: string;
  /** Path to a `~/whisper-mlx`-style checkout on the MacBook (default `OMFP_WHISPER_DIR`, else `~/whisper-mlx`). */
  readonly whisperDir?: string;
  /**
   * Local MacBook execution strategy when no `endpoint` is configured:
   * - `"server"` (default): lazily start one shared loopback HTTP server keeping models warm until disposal;
   * - `"subprocess"`: run `whisper_mlx_worker.py` per call.
   */
  readonly execution?: "server" | "subprocess";
  /** Maximum audio bytes accepted per call (default 256 MiB). */
  readonly maxAudioBytes?: number;
  /** Per-call timeout in ms (default 10 minutes). */
  readonly timeoutMs?: number;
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

/** Structured result returned by the Whisper MLX backend, `voice.transcribe`, and `transcribe_audio`. */
export interface TranscribeResult {
  readonly model: string;
  readonly diarizationModel?: string;
  readonly diarized: boolean;
  readonly format: VoiceFormat;
  readonly text: string;
  readonly formatted: string;
  readonly language?: string;
  readonly durationSeconds: number;
  readonly speakers?: Readonly<Record<string, string>>;
  readonly segments: readonly TranscribeSegment[];
}

/** Backend availability reported by `voice.status` (`user.call`). */
export interface VoiceStatus {
  readonly enabled: true;
  readonly mode: "local-server" | "local-subprocess" | "remote" | "unavailable";
  readonly ready: boolean;
  readonly platform: string;
  readonly arch: string;
  readonly model: string;
  readonly diarizationModel: string;
  readonly endpoint?: string;
  readonly python?: string;
  readonly reason?: string;
}

/** Parameters accepted by the user-host `voice.transcribe` RPC (browser dictation). */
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
}
