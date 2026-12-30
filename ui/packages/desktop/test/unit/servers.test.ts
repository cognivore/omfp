/**
 * L1: known peer/server discovery, persistence, deduplication, token isolation, and picker page generation for the
 * Electron desktop server switcher (UI-2163, UI-2164).
 */

import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addSavedServer,
  discoverServers,
  probeServer,
  readBuddyPeers,
  readHandoffPeers,
  readSavedServers,
  removeSavedServer,
  resolveServerToken,
  savedServersFile,
  serverPickerPage,
  serverUnavailablePage,
  toPickerServers,
} from "../../src/shell/servers.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "omfp-servers-test-"));
  temps.push(dir);
  return dir;
}

// spec: UI-2164
test("discovers local, buddy peers, saved servers and handoff origins without duplicates", () => {
  const root = tempDir();
  const dataDir = join(root, "data");
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  const tokenPath = join(configDir, "dune.token");
  writeFileSync(tokenPath, "secret-dune-token\n", { mode: 0o600 });

  writeFileSync(
    join(configDir, "buddy.json"),
    JSON.stringify({
      self: { name: "septnesis", origin: "https://omfp.sweater.fere.me" },
      peers: [
        {
          name: "Dune",
          url: "http://127.0.0.1:7461",
          publicUrl: "https://omfp.dune.fere.me",
          tokenFile: tokenPath,
        },
        {
          name: "togepi",
          urls: ["https://omfp.togepi.fere.me"],
          publicUrl: "https://omfp.togepi.fere.me",
        },
      ],
    }),
  );

  // Handoffs names Dune by its public origin (already covered by buddy.json) plus an extra peer electabuzz.
  writeFileSync(
    join(configDir, "handoffs.json"),
    JSON.stringify({
      version: 1,
      node: "septnesis",
      links: [
        { node: "Dune", origin: "https://omfp.dune.fere.me", token: "scoped-handoff-token-not-for-daemon" },
        { node: "electabuzz", origin: "https://omfp.electabuzz.fere.me", token: "scoped-handoff-token-2" },
      ],
    }),
  );

  addSavedServer(dataDir, "Lab", "https://omfp.lab.example");

  const found = discoverServers({
    local: { base: "http://127.0.0.1:7420/", token: "local-secret" },
    currentBase: "http://127.0.0.1:7420/",
    dataDir,
    configDir,
  });

  expect(found.map((s) => ({ name: s.name, base: s.base, source: s.source, local: s.local }))).toEqual([
    { name: "septnesis", base: "http://127.0.0.1:7420/", source: "local", local: true },
    { name: "Dune", base: "http://127.0.0.1:7461/", source: "peer", local: false },
    { name: "togepi", base: "https://omfp.togepi.fere.me/", source: "peer", local: false },
    { name: "Lab", base: "https://omfp.lab.example/", source: "saved", local: false },
    { name: "electabuzz", base: "https://omfp.electabuzz.fere.me/", source: "handoff", local: false },
  ]);

  // Main-process token resolution works for local and buddy tokenFile, never for handoff scoped tokens.
  const [localServer, duneServer, togepiServer, , electabuzzServer] = found;
  expect(localServer && resolveServerToken(localServer)).toBe("local-secret");
  expect(duneServer && resolveServerToken(duneServer)).toBe("secret-dune-token");
  expect(togepiServer && resolveServerToken(togepiServer)).toBeUndefined();
  expect(electabuzzServer && resolveServerToken(electabuzzServer)).toBeUndefined();

  // Picker view strips all tokens and token paths, marks current server, and marks only saved servers removable.
  const picker = toPickerServers(found, "http://127.0.0.1:7420/");
  expect(JSON.stringify(picker)).not.toContain("local-secret");
  expect(JSON.stringify(picker)).not.toContain("secret-dune-token");
  expect(JSON.stringify(picker)).not.toContain("dune.token");
  expect(picker.map((s) => ({ name: s.name, current: s.current, removable: s.removable }))).toEqual([
    { name: "septnesis", current: true, removable: false },
    { name: "Dune", current: false, removable: false },
    { name: "togepi", current: false, removable: false },
    { name: "Lab", current: false, removable: true },
    { name: "electabuzz", current: false, removable: false },
  ]);
  expect(picker[1]?.displayUrl).toContain("https://omfp.dune.fere.me");
  expect(picker[1]?.displayUrl).toContain("127.0.0.1:7461");
});

