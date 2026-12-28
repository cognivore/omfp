// A turn its provider stopped (DMN-2104..DMN-2109, PRT-749..PRT-751): kept with why and until when, and gone on with by
// the daemon itself with `threads.autoRetry` (declared in the user's init file, in a temporary config folder), or when
// a client asks. Fake hosts, whose prompts end as a test tells them, on a manual clock.

import { afterEach, expect, test } from "bun:test";
import type { ThreadRetry, ThreadSummary } from "@omfp/protocol";
import { BUSY_NOTICE, LIMIT_NOTICE, nextTry } from "../../src/features/threads/retries.ts";
import type { ThreadRuntime } from "../../src/kernel/threads.ts";
import { cleanup } from "../threads/support.ts";
import {
  config,
  created,
  IDLE_MS,
  type Lifecycle,
  lifecycle,
  logged,
  ManualClock,
  ORIGIN,
  removeConfigs,
  transcript,
  untilThread,
  writeInit,
} from "./support.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** How long after a reset the daemon tries. */
const MARGIN = 30_000;

afterEach(async () => {
  await cleanup();
  removeConfigs();
});

const limit = (resetsAt?: number) => ({ kind: "limit", ...(resetsAt !== undefined && { resetsAt }) });
const busy = { kind: "busy" };
/** A prompt that makes this turn and the next ones end as told, one each. */
const endings = (...list: readonly unknown[]) => `endings ${JSON.stringify(list)}`;
const automatic = () => ({ ...config({ autoRetry: true }), idleTimeoutMs: 0 });

const retryOf = (thread: ThreadRuntime): ThreadRetry | undefined => thread.summary().retry;
/** How often the daemon asked the thread's agent to go on. */
const asked = (thread: ThreadRuntime) =>
  transcript(thread).filter((line) => line === `user: ${LIMIT_NOTICE}` || line === `user: ${BUSY_NOTICE}`).length;

/** Lets everything already under way in this process take its next step: a host told to start leaves `stopped`. */
const settledLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Waits until the thread's `turns`th turn is over. */
const turnsOver = (life: Lifecycle, thread: ThreadRuntime, turns: number) =>
  untilThread(
    life.k,
    thread,
    `${turns} turns`,
    (t) => t.state.settled && transcript(t).filter((line) => line.startsWith("user: ")).length === turns,
  );

/** A thread whose first turn ended as `list` says. */
async function stopped(life: Lifecycle, ...list: readonly unknown[]): Promise<ThreadRuntime> {
  const thread = await created(life, endings(...list));
  await turnsOver(life, thread, 1);
  return thread;
}

/** `method` for `thread`: its result, or its error's code. */
async function call(life: Lifecycle, method: string, thread: ThreadRuntime, params: object = {}): Promise<unknown> {
  const response = await life.raw.request(method, { threadId: thread.id, ...params });
  return response.ok ? response.result : response.error.code;
}

// spec: DMN-2104, PRT-749
test("a turn its provider stopped says why and until when, until the next turn starts", async () => {
  const life = await lifecycle({ ...config({ autoRetry: false }), idleTimeoutMs: 0 });
  const resetsAt = ORIGIN + HOUR;
  const thread = await stopped(life, limit(resetsAt));
  expect(retryOf(thread)).toEqual({ kind: "limit", resetsAt, attempt: 0 });
  // Every window sees it.
  const list = (await life.raw.request("threads.list", {})) as { result?: { threads: ThreadSummary[] } };
  expect(list.result?.threads.find(({ id }) => id === thread.id)?.retry).toEqual({
    kind: "limit",
    resetsAt,
    attempt: 0,
  });

  // Without the setting nothing starts by itself.
  life.clock.advance(DAY);
  expect(thread.sending()).toBe(false);

  // The next message continues the thread: the stop is over once its turn starts, however that one ends.
  await call(life, "thread.prompt", thread, { text: "hang" });
  await untilThread(life.k, thread, "the next turn", (t) => !t.state.settled);
  expect(retryOf(thread)).toBeUndefined();
  await call(life, "thread.abort", thread);
  await turnsOver(life, thread, 2);
  expect(retryOf(thread)).toBeUndefined();

  // Waiting does not help an error without a reason to.
  await call(life, "thread.prompt", thread, { text: "fail silently" });
  await turnsOver(life, thread, 3);
  expect(retryOf(thread)).toBeUndefined();
});

