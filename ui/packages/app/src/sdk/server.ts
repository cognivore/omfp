/**
 * Which server a window is on (UI-2010): its own daemon's, or another one named by `?server=<name>`, which that
 * daemon passes it through to. The address says it, so a reload, a bookmark and a second window keep it.
 */

import { windowKey } from "./window-store.ts";

const PARAMETER = "server";

/** Whether the window's list of servers is open. */
export const SERVERS = windowKey<boolean>("servers", false);

/** The server named by the query `search`; `undefined` for the daemon's own. */
export function serverOf(search: string): string | undefined {
  const name = new URLSearchParams(search).get(PARAMETER)?.trim();
  return name === undefined || name === "" ? undefined : name;
}

/** `path` on `server`; a path of this origin, with its own query and fragment. */
export function onServer(path: string, server: string | undefined): string {
  if (server === undefined) return path;
  const url = new URL(path, "http://omfp.invalid");
  url.searchParams.set(PARAMETER, server);
  return url.pathname + url.search + url.hash;
}

/** What is about this device rather than about a server. */
const SHARED = ["omfp.colorScheme"];

/** `storage` with a place of its own for `server`: ids, open files and drafts of one server mean nothing on another. */
export function serverStorage<S extends Pick<Storage, "getItem" | "setItem" | "removeItem">>(
  storage: S,
  server: string | undefined,
): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  if (server === undefined) return storage;
  const own = (key: string) => (SHARED.includes(key) ? key : `server/${server}/${key}`);
  return {
    getItem: (key) => storage.getItem(own(key)),
    setItem: (key, value) => storage.setItem(own(key), value),
    removeItem: (key) => storage.removeItem(own(key)),
  };
}
