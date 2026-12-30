/**
 * Known OMFP peers and servers for the desktop shell's native server switcher (UI-2163, UI-2164).
 * Pure Node/TypeScript (no Electron imports) so unit tests run directly under Bun.
 *
 * Discovery order (deduplicated by normalized base and public origin):
 *   1. The local daemon this desktop process is connected to (`source: "local"`).
 *   2. Peer entries from `<config>/buddy.json` (`source: "peer"`), reading optional `tokenFile` only in the main
 *      process when opening/switching and never sending tokens to the picker renderer.
 *   3. User-saved servers from `<data>/desktop-servers.json` (`source: "saved"`, mode 0600).
 *   4. Peer origins from `<config>/handoffs.json` (`source: "handoff"`, without reusing scoped handoff tokens).
 *   5. Any ad-hoc active server (e.g. opened via `--connect`) not already listed.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { connectBase } from "./policy.ts";

export type ServerSource = "local" | "peer" | "saved" | "handoff";

export interface KnownServer {
  readonly id: string;
  readonly name: string;
  readonly base: string;
  readonly publicBase?: string | undefined;
  readonly source: ServerSource;
  readonly local: boolean;
  readonly tokenFile?: string | undefined;
  readonly token?: string | undefined;
}

/** Public view of a server sent to the native picker UI: never carries tokens or token paths. */
export interface PickerServer {
  readonly id: string;
  readonly name: string;
  readonly base: string;
  readonly displayUrl: string;
  readonly source: ServerSource;
  readonly local: boolean;
  readonly current: boolean;
  readonly removable: boolean;
}

export interface SavedServer {
  readonly name: string;
  readonly url: string;
}

interface SavedServersDoc {
  readonly version: 1;
  readonly servers: readonly SavedServer[];
}

export function savedServersFile(dataDir: string): string {
  return join(dataDir, "desktop-servers.json");
}

function tryBase(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  try {
    return connectBase(trimmed);
  } catch {
    return undefined;
  }
}

function isLoopback(base: string): boolean {
  try {
    const host = new URL(base).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function hostLabel(base: string): string {
  try {
    const url = new URL(base);
    return url.port ? `${url.hostname}:${url.port}` : url.hostname;
  } catch {
    return base;
  }
}

function cleanDisplayUrl(base: string): string {
  return base.replace(/\/$/, "");
}

function expandHome(path: string, home: string = homedir()): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return path;
}

function readJsonFile(path: string): unknown {
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

export function readSavedServers(dataDir: string): SavedServer[] {
  const doc = readJsonFile(savedServersFile(dataDir));
  if (typeof doc !== "object" || doc === null || !Array.isArray((doc as { servers?: unknown }).servers)) return [];
  const out: SavedServer[] = [];
  const seen = new Set<string>();
  for (const item of (doc as { servers: unknown[] }).servers) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as { name?: unknown; url?: unknown };
    const base = tryBase(raw.url);
    if (base === undefined || seen.has(base)) continue;
    seen.add(base);
    const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : hostLabel(base);
    out.push({ name, url: base });
  }
  return out;
}

function writeSavedServers(dataDir: string, servers: readonly SavedServer[]): void {
  const file = savedServersFile(dataDir);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload: SavedServersDoc = { version: 1, servers };
  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
}

/** Validates and stores a user-saved server in `<dataDir>/desktop-servers.json` (mode 0600). */
export function addSavedServer(dataDir: string, name: string, url: string): SavedServer {
  const base = connectBase(url.trim());
  const cleanName = name.trim() || hostLabel(base);
  const existing = readSavedServers(dataDir).filter((entry) => entry.url !== base);
  const next: SavedServer = { name: cleanName, url: base };
  writeSavedServers(dataDir, [...existing, next]);
  return next;
}

/** Removes a saved server by normalized base URL; returns true when an entry was removed. */
export function removeSavedServer(dataDir: string, url: string): boolean {
  const base = tryBase(url);
  if (base === undefined) return false;
  const existing = readSavedServers(dataDir);
  const filtered = existing.filter((entry) => entry.url !== base);
  if (filtered.length === existing.length) return false;
  writeSavedServers(dataDir, filtered);
  return true;
}

/** Reads known peers from `<configDir>/buddy.json`, preferring authenticated loopback tunnels when available. */
export function readBuddyPeers(configDir: string, home: string = homedir()): KnownServer[] {
  const doc = readJsonFile(join(configDir, "buddy.json"));
  if (typeof doc !== "object" || doc === null || !Array.isArray((doc as { peers?: unknown }).peers)) return [];
  const out: KnownServer[] = [];
  for (const item of (doc as { peers: unknown[] }).peers) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as {
      name?: unknown;
      url?: unknown;
      urls?: unknown;
      publicUrl?: unknown;
      tokenFile?: unknown;
    };
    const tokenFile =
      typeof raw.tokenFile === "string" && raw.tokenFile.trim() !== ""
        ? expandHome(raw.tokenFile.trim(), home)
        : undefined;
    const candidates: string[] = [];
    const primary = tryBase(raw.url);
    if (primary !== undefined) candidates.push(primary);
    if (Array.isArray(raw.urls)) {
      for (const extra of raw.urls) {
        const normalized = tryBase(extra);
        if (normalized !== undefined && !candidates.includes(normalized)) candidates.push(normalized);
      }
    }
    const publicBase = tryBase(raw.publicUrl);
    if (publicBase !== undefined && !candidates.includes(publicBase)) candidates.push(publicBase);
    const first = candidates[0];
    if (first === undefined) continue;

    // With a tokenFile, prefer a loopback tunnel so Electron authenticates directly without SSO prompts.
    // Without a tokenFile, prefer publicUrl (or HTTPS) so browser/Velocity sessions work smoothly.
    const chosen =
      tokenFile !== undefined
        ? (candidates.find(isLoopback) ?? first)
        : (publicBase ?? candidates.find((u) => u.startsWith("https://")) ?? first);
    const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : hostLabel(chosen);
    out.push({
      id: chosen,
      name,
      base: chosen,
      ...(publicBase !== undefined && publicBase !== chosen ? { publicBase } : {}),
      source: "peer",
      local: false,
      ...(tokenFile !== undefined ? { tokenFile } : {}),
    });
  }
  return out;
}

