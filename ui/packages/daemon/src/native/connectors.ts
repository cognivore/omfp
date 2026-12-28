/**
 * T3-style blessed native connectors (DMN-2095, DMN-2096, PRT-747): discovers locally installed Claude Code, Codex
 * and Antigravity CLIs, reports readiness and stale versions without exposing local paths to windows, and writes
 * standard-home profiles into operator-owned `harnesses.json` (mode 0600) while preserving existing grants.
 */
import {
  accessSync,
  chmodSync,
  constants,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import type {
  ConnectorCatalog,
  ConnectorMissing,
  ConnectorStatus,
  ConnectTarget,
  HarnessAccess,
  HarnessIdentity,
} from "@omfp/protocol";
import { RpcFailure } from "../rpc.ts";
import { profileStore } from "./account.ts";

type Kind = HarnessIdentity["kind"];
const KINDS: readonly Kind[] = ["claude", "codex", "antigravity"];

interface BlessedSpec {
  readonly kind: Kind;
  readonly name: string;
  readonly binary: string;
  readonly minVersion?: readonly [number, number, number];
  readonly userCandidates: (home: string) => readonly string[];
  readonly setupHint: (missing: readonly ConnectorMissing[]) => string;
  readonly outdatedHint: (version: string) => string;
}

const BLESSED: Readonly<Record<Kind, BlessedSpec>> = Object.freeze({
  claude: {
    kind: "claude",
    name: "Claude Code",
    binary: "claude",
    minVersion: [2, 1, 358],
    userCandidates: (home) => [
      join(home, ".local", "bin", "claude"),
      join(home, ".local", "share", "claude", "current"),
      join(home, ".claude", "local", "claude"),
      join(home, ".bun", "bin", "claude"),
    ],
    setupHint: (missing) => {
      if (missing.includes("cli") && missing.includes("sdk"))
        return "Install Claude Code (curl -fsSL https://claude.ai/install.sh | sh), sign in with `claude`, and install @anthropic-ai/claude-agent-sdk.";
      if (missing.includes("cli"))
        return "Install Claude Code (curl -fsSL https://claude.ai/install.sh | sh) and sign in with `claude`.";
      return "Install the Claude Agent SDK: bun add --cwd ~/.local/share/omfp/claude-sdk @anthropic-ai/claude-agent-sdk";
    },
    outdatedHint: (version) =>
      `Claude Code ${version} is older than 2.1.358 and may hide newer models. Update it with \`claude update\` or reinstall from https://claude.ai/install.sh.`,
  },
  codex: {
    kind: "codex",
    name: "Codex",
    binary: "codex",
    minVersion: [0, 180, 0],
    userCandidates: (home) => [
      join(home, ".local", "bin", "codex"),
      join(home, ".codex", "packages", "standalone", "current", "bin", "codex"),
      join(home, ".bun", "bin", "codex"),
    ],
    setupHint: () =>
      "Install Codex (curl -fsSL https://chatgpt.com/codex/install.sh | sh) and sign in with `codex login`.",
    outdatedHint: (version) =>
      `Codex ${version} is older than 0.180.0 and hides newer models. Update it with \`codex update\` or install the standalone binary (curl -fsSL https://chatgpt.com/codex/install.sh | sh).`,
  },
  antigravity: {
    kind: "antigravity",
    name: "Antigravity",
    binary: "agy",
    userCandidates: (home) => [
      join(home, ".local", "bin", "agy"),
      join(home, ".local", "state", "omfp-live-o8", "bin", "agy"),
      "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    ],
    setupHint: () => "Install the Antigravity CLI (`agy`) and sign in with `agy`.",
    outdatedHint: (version) => `Antigravity ${version} may be outdated. Update the \`agy\` CLI.`,
  },
});

const VERSION_TIMEOUT_MS = 3_000;

/** Parses the first `major.minor.patch` triple from CLI version output. */
export function parseSemver(text: string): readonly [number, number, number] | undefined {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(text);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** True when `actual` is strictly older than `minimum`. */
export function isOlderVersion(
  actual: readonly [number, number, number],
  minimum: readonly [number, number, number],
): boolean {
  for (let i = 0; i < 3; i += 1) {
    if (actual[i]! !== minimum[i]!) return actual[i]! < minimum[i]!;
  }
  return false;
}

/** Whether a path sits inside an immutable system/Nix store that cannot self-update. */
function isFrozenStorePath(file: string): boolean {
  return file.startsWith("/nix/store/") || file.startsWith("/run/current-system/");
}

/** Host and filesystem probes, injectable for deterministic tests. */
export interface ConnectorEnv {
  readonly userHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly nodeName: string;
  readonly isExecutable: (file: string) => boolean;
  readonly isFile: (file: string) => boolean;
  readonly listDir: (dir: string) => readonly string[];
  readonly realpath: (file: string) => string;
  readonly readVersion: (command: string) => string | undefined;
}

function defaultIsExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function defaultIsFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

function defaultListDir(dir: string): readonly string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function defaultReadVersion(command: string): string | undefined {
  try {
    const out = Bun.spawnSync([command, "--version"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: VERSION_TIMEOUT_MS,
    });
    const combined = `${out.stdout.toString("utf8")}\n${out.stderr.toString("utf8")}`;
    const parsed = parseSemver(combined);
    return parsed ? parsed.join(".") : undefined;
  } catch {
    return undefined;
  }
}

export function sanitizeNodeName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_.-]/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .slice(0, 63);
  return cleaned || "local";
}

export function defaultConnectorEnv(): ConnectorEnv {
  return {
    userHome: homedir(),
    env: process.env,
    nodeName: sanitizeNodeName(hostname()),
    isExecutable: defaultIsExecutable,
    isFile: defaultIsFile,
    listDir: defaultListDir,
    realpath: (file) => realpathSync(file),
    readVersion: defaultReadVersion,
  };
}

interface RawProfile {
  id: string;
  kind: Kind;
  account: string;
  access: HarnessAccess;
  tools?: "native" | "omfp";
  home: string;
  claudeConfigDir?: string;
  command: string[];
  sdk?: string;
  slots: number;
  workspaces?: string[];
  workspacesIn?: string[];
  [key: string]: unknown;
}

interface RawHarnessesFile {
  version: number;
  node: string;
  slots?: number;
  profiles: RawProfile[];
  prefer?: string[];
  [key: string]: unknown;
}

function readExistingConfig(configDir: string | undefined): RawHarnessesFile | undefined {
  if (!configDir) return undefined;
  const file = join(configDir, "harnesses.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return undefined;
    throw new RpcFailure("conflict", "Cannot read harnesses.json. Check file permissions and retry.");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RpcFailure("conflict", "Cannot use harnesses.json. Fix the JSON syntax before connecting accounts.");
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    (parsed as RawHarnessesFile).version !== 1 ||
    !Array.isArray((parsed as RawHarnessesFile).profiles)
  )
    throw new RpcFailure("conflict", "Cannot use harnesses.json. Expected version 1 with a profiles list.");
  return parsed as RawHarnessesFile;
}

/**
 * Finds the preferred CLI binary for `kind` on the host, favouring self-updating user-space installs
 * (`~/.local/bin`, standalone packages) ahead of immutable `/nix/store` or `/run/current-system` binaries.
 */
export function discoverBinary(kind: Kind, host: ConnectorEnv): string | undefined {
  const spec = BLESSED[kind];
  const seen = new Set<string>();
  const tryOne = (candidate: string) => {
    if (!isAbsolute(candidate) || seen.has(candidate)) return undefined;
    seen.add(candidate);
    return host.isExecutable(candidate) ? candidate : undefined;
  };
  for (const candidate of spec.userCandidates(host.userHome)) {
    const found = tryOne(candidate);
    if (found) return found;
  }
  const pathEntries = (host.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isAbsolute(entry));
  const userDirs = pathEntries.filter((dir) => !isFrozenStorePath(dir));
  const storeDirs = pathEntries.filter((dir) => isFrozenStorePath(dir));
  for (const dir of [...userDirs, ...storeDirs]) {
    const found = tryOne(join(dir, spec.binary));
    if (found) return found;
  }
  return undefined;
}

/** Finds `@anthropic-ai/claude-agent-sdk`'s `sdk.mjs` entry on the host. */
export function discoverClaudeSdk(
  dataDir: string | undefined,
  existing: RawHarnessesFile | undefined,
  host: ConnectorEnv,
): string | undefined {
  const candidates: string[] = [];
  for (const profile of existing?.profiles ?? []) {
    if (profile.kind === "claude" && typeof profile.sdk === "string" && isAbsolute(profile.sdk))
      candidates.push(profile.sdk);
  }
  const envSdk = host.env.OMFP_CLAUDE_SDK?.trim();
  if (envSdk && isAbsolute(envSdk)) candidates.push(envSdk);
  const tail = join("node_modules", "@anthropic-ai", "claude-agent-sdk", "sdk.mjs");
  if (dataDir) candidates.push(join(dataDir, "claude-sdk", tail));
  candidates.push(join(host.userHome, ".local", "share", "omfp", "claude-sdk", tail));
  const agentsDir = join(host.userHome, ".local", "share", "omfp-agents");
  const sdkDirs = [...host.listDir(agentsDir)]
    .filter((name) => name.startsWith("claude-sdk-"))
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  for (const dir of sdkDirs) candidates.push(join(agentsDir, dir, tail));
  candidates.push(
    join(host.userHome, ".bun", "install", "global", tail),
    join("/opt/homebrew/lib", tail),
    join("/usr/local/lib", tail),
  );
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    if (host.isFile(candidate)) return candidate;
  }
  return undefined;
}

