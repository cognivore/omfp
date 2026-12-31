/** Browser destinations and temporary sign-in steps (UI-2192). Only a page can supply searchable text. */
export type BrowserLocation = Readonly<{
  kind: "page" | "sign-in" | "authorization" | "callback";
  url: string;
  host: string;
}>;

/** Keep the real host visible during sign-in without handing a one-use URL back to a web view. */
export function browserLocation(raw: string): BrowserLocation | undefined {
  if (!URL.canParse(raw)) return undefined;
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
  const { pathname, searchParams: params, host } = url;
  if (pathname === "/.aaa/callback" || (pathname.endsWith("/callback") && params.has("code") && params.has("state"))) {
    return Object.freeze({ kind: "callback", url: `${url.origin}/`, host });
  }
  if (pathname === "/.aaa/login") {
    return Object.freeze({ kind: "sign-in", url: `${url.origin}/`, host });
  }
  if (
    (pathname === "/" || pathname === "/authorize") &&
    params.has("state") &&
    params.has("client") &&
    params.has("challenge")
  ) {
    return Object.freeze({ kind: "authorization", url: `${url.origin}/`, host });
  }
  return Object.freeze({ kind: "page", url: url.href, host });
}
