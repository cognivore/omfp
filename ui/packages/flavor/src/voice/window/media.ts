/**
 * Browser microphone capture adapter for Whisper MLX dictation (UI-2163, UI-2165): captures audio with
 * `getUserMedia` + `MediaRecorder`, computes live RMS level through Web Audio, holds a screen wake lock while
 * recording, and resolves to base64 audio bytes + MIME type on stop.
 */

import { errorMessage } from "omfp/sdk";
import { type VoiceSupport, voiceSupport } from "./vm.ts";
import { holdBrowserScreenAwake } from "./wake-lock.ts";

/** Encoded audio clip returned when a recording stops. */
export interface RecordedAudio {
  readonly audioBase64: string;
  readonly mimeType: string;
}

/** One active microphone recording session. */
export interface VoiceRecording {
  /** Stops recording and resolves to the captured audio clip. */
  stop(): Promise<RecordedAudio>;
  /** Discards the recording immediately and releases the microphone. */
  cancel(): void;
}

/** Injectable browser media adapter; tests provide a lightweight fake. */
export interface VoiceMedia {
  support(): VoiceSupport;
  start(onLevel: (level: number) => void): Promise<VoiceRecording>;
  now(): number;
}

/** Preferred MIME types ordered for broad Chromium/Safari/WKWebView compatibility. */
const PREFERRED_MIMES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return undefined;
  }
  return PREFERRED_MIMES.find((mime) => MediaRecorder.isTypeSupported(mime));
}

async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Browser {@link VoiceMedia} backed by `getUserMedia` and `MediaRecorder`. */
export function browserVoiceMedia(): VoiceMedia {
  return {
    support: () =>
      voiceSupport({
        secure: window.isSecureContext,
        recorder: typeof MediaRecorder === "function" && navigator.mediaDevices?.getUserMedia !== undefined,
      }),
    now: () => Date.now(),
    start: startBrowserRecording,
  };
}

async function startBrowserRecording(onLevel: (level: number) => void): Promise<VoiceRecording> {
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
  } catch (error) {
    throw new Error(errorMessage(error));
  }

  const awake = holdBrowserScreenAwake();
  const mimeType = pickMimeType();
  const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
  const chunks: Blob[] = [];
  let closed = false;
  let audioContext: AudioContext | undefined;
  let meterTimer: ReturnType<typeof setInterval> | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    awake();
    if (meterTimer !== undefined) {
      clearInterval(meterTimer);
      meterTimer = undefined;
    }
    if (audioContext !== undefined) {
      void audioContext.close().catch(() => undefined);
      audioContext = undefined;
    }
    for (const track of stream.getTracks()) {
      track.stop();
    }
  };

  try {
    if (typeof AudioContext === "function") {
      audioContext = new AudioContext();
      const source = audioContext.createMediaStreamSource(stream);
      const analyser = audioContext.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      meterTimer = setInterval(() => {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const s of samples) sum += s * s;
        const rms = Math.sqrt(sum / samples.length);
        onLevel(Math.min(1, rms * 4));
      }, 100);
    }
  } catch {
    // Metering is decorative; keep recording if Web Audio cannot start.
  }

  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size > 0) chunks.push(event.data);
  });

  recorder.start(250);

  return {
    stop: () =>
      new Promise<RecordedAudio>((resolve, reject) => {
        const finish = async () => {
          cleanup();
          try {
            const finalMime = recorder.mimeType || mimeType || "audio/webm";
            const blob = new Blob(chunks, { type: finalMime });
            const audioBase64 = await blobToBase64(blob);
            resolve({ audioBase64, mimeType: finalMime });
          } catch (error) {
            reject(error instanceof Error ? error : new Error(errorMessage(error)));
          }
        };
        if (recorder.state === "inactive") {
          void finish();
          return;
        }
        recorder.addEventListener("stop", () => void finish(), { once: true });
        recorder.addEventListener(
          "error",
          () => {
            cleanup();
            reject(new Error("recording failed"));
          },
          { once: true },
        );
        recorder.stop();
      }),
    cancel: () => {
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        // Ignore stop errors during cancel.
      }
      cleanup();
    },
  };
}
