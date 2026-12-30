/**
 * Local GPU Whisper backend client and single-node HTTP/subprocess runner (DMN-2120..DMN-2122,
 * DMN-2124, DMN-2128, DMN-2130..DMN-2132).
 *
 * Supported local GPU backends:
 * 1. **Apple Silicon MacBook (`darwin/arm64`)**: `mlx-whisper` (`mlx-community/whisper-large-v3-mlx`) + optional
 *    Nemotron 3 Diarization through `mlx-audio`.
 * 2. **Linux GPU hosts (`cuda` / `rocm`, e.g. Alienware NVIDIA laptops)**: `faster-whisper` or `openai-whisper` on GPU
 *    (`large-v3`, automatically mapped from the MLX model alias) + optional Nemotron 3 Diarization through
 *    `transformers`.
 *
 *    On both, the worker falls back to `pyannote/speaker-diarization-community-1` for what Nemotron cannot serve.
 * 3. **Configured HTTP GPU server** (`options.endpoint` or `OMFP_WHISPER_ENDPOINT`): uploads audio bytes as JSON to
 *    `POST {baseUrl}/v1/transcribe`.
 * 4. **CPU-only or `local: false` hosts (such as Dune)**: strictly refuse local inference and delegate via
 *    {@link VoicePeerPool} to peered GPU nodes — never falling back to CPU or undocumented provider endpoints.
 */

import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_DIARIZATION_MODEL,
  DEFAULT_HF_TOKEN_RAGEVEIL_PATH,
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_VOICE_TIMEOUT_MS,
  DEFAULT_WHISPER_MODEL,
  type TranscribeResult,
  type TranscribeSegment,
  type VoiceDiarizationFallback,
  type VoiceEndpoint,
  type VoiceFormat,
  type VoiceGpuBackend,
  type VoiceGpuInfo,
  type VoiceOptions,
  type VoiceStatus,
  type VoiceTask,
  type VoiceWorkerAttribution,
} from "./types.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("./python/whisper_mlx_worker.py", import.meta.url));
const SERVER_SCRIPT = fileURLToPath(new URL("./python/whisper_mlx_server.py", import.meta.url));
const SERVER_START_TIMEOUT_MS = 20_000;
const HEALTH_TIMEOUT_MS = 3_000;
const GPU_PROBE_TIMEOUT_MS = 5_000;
const GPU_PROBE_TTL_MS = 60_000;

/** What a transcription request carries. */
export interface BackendTranscribeRequest {
  /** Absolute path to a local audio file (used by `transcribe_audio`). */
  readonly filePath?: string;
  /** Base64-encoded audio bytes (used by browser mic dictation and peered jobs). */
  readonly audioBase64?: string;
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

/** Coordinates of a managed local GPU server shared between the user host and workspace hosts. */
export interface SharedServerRecord {
  readonly url: string;
  readonly pid: number;
  readonly tokenFile: string;
  readonly model: string;
  readonly diarizationModel: string;
}

/** Live health telemetry returned by a `whisper_mlx_server.py` `GET /health` endpoint. */
export interface HttpHealthSnapshot {
  readonly ok: boolean;
  readonly backend: VoiceGpuBackend | "remote";
  readonly gpuAvailable: boolean;
  readonly gpuName?: string;
  readonly vramMb?: number;
  readonly computeCapability?: string;
  readonly diarizationReady?: boolean;
  readonly diarizationRuntime?: string;
  readonly activeJobs: number;
  readonly queueDepth: number;
  readonly busy: boolean;
  readonly model?: string;
}

/** Injectable runtime environment for deterministic unit testing across platforms. */
export interface BackendRuntime {
  readonly platform?: string;
  readonly arch?: string;
  readonly home?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fetch?: typeof fetch;
  /** Directory where the user host persists managed local server coordinates (`server.json` + token). */
  readonly sharedDir?: string;
  /** Whether this backend instance owns/spawns the managed local server (user host) vs discovers it (workspace host). */
  readonly manageLocalServer?: boolean;
  /** Optional custom script paths for tests. */
  readonly workerScript?: string;
  readonly serverScript?: string;
  /** Optional synthetic GPU probe result for deterministic tests without physical GPUs. */
  readonly gpu?: VoiceGpuInfo;
  /** Optional synthetic diarization readiness for tests. */
  readonly diarizationReady?: boolean;
}

/** Error with a stable code so RPC and tool handlers can map failures cleanly. */
export class VoiceBackendError extends Error {
  constructor(
    readonly code: "bad_request" | "unauthorized" | "unavailable" | "internal",
    message: string,
  ) {
    super(message);
    this.name = "VoiceBackendError";
  }
}

/** True only on Apple Silicon Macs (`darwin` + `arm64`). */
export function isAppleSiliconMac(platform: string = process.platform, arch: string = process.arch): boolean {
  return platform === "darwin" && arch === "arm64";
}

/** Returns false when local GPU inference is explicitly disabled via options or `OMFP_WHISPER_LOCAL=0`. */
export function isLocalExecutionAllowed(
  options: Pick<VoiceOptions, "local"> = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (options.local === false) return false;
  if (options.local === true) return true;
  const raw = env.OMFP_WHISPER_LOCAL?.trim().toLowerCase();
  if (raw === "0" || raw === "false" || raw === "no" || raw === "off") return false;
  return true;
}

/** Resolves the configured HTTP endpoint from options or environment (`OMFP_WHISPER_ENDPOINT`). */
export function resolveEndpoint(
  endpointOption: VoiceOptions["endpoint"],
  env: Readonly<Record<string, string | undefined>> = process.env,
): VoiceEndpoint | undefined {
  if (typeof endpointOption === "string") {
    const trimmed = endpointOption.trim().replace(/\/+$/, "");
    if (trimmed === "") return undefined;
    const apiKey = env.OMFP_WHISPER_API_KEY?.trim();
    const tokenFile = env.OMFP_WHISPER_TOKEN_FILE?.trim();
    return {
      baseUrl: trimmed,
      ...(apiKey ? { apiKey } : {}),
      ...(tokenFile ? { tokenFile } : {}),
    };
  }
  if (endpointOption !== undefined) {
    const trimmed = endpointOption.baseUrl.trim().replace(/\/+$/, "");
    if (trimmed === "") return undefined;
    return {
      baseUrl: trimmed,
      ...(endpointOption.apiKey ? { apiKey: endpointOption.apiKey } : {}),
      ...(endpointOption.tokenFile ? { tokenFile: endpointOption.tokenFile } : {}),
    };
  }
  const envUrl = env.OMFP_WHISPER_ENDPOINT?.trim().replace(/\/+$/, "");
  if (!envUrl) return undefined;
  const apiKey = env.OMFP_WHISPER_API_KEY?.trim();
  const tokenFile = env.OMFP_WHISPER_TOKEN_FILE?.trim();
  return {
    baseUrl: envUrl,
    ...(apiKey ? { apiKey } : {}),
    ...(tokenFile ? { tokenFile } : {}),
  };
}

/** Expands a leading `~/` against `home`. */
export function expandHomePath(rawPath: string, home: string = homedir()): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return join(home, rawPath.slice(2));
  return rawPath;
}

