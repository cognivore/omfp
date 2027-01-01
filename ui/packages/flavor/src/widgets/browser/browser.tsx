/**
 * `omfp:browser` widget (UI-2087, UI-2088, UI-2089, UI-2191, UI-2192): compact multi-buffer browser wrapping
 * `omfp/kit`'s `WebView`. Supports persistent tabs (`onOpenWindow` + `popup`), Command-K `buf` full-text search,
 * universal isolated Page Assist, and dynamically registered `BrowserAugmenter` plugins.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import {
  Badge,
  Button,
  Checkbox,
  Icon,
  IconButton,
  TextArea,
  TextField,
  WebView,
  type WebViewHandle,
  type WebViewProps,
} from "omfp/kit";
import {
  callUser,
  FRAME_LAYOUT,
  useBrowserAugmenters,
  useHost,
  useMethod,
  useReportError,
  useReportSuccess,
  useStored,
  useWindowState,
} from "omfp/sdk";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type BrowserLocation, browserLocation } from "./location.ts";
import { BROWSER_RUNTIME_SCRIPT } from "./runtime-script.ts";

const SYNC_EVENT = "omfp:browser-buffers-sync";
const OPEN_OMNIBAR_EVENT = "omfp:browser-open-omnibar";
const MAX_MOUNTED_VIEWS = 8;

interface BrowserBuffer {
  readonly id: string;
  readonly num: number;
  readonly url: string;
  readonly title: string;
  readonly searchText: string;
  readonly host: string;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly lastAccessedAt: number;
}

interface BuffersSnapshot {
  readonly buffers: readonly BrowserBuffer[];
  readonly activeId: string | null;
  readonly rev: number;
}

interface BrowserBookmark {
  readonly url: string;
  readonly title: string;
}

interface NavState {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly location: BrowserLocation | undefined;
}

// A native view reports provisional redirects too. Changing its url is a command to load, so publish only
// a completed destination. A navigation, page message and load can all arrive before React renders again.
function BrowserGuest({
  buffer,
  onNavigate,
  onPage,
  onMessage,
  ...props
}: Omit<WebViewProps, "url" | "onNavigate" | "onLoad" | "onMessage"> & {
  readonly buffer: BrowserBuffer;
  readonly onNavigate: (state: NavState) => void;
  readonly onPage: (url: string) => void;
  readonly onMessage: (data: unknown, url: string) => void;
}) {
  const reported = useRef<NavState | undefined>(undefined);
  return (
    <WebView
      {...props}
      url={buffer.url}
      onNavigate={(loc) => {
        reported.current = {
          canGoBack: loc.canGoBack === true,
          canGoForward: loc.canGoForward === true,
          location: browserLocation(loc.url),
        };
        onNavigate(reported.current);
      }}
      onLoad={() => {
        const page = reported.current?.location;
        if (page?.kind === "page" && page.url !== buffer.url) onPage(page.url);
      }}
      onMessage={(data) => {
        const page = reported.current === undefined ? browserLocation(buffer.url) : reported.current.location;
        if (page?.kind === "page") onMessage(data, page.url);
      }}
    />
  );
}

interface ProgressState {
  readonly active: boolean;
  readonly done: number;
  readonly total: number;
  readonly cached: number;
  readonly label: string;
}

interface CacheStats {
  readonly entries: number;
  readonly summaries: number;
  readonly buffers: number;
}

function formatPillLabel(buf: BrowserBuffer | undefined): { host: string; title: string } {
  if (!buf) return { host: "Browser", title: "" };
  const host = buf.host.replace(/^www\./, "");
  const cleanTitle = (buf.title || "").trim();
  if (!cleanTitle || cleanTitle.toLowerCase() === host.toLowerCase()) {
    return { host, title: "" };
  }
  return { host, title: cleanTitle };
}

/** Deterministic lightweight key for caching Page Assist results across workspaces without Node crypto. */
function pageAssistKey(url: string, text: string, question: string): string {
  const input = `${url}\0${text.slice(0, 8192)}\0${question.trim().toLowerCase()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 16777619);
    h2 = Math.imul(h2 ^ (c + i), 2246822519);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

export function BrowserWidget(): ReactNode {
  const host = useHost();
  const augmenters = useBrowserAugmenters();
  const pageAssist = useMethod("omfp.browser.pageAssist");
  const reportError = useReportError();
  const reportSuccess = useReportSuccess();

  const [layout] = useWindowState(FRAME_LAYOUT);
  const [disabledAugmenters, setDisabledAugmenters] = useStored<string[]>("disabledAugmenters", []);
  const [customEnabled, setCustomEnabled] = useStored<boolean>("customScriptEnabled", false);
  const [customScript, setCustomScript] = useStored<string>(
    "customScriptSource",
    "// Optional userscript running alongside window.__omfpRuntime.",
  );

  const [snapshot, setSnapshot] = useState<BuffersSnapshot & { readonly recent: readonly string[] }>({
    buffers: [],
    activeId: null,
    rev: 0,
    recent: [],
  });
  const [bookmarks, setBookmarks] = useState<readonly BrowserBookmark[]>([]);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [navByBuffer, setNavByBuffer] = useState<Record<string, NavState>>({});
  const [progressByBuffer, setProgressByBuffer] = useState<Record<string, ProgressState>>({});
  const [popupTokens, setPopupTokens] = useState<Record<string, string>>({});
  const [nativeActive, setNativeActive] = useState(false);

  const [panel, setPanel] = useState<"none" | "omnibar" | "assist" | "menu">("none");
  const [address, setAddress] = useState("");
  const [draftScript, setDraftScript] = useState(customScript);
  const [assistQuestion, setAssistQuestion] = useState("");
  const [assistAnswer, setAssistAnswer] = useState("");
  const [assistBusy, setAssistBusy] = useState(false);
  const [assistCached, setAssistCached] = useState(false);

  const viewRefs = useRef(new Map<string, WebViewHandle>());
  const revRef = useRef(0);

  const applySnapshot = useCallback((next: BuffersSnapshot, broadcast = false) => {
    if (!next || !Array.isArray(next.buffers)) return;
    if (next.rev < revRef.current && next.buffers.length > 0) return;
    revRef.current = next.rev;
    setSnapshot((previous) => {
      // Restore tab metadata immediately, but never start an unseen tab's sign-in in the background.
      const open = new Set(next.buffers.map((buffer) => buffer.id));
      const active = next.activeId && open.has(next.activeId) ? next.activeId : next.buffers[0]?.id;
      const kept = previous.recent.filter((id) => id !== active && open.has(id));
      return { ...next, recent: active ? [active, ...kept].slice(0, MAX_MOUNTED_VIEWS) : [] };
    });
    if (broadcast) {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT, { detail: next }));
    }
  }, []);

  useEffect(() => {
    setDraftScript(customScript);
  }, [customScript]);

  useEffect(() => {
    let alive = true;
    void callUser<BuffersSnapshot>(host, "omfp.browser.buffers.list")
      .then((res) => {
        if (alive && res) applySnapshot(res, true);
      })
      .catch(() => {});
    void callUser<{ bookmarks: BrowserBookmark[] }>(host, "omfp.browser.bookmarks.list")
      .then((res) => {
        if (alive && res?.bookmarks) setBookmarks(res.bookmarks);
      })
      .catch(() => {});
    void callUser<CacheStats>(host, "omfp.browser.cache.stats")
      .then((res) => {
        if (alive && res) setCacheStats(res);
      })
      .catch(() => {});

    const onSync = (event: Event) => {
      const detail = (event as CustomEvent<BuffersSnapshot>).detail;
      if (detail) applySnapshot(detail, false);
    };
    const onOmnibar = () => {
      setAddress("");
      setPanel("omnibar");
    };
    window.addEventListener(SYNC_EVENT, onSync);
    window.addEventListener(OPEN_OMNIBAR_EVENT, onOmnibar);
    return () => {
      alive = false;
      window.removeEventListener(SYNC_EVENT, onSync);
      window.removeEventListener(OPEN_OMNIBAR_EVENT, onOmnibar);
    };
  }, [host, applySnapshot]);

  const activeBuffer = useMemo(
    () => snapshot.buffers.find((b) => b.id === snapshot.activeId) ?? snapshot.buffers[0],
    [snapshot],
  );

  // Moving an iframe in the DOM reloads it. Use recency only for eviction, and keep slots in tab order.
  const mounted = useMemo(() => snapshot.buffers.filter((b) => snapshot.recent.includes(b.id)), [snapshot]);

  useEffect(() => {
    if (!activeBuffer) return;
    const handle = viewRefs.current.get(activeBuffer.id);
    if (handle) setNativeActive(handle.native === true);
  }, [activeBuffer]);

  const disabledSet = useMemo(() => new Set(disabledAugmenters), [disabledAugmenters]);

  const isAugmenterEnabled = useCallback(
    (id: string, defaultEnabled = true) => {
      if (disabledSet.has(id)) return false;
      if (disabledSet.has(`+${id}`)) return true;
      return defaultEnabled;
    },
    [disabledSet],
  );

  const toggleAugmenter = useCallback(
    (id: string, defaultEnabled: boolean, enabled: boolean) => {
      setDisabledAugmenters((prev) => {
        const cleaned = prev.filter((entry) => entry !== id && entry !== `+${id}`);
        if (enabled && !defaultEnabled) return [...cleaned, `+${id}`];
        if (!enabled) return [...cleaned, id];
        return cleaned;
      });
    },
    [setDisabledAugmenters],
  );

  const activeScripts = useMemo(() => {
    const list: string[] = [BROWSER_RUNTIME_SCRIPT];
    for (const augmenter of augmenters) {
      if (isAugmenterEnabled(augmenter.id, augmenter.defaultEnabled !== false) && augmenter.script.trim() !== "") {
        list.push(augmenter.script);
      }
    }
    if (customEnabled && customScript.trim() !== "") list.push(customScript.trim());
    return list;
  }, [augmenters, isAugmenterEnabled, customEnabled, customScript]);

  const activeNav = activeBuffer ? navByBuffer[activeBuffer.id] : undefined;
  const activeProgress = activeBuffer ? progressByBuffer[activeBuffer.id] : undefined;
  const isBookmarked = activeBuffer ? bookmarks.some((b) => b.url === activeBuffer.url) : false;

  const selectBuffer = useCallback(
    async (id: string) => {
      setPanel("none");
      try {
        const next = await callUser<BuffersSnapshot>(host, "omfp.browser.buffers.activate", { id });
        applySnapshot(next, true);
      } catch (error) {
        reportError(error);
      }
    },
    [host, applySnapshot, reportError],
  );

  const openNewBuffer = useCallback(
    async (url?: string, opts?: { popup?: string; activate?: boolean }) => {
      setPanel("none");
      try {
        const next = await callUser<BuffersSnapshot & { buffer: BrowserBuffer }>(host, "omfp.browser.buffers.open", {
          ...(url ? { url } : {}),
          activate: opts?.activate !== false,
        });
        const popup = opts?.popup;
        if (popup && next.buffer?.id) {
          setPopupTokens((prev) => ({ ...prev, [next.buffer.id]: popup }));
        }
        applySnapshot(next, true);
      } catch (error) {
        reportError(error);
      }
    },
    [host, applySnapshot, reportError],
  );

  const closeOneBuffer = useCallback(
    async (id: string) => {
      viewRefs.current.get(id)?.close();
      viewRefs.current.delete(id);
      setPopupTokens((prev) => {
        if (!(id in prev)) return prev;
        const copy = { ...prev };
        delete copy[id];
        return copy;
      });
      try {
        const next = await callUser<BuffersSnapshot>(host, "omfp.browser.buffers.close", { id });
        applySnapshot(next, true);
      } catch (error) {
        reportError(error);
      }
    },
    [host, applySnapshot, reportError],
  );

  const navigateActive = useCallback(
    async (raw: string) => {
      setPanel("none");
      if (!activeBuffer) {
        await openNewBuffer(raw);
        return;
      }
      try {
        const next = await callUser<BuffersSnapshot>(host, "omfp.browser.buffers.update", {
          id: activeBuffer.id,
          url: raw,
        });
        applySnapshot(next, true);
        setProgressByBuffer((prev) => ({
          ...prev,
          [activeBuffer.id]: { active: false, done: 0, total: 0, cached: 0, label: "" },
        }));
      } catch (error) {
        reportError(error);
      }
    },
    [host, activeBuffer, openNewBuffer, applySnapshot, reportError],
  );

  const openBufferSearch = useCallback(() => {
    setPanel("none");
    if (host.commands.run("palette.open", ["buf "])) return;
    setPanel((prev) => (prev === "menu" ? "none" : "menu"));
  }, [host]);

  const toggleCurrentBookmark = async () => {
    if (!activeBuffer) return;
    try {
      const res = await callUser<{ saved: boolean; bookmarks: BrowserBookmark[] }>(
        host,
        "omfp.browser.bookmarks.toggle",
        {
          url: activeBuffer.url,
          title: activeBuffer.title,
        },
      );
      setBookmarks(res.bookmarks);
      reportSuccess(res.saved ? "Bookmarked page" : "Removed bookmark");
    } catch (error) {
      reportError(error);
    }
  };

  const runPageAssist = async (question: string, force = false) => {
    if (!activeBuffer) return;
    setAssistBusy(true);
    try {
      let text = activeBuffer.searchText;
      if (!text) {
        viewRefs.current.get(activeBuffer.id)?.post({ kind: "omfp:captureText" });
        await new Promise((r) => setTimeout(r, 300));
        const fresh = await callUser<BuffersSnapshot>(host, "omfp.browser.buffers.list");
        applySnapshot(fresh, false);
        text = fresh.buffers.find((b) => b.id === activeBuffer.id)?.searchText ?? "";
      }
      const key = pageAssistKey(activeBuffer.url, text, question);
      if (!force) {
        const hit = await callUser<{ found: boolean; value: unknown }>(host, "omfp.browser.cache.get", {
          namespace: "page-assist",
          key,
        }).catch(() => ({ found: false, value: null }));
        if (hit.found && typeof hit.value === "string") {
          setAssistAnswer(hit.value);
          setAssistCached(true);
          return;
        }
      }
      const res = (await pageAssist({
        url: activeBuffer.url,
        title: activeBuffer.title,
        text,
        question,
      })) as { answer: string };
      setAssistAnswer(res.answer);
      setAssistCached(false);
      void callUser<{ stats: CacheStats }>(host, "omfp.browser.cache.set", {
        namespace: "page-assist",
        key,
        value: res.answer,
      })
        .then((saved) => {
          if (saved?.stats) setCacheStats(saved.stats);
        })
        .catch(() => {});
    } catch (error) {
      reportError(error);
    } finally {
      setAssistBusy(false);
    }
  };

  const handleGuestMessage = useCallback(
    async (buffer: BrowserBuffer, data: unknown, url: string) => {
      if (!data || typeof data !== "object") return;
      const bufferId = buffer.id;
      const msg = data as Record<string, unknown>;

      if (msg.kind === "omfp:pageText") {
        const title = typeof msg.title === "string" ? msg.title : undefined;
        const text = typeof msg.text === "string" ? msg.text : undefined;
        if (msg.url !== url) return;
        try {
          const next = await callUser<BuffersSnapshot>(host, "omfp.browser.buffers.update", {
            id: bufferId,
            url,
            ...(title ? { title } : {}),
            ...(text !== undefined ? { searchText: text } : {}),
          });
          applySnapshot(next, true);
        } catch {
          // Non-fatal background sync.
        }
        return;
      }

      if (msg.kind === "omfp:progress") {
        setProgressByBuffer((prev) => ({
          ...prev,
          [bufferId]: {
            active: msg.active === true,
            done: typeof msg.done === "number" ? msg.done : 0,
            total: typeof msg.total === "number" ? msg.total : 0,
            cached: typeof msg.cached === "number" ? msg.cached : 0,
            label: typeof msg.label === "string" ? msg.label : "",
          },
        }));
        return;
      }

      const ctx = { bufferId, url, title: buffer.title, host };

      if (msg.kind === "omfp:event" && typeof msg.augmenterId === "string" && typeof msg.eventKind === "string") {
        const augmenter = host.browserAugmenters.get(msg.augmenterId);
        if (augmenter?.onEvent) {
          try {
            await augmenter.onEvent(msg.eventKind, msg.data, ctx);
          } catch (error) {
            reportError(error);
          }
        }
        return;
      }

      if (msg.kind === "omfp:rpc" && typeof msg.id === "number") {
        const handle = viewRefs.current.get(bufferId);
        const augmenterId = typeof msg.augmenterId === "string" ? msg.augmenterId : "";
        const action = typeof msg.action === "string" ? msg.action : "";
        const augmenter = host.browserAugmenters.get(augmenterId);
        if (!augmenter?.onRpc) {
          handle?.post({
            kind: "omfp:rpcResult",
            id: msg.id,
            error: `No browser augmenter RPC handler for ${augmenterId}`,
          });
          return;
        }
        try {
          const result = await augmenter.onRpc(action, msg.payload, ctx);
          handle?.post({ kind: "omfp:rpcResult", id: msg.id, result });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          handle?.post({ kind: "omfp:rpcResult", id: msg.id, error: message });
        }
      }
    },
    [host, applySnapshot, reportError],
  );

  const omnibarQuery = address.trim().toLowerCase();
  const omnibarBuffers = useMemo(() => {
    if (!omnibarQuery) return snapshot.buffers.slice(0, 6);
    return snapshot.buffers
      .filter(
        (b) =>
          b.title.toLowerCase().includes(omnibarQuery) ||
          b.url.toLowerCase().includes(omnibarQuery) ||
          b.searchText.toLowerCase().includes(omnibarQuery),
      )
      .slice(0, 6);
  }, [snapshot.buffers, omnibarQuery]);

  const omnibarBookmarks = useMemo(() => {
    if (!omnibarQuery) return bookmarks.slice(0, 6);
    return bookmarks
      .filter((b) => b.title.toLowerCase().includes(omnibarQuery) || b.url.toLowerCase().includes(omnibarQuery))
      .slice(0, 6);
  }, [bookmarks, omnibarQuery]);

  const compact = layout === "mobile" || layout === "narrow";
  const location = activeNav?.location;
  const pill =
    location && location.kind !== "page" ? { host: location.host, title: "Sign in" } : formatPillLabel(activeBuffer);
  const progressPct =
    activeProgress && activeProgress.total > 0
      ? Math.min(100, Math.round((activeProgress.done / activeProgress.total) * 100))
      : 0;
  const showHairlineProgress = activeProgress?.active === true && activeProgress.total > 0;

  return (
    <div className="omfp-browser" data-testid="omfp-browser">
      {!compact && snapshot.buffers.length > 0 && (
        <div className="omfp-browser__tabs" role="tablist" aria-label="Browser buffers">
          {snapshot.buffers.map((buf) => {
            const isCurrent = buf.id === activeBuffer?.id;
            return (
              <div key={buf.id} className="omfp-browser__tab" data-active={isCurrent || undefined}>
                <button
                  type="button"
                  role="tab"
                  aria-selected={isCurrent}
                  className="omfp-browser__tab-btn"
                  title={`${buf.title || buf.host} — ${buf.url}`}
                  onClick={() => void selectBuffer(buf.id)}
                >
                  {buf.num}·{buf.title || buf.host}
                </button>
                {snapshot.buffers.length > 1 && (
                  <button
                    type="button"
                    className="omfp-browser__tab-close"
                    aria-label={`Close buffer ${buf.num}`}
                    onClick={() => void closeOneBuffer(buf.id)}
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
          <IconButton label="New buffer" icon={<Icon name="plus" />} onPress={() => void openNewBuffer()} />
        </div>
      )}

      <div className="omfp-browser__bar">
        {panel === "omnibar" ? (
          <>
            <div className="omfp-browser__field">
              <TextField
                label="URL or search"
                hideLabel
                placeholder="URL, search, or filter buffers…"
                value={address}
                onChange={setAddress}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && address.trim()) {
                    void navigateActive(address);
                  } else if (e.key === "Escape") {
                    setPanel("none");
                  }
                }}
              />
            </div>
            <Button size="sm" variant="primary" onPress={() => address.trim() && void navigateActive(address)}>
              Go
            </Button>
            <IconButton label="Cancel" icon={<Icon name="x" />} onPress={() => setPanel("none")} />
          </>
        ) : (
          <>
            <Button
              size="sm"
              variant="quiet"
              isDisabled={!activeNav?.canGoBack}
              onPress={() => activeBuffer && viewRefs.current.get(activeBuffer.id)?.back()}
              aria-label="Back"
            >
              ←
            </Button>
            {(!compact || activeNav?.canGoForward) && (
              <Button
                size="sm"
                variant="quiet"
                isDisabled={!activeNav?.canGoForward}
                onPress={() => activeBuffer && viewRefs.current.get(activeBuffer.id)?.forward()}
                aria-label="Forward"
              >
                →
              </Button>
            )}

            <button
              type="button"
              className="omfp-browser__pill"
              data-testid="browser-url-pill"
              onClick={() => {
                setAddress(activeBuffer?.url ?? "");
                setPanel("omnibar");
              }}
              title={location?.url ?? activeBuffer?.url}
            >
              <span className="omfp-browser__dot" data-native={nativeActive || undefined} />
              <span className="omfp-browser__host">{pill.host}</span>
              {pill.title && <span className="omfp-browser__title">· {pill.title}</span>}
              {showHairlineProgress && activeProgress?.label && (
                <span className="omfp-browser__status">{activeProgress.label}</span>
              )}
            </button>

            <Button
              size="sm"
              variant="quiet"
              data-testid="browser-buffers-btn"
              onPress={openBufferSearch}
              aria-label={`Search ${snapshot.buffers.length} open browser buffers (buf)`}
            >
              {activeBuffer ? `#${activeBuffer.num}/${snapshot.buffers.length}` : String(snapshot.buffers.length)}
            </Button>

            <Button
              size="sm"
              variant={panel === "assist" ? "secondary" : "quiet"}
              onPress={() => setPanel((prev) => (prev === "assist" ? "none" : "assist"))}
              aria-label="Page Assist"
            >
              ✨
            </Button>

            <IconButton
              label="Browser menu"
              icon={<Icon name="ellipsis" />}
              onPress={() => setPanel((prev) => (prev === "menu" ? "none" : "menu"))}
            />
          </>
        )}

        {showHairlineProgress && (
          <div className="omfp-browser__progress" aria-hidden="true">
            <div className="omfp-browser__progress-fill" style={{ width: `${progressPct}%` }} />
          </div>
        )}
      </div>

      {panel === "omnibar" && (
        <div className="omfp-browser__panel">
          {omnibarBuffers.length > 0 && (
            <div className="omfp-browser__section">
              <span className="omfp-browser__heading">Open buffers</span>
              {omnibarBuffers.map((b) => (
                <Button key={b.id} size="sm" variant="quiet" onPress={() => void selectBuffer(b.id)}>
                  #{b.num} {b.title || b.host}
                </Button>
              ))}
            </div>
          )}
          {omnibarBookmarks.length > 0 && (
            <div className="omfp-browser__section">
              <span className="omfp-browser__heading">Bookmarks</span>
              <div className="omfp-browser__row">
                {omnibarBookmarks.map((b) => (
                  <Button key={b.url} size="sm" variant="quiet" onPress={() => void navigateActive(b.url)}>
                    ★ {b.title}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {panel === "assist" && (
        <div className="omfp-browser__panel">
          <div className="omfp-browser__row">
            <div className="omfp-browser__field">
              <TextField
                label="Ask about this page"
                hideLabel
                placeholder="Ask a question about this page, or tap Summarize…"
                value={assistQuestion}
                onChange={setAssistQuestion}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !assistBusy) {
                    void runPageAssist(assistQuestion);
                  }
                }}
              />
            </div>
            <Button
              size="sm"
              variant="primary"
              isDisabled={assistBusy}
              onPress={() => void runPageAssist(assistQuestion)}
            >
              {assistBusy ? "…" : assistQuestion.trim() ? "Ask" : "Summarize"}
            </Button>
          </div>
          {assistAnswer && (
            <div className="omfp-browser__answer">
              {assistCached && <Badge tone="success">Cached</Badge>} {assistAnswer}
            </div>
          )}
        </div>
      )}

      {panel === "menu" && (
        <div className="omfp-browser__panel">
          <div className="omfp-browser__row">
            <Button size="sm" variant="primary" onPress={() => void openNewBuffer()}>
              + New buffer
            </Button>
            {compact && activeBuffer && (
              <Button
                icon={<Icon name="x" />}
                onPress={() => {
                  setPanel("none");
                  void closeOneBuffer(activeBuffer.id);
                }}
              >
                Close tab
              </Button>
            )}
            <Button size="sm" variant="secondary" onPress={openBufferSearch}>
              ⌘K buf
            </Button>
            <Button
              size="sm"
              variant="quiet"
              onPress={() => activeBuffer && viewRefs.current.get(activeBuffer.id)?.reload()}
            >
              ↻ Reload
            </Button>
            <Button size="sm" variant="quiet" onPress={() => void toggleCurrentBookmark()}>
              {isBookmarked ? "★ Saved" : "☆ Bookmark"}
            </Button>
            <Button
              size="sm"
              variant="quiet"
              data-testid="browser-open-external"
              onPress={() => {
                if (!activeBuffer?.url || !/^https?:\/\//i.test(activeBuffer.url)) return;
                setPanel("none");
                const nativeOpen = (window as Window & { omfpOpenExternal?: (href: string) => void }).omfpOpenExternal;
                if (typeof nativeOpen === "function") nativeOpen(activeBuffer.url);
                else window.open(activeBuffer.url, "_blank", "noopener,noreferrer");
              }}
            >
              Open externally ↗
            </Button>
            <Button
              size="sm"
              variant="quiet"
              onPress={() => activeBuffer && viewRefs.current.get(activeBuffer.id)?.post({ kind: "omfp:forceRefresh" })}
            >
              Re-enrich
            </Button>
          </div>

          <div className="omfp-browser__section">
            <span className="omfp-browser__heading">Buffers ({snapshot.buffers.length})</span>
            {snapshot.buffers.map((b) => {
              const isCurrent = b.id === activeBuffer?.id;
              return (
                <div key={b.id} className="omfp-browser__buf-row" data-active={isCurrent || undefined}>
                  <button type="button" className="omfp-browser__buf-select" onClick={() => void selectBuffer(b.id)}>
                    #{b.num} {b.title || b.host}
                  </button>
                  <span className="omfp-browser__buf-host">{b.host.replace(/^www\./, "")}</span>
                  {(compact || snapshot.buffers.length > 1) && (
                    <IconButton
                      label={`Close buffer ${b.num}`}
                      size={compact ? "md" : "sm"}
                      icon={<Icon name="x" />}
                      onPress={() => void closeOneBuffer(b.id)}
                    />
                  )}
                </div>
              );
            })}
          </div>

          <div className="omfp-browser__row">
            {augmenters.map((augmenter) => (
              <Checkbox
                key={augmenter.id}
                isSelected={isAugmenterEnabled(augmenter.id, augmenter.defaultEnabled !== false)}
                onChange={(checked) => toggleAugmenter(augmenter.id, augmenter.defaultEnabled !== false, checked)}
              >
                {augmenter.title}
              </Checkbox>
            ))}
            <Checkbox isSelected={customEnabled} onChange={setCustomEnabled}>
              Custom script
            </Checkbox>
            {cacheStats && (
              <Badge>
                {cacheStats.entries} cached · {cacheStats.summaries} LLM
              </Badge>
            )}
            <Button
              size="sm"
              variant="danger"
              onPress={async () => {
                try {
                  const stats = await callUser<CacheStats>(host, "omfp.browser.cache.clear");
                  setCacheStats(stats);
                  reportSuccess("Browser cache cleared");
                  activeBuffer && viewRefs.current.get(activeBuffer.id)?.post({ kind: "omfp:forceRefresh" });
                } catch (error) {
                  reportError(error);
                }
              }}
            >
              Clear cache
            </Button>
          </div>

          {customEnabled && (
            <div className="omfp-browser__section">
              <TextArea label="Custom userscript (JavaScript)" value={draftScript} onChange={setDraftScript} />
              <div>
                <Button
                  size="sm"
                  variant="primary"
                  onPress={() => {
                    setCustomScript(draftScript);
                    reportSuccess("Userscript saved");
                  }}
                >
                  Save &amp; Apply
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="omfp-browser__deck">
        {mounted.map((buf) => {
          const isActive = buf.id === activeBuffer?.id;
          return (
            <div key={buf.id} className="omfp-browser__slot" hidden={!isActive}>
              <BrowserGuest
                ref={(handle) => {
                  if (handle) {
                    viewRefs.current.set(buf.id, handle);
                    if (isActive) setNativeActive(handle.native === true);
                  } else {
                    viewRefs.current.delete(buf.id);
                  }
                }}
                buffer={buf}
                title={buf.title || buf.host}
                instanceKey={`omfp:browser:${buf.id}`}
                popup={popupTokens[buf.id]}
                scripts={activeScripts}
                className="omfp-browser__webview"
                onNavigate={(state) => setNavByBuffer((prev) => ({ ...prev, [buf.id]: state }))}
                onPage={(url) => {
                  void callUser<BuffersSnapshot>(host, "omfp.browser.buffers.update", { id: buf.id, url })
                    .then((next) => applySnapshot(next, true))
                    .catch(() => {});
                }}
                onOpenWindow={(req) => {
                  if (req.popup) {
                    void openNewBuffer(req.url || "about:blank", { popup: req.popup, activate: true });
                  } else if (req.url && req.url !== "about:blank") {
                    void openNewBuffer(req.url, { activate: req.userGesture });
                  }
                }}
                onClose={() => {
                  void closeOneBuffer(buf.id);
                }}
                onMessage={(data, url) => {
                  void handleGuestMessage(buf, data, url);
                }}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}
