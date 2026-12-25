// DMN-324, DMN-326, DMN-1452. One job name. At most two reloads, a
// pending service launch and one manual client. An admitted prompt may
// continue while the definition changes. A queued callback has not started.
module jobs {
  type Policy = ByName | ByTrigger | NoReservation | ByGeneration
  type Definition = Service | Manual | Removed
  type State = { gen: int, job: Definition, callbacks: Set[int], asked: bool,
    starting: int, running: int, stale: bool, launches: int, ended: int }
  var s: State
  action init = s' = { gen: 0, job: Service, callbacks: Set(0), asked: false,
    starting: 0, running: 0, stale: false, launches: 0, ended: 0 }

  pure def free(state: State, policy: Policy): bool =
    state.running == 0 and (policy == NoReservation or state.starting == 0)
  action reload = {
    nondet job = Set(Manual, Service, Removed).oneOf()
    all {
      s.gen < 2, job != s.job,
      s' = { ...s, gen: s.gen + 1, job: job,
        callbacks: if (job == Service and s.running + s.starting == 0)
          s.callbacks.union(Set(s.gen + 1)) else s.callbacks }
    }
  }
  action fire(policy: Policy): bool = {
    nondet gen = s.callbacks.oneOf()
    val stillService = s.job == Service and (policy == ByTrigger or gen == s.gen)
    val allowed = if (policy == ByName) s.job != Removed else stillService
    val launch = allowed and free(s, policy)
    all {
      // Microtasks drain in insertion order.
      s.callbacks.forall(g => g >= gen),
      s' = { ...s, callbacks: s.callbacks.exclude(Set(gen)),
        stale: s.stale or (launch and gen != s.gen),
        starting: s.starting + (if (launch) 1 else 0),
        launches: s.launches + (if (launch) 1 else 0) }
    }
  }
  action runWith(policy: Policy): bool = any {
    reload, fire(policy),
    all { s.job != Removed, not(s.asked), free(s, policy),
      s' = { ...s, asked: true, starting: s.starting + 1 } },
    all { s.starting > 0, s' = { ...s, starting: s.starting - 1, running: s.running + 1 } },
    all { s.running > 0, s' = { ...s, running: s.running - 1, ended: s.ended + 1 } },
    s' = s,
  }
  action byName = runWith(ByName)
  action byTrigger = runWith(ByTrigger)
  action noReservation = runWith(NoReservation)
  action guarded = runWith(ByGeneration)
  val safe = not(s.stale) and s.starting + s.running <= 1
  val noRestoredService = not(s.gen == 2 and s.job == Service and s.launches == 2)
  val noManual = not(s.asked and s.ended == 2)
}
