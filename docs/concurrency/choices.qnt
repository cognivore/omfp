// UI-095, UI-431, UI-1110, UI-1977. A person highlights a command
// and its argument, then uses Tab or Enter. A live list update can
// precede repaint. Restoring focus before running can call widget code.
module choices {
  type Rule = Position | Spelling | Fallback | OldRender | ClearText
            | Retarget | OldArgument | NoNotice | Guarded
  type Catalog = Initial | Moved | Removed | Rebound
  type Item = Original | Other | Alias | None
  type Stage = Editing | Reselect | Completing | Focusing | Ran | Stopped
  type Focus = Unchanged | Registered | Withdrawn
  type Key = Enter | Tab
  type State = { list: Catalog, painted: bool, wanted: Item, highlight: Item,
    stage: Stage, key: Key, chosen: Item, focus: Focus, warned: bool, intact: bool }
  var s: State
  action init = {
    nondet key = Set(Enter, Tab).oneOf()
    s' = { list: Initial, painted: true, wanted: Original, highlight: Original, stage: Editing,
      key: key, chosen: None, focus: Unchanged, warned: false, intact: true }
  }
  pure def first(list: Catalog): Item = if (list == Initial) Original else if (list == Rebound) Alias else Other
  def missing = s.list == Rebound or s.list == Removed
  action runWith(rule: Rule): bool = any {
    all { s.stage == Editing, s.list == Initial,
      nondet list = Set(Moved, Removed, Rebound).oneOf()
      s' = { ...s, list: list, painted: false } },
    all { s.stage == Editing, not(s.painted),
      val mark = if (rule == Position or (rule == Spelling and s.list == Rebound)) first(s.list)
        else if (missing) None else Original
      s' = { ...s, painted: true, highlight: mark } },
    all { s.stage == Editing,
      val picked = if (s.highlight == None and rule == Fallback) first(s.list) else s.highlight
      val stale = picked == Original and missing and rule != OldRender
      s' = if (picked == None or stale)
        { ...s, stage: Reselect, warned: true, highlight: None, intact: rule != ClearText }
        else { ...s, stage: if (s.key == Tab) Completing else Focusing, chosen: picked } },
    // The next arrow is a fresh choice, unlike accepting a new occupant automatically.
    all { s.stage == Reselect,
      s' = { ...s, stage: Editing, painted: true, wanted: first(s.list), highlight: first(s.list), warned: false } },
    all { s.stage == Focusing,
      nondet effect = Set(Unchanged, Registered, Withdrawn).oneOf()
      val invoke = effect == Unchanged or (effect == Registered and rule == Retarget)
        or (effect == Withdrawn and rule == OldArgument)
      s' = { ...s, stage: if (invoke) Ran else Stopped, focus: effect, warned: not(invoke) and rule != NoNotice } },
    s' = s,
  }
  action position = runWith(Position)
  action spelling = runWith(Spelling)
  action fallback = runWith(Fallback)
  action oldRender = runWith(OldRender)
  action clearText = runWith(ClearText)
  action retarget = runWith(Retarget)
  action oldArgument = runWith(OldArgument)
  action noNotice = runWith(NoNotice)
  action guarded = runWith(Guarded)

  // Compare UI and dispatch against the person's last explicit choice.
  val safe = all {
    s.stage == Editing and s.painted implies
      (s.highlight == (if (s.wanted == Original and missing) None else s.wanted)),
    s.stage == Reselect implies (s.intact and s.warned and missing and s.wanted == Original),
    s.chosen != None implies (s.chosen == s.wanted and (s.chosen != Original or not(missing))),
    s.stage == Completing implies s.key == Tab,
    s.stage == Ran implies (s.focus == Unchanged and s.key == Enter),
    s.stage == Stopped implies (s.warned and s.focus != Unchanged),
  }
  val noMove = not(s.list == Moved and s.painted and s.stage == Ran and s.chosen == Original)
  val noEarlyTab = not(not(s.painted) and s.key == Tab and s.stage == Reselect)
  val noNewChoice = not(s.list == Removed and s.stage == Ran and s.chosen == Other)
  val noAlias = not(s.list == Rebound and s.stage == Completing and s.chosen == Alias)
  val noReplacement = not(s.stage == Stopped and s.focus == Registered)
  val noWithdrawal = not(s.stage == Stopped and s.focus == Withdrawn)
}
