/**
 * The omfp app for iPhone and iPad (UI-2030..UI-2032) keeps several servers, each in a page of its own that cannot
 * reach the others. It carries work between them by asking each page through `window.omfpApp`; a page only asks it to
 * open its own list of servers, or its form for starting work, where the user decides.
 *
 * Both sides may be older than the other: the app takes a page without `omfpApp` for one to update, and a page
 * without the app's message handler shows its own forms.
 */
import { CallError } from "@omfp/client";
import { decode } from "@omfp/core";
import { HarnessAccess, type HarnessOption, ServerList } from "@omfp/protocol";
import { daemonMessage, errorMessage, mayHaveRun } from "./actions.ts";
import { accountsOf, likelyProject, type Reached, within } from "./spread.ts";

const { exact, struct, optional, str } = decode;

export type AppRequest =
  | { readonly kind: "servers" }
  | {
      readonly kind: "work";
      readonly thread?: { readonly id: string; readonly title: string };
      readonly project?: string;
    };

/** Asks the app around this page; `undefined` in a browser or an app without several servers. */
export type AskApp = (request: AppRequest) => void;

export function appAround(page: object): AskApp | undefined {
  const handler = (page as { webkit?: { messageHandlers?: { omfp?: { postMessage(message: AppRequest): unknown } } } })
    .webkit?.messageHandlers?.omfp;
  return handler === undefined ? undefined : (request) => void handler.postMessage(request);
}

/** `null` is the server the page came from, else one paired with it (D-46). */
type On = string | null;

export type StartResult =
  | { readonly kind: "started"; readonly threadId: string }
  | { readonly kind: "unknown" }
  | { readonly kind: "failed"; readonly why: string };

/** What the app may ask a page. Arguments and answers are JSON. */
export interface PageForApp {
  readonly servers: () => Promise<{ readonly name: On; readonly away: boolean }[]>;
  /** `likely`: the project to choose for work from a project named `like`. */
  readonly projects: (
    on: On,
    like: string | null,
  ) => Promise<{ readonly projects: { readonly id: string; readonly name: string }[]; readonly likely: string | null }>;
  /** Those with full access first. */
  readonly accounts: (
    on: On,
    project: string,
  ) => Promise<{ readonly offer: string; readonly access: string; readonly label: string }[]>;
  /** The whole chat, as text for another page's `start`. */
  readonly chat: (threadId: string) => Promise<string>;
  readonly start: (request: unknown) => Promise<StartResult>;
  readonly open: (on: On, threadId: string) => Promise<void>;
  /** Takes back this app's key; whether the server confirmed that it opens nothing any more. */
  readonly leave: () => Promise<boolean>;
}

const Start = exact(
  struct({
    on: optional(str),
    project: str,
    offer: str,
    access: HarnessAccess,
    prompt: str,
    chat: optional(str),
  }),
);

export interface AppDoor {
  readonly reach: (server: string | undefined) => Reached;
  readonly carry: (threadId: string) => Promise<unknown>;
  readonly go: (server: string | undefined, threadId: string) => void;
  readonly label: (identity: HarnessOption["identity"]) => string;
  /** The id of this app's key, if it was paired. */
  readonly key: string | undefined;
  readonly silent: string;
  readonly answerMs?: number;
  readonly startMs?: number;
}

class Silent extends Error {}

export function pageForApp({
  reach,
  carry,
  go,
  label,
  key,
  silent,
  answerMs = 10_000,
  startMs = 60_000,
}: AppDoor): PageForApp {
  const ask = async <T>(on: string | null | undefined, run: (there: Reached) => Promise<T>): Promise<T> => {
    const there = reach(on ?? undefined);
    try {
      return await run(there);
    } finally {
      there.close();
    }
  };
  /** The app shows an error's message as it is. */
  const read = async <T>(on: string | null, run: (there: Reached) => Promise<T>): Promise<T> => {
    try {
      return await ask(on, (there) => within(run(there), answerMs, silent));
    } catch (error) {
      throw new Error(errorMessage(error));
    }
  };
  return {
    servers: () =>
      read(null, async ({ call }) => {
        const { servers } = ServerList(await call("servers.list", {}));
        return [{ name: null, away: false }, ...servers.map(({ name, state }) => ({ name, away: state !== "ready" }))];
      }),
    projects: (on, like) =>
      read(on, async ({ call }) => {
        const { workspaces } = await call("workspaces.list", {});
        return {
          projects: workspaces.map(({ id, name }) => ({ id, name })),
          likely: likelyProject(workspaces, like ?? undefined)?.id ?? null,
        };
      }),
    accounts: (on, project) =>
      read(on, async (there) =>
        (await accountsOf(there, project)).map(({ offer, identity }) => ({
          offer,
          access: identity.access,
          label: label(identity),
        })),
      ),
    chat: async (threadId) => {
      try {
        return JSON.stringify(await carry(threadId));
      } catch (error) {
        throw new Error(errorMessage(error));
      }
    },
    start: async (raw) => {
      const { on, project: workspaceId, offer, access, prompt, chat } = Start(raw);
      const request = { workspaceId, offer, access, prompt };
      try {
        const { id } = await ask(on, ({ call }) =>
          within(
            // The receiving server decodes the chat: it came from another one.
            chat === undefined
              ? call("harnesses.create", request)
              : call("harnesses.receive", { ...request, chat: JSON.parse(chat) }),
            startMs,
            new Silent(silent),
          ),
        );
        return { kind: "started", threadId: id };
      } catch (error) {
        return error instanceof Silent || mayHaveRun(error)
          ? { kind: "unknown" }
          : { kind: "failed", why: daemonMessage(error) };
      }
    },
    open: async (on, threadId) => go(on ?? undefined, threadId),
    leave: async () => {
      if (key === undefined) return false;
      const refused = (error: unknown) => error instanceof CallError && error.failure.kind === "closed";
      try {
        return await ask(null, ({ call }) =>
          within(
            // Taking the key back ends this very connection, perhaps before its answer: then the list, or being
            // refused, tells.
            call("access.remove", { id: key }).then(
              () => true,
              async (error: unknown) => {
                if (refused(error)) return true;
                const { apps } = await call("access.list", {});
                return apps.every(({ id }) => id !== key);
              },
            ),
            answerMs,
            silent,
          ),
        );
      } catch (error) {
        return refused(error);
      }
    },
  };
}
