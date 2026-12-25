# OMFP concurrency and composer checks, 25 December 2026

Written with OpenAI Codex (GPT-6). Reasoning effort unavailable.

The guarded models passed 36 safety checks and nine progress checks.
The 167 deliberate violations and 136 reachability checks produced
the expected traces. Together these make 348 TLC searches. The product
code and models are in `23d0f25a9dc85821c0cffe7585354cafe3e34269`.
The test revision `88999c9fac442da225f1d92e8ccba275b944f4ad` adds
only two browser journeys and their response controls.

The checks cover 35 separate finite models. TLC explores reachable
states and transitions, merging histories that reach the same state.
It uses fingerprints to recognise states, so a collision could hide one.
No search explores the product of all 35 models, an unlimited number of
clients or every instruction in OMFP. A replay checks that particular
implementation steps behave as modelled. It cannot prove they coincide
for every execution.

Assume one kernel owns each intact SQLite directory, clocks move
forward and protocol peers obey the contracts in the
[runbook](README.md). Requests and replies can be late, lost or
duplicated where the model includes that choice. A lost reply
can leave the outcome unknown. Receipt retention and the lifetime of
a worker or daemon limit how long a result can be recovered.

## What a person sending a message can observe

An empty draft and a ready draft used to have the same primary
button. After Enter the field could clear without showing whether
the request was still pending. Pressing Enter and submitting the form
before React repainted could submit a draft twice. Slow image reads
could send it to a different workspace.

I ran the same headless test on `e9346526` and `23d0f25a`.
It typed two messages and held each outgoing request until the
browser took a screenshot. The original Start thread button was
enabled with identical background and opacity before typing, after
typing and after choosing the model. After the second Enter, the
input cleared and Send still looked ready. There was no delivery
status. Both messages reached the scripted model once.

With the fix, the empty button was disabled. Typing changed the
button’s appearance and enabled it. The model choice preserved
both the appearance and the cursor. The first request showed
“Starting thread…” and the second showed “Sending…”. The field
kept focus after the first reply. Both messages again arrived once.
I built the original UI and ran its daemon from a Git archive,
copying only the test driver’s `journey.ts` to configure the
scripted provider. The comparison used the packaged web files
for `23d0f25a`.

Eight models cover the UI from first input to the last receipt,
including account and command selection. They account for 111 TLC
searches across 587 states. The implementation tests check what a
person sees alongside the actual calls and payloads.

| Interaction | What the tests require |
| --- | --- |
| Type before choosing a model | The primary action changes appearance and becomes enabled on usable input. On desktop, choosing a model with text ready leaves the cursor in the composer. Enter during a pending model switch keeps the draft for a fresh submit. |
| Open the account picker while waiting for the first list | One click shows “Loading accounts…”. Choices, setup help or a failure appear in the same menu. Closing it before the reply keeps it closed. Retrying a failed lookup works. An earlier Enter cannot start a thread on discovery or selection. |
| Press Enter or click Send | A live status immediately shows preparation, thread creation or sending. The same draft can only be claimed once. A verified receipt shows “Sent” briefly if the field is still empty. The agent can still be working. |
| Wait for the first transcript | The receipt is visible while loading. It expires after two seconds, even if the user switches chats. A ten-second simulated load still leaves the user able to type. Moving focus or leaving the chat cancels automatic focus, including navigation at expiry or before the loading view mounts. |
| Lose a reply | The window keeps the text and warns the user to check before trying again, including for a slash command. A reminder stays with that draft after the toast disappears. Editing or discarding clears it. The window never silently resends the prompt. A widget failure after confirmed creation retires the submitted draft. |
| Send twice and change chats | Both replies can arrive in either order. The tests exercise all 18 combinations of order with acceptance, refusal or loss. The status stays in the correct chat. A mixed result cannot report that both messages were sent. |
| Attach images | The first submit reserves its destination while reads finish. Discard can cancel unsent work. A failed read leaves the rest for review. In an existing chat the person submits after preparation. |
| Restore overlapping failures | In all six reply orders for three messages, untouched failures come back in submission order before newer work. The tests inspect images, paste markers, literal lookalikes, indentation, edits, clearing, resubmission and a switch to another chat. |

