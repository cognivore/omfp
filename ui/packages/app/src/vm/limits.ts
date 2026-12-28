/**
 * The allowance of a thread's account (UI-2153): the windows its provider last reported (PRT-752), such as five hours
 * or a week, with how much of each is used and when it resets.
 */

import type { HarnessIdentity, ProfileLimits } from "@omfp/protocol";
import { strings } from "../strings/index.ts";
import { formatWhen } from "./jobs.ts";

const text = strings.chat.limits;

export interface LimitView {
  readonly id: string;
  /** `5-hour`, `Weekly`. */
  readonly label: string;
  /** 0 to 100, whole; `undefined` when the provider did not say. */
  readonly percent: number | undefined;
  /** `96% used · resets 16:06`. */
  readonly text: string;
}

export interface AccountLimitsView {
  /** When the provider said so: another machine may have used the account since. */
  readonly asOf: string;
  /** Never empty. */
  readonly windows: readonly LimitView[];
}

/** The windows of the account `profile` runs on, `undefined` when its provider said nothing of them. */
export function accountLimits(
  limits: readonly ProfileLimits[],
  profile: Pick<HarnessIdentity, "id"> | undefined,
  now: number,
): AccountLimitsView | undefined {
  const reported = limits.find((entry) => entry.profile === profile?.id);
  const windows = (reported?.windows ?? []).flatMap(({ id, label, usedPercent, resetsAt }): LimitView[] => {
    const percent = usedPercent === undefined ? undefined : Math.round(usedPercent);
    const said = [
      ...(percent === undefined ? [] : [text.used(percent)]),
      ...(resetsAt === undefined ? [] : [text.resets(formatWhen(resetsAt, now))]),
    ];
    return said.length === 0 ? [] : [{ id, label, percent, text: said.join(" · ") }];
  });
  return reported === undefined || windows.length === 0
    ? undefined
    : { asOf: text.asOf(formatWhen(reported.at, now)), windows };
}
