/** PRT-654, DMN-1803, DMN-1806. Only a local window can read the inbox, send a draft, query peer catalogs or start a handoff. */
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { decode } from "@omfp/core";
import {
  ChatSource,
  DismissDraft,
  HandoffInbox,
  HandoffIndex,
  HandoffRef,
  type HarnessIdentity,
  OpenHandoff,
  PeerModels,
  PeerModelsQuery,
  PeerProfiles,
  PeerProfilesQuery,
  SendDraft,
  StartDraft,
  type ThreadSummary,
} from "@omfp/protocol";
import { type ChatSnapshot, type RemoteChat, remoteChatPayload } from "../handoff/chat.ts";
import { type Draft, deliveredWithoutLink, expires, Mailbox, unavailable } from "../handoff/mailbox.ts";
import {
  deliver,
  deliverStart,
  fetchPeerModels,
  fetchPeerProfiles,
  type Pairing,
  paired,
  pathName,
  receive,
  stamp,
} from "../handoff/pairing.ts";
import type { CallContext, KernelContext } from "../kernel/context.ts";
import { secret } from "../kernel/ids.ts";
import type { NativeModels } from "../native/models.ts";
import { machine } from "../native/profiles.ts";
import { reasonOf } from "../operator.ts";
import { createModelRuntime, usableModels } from "../pi/models.ts";
import { RpcFailure } from "../rpc.ts";
import { systemClock } from "./jobs/clock.ts";
import { cancelRetry } from "./threads/retries.ts";

/** Called after any wait for workspace defaults, immediately before synchronous thread creation. */
export type Admission = () => {
  readonly attach: (threadId: string) => void;
  readonly rollback: (threadId: string) => void;
};

export interface RemoteStartRequest {
  readonly workspaceId: string;
  readonly profile: string;
  readonly access: HarnessIdentity["access"];
  readonly prompt: string;
  readonly model?: string;
  readonly thinkingLevel?: string;
  readonly remoteChat?: RemoteChat;
  readonly fromNode: string;
  readonly admit: Admission;
}

