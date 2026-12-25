// The operations beside the conversation (DMN-1725). Ask through the actual boundary, including a lying host.
import { expect, test } from "bun:test";
import { Conversation } from "../../src/agent/conversation.ts";
import { Operations, Sessions } from "../../src/agent/operations.ts";
import { asking, type Capability, readNotice, readReply, serve } from "../../src/capability.ts";
import { Continuation, readPromptId } from "../../src/contracts.ts";
import { Endpoint } from "../../src/rpc.ts";

// spec: DMN-1814, DMN-1724
test("the private acceptance notice and reply must identify a prompt within the same bound", () => {
  const promptId = "x".repeat(128);
  expect(readReply(Conversation.say, { promptId })).toEqual({ promptId });
  expect(readPromptId(promptId)).toBe(promptId);
  for (const invalid of [null, 3, "", " ", " padded ", "x".repeat(129), { promptId }]) {
    expect(() => readReply(Conversation.say, { promptId: invalid })).toThrow(/invalid reply/i);
    expect(() => readPromptId(invalid)).toThrow(/invalid.*prompt.*worker must stop/i);
    expect(() => new Continuation([invalid])).toThrow(/invalid.*continuation/i);
  }
});

// spec: DMN-1813, DMN-1724
test("native continuations own a bounded set of unique pending IDs", () => {
  const source = Array.from({ length: 64 }, (_, i) => `prompt-${i}`);
  const pending = new Continuation(source);
  source[0] = "changed";
  expect(pending.has("prompt-0")).toBe(true);
  expect(pending.has("changed")).toBe(false);
  for (const invalid of [null, [], [""], [42], ["a", "a"], ["x".repeat(129)], [...source, "extra"]]) {
    expect(() => new Continuation(invalid)).toThrow(/invalid.*continuation/i);
  }
});

// spec: ARC-013
test("only the supervisor can publish a process change, including when a worker sends plausible state", () => {
  expect(() => readNotice({ kind: "process", state: { state: "stopped" } })).toThrow(
    /invalid event.*worker must stop/i,
  );
  const notice = readNotice({ kind: "agent", event: { type: "agent_start" }, state: { state: "stopped" } });
  expect(notice).toEqual({ kind: "pi", event: { type: "agent_start" } });
});

// spec: DMN-1725
test("the optional requests are unique and every answer must pass its own decoder", async () => {
  const requests = Object.values(Operations);
  expect(new Set(requests.map(({ name }) => name)).size).toBe(22);
  const all: Capability = Operations;
  for (const [key, request] of Object.entries(all)) {
    const client = asking({ operation: request }, async () => "wrong");
    await expect(client.operation(null)).rejects.toMatchObject({
      code: "internal",
      details: { effect: "unknown" },
    });
    expect(request.name, key).not.toBe("");
  }
});

// spec: DMN-1725
test("a host cannot replace a thread's state or a model's cost with an unchecked reply", async () => {
  const client = asking(Operations, async (name) => {
    switch (name) {
      case "models.current":
        return { model: null, thinkingLevel: "off", settled: false, process: "failed" };
      case "session.facts":
        return {
          sessionId: "s",
          sessionFile: null,
          messageCount: 0,
          model: null,
          thinkingLevel: "off",
          usage: { cost: "unknown", tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        };
      case "mcp.servers":
        return { search: { state: "invented" } };
      case "session.title":
        return { title: null };
      case "session.tree":
        return { tree: [{ entry: { id: "fake" }, children: [] }], leafId: null };
      default:
        throw new Error("Unplanned request");
    }
  });
  expect(await client.current(null)).toEqual({ model: null, thinkingLevel: "off" });
  expect(await client.title({ context: "" })).toEqual({ title: null });
  await expect(client.facts(null)).rejects.toMatchObject({ code: "internal" });
  await expect(client.servers({})).rejects.toMatchObject({ code: "internal" });
  await expect(client.tree(null)).rejects.toMatchObject({ code: "internal" });
});

// spec: DMN-1725
test("a malformed selector cannot broaden a command and a long conversation tree keeps every entry", async () => {
  const caller: Endpoint = new Endpoint({ postMessage: (frame) => worker.receive(frame) });
  const worker: Endpoint = new Endpoint({ postMessage: (frame) => caller.receive(frame) });
  let calls = 0;
  serve(
    worker,
    { label: Sessions.label },
    {
      label: async () => {
        calls++;
        return null;
      },
    },
  );
  await expect(caller.call("session.label", { label: "missing selector" })).rejects.toMatchObject({
    code: "bad_request",
  });
  expect(calls).toBe(0);
  await caller.call("session.label", { entryId: "id" });
  expect(calls).toBe(1);

  let children: unknown[] = [];
  for (let i = 199; i >= 0; i--) {
    children = [
      {
        entry: { type: "custom", id: String(i), parentId: i ? String(i - 1) : null, timestamp: "now", extra: i },
        label: undefined,
        children,
      },
    ];
  }
  const client = asking(Operations, async () => ({ tree: children, leafId: "199" }));
  const history = await client.tree(null);
  expect(children).toEqual(history.tree);
  expect(history.leafId).toBe("199");
});
