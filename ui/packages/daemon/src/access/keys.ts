/**
 * The keys of the apps that may open this daemon (DMN-2000..DMN-2003). An invitation is a secret used once within
 * {@link INVITATION_MS}; an app exchanges it for a key of its own. `<data>/apps.json` holds the hash of each key, so
 * reading it lets nobody in. Invitations live in memory: a restart withdraws them.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import { AppId, AppName, MAX_APPS, type PairedApp } from "@omfp/protocol";
import { secret } from "../kernel/ids.ts";
import { reasonOf, settings } from "../operator.ts";
import { RpcFailure } from "../rpc.ts";

export const INVITATION_MS = 10 * 60_000;
const MAX_INVITATIONS = 16;
const FILE = "apps.json";
const { bounded, exact, int, str, struct, where } = decode;

const Hash = where(str, (s) => /^[0-9a-f]{64}$/.test(s));
const Entry = exact(struct({ id: AppId, name: AppName, addedAt: int, hash: Hash }));
type Entry = Readonly<decode.Of<typeof Entry>>;
const Saved = where(
  exact(struct({ version: where(int, (n) => n === 1), apps: bounded(Entry, MAX_APPS) })),
  ({ apps }) => new Set(apps.map(({ id }) => id)).size === apps.length,
);

/** The secrets are random and long, so a plain hash cannot be searched. */
const hashed = (value: string) => createHash("sha256").update(value).digest("hex");
const same = (a: string, b: string) => timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));

export class AppKeys {
  #apps: readonly Entry[];
  /** When each invitation ends, by the hash of its code. */
  readonly #invitations = new Map<string, number>();

  constructor(
    private readonly dataDir: string,
    private readonly now: () => number = Date.now,
  ) {
    try {
      this.#apps = settings(dataDir, FILE, Saved)?.apps ?? [];
    } catch (cause) {
      throw new Error(
        `Cannot read which apps may open this omfp (${reasonOf(cause)}). It did not start, so that no removed app gets back in. Check that ${join(dataDir, FILE)} belongs to you and only you can read it, or delete it and pair the apps again.`,
        { cause },
      );
    }
  }

  invite(): { readonly code: string; readonly expiresAt: number } {
    this.#expire();
    if (this.#invitations.size >= MAX_INVITATIONS)
      throw new RpcFailure(
        "limit_reached",
        `${MAX_INVITATIONS} links are waiting to be opened. No new one was made. Open one, or wait ten minutes until they end.`,
      );
    const code = secret(32);
    const expiresAt = this.now() + INVITATION_MS;
    this.#invitations.set(hashed(code), expiresAt);
    return { code, expiresAt };
  }

  /** The key of a new app, shown this once; `undefined` when the code is unknown, used or too old. */
  redeem(code: string, name: string): { readonly id: string; readonly key: string } | undefined {
    this.#expire();
    const invitation = hashed(code);
    if (!this.#invitations.has(invitation)) return undefined;
    if (this.#apps.length >= MAX_APPS)
      throw new RpcFailure("limit_reached", `omfp keeps up to ${MAX_APPS} apps. Remove one on the server first.`);
    const key = secret(32);
    const id = secret(12);
    this.#save([...this.#apps, Entry({ id, name, addedAt: this.now(), hash: hashed(key) })]);
    // Spent only once the key is saved: a full disk leaves the link usable.
    this.#invitations.delete(invitation);
    return { id, key };
  }

  /** The app a key belongs to. */
  find(key: string): string | undefined {
    const hash = hashed(key);
    return this.#apps.find((app) => same(app.hash, hash))?.id;
  }

  list(): readonly PairedApp[] {
    return this.#apps.map(({ id, name, addedAt }) => ({ id, name, addedAt }));
  }

  remove(id: string): void {
    const rest = this.#apps.filter((app) => app.id !== id);
    if (rest.length === this.#apps.length)
      throw new RpcFailure("not_found", "That app is not paired with this omfp any more. Nothing changed.");
    this.#save(rest);
  }

  #expire(): void {
    const now = this.now();
    for (const [code, end] of this.#invitations) if (end <= now) this.#invitations.delete(code);
  }

  #save(apps: readonly Entry[]): void {
    const path = join(this.dataDir, FILE);
    // A reader sees the old file or the new one, never half of one.
    writeFileSync(`${path}.new`, `${JSON.stringify({ version: 1, apps })}\n`, { mode: 0o600 });
    renameSync(`${path}.new`, path);
    this.#apps = apps;
  }
}
