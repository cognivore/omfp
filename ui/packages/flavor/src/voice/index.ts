/**
 * Opt-in GPU-pooled Whisper voice recognition and Nemotron/pyannote speaker diarization (`@omfp/flavor`'s `voice`
 * part, DMN-2120..DMN-2122, DMN-2124, DMN-2128, DMN-2130..DMN-2132, AGT-559, AGT-560, UI-2170..UI-2172).
 *
 * Off by default. Opt in from `~/.config/omfp/init.ts` with `ctx.plugin(flavor, { voice: true })` (or a
 * {@link VoiceOptions} object such as `{ local: false }` on CPU-only Dune) or standalone `ctx.plugin(voicePlugin, ...)`.
 *
 * - User host (`voiceUserPlugin`, `inject: ["auth"]`): defines daemon-wide `voice.status`, `voice.transcribe`,
 *   `voice.job_start`, `voice.job_chunk`, `voice.job_poll`, and `voice.job_cancel` methods (`user.call`), manages the
 *   optional shared local GPU HTTP server, pools load across OMFP buddy peers & HTTP GPU workers, and loads the
 *   browser dictation window module (`window/index.tsx`: composer mic button, recording panel, `:dictate`).
 * - Workspace host (`voiceToolPlugin`, `inject: ["omfp"]`): registers the `transcribe_audio` agent tool so any agent
 *   (Pi, Claude, Codex, Antigravity) can call GPU-pooled speech-to-text and speaker diarization.
 */

import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, RpcFailure } from "@omfp/daemon/workspace";
import { type BackendRuntime, type BackendTranscribeRequest, VoiceBackendError } from "./backend.ts";
import { VoicePeerPool } from "./pool.ts";
import { transcribeAudioTool } from "./tool.ts";
import {
  MAX_JOB_POLL_WAIT_MS,
  type TranscribeResult,
  type VoiceFormat,
  type VoiceJobCancelParams,
  type VoiceJobChunkParams,
  type VoiceJobPollParams,
  type VoiceJobSnapshot,
  type VoiceJobStartParams,
  type VoiceJobState,
  type VoiceOptions,
  type VoiceStatus,
  type VoiceTask,
  type VoiceTranscribeParams,
  type VoiceWorkerAttribution,
} from "./types.ts";

export {
  type BackendRuntime,
  type BackendTranscribeRequest,
  expandHomePath,
  findWhisperPython,
  type HttpHealthSnapshot,
  isAppleSiliconMac,
  isLocalExecutionAllowed,
  parseTranscribeResult,
  resolveEndpoint,
  type SharedServerRecord,
  VoiceBackendError,
  WhisperMlxBackend,
} from "./backend.ts";
export {
  type LoadedBuddyConfig,
  loadBuddyPeers,
  loadVoicePeersFile,
  OmfpPeerRpcClient,
  parseEnvVoiceEndpoints,
  peerCandidateUrls,
} from "./peer-client.ts";
export { VoicePeerPool } from "./pool.ts";
export { formatToolOutput, TRANSCRIBE_TOOL_NAME, type TranscribeToolArgs, transcribeAudioTool } from "./tool.ts";
export {
  DEFAULT_DIARIZATION_MODEL,
  DEFAULT_HF_TOKEN_RAGEVEIL_PATH,
  DEFAULT_MAX_AUDIO_BYTES,
  DEFAULT_VOICE_CHUNK_BYTES,
  DEFAULT_VOICE_TIMEOUT_MS,
  DEFAULT_WHISPER_MODEL,
  FALLBACK_DIARIZATION_MODEL,
  MAX_JOB_POLL_WAIT_MS,
  NEMOTRON_MAX_SPEAKERS,
  type TranscribeResult,
  type TranscribeSegment,
  type VoiceDiarizationFallback,
  type VoiceEndpoint,
  type VoiceFormat,
  type VoiceGpuBackend,
  type VoiceGpuInfo,
  type VoiceJobCancelParams,
  type VoiceJobChunkParams,
  type VoiceJobPollParams,
  type VoiceJobSnapshot,
  type VoiceJobStartParams,
  type VoiceJobState,
  type VoiceOptions,
  type VoicePeerConfig,
  type VoicePeerStatus,
  type VoiceStatus,
  type VoiceTask,
  type VoiceTranscribeParams,
  type VoiceWorkerAttribution,
} from "./types.ts";

