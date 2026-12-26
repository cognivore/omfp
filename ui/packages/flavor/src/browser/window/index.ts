/**
 * Built-in browser window module (`@omfp/flavor`, UI-2087, UI-2089):
 * self-registers open browser buffers into the Command-K palette under `buf` and in global `All` search across every
 * view in the window, plus Vimperator buffer commands (`:buffers`, `:bnew`, `:bd`) and `Space B`.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import { chooseView, type InitApi, type PaletteProviderItem, REVEAL_WIDGET } from "omfp/sdk";

interface BufferItem {
  readonly id: string;
  readonly num: number;
  readonly url: string;
  readonly title: string;
  readonly searchText: string;
  readonly host: string;
  readonly lastAccessedAt: number;
}

interface BuffersSnapshot {
  readonly buffers: readonly BufferItem[];
  readonly activeId: string | null;
  readonly rev: number;
}

const SYNC_EVENT = "omfp:browser-buffers-sync";
const OPEN_OMNIBAR_EVENT = "omfp:browser-open-omnibar";

function openExternalUrl(url: string): void {
  const nativeOpen = (window as Window & { omfpOpenExternal?: (href: string) => void }).omfpOpenExternal;
  if (typeof nativeOpen === "function") {
    nativeOpen(url);
  } else {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

function externalHttpLinkFromClick(event: MouseEvent): string | undefined {
  if (event.defaultPrevented || event.button !== 0) return undefined;
  if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return undefined;
  const target = event.target;
  if (!(target instanceof Element)) return undefined;
  const anchor = target.closest("a[href]");
  if (!(anchor instanceof HTMLAnchorElement)) return undefined;
  if (anchor.hasAttribute("download") || anchor.closest("[data-omfp-external]") !== null) return undefined;
  const rawHref = anchor.getAttribute("href")?.trim() ?? "";
  if (!/^https?:\/\//i.test(rawHref)) return undefined;
  try {
    const parsed = new URL(rawHref, window.location.href);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.origin === window.location.origin) return undefined;
    return parsed.href;
  } catch {
    return undefined;
  }
}

function shortUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}${parsed.search}`.slice(0, 120);
  } catch {
    return raw.slice(0, 120);
  }
}

export default function initFlavorBrowser(omfp: InitApi) {
  let snapshot: BuffersSnapshot = { buffers: [], activeId: null, rev: 0 };
  const listeners = new Set<() => void>();
  let disposed = false;

  const notify = () => {
    for (const listener of [...listeners]) {
      listener();
    }
  };

  const applySnapshot = (next: BuffersSnapshot, broadcast = false) => {
    if (!next || !Array.isArray(next.buffers)) return;
    if (next.rev < snapshot.rev && snapshot.buffers.length > 0) return;
    snapshot = next;
    notify();
    if (broadcast) {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: next }));
    }
  };

  const refresh = () => {
    void omfp
      .callUser<BuffersSnapshot>("omfp.browser.buffers.list")
      .then((res) => {
        if (!disposed && res && Array.isArray(res.buffers)) {
          applySnapshot(res, false);
        }
      })
      .catch(() => {});
  };

  const revealBrowser = () => {
    chooseView(omfp.host, "browser");
    omfp.host.window.set(REVEAL_WIDGET, { reference: "omfp:browser", nonce: Date.now() });
  };

  const selectBuffer = async (id: string) => {
    try {
      const next = await omfp.callUser<BuffersSnapshot>("omfp.browser.buffers.activate", { id });
      applySnapshot(next, true);
    } catch {
      // Still reveal the browser view so the user reaches their tabs.
    }
    revealBrowser();
  };

  const openNewBuffer = async (url?: string) => {
    try {
      const next = await omfp.callUser<BuffersSnapshot>("omfp.browser.buffers.open", {
        ...(url ? { url } : {}),
        activate: true,
      });
      applySnapshot(next, true);
    } catch {
      // Non-fatal if daemon is reloading.
    }
    revealBrowser();
    if (!url) {
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent(OPEN_OMNIBAR_EVENT));
      }, 60);
    }
  };

  const onSync = (event: Event) => {
    const detail = (event as CustomEvent<BuffersSnapshot>).detail;
    if (detail && Array.isArray(detail.buffers)) {
      applySnapshot(detail, false);
    }
  };

  const onFocus = () => refresh();
  const onVisible = () => {
    if (document.visibilityState === "visible") refresh();
  };
  // UI-2090. Open ordinary external http(s) links tapped inside OMFP in the built-in browser by default.
  const onDocumentClick = (event: MouseEvent) => {
    const href = externalHttpLinkFromClick(event);
    if (href === undefined) return;
    event.preventDefault();
    void openNewBuffer(href);
  };

  window.addEventListener(SYNC_EVENT, onSync);
  window.addEventListener("focus", onFocus);
  document.addEventListener("visibilitychange", onVisible);
  document.addEventListener("click", onDocumentClick, true);
  refresh();

  omfp.paletteProvider({
    id: "omfp-browser-buffers",
    title: "Buffers",
    prefix: "buf",
    includeInGlobal: true,
    icon: "globe",
    emptyHint: "No browser buffer matches. Type a page title, URL, or words from an open tab.",
    items: () => {
      const sorted = [...snapshot.buffers].sort((a, b) => {
        if (a.id === snapshot.activeId) return -1;
        if (b.id === snapshot.activeId) return 1;
        return b.lastAccessedAt - a.lastAccessedAt;
      });
      const items: PaletteProviderItem[] = sorted.map((buf, idx) => {
        const isActive = buf.id === snapshot.activeId;
        const label = buf.title || buf.host || buf.url;
        return {
          id: buf.id,
          title: `#${buf.num} ${label}${isActive ? " · active" : ""}`,
          detail: shortUrl(buf.url),
          keywords: [buf.host, `#${buf.num}`, `b${buf.num}`, buf.url],
          searchText: buf.searchText,
          icon: "globe",
          rank: idx,
          run: () => selectBuffer(buf.id),
        };
      });
      items.push({
        id: "__new__",
        title: "New browser buffer",
        detail: "Open a new tab in the browsing session",
        keywords: ["new", "tab", "open", "buffer"],
        searchText: "",
        icon: "plus",
        rank: 999,
        run: () => openNewBuffer(),
      });
      return items;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  });

  omfp.command({
    id: "browser.buffers",
    aliases: ["buffers", "buf"],
    title: "Search browser buffers",
    description: "Open the command palette on browser buffer full-text search (buf)",
    optionalArgs: true,
    run: () => {
      if (!omfp.run("palette.open", ["buf "])) {
        revealBrowser();
      }
    },
  });

  omfp.command({
    id: "browser.new-buffer",
    aliases: ["bnew"],
    title: "New browser buffer",
    description: "Open a new tab in the embedded browser (:bnew [url])",
    freeArgs: true,
    optionalArgs: true,
    run: (args) => {
      const url = args.join(" ").trim() || undefined;
      void openNewBuffer(url);
    },
  });

  omfp.command({
    id: "browser.close-buffer",
    aliases: ["bd"],
    title: "Close active browser buffer",
    description: "Close the currently active embedded browser tab",
    run: async () => {
      const activeId = snapshot.activeId;
      if (!activeId) return;
      try {
        const next = await omfp.callUser<BuffersSnapshot>("omfp.browser.buffers.close", { id: activeId });
        applySnapshot(next, true);
      } catch {
        // Ignore.
      }
    },
  });

  omfp.command({
    id: "browser.open-external",
    aliases: ["open-external"],
    title: "Open current buffer in external browser or app",
    description: "Hand off the active embedded browser buffer (or a given URL) to the system browser / native app",
    freeArgs: true,
    optionalArgs: true,
    run: (args) => {
      const explicit = args.join(" ").trim();
      const target = explicit || snapshot.buffers.find((b) => b.id === snapshot.activeId)?.url;
      if (target && /^https?:\/\//i.test(target)) {
        openExternalUrl(target);
      }
    },
  });

  omfp.bind({ keys: "Space B", command: "browser.buffers" });

  return () => {
    disposed = true;
    window.removeEventListener(SYNC_EVENT, onSync);
    window.removeEventListener("focus", onFocus);
    document.removeEventListener("visibilitychange", onVisible);
    document.removeEventListener("click", onDocumentClick, true);
    listeners.clear();
  };
}
