/**
 * The shared interactive composer element (`ChatComposer`) used by OMFP's built-in chats and by custom/peer chat
 * widgets: one keymap-driven `<form className="omfp-composer">` with live `KEYMAP_BINDINGS` (Enter, Queue, Newline,
 * Esc, `i`, `Ctrl-c`, `u`, readline editing), modifier-held `Steer`/`Queue` preview, touch/phone/tight-width layout,
 * attachments, paste chips, and delivery status; and {@link insertAtCaret} and {@link focusComposer}, which dictation
 * ends with (UI-2175, UI-2193, UI-2194).
 */

import { threadLinkUrl } from "@omfp/core";
import {
  Button,
  Chip,
  ComposerBar,
  ComposerHint,
  Icon,
  IconButton,
  Kbd,
  Composer as KitComposer,
  StateMark,
  TextArea,
  type TextAreaProps,
  useWidthClass,
} from "@omfp/kit";
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  memo,
  type ReactNode,
  type RefObject,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { keyLabel, keyToken } from "../keymap/keymap.ts";
import { strings } from "../strings/index.ts";
import {
  alternative,
  composerCommandKeys,
  composerQueueModifier,
  INTERRUPT_WINDOW_MS,
  interruptAction,
  isBlank,
  keyAction,
  type Modifiers,
  preferredNewlineKey,
  preferredQueueKey,
  preferredSendKey,
  restoreCleared,
  type SendMode,
  sendMode,
} from "../vm/composer.ts";
import { dictation } from "../vm/dictation.ts";
import { parseChatLink } from "../vm/launch.ts";
import {
  applyEdit,
  editPaste,
  insertPaste,
  isLargePaste,
  isRawPaste,
  lineCount,
  normalizePaste,
  rawPasteKeys,
  removePaste,
} from "../vm/paste.ts";
import { useClock } from "./clock.ts";
import { presetOf, SCOPE_ATTRIBUTE, scopesAt } from "./commands.ts";
import { useAnnounce, useCommand, useWindowState } from "./hooks.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { type Draft, EMPTY_DRAFT, FRAME_LAYOUT, KEYMAP_BINDINGS } from "./keys.ts";
import { replaceLineEdit, useLineKeys } from "./line-keys.ts";
import { PasteButton } from "./paste-button.tsx";
import { useCoarsePointer, useTouchTyping } from "./touch.ts";
import { type WindowKey, type WindowStore, windowKey } from "./window-store.ts";

const text = strings.chat.composer;

/** Narrower than this (in `rem`) the composer is tight: the busy actions with their long labels would not fit on one
 * row (UI-481). */
const TIGHT_BELOW_REM = 34;

function testId(id: string): { readonly [key: `data-${string}`]: string } {
  return { "data-testid": id };
}

type SetDraft = (update: (previous: Draft) => Draft) => void;

/** Puts `value` into the field with the caret at `caret`, before React renders the same value (which then leaves
 * the caret alone). */
function place(input: HTMLTextAreaElement, value: string, caret: number): void {
  input.value = value;
  input.setSelectionRange(caret, caret);
}

/**
 * The composer's paste handling: give `onKeyDown` every key press of the field (it notes the raw paste keys),
 * `onPaste` its paste events, and route its changes through `onChange`.
 */
export function usePastes(
  draft: Draft,
  setDraft: SetDraft,
  inputRef: RefObject<HTMLTextAreaElement | null>,
): {
  onKeyDown: (event: KeyboardEvent, modifiers: Modifiers) => void;
  onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  /** Pastes a chat link or a large text over the selection of `input`; `false` leaves any other text to the caller. */
  take: (pasted: string, input: HTMLTextAreaElement) => boolean;
  onChange: (value: string) => void;
} {
  const announce = useAnnounce();
  // The paste keys were the raw ones: the next paste goes in as it is.
  const raw = useRef(false);
  const take = (pasted: string, input: HTMLTextAreaElement): boolean => {
    const target = parseChatLink(pasted, location.origin);
    if (target) {
      // UI-2148. Keep adjacent words separate and preserve any paste tokens outside the selection.
      const before = input.value.slice(0, input.selectionStart);
      const after = input.value.slice(input.selectionEnd);
      const head = before + (/\S$/.test(before) ? " " : "") + threadLinkUrl(target.threadId, target.message);
      const edited = applyEdit(draft, head + (/^\S/.test(after) ? " " : "") + after, head.length);
      place(input, edited.draft.text, edited.caret);
      setDraft(() => edited.draft);
      return true;
    }
    if (!isLargePaste(pasted)) return false;
    const edited = insertPaste(draft, pasted, input.selectionStart, input.selectionEnd);
    place(input, edited.draft.text, edited.caret);
    setDraft(() => edited.draft);
    const paste = edited.draft.pastes.at(-1);
    if (paste !== undefined) {
      announce(text.pasted(paste.id, lineCount(paste.text), keyLabel(rawPasteKeys())));
    }
    return true;
  };
  return {
    onKeyDown: (event, modifiers) => {
      raw.current = isRawPaste(event.key, modifiers);
    },
    onPaste: (event) => {
      const asIs = raw.current;
      raw.current = false;
      if (!asIs && take(event.clipboardData.getData("text/plain"), event.currentTarget)) event.preventDefault();
    },
    take,
    onChange: (value) => {
      const input = inputRef.current;
      const edited = applyEdit(draft, value, input?.selectionStart ?? value.length);
      if (input !== null && edited.draft.text !== value) {
        place(input, edited.draft.text, edited.caret);
      }
      setDraft(() => edited.draft);
    },
  };
}

/** The draft's pastes as chips: the label expands the editable text, × removes the paste and its token; `locked`
 * (the message on its way) shows the text read-only and offers no ×. */