/** The window module: composer mic button, recording panel, and `:dictate`. */
const WINDOW_MODULE = fileURLToPath(new URL("./window/index.tsx", import.meta.url));

/** Shared folder inside `<dataDir>/plugins/flavor-voice-user` where the managed local GPU server records its port. */
const USER_PLUGIN_NAME = "flavor-voice-user";
const TOOL_PLUGIN_NAME = "flavor-voice-tool";
const MAX_RETAINED_JOBS = 64;
const JOB_RETENTION_MS = 5 * 60_000;

function mapFailure(error: unknown): RpcFailure {
  if (error instanceof RpcFailure) return error;
  if (error instanceof VoiceBackendError) {
    if (error.code === "bad_request") return new RpcFailure("bad_request", error.message);
    return new RpcFailure("omp_error", error.message);
  }
  return new RpcFailure("omp_error", error instanceof Error ? error.message : String(error));
}

function parseOptionalTranscribeOptions(
  obj: Record<string, unknown>,
  method: string,
): {
  mimeType?: string;
  filename?: string;
  diarize?: boolean;
  numSpeakers?: number;
  wordLevel?: boolean;
  format?: VoiceFormat;
  language?: string;
  task?: VoiceTask;
  model?: string;
  localOnly?: boolean;
} {
  const out: {
    mimeType?: string;
    filename?: string;
    diarize?: boolean;
    numSpeakers?: number;
    wordLevel?: boolean;
    format?: VoiceFormat;
    language?: string;
    task?: VoiceTask;
    model?: string;
    localOnly?: boolean;
  } = {};
  if (obj.mimeType !== undefined) {
    if (typeof obj.mimeType !== "string")
      throw new RpcFailure("bad_request", `${method}: \`mimeType\` must be a string`);
    out.mimeType = obj.mimeType;
  }
  if (obj.filename !== undefined) {
    if (typeof obj.filename !== "string")
      throw new RpcFailure("bad_request", `${method}: \`filename\` must be a string`);
    out.filename = obj.filename;
  }
  if (obj.diarize !== undefined) {
    if (typeof obj.diarize !== "boolean")
      throw new RpcFailure("bad_request", `${method}: \`diarize\` must be a boolean`);
    out.diarize = obj.diarize;
  }
  if (obj.numSpeakers !== undefined) {
    if (
      typeof obj.numSpeakers !== "number" ||
      !Number.isInteger(obj.numSpeakers) ||
      obj.numSpeakers < 1 ||
      obj.numSpeakers > 32
    ) {
      throw new RpcFailure("bad_request", `${method}: \`numSpeakers\` must be an integer between 1 and 32`);
    }
    out.numSpeakers = obj.numSpeakers;
  }
  if (obj.wordLevel !== undefined) {
    if (typeof obj.wordLevel !== "boolean")
      throw new RpcFailure("bad_request", `${method}: \`wordLevel\` must be a boolean`);
    out.wordLevel = obj.wordLevel;
  }
  if (obj.format !== undefined) {
    if (obj.format !== "text" && obj.format !== "timestamped" && obj.format !== "json") {
      throw new RpcFailure("bad_request", `${method}: \`format\` must be 'text', 'timestamped', or 'json'`);
    }
    out.format = obj.format;
  }
  if (obj.language !== undefined) {
    if (typeof obj.language !== "string")
      throw new RpcFailure("bad_request", `${method}: \`language\` must be a string`);
    out.language = obj.language;
  }
  if (obj.task !== undefined) {
    if (obj.task !== "transcribe" && obj.task !== "translate") {
      throw new RpcFailure("bad_request", `${method}: \`task\` must be 'transcribe' or 'translate'`);
    }
    out.task = obj.task;
  }
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || obj.model.trim() === "") {
      throw new RpcFailure("bad_request", `${method}: \`model\` must be a non-empty string`);
    }
    out.model = obj.model.trim();
  }
  if (obj.localOnly !== undefined) {
    if (typeof obj.localOnly !== "boolean")
      throw new RpcFailure("bad_request", `${method}: \`localOnly\` must be a boolean`);
    out.localOnly = obj.localOnly;
  }
  return out;
}

