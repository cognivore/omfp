/** Test receiver decisions with a live dispatcher and a clock advanced by the test (DMN-1753). */
import { expect, test } from "bun:test";
import { join } from "node:path";
import { Commit } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { ulidTime } from "../../src/kernel/ids.ts";
import { Store } from "../../src/kernel/store.ts";
import { channel, exchange } from "../../src/peer/channel.ts";
import { acceptSeat, authorise, workerGrant } from "../../src/peer/enrollment.ts";
import { Inbox } from "../../src/peer/inbox.ts";
import { Command } from "../../src/peer/protocol.ts";
import { lease, RunBook } from "../../src/swarm/book.ts";
import { Dispatcher, type Fleet, lease as turnDuration } from "../../src/swarm/dispatch.ts";
import type { Outcome, Ticket } from "../../src/swarm/schedule.ts";
import { fixture, token } from "./fixture.ts";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
function setup() {
  const f = fixture();
  f.write([], [f.incoming]);
  const direction = authorise(f.root, `Bearer ${token}`);
  if (!direction) throw new Error("Unregistered sender in fixture");
  const { revision: grant } = acceptSeat(f.root, direction);
  const file = join(f.root, "receiver.sqlite");
  let store = new Store(file);
  let book = new RunBook(store);
  const clock = new ManualClock(1);
  const calls: { ticket: Ticket; text: string; finish: (o: Outcome) => void }[] = [];
  const errors: unknown[] = [];
  let occupied = false;
  const fleet: Fleet = {
    available: () => [{ name: "Home", node: "home", account: "claude:personal", slots: 1, nodeSlots: 32 }],
    otherUsage: () => (occupied ? [{ node: "home", account: "claude:personal" }] : []),
    run: async (entry, ticket) => {
      const response = Promise.withResolvers<Outcome>();
      calls.push({ ticket, text: entry.incoming?.request.text ?? "", finish: response.resolve });
      return response.promise;
    },
    halt: async () => true,
  };
  const dispatcher = () => new Dispatcher(book, fleet, clock, (e) => errors.push(e));
  let owner = dispatcher();
  const receiver = () => new Inbox(f.root, clock, book, owner, () => "a".repeat(26));
  let inbox = receiver();
  const ticket = { run: "batch", task: "job", thread: "thread", attempt: 1 };
  const turn = { action: "send", ticket, grant, until: 5000, text: "do work" };
  return {
    f,
    clock,
    get book() {
      return book;
    },
    get store() {
      return store;
    },
    turn,
    ticket,
    errors,
    calls,
    handle: channel(f.root, (...args) => inbox.receive(...args)),
    ask: (raw: unknown, issuedAt?: number) => inbox.receive(direction, Command(raw), issuedAt),
    occupy() {
      occupied = true;
    },
    release() {
      occupied = false;
    },
    restart() {
      owner.close();
      store.close();
      store = new Store(file);
      book = new RunBook(store);
      owner = dispatcher();
      inbox = receiver();
    },
    [Symbol.dispose]() {
      owner.close();
      store.close();
      f[Symbol.dispose]();
    },
  };
}
// spec: DMN-1753, AGT-532, AGT-540
test("a delayed copy cannot run after the peer said busy, even after restart", async () => {
  for (const restart of [false, true]) {
    using r = setup();
    r.occupy();
    expect(r.ask(r.turn).kind).toBe("busy");
    r.release();
    if (restart) r.restart();
    const late = r.ask(r.turn);
    await tick();
    expect({ reply: late.kind, starts: r.calls.length }).toEqual({ reply: "busy", starts: 0 });
    const next = { ...r.turn, ticket: { ...r.ticket, attempt: 2 } };
    expect(r.ask(next).kind).toBe("working");
    await tick();
    expect(r.calls).toHaveLength(1);
    expect(r.ask(r.turn).kind).toBe("declined");
    expect(r.errors).toEqual([]);
  }
});

