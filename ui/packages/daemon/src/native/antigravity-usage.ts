/**
 * The windows of an Antigravity account (DMN-2103). A turn says nothing about them, so the CLI is asked for its usage
 * once turns ran: at most every five minutes, and at once when a limit stopped one. Asking starts no model turn, and
 * an answer that does not come changes nothing.
 */
import { isObject, type LimitWindow } from "@omfp/core";
import { type AccountLimits, limitWindow } from "./limits.ts";
import type { Invocation } from "./pipe.ts";

const EVERY_MS = 5 * 60_000;
const DEADLINE_MS = 20_000;
const OUTPUT_MAX = 256 * 1024;
const LENGTHS: ReadonlyMap<unknown, string> = new Map([
  ["5h", "5-hour"],
  ["weekly", "weekly"],
]);

/** The windows in the answer of `agy usage --json`: those of each group of models. */
export function antigravityWindows(answer: unknown): readonly LimitWindow[] {
  const { status, command } = isObject(answer) ? answer : {};
  const data = status === "SUCCESS" && isObject(command) ? command.data : undefined;
  const groups: readonly unknown[] = isObject(data) && Array.isArray(data.groups) ? data.groups : [];
  return groups.filter(isObject).flatMap(({ name, buckets }) => {
    const group = typeof name === "string" ? name.replace(/ models$/i, "") : "";
    return (Array.isArray(buckets) ? buckets : []).filter(isObject).flatMap((bucket) => {
      const { id, window, remaining_fraction: left, reset_time: reset } = bucket;
      if (typeof id !== "string" || typeof window !== "string") return [];
      const used = typeof left === "number" ? Math.round(1_000 * (1 - left)) / 10 : undefined;
      const at = typeof reset === "string" ? Date.parse(reset) : Number.NaN;
      const label = [group, LENGTHS.get(window) ?? window].filter(Boolean).join(" ");
      return limitWindow(id, label, used, Number.isNaN(at) ? undefined : at);
    });
  });
}

export class AntigravityUsage {
  #at = Number.NEGATIVE_INFINITY;
  #asked: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
  readonly #closed = new AbortController();

  constructor(
    private readonly invocation: Invocation,
    private readonly limits: AccountLimits,
  ) {}

  /** Asks again when the last answer has aged, or when a limit just stopped a turn (`limited`). */
  refresh(limited: boolean): void {
    const now = Date.now();
    if (this.#asked || this.#closed.signal.aborted || (!limited && now - this.#at < EVERY_MS)) return;
    this.#at = now;
    void this.#ask().catch(() => undefined);
  }

  async close(): Promise<void> {
    this.#closed.abort();
    await this.#asked?.exited;
  }

  async #ask() {
    const { command, cwd, env } = this.invocation;
    const child = Bun.spawn([...command, "--app_data_dir=antigravity-acp", "usage", "--json"], {
      cwd,
      env: { ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      timeout: DEADLINE_MS,
      killSignal: "SIGKILL",
      maxBuffer: OUTPUT_MAX,
      signal: this.#closed.signal,
    });
    this.#asked = child;
    try {
      const [text] = await Promise.all([new Response(child.stdout).text(), child.exited]);
      if (!this.#closed.signal.aborted) this.limits.note(antigravityWindows(JSON.parse(text)));
    } finally {
      this.#asked = undefined;
    }
  }
}
