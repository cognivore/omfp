// DMN-992, DMN-1723, DMN-1812. The prompt receipt and turn settlement
// are separate observations. A handled command produces only a receipt.
module settlement {
  type Rule = AlwaysWait | ListenLate | AssumeSuccess | Guarded
  type Work = Command | GoodTurn | BadTurn
  type Result = Pending | Succeeded | Failed
  type State = { work: Work, received: bool, settled: bool, early: bool,
    saved: Result, result: Result, willStop: bool, stopped: bool }
  var s: State
  action init = {
    nondet work = Set(Command, GoodTurn, BadTurn).oneOf()
    nondet stop = Set(true, false).oneOf()
    s' = { work: work, received: false, settled: false, early: false,
      saved: Pending, result: Pending, willStop: stop, stopped: false }
  }
  val outcome = if (s.work == BadTurn) Failed else Succeeded
  action runWith(rule: Rule): bool = any {
    all { s.work != Command, not(s.settled),
      // The listener must remember an early event through registration.
      s' = { ...s, settled: true, early: not(s.received),
        saved: if (s.received or rule == ListenLate) Pending else outcome,
        result: if (s.received and s.result == Pending) outcome else s.result } },
    all { not(s.received),
      val handled = s.work == Command and rule != AlwaysWait
      s' = { ...s, received: true,
        result: if (handled or rule == AssumeSuccess) Succeeded else s.saved } },
    // A later stop is unrelated to completed work. A listener still
    // waiting for an event would instead record it as a failure.
    all { s.willStop, not(s.stopped), s.received, s.work == Command or s.settled,
      s' = { ...s, stopped: true, result: if (s.result == Pending) Failed else s.result } },
    s' = s,
  }
  action alwaysWait = runWith(AlwaysWait)
  action listenLate = runWith(ListenLate)
  action assumeSuccess = runWith(AssumeSuccess)
  action guarded = runWith(Guarded)
  val safe = s.result != Pending implies
    (s.received and (s.work == Command or s.settled) and s.result == outcome)
  val noCommand = not(s.stopped and s.work == Command and s.result == Succeeded)
  val noEarly = not(s.early and s.result == Failed)
  val noWait = not(s.received and not(s.settled) and s.work == GoodTurn and s.result == Pending)
  // The host replies and a turn, if started, eventually settles.
  // A later stop is optional. No extra event is owed for a command.
  temporal ends = s.received leadsTo (s.result != Pending)
  temporal progress = guarded.weakFair(s) implies ends
  temporal missingTurn = alwaysWait.weakFair(s) implies ends
  temporal missedEvent = listenLate.weakFair(s) implies ends
}
