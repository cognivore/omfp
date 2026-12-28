/**
 * Thread and message references (UI-045, UI-2145, AGT-554). A reference names a location on this daemon.
 * The window resolves it against its index. The reader still has to check the caller and look up the saved thread.
 */

import { isObject } from "./json.ts";
import type { TranscriptEntry } from "./state.ts";
import type { AgentMessage, AssistantMessage } from "./wire.ts";

/** The scheme and path every thread link starts with. */
export const THREAD_LINK_PREFIX = "omfp://thread/";

/** The thread a link's target names (`omfp://thread/<id>`, with or without a trailing `/`, query or fragment), its id
 * percent-decoded; `undefined` for every other target. */
export function threadLinkId(href: string | undefined): string | undefined {
  if (href === undefined || href.slice(0, THREAD_LINK_PREFIX.length).toLowerCase() !== THREAD_LINK_PREFIX) {
    return undefined;
  }
  const [segment = ""] = href.slice(THREAD_LINK_PREFIX.length).split(/[/?#]/, 1);
  let id: string;
  try {
    id = decodeURIComponent(segment).trim();
  } catch {
    return undefined;
  }
  return id === "" ? undefined : id;
}

/** The exact reference copied into a prompt. Markdown links may also carry older, display-only fragments. */
export function threadLinkUrl(threadId: string, message?: MessageAnchor): string {
  return `${THREAD_LINK_PREFIX}${encodeURIComponent(threadId)}${message === undefined ? "" : `#message=${message}`}`;
}

/** The role and timestamp persisted by both Pi and native journals, then the occurrence at that millisecond.
 * Legacy messages without a timestamp count separately in transcript order. Tool and notice rows never count. */
type Stamp = `${"u" | "a"}-${number | "x"}`;
export type MessageAnchor = `${Stamp}-${number}`;

function stamp(message: AgentMessage): Stamp | undefined {
  if (message.role !== "user" && message.role !== "assistant") return;
  const at = message.timestamp;
  return `${message.role === "user" ? "u" : "a"}-${typeof at === "number" && Number.isSafeInteger(at) && at >= 0 ? at : "x"}`;
}

function isAnchor(value: string): value is MessageAnchor {
  const match = /^[ua]-(x|0|[1-9]\d{0,15})-(0|[1-9]\d{0,9})$/.exec(value);
  return match !== null && (match[1] === "x" || Number.isSafeInteger(Number(match[1]))) && Number(match[2]) < 2 ** 32;
}

export function parseMessageAnchor(value: string): MessageAnchor | undefined {
  return value.length <= 29 && isAnchor(value) ? value : undefined;
}

/** Called only on copy, never once per row during render. */
export function messageAnchor(entries: readonly TranscriptEntry[], index: number): MessageAnchor | undefined {
  const entry = entries[index];
  const key = entry && stamp(entry.message);
  if (key === undefined) return;
  let occurrence = 0;
  for (let i = 0; i < index; i++) {
    const earlier = entries[i];
    if (earlier && stamp(earlier.message) === key) occurrence++;
  }
  return `${key}-${occurrence}`;
}

/** The saved entry, independent of the viewport, tool grouping and display preferences. */
export function messageIndex(entries: readonly TranscriptEntry[], anchor: MessageAnchor): number | undefined {
  const at = anchor.lastIndexOf("-");
  const key = anchor.slice(0, at);
  let remaining = Number(anchor.slice(at + 1));
  for (const [index, entry] of entries.entries()) {
    if (stamp(entry.message) === key && remaining-- === 0) return index;
  }
  return;
}

/** Only what the author wrote. Keep whitespace and Markdown source, omit tools, reasoning, attachments and errors. */
export function messageText(message: AgentMessage | AssistantMessage): string {
  if (message.role !== "user" && message.role !== "assistant") return "";
  // The wire decoder checks the role but deliberately leaves content open to extensions.
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!isObject(block) || block.type !== "text") continue;
    const text = block.text;
    if (typeof text === "string" && text !== "") parts.push(text);
  }
  return parts.join("\n\n");
}

export interface ThreadReference {
  readonly threadId: string;
  readonly message?: MessageAnchor;
}

/** Unlike the kit's general Markdown targets, a request to read a specific message must never widen to a chat. */
export function parseThreadReference(uri: string): ThreadReference | undefined {
  if (uri.length > 192 || !uri.startsWith(THREAD_LINK_PREFIX)) return;
  const match = /^([A-Za-z0-9_-]{1,128})(?:#message=(.+))?$/.exec(uri.slice(THREAD_LINK_PREFIX.length));
  const threadId = match?.[1];
  if (threadId === undefined) return;
  if (match?.[2] === undefined) return Object.freeze({ threadId });
  const message = parseMessageAnchor(match[2]);
  return message === undefined ? undefined : Object.freeze({ threadId, message });
}

/** Exact tokens in plain text, optionally surrounded by angle brackets. Never link a prefix of a longer URI. */
export function* threadReferences(text: string) {
  if (!text.includes(THREAD_LINK_PREFIX)) return;
  const token =
    /(^|[\s([{"'“‘])(<)?(omfp:\/\/thread\/[\w-]{1,128}(?:#message=[\w-]{1,29})?)(>)?(?=$|[\s)\]}"'”’]|[.,;:!?](?:\s|$))/gu;
  for (const match of text.matchAll(token)) {
    if (Boolean(match[2]) !== Boolean(match[4])) continue;
    const reference = parseThreadReference(match[3] ?? "");
    if (!reference) continue;
    yield Object.freeze({
      start: match.index + (match[1]?.length ?? 0),
      end: match.index + match[0].length,
      reference,
    });
  }
}
