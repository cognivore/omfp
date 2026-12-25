// AGT-382, AGT-383, DMN-1916. Two calls in registration order,
// a possible early cancellation, and a child stopped during setup.
// The parent stays busy. A later card update cannot claim a result.
module waits {
  type Policy = BeforeCancel | Defer | NeverWake | DropBoth | Replace | Rewrite | Guarded
  type Wait = Absent | Waiting | Cancelled | Rejected | FirstChild | Sibling | Exhausted
  type Row = Running | Aborted | Failed
  type State = { a: Wait, b: Wait, row: Row, cancelled: bool, early: bool,
    duplicate: bool, owed: bool, notified: bool, late: bool, other: bool, ended: bool }
  var s: State
  action init = {
    nondet both = Set(true, false).oneOf()
    s' = { a: Absent, b: Absent, row: Running, cancelled: false, early: false,
      duplicate: false, owed: false, notified: false, late: false, other: both, ended: false }
  }
  pure def deliver(t: State, policy: Policy): State = {
    val first = t.a == Waiting
    val second = if (t.b != Waiting) t.b else if (not(first)) FirstChild
      else if (policy == NeverWake or (t.other and policy != DropBoth)) Waiting else Exhausted
    { ...t, a: if (first) FirstChild else t.a, b: second }
  }
  action runWith(policy: Policy): bool = any {
    all { s.a == Absent,
      val ready = s.row != Running
      val lost = s.early and not(ready and policy == BeforeCancel)
      s' = { ...s, a: if (lost) Cancelled else if (ready) FirstChild else Waiting } },
    all { not(s.cancelled),
      s' = { ...s, cancelled: true, early: s.a == Absent,
        a: if (s.a == Waiting) Cancelled else s.a } },
    all { s.a != Absent, s.b == Absent,
      nondet same = (if (s.a == Waiting) Set(true, false) else Set(false)).oneOf()
      val conflict = same and policy != Replace
      val ready = s.row != Running and s.a != FirstChild
      val more = s.row == Running or s.other
      s' = { ...s, duplicate: same, b: if (conflict) Rejected else if (ready) FirstChild
          else if (more) Waiting else Exhausted } },
    // Saving the result and reserving the oldest waiting call must be one step.
    all { s.row == Running,
      val saved = { ...s, row: Aborted, owed: s.a == Waiting }
      s' = if (policy == Defer) saved else deliver(saved, policy) },
    all { s.row != Running, not(s.notified),
      val posted = { ...s, notified: true }
      s' = if (policy == Defer) deliver(posted, policy) else posted },
    // A previous startup attempt can still report failure after Stop.
    all { s.row != Running, not(s.late),
      s' = { ...s, late: true, row: if (policy == Rewrite) Failed else s.row } },
    all { s.notified, s.other, not(s.ended), s.b != Absent,
      s' = { ...s, ended: true, b: if (s.b == Waiting) Sibling else s.b } },
    s' = s,
  }
  action beforeCancel = runWith(BeforeCancel)
  action deferred = runWith(Defer)
  action neverWake = runWith(NeverWake)
  action dropBoth = runWith(DropBoth)
  action replaceActive = runWith(Replace)
  action rewrite = runWith(Rewrite)
  action guarded = runWith(Guarded)
  val single = not(s.a == FirstChild and s.b == FirstChild)
  val safe = single
    and (s.early implies s.a != FirstChild)
    and (s.duplicate implies s.b == Rejected)
    and (s.notified and s.owed implies s.a == FirstChild)
    and (s.b == Exhausted implies not(s.other))
    and s.row != Failed
  val noEarly = not(s.early and s.a == Cancelled and s.b == FirstChild)
  val noSibling = not(s.a == FirstChild and s.b == Sibling)
  val noLate = not(s.late and s.a == FirstChild and s.b == Exhausted)
  val noDuplicate = s.b != Rejected
  temporal answered = eventually(s.a != Absent and s.b != Absent and s.a != Waiting and s.b != Waiting)
  temporal progress = guarded.weakFair(s) implies answered
  temporal stranded = neverWake.weakFair(s) implies answered
}