/** Resolves the bearer token for an HTTP endpoint without exposing it in logs or errors. */
function readEndpointToken(endpoint: VoiceEndpoint, home: string): string | undefined {
  if (endpoint.tokenFile) {
    const expanded = expandHomePath(endpoint.tokenFile, home);
    try {
      const value = readFileSync(expanded, "utf8").trim();
      if (value !== "") return value;
    } catch {
      throw new VoiceBackendError("unauthorized", `Cannot read Whisper token file at ${expanded}.`);
    }
  }
  const key = endpoint.apiKey?.trim();
  return key ? key : undefined;
}

/** Finds an existing Python binary inside `~/whisper-mlx`, `~/whisper-gpu`, `/opt/omfp-whisper-gpu`, or configured venv. */
export function findWhisperPython(
  options: VoiceOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  sharedDir?: string,
): string | undefined {
  const explicit = options.python?.trim() || env.OMFP_WHISPER_PYTHON?.trim();
  if (explicit) {
    const expanded = expandHomePath(explicit, home);
    return existsSync(expanded) ? expanded : undefined;
  }

  const dirs: string[] = [];
  const configuredDir = options.whisperDir?.trim() || env.OMFP_WHISPER_DIR?.trim();
  if (configuredDir) dirs.push(expandHomePath(configuredDir, home));
  dirs.push(join(home, "whisper-mlx"));
  dirs.push(join(home, "whisper-gpu"));
  dirs.push("/opt/omfp-whisper-gpu");
  if (sharedDir) dirs.push(join(sharedDir, "whisper-mlx"));

  for (const dir of dirs) {
    for (const candidate of [join(dir, ".venv", "bin", "python3"), join(dir, ".venv", "bin", "python")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function parseGpuBackend(raw: unknown): VoiceGpuBackend | "remote" {
  if (raw === "mlx" || raw === "cuda" || raw === "rocm" || raw === "none" || raw === "remote") return raw;
  return "remote";
}

/** Reads a worker's fallback note; one without all three texts is left out instead of guessed. */
function parseDiarizationFallback(raw: unknown): VoiceDiarizationFallback | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.requestedModel !== "string" || typeof obj.reason !== "string" || typeof obj.message !== "string") {
    return undefined;
  }
  return { requestedModel: obj.requestedModel, reason: obj.reason, message: obj.message };
}

function parseWorkerAttribution(raw: unknown): VoiceWorkerAttribution | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.name !== "string" || obj.name.trim() === "") return undefined;
  const transport =
    obj.transport === "local" || obj.transport === "omfp-peer" || obj.transport === "http" ? obj.transport : "http";
  return {
    name: obj.name,
    transport,
    backend: parseGpuBackend(obj.backend),
    ...(typeof obj.gpuName === "string" && obj.gpuName !== "" ? { gpuName: obj.gpuName } : {}),
  };
}

/** Validates and normalizes JSON returned by the Python worker, HTTP server, or OMFP peer. */
export function parseTranscribeResult(raw: unknown): TranscribeResult {
  if (typeof raw !== "object" || raw === null) {
    throw new VoiceBackendError("internal", "Whisper worker returned a malformed response.");
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.model !== "string" || typeof data.text !== "string" || typeof data.formatted !== "string") {
    throw new VoiceBackendError("internal", "Whisper response is missing required transcript fields.");
  }
  const format: VoiceFormat =
    data.format === "timestamped" || data.format === "json" || data.format === "text" ? data.format : "text";
  const rawSegments = Array.isArray(data.segments) ? data.segments : [];
  const segments: TranscribeSegment[] = rawSegments
    .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
    .map((item) => ({
      start: typeof item.start === "number" ? item.start : 0,
      end: typeof item.end === "number" ? item.end : 0,
      text: typeof item.text === "string" ? item.text : "",
      ...(typeof item.speakerId === "string" ? { speakerId: item.speakerId } : {}),
      ...(typeof item.speaker === "string" ? { speaker: item.speaker } : {}),
    }));
  const speakers =
    typeof data.speakers === "object" && data.speakers !== null && !Array.isArray(data.speakers)
      ? (Object.fromEntries(
          Object.entries(data.speakers as Record<string, unknown>).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        ) as Record<string, string>)
      : undefined;
  const worker = parseWorkerAttribution(data.worker);
  const diarizationFallback = parseDiarizationFallback(data.diarizationFallback);
  return {
    model: data.model,
    ...(typeof data.diarizationModel === "string" ? { diarizationModel: data.diarizationModel } : {}),
    ...(typeof data.diarizationRuntime === "string" && data.diarizationRuntime !== ""
      ? { diarizationRuntime: data.diarizationRuntime }
      : {}),
    ...(diarizationFallback !== undefined ? { diarizationFallback } : {}),
    diarized: data.diarized === true,
    format,
    text: data.text,
    formatted: data.formatted,
    ...(typeof data.language === "string" && data.language !== "" ? { language: data.language } : {}),
    durationSeconds: typeof data.durationSeconds === "number" ? data.durationSeconds : 0,
    ...(speakers !== undefined ? { speakers } : {}),
    segments,
    ...(worker !== undefined ? { worker } : {}),
  };
}

