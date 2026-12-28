// A turn stopped for its account's limit goes on after the reset whichever harness runs the thread (DMN-2100,
// DMN-2105): the real adapters on fixture CLIs and pi on a scripted model, whose words and times each reach the thread
// its own way. Handing the chat to another agent, here or on a paired machine, leaves the next try to the user
// (DMN-2108), a swarm keeps its own schedule (DMN-2107) and a daemon without pi asks no pi thread. The daemons run on
// manual clocks, near the time the fixtures name.

import { afterEach, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { INDEX_TOPIC, SwarmPlan, type ThreadRetry, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { LIMIT_NOTICE } from "../../src/features/threads/retries.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { USAGE_LIMIT_ERROR } from "../fixtures/faux-recovery.ts";
import { configured, waitFor } from "../kernel/profiles.ts";
import { client, removeDir, type TestDaemon, until } from "../kernel/support.ts";

const HOUR = 60 * 60_000;
const MARGIN = 30_000;
/** When the windows of the Claude Code and Codex fixtures reset. */
const FIXTURE_RESET = 4_000_000_000_000;
const FAUX = fileURLToPath(new URL("../fixtures/faux-recovery.ts", import.meta.url));

type Fixture = ReturnType<typeof configured>;
type Options = NonNullable<Parameters<Fixture["launch"]>[1]>;
const open: { c: Client; t: TestDaemon }[] = [];
afterEach(async () => {
  const all = open.splice(0);
  for (const { c } of all) c.close();
  await Promise.all(all.map(({ t }) => t.stop()));
  for (const { t } of all) removeDir(t);
});

/** A daemon with `threads.autoRetry` on `clock`, and a client that follows its index. */
async function launched(f: Fixture, clock: ManualClock, pi = false, options: Options = {}) {
  const userInit = join(f.paths.dir, "init.ts");
  writeFileSync(userInit, "export default (ctx) => { ctx.settings({ threads: { autoRetry: true } }); };");
  let kernel: KernelContext | undefined;
  const t = await f.launch(pi, {
    clock,
    idleTimeoutMs: 0,
    userInit,
    features: [
      {
        install(k) {
          kernel = k;
        },
      },
    ],
    ...(pi && { model: { faux: FAUX } }),
    ...options,
  });
  const c = client(t.daemon);
  open.push({ c, t });
  c.subscribe(INDEX_TOPIC);
  await until(c, "the index", (m) => m.index.workspaces.size > 0);
  if (kernel === undefined) throw new Error("the kernel was not captured");
  const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
  const { profiles } = await c.call("harnesses.list", { workspaceId });
  return { c, t, k: kernel, workspaceId, profiles };
}
type Launched = Awaited<ReturnType<typeof launched>>;

const retryOf = ({ c }: Launched, id: string): ThreadRetry | undefined => c.model.index.threads.get(id)?.retry;

/** A thread on the only profile, or on pi without one, that its account's limit stopped. */
async function stopped(on: Launched): Promise<string> {
  const { c, workspaceId, profiles } = on;
  const [profile] = profiles;
  const prompt = "used up";
  const { id } =
    profile === undefined
      ? await c.call("threads.create", { workspace: { id: workspaceId }, prompt })
      : await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full", prompt });
  c.subscribe(threadTopic(id));
  await until(c, "the stop", () => retryOf(on, id) !== undefined);
  return id;
}

// spec: DMN-2105, DMN-2100
test.each([
  ["claude", "You've hit your 5-hour limit · resets 1:13pm (UTC)", "started"],
  ["codex", "You’ve hit your usage limit. Try again at 1:13 PM.", `reply ${LIMIT_NOTICE}`],
  ["antigravity", "You exceeded your current quota.", "reply"],
  ["pi", USAGE_LIMIT_ERROR, `echo: ${LIMIT_NOTICE}`],
] as const)(
  "%s says what its provider said, and goes on in the same session once the allowance is back",
  async (kind, said, answer) => {
    const f = configured();
    f.write(kind === "pi" ? [] : [f[kind]]);
    // Antigravity and pi hear how long to wait, counted from now, the others a time.
    const waits = kind === "antigravity" || kind === "pi";
    const clock = new ManualClock(waits ? Date.now() : FIXTURE_RESET - HOUR);
    const on = await launched(f, clock, kind === "pi");
    const id = await stopped(on);
    const retry = retryOf(on, id);
    if (waits) expect((retry?.resetsAt ?? 0) - Date.now()).toBeWithin(HOUR, 1.5 * HOUR + 1);
    else expect(retry?.resetsAt).toBe(FIXTURE_RESET);
    const resetsAt = retry?.resetsAt ?? 0;
    expect(retry).toEqual({ kind: "limit", resetsAt, at: resetsAt + MARGIN, attempt: 0 });
    const state = () => on.c.model.thread(id)?.state;
    await until(on.c, "the reason", () => state()?.settled === true);
    const failed = state()?.transcript.at(-1)?.message;
    expect(failed?.role === "assistant" && failed.stopReason === "error" ? failed.errorMessage : "").toContain(said);
    const session = state()?.session?.session_id;

    clock.set(resetsAt + MARGIN);
    await until(on.c, "the answer", () => {
      const last = state()?.transcript.at(-1)?.message;
      return state()?.settled === true && last?.role === "assistant" && last.stopReason !== "error";
    });
    const texts = JSON.stringify(state()?.transcript);
    expect(texts.split(JSON.stringify(LIMIT_NOTICE).slice(1, -1)).length).toBeGreaterThan(1);
    expect(texts).toContain(JSON.stringify(answer).slice(1, -1));
    expect(state()?.session?.session_id).toBe(session ?? "");
    await until(on.c, "the wait to end", () => retryOf(on, id) === undefined);
  },
  25_000,
);

// spec: DMN-2108
test("a chat handed to another agent here is not gone on with by itself", async () => {
  const f = configured();
  f.write([f.codex, f.claude]);
  const clock = new ManualClock(FIXTURE_RESET - HOUR);
  const on = await launched(f, clock);
  const id = await stopped(on);
  expect(retryOf(on, id)?.at).toBe(FIXTURE_RESET + MARGIN);
  const to = on.profiles.find(({ identity }) => identity.kind === "claude");
  if (!to) throw new Error("no other agent");
  const handoff = { sourceThreadId: id, workspaceId: on.workspaceId, offer: to.offer, access: "full" } as const;
  await on.c.call("harnesses.handoff", { ...handoff, prompt: "take over" });
  await until(on.c, "the cancelled try", () => retryOf(on, id)?.at === undefined);
  expect(retryOf(on, id)).toEqual({ kind: "limit", resetsAt: FIXTURE_RESET, attempt: 0 });
}, 25_000);

// spec: DMN-2108
test("a chat started on a paired machine is not gone on with by itself here, a draft sent there is", async () => {
  const [a, b] = [configured(), configured()];
  a.write([a.codex], "Work");
  b.write([b.claude], "Home");
  const work = await launched(a, new ManualClock(FIXTURE_RESET - HOUR));
  const home = await launched(b, new ManualClock(FIXTURE_RESET - HOUR));
  const token = randomBytes(32).toString("hex");
  const link = (local: Launched, other: Launched, node: string, remote: string) => {
    const origin = `http://127.0.0.1:${other.t.daemon.port}`;
    const rule = { project: "atlas", workspace: local.t.workspaces[0], node: remote, origin, token };
    writeFileSync(join(local.t.dir, "handoffs.json"), JSON.stringify({ version: 1, node, links: [rule] }), {
      mode: 0o600,
    });
  };
  link(work, home, "Work", "Home");
  link(home, work, "Home", "Work");
  const threadId = await stopped(work);
  const { workspaceId } = work;
  const [target] = (await work.c.call("handoffs.list", { workspaceId, threadId })).targets;
  const [profile] = home.profiles;
  if (!target || !profile) throw new Error("the machines are not paired");
  const send = { workspaceId, threadId, offer: target.offer, prompt: "take over" };
  await work.c.call("handoffs.send", { ...send, id: crypto.randomUUID() });
  expect(work.k.threads.require(threadId).summary().retry?.at).toBe(FIXTURE_RESET + MARGIN);
  const { id, access } = profile.identity;
  await work.c.call("handoffs.send", { ...send, id: crypto.randomUUID(), profile: id, access });
  expect(work.k.threads.require(threadId).summary().retry).toEqual({
    kind: "limit",
    resetsAt: FIXTURE_RESET,
    attempt: 0,
  });
}, 25_000);

// spec: DMN-2107
test("a swarm's threads wait for their scheduler", async () => {
  const f = configured();
  f.write([f.codex]);
  const on = await launched(f, new ManualClock(FIXTURE_RESET - HOUR));
  const { runId } = await on.c.call(
    "swarms.start",
    SwarmPlan({
      version: 1,
      requestId: "limits",
      workspaceId: on.workspaceId,
      access: "full",
      slots: 1,
      depth: 2,
      retries: 0,
      pool: on.profiles.map(({ identity, offer }) => ({ name: identity.id, offer })),
      tasks: [{ id: "one", goal: "used up" }],
    }),
  );
  await waitFor(on.c, runId, ({ jobs: [job] }) => job?.step.kind === "uncertain");
  const threads = on.k.threads.list();
  expect(threads.map(({ row }) => row.swarmId)).toEqual([runId]);
  expect(threads.map((thread) => thread.summary().retry)).toEqual([undefined]);
}, 25_000);

// spec: DMN-2107, DMN-1764
test("a daemon started without pi leaves a pi thread's next try to the user", async () => {
  const f = configured();
  f.write([]);
  const clock = new ManualClock(Date.now());
  const first = await launched(f, clock, true);
  const id = await stopped(first);
  const { at = 0 } = retryOf(first, id) ?? {};
  expect(at).toBeGreaterThan(clock.now());
  first.c.close();
  await first.t.stop();
  open.length = 0;
  const second = await launched(f, clock, false, { pi: false });
  clock.set(at);
  await until(second.c, "the cancelled try", () => {
    const retry = retryOf(second, id);
    return retry !== undefined && retry.at === undefined;
  });
  expect(second.k.threads.require(id).hostState).toBe("stopped");
}, 25_000);
