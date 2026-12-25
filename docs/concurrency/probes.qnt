// D-24, DMN-1717. A call has missed its deadline and is checking the
// worker. An optional heartbeat is already in flight on that same worker.
// There is room for one successful restart. The next call follows the error.
module probes {
  type Rule = IgnoreMiss | AlwaysFail | OldCall | OldBeat | Guarded
  type Worker = Original | Replacement | Exhausted
  type Beat = Absent | Pending | Heard
  type Reply = Unasked | Echo | Lost
  type State = { responsive: bool, worker: Worker, beat: Beat, returned: bool,
    callFirst: bool, next: Reply }
  var s: State
  action init = {
    nondet ok = Set(true, false).oneOf()
    nondet beat = Set(Absent, Pending).oneOf()
    s' = { responsive: ok, worker: Original, beat: beat, returned: false,
      callFirst: false, next: Unasked }
  }

  // A fresh start succeeds. A second exit would exhaust the budget.
  val failed = if (s.worker == Original) Replacement else Exhausted
  action runWith(rule: Rule): bool = any {
    all { not(s.returned),
      val missed = if (s.responsive) rule == AlwaysFail else rule != IgnoreMiss
      val retire = missed and (s.worker == Original or rule == OldCall)
      s' = { ...s, returned: true, callFirst: s.beat == Pending,
        worker: if (retire) failed else s.worker } },
    all { s.beat == Pending,
      val retire = not(s.responsive) and (s.worker == Original or rule == OldBeat)
      s' = { ...s, beat: Heard, worker: if (retire) failed else s.worker } },
    all { s.returned, s.next == Unasked,
      val answers = s.worker == Replacement or (s.worker == Original and s.responsive)
      s' = { ...s, next: if (answers) Echo else Lost } },
    s' = s,
  }
  action ignoreMiss = runWith(IgnoreMiss)
  action alwaysFail = runWith(AlwaysFail)
  action oldCall = runWith(OldCall)
  action oldBeat = runWith(OldBeat)
  action guarded = runWith(Guarded)
  val safe = s.worker != Exhausted and s.next != Lost
    and (s.responsive implies s.worker == Original)
  val noSlow = not(s.responsive and s.next == Echo)
  val noSolo = not(s.beat == Absent and s.worker == Replacement and s.next == Echo)
  val both = s.beat == Heard and s.worker == Replacement and s.next == Echo
  val noLateBeat = not(both and s.callFirst)
  val noLateCall = not(both and not(s.callFirst))
}
