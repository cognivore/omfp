/** What a window learns of the providers' limits: each profile's allowance, and a turn that waits for its provider. */
import { decode, LimitWindows, type TurnFailure } from "@omfp/core";
import { ProfileName } from "./harness.ts";

const { int, oneOf, optional, struct, where } = decode;
/** Unix milliseconds. */
const time = where(int, (at) => at > 0);

/** PRT-752, DMN-2103. What the provider last said of the allowance of a harness profile's account. */
export const ProfileLimits = struct({
  /** The profile (`HarnessIdentity.id`). */
  profile: ProfileName,
  /** When the provider said so. */
  at: time,
  /** Never empty; a window leaves once its reset passed. */
  windows: LimitWindows,
});
export type ProfileLimits = Readonly<decode.Of<typeof ProfileLimits>>;

const kinds: readonly TurnFailure["kind"][] = ["limit", "busy"];
/** PRT-749, DMN-2104. A turn its provider stopped and that can go on later. */
export const ThreadRetry = struct({
  /** `limit`: the account's allowance is used up. `busy`: the provider was overloaded or out of reach. */
  kind: oneOf(kinds),
  /** When the provider says the allowance comes back; it may have passed since. */
  resetsAt: optional(time),
  /** When the daemon has the thread go on by itself; absent when it does not (`thread.auto_retry`). */
  at: optional(time),
  /** The tries the daemon made in a row that got nowhere. */
  attempt: where(int, (count) => count >= 0),
});
export type ThreadRetry = Readonly<decode.Of<typeof ThreadRetry>>;
