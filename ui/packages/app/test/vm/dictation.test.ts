/** L0: where dictated text goes in a draft (UI-2175): at the caret, spaced from its neighbours, never in a token. */

import { describe, expect, test } from "bun:test";
import type { Draft } from "../../src/sdk/index.ts";
import { dictation } from "../../src/vm/dictation.ts";

function draft(text: string, pastes: Draft["pastes"] = []): Draft {
  return { text, images: [], pastes };
}

/** `marked` is a text with its caret as `|` or its selection as `[…]`; the answer marks the caret the same way. */
function dictate(marked: string, spoken: string): string {
  const [start, end] = marked.includes("|")
    ? [marked.indexOf("|"), marked.indexOf("|")]
    : [marked.indexOf("[["), marked.indexOf("]]") - 2];
  const text = marked.replace("|", "").replace("[[", "").replace("]]", "");
  const edit = dictation(draft(text), { start, end }, spoken);
  if (edit === undefined) return marked;
  const next = text.slice(0, edit.from) + edit.insert + text.slice(edit.to);
  return `${next.slice(0, edit.caret)}|${next.slice(edit.caret)}`;
}

describe("dictation", () => {
  // spec: UI-2175
  test("goes in at the caret, the caret right after it", () => {
    expect(dictate("|", "  hello world  ")).toBe("hello world|");
    expect(dictate("Please check:|", "the tests")).toBe("Please check: the tests|");
    expect(dictate("|check the tests", "please")).toBe("please| check the tests");
    expect(dictate("Please |check the tests", "carefully")).toBe("Please carefully| check the tests");
    expect(dictate("Please| check the tests", "carefully")).toBe("Please carefully| check the tests");
    expect(dictate("one\n|\nthree", "two")).toBe("one\ntwo|\nthree");
  });

  // spec: UI-2175
  test("replaces a selection", () => {
    expect(dictate("run [[the old]] tests", "every")).toBe("run every| tests");
    expect(dictate("[[everything]]", "nothing")).toBe("nothing|");
    expect(dictate("run [[the old ]]tests", "every")).toBe("run every| tests");
  });

  // spec: UI-2175
  test("adds no space beside punctuation, brackets and quotes", () => {
    expect(dictate("Please check|.", "the tests")).toBe("Please check the tests|.");
    expect(dictate("the tests (|)", "all of them")).toBe("the tests (all of them|)");
    expect(dictate('he said "|"', "no")).toBe('he said "no|"');
    expect(dictate('the "word"|', "is wrong")).toBe('the "word" is wrong|');
    expect(dictate('|"word" is wrong', "the")).toBe('the| "word" is wrong');
    expect(dictate("run `|` now", "just check")).toBe("run `just check|` now");
    expect(dictate("«|»", "да")).toBe("«да|»");
  });

  // spec: UI-2175
  test("nothing said changes nothing", () => {
    expect(dictation(draft("Existing"), { start: 2, end: 5 }, "  \n ")).toBeUndefined();
  });

  // spec: UI-2175, UI-358
  test("never splits a paste's token: a caret inside goes after it, a selection cutting it takes it whole", () => {
    const pastes = [{ id: 1, text: "x".repeat(1500) }];
    const text = "see [Paste #1, 1500 chars] now";
    const after = "see [Paste #1, 1500 chars]".length;
    expect(dictation(draft(text, pastes), { start: 10, end: 10 }, "here")).toEqual({
      kind: "edit",
      from: after,
      to: after,
      insert: " here",
      caret: after + 5,
    });
    expect(dictation(draft(text, pastes), { start: 10, end: after + 1 }, "this")).toEqual({
      kind: "edit",
      from: 4,
      to: after + 1,
      insert: "this ",
      caret: 8,
    });
  });
});
