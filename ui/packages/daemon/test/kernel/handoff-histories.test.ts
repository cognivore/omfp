/** DMN-1800, DMN-1801, DMN-1806. Two disposable daemons, stable loopback links and a
 * receiver whose SQLite commit and the sender's observation can be separated. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { threadTopic } from "@omfp/protocol";
import { CallError } from "../../../client/src/index.ts";
import { systemClock } from "../../src/features/jobs/clock.ts";
import { Mailbox } from "../../src/handoff/mailbox.ts";
import { paired, pathName } from "../../src/handoff/pairing.ts";
import { Store } from "../../src/kernel/store.ts";
import { launchChild } from "./child.ts";
import { type client, removeDir, testDaemonPaths, until, within } from "./support.ts";

type Window = ReturnType<typeof client>;
type Fault = "request" | "reply" | "hold" | "none";

/** Like lifecycle/crash.test.ts, only kill the child created here. Keep the proxy
 * alive so a new ephemeral port does not change the pairing under test. */
function machine() {
  const paths = testDaemonPaths();
  const { dir, dataDir } = paths;
  const workspace = paths.workspaces[0];
  if (!workspace) throw new Error("The handoff fixture needs one workspace.");
  let child: Awaited<ReturnType<typeof launchChild>> | undefined;
  let fault: Fault = "none";
  let duplicate: (() => Promise<Response>) | undefined;
  const received = Promise.withResolvers<void>();
  const reply = Promise.withResolvers<void>();
  const proxy = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const authorization = request.headers.get("authorization") ?? "";
      const forward = () => {
        if (!child) throw new Error("Cannot forward a handoff while the test receiver is down.");
        return fetch(child.address + pathName, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body,
        });
      };
      const plan = fault;
      fault = "none";
      if (plan === "request") return new Response(null, { status: 503 });
      const response = await forward();
      if (!response.ok) return new Response(null, { status: response.status });
      const bytes = await response.arrayBuffer();
      if (plan === "reply") return new Response(null, { status: 503 });
      if (plan === "hold") {
        duplicate = forward;
        received.resolve();
        await reply.promise;
      }
      return new Response(bytes, { headers: { "content-type": "application/json" } });
    },
  });
  async function crash() {
    await child?.crash();
    child = undefined;
  }
  return {
    origin: proxy.url.origin,
    pair(node: string, remote: string, origin: string, token: string) {
      const links = [{ node: remote, project: "notes", workspace, origin, token }];
      writeFileSync(join(dir, "handoffs.json"), JSON.stringify({ version: 1, node, links }), { mode: 0o600 });
    },
    async boot() {
      await crash();
      child = await launchChild(paths);
      return child;
    },
    inject(next: Fault) {
      fault = next;
    },
    committed: () => within("the peer to commit before the proxy releases its acknowledgement", received.promise),
    release: reply.resolve,
    async repeat() {
      if (!duplicate) throw new Error("The proxy must have held the request before repeating it.");
      const answer = await duplicate();
      await answer.arrayBuffer();
      expect(answer.status).toBe(200);
    },
    receipt(id: string) {
      using db = new Database(join(dataDir, "omfp.sqlite"), { readonly: true });
      return db.query("SELECT state,threadId,prompt IS NULL AS cleared FROM chat_handoffs WHERE id=?").get(id);
    },
    countReceipts() {
      using db = new Database(join(dataDir, "omfp.sqlite"), { readonly: true });
      return db.query("SELECT COUNT(*) AS n FROM chat_handoffs WHERE state!='draft'").get();
    },
    async blockPruning(workspaceId: string) {
      await crash();
      const [pairing] = paired(dir);
      if (!pairing) throw new Error("Missing pairing for the receipt fixture.");
      const store = new Store(join(dataDir, "omfp.sqlite"));
      const box = new Mailbox(store, systemClock);
      try {
        for (let i = 0; i < 256; i++) {
          const id = crypto.randomUUID();
          box.record(pairing, workspaceId, id, "older draft");
          const draft = box.get(id);
          if (draft?.state !== "draft") throw new Error("Could not fill the mailbox history.");
          box.finish(draft, null);
        }
        store.db.run(`CREATE TRIGGER keep_old BEFORE DELETE ON chat_handoffs
          BEGIN SELECT RAISE(ABORT, 'test receipt deletion failed'); END`);
      } finally {
        box.close();
        store.close();
      }
    },
    async unblockPruning() {
      await crash();
      using db = new Database(join(dataDir, "omfp.sqlite"));
      db.run("DROP TRIGGER keep_old");
    },
    async [Symbol.asyncDispose]() {
      reply.resolve();
      await proxy.stop(true);
      await crash();
      removeDir(paths);
    },
  };
}

