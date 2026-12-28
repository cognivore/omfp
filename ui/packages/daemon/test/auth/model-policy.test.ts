/** Which models Pi may run, and which one a new thread starts with, from pi's own files in a temporary profile. */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, normalizeContext } from "@earendil-works/pi-ai";
import { STORED_CHOICE_METHOD, type StoredModelChoice } from "../../src/agent/model-choice.ts";
import type { ModelChoice } from "../../src/contracts.ts";
import type { ThreadHostContext } from "../../src/pi/feature.ts";
import { isModelBlocked, models, requireUsableModel } from "../../src/pi/features/models.ts";
import { createModelRuntime, DEFAULT_MODEL, extraProviders, usableModels } from "../../src/pi/models.ts";
import { createThreadSession } from "../../src/pi/session.ts";
import { Endpoint } from "../../src/rpc.ts";
import { AgentTelemetry } from "../../src/telemetry/agent.ts";
import { PiSandbox } from "../thread/support.ts";

let sandbox: PiSandbox;
let agentDir: string;

beforeEach(() => {
  sandbox = new PiSandbox();
  agentDir = sandbox.init("unused").agentDir;
  mkdirSync(agentDir, { recursive: true });
});

afterEach(() => {
  sandbox.dispose();
});

function write(file: string, value: unknown): void {
  writeFileSync(join(agentDir, file), JSON.stringify(value));
}

const key = (value: string) => ({ type: "api_key", key: value });

async function start(model: ModelChoice, stored: StoredModelChoice | null = null) {
  const init = { ...sandbox.init("unused"), model };
  const host: ThreadHostContext = {
    init,
    endpoint: new Endpoint({ postMessage: () => {} }),
    emit: () => {},
    callKernel: async (method) => {
      expect(method).toBe(STORED_CHOICE_METHOD);
      return stored;
    },
    session: () => session,
    telemetry: new AgentTelemetry(
      init,
      () => undefined,
      () => [],
    ),
  };
  const { session } = await createThreadSession(host, [models]);
  await models.attach?.(host);
  return { session, host };
}

const FALLBACK: ModelChoice = { ...DEFAULT_MODEL, fallback: true };

// spec: DMN-2040
test("a new thread starts with the default model saved in pi's settings", async () => {
  write("auth.json", { anthropic: key("a"), zai: key("z") });
  write("settings.json", { defaultProvider: "zai", defaultModel: "glm-5.4" });
  const { session } = await start(FALLBACK);
  expect(session.model).toMatchObject({ provider: "zai", id: "glm-5.4" });
  session.dispose();
});

// spec: DMN-2040
test("without a saved default pi picks a model of the provider it is configured with", async () => {
  write("auth.json", { zai: key("z") });
  const { session } = await start(FALLBACK);
  expect(session.model?.provider).toBe("zai");
  session.dispose();
});

// spec: DMN-2040
test("a saved default pi cannot use gives way to a configured provider", async () => {
  write("auth.json", { zai: key("z") });
  write("settings.json", { defaultProvider: "google", defaultModel: "gemini-4-argon" });
  const { session } = await start(FALLBACK);
  expect(session.model?.provider).toBe("zai");
  session.dispose();
});

// spec: DMN-2040
test("--model wins over pi's settings, and without any login the fallback model stays", async () => {
  write("settings.json", { defaultProvider: "zai", defaultModel: "glm-5.4" });
  const none = await start(FALLBACK);
  expect(none.session.model).toMatchObject(DEFAULT_MODEL);
  none.session.dispose();
  write("auth.json", { zai: key("z") });
  const pinned = await start({ provider: "zai", id: "glm-5.3" });
  expect(pinned.session.model).toMatchObject({ provider: "zai", id: "glm-5.3" });
  pinned.session.dispose();
});

