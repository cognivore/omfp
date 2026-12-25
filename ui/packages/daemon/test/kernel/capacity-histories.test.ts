/** DMN-1753, DMN-1757, AGT-531. Two independent coordinators see one
 * idle worker. Gate each assignment after its offer and before delivery. */
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { join } from "node:path";
import { swarmStatus, threadTopic } from "@omfp/protocol";
import { exchange } from "../../src/peer/channel.ts";
import type { Command } from "../../src/peer/protocol.ts";
import { enroll, permitWorker } from "./enrolled.ts";
import { configured, waitFor } from "./profiles.ts";
import { client, removeDir, type TestDaemon, until, within } from "./support.ts";
import { wire } from "./wire.ts";

async function coordinator(node: string, target: () => TestDaemon) {
  const local = configured();
  local.write([local.claude], node);
  const source = await local.launch();
  const ui = client(source.daemon);
  const grant = permitWorker(target(), node);
  const held = Promise.withResolvers<Command>();
  const release = Promise.withResolvers<void>();
  const link = wire(
    () => target().daemon.port,
    (cmd) => {
      held.resolve(cmd);
      return release.promise;
    },
  );
  const peer = { ...grant.outgoing(target(), source.workspaces[0]), origin: link.origin };
  enroll(source, [peer], []);
  return {
    ui,
    incoming: grant.incoming,
    release: release.resolve,
    async start(goal: string) {
      const [workspace] = (await ui.call("workspaces.list", {})).workspaces;
      if (!workspace) throw new Error(`The ${node} coordinator did not open its project.`);
      const workspaceId = workspace.id;
      const [seat] = (await ui.call("swarms.offers", { workspaceId })).profiles;
      if (!seat || seat.busy) throw new Error(`The ${node} coordinator did not see the initial free slot.`);
      const { runId } = await ui.call("swarms.start", {
        version: 1,
        workspaceId,
        requestId: "shared",
        access: "full",
        slots: 1,
        depth: 0,
        retries: 0,
        pool: [{ name: seat.identity.id, offer: seat.offer }],
        tasks: [{ id: "lead", goal, on: seat.identity.id }],
      });
      const packet = await within(`the ${node} assignment`, held.promise, () => link.actions().join(","));
      return { workspaceId, runId, repeat: () => exchange(grant.outgoing(target()), node, packet) };
    },
    async [Symbol.asyncDispose]() {
      release.resolve();
      ui.close();
      await link.close();
      await source.stop();
      removeDir(source);
    },
  };
}

function counts(t: TestDaemon) {
  using db = new Database(join(t.dataDir, "omfp.sqlite"), { readonly: true });
  return db.query("SELECT count(*) AS admitted, sum(active) AS active FROM swarms").get();
}

// spec: DMN-1753, DMN-1757, DMN-1758, AGT-531, AGT-540
test.each([0, 1, 2, 3])(
  "two coordinators racing for one remote account, seed %i",
  async (seed) => {
    const receiver = configured();
    let worker = await receiver.launch();
    let monitor = client(worker.daemon);
    try {
      await using east = await coordinator("east", () => worker);
      await using west = await coordinator("west", () => worker);
      enroll(worker, [], [east.incoming, west.incoming]);
      const winner = seed & 1 ? east : west;
      const loser = seed & 1 ? west : east;
      const [a, b] = await Promise.all([winner.start("wait"), loser.start("report")]);
      winner.release();
      // Read the receiver's actual thread before letting the other packet through.
      const [workspace] = (await monitor.call("workspaces.list", {})).workspaces;
      if (!workspace) throw new Error("Missing receiver project.");
      const received = async () => {
        const deadline = performance.now() + 5000;
        do {
          const [thread] = (await monitor.call("threads.list", {})).threads;
          if (thread) return thread.id;
        } while (performance.now() < deadline);
        throw new Error("The first worker never received a thread.");
      };
      const threadId = await received();
      monitor.subscribe(threadTopic(threadId));
      await until(monitor, "the only worker to start", (m) => m.thread(threadId)?.state.settled === false);
      loser.release();
      const blocked = await waitFor(loser.ui, b.runId, (r) => swarmStatus(r) === "blocked");
      expect(blocked.jobs[0]).toMatchObject({ attempt: 1, refusals: 1, step: { reason: "busy" } });
      expect(await a.repeat()).toEqual({ kind: "working" });
      expect(counts(worker)).toEqual({ admitted: 1, active: 1 });
      await winner.ui.call("swarms.control", { action: "stop", runId: a.runId });
      await waitFor(winner.ui, a.runId, (r) => swarmStatus(r) === "stopped");
      if (seed & 2) {
        monitor.close();
        await worker.stop();
        worker = await receiver.launch();
        monitor = client(worker.daemon);
      }
      expect(await b.repeat()).toEqual({ kind: "busy" });
      expect(await a.repeat()).toEqual({ kind: "stopped" });
      expect(counts(worker)).toEqual({ admitted: 1, active: 0 });
      expect((await monitor.call("threads.list", {})).threads.map((t) => t.id)).toEqual([threadId]);
      // A genuinely new attempt should still be able to claim the released slot.
      await loser.ui.call("swarms.offers", { workspaceId: b.workspaceId });
      await loser.ui.call("swarms.control", { action: "resume", runId: b.runId });
      const final = await waitFor(loser.ui, b.runId, (r) => swarmStatus(r) === "done");
      expect(final.jobs[0]).toMatchObject({ attempt: 2, refusals: 1, step: { text: "started" } });
      expect(counts(worker)).toEqual({ admitted: 2, active: 0 });
      expect((await monitor.call("swarms.list", { workspaceId: workspace.id })).runs).toHaveLength(2);
    } finally {
      monitor.close();
      await worker.stop();
      removeDir(worker);
    }
  },
  30000,
);
