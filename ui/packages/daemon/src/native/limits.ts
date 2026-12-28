/**
 * What Codex and Claude Code say about their account's allowance and about a turn their provider stopped (DMN-2099,
 * DMN-2100, DMN-2103). Each names both in its own way; what leaves this module are windows, and one reason per failed
 * turn: the provider's own words, and whether waiting can help. An error the CLI did not classify may hold internals:
 * it gives no reason, and the adapter keeps its own text.
 */
import { type AgentEvent, decode, isObject, LimitWindow, type TurnFailure } from "@omfp/core";
import type { HarnessIdentity } from "@omfp/protocol";
import { isTransient, providerText } from "../agent/limits.ts";
import type { Turn } from "./conversation.ts";

/** Why a turn failed, as its reply shows it. */
export interface Reason {
  readonly message: string;
  /** Present when trying again later can help. */
  readonly failure?: TurnFailure;
}

/** Ends `turn` with a failed reply. */
export function failTurn(turn: Turn, provider: HarnessIdentity["kind"], { message, failure }: Reason): void {
  turn.emit({
    type: "message_end",
    message: {
      role: "assistant",
      provider,
      timestamp: Date.now(),
      content: [],
      stopReason: "error",
      errorMessage: message,
      ...(failure && { failure }),
    },
  });
}

/** A window as a provider described it, clamped; none when it does not make sense. */
export function limitWindow(
  id: string,
  label: string,
  usedPercent: number | undefined,
  resetsAt: number | undefined,
): readonly LimitWindow[] {
  const window = decode.decodeOrUndefined(LimitWindow, {
    id,
    label: label.slice(0, 80),
    ...(usedPercent !== undefined && { usedPercent: Math.min(100, Math.max(0, usedPercent)) }),
    ...(resetsAt !== undefined && { resetsAt }),
  });
  return window ? [window] : [];
}

const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
/** Unix seconds as milliseconds. */
const fromSeconds = (value: unknown) => {
  const at = number(value);
  return at !== undefined && at > 0 && at < 1e11 ? Math.round(at * 1_000) : undefined;
};

/** `5-hour`, `Daily`, `Weekly`, `Monthly`; `undefined` for a length the provider did not say. */
function lengthLabel(minutes: number | undefined): string | undefined {
  if (minutes === undefined || minutes <= 0) return undefined;
  if (minutes === 1_440) return "Daily";
  if (minutes === 10_080) return "Weekly";
  if (minutes >= 40_320 && minutes <= 44_640) return "Monthly";
  if (minutes % 1_440 === 0) return `${minutes / 1_440}-day`;
  return minutes >= 60 ? `${Math.round(minutes / 60)}-hour` : `${Math.round(minutes)}-minute`;
}

/** The windows of one `RateLimitSnapshot` of Codex: an update may leave out what did not change. */
export function codexWindows(raw: unknown): readonly LimitWindow[] {
  if (!isObject(raw)) return [];
  const limit = typeof raw.limitId === "string" && raw.limitId !== "" ? raw.limitId.slice(0, 100) : "codex";
  const name = providerText(raw.limitName);
  return (["primary", "secondary"] as const).flatMap((slot) => {
    const window = raw[slot];
    if (!isObject(window)) return [];
    const length = lengthLabel(number(window.windowDurationMins));
    const label = name === undefined ? (length ?? "Usage") : length ? `${name} ${length.toLowerCase()}` : name;
    return limitWindow(`${limit}/${slot}`, label, number(window.usedPercent), fromSeconds(window.resetsAt));
  });
}

/**
 * When the allowance a request was refused for comes back: the last reset among the windows used up, else that of the
 * one closest to it, since the reading can be from just before the refusal.
 */
export function soonestReset(windows: readonly LimitWindow[], now: number): number | undefined {
  const used = (window: LimitWindow) => window.usedPercent ?? 0;
  const spent = windows.filter((window) => used(window) >= 100);
  const nearly = windows.filter((window) => used(window) >= 90).toSorted((a, b) => used(b) - used(a));
  const resets = (spent.length > 0 ? spent : nearly.slice(0, 1)).flatMap(({ resetsAt }) =>
    resetsAt !== undefined && resetsAt > now ? [resetsAt] : [],
  );
  return resets.length === 0 ? undefined : Math.max(...resets);
}

