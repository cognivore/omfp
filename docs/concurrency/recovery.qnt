// UI-064, UI-1080, UI-1727, UI-1774. Three submitted messages, a
// newer draft and one possible intervention between failed replies.
module recovery {
  type Rule = Prepend | ArrivalOrder | DropNew | Reappear | LoseHistory | Guarded
  type User = Original | Edited | Cleared | Resubmitted
  type State = { waiting: Set[int], failed: Set[int], user: User, retired: Set[int],
    staged: List[int], base: List[int], shown: List[int] }
  var s: State
  action init = s' = { waiting: Set(1, 2, 3), failed: Set(), user: Original, retired: Set(),
    staged: [], base: [4], shown: [4] }

  // The actual user may replace or resend the entire visible draft.
  // The new submit's own reply lies outside these three original calls.
  action intervene = all {
    s.user == Original, s.staged.length() > 0, s.waiting.size() > 0,
    nondet choice = Set(Edited, Cleared, Resubmitted).oneOf()
    s' = { ...s, user: choice, retired: s.failed, shown: if (choice == Edited) [5] else [] },
  }
  action settle(rule: Rule): bool = {
    nondet id = s.waiting.oneOf()
    nondet refused = Set(true, false).oneOf()
    val waiting = s.waiting.exclude(Set(id))
    val intact = s.shown == s.staged.concat(s.base) or rule == Reappear
    val previous = if (intact and rule != LoseHistory) s.staged else []
    val base = if (rule == DropNew) [] else if (intact) s.base else s.shown
    val inserted = if (rule == Prepend) [id].concat(previous)
      else if (rule == ArrivalOrder) previous.append(id)
      else previous.select(n => n < id).append(id).concat(previous.select(n => n > id))
    if (refused)
      s' = { ...s, waiting: waiting, failed: s.failed.union(Set(id)), staged: inserted,
        base: base, shown: inserted.concat(base) }
    else s' = { ...s, waiting: waiting }
  }
  action runWith(rule: Rule): bool = any { intervene, settle(rule), s' = s }
  action prepend = runWith(Prepend)
  action appendLate = runWith(ArrivalOrder)
  action dropNew = runWith(DropNew)
  action reappear = runWith(Reappear)
  action loseHistory = runWith(LoseHistory)
  action guarded = runWith(Guarded)

  // A separate oracle uses the original submission order, the observed
  // outcomes and the user's latest choice. It never uses the staging list.
  val unhandled = s.failed.exclude(s.retired)
  val tailDraft = if (s.user == Original) [4] else if (s.user == Edited) [5] else []
  val safe = s.shown == [1, 2, 3].select(id => unhandled.contains(id)).concat(tailDraft)
  val noMiddle = not(s.staged == [1, 3] and s.waiting == Set(2))
  val noThree = not(s.shown == [1, 2, 3, 4])
  val noEdit = not(s.user == Edited and s.shown == [2, 5])
  val noClear = not(s.user == Cleared and s.shown == [2])
  val noResend = not(s.user == Resubmitted and s.shown == [2])
}
