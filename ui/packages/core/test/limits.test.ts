// What a failed turn says about waiting: read from messages a provider had a hand in, live or from saved history.

import { expect, test } from "bun:test";
import { decodeOrUndefined } from "../src/decode.ts";
import { activity, LimitWindows, replay, type ThreadEvent, turnFailure, wireEvent } from "../src/index.ts";

const failed = (failure: unknown) => ({
  role: "assistant",
  content: [],
  stopReason: "error",
  errorMessage: "x",
  failure,
});

// spec: DMN-2099
test("a failed reply says whether waiting can help and until when, and nothing else passes for it", () => {
  expect(turnFailure(failed({ kind: "limit", resetsAt: 1_798_473_970_000 }))).toEqual({
    kind: "limit",
    resetsAt: 1_798_473_970_000,
  });
  expect(turnFailure(failed({ kind: "busy" }))).toEqual({ kind: "busy" });
  // Only the known fields leave the reader, whatever else an older or newer writer stored.
  expect(turnFailure(failed({ kind: "busy", token: "private", resetsAt: null }))).toEqual({ kind: "busy" });
  for (const wrong of [undefined, null, "limit", {}, { kind: "other" }, { kind: "limit", resetsAt: -1 }])
    expect(turnFailure(failed(wrong)), JSON.stringify(wrong)).toBeUndefined();
  expect(turnFailure({ ...failed({ kind: "limit" }), stopReason: "stop" })).toBeUndefined();
  expect(turnFailure(undefined)).toBeUndefined();
});

// spec: DMN-2099
test("the reason to wait survives the reducer and a replay of saved history", () => {
  const event = wireEvent({
    type: "message_end",
    message: { role: "assistant", content: [], stopReason: "error", errorMessage: "limit", failure: { kind: "limit" } },
  });
  const live = replay([{ kind: "pi", event: { type: "agent_start" } }, event]);
  expect(turnFailure(live.transcript.at(-1)?.message)).toEqual({ kind: "limit" });
  const step = activity(event);
  if (step?.type !== "message_end") throw new Error("expected a message");
  const history: ThreadEvent = {
    kind: "history",
    session: { session_id: "s", session_file: "f", resumed: true },
    messages: [JSON.parse(JSON.stringify(step.message))],
  };
  expect(turnFailure(replay([history]).transcript.at(-1)?.message)).toEqual({ kind: "limit" });
});

// spec: DMN-2103
test("an account's windows are bounded, and a reading without a usage or a reset is still one", () => {
  const week = { id: "codex/secondary", label: "Weekly", usedPercent: 46, resetsAt: 1_799_022_860_000 };
  expect(decodeOrUndefined(LimitWindows, [week, { id: "a", label: "5-hour" }])).toEqual([
    week,
    { id: "a", label: "5-hour" },
  ]);
  for (const wrong of [
    [{ ...week, usedPercent: 101 }],
    [{ ...week, label: "" }],
    [{ ...week, resetsAt: 1.5 }],
    Array.from({ length: 17 }, () => week),
  ])
    expect(decodeOrUndefined(LimitWindows, wrong)).toBeUndefined();
});
