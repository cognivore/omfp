/** PRT-654, PRT-759, DMN-1803, DMN-1806, DMN-2146. Only a local window can read the inbox, send a draft, query peer catalogs or start a handoff. */
import { lstatSync, realpathSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { decode } from "@omfp/core";
import {
  BuddyReceive,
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
import {
  type BuddyPeer,
  buddies,
  deliverBuddyHandoff,
  fetchBuddyModels,
  fetchBuddyProfiles,
  matchPeerWorkspace,
  projectSlug,
} from "../handoff/buddy.ts";
import { type ChatSnapshot, type RemoteChat, remoteChatPayload } from "../handoff/chat.ts";
import { type Draft, deliveredWithoutLink, expires, Mailbox, unavailable } from "../handoff/mailbox.ts";
import {
  archivedHandoffInfo,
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
import type { WorkspaceRuntime } from "../kernel/workspaces.ts";
import type { NativeModels } from "../native/models.ts";
import { machine } from "../native/profiles.ts";
import { reasonOf } from "../operator.ts";
import { createModelRuntime, usableModels } from "../pi/models.ts";
import { RpcFailure } from "../rpc.ts";
import { systemClock } from "./jobs/clock.ts";
import { cancelRetry } from "./threads/retries.ts";
import { createWorkspace } from "./workspaces.ts";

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
  const currentDir = (path: string) => {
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
  const current = (link: Pairing, workspaceId: string) => {
    const path = k.workspaces.get(workspaceId)?.path;
    return path === link.workspace && currentDir(path);
  };
  const loadBuddies = () => {
    const archived = archivedHandoffInfo(configDir);
    return buddies(configDir, archived.nodes, archived.origins);
  };
  const buddyAsPairing = (peer: BuddyPeer, ws: WorkspaceRuntime): Pairing =>
    Object.freeze({
      local: peer.local,
      workspace: ws.path,
      ...(peer.archived && { archived: true as const }),
      peer: Object.freeze({ node: peer.node, project: projectSlug(basename(ws.path), ws.name), origin: peer.origin }),
      endpoint: peer.endpoints[0] ?? peer.origin,
      revision: peer.revision,
      token: "",
      outgoing: "",
    });
  const directRevision = (workspaceId: string) => stamp(epoch, "buddy-direct", workspaceId);
  function connection(workspaceId: string, revision: string, links = paired(configDir)) {
    const found = links.find((l) => l.revision === revision && current(l, workspaceId));
    if (found) return found;
    const ws = k.workspaces.get(workspaceId);
    if (!ws || !currentDir(ws.path)) return undefined;
    const peer = loadBuddies().find((b) => b.revision === revision);
    return peer ? buddyAsPairing(peer, ws) : undefined;
  }
  function source({ workspaceId, threadId }: decode.Of<typeof ChatSource>) {
    if (k.threads.get(threadId)?.row.workspaceId !== workspaceId) unavailable();
    const ws = k.workspaces.get(workspaceId);
    if (!ws) unavailable();
    const links = paired(configDir).filter((l) => current(l, workspaceId));
    return { ws, links };
  }
  function unpairedBuddies(ws: WorkspaceRuntime, links: readonly Pairing[]): readonly BuddyPeer[] {
    if (!currentDir(ws.path)) return [];
    const coveredOrigins = new Set<string>();
    const coveredNodes = new Set<string>();
    for (const link of links) {
      coveredOrigins.add(link.peer.origin);
      coveredOrigins.add(link.endpoint);
      coveredNodes.add(link.peer.node.toLowerCase());
    }
    return loadBuddies().filter(
      (b) =>
        !b.archived &&
        !coveredOrigins.has(b.origin) &&
        !b.endpoints.some((ep) => coveredOrigins.has(ep)) &&
        !coveredNodes.has(b.node.toLowerCase()),
    );
  }
  function workspaceFor(link: Pairing) {
    const workspace = k.workspaces.list().find((w) => w.path === link.workspace);
    if (!workspace || !current(link, workspace.id)) unavailable();
    return workspace;
  }
  const offer = (link: Pairing, workspaceId: string) => stamp(epoch, "send", workspaceId, link.revision);
  const buddyOffer = (peer: BuddyPeer, workspaceId: string) => stamp(epoch, "buddy-send", workspaceId, peer.revision);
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
    const { ws, links } = source(request);
    const allBuddies = loadBuddies();
    const project = projectSlug(basename(ws.path), ws.name);
    const targets = [
      ...links
        .filter((link) => !link.archived)
        .map((link) => ({ ...link.peer, offer: offer(link, request.workspaceId) })),
      ...unpairedBuddies(ws, links).map((peer) => ({
        node: peer.node,
        project,
        origin: peer.origin,
        offer: buddyOffer(peer, request.workspaceId),
      })),
    ].slice(0, 32);
    return HandoffIndex({
      targets,
      links: box.links(request.workspaceId, request.threadId).flatMap(({ id, revision, state, at }) => {
        const link = links.find((l) => l.revision === revision);
        if (link) return [{ ...link.peer, id, at, side: state }];
        const peer = allBuddies.find((b) => b.revision === revision);
        return peer ? [{ node: peer.node, project, origin: peer.origin, id, at, side: state }] : [];
      }),
    });
  });
  k.methods.define("handoffs.peer_profiles", async (raw, call) => {
    const req = input(call, PeerProfilesQuery, raw);
    const { ws, links } = source(req);
    const link = links.find((l) => !l.archived && offer(l, req.workspaceId) === req.offer);
    if (link) {
      const catalog = await fetchPeerProfiles(link);
      return PeerProfiles(catalog);
    }
    const peer = unpairedBuddies(ws, links).find((b) => buddyOffer(b, req.workspaceId) === req.offer);
    if (peer) {
      const catalog = await fetchBuddyProfiles(peer, basename(ws.path), ws.name);
      return PeerProfiles(catalog);
    }
    throw new RpcFailure("conflict", "The pairing changed. Refresh the destinations and choose again.");
  });
  k.methods.define("handoffs.peer_models", async (raw, call) => {
    const req = input(call, PeerModelsQuery, raw);
    const { ws, links } = source(req);
    const link = links.find((l) => !l.archived && offer(l, req.workspaceId) === req.offer);
    if (link) {
      const catalog = await fetchPeerModels(link, req.profile);
      return PeerModels(catalog);
    }
    const peer = unpairedBuddies(ws, links).find((b) => buddyOffer(b, req.workspaceId) === req.offer);
    if (peer) {
      const catalog = await fetchBuddyModels(peer, basename(ws.path), ws.name, req.profile);
      return PeerModels(catalog);
    }
    throw new RpcFailure("conflict", "The pairing changed. Refresh the destinations and choose again.");
  });
  let active = 0;
  k.methods.define("handoffs.send", async (raw, call) => {
    const req = input(call, SendDraft, raw);
    const { workspaceId, threadId, id, prompt } = req;
    const { ws, links } = source(req);
    const link = links.find((l) => !l.archived && offer(l, workspaceId) === req.offer);
    const peer = link ? undefined : unpairedBuddies(ws, links).find((b) => buddyOffer(b, workspaceId) === req.offer);
    const pairRecord = link ?? (peer ? buddyAsPairing(peer, ws) : undefined);
    if (!pairRecord)
      throw new RpcFailure(
        "conflict",
        "The pairing changed. Nothing was sent. Refresh the destinations and choose again.",
      );
    if (active >= 16)
      throw new RpcFailure("limit_reached", "Too many handoffs are in flight. Nothing was sent. Try again shortly.");
    const record = (state: "sending" | "sent") => box.record(pairRecord, workspaceId, id, prompt, { threadId, state });
    let startedThreadId: string | undefined;
    if (!record("sending")) {
      active++;
      try {
        if (link) {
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
        } else if (peer) {
          if (req.profile !== undefined) cancelRetry(k, threadId);
          const remoteChat =
            req.profile !== undefined && req.context === "chat"
              ? remoteChatPayload(await snapshot(threadId))
              : undefined;
          const receipt = await deliverBuddyHandoff(peer, {
            id,
            project: pairRecord.peer.project,
            workspaceFolder: basename(ws.path),
            workspaceName: ws.name,
            prompt,
            ...(req.profile !== undefined && { profile: req.profile }),
            ...(req.access !== undefined && { access: req.access }),
            ...(req.model !== undefined && { model: req.model }),
            ...(req.thinkingLevel !== undefined && { thinkingLevel: req.thinkingLevel }),
            ...(remoteChat !== undefined && { remoteChat }),
          });
          startedThreadId = receipt.threadId;
        }
      } finally {
        active--;
      }
      record("sent");
      if (!connection(workspaceId, pairRecord.revision) || k.threads.get(threadId)?.row.workspaceId !== workspaceId)
        deliveredWithoutLink();
    }
    return HandoffRef({
      id,
      ...(req.profile !== undefined && { started: true }),
      ...(startedThreadId !== undefined && { threadId: startedThreadId }),
    });
  });
  k.methods.define("handoffs.buddy_receive", async (raw, call) => {
    const req = input(call, BuddyReceive, raw);
    const existingWorkspaces = k.workspaces.list().filter((w) => currentDir(w.path));
    let workspace = matchPeerWorkspace(existingWorkspaces, req.workspaceFolder, req.workspaceName);
    let createdWorkspace: WorkspaceRuntime | undefined;
    if (!workspace) {
      createdWorkspace = createWorkspace(k, { name: req.workspaceFolder });
      const desired = req.workspaceName?.trim();
      if (desired && desired !== createdWorkspace.name && !k.workspaces.list().some((w) => w.name === desired)) {
        k.workspaces.rename(createdWorkspace.id, desired);
      }
      workspace = createdWorkspace;
    }
    const rollbackWorkspace = () => {
      if (createdWorkspace && !k.threads.list().some((t) => t.row.workspaceId === createdWorkspace.id)) {
        k.workspaces.remove(createdWorkspace.id);
        rmSync(createdWorkspace.path, { recursive: true, force: true });
      }
    };
    const matchedBuddy = loadBuddies().find(
      (b) =>
        (req.fromOrigin !== undefined && (b.origin === req.fromOrigin || b.endpoints.includes(req.fromOrigin))) ||
        b.node.toLowerCase() === req.fromNode.toLowerCase(),
    );
    const receiveLink: Pairing = matchedBuddy
      ? buddyAsPairing(matchedBuddy, workspace)
      : Object.freeze({
          local: "local",
          workspace: workspace.path,
          peer: Object.freeze({
            node: req.fromNode,
            project: req.project,
            origin: req.fromOrigin ?? "http://127.0.0.1",
          }),
          endpoint: req.fromOrigin ?? "http://127.0.0.1",
          revision: directRevision(workspace.id),
          token: "",
          outgoing: "",
        });
    try {
      if (req.profile === undefined) {
        box.record(receiveLink, workspace.id, req.id, req.prompt);
        return HandoffRef({ id: req.id });
      }
      const existing = box.existingReceived(receiveLink, workspace.id, req.id, req.prompt);
      if (existing) return HandoffRef({ id: req.id, started: true, threadId: existing });
      const remoteChat: RemoteChat | undefined =
        req.record !== undefined
          ? {
              record: req.record,
              title: req.chatTitle ?? "",
              id: req.chatThreadId ?? req.id,
              working: req.chatWorking ?? false,
              text: req.chatSpoken ?? "",
              shortened: req.chatShortened ?? false,
            }
          : undefined;
      const created = await startRemote({
        workspaceId: workspace.id,
        profile: req.profile,
        access: req.access ?? "full",
        prompt: req.prompt,
        ...(req.model !== undefined && { model: req.model }),
        ...(req.thinkingLevel !== undefined && { thinkingLevel: req.thinkingLevel }),
        ...(remoteChat !== undefined && { remoteChat }),
        fromNode: req.fromNode,
        admit: () => ({
          attach: (threadId) => box.recordReceived(receiveLink, workspace.id, req.id, req.prompt, threadId),
          rollback: (threadId) => box.rollbackReceived(req.id, threadId),
        }),
      });
      return HandoffRef({ id: req.id, started: true, threadId: created.id });
    } catch (error) {
      rollbackWorkspace();
      throw error;
    }
  });
  const empty = decode.exact(decode.struct({}));
  k.methods.define("handoffs.inbox", (raw, call) => {
    input(call, empty, raw);
    const links = paired(configDir);
    const activeBuddies = loadBuddies().filter((b) => !b.archived);
    const pending = box.pending().flatMap(({ id, revision, workspaceId, at }) => {
      const link = connection(workspaceId, revision, links);
      return link ? [{ id, node: link.peer.node, project: link.peer.project, workspaceId, at }] : [];
    });
    return HandoffInbox({
      paired: links.some((l) => !l.archived) || activeBuddies.length > 0 || pending.length > 0,
      pending,
    });
  });
  k.methods.define("handoffs.open", (raw, call) => {
    const { id } = input(call, HandoffRef, raw);
    const row = box.get(id);
    if (!row || row.state === "closed") unavailable();
    const { workspaceId } = row;
    const link = connection(workspaceId, row.revision);
    if (!link) {
      if (
        row.state === "received" &&
        row.revision === directRevision(workspaceId) &&
        k.threads.get(row.threadId)?.row.workspaceId === workspaceId
      )
        return OpenHandoff({ kind: "thread", id, workspaceId, threadId: row.threadId });
      unavailable();
    }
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
