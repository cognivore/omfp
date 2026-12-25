/** UI-2030..UI-2032. What a page says to the phone app around it and answers it. */
import { afterEach, expect, test } from "bun:test";
import { CallError } from "@omfp/client";
import type { HarnessOption } from "@omfp/protocol";
import { act, cleanup, waitFor } from "@testing-library/react";
import { PhoneApp } from "../../src/frame/phone-app.tsx";
import type { Place } from "../../src/frame/servers.tsx";
import { SPREAD } from "../../src/sdk/index.ts";
import { type AppRequest, appAround, pageForApp } from "../../src/sdk/phone-app.ts";
import { FakeClient, renderWithHost, testHost } from "../support/host.tsx";

afterEach(cleanup);

const full = {
  identity: {
    id: "Bold",
    node: "far",
    kind: "claude",
    account: "own",
    access: "full",
    tools: "native",
    checksLogin: false,
  },
  offer: "b".repeat(64),
} as HarnessOption;
const lost = new CallError({ kind: "connection_lost" });
const closed = new CallError({ kind: "closed" });

function page(key?: string, answerMs = 40) {
  const reached: (string | undefined)[] = [];
  const left: string[] = [];
  const client = new FakeClient();
  const made = pageForApp({
    reach: (server) => {
      reached.push(server);
      return { call: client.call.bind(client) as never, close: () => void left.push(server ?? "") };
    },
    carry: async (threadId) => ({ threadId }),
    go: () => {},
    label: ({ id }) => id,
    key,
    silent: "quiet",
    answerMs,
    startMs: 40,
  });
  return { client, reached, left, made };
}
const request = { project: "atlas", offer: full.offer, access: "full", prompt: "build" };

// spec: UI-2030
test("the page finds the app around it, and a browser has none", () => {
  const said: AppRequest[] = [];
  const handler = { postMessage: (message: AppRequest) => said.push(message) };
  appAround({ webkit: { messageHandlers: { omfp: handler } } })?.({ kind: "servers" });
  expect(said).toEqual([{ kind: "servers" }]);
  expect(appAround({})).toBeUndefined();
  expect(appAround({ webkit: { messageHandlers: {} } })).toBeUndefined();
});

// spec: UI-2030, UI-2031
test("starting work on several servers is handed to the app, with the chat's name and project only", async () => {
  const said: AppRequest[] = [];
  const place: Place = {
    server: undefined,
    go: () => {},
    reach: () => ({ call: new FakeClient().call as never, close: () => {} }),
    app: (message) => void said.push(message),
  };
  const shown = renderWithHost(<PhoneApp place={place} />, testHost());
  act(() => shown.client.connected());
  shown.flush();
  await waitFor(() => expect(window.omfpApp).toBeDefined());
  act(() => shown.host.window.set(SPREAD, {}));
  await waitFor(() => expect(said).toEqual([{ kind: "work" }]));
  expect(shown.host.window.get(SPREAD)).toBeUndefined();
  shown.view.unmount();
  expect(window.omfpApp).toBeUndefined();
});

// spec: UI-2031
test("the app reads servers, projects and accounts, and every connection is closed again", async () => {
  const { client, reached, left, made } = page();
  client.answers.set("servers.list", () => ({
    servers: [{ name: "dune", origin: "https://dune.example", state: "unreachable", accounts: [] }],
  }));
  client.answers.set("workspaces.list", () => ({
    workspaces: [
      { id: "1", name: "Atlas" },
      { id: "2", name: "b" },
    ],
  }));
  client.answers.set("harnesses.list", () => ({ profiles: [full] }));
  expect(await made.servers()).toEqual([
    { name: null, away: false },
    { name: "dune", away: true },
  ]);
  expect((await made.projects("dune", "atlas")).likely).toBe("1");
  expect((await made.projects(null, null)).likely).toBeNull();
  expect(await made.accounts(null, "1")).toEqual([{ offer: full.offer, access: "full", label: "Bold" }]);
  expect(reached).toEqual([undefined, "dune", undefined, undefined]);
  expect(left).toHaveLength(4);
  expect(await made.chat("t1")).toBe('{"threadId":"t1"}');
});

// spec: UI-2031
test("a server that says nothing is told apart from one that refused and one that may have started", async () => {
  const { client, made } = page();
  await expect(made.projects(null, null)).rejects.toThrow("quiet");
  expect(await made.start(request)).toEqual({ kind: "unknown" });
  const refused = made.start(request);
  client
    .callsTo("harnesses.create")[1]
    ?.reject(new CallError({ kind: "daemon", error: { code: "conflict", message: "This account changed" } }));
  expect(await refused).toMatchObject({ kind: "failed", why: expect.stringContaining("This account changed") });
  const cut = made.start(request);
  client.callsTo("harnesses.create")[2]?.reject(lost);
  expect(await cut).toEqual({ kind: "unknown" });
  client.answers.set("harnesses.receive", () => ({ id: "t9" }));
  expect(await made.start({ ...request, on: "dune", chat: '{"a":1}' })).toEqual({ kind: "started", threadId: "t9" });
  expect(client.callsTo("harnesses.receive")[0]?.params).toEqual({
    workspaceId: "atlas",
    offer: full.offer,
    access: "full",
    prompt: "build",
    chat: { a: 1 },
  });
  await expect(made.start({ ...request, access: "root" })).rejects.toThrow();
});

// spec: UI-2032
test("leaving takes the key back and says so only when the server confirms it", async () => {
  expect(await page().made.leave()).toBe(false);
  const plain = page("abcdefgh");
  plain.client.answers.set("access.remove", () => ({}));
  expect(await plain.made.leave()).toBe(true);
  expect(plain.client.callsTo("access.remove")[0]?.params).toEqual({ id: "abcdefgh" });

  const cutWith = async (then: (client: FakeClient) => void) => {
    const { client, made } = page("abcdefgh", 2_000);
    const answer = made.leave();
    client.callsTo("access.remove")[0]?.reject(lost);
    await waitFor(() => expect(client.callsTo("access.list")).toHaveLength(1));
    then(client);
    return answer;
  };
  expect(await cutWith((client) => client.callsTo("access.list")[0]?.reject(closed))).toBe(true);
  expect(await cutWith((client) => client.callsTo("access.list")[0]?.resolve({ apps: [{ id: "abcdefgh" }] }))).toBe(
    false,
  );
  expect(await page("abcdefgh").made.leave()).toBe(false);
});
