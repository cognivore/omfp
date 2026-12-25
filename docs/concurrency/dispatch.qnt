// DMN-990, DMN-991, DMN-994, DMN-1452, DMN-1820. One start, one live
// reload or one worker recovery. Source equality does not imply the
// closures captured the same values. Absent represents no invocation.
module dispatch {
  type Rule = Exact | ByName | BySource | Refresh | KeepOld | OverrideLost
    | OldWorker | IgnoreChange | IgnoreStop | RemoveEarly
  type Phase = Before | Gap | Staged | Published
  type Change = Same | Edited | Disabled
  type Code = Original | Replacement | Absent
  type Request = Open | Reserved | Sent | Done
  type State = { phase: Phase, cold: bool, change: Change, enabled: bool,
    request: Request, wanted: Code, ticket: Code, stopped: bool, invoked: Code }
  var s: State
  action init = {
    s' = { phase: Before, cold: false, change: Same, enabled: false,
      request: Open, wanted: Absent, ticket: Absent, stopped: false, invoked: Absent }
  }

  action changeHost(rule: Rule): bool = any {
    all { s.phase == Before, s.request != Done,
      nondet cold = Set(false, true).oneOf()
      // Only a fresh start can wait for a recovering worker. Losing
      // a live worker ends an existing run, covered by DMN-994.
      all { not(cold) or s.request == Open,
        s' = { ...s, phase: Gap, cold: cold } } },
    all { s.phase == Gap, s.request != Done,
      nondet change = Set(Same, Edited, Disabled).oneOf()
      s' = { ...s, phase: Staged, change: change,
        request: if (rule == RemoveEarly and s.request == Reserved) Done else s.request } },
    all { s.phase == Staged, s.request != Done, s' = { ...s, phase: Published } },
    all { s.phase == Published, s.change == Disabled, s.request == Open,
      not(s.enabled), s' = { ...s, enabled: true } },
  }

  action admit(rule: Rule): bool = all {
    s.request == Open,
    s.change != Disabled or s.phase != Published or s.enabled,
    val wait = s.cold and s.phase != Published
    val current = if (s.phase == Published) Replacement else Original
    val selected = if (rule == KeepOld and s.change == Same) Original else current
    s' = { ...s, request: if (wait) Reserved else Sent,
      wanted: if (wait) Absent else current, ticket: if (wait) Absent else selected }
  }

  action resume(rule: Rule): bool = all {
    s.request == Reserved, s.phase == Published,
    val changed = s.change != Same and rule != IgnoreChange
    val stopped = s.stopped and rule != IgnoreStop
    s' = { ...s, request: if (changed or stopped) Done else Sent,
      ticket: if (rule == OldWorker) Original else Replacement }
  }

  action deliver(rule: Rule): bool = all {
    s.request == Sent,
    val live = if (s.phase == Before) Original else if (s.phase == Gap) Absent else Replacement
    val selected = if (rule == Refresh and s.phase == Published) Replacement else s.ticket
    val accepts = live == selected or rule == ByName or (rule == BySource and s.change != Edited)
    val ignoresEnable = rule == OverrideLost and s.change == Disabled
    s' = { ...s, request: Done, invoked: if (accepts and not(ignoresEnable)) live else Absent }
  }
  action runWith(rule: Rule): bool = any {
    changeHost(rule), admit(rule), resume(rule), deliver(rule),
    all { s.request == Reserved, not(s.stopped), s' = { ...s, stopped: true } },
    s' = s,
  }
  action byName = runWith(ByName)
  action bySource = runWith(BySource)
  action refresh = runWith(Refresh)
  action keepOld = runWith(KeepOld)
  action overrideLost = runWith(OverrideLost)
  action oldWorker = runWith(OldWorker)
  action ignoreChange = runWith(IgnoreChange)
  action ignoreStop = runWith(IgnoreStop)
  action removeEarly = runWith(RemoveEarly)
  action guarded = runWith(Exact)

  // Judge the effect from admission and worker history, independently
  // of the identity put on the wire. The trace ends at the decision.
  val safe = s.request == Done implies all {
    (s.invoked == Original) == (s.wanted == Original and s.phase == Before),
    (s.invoked == Replacement) == (s.wanted == Replacement or
      (s.wanted == Absent and s.change == Same and not(s.stopped))),
    s.wanted == Absent implies s.phase == Published,
  }
  val noOriginal = s.invoked != Original
  val noGap = not(s.request == Done and s.phase == Gap)
  val noStaged = not(s.request == Done and s.phase == Staged and s.change == Disabled)
  val noDelayed = not(s.request == Done and s.phase == Published and s.change == Same and s.wanted == Original)
  val noFresh = not(s.invoked == Replacement and s.wanted == Replacement and s.change == Same)
  val noEnabled = not(s.invoked == Replacement and s.enabled)
  val noRecovery = not(s.invoked == Replacement and s.wanted == Absent)
  val noChange = not(s.request == Done and s.wanted == Absent and s.change == Edited and not(s.stopped))
  val noStop = not(s.request == Done and s.stopped and s.change == Same)
}
