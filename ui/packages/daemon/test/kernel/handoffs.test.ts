/** PRT-654, DMN-1799, DMN-1800, DMN-1801, DMN-1803. A phone moves between daemons without granting either a worker. */
import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { chmodSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { HandoffId, threadTopic } from "@omfp/protocol";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import { paired, pathName } from "../../src/handoff/pairing.ts";
import { configured } from "./profiles.ts";
import { client, RawSocket, removeDir, type TestDaemon, testDaemon, until, within } from "./support.ts";

const origin = (t: TestDaemon) => `http://127.0.0.1:${t.daemon.port}`;
const path = (t: TestDaemon) => join(t.dir, "handoffs.json");
function pair(work: TestDaemon, home: TestDaemon) {
  const token = randomBytes(32).toString("hex");
  const link = (local: TestDaemon, other: TestDaemon, node: string, remote: string) => {
    const rule = { project: "atlas", workspace: local.workspaces[0], node: remote, origin: origin(other), token };
    const write = (...links: readonly unknown[]) =>
      writeFileSync(path(local), JSON.stringify({ version: 1, node, links }), { mode: 0o600 });
    write(rule);
    return { rule, write };
  };
  return { work: link(work, home, "Work", "Home"), home: link(home, work, "Home", "Work") };
}
async function project(c: ReturnType<typeof client>) {
  const [first, other] = (await c.call("workspaces.list", {})).workspaces;
  if (!first || !other) throw new Error("Missing workspaces in the handoff fixture");
  const { profiles } = await c.call("harnesses.list", { workspaceId: first.id });
  return { workspaceId: first.id, other: other.id, profiles };
}

// spec: PRT-654, DMN-1799, DMN-1800, DMN-1801, DMN-1802
test("a reviewed draft crosses machines, opens exactly once in the chosen harness and links back after restart", async () => {
  const a = configured(),
    b = configured();
  a.write([a.claude], "Work");
  b.write([{ ...b.codex, access: "supervised" }], "Home");
  const work = await a.launch();
  let home = await b.launch();
  const left = client(work.daemon);
  let right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left),
      dest = await project(right);
    const from = profiles[0],
      to = dest.profiles[0];
    if (!from || !to) throw new Error("The accounts must be available");
    const source = await left.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "left behind",
    });
    const query = { workspaceId, threadId: source.id };
    expect(await left.call("handoffs.list", query)).toEqual({ targets: [], links: [] });
    expect(await right.call("handoffs.inbox", {})).toEqual({ paired: false, pending: [] });
    const rules = pair(work, home);
    const list = await left.call("handoffs.list", query);
    const target = list.targets[0];
    if (!target) throw new Error("No matching destination");
    expect(target).toMatchObject({ node: "Home", project: "atlas", origin: origin(home) });
    expect(JSON.stringify(list)).not.toContain(rules.work.rule.token);
    const id = crypto.randomUUID();
    const request = { ...query, id, offer: target.offer, prompt: "an editable note" };
    expect(await left.call("handoffs.send", request)).toEqual({ id });
    expect(await left.call("handoffs.send", request)).toEqual({ id });
    await expect(left.call("handoffs.send", { ...request, prompt: "another assignment" })).rejects.toThrow(
      /different|changed|reuse/,
    );
    expect((await left.call("handoffs.list", query)).links).toMatchObject([{ id, side: "sent", node: "Home" }]);
    expect(await left.call("handoffs.open", { id })).toEqual({ kind: "thread", id, ...query });
    const inbox = await right.call("handoffs.inbox", {});
    expect(inbox.pending).toMatchObject([{ id, node: "Work", project: "atlas", workspaceId: dest.workspaceId }]);
    expect(JSON.stringify(inbox)).not.toContain(request.prompt);
    const draft = await right.call("handoffs.open", { id });
    if (draft.kind !== "draft") throw new Error("Nothing has accepted the draft");
    expect(draft).toMatchObject({
      id,
      workspaceId: dest.workspaceId,
      prompt: request.prompt,
      node: "Work",
      origin: origin(work),
    });
    for (const secret of [source.id, work.dir, "left behind", rules.home.rule.token, from.offer])
      expect(JSON.stringify(draft)).not.toContain(secret);
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const start = {
      id,
      grant: draft.grant,
      workspaceId: dest.workspaceId,
      offer: to.offer,
      access: to.identity.access,
      prompt: "reviewed on this phone",
    };
    const raw = await RawSocket.ready(home.daemon);
    try {
      for (const bad of [
        { offer: from.offer },
        { access: "full" },
        { workspaceId: dest.other },
        { grant: "0".repeat(64) },
        { prompt: " " },
        { threadId: source.id },
        { argv: ["sh"] },
      ])
        expect(await raw.request("handoffs.start", { ...start, ...bad })).toMatchObject({ ok: false });
    } finally {
      raw.close();
    }
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const outcomes = await Promise.allSettled([
      right.call("handoffs.start", start),
      right.call("handoffs.start", start),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const [created] = (await right.call("threads.list", {})).threads;
    if (!created) throw new Error("No resulting thread");
    expect(created.harness).toEqual(to.identity);
    expect(created.title).toBe(start.prompt);
    right.subscribe(threadTopic(created.id));
    await until(
      right,
      "new turn",
      (m) => m.thread(created.id)?.state.settled === true && !!m.thread(created.id)?.state.transcript.length,
    );
    const text = JSON.stringify(right.model.thread(created.id)?.state.transcript);
    expect(text).toContain(start.prompt);
    expect(text).not.toContain(request.prompt);
    expect(text).not.toContain("left behind");
    expect((await right.call("handoffs.inbox", {})).pending).toHaveLength(0);
    expect(await left.call("handoffs.send", request)).toEqual({ id });
    expect((await right.call("threads.list", {})).threads).toHaveLength(1);
    right.close();
    await home.stop();
    home = await b.launch();
    right = client(home.daemon);
    const here = { workspaceId: dest.workspaceId, threadId: created.id };
    expect(await right.call("handoffs.open", { id })).toEqual({ kind: "thread", id, ...here });
    expect((await right.call("handoffs.list", here)).links).toMatchObject([
      { id, node: "Work", side: "received", origin: origin(work) },
    ]);
    await expect(right.call("handoffs.start", start)).rejects.toThrow();
    expect((await right.call("threads.list", {})).threads).toHaveLength(1);
    expect((await left.call("threads.list", {})).threads.map((t) => t.id)).toEqual([source.id]);
  } finally {
    left.close();
    right.close();
    await Promise.all([home.stop(), work.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-1803
test("one missing or replaced checkout cannot hide another project or accept an old review", async () => {
  const a = configured(),
    b = configured();
  const parent = join(b.paths.dir, "alpha");
  const work = await a.launch(),
    home = await testDaemon(
      { configDir: b.paths.dir },
      { ...b.paths, workspaces: [join(parent, "src"), join(b.paths.dir, "beta")] },
    );
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left);
    const from = profiles[0],
      root = home.workspaces[0],
      other = home.workspaces[1];
    if (!from || !root || !other) throw new Error("The test needs two distinct projects and one sending account");
    const { id: threadId } = await left.call("harnesses.create", { workspaceId, offer: from.offer, access: "full" });
    const rules = pair(work, home);
    const reverse = { token: randomBytes(32).toString("hex"), project: "backup" };
    rules.work.write(rules.work.rule, { ...rules.work.rule, ...reverse });
    rules.home.write(rules.home.rule, { ...rules.home.rule, ...reverse, workspace: other });
    const query = { workspaceId, threadId };
    const { targets } = await left.call("handoffs.list", query);
    const send = async (project: string) => {
      const target = targets.find((t) => t.project === project);
      if (!target) throw new Error("Missing paired project");
      return left.call("handoffs.send", { ...query, id: crypto.randomUUID(), offer: target.offer, prompt: "review" });
    };
    const saved = await send("atlas");
    const draft = await right.call("handoffs.open", saved);
    if (draft.kind !== "draft") throw new Error("Expected a draft before detaching the project");
    const backup = await send("backup");
    const pending = async () => (await right.call("handoffs.inbox", {})).pending.map((p) => p.id);
    const parked = join(home.dir, "parked");
    renameSync(root, parked);
    expect(await pending()).toEqual([backup.id]);
    await expect(right.call("handoffs.open", saved)).rejects.toThrow(/no longer available/);
    writeFileSync(root, "not a workspace");
    expect(await pending()).toEqual([backup.id]);
    await expect(send("atlas")).rejects.toThrow(/confirm/);
    await expect(
      right.call("handoffs.start", {
        ...saved,
        grant: draft.grant,
        workspaceId: draft.workspaceId,
        offer: "pi",
        access: "supervised",
        prompt: "check",
      }),
    ).rejects.toThrow(/no longer available/);
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    unlinkSync(root);
    symlinkSync(other, root);
    expect(await pending()).toEqual([backup.id]);
    unlinkSync(root);
    renameSync(parked, root);
    // A redirect loop in an ancestor makes even the directory lookup fail.
    renameSync(parent, parked);
    symlinkSync(parent, parent);
    try {
      expect(await pending()).toEqual([backup.id]);
      await expect(right.call("handoffs.open", saved)).rejects.toThrow(/no longer available/);
    } finally {
      unlinkSync(parent);
      renameSync(parked, parent);
    }
    expect(await pending()).toEqual([backup.id, saved.id]);
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-1801
test("when the receiving host fails before its first turn, reopening permits a new account choice", async () => {
  const a = configured(),
    b = configured();
  const work = await a.launch(),
    home = await b.launch();
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left),
      remote = await project(right);
    pair(work, home);
    const from = profiles[0],
      local = remote.profiles[0];
    if (!from || !local) throw new Error("Missing test profiles");
    const { id: threadId } = await left.call("harnesses.create", { workspaceId, offer: from.offer, access: "full" });
    const target = (await left.call("handoffs.list", { workspaceId, threadId })).targets[0];
    if (!target) throw new Error("Missing target");
    const ref = await left.call("handoffs.send", {
      workspaceId,
      threadId,
      id: crypto.randomUUID(),
      offer: target.offer,
      prompt: "one note",
    });
    const draft = await right.call("handoffs.open", ref);
    if (draft.kind !== "draft") throw new Error("Unexpected activation");
    const request = {
      ...ref,
      grant: draft.grant,
      workspaceId: draft.workspaceId,
      offer: "pi",
      access: "supervised",
      prompt: "new instructions",
    } as const;
    await expect(right.call("handoffs.start", request)).rejects.toThrow();
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const again = await right.call("handoffs.open", ref);
    if (again.kind !== "draft") throw new Error("Expected to reopen the draft");
    expect(again.prompt).toBe(draft.prompt);
    expect(again.grant).not.toBe(draft.grant);
    const ready = { ...request, offer: local.offer, access: local.identity.access };
    await expect(right.call("handoffs.start", ready)).rejects.toThrow();
    const opened = await right.call("handoffs.start", { ...ready, grant: again.grant });
    expect(opened.harness).toEqual(local.identity);
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
}, 30000);

// spec: DMN-1799, DMN-1800, DMN-1801
test("a lost acknowledgement can be retried, a workspace cannot read the inbox, and Pi can take the note back", async () => {
  const a = configured(),
    b = configured();
  const work = await testDaemon({ configDir: a.paths.dir }, a.paths);
  const home = await testDaemon({ configDir: b.paths.dir }, b.paths);
  const left = client(work.daemon),
    right = client(home.daemon);
  const frames: unknown[] = [];
  const bridge = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const text = await req.text();
      frames.push(JSON.parse(text));
      const response = await fetch(origin(home) + new URL(req.url).pathname, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: req.headers.get("authorization") ?? "" },
        body: text,
      });
      if (frames.length === 1) {
        await response.arrayBuffer();
        return new Response(null, { status: 502 });
      }
      return response;
    },
  });
  try {
    const { workspaceId } = await project(left),
      remote = await project(right);
    const links = pair(work, home);
    links.work.write({ ...links.work.rule, origin: bridge.url.origin });
    const thread = await left.call("threads.create", {
      workspace: { id: workspaceId },
      prompt: "message never sent to the other machine",
    });
    const query = { workspaceId, threadId: thread.id };
    const target = (await left.call("handoffs.list", query)).targets[0];
    if (!target) throw new Error("Missing transfer destination");
    const input = { ...query, id: crypto.randomUUID(), offer: target.offer, prompt: "one small note" };
    await expect(left.call("handoffs.send", input)).rejects.toThrow(/confirm/);
    const readInbox = async () => (await right.call("handoffs.inbox", {})).pending;
    const [unconfirmed] = await readInbox();
    expect(unconfirmed?.id).toBe(input.id);
    const ack = await left.call("handoffs.send", input);
    const only = { version: 1, id: input.id, from: "Work", to: "Home", project: "atlas", prompt: input.prompt };
    expect(frames).toEqual([only, only]);
    expect(await readInbox()).toHaveLength(1);
    const draft = await right.call("handoffs.open", ack);
    if (draft.kind !== "draft") throw new Error("Unexpected automatic activation");
    const raw = await RawSocket.ready(home.daemon);
    const start = {
      ...ack,
      workspaceId: remote.workspaceId,
      grant: draft.grant,
      offer: "pi",
      access: "supervised",
      prompt: "visible",
    } as const;
    try {
      for (const [method, params] of [
        ["handoffs.inbox", {}],
        ["handoffs.open", ack],
        ["handoffs.start", start],
        ["handoffs.dismiss", { ...ack, grant: draft.grant }],
      ] as const) {
        const result = await raw.request("workspace.call", {
          workspaceId: remote.workspaceId,
          method: "kernel",
          params: { method, params },
        });
        expect(result).toMatchObject({ ok: false, error: { code: "unauthorized" } });
        expect(JSON.stringify(result)).not.toContain(input.prompt);
      }
    } finally {
      raw.close();
    }
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
    const fresh = await right.call("handoffs.start", start);
    expect(fresh.approvalMode).toBe("always-ask");
    expect(fresh.harness).toBeUndefined();
    const here = { workspaceId: remote.workspaceId, threadId: fresh.id };
    const back = (await right.call("handoffs.list", here)).targets[0];
    if (!back) throw new Error("No way home");
    const reverse = await right.call("handoffs.send", {
      ...here,
      id: crypto.randomUUID(),
      offer: back.offer,
      prompt: "on the way back",
    });
    expect(await left.call("handoffs.open", reverse)).toMatchObject({
      kind: "draft",
      workspaceId,
      prompt: "on the way back",
      node: "Home",
    });
    expect((await left.call("threads.list", {})).threads).toHaveLength(1);
    for (let n = 0; n < 8; n++) await left.call("handoffs.send", { ...input, id: crypto.randomUUID() });
    await expect(left.call("handoffs.send", { ...input, id: crypto.randomUUID() })).rejects.toThrow(/confirm/);
    expect(await readInbox()).toHaveLength(8);
  } finally {
    bridge.stop(true);
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: PRT-654, DMN-1799, DMN-1800, DMN-1801
test("wrong project, stale pairing and expiry prevent delivery or acceptance without granting a remote session", async () => {
  const clock = new ManualClock(Date.now());
  const a = configured(),
    b = configured();
  const work = await a.launch();
  const home = await testDaemon({ configDir: b.paths.dir, clock }, b.paths);
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, other, profiles } = await project(left);
    const from = profiles[0];
    if (!from) throw new Error("The local account is missing");
    const { id: threadId } = await left.call("harnesses.create", { workspaceId, offer: from.offer, access: "full" });
    const rules = pair(work, home);
    const query = { workspaceId, threadId };
    const target = (await left.call("handoffs.list", query)).targets[0];
    if (!target) throw new Error("Missing paired computer");
    const id = crypto.randomUUID();
    const send = { ...query, id, offer: target.offer, prompt: "note" };
    const pending = async () => (await right.call("handoffs.inbox", {})).pending;
    const raw = await RawSocket.ready(work.daemon);
    try {
      for (const bad of [
        { workspaceId: other },
        { threadId: "unknown" },
        { origin: origin(home) },
        { prompt: "x".repeat(65537) },
        { prompt: "" },
        { id: "bad" },
        { offer: "pi" },
        { images: [] },
      ])
        expect(await raw.request("handoffs.send", { ...send, ...bad })).toMatchObject({ ok: false });
    } finally {
      raw.close();
    }
    expect(await pending()).toHaveLength(0);
    const { rule, write } = rules.work;
    for (const invalid of [
      { ...rule, origin: "http://unknown.invalid" },
      { ...rule, token: "weak" },
      { ...rule, login: "person" },
    ]) {
      write(invalid);
      await expect(left.call("handoffs.list", query)).rejects.toThrow(/handoffs.json/);
    }
    for (const duplicate of [
      { ...rule, project: "other" },
      { ...rule, token: randomBytes(32).toString("hex") },
    ]) {
      write(rule, duplicate);
      await expect(left.call("handoffs.list", query)).rejects.toThrow(/handoffs.json/);
    }
    write(rule);
    chmodSync(path(work), 0o644);
    await expect(left.call("handoffs.list", query)).rejects.toThrow(/handoffs.json/);
    chmodSync(path(work), 0o600);
    write({ ...rule, project: "new" });
    await expect(left.call("handoffs.send", send)).rejects.toThrow(/changed|unavailable/);
    write(rule);
    rules.home.write({ ...rules.home.rule, project: "wrong" });
    await expect(left.call("handoffs.send", send)).rejects.toThrow(/confirm/);
    expect(await pending()).toHaveLength(0);
    rules.home.write(rules.home.rule);
    await expect(right.call("handoffs.open", { id })).rejects.toThrow(/no longer available/);
    // Keep the correct pairing and vary one routing field at a time.
    const link = paired(work.dir)[0];
    if (!link) throw new Error("Missing pairing for the test project");
    for (const change of [{ from: "Other" }, { to: "Other" }, { project: "other" }]) {
      const response = await fetch(origin(home) + pathName, {
        method: "POST",
        headers: { authorization: `Bearer ${link.outgoing}`, "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          id,
          from: "Work",
          to: "Home",
          project: "atlas",
          prompt: send.prompt,
          ...change,
        }),
      });
      await response.arrayBuffer();
      expect(response.status).toBe(403);
      expect(await pending()).toHaveLength(0);
    }
    await left.call("handoffs.send", send);
    const draft = await right.call("handoffs.open", { id });
    if (draft.kind !== "draft") throw new Error("Missing note");
    const accept = {
      id,
      grant: draft.grant,
      workspaceId: draft.workspaceId,
      offer: "pi",
      access: "supervised",
      prompt: "approved",
    } as const;
    rules.home.write();
    await expect(right.call("handoffs.open", { id })).rejects.toThrow();
    await expect(right.call("handoffs.start", accept)).rejects.toThrow();
    rules.home.write(rules.home.rule);
    expect(await pending()).toHaveLength(1);
    await right.call("handoffs.dismiss", { id, grant: draft.grant });
    await expect(right.call("handoffs.open", { id })).rejects.toThrow(/no longer available/);
    await left.call("handoffs.send", send);
    expect(await pending()).toHaveLength(0);
    await expect(right.call("handoffs.start", accept)).rejects.toThrow();
    const expiring = await left.call("handoffs.send", { ...send, id: crypto.randomUUID() });
    expect(await pending()).toHaveLength(1);
    clock.advance(24 * 60 * 60 * 1000);
    expect(await pending()).toHaveLength(0);
    await expect(right.call("handoffs.open", expiring)).rejects.toThrow();
    expect((await right.call("threads.list", {})).threads).toHaveLength(0);
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-1799, DMN-1803
test("a full sender makes no seventeenth request and rechecks the pairing before reporting delivery", async () => {
  const a = configured();
  const work = await testDaemon({ configDir: a.paths.dir }, a.paths);
  const c = client(work.daemon);
  const full = Promise.withResolvers<void>(),
    resume = Promise.withResolvers<void>();
  const request = decode.struct({ id: HandoffId });
  let visits = 0;
  const peer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const { id } = request(await req.json());
      if (++visits === 16) full.resolve();
      if (visits <= 16) await resume.promise;
      return Response.json({ version: 1, id });
    },
  });
  try {
    const { workspaceId, other } = await project(c);
    const rule = {
      project: "atlas",
      workspace: work.workspaces[0],
      node: "Home",
      origin: peer.url.origin,
      token: randomBytes(32).toString("hex"),
    };
    const connect = () =>
      writeFileSync(path(work), JSON.stringify({ version: 1, node: "Work", links: [rule] }), { mode: 0o600 });
    connect();
    const chat = async (id: string) => {
      const thread = await c.call("threads.create", { workspace: { id }, prompt: "notes" });
      return { workspaceId: id, threadId: thread.id };
    };
    expect((await c.call("handoffs.list", await chat(other))).targets).toHaveLength(0);
    const source = await chat(workspaceId);
    const [target] = (await c.call("handoffs.list", source)).targets;
    if (!target) throw new Error("Missing test peer for the paired project");
    const send = () =>
      c.call("handoffs.send", { ...source, id: crypto.randomUUID(), offer: target.offer, prompt: "note" });
    const sending = Promise.allSettled(Array.from({ length: 16 }, send));
    await within("sixteen pending deliveries", full.promise);
    await expect(send()).rejects.toThrow(/Too many handoffs/);
    expect(visits).toBe(16);
    unlinkSync(path(work));
    resume.resolve();
    for (const result of await sending) {
      if (result.status === "fulfilled")
        throw new Error("Delivery was reported as linked after the pairing was removed");
      expect(result.reason).toMatchObject({ message: expect.stringContaining("received the draft") });
    }
    expect((await c.call("handoffs.list", source)).links).toHaveLength(0);
    connect();
    await send();
    expect(visits).toBe(17);
  } finally {
    resume.resolve();
    peer.stop(true);
    c.close();
    await work.stop();
    removeDir(work);
  }
});