// spec: UI-2164
test("saved servers persist atomically with 0600 permissions and validate URLs", () => {
  const root = tempDir();
  const dataDir = join(root, "data");

  const added = addSavedServer(dataDir, "  Remote Box  ", "omfp.example.com:7420");
  expect(added).toEqual({ name: "Remote Box", url: "http://omfp.example.com:7420/" });
  expect(statSync(savedServersFile(dataDir)).mode & 0o777).toBe(0o600);
  expect(readSavedServers(dataDir)).toEqual([{ name: "Remote Box", url: "http://omfp.example.com:7420/" }]);

  // Re-adding the same normalized URL updates its name without duplicating it.
  addSavedServer(dataDir, "Renamed", "http://omfp.example.com:7420/");
  expect(readSavedServers(dataDir)).toEqual([{ name: "Renamed", url: "http://omfp.example.com:7420/" }]);

  expect(() => addSavedServer(dataDir, "Bad", "javascript:alert(1)")).toThrow();
  expect(removeSavedServer(dataDir, "http://omfp.example.com:7420")).toBe(true);
  expect(removeSavedServer(dataDir, "http://omfp.example.com:7420")).toBe(false);
  expect(readSavedServers(dataDir)).toEqual([]);
});

// spec: UI-2163, UI-2164
test("buddy.json prefers loopback with tokenFile and publicUrl without tokenFile; picker page enforces CSP", () => {
  const root = tempDir();
  const configDir = join(root, "config");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(
    join(configDir, "buddy.json"),
    JSON.stringify({
      peers: [
        {
          name: "WithToken",
          urls: ["https://public.example", "http://127.0.0.1:7499"],
          publicUrl: "https://public.example",
          tokenFile: "~/peer.token",
        },
        {
          name: "PublicOnly",
          url: "http://127.0.0.1:7488",
          publicUrl: "https://public-only.example",
        },
      ],
    }),
  );

  const peers = readBuddyPeers(configDir, "/tmp/fake-home");
  expect(peers[0]?.base).toBe("http://127.0.0.1:7499/");
  expect(peers[0]?.tokenFile).toBe("/tmp/fake-home/peer.token");
  expect(peers[1]?.base).toBe("https://public-only.example/");
  expect(readHandoffPeers(join(root, "missing"))).toEqual([]);

  const html = serverPickerPage(true);
  expect(html).toContain("Content-Security-Policy");
  expect(html).toContain("window.omfpServerPicker");

  const recoveryHtml = serverUnavailablePage({
    name: "Dune <peer>",
    base: "http://127.0.0.1:7461/",
    reason: "ERR_CONNECTION_REFUSED",
    hasLocal: true,
    dark: true,
  });
  expect(recoveryHtml).toContain("Dune &lt;peer&gt;");
  expect(recoveryHtml).toContain("window.omfpRecovery");
  expect(recoveryHtml).toContain("Back to local daemon");
});

// spec: UI-2164
test("probeServer fails over from an unreachable primary candidate to a live fallback", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("ok", { status: 200 }),
  });
  try {
    const liveBase = `http://127.0.0.1:${server.port}/`;
    const probed = await probeServer({
      id: "http://127.0.0.1:1/",
      name: "FailoverPeer",
      base: "http://127.0.0.1:1/",
      candidates: ["http://127.0.0.1:1/", liveBase],
      source: "peer",
      local: false,
    });
    expect(probed.status).toBe("up");
    expect(probed.activeBase).toBe(liveBase);
    expect(probed.latencyMs).toBeGreaterThanOrEqual(1);

    const picker = toPickerServers(
      [
        {
          id: "http://127.0.0.1:1/",
          name: "FailoverPeer",
          base: "http://127.0.0.1:1/",
          candidates: ["http://127.0.0.1:1/", liveBase],
          source: "peer",
          local: false,
        },
      ],
      undefined,
      [liveBase],
    );
    expect(picker[0]?.openWindows).toBe(1);
  } finally {
    server.stop(true);
  }
});