/** Reads known peer origins from `<configDir>/handoffs.json` without reusing scoped handoff tokens. */
export function readHandoffPeers(configDir: string): KnownServer[] {
  const doc = readJsonFile(join(configDir, "handoffs.json"));
  if (typeof doc !== "object" || doc === null || !Array.isArray((doc as { links?: unknown }).links)) return [];
  const out: KnownServer[] = [];
  const seen = new Set<string>();
  for (const item of (doc as { links: unknown[] }).links) {
    if (typeof item !== "object" || item === null) continue;
    const raw = item as { node?: unknown; origin?: unknown };
    const base = tryBase(raw.origin);
    if (base === undefined || seen.has(base)) continue;
    seen.add(base);
    const name = typeof raw.node === "string" && raw.node.trim() !== "" ? raw.node.trim() : hostLabel(base);
    out.push({
      id: base,
      name,
      base,
      source: "handoff",
      local: false,
    });
  }
  return out;
}

function readSelfMeta(configDir: string): { name?: string; publicBase?: string } {
  const doc = readJsonFile(join(configDir, "buddy.json"));
  if (typeof doc !== "object" || doc === null) return {};
  const self = (doc as { self?: unknown }).self;
  if (typeof self !== "object" || self === null) return {};
  const raw = self as { name?: unknown; origin?: unknown };
  const name = typeof raw.name === "string" && raw.name.trim() !== "" ? raw.name.trim() : undefined;
  const publicBase = tryBase(raw.origin);
  return { ...(name !== undefined ? { name } : {}), ...(publicBase !== undefined ? { publicBase } : {}) };
}

export interface DiscoverOptions {
  readonly local?: { readonly base: string; readonly token?: string | undefined } | undefined;
  readonly currentBase?: string | undefined;
  readonly dataDir: string;
  readonly configDir: string;
  readonly home?: string | undefined;
}

/** Discovers all known servers/peers for the desktop switcher, deduplicated by base and public origin. */
export function discoverServers(options: DiscoverOptions): KnownServer[] {
  const result: KnownServer[] = [];
  const knownUrls = new Set<string>();
  const add = (server: KnownServer) => {
    if (knownUrls.has(server.base)) return;
    if (server.publicBase !== undefined && knownUrls.has(server.publicBase)) return;
    knownUrls.add(server.base);
    if (server.publicBase !== undefined) knownUrls.add(server.publicBase);
    result.push(server);
  };

  const selfMeta = readSelfMeta(options.configDir);
  if (options.local !== undefined) {
    const base = tryBase(options.local.base);
    if (base !== undefined) {
      add({
        id: base,
        name: selfMeta.name ?? "This machine",
        base,
        ...(selfMeta.publicBase !== undefined && selfMeta.publicBase !== base
          ? { publicBase: selfMeta.publicBase }
          : {}),
        source: "local",
        local: true,
        ...(options.local.token !== undefined ? { token: options.local.token } : {}),
      });
    }
  }

  for (const peer of readBuddyPeers(options.configDir, options.home)) add(peer);

  for (const saved of readSavedServers(options.dataDir)) {
    add({
      id: saved.url,
      name: saved.name,
      base: saved.url,
      source: "saved",
      local: false,
    });
  }

  for (const handoff of readHandoffPeers(options.configDir)) add(handoff);

  const currentBase = tryBase(options.currentBase);
  if (currentBase !== undefined && !knownUrls.has(currentBase)) {
    add({
      id: currentBase,
      name: hostLabel(currentBase),
      base: currentBase,
      source: "saved",
      local: false,
    });
  }

  return result;
}

