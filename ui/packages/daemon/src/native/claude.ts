/**
 * One local Claude Agent SDK query per thread (DMN-1732). The SDK and executable belong to the configured
 * profile. The SDK owns conversation history and native tools. Raw SDK exceptions never leave this worker. The reply
 * Claude Code writes for a request its provider refused becomes the reason of the failed turn (DMN-2099, DMN-2100).
 */
import { pathToFileURL } from "node:url";
import { type AssistantContent, decode, isObject, type ThreadEvent } from "@omfp/core";
import type { AvailableModel } from "@omfp/protocol";
import type { ModelChoiceState } from "../agent/operations.ts";
import { RpcFailure } from "../rpc.ts";
import { admission, type NativeOptions } from "./account.ts";
import { Approvals } from "./approvals.ts";
import { Cards } from "./cards.ts";
import { claudeModelId, claudeModels, claudeSettings, inUse, levelFor } from "./catalog.ts";
import { type ModelPick, type NativeChoices, type Session, type Turn, unknownLevel } from "./conversation.ts";
import { AccountLimits, claudeErrorReply, claudeFailure, claudeLimits, claudeRetry, failTurn } from "./limits.ts";
import { observe, requireTools } from "./readiness.ts";
import { lost } from "./requests.ts";
import { NativeResources } from "./resources.ts";

type Message = Parameters<Session["run"]>[0];
type Publish = (event: ThreadEvent) => void;

interface Query {
  accountInfo?(): Promise<unknown>;
  setMcpServers?(servers: {
    readonly omfp: NonNullable<NativeOptions["bridge"]> & { readonly type: "stdio" };
  }): Promise<unknown>;
  mcpServerStatus?(): Promise<unknown>;
  supportedModels?(): Promise<unknown>;
  getSettings?(): Promise<unknown>;
  applyFlagSettings?(settings: { readonly effortLevel?: string | null }): Promise<void>;
  setModel?(model?: string): Promise<void>;
  initializationResult(): Promise<unknown>;
  setPermissionMode(mode: string): Promise<void>;
  interrupt(options?: { readonly cancelQueued?: boolean }): Promise<unknown>;
  next(): Promise<IteratorResult<unknown>>;
}

const Added = decode.struct({
  added: decode.bounded(decode.oneOf(["omfp"]), 1, 1),
  removed: decode.bounded(decode.str, 0),
  errors: decode.exact(decode.struct({})),
});
function isQuery(value: unknown): value is Query {
  return (
    isObject(value) &&
    ["initializationResult", "setPermissionMode", "interrupt", "next"].every((key) => typeof value[key] === "function")
  );
}