// spec: DMN-2105
test("with threads.autoRetry the agent goes on by itself, once, when its allowance is back", async () => {
  const life = await lifecycle(automatic());
  const resetsAt = ORIGIN + HOUR;
  const thread = await stopped(life, limit(resetsAt));
  expect(retryOf(thread)).toEqual({ kind: "limit", resetsAt, at: resetsAt + MARGIN, attempt: 0 });
  life.clock.set(resetsAt + MARGIN - 1);
  expect(thread.sending()).toBe(false);
  life.clock.set(resetsAt + MARGIN);
  expect(thread.sending()).toBe(true);
  await turnsOver(life, thread, 2);
  expect(transcript(thread).slice(-2)).toEqual([`user: ${LIMIT_NOTICE}`, `assistant: echo: ${LIMIT_NOTICE}`]);
  expect(retryOf(thread)).toBeUndefined();
  life.clock.advance(DAY);
  expect(thread.sending()).toBe(false);
});

// spec: DMN-2102, DMN-2105
test("messages that ran into the same limit meanwhile are covered by one try", async () => {
  const life = await lifecycle(automatic());
  const resetsAt = ORIGIN + HOUR;
  const thread = await stopped(life, limit(resetsAt), limit(resetsAt), limit(resetsAt));
  for (const [turn, text] of ["and this", "and that"].entries()) {
    await call(life, "thread.prompt", thread, { text });
    await turnsOver(life, thread, turn + 2);
  }
  expect(retryOf(thread)).toEqual({ kind: "limit", resetsAt, at: resetsAt + MARGIN, attempt: 0 });
  life.clock.advance(DAY);
  await turnsOver(life, thread, 4);
  expect(asked(thread)).toBe(1);
  expect(retryOf(thread)).toBeUndefined();
});

// spec: DMN-2105, DMN-2106
test("an overloaded provider is asked again after longer and longer waits, twelve times", async () => {
  const life = await lifecycle(automatic());
  const waits = [1, 2, 5, 10, 20, 30, 60, 60, 60, 60, 60, 60];
  const thread = await stopped(life, ...Array.from({ length: waits.length + 1 }, () => busy));
  for (const [attempt, minutes] of waits.entries()) {
    expect(retryOf(thread)).toEqual({ kind: "busy", at: life.clock.now() + minutes * MINUTE, attempt });
    life.clock.advance(minutes * MINUTE);
    await turnsOver(life, thread, attempt + 2);
  }
  expect(transcript(thread)).toContain(`user: ${BUSY_NOTICE}`);
  // It stays for the user to go on with.
  expect(retryOf(thread)).toEqual({ kind: "busy", attempt: 12 });
  life.clock.advance(DAY);
  expect(thread.sending()).toBe(false);
  expect(await call(life, "thread.retry", thread)).toMatchObject({ agentInvoked: true });
  await turnsOver(life, thread, 14);
  expect(retryOf(thread)).toBeUndefined();
});

// spec: DMN-2105, DMN-2106
test("tries that got somewhere, or into another limit, do not count", async () => {
  const life = await lifecycle(automatic());
  const [fiveHours, weekly] = [ORIGIN + HOUR, ORIGIN + 3 * DAY];
  const thread = await stopped(
    life,
    limit(fiveHours),
    limit(fiveHours),
    limit(weekly),
    limit(),
    { ...busy, progress: true },
    limit(),
  );
  const again = async (turn: number) => {
    const { at } = retryOf(thread) ?? {};
    if (at === undefined) throw new Error("nothing is scheduled");
    life.clock.set(at);
    await turnsOver(life, thread, turn);
    return { retry: retryOf(thread), now: at };
  };
  // Refused after its own reset: the provider's clock is behind, or it was wrong.
  expect(await again(2)).toEqual({
    retry: { kind: "limit", resetsAt: fiveHours, at: fiveHours + MARGIN + 10 * MINUTE, attempt: 1 },
    now: fiveHours + MARGIN,
  });
  expect((await again(3)).retry).toEqual({ kind: "limit", resetsAt: weekly, at: weekly + MARGIN, attempt: 0 });
  const unknown = await again(4);
  expect(unknown.retry).toEqual({ kind: "limit", at: unknown.now + 10 * MINUTE, attempt: 1 });
  const progressed = await again(5);
  expect(progressed.retry).toEqual({ kind: "busy", at: progressed.now + MINUTE, attempt: 0 });
  const other = await again(6);
  expect(other.retry).toEqual({ kind: "limit", at: other.now + 10 * MINUTE, attempt: 1 });
});

