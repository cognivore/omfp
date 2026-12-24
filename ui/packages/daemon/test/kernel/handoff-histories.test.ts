/** DMN-1800, DMN-1801, DMN-1806. Two disposable daemons, stable loopback links and a
 * receiver whose SQLite commit and the sender's observation can be separated. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { threadTopic } from "@omfp/protocol";
import { CallError } from "../../../client/src/index.ts";
import { pathName } from "../../src/handoff/pairing.ts";
import { client, removeDir, testDaemonPaths, until, within } from "./support.ts";

type Window = ReturnType<typeof client>;
type Fault = "request" | "reply" | "hold" | "none";

/** Like lifecycle/crash.test.ts, only kill the child created here. Keep the proxy
 * alive so a new ephemeral port does not change the pairing under test. */
function machine() {
  const paths = testDaemonPaths();
  const { dir, dataDir } = paths;
  const workspace = paths.workspaces[0];
  if (!workspace) throw new Error("The handoff fixture needs one workspace.");
  let child: Bun.Subprocess | undefined;
  let address: string | undefined;
  let windows: readonly Window[] = [];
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
        if (!address) throw new Error("Cannot forward a handoff while the test receiver is down.");
        return fetch(address + pathName, {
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
    for (const w of windows) w.close();
    windows = [];
    address = undefined;
    if (!child) return;
    child.kill("SIGKILL");
    await within("only the fixture daemon to exit", child.exited);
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
      const fixture = (name: string) => new URL(`../fixtures/fake-${name}-host.ts`, import.meta.url).pathname;
      const processUnderTest = Bun.spawn(
        [
          process.execPath,
          new URL("../../src/main.ts", import.meta.url).pathname,
          "--data",
          dataDir,
          "--home",
          join(dir, "empty"),
          "--config",
          dir,
          "--workspace",
          workspace,
          "--listen",
          "127.0.0.1:0",
          "--model",
          "fake/fake",
          "--thread-host",
          fixture("thread"),
          "--workspace-host",
          fixture("workspace"),
        ],
        { stdout: "pipe", stderr: "ignore", env: { HOME: dir, PI_OFFLINE: "1", PATH: process.env.PATH } },
      );
      child = processUnderTest;
      const first = await within("the throwaway daemon address", processUnderTest.stdout.getReader().read());
      const [url, token] = new TextDecoder().decode(first.value).trim().split(" ");
      if (!url || !/^ws:\/\/127\.0\.0\.1:\d+\/api\/ws$/.test(url) || !token)
        throw new Error("The throwaway daemon failed to announce its loopback endpoint. No client connected.");
      address = url.replace("ws:", "http:").replace("/api/ws", "");
      const firstWindow = client({ url, token });
      const secondWindow = client({ url, token });
      windows = [firstWindow, secondWindow];
      const [project] = (await firstWindow.call("workspaces.list", {})).workspaces;
      if (!project) throw new Error("The throwaway daemon did not load the test project.");
      await secondWindow.call("workspaces.list", {});
      return { ui: firstWindow, other: secondWindow, workspaceId: project.id };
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
