/**
 * How an Antigravity turn really ended (DMN-2101). When its provider refuses a request, the CLI writes the error into
 * the reply and reports an ordinary end of the turn, so a used up allowance looks like an answer. Its own session log
 * tells the two apart: the steps of a failed turn end with an error. The log is only read, and only for the steps of
 * the turn that just ended.
 */
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { isTransient, providerText, resetIn } from "../agent/limits.ts";
import { BUSY, limitFailure, type Reason } from "./limits.ts";

/** The types of a step in the log: the model's answer, and an error. */
const ANSWER = 15;
const ERROR = 17;
/** The error text leads a payload; a stack trace follows it. */
const PAYLOAD_MAX = 16_384;
const SESSION = /^[\w-]{1,128}$/;
/** An error text as it stands between the fields of its record. */
const WORDING =
  /(?:agent executor error: |Error \d{3}, Message: |[A-Z][A-Z_]{3,40} \(code \d{3}\): |There was a network issue)(?:\P{Cc}|[\t\n\r])*/u;

type Ending = { readonly kind: "answer" } | { readonly kind: "error"; readonly text: string };

export class SessionLog {
  readonly #file: string | undefined;
  #last = -1;

  constructor(store: string, session: string) {
    if (SESSION.test(session)) this.#file = join(store, "antigravity-acp", "conversations", `${session}.db`);
  }

  /** The steps written so far belong to earlier turns. */
  mark(): void {
    const last = this.#read<{ idx: unknown }>("SELECT max(idx) AS idx FROM steps")?.idx;
    this.#last = typeof last === "number" ? last : -1;
  }

  /** The last step since the mark, when it is an answer or an error; `undefined` when the log does not say. */
  ending(): Ending | undefined {
    const step = this.#read<{ type: unknown; payload: unknown }>(
      "SELECT step_type AS type, substr(step_payload, 1, ?2) AS payload FROM steps WHERE idx > ?1 ORDER BY idx DESC LIMIT 1",
      this.#last,
      PAYLOAD_MAX,
    );
    if (step?.type === ANSWER) return { kind: "answer" };
    if (step?.type !== ERROR) return undefined;
    const text = step.payload instanceof Uint8Array ? new TextDecoder().decode(step.payload) : "";
    return { kind: "error", text: WORDING.exec(text)?.[0].split("\n(1) attached stack trace")[0] ?? "" };
  }

  #read<Row>(query: string, ...values: number[]): Row | undefined {
    if (this.#file === undefined) return undefined;
    try {
      using db = new Database(this.#file, { readonly: true, strict: true });
      db.run("PRAGMA busy_timeout = 100");
      return db.query<Row, number[]>(query).get(...values) ?? undefined;
    } catch {
      return undefined;
    }
  }
}

/** The CLI writes an error into the reply as a chunk of its own, the last one. */
const BANNER = "\n\u26a0 ";
const ERROR_BANNER = `${BANNER}agent executor error: `;
export const isBanner = (chunk: string) => chunk.startsWith(BANNER);

const UNFINISHED: ReadonlyMap<unknown, string> = new Map([
  ["max_tokens", "Antigravity reached the longest reply its model allows. Ask it to continue."],
  ["max_turn_requests", "Antigravity made the most requests it allows for one turn. Ask it to continue."],
]);
const STOPPED =
  "Antigravity stopped before finishing this turn. Check the native session and its limits before continuing.";

/** Why Antigravity stopped a turn, from the text of its error. */
export function antigravityFailure(text: string, now: number): Reason | undefined {
  const said = text
    .slice(0, PAYLOAD_MAX)
    .replace(/^\s*\u26a0\s*/, "")
    .replace(/^(?:agent executor error: |generating and executing: )+/, "");
  const api = /Error (\d{3}), Message: (.+?), Status: ([A-Z_]+|\d{3}[^,\n]*)/s.exec(said);
  const coded = api ? null : /([A-Z][A-Z_]+) \(code (\d{3})\): (.+)$/s.exec(said);
  const status = Number(api?.[1] ?? coded?.[2]);
  const name = api?.[3] ?? coded?.[1];
  const message = providerText(api?.[2] ?? coded?.[3] ?? said);
  if (message === undefined) return undefined;
  if (status === 429 || name === "RESOURCE_EXHAUSTED") return { message, failure: limitFailure(resetIn(said, now)) };
  const busy = Number.isNaN(status) ? isTransient(said) : status >= 500 || status === 408;
  return busy ? { message, failure: BUSY } : { message };
}

/**
 * Why the turn that ended for `stop` failed; `undefined` when it did not. `banner` is what looked like an error at the
 * end of the reply: the model's own words when the log ends with its answer.
 */
export function antigravityStop(
  stop: unknown,
  banner: string | undefined,
  log: SessionLog,
  now: number,
): Reason | undefined {
  const ending = log.ending();
  const told = ending === undefined && banner?.startsWith(ERROR_BANNER);
  const failed = ending?.kind === "error" || told;
  const reason = failed ? antigravityFailure(banner ?? (ending?.kind === "error" ? ending.text : ""), now) : undefined;
  // The CLI reports a used up quota as a refusal, and nothing else.
  if (stop === "refusal") {
    const message = reason?.message ?? "You have reached your Antigravity quota for this period.";
    return { message, failure: limitFailure(reason?.failure?.resetsAt) };
  }
  if (failed) return reason ?? { message: STOPPED };
  if (stop === "end_turn") return undefined;
  return { message: UNFINISHED.get(stop) ?? STOPPED };
}