export function installHandoffs(
  k: KernelContext,
  native: NativeModels,
  start: (request: decode.Of<typeof StartDraft>, call: CallContext, admit: Admission) => Promise<ThreadSummary>,
  startRemote: (request: RemoteStartRequest) => Promise<ThreadSummary>,
  snapshot: (threadId: string) => Promise<ChatSnapshot>,
) {
  const epoch = secret();
  const { configDir } = k.paths;
  const box = new Mailbox(k.store, k.options.clock ?? systemClock);
  k.onStop(() => box.close());
  function input<T>(call: CallContext, decoder: decode.Decoder<T>, raw: unknown): T {
    if (call.principal.kind !== "window")
      throw new RpcFailure("unauthorized", "Only a window can manage handoffs. Open the project in omfp.");
    const value = decode.decodeOrUndefined(decoder, raw);
    if (!value)
      throw new RpcFailure(
        "bad_request",
        "No handoff action was taken. Check the link, account and text, then try again.",
      );
    return value;
  }
  const current = (link: Pairing, workspaceId: string) => {
    const path = k.workspaces.get(workspaceId)?.path;
    if (path !== link.workspace) return false;
    try {
      return lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true && realpathSync(path) === path;
    } catch (cause) {
      // A detached checkout is absent from the eligible set, independently of other projects.
      const reason = reasonOf(cause);
      if (["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(reason)) return false;
      throw new RpcFailure(
        "conflict",
        "Cannot check a paired workspace. Check the disk and folder permissions, then reopen the inbox.",
        { reason },
      );
    }
  };
  function connection(workspaceId: string, revision: string, links = paired(configDir)) {
    return links.find((l) => l.revision === revision && current(l, workspaceId));
  }
  function source({ workspaceId, threadId }: decode.Of<typeof ChatSource>) {
    if (k.threads.get(threadId)?.row.workspaceId !== workspaceId) unavailable();
    return paired(configDir).filter((l) => current(l, workspaceId));
  }
  function workspaceFor(link: Pairing) {
    const workspace = k.workspaces.list().find((w) => w.path === link.workspace);
    if (!workspace || !current(link, workspace.id)) unavailable();
    return workspace;
  }
  const offer = (link: Pairing, workspaceId: string) => stamp(epoch, "send", workspaceId, link.revision);
  const grant = (draft: Draft) => stamp(epoch, "review", draft.id, draft.grantKey, draft.revision);
  function reviewed({ id, grant: key }: decode.Of<typeof DismissDraft>) {
    const d = box.get(id);
    if (d?.state !== "draft" || grant(d) !== key || !connection(d.workspaceId, d.revision)) unavailable();
    return d;
  }

  k.http.route(
    pathName,
    receive(configDir, {
      save: (link, id, prompt) => {
        const workspace = workspaceFor(link);
        box.record(link, workspace.id, id, prompt);
      },
      catalog: async (link) => {
        workspaceFor(link);
        const host = machine(configDir, link.workspace);
        return {
          pi: k.options.pi !== false,
          profiles: host.profiles.filter((p) => !p.archived).map((p) => p.binding.identity),
        };
      },
      models: async (link, profileId) => {
        workspaceFor(link);
        if (profileId === "pi") {
          if (k.options.pi === false) return { models: [] };
          await k.user.ready();
          const runtime = await createModelRuntime(join(k.paths.dataDir, "pi-agent"), k.user.registry.modelProviders);
          const listed = await usableModels(runtime);
          return {
            models: listed.map((m) => ({
              provider: m.provider,
              id: m.id,
              name: m.name,
              ...(m.description !== undefined && { description: m.description }),
              ...(m.thinkingLevels !== undefined && { thinkingLevels: [...m.thinkingLevels] }),
              ...(m.defaultThinkingLevel !== undefined && { defaultThinkingLevel: m.defaultThinkingLevel }),
              ...(m.isDefault !== undefined && { isDefault: m.isDefault }),
              ...(m.older !== undefined && { older: m.older }),
            })),
          };
        }
        const host = machine(configDir, link.workspace);
        const found = host.profiles.find((p) => !p.archived && p.binding.identity.id === profileId);
        if (!found) unavailable();
        const listed = await native.list(found, link.workspace);
        return {
          models: listed.map((m) => ({
            provider: m.provider,
            id: m.id,
            name: m.name,
            ...(m.description !== undefined && { description: m.description }),
            ...(m.thinkingLevels !== undefined && { thinkingLevels: [...m.thinkingLevels] }),
            ...(m.defaultThinkingLevel !== undefined && { defaultThinkingLevel: m.defaultThinkingLevel }),
            ...(m.isDefault !== undefined && { isDefault: m.isDefault }),
            ...(m.older !== undefined && { older: m.older }),
          })),
        };
      },
      start: async (link, msg) => {
        const workspace = workspaceFor(link);
        const existing = box.existingReceived(link, workspace.id, msg.id, msg.prompt);
        if (existing) return { threadId: existing };
        const remoteChat: RemoteChat | undefined =
          msg.record !== undefined
            ? {
                record: msg.record,
                title: msg.chatTitle ?? "",
                id: msg.chatThreadId ?? msg.id,
                working: msg.chatWorking ?? false,
                text: msg.chatSpoken ?? "",
                shortened: msg.chatShortened ?? false,
              }
            : undefined;
        const created = await startRemote({
          workspaceId: workspace.id,
          profile: msg.profile,
          access: msg.access,
          prompt: msg.prompt,
          ...(msg.model !== undefined && { model: msg.model }),
          ...(msg.thinkingLevel !== undefined && { thinkingLevel: msg.thinkingLevel }),
          ...(remoteChat !== undefined && { remoteChat }),
          fromNode: link.peer.node,
          admit: () => ({
            attach: (threadId) => box.recordReceived(link, workspace.id, msg.id, msg.prompt, threadId),
            rollback: (threadId) => box.rollbackReceived(msg.id, threadId),
          }),
        });
        return { threadId: created.id };
      },
    }),
  );

  k.methods.define("handoffs.list", (raw, call) => {
    const request = input(call, ChatSource, raw);
    const links = source(request);
    return HandoffIndex({
      targets: links
        .filter((link) => !link.archived)
        .map((link) => ({ ...link.peer, offer: offer(link, request.workspaceId) })),
      links: box.links(request.workspaceId, request.threadId).flatMap(({ id, revision, state, at }) => {
        const link = links.find((l) => l.revision === revision);
        return link ? [{ ...link.peer, id, at, side: state }] : [];
      }),
    });
  });
  k.methods.define("handoffs.peer_profiles", async (raw, call) => {
    const req = input(call, PeerProfilesQuery, raw);
    const link = source(req).find((l) => offer(l, req.workspaceId) === req.offer);
    if (!link) throw new RpcFailure("conflict", "The pairing changed. Refresh the destinations and choose again.");
    const catalog = await fetchPeerProfiles(link);
    return PeerProfiles(catalog);
  });
  k.methods.define("handoffs.peer_models", async (raw, call) => {
    const req = input(call, PeerModelsQuery, raw);
    const link = source(req).find((l) => offer(l, req.workspaceId) === req.offer);
    if (!link) throw new RpcFailure("conflict", "The pairing changed. Refresh the destinations and choose again.");
    const catalog = await fetchPeerModels(link, req.profile);
    return PeerModels(catalog);
  });
  let active = 0;
  k.methods.define("handoffs.send", async (raw, call) => {
    const req = input(call, SendDraft, raw);
    const { workspaceId, threadId, id, prompt } = req;
    const link = source(req).find((l) => !l.archived && offer(l, workspaceId) === req.offer);
    if (!link)
      throw new RpcFailure(
        "conflict",
        "The pairing changed. Nothing was sent. Refresh the destinations and choose again.",
      );
    if (active >= 16)
      throw new RpcFailure("limit_reached", "Too many handoffs are in flight. Nothing was sent. Try again shortly.");
    const record = (state: "sending" | "sent") => box.record(link, workspaceId, id, prompt, { threadId, state });
    let startedThreadId: string | undefined;
    if (!record("sending")) {
      active++;
      try {
        if (req.profile !== undefined) {
          // Its agent may be at work there even when the start is never confirmed (DMN-2108).
          cancelRetry(k, threadId);
          const remoteChat = req.context === "chat" ? remoteChatPayload(await snapshot(threadId)) : undefined;
          const receipt = await deliverStart(link, {
            id,
            prompt,
            profile: req.profile,
            access: req.access ?? "full",
            ...(req.model !== undefined && { model: req.model }),
            ...(req.thinkingLevel !== undefined && { thinkingLevel: req.thinkingLevel }),
            ...(remoteChat !== undefined && {
              record: remoteChat.record,
              chatTitle: remoteChat.title,
              chatThreadId: remoteChat.id,
              chatWorking: remoteChat.working,
              chatSpoken: remoteChat.text,
              chatShortened: remoteChat.shortened,
            }),
          });
          startedThreadId = receipt.threadId;
        } else {
          await deliver(link, id, prompt);
        }
      } finally {
        active--;
      }
      record("sent");
      if (!connection(workspaceId, link.revision) || k.threads.get(threadId)?.row.workspaceId !== workspaceId)
        deliveredWithoutLink();
    }
    return HandoffRef({
      id,
      ...(req.profile !== undefined && { started: true }),
      ...(startedThreadId !== undefined && { threadId: startedThreadId }),
    });
  });
  const empty = decode.exact(decode.struct({}));
  k.methods.define("handoffs.inbox", (raw, call) => {
    input(call, empty, raw);
    const links = paired(configDir);
    const pending = box.pending().flatMap(({ id, revision, workspaceId, at }) => {
      const link = connection(workspaceId, revision, links);
      return link ? [{ id, node: link.peer.node, project: link.peer.project, workspaceId, at }] : [];
    });
    return HandoffInbox({
      paired: links.some((l) => !l.archived) || pending.length > 0,
      pending,
    });
  });
  k.methods.define("handoffs.open", (raw, call) => {
    const { id } = input(call, HandoffRef, raw);
    const row = box.get(id);
    if (!row || row.state === "closed") unavailable();
    const { workspaceId } = row;
    const link = connection(workspaceId, row.revision);
    if (!link) unavailable();
    if (row.state === "draft")
      return OpenHandoff({
        kind: "draft",
        ...link.peer,
        id,
        workspaceId,
        prompt: row.prompt,
        grant: grant(row),
        expiresAt: expires(row),
      });
    if (k.threads.get(row.threadId)?.row.workspaceId !== workspaceId) unavailable();
    return OpenHandoff({ kind: "thread", id, workspaceId, threadId: row.threadId });
  });
  k.methods.define("handoffs.dismiss", (raw, call) => {
    const draft = reviewed(input(call, DismissDraft, raw));
    box.finish(draft, null);
    return HandoffRef({ id: draft.id });
  });
  k.methods.define("handoffs.start", (raw, call) => {
    const request = input(call, StartDraft, raw);
    if (reviewed(request).workspaceId !== request.workspaceId) unavailable();
    return start(request, call, () => {
      const draft = reviewed(request);
      return { attach: (threadId) => box.finish(draft, threadId), rollback: (threadId) => box.reopen(draft, threadId) };
    });
  });
}
