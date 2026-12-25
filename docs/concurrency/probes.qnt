// D-24, DMN-1717. A call is refused or has missed its deadline.
// An optional heartbeat is already in flight on that same worker.
// There is room for one successful restart. The next call follows the error.
module probes {
  type Rule = IgnoreMiss | AlwaysFail | OldCall | OldBeat | ProbeRefusal | ProbeRetired | Guarded
  type Fault = Stuck | Slow | Refused
  type Probe = None | Live | Retired
  type Worker = Original | Replacement | Exhausted
  type Beat = Absent | Pending | Heard
  type Reply = Unasked | Echo | Lost
  type State = { fault: Fault, probe: Probe, worker: Worker, beat: Beat, returned: bool,
    callFirst: bool, next: Reply }
  var s: State
  action init = {
    nondet fault = Set(Stuck, Slow, Refused).oneOf()
    nondet beat = Set(Absent, Pending).oneOf()
    s' = { fault: fault, probe: None, worker: Original, beat: beat, returned: false,
      callFirst: false, next: Unasked }
  }

  // A fresh start succeeds. A second exit would exhaust the budget.
  val failed = if (s.worker == Original) Replacement else Exhausted
  val responsive = s.fault != Stuck
  action runWith(rule: Rule): bool = any {
    // The original worker may already have gone by the time the
    // supervisor hears of the deadline.
    all { not(s.returned), s.probe == None,
      val check = (s.fault != Refused or rule == ProbeRefusal)
        and (s.worker == Original or rule == ProbeRetired)
      s' = if (check) { ...s, probe: if (s.worker == Original) Live else Retired }
        else { ...s, returned: true } },
    all { not(s.returned), s.probe != None,
      val missed = if (responsive) rule == AlwaysFail else rule != IgnoreMiss
      val retire = missed and (s.worker == Original or rule == OldCall)
      s' = { ...s, returned: true, callFirst: s.beat == Pending,
        worker: if (retire) failed else s.worker } },
    all { s.beat == Pending,
      val retire = not(responsive) and (s.worker == Original or rule == OldBeat)
      s' = { ...s, beat: Heard, worker: if (retire) failed else s.worker } },
    all { s.returned, s.next == Unasked,
      val answers = s.worker == Replacement or (s.worker == Original and responsive)
      s' = { ...s, next: if (answers) Echo else Lost } },
    s' = s,
  }
  action ignoreMiss = runWith(IgnoreMiss)
  action alwaysFail = runWith(AlwaysFail)
  action oldCall = runWith(OldCall)
  action oldBeat = runWith(OldBeat)
  action probeRefusal = runWith(ProbeRefusal)
  action probeRetired = runWith(ProbeRetired)
  action guarded = runWith(Guarded)
  val safe = s.worker != Exhausted and s.next != Lost
    and (responsive implies s.worker == Original)
    and (s.fault == Refused implies s.probe == None)
    and s.probe != Retired
  val noSlow = not(s.fault == Slow and s.probe == Live and s.next == Echo)
  val noRefusal = not(s.fault == Refused and s.next == Echo)
  val noRetired = not(s.fault == Stuck and s.probe == None and s.next == Echo)
  val noSolo = not(s.beat == Absent and s.worker == Replacement and s.next == Echo)
  val both = s.beat == Heard and s.probe == Live and s.worker == Replacement and s.next == Echo
  val noLateBeat = not(both and s.callFirst)
  val noLateCall = not(both and not(s.callFirst))
}
