/** L4: `:copy` in the transcript (UI-790): the focused message, else the whole conversation. */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ThreadEvent } from "@omfp/core";
import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { conversationActions, ERRORS, SELECTED_THREAD, SUCCESSES } from "../../../src/sdk/index.ts";
import { MESSAGE_TARGET } from "../../../src/sdk/keys.ts";
import { applyLaunch } from "../../../src/sdk/launch.ts";
import { TranscriptWidget } from "../../../src/widgets/chat/index.ts";
import { thread } from "../../support/fixtures.ts";
import { fixtureEvents, isEvent } from "./fixtures.ts";
import { ManualClock, renderThread, THREAD } from "./harness.tsx";
import { fakeLayout, pagedLayout } from "./layout.ts";

let restoreLayout: () => void = () => {};
beforeEach(() => {
  restoreLayout = fakeLayout();
});
afterEach(() => {
  cleanup();
  restoreLayout();
});

const HISTORY: ThreadEvent[] = [
  {
    kind: "history",
    session: { session_id: "s", resumed: true },
    messages: [
      { role: "user", content: "first question", timestamp: 1 },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "easy" },
          { type: "text", text: "first **answer**" },
        ],
        timestamp: 2,
      },
    ],
  } as ThreadEvent,
];

describe(":copy in the transcript", () => {
  // spec: UI-2144
  test("fast consecutive presses confirm in place without covering the next button", async () => {
    const clock = new ManualClock(0);
    const { host } = renderThread(<TranscriptWidget />, HISTORY, clock);
    for (const button of screen.getAllByTestId("copy-message-text")) {
      fireEvent.click(button);
      await waitFor(() => expect(button.dataset.copied).toBe("true"));
    }
    expect(host.window.get(SUCCESSES)).toHaveLength(0);
    act(() => clock.advance(2000));
    expect(document.querySelector("[data-copied=true]")).toBeNull();
  });

  // spec: UI-2144
  test("a live reply offers its text immediately and its link only after saving", async () => {
    const events = fixtureEvents("text_reply");
    const end = events.findIndex(isEvent("message_update", "text_delta")) + 1;
    const test = renderThread(<TranscriptWidget />, events.slice(0, end));
    const streaming = screen.getAllByTestId("message").find((row) => row.dataset.streaming === "true");
    if (!streaming) throw new Error("The text fixture must have a live reply after the first delta");
    const actions = within(streaming);
    expect(actions.queryByTestId("copy-message-link")).toBeNull();
    fireEvent.click(actions.getByTestId("copy-message-text"));
    const event = events[end - 1];
    if (event?.kind !== "pi" || event.event.type !== "message_update") throw new Error("Expected a text delta");
    const text = event.event.assistantMessageEvent.delta;
    if (typeof text !== "string" || text.length === 0) throw new Error("The first delta must contain text to copy");
    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(text));
    test.client.threadEvents(THREAD, ...events.slice(end));
    test.flush();
    expect(screen.getAllByTestId("copy-message-link")).toHaveLength(2);
  });

  // spec: UI-2144
  test("a replayed or removed message cannot turn a stale button into a link to the new occupant", async () => {
    const test = renderThread(<TranscriptWidget />, HISTORY);
    const message = test.host.frames.getSnapshot().threads.get(THREAD)?.state.transcript[0]?.message;
    if (!message) throw new Error("Expected a saved prompt before replacement");
    await navigator.clipboard.writeText("previous clipboard");
    test.client.thread(THREAD, [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [{ role: "user", content: "different", timestamp: 8 }],
      },
    ]);
    test.flush();
    await conversationActions(test.host).copyMessageLink(THREAD, 0, message);
    expect(await navigator.clipboard.readText()).toBe("previous clipboard");
    expect(test.host.window.get(ERRORS)[0]?.text).toContain("changed");
  });

  // spec: UI-2146
  test("a message link waits for the selected thread, focuses the right author and runs only once", async () => {
    const test = renderThread(<TranscriptWidget />, HISTORY);
    test.client.indexEvents({ kind: "thread_upserted", thread: thread("other", "Another conversation", "w1") });
    test.flush();
    act(() => applyLaunch(test.host, { thread: "other", message: "a-2-0" }));
    expect(test.host.window.get(SELECTED_THREAD)).toBe("other");
    expect(test.host.window.get(MESSAGE_TARGET)?.message).toBe("a-2-0");
    expect(test.host.window.get(ERRORS)).toHaveLength(0);
    test.client.thread("other", HISTORY);
    test.flush();
    await waitFor(() => expect(document.activeElement?.getAttribute("data-omfp-message")).toBe("1"));
    expect(test.host.window.get(MESSAGE_TARGET)).toBeUndefined();
    act(() => (screen.getAllByTestId("transcript-item")[0] as HTMLElement).focus());
    test.client.thread("other", HISTORY);
    test.flush();
    expect(document.activeElement?.getAttribute("data-omfp-message")).toBe("0");
  });

  // spec: UI-2146, UI-042
  test("a far link reveals a virtualized message and later arrivals do not pull the reader to the bottom", async () => {
    const restore = pagedLayout(() => 100);
    try {
      const history = (count: number): ThreadEvent[] => [
        {
          kind: "history",
          session: { session_id: "s", resumed: true },
          messages: Array.from({ length: count }, (_, i) => ({
            role: "user" as const,
            content: `question ${i}`,
            timestamp: i,
          })),
        },
      ];
      const test = renderThread(<TranscriptWidget />, history(500));
      const list = screen.getByTestId("transcript");
      fireEvent.scroll(list);
      expect(screen.queryByText("question 110")).toBeNull();
      act(() => applyLaunch(test.host, { thread: THREAD, message: "u-110-0" }));
      fireEvent.scroll(list);
      await waitFor(() => expect(document.activeElement?.getAttribute("data-omfp-message")).toBe("110"));
      expect(list.dataset.pinned).toBe("false");
      const top = list.scrollTop;
      expect(top).toBeGreaterThan(0);
      test.client.thread(THREAD, history(501));
      test.flush();
      expect(list.scrollTop).toBe(top);
    } finally {
      restore();
    }
  });

  // spec: UI-2146
  test("a deleted message is reported once and never replaced by another message", () => {
    const test = renderThread(<TranscriptWidget />, HISTORY);
    act(() => applyLaunch(test.host, { thread: THREAD, message: "a-2-1" }));
    test.client.thread(THREAD, HISTORY);
    test.flush();
    expect(test.host.window.get(ERRORS)).toHaveLength(1);
    expect(test.host.window.get(ERRORS)[0]?.text).toContain("linked message");
    expect(test.host.window.get(MESSAGE_TARGET)).toBeUndefined();
    expect(document.activeElement?.getAttribute("data-omfp-message")).toBeNull();
  });

  // spec: UI-2144, UI-2145
  test("one press copies a prompt or reply exactly, or links directly to it without carrying the launch data", async () => {
    const original = location.href;
    try {
      history.replaceState(null, "", "/app/w1/reader?standalone=1#token=private&prompt=private");
      renderThread(<TranscriptWidget />, HISTORY);
      const messages = screen.getAllByTestId("message");
      expect(messages).toHaveLength(2);
      for (const [index, text, anchor] of [
        [0, "first question", "u-1-0"],
        [1, "first **answer**", "a-2-0"],
      ] as const) {
        const row = messages[index];
        if (!row) throw new Error("Both saved messages should be visible");
        fireEvent.click(within(row).getByRole("button", { name: "Copy message text" }));
        await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(text));
        fireEvent.click(within(row).getByRole("button", { name: "Copy message link" }));
        await waitFor(async () =>
          expect(await navigator.clipboard.readText()).toBe(`${location.origin}/#thread=01T&message=${anchor}`),
        );
      }
    } finally {
      history.replaceState(null, "", original);
    }
  });

  // spec: UI-2144
  test("copying a later reply in a turn keeps its own text and skips tools, thoughts and diagnostics", async () => {
    renderThread(<TranscriptWidget />, [
      {
        kind: "history",
        session: { session_id: "s", resumed: true },
        messages: [
          { role: "user", content: "  Ask **this**\n", timestamp: 5 },
          { role: "assistant", content: [{ type: "text", text: "early" }], timestamp: 5 },
          { role: "assistant", content: [{ type: "thinking", thinking: "private" }], timestamp: 6 },
          {
            role: "assistant",
            content: [
              { type: "text", text: "later" },
              { type: "text", text: "  end\n" },
            ],
            timestamp: 5,
            errorMessage: "diagnostic",
          },
        ],
      },
    ]);
    const actions = screen.getAllByTestId("copy-message-text");
    expect(actions).toHaveLength(3);
    for (const [index, value] of ["  Ask **this**\n", "early", "later\n\n  end\n"].entries()) {
      const action = actions[index];
      if (!action) throw new Error("Each message with text needs its own copy action");
      fireEvent.click(action);
      await waitFor(async () => expect(await navigator.clipboard.readText()).toBe(value));
    }
  });

  // spec: UI-790
  test("copies the focused message without its heading, else the whole conversation", async () => {
    const test = renderThread(<TranscriptWidget />, HISTORY);
    const successes = () => test.host.window.get(SUCCESSES).map((success) => success.text);
    act(() => (screen.getAllByTestId("transcript-item")[1] as HTMLElement).focus());
    act(() => {
      test.host.commands.run("thread.copy", [], ["transcript"]);
    });
    await waitFor(() => expect(successes()).toEqual(["Copied the message"]));
    expect(await navigator.clipboard.readText()).toBe("first **answer**\n");

    (document.activeElement as HTMLElement | null)?.blur();
    act(() => {
      test.host.commands.run("thread.copy", [], ["transcript"]);
    });
    await waitFor(() => expect(successes()).toEqual(["Copied the message", "Copied the conversation"]));
    expect(await navigator.clipboard.readText()).toBe(
      "# 01T\n\n## You\n\nfirst question\n\n## Assistant\n\nfirst **answer**\n",
    );
  });
});
