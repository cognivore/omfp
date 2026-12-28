/**
 * OMFP's built-in Vimperator-style multi-buffer browser part (`@omfp/flavor`, UI-2087..UI-2089):
 * - Daemon-wide SQLite buffer store, bookmarks, and cache (`inject: ["auth"]`, persisted in `ctx.dataDir`)
 * - Built-in `browser` view (`omfp:browser` + `omfp:chat`) and isolated tool-free `omfp.browser.pageAssist`
 *   (`inject: ["omfp"]`)
 * - Window module (`./window/index.ts`) self-registering open buffers into Command-K under `buf` and global search
 *   across every view, plus `:buffers`, `:bnew`, `:bd`, and `Space B`.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type Context, type LayoutNode, RpcFailure } from "@omfp/daemon/workspace";
import { BrowserStore, DEFAULT_BROWSER_HOME_URL } from "./store.ts";

export {
  type BrowserBookmark,
  type BrowserBuffer,
  type BrowserBuffersSnapshot,
  type BrowserCacheStats,
  BrowserStore,
  DEFAULT_BROWSER_HOME_URL,
  sanitizeBrowserUrl,
} from "./store.ts";

/** What `browser` takes. */
export interface BrowserOptions {
  /** Initial URL for the first buffer when no buffers exist yet; default `https://github.com`. */
  homeUrl?: string;
  /** The built-in `browser` view's layout (`false`: do not define the view). */
  view?: LayoutNode | false;
  /** Title of the built-in `browser` view; default `"Browser"`. */
  title?: string;
}

export const DEFAULT_BROWSER_LAYOUT: LayoutNode = [
  "col",
  {},
  "omfp:header",
  ["tabs", { id: "main" }, ["omfp:browser", { title: "Browser" }], "omfp:chat"],
];

const WINDOW_MODULE = fileURLToPath(new URL("./window/index.ts", import.meta.url));

function extractAssistantText(state: unknown): string {
  if (!state || typeof state !== "object") return "";
  const messages = (state as { messages?: unknown[] }).messages;
  if (!Array.isArray(messages)) return "";
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i] as { role?: string; content?: unknown } | undefined;
    if (message?.role !== "assistant") continue;
    if (typeof message.content === "string" && message.content.trim()) return message.content.trim();
    if (Array.isArray(message.content)) {
      const text = message.content
        .filter(
          (block): block is { type: string; text: string } =>
            !!block &&
            typeof block === "object" &&
            (block as { type?: string }).type === "text" &&
            typeof (block as { text?: unknown }).text === "string",
        )
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (text) return text;
    }
  }
  return "";
}

function buildPageAssistPrompt(title: string, url: string, text: string, question: string): string {
  const body = text.slice(0, 12_000);
  if (question.trim()) {
    return (
      "Answer the user's question about this web page concisely in plain text (<= 100 words). " +
      "Base your answer strictly on the provided page content.\n\n" +
      `Title: ${title}\nURL: ${url}\nQuestion: ${question.trim()}\n\nPage content:\n${body}`
    );
  }
  return (
    "Summarize this web page concisely in 3 crisp bullet points (<= 85 words, plain text) for a technical reader.\n\n" +
    `Title: ${title}\nURL: ${url}\n\nPage content:\n${body}`
  );
}

/** Runs an isolated tool-free ephemeral LLM prompt inside the current workspace. */
async function runPageAssist(ctx: Context, title: string, prompt: string): Promise<string> {
  const created = await ctx.call("threads.create", {
    workspace: { id: ctx.omfp.workspaceId },
    title,
    prompt,
    tools: [],
    ephemeral: true,
  });

  return await new Promise<string>((resolve, reject) => {
    let settled = false;
    let stopFn: (() => void) | undefined;
    let buffer = "";
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      stopFn?.();
      resolve(buffer.trim() || "Timed out waiting for summary.");
    }, 45_000);

    const done = (text: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopFn?.();
      resolve(text.trim() || "(empty response)");
    };

    void ctx.threads
      .follow(
        created.id,
        (update) => {
          const ev = update as { kind?: string; event?: Record<string, unknown> };
          if (ev.kind === "agent" && ev.event) {
            const type = ev.event.type;
            if (type === "message_update") {
              const delta = ev.event.assistantMessageEvent as { type?: string; delta?: string } | undefined;
              if (delta?.type === "text_delta" && typeof delta.delta === "string") {
                buffer += delta.delta;
              }
            } else if (type === "agent_settled" || type === "turn_end") {
              if (buffer.trim()) done(buffer);
            } else if (type === "error") {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                stopFn?.();
                reject(new RpcFailure("internal", String(ev.event.message ?? "Page Assist failed")));
              }
            }
          }
        },
        { version: 2 },
      )
      .then((handle) => {
        stopFn = handle.stop;
        const existing = extractAssistantText(handle.state);
        if (existing) done(existing);
      })
      .catch((error: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
  });
}

function asObject(raw: unknown): Record<string, unknown> {
  return raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
}

