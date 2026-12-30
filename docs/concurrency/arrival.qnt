// UI-1968, UI-1971, UI-1973, UI-2182. The first message was accepted. A
// verified creation reply and the transcript need not reach the
// desktop window together. The confirmation timer may expire first.
module arrival {
  type Rule = Silent | DropFocus | GrabFocus | StaleFocus | OriginalField | OriginalLayout | ReviveFocus
            | LateWins | RestoreOnError | ExpireFocus | Guarded
  type Screen = Draft | Loading | Away | Ready | FollowUp
  type Receipt = Outstanding | Received | HandlerFailed
  type Move = Stayed | BeforeReceipt | BeforeTranscript
  type Layout = Desktop | PhoneBeforeReceipt | PhoneDuringLoad
  type Notice = None | Sent | Sending
  type State = { screen: Screen, receipt: Receipt, move: Move, left: bool, resume: bool,
    typing: bool, otherField: bool, remounted: bool, layout: Layout,
    notice: Notice, expired: bool, retired: bool, warned: bool }
  var s: State
  action init = s' = { screen: Draft, receipt: Outstanding, move: Stayed,
    left: false, resume: false, typing: true, otherField: false, remounted: false, layout: Desktop,
    notice: None, expired: false, retired: false, warned: false }

  action runWith(rule: Rule): bool = any {
    // The away and return steps are separate in startup.qnt. Here the
    // user is back in the same draft with a different field in focus.
    all { s.screen == Draft, not(s.remounted), s.typing, s' = { ...s, remounted: true } },
    all { s.screen == Draft or s.screen == Loading, s.layout == Desktop,
      s' = { ...s, layout: if (s.screen == Draft) PhoneBeforeReceipt else PhoneDuringLoad } },
    all { s.screen == Draft or s.screen == Loading, s.move == Stayed,
      s' = { ...s, typing: false, otherField: true,
        resume: s.resume and rule == ReviveFocus,
        move: if (s.screen == Draft) BeforeReceipt else BeforeTranscript } },
    // The filter can close, leaving no currently focused field.
    all { s.screen == Loading, s.otherField, s' = { ...s, otherField: false } },
    // The thread list can expose the new chat before the create reply.
    all { s.screen == Draft,
      s' = { ...s, screen: FollowUp, typing: false, notice: Sending } },
    all { s.receipt == Outstanding,
      nondet outcome = Set(Received, HandlerFailed).oneOf()
      val confirmed = outcome == Received
      val preserve = s.notice == Sending and rule != LateWins
      val show = confirmed and rule != Silent
      s' = { ...s, receipt: outcome, retired: confirmed or rule != RestoreOnError, warned: not(confirmed),
        screen: if (s.screen == Draft) Loading else FollowUp,
        resume: confirmed and s.typing and rule != DropFocus
          and (rule != OriginalField or not(s.remounted))
          and (rule == OriginalLayout or s.layout == Desktop), typing: false,
        notice: if (preserve) Sending else if (show) Sent else None } },
    all { s.screen == Loading, s.notice == Sent,
      s' = { ...s, expired: true, notice: None, resume: s.resume and rule != ExpireFocus } },
    all { s.screen == Loading, not(s.left),
      s' = { ...s, screen: Away, left: true, resume: s.resume and rule == StaleFocus } },
    all { s.screen == Away, s' = { ...s, screen: Loading } },
    all { s.screen == Loading,
      val focus = (s.resume and not(s.otherField) and (s.layout == Desktop or rule == OriginalLayout)) or rule == GrabFocus
      s' = { ...s, screen: Ready, resume: false, typing: focus } },
    s' = s,
  }
  action silent = runWith(Silent)
  action dropFocus = runWith(DropFocus)
  action grabFocus = runWith(GrabFocus)
  action staleFocus = runWith(StaleFocus)
  action originalField = runWith(OriginalField)
  action originalLayout = runWith(OriginalLayout)
  action revive = runWith(ReviveFocus)
  action lateWins = runWith(LateWins)
  action repeat = runWith(RestoreOnError)
  action expireFocus = runWith(ExpireFocus)
  action guarded = runWith(Guarded)
  val safe = all {
    s.receipt != Outstanding implies s.retired,
    s.receipt == HandlerFailed implies s.warned,
    s.screen == FollowUp implies s.notice == Sending,
    (s.screen != FollowUp and s.receipt == Received) implies
      s.notice == (if (s.expired) None else Sent),
    (s.screen == Ready and s.receipt == Received) implies
      (s.typing == (s.move == Stayed and not(s.left) and s.layout == Desktop)),
  }
  val opened = s.screen == Ready and s.receipt == Received
  val noTyping = not(opened and s.typing)
  val noRemount = not(opened and s.remounted and s.typing)
  val noDismissal = not(opened and s.move == BeforeTranscript and not(s.otherField) and not(s.left) and s.layout == Desktop)
  val noEarlyPhone = not(opened and s.layout == PhoneBeforeReceipt and not(s.left) and s.move == Stayed)
  val noLatePhone = not(opened and s.layout == PhoneDuringLoad and not(s.left) and s.move == Stayed)
  val noSlowTyping = not(opened and s.typing and s.expired)
  val noEarlyMove = not(opened and s.move == BeforeReceipt and not(s.left))
  val noLaterMove = not(opened and s.move == BeforeTranscript and not(s.left))
  val noReturn = not(opened and s.move == Stayed and s.left)
  val noFollowUp = not(s.screen == FollowUp and s.receipt == Received and s.notice == Sending)
  val noWarning = not(s.screen == Ready and s.warned and s.retired)
}
