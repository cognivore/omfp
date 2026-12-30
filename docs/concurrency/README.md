# What survives a retry in OMFP?

Written with OpenAI Codex (GPT-6). Reasoning effort unavailable.
Thread startup checks by OpenAI Codex (GPT-6). Reasoning effort unavailable.

If one machine answers that it was too busy to start a task, the sender
can ask another machine to do it. A late copy of the first message must
then be harmless. If the answer never arrives, the sender has less
information. It must check the original attempt before it can say what
happened.

## What to check

The original review started at `fb293633`. Compare the following
observations against the daemon and the replays in the same checkout.
Daemon paths below are relative to `ui/packages/daemon/src`. A restart preserves
committed rows and loses in-memory decisions. The network can delay, drop,
repeat and reorder whole requests or replies. The peers keep their own
clocks. Tests advance them explicitly where a deadline matters.

| What the user can count on | Where to check |
| --- | --- |
| A first send has one row while its reply is pending. It keeps its message through a failed start. Another window can start an identical chat independently. | UI-012, UI-2179, UI-2181, UI-1749, PRT-753. `startup.qnt`, `kernel/connection.ts`, `kernel/kernel.ts`, `ui/packages/client/src/session.ts` and `ui/packages/app/src/sdk/actions.ts` |
| Enter and the buttons use the same readiness checks. Sending a draft gives immediate feedback. An outstanding message in another chat must not change this one. | UI-023, UI-030, UI-064, UI-1727, UI-1967 through UI-1976. In `ui/packages/app/src`, see `widgets/chat/composer.tsx`, `widgets/chat/sending.tsx`, `widgets/header/header.tsx` and `sdk/actions.ts` |
| Updating a list of commands cannot make Enter run another option in the highlighted row. | UI-095, UI-431, UI-1110, UI-1977. `ui/packages/app/src/frame/command-line.tsx` and `sdk/commands.ts` |
| A window opening during a reload can still fetch unchanged widgets. Each host publishes the replacement set once the load finishes. | DMN-972, DMN-974, DMN-1290, DMN-1918. `workspace/init-files.ts` load, `workspace/registry.ts` batchReload and `features/views/hub.ts` windowScope |
| A refused attempt cannot later start. Repeating an admitted attempt reads the same assignment. A stop that arrives first outlasts the message. An unanswered send permits observation only. | DMN-1753, DMN-1756, AGT-532, AGT-540. `peer/inbox.ts` receive, `peer/turn.ts` remoteTurn and `swarm/book.ts` RunBook |
| One machine's clock can be ahead. A decline or acknowledged Stop must still rule out starting that same ticket later, including a copy delivered when its deadline enters the receiving machine's 31-minute window. | DMN-1753, DMN-1756, DMN-1758. `peer/inbox.ts` receive, `peer/channel.ts` exchange, `peer/fleet.ts` halt and `swarm/book.ts` withdrawn |
| While a receipt is retained, sending the same handoff twice gives one draft. Two reviewers can start or dismiss it only once. After a successful start, opening the same link finds that thread. Returning a note makes a separate link. | DMN-1800, DMN-1801, DMN-1806. `features/handoffs.ts` send, reviewed and start, `handoff/mailbox.ts` record, finish and reopen, `features/threads.ts` firstPrompt |
| At the 256-receipt limit a new decision must make room. If that write fails before the first prompt and the new thread is removed, an unexpired draft must not become a link to the missing thread. Reopening must find the draft or its own thread. | DMN-1800, DMN-1801, DMN-1806. `handoff/mailbox.ts` finish and expire, `features/handoffs.ts` attach, `features/threads.ts` cleanup on attach failure |
| Before sending a handoff, the sender reserves its link. A failed reservation must leave at most 256 saved receipts and must not deliver the message. | DMN-1800, DMN-1806. `features/handoffs.ts` send and `handoff/mailbox.ts` record and expire |
| Two runs competing for the last slot cannot both use it. A late result cannot win after cancellation or expiry. An uncertain attempt or an unconfirmed stop still occupies its slot after restart. | DMN-1740, DMN-1741, DMN-1758, DMN-1768, AGT-531 through AGT-533. `swarm/dispatch.ts` Dispatcher, `swarm/schedule.ts` decide and finish, `swarm/control.ts` recover |
| If a normal chat has already sent a turn to a provider, a managed run must count that work while the provider decides whether to accept it. A refusal should free the slot. This also applies when the thread takes its next queued message. | DMN-1750, AGT-531. `swarm/local.ts` otherUsage, `features/lifecycle.ts` hasPendingWork, `kernel/threads.ts` call and `native/conversation.ts` say and run |
| An ordinary Pi turn still owns its slot between acceptance and the first visible start event. A command handled without a turn must leave the slot usable. | DMN-1750, DMN-1723. `hosts/thread.ts` say and session subscription, `kernel/threads.ts` callHost, `swarm/dispatch.ts` wake and `swarm/local.ts` otherUsage |
| Losing confirmation of a SQLite claim or stop must leave the user able to stop the saved attempt. A stale in-memory copy cannot keep dispatching on a stopped run or obstruct other runs indefinitely. | DMN-1740, DMN-1741, DMN-1768. `swarm/book.ts` save and `swarm/dispatch.ts` control, save and suspend |
| A parent gets each child report once, on its own conversation. A rejected send leaves the reports available. A guide sent during a turn belongs to a later turn. | AGT-530, AGT-537, AGT-543. `swarm/schedule.ts` inbox and finish, `swarm/message.ts` message |
| Only the tested branch update may be sent. A lost push reply allows inspection, never a second push for that delivery. | DMN-1745, DMN-1748, PRT-645. `swarm/outbox.ts` consider, `swarm/publish.ts` publish and observe |
| A stopped run can inspect an unconfirmed push. Doing so must leave a store the next daemon can reopen, including when all 32 open-run positions are taken. | DMN-1740, DMN-1748, PRT-645. `swarm/book.ts` active, start and save, `swarm/control.ts` inspect, `swarm/dispatch.ts` control, `../../protocol/src/swarm.ts` swarmStatus |
| One job name has at most one running instance in a workspace. A stale service timer cannot start a replacement manual job. Interrupted runs stay visible. | DMN-324, DMN-326, DMN-330, DMN-1452. `features/jobs/declared.ts` apply, start and afterEnd, `features/jobs/store.ts` RunStore |
| A request for a code job cannot run another declaration under the same name. A new request during recovery waits for the full registry. | DMN-990, DMN-991, DMN-994, DMN-1452, DMN-1920. `features/jobs.ts`, `features/jobs/declared.ts`, `workspace/registry.ts` and `workspace/runs.ts` |
| A creator or job owns the first send through setup. A competing message cannot disappear in rollback or decide a reused job's result. Settings cannot revive a stopped worker. | DMN-211, DMN-992, DMN-993, DMN-1069, DMN-1911, DMN-1917. `kernel/threads.ts` reservePrompt, `features/jobs/declared.ts` startPrompt and follow, `features/threads.ts` firstPrompt and checkSender |
| A job that runs a local command finishes even without a model turn. A turn's own result survives an early settlement. | DMN-992, DMN-1723, DMN-1912, AGT-345. `features/jobs/declared.ts` startPrompt, follow and promptEnded, `hosts/thread.ts` say |
| A wait for a queued native prompt cannot finish on the previous turn's reply. A wait for the whole thread stays open through the gap between turns. | AGT-345, DMN-1750, DMN-1913. `native/conversation.ts` run, `kernel/threads.ts` continues, `features/agents/wait.ts` end and inFlight |
| A turn can finish, fail or stop before the caller gets its prompt ID. Waiting on that ID must still give the original result, even if another turn has started. | AGT-345, DMN-1914. `hosts/thread.ts` say, `native/conversation.ts` say and start, `features/agents/wait.ts` SettledTimes |
| A removed or returned native draft cannot inherit another turn's reply. Queued work stranded by lost contact must fail its waits without an automatic resend. | AGT-345, DMN-1729, DMN-1772, DMN-1915. `native/conversation.ts` queue, run and stop, `features/agents/wait.ts` SettledTimes |
| One child result goes to one waiting call. A cancelled call cannot read a result. A second wait can receive another matching child or learn that none remain. | AGT-345, AGT-382, AGT-383, DMN-1916. `features/subagents.ts` wait and end, `features/agents/wait.ts` WaitCancels and threadWait |
| A job that reuses a thread must leave a user's turn alone once the agent has begun preparing it. If the run is due, record a busy skip. If started by hand, return a conflict without recording a failed run. | DMN-324, DMN-992. `features/jobs/declared.ts` startPrompt, follow and isBusy, `kernel/threads.ts` callHost, `hosts/thread.ts` say and `pi/features/conventions.ts` before_agent_start |
| A native turn with an unknown outcome cannot be sent again automatically. Concurrent queue edits and stops cannot take one draft twice. The idle reaper must leave active calls alone. | DMN-1729, DMN-1734, DMN-1772, DMN-034. `native/journal.ts` run and resume, `native/conversation.ts` say and stop, `features/lifecycle.ts` reap |
| One question can receive one decision. Retiring a question or replacing a tool while a decision is pending makes that old decision unusable, even if the original definition returns. | DMN-1736, DMN-1770, DMN-1794. `native/approvals.ts` answer and finish, `native/access.ts` confirm and execute, `features/approvals.ts` and `workspace/tools.ts` run |
| Stop returns every waiting Pi draft once. Another window cannot add to the cleared queue while Stop waits for the turn to settle. | DMN-1068, DMN-1251, DMN-1723, DMN-1808. `hosts/thread.ts` say and stop, `pi/features/session-ops.ts` takeQueue |
| A prompt waiting for startup cannot move to another workspace or revive a stopped thread. The next worker must wait for the old one to drain even after a move. | DMN-070, DMN-1069, DMN-1785, DMN-1909, PRT-085. `kernel/threads.ts` start, call, stop and rebind, `features/threads/manage.ts` reorder, `supervisor.ts` start |
| A missed call deadline must leave a responsive worker alone. If both a call probe and a heartbeat report the same stalled worker, the replacement must survive the later report. | D-24, DMN-1717. `supervisor.ts` call, ping and fail |
| A stop from a crash listener cancels the restart. A call joins the restart or starts a fresh worker after a stop. A cancelled retry after refused setup costs no restart. | DMN-1717, DMN-1785, DMN-1910, DMN-1919. `supervisor.ts` fail, start, schedule and stop, `kernel/threads.ts` exited |
| An old start can finish its preparation after a stop. Cleanup must leave the new worker in place for both callers. | DMN-1717. `supervisor.ts` schedule and launch |

The safety checks assume an intact SQLite file, one kernel
owner of each data directory, and normal protocol peers. They make no
promise of eventual progress during an outage, permanent handoff deduplication
after the 256-receipt window, or exactly-once execution by an external
provider. A reply is evidence of what the client was told. Reopen the store
and count calls at the worker boundary to check what actually happened.

