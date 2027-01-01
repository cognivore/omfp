/**
 * Window-side dictation controller (UI-2170, UI-2172, UI-2175, UI-2193): coordinates microphone recording, streams
 * captured audio via async chunked `voice.job_*` RPCs (`user.call`, keeping every call well under the 10-second
 * user-host deadline), and inserts the resulting Whisper transcript at the caret of the target composer (and sends it
 * immediately when requested), whose draft is `draftKey(threadId)` or `DRAFT_MESSAGE`.
 */

import {
  callUser,
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_THREAD,
  type Draft,
  daemonMessage,
  draftKey,
  errorMessage,
  focusComposer,
  insertAtCaret,
  type OmfpHost,
  type WindowKey,
} from "omfp/sdk";
import type { TranscribeResult, VoiceJobSnapshot } from "../types.ts";
import type { VoiceMedia, VoiceRecording } from "./media.ts";
import { text } from "./strings.ts";
import { IDLE_VOICE, type VoiceState, type VoiceSupport, type VoiceTarget } from "./vm.ts";

/** Base64 character threshold (~1.5 MiB raw bytes, aligned to multiples of 4) above which audio is chunked. */
const BASE64_CHUNK_CHARS = 2 * 1024 * 1024;
const JOB_POLL_WAIT_MS = 3_000;

function isMethodNotFound(error: unknown): boolean {
  const msg = daemonMessage(error) ?? errorMessage(error);
  return /method not found|unknown method|not_found/i.test(msg);
}

/** The draft that gets the words spoken for `target`. */
function slotOf(target: VoiceTarget): WindowKey<Draft> {
  return target === "draft" ? DRAFT_MESSAGE : draftKey(target);
}

/** Manages one dictation session at a time inside an OMFP window. */
export class VoiceClient {
  readonly #host: OmfpHost;
  readonly #media: VoiceMedia;
  #state: VoiceState = IDLE_VOICE;
  #recording: VoiceRecording | undefined;
  #activeJobId: string | undefined;
  #generation = 0;
  #unwatchDraft: (() => void) | undefined;
  readonly #listeners = new Set<() => void>();

  constructor(host: OmfpHost, media: VoiceMedia) {
    this.#host = host;
    this.#media = media;
  }

  readonly getSnapshot = (): VoiceState => this.#state;

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  support(): VoiceSupport {
    return this.#media.support();
  }

  now(): number {
    return this.#media.now();
  }

  /** Starts recording for `target` (or stops and transcribes if already recording for `target`). */
  async toggle(target: VoiceTarget): Promise<void> {
    if (this.#state.kind === "recording" && this.#state.target === target) {
      await this.stopAndTranscribe();
      return;
    }
    await this.start(target);
  }

  /** Starts capturing microphone audio for `target`. */
  async start(target: VoiceTarget): Promise<void> {
    if (this.#state.kind !== "idle" && this.#state.kind !== "error") return;
    const { window } = this.#host;
    if (target === "draft" && (!window.get(DRAFT_THREAD) || window.get(DRAFT_CREATING))) return;
    const support = this.#media.support();
    if (support !== "ready") {
      this.#set({ kind: "error", target, message: text[support] });
      return;
    }

    const gen = ++this.#generation;
    if (target === "draft") {
      // The slot is reused. A discarded draft must never send into its replacement.
      this.#unwatchDraft = window.subscribe(DRAFT_THREAD, () => {
        if (!window.get(DRAFT_THREAD)) this.cancel();
      });
    }
    this.#set({ kind: "starting", target });
    if (gen !== this.#generation) return;
    try {
      const recording = await this.#media.start((level) => {
        if (this.#generation !== gen || this.#state.kind !== "recording") return;
        this.#set({ ...this.#state, level });
      });
      if (this.#generation !== gen) {
        recording.cancel();
        return;
      }
      this.#recording = recording;
      this.#set({ kind: "recording", target, startedAt: this.#media.now(), level: 0 });
    } catch (error) {
      if (this.#generation !== gen) return;
      this.#set({ kind: "error", target, message: text.microphone(errorMessage(error)) });
    }
  }

