/** User-facing texts for opt-in GPU-pooled Whisper voice dictation (UI-2170..UI-2172). */
export const text = {
  start: "Dictate with Whisper",
  stop: "Stop and transcribe",
  cancel: "Cancel dictation",
  dismiss: "Dismiss",
  panel: "Voice dictation (Whisper GPU)",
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
  dictateCommand: "Start or stop Whisper voice dictation into the composer",
  dictateDescription:
    "Records from the microphone and transcribes across the opt-in Whisper GPU pool into the current draft.",
};
