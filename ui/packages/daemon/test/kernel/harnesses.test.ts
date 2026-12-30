// Native conversation through the daemon, its WebSocket and real worker supervision (PRT-639, DMN-1735).
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import { CallError, effectUnknown } from "../../../client/src/index.ts";
import { SettledTimes, threadWait, WaitCancels } from "../../src/features/agents/wait.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { earlyEnd } from "../threads/receipt.ts";
import { configured } from "./profiles.ts";
import { client, RawSocket, removeDir, until, within } from "./support.ts";

// spec: DMN-2115, DMN-2116, DMN-2119, DMN-1731, DMN-1734, DMN-1776
test("a long Codex turn settles its journal and accepts Status? on the same thread after restart", async () => {
  const f = configured();
  f.write([f.codex]);
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("The long turn requires a test workspace.");
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("The test workspace must offer Codex.");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "long tools",
    });
    c.subscribe(threadTopic(threadId));
    await until(
      c,
      "the long tool sequence",
      (m) => {
        const state = m.thread(threadId)?.state;
        return !!state?.settled && state.transcript.length > 1;
      },
      // More than 16,600 durable journal writes on disk. Keep the real worker heartbeat throughout.
      180_000,
    );
    const live = c.model.thread(threadId)?.state;
    if (!live) throw new Error("The live conversation must still be available after settlement.");
    expect(live.tools.length).toBe(8301);
    expect(live.transcript.at(-1)?.message.content).toEqual([{ type: "text", text: "finished" }]);
    c.close();
    await t.stop();
    // Expand an opaque field in the test journal past the aggregate worker-event budget.
    // Each individual message still fits. Both cold hydration and worker startup must succeed.
    {
      using db = new Database(join(t.dataDir, "threads", threadId, "sessions", "native.sqlite"));
      db.query("UPDATE messages SET message=json_set(message, '$.extra', json(?)) WHERE seq<=1024").run(
        JSON.stringify(Array(1024).fill(0)),
      );
    }
    t = await f.launch();
    c = client(t.daemon);
    c.subscribe(threadTopic(threadId));
    await until(c, "cold history", (m) => !!m.thread(threadId)?.state.session);
    const cold = c.model.thread(threadId)?.state;
    if (!cold) throw new Error("The reopened conversation lost its transcript.");
    expect(cold.transcript.length).toBe(live.transcript.length);
    expect(cold.transcript.filter((entry) => entry.message.role === "toolResult").length).toBe(8301);
    expect(cold.session?.session_id).toBe("thread-native");
    expect(cold.transcript.at(-1)?.message.content).toEqual([{ type: "text", text: "finished" }]);
    await c.call("thread.prompt", { threadId, text: "Status?" });
    await until(c, "same-thread follow-up", (m) => {
      const state = m.thread(threadId)?.state;
      return !!state?.settled && state.transcript.length > cold.transcript.length;
    });
    const next = c.model.thread(threadId)?.state;
    expect(next?.session?.session_id).toBe(cold.session?.session_id);
    expect(next?.transcript.at(-1)?.message.content).toEqual([{ type: "text", text: "reply Status?" }]);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 210_000);

// spec: DMN-1783, PRT-652
test("only the chosen workspace suggests unattended swarms and the suggestion changes no grants", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const [work, other] = (await c.call("workspaces.list", {})).workspaces;
    if (!work || !other) throw new Error("The access test requires two workspaces.");
    const read = () => c.call("harnesses.list", { workspaceId: work.id });
    const supervised = { ...f.claude, access: "supervised" };
    f.write([supervised]);
    const original = await read();
    const set = (paths: readonly string[]) =>
      writeFileSync(
        join(t.dir, "harnesses.json"),
        JSON.stringify({
          version: 1,
          node: "local",
          profiles: [supervised],
          defaultFullSwarmsIn: paths,
        }),
      );
    set([join(t.dir, "alpha")]);
    const suggested = await read();
    expect(suggested).toEqual({ ...original, defaultSwarmAccess: "full" });
    expect(await c.call("harnesses.list", { workspaceId: other.id })).toEqual({ profiles: [] });
    const offer = original.profiles[0]?.offer;
    if (!offer) throw new Error("The supervised account must remain available.");
    await expect(c.call("harnesses.create", { workspaceId: work.id, offer, access: "full" })).rejects.toMatchObject({
      failure: { error: { code: "conflict" } },
    });
    expect((await c.call("threads.list", {})).threads).toEqual([]);
    set([t.dir]);
    expect(await read()).toEqual(original);
    set([]);
    expect(await read()).toEqual(original);
    set(["alpha"]);
    await expect(read()).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-730
test("the catalog names the offer a new chat starts on, only when the owner set an order", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const [work] = (await c.call("workspaces.list", {})).workspaces;
    if (!work) throw new Error("Missing test workspace");
    const read = () => c.call("harnesses.list", { workspaceId: work.id });
    expect(await read()).not.toHaveProperty("defaultOffer");
    writeFileSync(
      join(t.dir, "harnesses.json"),
      JSON.stringify({ version: 1, node: "local", profiles: [f.claude, f.codex], prefer: ["Home"] }),
    );
    const { profiles, defaultOffer } = await read();
    expect(profiles.map((p) => p.identity.id)).toEqual(["Home", "Work"]);
    expect(defaultOffer).toBe(profiles[0]?.offer as string);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-639, DMN-1735, DMN-1776, PRT-656, DMN-1796
test.each([
  ["claude", "resumed"],
  ["codex", "reply follow"],
  ["antigravity", "resume reply"],
] as const)(
  "%s starts and resumes a thread without a Pi worker, including cold reads",
  async (kind, answer) => {
    const f = configured();
    if (kind === "antigravity") f.write([f.claude, f.antigravity]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const [first, second] = (await c.call("workspaces.list", {})).workspaces;
      if (!first || !second) throw new Error("Missing test workspaces");
      const workspaceId = first.id;
      expect((await c.call("harnesses.list", { workspaceId: second.id })).profiles).toEqual([]);
      const { profiles } = await c.call("harnesses.list", { workspaceId });
      expect(profiles).toHaveLength(2);
      expect(JSON.stringify(profiles)).not.toContain(t.dir);
      const profile = profiles.find((p) => p.identity.kind === kind);
      if (!profile) throw new Error("Missing approved profile");
      const saved = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "native-agent",
      });
      expect(saved.harness).toEqual(profile.identity);
      expect(saved.agentMethods).toEqual([
        "thread.models",
        "thread.set_model",
        "thread.thinking_levels",
        "thread.set_thinking",
        "thread.queue.remove",
        "thread.queue.promote",
        ...(kind === "codex" || kind === "claude" ? ["thread.steer"] : []),
      ]);
      const threadId = saved.id;
      c.subscribe(threadTopic(threadId));
      await until(c, "initial native reply", (m) => {
        const state = m.thread(threadId)?.state;
        return !!state?.settled && state.transcript.length >= 2;
      });
      const live = c.model.thread(threadId)?.state;
      const transcript = live?.transcript.map((t) => t.message);
      const name = { codex: "codex.spawnAgent", claude: "claude.Agent", antigravity: "antigravity.read" }[kind];
      const call = live?.tools[0]?.tool_call_id;
      expect(live?.tools).toHaveLength(1);
      expect(call).toBeTruthy();
      expect(transcript).toMatchObject([
        { role: "user" },
        { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: call, name }] },
        { role: "toolResult", toolCallId: call, toolName: name, isError: false },
        { role: "assistant", content: [{ type: "text", text: "started" }] },
      ]);
      expect(JSON.stringify(live)).not.toContain("private-");
      expect((await c.call("threads.list", {})).threads).toHaveLength(1);
      const id = live?.session?.session_id;
      expect(id).toBeTruthy();
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(threadId));
      await until(
        c,
        "native history without launch",
        (m) => m.index.threads.has(threadId) && m.thread(threadId)?.state.transcript.length === 4,
      );
      expect(c.model.thread(threadId)?.state.transcript.map((t) => t.message)).toEqual(transcript);
      expect(c.model.index.threads.get(threadId)?.harness).toEqual(profile.identity);
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(id);
      await expect(c.call("thread.tree", { threadId })).rejects.toThrow(/does not offer/);
      await expect(c.call("thread.queue.promote", { threadId, message: "stale" })).rejects.toMatchObject({
        failure: { error: { code: "conflict" } },
      });
      expect(c.model.index.threads.get(threadId)?.process.state).toBe("stopped");
      await expect(c.call("threads.fork", { threadId })).rejects.toThrow(/native/);
      await expect(c.call("threads.update", { threadId, approvalMode: "write" })).rejects.toThrow(/profile/);
      await c.call("thread.prompt", { threadId, text: "follow" });
      await until(
        c,
        "native follow-up",
        (m) =>
          m.thread(threadId)?.state.transcript.length === (kind === "codex" ? 8 : 6) &&
          m.thread(threadId)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(threadId)?.state.transcript.at(-1))).toContain(answer);
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(id);
      f.write([]);
      await expect(c.call("thread.prompt", { threadId, text: "revoked" })).rejects.toThrow(/original/);
      expect(c.model.thread(threadId)?.state.transcript.length).toBe(kind === "codex" ? 8 : 6);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: PRT-635, PRT-658, DMN-1824, DMN-1734