## Reproduce the checks

At the repository root, the first command checks all the models.
The second runs only the supervisor restart checks. Both run the
runner's tests first. The regular development shell runs the Bun
replays, including the ones in `just test-ts`.

```text
nix develop .#models -c just check-models
nix develop .#models -c just check-models restart
```

The separate shell uses the versions in `flake.lock`, including
Quint 0.33.1 with Apalache 0.62.4 and TLC. It supplies Rust and
rust-script for the standard-library runner. The runner also reads
Quint 0.32.0 with Apalache 0.56.1 and TLC 2.19. With the tools on
`PATH`, these commands work directly.

```text
rust-script --test docs/concurrency/check.rs
rust-script docs/concurrency/check.rs peer
rust-script docs/concurrency/check.rs
```

The runner reads the Quint commands below. Every `.qnt` file needs
a guarded `safe` check, a negative control and a reachability witness.
Progress checks need a negative control too. Missing models and
duplicate log names stop the run before TLC starts.

Each line ends with an expected result. For `complete`, TLC must
report a finished graph with reachable transitions and an empty queue.
For `trace`, TLC must actually violate the named property and print a
sequence. A temporal check must also report the temporal search. Its
counterexample must show how execution can repeat or stop changing.
Some traces show what breaks when a rule is removed. Others
show that an outcome is reachable by checking a claim that it can
never happen. Neither is by itself a finding about the daemon.
The runner uses one TLC worker and chooses a loopback port per check.
If Apalache reports that the selected port was taken before TLC
started, the runner saves the failed log and tries a fresh port
up to twice. Every other tool failure or unrecognised result stops
the run. It copies the selected models,
this runbook and the runner into the printed directory under `target`
before checking the copies. Each log includes the TLC output. A
successful run also writes `summary.txt`.

To run a single Quint command directly, use this directory and copy the
part before `#`. The Bun tests always run from the repository root.

## Can an old request run after a busy reply?

In [peer.qnt](peer.qnt), a different job holds the only slot. One
assignment can arrive twice. The other job can finish, the receiver can
restart once, and the lease can expire. Receiving the request, seeing a
busy reply and starting the worker are separate events. The observer
remembers the reply even if the receiver forgets. Delaying an event
forever covers a dropped message for these safety checks.

The first two checks **must find a violation**. The third must finish
with no violation. The last two must fail to demonstrate that both
refusal and completion are reachable.

```text
quint verify peer.qnt --backend tlc --step legacy --invariants safe # trace
quint verify peer.qnt --backend tlc --step volatileOnly --invariants safe # trace
quint verify peer.qnt --backend tlc --step guarded --invariants safe # complete
quint verify peer.qnt --backend tlc --step guarded --invariants noCompletion # trace
quint verify peer.qnt --backend tlc --step guarded --invariants noRefusal # trace
```

TLC reached 140 distinct states for the durable rule, with an empty
queue at depth 8. Forgetting the refusal allowed a duplicate to start
after the other job released its slot. Remembering only in memory added
one restart to that trace. The model omits distinct attempt numbers,
storage limits, other worker failures and real transport timing.

The receiver adds step 5 of the swarm store. Keep a pre-upgrade copy
of the data directory for rollback. A daemon with the four steps from
`fb293633` refuses the newer store (DMN-1720). The upgrade cannot recover
earlier refusals that were never saved. The disk test runs the four
original migration statements, writes an assignment and a withdrawal,
then upgrades and reopens the file. The inbox test also fills the 4,096
refusal positions and checks that Stop can still use its separate space.

```text
bun test --cwd ui packages/daemon/test/swarm/book.test.ts packages/daemon/test/peer/inbox.test.ts
```

## Can an old copy reopen a handoff?

In [handoff.qnt](handoff.qnt), a window reads a draft and prepares to
start it while another window can dismiss or accept it. A failed
startup before the first prompt can restore the draft with a new review.
The first window may still hold its original review. The same envelope
can arrive a second time before or after a decision. A restart
invalidates old reviews while retaining the link.

```text
quint verify handoff.qnt --backend tlc --step overwrite --invariants safe # trace
quint verify handoff.qnt --backend tlc --step stale --invariants safe # trace
quint verify handoff.qnt --backend tlc --step guarded --invariants safe # complete
quint verify handoff.qnt --backend tlc --step guarded --invariants noStart # trace
quint verify handoff.qnt --backend tlc --step guarded --invariants noLateCopy # trace
```

Only the third check should pass. TLC exhausted 41 states at depth 7.
Blind overwrite reopens a dismissed draft. Trusting an earlier read
allows a stale start. The last two checks establish reachability of a
prompt and of a late duplicate with an obsolete review. The model
combines dismissal and expiry, treats attachment as one decision,
and omits the sender's local database, receipt eviction and return trips.

The daemon replay uses two real processes and two windows. The low bit
of each seed loses a request instead of a reply. The next two bits
restart the sender and receiver respectively. The two windows race
different combinations of Start and Dismiss. Either can win. The test
checks the losing reply, counts user messages, reads the SQLite rows
directly and opens the link again after killing the receiver. A return
trip needs a fresh ID. The proxy simulates loss with a failed HTTP
response. It holds a later acknowledgement until after those checks.
The agents are scripted. This does not interrupt SQLite mid-write or
kill a host between creating a thread and sending its first prompt.

Run all eight schedules from the repository root in the dev shell.
Append `-t 'seed 6'` to replay just the lost reply with both restarts.

```text
bun test --cwd ui packages/daemon/test/kernel/handoff-histories.test.ts
```

## What if making room for a handoff receipt fails?

[prune.qnt](prune.qnt) starts with 256 older receipts. Start and
Dismiss consume a pending draft. Send reserves a new ID. A deletion
removes the oldest receipt. On an error during attachment the caller
removes the new thread before sending anything. Keep the two writes in
one transaction so the error also leaves the draft available.

```text
quint verify prune.qnt --backend tlc --step split --invariants linked # trace
quint verify prune.qnt --backend tlc --step split --invariants retryable # trace
quint verify prune.qnt --backend tlc --step split --invariants bounded # trace
quint verify prune.qnt --backend tlc --step guarded --invariants safe # complete
quint verify prune.qnt --backend tlc --step guarded --invariants noRetry # trace
quint verify prune.qnt --backend tlc --step guarded --invariants noLostReply # trace
quint verify prune.qnt --backend tlc --step guarded --invariants noDismissal # trace
quint verify prune.qnt --backend tlc --step guarded --invariants noSend # trace
```

The guarded search finished at depth 7 with 40 states. Separating the
writes can leave a link to a removed thread, make a failed dismissal
final or leave 257 receipts on the sender. The last four traces show
a successful retry of Start, a committed link after a restart without
the reply, a completed dismissal and a successful retry of Send.
The model permits one failed deletion. It assumes an unexpired draft
and a functioning database on retry. It does not check for orphan
threads after an abrupt crash during creation.

The process test fills 256 positions using the real mailbox, then adds a
SQLite trigger on the temporary receiver that aborts deletion of the
oldest receipt. The window sees a failed Start or Dismiss. After removing
the fault and restarting, a second window must be able to open the
original draft and make the choice. With the same fault on the sender,
Send fails before delivery and 256 receipts remain. After the restart
the same ID is delivered. This injects a statement error. A failed
disk, torn pages and a lost acknowledgement of COMMIT itself are
outside this test.

```text
bun test --cwd ui packages/daemon/test/kernel/handoff-histories.test.ts -t 'failed receipt deletion'
```

## Who owns the last slot?

[slots.qnt](slots.qnt) starts with one account and one node. A chat may
already be sending. Run A is whichever managed run asks first, run B
is the other. The observer counts a send even if its answer is late.
The first worker may finish, become uncertain or stop. Only confirmed
withdrawal frees a stopped worker's slot.

```text
quint verify slots.qnt --backend tlc --step visibleOnly --invariants safe # trace
quint verify slots.qnt --backend tlc --step callsOnly --invariants safe # trace
quint verify slots.qnt --backend tlc --step freeOnReceipt --invariants safe # trace
quint verify slots.qnt --backend tlc --step freeOnStop --invariants safe # trace
quint verify slots.qnt --backend tlc --step lateWins --invariants safe # trace
quint verify slots.qnt --backend tlc --step guarded --invariants safe # complete
quint verify slots.qnt --backend tlc --step guarded --invariants noResume # trace
quint verify slots.qnt --backend tlc --step guarded --invariants noSecond # trace
```

Only the sixth check should pass. It exhausted 37 states at depth 7.
Counting only visible work misses a pending send. Counting the client's
call as well still misses a queued message submitted by the host.
Freeing the slot on a Pi receipt lets the next worker start before
the kernel learns the ordinary turn is running. The other two weak
rules admit a replacement before withdrawal or accept a late reply.
The final two checks require a witness of reuse after
restart and of both runs getting work after the chat ends. This model
does not limit an ordinary user starting new work after a managed
claim, model the chat crashing mid-send, or prove fairness.

The same states also test the idle reaper. Suppose no one is watching
and the provider takes longer than the idle timeout. A queued send has
no outstanding client call and the last turn appears settled. The first
check shows the gap. The second keeps the host alive until the provider
answers. The third must fail to show cleanup remains possible.

```text
quint verify slots.qnt --backend tlc --step guarded --invariants idleByCalls # trace
quint verify slots.qnt --backend tlc --step guarded --invariants idleBySends # complete
quint verify slots.qnt --backend tlc --step guarded --invariants noCleanup # trace
```

## What if a write succeeds but the scheduler gets an error?

[writes.qnt](writes.qnt) separates the store, the scheduler's copy and
the current worker. A claim, Stop or cancellation receipt can fail
before the write or lose its acknowledgement just after it. After
one such fault the store works normally. A restart discards the copy
and the live handle. The observer retains the send count.

```text
quint verify writes.qnt --backend tlc --step cached --invariants stoppable # trace
quint verify writes.qnt --backend tlc --step cached --invariants retired # trace
quint verify writes.qnt --backend tlc --step freshStop --invariants safe # trace
quint verify writes.qnt --backend tlc --step guarded --invariants safe # complete
quint verify writes.qnt --backend tlc --step guarded --invariants noRecovery # trace
quint verify writes.qnt --backend tlc --step guarded --invariants noRestart # trace
```

Only the fourth check should pass. It exhausted 33 states at depth 5.
Using a cached revision can prevent Stop after a claim. Rereading on
the next Stop still leaves the original worker live after a lost Stop
reply. The last two traces include a recovered cancellation and a
restart with no prompt sent. This bounds writes at the RunBook interface.
It does not show how often a storage engine can lose a reply or simulate
damage to a page. Losing a window's network reply after a normal save
is a different fault.

