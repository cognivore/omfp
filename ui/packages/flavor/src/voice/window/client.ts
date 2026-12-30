/**
 * Window-side dictation controller (UI-2170..UI-2172): coordinates microphone recording, streams captured audio via
 * async chunked `voice.job_*` RPCs (`user.call`, keeping every call well under the 10-second user-host deadline),
 * and inserts the resulting Whisper transcript into the target composer's draft (`draftKey(threadId)` or
 * `DRAFT_MESSAGE`).
 */

import {
  callUser,
  DRAFT_MESSAGE,
  daemonMessage,
  draftKey,
  errorMessage,
  FOCUS_COMPOSER,
  type OmfpHost,
  reportError,
} from "omfp/sdk";
import type { TranscribeResult, VoiceJobSnapshot } from "../types.ts";
import type { VoiceMedia, VoiceRecording } from "./media.ts";
import { text } from "./strings.ts";
import { appendTranscript, IDLE_VOICE, type VoiceState, type VoiceSupport, type VoiceTarget } from "./vm.ts";

/** Base64 character threshold (~1.5 MiB raw bytes, aligned to multiples of 4) above which audio is chunked. */
const BASE64_CHUNK_CHARS = 2 * 1024 * 1024;
const JOB_POLL_WAIT_MS = 3_000;

function isMethodNotFound(error: unknown): boolean {
  const msg = daemonMessage(error) ?? errorMessage(error);
  return /method not found|unknown method|not_found/i.test(msg);
}

/** Manages one dictation session at a time inside an OMFP window. */
export class VoiceClient {
  readonly #host: OmfpHost;
  readonly #media: VoiceMedia;
  #state: VoiceState = IDLE_VOICE;
  #recording: VoiceRecording | undefined;
  #activeJobId: string | undefined;
  #generation = 0;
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
    if (this.#state.kind === "transcribing") {
      return;
    }
    await this.start(target);
  }

  /** Starts capturing microphone audio for `target`. */
  async start(target: VoiceTarget): Promise<void> {
    const support = this.#media.support();
    if (support !== "ready") {
      const message = text[support];
      if (target === "draft") reportError(this.#host, message);
      this.#set({ kind: "error", target, message });
      return;
    }

    if (this.#recording !== undefined) {
      this.#recording.cancel();
      this.#recording = undefined;
    }

    const gen = ++this.#generation;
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
      const message = text.microphone(errorMessage(error));
      if (target === "draft") reportError(this.#host, message);
      this.#set({ kind: "error", target, message });
    }
  }

  /** Stops the active recording, sends it to the pooled GPU Whisper backend, and appends text to the draft. */
  async stopAndTranscribe(): Promise<void> {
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

      this.#insertIntoDraft(target, spoken);
      this.#set(IDLE_VOICE);
    } catch (error) {
      if (this.#generation !== gen) return;
      const reason = daemonMessage(error) ?? errorMessage(error);
      const message = text.transcribeFailed(reason);
      if (target === "draft") reportError(this.#host, message);
      this.#set({ kind: "error", target, message });
    } finally {
      if (this.#generation === gen) {
        this.#activeJobId = undefined;
      }
    }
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
      } else {
        snapshot = (await callUser(this.#host, "voice.job_start", {
          chunked: true,
          mimeType,
          format: "text",
        })) as VoiceJobSnapshot;
        this.#activeJobId = snapshot.jobId;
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
      if (isMethodNotFound(error)) {
        // Rolling-upgrade fallback for daemons exposing only legacy `voice.transcribe`.
        return (await callUser(this.#host, "voice.transcribe", {
          audioBase64,
          mimeType,
          format: "text",
        })) as TranscribeResult;
      }
      throw error;
    }

    this.#activeJobId = snapshot.jobId;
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

  /** Cancels any active recording or pending transcription and returns to idle. */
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
    this.#set(IDLE_VOICE);
  }

  /** Dismisses an error panel. */
  dismiss(): void {
    if (this.#state.kind === "error") {
      this.#set(IDLE_VOICE);
    }
  }

  /** Releases active microphone resources on module unload. */
  dispose(): void {
    this.cancel();
    this.#listeners.clear();
  }

  #insertIntoDraft(target: VoiceTarget, spoken: string): void {
    const key = target === "draft" ? DRAFT_MESSAGE : draftKey(target);
    const current = this.#host.window.get(key);
    this.#host.window.set(key, {
      ...current,
      text: appendTranscript(current.text, spoken),
    });
    if (target !== "draft") {
      this.#host.window.set(FOCUS_COMPOSER, target);
    }
  }

  #set(next: VoiceState): void {
    this.#state = next;
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
