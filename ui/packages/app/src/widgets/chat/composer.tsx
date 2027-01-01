/**
 * `omfp:composer`: queue chips (UI-062) and the composer (UI-060..064) of the selected thread, built on the shared
 * {@link ChatComposer} element from `omfp/sdk`. Adds local-thread concerns over the shared composer: `/` command and
 * `@`/`@@` completion, omp's word completion as ghost text (UI-175..UI-179), prompt history (UI-361..UI-362), file
 * uploads (UI-2092), draft thread creation (UI-023), delivery receipts & failure restoration (UI-1967..UI-1975),
 * composer parts (UI-1078), and the live activity row (UI-1274).
 */

import type { AvailableSlashCommand, ImageContent } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";
import { Autocomplete, Badge, Button, Icon, IconButton, StateMark } from "omfp/kit";
import {
  AbortButton,
  activityOf,
  applyEdit,
  behavior,
  ChatComposer,
  canAbort,
  canSendPrompt,
  commandsOf,
  complete,
  DRAFT_CREATING,
  DRAFT_MESSAGE,
  DRAFT_READS,
  DRAFT_THREAD,
  type Draft,
  type DraftPartProps,
  type DraftThread,
  draftKey,
  EMPTY_DRAFT,
  errorMessage,
  FOCUS_COMPOSER,
  FRAME_LAYOUT,
  formatDuration,
  imageAttachment,
  inlineImageRoom,
  isBlank,
  isBusy,
  isSentEcho,
  isShellWithFiles,
  MODEL_CHANGING,
  mayHaveRun,
  type OmfpHost,
  promptText,
  ReferencePreview,
  restoreDraft,
  restoredImages,
  restoredTexts,
  SELECTED_THREAD,
  type SendMode,
  type SlashRoute,
  type Suggestion,
  SWITCHER_OPEN,
  slashAction,
  slashLineCommands,
  slashSuggestions,
  strings,
  type ThreadActivity,
  threadReadsKey,
  type Update,
  uploadFile,
  useAnnounce,
  useCall,
  useCanSendPrompt,
  useCommand,
  useComposerHeld,
  useComposerParts,
  useDraftComposer,
  useHost,
  usePromptReminder,
  usePromptReview,
  useReportError,
  useSnapshot,
  useSupports,
  useThread,
  useThreadActions,
  useThreadSummary,
  useWindowState,
  withSlashCommand,
} from "omfp/sdk";
import {
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useCompletions } from "./completion.tsx";
import { usePromptHistory } from "./history.ts";
import { DraftSwitcher, ThreadSwitcher } from "./model.tsx";
import { trackPending } from "./pending.tsx";
import type { WidgetProps } from "./props.ts";
import { QueueChips } from "./queue.tsx";
import { RunButton } from "./run.tsx";
import { SendStatus, trackPrompt, useDelivery, useFirstReceipt, useResumeTyping } from "./sending.tsx";
import { ABORTING, clearedDraftKey, useClock, useObservedElapsed, useSelectedThread } from "./state.ts";
import { SwarmLaunch } from "./swarm.tsx";
import { useCoarsePointer, useTouchTyping } from "./touch.ts";
import { GhostText, useWordCompletion } from "./word-completion.tsx";

const text = strings.chat.composer;

function useSwarmCommand(available: boolean, open: () => void) {
  useCommand({
    id: "swarm.open",
    aliases: ["swarm"],
    title: strings.swarm.command,
    enabled: (args) => available && !args?.length,
    run: open,
  });
}

function ChatSwarm({ workspaceId }: { workspaceId: string }) {
  const [open, setOpen] = useState(false);
  useSwarmCommand(useSupports("swarms.start"), () => setOpen(true));
  return open ? <SwarmLaunch workspaceId={workspaceId} source="chat" close={() => setOpen(false)} /> : null;
}

export function ComposerWidget(_props: WidgetProps) {
  const { threadId, view } = useSelectedThread();
  const draft = useDraftComposer(threadId);
  const host = useHost();
  const parts = useComposerParts(host.composer);
  const held = useComposerHeld(host.composer, threadId);
  const summary = useThreadSummary(threadId);
  const [launch, setLaunch] = useState(false);
  if (draft !== undefined) {
    return (
      <div className="omfp-composer-area">
        <DraftComposer draft={draft} launch={() => setLaunch(true)} />
        {launch && (
          <SwarmLaunch
            key={draft.workspaceId}
            workspaceId={draft.workspaceId}
            source="draft"
            close={() => setLaunch(false)}
          />
        )}
      </div>
    );
  }
  if (threadId === undefined || view === undefined) {
    return null;
  }
  const { state } = view;
  const activity = activityOf(state);
  const activityLabel =
    activity?.kind === "awaiting"
      ? text.activity.awaiting
      : activity?.kind === "thinking"
        ? (activity.preview ?? text.activity.thinking)
        : activity?.kind === "tool"
          ? (activity.intent ?? text.activity.tool(activity.name))
          : activity?.kind === "working"
            ? text.activity.working
            : undefined;
  // While a composer part holds the thread (the flavor's live voice talking on it) its panel replaces the composer
  // (UI-1078); the draft stays in the window, and `thread.abort` (UI-368: Ctrl-C, e.g. on work the voice delegated)
  // stays registered.
  return (
    <div className="omfp-composer-area">
      {parts.map((part) =>
        part.Panel === undefined ? null : <part.Panel key={part.id} threadId={threadId} state={state} />,
      )}
      {summary && <ChatSwarm key={`swarm/${threadId}`} workspaceId={summary.workspaceId} />}
      <QueueChips
        threadId={threadId}
        state={state}
        editable={!summary?.swarmId && summary?.readOnly !== true && !held}
      />
      {summary?.swarmId ? (
        <RunButton key={threadId} workspaceId={summary.workspaceId} threadId={threadId} runId={summary.swarmId} />
      ) : summary?.readOnly === true ? (
        <ReadOnlyNote threadId={threadId} parentId={summary.parentThreadId} abortable={canAbort(state)} />
      ) : held ? (
        <ThreadAbortCommand threadId={threadId} abortable={canAbort(state)} />
      ) : (
        <Composer
          key={threadId}
          threadId={threadId}
          busy={isBusy(state)}
          abortable={canAbort(state)}
          commands={state.commands}
          {...(activity === undefined || activityLabel === undefined
            ? {}
            : {
                activityKey: activity.key,
                activityKind: activity.kind,
                activityLabel,
                ...(activity.kind === "tool" && activity.startedAt !== undefined
                  ? { activityStartedAt: activity.startedAt }
                  : {}),
              })}
        />
      )}
    </div>
  );
}

