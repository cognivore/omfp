/**
 * What the providers last said of the allowance of each harness profile's account (DMN-2103, PRT-752). A native worker
 * reports the windows its CLI told it about; the newest of each are kept over daemon restarts and published in the
 * `index` topic, so that a window shows them before the account's next turn. One leaves once its reset passed: what was
 * used since is unknown until the provider says.
 */

import { decode, type LimitWindow, LimitWindows, MAX_LIMIT_WINDOWS } from "@omfp/core";
import type { ProfileLimits } from "@omfp/protocol";
import type { KernelContext } from "../kernel/context.ts";
import { systemClock } from "./jobs/clock.ts";

const MIGRATIONS = [
  `CREATE TABLE profile_limits (
    profile TEXT PRIMARY KEY,
    windows TEXT NOT NULL,
    at INTEGER NOT NULL
  )`,
];

export function install(k: KernelContext): void {
  k.store.migrate("profile_limits", MIGRATIONS);
  const { db } = k.store;
  const clock = k.options.clock ?? systemClock;
  const known = new Map<string, ProfileLimits>();
  let cancelReset: (() => void) | undefined;
  let stopped = false;

  /** Keeps `limits`, or forgets a profile without a window left. A failure to store it is only logged. */
  const keep = (limits: ProfileLimits): void => {
    const { profile, windows, at } = limits;
    if (windows.length === 0) known.delete(profile);
    else known.set(profile, limits);
    try {
      if (windows.length === 0) db.query("DELETE FROM profile_limits WHERE profile = $profile").run({ profile });
      else
        db.query(
          `INSERT INTO profile_limits (profile, windows, at) VALUES ($profile, $windows, $at)
           ON CONFLICT (profile) DO UPDATE SET windows = $windows, at = $at`,
        ).run({ profile, windows: JSON.stringify(windows), at });
    } catch (error) {
      k.log(`profile ${profile}: cannot store its limits: ${String(error)}`);
    }
  };

  /** Drops the windows whose reset passed, publishes the others, and does so again at the next reset. */
  const publish = (): void => {
    cancelReset?.();
    cancelReset = undefined;
    const now = clock.now();
    for (const limits of [...known.values()]) {
      const windows = limits.windows.filter(({ resetsAt }) => resetsAt === undefined || resetsAt > now);
      if (windows.length < limits.windows.length) keep({ ...limits, windows });
    }
    const limits = [...known.values()];
    k.index.push({ kind: "limits_changed", limits });
    const resets = limits.flatMap(({ windows }) => windows.flatMap(({ resetsAt }) => resetsAt ?? []));
    if (resets.length > 0) cancelReset = clock.at(Math.min(...resets), publish);
  };

  const rows = db
    .query<{ profile: string; windows: string; at: number }, []>("SELECT * FROM profile_limits ORDER BY profile")
    .all();
  for (const { profile, windows, at } of rows) known.set(profile, { profile, at, windows: stored(windows) });
  if (known.size > 0) publish();

  k.threads.onLimits((thread, reported) => {
    const profile = thread.row.harness?.identity.id;
    if (stopped || profile === undefined || reported.length === 0) return;
    // A worker knows the windows it heard of since it started, others of its account may have heard of more.
    const others = known.get(profile)?.windows.filter(({ id }) => !reported.some((window) => window.id === id)) ?? [];
    keep({ profile, at: clock.now(), windows: [...reported, ...others].slice(0, MAX_LIMIT_WINDOWS) });
    publish();
  });
  k.onStop(() => {
    stopped = true;
    cancelReset?.();
  });
}

/** The windows of a row; none when an older or newer daemon wrote what this one cannot read. */
function stored(windows: string): readonly LimitWindow[] {
  try {
    return decode.decodeOrUndefined(LimitWindows, JSON.parse(windows)) ?? [];
  } catch {
    return [];
  }
}
