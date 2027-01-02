/**
 * Copying and exporting a thread's conversation (UI-790, UI-791): the Markdown of `vm/conversation.ts`, rendered from
 * the thread's state in the window, goes to the clipboard or to a file the browser downloads (the desktop window saves
 * it in the Downloads folder). A thread no widget follows is followed until its snapshot arrives. Each shows a success
 * toast or an error (UI-520). Copying a link or session reference (UI-2142) needs no transcript or server request.
 */

import {
  type AgentMessage,
  type AssistantMessage,
  messageAnchor,
  messageText,
  type ThreadState,
  threadLinkUrl,
} from "@omfp/core";
import { threadTopic } from "@omfp/protocol";
import { useMemo } from "react";
import { strings } from "../strings/index.ts";
import { conversationMarkdown, exportFileName, messageMarkdown } from "../vm/conversation.ts";
import { displayTitle } from "../vm/threads.ts";
import type { MessageView } from "../vm/transcript.ts";
import { reportCopy, reportError, reportSuccess } from "./actions.ts";
import { type OmfpHost, useHost } from "./host.tsx";
import { threadLaunchPath } from "./thread-link.tsx";
import { windowKey } from "./window-store.ts";

const text = strings.shell.conversation;

/** Kept only while the manual copy dialog is open. Never persisted or included in notices. */
export const MANUAL_COPY = windowKey<string | undefined>("manualCopy", undefined);

/** How long a downloaded file's object URL stays valid: the download reads it after the click returns. */
const OBJECT_URL_MS = 60_000;

export interface ConversationActions {
  /** Copies an OMFP reference for a prompt in another session on the same daemon. */
  copyReference(threadId: string): Promise<void>;
  /** Copies the browser link, dropping launch parameters and any credentials. */
  copyLink(threadId: string, confirm?: () => void): Promise<void>;
  /** UI-2144. Author text as written, without the rendered labels, tools, thoughts or diagnostics. */
  copyText(message: AgentMessage | AssistantMessage, confirm?: () => void): Promise<void>;
  /** Address the exact saved message shown at the time of the press. */
  copyMessageLink(
    threadId: string,
    index: number,
    message: AgentMessage | AssistantMessage,
    confirm?: () => void,
  ): Promise<void>;
  /** UI-2198. The text of a block of code; nothing while it has none. */
  copyCode(code: string, confirm?: () => void): Promise<void>;
  /** Copies the conversation of `threadId` as Markdown. */
  copy(threadId: string): Promise<void>;
  /** Copies one message (`messageView`) as Markdown, without its heading. */
  copyMessage(view: MessageView): Promise<void>;
  /** Saves the conversation of `threadId` as a Markdown file named after its title. */
  export(threadId: string): Promise<void>;
}

/** `threadId`'s state; when no widget follows the thread, its topic is followed until the snapshot arrives. */
async function threadState(host: OmfpHost, threadId: string): Promise<ThreadState> {
  const known = host.frames.getSnapshot().threads.get(threadId)?.state;
  if (known !== undefined) {
    return known;
  }
  const topic = threadTopic(threadId);
  const release = host.topics.retain(topic);
  const { promise, resolve, reject } = Promise.withResolvers<ThreadState>();
  const unsubscribe = host.frames.subscribe(() => {
    const snapshot = host.frames.getSnapshot();
    const state = snapshot.threads.get(threadId)?.state;
    const sync = snapshot.topics.find((followed) => followed.topic === topic)?.sync;
    if (state !== undefined) {
      resolve(state);
    } else if (sync?.kind === "failed") {
      reject(new Error(`${text.notLoaded}: ${sync.error.message}`));
    }
  });
  try {
    return await promise;
  } finally {
    unsubscribe();
    release();
  }
}

/** The title and Markdown of `threadId`'s conversation. */
async function conversation(host: OmfpHost, threadId: string): Promise<{ title: string; markdown: string }> {
  const state = await threadState(host, threadId);
  const summary = host.frames.getSnapshot().index.threads.get(threadId);
  const title = summary === undefined ? strings.shell.untitled : displayTitle(summary);
  return { title, markdown: conversationMarkdown(state, title) };
}

