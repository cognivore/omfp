/**
 * Starting work on several servers from one window (UI-2020..UI-2022). The window holds a connection to each and
 * carries what they need; the servers learn nothing of each other.
 */
import type { CarriedChat, HarnessOption, ThreadSummary, Workspace } from "@omfp/protocol";
import { decodeHarnesses } from "../vm/header.ts";
import type { SdkClient } from "./host.tsx";
import { windowKey } from "./window-store.ts";

/** The open form: with `threadId`, that chat may go along. */
export const SPREAD = windowKey<{ readonly threadId?: string } | undefined>("spread", undefined);

/** A connection to one server, for as long as the form is open. */
export interface Reached {
  readonly call: SdkClient["call"];
  readonly close: () => void;
}

export interface Work {
  readonly prompt: string;
  readonly chat: CarriedChat | undefined;
}

/** The project of the same name, else the only one: where two could be meant, the user says which. */
export function likelyProject(projects: readonly Pick<Workspace, "id" | "name">[], name: string | undefined) {
  const same = projects.filter((project) => project.name.toLowerCase() === name?.toLowerCase());
  return same.length === 1 ? same[0] : projects.length === 1 ? projects[0] : undefined;
}

/** The accounts of a project, those with full access first: work spread out runs without anybody to approve it. */
export async function accountsOf({ call }: Pick<Reached, "call">, workspaceId: string): Promise<HarnessOption[]> {
  const catalog = decodeHarnesses(await call("harnesses.list", { workspaceId }));
  if (catalog === undefined) throw new Error("This server's accounts could not be read. Update omfp there.");
  return [...catalog.profiles].sort(
    (a, b) => Number(b.identity.access === "full") - Number(a.identity.access === "full"),
  );
}

export function startThere(
  { call }: Pick<Reached, "call">,
  workspaceId: string,
  { offer, identity }: HarnessOption,
  { prompt, chat }: Work,
): Promise<ThreadSummary> {
  const request = { workspaceId, offer, access: identity.access, prompt };
  return chat === undefined ? call("harnesses.create", request) : call("harnesses.receive", { ...request, chat });
}

/** `asked`, or a failure after `ms`: a server that went away answers when it is back, which may be never. */
export async function within<T>(asked: Promise<T>, ms: number, why: string | Error): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(why instanceof Error ? why : new Error(why)), ms);
  });
  try {
    return await Promise.race([asked, late]);
  } finally {
    clearTimeout(timer);
  }
}
