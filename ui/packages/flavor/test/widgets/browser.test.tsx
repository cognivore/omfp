/**
 * L4: built-in `omfp:browser` widget, pluggable `BrowserAugmenter` dispatch, and `buf` Command-K window module
 * (`@omfp/flavor`, UI-2087, UI-2088, UI-2089, UI-2191, UI-2192).
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { act, cleanup, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { buildChoices, filterChoices, parsePaletteQuery } from "../../../app/src/frame/palette-model.ts";
import {
  FRAME_LAYOUT,
  normalizePalettePrefix,
  registerBrowserAugmenter,
  WidgetScope,
} from "../../../app/src/sdk/index.ts";
import { strings } from "../../../app/src/strings/index.ts";
import { renderWithHost, testHost } from "../../../app/test/support/host.tsx";
import { BrowserStore } from "../../src/browser/store.ts";
import initFlavorBrowser from "../../src/browser/window/index.ts";
import { BrowserWidget } from "../../src/widgets/browser/index.ts";
import { BROWSER_RUNTIME_SCRIPT } from "../../src/widgets/browser/runtime-script.ts";
import { widgetEntry } from "../../src/widgets.ts";

const originalError = console.error.bind(console);
const quiet = spyOn(console, "error");
beforeAll(() => {
  quiet.mockImplementation((...args: unknown[]) => {
    if (!String(args[0]).includes("Iframe page loading is disabled")) {
      originalError(...args);
    }
  });
});
afterAll(() => quiet.mockRestore());

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(globalThis, "__omfpWebViews");
});

function wireStore(store: BrowserStore) {
  const base = testHost();
  base.client.answers.set("user.call", (raw) => {
    const { method, params } = raw as { method: string; params?: Record<string, unknown> };
    switch (method) {
      case "omfp.browser.buffers.list":
        return store.listBuffers();
      case "omfp.browser.buffers.open":
        return store.openBuffer(params ?? {});
      case "omfp.browser.buffers.update":
        return store.updateBuffer(params as { id: string; url?: string; title?: string; searchText?: string });
      case "omfp.browser.buffers.activate":
        return store.activateBuffer(String(params?.id ?? ""));
      case "omfp.browser.buffers.close":
        return store.closeBuffer(String(params?.id ?? ""));
      case "omfp.browser.bookmarks.list":
        return { bookmarks: store.listBookmarks() };
      case "omfp.browser.bookmarks.toggle":
        return store.toggleBookmark(
          String(params?.url ?? ""),
          typeof params?.title === "string" ? params.title : undefined,
        );
      case "omfp.browser.cache.stats":
        return store.cacheStats();
      case "omfp.browser.cache.clear":
        return store.clearCache(typeof params?.namespace === "string" ? params.namespace : undefined);
      default:
        throw new Error(`unexpected user.call ${method}`);
    }
  });
  return base;
}

describe("omfp:browser", () => {
  // spec: UI-2087, UI-2191
  test("the phone menu closes the current tab and replaces the last tab with home", async () => {
    const home = "https://home.example/";
    const store = new BrowserStore(":memory:", home);
    try {
      const first = store.listBuffers().activeId;
      store.openBuffer({ url: "https://second.example/", activate: true });
      const base = wireStore(store);
      base.host.window.set(FRAME_LAYOUT, "mobile");
      renderWithHost(
        <WidgetScope value={{ instance: "browser", reference: "omfp:browser", workspaceId: "w1" }}>
          <BrowserWidget />
        </WidgetScope>,
        base,
      );
      const user = userEvent.setup();
      const closeCurrent = async () => {
        await user.click(screen.getByLabelText("Browser menu"));
        await user.click(screen.getByRole("button", { name: "Close tab" }));
        await waitFor(() => expect(screen.queryByText("Close tab")).toBeNull());
      };
      await waitFor(() => expect(screen.getByTestId("browser-url-pill").title).toBe("https://second.example/"));
      expect(screen.queryAllByRole("tab")).toHaveLength(0);
      await closeCurrent();
      expect(store.listBuffers().activeId).toBe(first);
      expect(screen.getByTestId("browser-url-pill").title).toBe(home);
      await closeCurrent();
      const after = store.listBuffers();
      expect(after.activeId).not.toBe(first);
      expect(after.buffers.map((buffer) => buffer.url)).toEqual([home]);
    } finally {
      store.close();
    }
  });

  // spec: UI-2087, UI-2088, UI-2191
  test("mounts persistent multi-buffer native WebViews, opens new windows as buffers, and routes augmenter RPCs", async () => {
    expect((await import(widgetEntry("browser"))).default).toBe(BrowserWidget);
    expect(strings.shell.frame.widgetTitles["omfp:browser"]).toBe("Browser");
    // Guest runtime script parses cleanly as JS.
    expect(() => new Function(BROWSER_RUNTIME_SCRIPT)).not.toThrow();

    const posted: Array<{ id: string; payload: unknown }> = [];
    Reflect.set(globalThis, "__omfpWebViews", {
      command: () => {},
      close: () => {},
      post: (id: string, json: string) => {
        posted.push({ id, payload: JSON.parse(json) as unknown });
      },
    });

    const store = new BrowserStore(":memory:", "https://github.com/aciceri/omfp");
    store.listBuffers();
    const b2 = store.openBuffer({ url: "https://developer.mozilla.org/", title: "MDN Docs", activate: false });
    try {
      const base = wireStore(store);
      const rpcCalls: Array<{ action: string; payload: unknown; url: string }> = [];
      registerBrowserAugmenter(base.host, {
        id: "demo-aug",
        title: "Demo Augmenter",
        script: "window.__demoAug = true;",
        onRpc: (action, payload, ctx) => {
          rpcCalls.push({ action, payload, url: ctx.url });
          return { ok: true, echoed: payload };
        },
      });

      const openedPalette: (readonly string[])[] = [];
      base.host.commands.register({
        id: "palette.open",
        title: "Command palette",
        run: (args) => {
          openedPalette.push(args);
        },
      });

      renderWithHost(
        <WidgetScope value={{ instance: "browser", reference: "omfp:browser", workspaceId: "w1" }}>
          <BrowserWidget />
        </WidgetScope>,
        base,
      );

      await waitFor(() => expect(screen.getAllByTestId("web-view-native").length).toBe(1));

      const slots = screen.getAllByTestId("web-view-native");
      const firstSlot = slots[0];
      expect(firstSlot?.dataset.instanceKey).toMatch(/^omfp:browser:b_/);
      const setup = JSON.parse(firstSlot?.dataset.setup ?? "{}") as { scripts?: string[]; windows?: boolean };
      expect(setup.windows).toBe(true);
      expect(setup.scripts?.some((s) => s.includes("window.__demoAug = true;"))).toBe(true);

      // Clicking the buffer count button drops directly into Command-K `buf ` search.
      const user = userEvent.setup();
      await user.click(screen.getByTestId("browser-buffers-btn"));
      expect(openedPalette).toEqual([["buf "]]);

      // A saved tab stays searchable but makes no request until selected. The previous view stays alive.
      await user.click(screen.getByRole("tab", { name: /MDN Docs/ }));
      await waitFor(() => expect(screen.getAllByTestId("web-view-native").length).toBe(2));
      const active = screen.getAllByTestId("web-view-native").find((view) => !view.closest("[hidden]"));
      expect(active?.dataset.instanceKey).toBe(`omfp:browser:${b2.buffer.id}`);
      expect(firstSlot?.isConnected).toBe(true);

      // Opening a new window from inside the guest creates buffer #3 under the same session.
      act(() => {
        firstSlot?.dispatchEvent(
          new CustomEvent("omfp-web-view-open", {
            detail: { url: "https://example.org/new-tab", userGesture: true },
          }),
        );
      });
      await waitFor(() => {
        expect(screen.getAllByTestId("web-view-native").length).toBe(3);
      });
      expect(store.listBuffers().buffers.some((b) => b.url === "https://example.org/new-tab")).toBe(true);

      // Guest RPC message dispatches to the registered BrowserAugmenter and posts `omfp:rpcResult` back.
      act(() => {
        firstSlot?.dispatchEvent(
          new CustomEvent("omfp-web-view-message", {
            detail: {
              data: { kind: "omfp:rpc", id: 7, augmenterId: "demo-aug", action: "ping", payload: { n: 42 } },
            },
          }),
        );
      });
      await waitFor(() => {
        expect(posted.length).toBe(1);
      });
      expect(rpcCalls[0]?.action).toBe("ping");
      expect(posted[0]?.payload).toEqual({ kind: "omfp:rpcResult", id: 7, result: { ok: true, echoed: { n: 42 } } });
      expect(b2.buffer.num).toBe(2);
    } finally {
      store.close();
    }
  });

  // spec: UI-2192, UI-2087, UI-2088
  test("a sign-in redirect never becomes a second native load or replaces the article in search", async () => {
    Reflect.set(globalThis, "__omfpWebViews", {});
    const article = "https://wiki.example/p/report?view=full#section";
    const store = new BrowserStore(":memory:", article);
    const initial = store.listBuffers();
    const base = wireStore(store);
    const updates = spyOn(store, "updateBuffer");
    const visits: string[] = [];
    registerBrowserAugmenter(base.host, {
      id: "reader",
      title: "Reader",
      script: "void 0",
      onEvent: (_kind, _data, ctx) => {
        visits.push(ctx.url);
      },
    });
    try {
      renderWithHost(
        <WidgetScope value={{ instance: "browser", reference: "omfp:browser", workspaceId: "w1" }}>
          <BrowserWidget />
        </WidgetScope>,
        base,
      );
      const view = await screen.findByTestId("web-view-native");
      const navigate = (url: string) =>
        view.dispatchEvent(new CustomEvent("omfp-web-view-navigate", { detail: { url, canGoBack: true } }));
      const message = (data: unknown) =>
        view.dispatchEvent(new CustomEvent("omfp-web-view-message", { detail: { data } }));
      const read = { kind: "omfp:event", augmenterId: "reader", eventKind: "read" };
      for (const url of [
        "https://wiki.example/.aaa/login?return_to=%2Fp%2Freport",
        "https://id.example/authorize?client=wiki&state=test&challenge=example",
        "https://id.example/?client=wiki&challenge=example&state=test",
        "https://wiki.example/.aaa/callback?code=once&state=test",
      ]) {
        await act(async () => {
          navigate(url);
          message({ kind: "omfp:pageText", url, title: "Sign in", text: "Transient" });
          view.dispatchEvent(new Event("omfp-web-view-load"));
          message(read);
        });
        expect(view.dataset.url).toBe(article);
        expect(screen.getByTestId("browser-url-pill").textContent).toContain(new URL(url).host);
        expect(store.listBuffers()).toEqual(initial);
      }
      expect(updates).not.toHaveBeenCalled();
      expect(visits).not.toContain(article);

      // A completed redirect still publishes its actual destination. A late message cannot navigate it back.
      const final = "https://wiki.example/p/report?view=full#results";
      await act(async () => {
        navigate(final);
        message({ kind: "omfp:pageText", url: final, title: "Results", text: "Article body" });
        view.dispatchEvent(new Event("omfp-web-view-load"));
        message(read);
      });
      await act(async () => {
        message({ kind: "omfp:pageText", url: article, title: "Old", text: "Late text" });
      });
      expect(visits.at(-1)).toBe(final);
      expect(store.listBuffers().buffers[0]).toMatchObject({
        url: final,
        title: "Results",
        searchText: "Article body",
      });
    } finally {
      updates.mockRestore();
      store.close();
    }
  });

  // spec: UI-2191, UI-2087
  test("selecting a ninth page evicts the least recently used page without reloading it on close", async () => {
    Reflect.set(globalThis, "__omfpWebViews", {});
    const store = new BrowserStore(":memory:", "https://wiki.example/");
    try {
      const ids = Array.from(
        { length: 10 },
        (_, i) => store.openBuffer({ url: `https://wiki.example/p/${i}` }).buffer.id,
      );
      renderWithHost(
        <WidgetScope value={{ instance: "browser", reference: "omfp:browser", workspaceId: "w1" }}>
          <BrowserWidget />
        </WidgetScope>,
        wireStore(store),
      );
      await screen.findByTestId("web-view-native");
      const sync = (detail: ReturnType<BrowserStore["listBuffers"]>) => {
        act(() => {
          window.dispatchEvent(new CustomEvent("omfp:browser-buffers-sync", { detail }));
        });
      };
      const urls = () => screen.getAllByTestId("web-view-native").map((view) => view.dataset.url);
      for (const id of ids.slice(0, 8)) sync(store.activateBuffer(id));
      expect(urls()).toHaveLength(8);
      expect(urls()).not.toContain("https://wiki.example/p/9");
      sync(store.closeBuffer(ids[1] ?? ""));
      expect(urls()).toHaveLength(7);
      expect(urls()).not.toContain("https://wiki.example/p/9");
      expect(urls()).not.toContain("https://wiki.example/p/8");
    } finally {
      store.close();
    }
  });

  // spec: UI-2192, UI-2087
  test("a frame load with no native navigation report cannot undo an explicit address", async () => {
    const store = new BrowserStore(":memory:", "https://wiki.example/p/one");
    try {
      renderWithHost(
        <WidgetScope value={{ instance: "browser", reference: "omfp:browser", workspaceId: "w1" }}>
          <BrowserWidget />
        </WidgetScope>,
        wireStore(store),
      );
      const view = await screen.findByTestId("web-frame-frame");
      const user = userEvent.setup();
      await user.click(screen.getByTestId("browser-url-pill"));
      const input = screen.getByLabelText("URL or search");
      await user.clear(input);
      await user.type(input, "wiki.example/p/two{Enter}");
      await waitFor(() => expect(view.getAttribute("src")).toBe("https://wiki.example/p/two"));
      await act(async () => {
        view.dispatchEvent(new Event("load"));
      });
      expect(store.listBuffers().buffers[0]?.url).toBe("https://wiki.example/p/two");
    } finally {
      store.close();
    }
  });

  // spec: UI-2089
  test("browser window module self-registers full-text searchable Buffers under `buf` and in global search", async () => {
    const store = new BrowserStore(":memory:", "https://github.com/aciceri/omfp/pull/515");
    const firstId = store.listBuffers().buffers[0]?.id ?? "";
    store.updateBuffer({
      id: firstId,
      title: "OMFP Pull Request #515",
      searchText: "Compact mobile chrome and self-registering palette providers for Vimperator buffers",
    });
    const second = store.openBuffer({ url: "https://developer.mozilla.org/ResizeObserver", title: "ResizeObserver" });
    store.updateBuffer({
      id: second.buffer.id,
      searchText: "ResizeObserver reports changes to the dimensions of an Element content box",
    });
    try {
      const base = testHost(undefined, {
        importer: () => Promise.resolve({ default: initFlavorBrowser }),
      });
      base.client.answers.set("user.call", (raw) => {
        const { method, params } = raw as { method: string; params?: Record<string, unknown> };
        if (method === "omfp.browser.buffers.list") return store.listBuffers();
        if (method === "omfp.browser.buffers.activate") return store.activateBuffer(String(params?.id ?? ""));
        return store.listBuffers();
      });

      await base.host.init.load("user", "/flavor-browser-window");
      await waitFor(() => {
        const provider = base.host.paletteProviders.list().find((p) => p.id === "omfp-browser-buffers");
        expect(provider).toBeDefined();
        const items = typeof provider?.items === "function" ? provider.items() : (provider?.items ?? []);
        expect(items.length).toBe(3); // 2 open buffers + "New browser buffer"
      });

      const providers = base.host.paletteProviders.list();
      const prefixes = providers.flatMap((p) => {
        const prefix = normalizePalettePrefix(p.prefix);
        return prefix === undefined ? [] : [{ id: p.id, prefix }];
      });
      const choices = buildChoices({
        commands: [],
        scopes: [],
        bindings: [],
        threads: [],
        workspaces: new Map(),
        views: [],
        providers,
        recent: [],
        phone: false,
      });

      // `buf` prefix searches open buffers by full page text and returns a snippet.
      const bufHits = filterChoices(choices, parsePaletteQuery("buf Vimperator buffers", "all", prefixes), new Map());
      expect(bufHits.map((h) => h.id)).toEqual([firstId]);
      expect(bufHits[0]?.detail).toContain("Vimperator buffers");

      // Global `All` search also finds buffers by full page text.
      const globalHits = filterChoices(choices, parsePaletteQuery("Element content box", "all", prefixes), new Map());
      expect(globalHits.map((h) => h.id)).toEqual([second.buffer.id]);

      // Built-in Vimperator commands & Space B binding are registered.
      expect(base.host.commands.resolve("buffers")?.id).toBe("browser.buffers");
      expect(base.host.commands.resolve("bnew")?.id).toBe("browser.new-buffer");
      expect(base.host.commands.resolve("bd")?.id).toBe("browser.close-buffer");
      expect(base.host.init.getSnapshot().bindings.user).toContainEqual({
        mode: "normal",
        keys: "Space B",
        command: "browser.buffers",
      });
      await base.host.init.load("user", undefined);
    } finally {
      store.close();
    }
  });

  // spec: UI-2090
  test("external http(s) links open in OMFP's built-in browser by default, while explicit external handoff uses omfpOpenExternal", async () => {
    const store = new BrowserStore(":memory:", "https://github.com");
    store.listBuffers();
    const externalOpened: string[] = [];
    Reflect.set(globalThis, "omfpOpenExternal", (href: string) => externalOpened.push(href));
    try {
      const base = testHost(undefined, {
        importer: () => Promise.resolve({ default: initFlavorBrowser }),
      });
      base.client.answers.set("user.call", (raw) => {
        const { method, params } = raw as { method: string; params?: Record<string, unknown> };
        if (method === "omfp.browser.buffers.list") return store.listBuffers();
        if (method === "omfp.browser.buffers.open") return store.openBuffer(params ?? {});
        if (method === "omfp.browser.bookmarks.list") return { bookmarks: [] };
        if (method === "omfp.browser.cache.stats") return store.cacheStats();
        return store.listBuffers();
      });

      await base.host.init.load("user", "/flavor-browser-links");

      // Plain click on an external link opens a new buffer inside OMFP instead of external browser.
      const link = document.createElement("a");
      link.href = "https://github.com/cognivore/mcmonad";
      link.target = "_blank";
      link.textContent = "McMonad";
      document.body.appendChild(link);
      const clickEvent = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      link.dispatchEvent(clickEvent);
      expect(clickEvent.defaultPrevented).toBe(true);
      await waitFor(() => {
        expect(store.listBuffers().buffers.some((b) => b.url === "https://github.com/cognivore/mcmonad")).toBe(true);
      });
      expect(externalOpened).toEqual([]);

      // Explicit data-omfp-external link is NOT intercepted.
      const optOut = document.createElement("a");
      optOut.href = "https://example.org/auth";
      optOut.setAttribute("data-omfp-external", "");
      document.body.appendChild(optOut);
      const optOutClick = new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 });
      optOut.dispatchEvent(optOutClick);
      expect(optOutClick.defaultPrevented).toBe(false);

      // Explicit `browser.open-external` hands off to system browser / native app.
      expect(base.host.commands.run("open-external")).toBe(true);
      expect(externalOpened).toEqual(["https://github.com/cognivore/mcmonad"]);

      // Browser menu's "Open externally" button also invokes omfpOpenExternal explicitly.
      renderWithHost(
        <WidgetScope value={{ instance: "browser", reference: "omfp:browser", workspaceId: "w1" }}>
          <BrowserWidget />
        </WidgetScope>,
        base,
      );
      const user = userEvent.setup();
      await waitFor(() => expect(screen.getByRole("button", { name: "Browser menu" })).toBeDefined());
      await user.click(screen.getByRole("button", { name: "Browser menu" }));
      await user.click(screen.getByTestId("browser-open-external"));
      expect(externalOpened).toEqual(["https://github.com/cognivore/mcmonad", "https://github.com/cognivore/mcmonad"]);

      link.remove();
      optOut.remove();
      await base.host.init.load("user", undefined);
    } finally {
      Reflect.deleteProperty(globalThis, "omfpOpenExternal");
      store.close();
    }
  });
});
