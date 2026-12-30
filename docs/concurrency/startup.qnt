// UI-012, UI-2179, UI-2181, UI-1749, UI-1968..1971, UI-1975, PRT-753. One submitted
// message, an unrelated indistinguishable creation and one replacement.
// The source is the received index. A separate frame publishes it to
// the widgets. A final reply can become available between those steps.
module startup {
  type Rule = Separate | MatchAppearance | HideTwin | Early | Blank | Ghost | Flush | Stale | Steal | Inherit | Unlock | Hang | Guarded
  type Source = Submitted | Announced | Indexed | Removed | Withdrawn
  type Peer = Absent | Queued | Published
  type Reply = Waiting | Accepted | Refused | RolledBack | Lost
  type Owner = First | Editing | Resubmitted
  type Visit = Stayed | Away | Back
  type Selection = Draft | Mine | Twin | Old
  type Content = Message | Retry | Empty | Replacement | AcceptedReview
  type State = { source: Source, twin: Peer, reply: Reply, handled: bool, owner: Owner, visit: Visit,
    shown: bool, other: bool, draft: bool, selected: Selection, content: Content,
    locked: bool, sent: bool, warning: bool, delta: bool, tick: bool, rendered: bool }
  var s: State
  action init = s' = { source: Submitted, twin: Absent, reply: Waiting, handled: false,
    owner: First, visit: Stayed, shown: false, other: false, draft: true, selected: Draft,
    content: Message, locked: true, sent: false, warning: false,
    delta: false, tick: false, rendered: false }

  val following = s.owner == First and not(s.handled)
  val indexed = s.source == Indexed
  val named = s.reply == Accepted or s.reply == Refused
  val vanished = named and s.source == Withdrawn
  val needsPaint = following and (named or s.reply == RolledBack) and (s.shown != indexed)

  action paint(rule: Rule): bool = all {
    s.shown != indexed or s.twin == Queued or (s.delta and not(s.tick)),
    val guess = rule == MatchAppearance and s.twin != Absent and not(indexed)
    val paired = (indexed and rule != Separate) or guess
    val move = following and (s.selected != Old or rule == Steal)
    s' = { ...s, shown: indexed, twin: if (s.twin == Queued) Published else s.twin,
      tick: s.delta, rendered: s.delta,
      other: s.twin != Absent and not(rule == HideTwin and following and indexed),
      draft: if (following) not(paired) else s.draft,
      selected: if (not(move)) s.selected else if (guess) Twin else if (paired) Mine else Draft,
      sent: s.sent or (following and paired and rule == Early) }
  }

  // Refused names a survivor. Another window can still remove it. A
  // failed host rolls back before replying. Loss proves neither outcome.
  action finish(rule: Rule): bool = all {
    s.reply != Waiting, not(s.handled),
    rule != Hang or s.shown,
    not(needsPaint) or rule == Flush or (rule == Blank and named and indexed) or (rule == Ghost and s.reply == RolledBack),
    val own = s.owner == First
    val take = named and (indexed or (rule == Stale and s.reply == Accepted))
    // Only the broken rule forces a global commit before the scheduled frame.
    val publish = needsPaint and rule == Flush
    val move = own and (s.selected != Old or rule == Steal)
    s' = { ...s, handled: true,
      shown: if (publish) indexed else s.shown,
      rendered: if (publish) s.delta else s.rendered,
      twin: if (publish and s.twin == Queued) Published else s.twin,
      other: if (publish) s.twin != Absent else s.other,
      draft: not(own and take),
      selected: if (not(move)) s.selected else if (take) Mine else Draft,
      locked: not(own) and s.locked and rule != Unlock,
      content: if (not(own)) s.content else if (take and s.reply == Refused) Retry
        else if (s.reply == Accepted) (if (take) Empty else AcceptedReview) else Message,
      sent: own and take and s.reply == Accepted, warning: own and (s.reply == Lost or vanished) }
  }

  action runWith(rule: Rule): bool = any {
    // Only this window receives the association. A different window
    // can publish its own row at any point, even before the notice.
    all { s.reply == Waiting, s.source == Submitted, s' = { ...s, source: Announced } },
    all { s.reply == Waiting, s.source == Announced, s' = { ...s, source: Indexed } },
    // A removal is observable when the window saw the row on screen
    // or found it in the received index while handling the reply.
    all { not(s.handled), indexed, s.reply == Waiting or named,
      s' = { ...s, source: if (s.shown or named) Withdrawn else Removed } },
    all { s.twin == Absent, s' = { ...s, twin: Queued } },
    // One update streaming into a different conversation.
    all { not(s.delta), s' = { ...s, delta: true } },
    paint(rule),
    all { following, s.visit == Stayed, s' = { ...s, visit: Away, selected: Old } },
    all { following, s.visit == Away,
      s' = { ...s, visit: Back, selected: if (s.draft) Draft else Mine } },
    all { following,
      s' = { ...s, owner: Editing, draft: true, selected: Draft,
        content: Replacement, locked: rule == Inherit } },
    all { s.owner == Editing, not(s.locked),
      s' = { ...s, owner: Resubmitted, locked: true } },
    all { s.reply == Waiting, indexed or s.source == Withdrawn,
      nondet answer = Set(Accepted, Refused).oneOf()
      s' = { ...s, reply: answer } },
    all { s.reply == Waiting, s.source == Removed or s.source == Withdrawn, s' = { ...s, reply: RolledBack } },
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
  action flush = runWith(Flush)
  action stale = runWith(Stale)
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
    s.rendered == s.tick,
    s.other == (s.twin == Published),
    (s.owner == First and not(s.warning)) implies rows == (if (s.twin == Published) 2 else 1),
    (settled and named and indexed) implies (s.shown and not(s.draft)),
    (settled and (s.reply == RolledBack or vanished)) implies (s.draft and not(s.shown)),
    s.selected == (if (s.owner == First and s.visit == Away) Old else if (s.draft) Draft else Mine),
    s.selected == Mine implies s.shown,
    s.locked == (following or s.owner == Resubmitted),
    s.sent == (settled and s.reply == Accepted and indexed),
    s.warning == (settled and (s.reply == Lost or vanished)),
    s.content == (if (s.owner != First) Replacement else if (s.sent) Empty
      else if (settled and s.reply == Refused and indexed) Retry
      else if (settled and s.reply == Accepted) AcceptedReview else Message),
    (s.owner != First or s.warning) implies s.draft,
  }
  val noOverlap = not(following and s.shown and s.other and s.selected == Mine)
  val noFastReply = not(following and s.reply == Accepted and indexed and not(s.shown))
  val noWithdrawal = not(settled and vanished and s.content == AcceptedReview)
  val noBatch = not(needsPaint and s.delta and not(s.tick))
  val noQueuedRemoval = not(following and s.reply == RolledBack and s.shown)
  val noAway = not(settled and s.selected == Old and s.content == Retry)
  val noReturn = not(following and s.visit == Back and s.selected == Mine)
  val noRollback = not(settled and s.reply == RolledBack and s.selected == Draft)
  val noReplacement = not(s.handled and s.owner == Resubmitted and s.reply == Refused)
  val noReview = not(s.warning and s.shown)
  action deliver = finish(Guarded)
  action waitForRow = finish(Hang)
  action draw = paint(Guarded)
  temporal resolved = s.reply != Waiting leadsTo s.handled
  temporal progress = (draw.weakFair(s) and deliver.weakFair(s)) implies resolved
  temporal stuck = (draw.weakFair(s) and waitForRow.weakFair(s)) implies resolved
}