export function PasteChips({
  draft,
  setDraft,
  inputRef,
  locked = false,
}: {
  draft: Draft;
  setDraft: SetDraft;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  locked?: boolean;
}) {
  const announce = useAnnounce();
  const [open, setOpen] = useState<number | undefined>(undefined);
  return (
    <ul className="omfp-composer__pastes" aria-label={text.pastes}>
      {draft.pastes.map((paste) => {
        const expanded = open === paste.id;
        const textId = `omfp-paste-${paste.id}`;
        return (
          <li key={paste.id} className="omfp-composer__paste" data-testid="paste-chip" data-paste={paste.id}>
            <Chip
              {...(locked
                ? {}
                : {
                    onRemove: () => {
                      setDraft((previous) => removePaste(previous, paste.id));
                      announce(text.pasteRemoved(paste.id));
                      inputRef.current?.focus();
                    },
                  })}
              removeLabel={text.removePaste(paste.id)}
              removeTestId="paste-remove"
            >
              <Button
                variant="quiet"
                size="sm"
                className="omfp-composer__paste-toggle"
                aria-expanded={expanded}
                {...(expanded ? { "aria-controls": textId } : {})}
                data-testid="paste-toggle"
                onPress={() => setOpen(expanded ? undefined : paste.id)}
              >
                {text.paste(paste.id, lineCount(paste.text), paste.text.length)}
              </Button>
            </Chip>
            {expanded && (
              <TextArea
                id={textId}
                className="omfp-composer__paste-text"
                label={text.pasteText(paste.id)}
                hideLabel
                rows={6}
                value={paste.text}
                isReadOnly={locked}
                onChange={(value) => setDraft((previous) => editPaste(previous, paste.id, value))}
                inputProps={testId("paste-text")}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** Activate the browser's picker within the press. Reset after a choice so the same file can be picked again. */
export function AttachmentPicker({
  disabled = false,
  accept,
  onFiles,
}: {
  disabled?: boolean;
  accept?: string;
  onFiles: (files: readonly File[]) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <>
      <IconButton
        type="button"
        label={text.attachFiles}
        aria-description={text.attachTypes}
        icon={<Icon name="plus" />}
        data-testid="attach-files"
        isDisabled={disabled}
        onPress={() => inputRef.current?.click()}
      />
      <input
        ref={inputRef}
        type="file"
        {...(accept === undefined ? {} : { accept })}
        multiple
        hidden
        disabled={disabled}
        onChange={({ currentTarget: input }) => {
          const files = Array.from(input.files ?? []);
          input.value = "";
          if (files.length > 0) onFiles(files);
        }}
      />
    </>
  );
}

/** The attached images and files, each removable unless `locked` (the message on its way). */
export function Attachments({
  draft,
  setDraft,
  locked = false,
}: {
  draft: Draft;
  setDraft: SetDraft;
  locked?: boolean;
}) {
  return (
    <ul className="omfp-composer__attachments" aria-label={text.attachments}>
      {draft.images.map((image, index) => (
        // Attachments have no identity besides their position.
        // biome-ignore lint/suspicious/noArrayIndexKey: see above
        <li key={index} className="omfp-composer__attachment" data-testid="attachment">
          <img src={`data:${image.mimeType ?? ""};base64,${image.data ?? ""}`} alt={text.attachment(index + 1)} />
          <IconButton
            label={text.removeAttachment(index + 1)}
            icon="×"
            data-testid="attachment-remove"
            isDisabled={locked}
            onPress={() =>
              setDraft((previous) => ({
                ...previous,
                images: previous.images.filter((_, position) => position !== index),
              }))
            }
          />
        </li>
      ))}
      {draft.files?.map(({ name, path }) => (
        <li key={path} className="omfp-composer__file" data-testid="attached-file">
          <Chip
            title={name}
            {...(locked
              ? {}
              : {
                  onRemove: () =>
                    setDraft(({ files, ...previous }) => {
                      const rest = files?.filter((file) => file.path !== path) ?? [];
                      return rest.length === 0 ? previous : { ...previous, files: rest };
                    }),
                })}
            removeLabel={text.removeFile(name)}
            removeTestId="attached-file-remove"
          >
            {name}
          </Chip>
        </li>
      ))}
    </ul>
  );
}

/** Keep the live region mounted before its contents change. */
export function SendStatus({
  waiting,
  sent,
  notice,
  reminder,
}: {
  waiting: string | undefined;
  sent?: string | undefined;
  notice: string | undefined;
  reminder?: string | undefined;
}) {
  const label = waiting ?? (notice || reminder ? undefined : sent);
  return (
    <div role="status" aria-atomic="true" className="omfp-composer__status" data-testid="send-status">
      {label && (
        <>
          <StateMark state={waiting ? "running" : "done"} />
          {label}
        </>
      )}
      {notice && <span>{notice}</span>}
      {reminder && <span>{reminder}</span>}
    </div>
  );
}

/** Abort (UI-063): an icon in a short composer (UI-1273, UI-481), else a labelled button. */
export function AbortButton({
  short,
  disabled = false,
  ...props
}: {
  short: boolean;
  disabled?: boolean;
  className?: string;
  onPress: () => void;
}) {
  return short ? (
    <IconButton
      {...props}
      variant="danger"
      label={text.abort}
      icon={<Icon name="square" />}
      data-testid="abort"
      isDisabled={disabled}
    />
  ) : (
    <Button
      {...props}
      variant="danger"
      size="sm"
      icon={<Icon name="square" />}
      data-testid="abort"
      isDisabled={disabled}
    >
      {text.abort}
    </Button>
  );
}

function sendKey(mode: SendMode, sendKeys?: readonly string[], queueKeyList?: readonly string[]): string {
  return keyLabel(mode === "follow-up" ? preferredQueueKey(queueKeyList) : preferredSendKey(sendKeys));
}

/** `Ctrl-Shift-v` as `aria-keyshortcuts` writes it: `Control+Shift+V`. */
function ariaKeys(keys: string): string {
  return keys
    .split("-")
    .map((part) => (part === "Ctrl" ? "Control" : part.length === 1 ? part.toUpperCase() : part))
    .join("+");
}

function composerAriaKeys(
  sendKeys: readonly string[] | undefined,
  queueKeyList: readonly string[] | undefined,
  newlineKeys: readonly string[] | undefined,
  includeQueue: boolean,
): string {
  if (sendKeys === undefined && queueKeyList === undefined && newlineKeys === undefined) {
    return includeQueue
      ? "Enter Control+Enter Meta+Enter Shift+Enter Control+Q Alt+Enter Escape Tab ArrowRight"
      : "Enter Alt+Enter Escape Tab ArrowRight";
  }
  const bound = [...(sendKeys ?? []), ...(includeQueue ? (queueKeyList ?? []) : []), ...(newlineKeys ?? [])].map(
    ariaKeys,
  );
  return [...new Set([...bound, "Escape", "Tab", "ArrowRight"])].join(" ");
}

/** The key hints of the composer's bar (UI-148, UI-172); a touch screen has no such keys and shows none (UI-1273). The
 * `ctrl+c` hint comes first: when the row is short, the hints at its end give way (UI-480). */
function KeyHints({
  abortable,
  interruptHint,
  canRestore = false,
  newlineKey = "Alt-Enter",
}: {
  abortable: boolean;
  interruptHint: boolean;
  canRestore?: boolean;
  newlineKey?: string;
}) {
  return (
    <>
      {abortable &&
        (interruptHint ? (
          <ComposerHint className="omfp-composer__interrupt" role="status" data-testid="interrupt-hint">
            <Kbd>{keyLabel("Ctrl-c")}</Kbd> {text.interruptHint}
          </ComposerHint>
        ) : (
          <ComposerHint>
            <Kbd>{keyLabel("Ctrl-c")}</Kbd> {text.hint.interrupt}
          </ComposerHint>
        ))}
      {canRestore && (
        <ComposerHint data-testid="restore-draft-hint">
          <Kbd>{keyLabel("Esc")}</Kbd> <Kbd>u</Kbd> {text.hint.restore}
        </ComposerHint>
      )}
      <ComposerHint>
        <Kbd>{keyLabel(newlineKey)}</Kbd> {text.hint.newline}
      </ComposerHint>
      <ComposerHint>
        <Kbd>{keyLabel("Esc")}</Kbd> {text.hint.leave}
      </ComposerHint>
    </>
  );
}

/**
 * `inserted`, such as the line break of Alt+Enter (UI-060), replaces the selection, the caret after it; a read-only
 * field (the message on its way) takes none. The field's value and caret are set first so React, finding the same
 * value, leaves the caret where it is.
 */
function insertText(input: HTMLTextAreaElement, inserted: string, apply: (text: string) => void) {
  if (input.readOnly) {
    return;
  }
  const { selectionStart, selectionEnd, value } = input;
  const next = value.slice(0, selectionStart) + inserted + value.slice(selectionEnd);
  place(input, next, selectionStart + inserted.length);
  apply(next);
}

function isElementVisible(element: HTMLElement): boolean {
  if (!element.isConnected) return false;
  return typeof element.checkVisibility === "function" ? element.checkVisibility() : true;
}

/**
 * The transcript of the composer's own chat: the first rendered one found walking up from the composer, so a kept
 * tab's hidden transcript or another chat earlier in the page never takes the focus (UI-400).
 */
function nearestTranscript(from: HTMLElement | null): HTMLElement | undefined {
  const selector = `[${SCOPE_ATTRIBUTE}="transcript"]`;
  for (let node = from?.parentElement; node; node = node.parentElement) {
    const found = [...node.querySelectorAll<HTMLElement>(selector)].find((element) => isElementVisible(element));
    if (found !== undefined) return found;
  }
  return undefined;
}

function modifiersOf(event: KeyboardEvent): Modifiers {
  return { shift: event.shiftKey, alt: event.altKey, ctrl: event.ctrlKey, meta: event.metaKey };
}

/**
 * The composer's own keys once its suggestions and prompt history had theirs (UI-060, UI-095): Enter sends (`send`
 * gets the mode), Alt+Enter breaks the line, Esc leaves, Tab and ArrowRight accept a shown word completion (`accept`,
 * UI-176); other keys stay in the text area, except the chords that do not send, which go on to the keymap.
 */
function composerKey(
  event: KeyboardEvent<HTMLElement>,
  input: HTMLTextAreaElement,
  actions: {
    busy: boolean;
    touch: boolean;
    ghost: boolean;
    onChange: (text: string) => void;
    send: (mode: SendMode) => void;
    leave: () => void;
    accept: (space: boolean) => void;
  },
): void {
  const modifiers = modifiersOf(event);
  const action = keyAction(event.key, modifiers, {
    busy: actions.busy,
    hasSuggestions: false,
    repeat: event.repeat,
    touch: actions.touch,
    ghost: actions.ghost,
  });
  if ((modifiers.ctrl || modifiers.alt || modifiers.meta) && event.key !== "Enter" && action.type !== "send") {
    return;
  }
  event.stopPropagation();
  if (action.type === "none") {
    return;
  }
  event.preventDefault();
  if (action.type === "send") {
    actions.send(action.mode);
  } else if (action.type === "newline") {
    insertText(input, "\n", actions.onChange);
  } else if (action.type === "leave") {
    actions.leave();
  } else if (action.type === "accept") {
    actions.accept(action.space);
  }
}

interface ActiveKey {
  readonly key: string;
  readonly modifiers: Modifiers;
  readonly repeat: boolean;
}

interface ComposerCommandTarget {
  readonly input: () => HTMLTextAreaElement | null;
  /** Whether it edits the draft kept in `slot` of `window`. */
  readonly edits: (window: WindowStore, slot: WindowKey<Draft>) => boolean;
  readonly onChange: (value: string) => void;
  readonly send: (mode: SendMode) => void;
  readonly leave: () => void;
  readonly busy: () => boolean;
  readonly touch: () => boolean;
  readonly locked: () => boolean;
  readonly interrupt: (() => void) | undefined;
  readonly canRestore: () => boolean;
  readonly restore: (() => void) | undefined;
  activeKey: ActiveKey | undefined;
}

const composerTargets = new Set<ComposerCommandTarget>();

function focusedComposerTarget(): ComposerCommandTarget | undefined {
  for (const target of composerTargets) {
    const input = target.input();
    if (input !== null && input === document.activeElement) return target;
  }
  return undefined;
}

/**
 * The composer target for global normal-mode commands (`composer.focus`, `composer.restore`): the focused composer,
 * else a visible composer in the same pane/view as focus, else the most recently mounted visible composer. Only those
 * `wanted`, for {@link insertAtCaret}.
 */
function visibleComposerTarget(
  wanted: (target: ComposerCommandTarget) => boolean = () => true,
): ComposerCommandTarget | undefined {
  const focused = focusedComposerTarget();
  if (focused !== undefined && wanted(focused)) return focused;
  const visible = [...composerTargets].reverse().filter((target) => {
    const input = target.input();
    return input !== null && wanted(target) && isElementVisible(input);
  });
  if (visible.length <= 1) return visible[0];
  const active = document.activeElement instanceof Element ? document.activeElement : null;
  if (active !== null) {
    const container = active.closest(".omfp-pane, .omfp-view");
    if (container !== null) {
      const same = visible.find((target) => {
        const input = target.input();
        return input !== null && container.contains(input);
      });
      if (same !== undefined) return same;
    }
  }
  return visible[0];
}

/** Where the caret was in `text` when its composer last lost the focus. In any other text it means nothing. */
interface KeptCaret {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const keptCaretKey = (slot: WindowKey<Draft>) => windowKey<KeptCaret | undefined>(`caret/${slot.name}`, undefined);
const NO_PENDING_SEND = windowKey<Draft | undefined>("composer/no-pending-send", undefined);
const PENDING_SEND_KEYS = new Map<string, WindowKey<Draft | undefined>>();

function pendingSendKey(slot: WindowKey<Draft>): WindowKey<Draft | undefined> {
  let key = PENDING_SEND_KEYS.get(slot.name);
  if (key === undefined) {
    key = windowKey<Draft | undefined>(`send/${slot.name}`, undefined);
    PENDING_SEND_KEYS.set(slot.name, key);
  }
  return key;
}

/**
 * Puts `spoken` into the draft kept in `slot`, over the selection or at the caret of its composer, spaced from the words
 * beside it (UI-2175). The composer shown takes the focus and the text as if typed, so undo takes it back. One that
 * cannot be typed in now — gone with its chat, hidden, read-only while its message is on its way, behind a dialog, or
 * on a touch screen, where the focus would raise the keyboard — gets it through the draft, where its caret was left.
 * With `send: true`, a shown, unlocked composer sends the resulting draft straight away once it renders it (UI-2193).
 */
export function insertAtCaret(
  { window }: OmfpHost,
  slot: WindowKey<Draft>,
  spoken: string,
  options?: { readonly send?: boolean },
): void {
  const draft = window.get(slot);
  const target = visibleComposerTarget((composer) => composer.edits(window, slot));
  const field = target?.input() ?? null;
  // A field still showing the text before the latest change is no guide to it.
  const input = field?.value === draft.text ? field : null;
  const kept = window.get(keptCaretKey(slot));
  const end = draft.text.length;
  const selection =
    input !== null && input === document.activeElement
      ? { start: input.selectionStart, end: input.selectionEnd }
      : kept?.text === draft.text
        ? kept
        : { start: end, end };
  const edit = dictation(draft, selection, spoken);
  if (edit === undefined) return;
  let inserted: Draft | undefined;
  if (target !== undefined && input !== null && !input.readOnly) {
    if (!target.touch()) input.focus();
    // Typed where the focus is, which a dialog may have kept.
    if (input === document.activeElement) {
      replaceLineEdit(input, edit, target.onChange);
      input.setSelectionRange(edit.caret, edit.caret);
      inserted = window.get(slot);
    }
  }
  if (inserted === undefined) {
    const text = draft.text.slice(0, edit.from) + edit.insert + draft.text.slice(edit.to);
    inserted = applyEdit(draft, text, edit.from + edit.insert.length).draft;
    window.set(slot, inserted);
    window.set(keptCaretKey(slot), { text, start: edit.caret, end: edit.caret });
  }
  if (options?.send === true && target !== undefined && !target.locked() && inserted !== draft) {
    window.set(pendingSendKey(slot), inserted);
  }
}

/** Gives the focus to the shown composer of `slot`, its caret where it was left. A touch screen keeps its keyboard down. */
export function focusComposer({ window }: OmfpHost, slot: WindowKey<Draft>): void {
  const target = visibleComposerTarget((composer) => composer.edits(window, slot));
  if (target?.touch() === false) target.input()?.focus();
}

/** The focused field may have remounted since a send began. Check its current window, draft and keyboard. */
export function hasDesktopComposerFocus({ window }: OmfpHost, slot: WindowKey<Draft>): boolean {
  const target = focusedComposerTarget();
  return target?.edits(window, slot) === true && !target.touch() && window.get(FRAME_LAYOUT) !== "mobile";
}

function recordComposerKey(input: HTMLTextAreaElement, activeKey: ActiveKey): void {
  for (const target of composerTargets) {
    if (target.input() === input) {
      target.activeKey = activeKey;
      // A browser runs microtasks between this listener and the keymap's, which still needs the key: clear it after both.
      setTimeout(() => {
        if (target.activeKey === activeKey) target.activeKey = undefined;
      }, 0);
    }
  }
}

/** Enter or Shift+Enter without Ctrl/Meta/Alt: stays a newline on touch screens (UI-421). */
function isTouchNewlineEnter(active: ActiveKey | undefined): boolean {
  return (
    active !== undefined &&
    active.key === "Enter" &&
    !active.modifiers.ctrl &&
    !active.modifiers.meta &&
    !active.modifiers.alt
  );
}

function isPlainCtrlQ(active: ActiveKey | undefined): boolean {
  return (
    active !== undefined &&
    active.key.toLowerCase() === "q" &&
    active.modifiers.ctrl &&
    !active.modifiers.alt &&
    !active.modifiers.meta &&
    !active.modifiers.shift
  );
}

/** Effective insert-mode bindings for `composer.send`, `composer.queue`, and `composer.newline` (UI-1987). */
function useComposerBindings() {
  const host = useHost();
  const [bindings] = useWindowState(KEYMAP_BINDINGS);
  const commands = useSyncExternalStore(
    useCallback((listener) => host.commands.subscribe(listener), [host.commands]),
    () => host.commands.list(),
  );
  if (bindings === undefined) {
    return {
      bindings: undefined,
      sendKeys: undefined,
      queueKeys: undefined,
      newlineKeys: undefined,
    };
  }
  const targets = new Map<string, string>();
  for (const command of commands) {
    const preset = presetOf(command);
    if (preset !== undefined) {
      targets.set(command.id, preset.command);
    }
  }
  const targetOf = (id: string) => targets.get(id) ?? id;
  return {
    bindings,
    sendKeys: composerCommandKeys(bindings, "composer.send", targetOf),
    queueKeys: composerCommandKeys(bindings, "composer.queue", targetOf),
    newlineKeys: composerCommandKeys(bindings, "composer.newline", targetOf),
  };
}

/** Registers `composer.interrupt` and `composer.restore` via the shared target set (UI-063). */
function InterruptCommands() {
  useCommand({
    id: "composer.interrupt",
    title: text.interruptCommand,
    scope: "composer",
    enabled: () => focusedComposerTarget()?.interrupt !== undefined,
    run: () => focusedComposerTarget()?.interrupt?.(),
  });
  useCommand({
    id: "composer.restore",
    title: text.restoreCommand,
    enabled: () => visibleComposerTarget()?.canRestore() === true,
    run: () => visibleComposerTarget()?.restore?.(),
  });
  return null;
}

interface ComposerTextAreaProps
  extends Omit<TextAreaProps, "className" | "label" | "hideLabel" | "rows" | "inputProps" | "inputRef" | "onPaste"> {
  readonly touch: boolean;
  /** The keys it answers, as `aria-keyshortcuts` writes them; the raw paste keys follow. */
  readonly keys: string;
  readonly label: string;
  readonly inputRef: RefObject<HTMLTextAreaElement | null>;
  readonly onPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly ghostOverlay?: ReactNode;
  /** A button at the end of its line (UI-2199). */
  readonly action?: ReactNode;
}

/** The text area of a composer (UI-060, UI-422), with optional ghost text overlay (UI-175). */
function ComposerTextArea({
  touch,
  keys,
  label,
  inputRef,
  onPaste,
  ghostOverlay,
  action,
  ...props
}: ComposerTextAreaProps) {
  return (
    <div className="omfp-compose__ghost-host">
      <TextArea
        {...props}
        className="omfp-compose__field"
        label={label}
        hideLabel
        rows={touch ? 1 : 2}
        inputRef={inputRef}
        inputProps={{
          ...testId("composer-input"),
          // Prose (UI-422): autocorrect, capitals, the spell check and the keyboard's suggestions on, which React Aria's
          // `Autocomplete` would turn off as for a search field (its `autocomplete="off"` reaches Android's keyboard as
          // "no suggestions", which also stops its autocorrect); the on-screen keyboard's Enter reads "enter" on a
          // touch screen, where it makes a new line (UI-421), else "send".
          autoCorrect: "on",
          autoCapitalize: "sentences",
          spellCheck: true,
          autoComplete: "on",
          enterKeyHint: touch ? "enter" : "send",
          "aria-keyshortcuts": `${keys} ${ariaKeys(rawPasteKeys())}`,
          onPaste,
        }}
      />
      {ghostOverlay}
      {action}
    </div>
  );
}

/**
 * The hints and buttons under the input; memoized with stable callbacks, so typing does not render them. The
 * actions in one order at the bar's end, the primary last (UI-480): attach, extra actions, Abort, the other send mode,
 * then the send button. Without keys (a touch screen, a phone: UI-1273) and in a tight composer (UI-481) Abort is an
 * icon and the send buttons have short labels; only without keys does it drop the key hints and chips.
 */
const ComposerActions = memo(function ComposerActions({
  lead,
  extraActions,
  abortable,
  showAbort,
  abortDisabled,
  keyless,
  tight,
  interruptHint,
  canRestore,
  mode,
  other,
  supportsSteer,
  sendLabel,
  sendLabelShort,
  sendDataMode,
  onAbort,
  onSend,
  onAttach,
  attachAccept,
  attachDisabled,
  sendDisabled,
  sendKeys,
  queueKeys: queueKeyList,
  newlineKey,
}: {
  lead?: ReactNode;
  extraActions?: ReactNode;
  abortable: boolean;
  showAbort: boolean;
  abortDisabled: boolean;
  keyless: boolean;
  tight: boolean;
  interruptHint: boolean;
  canRestore: boolean;
  mode: SendMode;
  other: SendMode | undefined;
  supportsSteer: boolean;
  sendLabel?: string;
  sendLabelShort?: string;
  sendDataMode?: string;
  onAbort: () => void;
  onSend: (mode: SendMode) => void;
  onAttach?: (files: readonly File[]) => void;
  attachAccept?: string;
  attachDisabled: boolean;
  sendDisabled: boolean;
  sendKeys?: readonly string[] | undefined;
  queueKeys?: readonly string[] | undefined;
  newlineKey: string;
}) {
  const short = keyless || tight;
  const labels = short ? text.sendShort : text.send;
  const label = (item: SendMode) =>
    item === "steer" && !supportsSteer ? (short ? text.nextShort : text.next) : labels[item];
  const primaryLabel =
    sendLabel !== undefined || sendLabelShort !== undefined
      ? short
        ? (sendLabelShort ?? sendLabel ?? label(mode))
        : (sendLabel ?? label(mode))
      : label(mode);
  const primaryKbd = keyless
    ? undefined
    : sendDataMode === "draft"
      ? keyLabel(preferredSendKey(sendKeys))
      : sendKey(mode, sendKeys, queueKeyList);
  return (
    <ComposerBar
      lead={lead}
      hints={
        keyless ? undefined : (
          <KeyHints
            abortable={abortable}
            interruptHint={interruptHint}
            canRestore={canRestore}
            newlineKey={newlineKey}
          />
        )
      }
    >
      {onAttach !== undefined && (
        <AttachmentPicker
          disabled={attachDisabled}
          {...(attachAccept === undefined ? {} : { accept: attachAccept })}
          onFiles={onAttach}
        />
      )}
      {extraActions}
      {showAbort && abortable && <AbortButton short={short} disabled={abortDisabled} onPress={onAbort} />}
      {other !== undefined && (
        <Button
          size="sm"
          kbd={keyless ? undefined : sendKey(other, sendKeys, queueKeyList)}
          data-testid="send-alternative"
          data-mode={other}
          isDisabled={sendDisabled}
          onPress={() => onSend(other)}
        >
          {label(other)}
        </Button>
      )}
      <Button
        type="button"
        variant={sendDisabled ? "secondary" : "primary"}
        size="sm"
        icon={<Icon name="arrow-up" />}
        kbd={primaryKbd}
        data-testid="send"
        data-mode={sendDataMode ?? mode}
        isDisabled={sendDisabled}
        onPress={() => onSend(mode)}
      >
        {primaryLabel}
      </Button>
    </ComposerBar>
  );
});

export interface ChatComposerProps {
  /** Current draft (text, images, paste chips, attached files). */
  readonly draft: Draft;
  /** Update the draft. */
  readonly onDraftChange: SetDraft;
  /** The window key `draft` is kept in, so {@link insertAtCaret} finds this composer's caret. */
  readonly slot?: WindowKey<Draft>;
  /** Send or queue the draft (`"prompt"`, `"steer"`, or `"follow-up"`). */
  readonly onSend: (mode: SendMode) => void;
  /** Whether the agent is working (enables Steer/Queue send modes and live queue-modifier preview). */
  readonly busy?: boolean;
  /** Whether the target supports live steering while busy (false labels the primary busy action "Next"). */
  readonly supportsSteer?: boolean;
  /** Whether there is running work or queued items to abort (shows Abort and enables Ctrl-C abort). */
  readonly abortable?: boolean;
  /** Show Abort in the composer bar when abortable (false when an activity row already shows Abort). */
  readonly showAbort?: boolean;
  /** Disable Abort (e.g. while an abort request is in flight). */
  readonly abortDisabled?: boolean;
  /** Called on Abort button press (and Ctrl-C abort unless `onInterruptAbort` overrides it). */
  readonly onAbort?: () => void;
  /** Override the abort action triggered by insert-mode `Ctrl-C` (e.g. abort without restoring queued items). */
  readonly onInterruptAbort?: () => void;
  /** Disable sending; defaults to `locked || isBlank(draft)`. */
  readonly sendDisabled?: boolean;
  /** Read-only locked state (e.g. while a draft thread is being created): blocks edits, pastes and attachments. */
  readonly locked?: boolean;
  /** Include queue bindings in `aria-keyshortcuts`, `data-busy`, and busy Steer/Queue preview. Default `true`. */
  readonly allowQueue?: boolean;
  /** Register `composer.interrupt` (`Ctrl-C`) and `composer.restore` (`u`). Default matches `allowQueue`. */
  readonly enableInterrupt?: boolean;
  /** Externally stored cleared draft for `Ctrl-C` / `u` restore; omit to store it in local component state. */
  readonly clearedDraft?: Draft | undefined;
  /** Update externally stored cleared draft. */
  readonly onClearedDraftChange?: (draft: Draft | undefined) => void;
  /** Synchronously read the latest draft for same-tick `Ctrl-C` checks. */
  readonly getCurrentDraft?: () => Draft;
  /** Attach files picked via `+`, pasted, or dropped onto the composer. Omit to hide the attachment button. */
  readonly onAttach?: (files: readonly File[]) => void;
  /** Optional `accept` filter on the attachment file picker (e.g. `"image/*"`). */
  readonly attachAccept?: string;
  /** Disable attaching files; defaults to `locked`. */
  readonly attachDisabled?: boolean;
  /** Placeholder text; defaults to OMFP's standard idle/busy/touch placeholder. */
  readonly placeholder?: string;
  /** Accessible label for the textarea; defaults to OMFP's standard composer label. */
  readonly label?: string;
  /** Custom primary send button label (e.g. "Start" for a new draft). */
  readonly sendLabel?: string;
  /** Custom short primary send button label for touch/tight layout. */
  readonly sendLabelShort?: string;
  /** Override `data-mode` on the primary send button (e.g. `"draft"`). */
  readonly sendDataMode?: string;
  /** Ref to the underlying `<textarea>`. */
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
  /** Rendered inside `<form>` above the composer box (destination banner, SendStatus, ActivityRow). */
  readonly before?: ReactNode | ((layout: { readonly tight: boolean; readonly keyless: boolean }) => ReactNode);
  /** Rendered inside the composer box after attachments/pastes and before the text area (e.g. ReferencePreview). */
  readonly belowAttachments?: ReactNode;
  /** Leading control in the composer bar (e.g. model/account switcher). */
  readonly lead?: ReactNode;
  /** Extra action controls rendered after the attachment picker and before Abort / Send. */
  readonly extraActions?: ReactNode;
  /** Wrap the text area (e.g. in React Aria `<Autocomplete>` with a completion menu). */
  readonly wrapInput?: (field: ReactNode, onInputChange: (value: string) => void) => ReactNode;
  /** Ghost text overlay rendered inside the text area host. */
  readonly ghostOverlay?: ReactNode;
  /** Whether a ghost completion is shown (for fallback key handling outside a frame). */
  readonly hasGhost?: boolean;
  /** Accept a shown ghost completion in fallback key handling outside a frame. */
  readonly onAcceptGhost?: (space: boolean, apply: (text: string) => void) => void;
  /** Whether a completion menu is currently open. */
  readonly completionsOpen?: boolean;
  /** Intercept keydown before default composer handling. Return `true` when handled. */
  readonly onKeyDownIntercept?: (
    event: KeyboardEvent<HTMLElement>,
    input: HTMLTextAreaElement,
    helpers: { readonly onChange: (value: string) => void },
  ) => boolean;
  /** Readline `Ctrl-p` / `Ctrl-n` boundary hook (e.g. prompt history). */
  readonly onLineStep?: (direction: "up" | "down") => boolean;
  /** Called on user text edits. */
  readonly onTyped?: (value: string) => void;
  /** Forwarded to `<form onSelect>`. */
  readonly onSelect?: (event: SyntheticEvent) => void;
  /** Called when the text area gains or loses focus. */
  readonly onFocusChange?: (focused: boolean) => void;
  /** Custom `Esc` leave handler; defaults to blurring and focusing nearest visible transcript or `view.focus`. */
  readonly onLeave?: () => void;
  /** Optional `data-*` attributes applied to the `<form>`. */
  readonly formData?: Readonly<Record<`data-${string}`, string | boolean | undefined>>;
}

/**
 * The shared OMFP composer element (UI-060..064, UI-148, UI-172, UI-421, UI-480, UI-760, UI-1987).
 * Built-in local chats and custom/peer chat widgets both render this element so keymap bindings, readline editing,
 * modifier preview, paste chips, attachments and touch/phone responsiveness never diverge.
 */
export function ChatComposer({
  draft,
  onDraftChange,
  slot,
  onSend,
  busy = false,
  supportsSteer = true,
  abortable = false,
  showAbort = true,
  abortDisabled = false,
  onAbort,
  onInterruptAbort,
  sendDisabled,
  locked = false,
  allowQueue = true,
  enableInterrupt = allowQueue,
  clearedDraft,
  onClearedDraftChange,
  getCurrentDraft,
  onAttach,
  attachAccept,
  attachDisabled,
  placeholder,
  label = text.label,
  sendLabel,
  sendLabelShort,
  sendDataMode,
  inputRef: externalInputRef,
  before,
  belowAttachments,
  lead,
  extraActions,
  wrapInput,
  ghostOverlay,
  hasGhost = false,
  onAcceptGhost,
  completionsOpen = false,
  onKeyDownIntercept,
  onLineStep,
  onTyped,
  onSelect,
  onFocusChange,
  onLeave,
  formData,
}: ChatComposerProps) {
  const host = useHost();
  const announce = useAnnounce();
  const clock = useClock();
  const internalInputRef = useRef<HTMLTextAreaElement>(null);
  const inputRef = externalInputRef ?? internalInputRef;
  const box = useRef<HTMLFormElement>(null);
  const tight = useWidthClass(box, (width, rem) => width > 0 && width < TIGHT_BELOW_REM * rem);
  const touch = useTouchTyping();
  const fingers = useCoarsePointer();
  const [layout] = useWindowState(FRAME_LAYOUT);
  const keyless = touch || layout === "mobile";
  const [insert, setInsert] = useState(false);
  const [queueHeld, setQueueHeld] = useState(false);
  const [localCleared, setLocalCleared] = useState<Draft | undefined>(undefined);
  const cleared = onClearedDraftChange !== undefined ? clearedDraft : localCleared;
  const setCleared = onClearedDraftChange ?? setLocalCleared;
  const lastInterrupt = useRef<number | undefined>(undefined);
  const [interruptHint, setInterruptHint] = useState(false);

  const pastes = usePastes(draft, onDraftChange, inputRef);
  const composerBindings = useComposerBindings();

  const effectiveSendDisabled = sendDisabled ?? (locked || isBlank(draft));
  const effectiveAttachDisabled = attachDisabled ?? locked;
  const mode: SendMode = allowQueue ? sendMode(busy, queueHeld) : "prompt";
  const other = allowQueue ? alternative(mode) : undefined;
  const sendSlot = slot === undefined ? NO_PENDING_SEND : pendingSendKey(slot);
  const [pendingSend] = useWindowState(sendSlot);

  useEffect(() => {
    if (slot === undefined || pendingSend === undefined) return;
    if (pendingSend !== draft) {
      if (host.window.get(slot) !== pendingSend) {
        host.window.set(sendSlot, undefined);
      }
      return;
    }
    host.window.set(sendSlot, undefined);
    if (!locked && !effectiveSendDisabled) {
      onSend(sendMode(allowQueue && busy, false));
    }
  }, [slot, sendSlot, pendingSend, draft, locked, effectiveSendDisabled, allowQueue, busy, onSend, host.window]);

  const typed = (value: string) => {
    pastes.onChange(value);
    lastInterrupt.current = undefined;
    setInterruptHint(false);
    onTyped?.(value);
  };

  const defaultLeave = () => {
    const input = inputRef.current;
    input?.blur();
    const transcript = nearestTranscript(input);
    if (transcript === undefined) {
      host.commands.run("view.focus");
    } else {
      transcript.focus();
    }
  };
  const leave = onLeave ?? defaultLeave;

  const interrupt = () => {
    const now = clock.now();
    const current = getCurrentDraft?.() ?? latest.current.draft;
    if (interruptAction(current, now, lastInterrupt.current) === "clear") {
      lastInterrupt.current = now;
      setCleared(current);
      onDraftChange(() => EMPTY_DRAFT);
      setInterruptHint(true);
      announce(strings.chat.announce.draftCleared);
      return;
    }
    lastInterrupt.current = undefined;
    setInterruptHint(false);
    if (abortable) {
      (onInterruptAbort ?? onAbort)?.();
    }
  };

  const restore = () => {
    const saved = latest.current.cleared;
    if (saved !== undefined) {
      lastInterrupt.current = undefined;
      setInterruptHint(false);
      onDraftChange((previous) => restoreCleared(previous, saved));
      setCleared(undefined);
    }
  };

  useEffect(() => {
    if (!interruptHint) {
      return undefined;
    }
    return clock.every(INTERRUPT_WINDOW_MS / 4, () => {
      const since = lastInterrupt.current;
      if (since === undefined || clock.now() - since > INTERRUPT_WINDOW_MS) {
        setInterruptHint(false);
      }
    });
  }, [clock, interruptHint]);

  useLineKeys(inputRef, typed, draft.pastes, onLineStep);

  const latest = useRef({
    slot,
    draft,
    cleared,
    onChange: pastes.onChange,
    onSend,
    onAbort,
    onAttach,
    leave,
    interrupt,
    restore,
    busy,
    touch,
    locked,
    enableInterrupt,
  });
  latest.current = {
    slot,
    draft,
    cleared,
    onChange: pastes.onChange,
    onSend,
    onAbort,
    onAttach,
    leave,
    interrupt,
    restore,
    busy,
    touch,
    locked,
    enableInterrupt,
  };

  const sendLatest = useCallback((chosen: SendMode) => latest.current.onSend(chosen), []);
  const abortLatest = useCallback(() => latest.current.onAbort?.(), []);
  const attachLatest = useCallback((files: readonly File[]) => latest.current.onAttach?.(files), []);

  const keepCaret = useCallback(() => {
    const input = inputRef.current;
    const { slot } = latest.current;
    if (input !== null && slot !== undefined) {
      const { value, selectionStart, selectionEnd } = input;
      host.window.set(keptCaretKey(slot), { text: value, start: selectionStart, end: selectionEnd });
    }
  }, [host.window, inputRef]);
  // A field removed with the focus in it, as when keys switch the chat, hears no blur.
  useLayoutEffect(
    () => () => {
      if (inputRef.current === document.activeElement) keepCaret();
    },
    [inputRef, keepCaret],
  );

  useEffect(() => {
    const target: ComposerCommandTarget = {
      input: () => inputRef.current,
      edits: (window, kept) => window === host.window && latest.current.slot?.name === kept.name,
      onChange: (value) => latest.current.onChange(value),
      send: (chosen) => latest.current.onSend(chosen),
      leave: () => latest.current.leave(),
      busy: () => latest.current.busy,
      touch: () => latest.current.touch,
      locked: () => latest.current.locked,
      interrupt: enableInterrupt ? () => latest.current.interrupt() : undefined,
      canRestore: () => latest.current.enableInterrupt && latest.current.cleared !== undefined,
      restore: enableInterrupt ? () => latest.current.restore() : undefined,
      activeKey: undefined,
    };
    composerTargets.add(target);
    return () => {
      composerTargets.delete(target);
    };
  }, [host.window, inputRef, enableInterrupt]);

  useCommand({
    id: "composer.focus",
    title: text.focus,
    enabled: () => visibleComposerTarget() !== undefined,
    run: () => visibleComposerTarget()?.input()?.focus(),
  });
  useCommand({
    id: "focus.leave",
    title: text.leave,
    scope: "composer",
    enabled: () => focusedComposerTarget() !== undefined,
    run: () => focusedComposerTarget()?.leave(),
  });
  useCommand({
    id: "composer.send",
    title: text.sendCommand,
    scope: "composer",
    enabled: () => {
      const target = focusedComposerTarget();
      if (target === undefined) return false;
      if (target.touch() && isTouchNewlineEnter(target.activeKey)) return false;
      return true;
    },
    run: () => {
      const target = focusedComposerTarget();
      if (target === undefined || target.activeKey?.repeat || target.locked()) return;
      target.send(sendMode(target.busy(), false));
    },
  });
  useCommand({
    id: "composer.queue",
    title: text.queueCommand,
    scope: "composer",
    enabled: () => {
      const target = focusedComposerTarget();
      if (target === undefined) return false;
      if (target.touch() && isTouchNewlineEnter(target.activeKey)) return false;
      if (!target.busy() && isPlainCtrlQ(target.activeKey)) return false;
      return true;
    },
    run: () => {
      const target = focusedComposerTarget();
      if (target === undefined || target.activeKey?.repeat || target.locked()) return;
      target.send(sendMode(target.busy(), true));
    },
  });
  useCommand({
    id: "composer.newline",
    title: text.newlineCommand,
    scope: "composer",
    enabled: () => focusedComposerTarget() !== undefined,
    run: () => {
      const target = focusedComposerTarget();
      const input = target?.input() ?? null;
      if (target === undefined || input === null || target.locked()) return;
      insertText(input, "\n", target.onChange);
    },
  });

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (files.length > 0 && onAttach !== undefined) {
      event.preventDefault();
      if (!effectiveAttachDisabled) {
        onAttach(files);
      }
      return;
    }
    if (!locked) {
      pastes.onPaste(event);
    }
  };

  const pasteText = (pasted: string) => {
    const input = inputRef.current;
    if (input === null) return;
    // A button pressed with a key has the focus, and goes once the box has text.
    if (box.current?.contains(document.activeElement)) input.focus();
    if (!pastes.take(pasted, input)) insertText(input, normalizePaste(pasted), typed);
  };

  const handleDrop = (event: DragEvent<HTMLFormElement>) => {
    if (onAttach === undefined) return;
    event.preventDefault();
    if (!effectiveAttachDisabled) {
      onAttach([...event.dataTransfer.files]);
    }
  };

  const handleKeyDownCapture = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== inputRef.current || event.nativeEvent.isComposing) {
      return;
    }
    const modifiers = modifiersOf(event);
    recordComposerKey(inputRef.current, { key: event.key, modifiers, repeat: event.repeat });
    pastes.onKeyDown(event, modifiers);
    if (allowQueue) {
      setQueueHeld(composerQueueModifier(modifiers, composerBindings.queueKeys));
    }
    if (onKeyDownIntercept?.(event, inputRef.current, { onChange: pastes.onChange }) === true) {
      return;
    }
    if (composerBindings.bindings !== undefined) {
      // When the completion menu is open and did not claim Enter (modified Enter or no highlighted option), run the
      // active insert-mode binding before React Aria's Autocomplete can consume Enter (UI-1987).
      if (completionsOpen && event.key === "Enter") {
        event.stopPropagation();
        const token = keyToken(event.nativeEvent);
        const binding =
          token === undefined
            ? undefined
            : composerBindings.bindings.find((b) => b.mode === "insert" && b.keys === token);
        if (binding !== undefined) {
          const args = binding.args ?? [];
          const command = host.commands.resolve(binding.command, scopesAt(inputRef.current), args);
          if (command !== undefined && (binding.source !== "palette" || presetOf(command) !== undefined)) {
            event.preventDefault();
            void command.run(args);
          }
        }
      }
      return;
    }
    composerKey(event, inputRef.current, {
      busy: allowQueue && busy,
      touch,
      ghost: hasGhost,
      onChange: pastes.onChange,
      send: onSend,
      leave,
      accept: (space) => {
        if (!locked) {
          onAcceptGhost?.(space, pastes.onChange);
        }
      },
    });
  };

  const effectivePlaceholder =
    placeholder ??
    (layout === "mobile"
      ? text.label
      : busy
        ? supportsSteer
          ? keyless
            ? text.placeholderBusyTouch
            : text.placeholderBusy
          : keyless
            ? text.placeholderBusyQueueTouch
            : text.placeholderBusyQueue
        : text.placeholderIdle);

  const ariaKeyList = composerAriaKeys(
    composerBindings.sendKeys,
    allowQueue ? composerBindings.queueKeys : undefined,
    composerBindings.newlineKeys,
    allowQueue,
  );

  const textArea = (
    <ComposerTextArea
      touch={touch}
      keys={ariaKeyList}
      label={label}
      placeholder={effectivePlaceholder}
      {...(wrapInput === undefined ? { value: draft.text, onChange: typed } : {})}
      onFocus={() => {
        setInsert(true);
        onFocusChange?.(true);
      }}
      onBlur={() => {
        keepCaret();
        setQueueHeld(false);
        setInsert(false);
        onFocusChange?.(false);
      }}
      isReadOnly={locked}
      inputRef={inputRef}
      onPaste={handlePaste}
      {...(ghostOverlay === undefined ? {} : { ghostOverlay })}
      action={
        fingers &&
        !locked &&
        draft.text === "" && (
          <PasteButton onText={pasteText} onImages={effectiveAttachDisabled ? undefined : onAttach} />
        )
      }
    />
  );

  return (
    <form
      ref={box}
      className="omfp-composer"
      data-testid="composer"
      {...(allowQueue ? { "data-busy": busy } : {})}
      data-touch={touch || undefined}
      data-phone={layout === "mobile" || undefined}
      data-tight={tight || undefined}
      {...formData}
      {...{ [SCOPE_ATTRIBUTE]: "composer" }}
      {...(onSelect === undefined ? {} : { onSelect })}
      onSubmit={(event) => {
        event.preventDefault();
        onSend(mode);
      }}
      onDragOver={(event) => event.preventDefault()}
      onDrop={handleDrop}
      onKeyDownCapture={handleKeyDownCapture}
      {...(allowQueue
        ? {
            onKeyUpCapture: (event: KeyboardEvent<HTMLElement>) =>
              setQueueHeld(composerQueueModifier(modifiersOf(event), composerBindings.queueKeys)),
          }
        : {})}
    >
      {enableInterrupt && <InterruptCommands />}
      {typeof before === "function" ? before({ tight, keyless }) : before}
      <KitComposer mode={insert ? "insert" : "normal"}>
        {(draft.images.length > 0 || draft.files !== undefined) && (
          <Attachments draft={draft} setDraft={onDraftChange} locked={locked} />
        )}
        {draft.pastes.length > 0 && (
          <PasteChips draft={draft} setDraft={onDraftChange} inputRef={inputRef} locked={locked} />
        )}
        {belowAttachments}
        {wrapInput !== undefined ? wrapInput(textArea, typed) : textArea}
        <ComposerActions
          lead={lead}
          extraActions={extraActions}
          abortable={abortable}
          showAbort={showAbort}
          abortDisabled={abortDisabled}
          keyless={keyless}
          tight={tight}
          interruptHint={interruptHint}
          canRestore={cleared !== undefined}
          mode={mode}
          other={other}
          supportsSteer={supportsSteer}
          {...(sendLabel === undefined ? {} : { sendLabel })}
          {...(sendLabelShort === undefined ? {} : { sendLabelShort })}
          {...(sendDataMode === undefined ? {} : { sendDataMode })}
          onAbort={abortLatest}
          onSend={sendLatest}
          {...(onAttach === undefined ? {} : { onAttach: attachLatest })}
          {...(attachAccept === undefined ? {} : { attachAccept })}
          attachDisabled={effectiveAttachDisabled}
          sendDisabled={effectiveSendDisabled}
          sendKeys={composerBindings.sendKeys}
          queueKeys={allowQueue ? composerBindings.queueKeys : undefined}
          newlineKey={preferredNewlineKey(composerBindings.newlineKeys)}
        />
      </KitComposer>
    </form>
  );
}
