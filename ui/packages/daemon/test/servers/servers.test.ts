// Opening another server as its owner (D-46): two real daemons on loopback, the client talking to the second one only
// through the first.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { PairedApps, PROTOCOL_VERSION, pairLink, parsePairLink, SERVER_SOCKET } from "@omfp/protocol";
import { type Client, connect, webSocketConnector } from "../../../client/src/index.ts";
import { nameFor } from "../../src/servers/book.ts";
import { CLOSE_SERVER_AWAY } from "../../src/servers/relay.ts";
import { configured } from "../kernel/profiles.ts";
import {
  client,
  RawSocket,
  removeDir,
  type TestDaemon,
  type TestDaemonPaths,
  testDaemon,
  testDaemonPaths,
  until,
} from "../kernel/support.ts";

const running: TestDaemon[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const open of clients.splice(0)) open.close();
  for (const daemon of running.splice(0)) {
    await daemon.stop();
    removeDir(daemon);
  }
});

async function started(paths?: TestDaemonPaths, port?: number): Promise<TestDaemon> {
  const made = await testDaemon(port === undefined ? {} : { port, token: "far-token" }, paths);
  running.push(made);
  return made;
}
const origin = ({ daemon }: TestDaemon) => `http://127.0.0.1:${daemon.port}`;
/** What every test daemon calls itself: this computer's name. */
const DUNE = nameFor(hostname(), []);
const link = async (daemon: TestDaemon) => pairLink(origin(daemon), (await own(daemon).call("access.invite", {})).code);
const apps = async (daemon: TestDaemon) => PairedApps(await own(daemon).call("access.list", {})).apps;
const throughUrl = ({ daemon }: TestDaemon, name = DUNE) => `ws://127.0.0.1:${daemon.port}${SERVER_SOCKET}${name}`;
function own(daemon: TestDaemon): Client {
  const made = client(daemon.daemon);
  clients.push(made);
  return made;
}
/** A window of `home` opened on another server. */
function through(home: TestDaemon, name = DUNE, token = home.daemon.token): Client {
  const made = connect({
    connector: webSocketConnector(throughUrl(home, name)),
    token,
    client: "omfp/web",
    backoff: { initialMs: 20, maxMs: 100 },
  });
  clients.push(made);
  return made;
}
const connected = (window: Client) =>
  until(window, "the other server", ({ connection }) => connection.kind === "connected");
const lost = (window: Client, why: string) =>
  until(window, why, ({ connection }) => connection.kind === "reconnecting" && connection.error.includes(why));
async function pair() {
  const home = await started();
  const far = await started();
  const window = own(home);
  await window.call("servers.add", { link: await link(far) });
  return { home, far, window };
}
async function hello(home: TestDaemon) {
  const raw = await RawSocket.open(throughUrl(home));
  const answer = await raw.request("system.hello", {
    token: home.daemon.token,
    protocol: PROTOCOL_VERSION,
    client: "raw",
  });
  return { raw, answer };
}

// spec: DMN-2010, PRT-710
test("a server is added by its one-time link, names itself, and its key never comes back", async () => {
  const home = await started();
  const far = await started();
  const window = own(home);
  const file = join(home.dataDir, "servers.json");
  const code = "A".repeat(43);
  const add = (text: string) => window.call("servers.add", { link: text });
  await expect(add(pairLink(origin(far), code))).rejects.toThrow(/already used.*Nothing was added/);
  await expect(add(pairLink("http://127.0.0.1:1", code))).rejects.toThrow(/No omfp answered/);
  await expect(add(`${origin(far)}/#token=${far.daemon.token}`)).rejects.toThrow(/no pairing link/);
  expect(existsSync(file)).toBe(false);

  const once = await link(far);
  expect(await add(once)).toEqual({ name: DUNE });
  await expect(add(once)).rejects.toThrow(/already used/);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).not.toContain(far.daemon.token);
  const { token } = JSON.parse(readFileSync(file, "utf8")).servers[0];
  const listed = await window.call("servers.list", {});
  expect(listed).toEqual({ servers: [{ name: DUNE, origin: origin(far), state: "ready", accounts: [] }] });
  expect(JSON.stringify(listed)).not.toContain(token);
  expect((await apps(far)).map(({ name }) => name)).toEqual([`omfp on ${hostname()}`]);

  // Somebody else could have written a file others may touch: it opens nothing.
  chmodSync(file, 0o644);
  await expect(window.call("servers.list", {})).rejects.toThrow(/Cannot read the saved servers/);
});

// spec: DMN-2010
test("a sign-in page in front of a server is named as what stands in the way", async () => {
  const home = await started();
  const gate = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.redirect("https://id.example/", 302),
  });
  try {
    const behind = pairLink(gate.url.origin, "A".repeat(43));
    await expect(own(home).call("servers.add", { link: behind })).rejects.toThrow(/asks for a sign-in before omfp/);
  } finally {
    await gate.stop(true);
  }
});

