/** UI-2145, AGT-554. References survive history replay and never select by virtual row. */
import { expect, test } from "bun:test";
import {
  agentMessage,
  messageAnchor,
  messageIndex,
  messageText,
  parseMessageAnchor,
  parseThreadReference,
  type TranscriptEntry,
  threadLinkUrl,
  threadReferences,
} from "../src/index.ts";

const entries: readonly TranscriptEntry[] = [
  { message_id: null, message: { role: "user", timestamp: 20, content: " one\n " } },
  { message_id: "20", message: { role: "assistant", timestamp: 20, content: [{ type: "text", text: "two" }] } },
  { message_id: null, message: { role: "toolResult", timestamp: 20 } },
  { message_id: "20", message: { role: "assistant", timestamp: 20, content: [{ type: "text", text: "three" }] } },
  { message_id: null, message: { role: "user", content: "older format" } },
];

// spec: UI-2145
test("the message's role, time and occurrence distinguish same-millisecond entries through replay", () => {
  expect(messageAnchor(entries, 0)).toBe("u-20-0");
  expect(messageAnchor(entries, 1)).toBe("a-20-0");
  expect(messageAnchor(entries, 3)).toBe("a-20-1");
  expect(messageAnchor(entries, 2)).toBeUndefined();
  expect(messageAnchor(entries, -1)).toBeUndefined();
  const extra: TranscriptEntry = { message_id: null, message: { role: "user", timestamp: 21, content: "later" } };
  for (const index of [0, 1, 3, 4]) {
    const key = messageAnchor(entries, index);
    if (!key) throw new Error("Each saved prompt and reply must have a reference");
    expect(parseMessageAnchor(key)).toBe(key);
    for (const length of [index + 1, entries.length]) {
      const replayed = structuredClone([extra, ...entries.slice(0, length), extra]);
      expect(messageIndex(replayed, key)).toBe(index + 1);
    }
  }
  expect(messageIndex(entries.slice(0, 3), "a-20-1")).toBeUndefined();
  expect(messageIndex(entries, "u-21-0")).toBeUndefined();
});

// spec: UI-2145, UI-2149
test("zero and the largest client address round-trip, while unusable journal times count as absent", () => {
  const legacy = [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1].map(
    (timestamp): TranscriptEntry => ({ message_id: null, message: { role: "user", timestamp, content: "draft" } }),
  );
  expect(legacy.map((_, i) => messageAnchor(legacy, i))).toEqual(["u-0-0", "u-x-0", "u-x-1", "u-x-2"]);
  const last = "a-9007199254740991-4294967295";
  const uri = threadLinkUrl("01K", last);
  expect(parseMessageAnchor(last)).toBe(last);
  expect([...threadReferences(uri)].map((match) => match.reference)).toEqual([{ threadId: "01K", message: last }]);
  for (const anchor of ["u-9007199254740992-0", "a-7-4294967296", "u-1-00"]) {
    expect(parseMessageAnchor(anchor)).toBeUndefined();
    expect([...threadReferences(`omfp://thread/01K#message=${anchor}`)]).toEqual([]);
  }
});

// spec: AGT-554
test("message text preserves the author's whitespace and Markdown and excludes other content", () => {
  expect(messageText({ role: "user", content: "  no trimming\n" })).toBe("  no trimming\n");
  expect(
    messageText({
      role: "user",
      content: [
        { type: "image", data: "secret" },
        { type: "text", text: "caption" },
      ],
    }),
  ).toBe("caption");
  expect(
    messageText({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private" },
        { type: "text", text: "**answer**" },
        { type: "toolCall", name: "hidden" },
        { type: "text", text: "  code" },
      ],
      errorMessage: "diagnostic",
    }),
  ).toBe("**answer**\n\n  code");
  expect(messageText({ role: "toolResult", content: [{ type: "text", text: "private" }] })).toBe("");
  expect(messageText(agentMessage({ role: "user", content: 4 }))).toBe("");
  expect(
    messageText(
      agentMessage({
        role: "assistant",
        content: [
          null,
          { type: "text", text: {} },
          { type: "addedLater", text: "ignore" },
          { type: "text", text: "yes" },
        ],
      }),
    ),
  ).toBe("yes");
});

// spec: UI-2145, AGT-554
test("canonical references round-trip and invalid message addresses never fall back to the whole chat", () => {
  for (const key of [
    "",
    "u-1-",
    "m-1-1",
    "u-01-1",
    "a--1-1",
    "u-1-1/",
    "a-12345678901234567890-1",
    "a-9999999999999999-1",
    "u-1-0\n",
  ]) {
    expect(parseMessageAnchor(key)).toBeUndefined();
    expect(parseThreadReference(`omfp://thread/t2#message=${key}`)).toBeUndefined();
  }
  const url = threadLinkUrl("t2", "a-20-1");
  expect(url).toBe("omfp://thread/t2#message=a-20-1");
  expect(parseThreadReference(url)).toEqual({ threadId: "t2", message: "a-20-1" });
  expect(Object.isFrozen(parseThreadReference(url))).toBe(true);
  for (const value of [
    "",
    "t2",
    "thread://t2",
    "omfp://server/t2",
    "omfp://thread/",
    "omfp://thread/t2?x",
    `${url}&other`,
    `${url}/more`,
  ]) {
    expect(parseThreadReference(value)).toBeUndefined();
  }
  const text = `One (omfp://thread/t1), two <${url}>. omfp://thread/t1/file and omfp://thread/t2#message=bad`;
  const found = [...threadReferences(text)];
  expect(found.map(({ start, end }) => text.slice(start, end))).toEqual(["omfp://thread/t1", `<${url}>`]);
  expect(found.map(({ reference }) => reference)).toEqual([{ threadId: "t1" }, { threadId: "t2", message: "a-20-1" }]);
});
