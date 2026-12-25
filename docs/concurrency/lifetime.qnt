// DMN-070, DMN-1069, DMN-1785, DMN-1909, PRT-085. One cold prompt, one
// external Stop and a move between two workspaces. A stopped worker
// may still be writing the session both workspaces would use.
module lifetime {
  type Rule = CountLate | IgnoreStop | DropDrain | Guarded
  type Call = Absent | Preparing | Starting | Cancelled | Sent
  type State = { running: bool, draining: bool, moved: bool, stopped: bool,
    call: Call, fromNew: bool, movedBusy: bool, crossedStop: bool }
  var s: State
  action init = {
    nondet warm = Set(false, true).oneOf()
    s' = { running: warm, draining: false, moved: false, stopped: false,
      call: Absent, fromNew: false, movedBusy: false, crossedStop: false }
  }
  val inFlight = s.call == Preparing or s.call == Starting
  action runWith(rule: Rule): bool = any {
    all { s.call == Absent, not(s.running),
      s' = { ...s, call: Preparing, fromNew: s.moved } },
    all { s.call == Preparing, s' = { ...s, call: Starting } },
    all { s.call == Starting,
      not(s.draining) or (rule == DropDrain and s.moved),
      s' = { ...s, running: true, call: Sent } },
    all { not(s.stopped),
      val stale = rule == IgnoreStop and s.call == Preparing
      s' = { ...s, stopped: true, draining: s.running or s.draining,
        running: false, crossedStop: stale,
        call: if (inFlight and not(stale)) Cancelled else s.call } },
    all { not(s.moved), not(inFlight) or (rule == CountLate and s.call == Preparing),
      s' = { ...s, moved: true, movedBusy: inFlight, running: false,
        draining: s.running or s.draining } },
    all { s.draining, s' = { ...s, draining: false } },
    s' = s,
  }
  action countLate = runWith(CountLate)
  action ignoreStop = runWith(IgnoreStop)
  action dropDrain = runWith(DropDrain)
  action guarded = runWith(Guarded)
  val safe = not(s.running and s.draining) and not(s.movedBusy)
    and (s.call == Sent implies not(s.crossedStop))
    and (s.running and s.call == Sent implies s.fromNew == s.moved)
  val noCancel = s.call != Cancelled
  val noWait = not(s.moved and s.call == Starting and s.draining)
  val noRestart = not(s.stopped and s.running and s.fromNew)
}
