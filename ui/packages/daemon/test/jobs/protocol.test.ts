// Jobs over the protocol, against a daemon on port 0: transient jobs (`jobs.start`, `job/<id>`, `jobs.kill`,
// `replaces`), and the jobs a workspace's real `.omfp/init.ts` declares — a command job and a job whose code runs in
// the workspace host — run by hand, followed on `jobs/<id>`, kept in `jobs.runs` and counted on the workspace.

import { Database } from "bun:sqlite";
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { INDEX_TOPIC, type JobInfo, jobsTopic, jobTopic, threadTopic } from "@omfp/protocol";
import type { Client } from "../../../client/src/index.ts";
import { awaitsWork } from "../../src/features/subagents.ts";
import { type TestDaemon, within, client as wsClient } from "../kernel/support.ts";
import { jobsDaemon, ManualClock, ORIGIN, REAL_HOST_TIMING, stopDaemons, untilHosted } from "./support.ts";

const clients: Client[] = [];
const folders: string[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.close();
  await stopDaemons();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
// Real workspace hosts: a cold Worker loading `init.ts`, and in one test a crash and a restart; several of them past
// bun's 5 s on a slow runner. Their waits use `untilHosted`'s larger guard.
setDefaultTimeout(30_000);

function client(test: TestDaemon): Client {
  const created = wsClient(test.daemon, { name: "jobs-test" });
  clients.push(created);
  return created;
}

function jobsWithPi() {
  return jobsDaemon({
    threadHost: new URL("../../src/hosts/thread.ts", import.meta.url),
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    model: { faux: new URL("../threads/faux-ops.ts", import.meta.url).pathname },
    timing: REAL_HOST_TIMING,
  });
}

// spec: DMN-992, DMN-1723, DMN-1812, AGT-345
test("a prompt job handled by Pi without a turn ends before a later stop or reuse", async () => {
  const { test: daemon, k, workspaceIds } = await jobsWithPi();
  const workspaceId = workspaceIds[0] ?? "";
  const job = "inspect";
  await k.workspaces.require(workspaceId).eval({
    name: job,
    code: 'ctx.jobs.define("inspect", {prompt: {text: "/mcp", thread: "reuse"}})',
  });
  const user = client(daemon);
  const other = client(daemon);
  const run = () => user.call("jobs.run", { workspaceId, job });
  const history = async () => (await user.call("jobs.runs", { workspaceId, job })).runs;
  const first = await run();
  if (!first.threadId) throw new Error("The handled job must identify its thread.");
  const thread = k.threads.require(first.threadId);
  const pending = awaitsWork(k, thread);
  const before = await history();
  await other.call("thread.stop", { threadId: first.threadId });
  const done = { id: first.id, threadId: first.threadId, status: "succeeded", reason: null };
  expect(await history()).toMatchObject([done]);
  expect(before).toMatchObject([done]);
  expect(pending).toBe(false);
  const second = await run();
  expect(second.threadId).toBe(first.threadId);
  expect(await history()).toMatchObject([{ ...done, id: second.id }, done]);
});

// spec: DMN-992, DMN-993, DMN-1811, DMN-1817
test("a stopped job does not apply the next setting on a replacement after a model switch", async () => {
  const { test: daemon, k, workspaceIds } = await jobsWithPi();
  const workspaceId = workspaceIds[0] ?? "";
  const job = "settings";
  await k.workspaces.require(workspaceId).eval({
    name: job,
    code: 'ctx.jobs.define("settings", {prompt: {text: "report", thread: "new", model: "faux/faux-1", thinkingLevel: "off"}})',
  });
  const user = client(daemon);
  let starts = 0;
  let stops = 0;
  const settings: string[] = [];
  const unwatch = k.threads.onEvent((_, event) => {
    if (event.kind === "process" && event.state.state === "running") starts++;
  });
  const unsubscribe = k.methods.onCalled((method, _params, _caller, error) => {
    if (method !== "thread.set_model" && method !== "thread.set_thinking") return;
    settings.push(method);
    if (method === "thread.set_model" && error === undefined && stops === 0) {
      const current = k.threads
        .list()
        .find((thread) => thread.row.createdBy.kind === "job" && thread.row.createdBy.job === job);
      if (current) {
        stops++;
        void current.stop();
      }
    }
  });
  try {
    const [result] = await Promise.allSettled([user.call("jobs.run", { workspaceId, job })]);
    expect(stops).toBe(1);
    expect(starts).toBe(1);
    expect(settings).toEqual(["thread.set_model"]);
    expect(result).toMatchObject({ status: "rejected", reason: { failure: { error: { code: "conflict" } } } });
    expect((await user.call("threads.list", {})).threads).toEqual([]);
    expect((await user.call("jobs.runs", { workspaceId, job })).runs).toMatchObject([
      { status: "failed", threadId: null },
    ]);

    user.subscribe(jobsTopic(workspaceId));
    const retry = await user.call("jobs.run", { workspaceId, job });
    const last = () => user.model.workspaceJobs.get(workspaceId)?.state.jobs.find((j) => j.name === job)?.lastRun;
    await untilHosted(user, "the fresh job to finish", () => last()?.id === retry.id);
    expect(last()).toMatchObject({ status: "succeeded", threadId: retry.threadId });
    expect(settings).toEqual(["thread.set_model", "thread.set_model", "thread.set_thinking"]);
    expect(starts).toBe(2);
  } finally {
    unsubscribe();
    unwatch();
  }
});

// spec: DMN-992, DMN-993, DMN-324, PRT-204
test("a window cannot lose an accepted message when a new job thread rolls back", async () => {
  const {
    test: daemon,
    k,
    workspaceIds,
  } = await jobsDaemon({
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: REAL_HOST_TIMING,
  });
  const workspaceId = workspaceIds[0] ?? "";
  const job = "digest";
  await k.workspaces.require(workspaceId).eval({
    name: job,
    code: 'ctx.jobs.define("digest", {prompt: {text: "report", thread: "new", model: "fake/unavailable"}})',
  });
  const starter = client(daemon);
  const other = client(daemon);
  const setting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const invoke = k.methods.call.bind(k.methods);
  // Hold a real settings request. The script host does not offer model changes.
  k.methods.call = async (method, params, caller) => {
    if (method === "thread.set_model") {
      setting.resolve();
      await release.promise;
    }
    return invoke(method, params, caller);
  };
  const pending = Promise.allSettled([starter.call("jobs.run", { workspaceId, job })] as const);
  try {
    await within("job settings after the thread host starts", setting.promise);
    await expect(other.call("jobs.run", { workspaceId, job })).rejects.toMatchObject({
      failure: { error: { code: "conflict" } },
    });
    const [thread] = (await other.call("threads.list", {})).threads;
    if (!thread) throw new Error("The new job thread did not reach the workspace index.");
    const threadId = thread.id;
    const result = await Promise.allSettled([
      other.call("thread.prompt", { threadId, text: "hang" }),
      other.call("thread.follow_up", { threadId, text: "later" }),
      other.call("thread.steer", { threadId, text: "first" }),
    ]);
    release.resolve();
    const [run] = await pending;
    expect(run.status).toBe("rejected");
    expect((await other.call("threads.list", {})).threads).toEqual([]);
    expect((await other.call("jobs.runs", { workspaceId, job })).runs).toMatchObject([
      { status: "failed", threadId: null },
    ]);
    for (const prompt of result)
      expect(prompt).toMatchObject({ status: "rejected", reason: { failure: { error: { code: "conflict" } } } });
  } finally {
    release.resolve();
    k.methods.call = invoke;
    await pending;
  }

  // With valid settings a successful first prompt releases the thread to the other window.
  await k.workspaces.require(workspaceId).eval({
    name: job,
    code: 'ctx.jobs.define("digest", {prompt: {text: "report", thread: "new"}})',
  });
  const { threadId } = await starter.call("jobs.run", { workspaceId, job });
  if (!threadId) throw new Error("The accepted prompt must keep its thread.");
  other.subscribe(threadTopic(threadId));
  await untilHosted(other, "the job's first reply", (m) => {
    const state = m.thread(threadId)?.state;
    return !!state?.settled && state.transcript.length === 2;
  });
  expect(await other.call("thread.prompt", { threadId, text: "later" })).toMatchObject({ agentInvoked: true });
  await untilHosted(other, "the second reply", (m) => m.thread(threadId)?.state.transcript.length === 4);
  expect(other.model.thread(threadId)?.state.transcript.map((row) => row.message.role)).toEqual([
    "user",
    "assistant",
    "user",
    "assistant",
  ]);
});

// spec: DMN-080
// spec: PRT-041
test("jobs.start runs sh -c in the workspace folder and publishes its lines and exit on job/<id>", async () => {
  const { test: daemon, workspaceIds } = await jobsDaemon();
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  const job = await c.call("jobs.start", { workspaceId, command: "pwd; echo oops >&2; printf 'a\\r\\nb'; exit 4" });
  expect(job).toMatchObject({ workspaceId, status: { state: "running" } });
  c.subscribe(jobTopic(job.id));
  await untilHosted(c, "the job to exit", (model) => model.jobs.get(job.id)?.job.status.state === "exited");
  const state = c.model.jobs.get(job.id);
  expect(state?.job.status).toMatchObject({ state: "exited", code: 4, signal: null });
  expect(state?.lines.filter((line) => line.stream === "stdout").map((line) => line.text)).toEqual([
    daemon.workspaces[0] ?? "",
    "a",
    "b",
  ]);
  expect(state?.lines.filter((line) => line.stream === "stderr").map((line) => line.text)).toEqual(["oops"]);
  await expect(c.call("jobs.start", { workspaceId, command: "  " })).rejects.toMatchObject({
    failure: { error: { code: "bad_request" } },
  });
  await expect(c.call("jobs.start", { workspaceId: "nope", command: "true" })).rejects.toMatchObject({
    failure: { error: { code: "not_found" } },
  });
});

// spec: DMN-1411
test("a job's command gets the daemon's URL and token", async () => {
  const { test: daemon, workspaceIds } = await jobsDaemon();
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  const job = await c.call("jobs.start", {
    workspaceId,
    command: 'echo "$OMFP_URL"; echo "$OMFP_TOKEN"',
  });
  c.subscribe(jobTopic(job.id));
  await untilHosted(c, "the job to exit", (model) => model.jobs.get(job.id)?.job.status.state === "exited");
  const lines = c.model.jobs.get(job.id)?.lines.map((line) => line.text);
  expect(lines).toEqual([`http://127.0.0.1:${daemon.daemon.port}`, daemon.daemon.token]);
});

// spec: DMN-081
// spec: DMN-215
test("jobs.kill signals the job's group; replaces kills and forgets the replaced job", async () => {
  const { test: daemon, workspaceIds } = await jobsDaemon();
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  // The shell waits on a child: the signal must reach the whole group.
  const long = await c.call("jobs.start", { workspaceId, command: "sleep 30 & wait" });
  c.subscribe(jobTopic(long.id));
  await c.call("jobs.kill", { jobId: long.id });
  await untilHosted(c, "the killed job to exit", (model) => model.jobs.get(long.id)?.job.status.state === "exited");
  expect(c.model.jobs.get(long.id)?.job.status).toMatchObject({ code: null, signal: 15 });

  const first = await c.call("jobs.start", { workspaceId, command: "sleep 30" });
  const second = await c.call("jobs.start", { workspaceId, command: "echo second", replaces: first.id });
  await expect(c.call("jobs.kill", { jobId: first.id })).rejects.toMatchObject({
    failure: { error: { code: "not_found" } },
  });
  c.subscribe(jobTopic(second.id));
  await untilHosted(
    c,
    "the replacing job to exit",
    (model) => model.jobs.get(second.id)?.job.status.state === "exited",
  );
  await expect(
    c.call("jobs.start", { workspaceId: workspaceIds[1] ?? "", command: "true", replaces: second.id }),
  ).rejects.toMatchObject({ failure: { error: { code: "bad_request" } } });
});

const INIT = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.jobs.define("hello", { command: "echo hello from $PWD" });
  ctx.jobs.define("count", {
    run: async ({ log }) => {
      log("one");
      log("two");
      return 2;
    },
  });
  ctx.jobs.define("broken", { run: () => { throw new Error("no luck"); } });
}
`;

// spec: DMN-990
// spec: DMN-991
// spec: PRT-202
// spec: PRT-204
// spec: PRT-210
// spec: DMN-335
test("jobs declared in init.ts are listed, counted, run by hand and kept with their runs", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-jobs-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  writeFileSync(join(folder, ".omfp", "init.ts"), INIT);
  const { test: daemon } = await jobsDaemon({
    workspaces: [folder],
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: REAL_HOST_TIMING,
  });
  const c = client(daemon);
  c.subscribe(INDEX_TOPIC);
  await untilHosted(c, "the workspace with its job counts", (model) =>
    [...model.index.workspaces.values()].some((workspace) => workspace.jobs?.total === 3),
  );
  const workspace = [...c.model.index.workspaces.values()].find((known) => known.path === folder);
  const workspaceId = workspace?.id ?? "";
  expect(workspace?.jobs).toEqual({
    total: 3,
    manual: 3,
    schedule: 0,
    service: 0,
    running: 0,
    failing: 0,
    error: false,
  });
  const listed = await c.call("jobs.list", { workspaceId });
  expect(listed.jobs.map((job) => [job.name, job.status, job.job.trigger])).toEqual([
    ["broken", "idle", "manual"],
    ["count", "idle", "manual"],
    ["hello", "idle", "manual"],
  ]);

  c.subscribe(jobsTopic(workspaceId));
  const hello = await c.call("jobs.run", { workspaceId, job: "hello" });
  expect(hello).toMatchObject({ job: "hello", trigger: "manual", status: "running", startedBy: { kind: "user" } });
  const count = await c.call("jobs.run", { workspaceId, job: "count" });
  const broken = await c.call("jobs.run", { workspaceId, job: "broken" });
  const lastRun = (name: string) =>
    c.model.workspaceJobs.get(workspaceId)?.state.jobs.find((job) => job.name === name)?.lastRun;
  await untilHosted(c, "every run to end", () =>
    [hello.id, count.id, broken.id].every((id) =>
      ["hello", "count", "broken"].some((name) => lastRun(name)?.id === id),
    ),
  );
  expect(lastRun("hello")).toMatchObject({ status: "succeeded", exitCode: 0 });
  expect(lastRun("count")).toMatchObject({ status: "succeeded", command: null });
  expect(lastRun("broken")).toMatchObject({ status: "failed", reason: expect.stringContaining("no luck") });
  await untilHosted(c, "the failing count", (model) => model.index.workspaces.get(workspaceId)?.jobs?.failing === 1);

  const runs = await c.call("jobs.runs", { workspaceId, job: "count" });
  expect(runs).toMatchObject({ more: false, runs: [{ id: count.id, status: "succeeded" }] });
  // A code run's lines are its `job/<id>`.
  c.subscribe(jobTopic(count.id));
  await untilHosted(c, "the code run's lines", (model) => model.jobs.get(count.id)?.lines.length === 2);
  expect(c.model.jobs.get(count.id)?.lines.map((line) => line.text)).toEqual(["one", "two"]);
  c.subscribe(jobTopic(hello.id));
  await untilHosted(c, "the command run's lines", (model) => model.jobs.get(hello.id)?.lines.length === 1);
  expect(c.model.jobs.get(hello.id)?.lines[0]?.text).toBe(`hello from ${folder}`);

  await expect(c.call("jobs.run", { workspaceId, job: "nope" })).rejects.toMatchObject({
    failure: { error: { code: "not_found" } },
  });
});

/** The text of a thread's last assistant message once the thread settled, from the client's model. */
function lastAnswer(c: Client, threadId: string): string | undefined {
  const state = c.model.thread(threadId)?.state;
  const last = state?.transcript.at(-1)?.message;
  if (state?.settled !== true || last?.role !== "assistant") return undefined;
  return (last.content ?? [])
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join("");
}

// spec: DMN-162
// spec: AGT-325
test("an agent's jobs survive a plain stop of its thread, not a cascade stop or its deletion", async () => {
  const { test: daemon, k, workspaceIds } = await jobsDaemon();
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  /** Has a thread's agent start `sleep 30` through `kernel.call` and answers the job's id. */
  const agentJob = async () => {
    const start = JSON.stringify({ workspaceId, command: "sleep 30" });
    const thread = await c.call("threads.create", {
      workspace: { id: workspaceId },
      prompt: `call jobs.start ${start}`,
    });
    c.subscribe(threadTopic(thread.id));
    await untilHosted(c, "the agent's job", () => lastAnswer(c, thread.id)?.startsWith("{") === true);
    const job = JSON.parse(lastAnswer(c, thread.id) ?? "{}") as { id: string };
    c.subscribe(jobTopic(job.id));
    return { threadId: thread.id, jobId: job.id };
  };
  const exited = (jobId: string) => c.model.jobs.get(jobId)?.job.status.state === "exited";

  const stopped = await agentJob();
  await c.call("thread.stop", { threadId: stopped.threadId });
  expect((await c.call("jobs.output", { jobId: stopped.jobId })).state).toBe("running");
  await c.call("thread.stop", { threadId: stopped.threadId, cascade: true });
  await untilHosted(c, "the cascade to kill the job", () => exited(stopped.jobId));
  expect(await c.call("jobs.output", { jobId: stopped.jobId })).toMatchObject({ state: "cancelled", signal: 15 });

  const removed = await agentJob();
  k.threads.remove(removed.threadId);
  await untilHosted(c, "the deletion to kill the job", () => exited(removed.jobId));
});

// spec: PRT-354
test("a thread's summary lists the jobs its agent started, running, then with how they ended", async () => {
  const { test: daemon, workspaceIds } = await jobsDaemon();
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  c.subscribe(INDEX_TOPIC);
  const command = "while [ ! -e go-listed ]; do sleep 0.02; done; exit 3";
  const thread = await c.call("threads.create", {
    workspace: { id: workspaceId },
    prompt: `call jobs.start ${JSON.stringify({ workspaceId, command })}`,
  });
  const listed = () => c.model.index.threads.get(thread.id)?.agentJobs;
  await untilHosted(c, "the running job on the summary", () => listed()?.[0]?.state === "running");
  const jobId = listed()?.[0]?.jobId ?? "";
  expect(listed()).toEqual([{ jobId, command, state: "running", exitCode: null }]);
  writeFileSync(join(daemon.workspaces[0] ?? "", "go-listed"), "");
  await untilHosted(c, "its end on the summary", () => listed()?.[0]?.state === "failed");
  expect(listed()).toEqual([{ jobId, command, state: "failed", exitCode: 3 }]);
  // A thread whose agent started none lists none.
  const quiet = await c.call("threads.create", { workspace: { id: workspaceId } });
  expect(quiet.agentJobs).toBeUndefined();
});

// spec: PRT-355, AGT-326
test("only the owning agent may replace or clear a running job's progress on its thread summary", async () => {
  const clock = new ManualClock(ORIGIN);
  const { test: daemon, k, workspaceIds } = await jobsDaemon({ clock });
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  c.subscribe(INDEX_TOPIC);
  const thread = await c.call("threads.create", { workspace: { id: workspaceId } });
  const other = await c.call("threads.create", { workspace: { id: workspaceId } });
  const agent = (threadId: string) => ({
    client: `thread/${threadId}`,
    connection: null,
    principal: { kind: "agent" as const, threadId },
  });
  const job = (await k.methods.call(
    "jobs.start",
    { workspaceId, name: "worker", command: "while [ ! -e go-progress ]; do sleep 0.02; done" },
    agent(thread.id),
  )) as JobInfo;
  const listed = () => c.model.index.threads.get(thread.id)?.agentJobs?.find(({ jobId }) => jobId === job.id);
  const report = (params: Record<string, unknown>, threadId = thread.id) =>
    k.methods.call("jobs.agent_progress", params, agent(threadId));
  await untilHosted(c, "the running job", () => listed()?.state === "running");
  expect(listed()?.progress).toBeUndefined();

  await report({ id: "worker", percent: 42.5, etaSeconds: 30, note: "Checking results" });
  await untilHosted(c, "the progress on the index", () => listed()?.progress !== undefined);
  const progress = { percent: 42.5, etaAt: ORIGIN + 30_000, note: "Checking results" };
  expect(listed()?.progress).toEqual(progress);
  clock.set(ORIGIN + 10_000);
  expect(
    (await c.call("threads.list", { workspaceId })).threads.find(({ id }) => id === thread.id)?.agentJobs?.[0]
      ?.progress,
  ).toEqual(progress);

  for (const fields of [
    { percent: -1 },
    { percent: 101 },
    { percent: NaN },
    { percent: "42" },
    { etaSeconds: -1 },
    { etaSeconds: Infinity },
    { etaSeconds: Number.MAX_VALUE },
    { note: 123 },
    { note: "x".repeat(501) },
  ]) {
    await expect(report({ id: job.id, ...fields })).rejects.toMatchObject({ code: "bad_request" });
  }
  await expect(report({ id: job.id, percent: 99 }, other.id)).rejects.toMatchObject({ code: "unauthorized" });
  await expect(report({ id: "worker", percent: 99 }, other.id)).rejects.toMatchObject({ code: "not_found" });
  const userJob = await c.call("jobs.start", { workspaceId, command: "sleep 30" });
  await expect(report({ id: userJob.id, percent: 99 })).rejects.toMatchObject({ code: "unauthorized" });
  await expect(
    k.methods.call(
      "jobs.agent_progress",
      { id: job.id, percent: 99 },
      {
        client: "window",
        connection: null,
        principal: { kind: "window", connection: 1 },
      },
    ),
  ).rejects.toMatchObject({ code: "unauthorized" });

  const note = "x".repeat(500);
  await report({ id: job.id, percent: 0, note });
  await untilHosted(c, "the whole report to be replaced", () => listed()?.progress?.percent === 0);
  expect(listed()?.progress).toEqual({ percent: 0, note });
  await report({ id: "worker" });
  await untilHosted(c, "the progress to clear", () => listed()?.progress === undefined);
  await report({ id: "worker", percent: 100, etaSeconds: 0 });
  await untilHosted(c, "progress before the job ends", () => listed()?.progress?.percent === 100);
  expect(listed()?.progress).toEqual({ percent: 100, etaAt: ORIGIN + 10_000 });

  writeFileSync(join(daemon.workspaces[0] ?? "", "go-progress"), "");
  await untilHosted(c, "the job's end", () => listed()?.state === "completed");
  expect(listed()?.progress).toBeUndefined();
  await expect(report({ id: "worker", percent: 100 })).rejects.toMatchObject({ code: "conflict" });
});

const SCHEDULED = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.jobs.define("tick", { command: "echo tick", schedule: "*/5 * * * *" });
}
`;

