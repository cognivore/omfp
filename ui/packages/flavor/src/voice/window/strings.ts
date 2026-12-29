/** User-facing texts for opt-in Whisper MLX voice dictation (UI-2163..UI-2165). */
export const text = {
  start: "Dictate with Whisper MLX",
  stop: "Stop and transcribe",
  cancel: "Cancel dictation",
  dismiss: "Dismiss",
  panel: "Voice dictation (Whisper MLX)",
  level: "Microphone level",
  status: {
    recording: "recording",
    transcribing: "transcribing",
    error: "error",
  },
  hint: {
    transcribe: "transcribe",
    cancel: "cancel",
    dismiss: "dismiss",
  },
  stopButton: "Transcribe",
  cancelButton: "Cancel",
  insecure:
    "voice dictation needs a secure page: the browser grants the microphone only on localhost, 127.0.0.1 or HTTPS",
  unsupported: "voice dictation needs MediaRecorder and getUserMedia, which this window does not offer",
  microphone: (reason: string) => `voice dictation could not open the microphone: ${reason}`,
  transcribeFailed: (reason: string) => `whisper transcription failed: ${reason}`,
  emptySpeech: "No speech detected in recording.",
  dictateCommand: "Start or stop Whisper MLX voice dictation into the composer",
  dictateDescription:
    "Records from the microphone and transcribes with the opt-in MacBook Whisper MLX model into the current draft.",
};
