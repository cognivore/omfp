/**
 * Thread notices (UI-096, UI-192): a thread that starts needing the user (an approval or `ask` — `needsAttention` —,
 * or a failed process) or finishes a turn (it settles); of a turn its provider stopped they say so, once, and again when
 * the daemon gives up on it (UI-2157). They go through `host.notices` like a widget's `notify`:
 * a system notification while the window has no focus, else a notice in the mode line. The Notification API is
 * injected (a {@link NotificationPort}) so tests drive it; permission is asked on the first user gesture. Where
 * `new Notification` throws (Chrome on Android) the browser's port shows it through the service worker, whose report
 * of the press runs the notice's click; presses of notifications the window did not show (the daemon's pushes, another
 * window's) go to {@link NotificationPort.onWorkerClick} (UI-1014, UI-1020).
 */

import type { ThreadSummary } from "@omfp/protocol";
import type { Notice, NoticeTone } from "../sdk/index.ts";
import type { ThreadEventKind } from "../sdk/init.ts";
import { strings } from "../strings/index.ts";
import { NOTIFICATION_ICON, type NotificationTarget } from "../sw.ts";
import { formatWhen } from "../vm/jobs.ts";
import { displayTitle, isArchived } from "../vm/threads.ts";
import type { WorkerNotifications } from "./service-worker.ts";

const text = strings.shell.notices;

export type ThreadNoticeTone = Exclude<NoticeTone, "info">;

export interface ThreadNotice {
  readonly threadId: string;
  readonly tone: ThreadNoticeTone;
  readonly title: string;
  readonly body: string;
}

/** The threads of `next` that started needing the user, failed or settled since `previous` (UI-266); one new to `next`
 * has no baseline. */
export function threadChanges(
  previous: ReadonlyMap<string, ThreadSummary>,
  next: ReadonlyMap<string, ThreadSummary>,
): { readonly thread: ThreadSummary; readonly kind: ThreadEventKind }[] {
  return [...next.values()].flatMap((thread) => {
    const before = previous.get(thread.id);
    const kind = before === undefined || isArchived(thread) ? undefined : change(before, thread);
    return kind === undefined ? [] : [{ thread, kind }];
  });
}

/** What of {@link threadChanges} deserves a notice. */
export function threadNotices(
  previous: ReadonlyMap<string, ThreadSummary>,
  next: ReadonlyMap<string, ThreadSummary>,
  now: number = Date.now(),
): ThreadNotice[] {
  return threadChanges(previous, next).flatMap(({ thread, kind }) => {
    const notice = kind === "finished" ? settled(thread, now) : { tone: kind, body: text[kind] };
    return notice === undefined ? [] : [{ threadId: thread.id, title: displayTitle(thread), ...notice }];
  });
}

/** The notice of a turn that ended: nothing between the daemon's retries of one its provider stopped. */
function settled({ retry }: ThreadSummary, now: number): Pick<ThreadNotice, "tone" | "body"> | undefined {
  if (retry === undefined) {
    return { tone: "finished", body: text.finished };
  }
  const { kind, at, attempt } = retry;
  if (attempt > 0) {
    return at === undefined ? { tone: "failed", body: text.gaveUp(attempt) } : undefined;
  }
  const stopped = text.stopped[kind];
  return { tone: "failed", body: at === undefined ? stopped : text.retries(stopped, formatWhen(at, now)) };
}

function change(before: ThreadSummary, after: ThreadSummary): ThreadEventKind | undefined {
  if (after.needsAttention && !before.needsAttention) {
    return "attention";
  }
  if (after.process.state === "failed" && before.process.state !== "failed") {
    return "failed";
  }
  if (after.settled && !before.settled && after.process.state === "running" && !after.needsAttention) {
    return "finished";
  }
  return undefined;
}

/** The Notification API as the frame uses it. */
export interface NotificationPort {
  permission(): NotificationPermission;
  requestPermission(): Promise<NotificationPermission>;
  /** Shows one system notification; `onClick` runs when the user clicks it. */
  show(notice: Notice, onClick: () => void): void;
  /**
   * Calls `listener` when the service worker reports the press of a notification this window did not show (a push of
   * the daemon, another window's) and chose this window for it; returns its removal.
   */
  onWorkerClick?(listener: (target: NotificationTarget) => void): () => void;
}

/** The tag of a notice's system notification: a newer one with the same tag replaces it. */
export function noticeTag(notice: Notice): string {
  return notice.tag ?? notice.threadId ?? `notice-${notice.id}`;
}

/**
 * The browser's Notification API; `undefined` where there is none. With `worker`, a notification `new Notification`
 * refuses is shown by the service worker (UI-1014), carrying an id unique to this page (`page`, random by default) so
 * its press runs its own click, never that of another notification with the same tag. The default id needs no secure
 * context (`crypto.randomUUID` does): only this browser's pages tell their notifications apart by it.
 */
export function browserNotifications(
  worker?: WorkerNotifications,
  page = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
): NotificationPort | undefined {
  if (typeof Notification === "undefined") {
    return undefined;
  }
  // The clicks of the notices shown through the worker, by id; a newer notice with the same tag replaces the older
  // one's notification, and with it its click.
  const pending = new Map<string, { readonly tag: string; readonly onClick: () => void }>();
  const others = new Set<(target: NotificationTarget) => void>();
  worker?.onClick(({ type: _, ...target }) => {
    const own = target.id === undefined ? undefined : pending.get(target.id);
    if (target.id !== undefined && own !== undefined) {
      pending.delete(target.id);
      own.onClick();
      return;
    }
    for (const listener of [...others]) {
      listener(target);
    }
  });
  return {
    permission: () => Notification.permission,
    requestPermission: () => Notification.requestPermission(),
    show: (notice, onClick) => {
      const tag = noticeTag(notice);
      try {
        const shown = new Notification(notice.title, { body: notice.body, tag });
        shown.onclick = () => {
          onClick();
          shown.close();
        };
      } catch (error) {
        if (worker === undefined) {
          throw error;
        }
        const id = `${page}:${notice.id}`;
        for (const [shown, entry] of pending) {
          if (entry.tag === tag) {
            pending.delete(shown);
          }
        }
        pending.set(id, { tag, onClick });
        const data: NotificationTarget = {
          id,
          tag,
          ...(notice.threadId === undefined ? {} : { threadId: notice.threadId }),
          ...(notice.url === undefined ? {} : { url: notice.url }),
        };
        worker
          .show(notice.title, { body: notice.body, tag, icon: NOTIFICATION_ICON, data })
          .catch(() => pending.delete(id));
      }
    },
    onWorkerClick: (listener) => {
      others.add(listener);
      return () => {
        others.delete(listener);
      };
    },
  };
}
