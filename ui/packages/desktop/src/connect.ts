/**
 * `omfp connect [<kind>]` (DMN-2095, DMN-2096, PRT-747): T3-style setup for the blessed native connectors
 * (Claude Code, Codex and Antigravity). Calls the daemon's `harnesses.connectors` / `harnesses.connect` so it works
 * identically against local and remote daemons without duplicating configuration logic.
 */

import type { ConnectorCatalog, ConnectorStatus, ConnectTarget, HarnessAccess } from "@omfp/protocol";
import { Connection, MethodError, resolveTarget } from "./remote.ts";

export const CONNECT_USAGE = `usage: omfp connect [claude|codex|antigravity|all] [--status] [--full | --supervised]
                    [--connect <url>] [--token <token>] [--data-dir <dir>] [--json]`;

export const CONNECT_HELP = `${CONNECT_USAGE}

Connects locally installed blessed native connectors (Claude Code, Codex, Antigravity)
to omfp's harnesses.json using their standard user homes and workspace coverage.

  <kind>               claude, codex, antigravity, or all (default: all)
  --status             inspect connector readiness and outdated CLIs without changing harnesses.json
  --full               grant unattended (Full YOLO) access when adding profiles (default)
  --supervised         grant supervised (approval-prompt) access when adding profiles
  --connect <url>      target daemon URL (default: $OMFP_URL or local 127.0.0.1:7420)
  --token <token>      daemon access token
  --data-dir <dir>     daemon data directory holding the token file
  --json               print the ConnectorCatalog as JSON`;

export interface ConnectIo {
  stdout(text: string): void | Promise<void>;
  stderr(text: string): void | Promise<void>;
  env?: Readonly<Record<string, string | undefined>>;
}

const processIo: ConnectIo = {
  env: process.env,
  stdout: async (text) => {
    await Bun.write(Bun.stdout, text);
  },
  stderr: async (text) => {
    await Bun.write(Bun.stderr, text);
  },
};

function formatRow(c: ConnectorStatus): string {
  const version = c.version ? ` (${c.version})` : "";
  const state = c.connected
    ? c.outdated
      ? `connected [${c.profileIds.join(", ")}] — OUTDATED`
      : `connected [${c.profileIds.join(", ")}]`
    : c.ready
      ? c.outdated
        ? "ready — OUTDATED"
        : "ready"
      : `missing ${c.missing.join(", ")}`;
  const lines = [`  ${c.name}${version}: ${state}`];
  if (c.outdatedHint) lines.push(`    ! ${c.outdatedHint}`);
  if (!c.connected && c.setupHint) lines.push(`    → ${c.setupHint}`);
  return lines.join("\n");
}

function formatCatalog(catalog: ConnectorCatalog): string {
  return `${catalog.connectors.map(formatRow).join("\n")}\n`;
}

const TARGETS = new Set<ConnectTarget>(["claude", "codex", "antigravity", "all"]);
const VALUE_OPTS = new Set(["connect", "token", "data-dir"]);

export async function connectCommand(
  args: string[],
  io: ConnectIo = processIo,
  resolve: typeof resolveTarget = resolveTarget,
): Promise<number> {
  let statusOnly = false;
  let json = false;
  let access: HarnessAccess | undefined;
  let target: ConnectTarget | undefined;
  const values = new Map<string, string>();
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      await io.stdout(`${CONNECT_HELP}\n`);
      return 0;
    }
    if (arg === "--status") {
      statusOnly = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--full" || arg === "--yolo") {
      if (access !== undefined && access !== "full") {
        await io.stderr(`omfp connect: choose either --full or --supervised\n${CONNECT_USAGE}\n`);
        return 2;
      }
      access = "full";
      continue;
    }
    if (arg === "--supervised") {
      if (access !== undefined && access !== "supervised") {
        await io.stderr(`omfp connect: choose either --full or --supervised\n${CONNECT_USAGE}\n`);
        return 2;
      }
      access = "supervised";
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = arg.slice(2, eq < 0 ? undefined : eq);
      if (!VALUE_OPTS.has(name)) {
        await io.stderr(`omfp connect: unknown option ${arg}\n${CONNECT_USAGE}\n`);
        return 2;
      }
      const value = eq < 0 ? args[++i] : arg.slice(eq + 1);
      if (value === undefined) {
        await io.stderr(`omfp connect: --${name} needs a value\n${CONNECT_USAGE}\n`);
        return 2;
      }
      values.set(name, value);
      continue;
    }
    if (target !== undefined || !TARGETS.has(arg as ConnectTarget)) {
      await io.stderr(`omfp connect: invalid connector ${arg}\n${CONNECT_USAGE}\n`);
      return 2;
    }
    target = arg as ConnectTarget;
  }

  const env = io.env ?? {};
  const given = values.get("connect");
  const daemon = given ?? (env.OMFP_URL || undefined);
  const token = values.get("token") ?? (given === undefined ? env.OMFP_TOKEN || undefined : undefined);
  const dataDir = values.get("data-dir");
  let conn: Connection;
  try {
    const resolved = await resolve({
      ...(daemon === undefined ? {} : { daemon }),
      ...(token === undefined ? {} : { token }),
      ...(dataDir === undefined ? {} : { dataDir }),
    });
    conn = await Connection.open(resolved);
  } catch (error) {
    await io.stderr(`omfp connect: ${error instanceof Error ? error.message : String(error)}\n`);
    return 3;
  }
  try {
    const result = statusOnly
      ? ((await conn.call("harnesses.connectors", {})) as ConnectorCatalog)
      : ((await conn.call("harnesses.connect", {
          kind: target ?? "all",
          ...(access === undefined ? {} : { access }),
        })) as ConnectorCatalog);
    await io.stdout(json ? `${JSON.stringify(result, null, 2)}\n` : formatCatalog(result));
    return 0;
  } catch (error) {
    await io.stderr(`omfp connect: ${error instanceof Error ? error.message : String(error)}\n`);
    return error instanceof MethodError ? 1 : 3;
  } finally {
    conn.close();
  }
}