These cases cover UI-023, UI-060, UI-064, UI-357, UI-1080, UI-1727,
UI-1737, UI-1763 and UI-1967 through UI-1976. React tests control
promises and clocks. The headless browser also holds the real window's
create, change-model and prompt calls in turn. It types a second message
without clicking the composer again and checks the requests received
by two scripted models.
A second browser test closes the socket on a real success response
twice. The model receives exactly one request per submit. After
reconnecting and dismissing both toasts, the window still warns
beside each restored draft.

Four more runs against the packaged web files held two real success
responses at the window. Both answers reached the transcript while
their receipts were pending. The browser showed “Sending 2 messages…”,
then “Sending…” and finally “2 messages sent”. Both receipt orders
passed on desktop and at 320 by 320 CSS pixels with touch emulation.
On desktop a visit to a new draft and back preserved the pending
count in the original thread. The tests checked the text and that
the status was inside the viewport and unobscured at its centre.

The full browser suite also exposed a click lost while waiting for the
first account list. A new browser test pauses the request before that
click. The old picker stayed closed. With the fix, the same click opens
the menu. The browser checks that the daemon has zero threads after
selection and one after a fresh Enter. Both the original and the delayed
journey then passed three times each.

The workspace reload journey uses two connections. A reply to the
caller can precede the updated list in the browser. The journey waits
for the initial view in the window, opens the command line, highlights
the view and keeps the line open through a reload (UI-431, UI-1110, UI-1977).
The old code let Enter accept a different row. With the fix, the
highlight follows the command ID and completed text through reordering.
If the choice disappears, the text stays and the person can choose
again. The revised journey passed five consecutive times.

React tests also change an alias or argument before a repaint and
replace a registration while focus returns. An update during focus
restoration stops dispatch with an explanation. The additional scans
of the command and completion lists happen on selection or submission.
They are linear in list size, excluding the work of widget callbacks.
This check establishes which command the window calls. It does not
guarantee the behaviour of that command.

The phone journeys use narrow viewports. They do not measure physical
keyboard behaviour, screen reader speech or rendering on every device.

### When the window changed

In a disposable copy I added a DOM observer and one animation-frame
callback to the headless send journey. They started on the first input
event or Enter keydown, with the two outbound sends held. The observer
checked for an enabled button or the expected status text with a layout
box. The callback checked the same condition. These runs used the
Nix build’s web files at `23d0f25a` with the app code unchanged.

| Interaction | Median DOM update | Range | Ready at first callback |
| --- | ---: | ---: | ---: |
| Type into a new draft | 4.0 ms | 2.6–15.4 ms | 10/10 |
| Press Enter to start | 6.8 ms | 6.0–12.3 ms | 10/10 |
| Type into an open chat | 3.2 ms | 2.0–8.5 ms | 10/10 |
| Press Enter to send | 3.3 ms | 2.3–9.6 ms | 10/10 |

The median DOM update across the 40 observations was 4.0 ms.
The first callback ran 3.6 to 136.9 ms after the event. These ten
local runs under load measure the test browser. They cannot establish
a display deadline, physical input latency or provider response time.
The instrumented test file had SHA-256
`34d50db340dd1bbfd70088ee6b5b89d3492675148b9f6ea89186e250b9e26601`.

## What the daemon replays found

The replays controlled the order of real method calls, worker messages or
database writes. They supplied a separate check on what the models assumed
was one step. The new cases under `ui/packages/daemon/test/` cover the
following failures.

