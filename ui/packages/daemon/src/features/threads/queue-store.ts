/**
 * Persists a thread's queued drafts (`steering` and `followUp`, with images) beside its session directory so they
 * survive daemon restarts and crashes (DMN-2114). Clean daemon shutdown stops thread hosts without erasing saved
 * drafts; user-initiated aborts, removals, and dequeuing clear them. After a restart, cold subscriptions show the
 * surviving queue chips, edits and aborts act on them immediately, and `thread.resume` or the next prompt replays
 * them into the started conversation.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activity, decode, wireEvent } from "@omfp/core";
import { Image, type Withdrawn } from "../../agent/conversation.ts";
import type { QueueEdit } from "../../agent/operations.ts";
import type { KernelContext } from "../../kernel/context.ts";
import type { ThreadRuntime } from "../../kernel/threads.ts";
import { RpcFailure } from "../../rpc.ts";

export interface PersistedDraft {
  readonly text: string;
  readonly images?: Image[];
}

export interface PersistedQueue {
  readonly steering: PersistedDraft[];
  readonly followUp: PersistedDraft[];
}

const PersistedDraftDecoder = decode.struct({
  text: decode.str,
  images: decode.optional(decode.arrayOf(Image)),
});

const PersistedQueueDecoder = decode.struct({
  steering: decode.arrayOf(PersistedDraftDecoder),
  followUp: decode.arrayOf(PersistedDraftDecoder),
});

interface InFlightAbort {
  count: number;
  succeeded: boolean;
  snapshot: PersistedQueue;
  cold: PersistedQueue;
}

interface KernelQueueStore {
  stopping: boolean;
  suppressing: boolean;
  /** Latest known live or saved drafts per thread (preserving images across `queue_update`). */
  readonly drafts: Map<string, PersistedQueue>;
  /** Threads whose drafts were restored from disk on startup and have not yet been replayed into a live turn. */
  readonly cold: Set<string>;
  /** Drafts still waiting to be replayed into a newly started turn (merged on disk for crash safety). */
  readonly replaying: Map<string, PersistedQueue>;
  /** Images of recently submitted prompts waiting to match their incoming `queue_update`. */
  readonly pendingImages: Map<string, { readonly text: string; readonly images: readonly Image[] }[]>;
  /** Threads with an in-flight `thread.abort`, keeping persisted drafts on disk until the abort answers (DMN-2145). */
  readonly aborting: Map<string, InFlightAbort>;
}

const stores = new WeakMap<KernelContext, KernelQueueStore>();

function emptyQueue(): PersistedQueue {
  return { steering: [], followUp: [] };
}

function isEmpty(queue: PersistedQueue): boolean {
  return queue.steering.length === 0 && queue.followUp.length === 0;
}

function cloneDraft(draft: PersistedDraft): Withdrawn["soon"][number] {
  return draft.images?.length ? { text: draft.text, images: [...draft.images] } : { text: draft.text };
}

function queuePath(thread: ThreadRuntime): string {
  return join(dirname(thread.sessionDir), "queued-drafts.json");
}

function readQueueFile(file: string): PersistedQueue | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    const decoded = decode.decodeOrUndefined(PersistedQueueDecoder, parsed);
    if (!decoded) return undefined;
    const queue: PersistedQueue = {
      steering: decoded.steering.map((d) => (d.images?.length ? { text: d.text, images: d.images } : { text: d.text })),
      followUp: decoded.followUp.map((d) => (d.images?.length ? { text: d.text, images: d.images } : { text: d.text })),
    };
    return isEmpty(queue) ? undefined : queue;
  } catch {
    return undefined;
  }
}

function writeQueueFile(file: string, queue: PersistedQueue): void {
  if (isEmpty(queue)) {
    rmSync(file, { force: true });
    return;
  }
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(queue), { mode: 0o600 });
  renameSync(tmp, file);
}

function mergeForDisk(live: PersistedQueue, remaining: PersistedQueue | undefined): PersistedQueue {
  if (!remaining || isEmpty(remaining)) return live;
  return {
    steering: [...live.steering, ...remaining.steering],
    followUp: [...live.followUp, ...remaining.followUp],
  };
}

