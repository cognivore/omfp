// AGT-345, DMN-1729, DMN-1772, DMN-1915. Two identical drafts
// behind a provider request, including the gap before acceptance.
module withdrawal {
  type Rule = IgnoreEdit | IgnoreAbort | IgnoreLoss | ByText | Guarded
  type Phase = Awaiting | Accepted | Draining | Lost
  type State = { phase: Phase, stop: bool, promoted: bool, refused: bool,
    queue: Set[int], removed: Set[int], sent: Set[int], stranded: Set[int],
    waiting: Set[int], done: Set[int], stopped: Set[int], failed: Set[int] }
  var s: State
  action init = {
    nondet drafts = Set(Set(1), Set(1, 2)).oneOf()
    s' = { phase: Awaiting, stop: false, promoted: false, refused: false,
      queue: drafts, removed: Set(), sent: Set(), stranded: Set(),
      waiting: drafts, done: Set(), stopped: Set(), failed: Set() }
  }
  val open = s.phase == Awaiting or s.phase == Accepted
  action runWith(rule: Rule): bool = any {
    all { s.phase == Awaiting, s' = { ...s, phase: Accepted } },
    all { open, s' = { ...s, stop: true } },
    all { open, not(s.stop), s.queue.contains(1), s' = { ...s, promoted: true } },
    all { open, not(s.stop), s.queue != Set(),
      val first = if (s.queue.contains(1)) Set(1) else Set(2)
      val close = if (rule == IgnoreEdit) Set() else if (rule == ByText) s.queue else first
      s' = { ...s, queue: s.queue.exclude(first), removed: s.removed.union(first),
        waiting: s.waiting.exclude(close), stopped: s.stopped.union(close) } },
    // Missing evidence leaves the drafts available for inspection.
    // Even when the provider never acknowledged, their waits must end.
    all { open,
      val close = if (rule == IgnoreLoss) Set() else s.queue
      val ended = if (s.phase == Accepted) s.waiting.exclude(close) else Set()
      s' = { ...s, phase: Lost, stranded: s.queue,
        failed: close, waiting: s.waiting.exclude(close).exclude(ended), done: ended } },
    // A definite refusal has no agent_settled. A stop still returns
    // every remaining draft. Otherwise they run, one at a time.
    all { open,
      val returned = if (s.stop) s.queue else Set()
      val left = s.queue.exclude(returned)
      val close = if (rule == IgnoreAbort) Set() else returned
      val done = if (s.phase == Accepted) s.waiting.exclude(close).exclude(left) else Set()
      s' = { ...s, phase: Draining, refused: s.phase == Awaiting,
        removed: s.removed.union(returned), queue: left, stopped: s.stopped.union(close),
        done: done, waiting: s.waiting.exclude(done).exclude(close) } },
    all { s.phase == Draining, s.queue != Set(),
      val chosen = if (s.queue.contains(1)) Set(1) else Set(2)
      val left = s.queue.exclude(chosen)
      s' = { ...s, sent: s.sent.union(chosen), queue: left,
        done: s.done.union(s.waiting.exclude(left)), waiting: s.waiting.intersect(left) } },
    s' = s,
  }
  action ignoreEdit = runWith(IgnoreEdit)
  action ignoreAbort = runWith(IgnoreAbort)
  action ignoreLoss = runWith(IgnoreLoss)
  action byText = runWith(ByText)
  action guarded = runWith(Guarded)
  val safe = s.done == s.sent and s.stopped == s.removed and s.failed == s.stranded
    and s.waiting == s.queue.exclude(s.stranded)
  val noTwin = not(s.promoted and s.removed == Set(1) and s.sent == Set(2))
  val noRefusedAbort = not(s.stop and s.refused and s.stopped == Set(1, 2))
  val noLoss = s.failed != Set(1, 2)
  val noRun = s.done != Set(1, 2)
  temporal ends = eventually(s.waiting == Set())
  temporal progress = guarded.weakFair(s) implies ends
  temporal missed = ignoreAbort.weakFair(s) implies ends
}