| Requirement | What could go wrong | What the replay checks now |
| --- | --- | --- |
| DMN-1808 | A send during abort left an image draft behind. | Two stops return each queued draft once. The next turn contains only the fresh message. |
| DMN-1909 | A cold prompt could move with its thread or revive it after Stop. A move could lose the previous drain. | Hold startup or disposal open, move or stop from another window and check the worker and workspace. |
| DMN-1910 | An exit listener could lose its call or have its stop undone. | Force a worker crash and call or stop from its exit hook in both orders. Count starts, restart charges and process notices. |
| DMN-1911 | Rollback could discard a competing send. A reused job could inherit another window’s failure. | Hold setup open and check both callers’ receipts, thread history and the job result. |
| DMN-1912 | A handled command could wait forever or take a later stop as its result. | Run Pi’s `/mcp` and delay a scripted receipt through failure, abort or host stop. Inspect the saved job result. |
| DMN-1913 | A queued native prompt could appear done at the preceding reply. | Promote drafts, hold provider acceptance open and check each ID and the whole-thread wait. |
| DMN-1914 | A late receipt could leave an ended turn waiting again. | End, stop or crash before the reply. Check the original status during a later turn and at the 256-ID retention limit. |
| DMN-1915 | A removed or stranded draft could inherit another reply or leave a waiter blocked. | Follow two equal drafts by ID through removal, promotion, abort and loss of contact before or after acceptance. |
| DMN-1916 | Two waits could consume one child. A late failure could replace an abort. | Check both answers and the SQLite row, including early cancellation, a live duplicate ID and a sibling starting during the wait. |
| DMN-1917 | An on-demand settings call could restart a stopped job worker. | Stop after startup or the model switch. Count launches and settings, then run a fresh job to completion. |
| DMN-1918 | A window opening during a workspace reload could get a missing widget or see an incomplete replacement. | Hold reload open. Fetch unchanged modules and open a fresh document. Check publication after success and failure. |
| DMN-1919 | A cancelled setup retry could spend the only restart before launch. | Cancel before the retry starts, then crash the next worker. Check remaining capacity and the actual replacement. |
| DMN-1920 | A run could invoke a different function under the same name, even before a disabled replacement was published. | Hold init open, delay dispatch past a reload, restart the worker and stop or change a pending job. Check effects in the worker and the saved result in the kernel. |

The settings case illustrates why a passing model needs a replay. The first
version combined both settings into one step. Stopping Pi after the model
switch let the thinking-level call launch a second worker. The revised model
separates the calls. With `wakeOnLevel`, the trace reaches `Thinking`, Stop
takes effect and launches rise from one to two. The guarded version checks
ownership at each settings dispatch. The stopped job rolls back without
sending a prompt.

Other replays cover all 120 orders of two native draft edits, completion and
two stops, and all 24 orders of completion, expiry, Stop and restart for
each of two connectivity states. The replacement test inserts the cancelled
init's return at each of four positions around two calls and readiness, in
both valid orders of readiness and the second call.

The code job tests record which value the actual function saw.
With the old name lookup, a request admitted for the first job
called its disabled replacement. Delaying the request past publication
also let it call a new function with identical source. The functions
captured different values. Only the exact registration identifies
the closure the scheduler selected.

An initial fix also rejected a fresh start after a crash. That request
has no live worker yet. Now it reserves a run ID while the worker
starts. It can bind once the full registry arrives and the same
execution settings are still active. The five cold starts leave five
distinct records. An unchanged job succeeds. An edit fails the start.
Disablement, removal and Stop each leave their own cancellation reason.
Only the unchanged job executed code in these tests.

The supervisor tests also separate a missed call ping from the regular
heartbeat (D-24, DMN-1717). A real worker blocks, then the next caller
checks that the replacement can answer. With the heartbeat delayed,
three changes that skipped or ignored the call probe each lost the echo.
Holding both probes in flight exposed two more errors in deliberately
modified copies. Without the endpoint check, the old call killed the
new worker. Without the generation check, the old heartbeat did.
Both orders leave the replacement running in the original code.