// spec: DMN-2105, DMN-2106
test("the next try waits for the reset, never less than its place in the row, and trusts no absurd time", () => {
  const now = ORIGIN;
  const next = (retry: Partial<ThreadRetry>) => {
    const at = nextTry({ kind: "limit", attempt: 0, ...retry }, now);
    return at === undefined ? undefined : (at - now) / MINUTE;
  };
  expect(next({ resetsAt: now + 5 * HOUR })).toBe(300.5);
  expect(next({ resetsAt: now + 1_000 })).toBeCloseTo(0.5167, 3);
  // A reset that keeps moving a few seconds ahead must not be followed at its pace.
  expect(next({ resetsAt: now + 1_000, attempt: 4 })).toBe(20);
  expect(next({ resetsAt: now + 5 * HOUR, attempt: 4 })).toBe(300.5);
  expect(next({ resetsAt: now - HOUR })).toBe(10);
  expect(next({})).toBe(10);
  expect(next({ kind: "busy" })).toBe(1);
  expect(next({ resetsAt: now + 31 * DAY })).toBe(31 * 24 * 60 + 0.5);
  expect(next({ resetsAt: now + 400 * DAY })).toBe(10);
  expect(next({ attempt: 12 })).toBeUndefined();
  expect(next({ attempt: 12, resetsAt: now + HOUR })).toBeUndefined();
});

// spec: PRT-750, DMN-2106
test("thread.retry goes on at once, and a try the agent did not take changes nothing", async () => {
  const life = await lifecycle(automatic());
  const resetsAt = ORIGIN + HOUR;
  const thread = await stopped(life, limit(resetsAt), "refuse", limit(resetsAt));
  const waiting = retryOf(thread);
  expect(await call(life, "thread.retry", thread)).toBe("omp_error");
  expect(retryOf(thread)).toEqual(waiting);
  // Asked before the reset the provider stops it again, which is no failed try of the daemon.
  expect(await call(life, "thread.retry", thread)).toEqual({ agentInvoked: true, promptId: expect.any(String) });
  await turnsOver(life, thread, 2);
  expect(retryOf(thread)).toEqual(waiting);
  expect(await call(life, "thread.retry", thread)).toMatchObject({ agentInvoked: true });
  await turnsOver(life, thread, 3);
  expect(asked(thread)).toBe(2);
  expect(retryOf(thread)).toBeUndefined();
  expect(await call(life, "thread.retry", thread)).toBe("conflict");
});

// spec: DMN-2106
test("a try the agent refuses counts and the next one follows; one whose outcome is unknown ends them", async () => {
  const logs = logged();
  const life = await lifecycle({ ...automatic(), log: logs.log });
  const thread = await stopped(life, busy, "refuse", "unknown");
  const refused = logs.next("cannot go on");
  life.clock.advance(MINUTE);
  await refused;
  expect(retryOf(thread)).toEqual({ kind: "busy", at: life.clock.now() + 2 * MINUTE, attempt: 1 });
  const lost = logs.next("cannot go on");
  life.clock.advance(2 * MINUTE);
  await lost;
  expect(retryOf(thread)).toEqual({ kind: "busy", attempt: 2 });
  life.clock.advance(DAY);
  expect(thread.sending()).toBe(false);
});

