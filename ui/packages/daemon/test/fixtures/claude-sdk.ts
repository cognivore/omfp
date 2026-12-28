// The narrow Agent SDK surface exercised by the native adapter (DMN-1732, DMN-1805).
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { isObject } from "@omfp/core";

import { patchResponse } from "../swarm/repository.ts";
import { connectTools } from "./tool-client.ts";

type Options = {
  mcpServers?: unknown;
  cwd: string;
  sessionId?: string;
  resume?: string;
  permissionMode: string;
  allowDangerouslySkipPermissions?: boolean;
  model?: string;
  effort?: string;
  canUseTool(name: string, input: unknown, params: unknown): Promise<{ behavior: string }>;
};
export function query({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Options }) {
  if (options.mcpServers !== undefined)
    throw new Error("Claude launch options must never carry a private tool environment.");
  const session_id = options.sessionId ?? options.resume;
  if (!session_id || Boolean(options.sessionId) === Boolean(options.resume))
    throw new Error("Missing session identity");
  if (options.model === "partial")
    return {
      close: () => {
        throw new Error("private partial SDK");
      },
    };
  let tools: Awaited<ReturnType<typeof connectTools>>;
  let logins = 0;
  let probes = 0;
  let currentEffort = options.effort ?? "high";
  let currentModel = options.model;
  let interrupted = Promise.withResolvers<void>();
  const iterator = prompt[Symbol.asyncIterator]();
  let buffered: unknown | undefined;
  let nextInput: Promise<IteratorResult<unknown>> | undefined;
  const pull = () => {
    if (buffered !== undefined) {
      const value = buffered;
      buffered = undefined;
      return Promise.resolve({ done: false as const, value });
    }
    if (nextInput !== undefined) {
      const pending = nextInput;
      nextInput = undefined;
      return pending;
    }
    return iterator.next();
  };
  async function* events() {
    for (;;) {
      const step = await pull();
      if (step.done) return;
      const input = step.value;
      if (
        !isObject(input) ||
        input.session_id !== session_id ||
        !isObject(input.message) ||
        !Array.isArray(input.message.content)
      )
        throw new Error("Missing user content");
      if (options.model === "withdraw") writeFileSync(join(options.cwd, "unexpected-request"), "paid");
      const text = input.message.content[0]?.text;
      const uuid = typeof input.uuid === "string" ? input.uuid : undefined;
      yield {
        type: "system",
        subtype: "init",
        session_id,
        cwd: options.cwd,
        permissionMode: options.permissionMode,
        ...(options.model !== "no-effort" && { effort: currentEffort }),
      };
      if (text === "lost") return;
      if (text === "wait") {
        await interrupted.promise;
        interrupted = Promise.withResolvers<void>();
      }
      if (text === "wait-steer" || text === "wait-steer-late") {
        // Wait for a steered mid-turn message (or an interrupt).
        nextInput = iterator.next();
        const raced = await Promise.race([
          nextInput.then((res) => ({ kind: "input" as const, res })),
          interrupted.promise.then(() => ({ kind: "interrupted" as const })),
        ]);
        if (raced.kind === "input") {
          nextInput = undefined;
          const steered = raced.res.done ? undefined : raced.res.value;
          const steerText =
            isObject(steered) && isObject(steered.message) && Array.isArray(steered.message.content)
              ? steered.message.content[0]?.text
              : undefined;
          const steerUuid = isObject(steered) && typeof steered.uuid === "string" ? steered.uuid : undefined;
          const steerPriority = isObject(steered) ? steered.priority : undefined;
          if (text === "wait-steer") {
            const reply = `folded:${String(steerPriority)}:${String(steerText)}`;
            yield {
              type: "assistant",
              session_id,
              uuid: crypto.randomUUID(),
              message: { content: [{ type: "text", text: reply }] },
            };
            yield {
              type: "result",
              subtype: "success",
              session_id,
              result: reply,
              queued_turn_count: 0,
              user_message_uuids: [uuid, steerUuid].filter((u): u is string => u !== undefined),
            };
            continue;
          }
          // Late steer: current turn finishes with queued_turn_count: 1, then the steered message runs next.
          buffered = steered;
          yield {
            type: "assistant",
            session_id,
            uuid: crypto.randomUUID(),
            message: { content: [{ type: "text", text: "first-done" }] },
          };
          yield {
            type: "result",
            subtype: "success",
            session_id,
            result: "first-done",
            queued_turn_count: 1,
            user_message_uuids: uuid ? [uuid] : [],
          };
          continue;
        }
        interrupted = Promise.withResolvers<void>();
      }
      if (text === "used up" || text === "overloaded" || text === "recovers" || text === "throttled for long") {
        const retry = { type: "system", subtype: "api_retry", max_retries: 10, retry_delay_ms: 500, session_id };
        if (text === "used up") {
          const window = { utilization: 1, resetsAt: 4_000_000_000, status: "rejected" };
          const unifiedWindows = { five_hour: window, seven_day: { utilization: 0.42, status: "allowed" } };
          const info = { status: "rejected", resetsAt: 4_000_000_000, rateLimitType: "five_hour", unifiedWindows };
          yield { type: "rate_limit_event", rate_limit_info: info, session_id };
        } else {
          yield { ...retry, attempt: 1, error_status: 529, error: "overloaded" };
          yield { ...retry, attempt: 2, error_status: 529, error: "overloaded" };
        }
        if (text === "throttled for long") {
          await interrupted.promise;
          interrupted = Promise.withResolvers<void>();
        }
        if (text !== "recovers") {
          const said =
            text === "used up"
              ? "You've hit your 5-hour limit \u00b7 resets 1:13pm (UTC)"
              : "API Error: 529 Overloaded. This is a server-side issue, usually temporary.";
          const error = { error: text === "used up" ? "rate_limit" : "overloaded", is_api_error_message: true };
          const message = { model: "<synthetic>", content: [{ type: "text", text: said }] };
          yield { type: "assistant", session_id, message, ...error };
          yield {
            type: "result",
            subtype: "success",
            is_error: true,
            session_id,
            terminal_reason: "api_error",
            ...(text === "used up"
              ? { api_error_status: 429, api_error: "usage_limit_reached" }
              : { api_error_status: 529 }),
            result: said,
          };
          continue;
        }
      }
      if (text === "too many turns") {
        yield { type: "result", subtype: "error_max_turns", is_error: true, session_id, errors: ["private detail"] };
        continue;
      }
      if (text === "native-agent") {
        const call = { type: "tool_use", name: "Agent", id: "native-id", input: { prompt: "private-agent-prompt" } };
        yield { type: "assistant", session_id, message: { content: [call] } };
        yield {
          type: "assistant",
          session_id,
          parent_tool_use_id: call.id,
          message: { content: [{ type: "text", text: "private-child-text" }] },
        };
        const result = { type: "tool_result", tool_use_id: call.id, content: "private-child-report" };
        yield { type: "user", session_id, message: { content: [result, result] } };
      }
      const reply =
        (typeof text === "string" ? patchResponse(options.cwd, text) : undefined) ??
        (text === "model?"
          ? `model=${currentModel} effort=${currentEffort}`
          : text === "effort?"
            ? `effort=${currentEffort}`
            : typeof text === "string" && text.startsWith("tool:") && tools
              ? await tools.invoke(text.slice(5))
              : text === "permission"
                ? (await options.canUseTool("Bash", { command: "pwd" }, { signal: new AbortController().signal }))
                    .behavior
                : text === "steer-second"
                  ? `second:${String(input.priority)}`
                  : options.resume
                    ? "resumed"
                    : "started");
      const id = options.model === "wrong" ? "other" : session_id;
      yield {
        type: "assistant",
        session_id: id,
        uuid: crypto.randomUUID(),
        message: { content: [{ type: "text", text: reply }] },
      };
      yield {
        type: "result",
        subtype: "success",
        session_id: id,
        result: reply,
        ...(uuid ? { user_message_uuids: [uuid], queued_turn_count: 0 } : {}),
      };
    }
  }
  let closed = false;
  const close = () => {
    if (closed) throw Object.assign(new Error("second cleanup"), { code: "EBUSY" });
    closed = true;
    if (options.model === "paired" || options.model === "closeOnly") throw new Error("private SDK cleanup");
    interrupted.resolve();
    return tools?.close();
  };
  return Object.assign(events(), {
    accountInfo: async () => {
      logins++;
      if (options.model === "checking" && logins === 2) return new Promise<never>(() => {});
      if (options.model === "withdraw" && logins === 2)
        writeFileSync(join(options.cwd, "..", "peers.json"), JSON.stringify({ version: 1, imports: [], exports: [] }));
      return {
        organization: options.model === "moved" && logins > 1 ? "Other" : "Studio",
        email:
          options.model === "personal" || (options.model === "switch-on-approval" && logins > 2)
            ? "personal@example.invalid"
            : "approved@example.invalid",
      };
    },
    initializationResult: async () => ({
      commands: [],
      models:
        options.model === "no-effort"
          ? []
          : [
              {
                value: "claude-opus-5-6",
                resolvedModel: "claude-opus-5-6",
                displayName: "Claude Opus 5.6",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"],
              },
              {
                value: "sonnet",
                resolvedModel: "claude-sonnet-5-6",
                displayName: "Sonnet 5.6",
                description: "Most efficient for simpler tasks",
                supportsEffort: true,
                supportedEffortLevels: ["low", "medium", "high"],
              },
              { value: "claude-haiku-4-5", displayName: "Haiku 4.5", overflow: true },
            ],
    }),
    getSettings: async () => ({ applied: { effort: currentEffort } }),
    setModel: async (model?: string) => {
      if (options.model === "reject-model") throw new Error("private model error");
      currentModel = model;
    },
    applyFlagSettings:
      options.model === "no-effort"
        ? undefined
        : async (settings: { effortLevel?: string | null }) => {
            if (options.model === "reject-effort") throw new Error("private effort error");
            if (typeof settings.effortLevel === "string") currentEffort = settings.effortLevel;
          },
    setMcpServers:
      options.model === "legacy"
        ? undefined
        : async (servers: unknown) => {
            if (options.model === "foreign") return { added: ["other"], removed: [], errors: {} };
            if (options.model === "refused")
              return { added: ["omfp"], removed: [], errors: { omfp: "private SDK failure" } };
            if (options.model === "replaced") return { added: ["omfp"], removed: ["another"], errors: {} };
            if (options.model === "noanswer") throw new Error("private SDK failure");
            tools = await connectTools(servers);
            return { added: ["omfp"], removed: [], errors: {} };
          },
    mcpServerStatus: async () => {
      if (!tools) throw new Error("A pure thread has no tool service.");
      if (options.model === "unreachable") throw new Error("private diagnostic");
      const missing = options.model === "removed" && ++probes > 1;
      const names = missing ? ["omfp_catalog"] : ["omfp_catalog", "omfp_call", "omfp_eval"];
      return [
        {
          name: "omfp",
          status: options.model === "disabled" ? "disabled" : "connected",
          tools: names.map((name) => ({ name })),
        },
      ];
    },
    setPermissionMode: async (mode: string) => {
      if (
        mode !== options.permissionMode ||
        options.model === "managed" ||
        options.model === "paired" ||
        (mode === "bypassPermissions" && !options.allowDangerouslySkipPermissions)
      )
        throw new Error("private diagnostic");
    },
    interrupt: async () => {
      if (options.model === "closeOnly") throw new Error("private SDK interrupt");
      interrupted.resolve();
      return { still_queued: [] };
    },
    close,
    async [Symbol.asyncDispose]() {
      await close();
      if (options.model === "drain") throw Object.assign(new Error("private transcript write"), { code: "EIO" });
    },
  });
}
