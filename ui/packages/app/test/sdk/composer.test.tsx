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
  EMPTY_DRAFT,
  KEYMAP_BINDINGS,
  type OmfpHost,
  promptText,
  type SendMode,
  SendStatus,
} from "../../src/sdk/index.ts";
import { DEFAULT_BINDINGS } from "../support/fixtures.ts";
import { renderWithHost } from "../support/host.tsx";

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