function parseVoiceTranscribeParams(raw: unknown): VoiceTranscribeParams {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcFailure("bad_request", "voice.transcribe: expected an object payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.audioBase64 !== "string" || obj.audioBase64.trim() === "") {
    throw new RpcFailure("bad_request", "voice.transcribe: `audioBase64` must be a non-empty base64 string");
  }
  return {
    audioBase64: obj.audioBase64.trim(),
    ...parseOptionalTranscribeOptions(obj, "voice.transcribe"),
  };
}

function parseVoiceJobStartParams(raw: unknown): VoiceJobStartParams {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcFailure("bad_request", "voice.job_start: expected an object payload");
  }
  const obj = raw as Record<string, unknown>;
  const chunked = obj.chunked === true;
  if (obj.chunked !== undefined && typeof obj.chunked !== "boolean") {
    throw new RpcFailure("bad_request", "voice.job_start: `chunked` must be a boolean");
  }
  let audioBase64: string | undefined;
  if (obj.audioBase64 !== undefined) {
    if (typeof obj.audioBase64 !== "string") {
      throw new RpcFailure("bad_request", "voice.job_start: `audioBase64` must be a string");
    }
    audioBase64 = obj.audioBase64.trim();
  }
  if (!chunked && (!audioBase64 || audioBase64 === "")) {
    throw new RpcFailure("bad_request", "voice.job_start: provide non-empty `audioBase64` or set `chunked: true`");
  }
  let totalBytes: number | undefined;
  if (obj.totalBytes !== undefined) {
    if (typeof obj.totalBytes !== "number" || !Number.isInteger(obj.totalBytes) || obj.totalBytes < 0) {
      throw new RpcFailure("bad_request", "voice.job_start: `totalBytes` must be a non-negative integer");
    }
    totalBytes = obj.totalBytes;
  }
  return {
    ...(audioBase64 !== undefined ? { audioBase64 } : {}),
    ...(chunked ? { chunked: true } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...parseOptionalTranscribeOptions(obj, "voice.job_start"),
  };
}

function parseVoiceJobChunkParams(raw: unknown): VoiceJobChunkParams {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcFailure("bad_request", "voice.job_chunk: expected an object payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.jobId !== "string" || obj.jobId.trim() === "") {
    throw new RpcFailure("bad_request", "voice.job_chunk: `jobId` must be a non-empty string");
  }
  if (typeof obj.seq !== "number" || !Number.isInteger(obj.seq) || obj.seq < 0) {
    throw new RpcFailure("bad_request", "voice.job_chunk: `seq` must be a non-negative integer");
  }
  if (typeof obj.dataBase64 !== "string") {
    throw new RpcFailure("bad_request", "voice.job_chunk: `dataBase64` must be a base64 string");
  }
  if (obj.eof !== undefined && typeof obj.eof !== "boolean") {
    throw new RpcFailure("bad_request", "voice.job_chunk: `eof` must be a boolean");
  }
  return {
    jobId: obj.jobId.trim(),
    seq: obj.seq,
    dataBase64: obj.dataBase64,
    ...(obj.eof !== undefined ? { eof: obj.eof } : {}),
  };
}

function parseVoiceJobPollParams(raw: unknown): VoiceJobPollParams {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcFailure("bad_request", "voice.job_poll: expected an object payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.jobId !== "string" || obj.jobId.trim() === "") {
    throw new RpcFailure("bad_request", "voice.job_poll: `jobId` must be a non-empty string");
  }
  let waitMs: number | undefined;
  if (obj.waitMs !== undefined) {
    if (typeof obj.waitMs !== "number" || !Number.isFinite(obj.waitMs) || obj.waitMs < 0) {
      throw new RpcFailure("bad_request", "voice.job_poll: `waitMs` must be a non-negative number");
    }
    waitMs = obj.waitMs;
  }
  return {
    jobId: obj.jobId.trim(),
    ...(waitMs !== undefined ? { waitMs } : {}),
  };
}

