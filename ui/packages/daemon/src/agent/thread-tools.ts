/**
 * How an agent organises chats from inside one (AGT-557): `thread_list`, `thread_create`, `thread_rename` and
 * `thread_move`, the same tools for Pi and for native agents with OMFP tools. Each defaults to the calling thread's
 * context and goes through the protocol as its agent, so the daemon's own checks decide. Renaming or moving the
 * calling thread is safe in the middle of its turn: the daemon moves it once the turn settled (DMN-2126).
 */
import { decode } from "@omfp/core";
import { type Static, type TSchema, Type } from "typebox";
import { Check } from "typebox/value";
import { RpcFailure } from "../rpc.ts";

/** The longest title an agent sets (DMN-1024). */
const MAX_TITLE = 200;
/** The most threads `thread_list` shows of one workspace. */
const MAX_LISTED = 50;

const { arrayOf, num, optional, str, struct } = decode;
const Workspaces = struct({ workspaces: arrayOf(struct({ id: str, name: str, path: str })) });
const Threads = struct({ threads: arrayOf(struct({ id: str, title: str, workspaceId: str, position: num })) });
const Created = struct({
  id: str,
  title: str,
  harness: optional(struct({ id: str })),
});

const exact = { additionalProperties: false } as const;
const workspace = Type.String({ minLength: 1, maxLength: 512, description: "The workspace's name or id." });
const threadId = Type.Optional(
  Type.String({ minLength: 1, maxLength: 64, description: "The thread's id from thread_list. Default: this thread." }),
);
const list = Type.Object({ workspace: Type.Optional(workspace) }, exact);
const create = Type.Object(
  {
    prompt: Type.String({ minLength: 1, description: "The opening message for the new thread." }),
    title: Type.Optional(Type.String({ minLength: 1, maxLength: MAX_TITLE, description: "Optional short title." })),
    workspace: Type.Optional(workspace),
  },
  exact,
);
const rename = Type.Object(
  { title: Type.String({ minLength: 1, maxLength: MAX_TITLE, description: "The new title." }), threadId },
  exact,
);
const move = Type.Object({ workspace, threadId }, exact);

export const threadTools = [
  {
    name: "thread_list",
    label: "List threads",
    description:
      "List the user's workspaces and the unarchived threads (chats) in each, in sidebar order, with the ids thread_create, thread_rename and thread_move take. `thread` is this thread's id. Name a workspace to see only that one.",
    parameters: list,
  },
  {
    name: "thread_create",
    label: "Create thread",
    description:
      "Start a new OMFP thread in this workspace (or a named workspace) with an opening prompt. Keeps the same intelligence tier (frontier stays frontier). Use this instead of shell commands when the user asks to start a new thread.",
    parameters: create,
  },
  {
    name: "thread_rename",
    label: "Rename thread",
    description: "Rename this thread, or another one by its id, when the user asks for it.",
    parameters: rename,
  },
  {
    name: "thread_move",
    label: "Move thread",
    description:
      "Move this thread, or another one by its id, to the top of an existing workspace when the user asks for it. The conversation stays. From then on the thread's agent works in that workspace's folder. This thread moves once your current turn ends, so finish the turn. Another thread must be idle.",
    parameters: move,
  },
] as const;
export type ThreadTool = (typeof threadTools)[number]["name"];
export function isThreadTool(name: string): name is ThreadTool {
  return threadTools.some((tool) => tool.name === name);
}

/** Calls a protocol method as the thread's agent. */
export type CallAsAgent = (method: string, params: unknown) => Promise<unknown>;

function checked<T extends TSchema>(schema: T, args: unknown): Static<T> {
  if (Check(schema, args)) return args;
  throw new RpcFailure("bad_request", "The tool did not accept these arguments. Nothing changed. Check its schema.");
}

/** Runs the tool `name` for the thread `own`; answers the JSON the model reads. */
export async function runThreadTool(
  name: ThreadTool,
  args: unknown,
  own: string,
  call: CallAsAgent,
): Promise<Readonly<Record<string, unknown>>> {
  if (name === "thread_rename") {
    const { title: raw, threadId = own } = checked(rename, args);
    const title = raw.trim();
    if (title === "") throw new RpcFailure("bad_request", "The title is blank. Nothing changed. Give it a word.");
    await call("threads.update", { threadId, title });
    return { threadId, title };
  }
  const wanted =
    name === "thread_list"
      ? checked(list, args)
      : name === "thread_create"
        ? checked(create, args)
        : checked(move, args);
  const { workspaces } = Workspaces(await call("workspaces.list", {}));
  const { threads } = Threads(await call("threads.list", {}));
  /** By id, else by name: exact first, then in any letter case when only one matches. */
  const find = (named: string) => {
    const same = workspaces.filter(({ name }) => name.toLowerCase() === named.trim().toLowerCase());
    const found =
      workspaces.find(({ id }) => id === named) ??
      workspaces.find(({ name }) => name === named) ??
      (same.length === 1 ? same[0] : undefined);
    if (found) return found;
    throw new RpcFailure(
      "not_found",
      `There is no workspace ${JSON.stringify(named)}. Nothing changed. The workspaces are ${workspaces.map(({ name }) => name).join(", ")}.`,
    );
  };
  const inside = (workspaceId: string) =>
    threads.filter((thread) => thread.workspaceId === workspaceId).sort((a, b) => a.position - b.position);
  if (name === "thread_list") {
    const shown = wanted.workspace === undefined ? workspaces : [find(wanted.workspace)];
    return {
      thread: own,
      workspaces: shown.map(({ id, name, path }) => {
        const all = inside(id);
        return {
          id,
          name,
          path,
          threads: all.slice(0, MAX_LISTED).map(({ id, title }) => ({ id, title })),
          ...(all.length > MAX_LISTED && { more: all.length - MAX_LISTED }),
        };
      }),
    };
  }
  if (name === "thread_create") {
    const { prompt: rawPrompt, title: rawTitle, workspace: named } = wanted as Static<typeof create>;
    const prompt = rawPrompt.trim();
    if (prompt === "") throw new RpcFailure("bad_request", "The prompt is blank. Nothing changed. Give it a message.");
    const title = rawTitle?.trim();
    const ownWorkspaceId = threads.find((thread) => thread.id === own)?.workspaceId;
    const target =
      named !== undefined
        ? find(named)
        : (workspaces.find(({ id }) => id === ownWorkspaceId) ??
          (() => {
            throw new RpcFailure("not_found", "Could not determine this thread's workspace. Nothing changed.");
          })());
    const created = Created(
      await call("threads.create", {
        workspace: { id: target.id },
        prompt,
        ...(title ? { title } : {}),
      }),
    );
    return {
      threadId: created.id,
      title: created.title,
      workspace: { id: target.id, name: target.name, path: target.path },
      ...(created.harness ? { harness: created.harness.id } : {}),
    };
  }
  const { workspace: named, threadId = own } = wanted as Static<typeof move>;
  const target = find(named);
  const beforeId = inside(target.id).find(({ id }) => id !== threadId)?.id;
  const there = threads.some((thread) => thread.id === threadId && thread.workspaceId === target.id);
  await call("threads.reorder", { threadId, workspaceId: target.id, ...(beforeId !== undefined && { beforeId }) });
  return {
    threadId,
    workspace: { id: target.id, name: target.name, path: target.path },
    moves: threadId === own && !there ? "when this turn ends" : "done",
  };
}
