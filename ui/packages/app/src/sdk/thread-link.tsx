/**
 * Links to a thread (UI-045, UI-046): what the kit's `Markdown` renders for `omfp://thread/<id>` when given
 * `threadLink={ThreadLink}` (the chat's replies, any widget). A click selects the thread in this window as its row does
 * (a phone then shows the chat, UI-204); a middle click, or a click with Ctrl, Cmd or Shift, opens a new window on it
 * (`#thread=<id>`, UI-218; the desktop window starts one more `omfp desktop --thread`). A link whose text is
 * the bare id shows the thread's current title and state mark; a thread missing from the index is plain text. A
 * link followed from a standalone app opens the normal app on that thread (UI-1705).
 */

import { type MessageAnchor, messageIndex, type ThreadState, threadReferences } from "@omfp/core";
import { type MarkdownThreadLinkProps, StateMark } from "@omfp/kit";
import { threadTopic } from "@omfp/protocol";
import { type MouseEvent, memo, type ReactNode, useLayoutEffect } from "react";
import { strings } from "../strings/index.ts";
import { displayTitle, statusLabel, threadMark, threadStatus } from "../vm/threads.ts";
import { reportError, useThreadActions } from "./actions.ts";
import { useSnapshot, useThreadSummary, useWindowState } from "./hooks.ts";
import { useHost } from "./host.tsx";
import { MESSAGE_TARGET, SELECTED_THREAD, targetMessage, WORKSPACE_APP } from "./keys.ts";

function threadFragment(threadId: string, message?: MessageAnchor): string {
  return `#thread=${encodeURIComponent(threadId)}${message === undefined ? "" : `&message=${message}`}`;
}

/** A thread launch in the normal app, never in the current standalone app. */
export function threadLaunchPath(threadId: string, message?: MessageAnchor): string {
  return `/${threadFragment(threadId, message)}`;
}

/** The address of a new window on `threadId`: `page` (this window's address) with `#thread=<id>` as its fragment. */
export function threadWindowUrl(page: string, threadId: string, message?: MessageAnchor): string {
  const url = new URL(page);
  url.hash = threadFragment(threadId, message);
  return url.href;
}

/** Inline references in a plain user message (UI-2143). All surrounding characters stay literal. */
export function ThreadReferences({ text }: { text: string }): ReactNode {
  const parts: ReactNode[] = [];
  let from = 0;
  for (const { start, end, reference } of threadReferences(text)) {
    parts.push(
      text.slice(from, start),
      <ThreadLink key={start} {...reference} bare>
        {text.slice(start, end)}
      </ThreadLink>,
    );
    from = end;
  }
  if (from === 0) return text;
  parts.push(text.slice(from));
  return parts;
}

/** A bounded preview of the references in an unsent prompt (UI-2147). Only the URI goes into the draft. */
export const ReferencePreview = memo(function ReferencePreview({ text }: { text: string }) {
  const links = new Map<string, ReactNode>();
  for (const { start, end, reference } of threadReferences(text)) {
    const uri = text.slice(start, end);
    links.set(
      uri,
      <ThreadLink key={uri} {...reference} bare>
        {uri}
      </ThreadLink>,
    );
    if (links.size === 3) break;
  }
  return links.size ? (
    <div className="omfp-composer__references" data-testid="session-references">
      {Array.from(links.values())}
    </div>
  ) : null;
});

/** Consume once the destination transcript is live. A cached partial snapshot cannot prove absence (UI-2146). */
export function useMessageTarget(
  threadId: string | undefined,
  state: ThreadState,
  reveal: (index: number) => boolean,
): void {
  const host = useHost();
  const [target] = useWindowState(MESSAGE_TARGET);
  const topic = target && target.threadId === threadId ? threadTopic(target.threadId) : undefined;
  const live = useSnapshot(
    (frame) => topic !== undefined && frame.topics.some((t) => t.topic === topic && t.sync.kind === "live"),
  );
  useLayoutEffect(() => {
    if (!live || !target || host.window.get(MESSAGE_TARGET) !== target || host.window.get(SELECTED_THREAD) !== threadId)
      return;
    const index = messageIndex(state.transcript, target.message);
    host.window.reset(MESSAGE_TARGET);
    if (index === undefined || !reveal(index)) reportError(host, strings.shell.conversation.messageMissing);
  }, [host, live, reveal, state.transcript, target, threadId]);
}

/** A link to thread `threadId` (UI-045): pass it to the kit's `Markdown` as `threadLink`. */
export function ThreadLink({ threadId, bare, children, message }: MarkdownThreadLinkProps): ReactNode {
  const thread = useThreadSummary(threadId);
  const actions = useThreadActions();
  const host = useHost();
  const [workspaceApp] = useWindowState(WORKSPACE_APP);
  if (thread === undefined) {
    return <span data-testid="thread-link-text">{children}</span>;
  }
  const status = threadStatus(thread);
  const title = displayTitle(thread);
  const href = workspaceApp === undefined ? threadFragment(threadId, message) : threadLaunchPath(threadId, message);
  const follow = (event: MouseEvent) => {
    // The window acts, never the page's own navigation. A middle click, or Ctrl, Cmd or Shift held: a new window.
    event.preventDefault();
    if (event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey) {
      const page = window.location.href;
      const target = workspaceApp === undefined ? threadWindowUrl(page, threadId, message) : new URL(href, page).href;
      window.open(target, "_blank", "noopener");
    } else if (workspaceApp !== undefined) {
      host.notices.go(href);
    } else {
      actions.select(threadId);
      if (message) targetMessage(host.window, threadId, message);
      else host.window.reset(MESSAGE_TARGET);
    }
  };
  return (
    <a
      className="omfp-thread-link"
      href={href}
      title={message ? strings.shell.conversation.linkedMessage(title) : title}
      data-testid="thread-link"
      data-thread-id={threadId}
      data-status={status}
      onClick={follow}
      onAuxClick={(event) => {
        if (event.button === 1) {
          follow(event);
        }
      }}
      onMouseDown={(event) => {
        // A middle press would start the browser's autoscroll.
        if (event.button === 1) {
          event.preventDefault();
        }
      }}
    >
      {bare ? (
        <>
          <StateMark state={threadMark(status)} label={statusLabel(status)} />
          {message ? strings.shell.conversation.linkedMessage(title) : title}
        </>
      ) : (
        children
      )}
    </a>
  );
}