/** `thread.abort` while the composer is hidden (UI-1078). */
function ThreadAbortCommand({ threadId, abortable }: { threadId: string; abortable: boolean }) {
  useThreadAbort(threadId, abortable);
  return null;
}

/**
 * In place of the composer of a read-only child (UI-1752, AGT-421): who started it, and Stop for its run; windows send
 * it nothing, its parent's agent steers it.
 */
function ReadOnlyNote({
  threadId,
  parentId,
  abortable,
}: {
  threadId: string;
  parentId: string | undefined;
  abortable: boolean;
}) {
  const { abort, aborting } = useThreadAbort(threadId, abortable);
  const actions = useThreadActions();
  const parent = useThreadSummary(parentId);
  return (
    <div className="omfp-composer omfp-composer--read-only" data-testid="composer-read-only">
      <span className="omfp-composer__note">
        {text.readOnly}
        {parentId === undefined ? null : (
          <>
            {" "}
            {text.startedBy}{" "}
            <Button size="sm" variant="quiet" data-testid="read-only-parent" onPress={() => actions.select(parentId)}>
              {parent === undefined || parent.title.trim() === "" ? parentId : parent.title}
            </Button>
          </>
        )}
      </span>
      {abortable && (
        <Button size="sm" data-testid="read-only-stop" isDisabled={aborting} onPress={abort}>
          {text.stopReadOnly}
        </Button>
      )}
    </div>
  );
}

/**
 * Registers `thread.abort` (UI-368) on `threadId`, enabled while `abortable`, and returns it with its in-flight state:
 * `thread.abort`, then the steering and follow-up messages omp gives back go into the thread's draft, their images too
 * (UI-1082).
 */
function useThreadAbort(
  threadId: string,
  abortable: boolean,
): { readonly abort: () => void; readonly aborting: boolean } {
  const { window } = useHost();
  const call = useCall();
  const announce = useAnnounce();
  const [, setDraft] = useWindowState(draftKey(threadId));
  const [abortingIds] = useWindowState(ABORTING);
  const aborting = abortingIds.includes(threadId);
  const abort = useCallback(() => {
    if (window.get(ABORTING).includes(threadId)) return;
    window.set(ABORTING, (previous) => (previous.includes(threadId) ? previous : [...previous, threadId]));
    call("thread.abort", { threadId })
      .then(
        (result) => {
          const { steering, followUp } = restoredTexts(result);
          const images = restoredImages(result);
          if (steering.length > 0 || followUp.length > 0 || images.length > 0) {
            setDraft((previous) => ({
              ...previous,
              text: restoreDraft(previous.text, steering, followUp),
              images: [...images, ...previous.images],
            }));
          }
          announce(strings.chat.announce.aborted);
        },
        () => announce(strings.chat.announce.abortFailed),
      )
      .finally(() => {
        window.set(ABORTING, (previous) => previous.filter((id) => id !== threadId));
      });
  }, [window, call, threadId, setDraft, announce]);
  useCommand({ id: "thread.abort", title: text.abortCommand, enabled: () => abortable && !aborting, run: abort });
  return { abort, aborting };
}

/**
 * Local-thread enhancements layered onto the shared {@link ChatComposer}: `/` commands, `@` files, `@@` session
 * references, omp's ghost word completion, and prompt-history key interception.
 */