Run the daemon dispatcher histories in the dev shell.

```text
bun test --cwd ui packages/daemon/test/swarm/histories.test.ts
```

The test orders Answer, Stop, Restart and Expire in all 24 ways, first
with a working link and then with a missed cancellation. The zero-based
seed indexes those permutations. Each assertion includes the events
through the current step. Duplicate client starts enter before the first
worker call and again during recovery. The checker compares the worker
calls, a separate SQLite reader, the returned view and the expected owner
after each step. It controls the worker replies and reopens the dispatcher's
database in the same process. Worker internals and multi-owner access to
one data directory are outside this check.

## Can an old service start a different job?

[jobs.qnt](jobs.qnt) separates scheduling an automatic start, admitting
a run and the worker becoming ready. An admitted prompt may finish
after a reload. A callback still waiting in the event queue must refer
to the current job. There is one name, one manual client and at most
two changes to execution settings.

```text
quint verify jobs.qnt --backend tlc --step byName --invariants safe # trace
quint verify jobs.qnt --backend tlc --step byTrigger --invariants safe # trace
quint verify jobs.qnt --backend tlc --step noReservation --invariants safe # trace
quint verify jobs.qnt --backend tlc --step guarded --invariants safe # complete
quint verify jobs.qnt --backend tlc --step guarded --invariants noRestoredService # trace
quint verify jobs.qnt --backend tlc --step guarded --invariants noManual # trace
```

Only the fourth check should pass. It exhausted 99 states at depth 12.
A name alone lets the callback start a manual job. Comparing the trigger
misses a service changed to manual and back. Omitting the reservation
admits two starts. The last two checks establish that restored services
and manual clients can still run. The model omits cron time, command
lifetimes and backoff. It permits two updates before a microtask drains.

## Which native reply ends a wait?

[followups.qnt](followups.qnt) has a running turn and two queued
messages. Promotion permits either order. The caller either has
all three prompt IDs or issued both follow-ups without an ID.
After each settlement there can be a gap before the provider accepts
the next turn. The worker can stop during that gap.

```text
quint verify followups.qnt --backend tlc --step endAll --invariants safe # trace
quint verify followups.qnt --backend tlc --step keepNext --invariants safe # trace
quint verify followups.qnt --backend tlc --step ignoreGap --invariants safe # trace
quint verify followups.qnt --backend tlc --step guarded --invariants safe # complete
quint verify followups.qnt --backend tlc --step guarded --invariants noPromotion # trace
quint verify followups.qnt --backend tlc --step guarded --invariants noGapStop # trace
quint verify followups.qnt --backend tlc --step guarded --invariants noLast # trace
quint verify followups.qnt --backend tlc --step holdAll --temporal stranded # trace
quint verify followups.qnt --backend tlc --step guarded --temporal progress # complete
```

TLC exhausted 30 states at depth 6. Ending all waits on the first
settlement returns the wrong reply. Saving only the next ID loses
the other queued turn. Ignoring the gap allows a thread with more work
to look idle. Holding every wait open instead can strand callers.
The covers require promotion, interruption and a final reply.
The progress check assumes queued turns eventually start and settle
or the worker stops. Removal, abort and a lost provider receipt are
outside this model.

The replay uses a real worker and a scripted Codex app-server on
loopback. It promotes the second queued draft, holds the next receipt
and checks waits with and without IDs. The worker sends at most 64
pending IDs before settlement. They stay on the private port and
disappear at the next start or process change. A kernel and its
workers use the same build. No port survives a daemon restart.

```text
bun test --cwd ui packages/daemon/test/kernel/harnesses.test.ts -t 'native follow-up waits'
```

## What if a turn ends before its receipt arrives?

[receipts.qnt](receipts.qnt) puts one prompt between two unrelated
turns. The worker accepts a turn or handles a local command. A turn
can finish, stop or lose its worker on either side of the RPC reply.
The worker announces which ID it took on the same ordered port as its
turn events. A command has no turn and ends on the receipt itself.

```text
quint verify receipts.qnt --backend tlc --step registerLate --invariants safe # trace
quint verify receipts.qnt --backend tlc --step guessEarly --invariants safe # trace
quint verify receipts.qnt --backend tlc --step forgetCommand --invariants safe # trace
quint verify receipts.qnt --backend tlc --step guarded --invariants safe # complete
quint verify receipts.qnt --backend tlc --step guarded --invariants noEarlyStop # trace
quint verify receipts.qnt --backend tlc --step guarded --invariants noEarlyFailure # trace
quint verify receipts.qnt --backend tlc --step guarded --invariants noEarlyDone # trace
quint verify receipts.qnt --backend tlc --step guarded --invariants noLive # trace
quint verify receipts.qnt --backend tlc --step guarded --invariants noCommand # trace
quint verify receipts.qnt --backend tlc --step registerLate --temporal missed # trace
quint verify receipts.qnt --backend tlc --step guarded --temporal progress # complete
```

TLC exhausted 28 states at depth 6. Waiting for the receipt can
lose an early end. Guessing at dispatch can claim the previous
turn instead. Forgetting a command's ID ties
its wait to a later turn. The progress check assumes weak fairness,
delivery of the receipt and an eventual end of the accepted turn.
The model covers a retained ID and excludes daemon restart.

`test/threads/receipt.ts` holds the host reply while the real worker
delivers events. `test/threads/host.test.ts` exercises Pi settlement,
Stop, failure, a previous turn closing during dispatch, a shell
command followed by a busy turn and the
256-entry history limit. `test/kernel/harnesses.test.ts` repeats
the early settlement with a scripted native provider.

## Who owns the thread until the first message arrives?

[first.qnt](first.qnt) has one thread, one competing window and
one of three owners. A creator can roll back a failed start. A job
deletes a thread it created if settings or the first prompt fail.
A job reusing a thread must leave it in place. The other window can
try to send a message, move the thread or stop the worker during setup.
The new job applies its model and thinking level in separate calls.
Both can start a worker when the original has gone.

```text
quint verify first.qnt --backend tlc --step published --invariants kept # trace
quint verify first.qnt --backend tlc --step hostReady --invariants kept # trace
quint verify first.qnt --backend tlc --step newOnly --invariants ownResult # trace
quint verify first.qnt --backend tlc --step countLate --invariants safe # trace
quint verify first.qnt --backend tlc --step revive --invariants safe # trace
quint verify first.qnt --backend tlc --step wakeOnSettings --invariants safe # trace
quint verify first.qnt --backend tlc --step wakeOnLevel --invariants safe # trace
quint verify first.qnt --backend tlc --step guarded --invariants safe # complete
quint verify first.qnt --backend tlc --step guarded --invariants noStoppedSettings # trace
quint verify first.qnt --backend tlc --step guarded --invariants noStoppedLevel # trace
quint verify first.qnt --backend tlc --step guarded --invariants noConfigured # trace
quint verify first.qnt --backend tlc --step guarded --invariants neverRemoved # trace
quint verify first.qnt --backend tlc --step guarded --invariants neverAccepted # trace
quint verify first.qnt --backend tlc --step guarded --invariants noReuse # trace
quint verify first.qnt --backend tlc --step guarded --invariants noRetry # trace
```

TLC exhausted 58 states at depth 7. Releasing the thread at publication
or host startup can lose an accepted message. Reserving only new threads
can credit a reused job with another window's reply. Counting only the
send allows a move during setup. Starting another worker for that send
can undo a stop. Checking only at send time can still start a second
worker for settings. The covers reach both stops, successful setup,
rollback, a move and message after admission, reuse and a retry after
refusal.

The replays hold configuration or settings at the actual await, send
from another window and examine the saved thread and job result. One
listener stops a worker on its first running event. Another stops Pi
after the model switch and checks that the thinking setting never
starts a replacement. A fresh request then applies both settings and
succeeds. The model excludes deliberate deletion and failures after
admission.

```text
bun test --cwd ui packages/daemon/test/threads/manage.test.ts packages/daemon/test/jobs/declared.test.ts packages/daemon/test/jobs/protocol.test.ts -t 'creator owns the first|a reused job cannot|stopped job does not|cannot lose an accepted message'
```

## What ends a job when Pi handles the command itself?

[settlement.qnt](settlement.qnt) checks one accepted command or turn
and an optional later stop. An ordinary turn succeeds or fails. Its
settlement may reach the listener before or after the job registers
the receipt. A handled command has no turn and no settlement event.
Its receipt may reach the kernel after the worker stops.

```text
quint verify settlement.qnt --backend tlc --step alwaysWait --invariants safe # trace
quint verify settlement.qnt --backend tlc --step listenLate --invariants safe # trace
quint verify settlement.qnt --backend tlc --step assumeSuccess --invariants safe # trace
quint verify settlement.qnt --backend tlc --step preferStop --invariants safe # trace
quint verify settlement.qnt --backend tlc --step guarded --invariants safe # complete
quint verify settlement.qnt --backend tlc --step guarded --invariants noCommand # trace
quint verify settlement.qnt --backend tlc --step guarded --invariants noEarlyStop # trace
quint verify settlement.qnt --backend tlc --step guarded --invariants noEarly # trace
quint verify settlement.qnt --backend tlc --step guarded --invariants noWait # trace
quint verify settlement.qnt --backend tlc --step alwaysWait --temporal missingTurn # trace
quint verify settlement.qnt --backend tlc --step listenLate --temporal missedEvent # trace
quint verify settlement.qnt --backend tlc --step guarded --temporal progress # complete
```

TLC exhausted 33 states at depth 4. Waiting for every command to
settle or listening only after admission can leave a job waiting
forever. A later stop can then turn successful work into a failure.
Treating every admission as success loses the result of a failed
turn. Taking the first stop as final loses the result of a command
whose receipt is still on its way. The covers reach both orders of
stop and receipt, an early failure and a turn still running after
admission.

The progress check assumes weak fairness, a host that answers, and
settlement of every ordinary turn. A command needs no later events.
These assumptions exclude an indefinitely stalled provider.

One replay runs `/mcp` through Pi 1.11.0. The others hold a scripted
worker's receipt through a provider failure, abort or host stop.
Stopping an active turn and stopping after a command give different
results even though the kernel sees the stop before either receipt.
Pi describes the handled input path in `docs/extensions.md` under `input`.

```text
bun test --cwd ui packages/daemon/test/jobs/declared.test.ts packages/daemon/test/jobs/protocol.test.ts -t 'before registration|handled by Pi without'
```

## What survives a native worker crash?

[journal.qnt](journal.qnt) separates reserving a session, contacting a
provider, recording the user's text and observing the end. A second
claimant may arrive during the turn or after a crash. A definitive
refusal permits a fresh request. Missing a reply gives no such assurance.

