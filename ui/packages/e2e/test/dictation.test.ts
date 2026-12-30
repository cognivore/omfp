/** Dictation at the caret in a real browser, whose field, focus and undo it relies on (UI-2175): a tone for a
 * microphone, a Whisper worker that hears what the journey says. */

import { afterEach, expect, test } from "bun:test";
import type { Journey } from "../src/journey.ts";
import { Keys } from "../src/webdriver.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

const COMPOSER = "[data-testid=composer]";
const FIELD = `${COMPOSER} [data-testid=composer-input]`;
const MIC = `${COMPOSER} [data-testid=voice-mic]`;
const TRANSCRIBE = "[data-testid=voice-panel][data-status=recording] [data-testid=voice-stop]";

/** Each recording gets a stream of its own, since a stopped one ends its tracks; the page then says once sound is
 * recorded, as a clip without any holds no speech. */
const MICROPHONE = `
const { start } = MediaRecorder.prototype;
MediaRecorder.prototype.start = function (slice) {
  this.addEventListener("dataavailable", ({ data }) => {
    if (data.size > 0) document.body.dataset.sound = "recorded";
  });
  start.call(this, slice);
};
navigator.mediaDevices.getUserMedia = async () => {
  delete document.body.dataset.sound;
  const audio = new AudioContext();
  const tone = audio.createOscillator();
  const heard = audio.createMediaStreamDestination();
  tone.connect(heard);
  tone.start();
  return heard.stream;
};
`;

let whisper: Bun.Server<undefined> | undefined;
/** What the worker answers the next recording. */
let heard = Promise.withResolvers<string>();

afterEach(async () => {
  heard.resolve("");
  heard = Promise.withResolvers<string>();
  await stopJourneys();
  await whisper?.stop(true);
  whisper = undefined;
});

/** Starts a journey dictating through a worker of its own. */
async function dictating(name: string): Promise<Journey> {
  whisper = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      if (new URL(request.url).pathname === "/health") {
        return Response.json({ ok: true, backend: "mlx", gpuAvailable: true, activeJobs: 0, queueDepth: 0 });
      }
      const text = await heard.promise;
      heard = Promise.withResolvers<string>();
      return Response.json({ model: "fake", text, formatted: text, durationSeconds: 1, segments: [] });
    },
  });
  const voice = {
    endpoint: `http://127.0.0.1:${whisper.port}`,
    local: false,
    buddyConfigPath: false,
    peersFile: false,
  };
  const journey = await start(name, {
    folders: ["alpha"],
    flavor: {
      init: `import flavor from "@omfp/flavor";\nexport default (ctx) => {\n  ctx.plugin(flavor, { voice: ${JSON.stringify(voice)} });\n};\n`,
    },
  });
  await journey.session.execute(MICROPHONE);
  return journey;
}

/** Types `text` into the composer and moves the caret `back` characters from its end. */
async function write(j: Journey, text: string, back: number): Promise<void> {
  await j.click(FIELD);
  await j.keys(`${text}${Keys.arrowLeft.repeat(back)}`);
}

/** Records with the mic and hands the clip to Whisper, by the panel's button or, without one, the mic again. */
async function record(j: Journey, stop: string): Promise<void> {
  await j.click(MIC);
  await j.element("body[data-sound=recorded]");
  await j.click(stop);
}

async function shows(j: Journey, text: string): Promise<void> {
  await j.until(`the message ${JSON.stringify(text)}`, "document.querySelector(args[0])?.value === args[1]", [
    FIELD,
    text,
  ]);
}

/** The test id of what has the focus, and its caret. */
function focus(j: Journey): Promise<unknown> {
  return j.session.execute(
    "const field = document.activeElement; return [field?.dataset.testid, field?.selectionStart, field?.selectionEnd];",
  );
}

// spec: UI-2175
test(
  "a transcript goes in at the caret, is undone as typing is, and finds the chat left meanwhile",
  async () => {
    const j = await dictating("dictation");
    const chat = await j.openThread("alpha", "one chat");
    const other = await j.openThread("alpha", "another chat");
    await j.click(`[data-testid=thread-row][data-thread-id="${chat}"]`);
    await j.element(`[data-testid=thread-row][data-thread-id="${chat}"][aria-current=true]`);

    await write(j, "Please check the tests", "check the tests".length);
    await record(j, TRANSCRIBE);
    heard.resolve(" Carefully.");
    await shows(j, "Please Carefully. check the tests");
    expect(await focus(j)).toEqual(["composer-input", "Please Carefully.".length, "Please Carefully.".length]);
    await j.screenshot("caret");

    // Typing goes on after the words, and so does the next dictation.
    await j.keys(" And");
    await record(j, TRANSCRIBE);
    heard.resolve("slowly,");
    await shows(j, "Please Carefully. And slowly, check the tests");
    await j.session.execute("document.execCommand('undo');");
    await shows(j, "Please Carefully. And check the tests");
    await j.session.execute("document.execCommand('redo');");
    await shows(j, "Please Carefully. And slowly, check the tests");

    // Another chat is shown before Whisper answers.
    await record(j, TRANSCRIBE);
    await j.click(`[data-testid=thread-row][data-thread-id="${other}"]`);
    await j.element(`[data-testid=thread-row][data-thread-id="${other}"][aria-current=true]`);
    heard.resolve("then");
    await j.gone("[data-testid=voice-panel]");
    await j.click(`[data-testid=thread-row][data-thread-id="${chat}"]`);
    await shows(j, "Please Carefully. And slowly, then check the tests");
  },
  JOURNEY_MS,
);

// spec: UI-2175
test(
  "a transcript replaces what is selected in a new chat's message",
  async () => {
    const j = await dictating("dictation-new-chat");
    await j.click("[data-testid=add-thread]");
    await j.element(`${COMPOSER}[data-draft=true]`);
    await write(j, "Please check the tests", 0);
    await j.session.execute("document.activeElement.setSelectionRange(arguments[0], arguments[1]);", [
      "Please check ".length,
      "Please check the".length,
    ]);
    await record(j, MIC);
    heard.resolve("all");
    await shows(j, "Please check all tests");
    expect(await focus(j)).toEqual(["composer-input", "Please check all".length, "Please check all".length]);
  },
  JOURNEY_MS,
);
