/** PRT-710. The other servers a window may open as their owner. Their keys never come back out. */
import { decode } from "@omfp/core";
import { HarnessAccess, HarnessKind, MachineOrigin, ProfileName } from "./harness.ts";

const { exact, struct, where, str, oneOf, bounded } = decode;

/** The path of the WebSocket on which this daemon passes a window through to the server named after it. */
export const SERVER_SOCKET = "/api/server/";

/** `link` is a pairing link of that server (PRT-700). The server names itself. */
export const AddServer = exact(struct({ link: where(str, (s) => s.length > 0 && s.length <= 8192) }));
export const AddedServer = struct({ name: ProfileName });
export type AddedServer = Readonly<decode.Of<typeof AddedServer>>;
/** `keyRemoved`: whether that server confirmed that the saved key no longer opens it. */
export const RemovedServer = struct({ keyRemoved: decode.bool });
export type RemovedServer = Readonly<decode.Of<typeof RemovedServer>>;
export const ServerRef = exact(struct({ name: ProfileName }));

/** An account signed in on that server, once however many projects it may work in. */
export const ServerAccount = struct({
  id: ProfileName,
  kind: HarnessKind,
  account: ProfileName,
  access: HarnessAccess,
});
export type ServerAccount = Readonly<decode.Of<typeof ServerAccount>>;

/** `refused`: it answers and does not take the saved key. `incompatible`: it speaks another protocol version. */
export const ServerState = oneOf(["ready", "unreachable", "refused", "incompatible"]);
export type ServerState = decode.Of<typeof ServerState>;
export const Server = struct({
  name: ProfileName,
  origin: MachineOrigin,
  state: ServerState,
  accounts: bounded(ServerAccount, 64),
});
export type Server = Readonly<decode.Of<typeof Server>>;
export const ServerList = struct({ servers: bounded(Server, 16) });
export type ServerList = decode.Of<typeof ServerList>;