// spec: DMN-323
// spec: DMN-990
test("the daemon's scheduler follows its clock option", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-jobs-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  writeFileSync(join(folder, ".omfp", "init.ts"), SCHEDULED);
  const clock = new ManualClock(ORIGIN);
  const { test: daemon, workspaceIds } = await jobsDaemon({
    workspaces: [folder],
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: REAL_HOST_TIMING,
    clock,
  });
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  c.subscribe(jobsTopic(workspaceId));
  const tick = () => c.model.workspaceJobs.get(workspaceId)?.state.jobs.find((job) => job.name === "tick");
  await untilHosted(c, "the declared schedule", () => tick()?.nextAt === ORIGIN + 5 * 60_000);
  clock.set(ORIGIN + 5 * 60_000);
  await untilHosted(c, "the scheduled run", () => tick()?.lastRun?.status === "succeeded");
  expect(tick()).toMatchObject({
    nextAt: ORIGIN + 10 * 60_000,
    lastRun: { trigger: "schedule", startedAt: ORIGIN + 5 * 60_000 },
  });
});

async function withService(kind: "command" | "code" | "prompt", description: string) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-jobs-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  const init = join(folder, ".omfp", "init.ts");
  const declare = (description: string, version = 1) => {
    const action = {
      command: `command: "echo ${version}; exec tail -f /dev/null"`,
      code: `run: ({log}) => { log("${version}"); return new Promise(() => {}); }`,
      prompt: 'prompt: { text: "hang" }',
    }[kind];
    writeFileSync(
      init,
      `export default (ctx) => {
      ctx.jobs.define("service", { ${action}, trigger: "service", description: ${JSON.stringify(description)} });
    };`,
    );
  };
  declare(description);
  const { test: daemon, workspaceIds } = await jobsDaemon({
    workspaces: [folder],
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: REAL_HOST_TIMING,
  });
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  const service = () => c.model.workspaceJobs.get(workspaceId)?.state.jobs.find((job) => job.name === "service");
  c.subscribe(jobsTopic(workspaceId));
  await untilHosted(c, "the service to start", () => service()?.run !== null && service()?.run !== undefined);
  const reload = () => c.call("workspaces.reload_init", { workspaceId });
  const runs = () => c.call("jobs.runs", { workspaceId, job: "service" });
  return { c, daemon, declare, reload, runs, service, workspaceId, init, firstId: service()?.run?.id ?? "" };
}

