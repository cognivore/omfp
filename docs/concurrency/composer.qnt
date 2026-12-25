// UI-023, UI-030, UI-060, UI-1767, UI-1768, UI-1772. One desktop edit, an
// optional model choice and the first send. A second handler can run
// before the browser paints the cleared or read-only field.
module composer {
  type Rule = AlwaysReady | NeverReady | KeyBypass | ReplayKey | OldRender | NoSwitch | Silent
            | LoseFocus | StealFocus | Guarded
  type Model = Default | Changing | Applied | Refused
  type Via = None | Enter | Click
  type State = { draft: bool, words: bool, model: Model, typedFirst: bool,
    tried: bool, focused: bool, left: bool, via: Via, calls: int, enabled: bool, switching: bool, sending: bool }
  var s: State
  action init = {
    nondet draft = Set(true, false).oneOf()
    s' = { draft: draft, words: false, model: Default, typedFirst: false,
      tried: false, focused: false, left: false, via: None, calls: 0, enabled: false, switching: false, sending: false }
  }

  // The field's submit handler and button share this projection. An
  // already acquired render can still run its callback once more.
  pure def paint(view: State, rule: Rule): State = {
    val ready = view.words and view.model != Changing and view.calls == 0
    { ...view, enabled: (ready and rule != NeverReady) or rule == AlwaysReady,
      switching: view.model == Changing and rule != NoSwitch,
      sending: view.calls > 0 and rule != Silent }
  }
  action runWith(rule: Rule): bool = any {
    all { s.calls == 0, not(s.words),
      s' = paint({ ...s, words: true, focused: true }, rule) },
    all { s.calls == 0, s.model == Default,
      s' = paint({ ...s, model: if (s.draft) Applied else Changing, typedFirst: s.words,
        focused: s.words and rule != LoseFocus }, rule) },
    // The person can move to another control before the model replies.
    all { s.model == Changing, s.focused,
      s' = { ...s, focused: false, left: true } },
    all { s.calls == 0, s.model == Changing,
      nondet result = Set(Applied, Refused).oneOf()
      val replay = s.tried and rule == ReplayKey
      s' = paint({ ...s, model: result, calls: if (replay) 1 else 0,
        focused: s.focused or (s.words and rule == StealFocus) }, rule) },
    all { s.calls == 0, s.words,
      nondet via = (if (s.focused) Set(Enter, Click) else Set(Click)).oneOf()
      any {
        all { s.enabled or (via == Enter and rule == KeyBypass),
          s' = paint({ ...s, via: via, calls: 1 }, rule) },
        all { via == Enter, not(s.enabled), not(s.tried),
          s' = { ...s, tried: true } },
      } },
    // The stale callback saw a ready value. The window has already
    // consumed that version of its message, even if it is still visible.
    all { s.calls == 1, rule == OldRender, s' = { ...s, calls: 2 } },
    s' = s,
  }
  action alwaysReady = runWith(AlwaysReady)
  action neverReady = runWith(NeverReady)
  action keyBypass = runWith(KeyBypass)
  action replayKey = runWith(ReplayKey)
  action oldRender = runWith(OldRender)
  action noSwitch = runWith(NoSwitch)
  action silent = runWith(Silent)
  action loseFocus = runWith(LoseFocus)
  action stealFocus = runWith(StealFocus)
  action guarded = runWith(Guarded)
  val safe = all {
    s.calls <= 1,
    s.enabled == (s.words and s.model != Changing and s.via == None),
    s.switching == (s.model == Changing),
    s.sending == (s.calls == 1),
    s.calls > 0 implies (s.via != None and s.model != Changing and s.words),
    s.tried implies s.words,
    s.via == None implies (s.focused == (s.words and not(s.left))),
  }
  val noDraftEnter = not(s.draft and s.typedFirst and s.model == Applied and s.via == Enter)
  val noModelFirst = not(s.draft and not(s.typedFirst) and s.model == Applied and s.via == Click)
  val noRetry = not(s.typedFirst and s.tried and s.model == Applied and s.via == Click)
  val noRefusal = not(s.tried and s.model == Refused and s.enabled)
  val noLiveEnter = not(not(s.draft) and s.typedFirst and s.tried and s.model == Applied and s.via == Enter)
  val noLeave = not(s.left and s.model == Refused and not(s.focused))
}