test("a new prompt blocked by an earlier lost turn stays unsent, even after the daemon reopens the journal", async () => {
  const f = configured();
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const [work] = (await c.call("workspaces.list", {})).workspaces;
    if (!work) throw new Error("Missing test workspace for native recovery.");
    const workspaceId = work.id;
    const profile = (await c.call("harnesses.list", { workspaceId })).profiles.find((p) => p.identity.kind === "codex");
    if (!profile) throw new Error("Missing test Codex profile for native recovery.");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "lost",
    });
    c.subscribe(threadTopic(threadId));
    await until(c, "original terminal error", (m) => {
      const state = m.thread(threadId)?.state;
      const tail = state?.transcript.at(-1)?.message;
      return state?.settled === true && tail?.role === "assistant" && tail.stopReason === "error";
    });
    const original = c.model.thread(threadId)?.state.transcript;
    if (!original?.length) throw new Error("Missing the initial lost turn in the client history.");
    const blocked = async () => {
      const error: unknown = await c
        .call("thread.prompt", { threadId, text: "do not replay" })
        .catch((error: unknown) => error);
      if (!(error instanceof CallError) || error.failure.kind !== "daemon")
        throw new Error("Expected the daemon to refuse this draft.");
      expect(effectUnknown(error.failure)).toBe(false);
      expect(error.failure.error.details).toMatchObject({ previousEffect: "unknown" });
      expect(error.message).toMatch(/previous.*uncertain.*[Cc]heck/);
      const state = await c.call("thread.state", { threadId });
      expect(state).toMatchObject({ transcript: original.map(({ message }) => ({ message })) });
      expect(JSON.stringify(state)).not.toContain("do not replay");
    };
    await blocked();
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    await blocked();
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20_000);

// spec: AGT-345, DMN-1914
test("a native prompt ending before its receipt stays ended", async () => {
  const f = configured();
  f.write([f.codex]);
  const installed = Promise.withResolvers<KernelContext>();
  const t = await f.launch(false, { features: [{ install: (k) => installed.resolve(k) }] });
  const user = client(t.daemon);
  try {
    const workspaceId = (await user.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("The early native turn needs a workspace.");
    const offer = (await user.call("harnesses.list", { workspaceId })).profiles[0]?.offer;
    if (!offer) throw new Error("The early native turn needs the scripted account.");
    const { id } = await user.call("harnesses.create", { workspaceId, offer, access: "full" });
    expect(await earlyEnd(await installed.promise, user, id, "done")).toEqual({
      status: "done",
      inFlight: false,
      answer: "done",
    });
  } finally {
    user.close();
    await t.stop();
    removeDir(t);
  }
}, 20_000);

// spec: DMN-1817, DMN-1733, DMN-1734
test.each(["claude", "codex", "antigravity"] as const)(
  "%s keeps its original session and history when the owner adds OMFP tools, revokes them or rolls back",
  async (kind) => {
    const f = configured();
    const pure = f[kind];
    f.write([pure]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const profile = (await c.call("harnesses.list", { workspaceId })).profiles[0];
      if (!profile) throw new Error("Missing pure profile");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "native-agent",
      });
      const state = () => c.model.thread(id)?.state;
      const restart = async (replacement: unknown) => {
        c.close();
        await t.stop();
        f.write([replacement]);
        t = await f.launch();
        c = client(t.daemon);
        c.subscribe(threadTopic(id));
        await until(c, "restored history", () => !!state()?.transcript.length);
        return (await c.call("threads.list", {})).threads.find((r) => r.id === id)?.harness;
      };
      c.subscribe(threadTopic(id));
      await until(c, "initial native receipt", () => !!state()?.settled && state()?.transcript.length === 4);
      const original = state()?.session?.session_id;
      expect(original).toBeTruthy();
      const upgrade = { ...pure, tools: undefined, includeNativeChats: true };
      const send = (text: string) => c.call("thread.prompt", { threadId: id, text });
      expect(await restart({ ...upgrade, access: "supervised" })).toEqual(profile.identity);
      await expect(send("no access change")).rejects.toThrow(/original/);
      expect(await restart(upgrade)).toEqual({ ...profile.identity, tools: "omfp" });
      await send("tool:palette");
      await until(
        c,
        "saved palette edit",
        () => !!state()?.settled && JSON.stringify(state()?.transcript.at(-1)).includes("palette edited"),
      );
      expect(state()?.session?.session_id).toBe(original);
      expect((await c.call("palette.list", { workspaceId })).actions[0]?.id).toBe("focus");
      f.write([{ ...upgrade, includeNativeChats: false }]);
      await expect(send("revoked")).rejects.toThrow(/original/);
      expect(await restart(pure)).toEqual(profile.identity);
      expect(state()?.session?.session_id).toBe(original);
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain("palette edited");
      await send("follow");
      await until(
        c,
        "original profile resumed",
        () => !!state()?.settled && !JSON.stringify(state()?.transcript.at(-1)).includes("palette edited"),
      );
      expect(state()?.session?.session_id).toBe(original);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);

/** Hold a real native worker on the scripted provider's acceptance or completion. */
async function gatedNative(
  run: (context: {
    k: KernelContext;
    c: ReturnType<typeof client>;
    times: SettledTimes;
    threadId: string;
    finish: () => void;
    asked: Promise<void>;
    release: () => void;
  }) => Promise<void>,
) {
  const f = configured();
  const finish = Promise.withResolvers<void>();
  const asked = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gate = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname === "/end") await finish.promise;
      else {
        asked.resolve();
        await release.promise;
      }
      return new Response(null);
    },
  });
  f.write([{ ...f.codex, command: [...f.codex.command, `gate-${gate.port}`] }]);
  const installed = Promise.withResolvers<KernelContext>();
  const t = await f.launch(false, { features: [{ install: (k) => installed.resolve(k) }] });
  const k = await installed.promise;
  const times = new SettledTimes(k);
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("The queued turns need a workspace.");
    const { profiles } = await c.call("harnesses.list", { workspaceId });
    const offer = profiles[0]?.offer;
    if (!offer) throw new Error("The queued turns need the scripted account.");
    const { id: threadId } = await c.call("harnesses.create", { workspaceId, offer, access: "full" });
    await run({ k, c, times, threadId, finish: finish.resolve, asked: asked.promise, release: release.resolve });
  } finally {
    finish.resolve();
    release.resolve();
    c.close();
    await t.stop();
    await gate.stop(true);
    removeDir(t);
  }
}