  /** Stops the active recording, sends it to the pooled GPU Whisper backend, inserts its text at the caret, and sends
   * immediately when `options.send` is true. */
  async stopAndTranscribe(options?: { readonly send?: boolean }): Promise<void> {
    if (this.#state.kind !== "recording" || this.#recording === undefined) return;
    const { target } = this.#state;
    const recording = this.#recording;
    this.#recording = undefined;
    const gen = ++this.#generation;

    this.#set({ kind: "transcribing", target });
    try {
      const clip = await recording.stop();
      if (this.#generation !== gen) return;
      if (!clip.audioBase64) {
        this.#set({ kind: "error", target, message: text.emptySpeech });
        return;
      }
      const result = await this.#transcribeClip(clip.audioBase64, clip.mimeType, gen);
      if (this.#generation !== gen) return;

      const spoken = (result.text || result.formatted || "").trim();
      if (spoken === "") {
        this.#set({ kind: "error", target, message: text.emptySpeech });
        return;
      }

      insertAtCaret(this.#host, slotOf(target), spoken, options?.send === true ? { send: true } : undefined);
      this.#set(IDLE_VOICE);
    } catch (error) {
      if (this.#generation !== gen) return;
      const reason = daemonMessage(error) ?? errorMessage(error);
      this.#set({ kind: "error", target, message: text.transcribeFailed(reason) });
    } finally {
      if (this.#generation === gen) {
        this.#activeJobId = undefined;
      }
    }
  }

  /** Stops the active recording, transcribes it, puts it into the composer, and sends it straight away. */
  async stopAndSend(): Promise<void> {
    await this.stopAndTranscribe({ send: true });
  }

  // Cancellation can beat job_start's reply. Cancel that job without taking ownership away from a newer recording.
  #claimJob(jobId: string, gen: number): void {
    if (this.#generation !== gen) {
      void callUser(this.#host, "voice.job_cancel", { jobId }).catch(() => {});
      throw new Error("cancelled");
    }
    this.#activeJobId = jobId;
  }

  async #transcribeClip(audioBase64: string, mimeType: string, gen: number): Promise<TranscribeResult> {
    let snapshot: VoiceJobSnapshot;
    try {
      if (audioBase64.length <= BASE64_CHUNK_CHARS) {
        snapshot = (await callUser(this.#host, "voice.job_start", {
          audioBase64,
          mimeType,
          format: "text",
        })) as VoiceJobSnapshot;
        this.#claimJob(snapshot.jobId, gen);
      } else {
        snapshot = (await callUser(this.#host, "voice.job_start", {
          chunked: true,
          mimeType,
          format: "text",
        })) as VoiceJobSnapshot;
        this.#claimJob(snapshot.jobId, gen);
        let seq = 0;
        for (let offset = 0; offset < audioBase64.length; offset += BASE64_CHUNK_CHARS) {
          if (this.#generation !== gen) {
            throw new Error("cancelled");
          }
          const end = Math.min(audioBase64.length, offset + BASE64_CHUNK_CHARS);
          snapshot = (await callUser(this.#host, "voice.job_chunk", {
            jobId: snapshot.jobId,
            seq,
            dataBase64: audioBase64.slice(offset, end),
            eof: end >= audioBase64.length,
          })) as VoiceJobSnapshot;
          seq++;
        }
      }
    } catch (error) {
      if (this.#generation === gen && isMethodNotFound(error)) {
        // Rolling-upgrade fallback for daemons exposing only legacy `voice.transcribe`.
        return (await callUser(this.#host, "voice.transcribe", {
          audioBase64,
          mimeType,
          format: "text",
        })) as TranscribeResult;
      }
      throw error;
    }

    while (snapshot.state === "uploading" || snapshot.state === "queued" || snapshot.state === "running") {
      if (this.#generation !== gen) {
        throw new Error("cancelled");
      }
      snapshot = (await callUser(this.#host, "voice.job_poll", {
        jobId: snapshot.jobId,
        waitMs: JOB_POLL_WAIT_MS,
      })) as VoiceJobSnapshot;
    }

    if (snapshot.state === "failed") {
      throw new Error(snapshot.error?.message ?? "transcription failed");
    }
    if (snapshot.state === "cancelled" || !snapshot.result) {
      throw new Error("transcription cancelled");
    }
    return snapshot.result;
  }

  /** Ends the dictation without a transcript, whether it records, transcribes or failed: the composer has the focus. */
  cancel(): void {
    this.#generation++;
    if (this.#recording !== undefined) {
      this.#recording.cancel();
      this.#recording = undefined;
    }
    const jobId = this.#activeJobId;
    this.#activeJobId = undefined;
    if (jobId !== undefined) {
      void callUser(this.#host, "voice.job_cancel", { jobId }).catch(() => {});
    }
    if (this.#state.kind !== "idle") {
      focusComposer(this.#host, slotOf(this.#state.target));
    }
    this.#set(IDLE_VOICE);
  }

  /** Releases active microphone resources on module unload. */
  dispose(): void {
    this.cancel();
    this.#listeners.clear();
  }

  #set(next: VoiceState): void {
    if (next.kind === "idle" || next.kind === "error") {
      this.#unwatchDraft?.();
      this.#unwatchDraft = undefined;
    }
    this.#state = next;
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
