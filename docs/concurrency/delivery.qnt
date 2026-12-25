// DMN-1740, DMN-1745, DMN-1748, PRT-645. One checked candidate,
// one destination. Other runs can take the last place when we close.
module delivery {
  type Rule = Unbounded | Resend | Overwrite | IgnoreStop | Guarded
  type Phase = Checking | Sending | Unconfirmed | Confirmed | Failed
  type Tip = Base | Mine | Other
  type State = { phase: Phase, tip: Tip, stopped: bool, pending: bool,
    sends: int, occupied: bool, late: bool, overwritten: bool, inspected: bool }
  var s: State
  action init = s' = { phase: Checking, tip: Base, stopped: false, pending: false,
    sends: 0, occupied: false, late: false, overwritten: false, inspected: false }

  // Sending also covers reading back an interrupted update. Unconfirmed
  // stays open unless Stop has released the position (swarmStatus).
  val active = s.phase == Checking or s.phase == Sending or
    (s.phase == Unconfirmed and not(s.stopped))
  action runWith(rule: Rule): bool = any {
    all { not(s.stopped), s' = { ...s, stopped: true } },
    all { s.phase == Checking, s.tip == Base, not(s.stopped) or rule == IgnoreStop,
      s' = { ...s, phase: Sending, sends: 1, pending: true, late: s.stopped } },
    all { s.phase == Checking, s' = { ...s, phase: Failed } },
    all { s.tip == Base, s' = { ...s, tip: Other } },
    // The target may finish after the sender has gone away.
    all { s.pending,
      s' = { ...s, pending: false,
        tip: if (s.tip == Base or rule == Overwrite) Mine else s.tip,
        overwritten: s.overwritten or (rule == Overwrite and s.tip == Other) } },
    all { s.pending, s' = { ...s, pending: false } },
    // A replacement owner reads the target even when the previous
    // owner's push has not settled. A failed read is inconclusive.
    all { s.phase == Sending, s' = { ...s, phase: Unconfirmed } },
    all { s.phase == Sending, s.tip == Mine, s' = { ...s, phase: Confirmed } },
    all { not(active), s' = { ...s, occupied: not(s.occupied) } },
    all { s.phase == Unconfirmed, not(s.occupied) or rule == Unbounded,
      s' = { ...s, phase: Sending, inspected: true,
        pending: s.pending or rule == Resend,
        sends: if (rule == Resend and s.sends == 1) 2 else s.sends } },
    s' = s,
  }
  action unbounded = runWith(Unbounded)
  action resend = runWith(Resend)
  action overwrite = runWith(Overwrite)
  action ignoreStop = runWith(IgnoreStop)
  action guarded = runWith(Guarded)
  val safe = not(active and s.occupied) and s.sends <= 1 and not(s.late) and
    not(s.overwritten) and (s.phase == Confirmed implies s.tip == Mine)
  val noLateEvidence = not(s.stopped and s.inspected and s.phase == Confirmed)
  val noPressure = not(s.stopped and s.phase == Unconfirmed and s.occupied)
}
