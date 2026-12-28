// The error texts were captured from agy 1.6.4 against a loopback provider; the sign-in wording is the CLI's own.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityFailure, antigravityStop, SessionLog } from "../../src/native/antigravity-outcome.ts";
import { antigravityWindows } from "../../src/native/antigravity-usage.ts";
import { logSteps, STEP } from "../fixtures/antigravity-log.ts";

const NOW = Date.UTC(2026, 11, 28, 12);
const MINUTE = 60_000;
const QUOTA =
  "agent executor error: generating and executing: Error 429, Message: You exceeded your current quota, please check your plan and billing details., Status: RESOURCE_EXHAUSTED, Details: [map[@type:type.googleapis.com/google.rpc.QuotaFailure violations:[map[quotaValue:20]]] map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:5400s]]";
const OVERLOADED =
  "agent executor error: generating and executing: Error 503, Message: The model is overloaded. Please try again later., Status: UNAVAILABLE, Details: []";

// spec: DMN-2099, DMN-2100
test("an Antigravity error gives the provider's message and says whether to wait", () => {
  expect(antigravityFailure(`\n\u26a0 ${QUOTA}\n`, NOW)).toEqual({
    message: "You exceeded your current quota, please check your plan and billing details.",
    failure: { kind: "limit", resetsAt: NOW + 90 * MINUTE },
  });
  const signedIn =
    "RESOURCE_EXHAUSTED (code 429): Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.";
  expect(antigravityFailure(`\n\u26a0 agent executor error: ${signedIn}\n`, NOW)).toEqual({
    message: "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 4m42s.",
    failure: { kind: "limit", resetsAt: NOW + 4 * MINUTE + 42_000 },
  });
  expect(antigravityFailure(`\n\u26a0 ${OVERLOADED}\n`, NOW)).toEqual({
    message: "The model is overloaded. Please try again later.",
    failure: { kind: "busy" },
  });
  const other = (text: string) => antigravityFailure(`\n\u26a0 agent executor error: ${text}\n`, NOW);
  for (const passing of [
    "Error 502, Message: <html>Bad Gateway</html>, Status: 502 Bad Gateway, Details: []",
    'generating and executing: request failed: Post "https://example.invalid/v1": unexpected EOF',
    "There was a network issue connecting to the server, please try again.",
    "request failed: stream idle timeout",
  ])
    expect(other(passing)?.failure, passing).toEqual({ kind: "busy" });
  expect(other("generating and executing: Error 400, Message: Bad request., Status: INVALID_ARGUMENT")).toEqual({
    message: "Bad request.",
  });
  expect(other("generating and executing: tool registry is closed")).toEqual({ message: "tool registry is closed" });
});

function store() {
  const root = mkdtempSync(join(tmpdir(), "omfp-agy-log-"));
  return { root, [Symbol.dispose]: () => rmSync(root, { recursive: true, force: true }) };
}

// spec: DMN-2101
test("only an error that ends the log of this very turn counts as its failure", () => {
  using f = store();
  const log = () => new SessionLog(f.root, "session-1");
  // Not written yet, not a database, or not a session's name: the log says nothing.
  expect(log().ending()).toBeUndefined();
  for (const name of ["../session-1", "", "a/b"]) expect(new SessionLog(f.root, name).ending()).toBeUndefined();

  const first = log();
  first.mark();
  logSteps(f.root, "session-1", [
    [STEP.prompt, "hi"],
    [STEP.error, QUOTA],
  ]);
  expect(first.ending()).toEqual({ kind: "error", text: QUOTA });

  // The next turn starts after that error, and recovers from one of its own.
  const second = log();
  second.mark();
  expect(second.ending()).toBeUndefined();
  logSteps(f.root, "session-1", [
    [STEP.prompt, "again"],
    [STEP.error, OVERLOADED],
    [STEP.answer, "done"],
  ]);
  expect(second.ending()).toEqual({ kind: "answer" });

  const folder = join(f.root, "antigravity-acp", "conversations");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "broken.db"), "not a database, but long enough to have had a header".repeat(20));
  expect(new SessionLog(f.root, "broken").ending()).toBeUndefined();
});

