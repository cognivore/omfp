/** L4 DOM tests for opt-in GPU-pooled Whisper voice dictation in the chat composer (UI-2170, UI-2171, UI-2175). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { DRAFT_MESSAGE, DRAFT_THREAD, draftKey, SELECTED_THREAD } from "omfp/sdk";
import { ChatWidget } from "../../../../app/src/widgets/chat/index.ts";
import { thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../../app/test/support/host.tsx";
import { DEFAULT_WHISPER_MODEL, type VoiceJobSnapshot } from "../../../src/voice/types.ts";
import { installVoice } from "../../../src/voice/window/index.tsx";
import type { RecordedAudio, VoiceMedia } from "../../../src/voice/window/media.ts";
import type { VoiceSupport } from "../../../src/voice/window/vm.ts";

afterEach(() => {
  cleanup();
});

function setup(options: { support?: VoiceSupport; clip?: RecordedAudio; startError?: Error } = {}) {
  const client = new FakeClient();
  const base = testHost(client);
  client.connected();
  client.index({
    threads: [thread("t1", "Voice dictation", "w1"), thread("t2", "Another chat", "w1")],
    workspaces: [workspace("w1")],
  });
  client.thread("t1", []);
  client.thread("t2", []);
  base.host.window.set(SELECTED_THREAD, "t1");
  base.flush();

  let now = 1_000;
  let cancelCount = 0;
  let levelCb: ((level: number) => void) | undefined;
  let stopResolver = Promise.withResolvers<RecordedAudio>();
  const jobStartCalls: unknown[] = [];
  const jobCancelCalls: unknown[] = [];
  let pollAnswer = Promise.withResolvers<VoiceJobSnapshot>();

  client.answers.set("user.call", (raw) => {
    const { method, params } = raw as { method: string; params: unknown };
    if (method === "voice.job_start") {
      jobStartCalls.push(params);
      return { jobId: "job-1", state: "running" } satisfies VoiceJobSnapshot;
    }
    if (method === "voice.job_poll") {
      return pollAnswer.promise;
    }
    if (method === "voice.job_cancel") {
      jobCancelCalls.push(params);
      return { jobId: "job-1", state: "cancelled" } satisfies VoiceJobSnapshot;
    }
    return {};
  });

  const media: VoiceMedia = {
    support: () => options.support ?? "ready",
    now: () => now,
    async start(onLevel) {
      if (options.startError) throw options.startError;
      levelCb = onLevel;
      stopResolver = Promise.withResolvers<RecordedAudio>();
      return {
        stop: () => (options.clip ? Promise.resolve(options.clip) : stopResolver.promise),
        cancel: () => {
          cancelCount++;
        },
      };
    },
  };

  const dispose = installVoice({ host: base.host, composer: (part) => base.host.composer.add(part) }, media);
  renderWithHost(<ChatWidget />, base);

  return {
    base,
    jobStartCalls,
    jobCancelCalls,
    get cancelCount() {
      return cancelCount;
    },
    setNow: (ms: number) => {
      now = ms;
    },
    emitLevel: (level: number) => act(() => levelCb?.(level)),
    resolveTranscribe: (result: NonNullable<VoiceJobSnapshot["result"]>) =>
      act(async () => {
        pollAnswer.resolve({ jobId: "job-1", state: "succeeded", result });
        await Promise.resolve();
      }),
    rejectTranscribe: (message: string) =>
      act(async () => {
        pollAnswer.resolve({ jobId: "job-1", state: "failed", error: { code: "unavailable", message } });
        await Promise.resolve();
      }),
    resetTranscribe: () => {
      pollAnswer = Promise.withResolvers<VoiceJobSnapshot>();
    },
    dispose: () => act(dispose),
  };
}

const CLIP: RecordedAudio = { audioBase64: Buffer.from("clip").toString("base64"), mimeType: "audio/webm" };

function said(text: string): NonNullable<VoiceJobSnapshot["result"]> {
  return {
    model: DEFAULT_WHISPER_MODEL,
    diarized: false,
    format: "text",
    text,
    formatted: text,
    durationSeconds: 1,
    segments: [{ start: 0, end: 1, text }],
  };
}

const press = (testId: string) =>
  act(async () => {
    screen.getByTestId(testId).focus();
    fireEvent.click(screen.getByTestId(testId));
  });

/** The caret, or the selection up to `end`, put into the composer's field as a click there does. */
function caretAt(start: number, end = start): void {
  act(() => {
    const input = screen.getByTestId("composer-input") as HTMLTextAreaElement;
    input.focus();
    input.setSelectionRange(start, end);
  });
}

