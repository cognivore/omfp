/** L1: the notice of a turn its provider stopped (UI-2151, UI-2152) and the windows of its account (UI-2153). */

import { describe, expect, test } from "bun:test";
import type { ThreadRetry } from "@omfp/protocol";
import { accountLimits } from "../../src/vm/limits.ts";
import { retryHint, stoppedTurn } from "../../src/vm/stopped.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = new Date(2026, 10, 22, 13, 4, 10).getTime();
/** The reset on the clock of the wall, and the daemon's try half a minute later. */
const RESET = new Date(2026, 10, 22, 16, 6).getTime();
const TRY = RESET + 30_000;

const turn = (retry: ThreadRetry, now = NOW) => stoppedTurn({ retry }, now);
/** The sentence, how long it is until then, and which offer comes first. */
const shown = (retry: ThreadRetry, now = NOW) => {
  const { text, wait, offer } = turn(retry, now) ?? {};
  return [text, wait, offer];
};

describe("stopped turn", () => {
  // spec: UI-2151, PRT-749
  test("a used up allowance says when the daemon retries, else when it resets, else that nobody knows", () => {
    expect(shown({ kind: "limit", resetsAt: RESET, at: TRY, attempt: 0 })).toEqual([
      "Usage limit reached. Retries automatically at 16:06.",
      "in 3 h 3 min",
      "cancel",
    ]);
    expect(shown({ kind: "limit", resetsAt: RESET, attempt: 0 })).toEqual([
      "Usage limit reached. It resets at 16:06.",
      "in 3 h 2 min",
      "at-reset",
    ]);
    expect(shown({ kind: "limit", resetsAt: NOW - HOUR, attempt: 0 })).toEqual([
      "Usage limit reached. It reset at 12:04.",
      undefined,
      "keep-trying",
    ]);
    expect(shown({ kind: "limit", attempt: 0 })).toEqual([
      "Usage limit reached. The provider did not say when it resets.",
      undefined,
      "keep-trying",
    ]);
  });

  // spec: UI-2151
  test("a busy provider says when the next try is, and how many got nowhere", () => {
    expect(shown({ kind: "busy", at: NOW + 4 * MINUTE, attempt: 0 })).toEqual([
      "The provider is overloaded or out of reach. Retries automatically at 13:08.",
      "in 4 min",
      "cancel",
    ]);
    expect(shown({ kind: "busy", at: NOW + 40 * MINUTE, attempt: 1 })[0]).toBe(
      "The provider is overloaded or out of reach. The last retry got nowhere. Retries automatically at 13:44.",
    );
    expect(shown({ kind: "busy", attempt: 12 })).toEqual([
      "The provider is overloaded or out of reach. 12 retries in a row got nowhere.",
      undefined,
      "keep-trying",
    ]);
  });

  // spec: UI-2151
  test("another day carries its date, a wait its two largest units, and a time that came is now", () => {
    const later = new Date(2026, 10, 25, 9, 30).getTime();
    expect(shown({ kind: "limit", resetsAt: later, at: later, attempt: 0 })).toEqual([
      "Usage limit reached. Retries automatically at 2026-11-25 09:30.",
      "in 2 d 20 h",
      "cancel",
    ]);
    const wait = (ms: number) => turn({ kind: "busy", at: NOW + ms, attempt: 0 })?.wait;
    expect([1, MINUTE, MINUTE + 1, HOUR, HOUR + 5 * MINUTE, 24 * HOUR, 25 * HOUR].map(wait)).toEqual([
      "in 1 min",
      "in 1 min",
      "in 2 min",
      "in 1 h",
      "in 1 h 5 min",
      "in 1 d",
      "in 1 d 1 h",
    ]);
    expect(shown({ kind: "busy", at: NOW, attempt: 2 })).toEqual([
      "The provider is overloaded or out of reach. 2 retries in a row got nowhere. Retrying now…",
      undefined,
      "cancel",
    ]);
  });

  // spec: UI-2151
  test("a thread that waits for nothing has no notice", () => {
    expect(stoppedTurn({}, NOW)).toBeUndefined();
    expect(stoppedTurn(undefined, NOW)).toBeUndefined();
    expect(retryHint({}, NOW)).toBeUndefined();
  });

  // spec: UI-2154
  test("the thread list has a short form of it, with the sentence for its tooltip", () => {
    expect(retryHint({ retry: { kind: "limit", resetsAt: RESET, at: TRY, attempt: 0 } }, NOW)).toEqual({
      text: "limit · 16:06",
      label: "Usage limit reached. Retries automatically at 16:06.",
    });
    expect(retryHint({ retry: { kind: "limit", resetsAt: RESET, attempt: 0 } }, NOW)?.text).toBe("limit");
    expect(retryHint({ retry: { kind: "busy", at: NOW + MINUTE, attempt: 0 } }, NOW)?.text).toBe("busy · 13:05");
    const later = new Date(2026, 10, 25, 9, 30).getTime();
    expect(retryHint({ retry: { kind: "limit", at: later, attempt: 0 } }, NOW)?.text).toBe("limit · 2026-11-25 09:30");
  });
});

describe("account limits", () => {
  const limits = [
    {
      profile: "Codex-YOLO",
      at: NOW - 5 * MINUTE,
      windows: [
        { id: "primary", label: "5-hour", usedPercent: 95.6, resetsAt: RESET },
        { id: "secondary", label: "Weekly", usedPercent: 46 },
        { id: "credits", label: "Fable", resetsAt: RESET },
        { id: "bare", label: "Monthly" },
      ],
    },
    { profile: "Bare-YOLO", at: NOW, windows: [{ id: "bare", label: "Monthly" }] },
  ];

  // spec: UI-2153, PRT-752
  test("the windows of the thread's account say how much is used and when each resets", () => {
    expect(accountLimits(limits, { id: "Codex-YOLO" }, NOW)).toEqual({
      asOf: "As of 12:59",
      windows: [
        { id: "primary", label: "5-hour", percent: 96, text: "96% used · resets 16:06" },
        { id: "secondary", label: "Weekly", percent: 46, text: "46% used" },
        { id: "credits", label: "Fable", percent: undefined, text: "resets 16:06" },
      ],
    });
  });

  // spec: UI-2153
  test("a thread without a profile, or whose account said nothing, shows none", () => {
    expect(accountLimits(limits, undefined, NOW)).toBeUndefined();
    expect(accountLimits(limits, { id: "Claude-YOLO" }, NOW)).toBeUndefined();
    expect(accountLimits([], { id: "Codex-YOLO" }, NOW)).toBeUndefined();
    expect(accountLimits(limits, { id: "Bare-YOLO" }, NOW)).toBeUndefined();
  });
});