/** Reads the bearer token for `server` in the main process only; returns undefined when none is available. */
export function resolveServerToken(server: KnownServer): string | undefined {
  if (server.token !== undefined && server.token !== "") return server.token;
  if (server.tokenFile === undefined) return undefined;
  try {
    const value = readFileSync(server.tokenFile, "utf8").trim();
    return value === "" ? undefined : value;
  } catch {
    return undefined;
  }
}

/** Converts discovered servers into a safe, token-free list for the native picker window. */
export function toPickerServers(servers: readonly KnownServer[], currentBase: string | undefined): PickerServer[] {
  const normalizedCurrent = tryBase(currentBase);
  return servers.map((server) => {
    const current =
      normalizedCurrent !== undefined && (server.base === normalizedCurrent || server.publicBase === normalizedCurrent);
    const displayUrl =
      server.publicBase !== undefined && server.publicBase !== server.base
        ? `${cleanDisplayUrl(server.publicBase)} · ${hostLabel(server.base)}`
        : cleanDisplayUrl(server.base);
    return {
      id: server.id,
      name: server.name,
      base: server.base,
      displayUrl,
      source: server.source,
      local: server.local,
      current,
      removable: server.source === "saved",
    };
  });
}

/** Self-contained HTML for the Electron main-process native server picker modal (UI-2163, UI-2164). */
export function serverPickerPage(dark: boolean): string {
  const bg = dark ? "#181920" : "#f7f7f8";
  const panel = dark ? "#22242e" : "#ffffff";
  const border = dark ? "#323544" : "#dcdde4";
  const fg = dark ? "#eef0f6" : "#181920";
  const muted = dark ? "#9aa0b4" : "#5e6375";
  const accent = dark ? "#6ea8fe" : "#2563eb";
  const hover = dark ? "#2b2e3c" : "#eef2ff";
  const danger = dark ? "#f87171" : "#dc2626";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>Switch Server — omfp</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 14px;
    background: ${bg};
    color: ${fg};
    font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
    user-select: none;
  }
  .header { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; }
  .search {
    flex: 1;
    padding: 8px 10px;
    border-radius: 7px;
    border: 1px solid ${border};
    background: ${panel};
    color: ${fg};
    font: inherit;
    outline: none;
  }
  .search:focus { border-color: ${accent}; }
  .list {
    flex: 1;
    overflow-y: auto;
    border: 1px solid ${border};
    border-radius: 8px;
    background: ${panel};
    padding: 4px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 8px 10px;
    border-radius: 6px;
    cursor: pointer;
  }
  .row[data-active="true"] { background: ${hover}; }
  .row-main { flex: 1; min-width: 0; }
  .row-top { display: flex; align-items: center; gap: 6px; }
  .name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .badge {
    font-size: 11px;
    padding: 1px 6px;
    border-radius: 999px;
    border: 1px solid ${border};
    color: ${muted};
    flex-shrink: 0;
  }
  .badge.current { border-color: ${accent}; color: ${accent}; font-weight: 600; }
  .url { font-size: 12px; color: ${muted}; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .actions { display: flex; gap: 4px; flex-shrink: 0; }
  button {
    font: 12px/1.2 inherit;
    padding: 5px 8px;
    border-radius: 6px;
    border: 1px solid ${border};
    background: ${bg};
    color: ${fg};
    cursor: pointer;
  }
  button:hover { border-color: ${accent}; }
  button.primary { background: ${accent}; color: #ffffff; border-color: ${accent}; }
  button.danger:hover { border-color: ${danger}; color: ${danger}; }
  .empty { padding: 24px 12px; text-align: center; color: ${muted}; }
  .add {
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid ${border};
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .add-row { display: flex; gap: 6px; }
  .add-row input {
    padding: 6px 8px;
    border-radius: 6px;
    border: 1px solid ${border};
    background: ${panel};
    color: ${fg};
    font: inherit;
    outline: none;
  }
  .add-row input:focus { border-color: ${accent}; }
  .add-name { width: 34%; }
  .add-url { flex: 1; }
  .error { color: ${danger}; font-size: 12px; min-height: 16px; }
  .hint { margin-top: 6px; font-size: 11px; color: ${muted}; display: flex; justify-content: space-between; }
</style>
</head>
<body>
  <div class="header">
    <input id="filter" class="search" type="search" placeholder="Filter known peers and servers…" autocomplete="off" spellcheck="false" autofocus>
  </div>
  <div id="list" class="list" role="listbox" aria-label="Known peers and servers"></div>
  <form id="add-form" class="add">
    <div class="add-row">
      <input id="add-name" class="add-name" type="text" placeholder="Name (optional)" autocomplete="off">
      <input id="add-url" class="add-url" type="text" placeholder="https://omfp.peer.example or 127.0.0.1:7461" autocomplete="off" spellcheck="false">
      <button type="submit" class="primary">Add</button>
    </div>
    <div id="error" class="error" role="alert"></div>
  </form>
  <div class="hint">
    <span>Enter: switch window · Cmd/Ctrl+Enter: new window · Esc: close</span>
  </div>
<script>
(() => {
  const api = window.omfpServerPicker;
  if (!api) return;
  const filterEl = document.getElementById("filter");
  const listEl = document.getElementById("list");
  const addForm = document.getElementById("add-form");
  const addName = document.getElementById("add-name");
  const addUrl = document.getElementById("add-url");
  const errorEl = document.getElementById("error");

  let all = [];
  let visible = [];
  let active = 0;

  function render() {
    const q = filterEl.value.trim().toLowerCase();
    visible = q === ""
      ? all
      : all.filter((s) =>
          s.name.toLowerCase().includes(q) ||
          s.displayUrl.toLowerCase().includes(q) ||
          s.source.toLowerCase().includes(q)
        );
    if (active >= visible.length) active = Math.max(0, visible.length - 1);
    listEl.textContent = "";
    if (visible.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = "No matching peers or servers.";
      listEl.append(empty);
      return;
    }
    visible.forEach((server, index) => {
      const row = document.createElement("div");
      row.className = "row";
      row.setAttribute("role", "option");
      row.dataset.id = server.id;
      row.dataset.active = String(index === active);

      const main = document.createElement("div");
      main.className = "row-main";
      const top = document.createElement("div");
      top.className = "row-top";
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = server.name;
      top.append(name);
      if (server.current) {
        const cur = document.createElement("span");
        cur.className = "badge current";
        cur.textContent = "Current";
        top.append(cur);
      }
      const src = document.createElement("span");
      src.className = "badge";
      src.textContent = server.source;
      top.append(src);

      const url = document.createElement("div");
      url.className = "url";
      url.textContent = server.displayUrl;
      main.append(top, url);

      const actions = document.createElement("div");
      actions.className = "actions";
      const openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.textContent = "New window";
      openBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void api.select(server.id, "window");
      });
      actions.append(openBtn);

      if (server.removable) {
        const rmBtn = document.createElement("button");
        rmBtn.type = "button";
        rmBtn.className = "danger";
        rmBtn.textContent = "Remove";
        rmBtn.addEventListener("click", async (e) => {
          e.stopPropagation();
          errorEl.textContent = "";
          all = await api.remove(server.id);
          render();
        });
        actions.append(rmBtn);
      }

      row.append(main, actions);
      row.addEventListener("mouseenter", () => {
        active = index;
        for (const child of listEl.children) child.dataset.active = String(child === row);
      });
      row.addEventListener("click", (e) => {
        const mode = (e.metaKey || e.ctrlKey) ? "window" : "switch";
        void api.select(server.id, mode);
      });
      listEl.append(row);
    });
  }

  async function refresh() {
    all = await api.list();
    const firstOther = all.findIndex((s) => !s.current);
    active = firstOther >= 0 ? firstOther : 0;
    render();
    filterEl.focus();
  }

  filterEl.addEventListener("input", () => {
    active = 0;
    render();
  });

  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      api.close();
      return;
    }
    const inAdd = document.activeElement === addName || document.activeElement === addUrl;
    if (inAdd) return;
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
      e.preventDefault();
      if (visible.length > 0) {
        active = (active + 1) % visible.length;
        render();
      }
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
      e.preventDefault();
      if (visible.length > 0) {
        active = (active - 1 + visible.length) % visible.length;
        render();
      }
    } else if (e.key === "Enter") {
      const chosen = visible[active];
      if (!chosen) return;
      e.preventDefault();
      void api.select(chosen.id, (e.metaKey || e.ctrlKey) ? "window" : "switch");
    }
  });

  addForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    errorEl.textContent = "";
    const url = addUrl.value.trim();
    if (!url) {
      errorEl.textContent = "Enter a server URL.";
      addUrl.focus();
      return;
    }
    try {
      const res = await api.add(addName.value.trim(), url);
      if (res && res.error) {
        errorEl.textContent = res.error;
        return;
      }
      all = res.servers;
      addName.value = "";
      addUrl.value = "";
      filterEl.value = "";
      const addedIdx = all.findIndex((s) => s.id === res.added?.url);
      active = addedIdx >= 0 ? addedIdx : 0;
      render();
      filterEl.focus();
    } catch (err) {
      errorEl.textContent = err instanceof Error ? err.message : String(err);
    }
  });

  void refresh();
})();
</script>
</body>
</html>`;
}