// spec: DMN-2041
test("Google's providers have no models and no sign-in, even with a key stored or in the environment", async () => {
  const saved = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = "from-the-environment";
  try {
    write("auth.json", { google: key("g"), "google-vertex": key("v"), "google-ai-ultra": key("u") });
    const runtime = await createModelRuntime(agentDir);
    expect(await usableModels(runtime)).toEqual([]);
    for (const id of ["google", "google-vertex", "google-ai-ultra"]) {
      expect(runtime.getAllModels(id)).toEqual([]);
      expect(await runtime.checkAuth(id)).toBeUndefined();
      expect(runtime.getProvider(id)?.auth.oauth).toBeUndefined();
      expect(runtime.getProvider(id)?.auth.apiKey?.login).toBeUndefined();
    }
    expect(runtime.getModel("google", "gemini-4-argon")).toBeUndefined();
    // A key stored before can still be removed.
    await runtime.logout("google");
    expect((await runtime.listCredentials()).map(({ providerId }) => providerId)).not.toContain("google");
  } finally {
    if (saved === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = saved;
  }
});

// spec: DMN-2118
test("Pi cannot offer or sign into Antigravity under native, declared or reseller names", async () => {
  write("auth.json", { "google-antigravity": key("unused") });
  const custom = fauxProvider({ provider: "google-antigravity", models: [{ id: "claude" }] });
  extraProviders.add(custom.provider);
  try {
    const baseUrl = "http://127.0.0.1:1";
    const runtime = await createModelRuntime(agentDir, [
      { id: "agy", baseUrl, models: [{ id: "claude" }] },
      { id: "Antigravity", baseUrl, models: [{ id: "claude" }] },
      {
        id: "local",
        baseUrl,
        models: [{ id: "agy/claude" }, { id: "alias", name: "Antigravity Claude" }, { id: "strategy" }],
      },
    ]);
    expect(runtime.getAllModels("google-antigravity")).toEqual([]);
    expect(await runtime.checkAuth("google-antigravity")).toBeUndefined();
    expect(runtime.getProvider("google-antigravity")?.auth.oauth).toBeUndefined();
    expect(runtime.getProvider("google-antigravity")?.auth.apiKey?.login).toBeUndefined();
    expect(runtime.getModel("google-antigravity", "claude")).toBeUndefined();
    const blocked = runtime.getProvider("google-antigravity");
    const stale = custom.getModel();
    if (!blocked) throw new Error("The blocked Pi provider must still permit removal of a saved key.");
    const context = normalizeContext({ messages: [] });
    expect(() => blocked.stream(stale, context)).toThrow(/Nothing was sent/);
    expect(() => blocked.streamSimple(stale, context)).toThrow(/Nothing was sent/);
    expect(runtime.getProvider("agy")).toBeUndefined();
    expect(runtime.getProvider("Antigravity")).toBeUndefined();
    expect(runtime.getModels("local").map(({ id }) => id)).toEqual(["strategy"]);
    await runtime.logout("google-antigravity");
    expect((await runtime.listCredentials()).map(({ providerId }) => providerId)).not.toContain("google-antigravity");
  } finally {
    extraProviders.delete(custom.provider);
  }
});

// spec: DMN-2041
test("Gemini models of other providers are left out, their other models stay", async () => {
  write("auth.json", { openrouter: key("o") });
  const custom = fauxProvider({
    provider: "reseller",
    models: [{ id: "vendor/gemini-9" }, { id: "plain", name: "Gemini in disguise" }, { id: "other" }],
  });
  custom.setResponses([fauxAssistantMessage("unused")]);
  extraProviders.add(custom.provider);
  try {
    const runtime = await createModelRuntime(agentDir, [
      { id: "local", baseUrl: "http://127.0.0.1:1", models: [{ id: "gemini-local" }, { id: "llama" }] },
    ]);
    const all = runtime.getProviders().flatMap((provider) => runtime.getAllModels(provider.id));
    expect(all.filter(({ id, name }) => /gemini/i.test(`${id} ${name}`))).toEqual([]);
    expect(runtime.getModels("reseller").map(({ id }) => id)).toEqual(["other"]);
    expect(runtime.getModels("local").map(({ id }) => id)).toEqual(["llama"]);
    const usable = await usableModels(runtime);
    expect(usable.some(({ provider }) => provider === "openrouter")).toBe(true);
  } finally {
    extraProviders.delete(custom.provider);
  }
});

// spec: DMN-2118
test("a saved agy provider blocks Pi even when another account could answer", async () => {
  write("auth.json", { zai: key("z") });
  const { session, host } = await start(FALLBACK, {
    provider: "google-antigravity",
    modelId: "claude",
    thinkingLevel: null,
  });
  try {
    expect(() => requireUsableModel(host)).toThrow(/google-antigravity\/claude/);
  } finally {
    session.dispose();
  }
});

// spec: DMN-2118
test("a direct Pi pin for agy cannot run or silently use a configured alternative", async () => {
  write("auth.json", { zai: key("z") });
  const { session, host } = await start({ provider: "agy", id: "claude" });
  try {
    expect(() => requireUsableModel(host)).toThrow(/agy\/claude/);
  } finally {
    session.dispose();
  }
});

// spec: DMN-2041, DMN-2118
test.each([
  ["google", "gemini-4-argon"],
  ["google-antigravity", "claude"],
  ["agy", "claude"],
  ["local", "antigravity/claude"],
] as const)(
  "a Pi thread that used %s/%s stays readable and blocked without switching models",
  async (provider, model) => {
    write("auth.json", { zai: key("z") });
    const first = await start(FALLBACK);
    const manager = first.session.sessionManager;
    manager.appendModelChange(provider, model);
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "before" }], timestamp: 1 });
    manager.appendMessage({
      ...fauxAssistantMessage("answer"),
      provider,
      model,
    });
    first.session.dispose();
    const init = sandbox.init("unused");
    const host: ThreadHostContext = {
      init: { ...init, model: FALLBACK },
      endpoint: new Endpoint({ postMessage: () => {} }),
      emit: () => {},
      callKernel: async () => null,
      session: () => session,
      telemetry: new AgentTelemetry(
        init,
        () => undefined,
        () => [],
      ),
    };
    const { session, ready } = await createThreadSession(host, [models]);
    await models.attach?.(host);
    expect(ready.resumed).toBe(true);
    expect(isModelBlocked(host)).toBe(true);
    expect(() => requireUsableModel(host)).toThrow(/not usable/);
    expect(session.messages.some(({ role }) => role === "user")).toBe(true);
    session.dispose();
  },
);
