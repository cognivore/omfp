/** L1: the `:` line's parsing and completion (UI-095) and what deserves a notification (UI-096). */

import { describe, expect, test } from "bun:test";
import type { ThreadRetry } from "@omfp/protocol";
import { completions, onlyScope, parseCommandLine } from "../../src/frame/cmdline.ts";
import { threadChanges, threadNotices } from "../../src/frame/notifications.ts";
import type { Command } from "../../src/sdk/index.ts";
import { thread } from "../support/fixtures.ts";

const noop = () => {};
const commands: Command[] = [
  { id: "thread.archive", title: "Archive", aliases: ["archive"], run: noop },
  { id: "thread.unarchive", title: "Unarchive", aliases: ["unarchive"], enabled: () => false, run: noop },
  { id: "window.theme", title: "Theme", aliases: ["theme"], args: () => ["system", "light", "dark"], run: noop },
  { id: "nav.next", title: "Next message", scope: "transcript", run: noop },
  { id: "nav.next", title: "Next thread", run: noop },
  { id: "composer.interrupt", title: "Interrupt", aliases: ["interrupt"], scope: "composer", run: noop },
];

describe("command line", () => {
  // spec: UI-095
  test("a line is a command name and its arguments", () => {
    expect(parseCommandLine("  theme   dark ")).toEqual({ name: "theme", args: ["dark"] });
    expect(parseCommandLine("rename a new title")).toEqual({ name: "rename", args: ["a", "new", "title"] });
    expect(parseCommandLine("   ")).toBeUndefined();
  });

  // spec: UI-095
  test("completion lists enabled commands by alias or id, once each, then their arguments", () => {
    expect(completions("", commands).map((option) => option.value)).toEqual(["archive", "theme", "nav.next"]);
    expect(completions("nav", commands).map((option) => option.title)).toEqual(["Next thread"]);
    expect(completions("thread.a", commands).map((option) => option.value)).toEqual(["thread.archive"]);
    expect(completions("un", commands)).toEqual([]);
    expect(completions("theme ", commands).map((option) => option.value)).toEqual([
      "theme system",
      "theme light",
      "theme dark",
    ]);
    expect(completions("theme l", commands).map((option) => option.value)).toEqual(["theme light"]);
    expect(completions("nope x", commands)).toEqual([]);
  });

  // spec: UI-095, UI-407
  test("completion lists only the commands of the scopes the line runs in; a scoped command says its scope", () => {
    expect(completions("int", commands)).toEqual([]);
    expect(completions("interrupt ", commands)).toEqual([]);
    expect(completions("int", commands, ["composer"]).map((option) => option.value)).toEqual(["interrupt"]);
    expect(onlyScope("interrupt", commands)).toBe("composer");
    expect(onlyScope("composer.interrupt", commands)).toBe("composer");
    expect(onlyScope("nav.next", commands)).toBeUndefined();
    expect(onlyScope("nope", commands)).toBeUndefined();
  });
});

describe("notifications", () => {
  // spec: UI-096, UI-192
  test("a thread starting to need the user, failing or finishing a turn is notified; new threads are not", () => {
    const before = new Map([
      ["t1", thread("t1", "ask", "w")],
      ["t2", thread("t2", "", "w", { settled: false })],
      ["t3", thread("t3", "fail", "w")],
      ["t4", thread("t4", "old", "w", { settled: false })],
    ]);
    const after = new Map([
      ["t1", thread("t1", "ask", "w", { needsAttention: true })],
      ["t2", thread("t2", "", "w")],
      ["t3", thread("t3", "fail", "w", { process: { state: "failed", message: "x" } })],
      ["t4", thread("t4", "old", "w", { archivedAt: 1 })],
      ["t5", thread("t5", "new", "w", { needsAttention: true })],
    ]);
    expect(threadNotices(before, after).map((item) => [item.threadId, item.tone, item.title, item.body])).toEqual([
      ["t1", "attention", "ask", "needs you"],
      ["t2", "finished", "New thread", "finished its turn"],
      ["t3", "failed", "fail", "failed"],
    ]);
    expect(threadNotices(after, after)).toEqual([]);
  });

  // spec: UI-2157, UI-266
  test("a turn its provider stopped is no finished one: it says why, then nothing more until the daemon gives up", () => {
    const now = new Date(2026, 10, 22, 13, 4).getTime();
    const at = new Date(2026, 10, 22, 16, 6).getTime();
    const retries: Record<string, ThreadRetry> = {
      limit: { kind: "limit", resetsAt: at, at, attempt: 0 },
      manual: { kind: "limit", attempt: 0 },
      busy: { kind: "busy", at, attempt: 0 },
      trying: { kind: "busy", at, attempt: 2 },
      over: { kind: "busy", attempt: 12 },
    };
    const threads = (settled: boolean) =>
      new Map(
        Object.entries(retries).map(([id, retry]) => [id, thread(id, id, "w", { settled, ...(settled && { retry }) })]),
      );
    const [before, after] = [threads(false), threads(true)];
    expect(threadNotices(before, after, now).map(({ title, tone, body }) => [title, tone, body])).toEqual([
      ["limit", "failed", "reached its usage limit, retries at 16:06"],
      ["manual", "failed", "reached its usage limit"],
      ["busy", "failed", "was stopped by a busy provider, retries at 16:06"],
      ["over", "failed", "gave up after 12 retries"],
    ]);
    // Init files hear of every turn that settles.
    expect(threadChanges(before, after).map(({ thread, kind }) => [thread.id, kind])).toEqual(
      Object.keys(retries).map((id) => [id, "finished"]),
    );
  });
});
