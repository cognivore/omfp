// The texts and frames below were captured from the real CLIs against a loopback provider, without an account.

import { expect, test } from "bun:test";
import { durationMs, isTransient, providerText, resetIn } from "../../src/agent/limits.ts";
import {
  AccountLimits,
  claudeFailure,
  claudeLimits,
  codexFailure,
  codexWindows,
  soonestReset,
} from "../../src/native/limits.ts";

const NOW = Date.UTC(2026, 11, 28, 12);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const seconds = (ms: number) => ms / 1000;

// spec: DMN-2100
test("a provider's text is one bounded line without control characters", () => {
  expect(providerText("You\u2019ve hit your\n\tusage limit.\u001b[31m \u0000 Try \u202elater.")).toBe(
    "You\u2019ve hit your usage limit. Try later.",
  );
  const long = providerText("\u{1f600}".repeat(5000)) ?? "";
  expect([...long]).toHaveLength(600);
  expect(long.endsWith("\u2026")).toBe(true);
  for (const nothing of [undefined, null, 7, "", " \n\t "]) expect(providerText(nothing)).toBeUndefined();
});

// spec: DMN-2099
test("a reset is read from every wording the providers use, the most exact one first", () => {
  expect(durationMs("4m42s")).toBe(4 * MINUTE + 42_000);
  expect(durationMs("1h2m3.5s")).toBe(HOUR + 2 * MINUTE + 3_500);
  expect(durationMs("3 days, 5 hours")).toBe(77 * HOUR);
  expect(durationMs("soon")).toBeUndefined();
  const reset = (text: string) => {
    const at = resetIn(text, NOW);
    return at === undefined ? undefined : at - NOW;
  };
  expect(reset("Individual quota reached. Resets in 4m42s.")).toBe(4 * MINUTE + 42_000);
  expect(reset("You have hit your ChatGPT usage limit (plus plan). Try again in ~134 min.")).toBe(134 * MINUTE);
  expect(reset("Monthly Google AI Ultra allowance reached (resets in 2 days). Use a Gemini API key.")).toBe(48 * HOUR);
  expect(reset("Details: [map[@type:type.googleapis.com/google.rpc.RetryInfo retryDelay:5400s]]")).toBe(90 * MINUTE);
  expect(reset(`quotaResetDelay:1h0m0s quotaResetTimeStamp:2026-12-28T13:30:00Z retryDelay:5s`)).toBe(90 * MINUTE);
  expect(reset(`{"error":{"type":"usage_limit_reached","resets_at":${seconds(NOW + HOUR)}}}`)).toBe(HOUR);
  expect(reset(`{"error":{"resets_in_seconds":1800}}`)).toBe(30 * MINUTE);
  expect(reset("Your usage limit resets at a later date.")).toBeUndefined();
  // A reset that already passed says nothing about when to try again.
  expect(reset(`"resets_at":${seconds(NOW - HOUR)}`)).toBeUndefined();
});

// spec: DMN-2099
test("an overloaded or unreachable provider is told from a refusal that waiting cannot help", () => {
  for (const passing of [
    "The model is overloaded. Please try again later.",
    "There was a network issue connecting to the server, please try again.",
    "stream idle timeout",
    "API Error: Connection error.",
    "read ECONNRESET",
    "fetch failed",
    "dial tcp: lookup example.invalid: no such host",
    "write: broken pipe",
    "unexpected EOF",
  ])
    expect(isTransient(passing), passing).toBe(true);
  for (const lasting of ["Invalid API key", "prompt is too long", "Credit balance is too low", "unknown model x-503b"])
    expect(isTransient(lasting), lasting).toBe(false);
});

const codexLimits = (primary: number, secondary: number, more: object = {}) => ({
  limitId: "codex",
  limitName: null,
  primary: { usedPercent: primary, windowDurationMins: 300, resetsAt: seconds(NOW + 2 * HOUR) },
  secondary: { usedPercent: secondary, windowDurationMins: 10_080, resetsAt: seconds(NOW + 100 * HOUR) },
  credits: null,
  ...more,
});