```text
quint verify journal.qnt --backend tlc --step markAfter --invariants noResend # trace
quint verify journal.qnt --backend tlc --step resetOnBoot --invariants noResend # trace
quint verify journal.qnt --backend tlc --step guarded --invariants safe # complete
quint verify journal.qnt --backend tlc --step guarded --invariants noNext # trace
quint verify journal.qnt --backend tlc --step guarded --invariants noUnknown # trace
quint verify journal.qnt --backend tlc --step guarded --invariants noRetry # trace
```

Only the third check should pass. It exhausted 15 states at depth 7.
Writing the reservation after dispatch or erasing it on restart permits
a second send. The final checks cover a later turn, unresolved work and
retry after refusal. The model omits partial text, storage damage and
the provider's internal execution.

The process test kills `main.ts` at four observed points with a scripted
app-server. It inspects the native WAL database after the kill and
retries from two windows if the outcome is unresolved. A separate race
starts a declared prompt job from two windows. The test kills the
daemon during the winning run and checks the same interrupted row and
end time after two restarts. These are process crashes on one local
filesystem. A machine losing power is outside this check.

```text
bun test --cwd ui packages/daemon/test/kernel/recovery-histories.test.ts
```

## Can two windows take one draft?

[drafts.qnt](drafts.qnt) tracks a follow-up as windows promote it, remove
it or stop the active turn. Stop can be waiting for terminal evidence
when the second window acts. Count each draft sent, removed or withdrawn.

```text
quint verify drafts.qnt --backend tlc --step twice --invariants safe # trace
quint verify drafts.qnt --backend tlc --step late --invariants safe # trace
quint verify drafts.qnt --backend tlc --step replay --invariants safe # trace
quint verify drafts.qnt --backend tlc --step guarded --invariants safe # complete
quint verify drafts.qnt --backend tlc --step guarded --invariants noWithdrawal # trace
quint verify drafts.qnt --backend tlc --step guarded --invariants noSend # trace
quint verify drafts.qnt --backend tlc --step guarded --invariants noEdit # trace
```

Only the fourth check should pass. It exhausted 12 states at depth 4.
The controls return a draft twice, admit an edit during Stop or leave
a sent draft in the queue. All three destinations must be reachable.
The model has one draft and assumes a known terminal result. It makes
no durability claim about a queue held in a worker's memory.

Run the 120 orderings of Promote, Remove, Finish and the two Stop
invocations against `NativeConversation`. The observer uses the first
operation and the order of Finish and Stop to predict the accepted
edits, worker inputs and withdrawn images.

```text
bun test --cwd ui packages/daemon/test/agent/native.test.ts
```

## What wakes a waiter when a queued draft never runs?

[withdrawal.qnt](withdrawal.qnt) has one or two identical drafts
behind a request. The provider can accept, refuse or lose contact.
A window can promote the first draft, remove it or abort the turn
before the provider replies. The check compares the reported ends
against the IDs sent, withdrawn or stranded at the worker.

```text
quint verify withdrawal.qnt --backend tlc --step ignoreEdit --invariants safe # trace
quint verify withdrawal.qnt --backend tlc --step ignoreAbort --invariants safe # trace
quint verify withdrawal.qnt --backend tlc --step ignoreLoss --invariants safe # trace
quint verify withdrawal.qnt --backend tlc --step byText --invariants safe # trace
quint verify withdrawal.qnt --backend tlc --step guarded --invariants safe # complete
quint verify withdrawal.qnt --backend tlc --step guarded --invariants noTwin # trace
quint verify withdrawal.qnt --backend tlc --step guarded --invariants noRefusedAbort # trace
quint verify withdrawal.qnt --backend tlc --step guarded --invariants noLoss # trace
quint verify withdrawal.qnt --backend tlc --step guarded --invariants noRun # trace
quint verify withdrawal.qnt --backend tlc --step ignoreAbort --temporal missed # trace
quint verify withdrawal.qnt --backend tlc --step guarded --temporal progress # complete
```

TLC exhausted 104 states at depth 6. The progress check assumes
weak fairness of the next action,
including an eventual decision or detected loss at the provider.
It omits further edits during draining and a second provider failure.
The controls miss each kind of pending wait or withdraw both equal
texts together. A refusal has no turn to wake a forgotten waiter.

`test/kernel/harnesses.test.ts` holds the scripted provider before
or after the first receipt. It exercises removal, promotion with a
duplicate, an abort before refusal and both losses of contact.

## Can a draft arrive while Pi is stopping?

[abort.qnt](abort.qnt) starts with Pi preparing a turn and one
follow-up waiting. Stop takes the queue before it waits for settlement.
Another window can send before, during or after that wait. A second
Stop can join it. Count the drafts accepted for the old turn and
compare them with what the two callers get back.

```text
quint verify abort.qnt --backend tlc --step openQueue --invariants safe # trace
quint verify abort.qnt --backend tlc --step twice --invariants safe # trace
quint verify abort.qnt --backend tlc --step early --invariants safe # trace
quint verify abort.qnt --backend tlc --step guarded --invariants safe # complete
quint verify abort.qnt --backend tlc --step guarded --invariants noCollision # trace
quint verify abort.qnt --backend tlc --step guarded --invariants noPair # trace
quint verify abort.qnt --backend tlc --step guarded --invariants noFresh # trace
```

TLC exhausted 22 states at depth 6. With the queue still open, Pi
accepted two drafts but returned only one. The other controls return
the same draft twice or answer the second Stop before settlement.
The covers reach overlapping calls, withdrawal of both drafts, and
a fresh send after Stop. The model assumes a live worker, no other
queue edits and no delivery to the model while Pi prepares the turn.

The replay pauses Pi in `before_agent_start`. Two windows stop it.
While Pi waits, the second window tries ordinary steering, running-only
steering and two ways to submit a follow-up. Before the fix a third
Stop recovered two forgotten follow-ups. The test checks the original
image, each refusal and the transcript after a new turn.

```text
bun test --cwd ui packages/daemon/test/threads/host.test.ts -t 'cannot strand'
```

## Which worker owns a thread during startup?

[lifetime.qnt](lifetime.qnt) has two workspaces and one thread,
initially cold or running. A cold prompt waits for configuration
before the supervisor starts a worker. There is one Stop and one move.
The old worker can still be draining after a stop or a move. A later
command can start a new one in the current folder.

```text
quint verify lifetime.qnt --backend tlc --step countLate --invariants safe # trace
quint verify lifetime.qnt --backend tlc --step ignoreStop --invariants safe # trace
quint verify lifetime.qnt --backend tlc --step dropDrain --invariants safe # trace
quint verify lifetime.qnt --backend tlc --step guarded --invariants safe # complete
quint verify lifetime.qnt --backend tlc --step guarded --invariants noCancel # trace
quint verify lifetime.qnt --backend tlc --step guarded --invariants noWait # trace
quint verify lifetime.qnt --backend tlc --step guarded --invariants noRestart # trace
```

TLC exhausted 38 states at depth 7. Counting only calls already on
the port permits a move while the prompt is waiting. Ignoring Stop
until there is a worker lets the old request start one. Forgetting the
drain on a move permits two writers. The covers reach cancellation, a
start waiting on a drain and reuse in the new workspace after Stop.

The first two replays hold the user configuration lookup and issue
the competing request from another window. The third pauses a Pi worker
inside disposal and checks that another stop still waits for the write.
This models the supervisor's drain acknowledgement or deadline as the
end of the old worker. It does not check filesystem durability or a
helper process that outlives that worker.

```text
bun test --cwd ui packages/daemon/test/threads/manage.test.ts packages/daemon/test/threads/host.test.ts -t 'cold prompt waiting|keeps the previous worker'
```

## Can a late ping kill the replacement?

[probes.qnt](probes.qnt) starts with a refusal or a missed deadline.
Only a deadline from the current worker warrants a ping. A regular
heartbeat may also be waiting. Both probes refer to the same worker.
There is room for one restart. The caller tries one echo after the error.

```text
quint verify probes.qnt --backend tlc --step ignoreMiss --invariants safe # trace
quint verify probes.qnt --backend tlc --step alwaysFail --invariants safe # trace
quint verify probes.qnt --backend tlc --step oldCall --invariants safe # trace
quint verify probes.qnt --backend tlc --step oldBeat --invariants safe # trace
quint verify probes.qnt --backend tlc --step probeRefusal --invariants safe # trace
quint verify probes.qnt --backend tlc --step probeRetired --invariants safe # trace
quint verify probes.qnt --backend tlc --step guarded --invariants safe # complete
quint verify probes.qnt --backend tlc --step guarded --invariants noSlow # trace
quint verify probes.qnt --backend tlc --step guarded --invariants noRefusal # trace
quint verify probes.qnt --backend tlc --step guarded --invariants noRetired # trace
quint verify probes.qnt --backend tlc --step guarded --invariants noSolo # trace
quint verify probes.qnt --backend tlc --step guarded --invariants noLateBeat # trace
quint verify probes.qnt --backend tlc --step guarded --invariants noLateCall # trace
```

The two probes can finish in either order. The first missed ping
replaces the stuck worker. A late failure from that worker must leave the new
one running. The model treats a successful replacement as one step.
The restart and replacement models check the steps inside that change.
The original worker stays responsive or stuck throughout this check.
There is no owner stop or second independent crash.

TLC exhausted 39 states at depth 5. Ignoring a missed ping can lose
the echo when no heartbeat intervenes. Treating every late call as a
crash replaces a responsive worker. Dropping the endpoint check or the
generation check lets a second old failure kill the replacement.
Two further controls probe a refusal or a retired worker. The witnesses
require both skipped probes, a slow but responsive worker, recovery
without a heartbeat and both orders of the old failures.

The replay uses a real worker stuck in a synchronous loop. It tries
the echo immediately, once with the heartbeat outside the test deadline.
Another replay holds both failures at the RPC boundary, then releases
the second after the new worker has answered init. It checks which probe
triggered the restart, the launch count and the new worker's reply.
A third replay counts calls for an ordinary error and for a deadline
that only arrives after the original worker has gone.

```text
bun test --cwd ui packages/daemon/test/supervisor.test.ts -t 'after a synchronous loop|a slow call that yields|a late ping|a refusal and a late'
```

## What if the crash listener calls back into the supervisor?

[restart.qnt](restart.qnt) starts with one crash and room for one
restart. One call and one stop can arrive in either order, inside the
exit hook or before the scheduled launch. The worker starts successfully
if launched. The model tracks which start the caller joined, the worker
actually launched, the charge to the budget and the visible state.