async function send(ui: Window, workspaceId: string, threadId: string, id: string) {
  const [to] = (await ui.call("handoffs.list", { workspaceId, threadId })).targets;
  if (!to) throw new Error("The test machines must remain paired after they restart.");
  return ui.call("handoffs.send", { workspaceId, threadId, id, offer: to.offer, prompt: "review these notes" });
}

// Each bit selects an independent fault. The decision pair covers both orders
// and the cases where both windows choose the same action. Either client may win.
// spec: DMN-1800, DMN-1801, DMN-1806, PRT-654
test.each([0, 1, 2, 3, 4, 5, 6, 7])(
  "handoff replay after link loss and competing reviews, seed %d",
  async (seed) => {
    await using a = machine(),
      b = machine();
    const token = randomBytes(32).toString("hex");
    a.pair("Left", "Right", b.origin, token);
    b.pair("Right", "Left", a.origin, token);
    let [left, right] = await Promise.all([a.boot(), b.boot()]);
    const source = await left.ui.call("threads.create", { workspace: { id: left.workspaceId } });
    const id = crypto.randomUUID();
    const submit = () => send(left.ui, left.workspaceId, source.id, id);
    b.inject(seed & 1 ? "request" : "reply");
    await expect(submit()).rejects.toThrow(/confirm/);
    expect(a.receipt(id)).toEqual({ state: "sending", threadId: source.id, cleared: 1 });
    expect(b.receipt(id)).toEqual(seed & 1 ? null : { state: "draft", threadId: null, cleared: 0 });
    if (seed & 2) left = await a.boot();
    const accept = (window: Window, grant: string) =>
      window.call("handoffs.start", {
        id,
        grant,
        workspaceId: right.workspaceId,
        offer: "pi",
        access: "supervised",
        prompt: "picked",
      });
    if (seed & 4) {
      const old = seed & 1 ? undefined : await right.ui.call("handoffs.open", { id });
      right = await b.boot();
      if (old) {
        if (old.kind !== "draft") throw new Error("The unreviewed delivery must remain a draft.");
        await expect(accept(right.ui, old.grant)).rejects.toThrow(/no longer available/);
        expect((await right.ui.call("threads.list", {})).threads).toHaveLength(0);
      }
    }
    b.inject("hold");
    const pending = Promise.allSettled([submit()] as const);
    try {
      await b.committed();
      const draft = await right.ui.call("handoffs.open", { id });
      if (draft.kind !== "draft") throw new Error("The receiver lost the committed draft before either review.");
      expect((await right.ui.call("handoffs.inbox", {})).pending.map((d) => d.id)).toEqual([id]);
      const review = { id, grant: draft.grant };
      const decide = async (window: Window, start: boolean) => {
        if (!start) {
          await window.call("handoffs.dismiss", review);
          return null;
        }
        const thread = await accept(window, review.grant);
        return thread.id;
      };
      const results = await Promise.allSettled([decide(right.ui, !!(seed & 1)), decide(right.other, !!(seed & 2))]);
      const winners = results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
      expect(winners).toHaveLength(1);
      const failures = results.flatMap((r) =>
        r.status === "rejected" && r.reason instanceof CallError ? [r.reason.failure] : [],
      );
      expect(failures).toMatchObject([{ kind: "daemon", error: { code: "conflict" } }]);
      const [threadId] = winners;
      await b.repeat();
      await expect(accept(right.ui, review.grant)).rejects.toThrow(/no longer available/);
      expect(b.receipt(id)).toEqual({ state: threadId ? "received" : "closed", threadId, cleared: 1 });
      if (threadId) {
        right.ui.subscribe(threadTopic(threadId));
        await until(right.ui, "the only accepted handoff prompt", (m) => {
          const state = m.thread(threadId)?.state;
          return !!state?.settled && state.transcript.length > 0;
        });
        expect(
          right.ui.model.thread(threadId)?.state.transcript.filter(({ message }) => message.role === "user"),
        ).toHaveLength(1);
      }
      right = await b.boot();
      await b.repeat();
      expect((await right.ui.call("handoffs.inbox", {})).pending).toHaveLength(0);
      expect((await right.ui.call("threads.list", {})).threads.map((t) => t.id)).toEqual(threadId ? [threadId] : []);
      if (threadId) {
        expect(await right.ui.call("handoffs.open", { id })).toMatchObject({ kind: "thread", threadId });
        const back = await send(right.ui, right.workspaceId, threadId, crypto.randomUUID());
        expect(await left.ui.call("handoffs.open", back)).toMatchObject({ kind: "draft", node: "Right" });
      } else await expect(right.ui.call("handoffs.open", { id })).rejects.toThrow(/no longer available/);
    } finally {
      b.release();
    }
    const [delivery] = await pending;
    if (delivery.status === "rejected") throw delivery.reason;
    expect(delivery.value).toEqual({ id });
    expect(a.receipt(id)).toEqual({ state: "sent", threadId: source.id, cleared: 1 });
    expect(await submit()).toEqual({ id });
    expect((await left.ui.call("threads.list", {})).threads.map((t) => t.id)).toEqual([source.id]);
  },
  30000,
);