// spec: DMN-2103
test("Codex windows are named by their length, and a second limit by its own name", () => {
  expect(codexWindows(codexLimits(96.4, 46))).toEqual([
    { id: "codex/primary", label: "5-hour", usedPercent: 96.4, resetsAt: NOW + 2 * HOUR },
    { id: "codex/secondary", label: "Weekly", usedPercent: 46, resetsAt: NOW + 100 * HOUR },
  ]);
  expect(
    codexWindows({
      limitId: "codex_other",
      limitName: "Codex Spark",
      primary: { usedPercent: 140, windowDurationMins: null, resetsAt: null },
      secondary: { usedPercent: 3, windowDurationMins: 1440, resetsAt: "soon" },
    }),
  ).toEqual([
    { id: "codex_other/primary", label: "Codex Spark", usedPercent: 100 },
    { id: "codex_other/secondary", label: "Codex Spark daily", usedPercent: 3 },
  ]);
  for (const nothing of [undefined, null, {}, { primary: null, secondary: null }, { primary: "x" }])
    expect(codexWindows(nothing)).toEqual([]);
});

// spec: DMN-2099
test("the reset that counts is the last one among the windows that are used up", () => {
  const at = (primary: number, secondary: number) => soonestReset(codexWindows(codexLimits(primary, secondary)), NOW);
  expect(at(100, 46)).toBe(NOW + 2 * HOUR);
  expect(at(100, 100)).toBe(NOW + 100 * HOUR);
  // The last reading can be from just before the request that was refused.
  expect(at(97, 91)).toBe(NOW + 2 * HOUR);
  expect(at(60, 46)).toBeUndefined();
  expect(soonestReset(codexWindows(codexLimits(100, 10)), NOW + 3 * HOUR)).toBeUndefined();
});

const usageLimit = {
  message:
    "You\u2019ve hit your usage limit. Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/codex/settings/usage to purchase more credits or try again at 1:13 PM.",
  codexErrorInfo: "usageLimitExceeded",
  additionalDetails: null,
};

// spec: DMN-2099, DMN-2100
test("a failed Codex turn shows Codex's own reason and says whether to wait", () => {
  const windows = codexWindows(codexLimits(100, 46));
  expect(codexFailure(usageLimit, windows, NOW)).toEqual({
    message: usageLimit.message,
    failure: { kind: "limit", resetsAt: NOW + 2 * HOUR },
  });
  expect(codexFailure(usageLimit, [], NOW)?.failure).toEqual({ kind: "limit" });
  const why = (codexErrorInfo: unknown, given = windows) =>
    codexFailure({ message: "Reason.", codexErrorInfo }, given, NOW)?.failure;
  for (const busy of [
    "serverOverloaded",
    "internalServerError",
    "flexUnavailable",
    { responseStreamDisconnected: { httpStatusCode: null } },
    { httpConnectionFailed: { httpStatusCode: 503 } },
    { responseTooManyFailedAttempts: { httpStatusCode: 502 } },
  ])
    expect(why(busy), JSON.stringify(busy)).toEqual({ kind: "busy" });
  // A throttled request waits for the used up window when there is one.
  for (const throttled of ["rateLimitExceeded", { responseTooManyFailedAttempts: { httpStatusCode: 429 } }]) {
    expect(why(throttled)).toEqual({ kind: "limit", resetsAt: NOW + 2 * HOUR });
    expect(why(throttled, codexWindows(codexLimits(10, 10)))).toEqual({ kind: "busy" });
  }
  for (const lasting of [
    "contextWindowExceeded",
    "sessionBudgetExceeded",
    "organizationSpendLimitExceeded",
    "unauthorized",
    "badRequest",
    "modelNotFound",
    { httpConnectionFailed: { httpStatusCode: 403 } },
  ])
    expect(codexFailure({ message: "Reason.", codexErrorInfo: lasting }, windows, NOW)).toEqual({ message: "Reason." });
  // What Codex did not classify may hold internals: the turn keeps OMFP's own text.
  for (const internal of [undefined, null, {}, { message: "sensitive", codexErrorInfo: null }])
    expect(codexFailure(internal, windows, NOW)).toBeUndefined();
  expect(codexFailure({ message: "sensitive", codexErrorInfo: "other" }, windows, NOW)).toBeUndefined();
});

const claudeInfo = {
  status: "rejected",
  resetsAt: seconds(NOW + HOUR),
  rateLimitType: "five_hour",
  overageStatus: "rejected",
  isUsingOverage: false,
  unifiedWindows: {
    five_hour: { utilization: 1, resetsAt: seconds(NOW + HOUR), status: "rejected" },
    seven_day: { utilization: 0.42, resetsAt: seconds(NOW + 70 * HOUR), status: "allowed" },
    seven_day_opus: { utilization: 0.5, resetsAt: null, status: "allowed" },
  },
};

