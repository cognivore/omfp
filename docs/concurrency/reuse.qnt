// DMN-324, DMN-992. A reused Pi thread has entered preparation on the
// worker but its agent_start event has not necessarily reached the kernel.
module reuse {
  type Rule = Events | NeverReuse | Guarded
  type User = Preparing | Running | Settled
  type Job = Due | Busy | Admitted | Failed
  type State = { user: User, job: Job, wrong: bool }
  var s: State
  action init = s' = { user: Preparing, job: Due, wrong: false }
  action runWith(rule: Rule): bool = any {
    all { s.user == Preparing, s' = { ...s, user: Running } },
    all { s.user == Running, s' = { ...s, user: Settled } },
    all {
      s.job == Due,
      val occupied = s.user != Settled
      val skip = rule == NeverReuse or s.user == Running or
        (rule == Guarded and s.user == Preparing)
      // A late second send while Pi is busy produces a provider refusal.
      // Manual conflict and scheduled skip both avoid this attempt.
      s' = { ...s, job: if (skip) Busy else if (occupied) Failed else Admitted,
        wrong: skip != occupied }
    },
    s' = s,
  }
  action events = runWith(Events)
  action neverReuse = runWith(NeverReuse)
  action guarded = runWith(Guarded)
  val safe = not(s.wrong)
  val noDispatch = s.job != Admitted
  val noCollision = not(s.job == Busy and s.user == Preparing)
}
