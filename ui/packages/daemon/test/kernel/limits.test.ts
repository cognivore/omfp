// What the providers say of their accounts' allowance, from a native worker to every window (DMN-2103, PRT-752): the
// newest windows of each profile are in the `index` topic, outlive the daemon and leave once their reset passed. The
// CLIs are the fixtures, whose windows reset in 2096; the daemon runs on a manual clock.

import { afterEach, expect, test } from "bun:test";
import { INDEX_TOPIC, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { ManualClock } from "../../src/features/jobs/clock.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { configured } from "./profiles.ts";
import { client, removeDir, type TestDaemon, until } from "./support.ts";

const ORIGIN = Date.UTC(2026, 11, 28, 10);
const FIVE_HOUR = { id: "codex/primary", label: "5-hour", usedPercent: 100, resetsAt: 4_000_000_000_000 };
const WEEKLY = { id: "codex/secondary", label: "Weekly", usedPercent: 31, resetsAt: 4_000_500_000_000 };

const open: { c: Client; t: TestDaemon }[] = [];
const folders: TestDaemon[] = [];
afterEach(async () => {
  for (const { c, t } of open.splice(0)) {
    c.close();
    await t.stop();
  }
  for (const folder of folders.splice(0)) removeDir(folder);
});

/** A daemon on `clock` over the fixture's data, with a client that follows the index. */
async function launched(f: ReturnType<typeof configured>, clock: ManualClock) {
  let kernel: KernelContext | undefined;
  // The reaper has nothing to do here, and would look at every quarter of its timeout for seventy years.
  const features = [
    {
      install(k: KernelContext) {
        kernel = k;
      },
    },
  ];
  const t = await f.launch(false, { clock, idleTimeoutMs: 0, features });
  const c = client(t.daemon);
  open.push({ c, t });
  if (folders.length === 0) folders.push(t);
  c.subscribe(INDEX_TOPIC);
  await until(c, "the index", (m) => m.index.workspaces.size > 0);
  if (kernel === undefined) throw new Error("the kernel was not captured");
  return { c, t, k: kernel };
}

/** Has a new thread of the only profile answer `prompt`. */
async function asked(c: Client, prompt: string): Promise<string> {
  const workspaceId = (await c.call("workspaces.list", {})).workspaces[0]?.id ?? "";
  const [profile] = (await c.call("harnesses.list", { workspaceId })).profiles;
  if (!profile) throw new Error("no profile");
  const { id } = await c.call("harnesses.create", { workspaceId, offer: profile.offer, access: "full", prompt });
  c.subscribe(threadTopic(id));
  await until(c, `the answer to ${prompt}`, (m) => {
    const state = m.thread(id)?.state;
    return state?.settled === true && state.transcript.at(-1)?.message.role === "assistant";
  });
  return id;
}

// spec: DMN-2103, PRT-752
test("a profile's windows reach the index, a newer report replaces them, and each leaves at its reset", async () => {
  const f = configured();
  f.write([f.codex]);
  const clock = new ManualClock(ORIGIN);
  const { c, t } = await launched(f, clock);
  expect(c.model.index.limits).toEqual([]);

  await asked(c, "used up");
  await until(c, "the windows", (m) => m.index.limits.length > 0);
  expect(c.model.index.limits).toEqual([{ profile: "Home", at: ORIGIN, windows: [FIVE_HOUR, WEEKLY] }]);

  // Another thread of the account hears less usage: the windows are the account's, whichever thread asked.
  clock.advance(1_000);
  await asked(c, "overloaded");
  const later = { ...FIVE_HOUR, usedPercent: 40 };
  await until(c, "the newer windows", (m) => m.index.limits[0]?.at === ORIGIN + 1_000);
  expect(c.model.index.limits).toEqual([{ profile: "Home", at: ORIGIN + 1_000, windows: [later, WEEKLY] }]);

  // They are known before the account's next turn, also to the next daemon.
  c.close();
  await t.stop();
  const second = await launched(f, clock);
  expect(second.c.model.index.limits).toEqual([{ profile: "Home", at: ORIGIN + 1_000, windows: [later, WEEKLY] }]);

  clock.jump(FIVE_HOUR.resetsAt);
  await until(second.c, "the first reset", (m) => m.index.limits[0]?.windows.length === 1);
  expect(second.c.model.index.limits).toEqual([{ profile: "Home", at: ORIGIN + 1_000, windows: [WEEKLY] }]);
  clock.jump(WEEKLY.resetsAt);
  await until(second.c, "the second reset", (m) => m.index.limits.length === 0);
  second.c.close();
  await second.t.stop();
  expect((await launched(f, clock)).c.model.index.limits).toEqual([]);
}, 25_000);

// spec: DMN-2103
test("a report that makes no sense changes nothing and leaves the worker running", async () => {
  const f = configured();
  f.write([f.codex]);
  const { c, k } = await launched(f, new ManualClock(ORIGIN));
  const id = await asked(c, "used up");
  await until(c, "the windows", (m) => m.index.limits.length > 0);
  const known = c.model.index.limits;
  for (const windows of [null, [{ id: "" }], [{ ...WEEKLY, usedPercent: 900 }]]) {
    k.threads.require(id).noteLimits(windows);
  }
  await c.call("thread.prompt", { threadId: id, text: "still there" });
  await until(c, "the next answer", (m) =>
    JSON.stringify(m.thread(id)?.state.transcript).includes("reply still there"),
  );
  expect(c.model.index.limits).toEqual(known);
}, 25_000);