// spec: DMN-2010
test("a pairing link names HTTPS or this computer's loopback, and a whole code", () => {
  const code = "k".repeat(43);
  expect(parsePairLink(` http://localhost:7421/#pair=${code} `)).toEqual({ origin: "http://127.0.0.1:7421", code });
  expect(parsePairLink(`https://omfp.example/x?y#pair=${code}`)?.origin).toBe("https://omfp.example");
  for (const bad of [
    "",
    "dune",
    "https://a.example/#pair=short",
    `http://dune.example/#pair=${code}`,
    `ftp://127.0.0.1/#pair=${code}`,
    `https://me:pw@a.example/#pair=${code}`,
  ])
    expect(parsePairLink(bad)).toBeUndefined();
  expect(nameFor("dune.example", ["dune"])).toBe("dune-2");
  expect(nameFor("Jo's Mac.local", [])).toBe("Jo-s-Mac");
  expect(nameFor("-", [])).toBe("server");
});

// spec: DMN-2011
test("a window drives the other server: its projects, files and threads, with this daemon's token only", async () => {
  const { home, far } = await pair();
  const window = through(home);
  await connected(window);
  const { workspaces } = await window.call("workspaces.list", {});
  expect(workspaces.map(({ path }) => path)).toEqual(far.workspaces);
  const [alpha] = workspaces;
  if (alpha === undefined) throw new Error("the other server has no project");
  await window.call("workspaces.write_file", { workspaceId: alpha.id, path: "made-from-home.txt", content: "hi" });
  expect(readFileSync(join(far.dir, "alpha", "made-from-home.txt"), "utf8")).toBe("hi");
  expect(existsSync(join(home.dir, "alpha", "made-from-home.txt"))).toBe(false);
  const thread = await window.call("threads.create", { workspace: { id: alpha.id } });
  expect((await own(far).call("threads.list", {})).threads.map(({ id }) => id)).toEqual([thread.id]);
  expect((await own(home).call("threads.list", {})).threads).toEqual([]);

  const { raw, answer } = await hello(home);
  expect(answer.ok).toBe(true);
  expect(JSON.stringify(raw.frames)).not.toContain(far.daemon.token);
  raw.close();
});

// spec: DMN-2011
test("accounts with full access come first, and a conversation starts on one of them from here", async () => {
  const home = await started();
  const there = configured();
  there.write([{ ...there.codex, access: "supervised" }, there.claude], "Dune");
  const far = await there.launch();
  running.push(far);
  const own_ = own(home);
  await own_.call("servers.add", { link: await link(far) });
  const { servers } = await own_.call("servers.list", {});
  expect(servers[0]?.accounts).toEqual([
    { id: "Work", kind: "claude", account: "business", access: "full" },
    { id: "Home", kind: "codex", account: "personal", access: "supervised" },
  ]);
  const window = through(home);
  const [alpha] = (await window.call("workspaces.list", {})).workspaces;
  if (alpha === undefined) throw new Error("the other server has no project");
  const { profiles } = await window.call("harnesses.list", { workspaceId: alpha.id });
  const full = profiles.find(({ identity }) => identity.access === "full");
  if (full === undefined) throw new Error("no account with full access");
  const thread = await window.call("harnesses.create", {
    workspaceId: alpha.id,
    offer: full.offer,
    access: "full",
    prompt: "build it over there",
  });
  expect(thread.harness).toMatchObject({ node: "Dune", access: "full" });
});

// spec: DMN-2012
test("a wrong token, a silent start or a stranger's page opens nothing on the other server", async () => {
  const { home, far } = await pair();
  const wrong = through(home, DUNE, far.daemon.token);
  await until(wrong, "a refusal", ({ connection }) => connection.kind === "unauthenticated");
  const early = await RawSocket.open(throughUrl(home));
  early.send({ type: "request", id: "1", method: "threads.list", params: {} });
  expect(await early.closed).toEqual({ code: 4401, reason: "system.hello required" });
  await expect(RawSocket.open(throughUrl(home), { Origin: "https://evil.example" })).rejects.toThrow();
  expect((await own(far).call("threads.list", {})).threads).toEqual([]);
});

// spec: DMN-2013
test("a server that is away, refuses or is removed says so and never costs the window its own key", async () => {
  const paths = testDaemonPaths();
  const home = await started();
  const far = await testDaemon({ token: "far-token" }, paths);
  const { port } = far.daemon;
  const window = own(home);
  await window.call("servers.add", { link: await link(far) });
  const there = through(home);
  await connected(there);
  await far.stop();
  await lost(there, `${DUNE} does not answer`);
  expect((await window.call("servers.list", {})).servers).toMatchObject([{ state: "unreachable", accounts: [] }]);

  // It comes back and still knows this omfp; then its owner takes the key back there.
  const back = await testDaemon({ token: "far-token", port }, paths);
  running.push(back);
  await connected(there);
  const [app] = await apps(back);
  if (app === undefined) throw new Error("the server lists no app");
  await own(back).call("access.remove", { id: app.id });
  await lost(there, "no longer accepts this omfp");
  expect((await window.call("servers.list", {})).servers).toMatchObject([{ state: "refused" }]);

  expect(await window.call("servers.remove", { name: DUNE })).toEqual({ keyRemoved: true });
  await lost(there, `no saved server named ${DUNE}`);
  await expect(window.call("servers.remove", { name: DUNE })).rejects.toThrow(/no saved server/);
  const raw = await RawSocket.open(throughUrl(home));
  const params = { token: home.daemon.token, protocol: PROTOCOL_VERSION, client: "raw" };
  raw.send({ type: "request", id: "1", method: "system.hello", params });
  expect((await raw.closed).code).toBe(CLOSE_SERVER_AWAY);
}, 30_000);

