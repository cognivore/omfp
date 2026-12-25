/** PRT-690. The other machines a window may open as their owner. A sign-in link goes in and never comes back out. */
import { decode } from "@omfp/core";
import { HarnessAccess, HarnessKind, MachineOrigin, ProfileName } from "./harness.ts";

const { exact, struct, where, str, oneOf, bounded } = decode;

/** The path of the WebSocket on which this daemon passes a window through to the machine named after it. */
export const MACHINE_SOCKET = "/api/machine/";

/** `link` is what the other omfp prints for its own window: its address and, after `#token=`, its token. */
export const AddMachine = exact(
  struct({ name: ProfileName, link: where(str, (s) => s.length > 0 && s.length <= 8192) }),
);
export const MachineRef = exact(struct({ name: ProfileName }));

/** An account signed in on that machine, once however many projects it may work in. */
export const MachineAccount = struct({
  id: ProfileName,
  kind: HarnessKind,
  account: ProfileName,
  access: HarnessAccess,
});
export type MachineAccount = Readonly<decode.Of<typeof MachineAccount>>;

/** `refused`: it answers and does not take the saved token. `incompatible`: it speaks another protocol version. */
export const MachineState = oneOf(["ready", "unreachable", "refused", "incompatible"]);
export type MachineState = decode.Of<typeof MachineState>;
export const Machine = struct({
  name: ProfileName,
  origin: MachineOrigin,
  state: MachineState,
  accounts: bounded(MachineAccount, 64),
});
export type Machine = Readonly<decode.Of<typeof Machine>>;
export const MachineList = struct({ machines: bounded(Machine, 16) });
export type MachineList = decode.Of<typeof MachineList>;