export interface ConnectorOptions {
  readonly configDir: string | undefined;
  readonly dataDir?: string;
  readonly workspacesHome?: string;
  readonly workspacePaths?: readonly string[];
  readonly host?: ConnectorEnv;
}

interface DiscoveredOne {
  readonly status: ConnectorStatus;
  readonly command?: string;
  readonly sdk?: string;
}

function inspectAll(options: ConnectorOptions, existing: RawHarnessesFile | undefined): readonly DiscoveredOne[] {
  const host = options.host ?? defaultConnectorEnv();
  return KINDS.map((kind) => {
    const spec = BLESSED[kind];
    const configured = (existing?.profiles ?? []).filter((p) => p.kind === kind);
    const connected = configured.length > 0;
    const discoveredCommand = discoverBinary(kind, host);
    const activeCommand = configured[0]?.command?.[0];
    const command =
      discoveredCommand ?? (activeCommand && host.isExecutable(activeCommand) ? activeCommand : undefined);
    const sdk = kind === "claude" ? discoverClaudeSdk(options.dataDir, existing, host) : undefined;
    const missing: ConnectorMissing[] = [];
    if (!command) missing.push("cli");
    if (kind === "claude" && !sdk) missing.push("sdk");
    const installed = command !== undefined || connected;
    const ready = missing.length === 0;
    // Check the active configured binary's version first so stale harnesses.json commands are surfaced immediately.
    const probeBinary = activeCommand && host.isExecutable(activeCommand) ? activeCommand : command;
    const version = probeBinary ? host.readVersion(probeBinary) : undefined;
    const parsed = version ? parseSemver(version) : undefined;
    const outdated = spec.minVersion !== undefined && parsed !== undefined && isOlderVersion(parsed, spec.minVersion);
    const status: ConnectorStatus = {
      kind,
      name: spec.name,
      installed,
      ready,
      connected,
      profileIds: configured.map((p) => p.id),
      ...(version !== undefined && { version }),
      ...(outdated && { outdated: true, outdatedHint: spec.outdatedHint(version!) }),
      missing,
      ...(!ready && { setupHint: spec.setupHint(missing) }),
    };
    return { status, ...(command && { command }), ...(sdk && { sdk }) };
  });
}

