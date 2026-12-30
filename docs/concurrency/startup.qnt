// UI-2179, UI-1749, UI-1968..1971, UI-1975, PRT-753. One submitted
// message, an unrelated indistinguishable creation and one replacement.
// The source is the received index. A separate frame publishes it to
// the widgets. A final reply can become available between those steps.
module startup {
  type Rule = Separate | MatchAppearance | HideTwin | Early | Blank | Ghost | Steal | Inherit | Unlock | Hang | Guarded
  type Source = Submitted | Announced | Indexed | Removed
  type Peer = Absent | Queued | Published
  type Reply = Waiting | Accepted | Refused | RolledBack | Lost
  type Owner = First | Editing | Resubmitted
  type Visit = Stayed | Away | Back
  type Selection = Draft | Mine | Twin | Old
  type Content = Message | Retry | Empty | Replacement
  type State = { source: Source, twin: Peer, reply: Reply, handled: bool, owner: Owner, visit: Visit,
    shown: bool, other: bool, draft: bool, selected: Selection, content: Content,
    locked: bool, sent: bool, warning: bool }
  var s: State
  action init = s' = { source: Submitted, twin: Absent, reply: Waiting, handled: false,
    owner: First, visit: Stayed, shown: false, other: false, draft: true, selected: Draft,
    content: Message, locked: true, sent: false, warning: false }

  val following = s.owner == First and not(s.handled)
  val indexed = s.source == Indexed
  val visible = s.reply == Accepted or s.reply == Refused

  action paint(rule: Rule): bool = all {
    s.shown != indexed or s.twin == Queued,
    val guess = rule == MatchAppearance and s.twin != Absent and not(indexed)
    val paired = (indexed and rule != Separate) or guess
    val move = following and (s.selected != Old or rule == Steal)
    s' = { ...s, shown: indexed, twin: if (s.twin == Queued) Published else s.twin,
      other: s.twin != Absent and not(rule == HideTwin and following and indexed),
      draft: if (following) not(paired) else s.draft,
      selected: if (not(move)) s.selected else if (guess) Twin else if (paired) Mine else Draft,
      sent: s.sent or (following and paired and rule == Early) }
  }

  // Refused means the index confirms a survivor. A failed host instead
  // removes the row before the refusal. Loss proves neither outcome.
  action finish(rule: Rule): bool = all {
    s.reply != Waiting, not(s.handled),
    rule != Hang or s.shown,
    val own = s.owner == First
    val publish = own and ((visible and not(s.shown) and rule != Blank) or
      (s.reply == RolledBack and s.shown and rule != Ghost))
    val move = own and (s.selected != Old or rule == Steal)
    s' = { ...s, handled: true,
      shown: if (publish) indexed else s.shown,
      twin: if (publish and s.twin == Queued) Published else s.twin,
      other: if (publish) s.twin != Absent else s.other,
      draft: not(own and visible),
      selected: if (not(move)) s.selected else if (visible) Mine else Draft,
      locked: not(own) and s.locked and rule != Unlock,
      content: if (not(own)) s.content else if (s.reply == Refused) Retry
        else if (s.reply == Accepted) Empty else Message,
      sent: own and s.reply == Accepted, warning: own and s.reply == Lost }
  }

  action runWith(rule: Rule): bool = any {
    // Only this window receives the association. A different window
    // can publish its own row at any point, even before the notice.
    all { s.reply == Waiting, s.source == Submitted, s' = { ...s, source: Announced } },
    all { s.reply == Waiting, s.source == Announced, s' = { ...s, source: Indexed } },
    all { s.reply == Waiting, indexed, s' = { ...s, source: Removed } },
    all { s.twin == Absent, s' = { ...s, twin: Queued } },
    paint(rule),
    all { following, s.visit == Stayed, s' = { ...s, visit: Away, selected: Old } },
    all { following, s.visit == Away,
      s' = { ...s, visit: Back, selected: if (s.draft) Draft else Mine } },
    all { following,
      s' = { ...s, owner: Editing, draft: true, selected: Draft,
        content: Replacement, locked: rule == Inherit } },
    all { s.owner == Editing, not(s.locked),
      s' = { ...s, owner: Resubmitted, locked: true } },
    all { s.reply == Waiting, indexed,
      nondet answer = Set(Accepted, Refused).oneOf()
      s' = { ...s, reply: answer } },
    all { s.reply == Waiting, s.source == Removed, s' = { ...s, reply: RolledBack } },
    all { s.reply == Waiting, s' = { ...s, reply: Lost } },
    finish(rule),
    s' = s,
  }
  action separate = runWith(Separate)
  action guess = runWith(MatchAppearance)
  action hideTwin = runWith(HideTwin)
  action early = runWith(Early)
  action blank = runWith(Blank)
  action ghost = runWith(Ghost)
  action steal = runWith(Steal)
  action inherit = runWith(Inherit)
  action unlock = runWith(Unlock)
  action hang = runWith(Hang)
  action guarded = runWith(Guarded)

  // Count the rendered draft and server rows independently. A review
  // draft after a lost reply and an explicit replacement are separate work.
  val rows = (if (s.draft) 1 else 0) + (if (s.shown) 1 else 0) + (if (s.other) 1 else 0)
  val settled = s.handled and s.owner == First
  val safe = all {
    s.other == (s.twin == Published),
    (s.owner == First and not(s.warning)) implies rows == (if (s.twin == Published) 2 else 1),
    (settled and visible) implies (s.shown and not(s.draft)),
    (settled and s.reply == RolledBack) implies (s.draft and not(s.shown)),
    s.selected == (if (s.owner == First and s.visit == Away) Old else if (s.draft) Draft else Mine),
    s.selected == Mine implies s.shown,
    s.locked == (following or s.owner == Resubmitted),
    s.sent == (settled and s.reply == Accepted),
    s.warning == (settled and s.reply == Lost),
    s.content == (if (s.owner != First) Replacement else if (s.sent) Empty
      else if (settled and s.reply == Refused) Retry else Message),
    (s.owner != First or s.warning) implies s.draft,
  }
  val noOverlap = not(following and s.shown and s.other and s.selected == Mine)
  val noFastReply = not(following and s.reply == Accepted and not(s.shown))
  val noQueuedRemoval = not(following and s.reply == RolledBack and s.shown)
  val noAway = not(settled and s.selected == Old and s.content == Retry)
  val noReturn = not(following and s.visit == Back and s.selected == Mine)
  val noRollback = not(settled and s.reply == RolledBack and s.selected == Draft)
  val noReplacement = not(s.handled and s.owner == Resubmitted and s.reply == Refused)
  val noReview = not(s.warning and s.shown)
  action deliver = finish(Guarded)
  action waitForRow = finish(Hang)
  temporal resolved = s.reply != Waiting leadsTo s.handled
  temporal progress = deliver.weakFair(s) implies resolved
  temporal stuck = waitForRow.weakFair(s) implies resolved
}
