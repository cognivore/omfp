/**
 * Pluggable browser augmenters (UI-2088): window modules (`omfp.browserAugmenter`, `registerBrowserAugmenter`)
 * contribute document-start guest scripts and host-side RPC/event handlers into OMFP's built-in multi-buffer
 * browser (`omfp:browser`). Each augmenter runs alongside `window.__omfpRuntime` and can be toggled live in the
 * browser menu.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import type { OmfpHost } from "./host.tsx";

/** Context passed to an augmenter's host-side RPC or event handler. */
export interface BrowserAugmenterContext {
  readonly bufferId: string;
  readonly url: string;
  readonly title: string;
  readonly host: OmfpHost;
}

/** A pluggable page augmenter registered into OMFP's embedded browser (UI-2088). */
export interface BrowserAugmenter {
  /** Unique identifier (e.g. `"git-sessions"`). A later registration with the same id shadows earlier ones. */
  readonly id: string;
  /** Human-readable label shown in the Browser's augmenters menu. */
  readonly title: string;
  /** Optional short description shown alongside the toggle. */
  readonly description?: string;
  /** Whether enabled by default before the user toggles it (default `true`). */
  readonly defaultEnabled?: boolean;
  /**
   * JavaScript injected at document start into every browser buffer alongside `window.__omfpRuntime`.
   * Use `window.__omfpRuntime.rpc(id, action, payload)` to invoke {@link onRpc} and
   * `window.__omfpRuntime.progress(id, state)` to drive the hairline toolbar progress bar.
   */
  readonly script: string;
  /** Optional host-side RPC handler invoked by `window.__omfpRuntime.rpc(id, action, payload)`. */
  onRpc?(action: string, payload: unknown, ctx: BrowserAugmenterContext): unknown | Promise<unknown>;
  /** Optional host-side event handler invoked by `window.__omfpRuntime.event(id, kind, data)`. */
  onEvent?(kind: string, data: unknown, ctx: BrowserAugmenterContext): void | Promise<void>;
}

/** Per-window registry of self-registered browser augmenters (UI-2088). */
export class BrowserAugmenters {
  #entries: BrowserAugmenter[] = [];
  readonly #listeners = new Set<() => void>();
  #projection: readonly BrowserAugmenter[] | undefined;

  /** Registers `augmenter`; returns the function that removes it. */
  register(augmenter: BrowserAugmenter): () => void {
    this.#entries = [...this.#entries, augmenter];
    this.#changed();
    return () => {
      if (!this.#entries.includes(augmenter)) return;
      this.#entries = this.#entries.filter((entry) => entry !== augmenter);
      this.#changed();
    };
  }

  /** Registered augmenters in registration order, newest registration of each `id` winning. */
  list(): readonly BrowserAugmenter[] {
    if (this.#projection !== undefined) return this.#projection;
    const seen = new Set<string>();
    const augmenters: BrowserAugmenter[] = [];
    for (const augmenter of [...this.#entries].reverse()) {
      if (!seen.has(augmenter.id)) {
        seen.add(augmenter.id);
        augmenters.push(augmenter);
      }
    }
    augmenters.reverse();
    this.#projection = Object.freeze(augmenters);
    return this.#projection;
  }

  /** Resolves the active augmenter registered under `id`, if any. */
  get(id: string): BrowserAugmenter | undefined {
    return this.list().find((entry) => entry.id === id);
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  #changed(): void {
    this.#projection = undefined;
    for (const listener of [...this.#listeners]) {
      listener();
    }
  }
}
