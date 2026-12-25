/**
 * Opening a pairing link (UI-2000): `#pair=<code>` is taken off the address bar and exchanged for a key of this app's
 * own, which then serves as its access token.
 */
import { decode } from "@omfp/core";
import { PAIR_PATH, Paired } from "@omfp/protocol";
import { fragmentParameters } from "./token.ts";

/** Where this app keeps its id on the server, beside the key. */
export const APP_ID_KEY = "omfp.app";

/** The code of a pairing link, once: a reload must not spend it again. */
export function takePairing(page: {
  readonly location: Pick<Location, "hash" | "pathname" | "search">;
  readonly history: Pick<History, "replaceState">;
}): string | undefined {
  const { location } = page;
  const all = fragmentParameters(location.hash);
  const rest = all.filter((parameter) => !parameter.startsWith("pair="));
  if (rest.length === all.length) return undefined;
  const fragment = rest.length === 0 ? "" : `#${rest.join("&")}`;
  page.history.replaceState(null, "", `${location.pathname}${location.search}${fragment}`);
  const code = all.find((parameter) => parameter.startsWith("pair="))?.slice("pair=".length);
  return code === undefined || code === "" ? undefined : code;
}

/** What the server's list of apps calls this one. */
export function appName(userAgent: string): string {
  const device = /iPhone|iPad|Android|Macintosh|Windows|Linux/.exec(userAgent)?.[0] ?? "Device";
  const browser = /Electron|Firefox|Edg|Chrome|Safari/.exec(userAgent)?.[0];
  const app = browser === undefined ? "omfp" : browser === "Edg" ? "Edge" : browser;
  return `${device === "Macintosh" ? "Mac" : device} (${app})`;
}

export type PairingResult =
  /** `id`: what the server calls this app, to take the key back by. */
  | { readonly kind: "paired"; readonly id: string; readonly key: string }
  /** `message`: the server's own words, when it gave any. */
  | { readonly kind: "failed"; readonly message: string | undefined };

const Refusal = decode.struct({ message: decode.str });

export async function redeem(
  code: string,
  name: string,
  post: (path: string, init: RequestInit) => Promise<Response>,
): Promise<PairingResult> {
  try {
    const response = await post(PAIR_PATH, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name }),
    });
    const body: unknown = await response.json();
    if (response.ok) {
      const { id, key } = Paired(body);
      return { kind: "paired", id, key };
    }
    return { kind: "failed", message: decode.decodeOrUndefined(Refusal, body)?.message };
  } catch {
    // Offline, or a sign-in page in front of the server answered instead: the screen says what to do.
    return { kind: "failed", message: undefined };
  }
}