```text
quint verify restart.qnt --backend tlc --step unreserved --invariants safe # trace
quint verify restart.qnt --backend tlc --step ignoreStop --invariants safe # trace
quint verify restart.qnt --backend tlc --step staleNotice --invariants safe # trace
quint verify restart.qnt --backend tlc --step guarded --invariants safe # complete
quint verify restart.qnt --backend tlc --step guarded --invariants noJoin # trace
quint verify restart.qnt --backend tlc --step guarded --invariants noCancel # trace
quint verify restart.qnt --backend tlc --step guarded --invariants noFresh # trace
quint verify restart.qnt --backend tlc --step loseWake --temporal missingWake # trace
quint verify restart.qnt --backend tlc --step guarded --temporal progress # complete
```

Reserving after the listener returns can displace its call. An
unconditional restart overrides a stop. A stale notice tells the
window to expect a start even though the host has stopped. The covers
require an automatic restart serving a call, cancellation of a waiting
call and a fresh start after stop.

The progress check assumes weak fairness of the next step. A continuously
enabled change eventually runs. With only these two competing operations,
every waiting call then gets an answer or a cancellation. Dropping the
scheduled work can leave a caller waiting forever even under that
assumption. TLC checked 14 states at depth 6 for the guarded model.
This excludes repeated crashes, a blocked event loop and a worker that
fails to initialise.

The replays kill real workers. The supervisor tests call or stop from
the exit hook and check the restart count. The daemon test stops from
the thread's failure listener and checks the published process events.

```text
bun test --cwd ui packages/daemon/test/supervisor.test.ts packages/daemon/test/threads/manage.test.ts -t 'from the exit hook|from the failure listener'
```

## Can an old start split the callers of its replacement?

[replacement.qnt](replacement.qnt) begins after the owner stopped a
worker during its asynchronous init preparation. Two fresh calls
arrive in that order. The new worker can finish starting before or
after the second call. The cancelled preparation can finish at any
point or remain blocked forever.

```text
quint verify replacement.qnt --backend tlc --step forgetNew --invariants safe # trace
quint verify replacement.qnt --backend tlc --step skipAccept --invariants safe # trace
quint verify replacement.qnt --backend tlc --step guarded --invariants safe # complete
quint verify replacement.qnt --backend tlc --step guarded --invariants noEarly # trace
quint verify replacement.qnt --backend tlc --step guarded --invariants noJoin # trace
quint verify replacement.qnt --backend tlc --step guarded --invariants noIndependent # trace
quint verify replacement.qnt --backend tlc --step waitForOld --temporal dependent # trace
quint verify replacement.qnt --backend tlc --step guarded --temporal progress # complete
```

TLC exhausted 18 states at depth 5. Clearing the replacement's
reservation on the old return lets the second caller launch another
worker. Skipping acceptance leaves a running worker whose init the
supervisor never took. Both changes also fail the worker replay.
The progress check assumes fair scheduling of the fresh work and
a responsive new worker. Waiting for the old preparation can strand
both calls even under those assumptions.

The replay gates two real workers at init. It checks all eight orders
by inserting the old return into each of the four positions in each
order of the two calls and the new worker's reply. It checks the
cancelled call, each echo, the number of launches and which init the
supervisor accepted. The last position requires a reply from the new
worker while the old preparation is still waiting.

```text
bun test --cwd ui packages/daemon/test/supervisor.test.ts -t 'cannot split callers'
```

## Can an inspection prevent a restart?

[delivery.qnt](delivery.qnt) starts during checks of a branch update.
The target can move before the conditional push arrives. The daemon
can lose the push reply, read the branch early, stop, or inspect again.
Only the last position in the open-run limit matters. Other runs can
occupy it when the run closes.

```text
quint verify delivery.qnt --backend tlc --step unbounded --invariants safe # trace
quint verify delivery.qnt --backend tlc --step resend --invariants safe # trace
quint verify delivery.qnt --backend tlc --step overwrite --invariants safe # trace
quint verify delivery.qnt --backend tlc --step ignoreStop --invariants safe # trace
quint verify delivery.qnt --backend tlc --step guarded --invariants safe # complete
quint verify delivery.qnt --backend tlc --step guarded --invariants noLateEvidence # trace
quint verify delivery.qnt --backend tlc --step guarded --invariants noPressure # trace
```

Only the fifth check should pass. It exhausted 70 states at depth 9.
The controls reopen a stopped run at capacity, repeat a send, overwrite
a moved branch, or push after Stop. The last two checks must reach
confirmation after inspection and a full store after Stop. The model
has a single candidate and one unrelated branch change. It omits repair,
simultaneous branches and movement after a confirmed push.

Replay all 24 orderings of a disconnect, acceptance, Stop and a restart
against the dispatcher and a temporary SQLite file. The branch is
scripted here. Separate tests use a real bare repository. They lose
the connection immediately before or after a local Git update, fail
the next read and count changes in the target's reflog after inspection.

```text
bun test --cwd ui packages/daemon/test/swarm/outbox.test.ts packages/daemon/test/swarm/git.test.ts
```

## Do both machines agree on when an attempt can no longer start?

[clocks.qnt](clocks.qnt) uses the boundary cases of a slow receiver's
clock. With a 30-minute lease and the sender 61 seconds ahead, the
first packet can look one second too early. Later it falls inside the
31-minute window. A Stop arriving first can age out one second before
the sender's original deadline on the receiving clock.

```text
quint verify clocks.qnt --backend tlc --step forgetEarly --invariants safe # trace
quint verify clocks.qnt --backend tlc --step localStop --invariants safe # trace
quint verify clocks.qnt --backend tlc --step guarded --invariants safe # complete
quint verify clocks.qnt --backend tlc --step guarded --invariants noDispatch # trace
quint verify clocks.qnt --backend tlc --step guarded --invariants noDelay # trace
```

Only the third check should pass. It exhausted 32 states at depth 7.
The two broken rules forget the early rejection and keep Stop on the
receiver's clock alone. The covers reach an accepted send and a copy
delayed past the local retention time after Stop. This assumes one
deadline, clocks moving forward, a receiver able to save its answer
and no change in clock offset. The long delay is a queued delivery,
not a single HTTP call staying open for half an hour.

OMFP already creates a ULID for each version 1 request. The sender
issues Stop after the claim, so its request timestamp plus one lease
bounds the deadline on that ticket. The receiver uses this time only to
lengthen retention. It saves at most two leases and declines to confirm
if that is insufficient. Opaque IDs without a timestamp keep the old
31-minute assumption. No packet or receipt fields changed. Update the
receiver to get this protection. Clock rollback, a sender reusing old
request IDs and clocks jumping apart after a restart remain outside it.

```text
bun test --cwd ui packages/daemon/test/peer/inbox.test.ts
```

## Which wait gets the child result?

[waits.qnt](waits.qnt) has two calls to one busy parent. They can
arrive before or after a child is stopped. A cancellation can
come first, the second call can reuse a live wait ID, and a sibling
may still be running. Saving the child's result, notifying the
parent's card and unwinding the failed startup are separate events.

```text
quint verify waits.qnt --backend tlc --step beforeCancel --invariants safe # trace
quint verify waits.qnt --backend tlc --step deferred --invariants single # trace
quint verify waits.qnt --backend tlc --step dropBoth --invariants safe # trace
quint verify waits.qnt --backend tlc --step replaceActive --invariants safe # trace
quint verify waits.qnt --backend tlc --step rewrite --invariants safe # trace
quint verify waits.qnt --backend tlc --step guarded --invariants safe # complete
quint verify waits.qnt --backend tlc --step guarded --invariants noEarly # trace
quint verify waits.qnt --backend tlc --step guarded --invariants noSibling # trace
quint verify waits.qnt --backend tlc --step guarded --invariants noLate # trace
quint verify waits.qnt --backend tlc --step guarded --invariants noDuplicate # trace
quint verify waits.qnt --backend tlc --step neverWake --temporal stranded # trace
quint verify waits.qnt --backend tlc --step guarded --temporal progress # complete
```

TLC exhausted 174 states at depth 8.
Deferring ownership to the card update can give both calls the
same result. The other controls consume a result after cancellation,
drop a live sibling, replace an active wait, overwrite a stopped
child's result or strand a waiter. Progress assumes weak fairness,
both calls arriving and any matching sibling finishing. This model
covers one parent lifetime, one cancellation within its retention
window and no failed database writes.

`test/subagents/waits.test.ts` issues calls through the kernel
registry, checks the returned results and reads the stored delivery
flag. It holds a history read open during cancellation and releases
a child's startup after Stop. `test/agents/dialogs.test.ts` also
checks caller isolation, repeated cancellation, expiry and cleanup
after a wait ID has been reused.

## Which reports has a parent received?

[reports.qnt](reports.qnt) uses two deliveries. The last two children
finish in either order. The worker can refuse one attempt before seeing
the input. An owner may add one instruction at any time before the
final answer. Compare the parent's saved position with the reports the
worker took. An instruction added during a turn must survive that turn.

```text
quint verify reports.qnt --backend tlc --step skip --invariants safe # trace
quint verify reports.qnt --backend tlc --step replay --invariants safe # trace
quint verify reports.qnt --backend tlc --step swallowGuide --invariants safe # trace
quint verify reports.qnt --backend tlc --step guarded --invariants safe # complete
quint verify reports.qnt --backend tlc --step guarded --invariants noRetry # trace
quint verify reports.qnt --backend tlc --step guarded --invariants noGuideOnly # trace
```

Only the fourth check should pass. It exhausted 46 states at depth 11.
The controls advance on a refusal, forget to advance after acceptance,
or consume new guidance with an older message. The covers reach a retry
and a third delivery for guidance alone. The model omits partial results,
cancellation and unknown provider outcomes.

Replay the 20 valid orderings of the last two child completions,
two accepted batches, one refusal and one competing edit against
the dispatcher. The test pauses before the refusal and reopens the
store before retrying. It compares all 17 full-size reports in the
prompts, the thread ID and the final durable status.

```text
bun test --cwd ui packages/daemon/test/swarm/histories.test.ts -t 'only accepted reports'
```

## Can two windows answer the same question?

The earlier independent-harnesses study used activations 7, 8 and 9.
The third publishes the first definition again. [questions.qnt](questions.qnt)
adds two competing answers to a single question. Compare the decision
at the end of a delayed check with the current profile, question and
tool activation. A completed call can of course outlive its old catalog.

```text
quint verify questions.qnt --backend tlc --step twice --invariants safe # trace
quint verify questions.qnt --backend tlc --step sameBody --invariants safe # trace
quint verify questions.qnt --backend tlc --step earlyCheck --invariants safe # trace
quint verify questions.qnt --backend tlc --step forgetStop --invariants safe # trace
quint verify questions.qnt --backend tlc --step guarded --invariants safe # complete
quint verify questions.qnt --backend tlc --step guarded --invariants noSuccess # trace
quint verify questions.qnt --backend tlc --step guarded --invariants noRestoration # trace
quint verify questions.qnt --backend tlc --step guarded --invariants noRetirement # trace
```

