// Opening another machine as its owner (D-43): two real daemons on loopback, the client talking to the second one only
// through the first.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MACHINE_SOCKET, PROTOCOL_VERSION } from "@omfp/protocol";
import { type Client, connect, webSocketConnector } from "../../../client/src/index.ts";
import { parseLink } from "../../src/machines/book.ts";
import { CLOSE_MACHINE_AWAY } from "../../src/machines/relay.ts";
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
const link = (daemon: TestDaemon, token = daemon.daemon.token) => `${origin(daemon)}/#token=${token}`;
const throughUrl = ({ daemon }: TestDaemon, name = "Dune") => `ws://127.0.0.1:${daemon.port}${MACHINE_SOCKET}${name}`;
function own(daemon: TestDaemon): Client {
  const made = client(daemon.daemon);
  clients.push(made);
  return made;
}
/** A window of `home` opened on another machine. */
function through(home: TestDaemon, name = "Dune", token = home.daemon.token): Client {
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
  until(window, "the other machine", ({ connection }) => connection.kind === "connected");
const lost = (window: Client, why: string) =>
  until(window, why, ({ connection }) => connection.kind === "reconnecting" && connection.error.includes(why));
async function pair() {
  const home = await started();
  const far = await started();
  const window = own(home);
  await window.call("machines.add", { name: "Dune", link: link(far) });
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

// spec: DMN-1870, PRT-690
test("only a link the other machine accepts is saved, privately, and its token never comes back", async () => {
  const home = await started();
  const far = await started();
  const window = own(home);
  const file = join(home.dataDir, "machines.json");
  await expect(window.call("machines.add", { name: "Dune", link: link(far, "guess") })).rejects.toThrow(
    /did not accept the token.*Nothing was added/,
  );
  await expect(window.call("machines.add", { name: "Dune", link: "http://127.0.0.1:1/#token=x" })).rejects.toThrow(
    /No omfp answered/,
  );
  await expect(window.call("machines.add", { name: "Dune", link: origin(far) })).rejects.toThrow(/no sign-in link/);
  await expect(window.call("machines.add", { name: "../Dune", link: link(far) })).rejects.toThrow(/needs a name/);
  expect(existsSync(file)).toBe(false);

  expect(await window.call("machines.add", { name: "Dune", link: link(far) })).toEqual({});
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).toContain(far.daemon.token);
  const listed = await window.call("machines.list", {});
  expect(listed).toEqual({ machines: [{ name: "Dune", origin: origin(far), state: "ready", accounts: [] }] });

  // Somebody else could have written a file others may touch: it opens nothing.
  chmodSync(file, 0o644);
  await expect(window.call("machines.list", {})).rejects.toThrow(/Cannot read the saved machines/);
});

// spec: DMN-1870
test("a link names HTTPS or this machine's loopback, and a token", () => {
  const parse = (text: string) => parseLink("Dune", text);
  expect(parse(" http://localhost:7421/#token=a%2Db&local=1 ")).toEqual({
    name: "Dune",
    origin: "http://127.0.0.1:7421",
    token: "a-b",
  });
  expect(parse("https://omfp.example/x?y#thread=t&token=k")?.origin).toBe("https://omfp.example");
  for (const bad of [
    "",
    "dune",
    "http://dune.example/#token=k",
    "ftp://127.0.0.1/#token=k",
    "https://a.example/#token=",
  ])
    expect(parse(bad)).toBeUndefined();
  for (const token of ["%", "a%20b", "a%0Ab"]) expect(parse(`https://a.example/#token=${token}`)).toBeUndefined();
});

// spec: DMN-1871
test("a window drives the other machine: its projects, files and threads, with this daemon's token only", async () => {
  const { home, far } = await pair();
  const window = through(home);
  await connected(window);
  const { workspaces } = await window.call("workspaces.list", {});
  expect(workspaces.map(({ path }) => path)).toEqual(far.workspaces);
  const [alpha] = workspaces;
  if (alpha === undefined) throw new Error("the other machine has no project");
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

// spec: DMN-1871
test("accounts with full access come first, and a conversation starts on one of them from here", async () => {
  const home = await started();
  const there = configured();
  there.write([{ ...there.codex, access: "supervised" }, there.claude], "Dune");
  const far = await there.launch();
  running.push(far);
  const own_ = own(home);
  await own_.call("machines.add", { name: "Dune", link: link(far) });
  const { machines } = await own_.call("machines.list", {});
  expect(machines[0]?.accounts).toEqual([
    { id: "Work", kind: "claude", account: "business", access: "full" },
    { id: "Home", kind: "codex", account: "personal", access: "supervised" },
  ]);
  const window = through(home);
  const [alpha] = (await window.call("workspaces.list", {})).workspaces;
  if (alpha === undefined) throw new Error("the other machine has no project");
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

// spec: DMN-1872
test("a wrong token, a silent start or a stranger's page opens nothing on the other machine", async () => {
  const { home, far } = await pair();
  const wrong = through(home, "Dune", far.daemon.token);
  await until(wrong, "a refusal", ({ connection }) => connection.kind === "unauthenticated");
  const early = await RawSocket.open(throughUrl(home));
  early.send({ type: "request", id: "1", method: "threads.list", params: {} });
  expect(await early.closed).toEqual({ code: 4401, reason: "system.hello required" });
  await expect(RawSocket.open(throughUrl(home), { Origin: "https://evil.example" })).rejects.toThrow();
  expect((await own(far).call("threads.list", {})).threads).toEqual([]);
});

// spec: DMN-1873
test("a machine that is away, refuses or is removed says so and never costs the window its own token", async () => {
  const paths = testDaemonPaths();
  const home = await started();
  const far = await testDaemon({ token: "far-token" }, paths);
  const { port } = far.daemon;
  const window = own(home);
  await window.call("machines.add", { name: "Dune", link: link(far) });
  const there = through(home);
  await connected(there);
  await far.stop();
  await lost(there, "Dune does not answer");
  expect((await window.call("machines.list", {})).machines).toMatchObject([{ state: "unreachable", accounts: [] }]);

  // It comes back with another token, then with the one saved.
  const changed = await testDaemon({ token: "another", port }, paths);
  await lost(there, "no longer accepts its saved link");
  expect((await window.call("machines.list", {})).machines).toMatchObject([{ state: "refused" }]);
  await changed.stop();
  running.push(await testDaemon({ token: "far-token", port }, paths));
  await connected(there);

  await window.call("machines.remove", { name: "Dune" });
  await lost(there, "no saved machine named Dune");
  await expect(window.call("machines.remove", { name: "Dune" })).rejects.toThrow(/no saved machine/);
  const raw = await RawSocket.open(throughUrl(home));
  const params = { token: home.daemon.token, protocol: PROTOCOL_VERSION, client: "raw" };
  raw.send({ type: "request", id: "1", method: "system.hello", params });
  expect((await raw.closed).code).toBe(CLOSE_MACHINE_AWAY);
}, 30_000);

// spec: DMN-1871, PRT-690
test("a window on another machine still lists and changes this daemon's machines", async () => {
  const { home, far, window } = await pair();
  // The other machine knows a machine of its own. It is not this window's to open.
  await own(far).call("machines.add", { name: "Beyond", link: link(home) });
  const there = through(home);
  expect((await there.call("machines.list", {})).machines.map(({ name }) => name)).toEqual(["Dune"]);
  await there.call("machines.add", { name: "Second", link: link(far) });
  expect((await window.call("machines.list", {})).machines.map(({ name }) => name)).toEqual(["Dune", "Second"]);
  expect((await own(far).call("machines.list", {})).machines.map(({ name }) => name)).toEqual(["Beyond"]);
});

// spec: DMN-1874
test("files of the other machine load from this daemon's address, only while it may be opened", async () => {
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

  // Nobody opened that machine yet, so its paths mean nothing here.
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

  await window.call("machines.remove", { name: "Dune" });
  expect((await fetch(origin(home) + path)).status).toBe(404);
});

// spec: DMN-1870
test("agents and workspace code neither see nor add machines", async () => {
  const { checkWorkspaceCall } = await import("../../src/kernel/principals.ts");
  for (const method of ["machines.list", "machines.add", "machines.remove"])
    expect(() => checkWorkspaceCall(method)).toThrow(/needs a window/);
});
