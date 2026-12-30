/**
 * One thread in the kernel: its row, the event log of its `thread/<id>` topic (the `ThreadEvent`s its host sends,
 * folded by the `@omfp/core` reducer, its images by reference: `thread-images.ts`, DMN-1697), and its supervised thread
 * host (`hosts/thread.ts`, one agent session), started on demand. The kernel owns the `process` events: `starting` before
 * a start, `running` once the host's `init` answered, `failed` (then `starting` again when the supervisor restarts it)
 * when it went away, `stopped` on `thread.stop`. Every successful start begins a new epoch of the topic. Before its
 * host ever ran, the topic is hydrated once from the harness's saved history. The host's
 * `kernel.workspace_eval` calls go to the thread's workspace host. Whenever the reducer changes what the thread's
 * `ThreadSummary` shows (process, settled, needs attention: a pending dialog or an `omfp_card` call waiting for its
 * answer, DMN-911), the kernel hears it to update the index.
 *
 * For the idle reaper (`features/lifecycle.ts`, DMN-034) a thread knows its subscriptions (PRT-025): watching it, or
 * only keeping it (`watch: false`, PRT-222), when it was last used (an event, a call of its host, a subscription that
 * ended or stopped watching) and how many calls of its host are in flight, including startup (DMN-1069). A stop
 * cancels starts still waiting for the user host, before the supervisor takes over (DMN-1909). A creator or job
 * reserves its prompt across setup. Only its original worker may take the settings and prompt (DMN-1911, DMN-1917).
 * After daemon shutdown (`close`) its host cannot start again. A stopped thread that nothing follows can `release`
 * its conversation (DMN-365). Its topic starts over empty in a new epoch, hydrated on demand from the session file.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  activity,
  decode,
  emptyThreadState,
  isObject,
  type LimitWindow,
  LimitWindows,
  type ProcessState,
  reduce,
  type ThreadEvent,
  type ThreadState,
} from "@omfp/core";
import type { ThreadQueueSummary, ThreadSummary } from "@omfp/protocol";
import { Conversation, type Said } from "../agent/conversation.ts";
import type { Harness } from "../agent/harness.ts";
import { complete, managed, offered } from "../agent/offer.ts";
import { Operations } from "../agent/operations.ts";
import type { Permit } from "../agent/tasks.ts";
import { asking, readNotice, serve } from "../capability.ts";
import { Continuation, readPromptId, ThreadDelivery, ThreadNotices } from "../contracts.ts";
import { startFailure } from "../refusal.ts";
import { RpcFailure } from "../rpc.ts";
import { Host } from "../supervisor.ts";
import type { TelemetryHub } from "../telemetry/hosts.ts";
import { hostFailure } from "./errors.ts";
import { EventLog } from "./event-log.ts";
import { secret } from "./ids.ts";
import { QueueTracker, sameQueueSummary } from "./queue-pace.ts";
import type { ThreadRow } from "./store.ts";
import { type KeptImage, ThreadImages } from "./thread-images.ts";
import type { HostTiming, WorkspaceRuntime } from "./workspaces.ts";

/** A subscription to a thread's topic (PRT-025): it watches the thread, or only keeps it (PRT-222), until closed. */
export interface ThreadWatch {
  /** Whether it watches the thread (PRT-223); one that stops watching counts as a use (DMN-034). */
  set(watching: boolean): void;
  /** The subscription ended: a use of the thread (DMN-034). */
  close(): void;
}

/** Events of a thread kept for replay. */
const THREAD_CAPACITY = 4096;

/** Only the owner of the current setup may submit its prepared prompt (DMN-1911). */
interface PromptSetup {
  state: "preparing" | "sent" | "cancelled";
}

// These replies and notices belong to a live agent. Never wake a replacement to accept them.
const liveOnly = new Set([
  Operations.queueRemove.name,
  Operations.queuePromote.name,
  Operations.recordVoiceLog.name,
  Operations.ended.name,
  Operations.notice.name,
  Operations.cardAnswer.name,
  Conversation.answer.name,
]);

export { LONG_CALL_DEADLINE_MS } from "../agent/conversation.ts";

