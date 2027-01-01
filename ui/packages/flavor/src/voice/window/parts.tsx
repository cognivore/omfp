/**
 * Opt-in Whisper MLX voice dictation composer part (UI-2170, UI-2172, UI-2193): adds the composer mic button, the one
 * line that shows a recording, its transcription or an error (UI-2194), and the `:dictate` command, to the composers of
 * threads, of the draft thread (UI-2178) and of chats on other machines (UI-2176).
 */

import { Icon, IconButton, Progress } from "omfp/kit";
import {
  type ComposerPart,
  type ComposerPartProps,
  type DraftPartProps,
  type RemotePartProps,
  useCommand,
} from "omfp/sdk";
import { type KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import type { VoiceClient } from "./client.ts";
import { text } from "./strings.ts";
import { formatElapsed, type VoiceMicView, type VoiceState, type VoiceTarget, voiceMicView } from "./vm.ts";

function useVoiceState(client: VoiceClient): VoiceState {
  return useSyncExternalStore(client.subscribe, client.getSnapshot);
}

function useElapsed(client: VoiceClient, startedAt: number | undefined): string {
  const [now, setNow] = useState(() => client.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(client.now());
    const timer = setInterval(() => setNow(client.now()), 500);
    return () => clearInterval(timer);
  }, [client, startedAt]);
  return startedAt === undefined ? "0:00" : formatElapsed(now - startedAt);
}

/**
 * The dictation on one line above its composer (UI-2194): the level, the time, send (↑) and insert into composer (↓);
 * then Whisper at work with cancel (×), or what went wrong.
 */
function VoicePanel({ client, target }: { client: VoiceClient; target: VoiceTarget }) {
  const state = useVoiceState(client);
  const line = useRef<HTMLElement>(null);
  const shown = state.kind !== "idle" && state.target === target ? state : undefined;
  const kind = shown?.kind;
  const elapsed = useElapsed(client, shown?.kind === "recording" ? shown.startedAt : undefined);

  useEffect(() => {
    // The first button, the default action, takes the focus when a recording starts, and later when nothing has it: the
    // mic that stopped the recording is disabled, and an error has no button to transcribe.
    if (kind === "recording" || document.activeElement?.matches("body, :disabled")) {
      line.current?.querySelector("button")?.focus();
    }
  }, [kind]);

  if (shown === undefined) return null;

  // Escape ends the dictation from any button. A second Space or Enter while Whisper works does nothing: the busy
  // button leaves it to the keymap, whose leader Space is.
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.ctrlKey || event.altKey || event.metaKey || !["Escape", " ", "Enter"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === "Escape") client.cancel();
  };

  const transcribing = shown.kind === "transcribing" || shown.kind === "starting";
  const progress = shown.kind === "starting" ? text.starting : text.transcribing;
  return (
    <section
      ref={line}
      className="omfp-voice"
      aria-label={text.panel}
      data-testid="voice-panel"
      data-status={shown.kind}
      onKeyDown={onKeyDown}
    >
      {shown.kind === "error" ? (
        <>
          <p className="omfp-voice__message" role="alert">
            {shown.message}
          </p>
          <IconButton
            key="dismiss"
            variant="secondary"
            label={text.dismiss}
            icon={<Icon name="x" />}
            data-testid="voice-dismiss"
            onPress={() => client.cancel()}
          />
        </>
      ) : (
        <>
          {shown.kind === "recording" ? <Level level={shown.level} elapsed={elapsed} /> : <Progress label={progress} />}
          <IconButton
            key="send"
            variant="primary"
            label={transcribing ? progress : text.send}
            icon={<Icon name="arrow-up" />}
            isPending={transcribing}
            data-testid="voice-send"
            onPress={() => void client.stopAndSend()}
          />
          {transcribing ? (
            <IconButton
              key="cancel"
              variant="secondary"
              label={text.cancel}
              icon={<Icon name="x" />}
              data-testid="voice-cancel"
              onPress={() => client.cancel()}
            />
          ) : (
            <IconButton
              key="insert"
              variant="secondary"
              label={text.insert}
              icon={<Icon name="arrow-down" />}
              data-testid="voice-insert"
              onPress={() => void client.stopAndTranscribe()}
            />
          )}
        </>
      )}
    </section>
  );
}

