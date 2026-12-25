/** A chat goes from one server to another through an app that knows both; the servers never meet. */
import { expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import { MAX_RECORD_CHARS, threadTopic } from "@omfp/protocol";
import { checkWorkspaceCall } from "../../src/kernel/principals.ts";
import { configured } from "../kernel/profiles.ts";
import { client, RawSocket, removeDir, until } from "../kernel/support.ts";

async function account(c: ReturnType<typeof client>) {
  const [project] = (await c.call("workspaces.list", {})).workspaces;
  if (project === undefined) throw new Error("no project");
  const { profiles } = await c.call("harnesses.list", { workspaceId: project.id });
  const full = profiles.find(({ identity }) => identity.access === "full");
  if (full === undefined) throw new Error("no account with full access");
  return { workspaceId: project.id, offer: full.offer, access: "full" } as const;
}

// spec: PRT-720, DMN-2017
test("an app takes a whole chat from one server and starts it on another with that one's own account", async () => {
  const here = await configured().launch();
  const there = await configured().launch();
  const from = client(here.daemon);
  const to = client(there.daemon);
  try {
    const source = await from.call("harnesses.create", { ...(await account(from)), prompt: "the first question" });
    from.subscribe(threadTopic(source.id));
    await until(from, "a settled turn", (m) => {
      const thread = m.thread(source.id)?.state;
      return thread?.settled === true && thread.transcript.length === 2;
    });
    const chat = await from.call("threads.carry", { threadId: source.id });
    expect(chat).toMatchObject({ id: source.id, working: false, shortened: false });
    expect(JSON.stringify(chat)).not.toContain(here.daemon.token);

    const request = { ...(await account(to)), prompt: "carry on", chat };
    const fresh = await to.call("harnesses.receive", request);
    expect(fresh.title).toBe("carry on");
    expect(fresh.provenance.createdBy).toEqual({ kind: "user" });
    to.subscribe(threadTopic(fresh.id));
    await until(to, "the new turn", (m) => m.thread(fresh.id)?.state.settled === true);
    const said = JSON.stringify(to.model.thread(fresh.id)?.state.transcript[0]?.message);
    expect(said).toContain("carry on");
    expect(said).toContain("the first question");
    const record = /\/[^\s"\\]+handoff\.md/.exec(said)?.[0] ?? "";
    expect(record).toContain(there.dataDir);
    expect(readFileSync(record, "utf8")).toContain("## User\n\nthe first question");
    expect(statSync(record).mode & 0o777).toBe(0o600);
    expect((await from.call("threads.list", {})).threads.map(({ id }) => id)).toEqual([source.id]);
    await to.call("threads.delete", { threadId: fresh.id });
    expect(existsSync(record)).toBe(false);

    // An account of the first server means nothing on the second, and an oversized record starts nothing.
    await expect(to.call("harnesses.receive", { ...request, offer: "0".repeat(64) })).rejects.toThrow(/account/);
    const raw = await RawSocket.ready(there.daemon);
    const big = { ...request, chat: { ...chat, record: "x".repeat(MAX_RECORD_CHARS + 1) } };
    expect(await raw.request("harnesses.receive", big)).toMatchObject({ ok: false, error: { code: "bad_request" } });
    raw.close();
    expect((await to.call("threads.list", {})).threads).toEqual([]);
  } finally {
    from.close();
    to.close();
    for (const daemon of [here, there]) {
      await daemon.stop();
      removeDir(daemon);
    }
  }
}, 30_000);

// spec: DMN-2017
test("only a window takes a chat out or brings one in", () => {
  for (const method of ["threads.carry", "harnesses.receive"])
    expect(() => checkWorkspaceCall(method)).toThrow(/needs a window/);
});
