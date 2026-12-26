/**
 * Shared guest runtime injected at document start into every `omfp:browser` buffer (UI-2087, UI-2088).
 * Extracts bounded visible page text for Command-K `buf` full-text search and exposes `window.__omfpRuntime`
 * for pluggable browser augmenters.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

export const BROWSER_RUNTIME_SCRIPT = `
(() => {
  if (window.top !== window || window.__omfpRuntime) return;

  const MAX_TEXT = 24576;
  let seq = 0;
  const pending = new Map();
  const eventListeners = new Map();
  const navListeners = new Set();
  let lastUrl = location.href;
  let lastTitle = "";
  let lastDigest = "";
  let textTimer = null;

  function hashText(s) {
    let h = 2166136261;
    const len = Math.min(s.length, 4096);
    for (let i = 0; i < len; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h + ":" + s.length;
  }

  function extractVisibleText() {
    const root = document.body;
    if (!root) return "";
    const hidden = [];
    for (const el of root.querySelectorAll(".omfp-augment")) {
      hidden.push([el, el.style.display]);
      el.style.display = "none";
    }
    let raw = "";
    try {
      raw = root.innerText || root.textContent || "";
    } catch {
      raw = "";
    } finally {
      for (const [el, prev] of hidden) el.style.display = prev;
    }
    return raw.replace(/\\s+/g, " ").trim().slice(0, MAX_TEXT);
  }

  function emitPageText(force) {
    if (!document.body) return;
    const url = location.href;
    const title = (document.title || "").trim();
    const text = extractVisibleText();
    const digest = hashText(text);
    if (!force && url === lastUrl && title === lastTitle && digest === lastDigest) return;
    lastUrl = url;
    lastTitle = title;
    lastDigest = digest;
    window.omfp?.post({ kind: "omfp:pageText", url, title, text });
  }

  function schedulePageText(delay) {
    clearTimeout(textTimer);
    textTimer = setTimeout(() => emitPageText(false), delay);
  }

  function notifyNav() {
    const href = location.href;
    for (const cb of [...navListeners]) {
      try { cb(href); } catch {}
    }
    schedulePageText(350);
  }

  window.omfp?.listen((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "omfp:rpcResult" && typeof msg.id === "number") {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      if (msg.error) entry.reject(new Error(String(msg.error)));
      else entry.resolve(msg.result);
      return;
    }
    if (msg.kind === "omfp:captureText") {
      emitPageText(true);
      return;
    }
    const listeners = eventListeners.get(msg.kind);
    if (listeners) {
      for (const cb of [...listeners]) {
        try { cb(msg); } catch {}
      }
    }
  });

  window.__omfpRuntime = {
    rpc(augmenterId, action, payload) {
      return new Promise((resolve, reject) => {
        if (!window.omfp || typeof window.omfp.post !== "function") {
          reject(new Error("window.omfp channel unavailable"));
          return;
        }
        seq += 1;
        const id = seq;
        const timer = setTimeout(() => {
          if (pending.delete(id)) reject(new Error("RPC timed out"));
        }, 50000);
        pending.set(id, {
          resolve: (v) => { clearTimeout(timer); resolve(v); },
          reject: (e) => { clearTimeout(timer); reject(e); },
        });
        window.omfp.post({ kind: "omfp:rpc", id, augmenterId, action, payload });
      });
    },
    progress(augmenterId, state) {
      window.omfp?.post({ kind: "omfp:progress", augmenterId, ...state });
    },
    event(augmenterId, eventKind, data) {
      window.omfp?.post({ kind: "omfp:event", augmenterId, eventKind, data });
    },
    onEvent(kind, cb) {
      let set = eventListeners.get(kind);
      if (!set) { set = new Set(); eventListeners.set(kind, set); }
      set.add(cb);
      return () => set.delete(cb);
    },
    onNav(cb) {
      navListeners.add(cb);
      return () => navListeners.delete(cb);
    },
  };

  const boot = () => {
    const origPush = history.pushState.bind(history);
    history.pushState = (...args) => { origPush(...args); notifyNav(); };
    const origReplace = history.replaceState.bind(history);
    history.replaceState = (...args) => { origReplace(...args); notifyNav(); };
    window.addEventListener("popstate", notifyNav);
    window.addEventListener("hashchange", notifyNav);
    window.addEventListener("turbo:load", notifyNav);
    window.addEventListener("turbo:frame-load", () => schedulePageText(400));

    const titleEl = document.querySelector("title");
    if (titleEl) {
      new MutationObserver(() => schedulePageText(400)).observe(titleEl, { childList: true, subtree: true });
    }
    if (document.body) {
      new MutationObserver(() => schedulePageText(1400)).observe(document.body, { childList: true, subtree: true });
    }
    emitPageText(true);
    setTimeout(() => emitPageText(false), 1200);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  } else {
    boot();
  }
})();
`;