## Reading the searches

TLC enumerated each guarded state graph to an empty queue. The state
column counts each graph once, even when TLC checked it again for a
second property. Depth is the depth TLC reports for the complete
search. The two safety checks for `slots` cover allocation and idle
detection.

- The 167 controls deliberately weaken a rule or test an incorrect
  claim, including `slots.idleByCalls`. Each produced a counterexample.
  Ten progress traces end in stuttering. The final state still
  owes a reply or shows a confirmation or loading state that should
  clear. The action assumed fair has no way to change it.
- The 136 witnesses use the guarded rules. Each denies a desired
  situation so that a trace proves it can happen. Examples include a
  successful retry, an overlapping stop and a fresh start.
- Progress assumes weak fairness. If the designated action stays
  enabled, execution cannot keep stuttering forever. This gives no
  individual client a scheduling guarantee under unlimited competing
  traffic. The models allow limited interference and assume responsive
  replacements, receipts or terminal decisions as specified in the
  runbook. In `replacement`, the cancelled startup can remain blocked
  forever. Only the new work needs to progress.

| Model | Scope | States | Depth | Safety | Progress | Controls | Witnesses |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [`peer`](peer.qnt) | Two copies of one assignment and one busy slot | 140 | 8 | 1 | 0 | 2 | 2 |
| [`handoff`](handoff.qnt) | Two reviewers and a retained handoff ID | 41 | 7 | 1 | 0 | 2 | 2 |
| [`prune`](prune.qnt) | One transfer at 256 receipts and a failed deletion | 40 | 7 | 1 | 0 | 3 | 4 |
| [`slots`](slots.qnt) | Two claimants, one account and an ordinary send | 37 | 7 | 2 | 0 | 6 | 3 |
| [`writes`](writes.qnt) | One claim and Stop with a lost write reply | 33 | 5 | 1 | 0 | 3 | 2 |
| [`jobs`](jobs.qnt) | One service callback, a manual start and two reloads | 99 | 12 | 1 | 0 | 3 | 2 |
| [`followups`](followups.qnt) | Three native prompts, promotion and a stop | 30 | 6 | 1 | 1 | 4 | 3 |
| [`receipts`](receipts.qnt) | One delayed receipt between two other turns | 28 | 6 | 1 | 1 | 4 | 5 |
| [`first`](first.qnt) | One creator or job, two settings and another window | 58 | 7 | 1 | 0 | 7 | 7 |
| [`settlement`](settlement.qnt) | One command or turn, its receipt and a stop | 33 | 4 | 1 | 1 | 6 | 4 |
| [`journal`](journal.qnt) | One native session, a competing claimant and a crash | 15 | 7 | 1 | 0 | 2 | 3 |
| [`drafts`](drafts.qnt) | Two windows editing or stopping one draft | 12 | 4 | 1 | 0 | 3 | 3 |
| [`withdrawal`](withdrawal.qnt) | Two identical drafts and a provider decision | 104 | 6 | 1 | 1 | 5 | 4 |
| [`abort`](abort.qnt) | Two stops and a send during Pi cancellation | 22 | 6 | 1 | 0 | 3 | 3 |
| [`lifetime`](lifetime.qnt) | A cold prompt, a stop and a workspace move | 38 | 7 | 1 | 0 | 3 | 3 |
| [`probes`](probes.qnt) | A call deadline, an optional heartbeat and a replacement | 39 | 5 | 1 | 0 | 6 | 6 |
| [`restart`](restart.qnt) | One crash with a reentrant stop or call | 14 | 6 | 1 | 1 | 4 | 3 |
| [`replacement`](replacement.qnt) | One cancelled start and two fresh calls | 18 | 5 | 1 | 1 | 3 | 3 |
| [`delivery`](delivery.qnt) | One checked Git update and a lost reply | 70 | 9 | 1 | 0 | 4 | 2 |
| [`clocks`](clocks.qnt) | One deadline across a receiver’s admission window | 32 | 7 | 1 | 0 | 2 | 2 |
| [`waits`](waits.qnt) | Two waits, a child, an optional sibling and cancellation | 174 | 8 | 1 | 1 | 6 | 4 |
| [`reports`](reports.qnt) | Two batches, one guide and a refused send | 46 | 11 | 1 | 0 | 3 | 2 |
| [`questions`](questions.qnt) | Two answers and an asynchronous permission check | 48 | 7 | 1 | 0 | 4 | 3 |
| [`reuse`](reuse.qnt) | A job and a user preparing the same Pi thread | 7 | 4 | 1 | 0 | 2 | 2 |
| [`composer`](composer.qnt) | One desktop draft, a model choice and two submits | 66 | 7 | 1 | 0 | 9 | 6 |
| [`feedback`](feedback.qnt) | Two calls, both reply orders and a visit to another chat | 51 | 6 | 1 | 1 | 7 | 4 |
| [`attachments`](attachments.qnt) | One image read, a pending submit and a destination change | 80 | 7 | 1 | 0 | 7 | 5 |
| [`widgets`](widgets.qnt) | Two widget generations, a window and a reload | 72 | 5 | 1 | 0 | 5 | 4 |
| [`budget`](budget.qnt) | One restart, a cancelled retry and a later crash | 47 | 9 | 1 | 0 | 5 | 3 |
| [`arrival`](arrival.qnt) | First receipt, focus, navigation and confirmation expiry | 53 | 7 | 1 | 0 | 7 | 7 |
| [`recovery`](recovery.qnt) | Three replies in any order, a newer draft and one user action | 135 | 5 | 1 | 0 | 5 | 5 |
| [`reminder`](reminder.qnt) | An uncertain send, a second refusal and a change of draft | 96 | 7 | 1 | 0 | 7 | 5 |
| [`accounts`](accounts.qnt) | One account lookup, open, dismissal, one retry and submission | 55 | 8 | 1 | 1 | 8 | 5 |
| [`choices`](choices.qnt) | One highlighted completion, a list change and focus restoration | 51 | 6 | 1 | 0 | 8 | 6 |
| [`dispatch`](dispatch.qnt) | A code start across a reload or worker recovery, an override or a stop | 66 | 7 | 1 | 0 | 9 | 9 |
| **Total** | **35 separate models** | **1,950** | — | **36** | **9** | **167** | **136** |