Only the fifth check should pass. It exhausted 48 states at depth 7.
The controls accept two answers, compare just the tool definition,
check before waiting or forget Stop. The covers reach a successful
call, a restored definition during an unresolved check and retirement.
This is a common model for two different paths. The harness question
has a profile check and the workspace question also has an activation
check. Resolving the dialog does not mean the tool ran. Count the effects
separately. This model omits the provider's own UI and changes during
an already executing tool.

Replay the 120 orderings of Yes, No, the scripted account response,
profile withdrawal and retirement in the native adapter. The loopback
test gives two windows the same dialog. In the restoration history a
second window reloads the temporary workspace twice. Read back the
version after each edit, count invocations in the workspace, then
request a fresh approval on the same thread to check the positive case.

```text
bun test --cwd ui packages/daemon/test/agent/approval-lifetime.test.ts packages/daemon/test/kernel/question-histories.test.ts
```

## Can another run use a thread before its first event?

[reuse.qnt](reuse.qnt) starts with the user's prompt already in Pi's
preparation stage. The agent considers the thread busy before it emits
its start event. A job that reuses the thread can arrive while Pi prepares
the prompt, while the thread runs, or after it settles.

```text
quint verify reuse.qnt --backend tlc --step events --invariants safe # trace
quint verify reuse.qnt --backend tlc --step neverReuse --invariants safe # trace
quint verify reuse.qnt --backend tlc --step guarded --invariants safe # complete
quint verify reuse.qnt --backend tlc --step guarded --invariants noDispatch # trace
quint verify reuse.qnt --backend tlc --step guarded --invariants noCollision # trace
```

Only the third check should pass. It exhausted seven states at depth 4.
The controls wait for the start event or keep treating a settled thread
as busy. The last two checks must reach reuse and a collision during
preparation. This omits queues and the time before the worker gets the
user's prompt.

Replay with two WebSocket clients, the actual Pi host, the scripted
provider and a manual scheduler clock. The test holds the workspace
context call from Pi's `before_agent_start` hook. It checks both ways
of starting the job, releases the user turn and proves reuse afterwards.

```text
bun test --cwd ui packages/daemon/test/jobs/services.test.ts -t 'cannot reuse'
```

## Two coordinators, one remote account

Combine the slot and receipt checks with three isolated daemons. Both
coordinators see the only slot free. Hold both assignments at the
loopback proxies, release one, wait for the worker and deliver the
other. Repeat the admitted assignment while it runs, stop it, and
redeliver both packets. Compare the receiver's SQLite rows and thread
IDs with the two originating runs. A new numbered attempt can then
use the slot.

```text
bun test --cwd ui packages/daemon/test/kernel/capacity-histories.test.ts
```

Seeds 0 and 1 choose the first sender. Seeds 2 and 3 include a receiver
restart before the late copies. The daemons use distinct temporary
directories and a scripted native SDK. All run on one machine.
The existing pool tests also restart both ends after a missed reply
and while a cancellation is disconnected.

## When is a message ready to send?

[composer.qnt](composer.qnt) covers one desktop edit and an optional
model choice in either order. Choosing a model for a new thread is local.
An existing thread waits for the daemon. During that wait Enter leaves
the text in place. The person must still decide to send after the reply.
Once a handler takes a message, the next handler can still see the
previous render. The window must refuse it.

```text
quint verify composer.qnt --backend tlc --step alwaysReady --invariants safe # trace
quint verify composer.qnt --backend tlc --step neverReady --invariants safe # trace
quint verify composer.qnt --backend tlc --step keyBypass --invariants safe # trace
quint verify composer.qnt --backend tlc --step replayKey --invariants safe # trace
quint verify composer.qnt --backend tlc --step oldRender --invariants safe # trace
quint verify composer.qnt --backend tlc --step noSwitch --invariants safe # trace
quint verify composer.qnt --backend tlc --step silent --invariants safe # trace
quint verify composer.qnt --backend tlc --step loseFocus --invariants safe # trace
quint verify composer.qnt --backend tlc --step stealFocus --invariants safe # trace
quint verify composer.qnt --backend tlc --step guarded --invariants safe # complete
quint verify composer.qnt --backend tlc --step guarded --invariants noDraftEnter # trace
quint verify composer.qnt --backend tlc --step guarded --invariants noModelFirst # trace
quint verify composer.qnt --backend tlc --step guarded --invariants noRetry # trace
quint verify composer.qnt --backend tlc --step guarded --invariants noRefusal # trace
quint verify composer.qnt --backend tlc --step guarded --invariants noLiveEnter # trace
quint verify composer.qnt --backend tlc --step guarded --invariants noLeave # trace
```

The controls fix the button on or off, skip the model check on Enter,
replay an early key when the model answers, take a previous render
twice, hide either explanation, lose the cursor when the picker closes
or move it on a late reply. The witnesses require both orders in a
draft, a fresh click or Enter after a blocked key, and a refusal that
respects a move to another control. The response to the message itself,
further edits and the phone's nested menu are outside this model.

TLC exhausted 66 states at depth 7. The React replay dispatches
Enter and form submit within a single render and counts calls. It
also moves focus before the model replies in both outcomes. The
headless browser selects two scripted models in turn and holds each
WebSocket request. It checks the button's rendered appearance, cursor,
progress text, transcript and which model received each message.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/draft.test.tsx packages/app/test/widgets/header.test.tsx packages/app/test/widgets/chat/composer.test.tsx
bun test --cwd ui packages/e2e/test/composer.test.ts
```

## Which send has an answer?

[feedback.qnt](feedback.qnt) begins with two messages outstanding
in the same chat. Each can be accepted, refused or left uncertain by
a lost reply. Another chat opens at most once. Replies can arrive
before, during or after the visit. The oracle counts individual
outcomes and compares them with the displayed count, warnings,
restored drafts and completed group. A lost reply permits no replay.

```text
quint verify feedback.qnt --backend tlc --step oneFlag --invariants safe # trace
quint verify feedback.qnt --backend tlc --step forget --invariants safe # trace
quint verify feedback.qnt --backend tlc --step global --invariants safe # trace
quint verify feedback.qnt --backend tlc --step lastWins --invariants safe # trace
quint verify feedback.qnt --backend tlc --step retryLost --invariants safe # trace
quint verify feedback.qnt --backend tlc --step missWarning --invariants safe # trace
quint verify feedback.qnt --backend tlc --step guarded --invariants safe # complete
quint verify feedback.qnt --backend tlc --step stuck --temporal stale # trace
quint verify feedback.qnt --backend tlc --step guarded --temporal progress # complete
quint verify feedback.qnt --backend tlc --step guarded --invariants noEarlySecond # trace
quint verify feedback.qnt --backend tlc --step guarded --invariants noMixed # trace
quint verify feedback.qnt --backend tlc --step guarded --invariants noLost # trace
quint verify feedback.qnt --backend tlc --step guarded --invariants noConfirmation # trace
```

A single busy flag clears too soon. Tying the count to a mounted
widget loses it on return, and using a global count shows it in
the wrong chat. The last success cannot speak for an earlier
refusal. Treating a loss as a retry or as a refusal also fails.
If every call settles locally and the confirmation timer runs,
the status eventually clears. The progress control leaves a
success notice on screen forever. There is no deadline for a
transport that never reports an outcome.

TLC exhausted 51 states at depth 6. The React test runs all 18
combinations of the three outcomes for two calls in both response
orders. It counts prompts and checks the status after each reply,
the draft contents, the warnings and the end of the confirmation.
A separate replay switches chats while both calls are pending, types
more text and receives a refusal. Further replays lose the response to
plain text and to a slash command while new text is being entered.
Both preserve the edits and warn before another send. New typing can
dismiss a confirmation early. The model omits edits, message bodies
and shell commands.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/chat/composer.test.tsx -t 'each pair of replies|two sends stay|a lost reply for'
```

## Where does the first message go if the window changes?

[attachments.qnt](attachments.qnt) starts with one image read.
A new thread has taken a submit and holds the message and destination.
An existing thread waits for a new submit after the read. The user
can leave once and return. The window can request another workspace,
discard a draft or see the new thread listed before the reply.

```text
quint verify attachments.qnt --backend tlc --step retarget --invariants safe # trace
quint verify attachments.qnt --backend tlc --step unlock --invariants safe # trace
quint verify attachments.qnt --backend tlc --step forgetRead --invariants safe # trace
quint verify attachments.qnt --backend tlc --step revive --invariants safe # trace
quint verify attachments.qnt --backend tlc --step partial --invariants safe # trace
quint verify attachments.qnt --backend tlc --step steal --invariants safe # trace
quint verify attachments.qnt --backend tlc --step overwrite --invariants safe # trace
quint verify attachments.qnt --backend tlc --step guarded --invariants safe # complete
quint verify attachments.qnt --backend tlc --step guarded --invariants noTransfer # trace
quint verify attachments.qnt --backend tlc --step guarded --invariants noAway # trace
quint verify attachments.qnt --backend tlc --step guarded --invariants noRetry # trace
quint verify attachments.qnt --backend tlc --step guarded --invariants noDiscard # trace
quint verify attachments.qnt --backend tlc --step guarded --invariants noReview # trace
```

The controls move the destination, forget the lock or the read on
return, reuse a discarded submit, send text without its failed image,
take back the selection on a reply or overwrite a later draft.
Witnesses require each way of leaving the read and both foreground
and background replies. A refusal with a surviving thread assumes
the index already confirms its identity. The model omits attachment
bytes, account validation, microphone starts and additional windows.

