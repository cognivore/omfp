/**
 * Helpers of the lifecycle tests: a daemon of the kernel tests on a {@link ManualClock} with a short idle timeout, its
 * kernel and a raw protocol socket, a user's init file declaring `threads` settings, threads made through the
 * protocol, and a wait on a thread's state that resolves on the awaited event, failing after the guard timeout instead
 * of sleeping.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ThreadSummary } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import type { DaemonOptions } from "../../src/index.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import type { ThreadRuntime } from "../../src/kernel/threads.ts";
import { RawSocket, resultOf, type TestDaemon, within } from "../kernel/support.ts";
import { started } from "../threads/support.ts";

/** The manual clock's start in every test. */
export const ORIGIN = Date.UTC(2026, 10, 16, 8);
/** The idle timeout of the tests' daemons; the reaper looks every quarter of it. */
export const IDLE_MS = 60_000;

/** A test daemon on a manual clock, its kernel and a raw socket that said hello. */
export interface Lifecycle {
  test: TestDaemon;
  k: KernelContext;
  clock: ManualClock;
  raw: RawSocket;
  /** The id of the first workspace. */
  workspaceId: string;
}

/** The config folders made by {@link config}. */
const folders: string[] = [];

/** A config folder whose user init file declares `threads`; the daemon options pointing at it. */
export function config(threads: Record<string, unknown>): { configDir: string; userInit: string } {
  const configDir = mkdtempSync(join(tmpdir(), "omfp-config-"));
  folders.push(configDir);
  const userInit = join(configDir, "init.ts");
  writeInit(userInit, threads);
  return { configDir, userInit };
}

export function writeInit(userInit: string, threads: Record<string, unknown>): void {
  writeFileSync(userInit, `export default (ctx) => { ctx.settings({ threads: ${JSON.stringify(threads)} }); };`);
}

/** Removes the folders of {@link config}; call it in `afterEach`, once the daemons stopped. */
export function removeConfigs(): void {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
}

/** A daemon log that resolves `next(text)` on its first line containing `text` from then on. */
export function logged(): { log: (line: string) => void; next: (text: string) => Promise<void> } {
  const waiting: { text: string; resolve: () => void }[] = [];
  return {
    log: (line) => {
      for (const wait of waiting.filter(({ text }) => line.includes(text))) {
        waiting.splice(waiting.indexOf(wait), 1);
        wait.resolve();
      }
    },
    next: (text) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      waiting.push({ text, resolve });
      return within(`a log line with ${text}`, promise);
    },
  };
}

/** Starts a daemon (fake hosts unless `overrides` says otherwise) with {@link IDLE_MS} on a manual clock. */
export async function lifecycle(
  overrides: Partial<Omit<DaemonOptions, "clock">> = {},
  reuse?: TestDaemon,
  clock = new ManualClock(ORIGIN),
): Promise<Lifecycle> {
  const { test, kernel: k } = await started({ clock, idleTimeoutMs: IDLE_MS, ...overrides }, reuse);
  const raw = await RawSocket.ready(test.daemon);
  const workspaceId = k.workspaces.list()[0]?.id;
  if (workspaceId === undefined) throw new Error("no workspace");
  return { test, k, clock, raw, workspaceId };
}

/** Creates a thread through the protocol with a first prompt; nothing subscribes to it. */
export async function created(life: Lifecycle, prompt: string): Promise<ThreadRuntime> {
  const response = await life.raw.request("threads.create", { workspace: { id: life.workspaceId }, prompt });
  const summary = resultOf(response) as ThreadSummary;
  return life.k.threads.require(summary.id);
}

/** Waits until `check` holds for `thread`, checked now and after each of its events. */
export async function untilThread(
  k: KernelContext,
  thread: ThreadRuntime,
  what: string,
  check: (thread: ThreadRuntime) => boolean,
): Promise<void> {
  if (check(thread)) return;
  const { promise, resolve } = Promise.withResolvers<void>();
  const off = k.threads.onEvent((changed) => {
    if (changed === thread && check(thread)) resolve();
  });
  try {
    await within(what, promise, () =>
      JSON.stringify({ host: thread.hostState, settled: thread.state.settled, messages: transcript(thread) }),
    );
  } finally {
    off();
  }
}

/**
 * Waits until the thread's host runs and its agent settled after `messages` transcript messages, then until no call of
 * its host is in flight (the first message's title request among them): the thread's last use is behind it.
 */
export async function answered(k: KernelContext, thread: ThreadRuntime, messages: number): Promise<void> {
  await untilThread(
    k,
    thread,
    `${messages} messages`,
    (t) => t.hostState === "running" && t.state.settled && t.state.transcript.length === messages,
  );
  await within("the host's calls to end", thread.callsDone());
}

/** The role and text of every message of the thread's transcript. */
export function transcript(thread: ThreadRuntime): string[] {
  return thread.state.transcript.map(({ message }) => {
    const record = message as { role?: unknown; content?: unknown };
    const content = record.content;
    const text = Array.isArray(content)
      ? content.map((block: { text?: unknown }) => (typeof block.text === "string" ? block.text : "")).join("")
      : String(content);
    return `${String(record.role)}: ${text}`;
  });
}

export { ManualClock };