## Checker evidence

Quint 0.33.1 used Apalache 0.62.4 (build `7954daf`) and its bundled
TLC. The runner used Rust 1.99.1 and rust-script 0.36.0. All six
runner tests passed. With one TLC worker per search the full run
took 1 hour 2 minutes 20 seconds on this machine.

For the 45 successful searches the logs showed complete graphs
with no states left to explore. For all 303 expected violations the
runner recorded the chosen model, step and property. I checked the
numbered states and compared the trace endings with the focused
runs. All ten temporal controls ended in stuttering. The two
progress obligations for `replacement` account for TLC reporting
36 states in its temporal pass over 18 reachable states.

TLC can choose different histories for the same failure. The
`accounts` progress control in the focused run failed the first
lookup before the picker opened. In the full run the person opened
and dismissed the picker before that failure. Both history fields,
`early` and `leftEarly`, changed. The two traces agree on the
decisive state. The retry has failed, the menu shows “Loading
accounts…” and there is no outstanding lookup. Stuttering there
violates the progress requirement in both runs.

A separate bounded run used Apalache's symbolic checker and took
21 minutes 4 seconds. All 36 guarded invariant checks reached the
stated bound without a counterexample. The first broken invariant
check for each of the 35 models produced a trace within the same
bound. Both tools share the Quint models and translator. The
symbolic run checked only safety, so it gives no additional
liveness guarantee.

