// DMN-1753, DMN-1758. The same deadline seen by a slow receiver before,
// during and after its admission window. No backwards clock movement.
module clocks {
  type Rule = ForgetEarly | LocalStop | Guarded
  type Phase = Early | Admissible | PastLocalStop | Expired
  type Decision = Empty | Refusal | Withdrawal | Started
  type State = { time: Phase, receipt: Decision, copies: int, refused: bool,
    stopped: bool, late: bool }
  var s: State
  action init = s' = { time: Early, receipt: Empty, copies: 2,
    refused: false, stopped: false, late: false }
  action runWith(rule: Rule): bool = any {
    all { s.time == Early, s' = { ...s, time: Admissible } },
    all { s.time == Admissible, s' = { ...s, time: PastLocalStop } },
    all { s.time == PastLocalStop, s' = { ...s, time: Expired } },
    // A stop issued by the sender after the claim, received before
    // either packet. The old clock rule retains it for 31 local minutes.
    all { s.copies == 2, not(s.stopped), s.time == Early,
      s' = { ...s, receipt: Withdrawal, stopped: true } },
    all { s.copies > 0,
      val free = s.receipt == Empty or (rule == LocalStop and
        s.receipt == Withdrawal and s.time == PastLocalStop)
      val early = free and s.time == Early
      val start = free and not(early) and s.time != Expired
      s' = { ...s, copies: s.copies - 1, refused: s.refused or early,
        receipt: if (start) Started else if (early and rule != ForgetEarly) Refusal else s.receipt,
        late: s.late or (start and (s.refused or s.stopped)) } },
    s' = s,
  }
  action forgetEarly = runWith(ForgetEarly)
  action localStop = runWith(LocalStop)
  action guarded = runWith(Guarded)
  val safe = not(s.late)
  val noDispatch = s.receipt != Started
  val noDelay = not(s.time == PastLocalStop and s.stopped and s.copies == 0)
}
