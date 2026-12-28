/**
 * What a provider says about an account's allowance (DMN-2103), and why a turn it stopped can be tried again later
 * (DMN-2099): the allowance is used up until a reset, or the provider is overloaded or out of reach. A provider had a
 * hand in every value here, live or in saved history, so readers decode them into bounded ones. A failure that waiting
 * cannot help (a sign-in, a refused request, a full context, a spending cap) carries none of this.
 */

import { bounded, decodeOrUndefined, int, num, type Of, oneOf, optional, str, struct, where } from "./decode.ts";
import { isObject } from "./json.ts";

const text = (max: number) => where(str, (value) => value.trim() !== "" && value.length <= max);
/** Unix milliseconds. */
const time = where(int, (at) => at > 0);

/** One allowance of an account, such as five hours or a week. */
export const LimitWindow = struct({
  /** Names the window among those of its account. */
  id: text(128),
  /** What the user reads: `5-hour`, `Weekly`. */
  label: text(80),
  /** 0 to 100; absent when the provider did not say. */
  usedPercent: optional(where(num, (percent) => percent >= 0 && percent <= 100)),
  /** When the allowance comes back, Unix ms. */
  resetsAt: optional(time),
});
export type LimitWindow = Readonly<Of<typeof LimitWindow>>;
/** The most windows an account can have here. */
export const MAX_LIMIT_WINDOWS = 16;
/** The windows of one account. */
export const LimitWindows = bounded(LimitWindow, MAX_LIMIT_WINDOWS);

const TurnFailure = struct({
  /** `limit`: the account's allowance is used up. `busy`: the provider is overloaded or out of reach. */
  kind: oneOf(["limit", "busy"]),
  /** When the provider says the allowance comes back, Unix ms. */
  resetsAt: optional(time),
});
export type TurnFailure = Readonly<Of<typeof TurnFailure>>;

/** Why waiting can help the failed reply `message`; `undefined` for any other message. */
export function turnFailure(message: unknown): TurnFailure | undefined {
  return isObject(message) && message.stopReason === "error"
    ? decodeOrUndefined(TurnFailure, message.failure)
    : undefined;
}