// spec: DMN-2103
test("Claude's windows come from its rate limit event, with or without the full list", () => {
  expect(claudeLimits(claudeInfo)).toEqual({
    windows: [
      { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: NOW + HOUR },
      { id: "seven_day", label: "Weekly", usedPercent: 42, resetsAt: NOW + 70 * HOUR },
      { id: "seven_day_opus", label: "Weekly (Opus)", usedPercent: 50 },
    ],
    refused: { resetsAt: NOW + HOUR },
  });
  const warning = { status: "allowed_warning", rateLimitType: "seven_day", utilization: 0.81, resetsAt: seconds(NOW) };
  expect(claudeLimits(warning)).toEqual({
    windows: [{ id: "seven_day", label: "Weekly", usedPercent: 81, resetsAt: NOW }],
  });
  expect(claudeLimits({ status: "rejected" })).toEqual({ windows: [], refused: {} });
  expect(claudeLimits("x")).toEqual({ windows: [] });
});

// spec: DMN-2099, DMN-2100
test("a failed Claude turn shows Claude's own reason and says whether to wait", () => {
  const text = "You've hit your 5-hour limit \u00b7 resets 1:13pm (UTC)";
  const result = {
    type: "result",
    subtype: "success",
    is_error: true,
    terminal_reason: "api_error",
    api_error_status: 429,
    api_error_type: "rate_limit_error",
    api_error: "usage_limit_reached",
    result: text,
  };
  const refused = { resetsAt: NOW + HOUR };
  expect(claudeFailure(result, undefined, refused, NOW)).toEqual({
    message: text,
    failure: { kind: "limit", resetsAt: NOW + HOUR },
  });
  // The reading may be from an earlier window: a reset that passed is not one to wait for.
  expect(claudeFailure(result, undefined, { resetsAt: NOW - HOUR }, NOW)?.failure).toEqual({ kind: "limit" });
  const key = { ...result, api_error: undefined, result: "API Error: Request rejected (429) \u00b7 Rate limited" };
  expect(claudeFailure(key, undefined, undefined, NOW)?.failure).toEqual({ kind: "busy" });
  const other = (status: number | null, reason: string) =>
    claudeFailure(
      { ...key, api_error_status: status, api_error_type: null, result: reason },
      undefined,
      undefined,
      NOW,
    );
  expect(other(529, "API Error: 529 Overloaded")).toEqual({
    message: "API Error: 529 Overloaded",
    failure: { kind: "busy" },
  });
  expect(other(null, "API Error: Connection error.")?.failure).toEqual({ kind: "busy" });
  expect(other(401, "Invalid API key \u00b7 Please run /login")).toEqual({
    message: "Invalid API key \u00b7 Please run /login",
  });
  expect(other(429, "Credits required to continue")).toEqual({ message: "Credits required to continue" });
  // The text shown in the stream stands in for a result without one.
  expect(claudeFailure({ ...result, result: undefined }, text, refused, NOW)?.message).toBe(text);
  // A limit of the user's own settings has OMFP's words, and any other stop keeps the adapter's.
  for (const subtype of ["error_max_turns", "error_max_budget_usd"]) {
    const own = claudeFailure({ subtype, errors: ["private"] }, undefined, undefined, NOW);
    expect(own).toEqual({ message: expect.stringMatching(/its settings allow/) });
  }
  const internal = { subtype: "error_during_execution", result: "private" };
  expect(claudeFailure(internal, undefined, undefined, NOW)).toBeUndefined();
});

// spec: DMN-2103
test("a reading is published when what a user sees of it changed, and a sparse one keeps the other windows", () => {
  const published: unknown[] = [];
  const limits = new AccountLimits((windows) => published.push(windows));
  limits.note(codexWindows(codexLimits(10.1, 46)));
  limits.note(codexWindows(codexLimits(10.9, 46)));
  limits.note([]);
  expect(published).toHaveLength(1);
  limits.note(codexWindows({ ...codexLimits(11, 0), secondary: null }));
  expect(published).toHaveLength(2);
  expect(published[1]).toEqual(codexWindows(codexLimits(11, 46)));
  expect(limits.latest.map(({ id }) => id)).toEqual(["codex/primary", "codex/secondary"]);
  limits.note(codexWindows({ limitId: "codex_other", primary: { usedPercent: 1, windowDurationMins: 300 } }));
  expect(limits.windows.map(({ id }) => id)).toEqual(["codex/primary", "codex/secondary", "codex_other/primary"]);
  // The windows of the limit read last are those of the request it answered.
  expect(limits.latest.map(({ id }) => id)).toEqual(["codex_other/primary"]);
});
