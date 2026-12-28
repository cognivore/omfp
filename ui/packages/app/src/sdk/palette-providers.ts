/**
 * Self-registering command palette providers (UI-2085): widgets (`usePaletteProvider`) and window modules
 * (`omfp.paletteProvider`, `registerPaletteProvider`) contribute searchable entities — e.g. open browser buffers —
 * into the command palette under a dedicated shelf and optional word prefix (`buf …`), and optionally into global
 * `All`-shelf search.
 *
 * AI-generated text: model unavailable (not exposed by the harness); reasoning effort unavailable (not exposed by the harness).
 */

import type { IconName } from "@omfp/kit";

/** One searchable entry contributed to the command palette by a widget or window module (UI-2085). */
export interface PaletteProviderItem {
  /** Stable identifier, unique within its provider. */
  readonly id: string;
  /** Primary display title shown in the palette row. */
  readonly title: string;
  /** Secondary line shown under the title; replaced by a matched snippet when a search hits `searchText`. */
  readonly detail?: string;
  /** Extra short searchable terms (e.g. host name, aliases, tags). */
  readonly keywords?: readonly string[];
  /** Full-text body searched on query; matches here surface a compact snippet in `detail`. */
  readonly searchText?: string;
  /** Kit icon name for this row; falls back to the provider's `icon`, then `"search"`. */
  readonly icon?: IconName;
  /** Ordering within the same match tier (lower appears first; default `0`). */
  readonly rank?: number;
  /** Invoked after the palette closes and restores focus. */
  run(): void | Promise<void>;
}

/** A searchable entity provider registered into the window's command palette (UI-2085). */
export interface PaletteProvider {
  /** Unique provider identifier; a later registration with the same id shadows earlier ones until removed. */
  readonly id: string;
  /** Shelf button label and group heading in the palette (e.g. `"Buffers"`). */
  readonly title: string;
  /**
   * Word prefix that drops an `All`-shelf query directly into this provider when typed alone or followed by whitespace
   * (e.g. `"buf"` matches `"buf"` and `"buf query"`). Matched case-insensitively; whitespace or leading filter sigils
   * (`>`, `:`, `@`, `#`) are ignored.
   */
  readonly prefix?: string;
  /**
   * Whether matching items also appear in non-empty global (`All`-shelf) search (default `false`).
   * On an empty `All` query, provider items stay hidden so the home page stays focused.
   */
  readonly includeInGlobal?: boolean;
  /** Default kit icon for items that omit `icon`. */
  readonly icon?: IconName;
  /** Hint shown in the empty state while on this provider's shelf. */
  readonly emptyHint?: string;
  /** Current items, or a getter returning them (paired with `subscribe` for live updates). */
  readonly items: readonly PaletteProviderItem[] | (() => readonly PaletteProviderItem[]);
  /** Calls `listener` whenever the provider's items may have changed; returns its removal. */
  subscribe?(listener: () => void): () => void;
}

/** Normalized word prefix (`"buf"`), or `undefined` when empty or invalid. */
export function normalizePalettePrefix(prefix: string | undefined): string | undefined {
  if (prefix === undefined) return undefined;
  const trimmed = prefix.trim().toLowerCase();
  if (trimmed === "" || /\s/.test(trimmed) || /^[>:@#]/.test(trimmed)) return undefined;
  return trimmed;
}

/** Resolves a provider's current items safely so a buggy callback never crashes the palette. */
export function resolveProviderItems(provider: PaletteProvider): readonly PaletteProviderItem[] {
  if (typeof provider.items !== "function") return provider.items;
  try {
    return provider.items();
  } catch {
    return [];
  }
}

/** Per-window registry of self-registered command palette providers (UI-2085). */
export class PaletteProviderRegistry {
  #entries: PaletteProvider[] = [];
  readonly #listeners = new Set<() => void>();
  readonly #unsubscribes = new Map<PaletteProvider, () => void>();
  #projection: readonly PaletteProvider[] | undefined;

  /** Registers `provider`; returns the function that removes it. */
  register(provider: PaletteProvider): () => void {
    this.#entries = [...this.#entries, provider];
    const unsubscribe = provider.subscribe?.(() => this.#changed());
    if (unsubscribe !== undefined) {
      this.#unsubscribes.set(provider, unsubscribe);
    }
    this.#changed();
    return () => {
      if (!this.#entries.includes(provider)) return;
      this.#entries = this.#entries.filter((entry) => entry !== provider);
      this.#unsubscribes.get(provider)?.();
      this.#unsubscribes.delete(provider);
      this.#changed();
    };
  }

  /** Registered providers in registration order, newest registration of each `id` winning. */
  list(): readonly PaletteProvider[] {
    if (this.#projection !== undefined) return this.#projection;
    const seen = new Set<string>();
    const providers: PaletteProvider[] = [];
    for (const provider of [...this.#entries].reverse()) {
      if (!seen.has(provider.id)) {
        seen.add(provider.id);
        providers.push(provider);
      }
    }
    providers.reverse();
    this.#projection = Object.freeze(providers);
    return this.#projection;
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