function parseVoiceJobCancelParams(raw: unknown): VoiceJobCancelParams {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcFailure("bad_request", "voice.job_cancel: expected an object payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.jobId !== "string" || obj.jobId.trim() === "") {
    throw new RpcFailure("bad_request", "voice.job_cancel: `jobId` must be a non-empty string");
  }
  return { jobId: obj.jobId.trim() };
}

function extensionForAudio(filename?: string, mimeType?: string): string {
  if (filename) {
    const ext = extname(filename).toLowerCase();
    if (/^\.[a-z0-9]{1,8}$/.test(ext)) return ext;
  }
  const mime = (mimeType ?? "").toLowerCase().split(";")[0]?.trim();
  switch (mime) {
    case "audio/webm":
    case "video/webm":
      return ".webm";
    case "audio/ogg":
      return ".ogg";
    case "audio/wav":
    case "audio/x-wav":
      return ".wav";
    case "audio/mpeg":
      return ".mp3";
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/m4a":
      return ".m4a";
    case "audio/flac":
      return ".flac";
    default:
      return ".bin";
  }
}

interface ActiveVoiceJob {
  readonly id: string;
  readonly options: Omit<VoiceJobStartParams, "audioBase64" | "chunked" | "totalBytes">;
  readonly controller: AbortController;
  readonly waiters: Set<() => void>;
  state: VoiceJobState;
  tempFile: string | undefined;
  expectedSeq: number;
  bytesWritten: number;
  worker?: VoiceWorkerAttribution;
  progress?: string;
  result?: TranscribeResult;
  error?: { readonly code: string; readonly message: string };
  finishedAt?: number;
}

/**
 * Manages asynchronous, chunked voice jobs inside the user host so every `user.call` returns promptly
 * (well under the 10-second host deadline) while long GPU transcriptions run in the background.
 */
class VoiceJobStore {
  private readonly jobs = new Map<string, ActiveVoiceJob>();
  private readonly jobsDir: string;

  constructor(
    private readonly pool: VoicePeerPool,
    dataDir?: string,
  ) {
    this.jobsDir = dataDir ? join(dataDir, "jobs") : join(tmpdir(), "omfp-voice-jobs");
  }

  private cleanupTempFile(job: ActiveVoiceJob): void {
    const file = job.tempFile;
    if (!file) return;
    job.tempFile = undefined;
    try {
      unlinkSync(file);
    } catch {
      // Already removed.
    }
  }

  private notify(job: ActiveVoiceJob): void {
    for (const wake of job.waiters) wake();
    job.waiters.clear();
  }

