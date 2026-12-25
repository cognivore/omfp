// AGT-530, AGT-537, AGT-543. One waiting parent, two batches in stable
// order, one guide and one possible refusal before the parent sees a batch.
module reports {
  type Rule = Skip | Replay | SwallowGuide | Guarded
  type State = { left: bool, right: bool, seen: int, received: int, refused: bool,
    pending: bool, offered: int, guided: bool, requested: bool, delivered: bool,
    active: bool, done: bool }
  var s: State
  action init = s' = { left: false, right: false, seen: 0, received: 0, refused: false,
    pending: false, offered: 0, guided: false, requested: false, delivered: false,
    active: false, done: false }
  action runWith(rule: Rule): bool = any {
    all { not(s.left), s' = { ...s, left: true } },
    all { not(s.right), s' = { ...s, right: true } },
    all { not(s.done), not(s.requested), s' = { ...s, requested: true, pending: true } },
    all { s.left, s.right, not(s.active), not(s.done),
      s' = { ...s, active: true, guided: s.pending,
        offered: if (s.seen < 2) s.seen + 1 else 2 } },
    all { s.active, not(s.refused),
      s' = { ...s, active: false, refused: true,
        seen: if (rule == Skip) s.offered else s.seen } },
    all {
      s.active, s.received <= 2,
      val keep = s.pending and not(s.guided) and rule != SwallowGuide
      s' = { ...s, active: false, pending: keep, delivered: s.delivered or s.guided,
        received: s.received + s.offered - s.seen,
        seen: if (rule == Replay) s.seen else s.offered,
        done: s.offered == 2 and not(keep) }
    },
    s' = s,
  }
  action skip = runWith(Skip)
  action replay = runWith(Replay)
  action swallowGuide = runWith(SwallowGuide)
  action guarded = runWith(Guarded)
  val safe = s.seen == s.received and (s.requested implies (s.pending != s.delivered))
    and (s.done implies (s.received == 2 and not(s.pending)))
  val noRetry = not(s.done and s.refused and s.delivered)
  val noGuideOnly = not(s.active and s.guided and s.seen == 2)
}
