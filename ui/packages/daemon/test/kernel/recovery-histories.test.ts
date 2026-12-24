/** DMN-1734, DMN-330. Compare recorded effects with the next process's
 * decisions after SIGKILL. Every process and profile lives in the fixture. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jobsTopic, threadTopic } from "@omfp/protocol";
import { launchChild } from "./child.ts";
import { configured } from "./profiles.ts";
import { removeDir, testDaemonPaths, until, within } from "./support.ts";

function receipt(dir: string, id: string) {
  using db = new Database(join(dir, "threads", id, "sessions", "native.sqlite"), { readonly: true });
  return db.query("SELECT pending, session, (SELECT count(*) FROM messages) AS messages FROM receipt").get();
}

// spec: DMN-1729, DMN-1731, DMN-1734
test.each(["sent", "visible", "finished", "refused"] as const)(
  "a native turn after daemon loss at the %s boundary",
  async (point) => {
    const f = configured();
    const contacted = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<void>();
    let sends = 0;
    const gate = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch() {
        sends++;
        contacted.resolve();
        await reply.promise;
        return new Response(null);
      },
    });
    try {
      f.write([{ ...f.codex, command: [...f.codex.command, `gate-${gate.port}`] }]);
      await using before = await launchChild(f.paths);
      const { ui, workspaceId } = before;
      const [profile] = (await ui.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("The crash test requires the scripted app-server.");
      const { id: threadId } = await ui.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full" });
      ui.subscribe(threadTopic(threadId));
      const text = point === "visible" ? "before follow-up" : point === "refused" ? "refuse" : "await receipt";
      const pending = Promise.allSettled([ui.call("thread.prompt", { threadId, text })] as const);
      await within("the scripted provider to observe the turn", contacted.promise);
      const unknown = point === "sent" || point === "visible";
      if (!unknown) reply.resolve();
      if (point !== "sent") {
        const [answer] = await pending;
        if (point === "refused") expect(answer).toMatchObject({ status: "rejected" });
        else {
          expect(answer.status).toBe("fulfilled");
          await until(ui, "the native transcript before the crash", (m) => {
            const state = m.thread(threadId)?.state;
            return !!state?.transcript.length && state.settled === (point === "finished");
          });
        }
      }
      const live = receipt(f.paths.dataDir, threadId);
      expect(live).toMatchObject({ pending: Number(unknown), session: point === "refused" ? null : "thread-native" });
      if (point !== "finished") expect(live).toMatchObject({ messages: Number(point === "visible") });
      await before.crash();
      reply.resolve();
      if (point === "sent") expect((await pending)[0].status).toBe("rejected");
      expect(receipt(f.paths.dataDir, threadId)).toEqual(live);

      await using after = await launchChild(f.paths);
      const again = { threadId, text: "await receipt" };
      if (unknown) {
        const results = await Promise.allSettled([
          after.ui.call("thread.prompt", again),
          after.other.call("thread.prompt", again),
        ]);
        for (const result of results)
          expect(result).toMatchObject({
            status: "rejected",
            reason: { failure: { error: { message: expect.stringContaining("uncertain") } } },
          });
        expect(receipt(f.paths.dataDir, threadId)).toEqual(live);
        expect(sends).toBe(1);
      } else {
        expect(await after.ui.call("thread.prompt", again)).toMatchObject({ agentInvoked: true });
        expect(sends).toBe(2);
      }
    } finally {
      reply.resolve();
      await gate.stop(true);
      removeDir(f.paths);
    }
  },
  30000,
);

// spec: DMN-324, DMN-330, DMN-1370
test("a killed daemon remembers the interrupted job exactly once across two restarts", async () => {
  const paths = testDaemonPaths();
  const workspace = paths.workspaces[0];
  if (!workspace) throw new Error("The job recovery fixture needs a workspace.");
  try {
    mkdirSync(join(workspace, ".omfp"));
    writeFileSync(
      join(workspace, ".omfp", "init.ts"),
      'export default ctx => {ctx.jobs.define("digest", {prompt: {text: "hang", thread: "new"}})}',
    );
    await using before = await launchChild(paths, true);
    const { workspaceId, ui } = before;
    const request = { workspaceId, job: "digest" };
    ui.subscribe(jobsTopic(workspaceId));
    await until(ui, "the job declaration", (m) => m.workspaceJobs.get(workspaceId)?.state.jobs.length === 1);
    const two = await Promise.allSettled([ui.call("jobs.run", request), before.other.call("jobs.run", request)]);
    const runs = two.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
    expect(runs).toHaveLength(1);
    expect(two.find((r) => r.status === "rejected")).toMatchObject({
      reason: { failure: { error: { code: "conflict" } } },
    });
    const run = runs[0];
    if (!run?.threadId) throw new Error("The admitted prompt run must have a thread.");
    const { id, threadId } = run;
    ui.subscribe(threadTopic(threadId));
    await until(ui, "the admitted job message", (m) => m.thread(threadId)?.state.transcript.length === 1);
    const rows = () => {
      using db = new Database(join(paths.dataDir, "omfp.sqlite"), { readonly: true });
      return db.query("SELECT id, thread_id AS threadId, status, ended_at AS endedAt FROM job_runs").all();
    };
    await before.crash();
    expect(rows()).toEqual([{ id, threadId, status: "running", endedAt: null }]);
    await using once = await launchChild(paths, true);
    const saved = await once.ui.call("jobs.runs", request);
    expect(saved.runs).toMatchObject([{ id, threadId, status: "interrupted", endedAt: expect.any(Number) }]);
    const recovered = rows();
    expect(recovered).toEqual([{ id, threadId, status: "interrupted", endedAt: saved.runs[0]?.endedAt }]);
    await once.crash();
    await using twice = await launchChild(paths, true);
    expect(await twice.ui.call("jobs.runs", request)).toEqual(saved);
    expect(rows()).toEqual(recovered);
  } finally {
    removeDir(paths);
  }
}, 30000);
