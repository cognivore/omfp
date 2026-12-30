/** Unit tests for the Whisper MLX voice dictation view model and screen wake lock (UI-2170..UI-2172). */

import { describe, expect, test } from "bun:test";
import {
  appendTranscript,
  formatElapsed,
  IDLE_VOICE,
  voiceMicView,
  voiceSupport,
} from "../../../src/voice/window/vm.ts";
import { holdScreenAwake } from "../../../src/voice/window/wake-lock.ts";

describe("voice dictation view model", () => {
  // spec: UI-2170
  test("checks secure context and MediaRecorder availability", () => {
    expect(voiceSupport({ secure: false, recorder: true })).toBe("insecure");
    expect(voiceSupport({ secure: true, recorder: false })).toBe("unsupported");
    expect(voiceSupport({ secure: true, recorder: true })).toBe("ready");
  });

  // spec: UI-2170
  test("computes mic button state per target", () => {
    expect(voiceMicView("t1", IDLE_VOICE, "ready")).toEqual({ kind: "start" });
    expect(voiceMicView("t1", IDLE_VOICE, "insecure")).toEqual({ kind: "unavailable", reason: "insecure" });
    expect(voiceMicView("t1", { kind: "recording", target: "t1", startedAt: 0, level: 0.4 }, "ready")).toEqual({
      kind: "stop",
    });
    expect(voiceMicView("t2", { kind: "recording", target: "t1", startedAt: 0, level: 0.4 }, "ready")).toEqual({
      kind: "start",
    });
    expect(voiceMicView("t1", { kind: "transcribing", target: "t1" }, "ready")).toEqual({ kind: "busy" });
  });

  // spec: UI-2171
  test("appends transcribed text cleanly to drafts and formats elapsed time", () => {
    expect(appendTranscript("", "  hello world  ")).toBe("hello world");
    expect(appendTranscript("Check this:", "hello world")).toBe("Check this: hello world");
    expect(appendTranscript("Line one\n", "line two")).toBe("Line one\nline two");
    expect(appendTranscript("Existing", "   ")).toBe("Existing");

    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(4_900)).toBe("0:04");
    expect(formatElapsed(65_000)).toBe("1:05");
  });
});

describe("dictation screen wake lock", () => {
  // spec: UI-2172
  test("acquires wake lock while visible, re-acquires on visibility return, and releases on stop", async () => {
    let visible = true;
    const listeners = new Set<() => void>();
    let requests = 0;
    let releases = 0;
    let currentReleased = false;

    const lock = {
      async request(_type: "screen"): Promise<WakeLockSentinel> {
        requests++;
        currentReleased = false;
        return {
          get released() {
            return currentReleased;
          },
          type: "screen",
          onrelease: null,
          addEventListener() {},
          removeEventListener() {},
          dispatchEvent: () => false,
          async release() {
            releases++;
            currentReleased = true;
          },
        } as unknown as WakeLockSentinel;
      },
    };

    const stop = holdScreenAwake(lock, {
      visible: () => visible,
      onVisibility: (fn) => {
        listeners.add(fn);
        return () => listeners.delete(fn);
      },
    });
    await Promise.resolve();
    expect(requests).toBe(1);

    // Simulate OS dropping the lock while hidden, then returning to foreground.
    currentReleased = true;
    visible = false;
    for (const fn of listeners) fn();
    expect(requests).toBe(1);
    visible = true;
    for (const fn of listeners) fn();
    await Promise.resolve();
    expect(requests).toBe(2);

    stop();
    await Promise.resolve();
    expect(releases).toBe(1);
    expect(listeners.size).toBe(0);
  });

  // spec: UI-2172
  test("handles missing wakeLock API gracefully", () => {
    const stop = holdScreenAwake(undefined, { visible: () => true, onVisibility: () => () => {} });
    stop();
  });
});
