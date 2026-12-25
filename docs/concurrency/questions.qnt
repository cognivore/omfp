// DMN-1736, DMN-1770, DMN-1794. One live question, two windows
// answering it, and an asynchronous check before the requested effect.
module questions {
  type Rule = Twice | SameBody | EarlyCheck | ForgetStop | Guarded
  type Stage = Waiting | Checking | Closed
  type State = { stage: Stage, version: int, current: bool, retired: bool,
    answers: int, ran: bool, stale: bool, interrupted: bool }
  var s: State
  action init = s' = { stage: Waiting, version: 7, current: true, retired: false,
    answers: 0, ran: false, stale: false, interrupted: false }
  // The text and name at 9 match 7. The activation is different.
  val valid = s.version == 7 and s.current and not(s.retired)
  action runWith(rule: Rule): bool = any {
    all { s.version < 9, s' = { ...s, version: s.version + 1 } },
    all { s.current, s' = { ...s, current: false } },
    all { not(s.retired), s' = { ...s, retired: true, interrupted: s.stage == Checking,
      stage: if (rule == ForgetStop and s.stage == Checking) Checking else Closed } },
    all {
      s.stage == Waiting or (s.stage == Checking and s.answers == 1 and rule == Twice),
      nondet yes = Set(true, false).oneOf()
      s' = { ...s, answers: s.answers + 1,
        stage: if (yes and (rule != EarlyCheck or valid)) Checking else Closed }
    },
    all {
      s.stage == Checking,
      val accept = rule == EarlyCheck or
        (s.current and (s.version == 7 or (rule == SameBody and s.version == 9)))
      s' = { ...s, stage: Closed, ran: accept, stale: accept and not(valid) }
    },
    s' = s,
  }
  action twice = runWith(Twice)
  action sameBody = runWith(SameBody)
  action earlyCheck = runWith(EarlyCheck)
  action forgetStop = runWith(ForgetStop)
  action guarded = runWith(Guarded)
  val safe = s.answers <= 1 and not(s.stale)
  val noSuccess = not(s.ran)
  val noRestoration = not(s.stage == Checking and s.version == 9 and s.current)
  val noRetirement = not(s.interrupted)
}