/** Lets the browser download `markdown` as `file` (the desktop window saves downloads in the Downloads folder). */
function download(file: string, markdown: string): void {
  const url = URL.createObjectURL(new Blob([markdown], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = file;
  link.hidden = true;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), OBJECT_URL_MS);
}

/** Some local network origins have no Clipboard API. Supply plain text during the browser's synchronous copy
 * event without changing the selection or moving focus. Never try this after a denied clipboard write. */
function copyWithEvent(value: string): boolean {
  if (typeof document.execCommand !== "function" || navigator.userActivation?.isActive === false) return false;
  let supplied = false;
  const supply = (event: ClipboardEvent) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!event.clipboardData) return;
    try {
      event.clipboardData.setData("text/plain", value);
      supplied = true;
    } catch {
      // An unwritable data transfer requires manual copy too.
      supplied = false;
    }
  };
  document.addEventListener("copy", supply, { capture: true, once: true });
  try {
    return document.execCommand("copy") && supplied;
  } finally {
    document.removeEventListener("copy", supply, true);
  }
}

export function conversationActions(host: OmfpHost): ConversationActions {
  // Start in the gesture itself (including on WebKit). A browser can omit the API or reject the write.
  const write = async (
    value: string,
    done: string,
    confirm?: () => void,
    recovery: string = text.copyFailed,
  ): Promise<void> => {
    const manual = () => {
      host.window.set(MANUAL_COPY, value);
      reportError(host, recovery);
    };
    try {
      const clipboard = navigator.clipboard;
      if (typeof clipboard?.writeText === "function") await clipboard.writeText(value);
      else if (!copyWithEvent(value)) return manual();
    } catch {
      return manual();
    }
    reportCopy(host, done, confirm);
  };
  // `navigator.clipboard` is missing outside secure contexts: its throw is reported like a refusal.
  const attempt = (act: () => Promise<string>) =>
    act().then(
      (done) => reportSuccess(host, done),
      (error: unknown) => reportError(host, error),
    );
  return {
    copyReference: (threadId) => write(threadLinkUrl(threadId), text.copiedReference, undefined, text.referenceFailed),
    copyLink: (threadId, confirm) => write(location.origin + threadLaunchPath(threadId), text.copiedLink, confirm),
    copyText: async (message, confirm) => {
      const value = messageText(message);
      if (value === "") return reportError(host, text.messageChanged);
      await write(value, text.copiedMessage, confirm);
    },
    copyMessageLink: async (threadId, index, message, confirm) => {
      const entries = host.frames.getSnapshot().threads.get(threadId)?.state.transcript;
      const anchor = entries?.[index]?.message === message ? messageAnchor(entries, index) : undefined;
      if (!anchor) return reportError(host, text.messageChanged);
      await write(location.origin + threadLaunchPath(threadId, anchor), text.copiedMessageLink, confirm);
    },
    copyCode: async (code, confirm) => {
      if (code !== "") await write(code, text.copiedCode, confirm);
    },
    copy: (threadId) =>
      attempt(async () => {
        // Before any await: Safari allows the write only during the user's gesture, while the text may wait for the
        // thread's snapshot. A `ClipboardItem` takes the text as a promise; without one, it is written once ready.
        const markdown = conversation(host, threadId).then((found) => found.markdown);
        await (typeof ClipboardItem === "function" && typeof navigator.clipboard.write === "function"
          ? Promise.all([
              navigator.clipboard.write([
                new ClipboardItem({
                  "text/plain": markdown.then((value) => new Blob([value], { type: "text/plain" })),
                }),
              ]),
              markdown,
            ])
          : markdown.then((value) => navigator.clipboard.writeText(value)));
        return text.copied;
      }),
    copyMessage: (view) =>
      attempt(async () => {
        await navigator.clipboard.writeText(`${messageMarkdown(view)}\n`);
        return text.copiedMessage;
      }),
    export: (threadId) =>
      attempt(async () => {
        const { title, markdown } = await conversation(host, threadId);
        const file = exportFileName(title);
        download(file, markdown);
        return text.exported(file);
      }),
  };
}

/** {@link ConversationActions} of this window. */
export function useConversationActions(): ConversationActions {
  const host = useHost();
  return useMemo(() => conversationActions(host), [host]);
}