// spec: DMN-2101
test("the end of a turn is a failure by the log, or by the CLI's own banner when the log does not say", () => {
  using f = store();
  const banner = `\n\u26a0 ${OVERLOADED}\n`;
  const why = (stop: string, shown: string | undefined, log: SessionLog) => antigravityStop(stop, shown, log, NOW);
  const silent = new SessionLog(f.root, "none");
  expect(why("end_turn", banner, silent)?.failure).toEqual({ kind: "busy" });
  expect(why("end_turn", "\n\u26a0 Mind the gap", silent)).toBeUndefined();
  expect(why("end_turn", undefined, silent)).toBeUndefined();

  logSteps(f.root, "answered", [[STEP.answer, "The CLI prints an error like this one."]]);
  expect(why("end_turn", banner, new SessionLog(f.root, "answered"))).toBeUndefined();

  logSteps(f.root, "failed", [[STEP.error, OVERLOADED]]);
  const failed = new SessionLog(f.root, "failed");
  for (const shown of [banner, undefined])
    expect(why("end_turn", shown, failed)).toEqual({
      message: "The model is overloaded. Please try again later.",
      failure: { kind: "busy" },
    });
  logSteps(f.root, "opaque", [[STEP.error, "private wording"]]);
  expect(why("end_turn", undefined, new SessionLog(f.root, "opaque"))).toEqual({
    message: expect.stringMatching(/^Antigravity stopped before finishing/),
  });

  // The CLI stops with a refusal only for a used up quota.
  expect(why("refusal", undefined, silent)).toEqual({
    message: "You have reached your Antigravity quota for this period.",
    failure: { kind: "limit" },
  });
  logSteps(f.root, "quota", [[STEP.error, QUOTA]]);
  expect(why("refusal", undefined, new SessionLog(f.root, "quota"))?.failure).toEqual({
    kind: "limit",
    resetsAt: NOW + 90 * MINUTE,
  });
  expect(why("max_tokens", undefined, silent)).toEqual({ message: expect.stringMatching(/longest reply/) });
  expect(why("max_turn_requests", undefined, silent)).toEqual({ message: expect.stringMatching(/most requests/) });
});

// spec: DMN-2103
test("Antigravity's windows are named after their group of models", () => {
  const bucket = (id: string, window: string, remaining: number, reset?: string) => ({
    id,
    window,
    remaining_fraction: remaining,
    ...(reset && { reset_time: reset }),
  });
  const answer = (groups: unknown) => ({ status: "SUCCESS", command: { name: "usage", data: { groups } } });
  expect(
    antigravityWindows(
      answer([
        {
          name: "Gemini Models",
          buckets: [
            bucket("gemini-weekly", "weekly", 0.75, "2026-12-31T17:24:50Z"),
            bucket("gemini-5h", "5h", 0, "2026-12-28T14:42:41Z"),
          ],
        },
        { name: "Claude and GPT models", buckets: [bucket("3p-weekly", "weekly", 1), "x"] },
      ]),
    ),
  ).toEqual([
    { id: "gemini-weekly", label: "Gemini weekly", usedPercent: 25, resetsAt: Date.UTC(2026, 11, 31, 17, 24, 50) },
    { id: "gemini-5h", label: "Gemini 5-hour", usedPercent: 100, resetsAt: Date.UTC(2026, 11, 28, 14, 42, 41) },
    { id: "3p-weekly", label: "Claude and GPT weekly", usedPercent: 0 },
  ]);
  for (const nothing of [undefined, {}, answer("x"), { ...answer([]), status: "ERROR" }])
    expect(antigravityWindows(nothing)).toEqual([]);
});
