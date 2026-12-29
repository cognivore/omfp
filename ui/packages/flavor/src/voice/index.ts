/**
 * Opt-in local Whisper MLX voice recognition and speaker diarization (`@omfp/flavor`'s `voice` part,
 * DMN-2120..DMN-2124, AGT-556, UI-2163..UI-2165).
 *
 * Off by default. Opt in from `~/.config/omfp/init.ts` with `ctx.plugin(flavor, { voice: true })` (or a
 * {@link VoiceOptions} object) or standalone `ctx.plugin(voicePlugin, { ... })`.
 *
 * - User host (`voiceUserPlugin`, `inject: ["auth"]`): defines daemon-wide `voice.status` and `voice.transcribe`
 *   methods (`user.call`), manages the optional shared local MacBook MLX HTTP server, and loads the browser dictation
 *   window module (`window/index.tsx`: composer mic button, recording panel, `:dictate`).
 * - Workspace host (`voiceToolPlugin`, `inject: ["omfp"]`): registers the `transcribe_audio` agent tool so any agent
 *   (Pi, Claude, Codex, Antigravity) can call speech-to-text and pyannote speaker diarization.
 */

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, RpcFailure } from "@omfp/daemon/workspace";
import { type BackendRuntime, VoiceBackendError, WhisperMlxBackend } from "./backend.ts";
import { transcribeAudioTool } from "./tool.ts";
import type {
  TranscribeResult,
  VoiceFormat,
  VoiceOptions,
  VoiceStatus,
  VoiceTask,
  VoiceTranscribeParams,
} from "./types.ts";

export {
  type BackendRuntime,
  type BackendTranscribeRequest,
  findWhisperPython,
  isAppleSiliconMac,
  parseTranscribeResult,
  resolveEndpoint,
  type SharedServerRecord,
  VoiceBackendError,
  WhisperMlxBackend,
} from "./backend.ts";
export { formatToolOutput, TRANSCRIBE_TOOL_NAME, type TranscribeToolArgs, transcribeAudioTool } from "./tool.ts";
export {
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
  type VoiceTranscribeParams,
} from "./types.ts";

/** The window module: composer mic button, recording panel, and `:dictate`. */
const WINDOW_MODULE = fileURLToPath(new URL("./window/index.tsx", import.meta.url));

/** Shared folder inside `<dataDir>/plugins/flavor-voice-user` where the managed local MacBook server records its port. */
const USER_PLUGIN_NAME = "flavor-voice-user";
const TOOL_PLUGIN_NAME = "flavor-voice-tool";

function mapFailure(error: unknown): RpcFailure {
  if (error instanceof RpcFailure) return error;
  if (error instanceof VoiceBackendError) {
    if (error.code === "bad_request") return new RpcFailure("bad_request", error.message);
    if (error.code === "unauthorized") return new RpcFailure("omp_error", error.message);
    if (error.code === "unavailable") return new RpcFailure("omp_error", error.message);
    return new RpcFailure("omp_error", error.message);
  }
  return new RpcFailure("omp_error", error instanceof Error ? error.message : String(error));
}

