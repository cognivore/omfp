/**
 * Turns a provider stopped, gone on with once it can answer again (DMN-2104..DMN-2109, PRT-749..PRT-751). A reply that
 * failed for a used up allowance or a busy provider says so (`turnFailure`, DMN-2099), whichever harness runs the
 * thread; when its turn settles, why and until when is kept as the summary's `retry`, in the store, until the next turn
 * starts.
 *
 * With `threads.autoRetry` the daemon then asks the agent to go on by itself: shortly after the reset the provider
 * named, else after longer and longer waits, at most {@link MAX_TRIES} times in a row that get nowhere. It never sends a
 * message again: the agent's own session has every one the provider refused, so one notice covers them all, and
 * messages sent while the limit lasts are not held back. `thread.retry` asks at once, `thread.auto_retry` cancels or
 * schedules what the daemon does for one thread. Whether a prompt got through is never guessed: once a try's outcome is
 * unknown, going on is the user's choice (DMN-1734).
 *
 * The wait is over when a turn starts, whoever started it. Stopping or archiving the thread, or handing it to another
 * agent, cancels the daemon's try and keeps the choice. A child's result went to its parent, a swarm has its scheduler
 * and a disposable thread is gone: none of them waits here. A job's thread waits only for the user, as the job runs
 * again on its own schedule.
 */

import { activity, isObject, type TurnFailure, turnFailure } from "@omfp/core";
import { type Empty, type PromptResult, ThreadRetry } from "@omfp/protocol";
import type { Taken } from "../../agent/conversation.ts";
import type { KernelContext } from "../../kernel/context.ts";
import { Params } from "../../kernel/errors.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";
import { systemClock } from "../jobs/clock.ts";
import { autoRetry } from "../settings.ts";
import { promptAccepted } from "../threads.ts";
import { replaySavedQueue } from "./queue-store.ts";

const GO_ON = "Check what was in progress, including every message since then that has no answer yet, and continue.";

/** What the agent is told once its allowance should be back. */
export const LIMIT_NOTICE =
  "[omfp] Your provider stopped your previous turn because the account's usage limit was reached. It accepts requests " +
  `again now. ${GO_ON}`;

/** What the agent is told once the provider should answer again. */
export const BUSY_NOTICE = `[omfp] Your provider stopped your previous turn: it was overloaded or out of reach. ${GO_ON}`;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
/** How long after the reset a provider named the daemon tries: its clock and the daemon's differ. */
const RESET_MARGIN_MS = 30_000;
/** The wait before each try in a row, in minutes; the last one before every further try too. */
const WAITS = [1, 2, 5, 10, 20, 30, 60] as const;
/** The least wait for an allowance whose reset is unknown or did not help, in minutes. */
const LIMIT_WAIT = 10;
/** The tries in a row that get nowhere before the daemon leaves the thread to the user: about seven hours. */
const MAX_TRIES = 12;
/** No allowance is counted over more than a month: a reset further away is a mistake. */
const FARTHEST_RESET_MS = 35 * DAY_MS;
/** A reset at least this far away is a wait of its own, however many tries came before it. */
const OWN_WAIT_MS = 60 * MINUTE_MS;
/** A try missed by more than this is left to the user: the work may have moved on. */
const STALE_MS = DAY_MS;
/** How many threads are asked to go on at once: each may start a CLI. */
const MAX_AT_ONCE = 4;

const MIGRATIONS = [
  `CREATE TABLE thread_retries (
    thread_id TEXT PRIMARY KEY,
    retry TEXT NOT NULL
  )`,
];

/** When the daemon tries next after `retry.attempt` tries that got nowhere; `undefined`: not by itself any more. */
export function nextTry({ kind, resetsAt, attempt }: Omit<ThreadRetry, "at">, now: number): number | undefined {
  if (attempt >= MAX_TRIES) return undefined;
  const known = resetsAt !== undefined && resetsAt - now <= FARTHEST_RESET_MS ? resetsAt + RESET_MARGIN_MS : 0;
  if (attempt === 0 && known > now) return known;
  const wait = WAITS[Math.min(attempt, WAITS.length - 1)] ?? 0;
  return Math.max(known, now + Math.max(wait, kind === "limit" ? LIMIT_WAIT : 0) * MINUTE_MS);
}

/** `retry` without a try of the daemon's. */
function unscheduled({ at: _, ...retry }: ThreadRetry): ThreadRetry {
  return retry;
}

function scheduled(retry: ThreadRetry, now: number): ThreadRetry {
  const at = nextTry(retry, now);
  return { ...unscheduled(retry), ...(at !== undefined && { at }) };
}

/** A turn under way. */
interface Turn {
  /** The wait it ends, when the daemon started it: `attempt` counts it. */
  readonly tried: ThreadRetry | undefined;
  /** It answered something or ran a tool. */
  progress: boolean;
  /** Why its last reply failed. */
  failure: TurnFailure | undefined;
}