// spec: DMN-1800, DMN-1801, DMN-1806
test.each(["start", "dismiss"] as const)(
  "a failed receipt deletion keeps the draft available after %s",
  async (action) => {
    await using a = machine(),
      b = machine();
    const token = randomBytes(32).toString("hex");
    a.pair("Left", "Right", b.origin, token);
    b.pair("Right", "Left", a.origin, token);
    const [left, before] = await Promise.all([a.boot(), b.boot()]);
    const source = await left.ui.call("threads.create", { workspace: { id: left.workspaceId } });
    const { id } = await send(left.ui, left.workspaceId, source.id, crypto.randomUUID());
    await b.blockPruning(before.workspaceId);
    const decide = async (window: Window) => {
      const draft = await window.call("handoffs.open", { id });
      if (draft.kind !== "draft") throw new Error("The unconfirmed choice consumed the draft.");
      expect(draft.prompt).toBe("review these notes");
      const review = { id, grant: draft.grant };
      if (action === "dismiss") {
        await window.call("handoffs.dismiss", review);
        return null;
      }
      const created = await window.call("handoffs.start", {
        ...review,
        workspaceId: draft.workspaceId,
        offer: "pi",
        access: "supervised",
        prompt: "picked",
      });
      return created.id;
    };
    const full = await b.boot();
    await expect(decide(full.ui)).rejects.toThrow(/test receipt deletion failed/);
    expect((await full.other.call("threads.list", {})).threads).toHaveLength(0);
    await b.unblockPruning();
    const restarted = await b.boot();
    const [opened] = await Promise.allSettled([restarted.other.call("handoffs.open", { id })]);
    expect({
      row: b.receipt(id),
      opened: opened.status === "fulfilled" ? opened.value.kind : "unavailable",
    }).toEqual({ row: { state: "draft", threadId: null, cleared: 0 }, opened: "draft" });
    const threadId = await decide(restarted.other);
    expect(b.receipt(id)).toEqual({ state: threadId ? "received" : "closed", threadId, cleared: 1 });
    expect((await restarted.ui.call("threads.list", {})).threads.map((t) => t.id)).toEqual(threadId ? [threadId] : []);
  },
  30000,
);

// spec: DMN-1800, DMN-1806
test("a failed receipt deletion cannot grow the sender's history past 256", async () => {
  await using a = machine(),
    b = machine();
  const token = randomBytes(32).toString("hex");
  a.pair("Left", "Right", b.origin, token);
  b.pair("Right", "Left", a.origin, token);
  const [before] = await Promise.all([a.boot(), b.boot()]);
  const source = await before.ui.call("threads.create", { workspace: { id: before.workspaceId } });
  await a.blockPruning(before.workspaceId);
  const full = await a.boot();
  const id = crypto.randomUUID();
  await expect(send(full.ui, full.workspaceId, source.id, id)).rejects.toThrow(/test receipt deletion failed/);
  expect(b.receipt(id)).toBeNull();
  expect(a.countReceipts()).toEqual({ n: 256 });
  expect(a.receipt(id)).toBeNull();
  await a.unblockPruning();
  const restarted = await a.boot();
  expect(await send(restarted.other, restarted.workspaceId, source.id, id)).toEqual({ id });
  expect(a.countReceipts()).toEqual({ n: 256 });
  expect(b.receipt(id)).toEqual({ state: "draft", threadId: null, cleared: 0 });
}, 30000);