export const limitFailure = (resetsAt: number | undefined): TurnFailure => ({
  kind: "limit",
  ...(resetsAt !== undefined && { resetsAt }),
});
export const BUSY: TurnFailure = { kind: "busy" };
const CODEX_BUSY: readonly unknown[] = ["serverOverloaded", "internalServerError", "flexUnavailable"];
/** The kinds of a Codex error that carry the HTTP status of the provider, `null` when it was out of reach. */
const CODEX_HTTP = [
  "httpConnectionFailed",
  "responseStreamConnectionFailed",
  "responseStreamDisconnected",
  "responseTooManyFailedAttempts",
] as const;

function codexTransport(info: unknown): { readonly status: number | undefined } | undefined {
  if (!isObject(info)) return undefined;
  for (const kind of CODEX_HTTP) {
    const transport = info[kind];
    if (isObject(transport)) return { status: number(transport.httpStatusCode) };
  }
  return undefined;
}

/** Why Codex stopped a turn, from its `TurnError` and the windows it reported last. */
export function codexFailure(error: unknown, windows: readonly LimitWindow[], now: number): Reason | undefined {
  if (!isObject(error)) return undefined;
  const { codexErrorInfo: info } = error;
  const message = providerText(error.message);
  if (message === undefined || info == null || info === "other") return undefined;
  if (info === "usageLimitExceeded") return { message, failure: limitFailure(soonestReset(windows, now)) };
  const transport = codexTransport(info);
  if (info === "rateLimitExceeded" || transport?.status === 429) {
    const resetsAt = soonestReset(windows, now);
    return { message, failure: resetsAt === undefined ? BUSY : limitFailure(resetsAt) };
  }
  const outOfReach =
    transport && (transport.status === undefined || transport.status >= 500 || transport.status === 408);
  return CODEX_BUSY.includes(info) || outOfReach ? { message, failure: BUSY } : { message };
}

const CLAUDE_LABELS: Readonly<Record<string, string>> = {
  five_hour: "5-hour",
  seven_day: "Weekly",
  seven_day_opus: "Weekly (Opus)",
  seven_day_sonnet: "Weekly (Sonnet)",
  overage: "Extra usage",
};

/** What Claude said when it refused a request for its allowance. */
export interface Refused {
  readonly resetsAt?: number;
}

/** The `rate_limit_info` of a `rate_limit_event`: its windows, and the reset when a request was refused. */
export function claudeLimits(info: unknown): { readonly windows: readonly LimitWindow[]; readonly refused?: Refused } {
  if (!isObject(info)) return { windows: [] };
  const window = (type: string, raw: Record<string, unknown>) => {
    const share = number(raw.utilization);
    return limitWindow(
      type,
      CLAUDE_LABELS[type] ?? type.replaceAll("_", " "),
      raw.status === "rejected" ? 100 : share === undefined ? undefined : Math.round(share * 1_000) / 10,
      fromSeconds(raw.resetsAt),
    );
  };
  const windows = isObject(info.unifiedWindows)
    ? Object.entries(info.unifiedWindows).flatMap(([type, raw]) => (isObject(raw) ? window(type, raw) : []))
    : typeof info.rateLimitType === "string"
      ? window(info.rateLimitType, info)
      : [];
  if (info.status !== "rejected") return { windows };
  const resetsAt = fromSeconds(info.resetsAt) ?? soonestReset(windows, 0);
  return { windows, refused: resetsAt === undefined ? {} : { resetsAt } };
}

/** Limits the user's own Claude settings set, which no provider lifts. */
const CLAUDE_STOPS: ReadonlyMap<unknown, string> = new Map([
  [
    "error_max_turns",
    "Claude Code took the most turns its settings allow for one request. Send a message to continue it.",
  ],
  ["error_max_budget_usd", "Claude Code reached the budget its settings allow. Raise it before continuing."],
]);

