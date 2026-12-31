/**
 * L1: built-in multi-buffer browser store (`@omfp/flavor`, UI-2087, UI-2192): Vimperator numbering, full-text storage,
 * URL normalization, bookmarks, and namespaced caching.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserStore, sanitizeBrowserUrl } from "../../src/browser/store.ts";

describe("BrowserStore", () => {
  // spec: UI-2192
  test("an older window cannot replace an article with a one-use callback", () => {
    const store = new BrowserStore(":memory:", "https://wiki.example/p/report");
    try {
      const id = store.listBuffers().activeId ?? "";
      const saved = store.updateBuffer({ id, title: "Report", searchText: "Body" });
      const callback = "https://wiki.example/.aaa/callback?state=test&code=once";
      expect(store.updateBuffer({ id, url: callback, title: "Denied", searchText: "Failure" })).toEqual(saved);
      const authorize = "https://id.example/authorize?state=test&client=wiki&challenge=example";
      expect(store.updateBuffer({ id, url: authorize, title: "Sign in" })).toEqual(saved);
      expect(store.openBuffer({ url: callback }).buffer.url).toBe("https://wiki.example/");
      expect(store.openBuffer({ url: authorize }).buffer.url).toBe("https://id.example/");
      const login = "https://wiki.example/.aaa/login?return_to=%2Fp%2Freport";
      expect(store.openBuffer({ url: login }).buffer.url).toBe(login);
      const ordinary = "https://wiki.example/p/report?code=example&state=draft#results";
      expect(store.updateBuffer({ id, url: ordinary }).buffers[0]?.url).toBe(ordinary);
      const form = "https://wiki.example/p/report?client=wiki&challenge=example&state=draft";
      expect(store.updateBuffer({ id, url: form }).buffers[0]?.url).toBe(form);
    } finally {
      store.close();
    }
  });

  // spec: UI-2192
  test("reopening an old callback keeps its numbered tab without replaying the query or indexing the error", () => {
    const dir = mkdtempSync(join(tmpdir(), "omfp-browser-"));
    try {
      const path = join(dir, "browser.sqlite");
      const store = new BrowserStore(path, "https://wiki.example/p/notes");
      const snapshot = store.listBuffers();
      store.close();
      const db = new Database(path);
      try {
        db.run("UPDATE browser_buffers SET url = ?, title = 'Sign in', search_text = 'Failure' WHERE id = ?", [
          "https://wiki.example/.aaa/callback?code=once&state=test",
          snapshot.activeId,
        ]);
      } finally {
        db.close();
      }
      const reopened = new BrowserStore(path);
      try {
        expect(reopened.listBuffers()).toMatchObject({
          activeId: snapshot.activeId,
          buffers: [
            { id: snapshot.activeId, num: 1, url: "https://wiki.example/", title: "wiki.example", searchText: "" },
          ],
        });
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // spec: UI-2087
  test("numbers open buffers cleanly, tracks full-text search content, and falls back to MRU on close", () => {
    const store = new BrowserStore(":memory:", "https://example.org");
    try {
      const initial = store.listBuffers();
      expect(initial.buffers.length).toBe(1);
      expect([initial.buffers[0]?.num, initial.buffers[0]?.url]).toEqual([1, "https://example.org"]);
      const firstId = initial.buffers[0]?.id ?? "";

      const second = store.openBuffer({ url: "github.com/aciceri/omfp", title: "OMFP Repo" });
      expect([second.buffer.num, second.buffer.url, second.activeId]).toEqual([
        2,
        "https://github.com/aciceri/omfp",
        second.buffer.id,
      ]);

      const third = store.openBuffer({ url: "localhost:5173/docs", title: "Local Docs" });
      expect([third.buffer.num, third.buffer.url]).toEqual([3, "http://localhost:5173/docs"]);

      const updated = store.updateBuffer({
        id: second.buffer.id,
        searchText: "  Pull request   advisory\n  verification  ",
      });
      expect(updated.buffers.find((b) => b.id === second.buffer.id)?.searchText).toBe(
        "Pull request advisory verification",
      );

      // Closing buffer #2 frees number 2 for reuse on the next open.
      store.activateBuffer(firstId);
      const afterClose = store.closeBuffer(second.buffer.id);
      expect(afterClose.buffers.map((b) => b.num)).toEqual([1, 3]);
      expect(afterClose.activeId).toBe(firstId);

      const reopened = store.openBuffer({ url: "vimperator search query" });
      expect([reopened.buffer.num, reopened.buffer.url]).toEqual([
        2,
        "https://duckduckgo.com/?q=vimperator%20search%20query",
      ]);

      // Bookmarks and namespaced cache round-trip cleanly.
      const saved = store.toggleBookmark("https://github.com/aciceri/omfp", "OMFP");
      expect([saved.saved, saved.bookmarks.length]).toEqual([true, 1]);
      expect(store.toggleBookmark("https://github.com/aciceri/omfp").saved).toBe(false);

      store.setCache("page-assist", "k1", "Summary text");
      store.setCache("git-sessions", "k2", { matched: true });
      expect(store.getCache<string>("page-assist", "k1")).toBe("Summary text");
      expect(store.cacheStats()).toEqual({ entries: 1, summaries: 1, buffers: 3 });
      expect(store.clearCache("page-assist")).toEqual({ entries: 1, summaries: 0, buffers: 3 });
      expect(store.clearCache()).toEqual({ entries: 0, summaries: 0, buffers: 3 });
    } finally {
      store.close();
    }
  });

  // spec: UI-2087
  test("normalizes URLs, localhost hosts, bare domains, and search queries safely", () => {
    expect(sanitizeBrowserUrl("https://omfp.dev/docs")).toBe("https://omfp.dev/docs");
    expect(sanitizeBrowserUrl("localhost:3000/app")).toBe("http://localhost:3000/app");
    expect(sanitizeBrowserUrl("127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
    expect(sanitizeBrowserUrl("github.com/cognivore/omfp")).toBe("https://github.com/cognivore/omfp");
    expect(sanitizeBrowserUrl("rust borrow checker")).toBe("https://duckduckgo.com/?q=rust%20borrow%20checker");
  });
});
