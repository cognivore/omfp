/**
 * Whisper MLX backend client and local Apple Silicon MacBook runner (DMN-2120..DMN-2124).
 *
 * Execution modes:
 * 1. **Configured MacBook HTTP endpoint** (`options.endpoint` or `OMFP_WHISPER_ENDPOINT`): uploads audio bytes as JSON
 *    to `POST {baseUrl}/v1/transcribe`, so both local MacBook sessions and remote Linux hosts (e.g. Dune over an SSH
 *    tunnel) run inference strictly on the MacBook's MLX GPU.
 * 2. **Shared/managed local MacBook server** (default on `darwin/arm64` when no external endpoint is set): lazily spawns
 *    one `whisper_mlx_server.py` loopback process with a random 256-bit bearer token stored in a `0600` file, keeping
 *    Whisper large-v3 warm across both browser dictation and workspace agent tool calls.
 * 3. **Direct local MacBook subprocess** (`execution: "subprocess"` on `darwin/arm64`): invokes `whisper_mlx_worker.py`
 *    once per call.
 * 4. **Non-MacBook without endpoint**: refuses to run locally and returns an actionable MacBook setup hint — never
 *    falls back to undocumented Codex or Claude voice endpoints.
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
  type VoiceEndpoint,
  type VoiceFormat,
  type VoiceOptions,
  type VoiceStatus,
  type VoiceTask,
} from "./types.ts";

const WORKER_SCRIPT = fileURLToPath(new URL("./python/whisper_mlx_worker.py", import.meta.url));
const SERVER_SCRIPT = fileURLToPath(new URL("./python/whisper_mlx_server.py", import.meta.url));
const SERVER_START_TIMEOUT_MS = 20_000;
const HEALTH_TIMEOUT_MS = 3_000;

/** What a transcription request carries. */
export interface BackendTranscribeRequest {
  /** Absolute path to a local audio file (used by `transcribe_audio`). */
  readonly filePath?: string;
  /** Base64-encoded audio bytes (used by browser mic dictation). */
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

/** Coordinates of a managed local MacBook server shared between the user host and workspace hosts. */
export interface SharedServerRecord {
  readonly url: string;
  readonly pid: number;
  readonly tokenFile: string;
  readonly model: string;
  readonly diarizationModel: string;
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

/** Resolves the configured HTTP endpoint from options or environment (`OMFP_WHISPER_ENDPOINT`). */
export function resolveEndpoint(
  endpointOption: VoiceOptions["endpoint"],
  env: Readonly<Record<string, string | undefined>> = process.env,
): VoiceEndpoint | undefined {
  if (typeof endpointOption === "string") {
    const trimmed = endpointOption.trim().replace(/\/+$/, "");
    if (trimmed === "") return undefined;
    const apiKey = env.OMFP_WHISPER_API_KEY?.trim();
    return apiKey ? { baseUrl: trimmed, apiKey } : { baseUrl: trimmed };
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

/** Resolves the bearer token for an endpoint without exposing it in logs or errors. */
function readEndpointToken(endpoint: VoiceEndpoint): string | undefined {
  if (endpoint.tokenFile) {
    try {
      const value = readFileSync(endpoint.tokenFile, "utf8").trim();
      if (value !== "") return value;
    } catch {
      throw new VoiceBackendError("unauthorized", `Cannot read Whisper MLX token file at ${endpoint.tokenFile}.`);
    }
  }
  const key = endpoint.apiKey?.trim();
  return key ? key : undefined;
}

/** Expands a leading `~/` against `home`. */
function expandHome(rawPath: string, home: string): string {
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/")) return join(home, rawPath.slice(2));
  return rawPath;
}

/** Finds an existing Python binary inside the user's `~/whisper-mlx` or configured venv on MacBook. */
export function findWhisperPython(
  options: VoiceOptions,
  env: Readonly<Record<string, string | undefined>> = process.env,
  home: string = homedir(),
  sharedDir?: string,
): string | undefined {
  const explicit = options.python?.trim() || env.OMFP_WHISPER_PYTHON?.trim();
  if (explicit) {
    const expanded = expandHome(explicit, home);
    return existsSync(expanded) ? expanded : undefined;
  }

  const dirs: string[] = [];
  const configuredDir = options.whisperDir?.trim() || env.OMFP_WHISPER_DIR?.trim();
  if (configuredDir) dirs.push(expandHome(configuredDir, home));
  dirs.push(join(home, "whisper-mlx"));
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

/** Validates and normalizes JSON returned by the Python worker or HTTP server. */
export function parseTranscribeResult(raw: unknown): TranscribeResult {
  if (typeof raw !== "object" || raw === null) {
    throw new VoiceBackendError("internal", "Whisper MLX returned a malformed response.");
  }
  const data = raw as Record<string, unknown>;
  if (typeof data.model !== "string" || typeof data.text !== "string" || typeof data.formatted !== "string") {
    throw new VoiceBackendError("internal", "Whisper MLX response is missing required transcript fields.");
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
  return {
    model: data.model,
    ...(typeof data.diarizationModel === "string" ? { diarizationModel: data.diarizationModel } : {}),
    diarized: data.diarized === true,
    format,
    text: data.text,
    formatted: data.formatted,
    ...(typeof data.language === "string" && data.language !== "" ? { language: data.language } : {}),
    durationSeconds: typeof data.durationSeconds === "number" ? data.durationSeconds : 0,
    ...(speakers !== undefined ? { speakers } : {}),
    segments,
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

/** Runs Whisper MLX transcription & optional pyannote diarization on an Apple Silicon MacBook. */
export class WhisperMlxBackend {
  readonly model: string;
  readonly diarizationModel: string;
  readonly hfTokenRageveilPath: string;
  readonly maxAudioBytes: number;
  readonly timeoutMs: number;
  readonly execution: "server" | "subprocess";
  readonly endpoint: VoiceEndpoint | undefined;

  private readonly platformName: string;
  private readonly archName: string;
  private readonly homeDir: string;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private readonly fetchImpl: typeof fetch;
  private readonly sharedDir: string | undefined;
  private readonly manageLocalServer: boolean;
  private readonly workerScript: string;
  private readonly serverScript: string;

  private managed: ManagedServer | undefined;
  private starting: Promise<SharedServerRecord> | undefined;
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
    this.endpoint = resolveEndpoint(options.endpoint, this.env);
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

  private async checkHealth(baseUrl: string, signal?: AbortSignal): Promise<boolean> {
    try {
      const timeout = AbortSignal.timeout(HEALTH_TIMEOUT_MS);
      const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const response = await this.fetchImpl(`${baseUrl}/health`, { method: "GET", signal: combined });
      if (!response.ok) return false;
      const body = (await response.json()) as { ok?: unknown };
      return body.ok === true;
    } catch {
      return false;
    }
  }

  /** Reports whether this host can transcribe audio right now and where inference runs. */
  async status(signal?: AbortSignal): Promise<VoiceStatus> {
    const base = {
      enabled: true as const,
      platform: this.platformName,
      arch: this.archName,
      model: this.model,
      diarizationModel: this.diarizationModel,
    };

    if (this.endpoint !== undefined) {
      const ready = await this.checkHealth(this.endpoint.baseUrl, signal);
      return {
        ...base,
        mode: "remote",
        ready,
        endpoint: this.endpoint.baseUrl,
        ...(ready
          ? {}
          : {
              reason: `Cannot reach MacBook Whisper MLX server at ${this.endpoint.baseUrl}. Start it on your MacBook (contrib/whisper-mlx/install-service) or verify your SSH tunnel.`,
            }),
      };
    }

    if (!isAppleSiliconMac(this.platformName, this.archName)) {
      return {
        ...base,
        mode: "unavailable",
        ready: false,
        reason: `Whisper MLX runs on an Apple Silicon MacBook (darwin/arm64), not ${this.platformName}/${this.archName}. Set voice.endpoint (or OMFP_WHISPER_ENDPOINT) to your MacBook's Whisper MLX server.`,
      };
    }

    const python = findWhisperPython(this.options, this.env, this.homeDir, this.sharedDir);
    if (python === undefined) {
      return {
        ...base,
        mode: "unavailable",
        ready: false,
        reason:
          "No Whisper MLX Python venv found on this MacBook (checked ~/whisper-mlx/.venv). " +
          "Run contrib/whisper-mlx/install or set voice.python / voice.whisperDir.",
      };
    }

    return {
      ...base,
      mode: this.execution === "subprocess" ? "local-subprocess" : "local-server",
      ready: true,
      python,
    };
  }

  /** Transcribes a local audio file or uploaded base64 audio bytes on the MacBook MLX backend. */
  async transcribe(request: BackendTranscribeRequest, signal?: AbortSignal): Promise<TranscribeResult> {
    if (this.disposed) {
      throw new VoiceBackendError("unavailable", "Whisper MLX plugin was disposed.");
    }
    this.validateRequest(request);

    if (this.endpoint !== undefined) {
      return this.transcribeOverHttp(this.endpoint, request, { uploadLocalFile: true }, signal);
    }

    if (!isAppleSiliconMac(this.platformName, this.archName)) {
      throw new VoiceBackendError(
        "unavailable",
        `Whisper MLX runs on an Apple Silicon MacBook (darwin/arm64), not ${this.platformName}/${this.archName}. ` +
          "Enable it on your MacBook or configure voice.endpoint (or OMFP_WHISPER_ENDPOINT) to forward audio to your MacBook.",
      );
    }

    if (this.execution === "server") {
      // Reuse the user host's running local server if present; otherwise launch one if this host manages it.
      const discovered = this.readSharedServerRecord();
      if (discovered !== undefined && (await this.checkHealth(discovered.url, signal))) {
        return this.transcribeOverHttp(
          { baseUrl: discovered.url, tokenFile: discovered.tokenFile },
          request,
          { uploadLocalFile: false },
          signal,
        );
      }
      if (this.manageLocalServer) {
        const record = await this.ensureManagedServer(signal);
        return this.transcribeOverHttp(
          { baseUrl: record.url, tokenFile: record.tokenFile },
          request,
          { uploadLocalFile: false },
          signal,
        );
      }
    }

    return this.transcribeSubprocess(request, signal);
  }

  private validateRequest(request: BackendTranscribeRequest): void {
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

  private async transcribeOverHttp(
    endpoint: VoiceEndpoint,
    request: BackendTranscribeRequest,
    options: { uploadLocalFile: boolean },
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    const token = readEndpointToken(endpoint);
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

    let response: Response;
    try {
      response = await this.fetchImpl(`${endpoint.baseUrl}/v1/transcribe`, {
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
      throw new VoiceBackendError(
        "unavailable",
        `Could not reach MacBook Whisper MLX server at ${endpoint.baseUrl}: ${reason}`,
      );
    }

    const text = await response.text();
    if (!response.ok) {
      const parsed = parseErrorPayload(text);
      if (parsed) {
        throw new VoiceBackendError(mapWorkerCode(parsed.code), parsed.message);
      }
      if (response.status === 401 || response.status === 403) {
        throw new VoiceBackendError(
          "unauthorized",
          `MacBook Whisper MLX server rejected credentials (HTTP ${response.status}).`,
        );
      }
      throw new VoiceBackendError(
        response.status >= 500 ? "unavailable" : "bad_request",
        `MacBook Whisper MLX server returned HTTP ${response.status}: ${text.slice(0, 300) || response.statusText}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new VoiceBackendError("internal", "MacBook Whisper MLX server returned invalid JSON.");
    }
    return parseTranscribeResult(parsed);
  }

  private async ensureManagedServer(signal?: AbortSignal): Promise<SharedServerRecord> {
    if (this.managed !== undefined && (await this.checkHealth(this.managed.record.url, signal))) {
      return this.managed.record;
    }
    this.starting ??= this.startManagedServer().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  private async startManagedServer(): Promise<SharedServerRecord> {
    const python = findWhisperPython(this.options, this.env, this.homeDir, this.sharedDir);
    if (python === undefined) {
      throw new VoiceBackendError(
        "unavailable",
        "No Whisper MLX Python venv found on this MacBook (checked ~/whisper-mlx/.venv). " +
          "Run contrib/whisper-mlx/install or configure voice.python / voice.whisperDir.",
      );
    }

    if (!this.sharedDir) {
      throw new VoiceBackendError("internal", "Managed Whisper MLX server requires a data directory.");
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
      throw new VoiceBackendError("unavailable", "Whisper MLX plugin was disposed while starting.");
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
      throw new VoiceBackendError("internal", "Managed Whisper MLX server did not expose stdout.");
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
          throw new VoiceBackendError("unavailable", "Timed out waiting for local Whisper MLX server to start.");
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
        `Local Whisper MLX server failed to start: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      reader.releaseLock();
    }

    const stderrText = proc.stderr && typeof proc.stderr !== "number" ? await new Response(proc.stderr).text() : "";
    const parsedErr = parseErrorPayload(stderrText);
    throw new VoiceBackendError(
      parsedErr ? mapWorkerCode(parsedErr.code) : "unavailable",
      parsedErr?.message ?? `Local Whisper MLX server exited before ready: ${stderrText.trim() || "no output"}`,
    );
  }

  private async transcribeSubprocess(
    request: BackendTranscribeRequest,
    signal?: AbortSignal,
  ): Promise<TranscribeResult> {
    const python = findWhisperPython(this.options, this.env, this.homeDir, this.sharedDir);
    if (python === undefined) {
      throw new VoiceBackendError(
        "unavailable",
        "No Whisper MLX Python venv found on this MacBook (checked ~/whisper-mlx/.venv). " +
          "Run contrib/whisper-mlx/install or set voice.python / voice.whisperDir.",
      );
    }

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
        `Whisper MLX worker exited with code ${code}: ${stderr.trim() || stdout.trim() || "no output"}`,
      );
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout.trim());
    } catch {
      throw new VoiceBackendError("internal", "Whisper MLX worker returned invalid JSON output.");
    }
    return parseTranscribeResult(parsed);
  }

  /** Stops any managed local MacBook server process and removes its shared files. */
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
