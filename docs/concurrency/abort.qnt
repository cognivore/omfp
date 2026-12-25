// DMN-1068, DMN-1251, DMN-1723. Pi is preparing a turn. One draft
// waits already. A second sender and a second Stop can arrive while
// the first Stop waits for the aborted turn to settle.
module abort {
  type Phase = Running | Draining | Settled | Answered
  type Rule = KeepTaking | RepeatReply | ReplyEarly | Guarded
  type State = { phase: Phase, asked: bool, accepted: int, queued: int,
    held: int, returned: int, second: bool, premature: bool, fresh: bool }
  var s: State
  action init = s' = { phase: Running, asked: false, accepted: 1, queued: 1,
    held: 0, returned: 0, second: false, premature: false, fresh: false }

  action runWith(rule: Rule): bool = any {
    all {
      not(s.asked),
      val admit = s.phase == Running or (rule == KeepTaking and s.phase == Draining)
      val add = if (admit) 1 else 0
      s' = { ...s, asked: true, accepted: s.accepted + add, queued: s.queued + add,
        fresh: s.phase == Answered }
    },
    // clearQueue and requesting cancellation happen in one worker turn.
    all { s.phase == Running,
      s' = { ...s, phase: Draining, queued: 0, held: s.queued } },
    all { s.phase == Draining, not(s.second),
      s' = { ...s, second: true, premature: rule == ReplyEarly } },
    all { s.phase == Draining, s' = { ...s, phase: Settled } },
    all { s.phase == Settled,
      s' = { ...s, phase: Answered, held: 0,
        returned: if (rule == RepeatReply and s.second) 2 * s.held else s.held } },
    s' = s,
  }
  action openQueue = runWith(KeepTaking)
  action twice = runWith(RepeatReply)
  action early = runWith(ReplyEarly)
  action guarded = runWith(Guarded)
  val safe = not(s.premature) and s.accepted == s.queued + s.held + s.returned
    and (s.phase == Answered implies s.accepted == s.returned)
  val noCollision = not(s.phase == Draining and s.second and s.asked and s.accepted == 1)
  val noPair = s.returned != 2
  val noFresh = not(s.fresh)
}