// spec: DMN-1452
test("reloading identical command declarations twice keeps the same service run", async () => {
  const { firstId, reload, runs } = await withService("command", "first");
  await reload();
  await reload();
  expect((await runs()).runs).toMatchObject([{ id: firstId, status: "running" }]);
});

// spec: DMN-1452
test("reloading identical code declarations twice keeps the same service run", async () => {
  const { firstId, reload, runs } = await withService("code", "first");
  await reload();
  await reload();
  expect((await runs()).runs).toMatchObject([{ id: firstId, status: "running" }]);
});

// spec: DMN-990, DMN-1452, DMN-1454, DMN-326, PRT-350, PRT-612
test.each(["command", "code"] as const)(
  "a %s service keeps its run for a description edit and records why it stops",
  async (kind) => {
    const { c, declare, firstId, init, reload, runs, service, workspaceId } = await withService(kind, "first");
    declare("updated");
    await reload();
    await untilHosted(c, "the description to update", () => service()?.job.description === "updated");
    expect((await runs()).runs).toMatchObject([{ id: firstId, status: "running" }]);

    declare("updated", 2);
    await reload();
    await untilHosted(c, "the changed service to restart", () => !!service()?.run && service()?.run?.id !== firstId);
    expect(service()?.lastRun).toMatchObject({ id: firstId, status: "killed", reason: "definition changed" });

    const replacedId = service()?.run?.id ?? "";
    await c.call("jobs.kill", { jobId: replacedId });
    await untilHosted(c, "the service to stop", () => service()?.status === "stopped");
    expect(service()?.lastRun).toMatchObject({ id: replacedId, status: "killed", reason: "stopped by jobs.kill" });

    const manual = await c.call("jobs.run", { workspaceId, job: "service" });
    await c.call("jobs.enable", { workspaceId, name: "service", enabled: false });
    await untilHosted(c, "the service to be disabled", () => service()?.status === "disabled");
    expect(service()?.lastRun).toMatchObject({ id: manual.id, status: "killed", reason: "job disabled" });

    await c.call("jobs.enable", { workspaceId, name: "service", enabled: true });
    await untilHosted(c, "the re-enabled service to start", () => service()?.status === "running");
    const removedId = service()?.run?.id ?? "";
    c.subscribe(jobTopic(removedId));
    writeFileSync(init, "export default () => {};");
    await reload();
    await untilHosted(c, "the removed run to end", (model) => model.jobs.get(removedId)?.job.status.state === "exited");
    expect((await runs()).runs).toMatchObject([
      { id: removedId, status: "killed", reason: "job removed" },
      { id: manual.id, status: "killed", reason: "job disabled" },
      { id: replacedId, status: "killed", reason: "stopped by jobs.kill" },
      { id: firstId, status: "killed", reason: "definition changed" },
    ]);
  },
);

