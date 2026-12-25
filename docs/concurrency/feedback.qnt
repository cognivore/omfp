// UI-064, UI-1080, UI-1727, UI-1968. Two different messages are
// already in flight in one thread. The user can visit a second thread
// and come back. Agent activity may already have started.
module feedback {
  type Rule = OneFlag | Forget | Global | LastWins | RetryLost | MissWarning | Stuck | Guarded
  type Reply = Waiting | Accepted | Refused | Lost
  type Place = Here | Away | Back
  type State = { one: Reply, two: Reply, place: Place, pending: int,
    failed: bool, confirmed: bool, expired: bool, restored: int,
    warnings: int, calls: int, visible: int }
  var s: State
  action init = s' = { one: Waiting, two: Waiting, place: Here, pending: 2,
    failed: false, confirmed: false, expired: false, restored: 0,
    warnings: 0, calls: 2, visible: 2 }

  pure def paint(view: State, rule: Rule): State = {
    val hidden = view.place == Away and rule != Global
    { ...view, visible: if (hidden) 0 else view.pending }
  }
  action reply(rule: Rule): bool = {
    nondet first = Set(true, false).oneOf()
    nondet result = Set(Accepted, Refused, Lost).oneOf()
    val waiting = if (first) s.one else s.two
    val left = if (rule == OneFlag) 0 else s.pending - 1
    val failed = result != Accepted or (rule != LastWins and s.failed)
    all {
      waiting == Waiting,
      s' = paint({ ...s,
        one: if (first) result else s.one, two: if (first) s.two else result,
        pending: left, failed: failed, confirmed: left == 0 and not(failed),
        warnings: s.warnings + (if (result == Lost and rule != MissWarning) 1 else 0),
        restored: s.restored + (if (result == Accepted) 0 else 1),
        calls: s.calls + (if (result == Lost and rule == RetryLost) 1 else 0)
      }, rule),
    }
  }
  action clockOrReply(rule: Rule): bool = any {
    reply(rule),
    all { s.confirmed, rule != Stuck, s' = { ...s, confirmed: false, expired: true } },
  }
  action runWith(rule: Rule): bool = any {
    clockOrReply(rule),
    all { s.place != Back,
      s' = paint({ ...s, place: if (s.place == Here) Away else Back,
        pending: if (rule == Forget) 0 else s.pending }, rule) },
    s' = s,
  }
  action oneFlag = runWith(OneFlag)
  action forget = runWith(Forget)
  action global = runWith(Global)
  action lastWins = runWith(LastWins)
  action retryLost = runWith(RetryLost)
  action missWarning = runWith(MissWarning)
  action stuck = runWith(Stuck)
  action guarded = runWith(Guarded)

  // The oracle counts observed outcomes, independently of the UI counter.
  def count(result: Reply): int = (if (s.one == result) 1 else 0) + (if (s.two == result) 1 else 0)
  val safe = all {
    s.visible == (if (s.place == Away) 0 else count(Waiting)),
    s.confirmed == (count(Accepted) == 2 and not(s.expired)),
    s.restored == count(Refused) + count(Lost), s.warnings == count(Lost),
    s.calls == 2,
  }
  val noEarlySecond = not(s.one == Waiting and s.two == Accepted and s.place == Back and s.visible == 1)
  val noMixed = not(count(Refused) == 1 and count(Accepted) == 1 and s.place == Here)
  val noLost = not(count(Lost) == 2 and s.place == Away)
  val noConfirmation = not(s.confirmed and s.place == Here)
  action tick = clockOrReply(Guarded)
  action blocked = clockOrReply(Stuck)
  temporal clears = eventually(always(s.pending == 0 and not(s.confirmed)))
  temporal progress = tick.weakFair(s) implies clears
  temporal stale = blocked.weakFair(s) implies clears
}
