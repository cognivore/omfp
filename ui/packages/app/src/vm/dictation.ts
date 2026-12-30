/**
 * Where dictated text goes in a composer's draft (UI-2175): over its selection or at its caret, set off by a space from
 * the words beside it. It never splits a paste's token, as typing does not (UI-358).
 */

import type { Draft } from "../sdk/keys.ts";
import type { LineEdit } from "./line-edit.ts";
import { aroundTokens } from "./paste.ts";

/** What a word follows without a space: the start, whitespace, an opening bracket or quote. A straight quote opens
 * where a word could start. */
const OPENS = /(?:^|\s|[([{«“‘]|(?:^|[\s([{])["'`])$/u;
/** What follows a word without a space: the end, whitespace, punctuation, a closing bracket or quote. */
const CLOSES = /^(?:$|[\s.,;:!?…)\]}»”’]|["'`](?:$|[\s.,;:!?…)\]}]))/u;

/** The edit that puts `spoken` over the selection `start..end` of `draft`, the caret right after its last word;
 * `undefined` when nothing was said. */
export function dictation(
  draft: Draft,
  selection: { readonly start: number; readonly end: number },
  spoken: string,
): Extract<LineEdit, { kind: "edit" }> | undefined {
  const words = spoken.trim();
  if (words === "") return undefined;
  const { start, end } = aroundTokens(draft, selection.start, selection.end);
  const lead = OPENS.test(draft.text.slice(0, start)) ? words : ` ${words}`;
  const insert = CLOSES.test(draft.text.slice(end)) ? lead : `${lead} `;
  return { kind: "edit", from: start, to: end, insert, caret: start + lead.length };
}