// spec: DMN-2015
test("removing a server takes the key back there, and says when it could not", async () => {
  const { far, window } = await pair();
  expect(await apps(far)).toHaveLength(1);
  expect(await window.call("servers.remove", { name: DUNE })).toEqual({ keyRemoved: true });
  expect(await apps(far)).toEqual([]);
  await window.call("servers.add", { link: await link(far) });
  await far.daemon.stop();
  expect(await window.call("servers.remove", { name: DUNE })).toEqual({ keyRemoved: false });
  expect((await window.call("servers.list", {})).servers).toEqual([]);
});

// spec: DMN-2011, DMN-2016
test("a paired phone opens the servers of this omfp, and loses them all with its own key", async () => {
  const { home, far, window } = await pair();
  const { code } = await window.call("access.invite", {});
  const answer = await fetch(`${origin(home)}/api/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ code, name: "Phone" }),
  });
  const { id, key } = (await answer.json()) as { id: string; key: string };
  const phone = through(home, DUNE, key);
  await connected(phone);
  expect((await phone.call("workspaces.list", {})).workspaces.map(({ path }) => path)).toEqual(far.workspaces);
  const desk = through(home);
  await connected(desk);
  await window.call("access.remove", { id });
  await until(phone, "a refusal", ({ connection }) => connection.kind === "unauthenticated");
  expect(await desk.call("workspaces.list", {})).toBeDefined();
});

// spec: DMN-2011, PRT-710
test("a window on another server still lists and changes this daemon's servers", async () => {
  const { home, far, window } = await pair();
  // The other server knows a server of its own. It is not this window's to open.
  await own(far).call("servers.add", { link: await link(home) });
  await own(far).call("servers.add", { link: await link(home) });
  const there = through(home);
  expect((await there.call("servers.list", {})).servers.map(({ origin }) => origin)).toEqual([origin(far)]);
  expect(await there.call("servers.add", { link: await link(far) })).toEqual({ name: `${DUNE}-2` });
  expect((await window.call("servers.list", {})).servers.map(({ name }) => name)).toEqual([DUNE, `${DUNE}-2`]);
  expect((await own(far).call("servers.list", {})).servers.map((s) => s.origin)).toEqual([origin(home), origin(home)]);
});

// spec: DMN-2014
test("files of the other server load from this daemon's address, only while it may be opened", async () => {
  const { home, far, window } = await pair();
  writeFileSync(join(far.dir, "alpha", "note.txt"), "0123456789");
  const [alpha] = (await own(far).call("workspaces.list", {})).workspaces;
  const direct = await RawSocket.ready(far.daemon);
  const base = direct.frames.flatMap((frame) =>
    frame.type === "response" && frame.ok ? [(frame.result as { fileBase: string }).fileBase] : [],
  )[0];
  direct.close();
  const path = `${base}/${alpha?.id}/note.txt`;
  const expected = await fetch(origin(far) + path);
  expect(await expected.text()).toBe("0123456789");

  // Nobody opened that server yet, so its paths mean nothing here.
  expect((await fetch(origin(home) + path)).status).toBe(404);
  await connected(through(home));
  const whole = await fetch(origin(home) + path);
  expect(await whole.text()).toBe("0123456789");
  expect(whole.headers.get("content-type")).toBe(expected.headers.get("content-type"));
  expect(whole.headers.get("content-security-policy")).toBe(expected.headers.get("content-security-policy"));
  const part = await fetch(origin(home) + path, { headers: { range: "bytes=2-4" } });
  expect([part.status, await part.text()]).toEqual([206, "234"]);
  expect((await fetch(origin(home) + path, { method: "POST" })).status).toBe(404);
  expect((await fetch(`${origin(home)}/files/unknown/x`)).status).toBe(404);

  await window.call("servers.remove", { name: DUNE });
  expect((await fetch(origin(home) + path)).status).toBe(404);
});

// spec: DMN-2010
test("agents and workspace code neither see nor add servers", async () => {
  const { checkWorkspaceCall } = await import("../../src/kernel/principals.ts");
  for (const method of ["servers.list", "servers.add", "servers.remove"])
    expect(() => checkWorkspaceCall(method)).toThrow(/needs a window/);
});
