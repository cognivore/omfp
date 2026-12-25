/**
 * The other servers this daemon may open as their owner (DMN-2010), in `<data>/servers.json`, readable by the
 * daemon's user alone. The key kept for each was made for this omfp by that
 * server (D-45), which can take it back.
 */
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { AppId, MachineOrigin, ProfileName } from "@omfp/protocol";
import { reasonOf, settings } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";

const { bounded, exact, struct, where, str } = decode;
const FILE = "servers.json";
const MAX = 16;

const Token = where(str, (s) => /^[\x21-\x7e]{1,4096}$/.test(s));
/** `app` is what that server lists this omfp as. */
const Entry = exact(struct({ name: ProfileName, origin: MachineOrigin, app: AppId, token: Token }));
export type Entry = decode.Of<typeof Entry>;
const Saved = where(
  exact(struct({ version: where(decode.int, (n) => n === 1), servers: bounded(Entry, MAX) })),
  ({ servers }) => new Set(servers.map((m) => m.name)).size === servers.length,
);

/** A name for a server that calls itself `host`, unlike any in `taken`. */
export function nameFor(host: string, taken: readonly string[]): string {
  const base =
    host
      .replace(/\..*$/, "")
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^[^A-Za-z0-9]+/, "")
      .slice(0, 56) || "server";
  let name = base;
  for (let n = 2; taken.includes(name); n++) name = `${base}-${n}`;
  return name;
}

export class ServerBook {
  constructor(private readonly dataDir: string) {}

  all(): readonly Entry[] {
    try {
      return settings(this.dataDir, FILE, Saved)?.servers ?? [];
    } catch (cause) {
      throw new RpcFailure(
        "conflict",
        `Cannot read the saved servers. None was opened. Check that ${FILE} in omfp's data folder belongs to you and only you can read it, or remove it and pair with the servers again.`,
        { reason: reasonOf(cause) },
      );
    }
  }

  get(name: string): Entry | undefined {
    return this.all().find((entry) => entry.name === name);
  }

  /** The saved servers; throws when no further one fits. Asked before a link is spent. */
  room(): readonly Entry[] {
    const all = this.all();
    if (all.length >= MAX)
      throw new RpcFailure("limit_reached", `omfp keeps up to ${MAX} servers. Nothing was added. Remove one first.`);
    return all;
  }

  add(entry: Entry): void {
    this.#write([...this.room(), entry]);
  }

  /** The entry removed. */
  remove(name: string): Entry {
    const all = this.all();
    const entry = all.find((candidate) => candidate.name === name);
    if (entry === undefined)
      throw new RpcFailure("not_found", `There is no saved server named ${name}. Nothing changed.`);
    this.#write(all.filter((other) => other !== entry));
    return entry;
  }

  #write(servers: readonly Entry[]): void {
    const path = join(this.dataDir, FILE);
    // A reader sees the old file or the new one, never half of one.
    writeFileSync(`${path}.new`, `${JSON.stringify({ version: 1, servers })}\n`, { mode: 0o600 });
    renameSync(`${path}.new`, path);
  }
}