// spec: AGT-345, DMN-1729, DMN-1772, DMN-1915
test.each(["remove", "abort", "promote and remove", "lose before receipt", "lose after receipt"] as const)(
  "a native draft that will never start releases its own wait (%s)",
  (mode) =>
    gatedNative(async ({ k, c, threadId, times, asked, release }) => {
      const thread = k.threads.require(threadId);
      const lost = mode === "lose before receipt" || mode === "lose after receipt";
      const opening = Promise.allSettled([c.call("thread.prompt", { threadId, text: lost ? mode : "refuse" })]);
      await within("the provider to reach the controlled boundary", asked);
      if (mode === "lose after receipt") expect((await opening)[0]?.status).toBe("fulfilled");
      const draft = { threadId, text: "same", behavior: "followUp" } as const;
      const { promptId } = await c.call("thread.prompt", draft);
      const wait = threadWait(k, times, new WaitCancels(), "observer", { threadId, promptId, timeoutSeconds: 2 });
      expect(times.prompt(thread, promptId)).toBe("running");
      if (mode === "abort") {
        const host = await thread.start();
        const send = host.call.bind(host);
        const sent = Promise.withResolvers<void>();
        host.call = (method, params, deadline) => {
          const answer = send(method, params, deadline);
          if (method === "session.abort") sent.resolve();
          return answer;
        };
        try {
          const stop = Promise.allSettled([c.call("thread.abort", { threadId })] as const);
          await within("the abort to reach the worker port", sent.promise);
          // This barrier runs inside a socket read. Await the actual outcome before matching it so
          // bun:test does not re-enter the socket parser through a promise matcher (client/websocket.ts).
          const [edit] = await Promise.allSettled([
            c.call("thread.queue.promote", { threadId, message: "same" }),
          ] as const);
          expect(edit).toMatchObject({
            status: "rejected",
            reason: { failure: { error: { code: "conflict" } } },
          });
          release();
          expect((await stop)[0]).toMatchObject({ status: "fulfilled", value: { followUp: [{ text: "same" }] } });
        } finally {
          host.call = send;
        }
      } else if (mode === "promote and remove") {
        const other = await c.call("thread.prompt", draft);
        await c.call("thread.queue.promote", { threadId, message: "same" });
        await c.call("thread.queue.remove", { threadId, queue: "steering", message: "same" });
        expect(times.prompt(thread, other.promptId)).toBe("running");
        release();
        const answer = await threadWait(k, times, new WaitCancels(), "observer", {
          threadId,
          promptId: other.promptId,
          timeoutSeconds: 2,
        });
        expect([answer.status, answer.lastAssistantText]).toEqual(["done", "reply same"]);
      } else if (mode === "remove") {
        await c.call("thread.queue.remove", { threadId, message: "same" });
      }
      release();
      expect((await opening)[0]?.status).toBe(mode === "lose after receipt" ? "fulfilled" : "rejected");
      const answer = await wait;
      expect([answer.status, times.prompt(thread, promptId), times.inFlight(thread)]).toEqual(
        lost ? ["failed", "failed", false] : ["stopped", "stopped", false],
      );
      expect(thread.state.queue).toEqual({ steering: [], follow_up: lost ? ["same"] : [] });
    }),
  20_000,
);

// spec: AGT-345, DMN-1750, DMN-1913
test.each(["ids", "anonymous", "stop", "stop anonymous"] as const)(
  "native follow-up waits end on their own turns even after a promotion (%s)",
  (mode) =>
    gatedNative(async ({ k, c, threadId, times, finish, asked, release }) => {
      const thread = k.threads.require(threadId);
      const first = await c.call("thread.prompt", { threadId, text: "before follow-up" });
      const anonymous = mode === "anonymous" || mode === "stop anonymous";
      const stopping = mode === "stop" || mode === "stop anonymous";
      const queue = async (text: string) => {
        if (anonymous) {
          await c.call("thread.follow_up", { threadId, text });
          return undefined;
        }
        return (await c.call("thread.prompt", { threadId, text, behavior: "followUp" })).promptId;
      };
      const last = await queue("last");
      const next = await queue("await receipt");
      await c.call("thread.queue.promote", { threadId, message: "await receipt" });
      const cancels = new WaitCancels();
      const wait = (promptId?: string) =>
        threadWait(k, times, cancels, "observer", { threadId, promptId, timeoutSeconds: 5 });
      const previous = wait(first.promptId);
      const all = wait();
      const second = wait(next);
      const third = wait(last);
      finish();
      await within("the promoted turn to ask for its receipt", asked);
      // The peer's HTTP request can beat the worker's settlement on its separate port.
      // Keep the receipt gated until the daemon has observed both sides of this gap.
      expect((await previous).status).toBe("done");
      const atGap = [first.promptId, next, last].flatMap((id) => (id ? [times.prompt(thread, id)] : []));
      const busy = times.inFlight(thread);
      if (stopping) await c.call("thread.stop", { threadId });
      release();
      const replies = await Promise.all([second, third, all]);
      expect(atGap).toEqual(anonymous ? ["done"] : ["done", "running", "running"]);
      expect(busy).toBe(true);
      if (stopping) {
        expect(replies.map((reply) => reply.status)).toEqual(["stopped", "stopped", "stopped"]);
      } else {
        expect(replies.map((reply) => [reply.status, reply.lastAssistantText])).toEqual([
          ["done", anonymous ? "reply last" : "reply await receipt"],
          ["done", "reply last"],
          ["done", "reply last"],
        ]);
      }
      expect(times.inFlight(thread)).toBe(false);
    }),
  20_000,
);

