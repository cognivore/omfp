/** Browser restoration and link containment in a real window (UI-2191, UI-2090). */
import { afterEach, expect, test } from "bun:test";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

// spec: UI-2191, UI-2090
test(
  "opening an article leaves a saved tab idle, then switching tabs keeps the article's frame alive",
  async () => {
    const requests: string[] = [];
    const article = Promise.withResolvers<void>();
    const previous = Promise.withResolvers<void>();
    const site = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path !== "/article" && path !== "/previous") return new Response(null, { status: 404 });
        requests.push(path);
        (path === "/article" ? article : previous).resolve();
        return new Response("Reading", { headers: { "Cache-Control": "no-store" } });
      },
    });
    try {
      const origin = site.url.origin;
      const init = `import flavor from "@omfp/flavor";
export default ctx => ctx.plugin(flavor, {browser:{homeUrl:"${origin}/previous"}});`;
      const j = await start("browser", { folders: ["atlas"], flavor: { init } });
      await j.openThread("atlas", `[Open article](${origin}/article)`);
      await j.click("[data-role=assistant] a", "Open article");
      const frame = '[data-testid=web-frame-frame][src$="/article"]';
      const tab = '[aria-label="Browser buffers"] [role=tab]';
      await j.element(frame);
      await article.promise;
      expect(await j.texts("[data-testid=web-frame-frame]")).toHaveLength(1);
      expect(requests).toEqual(["/article"]);
      await j.click(tab, "1·");
      await previous.promise;
      await j.session.execute(
        "for (const frame of document.querySelectorAll('[data-testid=web-frame-frame]')) frame.savedWindow = frame.contentWindow;",
      );
      await j.click(tab, "2·");
      await j.element(`${tab}[aria-selected=true]`, "2·");
      expect(
        await j.session.execute(
          "return [...document.querySelectorAll('[data-testid=web-frame-frame]')].map(frame => frame.savedWindow === frame.contentWindow);",
        ),
      ).toEqual([true, true]);
      expect(requests).toEqual(["/article", "/previous"]);
    } finally {
      await site.stop(true);
    }
  },
  JOURNEY_MS,
);
