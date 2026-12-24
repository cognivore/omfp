// DMN-1800, DMN-1801, DMN-1806. One draft beside 256 existing receipts.
// An update consumes the draft. Removing the oldest receipt can still fail.
module prune {
  type Decision = Accept | Dismiss
  type Row = Draft | Received | Closed
  type Phase = Ready | Pruning | Committed | Answered | Failed | Reopened
  type State = { choice: Decision, phase: Phase, row: Row, thread: bool, retried: bool }
  var s: State
  action init = {
    nondet choice = Set(Accept, Dismiss).oneOf()
    s' = { choice: choice, phase: Ready, row: Draft, thread: false, retried: false }
  }
  pure def decided(d: Decision): Row = if (d == Accept) Received else Closed
  action decide(atomic: bool): bool = any {
    all {
      s.phase == Ready,
      s' = { ...s, phase: Pruning, thread: s.choice == Accept,
        row: if (atomic) Draft else decided(s.choice) }
    },
    all {
      s.phase == Pruning,
      s' = { ...s, phase: Committed, row: decided(s.choice) }
    },
    // The caller removes the new thread on a storage error before sending.
    all {
      s.phase == Pruning, not(s.retried),
      s' = { ...s, phase: Failed, thread: false }
    },
    all {
      s.phase == Failed, s.row == Draft,
      s' = { ...s, phase: Ready, retried: true }
    },
    all { s.phase == Committed, s' = { ...s, phase: Answered } },
    // A crash leaves the last committed row. No cleanup or second prompt.
    all {
      Set(Pruning, Committed, Failed).contains(s.phase),
      s' = { ...s, phase: Reopened }
    },
    s' = s,
  }
  action split = decide(false)
  action guarded = decide(true)
  val linked = s.row == Received implies s.thread
  val retryable = s.phase == Failed implies s.row == Draft
  val safe = linked and retryable and (s.phase == Answered implies s.row == decided(s.choice))
  val noRetry = not(s.retried and s.phase == Answered and s.row == Received)
  val noLostReply = not(s.phase == Reopened and s.row == Received)
  val noDismissal = not(s.phase == Answered and s.row == Closed)
}
