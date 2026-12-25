// DMN-1800, DMN-1801, DMN-1806. One retained handoff id. Two windows
// can review the same draft. No receipt eviction, data loss or time skew.
module handoff {
  type Policy = Overwrite | TrustRead | Recheck
  type Link = Empty | Draft | Attached | Started | Closed
  type Review = None | Live | Stale
  type State = {
    link: Link, copies: int, ack: bool, review: Review,
    closed: bool, sent: bool, reused: bool, staleStart: bool, late: bool,
  }
  var s: State
  action init = s' = {
    link: Empty, copies: 2, ack: false, review: None,
    closed: false, sent: false, reused: false, staleStart: false, late: false,
  }
  pure def retire(r: Review): Review = if (r == None) None else Stale
  // The proxy can drop, reorder or hold the reply independently of record().
  action deliver(policy: Policy): bool = all {
    s.copies > 0,
    s' = { ...s, copies: s.copies - 1, late: s.sent,
      link: if (policy == Overwrite or s.link == Empty) Draft else s.link }
  }
  action acknowledge = all { s.link != Empty, s' = { ...s, ack: true } }
  action prepare = all { s.link == Draft, s' = { ...s, review: Live } }
  action close = all {
    s.link == Draft,
    s' = { ...s, link: Closed, review: retire(s.review), closed: true }
  }
  action otherWindow = all {
    s.link == Draft,
    s' = { ...s, link: Attached, review: retire(s.review) }
  }
  action accept(policy: Policy): bool = all {
    s.review == Live or (policy == TrustRead and s.review == Stale),
    s' = { ...s, link: Attached, review: None, staleStart: s.review == Stale }
  }
  action rollback = all {
    s.link == Attached, s' = { ...s, link: Draft, review: retire(s.review) }
  }
  action start = all {
    s.link == Attached,
    s' = { ...s, link: Started, sent: true, reused: s.sent }
  }
  // The old window still holds its value. Only a fresh read can prepare again.
  action restart = s' = { ...s, review: retire(s.review) }
  action runWith(policy: Policy): bool = any {
    deliver(policy), acknowledge, prepare, close, otherWindow,
    accept(policy), rollback, start, restart, s' = s,
  }
  action overwrite = runWith(Overwrite)
  action stale = runWith(TrustRead)
  action guarded = runWith(Recheck)
  val safe = (s.ack implies s.link != Empty)
         and (s.closed implies s.link == Closed)
         and (s.sent implies s.link == Started)
         and not(s.reused) and not(s.staleStart)
  val noStart = not(s.sent)
  val noLateCopy = not(s.late and s.ack and s.review == Stale)
}
