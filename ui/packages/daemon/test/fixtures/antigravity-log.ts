// The session log of agy 1.6: its steps, as far as the adapter reads them (DMN-2101). The payloads have the framing of
// the real protobuf records, captured from the CLI against a loopback provider.
import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

/** A user's message, the model's answer, and an error. */
export const STEP = { prompt: 14, answer: 15, error: 17 } as const;

export function logSteps(store: string, session: string, steps: readonly (readonly [type: number, text: string])[]) {
  const folder = join(store, "antigravity-acp", "conversations");
  mkdirSync(folder, { recursive: true });
  using db = new Database(join(folder, `${session}.db`), { create: true, strict: true });
  db.run("PRAGMA journal_mode = WAL");
  db.run(
    "CREATE TABLE IF NOT EXISTS steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, step_format integer NOT NULL DEFAULT 0, PRIMARY KEY (idx))",
  );
  const add = db.query("INSERT INTO steps (step_type, status, step_payload) VALUES (?, 3, ?)");
  for (const [type, text] of steps) {
    // Fields 2 and 3 of the error record: the text, then the text again with a stack trace.
    const payload = `\u0008\u0011\u0012\u007f${text}\u001a\u007f${text}\n(1) attached stack trace\n  | private-frame`;
    add.run(type, Buffer.from(type === STEP.error ? payload : text));
  }
}