// spec: DMN-215, DMN-1454, PRT-612
test("replacing a declared command through jobs.start records the stop reason", async () => {
  const { c, firstId, runs, service, workspaceId } = await withService("command", "first");
  await c.call("jobs.start", { workspaceId, command: "true", replaces: firstId });
  await untilHosted(c, "the replaced run to end", () => service()?.lastRun?.id === firstId);
  expect((await runs()).runs).toMatchObject([{ id: firstId, status: "killed", reason: "replaced by jobs.start" }]);
});

// spec: DMN-1454
test.each(["command", "code", "prompt"] as const)(
  "daemon shutdown stores the reason of a %s service run",
  async (kind) => {
    const { c, daemon, firstId } = await withService(kind, "first");
    c.close();
    await daemon.stop();
    using db = new Database(join(daemon.dataDir, "omfp.sqlite"), { readonly: true });
    expect(db.query("SELECT status, reason FROM job_runs WHERE id = ?").get(firstId)).toEqual({
      status: "killed",
      reason: "daemon stopping",
    });
  },
);

const CODE = `import type { Context } from "@omfp/daemon/workspace";

export default function apply(ctx: Context) {
  ctx.jobs.define("hang", { run: () => new Promise(() => {}) });
  ctx.methods.define("crash", () => {
    setTimeout(() => {
      throw new Error("the host crashes");
    }, 0);
    return null;
  });
}
`;

