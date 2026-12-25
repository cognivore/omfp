/** Pairing over the daemon's real HTTP and WebSocket surface. */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Invitation, PAIR_PATH, Paired, PairedApps } from "@omfp/protocol";
import { Connection } from "../../../desktop/src/remote.ts";
import { AppKeys, INVITATION_MS } from "../../src/access/keys.ts";
import { removeDir, type TestDaemon, testDaemon, testDaemonPaths } from "./support.ts";

const started: TestDaemon[] = [];
async function start(...args: Parameters<typeof testDaemon>): Promise<TestDaemon> {
  const test = await testDaemon(...args);
  started.push(test);
  return test;
}
afterEach(async () => {
  for (const test of started.splice(0)) {
    await test.stop();
    removeDir(test);
  }
});

const http = (test: TestDaemon) => new URL(test.daemon.url.replace(/^ws/, "http")).origin;
const owner = (test: TestDaemon) => Connection.open(test.daemon);
const redeem = (test: TestDaemon, body: unknown, headers: Record<string, string> = {}) =>
  fetch(http(test) + PAIR_PATH, {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...headers },
  });
const invite = async (connection: Connection) => Invitation(await connection.call("access.invite", {}));

// spec: DMN-2000, DMN-2001, PRT-700, PRT-701
test("a link lets one app in with a key of its own, once", async () => {
  const daemon = await start();
  const window = await owner(daemon);
  const { code, origin } = await invite(window);
  expect(origin).toBeNull();
  const answer = await redeem(daemon, { code, name: "Phone" });
  expect(answer.status).toBe(200);
  expect(answer.headers.get("cache-control")).toBe("no-store");
  const { key } = Paired(await answer.json());
  expect(key).not.toBe(daemon.daemon.token);
  const app = await Connection.open({ url: daemon.daemon.url, token: key });
  expect(await app.call("workspaces.list", {})).toBeDefined();
  const again = await redeem(daemon, { code, name: "Thief" });
  expect(again.status).toBe(410);
  expect(await again.text()).toContain("already used");
  // The code itself opens nothing.
  await expect(Connection.open({ url: daemon.daemon.url, token: code })).rejects.toThrow("unauthorized");
  app.close();
  window.close();
});

// spec: DMN-2002, PRT-702
test("removing an app ends its open windows and leaves the others", async () => {
  const daemon = await start();
  const window = await owner(daemon);
  const pair = async (name: string) => {
    const { code } = await invite(window);
    const paired = Paired(await (await redeem(daemon, { code, name })).json());
    return { ...paired, app: await Connection.open({ url: daemon.daemon.url, token: paired.key }) };
  };
  const lost = await pair("Lost phone");
  const kept = await pair("Tablet");
  await window.call("access.remove", { id: lost.id });
  expect((await lost.app.closed()).message).toContain("closed");
  await expect(Connection.open({ url: daemon.daemon.url, token: lost.key })).rejects.toThrow("unauthorized");
  expect(await kept.app.call("workspaces.list", {})).toBeDefined();
  const listed = await window.call("access.list", {});
  expect(PairedApps(listed).apps.map(({ name }) => name)).toEqual(["Tablet"]);
  expect(JSON.stringify(listed)).not.toContain(kept.key);
  await expect(window.call("access.remove", { id: lost.id })).rejects.toThrow("not_found");
  kept.app.close();
  window.close();
});

// spec: DMN-2000
test("another site, a wrong body or a guess gets no key", async () => {
  const daemon = await start();
  const window = await owner(daemon);
  const { code } = await invite(window);
  const body = { code, name: "Phone" };
  expect((await redeem(daemon, body, { origin: "https://elsewhere.example" })).status).toBe(403);
  expect((await fetch(http(daemon) + PAIR_PATH)).status).toBe(405);
  expect((await redeem(daemon, { ...body, name: "x\u0000" })).status).toBe(400);
  expect((await redeem(daemon, { ...body, name: "x".repeat(4000) })).status).toBe(413);
  expect((await redeem(daemon, { ...body, code: "A".repeat(43) })).status).toBe(410);
  // None of them spent the link.
  expect((await redeem(daemon, body, { origin: http(daemon) })).status).toBe(200);
  window.close();
});

// spec: DMN-2003
test("keys outlive a restart, are stored as hashes, and a file others can read stops the start", async () => {
  const paths = testDaemonPaths();
  const first = await testDaemon({}, paths);
  const window = await owner(first);
  const { code } = await invite(window);
  const { key } = Paired(await (await redeem(first, { code, name: "Phone" })).json());
  window.close();
  await first.stop();
  const file = join(paths.dataDir, "apps.json");
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readFileSync(file, "utf8")).not.toContain(key);
  const second = await testDaemon({}, paths);
  (await Connection.open({ url: second.daemon.url, token: key })).close();
  await second.stop();
  chmodSync(file, 0o644);
  await expect(testDaemon({}, paths)).rejects.toThrow("Cannot read which apps");
  chmodSync(file, 0o600);
  writeFileSync(file, "{}");
  await expect(testDaemon({}, paths)).rejects.toThrow("Cannot read which apps");
  removeDir(paths);
});

// spec: DMN-2000
test("an invitation ends after ten minutes, and only so many wait", () => {
  const paths = testDaemonPaths();
  let now = 1_000;
  const keys = new AppKeys(paths.dir, () => now);
  const { code } = keys.invite();
  now += INVITATION_MS;
  expect(keys.redeem(code, "Late")).toBeUndefined();
  for (let i = 0; i < 16; i++) keys.invite();
  expect(() => keys.invite()).toThrow("No new one was made");
  removeDir(paths);
});

// spec: PRT-700
test("an invitation names the public address the operator gave", async () => {
  const daemon = await start({ allowedOrigins: ["https://omfp.example"] });
  const window = await owner(daemon);
  expect((await invite(window)).origin).toBe("https://omfp.example");
  window.close();
});
