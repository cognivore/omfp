/** L3: `ChatComposer` in `omfp/sdk` — shared composer element for local and custom/peer chats. */

import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { createKeyHandler } from "../../src/keymap/handler.ts";
import { mergeBindings } from "../../src/keymap/keymap.ts";
import {
  ChatComposer,
  type Draft,
  draftKey,
  EMPTY_DRAFT,
  focusComposer,
  insertAtCaret,
  KEYMAP_BINDINGS,
  type OmfpHost,
  OmfpProvider,
  promptText,
  type SendMode,
  SendStatus,
  useWindowState,
} from "../../src/sdk/index.ts";
import { DEFAULT_BINDINGS } from "../support/fixtures.ts";
import { renderWithHost, testHost } from "../support/host.tsx";
import { PointerMedia } from "../support/pointer.ts";

let removeKeymap: (() => void) | undefined;

afterEach(() => {
  removeKeymap?.();
  removeKeymap = undefined;
  cleanup();
});

function installKeymap(host: OmfpHost, bindings = DEFAULT_BINDINGS): void {
  act(() => {
    host.window.set(KEYMAP_BINDINGS, bindings);
  });
  const handler = createKeyHandler({ bindings, commands: host.commands, now: () => performance.now() });
  document.addEventListener("keydown", handler);
  removeKeymap = () => document.removeEventListener("keydown", handler);
}

function press(key: string, init: KeyboardEventInit = {}): void {
  act(() => {
    fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
  });
}

function Harness({
  busy = false,
  abortable = false,
  supportsSteer = true,
  initial = EMPTY_DRAFT,
  onSend,
  onAbort,
  onAttach,
  label,
  testIdPrefix,
}: {
  busy?: boolean;
  abortable?: boolean;
  supportsSteer?: boolean;
  initial?: Draft;
  onSend: (mode: SendMode, text: string) => void;
  onAbort?: () => void;
  onAttach?: (files: readonly File[]) => void;
  label?: string;
  testIdPrefix?: string;
}) {
  const [draft, setDraft] = useState<Draft>(initial);
  return (
    <div {...(testIdPrefix === undefined ? {} : { "data-testid": testIdPrefix })}>
      <ChatComposer
        draft={draft}
        onDraftChange={setDraft}
        onSend={(mode) => {
          onSend(mode, promptText(draft));
          setDraft(EMPTY_DRAFT);
        }}
        busy={busy}
        abortable={abortable}
        supportsSteer={supportsSteer}
        {...(onAbort === undefined ? {} : { onAbort })}
        {...(onAttach === undefined ? {} : { onAttach })}
        {...(label === undefined ? {} : { label })}
        before={<SendStatus waiting={undefined} notice={undefined} />}
      />
    </div>
  );
}