/** The text of a reply Claude Code wrote itself for a request that failed; `undefined` for a reply of the model. */
export function claudeErrorReply(frame: Readonly<Record<string, unknown>>): string | undefined {
  const { message } = frame;
  if (frame.type !== "assistant" || !isObject(message) || !Array.isArray(message.content)) return undefined;
  const written = message.model === "<synthetic>" && typeof frame.error === "string";
  if (frame.is_api_error_message !== true && !written) return undefined;
  const texts = message.content.map((block: unknown) => (isObject(block) ? block.text : undefined));
  return texts.filter((text) => typeof text === "string").join("\n");
}

/** A retry Claude Code makes by itself within a turn (`system/api_retry`), as Pi reports its own. */
export function claudeRetry(
  frame: Readonly<Record<string, unknown>>,
): Extract<AgentEvent, { type: "auto_retry_start" }> | undefined {
  const [attempt, maxAttempts, delay] = [frame.attempt, frame.max_retries, frame.retry_delay_ms].map(number);
  if (attempt === undefined || maxAttempts === undefined || delay === undefined) return undefined;
  const reason = typeof frame.error === "string" ? providerText(frame.error.replaceAll("_", " ")) : undefined;
  const status = number(frame.error_status);
  return {
    type: "auto_retry_start",
    attempt: Math.round(attempt),
    maxAttempts: Math.round(maxAttempts),
    delayMs: Math.round(delay),
    errorMessage: [reason ?? "no answer", ...(status === undefined ? [] : [`(${status})`])].join(" "),
  };
}

/**
 * Why Claude Code stopped a turn, from its `result`, the text of the error reply it showed for it (`shown`) and what
 * its last limit event `refused`. `undefined` when neither a request to the API nor a limit of the settings ended it.
 */
export function claudeFailure(
  result: Readonly<Record<string, unknown>>,
  shown: string | undefined,
  refused: Refused | undefined,
  now: number,
): Reason | undefined {
  const own = CLAUDE_STOPS.get(result.subtype);
  if (own !== undefined) return { message: own };
  const status = number(result.api_error_status);
  if (status === undefined && shown === undefined && result.terminal_reason !== "api_error") return undefined;
  const message = providerText(result.result) ?? providerText(shown);
  if (message === undefined) return undefined;
  // Only the owner of the account can add credits: waiting does not.
  if (/\b(?:credits?|billing)\b/i.test(message)) return { message };
  if (result.api_error === "usage_limit_reached" || (status === 429 && refused))
    return {
      message,
      failure: limitFailure(refused?.resetsAt !== undefined && refused.resetsAt > now ? refused.resetsAt : undefined),
    };
  const busy = status === undefined ? isTransient(message) : status === 429 || status === 408 || status >= 500;
  return busy ? { message, failure: BUSY } : { message };
}

/** The limit a window belongs to, when its account has several: `codex/` of `codex/primary`. */
const groupOf = (id: string) => id.slice(0, id.lastIndexOf("/") + 1);

/**
 * The windows of one account as its CLI reports them, some at a time: a report replaces the windows it names. What a
 * user sees of them, whole percents and the minute of a reset, is published when it changed.
 */
export class AccountLimits {
  readonly #windows = new Map<string, LimitWindow>();
  #group = "";
  #shown = "[]";

  constructor(private readonly publish?: (windows: readonly LimitWindow[]) => void) {}

  get windows(): readonly LimitWindow[] {
    return [...this.#windows.values()];
  }

  /** The windows of the limit reported last, which applied to the last request: an account can have several. */
  get latest(): readonly LimitWindow[] {
    return this.windows.filter(({ id }) => groupOf(id) === this.#group);
  }

  note(windows: readonly LimitWindow[]): void {
    const [first] = windows;
    if (!first) return;
    for (const window of windows) this.#windows.set(window.id, window);
    this.#group = groupOf(first.id);
    const shown = JSON.stringify(
      this.windows.map(({ id, label, usedPercent, resetsAt }) => [
        id,
        label,
        usedPercent === undefined ? null : Math.floor(usedPercent),
        resetsAt === undefined ? null : Math.round(resetsAt / 60_000),
      ]),
    );
    if (shown === this.#shown) return;
    this.#shown = shown;
    this.publish?.(this.windows);
  }
}
