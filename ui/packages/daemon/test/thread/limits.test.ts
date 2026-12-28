// The texts are those pi 1.11's providers write (`pi-ai/dist/api`).
import { expect, test } from "bun:test";
import { activity, isObject } from "@omfp/core";
import { piEvent, promptFailureEvent } from "../../src/pi/adapter.ts";
import { piFailure } from "../../src/pi/limits.ts";

const NOW = Date.UTC(2026, 11, 28, 12);
const MINUTE = 60_000;
const failed = (errorMessage: string) => ({ stopReason: "error" as const, errorMessage });

// spec: DMN-2099
test("a used up allowance waits for its reset, whichever provider pi asked", () => {
  const reset = (text: string) => {
    const failure = piFailure(failed(text), NOW);
    expect(failure?.kind, text).toBe("limit");
    return failure?.resetsAt === undefined ? undefined : (failure.resetsAt - NOW) / MINUTE;
  };
  expect(reset("You have hit your ChatGPT usage limit (plus plan). Try again in ~134 min.")).toBe(134);
  expect(
    reset(
      "429 You've reached your monthly Google AI Ultra allowance in third-party apps. Resets in 3 days. Learn more: https://example.invalid",
    ),
  ).toBe(3 * 24 * 60);
  expect(reset("429 Quota. Monthly Google AI Ultra allowance reached (resets in 2 hours). Use a key until then.")).toBe(
    120,
  );
  for (const unknown of [
    "OpenAI API error: subscription_sharing_usage_limit_exceeded\nCheck your ChatGPT usage",
    'GoUsageLimitError: Weekly usage limit reached. Enable usage from your available balance: {"type":"x"}',
    '429 {"error":{"code":"1308","message":"plan"}}',
    '429 {"error":{"status":"RESOURCE_EXHAUSTED","message":"Check your plan and billing details."}}',
  ])
    expect(reset(unknown)).toBeUndefined();
});

// spec: DMN-2099
test("an overloaded provider is busy once pi gave up, and what waiting cannot help is neither", () => {
  for (const passing of ["529 overloaded_error", "429 rate_limit_error", "fetch failed", "503 Service Unavailable"])
    expect(piFailure(failed(passing), NOW), passing).toEqual({ kind: "busy" });
  for (const lasting of [
    "insufficient_quota: You exceeded your current quota, please check your plan and billing details.",
    "subscription_sharing_workplace_individual_usage_limit_exceeded\nAsk your workspace admin",
    "429 limit: 0. gemini-4-neon is not available on the Google AI Ultra plan",
    "402 billing hard limit reached",
    "401 invalid x-api-key",
    "prompt is too long: 250000 tokens > 200000 maximum",
    "",
  ])
    expect(piFailure(failed(lasting), NOW), lasting).toBeUndefined();
  expect(piFailure({ stopReason: "stop" }, NOW)).toBeUndefined();
  expect(piFailure({ stopReason: "aborted", errorMessage: "overloaded" }, NOW)).toBeUndefined();
});

// spec: DMN-2099
test("pi's failed replies carry it to the thread, as replies and as prompts that never became one", () => {
  const message = {
    ...failed("You have hit your ChatGPT usage limit. Try again in ~5 min."),
    role: "assistant" as const,
    content: [],
    api: "openai-codex-responses" as const,
    provider: "openai-codex",
    model: "gpt",
    timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } as never,
  };
  const failure = (event: ReturnType<typeof piEvent>) => {
    const step = event && activity(event);
    return step?.type === "message_end" && isObject(step.message) ? step.message.failure : "no reply";
  };
  expect(failure(piEvent({ type: "message_end", message }))).toMatchObject({ kind: "limit" });
  expect(failure(piEvent({ type: "message_end", message: { ...message, stopReason: "stop" } }))).toBeUndefined();
  expect(failure(promptFailureEvent("connect ECONNREFUSED 127.0.0.1:1"))).toEqual({ kind: "busy" });
  expect(failure(promptFailureEvent("No API key for provider"))).toBeUndefined();
});
