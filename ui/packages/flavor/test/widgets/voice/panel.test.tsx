/** L4 DOM tests for opt-in Whisper MLX voice dictation in the chat composer (UI-2163, UI-2164). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { DRAFT_MESSAGE, DRAFT_THREAD, draftKey, SELECTED_THREAD } from "omfp/sdk";
import { ChatWidget } from "../../../../app/src/widgets/chat/index.ts";
import { thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../../app/test/support/host.tsx";
import { DEFAULT_WHISPER_MODEL } from "../../../src/voice/types.ts";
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
  client.index({ threads: [thread("t1", "Voice dictation", "w1")], workspaces: [workspace("w1")] });
  client.thread("t1", []);
  base.host.window.set(SELECTED_THREAD, "t1");
  base.flush();

  let now = 1_000;
  let cancelCount = 0;
  let levelCb: ((level: number) => void) | undefined;
  let stopResolver = Promise.withResolvers<RecordedAudio>();
  const transcribeCalls: unknown[] = [];
  let transcribeAnswer = Promise.withResolvers<unknown>();

  client.answers.set("user.call", (raw) => {
    const { method, params } = raw as { method: string; params: unknown };
    if (method === "voice.transcribe") {
      transcribeCalls.push(params);
      return transcribeAnswer.promise;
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
    transcribeCalls,
    get cancelCount() {
      return cancelCount;
    },
    setNow: (ms: number) => {
      now = ms;
    },
    emitLevel: (level: number) => act(() => levelCb?.(level)),
    resolveTranscribe: (value: unknown) =>
      act(async () => {
        transcribeAnswer.resolve(value);
        await Promise.resolve();
      }),
    rejectTranscribe: (err: Error) =>
      act(async () => {
        transcribeAnswer.reject(err);
        await Promise.resolve();
      }),
    resetTranscribe: () => {
      transcribeAnswer = Promise.withResolvers<unknown>();
    },
    dispose: () => act(dispose),
  };
}

// spec: UI-2163, UI-2164
test("records audio, transcribes via voice.transcribe, and appends text into the thread draft", async () => {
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
    expect(f.transcribeCalls).toHaveLength(1);
    expect(f.transcribeCalls[0]).toMatchObject({
      audioBase64: Buffer.from("opus-clip").toString("base64"),
      mimeType: "audio/webm;codecs=opus",
      format: "text",
    });

    await f.resolveTranscribe({
      model: DEFAULT_WHISPER_MODEL,
      diarized: false,
      format: "text",
      text: "run the tests on MacBook",
      formatted: "run the tests on MacBook",
      durationSeconds: 2.1,
      segments: [{ start: 0, end: 2.1, text: "run the tests on MacBook" }],
    });

    expect(screen.queryByTestId("voice-panel")).toBeNull();
    expect(f.base.host.window.get(draftKey("t1")).text).toBe("Please check: run the tests on MacBook");
  } finally {
    f.dispose();
  }
});

// spec: UI-2164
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
    expect(f.transcribeCalls).toHaveLength(0);
    expect(screen.queryByTestId("voice-panel")).toBeNull();
  } finally {
    f.dispose();
  }
});

// spec: UI-2163, UI-2164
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

// spec: UI-2163, UI-2164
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