  private prune(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.finishedAt !== undefined && now - job.finishedAt > JOB_RETENTION_MS) {
        this.cleanupTempFile(job);
        this.jobs.delete(id);
      }
    }
    if (this.jobs.size > MAX_RETAINED_JOBS) {
      for (const [id, job] of this.jobs) {
        if (this.jobs.size <= MAX_RETAINED_JOBS) break;
        if (job.finishedAt !== undefined) {
          this.cleanupTempFile(job);
          this.jobs.delete(id);
        }
      }
    }
  }

  private snapshotOf(job: ActiveVoiceJob): VoiceJobSnapshot {
    return {
      jobId: job.id,
      state: job.state,
      ...(job.worker !== undefined ? { worker: job.worker } : {}),
      ...(job.progress !== undefined ? { progress: job.progress } : {}),
      ...(job.result !== undefined ? { result: job.result } : {}),
      ...(job.error !== undefined ? { error: job.error } : {}),
    };
  }

  private launch(job: ActiveVoiceJob, request: BackendTranscribeRequest): void {
    job.state = "running";
    void this.pool
      .transcribe(
        request,
        {
          ...(job.options.localOnly !== undefined ? { localOnly: job.options.localOnly } : {}),
          onProgress: (note) => {
            if (job.state === "running") {
              job.progress = note;
            }
          },
        },
        job.controller.signal,
      )
      .then((result) => {
        if (job.state === "cancelled") return;
        job.state = "succeeded";
        job.result = result;
        if (result.worker !== undefined) job.worker = result.worker;
        job.finishedAt = Date.now();
        this.notify(job);
      })
      .catch((error) => {
        if (job.state === "cancelled") return;
        job.state = "failed";
        if (error instanceof VoiceBackendError) {
          job.error = { code: error.code, message: error.message };
        } else {
          job.error = { code: "internal", message: error instanceof Error ? error.message : String(error) };
        }
        job.finishedAt = Date.now();
        this.notify(job);
      })
      .finally(() => {
        this.cleanupTempFile(job);
      });
  }

  start(params: VoiceJobStartParams): VoiceJobSnapshot {
    this.prune();
    if (params.totalBytes !== undefined && params.totalBytes > this.pool.maxAudioBytes) {
      throw new RpcFailure(
        "bad_request",
        `Audio exceeds the ${Math.round(this.pool.maxAudioBytes / (1024 * 1024))} MiB limit.`,
      );
    }

    const id = randomUUID();
    const { audioBase64, chunked, totalBytes: _totalBytes, ...rest } = params;
    const job: ActiveVoiceJob = {
      id,
      options: rest,
      controller: new AbortController(),
      waiters: new Set(),
      state: chunked ? "uploading" : "queued",
      tempFile: undefined,
      expectedSeq: 0,
      bytesWritten: 0,
    };
    this.jobs.set(id, job);

    if (chunked) {
      mkdirSync(this.jobsDir, { recursive: true, mode: 0o700 });
      const ext = extensionForAudio(params.filename, params.mimeType);
      const file = join(this.jobsDir, `${id}${ext}`);
      writeFileSync(file, Buffer.alloc(0), { mode: 0o600 });
      chmodSync(file, 0o600);
      job.tempFile = file;
      return this.snapshotOf(job);
    }

    const approxBytes = audioBase64 ? Math.floor((audioBase64.length * 3) / 4) : 0;
    if (approxBytes > this.pool.maxAudioBytes) {
      this.jobs.delete(id);
      throw new RpcFailure(
        "bad_request",
        `Audio payload exceeds the ${Math.round(this.pool.maxAudioBytes / (1024 * 1024))} MiB limit.`,
      );
    }

    this.launch(job, {
      ...(audioBase64 !== undefined ? { audioBase64 } : {}),
      ...(rest.mimeType !== undefined ? { mimeType: rest.mimeType } : {}),
      ...(rest.filename !== undefined ? { filename: rest.filename } : {}),
      ...(rest.diarize !== undefined ? { diarize: rest.diarize } : {}),
      ...(rest.numSpeakers !== undefined ? { numSpeakers: rest.numSpeakers } : {}),
      ...(rest.wordLevel !== undefined ? { wordLevel: rest.wordLevel } : {}),
      ...(rest.format !== undefined ? { format: rest.format } : {}),
      ...(rest.language !== undefined ? { language: rest.language } : {}),
      ...(rest.task !== undefined ? { task: rest.task } : {}),
      ...(rest.model !== undefined ? { model: rest.model } : {}),
    });
    return this.snapshotOf(job);
  }

  chunk(params: VoiceJobChunkParams): VoiceJobSnapshot {
    const job = this.jobs.get(params.jobId);
    if (!job) throw new RpcFailure("not_found", `Unknown voice job: ${params.jobId}`);
    if (job.state !== "uploading" || !job.tempFile) {
      throw new RpcFailure("bad_request", `Voice job ${params.jobId} is not accepting chunks (state=${job.state})`);
    }
    if (params.seq !== job.expectedSeq) {
      throw new RpcFailure("bad_request", `Expected chunk seq ${job.expectedSeq}, got ${params.seq}`);
    }

    const decoded = params.dataBase64 ? Buffer.from(params.dataBase64, "base64") : Buffer.alloc(0);
    if (job.bytesWritten + decoded.length > this.pool.maxAudioBytes) {
      this.cancel({ jobId: job.id });
      throw new RpcFailure(
        "bad_request",
        `Uploaded audio exceeds the ${Math.round(this.pool.maxAudioBytes / (1024 * 1024))} MiB limit.`,
      );
    }
    if (decoded.length > 0) {
      appendFileSync(job.tempFile, decoded);
      job.bytesWritten += decoded.length;
    }
    job.expectedSeq++;

    if (params.eof) {
      if (job.bytesWritten === 0) {
        this.cancel({ jobId: job.id });
        throw new RpcFailure("bad_request", "Uploaded audio is empty.");
      }
      const rest = job.options;
      this.launch(job, {
        filePath: job.tempFile,
        ...(rest.mimeType !== undefined ? { mimeType: rest.mimeType } : {}),
        ...(rest.filename !== undefined ? { filename: rest.filename } : {}),
        ...(rest.diarize !== undefined ? { diarize: rest.diarize } : {}),
        ...(rest.numSpeakers !== undefined ? { numSpeakers: rest.numSpeakers } : {}),
        ...(rest.wordLevel !== undefined ? { wordLevel: rest.wordLevel } : {}),
        ...(rest.format !== undefined ? { format: rest.format } : {}),
        ...(rest.language !== undefined ? { language: rest.language } : {}),
        ...(rest.task !== undefined ? { task: rest.task } : {}),
        ...(rest.model !== undefined ? { model: rest.model } : {}),
      });
    }

    return this.snapshotOf(job);
  }

  async poll(params: VoiceJobPollParams): Promise<VoiceJobSnapshot> {
    const job = this.jobs.get(params.jobId);
    if (!job) throw new RpcFailure("not_found", `Unknown voice job: ${params.jobId}`);
    const waitMs = Math.min(Math.max(0, Math.floor(params.waitMs ?? 0)), MAX_JOB_POLL_WAIT_MS);
    if (waitMs > 0 && (job.state === "uploading" || job.state === "queued" || job.state === "running")) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          job.waiters.delete(wake);
          resolve();
        }, waitMs);
        const wake = () => {
          clearTimeout(timer);
          resolve();
        };
        job.waiters.add(wake);
      });
    }
    return this.snapshotOf(job);
  }

  cancel(params: VoiceJobCancelParams): VoiceJobSnapshot {
    const job = this.jobs.get(params.jobId);
    if (!job) throw new RpcFailure("not_found", `Unknown voice job: ${params.jobId}`);
    if (job.state === "uploading" || job.state === "queued" || job.state === "running") {
      job.state = "cancelled";
      job.finishedAt = Date.now();
      job.controller.abort();
      this.cleanupTempFile(job);
      this.notify(job);
    }
    return this.snapshotOf(job);
  }

  cancelAll(): void {
    for (const job of this.jobs.values()) {
      if (job.state === "uploading" || job.state === "queued" || job.state === "running") {
        job.state = "cancelled";
        job.finishedAt = Date.now();
        job.controller.abort();
      }
      this.cleanupTempFile(job);
      this.notify(job);
    }
    this.jobs.clear();
  }
}