function parseErrorPayload(raw: string): { code: string; message: string } | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const lines = trimmed.split("\n").reverse();
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as { error?: { code?: unknown; message?: unknown } };
      if (parsed && typeof parsed.error === "object" && parsed.error !== null) {
        const message = typeof parsed.error.message === "string" ? parsed.error.message : undefined;
        const code = typeof parsed.error.code === "string" ? parsed.error.code : "internal";
        if (message) return { code, message };
      }
    } catch {
      // Ignore plain stderr progress lines above the JSON error.
    }
  }
  return undefined;
}

function mapWorkerCode(code: string): VoiceBackendError["code"] {
  if (code === "bad_request") return "bad_request";
  if (code === "missing_hf_token" || code === "hf_auth_rejected" || code === "unauthorized") return "unauthorized";
  if (code === "unsupported_platform" || code === "missing_dependency") return "unavailable";
  return "internal";
}

interface ManagedServer {
  readonly record: SharedServerRecord;
  readonly proc: ReturnType<typeof Bun.spawn>;
}

/** What a worker's `--probe-gpu` established about this host. */
interface LocalProbe {
  readonly gpu: VoiceGpuInfo;
  readonly diarizationReady?: boolean;
  readonly diarizationRuntime?: string;
}

interface CachedProbe extends LocalProbe {
  readonly python: string;
  readonly checkedAt: number;
}

/**
 * Reads the JSON object `whisper_mlx_worker.py --probe-gpu` prints: the GPU's fields at its top level
 * (`available`, `backend`, `name`, optional `vramMb` and `computeCapability`), then `diarizationReady` and
 * `diarizationRuntime`. Anything that is not such an object yields `undefined`.
 */
function parseLocalProbe(raw: unknown): LocalProbe | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const report = raw as Record<string, unknown>;
  if (typeof report.available !== "boolean" || typeof report.backend !== "string") return undefined;
  const backend: VoiceGpuBackend =
    report.backend === "mlx" || report.backend === "cuda" || report.backend === "rocm" ? report.backend : "none";
  const gpu: VoiceGpuInfo = {
    available: report.available && backend !== "none",
    backend,
    name: typeof report.name === "string" && report.name !== "" ? report.name : backend,
    ...(typeof report.vramMb === "number" ? { vramMb: report.vramMb } : {}),
    ...(typeof report.computeCapability === "string" && report.computeCapability !== ""
      ? { computeCapability: report.computeCapability }
      : {}),
    ...(typeof report.reason === "string" && report.reason !== "" ? { reason: report.reason } : {}),
  };
  return {
    gpu,
    ...(typeof report.diarizationReady === "boolean" ? { diarizationReady: report.diarizationReady } : {}),
    ...(typeof report.diarizationRuntime === "string" && report.diarizationRuntime !== ""
      ? { diarizationRuntime: report.diarizationRuntime }
      : {}),
  };
}

/** Runs Whisper transcription & optional speaker diarization on a local GPU or direct HTTP worker. */
export class WhisperMlxBackend {
  readonly model: string;
  readonly diarizationModel: string;
  readonly hfTokenRageveilPath: string;
  readonly maxAudioBytes: number;
  readonly timeoutMs: number;
  readonly execution: "server" | "subprocess";
  readonly endpoint: VoiceEndpoint | undefined;
  readonly localAllowed: boolean;
  /** Passed to the managed server when configured; otherwise the server uses its own default. */
  readonly idleUnloadSeconds: number | undefined;

  private readonly platformName: string;
  private readonly archName: string;
  private readonly homeDir: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetchImpl: typeof fetch;
  private readonly sharedDir: string | undefined;
  private readonly manageLocalServer: boolean;
  private readonly workerScript: string;
  private readonly serverScript: string;
  private readonly injectedGpu: VoiceGpuInfo | undefined;
  private readonly injectedDiarizationReady: boolean | undefined;

  private managed: ManagedServer | undefined;
  private starting: Promise<SharedServerRecord> | undefined;
  private probeCache: CachedProbe | undefined;
  private activeLocalCalls = 0;
  private disposed = false;

