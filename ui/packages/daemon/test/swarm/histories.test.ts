/** DMN-1740, DMN-1741, AGT-533. Keep the saved revisions, calls to a scripted worker
 * and observations by each owner separate. Restart only the owner and its store. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SwarmPlan } from "@omfp/protocol";
import type { Permit } from "../../src/agent/tasks.ts";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { Store } from "../../src/kernel/store.ts";
import { RunBook } from "../../src/swarm/book.ts";
import { Dispatcher, type Fleet } from "../../src/swarm/dispatch.ts";
import type { Outcome, Ticket } from "../../src/swarm/schedule.ts";
import { orders } from "../orders.ts";

const seat = { name: "local", node: "desk", account: "pi", slots: 1, nodeSlots: 1 };
const enroll = () => [{ member: { kind: "pi", name: seat.name } }] as const;
function plan(requestId: string) {
  return SwarmPlan({
    version: 1,
    requestId,
    workspaceId: "b".repeat(26),
    access: "full",
    slots: 1,
    depth: 1,
    retries: 0,
    pool: [{ name: seat.name, offer: "pi" }],
    tasks: [{ id: "lead", goal: "report" }],
  });
}
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

function machine() {
  const dir = mkdtempSync(join(tmpdir(), "omfp-schedules-"));
  const file = join(dir, "test.sqlite");
  const clock = new ManualClock(1);
  const calls: { ticket: Ticket; permit: Permit; reply: (result: Outcome) => void }[] = [];
  const stops: { runId: string; thread: string; reply: (confirmed: boolean) => void }[] = [];
  const faults: unknown[] = [];
  const fleet: Fleet = {
    available: () => [seat],
    otherUsage: () => [],
    run(_receipt, ticket, permit) {
      const { promise, resolve } = Promise.withResolvers<Outcome>();
      calls.push({ ticket, permit, reply: resolve });
      return promise;
    },
    halt(receipt, at) {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      stops.push({ runId: receipt.view.runId, thread: at.threadId, reply: resolve });
      return promise;
    },
  };
  let store = new Store(file);
  let book = new RunBook(store);
  const open = () => new Dispatcher(book, fleet, clock, (error) => faults.push(error));
  let owner = open();
  function close() {
    owner.close();
    store.close();
  }
  return {
    calls,
    stops,
    faults,
    clock,
    get owner() {
      return owner;
    },
    get book() {
      return book;
    },
    start: (id: string) => owner.start(plan(id), enroll),
    stop: (runId: string) => owner.control({ action: "stop", runId }),
    // Read through a separate connection. A cache alone cannot satisfy this check.
    saved(runId: string) {
      using db = new Database(file, { readonly: true });
      return db.query("SELECT revision, status, active FROM swarms WHERE id=?").get(runId);
    },
    restart() {
      close();
      store = new Store(file);
      book = new RunBook(store);
      owner = open();
    },
    [Symbol.dispose]() {
      close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// spec: DMN-1740, DMN-1741, DMN-1768, AGT-533
test.each(["working", "stopping", "stopped"] as const)(
  "Stop can be retried after losing the SQLite acknowledgement for %s",
  async (lost) => {
    using m = machine();
    const save = m.book.save.bind(m.book);
    const fault = new Error(`The store did not confirm ${lost}.`);
    m.book.save = (...args) => {
      const saved = save(...args);
      if (saved.view.jobs[0]?.step.kind === lost) {
        m.book.save = save;
        throw fault;
      }
      return saved;
    };
    const { runId } = m.start("one");
    await drain();
    if (lost === "stopping") expect(() => m.stop(runId)).toThrow(fault);
    if (lost === "stopped") {
      m.stop(runId);
      m.stops[0]?.reply(true);
      await drain();
    }
    if (lost !== "stopping") expect(m.faults).toEqual([fault]);
    expect(m.saved(runId)).toMatchObject({ status: lost === "working" ? "running" : lost });
    expect(m.calls.map((c) => c.permit.current())).toEqual(lost === "working" ? [] : [false]);
    expect(() => m.owner.read(runId)).toThrow(/suspended/);
    expect(m.owner.busy(seat)).toBe(true);
    const retried = m.stop(runId);
    expect(retried.jobs[0]?.step.kind).toBe(lost === "stopped" ? "stopped" : "stopping");
    m.stops[0]?.reply(true);
    await drain();
    expect(m.saved(runId)).toMatchObject({ status: "stopped", active: 0 });
    expect(m.owner.busy(seat)).toBe(false);
    m.restart();
    expect(m.start("one")).toEqual(m.book.get(runId).view);
    await drain();
    expect(m.calls).toHaveLength(lost === "working" ? 0 : 1);
    expect(m.stops).toHaveLength(1);
  },
);

// spec: DMN-1740, DMN-1741, DMN-1768
test("a failed claim before the write keeps Stop available and never contacts the worker", async () => {
  using m = machine();
  const save = m.book.save.bind(m.book);
  const fault = new Error("The disk could not accept this update.");
  m.book.save = () => {
    m.book.save = save;
    throw fault;
  };
  const first = m.start("first");
  const other = m.start("other");
  await drain();
  expect(m.faults).toEqual([fault]);
  expect(m.calls).toHaveLength(0);
  expect(m.saved(first.runId)).toMatchObject({ revision: first.revision });
  expect(m.stop(first.runId).jobs[0]?.step.kind).toBe("stopped");
  await drain();
  expect(m.stops).toHaveLength(0);
  expect(m.calls.map((c) => c.ticket.runId)).toEqual([other.runId]);
});

type Event = "answer" | "stop" | "restart" | "expire";
type First = "working" | "done" | "uncertain" | "stopping" | "stopped";

// The observer knows which requests crossed the worker boundary. A local
// restart cannot vouch for a lost worker, and only its owner can accept a reply.
function after(first: First, event: Event): First {
  if (first === "done" || first === "stopping" || first === "stopped") return first;
  if (event === "stop") return "stopping";
  if (event === "answer" && first === "working") return "done";
  return "uncertain";
}

// spec: DMN-1740, DMN-1741, AGT-531, AGT-532, AGT-533
test.each(["connected", "disconnected"] as const)(
  "each order of completion, Stop, expiry and restart respects the last slot (%s)",
  async (link) => {
    let seed = 0;
    for (const events of orders<Event>(["answer", "stop", "restart", "expire"])) {
      using m = machine();
      const history = [link, `seed ${seed++}`];
      // Both starts and an overlapping retry enter before the first send.
      const a = m.start("a"),
        b = m.start("b");
      expect(m.start("a")).toEqual(a);
      await drain();
      const worker = m.calls[0];
      if (!worker) throw new Error("The shared slot never reached the first worker.");
      let first: First = "working";
      const check = async () => {
        await drain();
        const trace = history.join(" → ");
        const free = first === "done" || first === "stopped";
        const expected = free ? [a.runId, b.runId] : [a.runId];
        expect(
          m.calls.map((c) => c.ticket.runId),
          trace,
        ).toEqual(expected);
        expect(worker.permit.current(), trace).toBe(first === "working");
        if (free) {
          m.calls[1]?.reply({ kind: "done", text: "second" });
          await drain();
        }
        for (const [id, request, step] of [
          [a.runId, "a", first],
          [b.runId, "b", free ? "done" : "queued"],
        ] as const) {
          const view = m.owner.read(id);
          expect(view.jobs[0]?.step.kind, trace).toBe(step);
          const status =
            view.mode === "stopped" && step === "done"
              ? "stopped"
              : step === "working" || step === "queued"
                ? "running"
                : step;
          expect(m.saved(id), trace).toEqual({
            revision: view.revision,
            status,
            active: Number(status !== "stopped" && status !== "done"),
          });
          expect(m.start(request), trace).toEqual(view);
        }
        expect(m.owner.busy(seat), trace).toBe(!free);
        expect(m.faults, trace).toEqual([]);
      };
      await check();
      for (const event of events) {
        history.push(event);
        switch (event) {
          case "answer":
            worker.reply({ kind: "done", text: "first" });
            break;
          case "stop":
            m.stop(a.runId);
            break;
          case "restart":
            m.restart();
            break;
          case "expire":
            m.clock.set(worker.ticket.until);
            break;
        }
        first = after(first, event);
        await check();
        if (event === "stop" && first === "stopping") {
          const halt = m.stops.at(-1);
          expect(halt?.thread, history.join(" → ")).toBe(worker.ticket.at.threadId);
          halt?.reply(link === "connected");
          history.push(link === "connected" ? "confirmed" : "missed");
          if (link === "connected") first = "stopped";
          await check();
        }
      }
      if (first === "stopping") {
        m.clock.advance(2000);
        await drain();
        for (const stop of m.stops) stop.reply(true);
        first = "stopped";
        history.push("reconnected");
        await check();
      }
      m.restart();
      history.push("reopened");
      await check();
    }
    expect(seed).toBe(24);
  },
  30000,
);