/**
 * Derives the user host's shared plugin directory from a workspace host's `ctx.dataDir`
 * (`<data>/workspaces/<id>/plugins/<plugin>` -> `<data>/plugins/flavor-voice-user`).
 */
function sharedUserPluginDir(workspacePluginDir: string): string {
  // workspacePluginDir = <data>/workspaces/<wsId>/plugins/<name>
  const workspacesRoot = dirname(dirname(dirname(workspacePluginDir)));
  return join(workspacesRoot, "plugins", USER_PLUGIN_NAME);
}

/** Internal options accepted by tests to override runtime platform/fetch/scripts/gpu. */
export interface VoicePluginRuntimeOptions extends VoiceOptions {
  readonly __runtime?: BackendRuntime;
}

/** Daemon-wide GPU-pooled voice dictation & peer worker service (user host only). */
export function applyVoiceUser(ctx: Context, options: VoicePluginRuntimeOptions = {}): void {
  const runtime: BackendRuntime = {
    sharedDir: ctx.dataDir,
    manageLocalServer: true,
    ...options.__runtime,
  };
  const pool = new VoicePeerPool(options, runtime);
  const jobs = new VoiceJobStore(pool, ctx.dataDir);
  const inflight = new Set<AbortController>();

  const cancelAll = async () => {
    jobs.cancelAll();
    for (const controller of inflight) controller.abort();
    inflight.clear();
    await pool.dispose();
  };

  if (options.composer !== false) {
    ctx.window.load(WINDOW_MODULE);
  }

  ctx.methods.define("voice.status", async (raw): Promise<VoiceStatus> => {
    const localOnly = typeof raw === "object" && raw !== null && (raw as { localOnly?: unknown }).localOnly === true;
    return pool.status({ localOnly });
  });

  ctx.methods.define("voice.transcribe", async (raw): Promise<TranscribeResult> => {
    const params = parseVoiceTranscribeParams(raw);
    const controller = new AbortController();
    inflight.add(controller);
    try {
      return await pool.transcribe(
        {
          audioBase64: params.audioBase64,
          ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
          ...(params.filename !== undefined ? { filename: params.filename } : {}),
          ...(params.diarize !== undefined ? { diarize: params.diarize } : {}),
          ...(params.numSpeakers !== undefined ? { numSpeakers: params.numSpeakers } : {}),
          ...(params.wordLevel !== undefined ? { wordLevel: params.wordLevel } : {}),
          ...(params.format !== undefined ? { format: params.format } : {}),
          ...(params.language !== undefined ? { language: params.language } : {}),
          ...(params.task !== undefined ? { task: params.task } : {}),
          ...(params.model !== undefined ? { model: params.model } : {}),
        },
        { ...(params.localOnly !== undefined ? { localOnly: params.localOnly } : {}) },
        controller.signal,
      );
    } catch (error) {
      throw mapFailure(error);
    } finally {
      inflight.delete(controller);
    }
  });

  ctx.methods.define("voice.job_start", async (raw): Promise<VoiceJobSnapshot> => {
    const params = parseVoiceJobStartParams(raw);
    return jobs.start(params);
  });

  ctx.methods.define("voice.job_chunk", async (raw): Promise<VoiceJobSnapshot> => {
    const params = parseVoiceJobChunkParams(raw);
    return jobs.chunk(params);
  });

  ctx.methods.define("voice.job_poll", async (raw): Promise<VoiceJobSnapshot> => {
    const params = parseVoiceJobPollParams(raw);
    return jobs.poll(params);
  });

  ctx.methods.define("voice.job_cancel", async (raw): Promise<VoiceJobSnapshot> => {
    const params = parseVoiceJobCancelParams(raw);
    return jobs.cancel(params);
  });

  ctx.on("daemon/stopping", cancelAll);
  ctx.effect(() => () => void cancelAll(), "voice whisper-gpu");
}

