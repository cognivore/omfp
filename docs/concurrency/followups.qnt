// AGT-345, DMN-1750, DMN-1813. Three accepted prompt IDs. Native
// workers run queued messages as separate turns, in either order
// after promotion. A worker can stop before the next receipt.
module followups {
  type Policy = EndAll | KeepNext | HoldAll | IgnoreGap | Guarded
  type Phase = Running | Between | Idle | Stopped
  type State = { phase: Phase, active: int, queue: Set[int], completed: Set[int], tracked: Set[int],
    waiting: Set[int], done: Set[int], interrupted: Set[int], idleReply: bool }
  var s: State
  pure val ids = Set(0, 1, 2)
  action init = {
    // thread.follow_up returns no ID to its caller. The thread as a
    // whole still has work to do between turns.
    nondet track = Set(ids, Set(0)).oneOf()
    s' = { phase: Running, active: 0, queue: Set(1, 2), tracked: track,
      completed: Set(), waiting: track, done: Set(), interrupted: Set(), idleReply: false }
  }
  action settle(policy: Policy, chosen: int): bool = all {
    s.phase == Running,
    val more = s.queue != Set()
    // The kernel sees a continuation before the previous settlement.
    val keep = if (policy == EndAll) Set()
      else if (policy == HoldAll) s.waiting
      else if (policy == KeepNext and more) Set(chosen)
      else s.queue
    val left = s.waiting.intersect(keep)
    s' = { ...s, phase: if (more) Between else Idle,
      completed: s.completed.union(Set(s.active)),
      active: chosen, queue: s.queue.exclude(Set(chosen)),
      waiting: left, done: s.done.union(s.waiting.exclude(left)),
      idleReply: s.idleReply or (left == Set() and (not(more) or policy == IgnoreGap)) },
  }
  action runWith(policy: Policy): bool = any {
    all { s.queue != Set(), nondet chosen = s.queue.oneOf()
      settle(policy, chosen) },
    all { s.queue == Set(), settle(policy, 0) },
    all { s.phase == Between, s' = { ...s, phase: Running } },
    all { s.phase == Running or s.phase == Between,
      s' = { ...s, phase: Stopped, interrupted: s.waiting, waiting: Set() } },
    s' = s,
  }
  action endAll = runWith(EndAll)
  action keepNext = runWith(KeepNext)
  action holdAll = runWith(HoldAll)
  action ignoreGap = runWith(IgnoreGap)
  action guarded = runWith(Guarded)
  val safe = s.done.subseteq(s.completed)
    and (s.idleReply implies s.completed == ids)
    and (s.phase == Stopped implies s.interrupted == s.tracked.exclude(s.completed))
  val noPromotion = not(s.phase == Between and s.active == 2 and s.done == Set(0))
  val noGapStop = not(s.phase == Stopped and s.interrupted == Set(1, 2))
  val noLast = s.done != ids
  temporal ends = eventually(s.waiting == Set())
  temporal progress = guarded.weakFair(s) implies ends
  temporal stranded = holdAll.weakFair(s) implies ends
}