// spec: PRT-751
test("thread.auto_retry cancels what the daemon would do and has it done without the setting", async () => {
  const life = await lifecycle(automatic());
  const resetsAt = ORIGIN + HOUR;
  const thread = await stopped(life, limit(resetsAt), busy);
  expect(await call(life, "thread.auto_retry", thread, { enabled: false })).toEqual({});
  expect(retryOf(thread)).toEqual({ kind: "limit", resetsAt, attempt: 0 });
  life.clock.set(resetsAt + MARGIN);
  expect(thread.sending()).toBe(false);
  // The reset passed meanwhile: a new row of tries starts now.
  expect(await call(life, "thread.auto_retry", thread, { enabled: true })).toEqual({});
  expect(retryOf(thread)).toEqual({ kind: "limit", resetsAt, at: life.clock.now() + 10 * MINUTE, attempt: 0 });
  life.clock.advance(10 * MINUTE);
  await turnsOver(life, thread, 2);
  expect(retryOf(thread)).toMatchObject({ kind: "busy", attempt: 1 });

  const off = await lifecycle({ ...config({ autoRetry: false }), idleTimeoutMs: 0 });
  const asked = await stopped(off, limit(resetsAt));
  expect(await call(off, "thread.auto_retry", asked, { enabled: true })).toEqual({});
  expect(retryOf(asked)?.at).toBe(resetsAt + MARGIN);
  off.clock.set(resetsAt + MARGIN);
  await turnsOver(off, asked, 2);
  expect(retryOf(asked)).toBeUndefined();
  // Nothing waits any more: there is nothing to cancel, and nothing to schedule.
  expect(await call(off, "thread.auto_retry", asked, { enabled: false })).toEqual({});
  expect(await call(off, "thread.auto_retry", asked, { enabled: true })).toBe("conflict");
  expect(await call(off, "thread.auto_retry", asked, {})).toBe("bad_request");
});

// spec: DMN-2107
test("a child and a disposable thread keep nothing; a job's thread waits for the user", async () => {
  const life = await lifecycle(automatic());
  const main = await stopped(life, busy);
  expect(retryOf(main)?.at).toBeNumber();
  const { workspaceId } = life;
  const of = async (spec: Parameters<typeof life.k.threads.create>[0]) => {
    const thread = life.k.threads.create(spec);
    await thread.conversation.say({ text: endings(limit(ORIGIN + HOUR)), when: "alone" });
    await turnsOver(life, thread, 1);
    return retryOf(thread);
  };
  expect(await of({ workspaceId, client: null, parent: { threadId: main.id, readOnly: false } })).toBeUndefined();
  expect(await of({ workspaceId, client: null, ephemeral: true })).toBeUndefined();
  // The job runs again on its own schedule, and skips a run while its thread is busy.
  expect(await of({ workspaceId, client: null, createdBy: { kind: "job", job: "nightly" } })).toEqual({
    kind: "limit",
    resetsAt: ORIGIN + HOUR,
    attempt: 0,
  });
});

// spec: DMN-2108
test("stopping or archiving a thread cancels its next try and keeps the choice; deleting it ends both", async () => {
  const life = await lifecycle(automatic());
  const resetsAt = ORIGIN + HOUR;
  const [first, second, third] = [
    await stopped(life, limit(resetsAt)),
    await stopped(life, limit(resetsAt)),
    await stopped(life, limit(resetsAt)),
  ];
  await call(life, "thread.stop", first);
  await call(life, "threads.archive", second);
  await call(life, "threads.delete", third);
  for (const thread of [first, second]) expect(retryOf(thread)).toEqual({ kind: "limit", resetsAt, attempt: 0 });
  life.clock.set(resetsAt + MARGIN);
  await settledLoop();
  for (const thread of [first, second, third]) expect(thread.hostState).toBe("stopped");
  expect(life.k.store.db.query("SELECT thread_id FROM thread_retries ORDER BY thread_id").all()).toEqual(
    [first.id, second.id].sort().map((thread_id) => ({ thread_id })),
  );
  // An archived thread stays out of the way even when asked for before it was archived.
  await call(life, "thread.auto_retry", second, { enabled: true });
  life.clock.advance(HOUR);
  await settledLoop();
  expect(second.hostState).toBe("stopped");
  expect(retryOf(second)).toEqual({ kind: "limit", resetsAt, attempt: 0 });
  // The stopped one goes on when the user wants it to: its host starts again.
  expect(first.hostState).toBe("stopped");
  await call(life, "thread.retry", first);
  await untilThread(life.k, first, "the answer", (t) => transcript(t).includes(`assistant: echo: ${LIMIT_NOTICE}`));
});