// spec: DMN-1730, DMN-1731, DMN-2097, DMN-2093
test("a new Codex thread sends three full-size photos in order and survives their echo", async () => {
  const f = configured();
  f.write([f.codex]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("Missing Codex profile");
    const { connection } = c.model;
    if (connection.kind !== "connected") throw new Error("Missing upload route");
    const url = `http://127.0.0.1:${t.daemon.port}${connection.hello.fileBase}/${workspaceId}?name=my%20notes.zip`;
    const bytes = new Uint8Array(17 * 1024 * 1024).fill(42);
    const response = await fetch(url, { method: "PUT", body: bytes });
    expect(response.status).toBe(201);
    const { path } = (await response.json()) as { path: string };
    const images = ["A", "B", "C"].map((byte) => ({
      type: "image",
      mimeType: "image/jpeg",
      data: byte.repeat(4.5 * 1024 * 1024),
    }));
    const { id } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: `photos?\n\nAttached file: "${path}"`,
      images,
    });
    c.subscribe(threadTopic(id));
    await until(c, "photo reply", (m) => {
      const state = m.thread(id)?.state;
      return !!state?.settled && state.transcript.length === 2;
    });
    const expected = images.map(({ data }) => ({ type: "image", url: `data:image/jpeg;base64,${data}` }));
    expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(
      `photos=${Bun.hash(JSON.stringify(expected))} file=${Bun.hash(bytes)}`,
    );
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 15000);

