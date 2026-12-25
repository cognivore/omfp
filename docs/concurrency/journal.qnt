// DMN-1734. A single native session, a competing claimant and one
// crash. Provider dispatch, user history and terminal receipt are distinct.
module journal {
  type Policy = MarkAfter | ResetOnBoot | Persist
  type Stage = Idle | Reserved | Sent | Visible | Finished | Refused | Gone
  type State = { stage: Stage, pending: bool, sent: bool, visible: bool,
    known: bool, terminal: bool, second: bool }
  var s: State
  action init = s' = { stage: Idle, pending: false, sent: false, visible: false,
    known: false, terminal: false, second: false }
  action runWith(policy: Policy): bool = any {
    all { s.stage == Idle,
      s' = { ...s, stage: Reserved, pending: policy != MarkAfter } },
    all { s.stage == Reserved, s' = { ...s, stage: Sent, sent: true } },
    // A definite refusal before dispatch permits a different request.
    all { s.stage == Reserved,
      s' = { ...s, stage: Refused, pending: false, known: true } },
    all { s.stage == Sent,
      s' = { ...s, stage: Visible, pending: true, visible: true } },
    all { s.stage == Visible,
      s' = { ...s, stage: Finished, pending: false, terminal: true, known: true } },
    all { s.stage != Idle, s.stage != Gone,
      s' = { ...s, stage: Gone, pending: s.pending and policy != ResetOnBoot } },
    all { s.stage != Idle, not(s.pending), s' = { ...s, second: true } },
    s' = s,
  }
  action markAfter = runWith(MarkAfter)
  action resetOnBoot = runWith(ResetOnBoot)
  action guarded = runWith(Persist)
  val exclusive = s.second implies s.known
  val noResend = (s.sent and not(s.terminal)) implies not(s.second)
  val safe = exclusive and noResend and (s.terminal implies s.visible)
  val noNext = not(s.stage == Gone and s.terminal and s.second)
  val noUnknown = not(s.stage == Gone and s.visible and s.pending)
  val noRetry = not(s.second and not(s.sent))
}