  constructor(
    private readonly options: VoiceOptions = {},
    runtime: BackendRuntime = {},
  ) {
    this.env = runtime.env ?? process.env;
    this.platformName = runtime.platform ?? process.platform;
    this.archName = runtime.arch ?? process.arch;
    this.homeDir = runtime.home ?? homedir();
    this.fetchImpl = runtime.fetch ?? fetch;
    this.sharedDir = runtime.sharedDir;
    this.manageLocalServer = runtime.manageLocalServer ?? false;
    this.workerScript = runtime.workerScript ?? WORKER_SCRIPT;
    this.serverScript = runtime.serverScript ?? SERVER_SCRIPT;
    this.injectedGpu = runtime.gpu;
    this.injectedDiarizationReady = runtime.diarizationReady;

    this.model = options.model?.trim() || this.env.OMFP_WHISPER_MODEL?.trim() || DEFAULT_WHISPER_MODEL;
    this.diarizationModel =
      options.diarizationModel?.trim() || this.env.OMFP_WHISPER_DIARIZATION_MODEL?.trim() || DEFAULT_DIARIZATION_MODEL;
    this.hfTokenRageveilPath =
      options.hfTokenRageveilPath?.trim() ||
      this.env.OMFP_WHISPER_HF_RAGEVEIL_PATH?.trim() ||
      DEFAULT_HF_TOKEN_RAGEVEIL_PATH;
    this.maxAudioBytes = options.maxAudioBytes ?? DEFAULT_MAX_AUDIO_BYTES;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_VOICE_TIMEOUT_MS;
    this.execution = options.execution ?? "server";
    if (
      options.idleUnloadSeconds !== undefined &&
      !(Number.isFinite(options.idleUnloadSeconds) && options.idleUnloadSeconds >= 0)
    ) {
      throw new VoiceBackendError(
        "bad_request",
        `voice.idleUnloadSeconds must be a number of seconds, 0 or more (0 keeps models loaded); got ${options.idleUnloadSeconds}.`,
      );
    }
    this.idleUnloadSeconds = options.idleUnloadSeconds;
    this.endpoint = resolveEndpoint(options.endpoint, this.env);
    this.localAllowed = isLocalExecutionAllowed(options, this.env);
  }

  /** Number of local transcriptions currently executing through this backend instance. */
  get activeJobs(): number {
    return this.activeLocalCalls;
  }

  private serverRecordPath(): string | undefined {
    return this.sharedDir ? join(this.sharedDir, "server.json") : undefined;
  }

  private tokenPath(): string | undefined {
    return this.sharedDir ? join(this.sharedDir, "server.token") : undefined;
  }

  private readSharedServerRecord(): SharedServerRecord | undefined {
    const file = this.serverRecordPath();
    if (!file || !existsSync(file)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<SharedServerRecord>;
      if (
        typeof parsed.url === "string" &&
        typeof parsed.pid === "number" &&
        typeof parsed.tokenFile === "string" &&
        isProcessAlive(parsed.pid) &&
        existsSync(parsed.tokenFile)
      ) {
        return {
          url: parsed.url,
          pid: parsed.pid,
          tokenFile: parsed.tokenFile,
          model: typeof parsed.model === "string" ? parsed.model : this.model,
          diarizationModel:
            typeof parsed.diarizationModel === "string" ? parsed.diarizationModel : this.diarizationModel,
        };
      }
    } catch {
      // Stale or partial record; ignore.
    }
    return undefined;
  }

