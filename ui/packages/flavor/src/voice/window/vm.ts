/** Pure view-model helpers for Whisper MLX browser dictation (UI-2170, UI-2172, UI-2193). */

/** Whether this browser window can record audio from the microphone. */
export type VoiceSupport = "ready" | "insecure" | "unsupported";

/** Determines browser microphone recording capability. */
export function voiceSupport(capabilities: { readonly secure: boolean; readonly recorder: boolean }): VoiceSupport {
  if (!capabilities.secure) return "insecure";
  return capabilities.recorder ? "ready" : "unsupported";
}

/** Where dictated text will be inserted: a specific thread's draft or the new-thread draft composer. */
export type VoiceTarget = string | "draft";

/** Local dictation state machine for this window. */
export type VoiceState =
  | { readonly kind: "idle" }
  | { readonly kind: "starting"; readonly target: VoiceTarget }
  | { readonly kind: "recording"; readonly target: VoiceTarget; readonly startedAt: number; readonly level: number }
  | { readonly kind: "transcribing"; readonly target: VoiceTarget }
  | { readonly kind: "error"; readonly target: VoiceTarget; readonly message: string };

export const IDLE_VOICE: VoiceState = { kind: "idle" };

/** State of the composer mic button for a given target. */
export type VoiceMicView =
  | { readonly kind: "start" }
  | { readonly kind: "stop" }
  | { readonly kind: "busy" }
  | { readonly kind: "unavailable"; readonly reason: Exclude<VoiceSupport, "ready"> };

/** Computes the mic button view for `target`. */
export function voiceMicView(target: VoiceTarget, state: VoiceState, support: VoiceSupport): VoiceMicView {
  if (state.kind === "recording" && state.target === target) {
    return { kind: "stop" };
  }
  if (state.kind === "starting" || state.kind === "transcribing" || state.kind === "recording") {
    return { kind: "busy" };
  }
  if (support !== "ready") {
    return { kind: "unavailable", reason: support };
  }
  return { kind: "start" };
}

/** Formats elapsed recording milliseconds as `M:SS`. */
export function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}
