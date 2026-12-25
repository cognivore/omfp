// DMN-1717, DMN-1785, DMN-1810. One crash with room for a restart.
// The exit hook can stop the host and/or call it, in either order.
// Each operation can instead arrive before the first launch microtask.
module restart {
  type Rule = Unreserved | IgnoreStop | StaleNotice | LoseWake | Guarded
  type Phase = Crash | Hook | Scheduled | Finished
  type Start = None | Auto | Requested
  type Reply = Absent | JoiningAuto | JoiningRequest | Answered | Cancelled | Lost
  type Notice = Failed | Starting | Stopped | Running
  type State = { phase: Phase, task: Start, request: Reply, visible: Notice,
    stopped: bool, afterStop: bool, charged: bool, launched: Start }
  var s: State
  action init = s' = { phase: Crash, task: None, request: Absent, visible: Failed,
    stopped: false, afterStop: false, charged: false, launched: None }
  val waiting = s.request == JoiningAuto or s.request == JoiningRequest
  val accepting = s.phase == Hook or s.phase == Scheduled
  action stop = all {
    accepting, not(s.stopped),
    s' = { ...s, stopped: true, task: None, visible: Stopped,
      request: if (waiting) Cancelled else s.request },
  }
  action call = all {
    accepting, s.request == Absent,
    s' = { ...s, afterStop: s.stopped, visible: if (s.stopped) Starting else s.visible,
      task: if (s.task == None) Requested else s.task,
      request: if (s.task == Auto) JoiningAuto else JoiningRequest },
  }
  action launch = all {
    s.phase == Scheduled, s.task != None,
    val mismatch = (s.request == JoiningAuto and s.task != Auto)
      or (s.request == JoiningRequest and s.task != Requested)
    s' = { ...s, phase: Finished, visible: Running, launched: s.task,
      charged: s.task == Auto, task: None,
      request: if (mismatch) Lost else if (waiting) Answered else s.request },
  }
  action runWith(rule: Rule): bool = any {
    all { s.phase == Crash, s' = { ...s, phase: Hook,
      task: if (rule == Unreserved) None else Auto } },
    stop, call,
    all { s.phase == Hook,
      val late = (rule == Unreserved and not(s.stopped)) or rule == IgnoreStop
      val publish = rule == StaleNotice or not(s.stopped)
      s' = { ...s, phase: Scheduled,
        task: if (late) Auto else if (rule == LoseWake and waiting) None else s.task,
        visible: if (publish) Starting else s.visible } },
    launch,
    s' = s,
  }
  action unreserved = runWith(Unreserved)
  action ignoreStop = runWith(IgnoreStop)
  action staleNotice = runWith(StaleNotice)
  action loseWake = runWith(LoseWake)
  action guarded = runWith(Guarded)
  val safe = s.request != Lost and (s.stopped implies not(s.charged))
    and (s.stopped and not(s.afterStop) implies (s.launched == None and s.visible == Stopped))
    and (s.request == Answered implies s.launched == (if (s.afterStop) Requested else Auto))
  val noJoin = not(s.request == Answered and s.charged)
  val noCancel = s.request != Cancelled
  val noFresh = not(s.afterStop and s.request == Answered)
  // Finite interference. Fair scheduling excludes waiting forever while
  // work remains enabled. It cannot wake a task that was never scheduled.
  temporal resolution = waiting leadsTo (s.request == Answered or s.request == Cancelled)
  temporal progress = guarded.weakFair(s) implies resolution
  temporal missingWake = loseWake.weakFair(s) implies resolution
}