// spec: DMN-994
test("a code run ends with its crashed workspace host, and the job runs again", async () => {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-jobs-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  writeFileSync(join(folder, ".omfp", "init.ts"), CODE);
  const { test: daemon, workspaceIds } = await jobsDaemon({
    workspaces: [folder],
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: REAL_HOST_TIMING,
  });
  const c = client(daemon);
  const workspaceId = workspaceIds[0] ?? "";
  c.subscribe(jobsTopic(workspaceId));
  const hang = () => c.model.workspaceJobs.get(workspaceId)?.state.jobs.find((job) => job.name === "hang");
  await untilHosted(c, "the declared job", () => hang() !== undefined);
  const first = await c.call("jobs.run", { workspaceId, job: "hang" });
  await untilHosted(c, "the run to be running", () => hang()?.status === "running");

  await c.call("workspace.call", { workspaceId, method: "crash", params: {} });
  await untilHosted(c, "the run to end with the host", () => hang()?.lastRun?.id === first.id);
  expect(hang()?.lastRun).toMatchObject({ status: "failed", reason: "the workspace host exited" });
  expect(hang()?.status).toBe("idle");
  const second = await c.call("jobs.run", { workspaceId, job: "hang" });
  expect(second).toMatchObject({ status: "running" });
});

/** Pause a real init after installing a function and before its declarations reach the scheduler. */
async function codeJob() {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "omfp-jobs-")));
  folders.push(folder);
  mkdirSync(join(folder, ".omfp"));
  const write = (value: string, mode: "same" | "changed" | "disabled" | "removed", pause: boolean) => {
    const declare = `ctx.jobs.define("copy", { enabled: ${mode !== "disabled"}, run: () => {
      seen.push(target.value);
      ${mode === "changed" ? 'seen.push("edited");' : ""}
    } });`;
    writeFileSync(
      join(folder, ".omfp", "init.ts"),
      `export default async (ctx) => {
      const target = { value: ${JSON.stringify(value)} };
      const seen = [];
      ctx.methods.define("seen", () => seen);
      ${mode === "removed" ? "" : declare}
      ${pause ? 'await ctx.call("test.waitForJob", {});' : ""}
    };`,
    );
  };
  write("first", "same", false);
  const {
    test: daemon,
    workspaceIds,
    k,
  } = await jobsDaemon({
    workspaces: [folder],
    workspaceHost: new URL("../../src/hosts/workspace.ts", import.meta.url),
    timing: REAL_HOST_TIMING,
  });
  const workspaceId = workspaceIds[0] ?? "";
  const c = client(daemon);
  const args = { workspaceId, job: "copy" };
  const seen = () => c.call("workspace.call", { workspaceId, method: "seen" });
  const reload = () => c.call("workspaces.reload_init", { workspaceId });
  const job = () => c.model.workspaceJobs.get(workspaceId)?.state.jobs.find((entry) => entry.name === "copy");
  c.subscribe(jobsTopic(workspaceId));
  await untilHosted(c, "the first function", () => job()?.job.enabled === true);
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<null>();
  k.methods.define("test.waitForJob", () => {
    ready.resolve();
    return resume.promise;
  });
  return {
    c,
    args,
    write,
    seen,
    reload,
    job,
    host: k.workspaces.require(workspaceId).host,
    ready: ready.promise,
    resume: () => resume.resolve(null),
  };
}

