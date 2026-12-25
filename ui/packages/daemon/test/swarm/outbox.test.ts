/** Check exclusive publication and recovery without resending (DMN-1748, PRT-645, DMN-1773). */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Commit, SwarmPlan, SwarmView, swarmSpend, swarmStatus } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { Store } from "../../src/kernel/store.ts";
import { RunBook, runLimit } from "../../src/swarm/book.ts";
import { Dispatcher, type Fleet } from "../../src/swarm/dispatch.ts";
import type { Integration } from "../../src/swarm/publish.ts";
import { orders } from "../orders.ts";

const base = Commit("a".repeat(40)),
  patch = Commit("b".repeat(40)),
  combined = Commit("c".repeat(40));
const fixed = Commit("e".repeat(40));
function fixture(repair?: "checks" | "conflict") {
  const inputs: (readonly Commit[])[] = [];
  const dir = mkdtempSync(join(tmpdir(), "omfp-outbox-"));
  const file = join(dir, "test.sqlite");
  let store = new Store(file);
  let book = new RunBook(store);
  const clock = new ManualClock(1);
  const checked = Promise.withResolvers<boolean>();
  const sent = Promise.withResolvers<void>();
  const reached = Promise.withResolvers<void>();
  const checking = Promise.withResolvers<void>();
  let head = base;
  let checks = 0,
    pushes = 0;
  const errors: unknown[] = [];
  function integration(id: string): Integration {
    return {
      async prepare(_from, patches) {
        inputs.push(patches);
        if (repair === "conflict" && inputs.length === 1) return;
        return combined;
      },
      async check() {
        checks++;
        checking.resolve();
        return repair === "checks" && inputs.length === 1 ? false : checked.promise;
      },
      async tip() {
        return head;
      },
      async push() {
        pushes++;
        expect(book.get(id).view.publication).toEqual({ kind: "sending", from: base, commit: combined });
        reached.resolve();
        await sent.promise;
      },
      problem: (_op, e) => errors.push(e),
    };
  }
  const fleet: Fleet = {
    available: () => [{ name: "p", node: "local", account: "office", slots: 2, nodeSlots: 2 }],
    otherUsage: () => [],
    async halt() {
      return true;
    },
    async run(entry, ticket) {
      if (ticket.id === "worker") return { kind: "done", commit: patch, text: "Ready" };
      if (ticket.id === "review") return { kind: "done", commit: patch, text: `APPROVE ${patch}` };
      const task = entry.view.jobs.find((j) => j.task.id === ticket.id)?.task;
      if (task?.role === "writer") return { kind: "done", commit: fixed, text: "Repaired" };
      if (task?.role === "reviewer") return { kind: "done", commit: fixed, text: `APPROVE ${fixed}` };
      return { kind: "done", text: "finished" };
    },
    integration: (entry) => integration(entry.view.runId),
  };
  const restart = () => new Dispatcher(book, fleet, clock, (e) => errors.push(e));
  let owner = restart();
  const start = (requestId: string) =>
    owner.start(
      SwarmPlan({
        version: 1,
        workspaceId: "b".repeat(26),
        access: "full",
        depth: 2,
        slots: 1,
        retries: 1,
        requestId,
        ...(repair && { repairOn: "p", budget: { unit: "turns", limit: 5 } }),
        pool: [{ name: "p", offer: "pi" }],
        target: { name: "team", suite: "fast", branch: "main", base, offer: "e".repeat(64) },
        tasks: [
          { id: "coordinator", goal: "start" },
          { id: "worker", parent: "coordinator", role: "writer", goal: "fix" },
          { id: "review", parent: "worker", role: "reviewer", goal: "check" },
        ],
      }),
      () => [{ member: { kind: "pi", name: "p" } }],
      () => ({ revision: "d".repeat(64), lock: "e".repeat(64) }),
    ).runId;
  return {
    start,
    inputs,
    checking,
    checked,
    sent,
    reached,
    get book() {
      return book;
    },
    errors,
    get checks() {
      return checks;
    },
    get pushes() {
      return pushes;
    },
    get owner() {
      return owner;
    },
    accept() {
      head = combined;
    },
    status: (id: string) => swarmStatus(book.get(id).view),
    restart() {
      owner.close();
      store.close();
      store = new Store(file);
      book = new RunBook(store);
      owner = restart();
    },
    [Symbol.dispose]() {
      owner.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
// spec: DMN-1748
test("one integrator owns a target at a time and stop while checking cannot send", async () => {
  using f = fixture();
  const a = f.start("first"),
    b = f.start("second");
  await f.checking.promise;
  await turn();
  expect(f.checks).toBe(1);
  expect(f.owner.control({ action: "stop", runId: a }).mode).toBe("stopped");
  f.checked.resolve(true);
  await f.reached.promise;
  expect(f.status(a)).toBe("stopped");
  expect(f.checks).toBe(2);
  expect(f.pushes).toBe(1);
  f.accept();
  f.sent.resolve();
  await turn();
  expect(f.status(b)).toBe("done");
  expect(f.errors).toEqual([]);
});
// spec: DMN-1748, PRT-645
test("reopening an in-flight push and inspecting it again only reads the target", async () => {
  using f = fixture();
  const id = f.start("reply-lost");
  f.checked.resolve(true);
  await f.reached.promise;
  f.restart();
  await turn();
  expect(f.status(id)).toBe("uncertain");
  f.accept();
  f.sent.resolve();
  await turn();
  expect(f.status(id)).toBe("uncertain");
  f.owner.control({ action: "inspect", runId: id });
  await turn();
  expect(f.status(id)).toBe("done");
  expect(() => f.owner.control({ action: "inspect", runId: id })).toThrow(/unconfirmed/);
  expect(f.pushes).toBe(1);
  expect(f.checks).toBe(1);
  expect(f.errors).toEqual([]);
});
// spec: DMN-1748
test("a stopped publication can record evidence without starting another dispatch", async () => {
  using f = fixture();
  const id = f.start("late");
  f.checked.resolve(true);
  await f.reached.promise;
  f.owner.control({ action: "stop", runId: id });
  f.restart();
  await turn();
  f.accept();
  f.sent.resolve();
  await turn();
  f.owner.control({ action: "inspect", runId: id });
  await turn();
  expect(f.status(id)).toBe("stopped");
  expect(f.book.get(id).view.publication?.kind).toBe("confirmed");
  expect(f.pushes).toBe(1);
  expect(f.errors).toEqual([]);
});

// spec: DMN-1740, DMN-1748, PRT-645
test.each(["stopped", "open"] as const)(
  "inspection at capacity keeps the store reopenable for %s runs",
  async (mode) => {
    const stopped = mode === "stopped";
    using f = fixture();
    const id = f.start("lost");
    f.checked.resolve(true);
    await f.reached.promise;
    if (stopped) f.owner.control({ action: "stop", runId: id });
    f.restart();
    f.sent.resolve();
    await turn();
    const before = f.owner.read(id);
    expect(before.publication?.kind).toBe("unconfirmed");
    const pause = (name: string) => f.owner.control({ action: "pause", runId: f.start(name) }).runId;
    const first = pause("first");
    const others = stopped ? runLimit : runLimit - 1;
    for (let i = 1; i < others; i++) pause(`other-${i}`);
    expect(f.book.active()).toHaveLength(runLimit);

    let refusal: unknown;
    try {
      f.owner.control({ action: "inspect", runId: id });
    } catch (error) {
      refusal = error;
    }
    // Restart between recording the inspection and reading the branch.
    expect(() => f.restart()).not.toThrow();
    if (stopped) {
      expect(refusal).toMatchObject({ code: "limit_reached" });
      expect(f.owner.read(id)).toEqual(before);
      f.owner.control({ action: "stop", runId: first });
      f.owner.control({ action: "inspect", runId: id });
    } else {
      expect(refusal).toBeUndefined();
    }
    expect(f.book.active()).toHaveLength(runLimit);
    f.accept();
    await turn();
    expect(f.status(id)).toBe(stopped ? "stopped" : "done");
    expect(f.owner.read(id).publication?.kind).toBe("confirmed");
    expect(f.pushes).toBe(1);
    expect(f.errors).toEqual([]);
  },
);

// spec: DMN-1745, DMN-1748, PRT-645
test("each order of Stop, acceptance, a broken connection and restart sends the checked update once", async () => {
  let seed = 0;
  for (const events of orders(["stop", "accept", "disconnect", "restart"] as const)) {
    using f = fixture();
    const id = f.start("lost");
    f.checked.resolve(true);
    await f.reached.promise;
    const fault = new Error("The push result did not reach the sender.");
    const history = [`seed ${seed++}`];
    let accepted = false;
    let evidence: "confirmed" | "unconfirmed" | undefined;
    for (const event of events) {
      history.push(event);
      switch (event) {
        case "stop":
          f.owner.control({ action: "stop", runId: id });
          break;
        case "accept":
          accepted = true;
          f.accept();
          break;
        case "disconnect":
          f.sent.reject(fault);
          break;
        case "restart":
          f.restart();
          break;
      }
      // Only the first owner to read the branch can record an observation.
      if (event === "disconnect" || event === "restart") evidence ??= accepted ? "confirmed" : "unconfirmed";
      await turn();
      const trace = history.join(" → ");
      expect(f.book.get(id).view.publication, trace).toEqual({
        kind: evidence ?? "sending",
        from: base,
        commit: combined,
      });
      expect(f.pushes, trace).toBe(1);
    }
    if (evidence === "unconfirmed") {
      f.owner.control({ action: "inspect", runId: id });
      await turn();
    }
    f.restart();
    await turn();
    const trace = history.join(" → ");
    expect(f.status(id), trace).toBe("stopped");
    expect(f.owner.read(id).publication?.kind, trace).toBe("confirmed");
    expect(f.checks, trace).toBe(1);
    expect(f.pushes, trace).toBe(1);
    expect(f.errors, trace).toEqual([fault]);
  }
  expect(seed).toBe(24);
});

// spec: DMN-1748
test("a check interrupted by owner replacement cannot release a later push", async () => {
  using f = fixture();
  const id = f.start("recheck");
  await f.checking.promise;
  f.restart();
  f.checked.resolve(true);
  await turn();
  expect(f.book.get(id).view.publication).toEqual({ kind: "failed", reason: "interrupted" });
  expect(f.status(id)).toBe("incomplete");
  expect(f.checks).toBe(1);
  expect(f.pushes).toBe(0);
});

// spec: DMN-1748, DMN-1773
test.each([
  ["write", false],
  ["acknowledgement", true],
] as const)("a lost publication %s suspends the run until a fresh read", async (_failure, persisted) => {
  using f = fixture();
  const id = f.start("lost");
  f.checked.resolve(true);
  await f.reached.promise;
  const save = f.book.save.bind(f.book);
  const fault = new Error("Recording the observed tip failed.");
  f.book.save = (...args) => {
    if (args[1].publication?.kind !== "confirmed") return save(...args);
    if (persisted) save(...args);
    throw fault;
  };
  f.accept();
  f.sent.resolve();
  await turn();
  f.book.save = save;
  expect(f.errors).toEqual([fault]);
  expect(f.book.get(id).view.publication?.kind).toBe(persisted ? "confirmed" : "sending");
  try {
    f.owner.read(id);
    throw new Error("A suspended owner exposed active controls.");
  } catch (failure) {
    expect(failure).toMatchObject({ code: "internal", details: { suspendedRunId: id } });
  }
  expect(() => f.owner.control({ action: "resume", runId: id })).toThrow(/suspended/);
  f.owner.wake();
  await turn();
  expect(() => f.owner.read(id)).toThrow(/suspended/);
  if (persisted) f.owner.control({ action: "stop", runId: id });
  else f.restart();
  await turn();
  expect(f.owner.read(id).publication).toEqual({ kind: "confirmed", from: base, commit: combined });
  expect(f.status(id)).toBe(persisted ? "stopped" : "done");
  expect(f.pushes).toBe(1);
  expect(f.checks).toBe(1);
});

// spec: DMN-1748, DMN-1773
test("losing the send checkpoint acknowledgement prevents the push even if storage committed", async () => {
  using f = fixture();
  const id = f.start("checkpoint");
  await f.checking.promise;
  const save = f.book.save.bind(f.book);
  const fault = new Error("The send checkpoint may have been stored.");
  f.book.save = (...args) => {
    const saved = save(...args);
    if (saved.view.publication?.kind === "sending") throw fault;
    return saved;
  };
  f.checked.resolve(true);
  await turn();
  f.book.save = save;
  expect(f.errors).toContain(fault);
  expect(f.book.get(id).view.publication?.kind).toBe("sending");
  expect(() => f.owner.read(id)).toThrow(/suspended/);
  f.restart();
  await turn();
  expect(f.status(id)).toBe("uncertain");
  expect(f.pushes).toBe(0);
  expect(f.checks).toBe(1);
});

// spec: DMN-1779, AGT-548, PRT-651
test.each(["checks", "conflict"] as const)(
  "a repair after %s shares the allowance across restart and requires a fresh review",
  async (reason) => {
    using f = fixture(reason);
    const id = f.start("repair");
    await turn();
    const waiting = f.owner.read(id);
    expect(f.status(id)).toBe("blocked");
    expect(waiting.jobs).toHaveLength(5);
    const worker = waiting.jobs[3];
    const inputs = { from: base, patches: [patch] };
    expect(worker?.repair).toEqual(
      reason === "checks" ? { ...inputs, kind: "checks", candidate: combined } : { ...inputs, kind: "conflict" },
    );
    expect(worker?.step).toMatchObject({ kind: "blocked", reason: "budget" });
    expect(waiting.jobs[0]?.step.kind).toBe("waiting");
    expect(f.pushes).toBe(0);
    expect(() => SwarmView({ ...waiting, repairOn: "another" })).toThrow();
    expect(() =>
      SwarmView({
        ...waiting,
        jobs: waiting.jobs.map((j) => (j.repair ? { ...j, repair: { ...j.repair, patches: [combined] } } : j)),
      }),
    ).toThrow();
    f.restart();
    const current = f.owner.read(id);
    f.owner.control({ action: "extend", runId: id, revision: current.revision, limit: 9 });
    f.checked.resolve(true);
    await f.reached.promise;
    f.accept();
    f.sent.resolve();
    await turn();
    const final = f.owner.read(id);
    expect(f.inputs).toEqual([[patch], [fixed, patch]]);
    expect(f.status(id)).toBe("done");
    expect(swarmSpend(final)).toBe(9);
    expect(final.jobs[4]?.step).toMatchObject({ kind: "done", text: `APPROVE ${fixed}` });
    expect(f.pushes).toBe(1);
    expect(f.errors).toEqual([]);
  },
);

// spec: DMN-1779, AGT-548
test("a second failed check exhausts repair even when there is capacity and budget", async () => {
  using f = fixture("checks");
  const id = f.start("bounded");
  await turn();
  f.owner.control({ action: "extend", runId: id, revision: f.owner.read(id).revision, limit: 100 });
  f.checked.resolve(false);
  await turn();
  const final = f.owner.read(id);
  expect(final.publication).toEqual({ kind: "failed", reason: "checks" });
  expect(final.jobs).toHaveLength(5);
  expect(f.inputs).toHaveLength(2);
  expect(f.pushes).toBe(0);
});