test("paired peers share profiles and models and start a handed-off thread directly with whole chat", async () => {
  const a = configured(),
    b = configured();
  const work = await a.launch(),
    home = await b.launch();
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left);
    const remote = await project(right);
    pair(work, home);
    const from = profiles[0];
    const remoteProfile = remote.profiles[0];
    if (!from || !remoteProfile) throw new Error("Missing test profiles");
    const source = await left.call("harnesses.create", {
      workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "First step on Work",
    });
    const [target] = (await left.call("handoffs.list", { workspaceId, threadId: source.id })).targets;
    if (!target) throw new Error("Missing paired target");

    const catalog = await left.call("handoffs.peer_profiles", {
      workspaceId,
      threadId: source.id,
      offer: target.offer,
    });
    expect(catalog.pi).toBe(true);
    expect(catalog.profiles.map((p) => p.id)).toContain(remoteProfile.identity.id);

    const id = crypto.randomUUID();
    const sent = await left.call("handoffs.send", {
      workspaceId,
      threadId: source.id,
      offer: target.offer,
      prompt: "Continue on Home",
      id,
      profile: remoteProfile.identity.id,
      access: remoteProfile.identity.access,
      context: "chat",
    });
    expect(sent).toMatchObject({ id, started: true });
    expect(sent.threadId).toBeTruthy();

    const opened = await right.call("handoffs.open", { id });
    expect(opened).toMatchObject({ kind: "thread", id, threadId: sent.threadId });
    const homeThreads = (await right.call("threads.list", {})).threads;
    expect(homeThreads.map((t) => t.id)).toContain(sent.threadId!);
  } finally {
    left.close();
    right.close();
    await Promise.all([home.stop(), work.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

// spec: DMN-2111
test("archived handoff machines stop new drafts while preserving existing links and pending inbox drafts", async () => {
  const a = configured(),
    b = configured();
  a.write([a.claude], "Work");
  b.write([{ ...b.codex, access: "supervised" }], "Home");
  const work = await a.launch();
  const home = await b.launch();
  const left = client(work.daemon);
  const right = client(home.daemon);
  try {
    const src = await project(left);
    const from = src.profiles[0];
    if (!from) throw new Error("Missing Work profile");
    const source = await left.call("harnesses.create", {
      workspaceId: src.workspaceId,
      offer: from.offer,
      access: "full",
      prompt: "handoff source",
    });
    const query = { workspaceId: src.workspaceId, threadId: source.id };
    const rules = pair(work, home);
    const [target] = (await left.call("handoffs.list", query)).targets;
    if (!target) throw new Error("Missing handoff target");

    // Send one draft before archiving.
    const id = crypto.randomUUID();
    await left.call("handoffs.send", { ...query, id, offer: target.offer, prompt: "before archive" });

    // Archive Home on Work (via archivedNodes) and Work on Home (via archived: true on the link).
    writeFileSync(
      path(work),
      JSON.stringify({ version: 1, node: "Work", links: [rules.work.rule], archivedNodes: ["Home"] }),
      { mode: 0o600 },
    );
    rules.home.write({ ...rules.home.rule, archived: true });

    // Work cannot target archived Home for a new handoff, but keeps the existing sent link.
    const afterList = await left.call("handoffs.list", query);
    expect(afterList.targets).toEqual([]);
    expect(afterList.links).toMatchObject([{ id, side: "sent", node: "Home" }]);
    await expect(
      left.call("handoffs.send", { ...query, id: crypto.randomUUID(), offer: target.offer, prompt: "blocked" }),
    ).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });

    // Home still sees the already-delivered pending draft and can open & dismiss it; once empty, paired becomes false.
    const inboxBefore = await right.call("handoffs.inbox", {});
    expect(inboxBefore.paired).toBe(true);
    expect(inboxBefore.pending).toMatchObject([{ id, node: "Work", project: "atlas" }]);
    const draft = await right.call("handoffs.open", { id });
    if (draft.kind !== "draft") throw new Error("Expected pending draft");
    await right.call("handoffs.dismiss", { id, grant: draft.grant });
    expect(await right.call("handoffs.inbox", {})).toEqual({ paired: false, pending: [] });

    // Even if Work unarchives its side, archived Home refuses incoming new drafts.
    rules.work.write(rules.work.rule);
    const [freshTarget] = (await left.call("handoffs.list", query)).targets;
    if (!freshTarget) throw new Error("Expected unarchived target on Work");
    await expect(
      left.call("handoffs.send", { ...query, id: crypto.randomUUID(), offer: freshTarget.offer, prompt: "rejected" }),
    ).rejects.toMatchObject({ failure: { error: { code: "conflict" } } });
  } finally {
    left.close();
    right.close();
    await Promise.all([work.stop(), home.stop()]);
    removeDir(work);
    removeDir(home);
  }
});

function writeBuddy(
  local: TestDaemon,
  selfName: string,
  peers: readonly {
    readonly name: string;
    readonly url?: string;
    readonly urls?: readonly string[];
    readonly publicUrl?: string;
    readonly tokenFile: string;
    readonly archived?: boolean;
  }[],
) {
  writeFileSync(
    join(local.dir, "buddy.json"),
    JSON.stringify({ self: { name: selfName, origin: origin(local) }, peers }),
    { mode: 0o600 },
  );
}

// spec: DMN-2146, PRT-759
test("buddy.json peers enable handoff for unpaired workspaces with failover, whole chat, inbox drafts and auto-created workspaces", async () => {
  const a = configured(),
    b = configured();
  const homeRoot = join(b.paths.dir, "workspaces-home");
  const extraLocal = join(a.paths.dir, "geosurge-tech");
  const onlyLocal = join(a.paths.dir, "brand-new-project");
  const extraRemote = join(homeRoot, "geosurge-tech");
  const { mkdirSync, existsSync, readFileSync } = await import("node:fs");
  mkdirSync(extraLocal, { recursive: true });
  mkdirSync(onlyLocal, { recursive: true });
  mkdirSync(extraRemote, { recursive: true });
  a.paths.workspaces.push(extraLocal, onlyLocal);
  b.paths.workspaces.push(extraRemote);
  a.write([{ ...a.claude, workspaces: undefined, workspacesIn: [a.paths.dir] }], "Mac");
  b.write([{ ...b.codex, workspaces: undefined, workspacesIn: [b.paths.dir, homeRoot] }], "Dune");

  const work = await testDaemon({ configDir: a.paths.dir }, a.paths);
  let home = await testDaemon({ configDir: b.paths.dir, home: homeRoot }, b.paths);
  const left = client(work.daemon);
  let right = client(home.daemon);
  try {
    const workTok = join(home.dir, "mac.token");
    const homeTok = join(work.dir, "dune.token");
    writeFileSync(homeTok, `${home.daemon.token}\n`, { mode: 0o600 });
    writeFileSync(workTok, `${work.daemon.token}\n`, { mode: 0o600 });

    // Configure buddy.json with a dead primary URL so failover to urls[0] is exercised too.
    writeBuddy(work, "Mac", [
      {
        name: "Dune",
        url: "http://127.0.0.1:1",
        urls: [origin(home)],
        publicUrl: origin(home),
        tokenFile: homeTok,
      },
    ]);
    writeBuddy(home, "Dune", [{ name: "Mac", url: origin(work), publicUrl: origin(work), tokenFile: workTok }]);

    // Pair only the first workspace in handoffs.json to confirm deduplication on paired workspaces.
    pair(work, home);

    const workWs = (await left.call("workspaces.list", {})).workspaces;
    const pairedWs = workWs.find((w) => w.path === work.workspaces[0]);
    const geoWs = workWs.find((w) => w.path === extraLocal);
    const newWs = workWs.find((w) => w.path === onlyLocal);
    if (!pairedWs || !geoWs || !newWs) throw new Error("Missing test workspaces");

    const geoProfiles = (await left.call("harnesses.list", { workspaceId: geoWs.id })).profiles;
    const pairedProfiles = (await left.call("harnesses.list", { workspaceId: pairedWs.id })).profiles;
    const newProfiles = (await left.call("harnesses.list", { workspaceId: newWs.id })).profiles;
    if (!geoProfiles[0] || !pairedProfiles[0] || !newProfiles[0]) throw new Error("Missing local profiles");

    // 1. Paired workspace deduplicates handoffs.json and buddy.json (same origin -> one target).
    const pairedThread = await left.call("harnesses.create", {
      workspaceId: pairedWs.id,
      offer: pairedProfiles[0].offer,
      access: "full",
      prompt: "paired source",
    });
    const pairedTargets = (await left.call("handoffs.list", { workspaceId: pairedWs.id, threadId: pairedThread.id }))
      .targets;
    expect(pairedTargets).toHaveLength(1);

    // 2. Unpaired workspace present on both machines (geosurge-tech) discovers Dune via buddy.json.
    const geoThread = await left.call("harnesses.create", {
      workspaceId: geoWs.id,
      offer: geoProfiles[0].offer,
      access: "full",
      prompt: "Investigate Basalt staging on Mac",
    });
    left.subscribe(threadTopic(geoThread.id));
    await until(
      left,
      "source settled",
      (m) => m.thread(geoThread.id)?.state.settled === true && !!m.thread(geoThread.id)?.state.transcript.length,
    );
    const geoQuery = { workspaceId: geoWs.id, threadId: geoThread.id };
    const geoList = await left.call("handoffs.list", geoQuery);
    expect(geoList.targets).toHaveLength(1);
    const target = geoList.targets[0];
    if (!target) throw new Error("Missing buddy target");
    expect(target).toMatchObject({ node: "Dune", project: "geosurge-tech", origin: origin(home) });
    expect(JSON.stringify(geoList)).not.toContain(home.daemon.token);
    expect(JSON.stringify(geoList)).not.toContain(homeTok);

    const catalog = await left.call("handoffs.peer_profiles", { ...geoQuery, offer: target.offer });
    expect(catalog.pi).toBe(true);
    expect(catalog.profiles.map((p) => p.id)).toContain(b.codex.id);

    const models = await left.call("handoffs.peer_models", {
      ...geoQuery,
      offer: target.offer,
      profile: b.codex.id,
    });
    expect(Array.isArray(models.models)).toBe(true);
    const piModels = await left.call("handoffs.peer_models", {
      ...geoQuery,
      offer: target.offer,
      profile: "pi",
    });
    expect(Array.isArray(piModels.models)).toBe(true);

    const directId = crypto.randomUUID();
    const sent = await left.call("handoffs.send", {
      ...geoQuery,
      id: directId,
      offer: target.offer,
      prompt: "Continue Basalt on Dune",
      profile: b.codex.id,
      access: "full",
      context: "chat",
    });
    expect(sent).toMatchObject({ id: directId, started: true });
    if (!sent.threadId) throw new Error("Expected started threadId on peer");
    // Retry with same id is idempotent and does not spawn a second thread.
    expect(
      await left.call("handoffs.send", {
        ...geoQuery,
        id: directId,
        offer: target.offer,
        prompt: "Continue Basalt on Dune",
        profile: b.codex.id,
        access: "full",
        context: "chat",
      }),
    ).toMatchObject({ id: directId, started: true });

    const remoteWs = (await right.call("workspaces.list", {})).workspaces.find((w) => w.path === extraRemote);
    if (!remoteWs) throw new Error("Missing matching remote workspace");
    const remoteThreads = (await right.call("threads.list", {})).threads.filter((t) => t.workspaceId === remoteWs.id);
    expect(remoteThreads.map((t) => t.id)).toEqual([sent.threadId]);
    // Whole chat handoff.md was written on the peer beside the new thread's session.
    const handoffFile = join(home.dataDir, "threads", sent.threadId, "handoff.md");
    expect(existsSync(handoffFile)).toBe(true);
    expect(readFileSync(handoffFile, "utf8")).toContain("Investigate Basalt staging on Mac");

    // Links appear on both ends and handoffs.open resolves the thread on the peer even after restart.
    expect((await left.call("handoffs.list", geoQuery)).links).toMatchObject([
      { id: directId, node: "Dune", side: "sent" },
    ]);
    expect(await right.call("handoffs.open", { id: directId })).toEqual({
      kind: "thread",
      id: directId,
      workspaceId: remoteWs.id,
      threadId: sent.threadId,
    });
    expect(
      (await right.call("handoffs.list", { workspaceId: remoteWs.id, threadId: sent.threadId })).links,
    ).toMatchObject([{ id: directId, node: "Mac", side: "received" }]);

    // 3. Draft-only delivery via buddy.json lands in the peer's inbox and can be opened and dismissed.
    const draftId = crypto.randomUUID();
    expect(
      await left.call("handoffs.send", { ...geoQuery, id: draftId, offer: target.offer, prompt: "Review note" }),
    ).toEqual({ id: draftId });
    const inbox = await right.call("handoffs.inbox", {});
    expect(inbox.paired).toBe(true);
    expect(inbox.pending).toMatchObject([{ id: draftId, node: "Mac", workspaceId: remoteWs.id }]);
    const draft = await right.call("handoffs.open", { id: draftId });
    if (draft.kind !== "draft") throw new Error("Expected buddy draft");
    expect(draft.prompt).toBe("Review note");
    await right.call("handoffs.dismiss", { id: draftId, grant: draft.grant });
    expect((await right.call("handoffs.inbox", {})).pending).toHaveLength(0);

    // 4. Unpaired workspace missing on the peer still queries profiles and auto-creates the workspace on send.
    const newThread = await left.call("harnesses.create", {
      workspaceId: newWs.id,
      offer: newProfiles[0].offer,
      access: "full",
      prompt: "Brand new project work",
    });
    const newQuery = { workspaceId: newWs.id, threadId: newThread.id };
    const [newTarget] = (await left.call("handoffs.list", newQuery)).targets;
    if (!newTarget) throw new Error("Missing buddy target for new workspace");
    const newCatalog = await left.call("handoffs.peer_profiles", { ...newQuery, offer: newTarget.offer });
    expect(newCatalog.profiles.map((p) => p.id)).toContain(b.codex.id);

    const createdId = crypto.randomUUID();
    const createdSent = await left.call("handoffs.send", {
      ...newQuery,
      id: createdId,
      offer: newTarget.offer,
      prompt: "Continue brand new project on Dune",
      profile: b.codex.id,
      access: "full",
      context: "chat",
    });
    expect(createdSent).toMatchObject({ id: createdId, started: true });
    const autoWs = (await right.call("workspaces.list", {})).workspaces.find((w) =>
      w.path.endsWith("/brand-new-project"),
    );
    expect(autoWs).toBeDefined();
    expect(
      (await right.call("threads.list", {})).threads.some(
        (t) => t.id === createdSent.threadId && t.workspaceId === autoWs?.id,
      ),
    ).toBe(true);

    // Restart peer and verify handoffs.open still resolves the buddy-received thread.
    right.close();
    await home.stop();
    home = await testDaemon({ configDir: b.paths.dir, home: homeRoot }, b.paths);
    right = client(home.daemon);
    expect(await right.call("handoffs.open", { id: directId })).toEqual({
      kind: "thread",
      id: directId,
      workspaceId: remoteWs.id,
      threadId: sent.threadId,
    });
  } finally {
    left.close();
    right.close();
    await Promise.all([home.stop(), work.stop()]);
    removeDir(work);
    removeDir(home);
  }
}, 30000);

// spec: DMN-2146, PRT-759
test("buddy handoff rejects insecure permissions, archived peers, stale offers and non-window receive calls", async () => {
  const a = configured(),
    b = configured();
  const work = await a.launch(),
    home = await testDaemon({ configDir: b.paths.dir }, b.paths);
  const left = client(work.daemon),
    right = client(home.daemon);
  try {
    const { workspaceId, profiles } = await project(left);
    const remote = await project(right);
    if (!profiles[0]) throw new Error("Missing profile");
    const source = await left.call("harnesses.create", {
      workspaceId,
      offer: profiles[0].offer,
      access: "full",
      prompt: "security test",
    });
    const query = { workspaceId, threadId: source.id };
    const homeTok = join(work.dir, "dune.token");
    writeFileSync(homeTok, `${home.daemon.token}\n`, { mode: 0o600 });
    writeBuddy(work, "Mac", [{ name: "Dune", url: origin(home), tokenFile: homeTok }]);

    const [target] = (await left.call("handoffs.list", query)).targets;
    if (!target) throw new Error("Expected buddy target");

    // World-readable tokenFile hides the peer.
    chmodSync(homeTok, 0o644);
    expect((await left.call("handoffs.list", query)).targets).toEqual([]);
    chmodSync(homeTok, 0o600);

    // World-readable buddy.json hides the peer.
    chmodSync(join(work.dir, "buddy.json"), 0o644);
    expect((await left.call("handoffs.list", query)).targets).toEqual([]);
    chmodSync(join(work.dir, "buddy.json"), 0o600);

    // Rotating the token invalidates the previous offer.
    writeFileSync(homeTok, `${randomBytes(16).toString("hex")}\n`, { mode: 0o600 });
    await expect(left.call("handoffs.peer_profiles", { ...query, offer: target.offer })).rejects.toMatchObject({
      failure: { error: { code: "conflict" } },
    });
    writeFileSync(homeTok, `${home.daemon.token}\n`, { mode: 0o600 });

    // Archived buddy peer (in buddy.json or in handoffs.json archivedNodes) is omitted.
    writeBuddy(work, "Mac", [{ name: "Dune", url: origin(home), tokenFile: homeTok, archived: true }]);
    expect((await left.call("handoffs.list", query)).targets).toEqual([]);
    writeBuddy(work, "Mac", [{ name: "Dune", url: origin(home), tokenFile: homeTok }]);
    writeFileSync(path(work), JSON.stringify({ version: 1, node: "Mac", links: [], archivedNodes: ["Dune"] }), {
      mode: 0o600,
    });
    expect((await left.call("handoffs.list", query)).targets).toEqual([]);

    // Non-window caller cannot invoke handoffs.buddy_receive, and unknown fields are rejected.
    const raw = await RawSocket.ready(home.daemon);
    try {
      const wsCall = await raw.request("workspace.call", {
        workspaceId: remote.workspaceId,
        method: "kernel",
        params: {
          method: "handoffs.buddy_receive",
          params: {
            id: crypto.randomUUID(),
            fromNode: "Mac",
            project: "alpha",
            workspaceFolder: "alpha",
            prompt: "untrusted",
          },
        },
      });
      expect(wsCall).toMatchObject({ ok: false, error: { code: "unauthorized" } });
      const badField = await raw.request("handoffs.buddy_receive", {
        id: crypto.randomUUID(),
        fromNode: "Mac",
        project: "alpha",
        workspaceFolder: "alpha",
        prompt: "hi",
        extra: true,
      });
      expect(badField).toMatchObject({ ok: false, error: { code: "bad_request" } });
    } finally {
      raw.close();
    }
  } finally {
    left.close();
    right.close();
    await Promise.all([home.stop(), work.stop()]);
    removeDir(work);
    removeDir(home);
  }
});