/** Reconciles incoming `queue_update` texts against prior drafts and pending image notes, preserving images. */
function reconcile(
  previous: PersistedQueue,
  pending: { readonly text: string; readonly images: readonly Image[] }[],
  nextSteering: readonly string[],
  nextFollowUp: readonly string[],
): PersistedQueue {
  const pool: PersistedDraft[] = [...previous.steering, ...previous.followUp];
  const take = (text: string): PersistedDraft => {
    const idx = pool.findIndex((item) => item.text === text);
    if (idx >= 0) {
      const [found] = pool.splice(idx, 1);
      if (found) return found;
    }
    const pIdx = pending.findIndex((item) => item.text === text);
    if (pIdx >= 0) {
      const [found] = pending.splice(pIdx, 1);
      if (found) return { text: found.text, images: [...found.images] };
    }
    return { text };
  };
  return {
    steering: nextSteering.map(take),
    followUp: nextFollowUp.map(take),
  };
}

function pushQueueEvent(store: KernelQueueStore, thread: ThreadRuntime, queue: PersistedQueue): void {
  store.suppressing = true;
  try {
    thread.push(
      wireEvent({
        type: "queue_update",
        steering: queue.steering.map((d) => d.text),
        followUp: queue.followUp.map((d) => d.text),
      }),
    );
  } finally {
    store.suppressing = false;
  }
}

function persist(k: KernelContext, store: KernelQueueStore, thread: ThreadRuntime, live: PersistedQueue): void {
  const disk = mergeForDisk(live, store.replaying.get(thread.id));
  try {
    writeQueueFile(queuePath(thread), disk);
  } catch (error) {
    k.log(`thread ${thread.id}: cannot persist queued drafts: ${String(error)}`);
  }
}

/** Installs durable queue tracking for every thread in `k` (DMN-2114). */
export function installQueuePersistence(k: KernelContext): void {
  const store: KernelQueueStore = {
    stopping: false,
    suppressing: false,
    drafts: new Map(),
    cold: new Set(),
    replaying: new Map(),
    pendingImages: new Map(),
    aborting: new Map(),
  };
  stores.set(k, store);

  // Restore any queued drafts left on disk by the previous daemon run.
  for (const thread of k.threads.list()) {
    if (thread.row.swarmId) continue;
    const saved = readQueueFile(queuePath(thread));
    if (!saved) continue;
    store.drafts.set(thread.id, saved);
    store.cold.add(thread.id);
    pushQueueEvent(store, thread, saved);
  }

  k.threads.onEvent((thread, event) => {
    if (store.suppressing || thread.row.swarmId) return;
    // After a thread's conversation was released and re-hydrated, restore its cold queue chips onto the fresh topic.
    if (event.kind === "history" && store.cold.has(thread.id)) {
      const saved = store.drafts.get(thread.id);
      if (
        saved &&
        !isEmpty(saved) &&
        thread.state.queue.steering.length === 0 &&
        thread.state.queue.follow_up.length === 0
      ) {
        pushQueueEvent(store, thread, saved);
      }
      return;
    }
    const step = activity(event);
    if (step?.type !== "queue_update") return;
    if (store.stopping) return;
    const previous = store.drafts.get(thread.id) ?? emptyQueue();
    const pending = store.pendingImages.get(thread.id) ?? [];
    const next = reconcile(previous, pending, step.steering, step.followUp);
    if (pending.length === 0) store.pendingImages.delete(thread.id);
    if (isEmpty(next)) store.drafts.delete(thread.id);
    else store.drafts.set(thread.id, next);
    const activeAbort = store.aborting.get(thread.id);
    if (activeAbort !== undefined) {
      // Keep persisted drafts intact on disk until `thread.abort` actually succeeds (DMN-2145).
      if (!isEmpty(next)) {
        activeAbort.snapshot = mergeForDisk(activeAbort.cold, next);
        persist(k, store, thread, activeAbort.snapshot);
      }
      return;
    }
    persist(k, store, thread, next);
  });

  k.threads.onStopped((thread, how) => {
    if (how === "remove") {
      store.drafts.delete(thread.id);
      store.cold.delete(thread.id);
      store.replaying.delete(thread.id);
      store.pendingImages.delete(thread.id);
      store.aborting.delete(thread.id);
    }
  });

  // Freeze persisted queues before thread hosts drain so daemon restarts never wipe waiting drafts.
  k.onStop(() => {
    store.stopping = true;
  });
}

/** Notes images carried by a prompt about to be sent so an incoming `queue_update` retains them. */
export function noteQueuedImages(
  k: KernelContext,
  thread: ThreadRuntime,
  text: string,
  images: readonly Image[] | undefined,
): void {
  if (!images?.length) return;
  const store = stores.get(k);
  if (!store) return;
  let list = store.pendingImages.get(thread.id);
  if (!list) {
    list = [];
    store.pendingImages.set(thread.id, list);
  }
  list.push({ text, images: [...images] });
  if (list.length > 64) list.shift();
}