## Verification on the implementation

The checks below ran at `88999c9f` on Apple silicon with Bun 1.4.5.
Daemon tests used temporary data, loopback peers and scripted
providers. The Pi contract test used Pi 1.11.0 with a fake model.

| Check | Result |
| --- | --- |
| `just check` | Lint, type checking and workflow checks passed. Seven packaging tests were skipped. The tracer mapped 1,418 requirements. |
| `just test-ts` | 3,503 passed, 21 skipped, no failures. All five coverage floors passed. Daemon line coverage was 90.32%. |
| `just test-contract` | One Pi session passed, including a tool call. |
| `just test-e2e` | All 36 journeys passed in headless Chromium with 163 assertions. |
| macOS build | Nix built the app, the headless daemon and the Home Manager check offline. |

All 34 browser journeys passed at `23d0f25a`. The two additional
cases in `88999c9f` deliver confirmations in reverse order on
desktop and in submission order on a short phone. I repeated
the entire suite with `OMFP_WEB_BUNDLE` pointing to the web files
from the offline Nix package at `88999c9f`. The same 36 journeys
and 163 assertions passed.

The 21 skips include Linux process checks and tests needing installed
agent profiles or a Chromium executable on `PATH`. I ran one skipped
case separately, the AGT-419 test of an attached browser. A symlink
to the Mac’s Chrome executable failed when a helper could not load
its framework. A temporary launcher invoked the real bundle path
in headless mode with the sandbox intact. The test passed. Disposing
the plugin closed its tab and left the browser running. The other
two Chromium cases use Linux’s `/proc` to check process cleanup.
The Electron window and tray suites were outside this run.

Earlier runs on a busy machine hit fixed
deadlines in two agent instruction tests, a jq test and a Live voice test.
All four passed in isolation and in both full reruns. The final suite
took 13 minutes 19 seconds with the original deadlines.

For lines added or replaced since `e9346526`, Bun recorded hits on
all 376 lines it listed under `packages/app/src` and 410 of the 430
it listed under `packages/daemon/src`. Of the 20 lines without hits,
17 were in the workspace worker. Three concerned installing jobs
on a running workspace and handling a job with no action. The daemon
report omitted files including both host entry points and
`workspace/init-files.ts`. The tests that start real workers check
actual calls, fetches and results. The main process line counts
cannot establish whether a worker path ran or an ordering was tested.

### Mutation checks

These are the two changed runtime modules in the repository's mutation
gate. A killed mutant means the selected tests detected a deliberate
source change. The gate counts timeouts separately but includes them
in its score. A timeout alone does not establish a correct rejection.

| Module | Killed | Timed out | Survived | Gate score | Floor |
| --- | ---: | ---: | ---: | ---: | ---: |
| `supervisor.ts` | 65 | 1 | 3 | 95.65% | 60% |
| `features/jobs/declared.ts` | 170 | 9 | 128 | 58.30% | 55% |

Both gates ran on `23d0f25a`. The first supervisor gate
stopped during its unmodified run on a busy machine. Its runner
suppresses test output, so the precise failure is unknown. All 32
tests passed directly, then passed three times in a disposable copy
with the same early exit on failure. The complete gate passed on
retry. Its score and three surviving changes match the earlier run
on `cf68426e`, which had the same supervisor code and selected tests.

The jobs gate detected 170 of 307 mutations directly. Counting
the nine timeouts as survivors leaves 55.37% detected. The gate
targets `jobs/declared.test.ts`. Dispatch also depends on the
workspace host and the protocol tests below.

I replayed five changes in a disposable copy. Inverting either
readiness check passed the gate's supervisor test selection, but both
changes failed the idle restart and crash restart cases in
`prewarm.test.ts`. Changing where the model ID starts or reversing
either check for an omitted thinking level failed the settings test
in `jobs/protocol.test.ts`. The unmodified code passed these tests.
Surviving mutations can expose gaps in the selected tests. They do
not measure a probability of correctness.