/** What has the focus and where its caret is. */
function focus(): readonly unknown[] {
  const active = document.activeElement as HTMLTextAreaElement | null;
  return [active?.getAttribute("data-testid"), active?.selectionStart, active?.selectionEnd];
}

// spec: UI-2170, UI-2171, UI-2175
test("records audio, transcribes via async voice.job_start + voice.job_poll, and puts the text into the thread draft", async () => {
  const f = setup({
    clip: { audioBase64: Buffer.from("opus-clip").toString("base64"), mimeType: "audio/webm;codecs=opus" },
  });
  try {
    act(() => {
      f.base.host.window.set(draftKey("t1"), { text: "Please check:", images: [], pastes: [] });
    });
    const mic = screen.getByTestId("voice-mic");
    expect(mic.getAttribute("data-voice")).toBe("start");

    await act(async () => {
      fireEvent.click(mic);
    });

    const panel = screen.getByTestId("voice-panel");
    expect(panel.getAttribute("data-status")).toBe("recording");
    expect(mic.getAttribute("data-voice")).toBe("stop");
    f.emitLevel(0.75);

    const stopBtn = screen.getByTestId("voice-stop");
    await act(async () => {
      fireEvent.click(stopBtn);
    });

    expect(screen.getByTestId("voice-panel").getAttribute("data-status")).toBe("transcribing");
    expect(f.jobStartCalls).toHaveLength(1);
    expect(f.jobStartCalls[0]).toMatchObject({
      audioBase64: Buffer.from("opus-clip").toString("base64"),
      mimeType: "audio/webm;codecs=opus",
      format: "text",
    });

    await f.resolveTranscribe({
      model: DEFAULT_WHISPER_MODEL,
      diarized: false,
      format: "text",
      text: "run the tests on GPU pool",
      formatted: "run the tests on GPU pool",
      durationSeconds: 2.1,
      segments: [{ start: 0, end: 2.1, text: "run the tests on GPU pool" }],
    });

    expect(screen.queryByTestId("voice-panel")).toBeNull();
    expect(f.base.host.window.get(draftKey("t1")).text).toBe("Please check: run the tests on GPU pool");
  } finally {
    f.dispose();
  }
});

// spec: UI-2171
test("cancelling recording with Escape releases the microphone and sends no transcription request", async () => {
  const f = setup();
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("voice-mic"));
    });
    const panel = screen.getByTestId("voice-panel");
    expect(panel.getAttribute("data-status")).toBe("recording");

    await act(async () => {
      fireEvent.keyDown(panel, { key: "Escape" });
    });

    expect(f.cancelCount).toBe(1);
    expect(f.jobStartCalls).toHaveLength(0);
    expect(screen.queryByTestId("voice-panel")).toBeNull();
  } finally {
    f.dispose();
  }
});

// spec: UI-2171
test("cancelling while transcribing issues voice.job_cancel and returns to idle", async () => {
  const f = setup({
    clip: { audioBase64: Buffer.from("slow-clip").toString("base64"), mimeType: "audio/webm" },
  });
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("voice-mic"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("voice-stop"));
    });
    const panel = screen.getByTestId("voice-panel");
    expect(panel.getAttribute("data-status")).toBe("transcribing");

    await act(async () => {
      fireEvent.keyDown(panel, { key: "Escape" });
    });
    expect(f.jobCancelCalls).toEqual([{ jobId: "job-1" }]);
    expect(screen.queryByTestId("voice-panel")).toBeNull();
  } finally {
    f.dispose();
  }
});

// spec: UI-2170, UI-2171
test("reports insecure context and backend errors in the panel until dismissed", async () => {
  const f = setup({ support: "insecure" });
  try {
    const mic = screen.getByTestId("voice-mic");
    expect(mic.getAttribute("data-voice")).toBe("unavailable");
    expect(mic.hasAttribute("data-unavailable")).toBe(true);

    await act(async () => {
      fireEvent.click(mic);
    });

    const panel = screen.getByTestId("voice-panel");
    expect(panel.getAttribute("data-status")).toBe("error");
    expect(panel.textContent).toContain("localhost, 127.0.0.1 or HTTPS");

    await act(async () => {
      fireEvent.click(screen.getByTestId("voice-dismiss"));
    });
    expect(screen.queryByTestId("voice-panel")).toBeNull();
  } finally {
    f.dispose();
  }
});