describe("ChatComposer (omfp/sdk)", () => {
  test("follows live KEYMAP_BINDINGS overrides (Shift-Enter newline, Ctrl-Shift-Enter queue) and previews Queue on modifier hold", async () => {
    const sent: Array<{ mode: SendMode; text: string }> = [];
    const { host } = renderWithHost(<Harness busy abortable onSend={(mode, text) => sent.push({ mode, text })} />);
    const bindings = mergeBindings(
      DEFAULT_BINDINGS,
      [
        { mode: "insert", keys: "Shift-Enter", command: "composer.newline" },
        { mode: "insert", keys: "Ctrl-Shift-Enter", command: "composer.queue" },
      ],
      "init:user",
    );
    installKeymap(host, bindings);

    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    act(() => {
      input.focus();
    });
    await userEvent.type(input, "line1");
    press("Enter", { shiftKey: true });
    expect(input.value).toBe("line1\n");
    expect(sent).toEqual([]);

    // Holding Ctrl+Shift previews Queue on the primary send button.
    const sendButton = screen.getByTestId("send");
    expect(sendButton.getAttribute("data-mode")).toBe("steer");
    press("Shift", { ctrlKey: true, shiftKey: true });
    expect(sendButton.getAttribute("data-mode")).toBe("follow-up");

    press("Enter", { ctrlKey: true, shiftKey: true });
    expect(sent).toEqual([{ mode: "follow-up", text: "line1" }]);
    expect(input.value).toBe("");
  });

  test("supports readline editing, Ctrl-c draft clear with u restore, and second Ctrl-c abort", async () => {
    const aborts: number[] = [];
    const { host } = renderWithHost(<Harness busy abortable onSend={() => {}} onAbort={() => aborts.push(1)} />);
    installKeymap(host);

    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    act(() => {
      input.focus();
    });
    await userEvent.type(input, "hello world");

    // Ctrl-a moves to start, Ctrl-k kills to end, Ctrl-y yanks back.
    press("a", { ctrlKey: true });
    expect(input.selectionStart).toBe(0);
    press("k", { ctrlKey: true });
    expect(input.value).toBe("");
    press("y", { ctrlKey: true });
    expect(input.value).toBe("hello world");

    // First Ctrl-c clears the draft; Esc leaves to normal mode; u restores it.
    press("c", { ctrlKey: true });
    expect(input.value).toBe("");
    expect(aborts).toHaveLength(0);
    press("Escape");
    expect(document.activeElement).not.toBe(input);
    press("u");
    expect(input.value).toBe("hello world");

    // Focusing again via `i` in normal mode, then two Ctrl-c presses abort.
    press("i");
    expect(document.activeElement).toBe(input);
    press("c", { ctrlKey: true });
    expect(input.value).toBe("");
    press("c", { ctrlKey: true });
    expect(aborts).toHaveLength(1);
  });

  test("with a hidden composer and a visible composer both mounted, normal-mode i and u target the visible one", async () => {
    const hiddenSent: string[] = [];
    const visibleSent: string[] = [];
    const { host } = renderWithHost(
      <>
        <div hidden>
          <Harness testIdPrefix="hidden-tab" label="Hidden chat" onSend={(_m, t) => hiddenSent.push(t)} />
        </div>
        <div>
          <Harness testIdPrefix="visible-tab" label="Peer chat" onSend={(_m, t) => visibleSent.push(t)} />
        </div>
      </>,
    );
    installKeymap(host);

    const hiddenInput = screen.getByLabelText("Hidden chat") as HTMLTextAreaElement;
    const visibleInput = screen.getByLabelText("Peer chat") as HTMLTextAreaElement;
    // Simulate real browser checkVisibility() for the hidden ancestor.
    hiddenInput.checkVisibility = () => false;
    visibleInput.checkVisibility = () => true;

    press("i");
    expect(document.activeElement).toBe(visibleInput);

    await userEvent.type(visibleInput, "for peer");
    press("c", { ctrlKey: true });
    expect(visibleInput.value).toBe("");
    press("Escape");
    press("u");
    expect(visibleInput.value).toBe("for peer");
    expect(hiddenInput.value).toBe("");

    press("i");
    press("Enter");
    expect(visibleSent).toEqual(["for peer"]);
    expect(hiddenSent).toEqual([]);
  });
});

const HERE = draftKey("here");
const TEXT = "Please check the tests";
/** Before `check`. */
const MIDDLE = "Please ".length;

/** A chat's composer over its window slot, which outlives it, beside a button that takes the focus as a mic does. */
function Chat({
  locked = false,
  busy = false,
  sendDisabled,
  onSend,
}: {
  locked?: boolean;
  busy?: boolean;
  sendDisabled?: boolean;
  onSend?: (text: string, mode: string) => void;
}) {
  const [draft, setDraft] = useWindowState(HERE);
  return (
    <>
      <ChatComposer
        slot={HERE}
        draft={draft}
        onDraftChange={setDraft}
        busy={busy}
        locked={locked}
        {...(sendDisabled === undefined ? {} : { sendDisabled })}
        onSend={(mode) => {
          onSend?.(draft.text, mode);
          setDraft(() => EMPTY_DRAFT);
        }}
      />
      <button type="button" data-testid="mic">
        mic
      </button>
    </>
  );
}