TLC exhausted 80 states at depth 7. The replays hold a file's
bytes, visit another chat or try to change the destination, and
check the actual RPC parameters. A rejected read keeps the other
image and text for explicit review. Another test publishes a thread
to the index before the refusal and checks both messages survive
in its composer without pulling the user away from their current chat.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/draft.test.tsx packages/app/test/widgets/chat/composer.test.tsx -t 'submitted|cannot bypass|cannot redirect|first receipt|failed attachment|cannot overwrite|dropped with its draft'
```

## What can a window fetch during an init reload?

[widgets.qnt](widgets.qnt) follows one reload in a user or workspace host.
A browser can ask for the original widget or one in a different folder,
including while the previous plugin is disposed and while the next one
waits for a method call. A failed import can stick for the page lifetime.
The declarations can stay the same, move or disappear on failure.

```text
quint verify widgets.qnt --backend tlc --step removeEarly --invariants safe # trace
quint verify widgets.qnt --backend tlc --step publishEarly --invariants safe # trace
quint verify widgets.qnt --backend tlc --step serveLive --invariants safe # trace
quint verify widgets.qnt --backend tlc --step keepOld --invariants safe # trace
quint verify widgets.qnt --backend tlc --step holdMethods --invariants safe # trace
quint verify widgets.qnt --backend tlc --step guarded --invariants safe # complete
quint verify widgets.qnt --backend tlc --step guarded --invariants noGapImport # trace
quint verify widgets.qnt --backend tlc --step guarded --invariants noStagedRejection # trace
quint verify widgets.qnt --backend tlc --step guarded --invariants noReplacement # trace
quint verify widgets.qnt --backend tlc --step guarded --invariants noRemoval # trace
```

The controls expose a removal between loads, announce unfinished
declarations, serve files from the live stacks, retain a removed folder
or withhold the method needed during the load. The witnesses require a
successful fetch in the gap, a rejected premature request and both
replacement and removal. This is a per-host ordering guarantee. It
assumes stable files in disjoint folders. It does not freeze file
contents, synchronise different hosts or cover a crash.

TLC exhausted 72 states at depth 5. The user-host replay fetches the
entry and an import outside the init folder while the replacement
waits, then checks removal. The workspace replay pauses after declaring
the replacement and finishes with success or a thrown error. Chromium
opens a new document with both hosts paused and checks the canvas
before and after release.

```text
bun test --cwd ui packages/daemon/test/views/views.test.ts packages/daemon/test/workspace/declarations.test.ts
bun test --cwd ui packages/e2e/test/workspace.test.ts
```

## When does a requested retry count?

[budget.qnt](budget.qnt) starts with one host that refused setup or
exhausted its single restart. The refusal permits a retry on demand.
Exhaustion blocks starts until the earlier restart leaves the window.
A second caller can join. A stop before launch can cancel both calls.
The next launched worker crashes, so the owner can observe whether a
restart remains.

```text
quint verify budget.qnt --backend tlc --step early --invariants safe # trace
quint verify budget.qnt --backend tlc --step freeRetry --invariants safe # trace
quint verify budget.qnt --backend tlc --step chargeFresh --invariants safe # trace
quint verify budget.qnt --backend tlc --step chargeJoin --invariants safe # trace
quint verify budget.qnt --backend tlc --step bypass --invariants safe # trace
quint verify budget.qnt --backend tlc --step guarded --invariants safe # complete
quint verify budget.qnt --backend tlc --step guarded --invariants noCancelled # trace
quint verify budget.qnt --backend tlc --step guarded --invariants noPaidRetry # trace
quint verify budget.qnt --backend tlc --step guarded --invariants noWindow # trace
```

The controls spend a restart before launch, make a retry free, charge
a fresh start, charge the joining caller or admit a start before the
window has room. The witnesses require cancellation followed by
recovery, a paid shared retry and a fresh start after a refusal for
lack of room. Time advances only to that window boundary. The restart
and replacement models cover the hook, drain and waiter outcomes.

TLC exhausted 47 states at depth 9. Two callers join one retry on
the real supervisor. Cancelling it before launch previously spent the
only restart. After the fix the next worker can recover once. Letting
the retry launch instead spends the restart exactly once.

```text
bun test --cwd ui packages/daemon/test/supervisor.test.ts -t 'launching a retry|a host left failed'
```

## How many rows does one first send create?

On a slow start a window showed both its selected draft and the
new chat. The kernel had created one thread. It published the row
before the host had accepted the first message. The window kept
the draft until that acceptance. This could last for the whole
host startup.

`first.qnt` checks the daemon's reservation. `attachments.qnt`
checks which chat keeps the text. `arrival.qnt` can jump from a
draft straight to a follow-up in the listed chat. None counts rows
between publication and acceptance. Even a perfect search of those
models could miss the duplicate. Tests of a composer without its
sidebar also miss it.

`startup.qnt` starts just after Enter. A private notice associates
the request with one ID. Receiving an index update, showing it in
the next frame, receiving the answer and handling it are distinct
steps. A second window can create an identical chat at any time.
An update to a different conversation can also be waiting for
that frame. A receipt must leave its rendering on schedule (UI-012).
The user can leave and return once, or discard the first draft and
start a replacement. The check counts rows after every step and
compares selection, message location, the lock and the confirmation
with the user's actions and the reply.

```text
quint verify startup.qnt --backend tlc --step separate --invariants safe # trace
quint verify startup.qnt --backend tlc --step guess --invariants safe # trace
quint verify startup.qnt --backend tlc --step hideTwin --invariants safe # trace
quint verify startup.qnt --backend tlc --step early --invariants safe # trace
quint verify startup.qnt --backend tlc --step blank --invariants safe # trace
quint verify startup.qnt --backend tlc --step ghost --invariants safe # trace
quint verify startup.qnt --backend tlc --step flush --invariants safe # trace
quint verify startup.qnt --backend tlc --step stale --invariants safe # trace
quint verify startup.qnt --backend tlc --step steal --invariants safe # trace
quint verify startup.qnt --backend tlc --step inherit --invariants safe # trace
quint verify startup.qnt --backend tlc --step unlock --invariants safe # trace
quint verify startup.qnt --backend tlc --step hang --temporal stuck # trace
quint verify startup.qnt --backend tlc --step guarded --invariants safe # complete
quint verify startup.qnt --backend tlc --step guarded --temporal progress # complete
quint verify startup.qnt --backend tlc --step guarded --invariants noOverlap # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noFastReply # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noWithdrawal # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noBatch # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noQueuedRemoval # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noAway # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noReturn # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noRollback # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noReplacement # trace
quint verify startup.qnt --backend tlc --step guarded --invariants noReview # trace
```

The `separate` rule reproduces the old display after notice, index
and paint. Other controls match on appearance, hide a different
chat, confirm too soon, skip the frame needed on acceptance or
rollback, force an early render of a different conversation, select
a vanished thread, steal the selection, or let the old request keep
or release the new lock.
Waiting for a visible row can strand a reply forever after rollback.
The window can wait for a frame already queued by a received change.
Progress assumes scheduled frames and available replies get a turn to
run. It promises no deadline for a host or recovery from an outage.

The search assumes ordered delivery from an opted-in v1 peer and
a live index. On loss the editable draft must carry a warning even
if the last visible index still includes the thread. Only a verified
survivor receives the unsent message. If a row seen on screen or at
receipt disappears before the reply is handled, the window keeps the
message for review. Its reminder distinguishes an accepted message
from a lost reply. Older daemons omit the notice,
so a window waits for the reply before it associates either row.

TLC exhausted 3,348 states at depth 14 for both safety and progress.
The component replays mount the list, header and chat together.
After an unrelated publication they cross two paint timings with
three navigation paths and six outcomes, giving 36 schedules.
They include removal after a row is shown and between receipt
and its first paint.
The browser journeys hold only the create reply while the real
index stays live. They check the selected row on every animation
frame, inspect the locked composer and then release the receipt.
Two Antigravity journeys start a second chat over another socket.
One stays in that chat and checks a late reply leaves it selected.
The other returns to the pending composer and types a follow-up
without a click after acceptance.
Another journey blocks the host itself, then fails it and checks
that both text and an attachment come back without a provider call.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/thread-start.test.tsx
bun test --cwd ui packages/client/test/session.test.ts packages/daemon/test/kernel/threads.test.ts packages/daemon/test/kernel/harnesses.test.ts -t 'private thread start|lost connection cannot follow|provisional ID|malformed start requests|refused first native'
just with-web-bundle 'bun test --cwd ui packages/e2e/test/composer.test.ts -t "one click opens the native|the send button lights up|a slow host failure|another window can start the same Antigravity"'
```

## Does typing survive the first receipt?

[arrival.qnt](arrival.qnt) covers the time between a desktop submit
and the first transcript. The first message is accepted. A person can
leave and return to a fresh editor before the receipt, move focus to a
filter and dismiss it, or leave and return during loading. The layout
can switch to a phone before the receipt or while the transcript loads.
With a legacy daemon the person can open an early index row and be
sending a follow-up. A synchronous widget
callback can throw after acceptance. The confirmation can expire before
the transcript arrives.

```text
quint verify arrival.qnt --backend tlc --step silent --invariants safe # trace
quint verify arrival.qnt --backend tlc --step dropFocus --invariants safe # trace
quint verify arrival.qnt --backend tlc --step grabFocus --invariants safe # trace
quint verify arrival.qnt --backend tlc --step staleFocus --invariants safe # trace
quint verify arrival.qnt --backend tlc --step originalField --invariants safe # trace
quint verify arrival.qnt --backend tlc --step originalLayout --invariants safe # trace
quint verify arrival.qnt --backend tlc --step revive --invariants safe # trace
quint verify arrival.qnt --backend tlc --step lateWins --invariants safe # trace
quint verify arrival.qnt --backend tlc --step repeat --invariants safe # trace
quint verify arrival.qnt --backend tlc --step expireFocus --invariants safe # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants safe # complete
quint verify arrival.qnt --backend tlc --step guarded --invariants noTyping # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noRemount # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noDismissal # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noEarlyPhone # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noLatePhone # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noSlowTyping # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noEarlyMove # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noLaterMove # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noReturn # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noFollowUp # trace
quint verify arrival.qnt --backend tlc --step guarded --invariants noWarning # trace
```

The controls omit the confirmation, drop the cursor, move it against
the person's wishes, keep a focus request across navigation, let the
first reply confirm the follow-up, leave accepted text ready for a
second send after a widget error or expire the focus request with the
confirmation. Three more reuse the original field, reuse the desktop
layout, or revive typing after the filter closes. The witnesses
require uninterrupted typing even after expiry, both opportunities to
move focus, a remounted editor, a dismissed filter, both layout changes,
leaving and returning, a pending follow-up and a broken handler.
The feedback model checks
expiry during ordinary sends. Neither model establishes how a
particular browser manages focus.

