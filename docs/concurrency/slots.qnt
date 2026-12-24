// DMN-1741, DMN-1750, DMN-1758, AGT-531. One account on one node.
// The ordinary chat is already sending, or absent. Only managed dispatch
// must check available capacity. Run A is the first managed claimant by symmetry.
module slots {
  type Policy = VisibleOnly | CallsOnly | FreeOnReceipt | FreeOnStop | LateWins | CountAll
  type Chat = Absent | Sending | Accepted | Appeared | QueuedSend | Following | Ended
  type Stage = Waiting | Working | Uncertain | Stopping | Stopped | Done
  type State = { chat: Chat, first: Stage, second: bool, restarted: bool, withdrawn: bool }
  var s: State
  action init = {
    nondet chat = Set(Absent, Sending).oneOf()
    s' = { chat: chat, first: Waiting, second: false, restarted: false, withdrawn: false }
  }
  pure def busy(chat: Chat): bool = chat != Absent and chat != Ended
  pure def counted(chat: Chat, policy: Policy): bool = match chat {
    | Sending => policy != VisibleOnly
    | Accepted => policy != VisibleOnly and policy != FreeOnReceipt
    | QueuedSend => policy != VisibleOnly and policy != CallsOnly
    | _ => busy(chat)
  }
  pure def holds(stage: Stage): bool = Set(Working, Uncertain, Stopping).contains(stage)
  action chatStep = any {
    all { s.chat == Sending, s' = { ...s, chat: Appeared } },
    // Pi can confirm the prompt before the kernel sees agent_start.
    all { s.chat == Sending, s' = { ...s, chat: Accepted } },
    all { s.chat == Accepted, s' = { ...s, chat: Appeared } },
    all { s.chat == Appeared, s' = { ...s, chat: QueuedSend } },
    all { s.chat == QueuedSend, s' = { ...s, chat: Following } },
    all { busy(s.chat), s' = { ...s, chat: Ended } },
  }
  action runWith(policy: Policy): bool = any {
    chatStep,
    all {
      s.first == Waiting, not(counted(s.chat, policy)),
      s' = { ...s, first: Working }
    },
    all {
      s.first != Waiting, not(counted(s.chat, policy)),
      not(holds(s.first)) or (policy == FreeOnStop and s.first == Stopping),
      s' = { ...s, second: true }
    },
    all { s.first == Working, s' = { ...s, first: Uncertain, withdrawn: true } },
    all { holds(s.first), s' = { ...s, first: Stopping, withdrawn: true } },
    all { s.first == Stopping, s' = { ...s, first: Stopped } },
    all {
      s.first == Working or (policy == LateWins and s.withdrawn),
      s' = { ...s, first: Done }
    },
    // Local worker recovery cannot prove that the external work finished.
    all {
      not(s.restarted), not(busy(s.chat)), not(s.second),
      s' = { ...s, restarted: true, withdrawn: s.withdrawn or s.first == Working,
        first: if (s.first == Working) Uncertain else s.first }
    },
    s' = s,
  }
  action visibleOnly = runWith(VisibleOnly)
  action callsOnly = runWith(CallsOnly)
  action freeOnReceipt = runWith(FreeOnReceipt)
  action freeOnStop = runWith(FreeOnStop)
  action lateWins = runWith(LateWins)
  action guarded = runWith(CountAll)
  val safe = (busy(s.chat) implies (s.first == Waiting and not(s.second)))
        and (s.second implies (s.first == Stopped or s.first == Done))
        and (s.withdrawn implies s.first != Done)
  val noResume = not(s.restarted and s.second and s.first == Stopped)
  val noSecond = not(s.chat == Ended and s.first == Done and s.second)
  // DMN-034. With no watchers and an arbitrarily delayed receipt, the idle
  // timer can fire in any state. Test whether it could stop a busy host.
  val looksSettled = not(Set(Appeared, Following).contains(s.chat))
  val noClientCall = s.chat != Sending
  val idleByCalls = (looksSettled and noClientCall) implies not(busy(s.chat))
  val idleBySends = (looksSettled and noClientCall and s.chat != QueuedSend and s.chat != Accepted)
    implies not(busy(s.chat))
  val noCleanup = s.chat != Ended or not(looksSettled and noClientCall)
}
