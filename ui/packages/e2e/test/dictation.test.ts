/** Dictation in a real browser, whose field, focus and undo it relies on (UI-2175) and whose layout its one line needs
 * (UI-2194): a tone for a microphone, a Whisper worker that hears what the journey says. */

import { afterEach, expect, test } from "bun:test";
import type { Journey } from "../src/journey.ts";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

const COMPOSER = "[data-testid=composer]";
const FIELD = `${COMPOSER} [data-testid=composer-input]`;
const MIC = `${COMPOSER} [data-testid=voice-mic]`;
const LINE = "[data-testid=voice-panel]";
const SEND = `${LINE}[data-status=recording] [data-testid=voice-send]`;
const INSERT = `${LINE}[data-status=recording] [data-testid=voice-insert]`;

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
    await record(j, INSERT);
    heard.resolve(" Carefully.");
    await shows(j, "Please Carefully. check the tests");
    expect(await focus(j)).toEqual(["composer-input", "Please Carefully.".length, "Please Carefully.".length]);
    await j.screenshot("caret");

    // Typing goes on after the words, and so does the next dictation.
    await j.keys(" And");
    await record(j, INSERT);
    heard.resolve("slowly,");
    await shows(j, "Please Carefully. And slowly, check the tests");
    await j.session.execute("document.execCommand('undo');");
    await shows(j, "Please Carefully. And check the tests");
    await j.session.execute("document.execCommand('redo');");
    await shows(j, "Please Carefully. And slowly, check the tests");

    // Another chat is shown before Whisper answers.
    await record(j, INSERT);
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

// spec: UI-2196, UI-2193
test(
  "Start waits for dictation and voice Send delivers the entire first message",
  async () => {
    const j = await dictating("dictation-start");
    const start = `${COMPOSER} [data-testid=send]`;
    await j.click("[data-testid=add-thread]");
    await j.element(`${COMPOSER}[data-draft=true]`);
    await write(j, "Please", 0);
    await j.element(`${start}:enabled`);
    await j.click(MIC);
    await j.element("body[data-sound=recorded]");
    await j.element(`${start}:disabled`);
    await j.click(SEND);
    await j.element(`${LINE}[data-status=transcribing]`);
    await j.element(`${start}:disabled`);
    heard.resolve("check this");
    await j.element("[data-testid=message][data-role=user]", "Please check this");
  },
  JOURNEY_MS,
);

// spec: UI-2193
test(
  "arrow-up transcribes and sends straight away in a chat",
  async () => {
    const j = await dictating("dictation-send");
    await j.openThread("alpha", "send chat");
    await record(j, SEND);
    heard.resolve("Say hello");
    await j.gone(LINE);
    await shows(j, "");
    await j.element("[data-testid=message][data-role=user]", "Say hello");
    await j.element("[data-testid=message][data-role=assistant]", "you said Say hello");
  },
  JOURNEY_MS,
);

/**
 * What keeps the dictation from being one line over the composer (UI-2194): `parts` stand beside each other in their
 * order, the first over the free width, as tall as a button of the composer and within its sides. A button answers a
 * pointer `reach` px from its middle, to every side.
 */
function lineIssues(j: Journey, parts: readonly string[], reach: number): Promise<unknown> {
  return j.session.execute(
    `
    const [line, composer, parts, reach] = arguments;
    const issues = [];
    const check = (ok, message) => { if (!ok) issues.push(message); };
    const rect = (css) => document.querySelector(css).getBoundingClientRect();
    const [bar, box, send] = [rect(line), rect(composer), rect(composer + " [data-testid=send]")];
    check(bar.height <= send.height + 1, "the line is " + bar.height + " px tall, a button " + send.height);
    check(bar.bottom <= box.top, "the line is not above the message");
    check(bar.left >= box.left - 1 && bar.right <= box.right + 1, "the line is wider than the message");
    let last = bar.left;
    for (const [index, part] of parts.entries()) {
      const element = document.querySelector(line + " " + part);
      if (element === null) { issues.push(part + " is missing"); continue; }
      const { left, right, top, bottom, width } = element.getBoundingClientRect();
      check(left >= last && right <= bar.right, part + " is out of its place");
      check(Math.abs(top + bottom - bar.top - bar.bottom) <= 2, part + " is off the line");
      if (index === 0) check(width >= bar.width / 3, part + " is only " + width + " px wide");
      last = right;
      if (element.matches("button")) {
        const [x, y] = [(left + right) / 2, (top + bottom) / 2];
        for (const [dx, dy] of [[0, 0], [reach, 0], [-reach, 0], [0, reach], [0, -reach]]) {
          check(element.contains(document.elementFromPoint(x + dx, y + dy)), part + " misses " + dx + ", " + dy);
        }
      }
    }
    return issues;
    `,
    [LINE, COMPOSER, parts, reach],
  );
}

// spec: UI-2194, UI-205
test(
  "dictation takes one line in a chat and a new chat, on a desktop and on a phone",
  async () => {
    const j = await dictating("dictation-line");
    const dictate = async (where: string, reach: number) => {
      const issues = async (parts: readonly string[]) => [where, await lineIssues(j, parts, reach)];
      await j.click(MIC);
      await j.element("body[data-sound=recorded]");
      await j.element(`${LINE} [data-testid=voice-elapsed]`, "0:01");
      const level = "[data-testid=voice-level]";
      expect(
        await issues([level, "[data-testid=voice-elapsed]", "[data-testid=voice-send]", "[data-testid=voice-insert]"]),
      ).toEqual([where, []]);
      await j.screenshot(`${where}-recording`);
      await j.click(INSERT);
      await j.element(`${LINE}[data-status=transcribing]`);
      expect(await issues(["[role=progressbar]", "[data-testid=voice-cancel]"])).toEqual([where, []]);
      await j.screenshot(`${where}-transcribing`);
      heard.resolve("words");
      await j.gone(LINE);
    };
    await j.openThread("alpha", "one chat");
    await dictate("chat", 9);
    await record(j, INSERT);
    heard.resolve("");
    await j.element(`${LINE}[data-status=error]`);
    expect(await lineIssues(j, ["[role=alert]", "[data-testid=voice-dismiss]"], 9)).toEqual([]);
    await j.click(`${LINE} [data-testid=voice-dismiss]`);
    await j.click("[data-testid=add-thread]");
    await j.element(`${COMPOSER}[data-draft=true]`);
    await dictate("new-chat", 9);
    const touch = await phone(j, 320);
    try {
      await dictate("phone", 21);
      // A reason longer than the line wraps beside its button, whole.
      await j.session.execute("navigator.mediaDevices.getUserMedia = async () => { throw new Error(arguments[0]); };", [
        "the request is not allowed by the user agent or the platform in the current context",
      ]);
      await j.click(MIC);
      await j.element(`${LINE} [role=alert]`, "in the current context");
      const [message, button] = (await j.session.execute(
        "return [...document.querySelector(arguments[0]).children].map(({ clientWidth, scrollWidth, offsetWidth, offsetHeight }) => ({ whole: scrollWidth <= clientWidth, square: offsetWidth === offsetHeight }));",
        [LINE],
      )) as { whole: boolean; square: boolean }[];
      expect([message?.whole, button?.square]).toEqual([true, true]);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