type Input = { readonly message: Message; readonly uuid: string; readonly priority?: "now" | "next" | "later" };
class Prompts {
  readonly #pending: (Input | undefined)[] = [];
  #slot: ReturnType<typeof Promise.withResolvers<Input | undefined>> | undefined;
  #closed = false;
  constructor(private readonly sessionId: string) {}
  put(input?: Input) {
    if (this.#closed) return;
    if (input === undefined) {
      this.#closed = true;
      this.#pending.length = 0;
    }
    if (this.#slot) {
      const slot = this.#slot;
      this.#slot = undefined;
      slot.resolve(input);
    } else {
      this.#pending.push(input);
    }
  }
  async *stream() {
    for (;;) {
      let value: Input | undefined;
      if (this.#pending.length > 0) {
        value = this.#pending.shift();
      } else {
        const slot = Promise.withResolvers<Input | undefined>();
        this.#slot = slot;
        value = await slot.promise;
      }
      if (!value) return;
      const {
        message: { text, images },
        uuid,
        priority,
      } = value;
      const content = [
        ...(text ? [{ type: "text", text }] : []),
        ...(images ?? []).map((image) => ({
          type: "image",
          source: { type: "base64", media_type: image.mimeType, data: image.data },
        })),
      ];
      yield {
        type: "user",
        message: { role: "user", content },
        session_id: this.sessionId,
        uuid,
        parent_tool_use_id: null,
        ...(priority !== undefined ? { priority } : {}),
      };
    }
  }
}

const deny = () => ({
  behavior: "deny",
  message: "This tool needs an explicit permission that is unavailable for this turn.",
});
async function ask(questions: Approvals, name: string, input: unknown, context: unknown) {
  if (!isObject(input) || !isObject(context) || !(context.signal instanceof AbortSignal) || context.signal.aborted)
    return deny();
  const summary = JSON.stringify(input);
  if (summary.length > 8192) return deny();
  const answer = Promise.withResolvers<boolean>();
  const cancel = questions.ask(`Allow Claude to use ${name}?`, summary, (decision) =>
    answer.resolve(decision === "allow"),
  );
  if (!cancel) return deny();
  context.signal.addEventListener("abort", cancel, { once: true });
  try {
    return (await answer.promise) ? { behavior: "allow", updatedInput: input } : deny();
  } finally {
    context.signal.removeEventListener("abort", cancel);
  }
}

function output(turn: Turn, frame: Record<string, unknown>, tools: Cards) {
  if (frame.parent_tool_use_id != null) return;
  if (frame.type === "stream_event" && isObject(frame.event)) {
    const event = frame.event;
    if (event.type === "message_start")
      turn.emit({
        type: "message_start",
        message: { role: "assistant", content: [], provider: "claude", timestamp: Date.now() },
      });
    if (
      event.type === "content_block_delta" &&
      isObject(event.delta) &&
      event.delta.type === "text_delta" &&
      typeof event.delta.text === "string"
    ) {
      turn.emit({
        type: "message_update",
        assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: event.delta.text },
      });
    }
  }
  if (!isObject(frame.message) || !Array.isArray(frame.message.content)) return;
  const blocks = frame.message.content.filter(isObject);
  if (frame.type === "assistant") {
    const content: AssistantContent[] = [];
    for (const block of blocks) {
      if (block.type === "text" && typeof block.text === "string") content.push({ type: "text", text: block.text });
      if (block.type !== "tool_use" || typeof block.id !== "string" || typeof block.name !== "string") continue;
      const call = tools.start(block.id, block.name);
      if (call) content.push(call);
    }
    turn.emit({
      type: "message_end",
      message: {
        role: "assistant",
        content,
        provider: "claude",
        timestamp: Date.now(),
        stopReason: content.some((block) => block.type === "toolCall") ? "toolUse" : "stop",
      },
    });
  }
  if (frame.type === "user") {
    for (const block of blocks) {
      const toolCallId = block.tool_use_id;
      if (block.type !== "tool_result" || typeof toolCallId !== "string") continue;
      tools.finish(
        toolCallId,
        block.is_error === true
          ? "failed"
          : block.is_error === undefined || block.is_error === false
            ? "completed"
            : "unknown",
        typeof block.content === "string" ? block.content : undefined,
      );
    }
  }
}

/** Follows one turn for what the provider refused in it. */
class Provider {
  /** The reply Claude Code wrote for a failed request, until the model answers again. */
  #shown: string | undefined;
  #refused: ReturnType<typeof claudeLimits>["refused"];
  /** The attempt of the retry under way. */
  #attempt: number | undefined;

  constructor(
    private readonly turn: Turn,
    private readonly limits: AccountLimits,
  ) {}

  /** Whether `frame` was only about the provider, and is no part of the conversation. */
  takes(frame: Record<string, unknown>): boolean {
    if (frame.type === "rate_limit_event") {
      const { windows, refused } = claudeLimits(frame.rate_limit_info);
      this.limits.note(windows);
      this.#refused = refused;
      return true;
    }
    if (frame.type === "system") {
      const retry = frame.subtype === "api_retry" ? claudeRetry(frame) : undefined;
      if (!retry) return false;
      this.#attempt = retry.attempt;
      this.turn.emit(retry);
      return true;
    }
    if (frame.parent_tool_use_id != null || (frame.type !== "assistant" && frame.type !== "stream_event")) return false;
    const shown = claudeErrorReply(frame);
    this.#shown = shown;
    if (shown === undefined) this.retried({ success: true });
    return shown !== undefined;
  }

  /** The turn ended with `result`. */
  finish(result: Record<string, unknown>) {
    const shown = this.#shown;
    const refused = this.#refused;
    this.#shown = undefined;
    this.#refused = undefined;
    if (this.turn.signal.aborted) return;
    if (result.subtype === "success" && result.is_error !== true && shown === undefined) {
      this.retried({ success: true });
      return;
    }
    const reason = claudeFailure(result, shown, refused, Date.now()) ?? {
      message: "Claude Code stopped before completing the request. Check the session and its account before retrying.",
    };
    this.retried({ success: false, finalError: reason.message });
    failTurn(this.turn, "claude", reason);
  }

