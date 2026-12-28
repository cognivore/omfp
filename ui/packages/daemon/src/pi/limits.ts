/**
 * Whether waiting can help a model call pi gave up on (DMN-2099): after its own short retries (AGT-435), or at once
 * for an allowance that comes back in hours, which pi does not try again at all. Pi hands on what its provider wrote,
 * so the text decides.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { isContextOverflow, isRetryableAssistantError } from "@earendil-works/pi-ai/compat";
import type { TurnFailure } from "@omfp/core";
import { resetIn } from "../agent/limits.ts";

type Failed = Pick<AssistantMessage, "stopReason" | "errorMessage">;

/** Only the owner of the account can lift these, though some say they are a quota. */
const LASTING =
  /insufficient_quota|out of budget|individual_usage_limit_exceeded|is not available on the .{1,60} plan\b/i;
/** An allowance that resets: ChatGPT, OpenCode, Z.ai (code 1308), Google. */
const USED_UP =
  /usage.?limit|usage_limit|"code"\s*:\s*"?1308(?!\d)|RESOURCE_EXHAUSTED|quota exceeded|allowance reached|reached (?:your monthly|today's) .{0,80}?(?:allowance|limit)/i;

export function piFailure(message: Failed, now = Date.now()): TurnFailure | undefined {
  const text = message.errorMessage;
  if (message.stopReason !== "error" || !text || LASTING.test(text)) return undefined;
  if (USED_UP.test(text)) {
    const resetsAt = resetIn(text, now);
    return { kind: "limit", ...(resetsAt !== undefined && { resetsAt }) };
  }
  // Both read the reason and the text of a failed reply, and nothing else of it.
  const reply = message as AssistantMessage;
  return !isContextOverflow(reply) && isRetryableAssistantError(reply) ? { kind: "busy" } : undefined;
}