/** A worker accepts an ID for a turn or reports why its draft cannot start (DMN-1914, DMN-1915). */
export type PromptListener = (
  thread: ThreadRuntime,
  promptId: string,
  change: "taken" | "withdrawn" | "stranded",
) => void;

/** What a thread needs from the kernel. */
export interface ThreadContext {
  dataDir: string;
  harness: Harness;
  /** `/images/<key>`: where the images of threads' topics are served (DMN-1697). */
  imageBase: string;
  timing: HostTiming;
  workspace: WorkspaceRuntime;
  /** The thread's summary may have changed. */
  changed(thread: ThreadRuntime): void;
  /** An event was pushed to the thread's topic. */
  event(thread: ThreadRuntime, event: ThreadEvent): void;
  prompt: PromptListener;
  /** The thread's worker reported windows of its account's allowance (DMN-2103). */
  limits(thread: ThreadRuntime, windows: readonly LimitWindow[]): void;
  log(line: string): void;
  /** The kernel's telemetry, handed to the thread's host. */
  telemetry: TelemetryHub;
  /** The time of the daemon (`DaemonOptions.clock`), in Unix ms. */
  now(): number;
  /** The summary fields features add (`ThreadRegistry.extend`). */
  parts(thread: ThreadRuntime): Partial<ThreadSummary>;
  /** Waits for daemon-wide declarations before taking a host init snapshot (DMN-1690). */
  readyForHost(): Promise<void>;
}

/** One thread. */
export class ThreadRuntime {
  #log: EventLog<ThreadEvent, ThreadState>;
  /** The images of the topic, which its events carry by reference (DMN-1697). */
  readonly #images: ThreadImages;
  #host: Host | undefined;
  #stops = 0;
  #offer: Harness["initial"];
  offers(key: keyof typeof Operations): boolean {
    return this.#offer.has(key);
  }
  /** What the summary showed of the state at the last `changed`. */
  #shown: Shown;
  #hydration: Promise<void> | undefined;
  /** A hydration reads the session file. */
  #hydrating = false;
  /** The conversation was released and nothing was pushed since. */
  #released = false;
  #workspace: WorkspaceRuntime;
  /** Replaced by a move to another workspace, whose folder is part of a native account's grant (DMN-2125). */
  #harness: Harness;
  /** Whether each live subscription watches the thread (PRT-025, PRT-222). */
  readonly #watchers = new Set<{ watching: boolean }>();
  #lastUsed: number;
  #calls = 0;
  #prompts = 0;
  #setup: PromptSetup | undefined;
  #continuing: Continuation | undefined;
  readonly #onReply = new Set<() => void>();
  /** Resolved once {@link calls} is back to 0. */
  #callsDone: { promise: Promise<void>; resolve: () => void } | undefined;
  /** Why the host never starts again: the daemon shuts down, or the thread was deleted. */
  #closed: RpcFailure | undefined;
  /** The `omfp_card` calls waiting for `card.answer` (DMN-911), by tool call id: from their `{ status: "waiting" }`
   * partial result to their end, or until their host stops running. */
  readonly #waitingCards = new Set<string>();
  /** Live queue depth and pacing for `ThreadSummary.queue` (DMN-2094, PRT-746). */
  readonly #queue: QueueTracker;
  /** The {@link settledTurn} promises waiting for the agent to settle. */
  readonly #settleWaiters: (() => void)[] = [];

  constructor(
    readonly row: ThreadRow,
    private readonly context: ThreadContext,
  ) {
    this.#harness = context.harness;
    this.#offer = row.swarmId ? managed(context.harness.initial) : context.harness.initial;
    this.#log = new EventLog(`thread/${row.id}`, secret(12), emptyThreadState(), reduce, THREAD_CAPACITY);
    this.#images = new ThreadImages(`${context.imageBase}/${row.id}`);
    this.#queue = new QueueTracker(context.now);
    this.#shown = this.#stateShown();
    this.#workspace = context.workspace;
    this.#lastUsed = context.now();
  }

  /** The event log of the thread's `thread/<id>` topic; a new one after `release`. */
  get log(): EventLog<ThreadEvent, ThreadState> {
    return this.#log;
  }