/** How loud the voice is, over the free width, and how long the recording runs. */
function Level({ level, elapsed }: { level: number; elapsed: string }) {
  // Silence keeps a dot, so the bar shows that it listens.
  const percent = Math.round(Math.max(4, Math.min(100, level * 100)));
  return (
    <>
      <meter className="omfp-visually-hidden" aria-label={text.level} min={0} max={100} value={percent} />
      <span className="omfp-voice__level" data-testid="voice-level" aria-hidden="true">
        <span className="omfp-voice__level-fill" style={{ inlineSize: `${percent}%` }} />
      </span>
      <span className="omfp-voice__elapsed" data-testid="voice-elapsed">
        {elapsed}
      </span>
    </>
  );
}

function VoiceMicIcon({
  target,
  view,
  disabled = false,
  onPress,
}: {
  target: VoiceTarget;
  view: VoiceMicView;
  disabled?: boolean;
  onPress: () => void;
}) {
  const reasonId = useId();
  useCommand({
    id: "voice.dictate",
    title: view.kind === "stop" ? text.stop : text.dictateCommand,
    description: text.dictateDescription,
    aliases: ["dictate"],
    enabled: () => !disabled && view.kind !== "busy",
    run: onPress,
  });

  const label = view.kind === "stop" ? text.stop : text.start;
  const reason = view.kind === "unavailable" ? text[view.reason] : undefined;
  return (
    <>
      <IconButton
        label={label}
        icon={<Icon name={view.kind === "stop" ? "square" : "mic"} />}
        aria-pressed={view.kind === "stop"}
        {...(reason === undefined ? {} : { "aria-describedby": reasonId, "data-unavailable": true })}
        isDisabled={disabled || view.kind === "busy"}
        data-testid="voice-mic"
        data-voice={view.kind}
        data-voice-target={target}
        onPress={onPress}
      />
      {reason !== undefined && (
        <span id={reasonId} className="omfp-visually-hidden">
          {reason}
        </span>
      )}
    </>
  );
}

function VoiceMic({
  client,
  target,
  disabled = false,
}: {
  client: VoiceClient;
  target: VoiceTarget;
  disabled?: boolean;
}) {
  const state = useVoiceState(client);
  return (
    <VoiceMicIcon
      target={target}
      view={voiceMicView(target, state, client.support())}
      disabled={disabled}
      onPress={() => void client.toggle(target)}
    />
  );
}

/** Composer part exposing the Whisper MLX dictation mic button and status panel. */
export function voicePart(client: VoiceClient): ComposerPart {
  return {
    id: "voice",
    subscribe: client.subscribe,
    blocksDraftStart: () => {
      const state = client.getSnapshot();
      return state.kind !== "idle" && state.kind !== "error" && state.target === "draft";
    },
    // Made once per window module load: components stay stable for the window's life.
    // biome-ignore lint/correctness/noComponentHookFactories: one call per window, over its one client
    Panel: ({ threadId }: ComposerPartProps) => <VoicePanel client={client} target={threadId} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    Button: ({ threadId }: ComposerPartProps) => <VoiceMic client={client} target={threadId} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    DraftPanel: () => <VoicePanel client={client} target="draft" />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    DraftButton: ({ disabled }: DraftPartProps) => <VoiceMic client={client} target="draft" disabled={disabled} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    RemotePanel: ({ chatId }: RemotePartProps) => <VoicePanel client={client} target={chatId} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    RemoteButton: ({ chatId, disabled }: RemotePartProps) => (
      <VoiceMic client={client} target={chatId} disabled={disabled} />
    ),
  };
}
