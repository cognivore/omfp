/** T3-style blessed native connector discovery, outdated-CLI detection and harnesses.json setup (DMN-2095, DMN-2096, PRT-747). */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ConnectorEnv,
  connectBlessed,
  discoverBinary,
  discoverClaudeSdk,
  isOlderVersion,
  listConnectors,
  parseSemver,
  sanitizeNodeName,
} from "../../src/native/connectors.ts";
import { loadProfiles, machine } from "../../src/native/profiles.ts";
import { configured } from "../kernel/profiles.ts";
import { client, removeDir } from "../kernel/support.ts";

function fakeEnv(
  overrides: Partial<ConnectorEnv> & {
    executables?: string[];
    files?: string[];
    versions?: Record<string, string>;
  } = {},
): ConnectorEnv {
  const execs = new Set(overrides.executables ?? []);
  const files = new Set([...(overrides.files ?? []), ...execs]);
  const versions = overrides.versions ?? {};
  return {
    userHome: overrides.userHome ?? "/home/dev",
    env: overrides.env ?? { PATH: "/run/current-system/sw/bin:/usr/local/bin" },
    nodeName: overrides.nodeName ?? "devbox",
    isExecutable: (p) => execs.has(p),
    isFile: (p) => files.has(p),
    listDir: overrides.listDir ?? (() => []),
    realpath: overrides.realpath ?? ((p) => p),
    readVersion: (cmd) => versions[cmd],
  };
}

// spec: DMN-2096
test("semver parsing and comparison detect outdated CLIs cleanly", () => {
  expect(parseSemver("codex-cli 0.149.0")).toEqual([0, 149, 0]);
  expect(parseSemver("2.1.358 (Claude Code)")).toEqual([2, 1, 358]);
  expect(parseSemver("no version here")).toBeUndefined();
  expect(isOlderVersion([0, 149, 0], [0, 180, 0])).toBe(true);
  expect(isOlderVersion([0, 180, 0], [0, 180, 0])).toBe(false);
  expect(isOlderVersion([0, 181, 0], [0, 180, 0])).toBe(false);
  expect(isOlderVersion([2, 1, 238], [2, 1, 358])).toBe(true);
  expect(isOlderVersion([2, 1, 358], [2, 1, 358])).toBe(false);
  expect(sanitizeNodeName("my host!@#")).toBe("my-host---");
  expect(sanitizeNodeName("!!!")).toBe("local");
});

// spec: DMN-2095
test("discoverBinary prefers self-updating user-space installs over frozen /nix/store and /run/current-system binaries", () => {
  const userCodex = "/home/dev/.local/bin/codex";
  const storeCodex = "/run/current-system/sw/bin/codex";
  const nixCodex = "/nix/store/abc-codex-0.149.0/bin/codex";
  const customCodex = "/opt/tools/bin/codex";

  // User candidate wins even when PATH puts /run/current-system first.
  expect(
    discoverBinary(
      "codex",
      fakeEnv({
        executables: [storeCodex, userCodex],
        env: { PATH: "/run/current-system/sw/bin:/home/dev/.local/bin" },
      }),
    ),
  ).toBe(userCodex);

  // Non-store PATH directory wins over /nix/store & /run/current-system.
  expect(
    discoverBinary(
      "codex",
      fakeEnv({
        executables: [nixCodex, storeCodex, customCodex],
        env: { PATH: "/nix/store/abc-codex-0.149.0/bin:/run/current-system/sw/bin:/opt/tools/bin" },
      }),
    ),
  ).toBe(customCodex);

  // Falls back to store binary if nothing else exists.
  expect(
    discoverBinary(
      "codex",
      fakeEnv({
        executables: [storeCodex],
        env: { PATH: "/run/current-system/sw/bin" },
      }),
    ),
  ).toBe(storeCodex);
});

// spec: DMN-2095
test("discoverClaudeSdk finds the newest SDK across env, dataDir, omfp-agents and global locations", () => {
  const agents = "/home/dev/.local/share/omfp-agents";
  const oldSdk = join(agents, "claude-sdk-0.3.200/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs");
  const newSdk = join(agents, "claude-sdk-0.3.358/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs");
  const found = discoverClaudeSdk(
    "/tmp/omfp-data",
    undefined,
    fakeEnv({
      files: [oldSdk, newSdk],
      listDir: (dir) => (dir === agents ? ["claude-sdk-0.3.200", "claude-sdk-0.3.358"] : []),
    }),
  );
  expect(found).toBe(newSdk);

  const envSdk = "/custom/sdk.mjs";
  expect(
    discoverClaudeSdk(
      "/tmp/omfp-data",
      undefined,
      fakeEnv({ files: [envSdk, newSdk], env: { OMFP_CLAUDE_SDK: envSdk } }),
    ),
  ).toBe(envSdk);
});