function useLocalComposerExtras({
  draft,
  setDraft,
  inputRef,
  commands,
  workspaceId,
  threadId,
  onCommand,
  touch,
  locked = false,
  onTyped,
  onKey,
}: {
  draft: Draft;
  setDraft: (update: (previous: Draft) => Draft) => void;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  commands: readonly Suggestion[];
  workspaceId: string | undefined;
  threadId: string | undefined;
  onCommand?: (suggestion: Suggestion) => void;
  touch: boolean;
  locked?: boolean;
  onTyped?: () => void;
  onKey?: (event: KeyboardEvent<HTMLElement>) => boolean;
}) {
  const applyText = (value: string) => {
    const input = inputRef.current;
    const edited = applyEdit(draft, value, input?.selectionStart ?? value.length);
    if (input !== null && edited.draft.text !== value) {
      input.value = edited.draft.text;
      input.setSelectionRange(edited.caret, edited.caret);
    }
    setDraft(() => edited.draft);
  };
  const completions = useCompletions({
    inputRef,
    value: draft.text,
    commands,
    workspaceId,
    threadId,
    onChange: applyText,
    ...(onCommand === undefined ? {} : { onCommand }),
  });
  const word = useWordCompletion({
    inputRef,
    value: draft.text,
    workspaceId,
    enabled: !touch && !completions.open,
  });
  const typed = () => {
    completions.typed();
    word.typed();
    onTyped?.();
  };
  const hasSessions = useSnapshot(
    ({ index }) => index.threads.size > (threadId && index.threads.has(threadId) ? 1 : 0),
  );
  const reference = hasSessions && (
    <IconButton
      label={text.referenceSession}
      className="omfp-composer__reference"
      data-testid="reference-session"
      isDisabled={locked}
      icon={<span className="omfp-composer__mention">@@</span>}
      onPress={() => {
        const input = inputRef.current;
        if (!input || locked) return;
        // Opening the picker must not replace a selection before a choice is made.
        const at = input.selectionEnd;
        const before = input.value.slice(0, at);
        const prefix = before + (/\S$/.test(before) ? " @@" : "@@");
        const after = input.value.slice(at);
        input.focus();
        input.value = prefix + after;
        input.setSelectionRange(prefix.length, prefix.length);
        applyText(input.value);
        typed();
      }}
    />
  );
  const onKeyDownIntercept = (
    event: KeyboardEvent<HTMLElement>,
    input: HTMLTextAreaElement,
    helpers: { readonly onChange: (value: string) => void },
  ): boolean => {
    if (!locked && completions.onKeyDown(event, input)) {
      return true;
    }
    if (onKey?.(event)) {
      word.dismiss();
      event.stopPropagation();
      return true;
    }
    const plain = !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey;
    if (word.ghost !== undefined && plain && (event.key === "Tab" || event.key === "ArrowRight")) {
      event.stopPropagation();
      event.preventDefault();
      if (!locked) {
        word.accept(event.key === "Tab", helpers.onChange);
      }
      return true;
    }
    return false;
  };
  const onSelect = (event: SyntheticEvent) => {
    completions.onSelect(event);
    word.onSelect(event);
  };
  const wrapInput = (field: ReactNode, onInputChange: (value: string) => void) => (
    <Autocomplete inputValue={draft.text} onInputChange={onInputChange}>
      {field}
      {!locked && completions.menu}
    </Autocomplete>
  );
  return {
    completions,
    word,
    reference,
    typed,
    onKeyDownIntercept,
    onSelect,
    wrapInput,
    ghostOverlay: word.ghost !== undefined ? <GhostText inputRef={inputRef} ghost={word.ghost} /> : undefined,
  };
}

/**
 * The draft thread's composer (UI-023): Enter (or the button) creates the thread with the text and the pasted or
 * dropped files (UI-060, UI-2092) as first message; they stay when that fails. It takes the focus whenever the draft is
 * opened; Esc leaves it, discarding an empty draft. `@` completes the draft workspace's files (UI-732); with no
 * thread yet there are no `/` commands. The composer parts' draft buttons (such as the opt-in voice mic, UI-2163) may
 * populate or create the draft themselves; nothing is sent while a part holds the draft.
 */
