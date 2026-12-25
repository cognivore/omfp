// UI-1737, UI-1767, UI-1776. A new draft needs an account. Enter
// has already been pressed on a nonempty message. The first lookup
// can race one click, dismissal and at most one retry after failure.
module accounts {
  type Rule = Ignore | Duplicate | Blank | Reopen | Choose | Replay | NoRetry | Hang | Guarded
  type Result = Waiting | Found | Empty | Failed
  type Intent = Before | Looking | Dismissed | Picked | Submitted
  type Menu = Hidden | Loading | Offers | Setup | Unavailable
  type State = { result: Result, intent: Intent, retried: bool, early: bool, leftEarly: bool,
    menu: Menu, coldReads: int, selected: bool, sent: bool }
  var s: State
  action init = {
    s' = { result: Waiting, intent: Before, retried: false, early: false, leftEarly: false,
      menu: Hidden, coldReads: 1, selected: false, sent: false }
  }

  action answer(rule: Rule): bool = all {
    s.result == Waiting,
    nondet outcome = Set(Found, Empty, Failed).oneOf()
    val shown = s.menu == Loading or (s.intent == Dismissed and rule == Reopen)
    val nextMenu = if (not(shown)) Hidden else if (outcome == Found) Offers
      else if (outcome == Empty) Setup else if (rule == Hang) Loading else Unavailable
    s' = { ...s, result: outcome, menu: nextMenu,
      selected: shown and outcome == Found and rule == Choose }
  }
  action runWith(rule: Rule): bool = any {
    answer(rule),
    // Only cold reads count. Once a list exists it can be displayed
    // through a background refresh, which is outside this model.
    all { s.intent == Before, s.result != Failed,
      val waiting = s.result == Waiting
      val view = if (waiting) (if (rule == Ignore) Hidden else if (rule == Blank) Setup else Loading)
        else if (s.result == Found) Offers else Setup
      s' = { ...s, intent: Looking, menu: view, early: waiting,
        coldReads: if (waiting and rule == Duplicate) 2 else 1 } },
    all { s.intent == Looking, s' = { ...s, intent: Dismissed, leftEarly: s.result == Waiting, menu: Hidden } },
    all { s.intent == Dismissed or s.intent == Before, s.result == Failed, not(s.retried),
      s' = { ...s, intent: Looking, retried: true, coldReads: if (rule == NoRetry) 1 else 2,
        result: Waiting, menu: Loading } },
    all { s.menu == Offers,
      s' = { ...s, intent: Picked, menu: Hidden, selected: true, sent: rule == Replay } },
    all { s.intent == Picked, s.selected, s' = { ...s, intent: Submitted, sent: true } },
    s' = s,
  }
  action ignore = runWith(Ignore)
  action duplicate = runWith(Duplicate)
  action blank = runWith(Blank)
  action reopen = runWith(Reopen)
  action choose = runWith(Choose)
  action replay = runWith(Replay)
  action noRetry = runWith(NoRetry)
  action hang = runWith(Hang)
  action guarded = runWith(Guarded)

  // Derive expectations from user actions and lookup outcomes.
  val safe = all {
    (s.menu != Hidden) == (s.intent == Looking),
    s.menu == Loading implies s.result == Waiting,
    s.menu == Setup implies s.result == Empty,
    s.menu == Unavailable implies s.result == Failed,
    s.menu == Offers implies s.result == Found,
    s.coldReads == (if (s.retried) 2 else 1),
    s.selected == (s.intent == Picked or s.intent == Submitted),
    s.selected implies s.result == Found,
    s.sent == (s.intent == Submitted),
  }
  val noEarly = not(s.early and not(s.retried) and s.intent == Submitted)
  val noDismissal = not(s.leftEarly and s.intent == Dismissed and s.result == Found)
  val noSetup = not(s.early and s.menu == Setup)
  val noRecovery = not(s.early and s.retried and s.intent == Submitted)
  val noLate = not(not(s.early) and not(s.retried) and s.intent == Submitted)
  action deliver = answer(Guarded)
  action dropped = answer(Hang)
  temporal resolves = eventually(always(s.menu != Loading))
  temporal progress = deliver.weakFair(s) implies resolves
  temporal stuck = dropped.weakFair(s) implies resolves
}