// spec: DMN-2095, DMN-2096
test("listConnectors flags outdated CLIs without leaking local paths and connectBlessed writes valid 0600 harnesses.json", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omfp-connectors-")));
  const configDir = join(root, "config");
  const userHome = join(root, "home");
  const workspacesHome = join(root, "omfp");
  const wsInRoot = join(workspacesHome, "app");
  const wsOutside = join(root, "external-repo");
  for (const dir of [userHome, wsInRoot, wsOutside]) mkdirSync(dir, { recursive: true });

  const claudeBin = join(userHome, ".local/bin/claude");
  const codexBin = join(userHome, ".local/bin/codex");
  const agyBin = join(userHome, ".local/bin/agy");
  const claudeSdk = join(root, "data/claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk/sdk.mjs");

  const host = fakeEnv({
    userHome,
    nodeName: "Dune",
    executables: [claudeBin, codexBin, agyBin],
    files: [claudeSdk],
    realpath: (p) => realpathSync(p),
    versions: {
      [claudeBin]: "2.1.238",
      [codexBin]: "0.149.0",
      [agyBin]: "1.6.4",
    },
  });

  try {
    const before = listConnectors({ configDir, dataDir: join(root, "data"), workspacesHome, host });
    // No local paths leak to callers.
    expect(JSON.stringify(before)).not.toContain(root);
    const byKind = new Map(before.connectors.map((c) => [c.kind, c]));
    expect(byKind.get("codex")).toMatchObject({
      installed: true,
      ready: true,
      connected: false,
      version: "0.149.0",
      outdated: true,
    });
    expect(byKind.get("codex")?.outdatedHint).toContain("0.180.0");
    expect(byKind.get("claude")).toMatchObject({
      installed: true,
      ready: true,
      connected: false,
      version: "2.1.238",
      outdated: true,
    });
    expect(byKind.get("antigravity")).toMatchObject({
      installed: true,
      ready: true,
      connected: false,
      version: "1.6.4",
    });
    expect(byKind.get("antigravity")?.outdated).toBeUndefined();

    // Connect all ready blessed connectors in Full YOLO mode.
    const after = connectBlessed(
      { configDir, dataDir: join(root, "data"), workspacesHome, workspacePaths: [wsInRoot, wsOutside], host },
      "all",
      "full",
    );
    expect(after.connectors.every((c) => c.connected)).toBe(true);
    const file = join(configDir, "harnesses.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);

    // The written harnesses.json passes full profiles.ts validation for both workspaces inside workspacesHome and outside.
    const mIn = machine(configDir, wsInRoot);
    expect(mIn.preferred).toBe("Claude-YOLO");
    expect(mIn.profiles.map((p) => p.binding.identity.id)).toEqual(["Claude-YOLO", "Codex-YOLO", "Antigravity-YOLO"]);
    const mOut = machine(configDir, wsOutside);
    expect(mOut.profiles.map((p) => p.binding.identity.id)).toEqual(["Claude-YOLO", "Codex-YOLO", "Antigravity-YOLO"]);

    // Idempotent second call leaves existing bindings untouched.
    const firstBytes = readFileSync(file, "utf8");
    connectBlessed(
      { configDir, dataDir: join(root, "data"), workspacesHome, workspacePaths: [wsInRoot, wsOutside], host },
      "codex",
      "full",
    );
    expect(readFileSync(file, "utf8")).toBe(firstBytes);

    // Connecting supervised beside full preserves existing YOLO profiles and shares the same account label.
    const withSupervised = connectBlessed(
      { configDir, dataDir: join(root, "data"), workspacesHome, workspacePaths: [wsInRoot], host },
      "codex",
      "supervised",
    );
    expect(withSupervised.connectors.find((c) => c.kind === "codex")?.profileIds).toEqual(["Codex-YOLO", "Codex"]);
    expect(loadProfiles(configDir, wsInRoot).map((p) => p.binding.identity.id)).toEqual([
      "Claude-YOLO",
      "Codex-YOLO",
      "Antigravity-YOLO",
      "Codex",
    ]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// spec: DMN-2095
test("connectBlessed refuses missing CLIs/SDKs and invalid existing harnesses.json without overwriting", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "omfp-connectors-err-")));
  const configDir = join(root, "config");
  const workspacesHome = join(root, "omfp");
  mkdirSync(configDir, { recursive: true });
  mkdirSync(workspacesHome, { recursive: true });

  const emptyHost = fakeEnv({ userHome: root, realpath: (p) => realpathSync(p) });
  try {
    expect(() => connectBlessed({ configDir, workspacesHome, host: emptyHost }, "codex")).toThrow(/not ready/);
    expect(() => connectBlessed({ configDir, workspacesHome, host: emptyHost }, "all")).toThrow(/No blessed connector/);

    // Invalid existing harnesses.json is never clobbered.
    const file = join(configDir, "harnesses.json");
    writeFileSync(file, "{bad json", { mode: 0o600 });
    expect(() => connectBlessed({ configDir, workspacesHome, host: emptyHost }, "all")).toThrow(/JSON syntax/);
    expect(readFileSync(file, "utf8")).toBe("{bad json");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// spec: PRT-747, DMN-2095
test("daemon RPC exposes harnesses.connectors and validates harnesses.connect requests", async () => {
  const f = configured();
  const t = await f.launch();
  const c = client(t.daemon);
  try {
    const catalog = await c.call("harnesses.connectors", {});
    expect(catalog.connectors.map((one) => one.kind)).toEqual(["claude", "codex", "antigravity"]);
    expect(JSON.stringify(catalog)).not.toContain(t.dir);
    await expect(c.call("harnesses.connect", { kind: "pi" } as never)).rejects.toMatchObject({
      failure: { error: { code: "bad_request" } },
    });
  } finally {
    c.close();
    await t.stop();
    removeDir(t);
  }
});