// spec: DMN-2108
test("an idle host stops while its thread waits, and starts again for the try", async () => {
  const life = await lifecycle(config({ autoRetry: true }));
  const resetsAt = ORIGIN + HOUR;
  const thread = await stopped(life, limit(resetsAt));
  await thread.callsDone();
  for (let passed = 0; passed <= 2 * IDLE_MS; passed += IDLE_MS / 4) life.clock.advance(IDLE_MS / 4);
  expect(thread.hostState).toBe("stopped");
  expect(retryOf(thread)?.at).toBe(resetsAt + MARGIN);
  life.clock.set(resetsAt + MARGIN);
  await untilThread(life.k, thread, "the answer", (t) => transcript(t).includes(`assistant: echo: ${LIMIT_NOTICE}`));
  expect(retryOf(thread)).toBeUndefined();
});

// spec: DMN-2105
test("at most four threads are asked to go on at once", async () => {
  const life = await lifecycle(automatic());
  const threads = [];
  for (let index = 0; index < 6; index++) threads.push(await stopped(life, limit(ORIGIN + HOUR)));
  life.clock.advance(DAY / 2);
  expect(threads.filter((thread) => thread.sending())).toHaveLength(4);
  for (const thread of threads) await turnsOver(life, thread, 2);
  expect(threads.map(asked)).toEqual([1, 1, 1, 1, 1, 1]);
});

// spec: DMN-2109
test("the next daemon keeps every try, makes the missed ones, and leaves those of the day before", async () => {
  const options = automatic();
  const clock = new ManualClock(ORIGIN);
  const first = await lifecycle(options, undefined, clock);
  const soon = await stopped(first, limit(ORIGIN + 10 * MINUTE));
  const later = await stopped(first, limit(ORIGIN + 2 * HOUR));
  const interrupted = await stopped(first, limit(ORIGIN + 10 * MINUTE));
  first.k.threads.update(interrupted.id, { interruptedAt: ORIGIN });
  await first.test.daemon.stop();

  clock.set(ORIGIN + HOUR);
  const second = await lifecycle(options, first.test, clock);
  const [missed, waiting] = [second.k.threads.require(soon.id), second.k.threads.require(later.id)];
  // The time already passed: a manual clock tells only when it is moved.
  clock.advance(0);
  await untilThread(second.k, missed, "the missed try", (t) =>
    transcript(t).includes(`assistant: echo: ${LIMIT_NOTICE}`),
  );
  expect(waiting.hostState).toBe("stopped");
  expect(retryOf(waiting)).toEqual({
    kind: "limit",
    resetsAt: ORIGIN + 2 * HOUR,
    at: ORIGIN + 2 * HOUR + MARGIN,
    attempt: 0,
  });
  // Resuming an interrupted turn is another feature's, with its own notice.
  expect(retryOf(second.k.threads.require(interrupted.id))).toBeUndefined();
  await second.test.daemon.stop();

  clock.set(ORIGIN + 2 * HOUR + MARGIN + DAY + 1);
  const third = await lifecycle(options, first.test, clock);
  const stale = third.k.threads.require(later.id);
  clock.advance(0);
  expect(retryOf(stale)).toEqual({ kind: "limit", resetsAt: ORIGIN + 2 * HOUR, attempt: 0 });
  await settledLoop();
  expect(stale.hostState).toBe("stopped");
}, 15_000);

// spec: DMN-2105
test("the setting decides when a turn stops, not later", async () => {
  const options = config({ autoRetry: false });
  const off = await lifecycle({ ...options, idleTimeoutMs: 0 });
  const { id } = await stopped(off, busy);
  await off.test.daemon.stop();
  writeInit(options.userInit, { autoRetry: true });
  const on = await lifecycle({ ...options, idleTimeoutMs: 0 }, off.test);
  expect(retryOf(on.k.threads.require(id))).toEqual({ kind: "busy", attempt: 0 });
  expect(retryOf(await stopped(on, busy))?.at).toBe(on.clock.now() + MINUTE);
});