/** What the thread waits for after `turn` ended with `failure`; the daemon's tries in a row count while they fail alike. */
function waitAfter({ tried, progress }: Turn, failure: TurnFailure, now: number): ThreadRetry {
  const { resetsAt } = failure;
  const another = resetsAt !== undefined && resetsAt !== tried?.resetsAt && resetsAt - now >= OWN_WAIT_MS;
  return { ...failure, attempt: tried === undefined || progress || another ? 0 : tried.attempt };
}

const cancels = new WeakMap<KernelContext, (threadId: string) => void>();

/** Leaves the thread's next try to the user, as its work goes on elsewhere (DMN-2108). */
export function cancelRetry(k: KernelContext, threadId: string): void {
  cancels.get(k)?.(threadId);
}

export function installRetries(k: KernelContext): void {
  k.store.migrate("thread_retries", MIGRATIONS);
  const { db } = k.store;
  const forget = db.query("DELETE FROM thread_retries WHERE thread_id = $id");
  const clock = k.options.clock ?? systemClock;
  /** What each thread waits for. */
  const waits = new Map<string, ThreadRetry>();
  const timers = new Map<string, () => void>();
  const turns = new Map<string, Turn>();
  /** The wait each notice under way ends, until its turn starts. */
  const asking = new Map<string, ThreadRetry>();
  /** The threads whose try is due, behind the {@link MAX_AT_ONCE} under way. */
  const queue: string[] = [];
  let trying = 0;
  let stopping = false;

  /** Stores what `threadId` waits for, `undefined` for nothing, and sets the daemon's next try; `false`: as before. */
  const store = (threadId: string, retry: ThreadRetry | undefined): boolean => {
    timers.get(threadId)?.();
    timers.delete(threadId);
    if (retry === undefined && !waits.delete(threadId)) return false;
    if (retry !== undefined) {
      waits.set(threadId, retry);
      const { at } = retry;
      if (at !== undefined && !stopping) {
        timers.set(
          threadId,
          clock.at(at, () => due(threadId)),
        );
      }
    }
    try {
      if (retry === undefined) forget.run({ id: threadId });
      else
        db.query(
          `INSERT INTO thread_retries (thread_id, retry) VALUES ($id, $retry)
           ON CONFLICT (thread_id) DO UPDATE SET retry = $retry`,
        ).run({ id: threadId, retry: JSON.stringify(retry) });
    } catch (error) {
      k.log(`thread ${threadId}: cannot store its next try: ${String(error)}`);
    }
    return true;
  };
  const keep = (threadId: string, retry: ThreadRetry | undefined): void => {
    if (store(threadId, retry)) k.threads.publish(threadId);
  };
  const cancel = (threadId: string): void => {
    const retry = waits.get(threadId);
    if (retry?.at !== undefined) keep(threadId, unscheduled(retry));
  };
  cancels.set(k, cancel);

  /** A try's time came, or passed while the host slept or no daemon ran. */
  function due(threadId: string): void {
    const thread = k.threads.get(threadId);
    const at = waits.get(threadId)?.at;
    if (thread === undefined || at === undefined) return;
    const cannotRun = k.options.pi === false && thread.row.harness === undefined;
    if (cannotRun || thread.row.archivedAt !== null || clock.now() - at > STALE_MS) {
      cancel(threadId);
      return;
    }
    queue.push(threadId);
    next();
  }
  function next(): void {
    while (trying < MAX_AT_ONCE) {
      const threadId = queue.shift();
      if (threadId === undefined) return;
      const thread = k.threads.get(threadId);
      const retry = waits.get(threadId);
      // Cancelled, put off or asked for by the user while it waited here.
      if (stopping || thread === undefined || asking.has(threadId)) continue;
      if (retry?.at === undefined || retry.at > clock.now()) continue;
      trying++;
      goOn(thread, retry, "daemon")
        .catch((error: unknown) => k.log(`thread ${threadId}: cannot go on: ${String(error)}`))
        .finally(() => {
          trying--;
          next();
        });
    }
  }

  /**
   * Asks the thread's agent to go on. A refusal, or a host that does not start, leaves the wait as it was, but for the
   * count and the time of the daemon's own next try; a notice nobody knows the fate of ends its tries.
   */
  async function goOn(thread: ThreadRuntime, retry: ThreadRetry, by: "daemon" | "user"): Promise<Taken> {
    const { id } = thread;
    const tried = by === "daemon" ? { ...retry, attempt: retry.attempt + 1 } : { ...retry, attempt: 0 };
    asking.set(id, tried);
    timers.get(id)?.();
    timers.delete(id);
    let sent = false;
    try {
      if (thread.hostState !== "running") await thread.start();
      sent = true;
      const taken = await thread.conversation.say({
        text: retry.kind === "limit" ? LIMIT_NOTICE : BUSY_NOTICE,
        when: "alone",
      });
      if (waits.get(id) === retry) keep(id, undefined);
      promptAccepted(k, thread, taken);
      await replaySavedQueue(k, thread);
      return taken;
    } catch (error) {
      asking.delete(id);
      if (!stopping && waits.get(id) === retry) {
        const left = by === "daemon" ? tried : retry;
        if (unknown(error, "previousEffect") || (sent && unknown(error, "effect"))) keep(id, unscheduled(left));
        else keep(id, by === "daemon" ? scheduled(left, clock.now()) : left);
      }
      throw error;
    }
  }

  k.threads.extend((thread) => {
    const retry = waits.get(thread.id);
    return retry === undefined ? {} : { retry };
  });
  k.threads.onEvent((thread, event) => {
    if (stopping) return;
    const { id } = thread;
    if (event.kind === "process") {
      const { state } = event.state;
      if (state !== "failed" && state !== "stopped") return;
      turns.delete(id);
      asking.delete(id);
      return;
    }
    const step = activity(event);
    if (step?.type === "agent_start") {
      turns.set(id, { tried: asking.get(id), progress: false, failure: undefined });
      asking.delete(id);
      keep(id, undefined);
      return;
    }
    const turn = turns.get(id);
    if (step === undefined || turn === undefined) return;
    if (step.type === "tool_execution_end") turn.progress = true;
    else if (step.type === "message_end" && step.message.role === "assistant") {
      turn.failure = turnFailure(step.message);
      if (step.message.stopReason !== "error") turn.progress = true;
    } else if (step.type === "agent_settled") {
      turns.delete(id);
      if (step.aborted || turn.failure === undefined || !waitsHere(thread)) return;
      const now = clock.now();
      const retry = waitAfter(turn, turn.failure, now);
      const automatic = autoRetry(k) && thread.row.createdBy.kind !== "job";
      keep(id, automatic ? scheduled(retry, now) : retry);
    }
  });
  k.threads.onStopped((thread, how) => {
    if (how === "remove") store(thread.id, undefined);
    else cancel(thread.id);
  });
  k.onStop(() => {
    stopping = true;
    for (const cancelTimer of timers.values()) cancelTimer();
    timers.clear();
  });

  k.methods.define("thread.retry", async (raw): Promise<PromptResult> => {
    const thread = k.threads.require(new Params("thread.retry", raw).string("threadId"));
    const retry = waits.get(thread.id);
    if (retry === undefined) throw nothingWaits(thread);
    if (asking.has(thread.id))
      throw new RpcFailure("conflict", `The agent of thread ${thread.id} is being asked to go on already.`);
    const { promptId } = await goOn(thread, retry, "user");
    return { agentInvoked: true, promptId };
  });
  k.methods.define("thread.auto_retry", (raw): Empty => {
    const params = new Params("thread.auto_retry", raw);
    const thread = k.threads.require(params.string("threadId"));
    const enabled = params.optionalBoolean("enabled");
    if (enabled === undefined) throw params.invalid("`enabled` must be true or false");
    if (!enabled) {
      cancel(thread.id);
      return {};
    }
    const retry = waits.get(thread.id);
    if (retry === undefined) throw nothingWaits(thread);
    keep(thread.id, scheduled({ ...retry, attempt: 0 }, clock.now()));
    return {};
  });

  restore();

  /** Takes up what the last daemon left. What a turn it cut waits for is a resume (DMN-1071). */
  function restore(): void {
    const rows = db.query<{ id: string; retry: string }, []>("SELECT thread_id AS id, retry FROM thread_retries").all();
    for (const { id, retry: stored } of rows) {
      const retry = k.threads.get(id)?.row.interruptedAt === null ? read(stored) : undefined;
      if (retry === undefined) forget.run({ id });
      else keep(id, retry);
    }
  }
}

/** A stored wait; `undefined` when an older or newer daemon wrote what this one cannot read. */
function read(stored: string): ThreadRetry | undefined {
  try {
    return ThreadRetry(JSON.parse(stored));
  } catch {
    return undefined;
  }
}

/** Whether a stopped turn of the thread is this feature's to go on with (DMN-2107). */
function waitsHere({ row }: ThreadRuntime): boolean {
  return !row.swarmId && !row.ephemeral && row.parentThreadId === null;
}

const nothingWaits = (thread: ThreadRuntime) =>
  new RpcFailure("conflict", `Thread ${thread.id} has no turn its provider stopped. Send it a message instead.`);

/** Whether nobody knows if the agent got this prompt (`effect`), or an earlier one (`previousEffect`). */
function unknown(error: unknown, which: "effect" | "previousEffect"): boolean {
  return error instanceof RpcFailure && isObject(error.details) && error.details[which] === "unknown";
}
