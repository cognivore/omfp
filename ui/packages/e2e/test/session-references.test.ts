/** Desktop and touch journeys in the built app. Keep all clipboard writes in this disposable browser. */
import { afterEach, expect, test } from "bun:test";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2142, UI-2144, UI-2145, UI-2146, UI-1757, UI-204, UI-372, UI-2133, UI-2150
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
    const [question, answer] = desktop;
    if (!question || !answer) throw new Error("Expected links for both the question and the answer");
    await session.navigate(answer);
    await j.element(`${item}:focus [data-role=assistant]`, "you said Compare");
    const command = async (name: string) => {
      await session.keys(":");
      await j.type("[data-testid=command-line-input]", name, { enter: true });
      await j.gone("[data-testid=command-line-input]");
    };
    expect(await copy("copy-message-text", command)).toBe(`you said ${prompt}`);
    expect(await copy("copy-message-link", command)).toBe(answer);
    expect(await copy("copy-chat-link", command)).toBe(chat);
    const inChat = `(() => {
      const row = document.querySelector('[data-testid=thread] ${item}');
      const box = row?.getBoundingClientRect();
      return box?.height && row.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    })()`;
    const touch = await phone(j, 320, { mobile: true });
    try {
      await j.element("[data-testid=message] [data-testid=copy-message-link]");
      await j.screenshot("after-keyboard");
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
      // Following the selected chat's own link has no selection change to close the drawer.
      await session.navigate(chat);
      await j.gone("[data-testid=left-column][data-open]");
      await j.until("the phone returns from Threads to the linked chat", inChat);
      await j.screenshot("chat");
      await tap("[data-testid=header-more]");
      expect(await copy("[data-testid=copy-session-reference]", tap)).toBe(`omfp://thread/${id}`);
      await j.gone("[data-testid=copy-session-reference]");
      await tap("[data-testid=header-more]");
      expect(await copy("[data-testid=copy-chat-link]", tap)).toBe(chat);
      await j.gone("[data-testid=copy-chat-link]");
      await tap("[data-testid=area-button][data-area=threads]");
      await j.element("[data-testid=left-column][data-open]");
      await session.navigate(question);
      await j.element(`${item} [data-role=user]`, prompt);
      await j.until("the phone returns from Threads to the linked prompt", inChat);
      await session.navigate("about:blank");
      await session.navigate(answer);
      await j.element(`${item} [data-role=assistant]`, "you said Compare");
      expect(await session.execute("return location.hash")).toBe("");

      // A different device may have an outdated login. Retrying must still open the linked message.
      await session.execute('localStorage.setItem("omfp.token", "expired-test-token"); sessionStorage.clear()');
      await session.navigate("about:blank");
      await session.navigate(question);
      await j.element("[data-testid=token-rejected]");
      expect(await session.execute("return document.querySelector('[data-testid=message]') === null")).toBe(true);
      await j.type("[data-testid=token-input]", j.daemon.token);
      await touch.tap("[data-testid=token-submit]");
      await j.element(`${item} [data-role=user]`, prompt);
      expect(await session.execute("return location.hash")).toBe("");
    } finally {
      touch.close();
    }
    await j.command("thinking");
    await j.element("[data-testid=thinking-view] [data-role=assistant]");
    await j.element("[data-slot=main] [role=tab][aria-selected=true]", "Thinking");
    await session.navigate(chat);
    await j.until("the thread link is consumed", "location.hash === ''");
    await j.element("[data-slot=main] [role=tab][aria-selected=true]", "Thinking");
    await session.navigate(answer);
    await j.element(`[data-testid=thread] ${item} [data-role=assistant]`, "you said Compare");
    await j.until("the linked reply is in front of the Thinking tab", inChat);
    await j.element("[data-slot=main] [role=tab][aria-selected=true]", "Chat");
    await j.element("[data-slot=main] [role=tab][aria-selected=false]", "Thinking");
  },
  JOURNEY_MS,
);