/**
 * Edits persisted drafts restored from disk before a turn has replayed them (`thread.queue.remove` /
 * `thread.queue.promote`). Returns `undefined` when this thread has no un-replayed cold drafts.
 */
export function editSavedQueue(
  k: KernelContext,
  thread: ThreadRuntime,
  op: "remove" | "promote",
  edit: QueueEdit,
): { removed: true; images?: Image[] } | { promoted: true } | undefined {
  const store = stores.get(k);
  if (!store || thread.row.swarmId || !store.cold.has(thread.id)) return undefined;
  const saved = store.drafts.get(thread.id);
  if (!saved || isEmpty(saved)) {
    store.cold.delete(thread.id);
    return undefined;
  }
  const list = edit.queue === "steering" ? saved.steering : saved.followUp;
  const at = list.findIndex((item) => item.text === edit.message);
  if (at < 0)
    throw new RpcFailure("not_found", "That message is not queued. The queue is unchanged. Check the latest drafts.");
  const [taken] = list.splice(at, 1);
  if (!taken)
    throw new RpcFailure("not_found", "That message is not queued. The queue is unchanged. Check the latest drafts.");
  if (op === "promote") saved.steering.push(taken);
  if (isEmpty(saved)) {
    store.drafts.delete(thread.id);
    store.cold.delete(thread.id);
  }
  persist(k, store, thread, saved);
  pushQueueEvent(store, thread, saved);
  if (op === "promote") return { promoted: true };
  return taken.images?.length ? { removed: true, images: [...taken.images] } : { removed: true };
}

function cloneQueue(queue: PersistedQueue): PersistedQueue {
  return {
    steering: queue.steering.map(cloneDraft),
    followUp: queue.followUp.map(cloneDraft),
  };
}

function withdrawnToQueue(withdrawn: Withdrawn | undefined): PersistedQueue {
  if (!withdrawn) return emptyQueue();
  return {
    steering: withdrawn.soon.map(cloneDraft),
    followUp: withdrawn.after.map(cloneDraft),
  };
}

/**
 * Withdraws persisted drafts restored from disk before a turn has replayed them (`thread.abort`). Returns `undefined`
 * when this thread has no un-replayed cold drafts.
 */
export function abortSavedQueue(k: KernelContext, thread: ThreadRuntime): Withdrawn | undefined {
  const store = stores.get(k);
  if (!store || thread.row.swarmId || !store.cold.has(thread.id)) return undefined;
  const saved = store.drafts.get(thread.id);
  store.cold.delete(thread.id);
  store.drafts.delete(thread.id);
  if (!saved || isEmpty(saved)) return undefined;
  persist(k, store, thread, emptyQueue());
  pushQueueEvent(store, thread, emptyQueue());
  return {
    soon: saved.steering.map(cloneDraft),
    after: saved.followUp.map(cloneDraft),
  };
}

/**
 * Takes un-replayed cold drafts before stopping a running host, leaving disk untouched until {@link beginAbort}'s
 * `finish` commits or restores them (DMN-2145).
 */
export function takeColdQueueForAbort(k: KernelContext, thread: ThreadRuntime): Withdrawn | undefined {
  const store = stores.get(k);
  if (!store || thread.row.swarmId || !store.cold.has(thread.id)) return undefined;
  const saved = store.drafts.get(thread.id);
  store.cold.delete(thread.id);
  store.drafts.delete(thread.id);
  if (!saved || isEmpty(saved)) return undefined;
  return {
    soon: saved.steering.map(cloneDraft),
    after: saved.followUp.map(cloneDraft),
  };
}

/**
 * Guards persisted queued drafts across an in-flight `thread.abort` (DMN-2145): an empty `queue_update` emitted by
 * the worker before `stop` completes does not erase `queued-drafts.json` until `finish(true)` confirms the caller
 * received the drafts. If every overlapping abort in the wave fails, any cleared drafts are restored to disk and
 * re-published as cold queue chips so nothing is lost.
 */