  /** Queries `GET /health` on any `whisper_mlx_server.py` HTTP worker and parses live GPU & load telemetry. */
  async probeHttpHealth(baseUrl: string, signal?: AbortSignal): Promise<HttpHealthSnapshot | undefined> {
    try {
      const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await this.fetchImpl(`${baseUrl.replace(/\/+$/, "")}/health`, {
        method: "GET",
        signal: combined,
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as Record<string, unknown>;
      if (body.ok !== true) return undefined;
      const activeJobs = typeof body.activeJobs === "number" && body.activeJobs >= 0 ? body.activeJobs : 0;
      const queueDepth = typeof body.queueDepth === "number" && body.queueDepth >= 0 ? body.queueDepth : 0;
      const gpuAvailable = body.gpuAvailable === undefined ? true : body.gpuAvailable === true;
      const backend: VoiceGpuBackend | "remote" =
        typeof body.backend === "string"
          ? parseGpuBackend(body.backend)
          : body.platform === "darwin" && body.arch === "arm64"
            ? "mlx"
            : "remote";
      return {
        ok: true,
        backend,
        gpuAvailable,
        ...(typeof body.gpuName === "string" && body.gpuName !== "" ? { gpuName: body.gpuName } : {}),
        ...(typeof body.vramMb === "number" ? { vramMb: body.vramMb } : {}),
        ...(typeof body.computeCapability === "string" && body.computeCapability !== ""
          ? { computeCapability: body.computeCapability }
          : {}),
        ...(typeof body.diarizationReady === "boolean" ? { diarizationReady: body.diarizationReady } : {}),
        ...(typeof body.diarizationRuntime === "string" && body.diarizationRuntime !== ""
          ? { diarizationRuntime: body.diarizationRuntime }
          : {}),
        activeJobs,
        queueDepth,
        busy: body.busy === true || activeJobs > 0 || queueDepth > 0,
        ...(typeof body.model === "string" && body.model !== "" ? { model: body.model } : {}),
      };
    } catch {
      return undefined;
    }
  }

  /** Detects whether this host has a usable local GPU (Apple Silicon MLX, NVIDIA CUDA, or AMD ROCm). */
  private async probeLocalGpu(python: string, signal?: AbortSignal): Promise<LocalProbe> {
    if (this.injectedGpu !== undefined) {
      return {
        gpu: this.injectedGpu,
        ...(this.injectedDiarizationReady !== undefined ? { diarizationReady: this.injectedDiarizationReady } : {}),
      };
    }

    const now = Date.now();
    if (this.probeCache && this.probeCache.python === python && now - this.probeCache.checkedAt < GPU_PROBE_TTL_MS) {
      return this.probeCache;
    }

    // Apple Silicon MacBooks always provide MLX Metal GPU; still probe when using the real Python worker to pick up
    // diarization readiness, falling back smoothly for stub scripts in unit tests.
    const defaultMacGpu: VoiceGpuInfo = {
      available: true,
      backend: "mlx",
      name: "Apple Silicon (MLX)",
    };

    try {
      const timeout = AbortSignal.timeout(GPU_PROBE_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const proc = Bun.spawn(
        [
          python,
          this.workerScript,
          "--probe-gpu",
          "--diarization-model",
          this.diarizationModel,
          "--hf-rageveil-path",
          this.hfTokenRageveilPath,
        ],
        {
          env: { ...this.env } as Record<string, string>,
          signal: combined,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (code === 0 && stdout.trim() !== "") {
        const probe = parseLocalProbe(JSON.parse(stdout.trim()));
        if (probe !== undefined) {
          this.probeCache = { ...probe, python, checkedAt: now };
          return probe;
        }
      }
    } catch {
      // Fall through to platform fallback below.
    }

    if (isAppleSiliconMac(this.platformName, this.archName)) {
      this.probeCache = { python, checkedAt: now, gpu: defaultMacGpu };
      return { gpu: defaultMacGpu };
    }

    const noGpu: VoiceGpuInfo = {
      available: false,
      backend: "none",
      name: "none",
      reason: `No supported local GPU detected on ${this.platformName}/${this.archName}.`,
    };
    this.probeCache = { python, checkedAt: now, gpu: noGpu };
    return { gpu: noGpu };
  }

  /** Reports whether this host can execute Whisper locally (or via its configured single endpoint). */
  async status(signal?: AbortSignal): Promise<VoiceStatus> {
    const base = {
      enabled: true as const,
      platform: this.platformName,
      arch: this.archName,
      model: this.model,
      diarizationModel: this.diarizationModel,
    };

    if (this.endpoint !== undefined) {
      const health = await this.probeHttpHealth(this.endpoint.baseUrl, signal);
      const ready = Boolean(health?.ok && health.gpuAvailable);
      return {
        ...base,
        mode: "remote",
        ready,
        localReady: false,
        endpoint: this.endpoint.baseUrl,
        ...(health !== undefined
          ? {
              backend: health.backend,
              gpu: {
                available: health.gpuAvailable,
                backend: health.backend === "remote" ? "none" : health.backend,
                name: health.gpuName ?? health.backend,
                ...(health.vramMb !== undefined ? { vramMb: health.vramMb } : {}),
                ...(health.computeCapability !== undefined ? { computeCapability: health.computeCapability } : {}),
              },
              ...(health.diarizationReady !== undefined ? { diarizationReady: health.diarizationReady } : {}),
              activeJobs: health.activeJobs,
              queueDepth: health.queueDepth,
              busy: health.busy,
            }
          : {}),
        ...(ready
          ? {}
          : {
              reason: `Cannot reach GPU Whisper server at ${this.endpoint.baseUrl}. Start it on a GPU node (contrib/whisper-mlx/install-service) or verify your SSH tunnel.`,
            }),
      };
    }

    return this.localStatus(signal);
  }

  /** Reports ONLY this node's own local GPU readiness & load (never consulting remote endpoints or peers). */
  async localStatus(signal?: AbortSignal): Promise<VoiceStatus> {
    const base = {
      enabled: true as const,
      platform: this.platformName,
      arch: this.archName,
      model: this.model,
      diarizationModel: this.diarizationModel,
    };

    if (!this.localAllowed) {
      const disabledReason =
        "Local Whisper inference is disabled on this host (voice.local: false); delegating to GPU peers.";
      const disabledGpu: VoiceGpuInfo = {
        available: false,
        backend: "none",
        name: "disabled",
        reason: disabledReason,
      };
      return {
        ...base,
        mode: "unavailable",
        ready: false,
        localReady: false,
        backend: "none",
        gpu: disabledGpu,
        activeJobs: 0,
        queueDepth: 0,
        busy: false,
        reason: disabledReason,
      };
    }

    const python = findWhisperPython(this.options, this.env, this.homeDir, this.sharedDir);
    if (python === undefined) {
      const isMac = isAppleSiliconMac(this.platformName, this.archName);
      const reason = isMac
        ? "No Whisper MLX Python venv found on this MacBook (checked ~/whisper-mlx/.venv). " +
          "Run contrib/whisper-mlx/install or set voice.python / voice.whisperDir."
        : `No local GPU Whisper Python venv found on ${this.platformName}/${this.archName}. ` +
          "Whisper runs on an Apple Silicon MacBook (darwin/arm64) or CUDA/ROCm GPU peer; set voice.endpoint " +
          "(or OMFP_WHISPER_ENDPOINT) or peer with a GPU host in buddy.json.";
      return {
        ...base,
        mode: "unavailable",
        ready: false,
        localReady: false,
        backend: "none",
        gpu: { available: false, backend: "none", name: "none", reason },
        activeJobs: 0,
        queueDepth: 0,
        busy: false,
        reason,
      };
    }

    // If a managed local server is already warm, read live load + GPU health from it directly.
    const managedRecord = this.managed?.record ?? this.readSharedServerRecord();
    if (managedRecord !== undefined) {
      const health = await this.probeHttpHealth(managedRecord.url, signal);
      if (health?.ok && health.gpuAvailable) {
        const gpuBackend: VoiceGpuBackend = health.backend === "remote" ? "mlx" : health.backend;
        const activeJobs = Math.max(this.activeLocalCalls, health.activeJobs);
        return {
          ...base,
          mode: this.execution === "subprocess" ? "local-subprocess" : "local-server",
          ready: true,
          localReady: true,
          backend: gpuBackend,
          gpu: {
            available: true,
            backend: gpuBackend,
            name: health.gpuName ?? (gpuBackend === "mlx" ? "Apple Silicon (MLX)" : gpuBackend),
            ...(health.vramMb !== undefined ? { vramMb: health.vramMb } : {}),
            ...(health.computeCapability !== undefined ? { computeCapability: health.computeCapability } : {}),
          },
          ...(health.diarizationReady !== undefined ? { diarizationReady: health.diarizationReady } : {}),
          ...(health.diarizationRuntime !== undefined ? { diarizationRuntime: health.diarizationRuntime } : {}),
          activeJobs,
          queueDepth: health.queueDepth,
          busy: activeJobs > 0 || health.queueDepth > 0 || health.busy,
          python,
        };
      }
    }

    const probed = await this.probeLocalGpu(python, signal);
    if (!probed.gpu.available) {
      const reason =
        probed.gpu.reason ??
        `Whisper requires a GPU (Apple Silicon MacBook MLX or CUDA/ROCm), not CPU-only ${this.platformName}/${this.archName}. ` +
          "Set voice.endpoint (or OMFP_WHISPER_ENDPOINT) or peer with a GPU host in buddy.json.";
      return {
        ...base,
        mode: "unavailable",
        ready: false,
        localReady: false,
        backend: "none",
        gpu: probed.gpu,
        activeJobs: 0,
        queueDepth: 0,
        busy: false,
        python,
        reason,
      };
    }

    return {
      ...base,
      mode: this.execution === "subprocess" ? "local-subprocess" : "local-server",
      ready: true,
      localReady: true,
      backend: probed.gpu.backend,
      gpu: probed.gpu,
      ...(probed.diarizationReady !== undefined ? { diarizationReady: probed.diarizationReady } : {}),
      ...(probed.diarizationRuntime !== undefined ? { diarizationRuntime: probed.diarizationRuntime } : {}),
      activeJobs: this.activeLocalCalls,
      queueDepth: 0,
      busy: this.activeLocalCalls > 0,
      python,
    };
  }

  /** Validates request shape and file bounds before attempting local or remote dispatch. */
  validateRequest(request: BackendTranscribeRequest): void {
    const hasFile = typeof request.filePath === "string" && request.filePath.trim() !== "";
    const hasBase64 = typeof request.audioBase64 === "string" && request.audioBase64.trim() !== "";
    if (!hasFile && !hasBase64) {
      throw new VoiceBackendError("bad_request", "Provide either an audio file path or base64 audio data.");
    }
    if (request.numSpeakers !== undefined) {
      if (!Number.isInteger(request.numSpeakers) || request.numSpeakers < 1 || request.numSpeakers > 32) {
        throw new VoiceBackendError("bad_request", "numSpeakers must be an integer between 1 and 32.");
      }
    }
    if (request.format !== undefined && !["text", "timestamped", "json"].includes(request.format)) {
      throw new VoiceBackendError("bad_request", "format must be 'text', 'timestamped', or 'json'.");
    }
    if (request.task !== undefined && !["transcribe", "translate"].includes(request.task)) {
      throw new VoiceBackendError("bad_request", "task must be 'transcribe' or 'translate'.");
    }
    if (hasFile && request.filePath !== undefined) {
      let info: ReturnType<typeof statSync>;
      try {
        info = statSync(request.filePath);
      } catch {
        throw new VoiceBackendError("bad_request", `Audio file not found: ${request.filePath}`);
      }
      if (!info.isFile()) {
        throw new VoiceBackendError("bad_request", `Audio path is not a file: ${request.filePath}`);
      }
      if (info.size === 0) {
        throw new VoiceBackendError("bad_request", `Audio file is empty: ${request.filePath}`);
      }
      if (info.size > this.maxAudioBytes) {
        throw new VoiceBackendError(
          "bad_request",
          `Audio file exceeds the ${Math.round(this.maxAudioBytes / (1024 * 1024))} MiB limit (${info.size} bytes).`,
        );
      }
    }
    if (hasBase64 && request.audioBase64 !== undefined) {
      const approxBytes = Math.floor((request.audioBase64.length * 3) / 4);
      if (approxBytes > this.maxAudioBytes) {
        throw new VoiceBackendError(
          "bad_request",
          `Audio payload exceeds the ${Math.round(this.maxAudioBytes / (1024 * 1024))} MiB limit.`,
        );
      }
    }
  }

  /** Transcribes a local audio file or base64 audio bytes on this backend (configured endpoint or local GPU). */
  async transcribe(request: BackendTranscribeRequest, signal?: AbortSignal): Promise<TranscribeResult> {
    if (this.disposed) {
      throw new VoiceBackendError("unavailable", "Whisper voice plugin was disposed.");
    }
    this.validateRequest(request);

    if (this.endpoint !== undefined) {
      return this.transcribeOverHttp(this.endpoint, request, { uploadLocalFile: true }, signal);
    }

    return this.transcribeLocalOnly(request, signal);
  }

  /** Strictly runs transcription on this host's own local GPU (never using remote endpoints). */
  async transcribeLocalOnly(request: BackendTranscribeRequest, signal?: AbortSignal): Promise<TranscribeResult> {
    if (this.disposed) {
      throw new VoiceBackendError("unavailable", "Whisper voice plugin was disposed.");
    }
    this.validateRequest(request);

    if (!this.localAllowed) {
      throw new VoiceBackendError(
        "unavailable",
        "Local Whisper inference is disabled on this host (voice.local: false); route to a GPU peer instead.",
      );
    }

    const python = findWhisperPython(this.options, this.env, this.homeDir, this.sharedDir);
    if (python === undefined) {
      throw new VoiceBackendError(
        "unavailable",
        isAppleSiliconMac(this.platformName, this.archName)
          ? "No Whisper MLX Python venv found on this MacBook (checked ~/whisper-mlx/.venv). " +
              "Run contrib/whisper-mlx/install or set voice.python / voice.whisperDir."
          : `Whisper requires a local GPU venv (Apple Silicon MacBook MLX or CUDA/ROCm), none found on ${this.platformName}/${this.archName}. ` +
              "Configure voice.endpoint (or OMFP_WHISPER_ENDPOINT) or peer with a GPU host in buddy.json.",
      );
    }

    const probed = await this.probeLocalGpu(python, signal);
    if (!probed.gpu.available) {
      throw new VoiceBackendError(
        "unavailable",
        probed.gpu.reason ??
          `No supported local GPU detected on ${this.platformName}/${this.archName}; refusing CPU-only Whisper execution.`,
      );
    }

    this.activeLocalCalls++;
    try {
      if (this.execution === "server") {
        // Reuse the user host's running local server if present; otherwise launch one if this host manages it.
        const discovered = this.readSharedServerRecord();
        if (discovered !== undefined) {
          const health = await this.probeHttpHealth(discovered.url, signal);
          if (health?.ok && health.gpuAvailable) {
            return await this.transcribeOverHttp(
              { baseUrl: discovered.url, tokenFile: discovered.tokenFile },
              request,
              { uploadLocalFile: false },
              signal,
            );
          }
        }
        if (this.manageLocalServer) {
          const record = await this.ensureManagedServer(python, signal);
          return await this.transcribeOverHttp(
            { baseUrl: record.url, tokenFile: record.tokenFile },
            request,
            { uploadLocalFile: false },
            signal,
          );
        }
      }

      return await this.transcribeSubprocess(python, request, signal);
    } finally {
      this.activeLocalCalls = Math.max(0, this.activeLocalCalls - 1);
    }
  }

  /** Sends a transcription request over HTTP to any `whisper_mlx_server.py` GPU worker (local or remote). */
  async transcribeOverHttp(
    endpoint: VoiceEndpoint,
    request: BackendTranscribeRequest,
    options: { uploadLocalFile: boolean },
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    const token = readEndpointToken(endpoint, this.homeDir);
    const body: Record<string, unknown> = {
      diarize: request.diarize ?? false,
      wordLevel: request.wordLevel ?? false,
      format: request.format ?? "text",
      task: request.task ?? "transcribe",
      model: request.model?.trim() || this.model,
      diarizationModel: this.diarizationModel,
      hfTokenRageveilPath: this.hfTokenRageveilPath,
    };
    if (request.numSpeakers !== undefined) body.numSpeakers = request.numSpeakers;
    if (request.language !== undefined) body.language = request.language;

    if (request.audioBase64 !== undefined) {
      body.audioBase64 = request.audioBase64;
      if (request.mimeType) body.mimeType = request.mimeType;
      if (request.filename) body.filename = request.filename;
    } else if (request.filePath !== undefined) {
      if (options.uploadLocalFile) {
        const bytes = readFileSync(request.filePath);
        body.audioBase64 = bytes.toString("base64");
        body.filename = basename(request.filePath);
      } else {
        body.path = request.filePath;
      }
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token !== undefined) headers.Authorization = `Bearer ${token}`;

    const baseUrl = endpoint.baseUrl.replace(/\/+$/, "");
    let response: Response;
    try {
      response = await this.fetchImpl(`${baseUrl}/v1/transcribe`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: combined,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new VoiceBackendError("internal", "Transcription cancelled.");
      }
      const reason = error instanceof Error ? error.message : String(error);
      throw new VoiceBackendError("unavailable", `Could not reach GPU Whisper server at ${baseUrl}: ${reason}`);
    }

    const text = await response.text();
    if (!response.ok) {
      const parsed = parseErrorPayload(text);
      if (parsed) {
        const mapped = mapWorkerCode(parsed.code);
        const effective =
          mapped === "internal" && (response.status === 502 || response.status === 503 || response.status === 504)
            ? "unavailable"
            : mapped;
        throw new VoiceBackendError(effective, parsed.message);
      }
      if (response.status === 401 || response.status === 403) {
        throw new VoiceBackendError(
          "unauthorized",
          `GPU Whisper server at ${baseUrl} rejected credentials (HTTP ${response.status}).`,
        );
      }
      throw new VoiceBackendError(
        response.status >= 500 ? "unavailable" : "bad_request",
        `GPU Whisper server returned HTTP ${response.status}: ${text.slice(0, 300) || response.statusText}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new VoiceBackendError("internal", "GPU Whisper server returned invalid JSON.");
    }
    return parseTranscribeResult(parsed);
  }

  private async ensureManagedServer(python: string, signal?: AbortSignal): Promise<SharedServerRecord> {
    if (this.managed !== undefined) {
      const health = await this.probeHttpHealth(this.managed.record.url, signal);
      if (health?.ok && health.gpuAvailable) {
        return this.managed.record;
      }
    }
    this.starting ??= this.startManagedServer(python).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startManagedServer(python: string): Promise<SharedServerRecord> {
    if (!this.sharedDir) {
      throw new VoiceBackendError("internal", "Managed Whisper GPU server requires a data directory.");
    }
    const sharedDir = this.sharedDir;
    mkdirSync(sharedDir, { recursive: true, mode: 0o700 });
    const tokenFile = join(sharedDir, "server.token");
    const secret = randomBytes(32).toString("hex");
    writeFileSync(tokenFile, `${secret}\n`, { mode: 0o600 });
    chmodSync(tokenFile, 0o600);

    const args = [
      python,
      this.serverScript,
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--model",
      this.model,
      "--diarization-model",
      this.diarizationModel,
      "--hf-rageveil-path",
      this.hfTokenRageveilPath,
      "--token-file",
      tokenFile,
      ...(this.idleUnloadSeconds !== undefined ? ["--idle-unload-seconds", String(this.idleUnloadSeconds)] : []),
    ];
    const proc = Bun.spawn(args, {
      env: { ...this.env } as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const started = await this.readServerReadiness(proc, tokenFile);
    if (this.disposed) {
      proc.kill();
      throw new VoiceBackendError("unavailable", "Whisper voice plugin was disposed while starting.");
    }

    const recordFile = join(sharedDir, "server.json");
    writeFileSync(recordFile, `${JSON.stringify(started)}\n`, { mode: 0o600 });
    chmodSync(recordFile, 0o600);

    this.managed = { record: started, proc };
    void proc.exited.then(() => {
      if (this.managed?.proc === proc) {
        this.managed = undefined;
        try {
          unlinkSync(recordFile);
        } catch {
          // Already removed.
        }
      }
    });
    return started;
  }

  private async readServerReadiness(
    proc: ReturnType<typeof Bun.spawn>,
    tokenFile: string,
  ): Promise<SharedServerRecord> {
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") {
      throw new VoiceBackendError("internal", "Managed Whisper GPU server did not expose stdout.");
    }
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS;

    try {
      while (Date.now() < deadline) {
        const remaining = Math.max(50, deadline - Date.now());
        const chunk = await Promise.race([
          reader.read(),
          new Promise<{ timeout: true }>((resolve) => setTimeout(() => resolve({ timeout: true }), remaining)),
        ]);
        if ("timeout" in chunk) {
          proc.kill();
          throw new VoiceBackendError("unavailable", "Timed out waiting for local Whisper GPU server to start.");
        }
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const newline = buffer.indexOf("\n");
        if (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          const parsed = JSON.parse(line) as { ready?: unknown; url?: unknown; pid?: unknown };
          if (parsed.ready === true && typeof parsed.url === "string" && typeof parsed.pid === "number") {
            return {
              url: parsed.url,
              pid: parsed.pid,
              tokenFile,
              model: this.model,
              diarizationModel: this.diarizationModel,
            };
          }
        }
      }
    } catch (error) {
      proc.kill();
      if (error instanceof VoiceBackendError) throw error;
      throw new VoiceBackendError(
        "unavailable",
        `Local Whisper GPU server failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      reader.releaseLock();
    }

    const stderrText = proc.stderr && typeof proc.stderr !== "number" ? await new Response(proc.stderr).text() : "";
    const parsedErr = parseErrorPayload(stderrText);
    throw new VoiceBackendError(
      parsedErr ? mapWorkerCode(parsedErr.code) : "unavailable",
      parsedErr?.message ?? `Local Whisper GPU server exited before ready: ${stderrText.trim() || "no output"}`,
    );
  }

  private async transcribeSubprocess(
    python: string,
    request: BackendTranscribeRequest,
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    const args = [
      python,
      this.workerScript,
      "--model",
      request.model?.trim() || this.model,
      "--diarization-model",
      this.diarizationModel,
      "--hf-rageveil-path",
      this.hfTokenRageveilPath,
      "--format",
      request.format ?? "text",
      "--task",
      request.task ?? "transcribe",
    ];
    if (request.diarize) args.push("--diarize");
    if (request.numSpeakers !== undefined) args.push("--num-speakers", String(request.numSpeakers));
    if (request.wordLevel) args.push("--word-level");
    if (request.language) args.push("--language", request.language);

    let stdinPayload: Uint8Array | undefined;
    if (request.audioBase64 !== undefined) {
      args.push("--stdin-mime", request.mimeType || "audio/webm");
      if (request.filename) args.push("--filename", request.filename);
      stdinPayload = Buffer.from(request.audioBase64, "base64");
    } else if (request.filePath !== undefined) {
      args.push(request.filePath);
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const child = Bun.spawn(args, {
      env: { ...this.env } as Record<string, string>,
      signal: combined,
      stdin: stdinPayload !== undefined ? new Blob([Uint8Array.from(stdinPayload)]) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);

    if (code !== 0) {
      if (signal?.aborted) {
        throw new VoiceBackendError("internal", "Transcription cancelled.");
      }
      const parsed = parseErrorPayload(stderr);
      if (parsed) {
        throw new VoiceBackendError(mapWorkerCode(parsed.code), parsed.message);
      }
      throw new VoiceBackendError(
        "internal",
        `Whisper GPU worker exited with code ${code}: ${stderr.trim() || stdout.trim() || "no output"}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      throw new VoiceBackendError("internal", "Whisper GPU worker returned invalid JSON output.");
    }
    return parseTranscribeResult(parsed);
  }

  /** Stops any managed local GPU server process and removes its shared files. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const active = this.managed;
    this.managed = undefined;
    if (active !== undefined) {
      try {
        active.proc.kill();
      } catch {
        // Already exited.
      }
      await Promise.race([active.proc.exited, new Promise((resolve) => setTimeout(resolve, 2_000))]);
    }
    for (const file of [this.serverRecordPath(), this.tokenPath()]) {
      if (!file) continue;
      try {
        unlinkSync(file);
      } catch {
        // Ignore missing files.
      }
    }
  }
}