/** Lists the status of Claude Code, Codex and Antigravity on this daemon host (DMN-2095, DMN-2096). */
export function listConnectors(options: ConnectorOptions): ConnectorCatalog {
  let existing: RawHarnessesFile | undefined;
  try {
    existing = readExistingConfig(options.configDir);
  } catch {
    existing = undefined;
  }
  return { connectors: inspectAll(options, existing).map((one) => one.status) };
}

function uniqueId(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let i = 2; i <= 64; i += 1) {
    const candidate = `${base}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new RpcFailure("conflict", "Too many profiles in harnesses.json.");
}

function defaultProfileId(kind: Kind, access: HarnessAccess): string {
  const base = { claude: "Claude", codex: "Codex", antigravity: "Antigravity" }[kind];
  return access === "full" ? `${base}-YOLO` : base;
}

/**
 * Connects one or all ready blessed connectors into `<configDir>/harnesses.json` (mode 0600), preserving any
 * existing profiles and setting `workspacesIn` + `prefer` so new chats default to blessed connectors ahead of Pi.
 */
export function connectBlessed(
  options: ConnectorOptions,
  target: ConnectTarget,
  access: HarnessAccess = "full",
): ConnectorCatalog {
  if (!options.configDir)
    throw new RpcFailure("unsupported", "This daemon has no config directory for harnesses.json.");
  const host = options.host ?? defaultConnectorEnv();
  const existing = readExistingConfig(options.configDir);
  const discovered = inspectAll(options, existing);
  const wanted: readonly Kind[] = target === "all" ? KINDS : [target];
  const config: RawHarnessesFile = existing
    ? {
        ...existing,
        profiles: [...existing.profiles],
        ...(existing.prefer ? { prefer: [...existing.prefer] } : {}),
      }
    : {
        version: 1,
        node: host.nodeName,
        slots: 4,
        profiles: [],
      };
  const takenIds = new Set<string>();
  for (const p of config.profiles) {
    takenIds.add(p.id);
    const worker = p.checkedWorker as { id?: unknown } | undefined;
    if (worker && typeof worker.id === "string") takenIds.add(worker.id);
  }
  const resolvedHome = host.realpath(host.userHome);
  const resolvedRoot = options.workspacesHome
    ? (() => {
        try {
          return host.realpath(options.workspacesHome);
        } catch {
          return undefined;
        }
      })()
    : undefined;
  const extraWorkspaces: string[] = [];
  for (const ws of options.workspacePaths ?? []) {
    try {
      const resolved = host.realpath(ws);
      if (resolvedRoot && dirname(resolved) === resolvedRoot) continue;
      if (!extraWorkspaces.includes(resolved)) extraWorkspaces.push(resolved);
    } catch {
      // Skip disappeared workspace paths.
    }
  }
  if (!resolvedRoot && extraWorkspaces.length === 0)
    throw new RpcFailure("conflict", "No workspace folder is available to grant to this connector.");

  const addedIds: string[] = [];
  let alreadyMatched = 0;
  for (const kind of wanted) {
    const info = discovered.find((d) => d.status.kind === kind)!;
    // If an entry of this kind and access already exists, keep it untouched (idempotent, preserves bindings).
    if (config.profiles.some((p) => p.kind === kind && p.access === access)) {
      alreadyMatched += 1;
      continue;
    }
    if (!info.status.ready || !info.command) {
      if (target !== "all")
        throw new RpcFailure(
          "conflict",
          `${info.status.name} is not ready to connect. ${info.status.setupHint ?? ""}`.trim(),
        );
      continue;
    }
    // Reuse account label if another profile of this kind already uses the same resolved store (DMN-1766).
    const store = profileStore(kind, resolvedHome);
    let resolvedStore = store;
    try {
      resolvedStore = host.realpath(store);
    } catch {
      // Store directory may be created on first CLI sign-in.
    }
    const sibling = config.profiles.find((p) => {
      if (p.kind !== kind) return false;
      try {
        const pHome = host.realpath(p.home);
        const pSelected = p.claudeConfigDir ?? profileStore(kind, pHome);
        let pStore = pSelected;
        try {
          pStore = host.realpath(pSelected);
        } catch {
          // Keep unresolved path.
        }
        return pStore === resolvedStore;
      } catch {
        return false;
      }
    });
    const usedAccounts = new Set(config.profiles.filter((p) => p.kind === kind).map((p) => p.account));
    const account = sibling?.account ?? uniqueId("local", usedAccounts);
    const id = uniqueId(defaultProfileId(kind, access), takenIds);
    takenIds.add(id);
    const entry: RawProfile = {
      id,
      kind,
      account,
      access,
      tools: "omfp",
      slots: 2,
      home: resolvedHome,
      command: [info.command],
      ...(kind === "claude" && info.sdk ? { sdk: info.sdk } : {}),
      ...(resolvedRoot ? { workspacesIn: [resolvedRoot] } : {}),
      ...(extraWorkspaces.length > 0 ? { workspaces: extraWorkspaces } : {}),
    };
    config.profiles.push(entry);
    addedIds.push(id);
  }

  if (addedIds.length === 0 && alreadyMatched === 0) {
    const hints = discovered
      .filter((d) => !d.status.ready && d.status.setupHint)
      .map((d) => `${d.status.name}: ${d.status.setupHint}`)
      .join(" ");
    throw new RpcFailure("conflict", `No blessed connector is ready to connect yet. ${hints}`.trim());
  }

  if (addedIds.length > 0) {
    const prefer = [...(config.prefer ?? config.profiles.filter((p) => !addedIds.includes(p.id)).map((p) => p.id))];
    for (const id of addedIds) {
      if (!prefer.includes(id)) prefer.push(id);
    }
    config.prefer = prefer;
    mkdirSync(options.configDir, { recursive: true });
    const file = join(options.configDir, "harnesses.json");
    const tmp = join(options.configDir, `.harnesses.json.tmp.${process.pid}.${Date.now()}`);
    writeFileSync(tmp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  }
  return listConnectors(options);
}
