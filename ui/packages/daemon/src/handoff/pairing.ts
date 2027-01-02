/** DMN-1799. A project can exchange inert drafts, peer profiles/models, or direct handoffs in either direction. */
import { createHmac, randomUUID } from "node:crypto";
import { decode, isObject } from "@omfp/core";
import {
  HandoffId,
  HandoffText,
  HarnessAccess,
  HarnessIdentity,
  MachineOrigin,
  ModelId,
  Offer,
  PeerModel,
  ProfileName,
  ThinkingLevel,
} from "@omfp/protocol";
import { path, reasonOf, settings } from "../operator.ts";
import { bearer, endpoint, post } from "../peer/http.ts";
import { RpcFailure } from "../rpc.ts";

const { exact, where, struct, bounded, optional, oneOf, str, bool } = decode;
const version = where(decode.int, (n) => n === 1);
const Rule = exact(
  struct({
    workspace: path,
    project: ProfileName,
    node: ProfileName,
    origin: MachineOrigin,
    endpoint: optional(MachineOrigin),
    token: Offer,
    archived: optional(bool),
  }),
);
const Config = where(
  exact(
    struct({
      version,
      node: ProfileName,
      links: bounded(Rule, 32),
      archivedNodes: decode.optional(bounded(ProfileName, 32)),
    }),
  ),
  ({ node, links }) =>
    links.every((l) => l.node !== node) &&
    new Set(links.map((l) => l.token)).size === links.length &&
    new Set(links.map((l) => JSON.stringify([l.node, l.project]))).size === links.length,
);
export const stamp = (key: string, ...fields: readonly string[]) =>
  createHmac("sha256", key).update(JSON.stringify(fields)).digest("hex");

export function archivedHandoffInfo(dir: string | undefined): {
  readonly nodes: ReadonlySet<string>;
  readonly origins: ReadonlySet<string>;
} {
  try {
    const config = dir === undefined ? undefined : settings(dir, "handoffs.json", Config);
    const nodes = new Set<string>();
    const origins = new Set<string>();
    if (!config) return { nodes, origins };
    for (const node of config.archivedNodes ?? []) nodes.add(node.toLowerCase());
    for (const link of config.links) {
      if (link.archived === true || nodes.has(link.node.toLowerCase())) {
        origins.add(link.origin);
        if (link.endpoint !== undefined) origins.add(link.endpoint);
      }
    }
    return { nodes, origins };
  } catch {
    return { nodes: new Set(), origins: new Set() };
  }
}

export function paired(dir: string | undefined) {
  try {
    const config = dir === undefined ? undefined : settings(dir, "handoffs.json", Config);
    const archivedNodes = new Set(config?.archivedNodes ?? []);
    return Object.freeze(
      config?.links.map((rule) => {
        const { node, project, origin, workspace, token } = rule;
        const local = config.node;
        const key = (from: string, to: string) => stamp(token, "handoff/1", from, to, project);
        const archived = rule.archived === true || archivedNodes.has(node);
        return Object.freeze({
          local,
          workspace,
          ...(archived && { archived: true as const }),
          peer: Object.freeze({ node, project, origin }),
          endpoint: rule.endpoint ?? origin,
          revision: stamp(token, "pair", local, node, project, origin, workspace),
          token: key(node, local),
          outgoing: key(local, node),
        });
      }) ?? [],
    );
  } catch (cause) {
    throw new RpcFailure(
      "conflict",
      "Cannot use handoffs.json. Check the owner, private permissions, distinct project keys and HTTPS or loopback origins.",
      { reason: reasonOf(cause) },
    );
  }
}
export type Pairing = ReturnType<typeof paired>[number];

export const pathName = "/api/handoff/v1";
const RecordText = where(str, (s) => s.length <= 300_000 && !s.includes("\0"));
const SpokenText = where(str, (s) => s.length <= 65_536 && !s.includes("\0"));
const Receipt = exact(struct({ version, id: HandoffId }));
const StartReceipt = exact(struct({ version, id: HandoffId, threadId: ProfileName }));
const CatalogReply = exact(struct({ version, id: HandoffId, pi: bool, profiles: bounded(HarnessIdentity, 64) }));
const ModelsReply = exact(struct({ version, id: HandoffId, models: bounded(PeerModel, 512) }));

const DraftEnvelope = exact(
  struct({ version, id: HandoffId, from: ProfileName, to: ProfileName, project: ProfileName, prompt: HandoffText }),
);
const CatalogEnvelope = exact(
  struct({
    version,
    kind: oneOf(["catalog"]),
    id: HandoffId,
    from: ProfileName,
    to: ProfileName,
    project: ProfileName,
  }),
);
const ModelsEnvelope = exact(
  struct({
    version,
    kind: oneOf(["models"]),
    id: HandoffId,
    from: ProfileName,
    to: ProfileName,
    project: ProfileName,
    profile: ProfileName,
  }),
);
const StartEnvelope = exact(
  struct({
    version,
    kind: oneOf(["start"]),
    id: HandoffId,
    from: ProfileName,
    to: ProfileName,
    project: ProfileName,
    prompt: HandoffText,
    profile: ProfileName,
    access: HarnessAccess,
    model: optional(ModelId),
    thinkingLevel: optional(ThinkingLevel),
    record: optional(RecordText),
    chatTitle: optional(where(str, (s) => s.length <= 512 && !s.includes("\0"))),
    chatThreadId: optional(ProfileName),
    chatWorking: optional(bool),
    chatSpoken: optional(SpokenText),
    chatShortened: optional(bool),
  }),
);
export type StartPayload = decode.Of<typeof StartEnvelope>;