export function beginAbort(
  k: KernelContext,
  thread: ThreadRuntime,
  cold?: Withdrawn,
): { readonly finish: (succeeded: boolean) => void } {
  const store = stores.get(k);
  if (!store || thread.row.swarmId) return { finish: () => {} };
  const coldQueue = withdrawnToQueue(cold);
  const existing = store.aborting.get(thread.id);
  if (existing !== undefined) {
    existing.count++;
    if (!isEmpty(coldQueue)) {
      existing.cold = mergeForDisk(existing.cold, coldQueue);
      existing.snapshot = mergeForDisk(coldQueue, existing.snapshot);
    }
  } else {
    const live = store.drafts.get(thread.id);
    const snapshot = mergeForDisk(coldQueue, live ? cloneQueue(live) : undefined);
    store.aborting.set(thread.id, { count: 1, succeeded: false, snapshot, cold: coldQueue });
    if (!isEmpty(snapshot)) persist(k, store, thread, snapshot);
  }
  let done = false;
  return {
    finish(succeeded: boolean): void {
      if (done) return;
      done = true;
      const active = store.aborting.get(thread.id);
      if (active === undefined) return;
      if (succeeded) active.succeeded = true;
      active.count--;
      if (active.count > 0) return;
      store.aborting.delete(thread.id);
      if (store.stopping) return;
      const live = store.drafts.get(thread.id) ?? emptyQueue();
      if (active.succeeded) {
        persist(k, store, thread, live);
        if (isEmpty(live) && (thread.state.queue.steering.length > 0 || thread.state.queue.follow_up.length > 0)) {
          pushQueueEvent(store, thread, emptyQueue());
        }
        return;
      }
      if (isEmpty(live)) {
        if (!isEmpty(active.snapshot)) {
          const restored = cloneQueue(active.snapshot);
          store.drafts.set(thread.id, restored);
          store.cold.add(thread.id);
          persist(k, store, thread, restored);
          pushQueueEvent(store, thread, restored);
        } else {
          persist(k, store, thread, emptyQueue());
        }
        return;
      }
      if (!isEmpty(active.cold)) {
        const merged = mergeForDisk(active.cold, live);
        store.drafts.set(thread.id, merged);
        store.cold.add(thread.id);
        persist(k, store, thread, merged);
        pushQueueEvent(store, thread, merged);
      } else {
        persist(k, store, thread, live);
      }
    },
  };
}

/**
 * Re-enqueues any persisted drafts restored from disk into `thread`'s now-running conversation, preserving priority
 * (`steering` as `"soon"`, `followUp` as `"after"`) and images (DMN-2114). Un-sent drafts stay persisted on disk if
 * a send fails so nothing is dropped.
 */
export async function replaySavedQueue(k: KernelContext, thread: ThreadRuntime): Promise<void> {
  const store = stores.get(k);
  if (!store?.cold.has(thread.id)) return;
  const saved = store.drafts.get(thread.id);
  store.cold.delete(thread.id);
  store.drafts.delete(thread.id);
  if (!saved || isEmpty(saved)) return;

  const remaining: PersistedQueue = {
    steering: saved.steering.map(cloneDraft),
    followUp: saved.followUp.map(cloneDraft),
  };
  store.replaying.set(thread.id, remaining);
  // Clear the cold chips before live queue_updates arrive from the worker.
  pushQueueEvent(store, thread, emptyQueue());
  try {
    while (remaining.steering.length > 0) {
      const next = remaining.steering[0];
      if (!next) break;
      noteQueuedImages(k, thread, next.text, next.images);
      await thread.conversation.say({
        text: next.text,
        ...(next.images?.length ? { images: [...next.images] } : {}),
        when: "soon",
      });
      remaining.steering.shift();
      persist(k, store, thread, store.drafts.get(thread.id) ?? emptyQueue());
    }
    while (remaining.followUp.length > 0) {
      const next = remaining.followUp[0];
      if (!next) break;
      noteQueuedImages(k, thread, next.text, next.images);
      await thread.conversation.say({
        text: next.text,
        ...(next.images?.length ? { images: [...next.images] } : {}),
        when: "after",
      });
      remaining.followUp.shift();
      persist(k, store, thread, store.drafts.get(thread.id) ?? emptyQueue());
    }
  } catch (error) {
    k.log(`thread ${thread.id}: cannot replay remaining queued drafts: ${String(error)}`);
    if (!isEmpty(remaining)) {
      const merged = mergeForDisk(store.drafts.get(thread.id) ?? emptyQueue(), remaining);
      store.drafts.set(thread.id, merged);
      store.cold.add(thread.id);
      persist(k, store, thread, merged);
      pushQueueEvent(store, thread, merged);
    }
  } finally {
    store.replaying.delete(thread.id);
  }
}
