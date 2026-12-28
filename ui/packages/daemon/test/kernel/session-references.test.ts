/** Shared references over the native provider, stdio bridge and a cold journal (AGT-555). */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { messageAnchor, messageText, threadLinkUrl } from "@omfp/core";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import { configured } from "./profiles.ts";
import { client, removeDir, until } from "./support.ts";

// spec: AGT-555, DMN-1738, UI-2145
test.each(["codex", "claude", "antigravity"] as const)(
  "%s can read a shared reply or chat from a stopped session only within the current grant and turn",
  async (kind) => {
    const f = configured();
    const profile = { ...f[kind], tools: "omfp", workspaces: f.paths.workspaces };
    f.write([profile]);
    let t = await f.launch();
    let c = client(t.daemon);
    try {
      const [alpha, beta] = (await c.call("workspaces.list", {})).workspaces;
      if (!alpha || !beta) throw new Error("Sharing needs two test workspaces");
      async function create(workspaceId: string, prompt: string) {
        const [grant] = (await c.call("harnesses.list", { workspaceId })).profiles;
        if (!grant) throw new Error("Missing the test account for this workspace");
        const { id } = await c.call("harnesses.create", { workspaceId, offer: grant.offer, access: "full", prompt });
        c.subscribe(threadTopic(id));
        await until(c, "settled initial prompt", (m) => {
          const state = m.thread(id)?.state;
          return !!state?.settled && state.transcript.length >= 2;
        });
        return id;
      }
      const source = await create(alpha.id, "native-agent");
      const transcript = c.model.thread(source)?.state.transcript ?? [];
      expect(transcript).toHaveLength(4);
      const anchor = messageAnchor(transcript, 3);
      if (!anchor) throw new Error("Expected the reply to have a message anchor");
      const single = threadLinkUrl(source, anchor);
      const whole = threadLinkUrl(source);
      c.close();
      await t.stop();
      t = await f.launch();
      c = client(t.daemon);
      c.subscribe(INDEX_TOPIC);
      const recipient = await create(beta.id, `tool:session ${single}`);
      const answer = () => {
        const last = c.model.thread(recipient)?.state.transcript.at(-1)?.message;
        return last && messageText(last);
      };
      const reply = { role: "assistant", text: "started" };
      expect(answer()).toBe(JSON.stringify({ messages: [reply] }));
      const ask = async (target: string) => {
        const count = c.model.thread(recipient)?.state.transcript.length ?? 0;
        await c.call("thread.prompt", { threadId: recipient, text: `tool:session ${target}` });
        await until(c, "a complete session read attempt", (m) => {
          const state = m.thread(recipient)?.state;
          return !!state?.settled && state.transcript.length >= count + 2;
        });
        return answer();
      };
      expect(await ask(whole)).toBe(JSON.stringify({ messages: [{ role: "user", text: "native-agent" }, reply] }));
      expect(await ask(source)).toBe("declined");
      expect(await ask(`${whole}#message=u-0-7`)).toBe("declined");
      expect(await ask(`${whole}#message=broken`)).toBe("declined");
      expect(await ask(threadLinkUrl(recipient))).toBe("declined");
      expect(c.model.index.threads.get(source)?.process.state).toBe("stopped");
      f.write([{ ...profile, workspaces: f.paths.workspaces.slice(1) }]);
      expect(await ask(single)).toBe("declined");
      f.write([profile]);
      expect(await ask(single)).toBe(JSON.stringify({ messages: [reply] }));
      await c.call("threads.delete", { threadId: source });
      expect(await ask(single)).toBe("declined");
    } finally {
      c.close();
      await t.stop();
      removeDir(t);
    }
  },
  30000,
);

// spec: AGT-555, DMN-1738
test("a supervised read obeys hooks, a single approval and the source grant at delivery", async () => {
  const f = configured();
  const [alphaPath, betaPath] = f.paths.workspaces;
  if (!alphaPath || !betaPath) throw new Error("This test needs two workspaces");
  const account = { ...f.claude, access: "supervised", tools: "omfp", workspaces: [alphaPath, betaPath] };
  f.write([f.codex, account]);
  const dir = join(betaPath, ".omfp");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "init.ts"),
    `export default ctx => {
    ctx.on("tool/before",({tool,args})=>tool==="session_read" ?
      (args.reference.includes("#") ? "deny" : {ask:"Share cited text?"}) : undefined);
  }`,
  );
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const [alpha, beta] = (await c.call("workspaces.list", {})).workspaces;
    if (!alpha || !beta) throw new Error("Missing test workspaces");
    const sourceProfile = (await c.call("harnesses.list", { workspaceId: alpha.id })).profiles.find(
      (p) => p.identity.kind === "codex",
    );
    const [receiverProfile] = (await c.call("harnesses.list", { workspaceId: beta.id })).profiles;
    if (!sourceProfile || !receiverProfile) throw new Error("Missing test profiles");
    const { id: source } = await c.call("harnesses.create", {
      workspaceId: alpha.id,
      offer: sourceProfile.offer,
      access: "full",
      prompt: "native-agent",
    });
    c.subscribe(threadTopic(source));
    await until(
      c,
      "saved reply",
      (m) => m.thread(source)?.state.transcript.length === 4 && m.thread(source)?.state.settled === true,
    );
    const anchor = messageAnchor(c.model.thread(source)?.state.transcript ?? [], 3);
    if (!anchor) throw new Error("Missing saved reply");
    const { id } = await c.call("harnesses.create", {
      workspaceId: beta.id,
      offer: receiverProfile.offer,
      access: "supervised",
      prompt: `tool:read ${threadLinkUrl(source, anchor)}`,
    });
    c.subscribe(threadTopic(id));
    const settled = async (count: number) => {
      await until(
        c,
        "a decision on the shared session",
        (m) => m.thread(id)?.state.transcript.length === count && m.thread(id)?.state.settled === true,
      );
      const result = c.model.thread(id)?.state.transcript.at(-1)?.message;
      return result && messageText(result);
    };
    expect(await settled(2)).toBe("declined");
    const uri = threadLinkUrl(source);
    async function decide(confirmed: boolean, revoke = false) {
      await c.call("thread.prompt", { threadId: id, text: `tool:read ${uri}` });
      await until(c, "explicit approval for this reference", (m) => m.thread(id)?.state.interactions.length === 1);
      const question = c.model.thread(id)?.state.interactions[0];
      expect(question).toMatchObject({
        method: "confirm",
        message: `Share cited text?\n${JSON.stringify({ reference: uri })}`,
      });
      if (revoke) f.write([f.codex, { ...account, workspaces: [betaPath] }]);
      await c.call("interaction.respond", { threadId: id, interactionId: question?.id ?? "", response: { confirmed } });
    }
    await decide(false);
    expect(await settled(4)).toBe("declined");
    await decide(true, true);
    expect(await settled(6)).toBe("declined");
    f.write([f.codex, account]);
    await decide(true);
    expect(await settled(8)).toBe(
      JSON.stringify({
        messages: [
          { role: "user", text: "native-agent" },
          { role: "assistant", text: "started" },
        ],
      }),
    );
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
}, 20000);