// spec: DMN-991, DMN-1452, DMN-1820
test("a run cannot switch to a disabled replacement while its init file is still loading", async () => {
  const { c, args, write, seen, reload, job, ready, resume } = await codeJob();
  write("replacement", "disabled", true);
  const loading = reload();
  try {
    await within("replacement code waiting in the host", ready);
    const attempt = await c.call("jobs.run", args);
    expect(attempt.status).toBe("failed");
    expect(attempt.reason).toContain("declaration changed");
    expect((await c.call("jobs.runs", args)).runs).toMatchObject([{ id: attempt.id, status: "failed" }]);
  } finally {
    resume();
    await loading;
  }
  expect(await seen()).toEqual([]);
  await untilHosted(c, "the disabled replacement to publish", () => job()?.status === "disabled");
  await c.call("jobs.enable", { workspaceId: args.workspaceId, name: "copy", enabled: true });
  const run = async (version: string) => {
    const accepted = await c.call("jobs.run", args);
    await untilHosted(c, "the current code to finish", () => job()?.lastRun?.id === accepted.id);
    expect(job()?.lastRun?.status).toBe("succeeded");
    expect(await seen()).toEqual([version]);
  };
  await run("replacement");
  write("same source", "disabled", false);
  await reload();
  await run("same source");
});