/** Workspace agent tool `transcribe_audio` backed by the multi-GPU peer pool (workspace hosts only). */
export function applyVoiceTool(ctx: Context, options: VoicePluginRuntimeOptions = {}): void {
  if (options.tool === false) return;
  const runtime: BackendRuntime = {
    sharedDir: sharedUserPluginDir(ctx.dataDir),
    manageLocalServer: false,
    ...options.__runtime,
  };
  const pool = new VoicePeerPool(options, runtime);
  ctx.agents.tool(transcribeAudioTool(ctx.omfp.path, pool));
  ctx.effect(() => () => void pool.dispose(), "voice transcribe_audio");
}

/** User-host voice dictation & peer worker plugin (`inject: ["auth"]`, runs daemon-wide). */
export const voiceUserPlugin = { name: USER_PLUGIN_NAME, inject: ["auth"], apply: applyVoiceUser };

/** Workspace-host `transcribe_audio` agent tool plugin (`inject: ["omfp"]`, runs per workspace). */
export const voiceToolPlugin = { name: TOOL_PLUGIN_NAME, inject: ["omfp"], apply: applyVoiceTool };

/** Combined opt-in GPU-pooled Whisper voice plugin (composer dictation UI + peer worker + `transcribe_audio` tool). */
export const voicePlugin = {
  name: "flavor-voice",
  apply(ctx: Context, options: VoicePluginRuntimeOptions = {}): void {
    ctx.plugin(voiceUserPlugin, options);
    ctx.plugin(voiceToolPlugin, options);
  },
};

export default voicePlugin;