TLC exhausted 482 states at depth 10. The React tests advance a clock
by ten seconds, switch away at expiry and switch before the loading
view can mount. The headless browser types its second message without
clicking the new field.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/draft.test.tsx -t 'typing before choosing|a slow transcript|a user moving focus|a late first receipt|a switch before|leaving the loading|a broken .* handler'
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/thread-start.test.tsx -t 'one first send|phone layout|closing a filter|later focus choice'
bun test --cwd ui packages/e2e/test/composer.test.ts -t 'send button lights'
```

## Which text comes back after overlapping refusals?

[recovery.qnt](recovery.qnt) starts with three calls in flight and
a newer draft. Each numbered call represents a distinct submission,
even when two have identical text. A lost answer restores the same
content as a refusal. The feedback model checks their different
warnings. After a restoration the person can edit, clear or resubmit
what is visible. This model allows one such intervention and ends
before any new submission needs an answer. It treats each message
as a unit. The React tests check image and paste content.

```text
quint verify recovery.qnt --backend tlc --step prepend --invariants safe # trace
quint verify recovery.qnt --backend tlc --step appendLate --invariants safe # trace
quint verify recovery.qnt --backend tlc --step dropNew --invariants safe # trace
quint verify recovery.qnt --backend tlc --step reappear --invariants safe # trace
quint verify recovery.qnt --backend tlc --step loseHistory --invariants safe # trace
quint verify recovery.qnt --backend tlc --step guarded --invariants safe # complete
quint verify recovery.qnt --backend tlc --step guarded --invariants noMiddle # trace
quint verify recovery.qnt --backend tlc --step guarded --invariants noThree # trace
quint verify recovery.qnt --backend tlc --step guarded --invariants noEdit # trace
quint verify recovery.qnt --backend tlc --step guarded --invariants noClear # trace
quint verify recovery.qnt --backend tlc --step guarded --invariants noResend # trace
```

The controls always prepend, always append, discard newer text,
restore a draft the person has already changed or drop an earlier
failure. The independent check reads original send order, the
answers and the last user action. The witnesses include two
nonadjacent failures with the middle reply outstanding, three
failures, editing, clearing and resubmitting.

TLC exhausted 135 states at depth 5. The replays inspect the actual
text in all six reply orders, including the text of colliding paste
chips and the indentation in the unfinished draft. Another replay
switches chats while two identical messages and a shell command fail.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/chat/composer.test.tsx -t 'each pair of replies|three failures restore|a late failure respects|a failed literal|two equal messages'
```

## Is a draft safe to send again?

[reminder.qnt](reminder.qnt) covers a lost reply or a known refusal.
The person may replace a first draft, change a restored message or
visit another chat. The transient warning can go away while an
uncertain message is still on screen. Another refusal can restore
more work in the same chat. The model records the visible reminder
separately from these events.

```text
quint verify reminder.qnt --backend tlc --step toastOnly --invariants safe # trace
quint verify reminder.qnt --backend tlc --step global --invariants safe # trace
quint verify reminder.qnt --backend tlc --step forget --invariants safe # trace
quint verify reminder.qnt --backend tlc --step sticky --invariants safe # trace
quint verify reminder.qnt --backend tlc --step stale --invariants safe # trace
quint verify reminder.qnt --backend tlc --step overwrite --invariants safe # trace
quint verify reminder.qnt --backend tlc --step everyFailure --invariants safe # trace
quint verify reminder.qnt --backend tlc --step guarded --invariants safe # complete
quint verify reminder.qnt --backend tlc --step guarded --invariants noFirst # trace
quint verify reminder.qnt --backend tlc --step guarded --invariants noReturn # trace
quint verify reminder.qnt --backend tlc --step guarded --invariants noChange # trace
quint verify reminder.qnt --backend tlc --step guarded --invariants noReplacement # trace
quint verify reminder.qnt --backend tlc --step guarded --invariants noRefusal # trace
```

The controls lose the reminder with the toast, show it in another
chat, forget it on return, keep it after editing, warn about a
replacement draft, erase it with a later refusal or warn about every
failure. The witnesses exercise both draft types, an edit, replacement
and a known refusal.

TLC exhausted 96 states at depth 7. The component tests dismiss the
toast, advance the clock a minute, switch chats and edit the draft.
The browser test closes the socket on a real success response before
the client receives it. It does this once on a first click and once on
Enter in the surviving thread. Both messages reach a scripted model.
The browser recovers the drafts, shows the uncertainty and receives
both replies without an automatic retry.

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/draft.test.tsx packages/app/test/widgets/chat/composer.test.tsx -t 'a lost first receipt|a lost reply for|each pair of replies|reminder'
bun test --cwd ui packages/e2e/test/composer.test.ts -t 'when a success reply'
```

## Will the first click open the account picker?

[accounts.qnt](accounts.qnt) starts with a nonempty draft and an
attempted Enter on a daemon without Pi. The person needs an explicit
account. Their first click can happen before the initial lookup
answers or afterwards. They can close the picker while waiting, retry
one failure by reopening it, choose an offer and submit. The model
counts requests made without a cached list. It treats a usable list
as stable through selection. The daemon still checks the offer at
creation (PRT-639).

```text
quint verify accounts.qnt --backend tlc --step ignore --invariants safe # trace
quint verify accounts.qnt --backend tlc --step duplicate --invariants safe # trace
quint verify accounts.qnt --backend tlc --step blank --invariants safe # trace
quint verify accounts.qnt --backend tlc --step reopen --invariants safe # trace
quint verify accounts.qnt --backend tlc --step choose --invariants safe # trace
quint verify accounts.qnt --backend tlc --step replay --invariants safe # trace
quint verify accounts.qnt --backend tlc --step noRetry --invariants safe # trace
quint verify accounts.qnt --backend tlc --step hang --temporal stuck # trace
quint verify accounts.qnt --backend tlc --step guarded --invariants safe # complete
quint verify accounts.qnt --backend tlc --step guarded --temporal progress # complete
quint verify accounts.qnt --backend tlc --step guarded --invariants noEarly # trace
quint verify accounts.qnt --backend tlc --step guarded --invariants noDismissal # trace
quint verify accounts.qnt --backend tlc --step guarded --invariants noSetup # trace
quint verify accounts.qnt --backend tlc --step guarded --invariants noRecovery # trace
quint verify accounts.qnt --backend tlc --step guarded --invariants noLate # trace
```

The controls ignore the first click, replace the pending lookup,
confuse pending and empty results, reopen a dismissed menu, infer a
choice, replay the early Enter, skip the retry or leave the waiting
row on failure. Progress assumes each outstanding lookup eventually
delivers a list or failure. The witnesses include submitting after
an early or late click, leaving before the reply, seeing setup help
and recovering after failure.

The React test holds discovery open and exercises a choice, an empty
result, dismissal and a failed lookup followed by a retry. The browser
test holds the real `harnesses.list` request, clicks once, releases it
and chooses an account. It checks the number of threads before and
after a fresh Enter (UI-1737, UI-1976).

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/widgets/draft.test.tsx -t 'opens during discovery'
bun test --cwd ui packages/e2e/test/composer.test.ts -t 'one click opens'
```

## Which command did Enter accept?

[choices.qnt](choices.qnt) starts with a highlighted command and
one possible update. Its row can move or disappear, or the same text
can name another command. The update can arrive before the next
paint. A fresh arrow selection counts as a new choice. Enter returns
focus before dispatch, so a focus handler can replace the registration
or withdraw an argument. Tab completes without running the command.

```text
quint verify choices.qnt --backend tlc --step position --invariants safe # trace
quint verify choices.qnt --backend tlc --step spelling --invariants safe # trace
quint verify choices.qnt --backend tlc --step fallback --invariants safe # trace
quint verify choices.qnt --backend tlc --step oldRender --invariants safe # trace
quint verify choices.qnt --backend tlc --step clearText --invariants safe # trace
quint verify choices.qnt --backend tlc --step retarget --invariants safe # trace
quint verify choices.qnt --backend tlc --step oldArgument --invariants safe # trace
quint verify choices.qnt --backend tlc --step noNotice --invariants safe # trace
quint verify choices.qnt --backend tlc --step guarded --invariants safe # complete
quint verify choices.qnt --backend tlc --step guarded --invariants noMove # trace
quint verify choices.qnt --backend tlc --step guarded --invariants noEarlyTab # trace
quint verify choices.qnt --backend tlc --step guarded --invariants noNewChoice # trace
quint verify choices.qnt --backend tlc --step guarded --invariants noAlias # trace
quint verify choices.qnt --backend tlc --step guarded --invariants noReplacement # trace
quint verify choices.qnt --backend tlc --step guarded --invariants noWithdrawal # trace
```

The first two controls track a row number or spelling alone. The
others accept a replacement by default, trust the last render, lose
the typed text, run a changed command or argument after restoring
focus, or stop without explanation. The witnesses exercise a moved
row, a Tab before repaint, fresh selections and both interruptions
on focus. The model assumes stable command IDs and arguments between
updates. It does not interpret what a command does after dispatch.

The React tests change views, replace an alias, withdraw arguments
and run code when focus returns. The browser test highlights a view,
reloads the workspace from a second connection and waits for the new
list in the window. It presses Enter after the highlighted view has
gone, checks the text and warning, then types the new name (UI-1977).

```text
bun test --cwd ui --preload ./test/dom.ts packages/app/test/frame/frame.test.tsx -t 'a highlighted view|a highlighted command|a removed argument|returning focus cannot'
bun test --cwd ui packages/e2e/test/journeys.test.ts -t 'adds a view with a widget'
```

## Which function runs after a workspace changes?

[dispatch.qnt](dispatch.qnt) separates admitting a code job from
calling its function. There is one name, one request and one reload
or recovery. During a live reload the kernel can still see the old
job after its function has gone. A replacement can capture different
values even with identical source. The model distinguishes an edit,
a new function with the same source and a disabled replacement that
the user can later enable.

A new request can also arrive while a crashed worker is starting.
It waits for the complete registry. A stop or change of execution
settings during that wait prevents dispatch. The model assumes
distinct registration IDs and faithful notices from one worker.
It ends at invocation or refusal. It makes no claim that a worker
will respond, that plugin code is safe or that equality of source
predicts what a function does.

```text
quint verify dispatch.qnt --backend tlc --step byName --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step bySource --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step refresh --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step keepOld --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step overrideLost --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step oldWorker --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step ignoreChange --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step ignoreStop --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step removeEarly --invariants safe # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants safe # complete
quint verify dispatch.qnt --backend tlc --step guarded --invariants noOriginal # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noGap # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noStaged # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noDelayed # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noFresh # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noEnabled # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noRecovery # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noChange # trace
quint verify dispatch.qnt --backend tlc --step guarded --invariants noStop # trace
```

The controls substitute a name, a source comparison or a newer
binding for the one selected. Others keep an old binding or lose
an enable override, carry over the dead worker’s ID, ignore a change
or a stop, or mistake an interim empty registry for job removal.
The witnesses include refusals in the gap and during setup, a late
start after publication, live and recovered starts, and cancellation.

The real host test changes a captured value without changing the
function’s source. A client starts a job while its replacement is
disabled and still loading. The cold start tests cover unchanged,
edited, disabled and removed declarations and a stop during setup.
Inspect the stored results and the values recorded by the function.

The private host protocol carries a fresh ID for each code registration.
The kernel and worker ship together. The ID is neither stored in
SQLite nor requested from the public client. The kernel rejects an
incomplete code registration. The worker checks the ID against its
current closure. Service restart decisions still use settings and
source, so a presentation change can preserve a running service.

```text
bun test --cwd ui packages/daemon/test/workspace/declarations.test.ts -t 'identical function from a later declaration|reloading twice keeps|exact code binding'
bun test --cwd ui packages/daemon/test/jobs/protocol.test.ts -t 'disabled replacement while|fresh code run waits|crashed workspace host'
```