// spec: DMN-990, DMN-991, DMN-994, DMN-1452, DMN-1454, DMN-1820
test.each([
  ["same", "succeeded", null],
  ["changed", "failed", expect.stringContaining("declaration changed")],
  ["disabled", "killed", "job disabled"],
  ["removed", "killed", "job removed"],
  ["stopped", "killed", "stopped by jobs.kill"],
] as const)("a fresh code run waits for a cold host (%s)", async (outcome, status, reason) => {
  const { c, args, write, seen, job, host, ready, resume } = await codeJob();
  await host.stop();
  write("new worker", outcome === "stopped" ? "same" : outcome, true);
  const pending = c.call("jobs.run", args);
  try {
    await within("the new worker waiting for setup", ready);
    const [active] = (await c.call("jobs.runs", args)).runs;
    if (!active) throw new Error("The new run must have an ID while waiting for the host.");
    expect(active.status).toBe("running");
    const stop = outcome === "stopped" ? c.call("jobs.kill", { jobId: active.id }) : undefined;
    // The next request on this connection crosses the kernel after the stop is issued.
    if (stop) await c.call("jobs.runs", args);
    resume();
    const started = await pending;
    await stop;
    expect(started.id).toBe(active.id);
    if (outcome !== "removed")
      await untilHosted(c, "the cold start to finish", () => job()?.lastRun?.id === started.id);
    expect(await seen()).toEqual(outcome === "same" ? ["new worker"] : []);
    expect((await c.call("jobs.runs", args)).runs).toMatchObject([{ id: active.id, status, reason }]);
  } finally {
    resume();
    await pending;
  }
});
