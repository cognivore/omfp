/**
 * Persistent SQLite store for OMFP's built-in Vimperator-style multi-buffer browser (UI-2087, UI-2192):
 * numbered open buffers with bounded full-text bodies for Command-K `buf` search, bookmarks,
 * and a namespaced cache for Page Assist and browser augmenters.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { browserLocation } from "../widgets/browser/location.ts";

export const DEFAULT_BROWSER_HOME_URL = "https://github.com";
const MAX_SEARCH_TEXT = 32_768;

export interface BrowserBuffer {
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

export interface BrowserBuffersSnapshot {
  readonly buffers: readonly BrowserBuffer[];
  readonly activeId: string | null;
  readonly rev: number;
}

export interface BrowserBookmark {
  readonly url: string;
  readonly title: string;
  readonly createdAt: number;
}

export interface BrowserCacheStats {
  readonly entries: number;
  readonly summaries: number;
  readonly buffers: number;
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).host || rawUrl;
  } catch {
    return rawUrl;
  }
}

/** Normalizes typed omnibar text into a safe http(s) URL (direct URL, localhost, domain, or web search). */
export function sanitizeBrowserUrl(raw: string, fallback = DEFAULT_BROWSER_HOME_URL): string {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^localhost(?::\d+)?(\/|$)/i.test(trimmed) || /^\d+\.\d+\.\d+\.\d+(?::\d+)?(\/|$)/.test(trimmed)) {
    return `http://${trimmed}`;
  }
  if (!/\s/.test(trimmed) && trimmed.includes(".")) {
    return `https://${trimmed}`;
  }
  return `https://duckduckgo.com/?q=${encodeURIComponent(trimmed)}`;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS browser_buffers (
    id TEXT PRIMARY KEY,
    num INTEGER NOT NULL,
    url TEXT NOT NULL,
    title TEXT NOT NULL,
    search_text TEXT NOT NULL DEFAULT '',
    host TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    last_accessed_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS browser_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS browser_bookmarks (
    url TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS browser_cache (
    namespace TEXT NOT NULL,
    cache_key TEXT NOT NULL,
    payload_json TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (namespace, cache_key)
  )`,
];

// A sign-in entry point can start a new visit. An exchange saved by an older window cannot be resumed
// and no longer tells us the requested page. Preserve its tab at the site root without guessing a path.
function exchangeSite(url: string) {
  const location = browserLocation(url);
  return location?.kind === "callback" || location?.kind === "authorization" ? location : undefined;
}

function rowToBuffer(r: Record<string, unknown>): BrowserBuffer {
  const url = String(r.url ?? DEFAULT_BROWSER_HOME_URL);
  const site = exchangeSite(url);
  return {
    id: String(r.id),
    num: Number(r.num ?? 1),
    url: site?.url ?? url,
    title: site?.host ?? String(r.title ?? ""),
    searchText: site ? "" : String(r.search_text ?? ""),
    host: site?.host ?? String(r.host ?? ""),
    createdAt: Number(r.created_at ?? 0),
    updatedAt: Number(r.updated_at ?? 0),
    lastAccessedAt: Number(r.last_accessed_at ?? 0),
  };
}

export class BrowserStore {
  readonly #db: Database;
  readonly #homeUrl: string;
  #rev: number;

  constructor(path: string, homeUrl = DEFAULT_BROWSER_HOME_URL) {
    const home = sanitizeBrowserUrl(homeUrl, DEFAULT_BROWSER_HOME_URL);
    this.#homeUrl = exchangeSite(home)?.url ?? home;
    this.#rev = Date.now();
    this.#db = new Database(path, { create: true, strict: true });
    this.#db.run("PRAGMA busy_timeout = 5000");
    if (path !== ":memory:") {
      this.#db.run("PRAGMA journal_mode = WAL");
      this.#db.run("PRAGMA synchronous = NORMAL");
    }
    for (const statement of SCHEMA) this.#db.run(statement);
  }

  close(): void {
    this.#db.close();
  }

  #bump(): number {
    this.#rev = Math.max(this.#rev + 1, Date.now());
    return this.#rev;
  }

  #getMeta(key: string): string | null {
    const row = this.#db
      .query<{ value: string }, { $key: string }>("SELECT value FROM browser_meta WHERE key = $key")
      .get({ $key: key });
    return row?.value ?? null;
  }

  #setMeta(key: string, value: string): void {
    this.#db
      .query("INSERT OR REPLACE INTO browser_meta (key, value) VALUES ($key, $value)")
      .run({ $key: key, $value: value });
  }

  #nextBufferNumber(): number {
    const rows = this.#db.query<{ num: number }, []>("SELECT num FROM browser_buffers ORDER BY num ASC").all();
    const used = new Set(rows.map((r) => Number(r.num)));
    let n = 1;
    while (used.has(n)) n += 1;
    return n;
  }

  #ensureAtLeastOne(): void {
    const count = this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM browser_buffers").get()?.n ?? 0;
    if (count > 0) return;
    const now = Date.now();
    const id = `b_${randomBytes(5).toString("hex")}`;
    const host = hostOf(this.#homeUrl);
    this.#db
      .query(
        `INSERT INTO browser_buffers (id, num, url, title, search_text, host, created_at, updated_at, last_accessed_at)
         VALUES ($id, 1, $url, $title, '', $host, $now, $now, $now)`,
      )
      .run({ $id: id, $url: this.#homeUrl, $title: host, $host: host, $now: now });
    this.#setMeta("active_buffer_id", id);
  }

  listBuffers(): BrowserBuffersSnapshot {
    this.#ensureAtLeastOne();
    const rows = this.#db.query<Record<string, unknown>, []>("SELECT * FROM browser_buffers ORDER BY num ASC").all();
    const buffers = rows.map(rowToBuffer);
    let activeId = this.#getMeta("active_buffer_id");
    if (!activeId || !buffers.some((b) => b.id === activeId)) {
      const mru = [...buffers].sort((a, b) => b.lastAccessedAt - a.lastAccessedAt)[0];
      activeId = mru?.id ?? buffers[0]?.id ?? null;
      if (activeId !== null) this.#setMeta("active_buffer_id", activeId);
    }
    return { buffers, activeId, rev: this.#rev };
  }

  openBuffer(opts: { url?: string; title?: string; activate?: boolean } = {}): BrowserBuffersSnapshot & {
    readonly buffer: BrowserBuffer;
  } {
    const now = Date.now();
    const requested =
      opts.url === "about:blank" ? "about:blank" : sanitizeBrowserUrl(opts.url ?? this.#homeUrl, this.#homeUrl);
    const site = exchangeSite(requested);
    const url = site?.url ?? requested;
    const host = site?.host ?? (url === "about:blank" ? "new tab" : hostOf(url));
    const title = site?.host ?? ((opts.title ?? "").trim() || host);
    const id = `b_${randomBytes(5).toString("hex")}`;
    const num = this.#nextBufferNumber();
    this.#db
      .query(
        `INSERT INTO browser_buffers (id, num, url, title, search_text, host, created_at, updated_at, last_accessed_at)
         VALUES ($id, $num, $url, $title, '', $host, $now, $now, $now)`,
      )
      .run({ $id: id, $num: num, $url: url, $title: title, $host: host, $now: now });
    if (opts.activate !== false) {
      this.#setMeta("active_buffer_id", id);
    }
    this.#bump();
    const snap = this.listBuffers();
    const buffer = snap.buffers.find((b) => b.id === id) ?? snap.buffers[0];
    if (buffer === undefined) throw new Error("BrowserStore: failed to read opened buffer");
    return { ...snap, buffer };
  }

  updateBuffer(opts: { id: string; url?: string; title?: string; searchText?: string }): BrowserBuffersSnapshot {
    const existing = this.#db
      .query<Record<string, unknown>, { $id: string }>("SELECT * FROM browser_buffers WHERE id = $id")
      .get({ $id: opts.id });
    if (existing === null) return this.listBuffers();
    const cur = rowToBuffer(existing);
    const nextUrl =
      opts.url !== undefined && opts.url.trim() !== ""
        ? opts.url === "about:blank"
          ? "about:blank"
          : sanitizeBrowserUrl(opts.url, this.#homeUrl)
        : cur.url;
    if (exchangeSite(nextUrl)) return this.listBuffers();
    const nextHost = nextUrl === "about:blank" ? "new tab" : hostOf(nextUrl);
    const nextTitle =
      opts.title !== undefined && opts.title.trim() !== "" ? opts.title.trim().slice(0, 240) : cur.title || nextHost;
    const nextSearchText =
      opts.searchText !== undefined
        ? opts.searchText.replace(/\s+/g, " ").trim().slice(0, MAX_SEARCH_TEXT)
        : nextUrl !== cur.url
          ? ""
          : cur.searchText;
    this.#db
      .query(
        `UPDATE browser_buffers
         SET url = $url, title = $title, search_text = $text, host = $host, updated_at = $now
         WHERE id = $id`,
      )
      .run({
        $url: nextUrl,
        $title: nextTitle,
        $text: nextSearchText,
        $host: nextHost,
        $now: Date.now(),
        $id: opts.id,
      });
    this.#bump();
    return this.listBuffers();
  }

  activateBuffer(id: string): BrowserBuffersSnapshot {
    const existing = this.#db
      .query<{ id: string }, { $id: string }>("SELECT id FROM browser_buffers WHERE id = $id")
      .get({ $id: id });
    if (existing !== null) {
      this.#db
        .query("UPDATE browser_buffers SET last_accessed_at = $now WHERE id = $id")
        .run({ $now: Date.now(), $id: id });
      this.#setMeta("active_buffer_id", id);
      this.#bump();
    }
    return this.listBuffers();
  }

  closeBuffer(id: string): BrowserBuffersSnapshot {
    this.#db.query("DELETE FROM browser_buffers WHERE id = $id").run({ $id: id });
    if (this.#getMeta("active_buffer_id") === id) {
      const remaining = this.#db
        .query<{ id: string }, []>("SELECT id FROM browser_buffers ORDER BY last_accessed_at DESC LIMIT 1")
        .get();
      if (remaining !== null) this.#setMeta("active_buffer_id", remaining.id);
    }
    this.#ensureAtLeastOne();
    this.#bump();
    return this.listBuffers();
  }

  listBookmarks(): readonly BrowserBookmark[] {
    const rows = this.#db
      .query<Record<string, unknown>, []>(
        "SELECT url, title, created_at FROM browser_bookmarks ORDER BY created_at DESC",
      )
      .all();
    return rows.map((r) => ({
      url: String(r.url),
      title: String(r.title),
      createdAt: Number(r.created_at ?? 0),
    }));
  }

  toggleBookmark(
    url: string,
    title?: string,
  ): { readonly saved: boolean; readonly bookmarks: readonly BrowserBookmark[] } {
    const clean = sanitizeBrowserUrl(url, this.#homeUrl);
    const existing = this.#db
      .query<{ url: string }, { $url: string }>("SELECT url FROM browser_bookmarks WHERE url = $url")
      .get({ $url: clean });
    if (existing !== null) {
      this.#db.query("DELETE FROM browser_bookmarks WHERE url = $url").run({ $url: clean });
      return { saved: false, bookmarks: this.listBookmarks() };
    }
    this.#db
      .query("INSERT OR REPLACE INTO browser_bookmarks (url, title, created_at) VALUES ($url, $title, $now)")
      .run({ $url: clean, $title: (title ?? "").trim() || hostOf(clean), $now: Date.now() });
    return { saved: true, bookmarks: this.listBookmarks() };
  }

  getCache<T>(namespace: string, key: string): T | undefined {
    const row = this.#db
      .query<{ payload_json: string }, { $ns: string; $key: string }>(
        "SELECT payload_json FROM browser_cache WHERE namespace = $ns AND cache_key = $key",
      )
      .get({ $ns: namespace, $key: key });
    if (row === null) return undefined;
    try {
      return JSON.parse(row.payload_json) as T;
    } catch {
      return undefined;
    }
  }

  setCache(namespace: string, key: string, payload: unknown): void {
    this.#db
      .query(
        `INSERT OR REPLACE INTO browser_cache (namespace, cache_key, payload_json, updated_at)
         VALUES ($ns, $key, $payload, $now)`,
      )
      .run({ $ns: namespace, $key: key, $payload: JSON.stringify(payload), $now: Date.now() });
  }

  cacheStats(): BrowserCacheStats {
    const entries =
      this.#db
        .query<{ n: number }, []>("SELECT COUNT(*) AS n FROM browser_cache WHERE namespace != 'page-assist'")
        .get()?.n ?? 0;
    const summaries =
      this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM browser_cache WHERE namespace = 'page-assist'").get()
        ?.n ?? 0;
    const buffers = this.#db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM browser_buffers").get()?.n ?? 0;
    return { entries, summaries, buffers };
  }

  clearCache(namespace?: string): BrowserCacheStats {
    if (namespace) {
      this.#db.query("DELETE FROM browser_cache WHERE namespace = $ns").run({ $ns: namespace });
    } else {
      this.#db.run("DELETE FROM browser_cache");
    }
    return this.cacheStats();
  }
}
