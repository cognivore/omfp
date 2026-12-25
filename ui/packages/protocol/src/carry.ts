/** PRT-720. A chat on its way to another server, carried by an app both servers let in. Neither learns of the other. */
import { decode } from "@omfp/core";
import { Destination, HandoffText, HarnessAccess, ProfileName } from "./harness.ts";

const { exact, struct, where, str, bool } = decode;

/** Characters a chat's record may have on the way: with its JSON escapes it still fits a frame. */
export const MAX_RECORD_CHARS = 6 * 1024 * 1024;

/** `record` is the whole chat as text; `spoken` the newest of it that fits a first message. */
export const CarriedChat = exact(
  struct({
    id: ProfileName,
    title: where(str, (s) => s.length <= 4096),
    working: bool,
    record: where(str, (s) => s.length <= MAX_RECORD_CHARS),
    spoken: where(str, (s) => s.length <= 65_536),
    shortened: bool,
  }),
);
export type CarriedChat = Readonly<decode.Of<typeof CarriedChat>>;

export const CarryChat = exact(struct({ threadId: ProfileName }));
export const ReceiveChat = exact(
  struct({
    workspaceId: ProfileName,
    offer: Destination,
    access: HarnessAccess,
    prompt: HandoffText,
    chat: CarriedChat,
  }),
);
export type ReceiveChat = Readonly<decode.Of<typeof ReceiveChat>>;
