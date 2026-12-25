// UI-1727, UI-1769, UI-1775. An unknown send can still be in the
// restored draft when the toast expires. Another call in the same
// chat can be refused, and a first draft can be replaced while away.
module reminder {
  type Rule = ToastOnly | Global | Forget | Sticky | Stale | Overwrite | EveryFailure | Guarded
  type Target = First | Chat
  type Reply = Waiting | Lost | Refused
  type Place = Here | Away | Back
  type Work = Intact | Replaced | Changed
  type State = { target: Target, reply: Reply, place: Place, work: Work,
    other: bool, toast: bool, marked: bool, visible: bool }
  var s: State
  action init = {
    nondet target = Set(First, Chat).oneOf()
    s' = { target: target, reply: Waiting, place: Here, work: Intact, other: false,
      toast: false, marked: false, visible: false }
  }
  pure def paint(view: State, rule: Rule): State = {
    val shown = view.marked and (view.place != Away or rule == Global)
    { ...view, visible: shown }
  }
  action runWith(rule: Rule): bool = any {
    all { s.target == First, s.reply == Waiting, s.work == Intact,
      s' = { ...s, work: Replaced } },
    all { s.reply == Waiting,
      nondet reply = Set(Lost, Refused).oneOf()
      val same = s.work == Intact or rule == Stale
      val warn = same and (reply == Lost or rule == EveryFailure)
      s' = paint({ ...s, reply: reply, toast: true, marked: warn }, rule) },
    all { s.toast,
      s' = paint({ ...s, toast: false, marked: s.marked and rule != ToastOnly }, rule) },
    all { s.target == Chat, not(s.other),
      s' = paint({ ...s, other: true, marked: s.marked and rule != Overwrite }, rule) },
    all { s.work == Intact, s.reply != Waiting,
      s' = paint({ ...s, work: Changed, marked: s.marked and rule == Sticky }, rule) },
    all { s.place != Back,
      s' = paint({ ...s, place: if (s.place == Here) Away else Back,
        marked: s.marked and rule != Forget }, rule) },
    s' = s,
  }
  action toastOnly = runWith(ToastOnly)
  action global = runWith(Global)
  action forget = runWith(Forget)
  action sticky = runWith(Sticky)
  action stale = runWith(Stale)
  action overwrite = runWith(Overwrite)
  action everyFailure = runWith(EveryFailure)
  action guarded = runWith(Guarded)

  val safe = s.visible == (s.reply == Lost and s.work == Intact and s.place != Away)
  val noFirst = not(s.visible and s.target == First and not(s.toast))
  val noReturn = not(s.visible and s.place == Back and not(s.toast) and s.other)
  val noChange = not(s.reply == Lost and s.work == Changed and not(s.visible))
  val noReplacement = not(s.reply == Lost and s.work == Replaced and not(s.visible))
  val noRefusal = not(s.reply == Refused and s.work == Intact and s.place == Here and not(s.visible))
}