I also tried seven changes to job dispatch. Looking up a job by name
alone let an unpublished replacement run. Reusing the registration
of an identical function, keeping an old worker's registration and
publishing during startup each blocked a valid run. Dropping the
generation check ran edited code. Ignoring Stop launched a cancelled
run. Ignoring the enable override blocked an explicitly enabled job.
Eleven selected tests passed on the unmodified copy and again after
restoration. Each single change failed at least one of those tests.

### Do the UI tests catch the failures?

I changed one rule at a time in a separate copy of `23d0f25a`.
Each change failed its targeted React test. All ten selected tests
passed before the edits and again after restoring the files.

| Rule changed | What the test observed |
| --- | --- |
| Skip the current draft check in the submit handler | Two prompt calls for a single draft |
| Clear the count as soon as one of two calls answers | “2 messages sent” while the first answer was still missing |
| Allow another workspace to take a submitted draft | The original workspace received no request after the image loaded |
| Retain the focus request through navigation | Returning to the chat took focus away from the person's current activity |
| Prepend every restored message | “two” came before “one” |
| Forget the earlier uncertain outcome on a later refusal | The warning disappeared while the uncertain message was still in the draft |
| Start another lookup when the account menu opens | Two requests went out for the same list |
| Track the highlighted view by row number | A new row took the highlight from the chosen view |
| Trust an argument cached before Tab | The editor inserted an argument that the command had withdrawn |
| Skip the registration check after restoring focus | A command ran after its owner had been replaced |
| Skip the argument check after restoring focus | A command ran with a choice its owner had just removed |

I also built the web app with the premature confirmation change
and ran both delayed browser cases. Each found both messages
pending, delivered one real success and failed while waiting for
the remaining “Sending…” indicator. Both passed twice against the
unchanged packaged web files.

## Reproduce the checks

Use the test revision above to include the two delayed receipt
journeys. The Git tree for `docs/concurrency` is
`e19a3bd2799581dab55e531e90f2afe4491c0601`. The `flake.lock` and
`ui/bun.lock` blobs are `3eab457857c1da1aa7ad6b386462d890e9c97d66`
and `3aa29d365176f46d4f00c53d110dfbbcdd2612a9`. The `ui` tree for
`23d0f25a` is `56a73938eb9e2832b3a419ad3e1f0e05ecc877f0`. The two
additional journeys are in the test revision’s `ui` tree
`1b0ae1cdb22cb8f548e20208546574da782f8511`. The 35 models, runbook
and Rust runner all matched the Git tree.

From the repository root, run the following commands. The first
prints the directory under `target` containing the input snapshot,
per-check logs and a final `summary.txt` on success.

```text
nix develop .#models -c just check-models
nix develop -c just check
nix develop -c just test-ts
nix develop -c just test-contract
nix develop -c just test-e2e
nix develop -c just package
```

For the bounded symbolic checks, enter `nix develop .#models` and
run the following example in `docs/concurrency`. The second command
should produce a counterexample and exit with status 1.

```text
quint verify first.qnt --backend apalache --step guarded --invariants safe --max-steps 7
quint verify first.qnt --backend apalache --step published --invariants kept --max-steps 7
```

Repeat for each model with its depth above as the transition bound.
Use the guarded safety rows and the first broken invariant row for
that model in the [runbook](README.md). Include `slots` with
`--step guarded --invariants idleBySends` as well. The model runner
selects a fresh local port for each TLC invocation. The symbolic run
also used a fresh `--server-endpoint` per check.

For the two mutation gate runs use the regular dev shell, in `ui`.
The job and supervisor shards each select one of the files above.

```text
bun packages/devtools/src/mutate-gate.ts --jobs 1 --shard 1/16
bun packages/devtools/src/mutate-gate.ts --jobs 1 --shard 5/16
```
