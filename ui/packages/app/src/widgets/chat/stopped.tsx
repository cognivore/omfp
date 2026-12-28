/**
 * The notice of a turn its provider stopped (UI-2151): at the bottom of the transcript while the thread's summary
 * carries `retry`, so until the next turn starts. It says why, when the daemon has the agent continue, and the limits
 * of the account (UI-2153); its buttons try at once (`thread.retry`, as `:retry`), and end or set the daemon's own next
 * try (`thread.auto_retry`, UI-2152).
 */

import { Button, Icon } from "omfp/kit";
import { AccountLimits, stoppedTurn, strings, useThreadActions, useThreadSummary, useTickingClock } from "omfp/sdk";
import { type ReactNode, useState } from "react";

const text = strings.chat.stopped;

export function StoppedTurn({ threadId }: { threadId: string }): ReactNode {
  const summary = useThreadSummary(threadId);
  const now = useTickingClock(summary?.retry?.at ?? summary?.retry?.resetsAt);
  const turn = stoppedTurn(summary, now);
  const actions = useThreadActions();
  const [pending, setPending] = useState<"now" | "offer">();
  if (turn === undefined) {
    return null;
  }
  const press = (which: "now" | "offer", action: () => Promise<void>) => () => {
    setPending(which);
    void action().finally(() => setPending(undefined));
  };
  const offer = text.offers[turn.offer];
  return (
    <div className="omfp-notice omfp-stopped" data-testid="stopped-turn" data-level="warning">
      <Icon name="clock" />
      <p className="omfp-stopped__text">
        <span role="status">{turn.text}</span>
        {turn.wait !== undefined && (
          <span className="omfp-stopped__wait" aria-hidden="true" data-testid="stopped-wait">
            {turn.wait}
          </span>
        )}
      </p>
      <span className="omfp-stopped__actions">
        <Button
          size="sm"
          variant={turn.offer === "keep-trying" ? "primary" : "secondary"}
          icon={<Icon name="play" />}
          isPending={pending === "now"}
          isDisabled={pending === "offer"}
          aria-description={text.nowHint}
          data-testid="retry-now"
          onPress={press("now", () => actions.retry(threadId))}
        >
          {text.now}
        </Button>
        <Button
          size="sm"
          variant={turn.offer === "at-reset" ? "primary" : "secondary"}
          isPending={pending === "offer"}
          isDisabled={pending === "now"}
          aria-description={offer.hint}
          data-testid="retry-offer"
          data-offer={turn.offer}
          onPress={press("offer", () => actions.autoRetry(threadId, turn.offer !== "cancel"))}
        >
          {offer.label}
        </Button>
      </span>
      <AccountLimits threadId={threadId} />
    </div>
  );
}
