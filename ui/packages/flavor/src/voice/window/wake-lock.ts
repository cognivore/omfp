/**
 * Screen wake lock while the browser holds the microphone for dictation (UI-2165): keeps a phone's screen on
 * while recording so the capture does not stop prematurely. Re-requests when the page becomes visible again and
 * releases cleanly when recording stops.
 */

/** What the lock needs of the page: whether it is visible, and visibility changes. */
export interface WakePage {
  visible(): boolean;
  onVisibility(listener: () => void): () => void;
}

/** Keeps the screen on through `lock` while visible, until the returned disposer runs. */
export function holdScreenAwake(lock: Pick<WakeLock, "request"> | undefined, page: WakePage): () => void {
  if (lock === undefined) return () => {};
  let held: WakeLockSentinel | undefined;
  let asking = false;
  let done = false;
  const ask = () => {
    if (done || asking || !page.visible() || (held !== undefined && !held.released)) return;
    asking = true;
    lock.request("screen").then(
      (sentinel) => {
        asking = false;
        if (done) {
          void sentinel.release().catch(() => undefined);
        } else {
          held = sentinel;
        }
      },
      () => {
        asking = false;
      },
    );
  };
  const stop = page.onVisibility(ask);
  ask();
  return () => {
    if (done) return;
    done = true;
    stop();
    if (held !== undefined && !held.released) {
      void held.release().catch(() => undefined);
    }
    held = undefined;
  };
}

/** Browser implementation of {@link holdScreenAwake}. */
export function holdBrowserScreenAwake(): () => void {
  const lock = "wakeLock" in navigator ? navigator.wakeLock : undefined;
  return holdScreenAwake(lock, {
    visible: () => document.visibilityState === "visible",
    onVisibility: (listener) => {
      document.addEventListener("visibilitychange", listener);
      return () => document.removeEventListener("visibilitychange", listener);
    },
  });
}
