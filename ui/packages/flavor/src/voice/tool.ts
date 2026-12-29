/**
 * OMFP workspace agent tool `transcribe_audio` (AGT-556): lets any agent (Pi, Claude, Codex, Antigravity)
 * transcribe speech and optionally run pyannote speaker diarization via the opt-in MacBook Whisper MLX backend.
 */

import { basename, isAbsolute, resolve } from "node:path";
import type { AgentToolDefinition, ToolResult, ToolRunCall } from "@omfp/daemon/workspace";
import type { WhisperMlxBackend } from "./backend.ts";
import {
  DEFAULT_DIARIZATION_MODEL,
  DEFAULT_WHISPER_MODEL,
  type TranscribeResult,
  type VoiceFormat,
  type VoiceTask,
} from "./types.ts";

/** Name of the agent tool registered in workspaces when the user opts into Whisper MLX voice. */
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
        "When true, run pyannote speaker diarization in parallel with Whisper MLX and attribute each turn to a speaker (default: false). Requires a HuggingFace token on the MacBook via rageveil or HF_TOKEN.",
    },
    numSpeakers: {
      type: "integer",
      minimum: 1,
      maximum: 32,
      description: "Exact speaker count when diarize is true (auto-detected when omitted).",
    },
    wordLevel: {
      type: "boolean",
      description: "Use word-level timestamps for finer speaker boundary alignment when diarize is true (slower).",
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
      description: `Optional MLX Whisper model override (default: ${DEFAULT_WHISPER_MODEL}).`,
    },
  },
  required: ["path"],
  additionalProperties: false,
} as const;

/** Formats the final text block returned to the calling agent. */
export function formatToolOutput(result: TranscribeResult): string {
  if (result.format === "json") {
    return result.formatted;
  }
  const body = result.formatted.trim() || result.text.trim();
  if (!body) {
    return "(No speech detected in audio.)";
  }
  const speakers = result.speakers ? Object.entries(result.speakers) : [];
  if (result.diarized && speakers.length > 0) {
    const legend = speakers.map(([id, name]) => `${id} -> ${name}`).join(", ");
    return `${body}\n\n---\nSpeakers (${speakers.length}): ${legend}`;
  }
  return body;
}

/** Declares the `transcribe_audio` OMFP tool backed by `backend`. */
export function transcribeAudioTool(workspacePath: string, backend: WhisperMlxBackend): AgentToolDefinition {
  return {
    name: TRANSCRIBE_TOOL_NAME,
    label: "Whisper MLX",
    description:
      `Transcribes an audio or video file using the local MacBook Whisper MLX model (${DEFAULT_WHISPER_MODEL}) ` +
      `with optional parallel pyannote speaker diarization (${DEFAULT_DIARIZATION_MODEL}). ` +
      "Supports any format ffmpeg decodes (wav, mp3, m4a, ogg, webm, flac, mp4, mov, …).",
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
      const diarize = args.diarize === true;
      const modelOverride = typeof args.model === "string" && args.model.trim() !== "" ? args.model.trim() : undefined;
      update({
        content: [
          {
            type: "text",
            text: diarize
              ? `Transcribing and diarizing ${name} on MacBook MLX (${modelOverride ?? backend.model})…`
              : `Transcribing ${name} on MacBook MLX (${modelOverride ?? backend.model})…`,
          },
        ],
      });

      const result = await backend.transcribe(
        {
          filePath: resolvedPath,
          diarize,
          wordLevel: args.wordLevel === true,
          format: args.format ?? "text",
          task: args.task ?? "transcribe",
          ...(args.numSpeakers !== undefined ? { numSpeakers: args.numSpeakers } : {}),
          ...(args.language !== undefined ? { language: args.language } : {}),
          ...(modelOverride !== undefined ? { model: modelOverride } : {}),
        },
        signal,
      );

      return {
        content: [{ type: "text", text: formatToolOutput(result) }],
        details: result,
      };
    },
  };
}
