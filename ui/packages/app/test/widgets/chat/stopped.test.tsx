/** L4: the chat's notice of a turn its provider stopped, with its choices (UI-2151, UI-2152) and the account's limits
 * (UI-2153). */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { HarnessIdentity, ProfileLimits, ThreadRetry, ThreadSummary } from "@omfp/protocol";
import { act, cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ClockContext, ERRORS, SELECTED_THREAD } from "../../../src/sdk/index.ts";
import { ChatWidget, TranscriptWidget } from "../../../src/widgets/chat/index.ts";
import { renderWithHost, testHost } from "../../support/host.tsx";
import { fixtureEvents, summary } from "./fixtures.ts";
import { ManualClock, THREAD } from "./harness.tsx";
import { fakeLayout } from "./layout.ts";

let restoreLayout: () => void = () => {};
beforeEach(() => {
  restoreLayout = fakeLayout();
});
afterEach(() => {
  cleanup();
  restoreLayout();
});

const MINUTE = 60_000;
const NOW = new Date(2026, 10, 22, 13, 4).getTime();
const RESET = new Date(2026, 10, 22, 16, 6).getTime();
const scheduled: ThreadRetry = { kind: "limit", resetsAt: RESET, at: RESET + 30_000, attempt: 0 };
const { at: _, ...left } = scheduled;
const CODEX: HarnessIdentity = {
  id: "Codex-YOLO",
  kind: "codex",
  node: "desk",
  account: "Codex-YOLO",
  access: "full",
  tools: "omfp",
  checksLogin: true,
};
const LIMITS: ProfileLimits[] = [
  {
    profile: "Codex-YOLO",
    at: NOW,
    windows: [
      { id: "primary", label: "5-hour", usedPercent: 100, resetsAt: RESET },
      { id: "secondary", label: "Weekly", resetsAt: RESET },
    ],
  },
  { profile: "Claude-YOLO", at: NOW, windows: [{ id: "five_hour", label: "5-hour", usedPercent: 12 }] },
];

function stopped(retry?: ThreadRetry): ThreadSummary {
  return { ...summary(THREAD), harness: CODEX, agentMethods: [], ...(retry !== undefined && { retry }) };
}

function setup(thread: ThreadSummary, widget = <ChatWidget />, limits: readonly ProfileLimits[] = []) {
  const test = testHost();
  const clock = new ManualClock(NOW);
  test.client.connected();
  test.client.index({ threads: [thread], limits: [...limits] });
  test.host.window.set(SELECTED_THREAD, THREAD);
  const rendered = renderWithHost(<ClockContext value={clock}>{widget}</ClockContext>, test);
  test.client.thread(THREAD, fixtureEvents("text_reply"));
  test.flush();
  const show = (next: ThreadSummary) => {
    test.client.indexEvents({ kind: "thread_upserted", thread: next });
    test.flush();
  };
  return { ...rendered, clock, show, user: userEvent.setup() };
}

const notice = () => screen.getByTestId("stopped-turn");
const buttons = () =>
  within(notice())
    .getAllByRole("button")
    .map((button) => button.textContent);

describe("stopped turn", () => {
  // spec: UI-2151
  test("the chat and the transcript say why the turn stopped and when it goes on, until the next turn", () => {
    const { clock, show } = setup(stopped());
    expect(screen.queryByTestId("stopped-turn")).toBeNull();
    show(stopped(scheduled));
    expect(within(screen.getByTestId("transcript")).getByTestId("stopped-turn")).toBe(notice());
    expect(notice().dataset.level).toBe("warning");
    // Spoken once: how long it still takes changes as it is read.
    expect(within(notice()).getByRole("status").textContent).toBe(
      "Usage limit reached. Retries automatically at 16:06.",
    );
    const wait = () => screen.queryByTestId("stopped-wait")?.textContent;
    expect([wait(), screen.getByTestId("stopped-wait").getAttribute("aria-hidden")]).toEqual(["in 3 h 3 min", "true"]);
    act(() => clock.advance(3 * 60 * MINUTE));
    expect(wait()).toBe("in 3 min");
    act(() => clock.advance(3 * MINUTE));
    expect(within(notice()).getByRole("status").textContent).toBe("Usage limit reached. Retrying now…");
    expect(wait()).toBeUndefined();
    show({ ...stopped(), settled: false });
    expect(screen.queryByTestId("stopped-turn")).toBeNull();
    cleanup();

    setup(stopped(scheduled), <TranscriptWidget />);
    expect(screen.getAllByTestId("stopped-turn")).toHaveLength(1);
  });

  // spec: UI-2152, PRT-751
  test("the daemon's next try can be cancelled, then set again for the reset", async () => {
    const { client, show, user } = setup(stopped(scheduled));
    expect(buttons()).toEqual(["Retry now", "Cancel retry"]);
    await user.click(screen.getByTestId("retry-offer"));
    expect(client.callsTo("thread.auto_retry").map(({ params }) => params)).toEqual([
      { threadId: THREAD, enabled: false },
    ]);
    expect(screen.getByTestId("retry-offer").dataset.pending).toBe("true");
    await act(async () => client.callsTo("thread.auto_retry")[0]?.resolve({}));
    show(stopped(left));
    expect(buttons()).toEqual(["Retry now", "Retry at reset"]);
    expect(screen.getByTestId("retry-offer").dataset.pending).toBeUndefined();
    await user.click(screen.getByTestId("retry-offer"));
    expect(client.callsTo("thread.auto_retry")[1]?.params).toEqual({ threadId: THREAD, enabled: true });
    await act(async () => client.callsTo("thread.auto_retry")[1]?.resolve({}));
    show(stopped({ kind: "busy", attempt: 12 }));
    expect(buttons()).toEqual(["Retry now", "Keep trying"]);
  });

  // spec: UI-2152, PRT-750
  test("Retry now asks at once; a refusal is an error and leaves the choice", async () => {
    const { client, host, user } = setup(stopped(scheduled));
    await user.click(screen.getByTestId("retry-now"));
    const [call] = client.callsTo("thread.retry");
    expect(call?.params).toEqual({ threadId: THREAD });
    expect(screen.getByTestId("retry-now").dataset.pending).toBe("true");
    await act(async () => call?.reject(new Error("codex cannot start")));
    await waitFor(() => expect(host.window.get(ERRORS).map(({ text }) => text)).toEqual(["codex cannot start"]));
    await waitFor(() => expect(screen.getByTestId("retry-now").dataset.pending).toBeUndefined());
    expect(buttons()).toEqual(["Retry now", "Cancel retry"]);
  });

  // spec: UI-2153, PRT-752
  test("the notice shows every limit of the thread's own account", () => {
    setup(stopped(scheduled), <ChatWidget />, LIMITS);
    const rows = within(notice()).getAllByTestId("account-limit");
    expect(rows.map(({ textContent }) => textContent)).toEqual([
      "5-hour100% used · resets 16:06",
      "Weeklyresets 16:06",
    ]);
    const [meter, ...others] = within(notice()).getAllByRole("meter");
    expect(others).toEqual([]);
    expect([meter?.getAttribute("aria-label"), meter?.getAttribute("aria-valuetext"), meter?.dataset.high]).toEqual([
      "5-hour limit",
      "100% used · resets 16:06",
      "true",
    ]);
    expect(within(notice()).getByTestId("account-limits-as-of").textContent).toBe("As of 13:04");
  });

  // spec: UI-2153
  test("an account that reported nothing leaves the notice as it is", () => {
    setup(stopped(scheduled), <ChatWidget />, LIMITS.slice(1));
    expect(within(notice()).queryByTestId("account-limits")).toBeNull();
  });
});
