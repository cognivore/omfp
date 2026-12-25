// DMN-1717. A stop cancelled a worker that was still preparing its init.
// The old preparation can return at any time, or never. Two new callers
// (named in arrival order) must share one successful replacement.
module replacement {
  type Rule = ForgetNew | SkipAccept | WaitForOld | Guarded
  type Reply = Absent | Waiting | Answered | Lost
  type Cleanup = Pending | Before | Between | Both | Running
  type State = { old: Cleanup, one: Reply, two: Reply, launches: int,
    tracked: bool, accepted: bool, ready: bool }
  var s: State
  action init = s' = { old: Pending, one: Absent, two: Absent, launches: 0,
    tracked: false, accepted: false, ready: false }
  action cleanup(rule: Rule): bool = all {
    s.old == Pending,
    val when = if (s.ready) Running else if (s.one == Absent) Before
      else if (s.two == Absent) Between else Both
    s' = { ...s, old: when, tracked: s.tracked and rule != ForgetNew },
  }
  action work(rule: Rule): bool = any {
    all { s.one == Absent,
      s' = { ...s, one: Waiting, launches: 1, tracked: true } },
    all { s.one != Absent, s.two == Absent,
      val another = not(s.ready or s.tracked)
      s' = { ...s, two: if (s.ready) Answered else Waiting,
        one: if (another) Lost else s.one, tracked: not(s.ready),
        launches: if (another) s.launches + 1 else s.launches } },
    all { s.launches > 0, not(s.ready), rule != WaitForOld or s.old != Pending,
      s' = { ...s, ready: true, accepted: rule != SkipAccept, tracked: false,
        one: if (s.one == Waiting) Answered else s.one,
        two: if (s.two == Waiting) Answered else s.two } },
  }
  action runWith(rule: Rule): bool = any { cleanup(rule), work(rule), s' = s }
  action forgetNew = runWith(ForgetNew)
  action skipAccept = runWith(SkipAccept)
  action waitForOld = runWith(WaitForOld)
  action guarded = runWith(Guarded)
  val both = s.one == Answered and s.two == Answered
  val safe = s.launches <= 1 and s.one != Lost and (s.ready implies s.accepted)
    and (s.one == Answered or s.two == Answered implies s.ready)
  val noEarly = not(s.old == Before and both)
  val noJoin = not(s.old == Between and s.two == Waiting)
  val noIndependent = not(s.old == Pending and both)
  // Fairness applies only to the replacement. No one owes the old init a reply.
  action fresh = work(Guarded)
  action blocked = work(WaitForOld)
  temporal replies = (s.one == Waiting leadsTo s.one == Answered)
    and (s.two == Waiting leadsTo s.two == Answered)
  temporal progress = fresh.weakFair(s) implies replies
  temporal dependent = blocked.weakFair(s) implies replies
}
