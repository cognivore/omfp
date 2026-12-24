// DMN-992, DMN-993. A window learns the new thread ID from the index
// before job setup has finished. The creator may still delete the row.
module first {
  type Stage = Creating | Settings | Sending | Admitted | Removed
  type Policy = Published | HostReady | AfterFirst
  type State = { stage: Stage, clientAccepted: bool, firstWasClient: bool }
  var s: State
  action init = s' = { stage: Creating, clientAccepted: false, firstWasClient: false }
  action runWith(policy: Policy): bool = any {
    all { s.stage == Creating, s' = { ...s, stage: Settings } },
    all { s.stage == Settings, s' = { ...s, stage: Sending } },
    all { s.stage == Sending, s' = { ...s, stage: Admitted } },
    all { s.stage == Settings or s.stage == Sending, s' = { ...s, stage: Removed } },
    all {
      not(s.clientAccepted), s.stage != Removed,
      policy == Published or (policy == HostReady and s.stage != Creating) or s.stage == Admitted,
      s' = { ...s, clientAccepted: true, firstWasClient: s.stage != Admitted }
    },
    s' = s,
  }
  action published = runWith(Published)
  action hostReady = runWith(HostReady)
  action guarded = runWith(AfterFirst)
  val kept = s.clientAccepted implies s.stage != Removed
  val safe = kept and not(s.firstWasClient)
  val neverAccepted = not(s.clientAccepted)
  val neverRemoved = s.stage != Removed
}
