/**
 * What the provider allows the account a thread runs on (UI-2153): each window with how much of it is used and when it
 * resets, as last reported (PRT-752). The chat's notice of a stopped turn and the header's `⋯` show it.
 */

import { Meter } from "@omfp/kit";
import type { ReactNode } from "react";
import { strings } from "../strings/index.ts";
import { accountLimits } from "../vm/limits.ts";
import { useClock } from "./clock.ts";
import { useIndex, useThreadSummary } from "./hooks.ts";

const text = strings.chat.limits;

/** Nothing for a thread on Pi's own providers, or whose provider reported no limits. */
export function AccountLimits({ threadId }: { threadId: string }): ReactNode {
  const { limits } = useIndex();
  const profile = useThreadSummary(threadId)?.harness;
  const account = accountLimits(limits, profile, useClock().now());
  if (account === undefined) {
    return null;
  }
  return (
    <div className="omfp-limits" data-testid="account-limits">
      <ul className="omfp-limits__windows" aria-label={text.title}>
        {account.windows.map(({ id, label, percent, text: state }) => (
          <li key={id} className="omfp-limits__window" data-testid="account-limit" data-window={id}>
            <span className="omfp-limits__label">{label}</span>
            {percent === undefined ? (
              <span>{state}</span>
            ) : (
              <Meter value={percent} max={100} label={text.window(label)} text={state} />
            )}
          </li>
        ))}
      </ul>
      <span className="omfp-limits__as-of" data-testid="account-limits-as-of">
        {account.asOf}
      </span>
    </div>
  );
}
