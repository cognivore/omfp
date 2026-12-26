/**
 * Daemon-served user fonts (DMN-2092): validates local `.woff2`/`.woff`/`.ttf`/`.otf` files declared under
 * `ui.fonts.faces`, hashes their contents so each served file gets a content-addressed immutable URL under
 * `/user-fonts/<hash>.<ext>`, and renders `/user-fonts.css` with their `@font-face` rules and `--omfp-font-*`
 * overrides so both desktop windows and remote phones paint with custom fonts on every theme.
 */

import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import type { FontFaceSetting, FontSettings } from "@omfp/protocol";

/** Largest user font file accepted, in bytes (fits full Unicode faces such as PragmataPro). */
export const MAX_FONT_BYTES = 20 * 1024 * 1024;

const FORMATS: Readonly<Record<string, { readonly mime: string; readonly format: string }>> = {
  ".woff2": { mime: "font/woff2", format: "woff2" },
  ".woff": { mime: "font/woff", format: "woff" },
  ".ttf": { mime: "font/ttf", format: "truetype" },
  ".otf": { mime: "font/otf", format: "opentype" },
};

const FONT_ROLES = ["prose", "ui", "code", "sans"] as const;
const SERVED_ID = /^[0-9a-f]{16}\.(?:woff2|woff|ttf|otf)$/;
const UNSAFE_CSS = /[\0\r\n{};]|<\/|\/\*|\*\//;

interface CachedFile {
  readonly mtimeMs: number;
  readonly size: number;
  readonly id: string;
  readonly mime: string;
  readonly format: string;
}

export interface ServedFont {
  readonly path: string;
  readonly mime: string;
}

/** Whether `bytes` begins with a valid font signature for `ext`. */
export function hasFontMagic(ext: string, bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const b0 = bytes[0] ?? 0;
  const b1 = bytes[1] ?? 0;
  const b2 = bytes[2] ?? 0;
  const b3 = bytes[3] ?? 0;
  const tag = String.fromCharCode(b0, b1, b2, b3);
  if (ext === ".woff2") return tag === "wOF2";
  if (ext === ".woff") return tag === "wOFF";
  if (ext === ".ttf")
    return (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) || tag === "true" || tag === "ttcf";
  if (ext === ".otf")
    return tag === "OTTO" || (b0 === 0x00 && b1 === 0x01 && b2 === 0x00 && b3 === 0x00) || tag === "ttcf";
  return false;
}

/** Resolves a declared face `src` on the daemon host; `undefined` when relative without a config folder or escaping it. */
export function resolveFontPath(src: string, configDir: string | undefined): string | undefined {
  if (src.startsWith("~/")) return join(homedir(), src.slice(2));
  if (isAbsolute(src)) return resolve(src);
  if (configDir === undefined) return undefined;
  const root = resolve(configDir, "fonts");
  const full = resolve(root, src);
  const rel = relative(root, full);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return undefined;
  return full;
}

/** Formats the CSS `@font-face` rules for resolved `faces` (entries with a valid `/user-fonts/` `url`). */
export function formatFontFaces(faces: readonly FontFaceSetting[] | null | undefined): string {
  if (faces == null || faces.length === 0) return "";
  const rules: string[] = [];
  for (const face of faces) {
    const url = face.url;
    if (typeof url !== "string" || !url.startsWith("/user-fonts/")) continue;
    const id = url.slice("/user-fonts/".length);
    if (!SERVED_ID.test(id)) continue;
    const meta = FORMATS[extname(id).toLowerCase()];
    if (meta === undefined) continue;
    const lines = [
      `  font-family: ${JSON.stringify(face.family)};`,
      `  src: url(${JSON.stringify(url)}) format(${JSON.stringify(meta.format)});`,
      `  font-display: ${face.display ?? "swap"};`,
    ];
    if (face.weight != null) lines.push(`  font-weight: ${face.weight};`);
    if (face.style != null) lines.push(`  font-style: ${face.style};`);
    if (face.stretch != null) lines.push(`  font-stretch: ${face.stretch};`);
    if (face.sizeAdjust != null) lines.push(`  size-adjust: ${face.sizeAdjust};`);
    if (face.unicodeRange != null) lines.push(`  unicode-range: ${face.unicodeRange};`);
    rules.push(`@font-face {\n${lines.join("\n")}\n}`);
  }
  return rules.join("\n\n");
}

