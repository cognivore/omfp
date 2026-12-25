/**
 * The other machines this daemon may open as their owner (DMN-1870), in `<data>/machines.json`, readable by the
 * daemon's user alone. The token kept for each is the one its own windows use: whoever holds it already controls that
 * machine, which is what adding it proves.
 */
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { MachineOrigin, ProfileName } from "@omfp/protocol";
import { reasonOf, settings } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";

const { bounded, exact, struct, where, str } = decode;
const FILE = "machines.json";
const MAX = 16;

const Token = where(str, (s) => /^[\x21-\x7e]{1,4096}$/.test(s));
const Entry = exact(struct({ name: ProfileName, origin: MachineOrigin, token: Token }));
export type Entry = decode.Of<typeof Entry>;
const Saved = where(
  exact(struct({ version: where(decode.int, (n) => n === 1), machines: bounded(Entry, MAX) })),
  ({ machines }) => new Set(machines.map((m) => m.name)).size === machines.length,
);

/** The machine a sign-in link opens; `undefined` when it names no address the daemon may call or carries no token. */
export function parseLink(name: string, link: string): Entry | undefined {
  let url: URL;
  try {
    url = new URL(link.trim());
  } catch {
    return undefined;
  }
  if (url.hostname === "localhost") url.hostname = "127.0.0.1";
  const token = url.hash
    .slice(1)
    .split("&")
    .find((part) => part.startsWith("token="));
  if (token === undefined) return undefined;
  try {
    return Entry({ name, origin: url.origin, token: decodeURIComponent(token.slice("token=".length)) });
  } catch (error) {
    if (error instanceof decode.Invalid || error instanceof URIError) return undefined;
    throw error;
  }
}

export class MachineBook {
  constructor(private readonly dataDir: string) {}

  all(): readonly Entry[] {
    try {
      return settings(this.dataDir, FILE, Saved)?.machines ?? [];
    } catch (cause) {
      throw new RpcFailure(
        "conflict",
        `Cannot read the saved machines. None was opened. Check that ${FILE} in omfp's data folder belongs to you and only you can read it, or remove it and add the machines again.`,
        { reason: reasonOf(cause) },
      );
    }
  }

  get(name: string): Entry | undefined {
    return this.all().find((entry) => entry.name === name);
  }

  /** Saves `entry` in place of one of the same name. */
  put(entry: Entry): void {
    const rest = this.all().filter(({ name }) => name !== entry.name);
    if (rest.length >= MAX)
      throw new RpcFailure("limit_reached", `omfp keeps up to ${MAX} machines. Nothing was added. Remove one first.`);
    this.#write([...rest, entry]);
  }

  remove(name: string): void {
    const all = this.all();
    if (!all.some((entry) => entry.name === name))
      throw new RpcFailure("not_found", `There is no saved machine named ${name}. Nothing changed.`);
    this.#write(all.filter((entry) => entry.name !== name));
  }

  #write(machines: readonly Entry[]): void {
    const path = join(this.dataDir, FILE);
    // A reader sees the old file or the new one, never half of one.
    writeFileSync(`${path}.new`, `${JSON.stringify({ version: 1, machines })}\n`, { mode: 0o600 });
    renameSync(`${path}.new`, path);
  }
}