type IncomingMessage =
  | ({ readonly _kind: "draft" } & decode.Of<typeof DraftEnvelope>)
  | ({ readonly _kind: "catalog" } & decode.Of<typeof CatalogEnvelope>)
  | ({ readonly _kind: "models" } & decode.Of<typeof ModelsEnvelope>)
  | ({ readonly _kind: "start" } & decode.Of<typeof StartEnvelope>);

const Incoming: decode.Decoder<IncomingMessage> = (raw) => {
  if (!isObject(raw)) decode.fail();
  if (raw.kind === undefined) return { _kind: "draft", ...DraftEnvelope(raw) };
  if (raw.kind === "catalog") return { _kind: "catalog", ...CatalogEnvelope(raw) };
  if (raw.kind === "models") return { _kind: "models", ...ModelsEnvelope(raw) };
  if (raw.kind === "start") return { _kind: "start", ...StartEnvelope(raw) };
  decode.fail();
};

export interface ReceiveHandlers {
  readonly save: (link: Pairing, id: string, prompt: string) => void;
  readonly catalog?: (
    link: Pairing,
  ) => Promise<{ readonly pi: boolean; readonly profiles: readonly HarnessIdentity[] }>;
  readonly models?: (
    link: Pairing,
    profile: string,
  ) => Promise<{ readonly models: readonly decode.Of<typeof PeerModel>[] }>;
  readonly start?: (link: Pairing, req: StartPayload) => Promise<{ readonly threadId: string }>;
}

export function receive(dir: string | undefined, handlers: ReceiveHandlers | ReceiveHandlers["save"]) {
  const h: ReceiveHandlers = typeof handlers === "function" ? { save: handlers } : handlers;
  return endpoint(
    pathName,
    (hHeader) => bearer(hHeader, () => paired(dir).filter((link) => !link.archived)),
    Incoming,
    async (link, msg) => {
      if (msg.from !== link.peer.node || msg.to !== link.local || msg.project !== link.peer.project) return;
      if (msg._kind === "draft") {
        h.save(link, msg.id, msg.prompt);
        return Receipt({ version: 1, id: msg.id });
      }
      if (msg._kind === "catalog") {
        if (!h.catalog) return;
        const result = await h.catalog(link);
        return CatalogReply({ version: 1, id: msg.id, pi: result.pi, profiles: [...result.profiles] });
      }
      if (msg._kind === "models") {
        if (!h.models) return;
        const result = await h.models(link, msg.profile);
        return ModelsReply({ version: 1, id: msg.id, models: [...result.models] });
      }
      if (!h.start) return;
      const started = await h.start(link, msg);
      return StartReceipt({ version: 1, id: msg.id, threadId: started.threadId });
    },
    65_000,
  );
}

export async function deliver(link: Pairing, id: string, prompt: string) {
  const { node: to, project } = link.peer;
  const envelope = DraftEnvelope({ version: 1, id, from: link.local, to, project, prompt });
  await post(
    { origin: link.endpoint, token: link.outgoing },
    pathName,
    envelope,
    Receipt,
    "handoffs.send",
    "Could not confirm delivery. No agent was started. Check the other machine's inbox or retry the same draft.",
  );
}

export async function fetchPeerProfiles(link: Pairing) {
  const { node: to, project } = link.peer;
  const id = randomUUID();
  const reply = await post(
    { origin: link.endpoint, token: link.outgoing },
    pathName,
    CatalogEnvelope({ version: 1, kind: "catalog", id, from: link.local, to, project }),
    CatalogReply,
    "handoffs.peer_profiles",
    `Could not load profiles from ${to}. Check that ${to} is online and reachable.`,
  );
  return { pi: reply.pi, profiles: reply.profiles };
}

export async function fetchPeerModels(link: Pairing, profile: string) {
  const { node: to, project } = link.peer;
  const id = randomUUID();
  const reply = await post(
    { origin: link.endpoint, token: link.outgoing },
    pathName,
    ModelsEnvelope({ version: 1, kind: "models", id, from: link.local, to, project, profile }),
    ModelsReply,
    "handoffs.peer_models",
    `Could not load models for ${profile} on ${to}. Its default model still works.`,
    undefined,
    25_000,
  );
  return { models: reply.models };
}

export async function deliverStart(
  link: Pairing,
  req: Omit<StartPayload, "version" | "kind" | "from" | "to" | "project">,
) {
  const { node: to, project } = link.peer;
  const envelope = StartEnvelope({
    version: 1,
    kind: "start",
    from: link.local,
    to,
    project,
    ...req,
  });
  return await post(
    { origin: link.endpoint, token: link.outgoing },
    pathName,
    envelope,
    StartReceipt,
    "handoffs.send",
    `Could not confirm start on ${to}. Check ${to} before retrying.`,
    undefined,
    60_000,
  );
}
