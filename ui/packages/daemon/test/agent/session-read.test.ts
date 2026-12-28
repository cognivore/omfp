/** Native tool argument and output boundaries (AGT-555). */
import { expect, test } from "bun:test";
import type { TranscriptEntry } from "@omfp/core";
import { sessionPage, sessionRequest } from "../../src/native/session-read.ts";

const reference = "omfp://thread/01HZ0000000000000000000000";
const single = `${reference}#message=a-5-0`;
const transcript: readonly TranscriptEntry[] = [
  { message_id: null, message: { role: "user", content: "Earlier" } },
  {
    message_id: "5",
    message: {
      role: "assistant",
      timestamp: 5,
      content: [
        { type: "thinking", thinking: "internal" },
        { type: "text", text: `${"x".repeat(16383)}🌤 time` },
      ],
      errorMessage: "diagnostic",
    },
  },
  { message_id: null, message: { role: "user", content: "Later" } },
];

// spec: AGT-555
test("a long shared reply pages on a Unicode boundary without adjacent prompts, thinking or failures", () => {
  const request = { reference: single, cursor: { entry: 0, offset: 0 } };
  const query = sessionRequest(request);
  request.reference = reference;
  request.cursor.offset = 34;
  const next = { entry: 0, offset: 16383 };
  expect(sessionPage(transcript, query)).toBe(
    JSON.stringify({ messages: [{ role: "assistant", text: "x".repeat(16383) }], next }),
  );
  expect(sessionPage(transcript, sessionRequest({ reference: single, cursor: next }))).toBe(
    JSON.stringify({ messages: [{ role: "assistant", text: "🌤 time" }] }),
  );
  for (const cursor of [
    { entry: 1, offset: 0 },
    { entry: 0, offset: 16384 },
    { entry: 0, offset: 99999 },
  ]) {
    expect(() => sessionPage(transcript, sessionRequest({ reference: single, cursor }))).toThrow(/cursor/i);
  }
});

// spec: AGT-555
test("session pages cap the number of replies and omit tool-only messages and their results", () => {
  const kept = { role: "user", text: "a" };
  const messages = Array.from({ length: 32 }, () => kept);
  const rows: TranscriptEntry[] = [
    { message_id: null, message: { role: "toolResult", content: [{ type: "text", text: "private" }] } },
    { message_id: "1", message: { role: "assistant", content: [] } },
    ...Array.from(
      { length: 33 },
      (): TranscriptEntry => ({ message_id: null, message: { role: "user", content: "a" } }),
    ),
  ];
  const next = { entry: 34, offset: 0 };
  expect(sessionPage(rows, sessionRequest({ reference }))).toBe(JSON.stringify({ messages, next }));
  expect(sessionPage(rows, sessionRequest({ reference, cursor: next }))).toBe(JSON.stringify({ messages: [kept] }));
  expect(sessionPage([], sessionRequest({ reference }))).toBe('{"messages":[]}');
});

// spec: AGT-555
test("only complete local URIs and exact page arguments can request a session", () => {
  for (const bad of [
    null,
    {},
    { reference: "omfp://thread/not-an-id" },
    { reference: `${reference}#message=broken` },
    { reference, extra: true },
    { reference, cursor: { entry: 0 } },
    { reference, cursor: { entry: 0, offset: -2 } },
    { reference, cursor: { entry: 0.5, offset: 0 } },
    { reference, cursor: { entry: 0, offset: 0, threadId: "other" } },
  ])
    expect(() => sessionRequest(bad)).toThrow(/reference/i);
  expect(() => sessionPage([], sessionRequest({ reference: single }))).toThrow(/message/i);
});
