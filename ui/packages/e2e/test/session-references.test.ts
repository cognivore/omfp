/** Desktop and touch journeys in the built app. Keep all clipboard writes in this disposable browser. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2142, UI-2144, UI-2145, UI-2146
test(
  "copy both authors and their links by mouse and touch, then open the same links in a running and a fresh page",
  async () => {
    const j = await start("session-links", { folders: ["atlas"] });
    const prompt = "Compare **both** drafts.";
    const id = await j.openThread("atlas", prompt);
    const chat = `${j.origin}/#thread=${id}`;
    const item = "[data-testid=transcript-item][aria-current=true]";
    await j.element("[data-testid=message][data-role=assistant]", "you said Compare");
    const { session } = j;
    // Observe the exact string offered to the clipboard during a real press, without touching the host clipboard.
    await session.execute(`
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(value) {
          document.documentElement.dataset.clip = navigator.userActivation.isActive ? value : 'missing user gesture';
        }
      }});
    `);
    async function copy(css: string, press: (target: string) => Promise<void>) {
      await session.execute("delete document.documentElement.dataset.clip");
      await press(css);
      const value = await j.until("clipboard value", "document.documentElement.dataset.clip");
      if (typeof value !== "string") throw new Error("The clipboard should receive a string");
      return value;
    }
    async function messages(press: (target: string) => Promise<void>) {
      const links: string[] = [];
      for (const role of ["user", "assistant"]) {
        const message = `[data-testid=message][data-role=${role}]`;
        expect(await copy(`${message} [data-testid=copy-message-text]`, press)).toBe(
          role === "user" ? prompt : `you said ${prompt}`,
        );
        const url = await copy(`${message} [data-testid=copy-message-link]`, press);
        expect(url.startsWith(`${chat}&message=${role.charAt(0)}-`)).toBe(true);
        expect(url.slice(chat.length)).toMatch(/^&message=[ua]-\d+-0$/);
        links.push(url);
      }
      return links;
    }
    const click = (css: string) => j.click(css);
    await j.screenshot("desktop");
    const desktop = await messages(click);
    const touch = await phone(j, 320, { mobile: true });
    try {
      await j.element("[data-testid=message] [data-testid=copy-message-link]");
      const tap = (css: string) => touch.tap(css);
      expect(await messages(tap)).toEqual(desktop);
      expect(
        await session.execute(`
        return [...document.querySelectorAll('.omfp-msg__actions .omfp-icon-button')].every(button => {
          const r = button.getBoundingClientRect();
          return r.width >= 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth;
        }) && document.documentElement.scrollWidth <= innerWidth;
      `),
      ).toBe(true);
      await j.screenshot("phone");
      await tap("[data-testid=area-button][data-area=threads]");
      await j.element("[data-testid=copy-thread-link]");
      expect(
        await session.execute(`
        const button = document.querySelector('[data-testid=copy-thread-link]');
        const box = button.getBoundingClientRect();
        const row = button.closest('li').getBoundingClientRect();
        return [box.width, box.height, box.top >= row.top && box.bottom <= row.bottom];
      `),
      ).toEqual([44, 44, true]);
      expect(await copy(`[data-testid=copy-thread-link][data-thread-id="${id}"]`, tap)).toBe(chat);
      await j.screenshot("threads");
      await tap("[data-testid=area-button][data-area=chat]");
      await j.screenshot("chat");
      await tap("[data-testid=header-more]");
      expect(await copy("[data-testid=copy-session-reference]", tap)).toBe(`omfp://thread/${id}`);
      await j.gone("[data-testid=copy-session-reference]");
      await tap("[data-testid=header-more]");
      expect(await copy("[data-testid=copy-chat-link]", tap)).toBe(chat);
      await j.gone("[data-testid=copy-chat-link]");
      const [question, answer] = desktop;
      if (!question || !answer) throw new Error("Expected links for both the question and the answer");
      await session.navigate(question);
      await j.element(`${item} [data-role=user]`, prompt);
      await session.navigate("about:blank");
      await session.navigate(answer);
      await j.element(`${item} [data-role=assistant]`, "you said Compare");
      expect(await session.execute("return location.hash")).toBe("");
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
