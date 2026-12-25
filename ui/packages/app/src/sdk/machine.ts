/**
 * Which machine a window is on (UI-1890): its own daemon's, or another one named by `?machine=<name>`, which that
 * daemon passes it through to. The address says it, so a reload, a bookmark and a second window keep it.
 */

import { windowKey } from "./window-store.ts";

const PARAMETER = "machine";

/** Whether the window's list of machines is open. */
export const MACHINES = windowKey<boolean>("machines", false);

/** The machine named by the query `search`; `undefined` for the daemon's own. */
export function machineOf(search: string): string | undefined {
  const name = new URLSearchParams(search).get(PARAMETER)?.trim();
  return name === undefined || name === "" ? undefined : name;
}

/** `path` on `machine`; a path of this origin, with its own query and fragment. */
export function onMachine(path: string, machine: string | undefined): string {
  if (machine === undefined) return path;
  const url = new URL(path, "http://omfp.invalid");
  url.searchParams.set(PARAMETER, machine);
  return url.pathname + url.search + url.hash;
}

/** What is about this device rather than about a machine. */
const SHARED = ["omfp.colorScheme"];

/** `storage` with a place of its own for `machine`: ids, open files and drafts of one machine mean nothing on another. */
export function machineStorage<S extends Pick<Storage, "getItem" | "setItem" | "removeItem">>(
  storage: S,
  machine: string | undefined,
): Pick<Storage, "getItem" | "setItem" | "removeItem"> {
  if (machine === undefined) return storage;
  const own = (key: string) => (SHARED.includes(key) ? key : `machine/${machine}/${key}`);
  return {
    getItem: (key) => storage.getItem(own(key)),
    setItem: (key, value) => storage.setItem(own(key), value),
    removeItem: (key) => storage.removeItem(own(key)),
  };
}
