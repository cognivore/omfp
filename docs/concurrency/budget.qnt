// DMN-1717, DMN-1910, DMN-1919. One restart per window. A setup
// refusal needs a requested retry. A crash that exhausted the previous
// budget allows a fresh start once the window has room again.
module budget {
  type Rule = Early | FreeRetry | ChargeFresh | ChargeJoin | Bypass | Guarded
  type Cause = Refused | Exhausted
  type Phase = Failed | Pending | Stopped | Fresh | Running | Crashed
  type State = { cause: Cause, phase: Phase, expired: bool, denied: bool, joined: bool,
    cancelled: bool, spent: int, restart: bool }
  var s: State
  action init = {
    nondet cause = Set(Refused, Exhausted).oneOf()
    s' = { cause: cause, phase: Failed, expired: false, denied: false, joined: false,
      cancelled: false, spent: if (cause == Refused) 0 else 1, restart: false }
  }
  action runWith(rule: Rule): bool = any {
    all { s.phase == Failed, s.spent == 1,
      s' = { ...s, expired: true, spent: 0 } },
    all { s.phase == Failed,
      val allowed = s.spent == 0 or rule == Bypass
      s' = if (allowed)
        { ...s, phase: Pending, spent: if (rule == Early and s.cause == Refused) 1 else s.spent }
        else { ...s, denied: true } },
    all { s.phase == Pending, not(s.joined),
      s' = { ...s, joined: true, spent: if (rule == ChargeJoin) s.spent + 1 else s.spent } },
    all { s.phase == Pending,
      s' = { ...s, phase: Stopped, cancelled: true } },
    all { s.phase == Stopped, s' = { ...s, phase: Fresh } },
    all { s.phase == Pending or s.phase == Fresh,
      val charge = (s.cause == Refused and s.phase == Pending and rule != Early and rule != FreeRetry)
        or rule == ChargeFresh
      s' = { ...s, phase: Running, spent: if (charge) s.spent + 1 else s.spent } },
    all { s.phase == Running, s' = { ...s, phase: Crashed, restart: s.spent == 0 } },
    s' = s,
  }
  action early = runWith(Early)
  action freeRetry = runWith(FreeRetry)
  action chargeFresh = runWith(ChargeFresh)
  action chargeJoin = runWith(ChargeJoin)
  action bypass = runWith(Bypass)
  action guarded = runWith(Guarded)
  val retryLaunched = s.cause == Refused and not(s.cancelled) and (s.phase == Running or s.phase == Crashed)
  val safe = all {
    (s.cause == Exhausted and not(s.expired)) implies s.phase == Failed,
    s.spent <= 1,
    s.phase == Stopped implies s.spent == 0,
    s.phase == Crashed implies s.restart == not(retryLaunched),
  }
  val noCancelled = not(s.cause == Refused and s.joined and s.cancelled and s.restart)
  val noPaidRetry = not(retryLaunched and s.joined and s.phase == Crashed and not(s.restart))
  val noWindow = not(s.denied and s.expired and s.restart and not(s.cancelled))
}