function parseVoiceTranscribeParams(raw: unknown): VoiceTranscribeParams {
  if (typeof raw !== "object" || raw === null) {
    throw new RpcFailure("bad_request", "voice.transcribe: expected an object payload");
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.audioBase64 !== "string" || obj.audioBase64.trim() === "") {
    throw new RpcFailure("bad_request", "voice.transcribe: `audioBase64` must be a non-empty base64 string");
  }
  const params: {
    audioBase64: string;
    mimeType?: string;
    filename?: string;
    diarize?: boolean;
    numSpeakers?: number;
    wordLevel?: boolean;
    format?: VoiceFormat;
    language?: string;
    task?: VoiceTask;
    model?: string;
  } = { audioBase64: obj.audioBase64.trim() };
  if (obj.mimeType !== undefined) {
    if (typeof obj.mimeType !== "string")
      throw new RpcFailure("bad_request", "voice.transcribe: `mimeType` must be a string");
    params.mimeType = obj.mimeType;
  }
  if (obj.filename !== undefined) {
    if (typeof obj.filename !== "string")
      throw new RpcFailure("bad_request", "voice.transcribe: `filename` must be a string");
    params.filename = obj.filename;
  }
  if (obj.diarize !== undefined) {
    if (typeof obj.diarize !== "boolean")
      throw new RpcFailure("bad_request", "voice.transcribe: `diarize` must be a boolean");
    params.diarize = obj.diarize;
  }
  if (obj.numSpeakers !== undefined) {
    if (
      typeof obj.numSpeakers !== "number" ||
      !Number.isInteger(obj.numSpeakers) ||
      obj.numSpeakers < 1 ||
      obj.numSpeakers > 32
    ) {
      throw new RpcFailure("bad_request", "voice.transcribe: `numSpeakers` must be an integer between 1 and 32");
    }
    params.numSpeakers = obj.numSpeakers;
  }
  if (obj.wordLevel !== undefined) {
    if (typeof obj.wordLevel !== "boolean")
      throw new RpcFailure("bad_request", "voice.transcribe: `wordLevel` must be a boolean");
    params.wordLevel = obj.wordLevel;
  }
  if (obj.format !== undefined) {
    if (obj.format !== "text" && obj.format !== "timestamped" && obj.format !== "json") {
      throw new RpcFailure("bad_request", "voice.transcribe: `format` must be 'text', 'timestamped', or 'json'");
    }
    params.format = obj.format;
  }
  if (obj.language !== undefined) {
    if (typeof obj.language !== "string")
      throw new RpcFailure("bad_request", "voice.transcribe: `language` must be a string");
    params.language = obj.language;
  }
  if (obj.task !== undefined) {
    if (obj.task !== "transcribe" && obj.task !== "translate") {
      throw new RpcFailure("bad_request", "voice.transcribe: `task` must be 'transcribe' or 'translate'");
    }
    params.task = obj.task;
  }
  if (obj.model !== undefined) {
    if (typeof obj.model !== "string" || obj.model.trim() === "") {
      throw new RpcFailure("bad_request", "voice.transcribe: `model` must be a non-empty string");
    }
    params.model = obj.model.trim();
  }
  return params;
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

/** Internal options accepted by tests to override runtime platform/fetch/scripts. */
export interface VoicePluginRuntimeOptions extends VoiceOptions {
  readonly __runtime?: BackendRuntime;
}

/** Daemon-wide voice dictation service + composer mic UI (user host only). */
export function applyVoiceUser(ctx: Context, options: VoicePluginRuntimeOptions = {}): void {
  const runtime: BackendRuntime = {
    sharedDir: ctx.dataDir,
    manageLocalServer: true,
    ...options.__runtime,
  };
  const backend = new WhisperMlxBackend(options, runtime);
  const inflight = new Set<AbortController>();

  const cancelAll = async () => {
    for (const controller of inflight) controller.abort();
    inflight.clear();
    await backend.dispose();
  };

  if (options.composer !== false) {
    ctx.window.load(WINDOW_MODULE);
  }

  ctx.methods.define("voice.status", async (): Promise<VoiceStatus> => {
    return backend.status();
  });

  ctx.methods.define("voice.transcribe", async (raw): Promise<TranscribeResult> => {
    const params = parseVoiceTranscribeParams(raw);
    const controller = new AbortController();
    inflight.add(controller);
    try {
      return await backend.transcribe(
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
        controller.signal,
      );
    } catch (error) {
      throw mapFailure(error);
    } finally {
      inflight.delete(controller);
    }
  });

  ctx.on("daemon/stopping", cancelAll);
  ctx.effect(() => () => void cancelAll(), "voice whisper-mlx");
}

/** Workspace agent tool `transcribe_audio` (workspace hosts only). */
export function applyVoiceTool(ctx: Context, options: VoicePluginRuntimeOptions = {}): void {
  if (options.tool === false) return;
  const runtime: BackendRuntime = {
    sharedDir: sharedUserPluginDir(ctx.dataDir),
    manageLocalServer: false,
    ...options.__runtime,
  };
  const backend = new WhisperMlxBackend(options, runtime);
  ctx.agents.tool(transcribeAudioTool(ctx.omfp.path, backend));
  ctx.effect(() => () => void backend.dispose(), "voice transcribe_audio");
}

/** User-host voice dictation plugin (`inject: ["auth"]`, runs daemon-wide). */
export const voiceUserPlugin = { name: USER_PLUGIN_NAME, inject: ["auth"], apply: applyVoiceUser };

/** Workspace-host `transcribe_audio` agent tool plugin (`inject: ["omfp"]`, runs per workspace). */
export const voiceToolPlugin = { name: TOOL_PLUGIN_NAME, inject: ["omfp"], apply: applyVoiceTool };

/** Combined opt-in Whisper MLX voice plugin (registers both the composer dictation UI and the `transcribe_audio` tool). */
export const voicePlugin = {
  name: "flavor-voice",
  apply(ctx: Context, options: VoicePluginRuntimeOptions = {}): void {
    ctx.plugin(voiceUserPlugin, options);
    ctx.plugin(voiceToolPlugin, options);
  },
};

export default voicePlugin;
