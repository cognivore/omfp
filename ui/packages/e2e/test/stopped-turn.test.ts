// L5 journey: a turn stopped by a usage limit shows the provider reason, account limits, retry choices and list badge
// on desktop and phone, and recovers cleanly via Cancel retry, Retry at reset, and Retry now (UI-2151..UI-2154, UI-2156).

import { afterEach, expect, test } from "bun:test";
import type { HarnessCatalog, ThreadSummary } from "@omfp/protocol";
import { Keys } from "../src/webdriver.ts";
import { phone } from "./phone.ts";
import { JOURNEY_MS, start, stopJourneys } from "./support.ts";

afterEach(stopJourneys);

const message = "[data-testid=message]";
const stopped = "[data-testid=stopped-turn]";
const limits = "[data-testid=account-limits]";
const retryNow = "[data-testid=retry-now]";
const retryOffer = "[data-testid=retry-offer]";
const listBadge = "[data-testid=thread-retry]";
const more = "[data-testid=header-more]";
const moreDialog = "[data-testid=header-more-dialog]";

/** Checks that the stopped-turn notice and its controls fit inside the viewport with zero horizontal overflow. */
async function checkNoticeLayout(j: Awaited<ReturnType<typeof start>>, minButtonHeight: number) {
  return (await j.session.executeAsync(
    `
    const [minH, done] = arguments;
    document.fonts.ready.then(() => requestAnimationFrame(() => {
      const notice = document.querySelector("[data-testid=stopped-turn]");
      if (!notice) return done({ missing: true });
      const nr = notice.getBoundingClientRect();
      const icon = notice.querySelector("svg");
      const text = notice.querySelector(".omfp-stopped__text");
      const ir = icon ? icon.getBoundingClientRect() : null;
      const tr = text ? text.getBoundingClientRect() : null;
      const buttons = [...notice.querySelectorAll("button")].map((b) => {
        const r = b.getBoundingClientRect();
        return { text: (b.textContent ?? "").trim(), width: Math.round(r.width), height: Math.round(r.height), right: Math.round(r.right) };
      });
      const overflow = [...notice.querySelectorAll("button, p, li, span, [role=meter]")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.left < -1 || r.right > innerWidth + 1);
      }).map((el) => el.className || el.tagName);
      done({
        innerWidth,
        docOverflow: document.documentElement.scrollWidth > innerWidth + 1,
        noticeLeft: Math.round(nr.left),
        noticeRight: Math.round(nr.right),
        noticeOverflow: notice.scrollWidth > notice.clientWidth + 1,
        iconTop: ir ? Math.round(ir.top) : null,
        textTop: tr ? Math.round(tr.top) : null,
        iconLeft: ir ? Math.round(ir.left) : null,
        textLeft: tr ? Math.round(tr.left) : null,
        buttons,
        smallButtons: buttons.filter((b) => b.height < minH),
        overflow,
      });
    }));
  `,
    [minButtonHeight],
  )) as Record<string, unknown>;
}

// spec: UI-2151, UI-2152, UI-2153, UI-2154
test(
  "a native thread stopped by a usage limit shows its reason, account limits, badge and retry controls on desktop and phone",
  async () => {
    const j = await start("stopped-native", { folders: ["atlas"], model: { native: "atlas" } });
    const workspaceId = await j.workspaceId("atlas");
    const { profiles } = await j.call<HarnessCatalog>("harnesses.list", { workspaceId });
    const claude = profiles.find((profile) => profile.identity.kind === "claude");
    if (!claude) throw new Error("Missing scripted Claude profile");

    const thread = await j.call<ThreadSummary>("harnesses.create", {
      workspaceId,
      offer: claude.offer,
      access: claude.identity.access,
      prompt: "used up",
    });
    await j.click(`[data-thread-id="${thread.id}"][data-testid=thread-row]`);

    // Provider error text, stopped-turn notice, account limits inside it, and list badge.
    await j.element(message, "You've hit your 5-hour limit");
    await j.element(stopped, "Usage limit reached.");
    await j.element(`${stopped} ${limits}`, "5-hour");
    await j.element(`${stopped} ${limits}`, "100% used");
    await j.element(`${stopped} ${limits}`, "Weekly");
    await j.element(`${stopped} ${limits}`, "42% used");
    await j.element(`${stopped} [data-testid=account-limits-as-of]`);
    await j.element(`[data-thread-id="${thread.id}"] ${listBadge}`, "limit");
    await j.element(`${retryOffer}[data-offer="cancel"]`, "Cancel retry");

    const desktopLayout = await checkNoticeLayout(j, 24);
    expect(desktopLayout.docOverflow).toBe(false);
    expect(desktopLayout.noticeOverflow).toBe(false);
    expect(desktopLayout.overflow).toEqual([]);
    await j.screenshot("desktop-notice");

    // Header overflow menu also displays the account limits.
    await j.click(more);
    await j.element(`${moreDialog} ${limits}`, "5-hour");
    await j.element(`${moreDialog} ${limits}`, "Weekly");
    await j.screenshot("desktop-header");
    await j.keys(Keys.escape);
    await j.gone(moreDialog);

    // Phone layout (390 px): verify touch sizing, wrapping, Cancel retry -> Retry at reset -> Retry now.
    const screen = await phone(j, 390, { mobile: true });
    try {
      await j.element(stopped, "Usage limit reached.");
      const phoneLayout = await checkNoticeLayout(j, 36);
      expect(phoneLayout.docOverflow).toBe(false);
      expect(phoneLayout.noticeOverflow).toBe(false);
      expect(phoneLayout.overflow).toEqual([]);
      expect(phoneLayout.smallButtons).toEqual([]);
      await j.screenshot("phone-notice");

      await screen.tap(retryOffer);
      await j.element(`${retryOffer}[data-offer="at-reset"]`, "Retry at reset");
      await j.screenshot("phone-cancelled");

      await screen.tap(retryOffer);
      await j.element(`${retryOffer}[data-offer="cancel"]`, "Cancel retry");

      await screen.tap(retryNow);
      await j.gone(stopped);
      await j.element(message, "started");
      await j.gone(`[data-thread-id="${thread.id}"] ${listBadge}`);
    } finally {
      screen.close();
    }
  },
  JOURNEY_MS,
);

// spec: UI-2151, UI-2152, UI-2154, UI-2156
test(
  "a Pi thread stopped by a usage limit shows the countdown and continues on Retry now",
  async () => {
    const j = await start("stopped-pi", { folders: ["atlas"] });
    await j.openThread("atlas", "used up");
    await j.element(stopped, "Usage limit reached.");
    await j.element("[data-testid=stopped-wait]", "in 1 h");
    await j.element(listBadge, "limit");
    // Pi does not publish account limit windows, so no AccountLimits block renders.
    expect(await j.texts(`${stopped} ${limits}`)).toEqual([]);
    await j.screenshot("pi-notice");

    await j.click(retryNow);
    await j.gone(stopped);
    await j.element(message, "you said [omfp] Your provider stopped your previous turn");
    await j.gone(listBadge);
  },
  JOURNEY_MS,
);
