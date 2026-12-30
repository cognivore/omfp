/**
 * OMFP workspace agent tool `transcribe_audio` (AGT-559, AGT-560): lets any agent (Pi, Claude, Codex, Antigravity)
 * transcribe speech and attribute it to speakers across the opt-in GPU pool (Apple Silicon MLX MacBook and peered
 * CUDA/ROCm GPU hosts). Without a `diarize` argument the tool diarizes whenever the pool can.
 */

import { basename, isAbsolute, resolve } from "node:path";
import type { AgentToolDefinition, ToolResult, ToolRunCall } from "@omfp/daemon/workspace";
import type { BackendTranscribeRequest, WhisperMlxBackend } from "./backend.ts";
import type { VoicePeerPool } from "./pool.ts";
import {
  DEFAULT_DIARIZATION_MODEL,
  DEFAULT_WHISPER_MODEL,
  FALLBACK_DIARIZATION_MODEL,
  NEMOTRON_MAX_SPEAKERS,
  type TranscribeResult,
  type VoiceFormat,
  type VoiceTask,
} from "./types.ts";

/** Name of the agent tool registered in workspaces when the user opts into Whisper voice. */
export const TRANSCRIBE_TOOL_NAME = "transcribe_audio";

/** Arguments accepted by {@link transcribeAudioTool}. */
export interface TranscribeToolArgs {
  path: string;
  diarize?: boolean;
  numSpeakers?: number;
  wordLevel?: boolean;
  format?: VoiceFormat;
  language?: string;
  task?: VoiceTask;
  model?: string;
}

/** Minimal executor interface satisfied by both {@link VoicePeerPool} and {@link WhisperMlxBackend}. */
export interface VoiceTranscribeExecutor {
  readonly model: string;
  transcribe(
    request: BackendTranscribeRequest,
    options?: { readonly onProgress?: (note: string) => void } | AbortSignal,
    signal?: AbortSignal,
  ): Promise<TranscribeResult>;
}