// spec: DMN-1068, DMN-1251, DMN-1772, PRT-649
test.each(["claude", "codex", "antigravity"] as const)(
  "a %s turn keeps queued images with the first matching draft across promotion and removal",
  async (kind) => {
    const f = configured();
    if (kind === "antigravity") f.write([f.claude, f.antigravity]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
      if (!workspaceId) throw new Error("Missing test workspace");
      const profile = (await c.call("harnesses.list", { workspaceId })).profiles.find((p) => p.identity.kind === kind);
      if (!profile) throw new Error("Missing native profile");
      const { id: threadId } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: kind === "codex" || kind === "antigravity" ? "hang" : "wait",
      });
      c.subscribe(threadTopic(threadId));
      await until(c, "a running native turn", (m) => m.thread(threadId)?.state.settled === false);
      const image = { type: "image", mimeType: "image/png", data: "AAA=" } as const;
      const duplicate = { threadId, text: "same" };
      await c.call("thread.follow_up", { ...duplicate, images: [image] });
      await c.call("thread.follow_up", duplicate);
      const steering = kind === "codex" || kind === "claude";
      const issued = { threadId, text: "early" };
      if (!steering)
        await expect(c.call("thread.steer", { ...issued, onlyWhileRunning: true })).rejects.toMatchObject({
          failure: { error: { code: "unsupported" } },
        });
      await c.call("thread.prompt", { ...issued, behavior: "steer" });
      const state = await c.call("thread.state", { threadId });
      expect(JSON.stringify(state)).toContain("early");
      if (steering) expect(state).toMatchObject({ queue: { steering: [] }, settled: false });
      else expect(state).toMatchObject({ queue: { steering: ["early"] }, settled: false });
      await c.call("thread.follow_up", { threadId, text: "last" });
      expect(await c.call("thread.queue.promote", { threadId, message: "same" })).toEqual({ promoted: true });
      expect(await c.call("thread.queue.remove", { threadId, message: "same" })).toEqual({ removed: true });
      await expect(c.call("thread.queue.remove", { threadId, message: "same" })).rejects.toMatchObject({
        failure: { kind: "daemon", error: { code: "not_found" } },
      });
      await until(c, "the edited queue", (m) => {
        const queue = m.thread(threadId)?.state.queue;
        return queue?.steering.join(",") === (steering ? "same" : "early,same") && queue.follow_up.join(",") === "last";
      });
      expect(await c.call("thread.abort", { threadId })).toEqual({
        steering: [...(steering ? [] : [{ text: "early" }]), { text: "same", images: [image] }],
        followUp: [{ text: "last" }],
      });
      expect(await c.call("thread.abort", { threadId })).toEqual({ steering: [], followUp: [] });
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-2114
test("queued native drafts with images survive daemon restart, stay editable while stopped, and land on resume", async () => {
  const f = configured();
  f.write([f.claude, f.antigravity]);
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const profile = (await c.call("harnesses.list", { workspaceId })).profiles.find(
      (p) => p.identity.kind === "antigravity",
    );
    if (!profile) throw new Error("Missing Antigravity profile");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "hang",
    });
    c.subscribe(threadTopic(threadId));
    await until(c, "running antigravity turn", (m) => m.thread(threadId)?.state.settled === false);
    const image = { type: "image", mimeType: "image/png", data: "YWJj" } as const;
    await c.call("thread.prompt", { threadId, text: "drop-me", behavior: "steer", images: [image] });
    await c.call("thread.follow_up", { threadId, text: "follow" });
    await until(c, "queued drafts published", (m) => {
      const q = m.thread(threadId)?.state.queue;
      return q?.steering.join(",") === "drop-me" && q.follow_up.join(",") === "follow";
    });

    // Restart the daemon cleanly while the turn is running and drafts are queued.
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    c.subscribe(INDEX_TOPIC);
    c.subscribe(threadTopic(threadId));
    await until(c, "persisted queue restored on cold read", (m) => {
      const q = m.thread(threadId)?.state.queue;
      return q?.steering.join(",") === "drop-me" && q.follow_up.join(",") === "follow";
    });
    expect(c.model.index.threads.get(threadId)?.interruptedAt).toBeDefined();

    // Remove the steering draft while stopped (returns its image) and promote the follow-up.
    expect(await c.call("thread.queue.remove", { threadId, message: "drop-me", queue: "steering" })).toEqual({
      removed: true,
      images: [image],
    });
    expect(await c.call("thread.queue.promote", { threadId, message: "follow" })).toEqual({ promoted: true });
    await until(c, "edited persisted queue", (m) => {
      const q = m.thread(threadId)?.state.queue;
      return q?.steering.join(",") === "follow" && q.follow_up.length === 0;
    });

    // Resuming delivers both the resume notice and the surviving queued draft.
    await c.call("thread.resume", { threadId });
    await until(c, "surviving draft delivered after resume", (m) => {
      const state = m.thread(threadId)?.state;
      if (!state?.settled) return false;
      const texts = state.transcript.map((entry) => JSON.stringify(entry.message));
      return (
        texts.some((line) => line.includes("interrupted by a daemon restart")) &&
        texts.some((line) => line.includes("resume reply")) &&
        state.queue.steering.length === 0 &&
        state.queue.follow_up.length === 0
      );
    });
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: DMN-2114
test("aborting a stopped thread with persisted drafts returns them with images and clears disk state", async () => {
  const f = configured();
  f.write([f.claude, f.antigravity]);
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id;
    if (!workspaceId) throw new Error("Missing test workspace");
    const profile = (await c.call("harnesses.list", { workspaceId })).profiles.find(
      (p) => p.identity.kind === "antigravity",
    );
    if (!profile) throw new Error("Missing Antigravity profile");
    const { id: threadId } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "full",
      prompt: "hang",
    });
    c.subscribe(threadTopic(threadId));
    await until(c, "running antigravity turn", (m) => m.thread(threadId)?.state.settled === false);
    const image = { type: "image", mimeType: "image/png", data: "YWJj" } as const;
    await c.call("thread.prompt", { threadId, text: "saved-steer", behavior: "steer", images: [image] });
    await c.call("thread.follow_up", { threadId, text: "saved-follow" });
    await until(c, "queued drafts published", (m) => {
      const q = m.thread(threadId)?.state.queue;
      return q?.steering.join(",") === "saved-steer" && q.follow_up.join(",") === "saved-follow";
    });
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    c.subscribe(threadTopic(threadId));
    await until(c, "persisted queue visible", (m) => m.thread(threadId)?.state.queue.steering[0] === "saved-steer");
    expect(await c.call("thread.abort", { threadId })).toEqual({
      steering: [{ text: "saved-steer", images: [image] }],
      followUp: [{ text: "saved-follow" }],
    });
    await until(c, "queue cleared after abort", (m) => {
      const q = m.thread(threadId)?.state.queue;
      return q?.steering.length === 0 && q.follow_up.length === 0;
    });
    // Another restart must not resurrect aborted drafts.
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    const state = await c.call("thread.state", { threadId });
    expect(state).toMatchObject({ queue: { steering: [], follow_up: [] } });
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: PRT-639, DMN-1735
test("a raw client cannot invent an offer, widen access or reuse an offer for a replacement profile", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  const socket = await RawSocket.ready(t.daemon);
  try {
    const [first] = (await c.call("workspaces.list", {})).workspaces;
    if (!first) throw new Error("Missing workspace");
    const workspaceId = first.id;
    const [choice] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!choice) throw new Error("Missing approved account");
    const request = { workspaceId, offer: choice.offer, access: "full" };
    for (const invalid of [
      { ...request, offer: "fake" },
      { ...request, access: "supervised" },
      { ...request, access: undefined },
      { ...request, prompt: [] },
      { ...request, images: "invalid" },
      { ...request, command: ["/tmp/other"] },
    ])
      expect(await socket.request("harnesses.create", invalid)).toMatchObject({ ok: false });
    f.write([{ ...f.claude, account: "replacement" }]);
    expect(await socket.request("harnesses.create", request)).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect((await c.call("threads.list", {})).threads).toEqual([]);
  } finally {
    socket.close();
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: DMN-1794
test.each(["claude", "codex"] as const)(
  "%s checks the current profile and sign-in before answering a pending approval",
  async (kind) => {
    for (const change of ["revoke", "switch", "refuse", "confirm"] as const) {
      const f = configured();
      const profile =
        kind === "claude"
          ? { ...f.claude, model: change === "switch" ? "switch-on-approval" : "normal" }
          : { ...f.codex, command: change === "switch" ? [...f.codex.command, "switch-on-approval"] : f.codex.command };
      f.write([{ ...profile, access: "supervised" }]);
      const t = await f.launch();
      const c = client(t.daemon);
      try {
        const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
        const [seat] = (await c.call("harnesses.list", { workspaceId })).profiles;
        if (!seat) throw new Error("The approval test needs a supervised profile. None was offered.");
        const { id } = await c.call("harnesses.create", {
          workspaceId,
          offer: seat.offer,
          access: "supervised",
          prompt: kind === "codex" ? "approve" : "permission",
        });
        c.subscribe(threadTopic(id));
        await until(c, "a native permission question", (m) => m.thread(id)?.state.interactions.length === 1);
        const interactionId = c.model.thread(id)?.state.interactions[0]?.id ?? "";
        if (change === "revoke" || change === "refuse") f.write([]);
        const answer = () =>
          c.call("interaction.respond", { threadId: id, interactionId, response: { confirmed: change !== "refuse" } });
        if (change === "revoke" || change === "switch") {
          await expect(answer()).rejects.toMatchObject({
            failure: {
              error: {
                code: change === "revoke" ? "conflict" : "unauthorized",
                message: expect.stringContaining("approval"),
              },
            },
          });
        } else await answer();
        await until(c, "the native tool's decision", (m) => m.thread(id)?.state.settled === true);
        expect(c.model.thread(id)?.state.interactions).toEqual([]);
        const expected =
          kind === "claude" ? (change === "confirm" ? "allow" : "deny") : change === "confirm" ? "accept" : "decline";
        expect(c.model.thread(id)?.state.transcript.at(-1), change).toMatchObject({
          message: { role: "assistant", content: [{ type: "text", text: expected }] },
        });
        await expect(answer()).rejects.toMatchObject({ failure: { error: { code: "already_resolved" } } });
      } finally {
        c.close();
        await t.stop();
        removeDir(t);
      }
    }
  },
  40000,
);

// spec: DMN-1738, DMN-1814
test.each(["codex", "claude", "antigravity"] as const)(
  "a live %s turn installs a board, calls a new tool and follows up without losing its session",
  async (kind) => {
    const f = configured();
    f.write([{ ...f[kind], tools: "omfp" }]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("No programmable profile");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "tool:edit",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "a settled install",
        (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
      );
      const state = () => c.model.thread(id)?.state;
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain(`fresh for ${id}`);
      const sessionId = state()?.session?.session_id;
      expect(await c.call("workspace.call", { workspaceId, method: "board" })).toBe("ready");
      await c.call("thread.prompt", { threadId: id, text: "tool:review" });
      await until(
        c,
        "a settled review",
        (m) => m.thread(id)?.state.transcript.length === 4 && m.thread(id)?.state.settled === true,
      );
      expect(state()?.session?.session_id).toBe(sessionId);
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain(`tested for ${id}`);
      await c.call("thread.prompt", {
        threadId: id,
        text: 'tool:ctx.methods.define("board",()=> "partial"); throw new Error("not ready");',
      });
      await until(
        c,
        "a rejected replacement",
        (m) => m.thread(id)?.state.transcript.length === 6 && m.thread(id)?.state.settled === true,
      );
      expect(JSON.stringify(state()?.transcript.at(-1))).toContain("declined");
      expect(await c.call("workspace.call", { workspaceId, method: "board" })).toBe("ready");
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: AGT-550, DMN-1738
test.each(["codex", "claude", "antigravity"] as const)(
  "%s uses the active MCP tool catalog to change only its own palette",
  async (kind) => {
    const f = configured();
    f.write([{ ...f[kind], tools: "omfp" }]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing OMFP profile for the palette test");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "tool:palette",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "a settled palette edit",
        (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("palette edited");
      expect((await c.call("palette.list", { workspaceId })).actions).toEqual([
        { id: "focus", title: "Focus view", command: "view.focus", shortcuts: [{ mode: "normal", keys: "Space z f" }] },
      ]);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-1738
test("a supervised install asks before applying and cannot spend an approval after revocation", async () => {
  const f = configured();
  f.write([{ ...f.claude, access: "supervised", tools: "omfp" }]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("No supervised profile");
    const { id } = await c.call("harnesses.create", {
      workspaceId,
      offer: profile.offer,
      access: "supervised",
      prompt: "tool:edit",
    });
    c.subscribe(threadTopic(id));
    await until(c, "a question", (m) => m.thread(id)?.state.interactions.length === 1);
    const interactionId = c.model.thread(id)?.state.interactions[0]?.id ?? "";
    f.write([]);
    await c.call("interaction.respond", { threadId: id, interactionId, response: { confirmed: true } });
    await until(c, "the denied tool", (m) => m.thread(id)?.state.settled === true);
    expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("declined");
    await expect(c.call("workspace.call", { workspaceId, method: "board" })).rejects.toThrow();
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: DMN-1781, DMN-1782, DMN-211, PRT-753
test("a refused first native prompt returns the refusal and cleanup evidence and leaves no thread", async () => {
  const f = configured();
  f.write([{ ...f.claude, model: "paired" }]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const offer = (await c.call("harnesses.list", { workspaceId })).profiles[0]?.offer ?? "";
    const starts: string[] = [];
    c.subscribe(INDEX_TOPIC);
    await until(c, "the live index", (m) => m.topic(INDEX_TOPIC)?.sync.kind === "live");
    const failure: unknown = await c
      .call("harnesses.create", { workspaceId, offer, access: "full", prompt: "never accepted" }, (id) => {
        if (!c.model.index.threads.has(id)) starts.push(id);
      })
      .catch((e: unknown) => e);
    expect(starts).toEqual([expect.any(String)]);
    expect(c.model.index.threads.size).toBe(0);
    expect(failure).toMatchObject({
      failure: {
        kind: "daemon",
        error: {
          code: "thread_failed",
          message: expect.stringContaining("No prompt was sent"),
          details: { refusal: "unsupported", cleanup: [{ resource: "Claude", code: "unavailable" }] },
        },
      },
    });
    expect(JSON.stringify(failure)).not.toContain("private");
    expect((await c.call("threads.list", {})).threads).toEqual([]);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});

// spec: PRT-648, DMN-1769
test("a linked handoff starts a fresh session with chosen text only, and the original stays on its account", async () => {
  const f = configured();
  let t = await f.launch(true);
  let c = client(t.daemon);
  try {
    const [work, other] = (await c.call("workspaces.list", {})).workspaces;
    if (!work || !other) throw new Error("Missing test workspaces");
    const workspaceId = work.id;
    const profiles = (await c.call("harnesses.list", { workspaceId })).profiles;
    const from = profiles.find((p) => p.identity.kind === "claude");
    const to = profiles.find((p) => p.identity.kind === "codex");
    if (!from || !to) throw new Error("Missing user-selected profiles");
    const original = await c.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "private source text",
    });
    c.subscribe(threadTopic(original.id));
    await until(
      c,
      "initial turn",
      (m) => m.thread(original.id)?.state.transcript.length === 2 && m.thread(original.id)?.state.settled === true,
    );
    const request = {
      sourceThreadId: original.id,
      workspaceId,
      offer: to.offer,
      access: "full",
      prompt: "just this excerpt",
    } as const;
    const raw = await RawSocket.ready(t.daemon);
    try {
      for (const fields of [
        { workspaceId: other.id },
        { access: "supervised" },
        { access: undefined },
        { prompt: " " },
        { images: [] },
        { copyHistory: true },
        { sessionId: "made-up" },
      ]) {
        expect(await raw.request("harnesses.handoff", { ...request, ...fields })).toMatchObject({ ok: false });
      }
    } finally {
      raw.close();
    }
    expect((await c.call("threads.list", {})).threads).toHaveLength(1);
    const fresh = await c.call("harnesses.handoff", request);
    expect(fresh.id).not.toBe(original.id);
    expect(fresh.provenance.createdBy).toEqual({ kind: "user", handoffFrom: original.id });
    expect(fresh.harness).toEqual(to.identity);
    expect(fresh.title).toBe(request.prompt);
    expect(fresh.forkedFrom).toBeUndefined();
    expect(fresh.parentThreadId).toBeUndefined();
    c.subscribe(threadTopic(fresh.id));
    await until(
      c,
      "new native turn",
      (m) => m.thread(fresh.id)?.state.transcript.length === 4 && m.thread(fresh.id)?.state.settled === true,
    );
    const transcript = JSON.stringify(c.model.thread(fresh.id)?.state.transcript);
    expect(transcript).toContain(request.prompt);
    expect(transcript).not.toContain("private source text");
    expect(transcript).not.toContain(original.id);
    expect(JSON.stringify(c.model.thread(original.id)?.state.transcript)).not.toContain(request.prompt);
    const back = await c.call("harnesses.handoff", {
      ...request,
      sourceThreadId: fresh.id,
      offer: "pi",
      access: "supervised",
      prompt: "Continue in Pi",
    });
    expect(back.harness).toBeUndefined();
    expect(back.approvalMode).toBe("always-ask");
    expect(back.provenance.createdBy).toEqual({ kind: "user", handoffFrom: fresh.id });
    c.close();
    await t.stop();
    t = await f.launch(true);
    c = client(t.daemon);
    const restored = (await c.call("threads.list", {})).threads;
    expect(restored.find((thread) => thread.id === fresh.id)?.provenance.createdBy).toEqual(fresh.provenance.createdBy);
    expect(restored.find((thread) => thread.id === original.id)?.harness).toEqual(from.identity);
    await expect(c.call("harnesses.handoff", request)).rejects.toThrow(/account|profile/i);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: PRT-691, DMN-1921
test("a handoff with its chat gives the new agent every message and a private record deleted with the thread", async () => {
  const f = configured();
  const t = await f.launch(true);
  const c = client(t.daemon);
  try {
    const [work] = (await c.call("workspaces.list", {})).workspaces;
    if (!work) throw new Error("Missing test workspace");
    const workspaceId = work.id;
    const profiles = (await c.call("harnesses.list", { workspaceId })).profiles;
    const from = profiles.find((p) => p.identity.kind === "claude");
    const to = profiles.find((p) => p.identity.kind === "codex");
    if (!from || !to) throw new Error("Missing user-selected profiles");
    const original = await c.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "the first question",
    });
    c.subscribe(threadTopic(original.id));
    await until(
      c,
      "initial turn",
      (m) => m.thread(original.id)?.state.transcript.length === 2 && m.thread(original.id)?.state.settled === true,
    );
    const request = {
      sourceThreadId: original.id,
      workspaceId,
      offer: to.offer,
      access: "full",
      prompt: "carry on",
    } as const;
    const raw = await RawSocket.ready(t.daemon);
    try {
      expect(await raw.request("harnesses.handoff", { ...request, context: "everything" })).toMatchObject({
        ok: false,
      });
    } finally {
      raw.close();
    }
    const fresh = await c.call("harnesses.handoff", { ...request, context: "chat" });
    expect(fresh.title).toBe("carry on");
    c.subscribe(threadTopic(fresh.id));
    await until(c, "new turn", (m) => m.thread(fresh.id)?.state.settled === true);
    const said = JSON.stringify(c.model.thread(fresh.id)?.state.transcript[0]?.message);
    expect(said).toContain("carry on");
    expect(said).toContain("the first question");
    const record = /\/[^\s"\\]+handoff\.md/.exec(said)?.[0] ?? "";
    expect(record).toContain(fresh.id);
    expect(readFileSync(record, "utf8")).toContain("## User\n\nthe first question");
    expect(statSync(record).mode & 0o777).toBe(0o600);
    await c.call("threads.delete", { threadId: fresh.id });
    expect(existsSync(record)).toBe(false);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 30000);

// spec: DMN-1766
test.each(["claude", "codex"] as const)(
  "%s checks a shared email's exact organization again before sending",
  async (kind) => {
    const f = configured();
    f.write([
      {
        ...f[kind],
        organization: "Studio",
        model: "moved",
        ...(kind === "codex" && { command: [...f.codex.command, "moved"] }),
      },
    ]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const { profiles } = await c.call("harnesses.list", { workspaceId });
      expect(JSON.stringify(profiles)).not.toContain("Studio");
      const [profile] = profiles;
      if (!profile) throw new Error("Missing organizational profile");
      const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
      c.subscribe(threadTopic(id));
      await expect(c.call("thread.prompt", { threadId: id, text: "keep this local" })).rejects.toThrow(/sign-in/);
      await until(
        c,
        "a running agent that refused a changed account",
        (m) => m.thread(id)?.state.process.state === "running",
      );
      expect(c.model.thread(id)?.state.transcript).toEqual([]);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-1815
test.each(["claude", "codex"] as const)(
  "a helper can list OMFP tools while %s reports them disabled",
  async (kind) => {
    const f = configured();
    f.write([
      {
        ...f[kind],
        tools: "omfp",
        model: "disabled",
        ...(kind === "codex" && { command: [...f.codex.command, "disabled"] }),
      },
    ]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing test profile");
      const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
      c.subscribe(threadTopic(id));
      await expect(c.call("thread.prompt", { threadId: id, text: "tool:edit" })).rejects.toThrow(/OMFP tools/);
      expect(c.model.thread(id)?.state.transcript.length).toBe(0);
      await expect(c.call("workspace.call", { workspaceId, method: "board" })).rejects.toThrow();
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-1738
test("Full YOLO keeps a denied or protected OMFP call from waiting for a window", async () => {
  const f = configured();
  f.hooks();
  f.write([{ ...f.claude, tools: "omfp" }]);
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
    const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
    if (!profile) throw new Error("Missing OMFP profile");
    const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
    c.subscribe(threadTopic(id));
    for (const [index, name] of ["protected", "review"].entries()) {
      await c.call("thread.prompt", { threadId: id, text: `tool:ctx.methods.define("${name}",()=>true)` });
      await until(
        c,
        "a settled denial",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 2 * (index + 1),
      );
      expect(c.model.thread(id)?.state.interactions).toEqual([]);
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("declined");
      await expect(c.call("workspace.call", { workspaceId, method: name })).rejects.toThrow();
    }
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);

// spec: AGT-552, DMN-1738
test.each(["codex", "claude", "antigravity"] as const)(
  "%s uses the active MCP tool catalog to change only its own workspace overlay",
  async (kind) => {
    const f = configured();
    f.write([{ ...f[kind], tools: "omfp" }]);
    const t = await f.launch();
    const c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing OMFP profile for the palette test");
      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        prompt: "tool:overlay",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "a settled overlay edit",
        (m) => m.thread(id)?.state.transcript.length === 2 && m.thread(id)?.state.settled === true,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain("panel saved");
      const info = await c.call("overlay.inspect", { workspaceId });
      expect(info.history).toHaveLength(2);
      expect(info.selected).toMatchObject({ actor: { kind: "agent", threadId: id }, summary: "Track the queue" });
      expect(info.document.panels).toEqual([{ id: "queue", title: "Queue", rows: [{ label: "Ready", value: "3" }] }]);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-2032
test.each([
  ["claude", "xhigh", "max", ["low", "medium", "high", "xhigh", "max"]],
  ["codex", "high", "xhigh", ["low", "medium", "high", "xhigh", "max"]],
  ["antigravity", "low", "xhigh", ["low", "medium", "high", "xhigh"]],
] as const)(
  "%s creates with thinkingLevel, switches live via thread.set_thinking, and preserves the level across restarts without cold starts",
  async (kind, initialLevel, nextLevel, expectedLevels) => {
    const f = configured();
    f.write([f[kind]]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
      const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("Missing profile");
      await expect(
        c.call("harnesses.create", {
          workspaceId,
          offer: profile.offer,
          access: "full",
          thinkingLevel: "invalid level!",
        }),
      ).rejects.toMatchObject({ failure: { error: { code: "bad_request" } } });

      const { id } = await c.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "full",
        thinkingLevel: initialLevel,
        prompt: "effort?",
      });
      c.subscribe(threadTopic(id));
      await until(
        c,
        "initial effort reply",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 2,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`effort=${initialLevel}`);
      expect(await c.call("thread.thinking_levels", { threadId: id })).toEqual({ levels: [...expectedLevels] });
      expect((await c.call("thread.state", { threadId: id })) as Record<string, unknown>).toMatchObject({
        thinkingLevel: initialLevel,
      });

      await c.call("thread.set_thinking", { threadId: id, level: nextLevel });
      expect((await c.call("thread.state", { threadId: id })) as Record<string, unknown>).toMatchObject({
        thinkingLevel: nextLevel,
      });
      await c.call("thread.prompt", { threadId: id, text: "effort?" });
      await until(
        c,
        "switched effort reply",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 4,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`effort=${nextLevel}`);

      // Restart daemon: thread.state reports the persisted level without starting the native worker,
      // and the next prompt resumes with the persisted level.
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(id));
      await until(c, "thread listed after restart", (m) => m.index.threads.has(id));
      expect((await c.call("thread.state", { threadId: id })) as Record<string, unknown>).toMatchObject({
        thinkingLevel: nextLevel,
      });
      expect(c.model.index.threads.get(id)?.process.state).toBe("stopped");

      await c.call("thread.prompt", { threadId: id, text: "effort?" });
      await until(
        c,
        "restored effort reply",
        (m) => m.thread(id)?.state.settled === true && m.thread(id)?.state.transcript.length === 6,
      );
      expect(JSON.stringify(c.model.thread(id)?.state.transcript.at(-1))).toContain(`effort=${nextLevel}`);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);

// spec: DMN-2111
test("archived profiles disappear from new threads, handoffs and swarms while old threads keep resuming", async () => {
  const f = configured();
  f.write([f.claude, f.codex]);
  let t = await f.launch();
  let c = client(t.daemon);
  try {
    const [workspace] = (await c.call("workspaces.list", {})).workspaces;
    if (!workspace) throw new Error("Missing workspace");
    const workspaceId = workspace.id;
    const before = await c.call("harnesses.list", { workspaceId });
    const claude = before.profiles.find((p) => p.identity.kind === "claude");
    const codex = before.profiles.find((p) => p.identity.kind === "codex");
    if (!claude || !codex) throw new Error("Missing baseline profiles");

    const saved = await c.call("harnesses.create", {
      workspaceId,
      offer: claude.offer,
      access: "full",
      prompt: "native-agent",
    });
    c.subscribe(threadTopic(saved.id));
    await until(c, "initial reply", (m) => {
      const state = m.thread(saved.id)?.state;
      return !!state?.settled && state.transcript.length >= 2;
    });

    // Archive Claude directly; only Codex remains selectable.
    f.write([{ ...f.claude, archived: true }, f.codex]);
    const after = await c.call("harnesses.list", { workspaceId });
    expect(after.profiles.map((p) => p.identity.id)).toEqual([codex.identity.id]);

    // Stale offer for archived Claude cannot create a new thread, handoff, or swarm.
    await expect(
      c.call("harnesses.create", { workspaceId, offer: claude.offer, access: "full", prompt: "blocked" }),
    ).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
    await expect(
      c.call("harnesses.handoff", {
        sourceThreadId: saved.id,
        workspaceId,
        offer: claude.offer,
        access: "full",
        prompt: "blocked handoff",
      }),
    ).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
    await expect(
      c.call("swarms.start", {
        version: 1,
        requestId: "archived-profile-swarm",
        workspaceId,
        access: "full",
        slots: 1,
        depth: 1,
        retries: 0,
        pool: [{ name: "lead", offer: claude.offer }],
        tasks: [{ id: "lead", on: "lead", goal: "blocked swarm" }],
      }),
    ).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });

    // Existing saved thread on archived Claude still accepts follow-up prompts, including after restart.
    c.close();
    await t.stop();
    t = await f.launch();
    c = client(t.daemon);
    c.subscribe(threadTopic(saved.id));
    await until(c, "restored history", (m) => (m.thread(saved.id)?.state.transcript.length ?? 0) >= 4);
    await c.call("thread.prompt", { threadId: saved.id, text: "follow" });
    await until(
      c,
      "archived thread follow-up",
      (m) => (m.thread(saved.id)?.state.transcript.length ?? 0) >= 6 && m.thread(saved.id)?.state.settled === true,
    );
    expect(JSON.stringify(c.model.thread(saved.id)?.state.transcript.at(-1))).toContain("resumed");

    // Top-level archivedAccounts hides all profiles under each listed account.
    writeFileSync(
      join(t.dir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        node: "local",
        profiles: [f.claude, f.codex],
        archivedAccounts: [f.claude.account],
      }),
    );
    expect((await c.call("harnesses.list", { workspaceId })).profiles.map((p) => p.identity.id)).toEqual([
      codex.identity.id,
    ]);
    writeFileSync(
      join(t.dir, "harnesses.json"),
      JSON.stringify({
        version: 1,
        node: "local",
        profiles: [f.claude, f.codex],
        archivedAccounts: [f.claude.account, f.codex.account],
      }),
    );
    expect((await c.call("harnesses.list", { workspaceId })).profiles).toEqual([]);
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 25000);

// spec: DMN-2125, DMN-2126, AGT-557, AGT-558
test.each(["claude", "codex", "antigravity"] as const)(
  "%s renames and moves its own thread mid-turn, then resumes the same session in the other folder",
  async (kind) => {
    const f = configured();
    const [alpha, beta] = [join(f.paths.dir, "alpha"), join(f.paths.dir, "beta")];
    const profile = { ...f[kind], tools: "omfp" };
    f.write([{ ...profile, workspaces: [alpha, beta] }]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const [from, to] = (await c.call("workspaces.list", {})).workspaces;
      if (!from || !to) throw new Error("The move needs two workspaces.");
      const offer = (await c.call("harnesses.list", { workspaceId: from.id })).profiles[0]?.offer ?? "";
      const create = (workspaceId: string, offered: string, prompt: string) =>
        c.call("harnesses.create", { workspaceId, offer: offered, access: "full", prompt });
      const calls = [
        ["thread_rename", { title: "  Better name " }],
        ["thread_rename", { title: "  " }],
        ["thread_move", { workspace: "nowhere" }],
        ["thread_move", { workspace: to.name.toUpperCase() }],
        ["thread_list", {}],
      ];
      const { id: threadId } = await create(from.id, offer, `tool:organise ${JSON.stringify({ calls })}`);
      const settled = (length: number) =>
        until(c, `${length} messages`, (m) => {
          const state = m.thread(threadId)?.state;
          return !!state?.settled && state.transcript.length === length;
        });
      c.subscribe(INDEX_TOPIC);
      c.subscribe(threadTopic(threadId));
      await settled(2);
      const before = c.model.thread(threadId)?.state;
      const said = JSON.stringify(before?.transcript.at(-1));
      expect(said).toContain("Better name");
      expect(said).toContain("The title is blank");
      expect(said).toContain("There is no workspace");
      expect(said).toContain("when this turn ends");
      // The turn that asked saw the thread where it still was.
      await until(c, "the move", (m) => m.index.threads.get(threadId)?.workspaceId === to.id);
      expect(c.model.index.threads.get(threadId)).toMatchObject({ title: "Better name", titleSource: "set" });

      await c.call("thread.prompt", { threadId, text: "follow" });
      await until(c, "a reply after the move", (m) => {
        const state = m.thread(threadId)?.state;
        return !!state?.settled && state.transcript.length > 2;
      });
      const after = c.model.thread(threadId)?.state;
      expect(after?.session?.session_id).toBe(before?.session?.session_id as string);
      expect(after?.transcript.slice(0, 2)).toMatchObject(before?.transcript.map(({ message }) => ({ message })) ?? []);

      // Both the grant and the journal's owner survive a restart, and a second move.
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(threadTopic(threadId));
      const length = after?.transcript.length ?? 0;
      await until(c, "cold history", (m) => m.thread(threadId)?.state.transcript.length === length);
      await c.call("threads.reorder", { threadId, workspaceId: from.id });
      await c.call("thread.prompt", { threadId, text: "back" });
      await until(c, "a reply back home", (m) => {
        const state = m.thread(threadId)?.state;
        return !!state?.settled && state.transcript.length > length;
      });
      expect(c.model.thread(threadId)?.state.session?.session_id).toBe(before?.session?.session_id as string);

      // An account the other workspace does not have cannot follow, nor one changed since.
      f.write([profile]);
      await expect(c.call("threads.reorder", { threadId, workspaceId: to.id })).rejects.toThrow(/not enabled/);
      f.write([{ ...profile, account: "other", workspaces: [alpha, beta] }]);
      await expect(c.call("threads.reorder", { threadId, workspaceId: to.id })).rejects.toThrow(/changed since/);
      expect((await c.call("threads.list", {})).threads.find(({ id }) => id === threadId)?.workspaceId).toBe(from.id);
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);