  retried(outcome: { readonly success: true } | { readonly success: false; readonly finalError: string }) {
    if (this.#attempt === undefined) return;
    this.turn.emit({ type: "auto_retry_end", attempt: this.#attempt, ...outcome });
    this.#attempt = undefined;
  }
}

export async function openClaude(
  options: NativeOptions & { readonly sdk: string },
  resume: string | undefined,
  publish: Publish,
) {
  const id = resume ?? crypto.randomUUID();
  const full = options.access === "full";
  const mode = full ? "bypassPermissions" : "default";
  const prompts = new Prompts(id);
  let active: Turn | undefined;
  let activeUuids: Set<string> | undefined;
  let query: Query;
  let models: readonly AvailableModel[] = [];
  let activeModelId: string | undefined = options.model;
  let currentLevel: string | undefined;
  const check = admission("claude", options, async () => query.accountInfo?.());
  const questions = new Approvals(check, publish);
  const limits = new AccountLimits(options.limits);
  const resources = new NativeResources();
  try {
    const sdk: unknown = await import(pathToFileURL(options.sdk).href);
    if (!isObject(sdk) || typeof sdk.query !== "function") throw lost("SDK export");
    const candidate: unknown = sdk.query({
      prompt: prompts.stream(),
      options: {
        cwd: options.cwd,
        env: { ...options.env },
        pathToClaudeCodeExecutable: options.command[0],
        permissionMode: mode,
        ...(full ? { allowDangerouslySkipPermissions: true } : {}),
        ...(resume ? { resume } : { sessionId: id }),
        ...(options.model ? { model: options.model } : {}),
        ...(options.thinkingLevel ? { effort: options.thinkingLevel } : {}),
        settingSources: ["user", "project", "local"],
        includePartialMessages: true,
        canUseTool: async (name: string, input: unknown, context: unknown) =>
          full || !active || active.signal.aborted ? deny() : ask(questions, name, input, context),
      },
    });
    if (!isObject(candidate)) throw lost("SDK query");
    // The SDK's synchronous close only signals EOF. Its async disposer also waits for the CLI (DMN-1805).
    const dispose = Symbol.asyncDispose in candidate ? candidate[Symbol.asyncDispose] : undefined;
    const close = typeof dispose === "function" ? dispose : candidate.close;
    if (typeof close !== "function") throw lost("SDK close");
    resources.defer("Claude", () => close.call(candidate));
    if (!isQuery(candidate)) throw lost("SDK query");
    query = candidate;
    const init = await query.initializationResult();
    if (!isObject(init) || !Array.isArray(init.commands)) throw lost("SDK initialization");
    let listed: unknown = init.models;
    if ((!Array.isArray(listed) || listed.length === 0) && typeof query.supportedModels === "function")
      listed = await observe(undefined, async () => query.supportedModels?.()).catch(() => undefined);
    const settled = claudeSettings(
      typeof query.getSettings === "function"
        ? await observe(undefined, async () => query.getSettings?.()).catch(() => undefined)
        : undefined,
    );
    models = claudeModels(listed, settled);
    activeModelId = claudeModelId(listed, activeModelId ?? settled.model);
    currentLevel =
      options.thinkingLevel ??
      (activeModelId ? settled.modelEfforts?.[activeModelId] : undefined) ??
      settled.appliedEffort ??
      settled.effort;
    // Ask the installed CLI to apply this mode before releasing any input.
    await query.setPermissionMode(mode);
    await check(() => undefined);
  } catch (error) {
    prompts.put();
    if (error instanceof RpcFailure && (error.code === "unauthorized" || error.code === "conflict"))
      return resources.failed(error);
    return resources.failed(
      new RpcFailure(
        "unsupported",
        "Claude Code could not prepare this session and its access mode. No prompt was sent. Check the installed Agent SDK, CLI and profile settings.",
      ),
    );
  }
  // Some SDKs put launch-time MCP configuration on the command line. Send the private
  // environment over the running session's control channel only (DMN-1784).
  const { bridge } = options;
  if (bridge) {
    const added = await observe(undefined, async () =>
      decode.decodeOrUndefined(Added, await query.setMcpServers?.({ omfp: { type: "stdio", ...bridge } })),
    );
    if (!added) {
      prompts.put();
      return resources.failed(
        new RpcFailure(
          "unsupported",
          "Claude Code could not confirm the OMFP tool connection. No prompt was sent. Check the SDK and CLI for setMcpServers support, or choose native tools only.",
        ),
      );
    }
  }
  const levels = () => inUse(models, activeModelId)?.thinkingLevels ?? [];
  const current = (): ModelChoiceState => {
    const model = inUse(models, activeModelId);
    const id = activeModelId ?? model?.id;
    return {
      model:
        id === undefined ? null : { provider: "claude", id, name: models.find((one) => one.id === id)?.name ?? id },
      thinkingLevel: (model && levelFor(model, currentLevel ?? options.thinkingLevel)) ?? "",
    };
  };
  const { applyFlagSettings, setModel } = query;
  const applyLevel = async (level: string) => {
    try {
      await applyFlagSettings?.call(query, { effortLevel: level });
    } catch {
      throw new RpcFailure(
        "unsupported",
        "Claude Code could not apply the requested reasoning level. The previous setting remains in force.",
      );
    }
    currentLevel = level;
  };
  const choices: NativeChoices | undefined =
    models.length === 0
      ? undefined
      : {
          list: () => models,
          current,
          ...(typeof setModel === "function" && {
            async setModel({ modelId, thinkingLevel }: ModelPick) {
              try {
                await setModel.call(query, modelId);
              } catch {
                throw new RpcFailure(
                  "unsupported",
                  "Claude Code could not switch to this model. The previous one remains in use.",
                );
              }
              activeModelId = modelId;
              if (thinkingLevel !== undefined && typeof applyFlagSettings === "function")
                await applyLevel(thinkingLevel);
              return current();
            },
          }),
          ...(typeof applyFlagSettings === "function" &&
            models.some((model) => model.thinkingLevels?.length) && {
              thinking: {
                levels,
                async set(level: string) {
                  if (!levels().includes(level)) throw unknownLevel(level, levels());
                  await applyLevel(level);
                  return current();
                },
              },
            }),
        };
  return {
    id,
    ...(choices === undefined ? {} : { choices }),
    async close() {
      questions.clear();
      prompts.put();
      await resources.close();
    },
    answer: questions.answer,
    async steer(message: Message, signal: AbortSignal) {
      const current = active;
      const uuids = activeUuids;
      if (!current || !uuids)
        throw new RpcFailure("conflict", "No active Claude turn. Send the message as a new prompt.");
      if (options.bridge) await requireTools("claude", signal, async () => query.mcpServerStatus?.());
      const uuid = crypto.randomUUID();
      await check(() => {
        if (active !== current || activeUuids !== uuids || current.signal.aborted)
          throw new RpcFailure("conflict", "The Claude turn ended before steering. Send a new prompt.");
        uuids.add(uuid);
        prompts.put({ message, uuid, priority: "now" });
      }, signal);
    },
    async run(message: Message, turn: Turn) {
      if (options.bridge) await requireTools("claude", turn.signal, async () => query.mcpServerStatus?.());
      const uuid = crypto.randomUUID();
      const uuids = new Set<string>([uuid]);
      const interrupted = Promise.withResolvers<never>();
      let deadline: Timer | undefined;
      const interrupt = () => {
        questions.clear();
        const fail = () => {
          if (active !== turn) return;
          interrupted.reject(lost("Claude interrupt"));
          // Session drainage observes this same attempt, including any failure, after the interrupted turn.
          void resources.close().catch(() => {});
        };
        deadline = setTimeout(fail, 12_000);
        void query.interrupt({ cancelQueued: true }).then((receipt) => {
          if (
            isObject(receipt) &&
            Array.isArray(receipt.still_queued) &&
            receipt.still_queued.some((queued) => typeof queued === "string" && uuids.has(queued))
          )
            fail();
        }, fail);
      };
      const tools = new Cards("claude", turn);
      const provider = new Provider(turn, limits);
      try {
        await check(() => {
          active = turn;
          activeUuids = uuids;
          turn.signal.addEventListener("abort", interrupt, { once: true });
          turn.accept();
          prompts.put({ message, uuid });
        }, turn.signal);
        const read = async () => {
          for (;;) {
            const pause = options.waitForDelivery?.();
            if (pause) await pause;
            const { done, value } = await query.next();
            if (done || !isObject(value) || typeof value.type !== "string") throw lost("Claude result");
            if (value.session_id !== undefined && value.session_id !== id) throw lost("Claude identity");
            if (value.type === "system" && value.subtype === "init") {
              if (value.cwd !== options.cwd || value.permissionMode !== mode) throw lost("Claude settings");
              if (typeof value.model === "string" && value.model.trim()) activeModelId = value.model.trim();
              if (typeof value.effort === "string" && value.effort.trim()) currentLevel = value.effort.trim();
            }
            if (value.type === "result") {
              if (value.session_id !== id) throw lost("Claude result identity");
              provider.finish(value);
              if (Array.isArray(value.user_message_uuids)) {
                for (const consumed of value.user_message_uuids) {
                  if (typeof consumed === "string") uuids.delete(consumed);
                }
              } else if (typeof value.user_message_uuid === "string") {
                uuids.delete(value.user_message_uuid);
              }
              const queued = typeof value.queued_turn_count === "number" ? value.queued_turn_count : 0;
              const morePending =
                !turn.signal.aborted && (queued > 0 || (Array.isArray(value.user_message_uuids) && uuids.size > 0));
              if (!morePending) return;
              continue;
            }
            if (!provider.takes(value)) output(turn, value, tools);
          }
        };
        await Promise.race([read(), interrupted.promise]);
      } finally {
        clearTimeout(deadline);
        turn.signal.removeEventListener("abort", interrupt);
        questions.clear();
        active = undefined;
        activeUuids = undefined;
        provider.retried({ success: false, finalError: "Retry cancelled" });
        await tools.close(options.waitForDelivery);
      }
    },
  };
}
