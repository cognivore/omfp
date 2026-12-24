// DMN-1753, AGT-532, AGT-540. One assignment, two copies of a send,
// one other job initially using the slot. Complete finite safety check.
module peer {
  type Policy = Forget | Memory | Durable
  type Receipt = Absent | Refused | Queued | Working | Done | Stopped | Uncertain
  type State = {
    other: bool, copies: int, receipt: Receipt, expired: bool,
    busySent: bool, busySeen: bool, restarted: bool, starts: int,
  }
  var s: State
  action init = s' = {
    other: true, copies: 2, receipt: Absent, expired: false,
    busySent: false, busySeen: false, restarted: false, starts: 0,
  }

  // Inbox.receive decides synchronously. An HTTP answer can be lost or
  // arrive at any later time. busySent and busySeen are observer facts.
  action deliver(policy: Policy): bool = all {
    s.copies > 0,
    val fresh = s.receipt == Absent and not(s.expired)
    s' = {
      ...s, copies: s.copies - 1,
      busySent: s.busySent or (fresh and s.other),
      receipt: if (not(fresh)) s.receipt
               else if (not(s.other)) Queued
               else if (policy == Forget) Absent else Refused,
    }
  }
  action restart(policy: Policy): bool = all {
    not(s.restarted),
    s' = { ...s, restarted: true,
      receipt: if (s.receipt == Working) Uncertain
               else if (s.receipt == Refused and policy == Memory) Absent
               else s.receipt }
  }
  action runWith(policy: Policy): bool = any {
    deliver(policy),
    restart(policy),
    all { s.other, s' = { ...s, other: false } },
    all { s.busySent, not(s.busySeen), s' = { ...s, busySeen: true } },
    all { s.receipt == Queued, not(s.expired), not(s.other),
          s' = { ...s, receipt: Working, starts: s.starts + 1 } },
    all { s.receipt == Working, not(s.expired), s' = { ...s, receipt: Done } },
    all { not(s.expired), s' = { ...s, expired: true } },
    all { s.receipt != Stopped, s' = { ...s, receipt: Stopped } },
    s' = s,
  }
  action legacy = runWith(Forget)
  action volatileOnly = runWith(Memory)
  action guarded = runWith(Durable)

  val safe = (s.busySeen implies s.starts == 0) and s.starts <= 1
  // These must fail. Exercise each side of the decision on the guarded model.
  val noCompletion = s.receipt != Done
  val noRefusal = not(s.busySeen)
}
