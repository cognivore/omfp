// DMN-211, DMN-992, DMN-993, DMN-1069, DMN-1811, DMN-1817. A window knows
// the thread ID while a creator or a job is still preparing its send.
module first {
  type Owner = Creator | NewJob | ReusedJob
  type Stage = Starting | Settings | Thinking | Sending | Admitted | Removed | Refused
  type Policy = Published | HostReady | NewOnly | CountLate | Revive | WakeOnSettings | WakeOnLevel | Guarded
  type State = { owner: Owner, stage: Stage, clientAccepted: bool, stopped: bool,
    moved: bool, capturedOtherTurn: bool, launches: int }
  var s: State
  action init = {
    nondet who = Set(Creator, NewJob, ReusedJob).oneOf()
    s' = { owner: who, stage: Starting, clientAccepted: false, stopped: false,
      moved: false, capturedOtherTurn: false, launches: 0 }
  }
  val preparing = Set(Starting, Settings, Thinking, Sending).contains(s.stage)
  // The job deletes only a thread it created. Ordinary creation keeps
  // the thread on prompt refusal after a successful start.
  val rollback = s.owner == NewJob or (s.owner == Creator and s.stage == Starting)
  action runWith(policy: Policy): bool = any {
    all { s.stage == Starting, not(s.stopped),
      s' = { ...s, launches: 1, stage: if (s.owner == NewJob) Settings else Sending } },
    // Model and thinking settings each start a worker on demand. A stop
    // may intervene before either method, even if the first one succeeded.
    all { s.stage == Settings, not(s.stopped) or policy == WakeOnSettings,
      s' = { ...s, stage: Thinking, launches: if (s.stopped) s.launches + 1 else s.launches } },
    all { s.stage == Thinking, not(s.stopped) or policy == WakeOnLevel,
      s' = { ...s, stage: Sending, launches: if (s.stopped) s.launches + 1 else s.launches } },
    all { s.stage == Sending, not(s.stopped) or policy == Revive, s' = { ...s, stage: Admitted } },
    all { preparing, s' = { ...s, stage: if (rollback) Removed else Refused } },
    all { preparing, not(s.stopped), s' = { ...s, stopped: true } },
    all { s.stage != Removed, not(s.moved), not(preparing) or policy == CountLate,
      s' = { ...s, moved: true } },
    all {
      not(s.clientAccepted), s.stage != Removed,
      not(preparing) or policy == Published or (policy == HostReady and s.stage != Starting)
        or (policy == NewOnly and s.owner == ReusedJob),
      // The window's turn fails. An active job listener sees that
      // settlement before the job's own successful turn.
      s' = { ...s, clientAccepted: true, capturedOtherTurn: preparing and s.owner != Creator }
    },
    s' = s,
  }
  action published = runWith(Published)
  action hostReady = runWith(HostReady)
  action newOnly = runWith(NewOnly)
  action countLate = runWith(CountLate)
  action revive = runWith(Revive)
  action wakeOnSettings = runWith(WakeOnSettings)
  action wakeOnLevel = runWith(WakeOnLevel)
  action guarded = runWith(Guarded)
  val kept = s.clientAccepted implies s.stage != Removed
  val ownResult = s.stage == Admitted implies not(s.capturedOtherTurn)
  val safe = kept and ownResult and s.launches <= 1
    and (preparing implies (not(s.clientAccepted) and not(s.moved)))
    and (s.stopped implies s.stage != Admitted)
  val neverAccepted = not(s.clientAccepted and s.stage == Admitted and s.moved)
  val neverRemoved = not(s.owner == Creator and s.stopped and s.stage == Removed)
  val noStoppedSettings = not(s.stopped and s.stage == Settings)
  val noStoppedLevel = not(s.stopped and s.stage == Thinking)
  val noConfigured = not(s.owner == NewJob and s.stage == Admitted)
  val noReuse = not(s.owner == ReusedJob and s.stage == Admitted and s.clientAccepted)
  val noRetry = not(s.owner == ReusedJob and s.stage == Refused and s.clientAccepted)
}
