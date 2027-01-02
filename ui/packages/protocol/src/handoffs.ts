/** PRT-654. The same opaque route opens a different local record at each login. */
import { decode } from "@omfp/core";
import {
  Destination,
  HandoffText,
  HarnessAccess,
  HarnessIdentity,
  MachineOrigin,
  ModelId,
  Offer,
  ProfileName,
  ThinkingLevel,
} from "./harness.ts";

const { exact, where, struct, str, bool, optional, arrayOf, bounded, oneOf } = decode;
export const HandoffId = where(str, (s) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(s),
);
const id = HandoffId,
  workspaceId = ProfileName,
  threadId = ProfileName;
const machine = { node: ProfileName, project: ProfileName, origin: MachineOrigin };
const at = where(decode.int, (n) => n >= 0);
export const ChatSource = exact(struct({ workspaceId, threadId }));
export const HandoffIndex = exact(
  struct({
    targets: bounded(exact(struct({ ...machine, offer: Offer })), 32),
    links: bounded(exact(struct({ ...machine, id, at, side: oneOf(["sent", "received"]) })), 32),
  }),
);
export type HandoffIndex = decode.Of<typeof HandoffIndex>;
export const HandoffInbox = exact(
  struct({
    paired: decode.bool,
    pending: bounded(exact(struct({ id, workspaceId, node: ProfileName, project: ProfileName, at })), 64),
  }),
);
export type InboxEntry = Readonly<decode.Of<typeof HandoffInbox>["pending"][number]>;
export const HandoffRef = exact(
  struct({
    id,
    started: optional(bool),
    threadId: optional(ProfileName),
  }),
);
export const SendDraft = exact(
  struct({
    id,
    workspaceId,
    threadId,
    offer: Offer,
    prompt: HandoffText,
    profile: optional(ProfileName),
    access: optional(HarnessAccess),
    model: optional(ModelId),
    thinkingLevel: optional(ThinkingLevel),
    context: optional(oneOf(["chat"])),
  }),
);
export const DismissDraft = exact(struct({ id, grant: Offer }));
export const StartDraft = exact(
  struct({
    id,
    workspaceId,
    grant: Offer,
    offer: Destination,
    access: HarnessAccess,
    prompt: HandoffText,
    model: optional(ModelId),
    thinkingLevel: optional(ThinkingLevel),
  }),
);
export const PeerProfilesQuery = exact(struct({ workspaceId, threadId, offer: Offer }));
export const PeerProfiles = exact(
  struct({
    pi: bool,
    profiles: bounded(HarnessIdentity, 64),
  }),
);
export type PeerProfiles = decode.Of<typeof PeerProfiles>;
export const PeerModel = exact(
  struct({
    provider: str,
    id: str,
    name: str,
    description: optional(str),
    thinkingLevels: optional(arrayOf(str)),
    defaultThinkingLevel: optional(str),
    isDefault: optional(bool),
    older: optional(bool),
  }),
);
export const PeerModelsQuery = exact(struct({ workspaceId, threadId, offer: Offer, profile: ProfileName }));
export const PeerModels = exact(struct({ models: bounded(PeerModel, 512) }));
export type PeerModels = decode.Of<typeof PeerModels>;
const FolderName = where(
  str,
  (s) => s.length >= 1 && s.length <= 256 && s !== "." && s !== ".." && !s.includes("\0") && !/[\\/]/.test(s),
);
const RemoteRecord = where(str, (s) => s.length <= 300_000 && !s.includes("\0"));
const RemoteSpoken = where(str, (s) => s.length <= 65_536 && !s.includes("\0"));
export const BuddyReceive = exact(
  struct({
    id,
    fromNode: ProfileName,
    fromOrigin: optional(MachineOrigin),
    project: ProfileName,
    workspaceFolder: FolderName,
    workspaceName: optional(where(str, (s) => s.length <= 256 && !s.includes("\0"))),
    prompt: HandoffText,
    profile: optional(ProfileName),
    access: optional(HarnessAccess),
    model: optional(ModelId),
    thinkingLevel: optional(ThinkingLevel),
    record: optional(RemoteRecord),
    chatTitle: optional(where(str, (s) => s.length <= 512 && !s.includes("\0"))),
    chatThreadId: optional(ProfileName),
    chatWorking: optional(bool),
    chatSpoken: optional(RemoteSpoken),
    chatShortened: optional(bool),
  }),
);
export type BuddyReceive = decode.Of<typeof BuddyReceive>;
export const OpenHandoff = decode.tagged("kind", {
  draft: exact(
    struct({ kind: oneOf(["draft"]), ...machine, id, workspaceId, prompt: HandoffText, grant: Offer, expiresAt: at }),
  ),
  thread: exact(struct({ kind: oneOf(["thread"]), id, workspaceId, threadId })),
});
export type OpenHandoff = decode.Of<typeof OpenHandoff>;
