/** Overlapping task waits and cancellations at the kernel and SQLite boundary (AGT-382, AGT-383, DMN-1816). */
import { afterEach, expect, test } from "bun:test";
import { SubagentKernelMethods, type WaitAnswer } from "../../src/agent/subagents.ts";
import { AgentMethods } from "../../src/features/agents/contract.ts";
import type { CallContext } from "../../src/kernel/context.ts";
import { within } from "../kernel/support.ts";
import { created, lifecycle, untilThread } from "../lifecycle/support.ts";
import { cleanup } from "../threads/support.ts";

afterEach(cleanup);

// spec: AGT-382, AGT-383, DMN-1816
test("a stopped child's first result survives a late startup failure", async () => {
  const life = await lifecycle({});
  const { k } = life;
  const parent = await created(life, "hang");
  await untilThread(k, parent, "the parent to start", (thread) => !thread.state.settled);
  const call: CallContext = {
    client: `thread/${parent.id}`,
    connection: null,
    principal: { kind: "agent", threadId: parent.id },
  };
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const ready = k.user.ready.bind(k.user);
  k.user.ready = async () => {
    if (k.threads.list().some((t) => t.row.parentThreadId === parent.id)) {
      k.user.ready = ready;
      entered.resolve();
      await release.promise;
    }
    await ready();
  };
  try {
    const tasks = [{ key: "one", task: "hang", readOnly: true, agent: { name: "task", prompt: "", tools: [] } }];
    const start = k.methods.call(SubagentKernelMethods.start, { toolCallId: "workers", tasks }, call);
    await within("the child to wait on configuration", entered.promise);
    const child = k.threads.list().find((t) => t.row.parentThreadId === parent.id);
    if (!child) throw new Error("Missing child during startup.");
    const wait = k.methods.call(SubagentKernelMethods.wait, { ids: ["one"], waitId: "starting" }, call);
    k.threads.stop(child.id, false);
    const received = await within("the stopped child's result", wait);
    release.resolve();
    await within("the cancelled startup to unwind", start);
    expect(received).toMatchObject({ results: [{ status: "aborted", error: "stopped" }] });
    expect(
      k.store.db
        .query<{ status: string; delivered: number }, [string]>(
          "SELECT status, delivered FROM subagents WHERE thread_id = ?",
        )
        .get(child.id),
    ).toEqual({ status: "aborted", delivered: 1 });
  } finally {
    k.user.ready = ready;
    release.resolve();
  }
});

/** Leave the parent streaming, so a report nobody claims remains in the inbox for a later wait. */
async function waiting(keys: readonly string[] = ["first"]) {
  const life = await lifecycle({});
  const { k } = life;
  const parent = await created(life, "hang");
  await untilThread(k, parent, "the parent to start", (thread) => !thread.state.settled);
  const call: CallContext = {
    client: `thread/${parent.id}`,
    connection: null,
    principal: { kind: "agent", threadId: parent.id },
  };
  const start = async (names: readonly string[]) => {
    const tasks = names.map((key) => ({
      key,
      task: "hang",
      readOnly: true,
      agent: { name: "task", prompt: "", tools: [] },
    }));
    await k.methods.call(SubagentKernelMethods.start, { toolCallId: `workers-${names.join("-")}`, tasks }, call);
    for (const key of names) await untilThread(k, child(key), "the child to start", (thread) => !thread.state.settled);
  };
  const child = (key: string) => {
    const row = k.store.db
      .query<{ id: string }, [string, string]>("SELECT thread_id AS id FROM subagents WHERE parent_id = ? AND key = ?")
      .get(parent.id, key);
    if (!row) throw new Error(`The wait needs a child named ${key}.`);
    return k.threads.require(row.id);
  };
  await start(keys);
  return {
    start,
    thread: child("first"),
    finish: (key = "first") => k.threads.stop(child(key).id, false),
    delivered: (key = "first") =>
      k.store.db
        .query<{ delivered: number }, [string]>("SELECT delivered FROM subagents WHERE thread_id = ?")
        .get(child(key).id)?.delivered,
    wait: (waitId: string, ids?: string[]) =>
      k.methods.call(SubagentKernelMethods.wait, { waitId, ...(ids && { ids }) }, call) as Promise<WaitAnswer>,
    cancel: (waitId: string) => k.methods.call(SubagentKernelMethods.waitCancel, { waitId }, call),
    waitThread: (waitId: string) =>
      k.methods.call(AgentMethods.threadWait, { waitId, threadId: child("first").id, timeoutSeconds: 2 }, call),
    cancelThread: (waitId: string) => k.methods.call(AgentMethods.threadWaitCancel, { waitId }, call),
  };
}

