/** DMN-051, DMN-1736, DMN-1770. Race real window clients while a scripted
 * native turn waits for an answer. Count effects in the workspace host. */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { threadTopic } from "@omfp/protocol";
import { configured } from "./profiles.ts";
import { client, removeDir, until } from "./support.ts";

const original = `
  const version = "Original";
  ctx.methods.define("reviewVersion", () => version);
  ctx.methods.define("reviews", () => globalThis.reviews ?? []);
  ctx.agents.tool({
    name: "review", description: version,
    parameters: { type: "object", properties: { value: { type: "string" } }, required: ["value"] },
    run({value}) {
      globalThis.reviews = [...(globalThis.reviews ?? []), value];
      return {content: [{type: "text", text: version + " reviewed"}]};
    }
  });`;

// spec: DMN-051, DMN-1736, DMN-1770
test.each(["unchanged", "disagree", "restored", "retired"] as const)(
  "two windows resolve a pending workspace call once (%s)",
  async (change) => {
    const f = configured();
    f.write([{ ...f.claude, access: "supervised", tools: "omfp" }]);
    const t = await f.launch();
    const left = client(t.daemon, { name: "left" });
    const right = client(t.daemon, { name: "right" });
    try {
      const [work] = (await left.call("workspaces.list", {})).workspaces;
      if (!work) throw new Error("The temporary workspace did not start.");
      const workspaceId = work.id;
      const dir = join(t.dir, "alpha", ".omfp");
      mkdirSync(dir, { recursive: true });
      const install = async (code: string) => {
        writeFileSync(join(dir, "init.ts"), `export default ctx => { ${code} }`);
        const reload = await right.call("workspaces.reload_init", { workspaceId });
        expect(reload.workspaces[0]?.errors).toEqual([]);
      };
      await install(original);
      const [profile] = (await left.call("harnesses.list", { workspaceId })).profiles;
      if (!profile) throw new Error("The scripted workspace profile is missing.");
      const { id } = await left.call("harnesses.create", {
        workspaceId,
        offer: profile.offer,
        access: "supervised",
        prompt: "tool:review",
      });
      const windows = [left, right];
      for (const window of windows) window.subscribe(threadTopic(id));
      await Promise.all(
        windows.map((c) => until(c, "the same question", (m) => m.thread(id)?.state.interactions.length === 1)),
      );
      const interactionId = left.model.thread(id)?.state.interactions[0]?.id;
      if (!interactionId) throw new Error("No pending question in the first window.");
      expect(right.model.thread(id)?.state.interactions[0]?.id).toBe(interactionId);
      if (change === "restored") {
        const version = () => right.call("workspace.call", { workspaceId, method: "reviewVersion" });
        expect(await version()).toBe("Original");
        await install(original.replace("Original", "Replacement"));
        expect(await version()).toBe("Replacement");
        await install(original);
        expect(await version()).toBe("Original");
      }
      if (change === "retired") f.write([]);
      const answers = await Promise.allSettled(
        windows.map((c) =>
          c.call("interaction.respond", {
            threadId: id,
            interactionId,
            response: { confirmed: c === left || change !== "disagree" },
          }),
        ),
      );
      expect(answers.filter((a) => a.status === "fulfilled")).toHaveLength(1);
      expect(answers.find((a) => a.status === "rejected")).toMatchObject({
        reason: { failure: { error: { code: "already_resolved" } } },
      });
      const approved = change === "unchanged" || (change === "disagree" && answers[0]?.status === "fulfilled");
      for (const c of windows) {
        await until(c, "the final tool reply", (m) => m.thread(id)?.state.settled === true);
        const state = c.model.thread(id)?.state;
        expect(state?.interactions).toEqual([]);
        expect(JSON.stringify(state?.transcript.at(-1))).toContain(approved ? "reviewed" : "declined");
      }
      const effects = () => left.call("workspace.call", { workspaceId, method: "reviews" });
      expect(await effects()).toEqual(approved ? ["tested"] : []);
      if (change === "restored") {
        await left.call("thread.prompt", { threadId: id, text: "tool:review" });
        await until(left, "a new review", (m) => m.thread(id)?.state.interactions.length === 1);
        const fresh = left.model.thread(id)?.state.interactions[0]?.id;
        if (!fresh) throw new Error("The new review did not ask a question.");
        expect(fresh).not.toBe(interactionId);
        await left.call("interaction.respond", { threadId: id, interactionId: fresh, response: { confirmed: true } });
        await until(left, "a completed new review", (m) => m.thread(id)?.state.settled === true);
        expect(await effects()).toEqual(["tested"]);
      }
    } finally {
      left.close();
      right.close();
      await t.stop();
      removeDir(t);
    }
  },
  20000,
);