describe("insertAtCaret (omfp/sdk)", () => {
  const field = () => screen.getByTestId("composer-input") as HTMLTextAreaElement;
  const caret = () => [field().selectionStart, field().selectionEnd];
  const focused = () => document.activeElement?.getAttribute("data-testid");
  const toMic = () => act(() => screen.getByTestId("mic").focus());

  /** The chat with `TEXT` typed and `start..end` selected in it, the focus still in the field. */
  function typedChat(start: number, end = start) {
    const test = testHost();
    test.host.window.set(HERE, { ...EMPTY_DRAFT, text: TEXT });
    const { host, view } = renderWithHost(<Chat />, test);
    act(() => {
      field().focus();
      field().setSelectionRange(start, end);
    });
    const say = (words: string) => act(() => insertAtCaret(host, HERE, words));
    const show = (chat: React.ReactNode) => view.rerender(<OmfpProvider host={host}>{chat}</OmfpProvider>);
    return { host, say, show, text: () => host.window.get(HERE).text };
  }

  // spec: UI-2175
  test("puts the text where the caret was left, takes the focus and leaves the caret after it", () => {
    const { say, text } = typedChat(MIDDLE);
    toMic();
    say("carefully");
    expect([text(), field().value]).toEqual(["Please carefully check the tests", "Please carefully check the tests"]);
    expect(focused()).toBe("composer-input");
    expect(caret()).toEqual(["Please carefully".length, "Please carefully".length]);
    toMic();
    say("and slowly");
    expect(text()).toBe("Please carefully and slowly check the tests");
  });

  // spec: UI-2175
  test("replaces the selection, and goes at the end of a text nobody put a caret in", () => {
    const { say, text } = typedChat(MIDDLE, "Please check".length);
    say("run");
    expect(text()).toBe("Please run the tests");
    cleanup();
    const test = testHost();
    test.host.window.set(HERE, { ...EMPTY_DRAFT, text: TEXT });
    renderWithHost(<Chat />, test);
    act(() => insertAtCaret(test.host, HERE, "today"));
    expect(test.host.window.get(HERE).text).toBe("Please check the tests today");
  });

  // spec: UI-2175
  test("a chat left meanwhile gets the text where its caret was, one dictation after the other", () => {
    const { host, say, show, text } = typedChat(MIDDLE);
    // Switched by keys, so the field goes with the focus still in it.
    show(<p>another chat</p>);
    say("carefully");
    say("and slowly");
    expect(text()).toBe("Please carefully and slowly check the tests");
    show(<Chat />);
    act(() => insertAtCaret(host, HERE, "but soon"));
    expect(field().value).toBe("Please carefully and slowly but soon check the tests");
  });

  // spec: UI-2175
  test("a message on its way takes the text into its draft: the field is read-only", () => {
    const { say, show, text } = typedChat(MIDDLE);
    toMic();
    show(<Chat locked />);
    say("carefully");
    expect(text()).toBe("Please carefully check the tests");
    expect(focused()).toBe("mic");
  });

  // spec: UI-2175
  test("a hidden composer takes the text without the focus", () => {
    const { say, text } = typedChat(MIDDLE);
    toMic();
    field().checkVisibility = () => false;
    say("carefully");
    expect(text()).toBe("Please carefully check the tests");
    expect(focused()).toBe("mic");
  });

  // spec: UI-2175
  test("a touch screen keeps its keyboard down: no focus unless the field has it", () => {
    const pointer = new PointerMedia(true);
    try {
      const { say, text } = typedChat(MIDDLE);
      toMic();
      say("carefully");
      say("and slowly");
      expect(text()).toBe("Please carefully and slowly check the tests");
      expect(focused()).toBe("mic");
      act(() => {
        field().focus();
        field().setSelectionRange(0, 0);
      });
      say("Now");
      expect(text()).toBe("Now Please carefully and slowly check the tests");
      expect(focused()).toBe("composer-input");
    } finally {
      pointer.restore();
    }
  });

  // spec: UI-2175
  test("an attachment added meanwhile keeps the caret; another text has none, so its end is used", () => {
    const { host, say, text } = typedChat(MIDDLE);
    toMic();
    const image = { type: "image", data: "", mimeType: "image/png" } as const;
    act(() => host.window.set(HERE, (draft) => ({ ...draft, images: [image] })));
    say("carefully");
    expect([text(), host.window.get(HERE).images.length]).toEqual(["Please carefully check the tests", 1]);
    toMic();
    act(() => host.window.set(HERE, (draft) => ({ ...draft, text: "A longer message put back" })));
    say("too");
    expect(text()).toBe("A longer message put back too");
    // The same before the field, focused, shows the change.
    act(() => {
      host.window.set(HERE, (draft) => ({ ...draft, text: "Restored" }));
      insertAtCaret(host, HERE, "message");
    });
    expect([text(), field().value]).toEqual(["Restored message", "Restored message"]);
  });

  // spec: UI-2175
  test("while a dialog keeps the focus, the text goes into the draft, not into the dialog's field", () => {
    const { say, text, show } = typedChat(MIDDLE);
    show(
      <>
        <Chat />
        <input data-testid="dialog" />
      </>,
    );
    const dialog = screen.getByTestId("dialog") as HTMLInputElement;
    act(() => dialog.focus());
    const contain = () => dialog.focus();
    document.addEventListener("focusin", contain);
    // As a browser does: it types where the focus is.
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: (_command: string, _ui: boolean, words: string) => {
        const active = document.activeElement as HTMLInputElement;
        active.value += words;
        return true;
      },
    });
    try {
      say("carefully");
      expect([text(), dialog.value]).toEqual(["Please carefully check the tests", ""]);
    } finally {
      document.removeEventListener("focusin", contain);
      Reflect.deleteProperty(document, "execCommand");
    }
  });

  // spec: UI-2175
  test("another chat's text leaves the shown composer alone, even over the same draft", () => {
    const { host, text } = typedChat(MIDDLE);
    const there = draftKey("there");
    act(() => {
      host.window.set(there, { ...EMPTY_DRAFT, text: TEXT });
      insertAtCaret(host, there, "over there");
    });
    expect([text(), host.window.get(there).text]).toEqual([TEXT, "Please check the tests over there"]);
    expect([focused(), ...caret()]).toEqual(["composer-input", MIDDLE, MIDDLE]);
  });

  // spec: UI-2193
  test("insertAtCaret with send submits the inserted draft (idle prompt and busy steer)", () => {
    const sent: [string, string][] = [];
    const test = testHost();
    const { host, view } = renderWithHost(<Chat onSend={(body, mode) => sent.push([body, mode])} />, test);
    toMic();
    act(() => insertAtCaret(host, HERE, "Ship it now", { send: true }));
    expect([sent, host.window.get(HERE).text]).toEqual([[["Ship it now", "prompt"]], ""]);

    view.rerender(
      <OmfpProvider host={host}>
        <Chat busy onSend={(body, mode) => sent.push([body, mode])} />
      </OmfpProvider>,
    );
    act(() => host.window.set(HERE, { ...EMPTY_DRAFT, text: "Please check" }));
    toMic();
    act(() => insertAtCaret(host, HERE, "the logs", { send: true }));
    expect([sent, host.window.get(HERE).text]).toEqual([
      [
        ["Ship it now", "prompt"],
        ["Please check the logs", "steer"],
      ],
      "",
    ]);
  });

  // spec: UI-2193, UI-2175
  test("insertAtCaret with send on a touch screen sends without focusing the composer", () => {
    const pointer = new PointerMedia(true);
    try {
      const sent: [string, string][] = [];
      const test = testHost();
      const { host } = renderWithHost(<Chat onSend={(body, mode) => sent.push([body, mode])} />, test);
      toMic();
      act(() => insertAtCaret(host, HERE, "Sent from phone", { send: true }));
      expect([sent, host.window.get(HERE).text, focused()]).toEqual([[["Sent from phone", "prompt"]], "", "mic"]);
    } finally {
      pointer.restore();
    }
  });

  // spec: UI-2193
  test("insertAtCaret with send keeps the draft unsent when locked, disabled, or left behind", () => {
    const sent: [string, string][] = [];
    const test = testHost();
    const { host, view } = renderWithHost(<Chat locked onSend={(body, mode) => sent.push([body, mode])} />, test);
    act(() => insertAtCaret(host, HERE, "while locked", { send: true }));
    expect([sent, host.window.get(HERE).text]).toEqual([[], "while locked"]);
    // Unlocking later must not unexpectedly send the earlier dictation.
    view.rerender(
      <OmfpProvider host={host}>
        <Chat onSend={(body, mode) => sent.push([body, mode])} />
      </OmfpProvider>,
    );
    expect([sent, host.window.get(HERE).text]).toEqual([[], "while locked"]);

    // Disabled composer: stays in draft, never sends once re-enabled.
    act(() => host.window.set(HERE, EMPTY_DRAFT));
    view.rerender(
      <OmfpProvider host={host}>
        <Chat sendDisabled onSend={(body, mode) => sent.push([body, mode])} />
      </OmfpProvider>,
    );
    act(() => insertAtCaret(host, HERE, "while offline", { send: true }));
    expect([sent, host.window.get(HERE).text]).toEqual([[], "while offline"]);
    view.rerender(
      <OmfpProvider host={host}>
        <Chat onSend={(body, mode) => sent.push([body, mode])} />
      </OmfpProvider>,
    );
    expect([sent, host.window.get(HERE).text]).toEqual([[], "while offline"]);

    // Left behind (unmounted): stays in draft, never sends upon returning.
    act(() => host.window.set(HERE, EMPTY_DRAFT));
    view.rerender(
      <OmfpProvider host={host}>
        <p>another chat</p>
      </OmfpProvider>,
    );
    act(() => insertAtCaret(host, HERE, "left behind", { send: true }));
    expect([sent, host.window.get(HERE).text]).toEqual([[], "left behind"]);
    view.rerender(
      <OmfpProvider host={host}>
        <Chat onSend={(body, mode) => sent.push([body, mode])} />
      </OmfpProvider>,
    );
    expect([sent, host.window.get(HERE).text]).toEqual([[], "left behind"]);
  });

  // spec: UI-2194
  test("focusComposer gives a shown composer the focus where its caret was, and no other one", () => {
    const { host, text } = typedChat(MIDDLE);
    toMic();
    act(() => focusComposer(host, draftKey("there")));
    expect(focused()).toBe("mic");
    act(() => focusComposer(host, HERE));
    expect([focused(), ...caret(), text()]).toEqual(["composer-input", MIDDLE, MIDDLE, TEXT]);
  });

  // spec: UI-2194
  test("focusComposer keeps a touch screen's keyboard down", () => {
    const pointer = new PointerMedia(true);
    try {
      const { host } = typedChat(MIDDLE);
      toMic();
      act(() => focusComposer(host, HERE));
      expect(focused()).toBe("mic");
    } finally {
      pointer.restore();
    }
  });
});