// spec: UI-2142, UI-2144
test(
  "on a phone without the Clipboard API a press uses the copy event, and a refusal offers manual copy",
  async () => {
    const j = await start("session-copy", { folders: ["atlas"] });
    const id = await j.openThread("atlas", "Keep **this**");
    await j.element("[data-role=assistant]", "you said Keep");
    const { session } = j;
    const touch = await phone(j, 320, { mobile: true });
    try {
      // Keep both clipboard paths inside this disposable page.
      await session.execute(`
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
        document.execCommand = command => {
          if (command !== 'copy' || !navigator.userActivation.isActive) return false;
          const clipboardData = new DataTransfer();
          const copy = new ClipboardEvent('copy', { clipboardData, cancelable: true, bubbles: true });
          document.activeElement.dispatchEvent(copy);
          document.documentElement.dataset.clip = clipboardData.getData('text/plain');
          return copy.defaultPrevented;
        };
      `);
      await touch.tap("[data-role=assistant] [data-testid=copy-message-text]");
      expect(await session.execute("return document.documentElement.dataset.clip")).toBe("you said Keep **this**");
      await touch.tap("[data-role=user] [data-testid=copy-message-link]");
      const link = await session.execute("return document.documentElement.dataset.clip");
      expect(String(link).startsWith(`${j.origin}/#thread=${id}&message=u-`)).toBe(true);
      // An engine may accept the command but dispatch no event. Never report that as a successful write.
      await session.execute("document.execCommand = () => true");
      await touch.tap("[data-role=user] [data-testid=copy-message-text]");
      await j.element("[role=dialog] textarea[readonly]");
      expect(await session.execute("return document.querySelector('[role=dialog] textarea').value")).toBe(
        "Keep **this**",
      );
      expect(
        await session.execute(`
        const copy = new ClipboardEvent('copy', { clipboardData: new DataTransfer(), cancelable: true });
        document.dispatchEvent(copy);
        return [copy.defaultPrevented, copy.clipboardData.getData('text/plain')];
      `),
      ).toEqual([false, ""]);
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-2147, UI-2148, UI-2143, UI-2146
test(
  "on a phone choose another chat, paste a message link, send both and jump to that reply",
  async () => {
    const j = await start("session-picker", { folders: ["atlas"] });
    const source = await j.openThread("atlas", "Decide the cover colour");
    await j.element("[data-testid=message][data-role=assistant]", "you said Decide");
    await j.session.execute(`
      Object.defineProperty(navigator, 'clipboard', { value: {
        async writeText(value) { document.documentElement.dataset.clip = value; }
      }});
    `);
    await j.click("[data-testid=message][data-role=assistant] [data-testid=copy-message-link]");
    const link = await j.until("reply link", "document.documentElement.dataset.clip");
    if (typeof link !== "string") throw new Error("The copied reply link must be text");
    // Put the source beyond the eight newest sessions. These chats need no agent or transcript.
    const workspace = { id: await j.workspaceId("atlas") };
    for (let n = 0; n < 8; n++) {
      await j.call("threads.create", {
        workspace,
        title: `Layout ${n} of a very long illustrated handbook for the class`,
      });
    }
    const recipient = await j.openThread("atlas", "Prepare a handout");
    await j.element("[data-testid=message][data-role=assistant]", "you said Prepare");
    const touch = await phone(j, 320, { mobile: true, height: 600 });
    try {
      const trigger = "[data-testid=reference-session]";
      await j.element(trigger);
      expect(
        await j.session.execute(`
        const r = document.querySelector('[data-testid=reference-session]').getBoundingClientRect();
        return r.width >= 44 && r.height >= 44;
      `),
      ).toBe(true);
      await touch.tap(trigger);
      await j.element("[data-testid=session-suggestion]:nth-child(8)");
      // Keep the full layout viewport while the keyboard leaves only 320 CSS pixels of usable height.
      await j.session.execute(`
        Object.defineProperty(visualViewport, "height", { configurable: true, value: 320 });
        visualViewport.dispatchEvent(new Event("resize"));
      `);
      await j.until(
        "the session choices and input fit above the keyboard",
        `(() => {
          const item = document.querySelector('[data-testid=session-suggestion]');
          const rect = item?.getBoundingClientRect();
          const input = document.querySelector('[data-testid=composer-input]');
          const field = input.getBoundingClientRect();
          return rect && rect.top >= 0 && rect.height >= 44 && rect.bottom <= field.top && field.bottom <= 320 &&
            item.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)) &&
            document.activeElement === input && document.documentElement.scrollWidth <= innerWidth;
        })()`,
      );
      await j.screenshot("browse");
      await j.keys("cover");
      const choice = `[data-testid=session-suggestion][data-thread-id="${source}"]`;
      await j.element(choice);
      await j.until(
        "session menu is visible",
        `(() => {
        const item = document.querySelector('[data-testid=session-suggestion]');
        const r = item?.getBoundingClientRect();
        return r && r.width > 44 && r.height >= 44 && r.left >= 0 && r.right <= innerWidth &&
          item.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      })()`,
      );
      await j.screenshot("choose");
      await touch.tap(choice);
      await j.gone("[data-testid=session-suggestions]");
      await j.session.execute(`
        delete visualViewport.height;
        visualViewport.dispatchEvent(new Event("resize"));
      `);
      await j.element("[data-testid=session-references] [data-testid=thread-link]");
      await j.session.execute(
        `
        const input = document.querySelector('[data-testid=composer-input]');
        const data = new DataTransfer();
        data.setData('text/plain', arguments[0]);
        input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
      `,
        [link],
      );
      const ref = `omfp://thread/${source}`;
      expect(await j.session.execute("return document.querySelector('[data-testid=composer-input]').value")).toBe(
        `${ref} ${ref}#${link.split("&")[1]}`,
      );
      expect(await j.session.execute("return document.documentElement.scrollWidth <= innerWidth")).toBe(true);
      await j.screenshot("ready");
      await touch.tap("[data-testid=send]");
      const target = `[data-testid=thread][data-thread-id="${recipient}"] [data-testid=message]`;
      const reply = `[data-testid=thread-link][data-thread-id="${source}"][href*="&message="]`;
      await j.element(`${target}[data-role=assistant] ${reply}`);
      await j.screenshot("sent");
      await touch.tap(`${target}[data-role=user] ${reply}`);
      await j.element(
        `[data-testid=thread][data-thread-id="${source}"] [aria-current=true] [data-role=assistant]`,
        "you said Decide",
      );
    } finally {
      touch.close();
    }
  },
  JOURNEY_MS,
);