const browserHostPlugin = {
  name: "flavor-browser-host",
  inject: ["auth"] as const,
  apply(ctx: Context, options: BrowserOptions = {}) {
    const store = new BrowserStore(join(ctx.dataDir, "browser.sqlite"), options.homeUrl ?? DEFAULT_BROWSER_HOME_URL);
    ctx.effect(() => () => store.close(), "browser.sqlite");

    ctx.methods.define("omfp.browser.buffers.list", () => store.listBuffers());

    ctx.methods.define("omfp.browser.buffers.open", (raw) => {
      const params = asObject(raw);
      return store.openBuffer({
        ...(typeof params.url === "string" ? { url: params.url } : {}),
        ...(typeof params.title === "string" ? { title: params.title } : {}),
        activate: params.activate !== false,
      });
    });

    ctx.methods.define("omfp.browser.buffers.update", (raw) => {
      const params = asObject(raw);
      const id = typeof params.id === "string" ? params.id : "";
      if (!id) throw new RpcFailure("bad_request", "omfp.browser.buffers.update: `id` must be a string");
      return store.updateBuffer({
        id,
        ...(typeof params.url === "string" ? { url: params.url } : {}),
        ...(typeof params.title === "string" ? { title: params.title } : {}),
        ...(typeof params.searchText === "string" ? { searchText: params.searchText } : {}),
      });
    });

    ctx.methods.define("omfp.browser.buffers.activate", (raw) => {
      const params = asObject(raw);
      const id = typeof params.id === "string" ? params.id : "";
      if (!id) throw new RpcFailure("bad_request", "omfp.browser.buffers.activate: `id` must be a string");
      return store.activateBuffer(id);
    });

    ctx.methods.define("omfp.browser.buffers.close", (raw) => {
      const params = asObject(raw);
      const id = typeof params.id === "string" ? params.id : "";
      if (!id) throw new RpcFailure("bad_request", "omfp.browser.buffers.close: `id` must be a string");
      return store.closeBuffer(id);
    });

    ctx.methods.define("omfp.browser.bookmarks.list", () => ({ bookmarks: store.listBookmarks() }));

    ctx.methods.define("omfp.browser.bookmarks.toggle", (raw) => {
      const params = asObject(raw);
      const url = typeof params.url === "string" ? params.url : "";
      if (!url) throw new RpcFailure("bad_request", "omfp.browser.bookmarks.toggle: `url` must be a string");
      return store.toggleBookmark(url, typeof params.title === "string" ? params.title : undefined);
    });

    ctx.methods.define("omfp.browser.cache.get", (raw) => {
      const params = asObject(raw);
      const namespace = typeof params.namespace === "string" ? params.namespace : "";
      const key = typeof params.key === "string" ? params.key : "";
      if (!namespace || !key) throw new RpcFailure("bad_request", "omfp.browser.cache.get: namespace and key required");
      const value = store.getCache<unknown>(namespace, key);
      return { found: value !== undefined, value: value ?? null };
    });

    ctx.methods.define("omfp.browser.cache.set", (raw) => {
      const params = asObject(raw);
      const namespace = typeof params.namespace === "string" ? params.namespace : "";
      const key = typeof params.key === "string" ? params.key : "";
      if (!namespace || !key) throw new RpcFailure("bad_request", "omfp.browser.cache.set: namespace and key required");
      store.setCache(namespace, key, params.value ?? null);
      return { stats: store.cacheStats() };
    });

    ctx.methods.define("omfp.browser.cache.stats", () => store.cacheStats());

    ctx.methods.define("omfp.browser.cache.clear", (raw) => {
      const params = asObject(raw);
      return store.clearCache(typeof params.namespace === "string" ? params.namespace : undefined);
    });
  },
};

const browserWorkspacePlugin = {
  name: "flavor-browser-workspace",
  inject: ["omfp"] as const,
  apply(ctx: Context, options: BrowserOptions = {}) {
    const view = options.view ?? DEFAULT_BROWSER_LAYOUT;
    if (view !== false) {
      ctx.views.define("browser", { title: options.title ?? "Browser", layout: view });
    }

    ctx.methods.define("omfp.browser.pageAssist", async (raw) => {
      const params = asObject(raw);
      const url = typeof params.url === "string" ? params.url : "";
      const title = typeof params.title === "string" ? params.title : "";
      const text = typeof params.text === "string" ? params.text : "";
      const question = typeof params.question === "string" ? params.question : "";
      if (!url || !text.trim()) {
        throw new RpcFailure("bad_request", "Page content has not finished loading yet.");
      }
      const prompt = buildPageAssistPrompt(title || url, url, text, question);
      const answer = await runPageAssist(ctx, `Page: ${(title || url).slice(0, 32)}`, prompt);
      return { answer };
    });
  },
};

/** The flavor's built-in multi-buffer browser part. */
export const browserPlugin = {
  name: "flavor-browser",
  apply(ctx: Context, options: BrowserOptions = {}) {
    ctx.window.load(WINDOW_MODULE);
    ctx.plugin(browserHostPlugin, options);
    ctx.plugin(browserWorkspacePlugin, options);
  },
};
