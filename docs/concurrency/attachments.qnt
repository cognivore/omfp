// UI-023, UI-064, UI-1270, UI-1749, UI-1970, UI-1971. One ongoing
// image read, an optional visit to a different chat and one submission.
// A new thread has already taken Enter. An existing chat needs a fresh
// submit once the image is ready. A replacement draft is never submitted.
module attachments {
  type Rule = Retarget | Unlock | ForgetRead | Revive | Partial | Steal | Overwrite | Guarded
  type Place = Home | Away | Back
  type Stage = Reading | Replaced | Discarded | Review | Ready | Waiting | Accepted | Refused
  type Dispatch = None | Original | Other | NewDraft | TextOnly
  type State = { first: bool, stage: Stage, place: Place, locked: bool,
    move: bool, changed: bool, sent: Dispatch, typed: bool, kept: bool,
    restored: bool, selected: bool }
  var s: State
  action init = {
    nondet first = Set(true, false).oneOf()
    s' = { first: first, stage: Reading, place: Home, locked: first,
      move: false, changed: false, sent: None, typed: false, kept: false,
      restored: false, selected: true }
  }
  val waiting = s.stage == Reading or s.stage == Waiting
  action runWith(rule: Rule): bool = any {
    all { waiting, s.place == Home, s' = { ...s, place: Away, selected: false } },
    all { waiting, s.place == Away,
      s' = { ...s, place: Back, selected: true,
        locked: s.locked and (s.stage != Reading or rule != Unlock) } },
    // The user asks to move the window's one draft to another workspace.
    all { s.first, s.stage == Reading, not(s.move),
      s' = { ...s, move: true, changed: rule == Retarget } },
    all { s.first, s.stage == Reading, s.place != Away,
      s' = { ...s, stage: Replaced, locked: false } },
    all { s.stage == Replaced,
      s' = { ...s, stage: Discarded, sent: if (rule == Revive) NewDraft else None } },
    all { s.stage == Reading, s.first,
      s' = { ...s, stage: Waiting, sent: if (s.changed) Other else Original } },
    all { s.stage == Reading, s.first,
      s' = { ...s, stage: Review, locked: false, sent: if (rule == Partial) TextOnly else None } },
    all { s.stage == Reading, not(s.first),
      s' = { ...s, stage: Ready } },
    all { not(s.first), s.place != Away,
      s.stage == Ready or (s.stage == Reading and s.place == Back and rule == ForgetRead),
      s' = { ...s, stage: Waiting, sent: if (s.stage == Ready) Original else TextOnly } },
    // The index can list the thread before the first receipt. More text
    // can then be waiting in the same thread when that reply arrives.
    all { s.stage == Waiting, not(s.typed), s' = { ...s, typed: true, kept: true } },
    all { s.stage == Waiting,
      nondet outcome = Set(Accepted, Refused).oneOf()
      s' = { ...s, stage: outcome, locked: false, restored: outcome == Refused,
        selected: s.selected or (s.first and rule == Steal),
        kept: s.kept and not(s.first and outcome == Refused and rule == Overwrite) } },
    s' = s,
  }
  action retarget = runWith(Retarget)
  action unlock = runWith(Unlock)
  action forgetRead = runWith(ForgetRead)
  action revive = runWith(Revive)
  action partial = runWith(Partial)
  action steal = runWith(Steal)
  action overwrite = runWith(Overwrite)
  action guarded = runWith(Guarded)
  val complete = s.stage == Accepted or s.stage == Refused
  val safe = all {
    s.locked == (waiting and s.first),
    s.sent == (if (complete or s.stage == Waiting) Original else None),
    s.selected == (s.place != Away),
    s.kept == s.typed,
    s.restored == (s.stage == Refused),
  }
  val noTransfer = not(s.first and s.move and s.stage == Accepted and s.place == Back)
  val noAway = not(s.first and s.place == Away and s.stage == Refused and s.kept)
  val noRetry = not(not(s.first) and s.place == Back and s.stage == Accepted)
  val noDiscard = s.stage != Discarded
  val noReview = s.stage != Review
}