function DraftComposer({ draft, launch }: { draft: DraftThread; launch: () => void }) {
  const swarms = useSupports("swarms.start");
  const actions = useThreadActions();
  const [message, setMessage] = useWindowState(DRAFT_MESSAGE);
  const review = usePromptReview(DRAFT_MESSAGE);
  const [reads, setReads] = useWindowState(DRAFT_READS);
  const reportError = useReportError();
  const host = useHost();
  const parts = useComposerParts(host.composer);
  const held = useComposerHeld(host.composer, undefined);
  const composing = useSyncExternalStore(host.composer.subscribe, host.composer.draftStartBlocked);
  const [creating] = useWindowState(DRAFT_CREATING);
  const destination = useSupports(draft.harness ? "harnesses.create" : "threads.create");
  const connected = useCanSendPrompt(draft.workspaceId);
  const canSend = connected && destination;
  /** The message is on its way: sent, taken by a part making the thread, or in a `threads.create` still pending
   * after the part gave up. It is read-only and takes no files meanwhile. */
  const locked = creating || held;
  const partProps: DraftPartProps = { disabled: !canSend || creating, ready: () => Promise.all(reads) };
  useSwarmCommand(swarms && !locked && !composing, launch);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const reading = reads.length > 0;
  const blank = isBlank(message) && !reading;
  const disabled = !canSend || locked || composing || blank;
  const touch = useTouchTyping();
  const labels = strings.shell.draft;
  const accepted = useFirstReceipt();
  const lastDraft = useRef<DraftThread | undefined>(undefined);
  useEffect(() => {
    const previous = lastDraft.current;
    lastDraft.current = draft;
    // Background account/model updates for the same draft (e.g. a slow `harnesses.list` reply) must not yank focus
    // back to the text area or trigger an iOS visual-viewport pan.
    const metadataUpdate =
      previous !== undefined &&
      previous.workspaceId === draft.workspaceId &&
      (previous.harness !== draft.harness ||
        previous.pi !== draft.pi ||
        previous.model !== draft.model ||
        previous.thinkingLevel !== draft.thinkingLevel);
    // The open switcher changes the draft too, and keeps the focus.
    if (!metadataUpdate && !host.window.get(SWITCHER_OPEN)) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [draft, host]);
  const [switching] = useWindowState(SWITCHER_OPEN);
  const switched = useRef(false);
  useEffect(() => {
    // Closing it leads back to the message (UI-1972); a touch screen would raise its keyboard for that.
    if (switched.current && !switching && !touch) inputRef.current?.focus();
    switched.current = switching;
  }, [switching, touch]);
  const extras = useLocalComposerExtras({
    draft: message,
    setDraft: setMessage,
    inputRef,
    commands: [],
    workspaceId: draft.workspaceId,
    threadId: undefined,
    touch,
    locked,
  });
  const send = () => {
    if (disabled || host.window.get(DRAFT_THREAD) !== draft || host.window.get(DRAFT_MESSAGE) !== message) {
      return;
    }
    extras.word.dismiss();
    void actions.sendDraft(accepted);
  };
  // Esc: Insert → View (UI-095), where the view was focused last.
  const leave = () => {
    if (isBlank(message) && !host.composer.draftStartBlocked()) {
      actions.discardDraft();
    }
    inputRef.current?.blur();
    host.commands.run("view.focus");
  };
  const attach = (files: readonly File[]) => {
    if (locked || host.window.get(DRAFT_CREATING) || files.length === 0) return;
    // A read belongs to the draft it started in: once that draft is gone (sent, discarded, its workspace removed),
    // its files join no other draft, even one opened before the read ends (a sent draft waited for them).
    const watch = watchDraft(host);
    const read = attachFiles(
      host,
      draft.workspaceId,
      undefined,
      files,
      (update) => {
        if (!watch.gone()) setMessage(update);
      },
      (error) => {
        if (!watch.gone()) reportError(error);
      },
    );
    trackRead(setReads, read);
    void read.then(watch.stop);
  };
  return (
    <>
      {parts.map((part) => part.DraftPanel && <part.DraftPanel key={part.id} {...partProps} />)}
      <ChatComposer
        slot={DRAFT_MESSAGE}
        draft={message}
        onDraftChange={setMessage}
        onSend={send}
        busy={false}
        allowQueue={false}
        enableInterrupt={false}
        sendDisabled={disabled}
        locked={locked}
        onAttach={attach}
        attachDisabled={locked}
        placeholder={labels.placeholder}
        sendLabel={labels.send}
        sendLabelShort={labels.sendShort}
        sendDataMode="draft"
        inputRef={inputRef}
        formData={{ "data-draft": "true", "data-workspace-id": draft.workspaceId }}
        before={
          <>
            {draft.harness && (
              <p
                className="omfp-account"
                data-testid="draft-account"
                data-access={draft.harness.identity.access}
                title={`${strings.shell.header.profileName(draft.harness.identity)} · ${strings.shell.header.profileInfo(draft.harness.identity)}`}
              >
                <strong>{strings.shell.header.profileName(draft.harness.identity)}</strong>{" "}
                <span className="omfp-account__meta">{strings.shell.header.profileInfo(draft.harness.identity)}</span>
              </p>
            )}
            <SendStatus
              waiting={creating ? (reading ? labels.preparing : labels.starting) : reading ? text.reading : undefined}
              reminder={review && !creating ? (review === "accepted" ? text.accepted : text.checkThreads) : undefined}
              notice={
                blank || canSend ? undefined : connected && !draft.harness ? labels.needAccount : text.unavailable
              }
            />
          </>
        }
        belowAttachments={<ReferencePreview text={message.text} />}
        lead={<DraftSwitcher key={draft.workspaceId} draft={draft} />}
        extraActions={
          <>
            {extras.reference}
            {parts.map((part) => part.DraftButton && <part.DraftButton key={part.id} {...partProps} />)}
          </>
        }
        wrapInput={extras.wrapInput}
        {...(extras.ghostOverlay === undefined ? {} : { ghostOverlay: extras.ghostOverlay })}
        hasGhost={extras.word.ghost !== undefined}
        onAcceptGhost={(space, onChange) => extras.word.accept(space, onChange)}
        completionsOpen={extras.completions.open}
        onKeyDownIntercept={extras.onKeyDownIntercept}
        onTyped={extras.typed}
        onSelect={extras.onSelect}
        onFocusChange={(focused) => {
          if (!focused) extras.word.dismiss();
        }}
        onLeave={leave}
      />
    </>
  );
}

/** How long the keyboard may go on writing a sent message back; the same words after that are the user's. */
const ECHO_MS = 2_000;

/**
 * Keeps a touch keyboard from writing the message just sent back into the emptied field (UI-2095): call the returned
 * function with the text taken. Any other input ends the watch. The listener is the text area's own, so it runs before
 * React sees the change, which then finds none.
 */
function useSentEcho(
  inputRef: RefObject<HTMLTextAreaElement | null>,
  threadId: string,
  touch: boolean,
): (sent: string) => void {
  const { window } = useHost();
  const clock = useClock();
  const watch = useRef<{ readonly sent: string; readonly since?: number } | undefined>(undefined);
  useEffect(() => {
    const input = inputRef.current;
    if (input === null || !touch) return;
    const onInput = (event: Event) => {
      const watched = watch.current;
      if (watched === undefined) return;
      const since = watched.since ?? clock.now();
      const echo =
        window.get(draftKey(threadId)).text === "" &&
        clock.now() - since <= ECHO_MS &&
        isSentEcho(watched.sent, input.value, (event as InputEvent).inputType ?? "");
      watch.current = echo ? { sent: watched.sent, since } : undefined;
      if (echo) input.value = "";
    };
    input.addEventListener("input", onInput);
    return () => input.removeEventListener("input", onInput);
  }, [inputRef, threadId, touch, window, clock]);
  return useCallback((sent) => {
    watch.current = { sent };
  }, []);
}

/**
 * Watches the draft thread open now (UI-023): `gone()` turns true once it is discarded (sent, Esc, its workspace
 * removed), whatever draft opens after it; `stop()` ends the watch.
 */
function watchDraft(host: OmfpHost): { gone: () => boolean; stop: () => void } {
  let gone = host.window.get(DRAFT_THREAD) === undefined;
  const stop = host.window.subscribe(DRAFT_THREAD, () => {
    if (host.window.get(DRAFT_THREAD) === undefined) {
      gone = true;
    }
  });
  return { gone: () => gone, stop };
}

/** Both composers retain the actual work so a reload can wait for it (UI-1970, UI-2123). */
function trackRead(setReads: (change: Update<readonly Promise<boolean>[]>) => void, read: Promise<boolean>) {
  setReads((previous) => Object.freeze([...previous, read]));
  void read.then(() => setReads((previous) => Object.freeze(previous.filter((pending) => pending !== read))));
}

/**
 * Read and fit each image (UI-1081) and upload every other file for the agent (UI-2092), keeping file order. A bad file
 * is reported separately so the rest of the selection can still be attached. Return false if a pending submit needs
 * review (UI-1970).
 */
async function attachFiles(
  host: OmfpHost,
  workspaceId: string | undefined,
  threadId: string | undefined,
  files: readonly File[],
  setDraft: (update: (previous: Draft) => Draft) => void,
  reportError: (message: string) => void,
): Promise<boolean> {
  const upload = async (file: File) => {
    try {
      if (workspaceId === undefined) throw new Error(text.upload.offline);
      return await uploadFile(host, workspaceId, file);
    } catch (error) {
      reportError(text.failedAttachment(file.name, errorMessage(error)));
      return undefined;
    }
  };
  // Start ordinary uploads immediately. Reserve their positions so a photo uploaded
  // after fitting still appears in the right place among the file chips.
  const uploading = files.map((file) => (file.type.startsWith("image/") ? undefined : upload(file)));
  // Selections can overlap. Count the images from earlier picks before spending the
  // remaining space, then fit one photo at a time to bound bitmap memory (UI-2135).
  const pending = host.window.get(threadId === undefined ? DRAFT_READS : threadReadsKey(threadId));
  if (pending.length && files.some((file) => file.type.startsWith("image/"))) await Promise.all(pending);
  let room = inlineImageRoom(host.window.get(threadId === undefined ? DRAFT_MESSAGE : draftKey(threadId)));
  const images: ImageContent[] = [];
  for (const [index, file] of files.entries()) {
    if (uploading[index]) continue;
    if (room > 0) {
      try {
        const fitted = await fitImage(file);
        if (fitted && base64Length(fitted.bytes.length) <= Math.min(room, IMAGE_MAX_BASE64)) {
          const image = imageAttachment(fitted.mime, fitted.bytes);
          if (image) {
            images.push(image);
            room -= base64Length(fitted.bytes.length);
            continue;
          }
        }
        // Keep this and all subsequent photos in order as original files.
        room = 0;
      } catch {
        reportError(text.unreadableAttachment(file.name));
        continue;
      }
    }
    uploading[index] = upload(file);
  }
  const uploads = (await Promise.all(uploading)).filter((file) => file !== undefined);
  if (images.length + uploads.length > 0) {
    setDraft((previous) => ({
      ...previous,
      images: [...previous.images, ...images],
      ...(uploads.length === 0 ? {} : { files: [...(previous.files ?? []), ...uploads] }),
    }));
  }
  return images.length + uploads.length === files.length;
}

/** The most base64 an attached image keeps as it is: pi's own limit for a prompt's image (UI-1081). */
const IMAGE_MAX_BASE64 = 4.5 * 1024 * 1024;
/** The longest side of an image scaled down to fit (pi's). */
const IMAGE_MAX_SIDE = 2000;

/** The length of the base64 of `bytes` bytes. */
function base64Length(bytes: number): number {
  return Math.ceil(bytes / 3) * 4;
}

/**
 * `file`'s type and bytes as attached (UI-1081). An image whose base64 is over {@link IMAGE_MAX_BASE64} — a full-screen
 * screenshot easily is — is scaled to fit {@link IMAGE_MAX_SIDE} and re-encoded as PNG, or JPEG if still over: pi would
 * shrink it so anyway, and the message travels in one WebSocket frame of at most `MAX_FRAME_BYTES`. One the browser
 * cannot decode goes through the file upload route without reading it all into memory.
 */
async function fitImage(file: File): Promise<{ mime: string; bytes: Uint8Array } | undefined> {
  const original = async () => ({ mime: file.type, bytes: new Uint8Array(await file.arrayBuffer()) });
  if (base64Length(file.size) <= IMAGE_MAX_BASE64) {
    return original();
  }
  if (typeof createImageBitmap !== "function" || typeof OffscreenCanvas !== "function") return undefined;
  const bitmap = await createImageBitmap(file).catch(() => undefined);
  if (bitmap === undefined) return undefined;
  const scale = Math.min(1, IMAGE_MAX_SIDE / Math.max(bitmap.width, bitmap.height));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(bitmap.width * scale)),
    Math.max(1, Math.round(bitmap.height * scale)),
  );
  canvas.getContext("2d")?.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  let blob = await canvas.convertToBlob({ type: "image/png" });
  if (base64Length(blob.size) > IMAGE_MAX_BASE64) {
    blob = await canvas.convertToBlob({ type: "image/jpeg", quality: 0.85 });
  }
  return { mime: blob.type, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

/**
 * The thread's `/` commands: those of the last `available_commands_update` (UI-060), or, while the state has none,
 * `thread.commands` asked once the draft starts with `/` (`slash`): showing or focusing the composer asks nothing
 * (UI-998).
 */
function useThreadCommands(
  threadId: string,
  known: readonly AvailableSlashCommand[],
  slash: boolean,
): readonly AvailableSlashCommand[] {
  const call = useCall();
  const [fetched, setFetched] = useState<readonly AvailableSlashCommand[]>([]);
  const [wanted, setWanted] = useState(false);
  const missing = known.length === 0;
  if (missing && slash && !wanted) {
    setWanted(true);
  }
  const ask = missing && wanted;
  useEffect(() => {
    if (!ask) {
      return;
    }
    let live = true;
    call("thread.commands", { threadId }).then(
      (result) => {
        if (live) {
          setFetched(commandsOf(result));
        }
      },
      // Without the list, `/` simply offers nothing until the next `available_commands_update`.
      () => {},
    );
    return () => {
      live = false;
    };
  }, [call, ask, threadId]);
  return missing ? fetched : known;
}

/**
 * The thread's announced `/` commands as window commands while its thread is the selected one (UI-1083): `:/<name>
 * [args]` puts `/<name> [args]` at the start of the draft (UI-1084), then the caret at its end in the focused composer;
 * nothing is sent. The list is the one the composer has, so showing the thread still asks for none (UI-998).
 */
function useSlashLineCommands(
  threadId: string,
  commands: readonly AvailableSlashCommand[],
  setDraft: (update: (previous: Draft) => Draft) => void,
  inputRef: RefObject<HTMLTextAreaElement | null>,
): void {
  const host = useHost();
  const latest = useRef({ commands, setDraft });
  latest.current = { commands, setDraft };
  const listed = JSON.stringify(slashLineCommands(commands));
  useEffect(() => {
    const removers = (JSON.parse(listed) as ReturnType<typeof slashLineCommands>).map((command) =>
      host.commands.register({
        id: command.id,
        title: command.title,
        description: command.description,
        aliases: command.aliases,
        enabled: () => host.window.get(SELECTED_THREAD) === threadId,
        run: (args) => {
          const text = withSlashCommand(
            host.window.get(draftKey(threadId)).text,
            command.name,
            args,
            latest.current.commands,
          );
          // The field's value and caret first, so React, finding the same value, leaves the caret at the end.
          const input = inputRef.current;
          if (input !== null) {
            input.value = text;
            input.focus();
            input.setSelectionRange(text.length, text.length);
          }
          latest.current.setDraft((previous) => ({ ...previous, text }));
        },
      }),
    );
    return () => {
      for (const remove of removers) {
        remove();
      }
    };
  }, [host, threadId, listed, inputRef]);
}

/**
 * The composer of one thread; mount it with `key={threadId}`. It takes the few facts of the thread state it needs,
 * so a thread event (a streamed delta) does not render it again, and a key press renders the input but not the
 * action bar.
 */
export const Composer = memo(function Composer({
  threadId,
  busy,
  abortable,
  commands: known,
  activityKey,
  activityKind,
  activityLabel,
  activityStartedAt,
}: {
  threadId: string;
  busy: boolean;
  abortable: boolean;
  commands: readonly AvailableSlashCommand[];
  activityKey?: string;
  activityKind?: ThreadActivity["kind"];
  activityLabel?: string;
  activityStartedAt?: number;
}) {
  const host = useHost();
  const call = useCall();
  const announce = useAnnounce();
  const [draft, setDraft] = useWindowState(draftKey(threadId));
  const checkThread = usePromptReminder(draftKey(threadId));
  const [cleared, setCleared] = useWindowState(clearedDraftKey(threadId));
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const touch = useTouchTyping();
  // A phone's composer shows no keys, even with a keyboard (UI-1273); Enter still follows the pointer (UI-421).
  const [layout] = useWindowState(FRAME_LAYOUT);
  const keyless = touch || layout === "mobile";
  // The user's `!command` this composer sent, until `thread.prompt` answers when it ended: no run of the agent shows
  // it, so the activity row does, with Abort (UI-1053).
  const [shell, setShell] = useState<{ readonly key: string; readonly command: string } | undefined>(undefined);
  const row =
    activityKey !== undefined && activityKind !== undefined && activityLabel !== undefined
      ? {
          key: activityKey,
          kind: activityKind,
          label: activityLabel,
          ...(activityStartedAt === undefined ? {} : { startedAt: activityStartedAt }),
        }
      : shell === undefined
        ? undefined
        : { key: shell.key, kind: "tool" as const, label: text.activity.tool(shell.command) };
  const [focusRequest, setFocusRequest] = useWindowState(FOCUS_COMPOSER);
  // Asked to take the focus once shown, e.g. after `:notice` (UI-286) or editing a queued chip (UI-1988).
  useEffect(() => {
    if (focusRequest === threadId) {
      const input = inputRef.current;
      if (input !== null) {
        input.focus();
        const end = input.value.length;
        input.setSelectionRange(end, end);
      }
      setFocusRequest(undefined);
    }
  }, [focusRequest, threadId, setFocusRequest]);
  // Native harnesses interpret their slash commands. Pi's local routes apply to its command interface only.
  const routes = useSupports("thread.commands", threadId);
  const commands = useThreadCommands(threadId, known, routes && draft.text.startsWith("/"));
  const history = usePromptHistory(threadId, draft, setDraft, inputRef);
  useSlashLineCommands(threadId, commands, setDraft, inputRef);
  const summary = useThreadSummary(threadId);
  const destination = layout === "mobile" ? summary?.harness : undefined;
  const extras = useLocalComposerExtras({
    draft,
    setDraft,
    inputRef,
    commands: routes ? slashSuggestions(draft.text, commands) : [],
    workspaceId: summary?.workspaceId,
    threadId,
    onCommand: (suggestion) => setDraft((previous) => ({ ...previous, text: complete(suggestion) })),
    touch,
    // Typing ends a history walk; the recalled text stays as the draft (UI-362).
    onTyped: () => history.end(),
    // Up on the first line, Down on the last line: the prompt history (UI-361, UI-362).
    onKey: history.onKey,
  });

  const actions = useThreadActions();
  const reportError = useReportError();
  const readKey = useMemo(() => threadReadsKey(threadId), [threadId]);
  const [reads, setReads] = useWindowState(readKey);
  const workspaceId = summary?.workspaceId;
  const [changing] = useWindowState(MODEL_CHANGING);
  const switching = changing.includes(threadId);
  const canSend = useCanSendPrompt();
  const blank = isBlank(draft);
  const disabled = !canSend || switching || reads.length > 0 || blank;
  useResumeTyping(threadId, inputRef, blank && !keyless);
  const delivery = useDelivery(threadId, blank);
  const watchEcho = useSentEcho(inputRef, threadId, useCoarsePointer());
  const attach = useCallback(
    (files: readonly File[]) => {
      if (files.length === 0) return;
      trackRead(setReads, attachFiles(host, workspaceId, threadId, files, setDraft, reportError));
    },
    [host, workspaceId, threadId, setDraft, reportError, setReads],
  );
  /** Runs the omfp equivalent of omp's `/name` (UI-976). */
  const routeSlash = (name: string, route: SlashRoute) => {
    switch (route.type) {
      case "command":
        if (!host.commands.run(route.id, route.args)) {
          reportError(text.slash.unavailable(name));
        }
        return;
      case "fork":
        void actions.fork(threadId);
        return;
    }
  };

  const send = (chosen: SendMode) => {
    if (
      disabled ||
      // Two event handlers can observe one render. Take the window's current draft only once.
      host.window.get(draftKey(threadId)) !== draft ||
      host.window.get(readKey).length > 0 ||
      !canSendPrompt(host) ||
      host.window.get(MODEL_CHANGING).includes(threadId)
    ) {
      return;
    }
    if (isShellWithFiles(draft)) {
      reportError(text.shellFiles);
      return;
    }
    const message = promptText(draft);
    // omp's TUI-only commands are routed to omfp's equivalents or refused, never sent (UI-976, UI-977).
    const slash = slashAction(routes ? message : "", commands);
    if (slash.type === "refuse") {
      reportError(slash.message);
      return;
    }
    history.end();
    extras.word.dismiss();
    setDraft(EMPTY_DRAFT);
    watchEcho(draft.text);
    if (slash.type === "route") {
      routeSlash(slash.name, slash.route);
      return;
    }
    const images = draft.images;
    const queued = behavior(chosen);
    const id = crypto.randomUUID();
    const settle = trackPrompt(host.window, threadId, id, draft);
    const ran = /^!!?\s*\S/.test(message) ? { key: `shell/${crypto.randomUUID()}`, command: message } : undefined;
    if (ran !== undefined) {
      setShell(ran);
    } else {
      delivery.begin();
    }
    const landed =
      ran === undefined
        ? trackPending(host, threadId, { id, text: message, images, queued: queued !== undefined })
        : undefined;
    const ended = (reply: "accepted" | "handled" | "refused" | "unknown") => {
      const result = landed?.(reply) ?? reply;
      settle(result === "handled" ? "accepted" : result);
      if (ran === undefined) delivery.finish(result === "accepted" || result === "handled");
      else setShell((current) => (current === ran ? undefined : current));
      return result;
    };
    call("thread.prompt", {
      threadId,
      text: message,
      ...(images.length === 0 ? {} : { images: [...images] }),
      ...(queued === undefined ? {} : { behavior: queued }),
    }).then(
      ({ agentInvoked }) => {
        ended(agentInvoked ? "accepted" : "handled");
        if (queued !== undefined) {
          announce(strings.chat.announce.queued);
        }
      },
      (error: unknown) => {
        const unknown = mayHaveRun(error);
        // The conversation already has it: only the reply was lost (UI-2094).
        if (ended(unknown ? "unknown" : "refused") === "accepted") return;
        // Why it failed, back in the draft (UI-1080); a command omp refused says which. An answer that was lost or
        // never came is no refusal: the message may have been sent (UI-1727).
        const why = errorMessage(error);
        if (unknown) {
          reportError(text.maybeSent(why));
        } else {
          reportError(slash.command === undefined ? text.notSent(why) : text.slash.failed(slash.command, why));
        }
      },
    );
  };
  const { abort, aborting } = useThreadAbort(threadId, abortable);
  /** `Ctrl-C` aborts without putting the queued texts back (UI-063). */
  const interruptAbort = useCallback(() => {
    call("thread.abort", { threadId }).then(
      () => announce(strings.chat.announce.aborted),
      () => announce(strings.chat.announce.abortFailed),
    );
  }, [call, threadId, announce]);
  const live = useSupports("thread.steer", threadId);

  return (
    <ChatComposer
      slot={draftKey(threadId)}
      draft={draft}
      onDraftChange={setDraft}
      onSend={send}
      busy={busy}
      supportsSteer={live}
      abortable={abortable}
      showAbort={activityKey === undefined}
      abortDisabled={aborting}
      onAbort={abort}
      onInterruptAbort={interruptAbort}
      sendDisabled={disabled}
      clearedDraft={cleared}
      onClearedDraftChange={setCleared}
      getCurrentDraft={() => host.window.get(draftKey(threadId))}
      onAttach={attach}
      inputRef={inputRef}
      before={({ tight }) => (
        <>
          {destination && (
            <div className="omfp-account omfp-composer__destination" data-testid="composer-account">
              <div>
                <strong>{strings.shell.header.profileTitle(destination)}</strong>{" "}
                {strings.shell.header.profileLocation(destination)}
              </div>{" "}
              <PhoneAccess profile={destination} threadId={threadId} />
            </div>
          )}
          <SendStatus
            waiting={delivery.pending}
            reminder={checkThread ? text.checkThread : undefined}
            notice={
              switching
                ? text.switching
                : reads.length > 0
                  ? text.reading
                  : !canSend && !blank
                    ? text.unavailable
                    : undefined
            }
            sent={delivery.sent}
          />
          {row !== undefined && (
            <ActivityRow
              threadId={threadId}
              activityKey={row.key}
              kind={row.kind}
              label={row.label}
              {...(row.startedAt === undefined ? {} : { startedAt: row.startedAt })}
              short={keyless || tight}
              abortDisabled={aborting}
              onAbort={abort}
            />
          )}
        </>
      )}
      belowAttachments={<ReferencePreview text={draft.text} />}
      lead={summary && <ThreadSwitcher summary={summary} />}
      extraActions={
        <>
          {extras.reference}
          <PartButtons threadId={threadId} />
        </>
      }
      wrapInput={extras.wrapInput}
      {...(extras.ghostOverlay === undefined ? {} : { ghostOverlay: extras.ghostOverlay })}
      hasGhost={extras.word.ghost !== undefined}
      onAcceptGhost={(space, onChange) => extras.word.accept(space, onChange)}
      completionsOpen={extras.completions.open}
      onKeyDownIntercept={extras.onKeyDownIntercept}
      onLineStep={(direction) => {
        if (extras.completions.open || history.step(direction) !== true) {
          return false;
        }
        extras.word.dismiss();
        return true;
      }}
      onTyped={extras.typed}
      onSelect={extras.onSelect}
      onFocusChange={(focused) => {
        if (!focused) extras.word.dismiss();
      }}
    />
  );
});

/** The header command lives in the mode line on a phone. A custom layout may omit it (UI-1770). */
function PhoneAccess({ profile, threadId }: { profile: HarnessIdentity; threadId: string }) {
  const { commands } = useHost();
  const available = useSyncExternalStore(
    useCallback((changed: () => void) => commands.subscribe(changed), [commands]),
    () => commands.resolve("thread.access", [], [threadId]) !== undefined,
  );
  const label = strings.shell.header.profileAccess(profile);
  if (!available) return <Badge tone={profile.access === "full" ? "warning" : "default"}>{label}</Badge>;
  return (
    <Button
      type="button"
      size="sm"
      aria-haspopup="dialog"
      aria-label={`${strings.shell.handoff.access} · ${label}`}
      data-access={profile.access}
      data-testid="phone-access"
      onPress={() => commands.run("thread.access", [threadId])}
    >
      {label}
      <Icon name="chevron-down" />
    </Button>
  );
}

/** The current turn's compact, non-announcing status immediately over the text box (UI-1274). */
function ActivityRow({
  threadId,
  activityKey,
  kind,
  label,
  startedAt,
  short,
  abortDisabled = false,
  onAbort,
}: {
  threadId: string;
  activityKey: string;
  kind: ThreadActivity["kind"];
  label: string;
  startedAt?: number;
  short: boolean;
  abortDisabled?: boolean;
  onAbort: () => void;
}) {
  const elapsed = useObservedElapsed(`activity/${threadId}/${activityKey}`, true, startedAt) ?? 0;
  return (
    <div className="omfp-composer__activity" data-testid="composer-activity" data-kind={kind}>
      {kind === "awaiting" ? (
        <StateMark state="awaiting" label={text.activity.awaiting} />
      ) : (
        <StateMark state="running" label={text.activity.running} />
      )}
      <span className="omfp-composer__activity-duration" data-testid="activity-duration">
        {formatDuration(elapsed)}
      </span>
      <span className="omfp-composer__activity-separator" aria-hidden="true">
        ·
      </span>
      <div className="omfp-composer__activity-preview">
        <span className="omfp-composer__activity-label" data-testid="activity-label">
          {label}
        </span>
      </div>
      <AbortButton short={short} disabled={abortDisabled} className="omfp-composer__activity-abort" onPress={onAbort} />
    </div>
  );
}

/** The composer parts' buttons follow the thread's state themselves, so thread events render them alone. */
function PartButtons({ threadId }: { threadId: string }) {
  const view = useThread(threadId);
  const parts = useComposerParts(useHost().composer);
  return view === undefined
    ? null
    : parts.map((part) =>
        part.Button === undefined ? null : <part.Button key={part.id} threadId={threadId} state={view.state} />,
      );
}
