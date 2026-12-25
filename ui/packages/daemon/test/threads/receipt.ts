/** Hold a real host's reply between the worker port and the kernel's prompt admission (DMN-1914). */
import { activity } from "@omfp/core";
import type { Client } from "../../../client/src/index.ts";
import { SettledTimes, threadWait, WaitCancels } from "../../src/features/agents/wait.ts";
import type { KernelContext } from "../../src/kernel/context.ts";
import { within } from "../kernel/support.ts";

/** Run the turn, stop or crash before releasing its receipt to the waiting caller. */
export async function earlyEnd(k: KernelContext, user: Client, threadId: string, end: "done" | "stopped" | "failed") {
  const times = new SettledTimes(k);
  const thread = k.threads.require(threadId);
  const host = await thread.start();
  const ended = Promise.withResolvers<void>();
  const unsubscribe = k.threads.onThreadEvent(threadId, (event) => {
    if (
      end === "done" ? activity(event)?.type === "agent_settled" : event.kind === "process" && event.state.state === end
    ) {
      ended.resolve();
    }
  });
  const send = host.call.bind(host);
  host.call = async (method, params, deadline) => {
    const reply = await send(method, params, deadline);
    if (method === "thread.prompt") {
      if (end === "stopped") await thread.stop();
      await within(`the turn to end as ${end} before its receipt`, ended.promise);
    }
    return reply;
  };
  try {
    const text = end === "stopped" ? "hang" : end === "failed" ? "crash" : "quick";
    const { promptId } = await user.call("thread.prompt", { threadId, text });
    const status = times.prompt(thread, promptId);
    const inFlight = times.inFlight(thread);
    const answer = await threadWait(k, times, new WaitCancels(), "observer", { threadId, promptId, timeoutSeconds: 1 });
    return { status, inFlight, answer: answer.status };
  } finally {
    host.call = send;
    unsubscribe();
  }
}
