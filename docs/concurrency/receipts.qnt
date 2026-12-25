// AGT-345, DMN-1814. One Turn or local Command with a delayed RPC
// reply, between two unrelated turns. Track its end by prompt ID.
module receipts {
  type Policy = RegisterLate | GuessEarly | ForgetCommand | Guarded
  type Work = Turn | Command
  type Phase = Previous | Ready | Accepted
  type Result = Unknown | Running | Done | Stopped | Failed
  type State = { phase: Phase, work: Work, actual: Result, seen: Result,
    received: bool, early: bool, next: bool }
  var s: State
  action init = {
    nondet work = Set(Turn, Command).oneOf()
    s' = { phase: Previous, work: work, actual: Unknown, seen: Unknown,
      received: false, early: false, next: false }
  }
  pure def ended(r: Result): bool = Set(Done, Stopped, Failed).contains(r)
  action runWith(policy: Policy): bool = any {
    // A prior settlement overtakes the send. Listening just before the
    // RPC starts cannot establish which turn the worker will accept.
    all { s.phase == Previous,
      s' = { ...s, phase: Ready, seen: if (policy == GuessEarly) Done else Unknown } },
    all { s.phase == Ready,
      s' = { ...s, phase: Accepted, actual: if (s.work == Turn) Running else Done,
        seen: if (s.work == Turn and policy != RegisterLate and policy != GuessEarly) Running else s.seen } },
    all { s.phase == Accepted, not(s.received),
      val command = if (policy == ForgetCommand) Unknown else Done
      s' = { ...s, received: true, seen: if (s.work == Command) command
        else if (policy == RegisterLate) Running else s.seen } },
    all { s.actual == Running,
      nondet end = Set(Done, Stopped, Failed).oneOf()
      s' = { ...s, actual: end, early: not(s.received),
        seen: if (s.seen == Running) end else s.seen } },
    // An unrecognized prompt falls back to the whole-thread wait. A
    // later busy turn can then keep an already completed command waiting.
    all { ended(s.actual), not(s.next), s' = { ...s, next: true } },
    s' = s,
  }
  action registerLate = runWith(RegisterLate)
  action guessEarly = runWith(GuessEarly)
  action forgetCommand = runWith(ForgetCommand)
  action guarded = runWith(Guarded)
  val reply = if (s.seen != Unknown) s.seen else if (s.next) Running else Done
  val safe = s.received implies reply == s.actual
  val noEarlyStop = not(s.early and s.received and s.seen == Stopped)
  val noEarlyFailure = not(s.early and s.received and s.next and s.seen == Failed)
  val noEarlyDone = not(s.early and s.received and s.seen == Done)
  val noLive = not(s.received and s.seen == Running)
  val noCommand = not(s.work == Command and s.received and s.next and reply == Done)
  temporal ends = s.received leadsTo ended(reply)
  temporal progress = guarded.weakFair(s) implies ends
  temporal missed = registerLate.weakFair(s) implies ends
}
