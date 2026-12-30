/**
 * Opt-in Whisper MLX voice dictation composer part (UI-2170..UI-2172): adds the composer mic button,
 * the compact recording/transcribing/error status panel, and the `:dictate` command, to the composers of threads, of
 * the draft thread and of chats on other machines (UI-2176).
 */

import { BorderBox, Button, Icon, IconButton, Kbd } from "omfp/kit";
import {
  type ComposerPart,
  type ComposerPartProps,
  type DraftPartProps,
  keyLabel,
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

/** Compact border-box panel shown above the composer while recording, transcribing, or displaying an error. */
function VoicePanel({ client, target }: { client: VoiceClient; target: VoiceTarget }) {
  const state = useVoiceState(client);
  const panelRef = useRef<HTMLElement>(null);
  const activeHere = state.kind !== "idle" && state.target === target;
  const elapsed = useElapsed(client, activeHere && state.kind === "recording" ? state.startedAt : undefined);

  useEffect(() => {
    if (activeHere && state.kind === "recording") {
      panelRef.current?.focus();
    }
  }, [activeHere, state.kind]);

  if (!activeHere) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget || event.ctrlKey || event.altKey || event.metaKey) return;
    if (state.kind === "recording" && (event.key === " " || event.key === "Enter")) {
      event.preventDefault();
      event.stopPropagation();
      void client.stopAndTranscribe();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (state.kind === "error") client.dismiss();
      else client.cancel();
    }
  };

  if (state.kind === "error") {
    return (
      <BorderBox
        ref={panelRef}
        tabIndex={0}
        className="omfp-voice"
        bodyClassName="omfp-voice__body"
        title={text.panel}
        aria-label={text.panel}
        data-testid="voice-panel"
        data-status="error"
        onKeyDown={onKeyDown}
      >
        <p className="omfp-voice__message" role="alert">
          {state.message}
        </p>
        <div className="omfp-voice__status">
          <span className="omfp-voice__dot" aria-hidden="true">
            ●
          </span>
          <span className="omfp-voice__state">{text.status.error}</span>
          <span className="omfp-voice__sep" aria-hidden="true">
            ·
          </span>
          <span className="omfp-voice__hint">
            <Kbd>{keyLabel("Escape")}</Kbd> {text.hint.dismiss}
          </span>
          <span className="omfp-voice__actions">
            <IconButton
              label={text.dismiss}
              icon={<Icon name="x" />}
              data-testid="voice-dismiss"
              onPress={() => client.dismiss()}
            />
          </span>
        </div>
      </BorderBox>
    );
  }

  if (state.kind === "transcribing") {
    return (
      <BorderBox
        ref={panelRef}
        tabIndex={0}
        className="omfp-voice"
        bodyClassName="omfp-voice__body"
        title={text.panel}
        aria-label={text.panel}
        data-testid="voice-panel"
        data-status="transcribing"
        onKeyDown={onKeyDown}
      >
        <div className="omfp-voice__status">
          <span className="omfp-voice__dot" aria-hidden="true">
            ●
          </span>
          <span className="omfp-voice__state">{text.status.transcribing}</span>
          <span className="omfp-voice__sep" aria-hidden="true">
            ·
          </span>
          <span className="omfp-voice__hint">
            <Kbd>{keyLabel("Escape")}</Kbd> {text.hint.cancel}
          </span>
          <span className="omfp-voice__actions">
            <Button size="sm" variant="secondary" data-testid="voice-cancel" onPress={() => client.cancel()}>
              {text.cancelButton}
            </Button>
          </span>
        </div>
      </BorderBox>
    );
  }

  const levelPct = Math.round(Math.max(4, Math.min(100, state.level * 100)));
  return (
    <BorderBox
      ref={panelRef}
      tabIndex={0}
      className="omfp-voice"
      bodyClassName="omfp-voice__body"
      title={text.panel}
      aria-label={text.panel}
      data-testid="voice-panel"
      data-status="recording"
      onKeyDown={onKeyDown}
    >
      <div className="omfp-voice__meter">
        <meter className="omfp-visually-hidden" aria-label={text.level} min={0} max={100} value={levelPct} />
        <span className="omfp-voice__meter-track" aria-hidden="true">
          <span className="omfp-voice__meter-fill" style={{ inlineSize: `${levelPct}%` }} />
        </span>
      </div>
      <div className="omfp-voice__status">
        <span className="omfp-voice__dot" aria-hidden="true">
          ●
        </span>
        <span className="omfp-voice__state">{text.status.recording}</span>
        <span className="omfp-voice__elapsed" data-testid="voice-elapsed">
          {elapsed}
        </span>
        <span className="omfp-voice__sep" aria-hidden="true">
          ·
        </span>
        <span className="omfp-voice__hint">
          <Kbd>{keyLabel("Space")}</Kbd> {text.hint.transcribe}
        </span>
        <span className="omfp-voice__sep" aria-hidden="true">
          ·
        </span>
        <span className="omfp-voice__hint">
          <Kbd>{keyLabel("Escape")}</Kbd> {text.hint.cancel}
        </span>
        <span className="omfp-voice__actions">
          <Button
            size="sm"
            variant="primary"
            icon={<Icon name="check" />}
            data-testid="voice-stop"
            onPress={() => void client.stopAndTranscribe()}
          >
            {text.stopButton}
          </Button>
          <Button size="sm" variant="secondary" data-testid="voice-cancel" onPress={() => client.cancel()}>
            {text.cancelButton}
          </Button>
        </span>
      </div>
    </BorderBox>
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
    // Made once per window module load: components stay stable for the window's life.
    // biome-ignore lint/correctness/noComponentHookFactories: one call per window, over its one client
    Panel: ({ threadId }: ComposerPartProps) => <VoicePanel client={client} target={threadId} />,
    // biome-ignore lint/correctness/noComponentHookFactories: as above
    Button: ({ threadId }: ComposerPartProps) => <VoiceMic client={client} target={threadId} />,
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