// spec: DMN-1753, AGT-532
test("restoring availability cannot revive an attempt the peer already declined", async () => {
  using r = setup();
  r.f.profile({ login: "changed@example.invalid" });
  expect(r.ask(r.turn).kind).toBe("declined");
  r.f.profile();
  r.restart();
  const late = r.ask(r.turn);
  await tick();
  expect({ reply: late.kind, starts: r.calls.length }).toEqual({ reply: "declined", starts: 0 });
  expect(r.ask({ ...r.turn, ticket: { ...r.ticket, attempt: 2 } }).kind).toBe("working");
  await tick();
  expect(r.calls).toHaveLength(1);
  expect(r.errors).toEqual([]);
});

// spec: DMN-1753, DMN-1756, AGT-532
test("the peer cannot confirm a refusal if that copy was admitted or the refusal could not be saved", async () => {
  using r = setup();
  expect(r.ask(r.turn).kind).toBe("working");
  await tick();
  r.f.profile({ login: "changed@example.invalid" });
  expect(r.ask(r.turn).kind).toBe("uncertain");
  r.f.profile();
  expect(r.ask(r.turn).kind).toBe("working");
  r.store.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<4096)
    INSERT INTO swarm_refusals SELECT 'full-'||i, 100, 'busy' FROM n`);
  const other = { ...r.turn, ticket: { ...r.ticket, thread: "other" } };
  expect(r.ask(other).kind).toBe("uncertain");
  expect(r.ask({ action: "stop", ticket: { ...r.ticket, thread: "third" } }).kind).toBe("stopped");
  r.clock.set(100);
  expect(r.ask(other).kind).toBe("busy");
  r.restart();
  expect(r.ask(other).kind).toBe("busy");
  await tick();
  expect(r.calls).toHaveLength(1);
  expect(r.errors).toEqual([]);
});

// spec: DMN-1753
test("repeat dispatch, race the slot, recover and continue on the assigned conversation", async () => {
  using r = setup();
  expect(r.ask(r.turn).kind).toBe("working");
  expect(r.ask(r.turn).kind).toBe("working");
  await tick();
  expect(r.ask({ ...r.turn, text: "changed" }).kind).toBe("declined");
  expect(r.ask({ ...r.turn, ticket: { ...r.ticket, thread: "other" } }).kind).toBe("busy");
  expect(r.calls).toHaveLength(1);
  const a = r.calls[0];
  if (!a) throw new Error("The inbox did not start the first task");
  expect(a.text).toBe("do work");
  expect(a.ticket.until).toBe(5000);
  a.finish({ kind: "done", text: "first" });
  await tick();
  r.restart();
  expect(r.ask(r.turn)).toEqual({ kind: "done", text: "first" });
  const next = { ...r.turn, ticket: { ...r.ticket, attempt: 2 }, text: "continue" };
  expect(r.ask(next).kind).toBe("working");
  await tick();
  expect(r.calls).toHaveLength(2);
  expect(r.calls[1]?.ticket.at).toEqual(a.ticket.at);
  expect(r.calls[1]?.text).toBe("continue");
  expect(r.ask(r.turn).kind).toBe("declined");
  expect(r.ask({ action: "stop", ticket: r.ticket }).kind).toBe("declined");
  r.calls[1]?.finish({ kind: "done", text: "second" });
  await tick();
  expect(r.ask({ action: "read", ticket: next.ticket })).toEqual({ kind: "done", text: "second" });
  expect(r.errors).toEqual([]);
});
// spec: DMN-1753, DMN-1756
test.each(["live", "reopened"] as const)(
  "a %s receiver remembers the decline when a deadline enters range",
  async (owner) => {
    using r = setup();
    const until = r.clock.now() + turnDuration + 61_000;
    const send = { ...r.turn, until };
    expect(r.ask(send).kind).toBe("declined");
    if (owner === "reopened") r.restart();
    r.clock.advance(1000);
    const late = r.ask(send);
    await tick();
    expect({ late, workers: r.calls.length }).toEqual({ late: { kind: "declined" }, workers: 0 });
    const fresh = { ...send, ticket: { ...r.ticket, attempt: 2 } };
    expect(r.ask(fresh).kind).toBe("working");
    await tick();
    expect(r.calls).toHaveLength(1);
    expect(r.errors).toEqual([]);
  },
);

// spec: DMN-1753
test("stop before admission survives a restart and an obsolete claim never starts", async () => {
  using r = setup();
  expect(r.ask({ action: "stop", ticket: r.ticket }).kind).toBe("stopped");
  r.restart();
  expect(r.ask(r.turn).kind).toBe("stopped");
  const other = { ...r.turn, ticket: { ...r.ticket, thread: "other" } };
  expect(r.ask({ ...other, until: 1 }).kind).toBe("declined");
  // There is no bounded way to promise a refusal until this far in the future.
  expect(r.ask({ ...other, until: Number.MAX_SAFE_INTEGER }).kind).toBe("uncertain");
  r.f.profile({ login: "changed@example.invalid" });
  expect(r.ask(other).kind).toBe("declined");
  await tick();
  expect(r.calls).toHaveLength(0);
});
// spec: DMN-1753, DMN-1758
test("a Stop delivered first covers a delayed turn on a slower receiver after restart", async () => {
  using r = setup();
  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let firstRequest = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      if (firstRequest) {
        firstRequest = false;
        arrived.resolve();
        await release.promise;
      }
      return r.handle(req, "");
    },
  });
  try {
    const peer = { ...r.f.outgoing, kind: "claude" as const, origin: server.url.origin };
    const first = Date.now();
    r.clock.set(first - 61_000);
    const pending = exchange(peer, "work", Command({ ...r.turn, until: first + turnDuration }));
    await arrived.promise;
    const stop = await exchange(peer, "work", { action: "stop", ticket: r.ticket });
    expect(stop.kind).toBe("stopped");
    r.restart();
    // The local 31 minutes have passed. The original turn still has 500 ms left.
    r.clock.set(first + turnDuration - 500);
    release.resolve();
    const reply = await pending;
    await tick();
    expect({ reply, workers: r.calls.length }).toEqual({ reply: { kind: "stopped" }, workers: 0 });
    expect(r.errors).toEqual([]);
  } finally {
    release.resolve();
    server.stop(true);
  }
});

// spec: DMN-1753, DMN-1758
test("the originating time can extend a withdrawal only within the retention limit", () => {
  using r = setup();
  const stop = { action: "stop", ticket: r.ticket };
  const max = 2 ** 48 - 1;
  expect(ulidTime("0".repeat(26))).toBe(0);
  expect(ulidTime(`7${"Z".repeat(25)}`)).toBe(max);
  expect(ulidTime(`8${"0".repeat(25)}`)).toBeUndefined();
  expect(ulidTime("opaque")).toBeUndefined();
  expect(r.ask(stop, max).kind).toBe("uncertain");
  expect(r.ask(r.turn).kind).toBe("stopped");
  expect(r.ask(stop, r.clock.now() + turnDuration).kind).toBe("stopped");
  const expiry = r.store.db.query("SELECT expires FROM swarm_withdrawals").get();
  expect(expiry).toEqual({ expires: r.clock.now() + 2 * turnDuration });
});

// spec: DMN-1753
test("time spent waiting for a slot counts against the sender's deadline", async () => {
  using r = setup();
  expect(r.ask(r.turn).kind).toBe("working");
  r.occupy();
  await tick();
  r.clock.advance(5000);
  await tick();
  expect(r.ask(r.turn).kind).toBe("stopped");
  expect(r.calls).toHaveLength(0);
  expect(r.errors).toEqual([]);
});
// spec: DMN-1753
test("unknown work after a receiver restart remains occupied until explicit stop", async () => {
  using r = setup();
  r.ask(r.turn);
  await tick();
  r.restart();
  await tick();
  expect(r.ask(r.turn).kind).toBe("uncertain");
  expect(r.ask({ action: "stop", ticket: r.ticket }).kind).toBe("stopping");
  await tick();
  r.calls[0]?.finish({ kind: "done", text: "late" });
  await tick();
  expect(r.ask(r.turn).kind).toBe("stopped");
  expect(r.calls).toHaveLength(1);
  expect(r.errors).toEqual([]);
});

// spec: DMN-1740, DMN-1753, DMN-1768, DMN-1789
test("an unexpected Git result cannot leave a receiving daemon with an unreadable run", async () => {
  using r = setup();
  expect(r.ask(r.turn).kind).toBe("working");
  await tick();
  const claim = r.calls[0];
  if (!claim) throw new Error("The inbox did not start the test assignment.");
  // A text-only assignment cannot possibly supply a reviewed commit.
  claim.finish({ kind: "done", text: "finished", commit: Commit("b".repeat(40)) });
  await tick();
  expect(r.ask(r.turn).kind).toBe("uncertain");
  r.restart();
  expect(r.ask(r.turn).kind).toBe("uncertain");
  expect(r.errors).toHaveLength(1);
  expect(r.errors[0]).toMatchObject({
    code: "internal",
    message: expect.stringContaining("assignment"),
    details: { expected: "no checkout", hasCommit: true },
  });
  expect(r.ask({ action: "stop", ticket: r.ticket }).kind).toBe("stopping");
  await tick();
  expect(r.ask(r.turn).kind).toBe("stopped");
  expect(r.calls).toHaveLength(1);
});

// spec: DMN-1753, DMN-1787
test("restored peer work must match the original project and conversation before launch or disclosure", async () => {
  using r = setup();
  expect(r.ask(r.turn).kind).toBe("working");
  const [entry] = r.book.active();
  const worker = entry && lease(entry);
  const revision = entry?.bindings[0]?.revision;
  if (!worker || !revision) throw new Error("Missing the test assignment and its account.");
  const approved = (assignment: typeof worker) => workerGrant(r.f.root, r.f.project, revision, assignment);
  expect(approved(worker)).toBeDefined();
  expect(approved({ ...worker, project: "other" })).toBeUndefined();
  expect(approved({ ...worker, source: "other" })).toBeUndefined();
  await tick();
  r.calls[0]?.finish({ kind: "done", text: "A project result" });
  await tick();
  const read = { action: "read", ticket: r.ticket };
  expect(r.ask(read).kind).toBe("done");
  for (const path of ["$.incoming.project", "$.incoming.request.ticket.run", "$.incoming.request.ticket.thread"]) {
    r.store.db.exec("SAVEPOINT transposed");
    r.store.db.query("UPDATE swarms SET snapshot=json_set(snapshot,?, 'other')").run(path);
    expect(r.ask(read).kind).toBe("declined");
    expect(r.ask({ ...r.turn, ticket: { ...r.ticket, attempt: 2 } }).kind).toBe("declined");
    r.store.db.exec("ROLLBACK TO transposed; RELEASE transposed");
  }
  expect(r.ask(read).kind).toBe("done");
  expect(r.calls).toHaveLength(1);
});

// spec: DMN-1753, DMN-1787
test("the originating peer can still stop a restored assignment whose project label changed", async () => {
  using r = setup();
  expect(r.ask(r.turn).kind).toBe("working");
  await tick();
  r.store.db.exec("UPDATE swarms SET snapshot=json_set(snapshot,'$.incoming.project','other')");
  r.restart();
  await tick();
  expect(r.ask({ action: "read", ticket: r.ticket }).kind).toBe("declined");
  const stop = { action: "stop", ticket: r.ticket };
  expect(r.ask(stop).kind).toBe("stopping");
  await tick();
  expect(r.ask(stop).kind).toBe("stopped");
  r.calls[0]?.finish({ kind: "done", text: "late" });
  await tick();
  expect(r.calls).toHaveLength(1);
  expect(r.book.active()).toHaveLength(0);
  expect(r.errors).toEqual([]);
});
