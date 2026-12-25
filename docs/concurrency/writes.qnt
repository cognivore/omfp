// DMN-1740, DMN-1741, AGT-533. One claim, one Stop, one cancellation
// receipt. A write can return, fail before committing or lose its reply.
module writes {
  type Policy = Cached | FreshStop | Suspend
  type Row = Queued | Claimed | Stopping | Stopped
  type Result = Rejected | Lost | Saved
  type State = { disk: Row, cache: Row, live: bool, fault: bool,
    suspended: bool, restarted: bool, stopFailed: bool, sends: int }
  var s: State
  action init = s' = { disk: Queued, cache: Queued, live: false,
    fault: false, suspended: false, restarted: false, stopFailed: false, sends: 0 }

  action write(target: Row, rule: Policy): bool = {
    nondet outcome = Set(Rejected, Lost, Saved).oneOf()
    val ok = outcome == Saved
    val sent = ok and target == Claimed
    val suspend = not(ok) and rule == Suspend
    all {
      ok or not(s.fault),
      s' = { ...s, disk: if (outcome == Rejected) s.disk else target,
        cache: if (ok) target else s.cache,
        live: if (ok) sent else s.live and not(suspend),
        fault: s.fault or not(ok), suspended: suspend,
        sends: s.sends + (if (sent) 1 else 0) }
    }
  }
  action runWith(rule: Policy): bool = any {
    all { s.cache == Queued, s.disk == Queued, not(s.suspended), write(Claimed, rule) },
    // A retry after the sole fault must use the current revision. A stale
    // conditional update fails even when storage is now fully available.
    all {
      s.disk != Queued,
      if (s.disk != s.cache and not(s.suspended) and rule != FreshStop)
        s' = { ...s, stopFailed: true }
      else if (s.disk == Claimed) write(Stopping, rule)
      else s' = { ...s, live: false, suspended: false, cache: s.disk }
    },
    all { s.disk == Stopping, s.cache == Stopping, not(s.suspended), write(Stopped, rule) },
    all { not(s.restarted),
      s' = { ...s, cache: s.disk, live: false, restarted: true, suspended: false } },
    s' = s,
  }
  action cached = runWith(Cached)
  action freshStop = runWith(FreshStop)
  action guarded = runWith(Suspend)
  val stoppable = not(s.stopFailed)
  val retired = s.live implies s.disk == Claimed
  val safe = stoppable and retired and s.sends <= 1
  val noRecovery = not(s.fault and s.disk == Stopped and s.cache == Stopped and s.sends == 1)
  val noRestart = not(s.restarted and s.disk == Stopped and s.sends == 0)
}