/** Renders `/user-fonts.css`: `@font-face` rules plus unlayered `:root` `--omfp-font-*` overrides for first paint. */
export function userFontsCss(fonts: FontSettings | null | undefined): string {
  if (fonts == null) return "";
  const blocks: string[] = [];
  const faces = formatFontFaces(fonts.faces);
  if (faces !== "") blocks.push(faces);
  const vars: string[] = [];
  for (const role of FONT_ROLES) {
    const value = fonts[role];
    if (typeof value === "string" && value.trim() !== "" && !UNSAFE_CSS.test(value)) {
      vars.push(`  --omfp-font-${role}: ${value.trim()};`);
    }
  }
  if (vars.length > 0) blocks.push(`:root {\n${vars.join("\n")}\n}`);
  return blocks.length === 0 ? "" : `${blocks.join("\n\n")}\n`;
}

/** Tracks declared user font files, caching hashes by `(path, mtimeMs, size)` and exposing only active files. */
export class FontRegistry {
  readonly #configDir: string | undefined;
  readonly #log: (message: string) => void;
  readonly #cache = new Map<string, CachedFile>();
  #served = new Map<string, ServedFont>();
  #urls = new Map<string, string>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(configDir: string | undefined, log: (message: string) => void) {
    this.#configDir = configDir;
    this.#log = log;
  }

  /** Serializes registry updates so concurrent reloads and HTTP requests see consistent snapshots. */
  sync(faces: readonly FontFaceSetting[] | null | undefined): Promise<boolean> {
    const run = this.#queue.then(() => this.#syncNow(faces));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  /** Attaches resolved `/user-fonts/<id>` URLs to a list of declared faces from the latest synced snapshot. */
  annotate(faces: readonly FontFaceSetting[] | null | undefined): FontFaceSetting[] | undefined {
    if (faces == null) return undefined;
    return faces.map((face) => {
      const url = this.#urls.get(face.src);
      return url === undefined ? { ...face } : { ...face, url };
    });
  }

  /** Looks up an active served font by its URL tail (`<hash>.<ext>`). */
  get(id: string): ServedFont | undefined {
    if (!SERVED_ID.test(id)) return undefined;
    return this.#served.get(id);
  }

  async #syncNow(faces: readonly FontFaceSetting[] | null | undefined): Promise<boolean> {
    const nextServed = new Map<string, ServedFont>();
    const nextUrls = new Map<string, string>();
    const seen = new Set<string>();
    for (const face of faces ?? []) {
      if (seen.has(face.src)) continue;
      seen.add(face.src);
      const entry = await this.#load(face.src);
      if (entry === undefined) continue;
      nextServed.set(entry.id, { path: entry.path, mime: entry.mime });
      nextUrls.set(face.src, `/user-fonts/${entry.id}`);
    }
    const changed = !sameEntries(this.#urls, nextUrls);
    this.#served = nextServed;
    this.#urls = nextUrls;
    return changed;
  }

  async #load(src: string): Promise<{ path: string; id: string; mime: string } | undefined> {
    const full = resolveFontPath(src, this.#configDir);
    if (full === undefined) {
      this.#log(`fonts: ${src}: cannot resolve relative font path without a config folder`);
      return undefined;
    }
    const ext = extname(full).toLowerCase();
    const meta = FORMATS[ext];
    if (meta === undefined) return undefined;
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(full);
    } catch (error) {
      this.#log(`fonts: ${src}: ${error instanceof Error ? error.message : String(error)}: ignored`);
      return undefined;
    }
    if (!info.isFile()) {
      this.#log(`fonts: ${src}: not a regular file: ignored`);
      return undefined;
    }
    if (info.size === 0 || info.size > MAX_FONT_BYTES) {
      this.#log(`fonts: ${src}: file size ${info.size} bytes out of bounds (1..${MAX_FONT_BYTES}): ignored`);
      return undefined;
    }
    const cached = this.#cache.get(full);
    if (cached !== undefined && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      return { path: full, id: cached.id, mime: cached.mime };
    }
    let bytes: Uint8Array;
    try {
      bytes = await readFile(full);
    } catch (error) {
      this.#log(`fonts: ${src}: ${error instanceof Error ? error.message : String(error)}: ignored`);
      return undefined;
    }
    if (!hasFontMagic(ext, bytes)) {
      this.#log(`fonts: ${src}: file header does not match ${ext}: ignored`);
      return undefined;
    }
    const digest = new Bun.CryptoHasher("sha256").update(bytes).digest("hex").slice(0, 16);
    const id = `${digest}${ext}`;
    this.#cache.set(full, { mtimeMs: info.mtimeMs, size: info.size, id, mime: meta.mime, format: meta.format });
    return { path: full, id, mime: meta.mime };
  }
}

function sameEntries(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    if (b.get(key) !== value) return false;
  }
  return true;
}