// spec: AGT-382, AGT-383, DMN-1816
test("a cancel preceding registration never consumes a child result, even if it is ready", async () => {
  const s = await waiting();
  await s.cancel("early");
  s.finish();
  expect(s.delivered()).toBe(0);
  const interrupted = await s.wait("early");
  expect([interrupted.interrupted, interrupted.results, s.delivered()]).toEqual([true, [], 0]);
  const next = await s.wait("live");
  expect(next.results).toHaveLength(1);
  expect(s.delivered()).toBe(1);
});

// spec: AGT-382, AGT-383, DMN-1816
test("only the oldest matching wait gets the child even if a new wait arrives before card delivery", async () => {
  const s = await waiting();
  const first = s.wait("oldest", ["first"]);
  const second = s.wait("second", ["first"]);
  const all = s.wait("all");
  s.finish();
  const late = await s.wait("late", ["first"]);
  // Neither cancellation may affect a wait whose last matching child already ended.
  await s.cancel("second");
  await s.cancel("all");
  const owner = await within("the first wait", first);
  const other = await within("the second wait", second);
  const unfiltered = await within("the unfiltered wait", all);
  expect(owner.results).toHaveLength(1);
  expect(owner.text).not.toContain("already delivered");
  expect(late.text).toContain("already delivered");
  expect(other.text).toContain("already delivered");
  expect(unfiltered.interrupted).toBeUndefined();
  expect(unfiltered.results).toEqual([]);
  expect(s.delivered()).toBe(1);
});

// spec: AGT-382, AGT-383, DMN-1816
test.each(["before", "during"] as const)(
  "a matching sibling started %s the overlapping wait keeps it live",
  async (start) => {
    const s = await waiting(start === "before" ? ["first", "second"] : ["first"]);
    const first = s.wait("one", ["first"]);
    const both = s.wait("both", ["first", "second"]);
    if (start === "during") await s.start(["second"]);
    s.finish("first");
    expect((await within("the first result", first)).results).toMatchObject([{ key: "first" }]);
    s.finish("second");
    expect((await within("the other result", both)).results).toMatchObject([{ key: "second" }]);
  },
);

// spec: AGT-382, AGT-383, DMN-1816
test("a duplicate wait ID cannot steal cancellation or leave a waiter to take the result", async () => {
  const s = await waiting();
  const pair = Promise.allSettled([s.wait("same"), s.wait("same")]);
  await s.cancel("same");
  s.finish();
  const [original, duplicate] = await within("both task waits", pair);
  expect(original).toMatchObject({ status: "fulfilled", value: { interrupted: true, results: [] } });
  expect(duplicate).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
  expect(s.delivered()).toBe(0);
  expect((await s.wait("next")).results).toHaveLength(1);
});

// spec: AGT-345, DMN-1816
test("a thread wait can be cancelled while it is still reading history", async () => {
  const s = await waiting();
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const hydrate = s.thread.hydrate.bind(s.thread);
  s.thread.hydrate = async () => {
    reading.resolve();
    await release.promise;
    await hydrate();
  };
  try {
    const waitingForHistory = s.waitThread("history");
    await within("the start of history loading", reading.promise);
    await s.cancelThread("history");
    expect(await within("the cancelled wait", waitingForHistory)).toMatchObject({ status: "timeout" });
  } finally {
    s.thread.hydrate = hydrate;
    release.resolve();
  }
});

// spec: AGT-345, DMN-1816
test("a duplicate thread wait cannot displace the caller's original cancellation", async () => {
  const s = await waiting();
  const pair = Promise.allSettled([s.waitThread("same"), s.waitThread("same")]);
  await s.cancelThread("same");
  s.finish();
  const [original, duplicate] = await within("both thread waits", pair);
  expect(original).toMatchObject({ status: "fulfilled", value: { status: "timeout" } });
  expect(duplicate).toMatchObject({ status: "rejected", reason: { code: "conflict" } });
});
