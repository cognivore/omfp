/**
 * A turn its provider stopped (UI-2151, PRT-749): the summary's `retry` says why and until when. The chat shows it,
 * with what the daemon does by itself and what the user can do now, until the next turn starts.
 */

import type { ThreadRetry, ThreadSummary } from "@omfp/protocol";
import { strings } from "../strings/index.ts";
import { formatWhen } from "./jobs.ts";

const text = strings.chat.stopped;

/** What the chat's notice of a stopped turn shows. */
export interface StoppedTurn {
  /** What happened and what comes next, with the times of the window's clock. */
  readonly text: string;
  /** How long until then (`in 3 h 2 min`): it changes while it is read, so it is for the eye only. */
  readonly wait: string | undefined;
  /** What the user can choose beside a try at once (UI-2152): end the daemon's tries, have it try at the reset the
   * provider named, or have it try again and again. */
  readonly offer: "cancel" | "at-reset" | "keep-trying";
}

/** The notice of `summary`'s stopped turn, `undefined` when it waits for nothing. */
export function stoppedTurn(
  summary: Pick<ThreadSummary, "retry"> | undefined,
  now: number = Date.now(),
): StoppedTurn | undefined {
  const retry = summary?.retry;
  if (retry === undefined) {
    return undefined;
  }
  const { kind, resetsAt, at, attempt } = retry;
  const until = at ?? resetsAt;
  return {
    text: [text.reason[kind], ...(attempt > 0 ? [text.tries(attempt)] : []), ...next(retry, now)].join(" "),
    wait: until === undefined || until <= now ? undefined : text.wait(formatWait(until - now)),
    offer: at !== undefined ? "cancel" : resetsAt !== undefined && resetsAt > now ? "at-reset" : "keep-trying",
  };
}

/** What happens next, or when the allowance comes back. */
function next({ kind, resetsAt, at }: ThreadRetry, now: number): string[] {
  if (at !== undefined) {
    return [at > now ? text.retriesAt(formatWhen(at, now)) : text.retrying];
  }
  if (resetsAt !== undefined) {
    return [(resetsAt > now ? text.resetsAt : text.wasReset)(formatWhen(resetsAt, now))];
  }
  return kind === "limit" ? [text.resetUnknown] : [];
}

/** The mark of a stopped turn in the thread list (UI-2154): a word and the next try, its tooltip the whole sentence. */
export function retryHint(
  summary: Pick<ThreadSummary, "retry">,
  now: number,
): { readonly text: string; readonly label: string } | undefined {
  const turn = stoppedTurn(summary, now);
  const { retry } = summary;
  if (turn === undefined || retry === undefined) {
    return undefined;
  }
  const at = retry.at === undefined ? undefined : formatWhen(retry.at, now);
  return { text: text.hint[retry.kind] + (at === undefined ? "" : ` · ${at}`), label: turn.text };
}

const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** `4 min`, `3 h 2 min`, `2 d 20 h`: the two largest units, rounded up to the minute. */
function formatWait(ms: number): string {
  const { minutes, hours, days } = text.units;
  const total = Math.ceil(ms / 60_000);
  const wholeHours = Math.floor(total / MINUTES_PER_HOUR);
  const wholeDays = Math.floor(wholeHours / HOURS_PER_DAY);
  const parts =
    wholeDays > 0
      ? [days(wholeDays), wholeHours % HOURS_PER_DAY > 0 && hours(wholeHours % HOURS_PER_DAY)]
      : [wholeHours > 0 && hours(wholeHours), total % MINUTES_PER_HOUR > 0 && minutes(total % MINUTES_PER_HOUR)];
  return parts.filter((part) => part !== false).join(" ");
}