const PARAMETERS = {
  type: "object",
  properties: {
    path: {
      type: "string",
      minLength: 1,
      description: "Path to the audio or video file (workspace-relative or absolute).",
    },
    diarize: {
      type: "boolean",
      description:
        "Whether to attribute the transcript to speakers. Omit it to diarize whenever a GPU worker is ready to (the default). true requires diarization and fails when no worker can do it. false skips it, e.g. for a short single-voice dictation.",
    },
    numSpeakers: {
      type: "integer",
      minimum: 1,
      maximum: 32,
      description: `Speaker count when known (detected when omitted): at most this many speakers up to ${NEMOTRON_MAX_SPEAKERS}, exactly this many above ${NEMOTRON_MAX_SPEAKERS} (pyannote then diarizes).`,
    },
    wordLevel: {
      type: "boolean",
      description:
        "Match speakers to words instead of whole Whisper segments. On by default when diarizing: it attributes quick exchanges far better for about a third more transcription time. Set false to keep whole segments.",
    },
    format: {
      type: "string",
      enum: ["text", "timestamped", "json"],
      description: "Output format: plain 'text' (default), 'timestamped', or structured 'json'.",
    },
    language: {
      type: "string",
      minLength: 2,
      maxLength: 16,
      description: "Optional ISO-639 language code hint (e.g. 'en', 'it', 'ja'); auto-detected when omitted.",
    },
    task: {
      type: "string",
      enum: ["transcribe", "translate"],
      description: "Whisper task: 'transcribe' (default) or 'translate' to English.",
    },
    model: {
      type: "string",
      minLength: 1,
      description: `Optional Whisper model override (default: ${DEFAULT_WHISPER_MODEL}; mapped to large-v3 on CUDA/ROCm peers).`,
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const;

/** Told to the agent when the tool left speakers out on its own, so the plain transcript is not mistaken for one voice. */
const SPEAKERS_NOT_ATTRIBUTED =
  "Speakers were not attributed: no reachable GPU worker is ready to diarize. Install a Nemotron 3 Diarization " +
  "runtime (mlx-audio on Apple Silicon, transformers on CUDA/ROCm) on a GPU worker, or pass diarize: true to get " +
  "the workers' own errors.";

/** What one call does about speakers. */
export type SpeakerPlan = { readonly diarize: true } | { readonly diarize: false; readonly note?: string };

/**
 * Speakers are attributed when the caller asks, left out when the caller declines, and otherwise attributed
 * unless the pool is known to have no worker ready to diarize.
 */
export function planSpeakers(requested: boolean | undefined, diarizationReady: boolean | undefined): SpeakerPlan {
  if (requested === true) return { diarize: true };
  if (requested === false) return { diarize: false };
  if (diarizationReady === false) return { diarize: false, note: SPEAKERS_NOT_ATTRIBUTED };
  return { diarize: true };
}

/** Formats the final text block returned to the calling agent; `note` says why speakers were left out. */
export function formatToolOutput(result: TranscribeResult, note?: string): string {
  if (result.format === "json") {
    if (result.worker !== undefined || note !== undefined) {
      try {
        const parsed = JSON.parse(result.formatted) as Record<string, unknown>;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return JSON.stringify(
            {
              ...parsed,
              ...(result.worker !== undefined && parsed.worker === undefined ? { worker: result.worker } : {}),
              ...(note !== undefined ? { speakersNote: note } : {}),
            },
            null,
            2,
          );
        }
      } catch {
        // Keep original formatted payload if not a JSON object.
      }
    }
    return result.formatted;
  }
  const body = result.formatted.trim() || result.text.trim();
  if (!body) {
    return "(No speech detected in audio.)";
  }
  const footer: string[] = [];
  const speakers = result.speakers ? Object.entries(result.speakers) : [];
  if (result.diarized && speakers.length > 0) {
    const legend = speakers.map(([id, name]) => `${id} -> ${name}`).join(", ");
    footer.push(`Speakers (${speakers.length}): ${legend}`);
  }
  if (result.diarizationFallback !== undefined) {
    const used = result.diarizationModel ?? FALLBACK_DIARIZATION_MODEL;
    footer.push(`Diarization: ${used} — ${result.diarizationFallback.message}`);
  }
  if (note !== undefined) {
    footer.push(note);
  }
  if (result.worker !== undefined) {
    const gpu = result.worker.gpuName ? ` — ${result.worker.gpuName}` : "";
    footer.push(`Worker: ${result.worker.name} (${result.worker.backend}${gpu})`);
  }
  if (footer.length > 0) {
    return `${body}\n\n---\n${footer.join("\n")}`;
  }
  return body;
}

function isPeerPool(executor: VoicePeerPool | WhisperMlxBackend): executor is VoicePeerPool {
  return "configuredPeers" in executor;
}

/** Declares the `transcribe_audio` OMFP tool backed by `executor` (`VoicePeerPool` or `WhisperMlxBackend`). */
export function transcribeAudioTool(
  workspacePath: string,
  executor: VoicePeerPool | WhisperMlxBackend,
): AgentToolDefinition {
  return {
    name: TRANSCRIBE_TOOL_NAME,
    label: "Whisper GPU",
    description:
      `Transcribes an audio or video file using the pooled Whisper large-v3 GPU fleet (${DEFAULT_WHISPER_MODEL} ` +
      `on Apple Silicon MLX, large-v3 on CUDA/ROCm peers) and attributes it to speakers with ` +
      `${DEFAULT_DIARIZATION_MODEL} (up to ${NEMOTRON_MAX_SPEAKERS} speakers; ${FALLBACK_DIARIZATION_MODEL} when ` +
      `numSpeakers is higher). Speakers are diarized unless diarize is false; a recording with one voice comes ` +
      `back as a plain transcript. Supports any format ffmpeg decodes (wav, mp3, m4a, ogg, webm, flac, mp4, mov, …).`,
    readOnly: true,
    parameters: PARAMETERS,
    async run(rawArgs: unknown, { signal, update }: ToolRunCall): Promise<ToolResult> {
      const args = (typeof rawArgs === "object" && rawArgs !== null ? rawArgs : {}) as Partial<TranscribeToolArgs>;
      if (typeof args.path !== "string" || args.path.trim() === "") {
        throw new Error("`path` must be a non-empty path to an audio or video file.");
      }
      const rawPath = args.path.trim();
      const resolvedPath = isAbsolute(rawPath) ? rawPath : resolve(workspacePath, rawPath);
      const name = basename(resolvedPath);
      const requested = typeof args.diarize === "boolean" ? args.diarize : undefined;
      // Only an unstated preference needs the pool's view of who can diarize.
      const readiness =
        requested !== undefined
          ? undefined
          : (await (isPeerPool(executor) ? executor.status({}, signal) : executor.status(signal))).diarizationReady;
      const plan = planSpeakers(requested, readiness);
      const diarize = plan.diarize;
      const modelOverride = typeof args.model === "string" && args.model.trim() !== "" ? args.model.trim() : undefined;
      update({
        content: [
          {
            type: "text",
            text: diarize
              ? `Transcribing and diarizing ${name} (${modelOverride ?? executor.model})…`
              : `Transcribing ${name} (${modelOverride ?? executor.model})…`,
          },
        ],
      });

      const request: BackendTranscribeRequest = {
        filePath: resolvedPath,
        diarize,
        // In a conversation a Whisper segment often holds several voices; word timestamps tell them apart.
        wordLevel: typeof args.wordLevel === "boolean" ? args.wordLevel : diarize,
        format: args.format ?? "text",
        task: args.task ?? "transcribe",
        ...(args.numSpeakers !== undefined ? { numSpeakers: args.numSpeakers } : {}),
        ...(args.language !== undefined ? { language: args.language } : {}),
        ...(modelOverride !== undefined ? { model: modelOverride } : {}),
      };

      const result = isPeerPool(executor)
        ? await executor.transcribe(
            request,
            {
              onProgress: (note) => {
                update({ content: [{ type: "text", text: `${name}: ${note}` }] });
              },
            },
            signal,
          )
        : await executor.transcribe(request, signal);

      return {
        content: [{ type: "text", text: formatToolOutput(result, plan.diarize ? undefined : plan.note) }],
        details: result,
      };
    },
  };
}
