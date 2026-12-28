/**
 * Reading what a provider wrote about a turn it stopped (DMN-2099, DMN-2100): what of it a user sees, when it says the
 * allowance comes back, and whether the failure passes by itself. The same wordings reach every harness, as the native
 * CLIs relay them and as Pi's providers do.
 */

/** Longest text shown, in characters. */
const TEXT_MAX = 600;
/** Text read for a reset: an error can carry a stack trace or a whole response. */
const READ_MAX = 16_384;
/** A reset further away than this is no reset of an allowance. */
const FURTHEST_MS = 400 * 86_400_000;

/** `raw` as one line for the user, without control or direction characters; `undefined` when nothing is left. */
export function providerText(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const line = Bun.stripANSI(raw)
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .trim();
  if (line === "") return undefined;
  // Two code units hold any character, so this much decides whether the line is too long.
  const characters = Array.from(line.slice(0, 2 * (TEXT_MAX + 1)));
  return characters.length > TEXT_MAX
    ? `${characters
        .slice(0, TEXT_MAX - 1)
        .join("")
        .trimEnd()}…`
    : line;
}

const UNIT_MS: Readonly<Record<string, number>> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };
const PART = String.raw`\d+(?:\.\d+)?\s*(?:d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ecs?|econds?)?)(?![a-z])`;

/** The length of `4m42s`, `3 days, 5 hours` or `~12 min`; `undefined` without any part. */
export function durationMs(text: string): number | undefined {
  let total: number | undefined;
  for (const [part] of text.matchAll(new RegExp(PART, "gi"))) {
    const unit = UNIT_MS[/[dhms]/i.exec(part)?.[0].toLowerCase() ?? ""] ?? 0;
    total = (total ?? 0) + Number.parseFloat(part) * unit;
  }
  return total;
}

type Reader = readonly [pattern: RegExp, read: (found: string, now: number) => number | undefined];
const later = (found: string, now: number) => {
  const length = durationMs(found);
  return length === undefined ? undefined : now + length;
};
/** The wordings of a reset, the most exact first. */
const RESETS: readonly Reader[] = [
  [/quotaResetTimeStamp"?\s*[:=]\s*"?([\dTZ:.+-]+)/i, (found) => Date.parse(found)],
  // Unix seconds, or milliseconds.
  [/resets?_at"?\s*[:=]\s*"?(\d{10,13})\b/i, (found) => Number(found) * (found.length > 11 ? 1 : 1_000)],
  [/resets?_in_seconds"?\s*[:=]\s*"?(\d{1,9})\b/i, (found, now) => now + Number(found) * 1_000],
  [/quotaResetDelay"?\s*[:=]\s*"?([\dhms.]+)/i, later],
  [/retryDelay"?\s*[:=]\s*"?([\dhms.]+)/i, later],
  [
    new RegExp(
      String.raw`\b(?:resets?|refresh(?:es)?|try again|retry|available)\s+(?:in|after)\s+~?(${PART}(?:[\s,]*(?:and\s+)?${PART})*)`,
      "i",
    ),
    later,
  ],
];

/** When `text` says the allowance comes back, Unix ms; `undefined` when it does not, or names a time already past. */
export function resetIn(text: string, now: number): number | undefined {
  const start = text.slice(0, READ_MAX);
  for (const [pattern, read] of RESETS) {
    const found = pattern.exec(start)?.[1];
    const at = found === undefined ? undefined : read(found, now);
    if (at !== undefined && at > now && at - now < FURTHEST_MS) return Math.round(at);
  }
  return undefined;
}

/** How providers, proxies, Node and Go word it. */
const TRANSIENT = new RegExp(
  String.raw`\b(?:${[
    "overloaded",
    "(?:at|over) capacity",
    "high demand",
    "(?:temporarily|currently|service) unavailable",
    "server error",
    "bad gateway",
    "time[ds]?[ -]?out",
    "deadline exceeded",
    "network (?:error|issue|is unreachable)",
    "connection (?:error|refused|reset|closed|lost|failed)",
    "no such host",
    "broken pipe",
    "fetch failed",
    "socket hang up",
    "stream (?:idle|ended|closed|disconnected)",
    "EOF",
    "ECONN[A-Z]+",
    "ETIMEDOUT",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EPIPE",
  ].join("|")})\b`,
  "i",
);

/** Whether `text` tells of a provider that is overloaded or out of reach, which passes by itself. */
export function isTransient(text: string): boolean {
  return TRANSIENT.test(text.slice(0, READ_MAX));
}
