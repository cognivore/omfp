// DMN-1729, DMN-1772. Two windows edit or stop while an earlier turn
// settles. Track one identifiable draft and its final destination.
module drafts {
  type Policy = DoubleReturn | EditAfterStop | ReplayTaken | Guarded
  type Queue = FollowUp | Promoted | Empty
  type State = { queue: Queue, stop: bool, ended: bool, editedLate: bool,
    removed: bool, sent: bool, returned: int }
  var s: State
  action init = s' = { queue: FollowUp, stop: false, ended: false, editedLate: false,
    removed: false, sent: false, returned: 0 }

  action runWith(policy: Policy): bool = any {
    all { not(s.stop) or policy == EditAfterStop, s.queue != Empty,
      s' = { ...s, queue: Empty, removed: true, editedLate: s.stop } },
    all { not(s.stop) or policy == EditAfterStop, s.queue == FollowUp,
      s' = { ...s, queue: Promoted, editedLate: s.stop } },
    all { not(s.ended), s' = { ...s, stop: true } },
    all { not(s.ended),
      val send = not(s.stop) and s.queue != Empty
      s' = { ...s, ended: true, sent: send,
        queue: if (send and policy != ReplayTaken) Empty else s.queue }
    },
    all { s.ended, s.queue != Empty, s.returned < 2,
      s' = { ...s, queue: if (policy == DoubleReturn) s.queue else Empty,
        returned: s.returned + 1 }
    },
    s' = s,
  }
  action twice = runWith(DoubleReturn)
  action late = runWith(EditAfterStop)
  action replay = runWith(ReplayTaken)
  action guarded = runWith(Guarded)
  val owners = (if (s.removed) 1 else 0) + (if (s.sent) 1 else 0) + s.returned
  val safe = owners <= 1 and (s.queue == Empty implies owners == 1) and not(s.editedLate)
  val noWithdrawal = s.returned == 0
  val noSend = not(s.sent)
  val noEdit = not(s.removed)
}