  /**
   * Forgets the thread's conversation (DMN-365) when its host is stopped (not failed), nothing needs the user, no call
   * of its host or hydration is under way and no subscription follows it: the topic starts over empty in a new epoch,
   * and the next `hydrate` reads the session file again. The summary stays the same. Answers whether it released.
   */
  release(): boolean {
    const shown = this.#stateShown();
    if (
      this.#released ||
      this.hostState !== "stopped" ||
      shown.process.state !== "stopped" ||
      shown.attention ||
      this.#calls > 0 ||
      this.#hydrating ||
      this.#watchers.size > 0 ||
      this.#log.followers > 0
    ) {
      return false;
    }
    this.#log = new EventLog(`thread/${this.id}`, secret(12), emptyThreadState(), reduce, THREAD_CAPACITY);
    this.#images.clear();
    this.#queue.clear();
    this.#hydration = undefined;
    this.#released = true;
    this.#shown = this.#stateShown();
    return true;
  }

  /** Whether a subscription watches the thread (PRT-025); those only keeping it do not count (PRT-222). */
  get watched(): boolean {
    for (const watcher of this.#watchers) if (watcher.watching) return true;
    return false;
  }

  /** When the thread was last used: its last event, call of its host, or subscription that ended or stopped watching. */
  get lastUsed(): number {
    return this.#lastUsed;
  }

  /** Calls of the thread's host in flight. */
  get calls(): number {
    return this.#calls;
  }

  /** DMN-1750. An ordinary send can be ahead of agent_start. A refusal
   * need not emit any agent event, so wake interested schedulers on reply. */
  sending(onReply?: () => void): boolean {
    if (this.#prompts && onReply) this.#onReply.add(onReply);
    return this.#prompts > 0 || this.#continuing !== undefined;
  }

  /** A settlement does not end prompts the native host will still run (DMN-1913). */
  continues(promptId?: string): boolean {
    return this.#continuing !== undefined && (promptId === undefined || this.#continuing.has(promptId));
  }

  /** Resolves once no call of the thread's host is in flight (a test moving a manual clock waits on it). */
  callsDone(): Promise<void> {
    if (this.#calls === 0) return Promise.resolve();
    this.#callsDone ??= Promise.withResolvers<void>();
    return this.#callsDone.promise;
  }

  /** Counts a subscription to the thread's topic until it is closed (PRT-025, PRT-222). */
  watch(watching: boolean): ThreadWatch {
    const watcher = { watching };
    this.#watchers.add(watcher);
    return {
      set: (watching) => {
        if (!this.#watchers.has(watcher)) return;
        watcher.watching = watching;
        if (!watching) this.#used();
      },
      close: () => {
        if (this.#watchers.delete(watcher)) this.#used();
      },
    };
  }

  /** Only on initial creation. An existing row must never recreate missing history. */
  initialize() {
    this.#harness.create?.(this.sessionDir);
  }

  /** The thread's own session directory. */
  get sessionDir(): string {
    return join(this.context.dataDir, "threads", this.id, "sessions");
  }

  /**
   * Fills the topic with the newest session's transcript, once, unless the host already sent its own history: what a
   * window shows of a thread whose host is not running.
   */
  hydrate(): Promise<void> {
    if (this.#log.state.session !== null) return Promise.resolve();
    if (this.#hydration === undefined) {
      this.#hydrating = true;
      this.#hydration = this.#harness
        .history(this.sessionDir)
        .then(
          (history) => {
            if (history !== undefined && this.#log.state.session === null) this.push(history);
          },
          (error: unknown) => this.context.log(`thread ${this.id}: cannot read its session: ${String(error)}`),
        )
        .finally(() => {
          this.#hydrating = false;
        });
    }
    return this.#hydration;
  }

  get id(): string {
    return this.row.id;
  }

  get workspace(): WorkspaceRuntime {
    return this.#workspace;
  }

  /**
   * Moves the thread to `workspace` (the kernel's `threads.move`): its host stops, and its next start runs in the new
   * workspace's folder; its topic log and session stay. Keep the supervisor so a new worker waits for the old
   * one's drain (DMN-1785). The init function and port handlers read the workspace and the harness at each launch.
   */
  rebind(workspace: WorkspaceRuntime, harness: Harness): void {
    this.stop();
    this.#workspace = workspace;
    this.#harness = harness;
    this.row.workspaceId = workspace.id;
  }

  /** The reducer's state of the thread's topic. */
  get state(): ThreadState {
    return this.log.state;
  }

  /** Where the thread's host is in its life; `stopped` before it ever started. */
  get hostState(): Host["state"] {
    return this.#host?.state ?? "stopped";
  }

  /** Whether the thread needs the user (DMN-911): a pending dialog or an `omfp_card` call waiting for its answer. */
  get needsAttention(): boolean {
    return this.#stateShown().attention;
  }

  /** The thread as the `index` topic shows it. */
  summary(): ThreadSummary {
    const { process, settled, attention, queue } = this.#stateShown();
    return {
      id: this.id,
      ...(this.row.swarmId && { swarmId: this.row.swarmId }),
      ...(this.row.harness && { harness: this.#harness.identity ?? this.row.harness.identity }),
      ...(this.#offer === complete ? {} : { agentMethods: this.#offer.methods }),
      title: this.row.title,
      titleSource: this.row.titleSource,
      workspaceId: this.row.workspaceId,
      process,
      settled,
      needsAttention: attention,
      provenance: { createdBy: this.row.createdBy, client: this.row.client },
      ...(queue === undefined ? {} : { queue }),
      createdAt: this.row.createdAt,
      updatedAt: this.row.updatedAt,
      position: this.row.position,
      ...(this.row.archivedAt === null ? {} : { archivedAt: this.row.archivedAt }),
      ...(this.row.interruptedAt === null ? {} : { interruptedAt: this.row.interruptedAt }),
      ...(this.row.forkedFrom === null ? {} : { forkedFrom: this.row.forkedFrom }),
      ...(this.row.parentThreadId === null
        ? {}
        : {
            parentThreadId: this.row.parentThreadId,
            depth: this.row.depth,
            ...(this.row.readOnly && { readOnly: true }),
          }),
      ...(this.row.tools === null ? {} : { tools: this.row.tools }),
      ...(this.row.ephemeral && { ephemeral: true }),
      ...this.context.parts(this),
    };
  }

  /** The image of the topic with this hash (DMN-1697), while the topic shows it. */
  image(hash: string): KeptImage | undefined {
    return this.#images.get(hash);
  }

  /** Restores inline image blocks when serializing for legacy consumers. */
  inlineImage(key: string, value: unknown): unknown {
    return this.#images.inline(key, value);
  }

  /** Applies one event to the thread's topic, its images by reference (DMN-1697); listeners get it as it came. */
  push(event: ThreadEvent): void {
    if (event.kind === "process" || activity(event)?.type === "agent_start") this.#continuing = undefined;
    this.#harness.tools?.observe?.(event);
    this.#log.push(this.#images.externalize(event));
    this.#images.retain(this.#log, event.kind);
    this.#released = false;
    if (this.#log.state.settled && this.#settleWaiters.length > 0) {
      for (const resolve of this.#settleWaiters.splice(0)) resolve();
    }
    this.#trackCards(event);
    this.#trackQueue(event);
    this.#used();
    this.context.event(this, event);
    this.#publishIfChanged();
  }

  /** What the thread's worker reports of its account's allowance (DMN-2103). Its turn never depends on it. */
  noteLimits(report: unknown): void {
    const windows = decode.decodeOrUndefined(LimitWindows, report);
    if (windows !== undefined) this.context.limits(this, windows);
  }

  /** Starts the thread's host unless it runs; fails with `thread_failed` when it cannot start. */
  async start(): Promise<Host> {
    if (this.#closed !== undefined) throw this.#closed;
    if (!this.authorized) throw this.#reserved();
    if (this.#host?.state === "running") return this.#host;
    const stops = this.#stops;
    await this.context.readyForHost();
    if (!this.authorized) throw this.#reserved();
    if (this.#closed !== undefined) throw this.#closed;
    if (stops !== this.#stops)
      throw new RpcFailure("conflict", "This thread stopped during startup. Nothing was sent. Try again to start it.");
    const host = this.#host ?? this.#createHost();
    this.#host = host;
    if (host.state === "running") return host;
    const alreadyStarting = host.state === "starting";
    // A host left failed may refuse to start (DMN-1717): the thread then stays failed, and says so.
    const starting = host.start();
    if (!alreadyStarting && this.hostState === "starting") this.#process({ state: "starting" });
    try {
      await starting;
    } catch (error) {
      throw startFailure(error);
    }
    return host;
  }

  /** The conversation with the thread's agent (`agent/conversation.ts`), its host started first when needed. */
  readonly conversation = asking(Conversation, (name, asked, deadlineMs) => this.call(name, asked, deadlineMs));

  requireSender(): void {
    this.requireIndependent();
    if (this.#setup)
      throw new RpcFailure(
        "conflict",
        "This thread is preparing another prompt. Nothing was sent. Wait for setup to finish and try again.",
      );
  }

  /** One send after startup and settings, while the creator can still roll back or the job is listening for its turn. */
  reservePrompt() {
    this.requireSender();
    const owner: PromptSetup = { state: "preparing" };
    this.#setup = owner;
    this.#beginCall(true);
    const prepared = () => {
      const host = this.#host;
      if (this.#setup !== owner || owner.state !== "preparing" || host?.state !== "running")
        throw new RpcFailure(
          "conflict",
          "The thread is no longer ready for this prompt. Nothing was sent. Start a new request to try again.",
        );
      return host;
    };
    const { say } = asking(Conversation, (name, value, deadline) => {
      const host = prepared();
      owner.state = "sent";
      return this.#callHost(host, name, value, deadline);
    });
    return {
      say,
      // Take the ID at each settings dispatch. A stop or crash can invalidate setup between methods.
      readyThreadId: () => {
        prepared();
        return this.id;
      },
      [Symbol.dispose]: () => {
        if (this.#setup !== owner) return;
        this.#setup = undefined;
        this.#endCall(true);
      },
    };
  }

  #permit: Permit | undefined;
  get permit() {
    return this.#permit;
  }
  get authorized() {
    return !this.row.swarmId || this.#permit?.current() === true;
  }

  /** Only the holder of a live claim can send to its reserved thread. Recheck after host startup. */
  async dispatch(runId: string, permit: Permit, said: Said) {
    if (runId !== this.row.swarmId || !permit.current()) throw this.#reserved();
    this.#permit = permit;
    permit.signal.addEventListener(
      "abort",
      () => {
        if (this.#permit === permit) this.#permit = undefined;
      },
      { once: true },
    );
    const host = await this.start();
    if (this.#permit !== permit || !permit.current()) throw this.#reserved();
    return asking(Conversation, (name, value, deadline) => this.#callHost(host, name, value, deadline)).say(said);
  }
  requireIndependent() {
    if (this.row.swarmId) throw this.#reserved();
  }
  #reserved() {
    return new RpcFailure("conflict", "A swarm owns this thread. Nothing changed. Use the run's controls.");
  }

  answerTool(answer: Parameters<typeof this.conversation.answer>[0]) {
    return this.#harness.tools?.answer?.(answer) ?? false;
  }
  readonly agent = asking(Operations, (name, value, deadline) => this.call(name, value, deadline));

  /** Live replies and managed reads never start a replacement worker (DMN-1669, DMN-1771). */
  async call(method: string, params: unknown, deadlineMs?: number): Promise<unknown> {
    if (method === Conversation.say.name) this.requireSender();
    if (method === Conversation.stop.name) this.requireIndependent();
    this.#harness.initial.require(method);
    if (!this.row.swarmId && !liveOnly.has(method)) return this.#callHost("start", method, params, deadlineMs);
    if (this.#host?.state !== "running") throw new RpcFailure("conflict", `thread ${this.id} is not running`);
    return this.#callHost(this.#host, method, params, deadlineMs);
  }

  async #callHost(target: Host | "start", method: string, params: unknown, deadlineMs?: number): Promise<unknown> {
    // Reserve the call before the first wait. A move must not redirect a cold prompt to another workspace.
    const prompt = method === Conversation.say.name;
    const isRemove = method === Operations.queueRemove.name;
    const isPromote = method === Operations.queuePromote.name;
    const isStop = method === Conversation.stop.name;
    const endEdit = isRemove || isPromote ? this.#queue.beginEdit() : undefined;
    const endStop = isStop ? this.#queue.beginStop() : undefined;
    let removed = false;
    this.#beginCall(prompt);
    try {
      const host = target === "start" ? await this.start() : target;
      if (host !== this.#host || host.state !== "running")
        throw new RpcFailure(
          "conflict",
          "The thread stopped before dispatch. Nothing changed. Start the thread and try again.",
        );
      this.#offer.require(method);
      const result = await host.call(method, params, deadlineMs);
      if (isRemove && isObject(result) && result.removed === true) removed = true;
      return result;
    } catch (error) {
      throw hostFailure(error, "thread_failed");
    } finally {
      endEdit?.(removed);
      endStop?.();
      this.#endCall(prompt);
      if (endEdit !== undefined || endStop !== undefined) this.#publishIfChanged();
    }
  }

  #beginCall(prompt: boolean): void {
    if (prompt) this.#prompts++;
    this.#calls++;
    this.#used();
  }

  #endCall(prompt: boolean): void {
    this.#calls--;
    if (prompt && --this.#prompts === 0) {
      for (const wake of this.#onReply) wake();
      this.#onReply.clear();
    }
    this.#used();
    if (this.#calls === 0) {
      this.#callsDone?.resolve();
      this.#callsDone = undefined;
    }
  }

  /** Sends a one-way notice to the thread's host while it runs (an agent tool's partial result). */
  notify(name: string, payload: unknown): void {
    if (this.#host?.state === "running") this.#host.notify(name, payload);
  }

  /**
   * Resolves once the thread is settled: at once when it is, else when its agent's turn settles or its host leaves
   * `running`. What ends the host of the agent asking for it waits for this (DMN-1078), so the agent's call is
   * answered, its result recorded and its turn ended first.
   */
  settledTurn(): Promise<void> {
    if (this.#log.state.settled) return Promise.resolve();
    return new Promise((resolve) => this.#settleWaiters.push(resolve));
  }

  /** Terminates the thread's host, if any runs, once it ended its shell commands; resolves when it is gone. */
  stop(): Promise<void> {
    this.#stops++;
    if (this.#setup) this.#setup.state = "cancelled";
    const host = this.#host;
    if (!host) return Promise.resolve();
    const changed = host.state !== "stopped";
    const stopped = host.stop();
    if (changed) this.#process({ state: "stopped" });
    return stopped;
  }

  /**
   * Terminates the thread's host and refuses to start it again, failing a start with `reason`: the daemon shuts down
   * (DMN-1071), or the thread was deleted and a call still waiting for it (`thread.state` hydrating) must not bring it
   * back.
   */
  close(reason = new RpcFailure("internal", "the daemon is shutting down")): Promise<void> {
    this.#closed ??= reason;
    return this.stop();
  }

  #used(): void {
    this.#lastUsed = this.context.now();
  }

  #createHost(): Host {
    const harness = this.#harness;
    const prepare = harness.prepare();
    const sessionDir = this.sessionDir;
    mkdirSync(sessionDir, { recursive: true });
    const { nativeInitDeadlineMs, ...baseTiming } = this.context.timing;
    const initTimeout =
      this.row.harness !== undefined && nativeInitDeadlineMs !== undefined
        ? nativeInitDeadlineMs
        : baseTiming.deadlineMs;
    const init = async () => {
      await this.context.readyForHost();
      if (!this.authorized) throw this.#reserved();
      // After a move the grant of the new folder decides (DMN-2125).
      return (this.#harness === harness ? prepare : this.#harness.prepare())(
        {
          threadId: this.id,
          workspaceId: this.row.workspaceId,
          cwd: this.#permit?.directory ?? this.#workspace.path,
          sessionDir,
          depth: this.row.depth,
          initDeadlineAt: Date.now() + initTimeout,
        },
        this,
      );
    };
    return new Host(
      {
        name: `thread/${this.id}`,
        entry: harness.entry,
        init,
        ...baseTiming,
        ...(this.row.harness !== undefined && nativeInitDeadlineMs !== undefined
          ? { initDeadlineMs: nativeInitDeadlineMs }
          : {}),
        ...(harness.standby === undefined ? {} : { standby: harness.standby }),
        telemetry: this.context.telemetry,
      },
      {
        attach: (endpoint) => {
          // The port delivers in order. By this call, push has consumed all preceding notices (DMN-2119).
          serve(endpoint, ThreadDelivery, { delivered: () => null });
          endpoint.onNotice(ThreadNotices.event, (payload) => {
            const event = readNotice(payload);
            this.push(
              event.kind === "history" && event.session.resumed && this.#harness.resumeHistory
                ? this.#harness.resumeHistory(sessionDir, event.session.session_id)
                : event,
            );
          });
          for (const change of ["taken", "withdrawn", "stranded"] as const) {
            endpoint.onNotice(ThreadNotices[change], (payload) =>
              this.context.prompt(this, readPromptId(payload), change),
            );
          }
          endpoint.onNotice(ThreadNotices.continuing, (payload) => {
            this.#continuing = new Continuation(payload);
          });
          endpoint.onNotice(ThreadNotices.limits, (payload) => this.noteLimits(payload));
          this.#harness.tools?.attach(endpoint, this);
        },
        accept: (value) => {
          const available = offered(value, this.#harness.initial);
          this.#offer = this.row.swarmId ? managed(available) : available;
        },
        started: () => {
          // A new process: positions of the previous one cannot be resumed.
          this.log.newEpoch(secret(12));
          this.#process({ state: "running" });
        },
        exited: (exit, willRestart) => {
          if (this.#setup) this.#setup.state = "cancelled";
          this.#process({ state: "failed", message: exit.message });
          // A listener of the failure may have cancelled this restart synchronously (DMN-1910).
          if (willRestart && this.hostState === "starting") this.#process({ state: "starting" });
        },
      },
    );
  }

  #process(state: ProcessState): void {
    this.push({ kind: "process", state });
  }

  /** A pending dialog or a waiting card needs the user (DMN-911); queue pacing follows live `queue_update`s (DMN-2094). */
  #stateShown(): Shown {
    const { process, settled, interactions } = this.log.state;
    return {
      process,
      settled,
      attention: interactions.length > 0 || this.#waitingCards.size > 0,
      queue: this.#queue.summary(),
    };
  }

  #publishIfChanged(): void {
    const shown = this.#stateShown();
    const before = this.#shown;
    if (
      shown.process !== before.process ||
      shown.settled !== before.settled ||
      shown.attention !== before.attention ||
      !sameQueueSummary(shown.queue, before.queue)
    ) {
      this.#shown = shown;
      this.context.changed(this);
    }
  }

  #trackQueue(event: ThreadEvent): void {
    if (event.kind === "process") {
      if (event.state.state !== "running") this.#queue.clear();
      return;
    }
    const step = activity(event);
    if (step?.type === "queue_update") this.#queue.observeQueue(step.steering, step.followUp);
  }

  #trackCards(event: ThreadEvent): void {
    if (event.kind === "process") {
      if (event.state.state !== "running") this.#waitingCards.clear();
      return;
    }
    const step = activity(event);
    if (step === undefined) return;
    if (step.type === "tool_execution_update" && step.toolName === "omfp_card") {
      const partial = step.partialResult;
      if (isObject(partial) && isObject(partial.details) && partial.details.status === "waiting") {
        this.#waitingCards.add(step.toolCallId);
      }
    } else if (step.type === "tool_execution_end") {
      this.#waitingCards.delete(step.toolCallId);
    }
  }
}

/** The parts of a thread's state its summary shows; the reducer replaces `process` only when it changes. */
interface Shown {
  process: ProcessState;
  settled: boolean;
  attention: boolean;
  queue: ThreadQueueSummary | undefined;
}
