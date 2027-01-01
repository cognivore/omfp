/**
 * Window module for opt-in local Whisper MLX voice dictation (`ctx.window.load`, UI-2170, UI-2172, UI-2193).
 * Loaded only when the user opts into `voice` (`flavor`'s `voice: true` / `{ ... }` or `voicePlugin`).
 */

import type { InitApi } from "omfp/sdk";
import { VoiceClient } from "./client.ts";
import { browserVoiceMedia, type VoiceMedia } from "./media.ts";
import { voicePart } from "./parts.tsx";
import { VOICE_CSS } from "./styles.ts";

export default function voice(omfp: InitApi): () => void {
  return installVoice(omfp, browserVoiceMedia());
}

/** Installs Whisper MLX dictation controls and styles for `media`. */
export function installVoice(omfp: Pick<InitApi, "host" | "composer">, media: VoiceMedia): () => void {
  const client = new VoiceClient(omfp.host, media);
  const style = document.createElement("style");
  style.dataset.omfp = "voice";
  style.textContent = VOICE_CSS;
  document.head.append(style);
  omfp.composer(voicePart(client));
  return () => {
    client.dispose();
    style.remove();
  };
}
