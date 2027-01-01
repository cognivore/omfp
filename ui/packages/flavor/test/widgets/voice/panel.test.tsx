/** L4 DOM tests for opt-in GPU-pooled Whisper voice dictation in the chat composer (UI-2170, UI-2175, UI-2176, UI-2178, UI-2193, UI-2194). */

import { afterEach, expect, test } from "bun:test";
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import {
  ChatComposer,
  DRAFT_MESSAGE,
  DRAFT_THREAD,
  draftKey,
  ERRORS,
  OmfpProvider,
  SELECTED_THREAD,
  threadActions,
  useComposerParts,
  useHost,
  useWindowState,
} from "omfp/sdk";
import type { ReactNode } from "react";
import { ChatWidget } from "../../../../app/src/widgets/chat/index.ts";
import { thread, workspace } from "../../../../app/test/support/fixtures.ts";
import { FakeClient, renderWithHost, testHost } from "../../../../app/test/support/host.tsx";
import { PointerMedia } from "../../../../app/test/support/pointer.ts";
import { DEFAULT_WHISPER_MODEL, type VoiceJobSnapshot } from "../../../src/voice/types.ts";
import { installVoice } from "../../../src/voice/window/index.tsx";
import type { RecordedAudio, VoiceMedia } from "../../../src/voice/window/media.ts";
import type { VoiceSupport } from "../../../src/voice/window/vm.ts";

afterEach(() => {
  cleanup();
});