// spec: UI-2170, UI-2171
test("dictates into a new draft thread and registers the :dictate command", async () => {
  const f = setup({
    clip: { audioBase64: Buffer.from("draft-clip").toString("base64"), mimeType: "audio/webm" },
  });
  try {
    act(() => {
      f.base.host.window.set(SELECTED_THREAD, undefined);
      f.base.host.window.set(DRAFT_THREAD, { workspaceId: "w1" });
    });
    const dictate = f.base.host.commands.list().find((cmd) => cmd.id === "voice.dictate");
    expect(dictate?.aliases).toEqual(["dictate"]);

    const mic = screen.getByTestId("voice-mic");
    expect(mic.getAttribute("data-voice-target")).toBe("draft");

    await act(async () => {
      fireEvent.click(mic);
    });
    expect(mic.getAttribute("data-voice")).toBe("stop");

    await act(async () => {
      fireEvent.click(mic);
    });
    await f.resolveTranscribe({
      model: DEFAULT_WHISPER_MODEL,
      diarized: false,
      format: "text",
      text: "Draft dictated on MacBook",
      formatted: "Draft dictated on MacBook",
      durationSeconds: 1.4,
      segments: [{ start: 0, end: 1.4, text: "Draft dictated on MacBook" }],
    });
    expect(f.base.host.window.get(DRAFT_MESSAGE).text).toBe("Draft dictated on MacBook");
  } finally {
    f.dispose();
  }
});

// spec: UI-2175
test("a transcript goes in at the caret of the chat's composer, and the next one after it", async () => {
  const f = setup({ clip: CLIP });
  try {
    const { window } = f.base.host;
    act(() => window.set(draftKey("t1"), { text: "Please check the tests", images: [], pastes: [] }));
    caretAt("Please ".length);
    await press("voice-mic");
    await press("voice-stop");
    await f.resolveTranscribe(said("carefully"));
    expect(window.get(draftKey("t1")).text).toBe("Please carefully check the tests");
    expect(focus()).toEqual(["composer-input", "Please carefully".length, "Please carefully".length]);

    f.resetTranscribe();
    await press("voice-mic");
    await press("voice-stop");
    await f.resolveTranscribe(said("and slowly"));
    expect(window.get(draftKey("t1")).text).toBe("Please carefully and slowly check the tests");
  } finally {
    f.dispose();
  }
});

// spec: UI-2175
test("a chat left while Whisper works gets its transcript where its caret was", async () => {
  const f = setup({ clip: CLIP });
  try {
    const { window } = f.base.host;
    act(() => window.set(draftKey("t1"), { text: "Please check the tests", images: [], pastes: [] }));
    caretAt("Please ".length);
    await press("voice-mic");
    await press("voice-stop");
    act(() => window.set(SELECTED_THREAD, "t2"));
    await f.resolveTranscribe(said("carefully"));
    expect([window.get(draftKey("t1")).text, window.get(draftKey("t2")).text]).toEqual([
      "Please carefully check the tests",
      "",
    ]);
  } finally {
    f.dispose();
  }
});

// spec: UI-2175
test("a transcript goes in at the caret of a new chat's message", async () => {
  const f = setup({ clip: CLIP });
  try {
    const { window } = f.base.host;
    act(() => {
      window.set(SELECTED_THREAD, undefined);
      window.set(DRAFT_THREAD, { workspaceId: "w1" });
      window.set(DRAFT_MESSAGE, { text: "Please check the tests", images: [], pastes: [] });
    });
    caretAt("Please check ".length, "Please check the".length);
    await press("voice-mic");
    await press("voice-mic");
    await f.resolveTranscribe(said("all"));
    expect(window.get(DRAFT_MESSAGE).text).toBe("Please check all tests");
    expect(focus()).toEqual(["composer-input", "Please check all".length, "Please check all".length]);
  } finally {
    f.dispose();
  }
});