function setup(
  options: {
    support?: VoiceSupport;
    clip?: RecordedAudio;
    startError?: Error;
    chat?: ReactNode;
    permission?: Promise<void>;
    firstJob?: Promise<VoiceJobSnapshot>;
  } = {},
) {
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
  const promptCalls: unknown[] = [];
  const createCalls: unknown[] = [];
  let pollAnswer = Promise.withResolvers<VoiceJobSnapshot>();

  client.answers.set("thread.prompt", (raw) => {
    promptCalls.push(raw);
    return { agentInvoked: true };
  });
  client.answers.set("threads.create", (raw) => {
    createCalls.push(raw);
    return { id: "t-created", threadId: "t-created" };
  });
  client.answers.set("user.call", (raw) => {
    const { method, params } = raw as { method: string; params: unknown };
    if (method === "voice.job_start") {
      jobStartCalls.push(params);
      if (jobStartCalls.length === 1 && options.firstJob) return options.firstJob;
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
      await options.permission;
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
  const { view } = renderWithHost(options.chat ?? <ChatWidget />, base);

  return {
    base,
    /** Shows another chat, as selecting it does. */
    show: (chat: ReactNode) => view.rerender(<OmfpProvider host={base.host}>{chat}</OmfpProvider>),
    jobStartCalls,
    jobCancelCalls,
    promptCalls,
    createCalls,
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

for (const finish of ["send", "insert", "cancel", "failure"] as const) {
  // spec: UI-2196
  test(`Start cannot race draft dictation through ${finish}`, async () => {
    const permission = Promise.withResolvers<void>();
    const f = setup({ clip: CLIP, permission: permission.promise });
    const { host } = f.base;
    try {
      act(() => {
        host.window.set(SELECTED_THREAD, undefined);
        host.window.set(DRAFT_THREAD, { workspaceId: "w1", pi: true });
        host.window.set(DRAFT_MESSAGE, { text: "Please", images: [], pastes: [] });
      });
      const start = () => screen.getByTestId<HTMLButtonElement>("send");
      expect(start().disabled).toBe(false);
      await press("voice-mic");
      expect(start().disabled).toBe(true);
      expect(await threadActions(host).createDraft()).toBeUndefined();
      await act(async () => permission.resolve());
      expect(start().disabled).toBe(true);
      fireEvent.click(start());
      fireEvent.submit(screen.getByTestId("composer"));
      await press(finish === "insert" ? "voice-insert" : "voice-send");
      expect(start().disabled).toBe(true);
      expect(await threadActions(host).sendDraft()).toBe(false);
      expect(f.createCalls).toHaveLength(0);
      if (finish === "cancel") await press("voice-cancel");
      if (finish === "failure") await f.rejectTranscribe("offline");
      else await f.resolveTranscribe(said("check this"));
      if (finish !== "send") {
        expect(f.createCalls).toHaveLength(0);
        expect(start().disabled).toBe(false);
        await press("send");
      }
      expect(f.createCalls).toHaveLength(1);
      expect(f.createCalls[0]).toMatchObject({
        prompt: finish === "cancel" || finish === "failure" ? "Please" : "Please check this",
      });
    } finally {
      f.dispose();
    }
  });
}

// spec: UI-2196
test("a discarded draft releases a late microphone grant without disturbing its replacement", async () => {
  const permission = Promise.withResolvers<void>();
  const f = setup({ permission: permission.promise });
  const actions = threadActions(f.base.host);
  try {
    act(() => actions.openDraft("w1"));
    await press("voice-mic");
    act(() => {
      actions.discardDraft();
      actions.openDraft("w1");
    });
    await act(async () => permission.resolve());
    expect(f.cancelCount).toBe(1);
    expect(screen.queryByTestId("voice-panel")).toBeNull();
    expect(f.createCalls).toHaveLength(0);
  } finally {
    f.dispose();
  }
});

// spec: UI-2196, UI-2193
test("late job allocation after discard cannot steal the next dictation's cancellation", async () => {
  const first = Promise.withResolvers<VoiceJobSnapshot>();
  const f = setup({ clip: CLIP, firstJob: first.promise });
  const actions = threadActions(f.base.host);
  try {
    act(() => actions.openDraft("w1"));
    await press("voice-mic");
    await press("voice-send");
    act(() => {
      actions.discardDraft();
      actions.openDraft("w1");
    });
    await press("voice-mic");
    await press("voice-send");
    await act(async () => first.resolve({ jobId: "old", state: "running" }));
    await press("voice-cancel");
    expect(f.jobCancelCalls).toEqual([{ jobId: "old" }, { jobId: "job-1" }]);
    expect(f.createCalls).toHaveLength(0);
  } finally {
    f.dispose();
  }
});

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

// spec: UI-2170, UI-2193, UI-2175
test("records audio, transcribes via async voice.job_start + voice.job_poll, and inserts into the thread draft on arrow-down", async () => {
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

    const insertBtn = screen.getByTestId("voice-insert");
    await act(async () => {
      fireEvent.click(insertBtn);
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
    expect(f.promptCalls).toEqual([]);
  } finally {
    f.dispose();
  }
});

// spec: UI-2193, UI-2194
test("pressing arrow-up transcribes and sends the message straight away on a thread, draft, and remote chat", async () => {
  const f = setup({ clip: CLIP });
  try {
    act(() => {
      f.base.host.window.set(draftKey("t1"), { text: "Please check:", images: [], pastes: [] });
    });
    await press("voice-mic");
    await press("voice-send");
    expect(screen.getByTestId("voice-panel").getAttribute("data-status")).toBe("transcribing");
    await f.resolveTranscribe(said("run the tests"));
    expect(screen.queryByTestId("voice-panel")).toBeNull();
    expect(f.base.host.window.get(draftKey("t1")).text).toBe("");
    expect(f.promptCalls).toEqual([{ threadId: "t1", text: "Please check: run the tests" }]);

    // Empty speech on send shows an error and never sends existing draft text.
    f.resetTranscribe();
    act(() => {
      f.base.host.window.set(draftKey("t1"), { text: "Keep this unsent", images: [], pastes: [] });
    });
    await press("voice-mic");
    await press("voice-send");
    await f.resolveTranscribe(said(""));
    expect(panelStatus()).toBe("error");
    expect(f.promptCalls).toHaveLength(1);
    expect(f.base.host.window.get(draftKey("t1")).text).toBe("Keep this unsent");
    await press("voice-dismiss");

    // Draft (new thread): arrow-up creates the thread immediately with the dictated first prompt.
    f.resetTranscribe();
    act(() => {
      f.base.host.window.set(SELECTED_THREAD, undefined);
      f.base.host.window.set(DRAFT_THREAD, { workspaceId: "w1", pi: true });
    });
    await press("voice-mic");
    await press("voice-send");
    await f.resolveTranscribe(said("Start a fresh thread"));
    expect(screen.queryByTestId("voice-panel")).toBeNull();
    expect(f.createCalls).toHaveLength(1);
    expect(f.createCalls[0]).toMatchObject({ workspace: { id: "w1" }, prompt: "Start a fresh thread" });
  } finally {
    f.dispose();
  }
});

// spec: UI-2193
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

// spec: UI-2193
test("cancelling while transcribing issues voice.job_cancel and returns to idle", async () => {
  const f = setup({
    clip: { audioBase64: Buffer.from("slow-clip").toString("base64"), mimeType: "audio/webm" },
  });
  try {
    await act(async () => {
      fireEvent.click(screen.getByTestId("voice-mic"));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId("voice-send"));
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

// spec: UI-2170, UI-2193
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

// spec: UI-2170, UI-2193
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
    await press("voice-insert");
    await f.resolveTranscribe(said("carefully"));
    expect(window.get(draftKey("t1")).text).toBe("Please carefully check the tests");
    expect(focus()).toEqual(["composer-input", "Please carefully".length, "Please carefully".length]);

    f.resetTranscribe();
    await press("voice-mic");
    await press("voice-insert");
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
    await press("voice-insert");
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

/** A chat on another machine as a widget shows it: the shared composer with the parts' remote slots around it. */
function RemoteChat({
  chatId,
  disabled = false,
  onSend,
}: {
  chatId: string;
  disabled?: boolean;
  onSend?: (text: string) => void;
}) {
  const parts = useComposerParts(useHost().composer);
  const slot = draftKey(chatId);
  const [draft, setDraft] = useWindowState(slot);
  return (
    <div className="omfp-composer-area">
      {parts.map(({ id, RemotePanel }) => RemotePanel && <RemotePanel key={id} chatId={chatId} disabled={disabled} />)}
      <ChatComposer
        slot={slot}
        draft={draft}
        onDraftChange={setDraft}
        onSend={() => {
          onSend?.(draft.text);
          setDraft({ text: "", images: [], pastes: [] });
        }}
        locked={disabled}
        extraActions={parts.map(
          ({ id, RemoteButton }) => RemoteButton && <RemoteButton key={id} chatId={chatId} disabled={disabled} />,
        )}
      />
    </div>
  );
}

const DUNE = "peer:Dune:t1";

// spec: UI-2176, UI-2193
test("a chat on another machine has the mic, the panel and :dictate, inserts on arrow-down and sends on arrow-up", async () => {
  const sent: string[] = [];
  const f = setup({ clip: CLIP, chat: <RemoteChat chatId={DUNE} onSend={(text) => sent.push(text)} /> });
  try {
    const { commands, window } = f.base.host;
    act(() => window.set(draftKey(DUNE), { text: "Find the binary", images: [], pastes: [] }));
    caretAt("Find the ".length);
    const mic = screen.getByTestId("voice-mic");
    expect(mic.getAttribute("data-voice-target")).toBe(DUNE);

    await act(async () => {
      expect(commands.run("dictate")).toBe(true);
    });
    expect(screen.getByTestId("voice-panel").getAttribute("data-status")).toBe("recording");
    expect(mic.getAttribute("data-voice")).toBe("stop");

    await press("voice-insert");
    expect(screen.getByTestId("voice-panel").getAttribute("data-status")).toBe("transcribing");
    await f.resolveTranscribe(said("login"));

    expect(screen.queryByTestId("voice-panel")).toBeNull();
    expect((screen.getByTestId("composer-input") as HTMLTextAreaElement).value).toBe("Find the login binary");
    expect(focus()).toEqual(["composer-input", "Find the login".length, "Find the login".length]);
    expect(sent).toEqual([]);
    // The peer's thread `t1` is not this daemon's `t1`.
    expect(window.get(draftKey("t1")).text).toBe("");

    // Arrow-up sends straight away on the remote chat too.
    f.resetTranscribe();
    await press("voice-mic");
    await press("voice-send");
    await f.resolveTranscribe(said("now"));
    expect(sent).toEqual(["Find the login now binary"]);
    expect(window.get(draftKey(DUNE)).text).toBe("");
  } finally {
    f.dispose();
  }
});

// spec: UI-2176
test("words that arrive after leaving a remote chat wait in that chat's draft", async () => {
  const f = setup({ clip: CLIP, chat: <RemoteChat key={DUNE} chatId={DUNE} /> });
  try {
    const { window } = f.base.host;
    await press("voice-mic");
    await press("voice-insert");
    const other = "peer:Dune:t2";
    f.show(<RemoteChat key={other} chatId={other} />);
    expect(screen.queryByTestId("voice-panel")).toBeNull();

    await f.resolveTranscribe(said("sent from the first chat"));
    expect([window.get(draftKey(DUNE)).text, window.get(draftKey(other)).text]).toEqual([
      "sent from the first chat",
      "",
    ]);
  } finally {
    f.dispose();
  }
});

// spec: UI-2176
test("a remote chat that takes no message now offers a disabled mic and no :dictate", async () => {
  const f = setup({ chat: <RemoteChat chatId={DUNE} disabled /> });
  try {
    expect((screen.getByTestId("voice-mic") as HTMLButtonElement).disabled).toBe(true);
    expect(f.base.host.commands.run("dictate")).toBe(false);
  } finally {
    f.dispose();
  }
});

// spec: UI-2176
test("a failure in a remote chat shows in its panel, until dismissed", async () => {
  const f = setup({ startError: new Error("Permission denied"), chat: <RemoteChat chatId={DUNE} /> });
  try {
    await press("voice-mic");
    const panel = screen.getByTestId("voice-panel");
    expect(panel.getAttribute("data-status")).toBe("error");
    expect(panel.textContent).toContain("could not open the microphone: Permission denied");
    await press("voice-dismiss");
    expect(screen.queryByTestId("voice-panel")).toBeNull();
  } finally {
    f.dispose();
  }
});

const panelStatus = () => screen.queryByTestId("voice-panel")?.getAttribute("data-status") ?? null;

// spec: UI-2194
test("recording is the level, the time, a gradient arrow-up and a bordered arrow-down, in no words", async () => {
  const f = setup();
  try {
    await press("voice-mic");
    f.emitLevel(0.42);
    const panel = screen.getByTestId("voice-panel");
    expect(panel.querySelector("meter")?.getAttribute("value")).toBe("42");
    expect(panel.textContent).toBe("0:00");
    const buttons = [...panel.querySelectorAll("button")];
    expect(
      buttons.map((button) => [
        button.getAttribute("aria-label"),
        button.getAttribute("data-variant"),
        button.querySelector("[data-icon]")?.getAttribute("data-icon"),
      ]),
    ).toEqual([
      ["Stop and send", "primary", "arrow-up"],
      ["Stop and insert into composer", "secondary", "arrow-down"],
    ]);
  } finally {
    f.dispose();
  }
});

// spec: UI-2194
test("Escape anywhere on the line ends that dictation alone, and the composer has its caret back", async () => {
  const around: string[] = [];
  const f = setup({
    chat: (
      // biome-ignore lint/a11y/noStaticElementInteractions: what a dialog around the chat would hear
      <div onKeyDown={(event) => around.push(event.key)}>
        <RemoteChat chatId={DUNE} />
      </div>
    ),
  });
  try {
    act(() => f.base.host.window.set(draftKey(DUNE), { text: "Find the binary", images: [], pastes: [] }));
    for (const part of ["voice-send", "voice-insert"]) {
      caretAt("Find the ".length);
      await press("voice-mic");
      await act(async () => {
        screen.getByTestId(part).focus();
        fireEvent.keyDown(screen.getByTestId(part), { key: "Escape" });
      });
      expect([part, panelStatus(), ...focus()]).toEqual([part, null, "composer-input", 9, 9]);
    }
    expect([f.cancelCount, f.jobStartCalls, around]).toEqual([2, [], []]);
  } finally {
    f.dispose();
  }
});

// spec: UI-2194
test("the primary button has the focus from the start until Whisper answers, and never takes it from typing", async () => {
  const around: string[] = [];
  const hear = (event: KeyboardEvent) => around.push(event.key);
  document.addEventListener("keydown", hear);
  const f = setup({ clip: CLIP });
  try {
    for (const stop of ["voice-send", "voice-insert", "voice-mic"]) {
      await press("voice-mic");
      expect(focus()[0]).toBe("voice-send");
      await press(stop);
      const pending = screen.getByTestId("voice-send");
      const cancel = screen.getByTestId("voice-cancel");
      expect([stop, panelStatus(), focus()[0]]).toEqual([stop, "transcribing", "voice-send"]);
      expect([pending.getAttribute("aria-label"), pending.hasAttribute("data-pending")]).toEqual([
        "Transcribing…",
        true,
      ]);
      expect(cancel.querySelector("[data-icon]")?.getAttribute("data-icon")).toBe("x");
      // Pressed again, it says nothing to the keymap, whose leader Space is.
      for (const key of [" ", "Enter"]) fireEvent.keyDown(pending, { key });
      expect([panelStatus(), around]).toEqual(["transcribing", []]);
      await press("voice-cancel");
    }
    await press("voice-mic");
    caretAt(0);
    await act(async () => {
      f.base.host.commands.run("dictate");
    });
    expect([panelStatus(), focus()[0]]).toEqual(["transcribing", "composer-input"]);
  } finally {
    document.removeEventListener("keydown", hear);
    f.dispose();
  }
});

// spec: UI-2194
test("a cancelled dictation leaves a touch screen's keyboard down", async () => {
  const pointer = new PointerMedia(true);
  const f = setup({ clip: CLIP });
  try {
    await press("voice-mic");
    await press("voice-insert");
    await press("voice-cancel");
    expect(panelStatus()).toBeNull();
    expect(focus()[0]).not.toBe("composer-input");
  } finally {
    f.dispose();
    pointer.restore();
  }
});

// spec: UI-2194, UI-2178
test("a new chat has the same line over its message, which also says what went wrong", async () => {
  const f = setup({ clip: CLIP });
  try {
    const { window } = f.base.host;
    act(() => {
      window.set(SELECTED_THREAD, undefined);
      window.set(DRAFT_THREAD, { workspaceId: "w1" });
    });
    await press("voice-mic");
    expect(panelStatus()).toBe("recording");
    expect(focus()[0]).toBe("voice-send");
    const [first, second] = document.querySelectorAll("[data-testid=voice-panel], [data-testid=composer]");
    expect([first, second].map((element) => element?.getAttribute("data-testid"))).toEqual(["voice-panel", "composer"]);

    await press("voice-send");
    expect(panelStatus()).toBe("transcribing");
    await f.rejectTranscribe("no GPU worker answered");
    expect(panelStatus()).toBe("error");
    expect(screen.getByRole("alert").textContent).toBe("whisper transcription failed: no GPU worker answered");
    expect([focus()[0], window.get(ERRORS)]).toEqual(["voice-dismiss", []]);
    await press("voice-dismiss");
    expect([panelStatus(), focus()[0]]).toEqual([null, "composer-input"]);
  } finally {
    f.dispose();
  }
});
