// DMN-972, DMN-974, DMN-1290, DMN-1818. One host reload, one
// in-flight widget import. The old and replacement roots are disjoint.
// The first fetch of this URL fixes its result for the browser.
module widgets {
  type Rule = RemoveEarly | PublishEarly | ServeLive | KeepOld | HoldMethods | Guarded
  type Stage = Before | Disposed | Applying | After
  type Root = Original | Replacement | Absent
  type Fetch = Waiting | Found | Missing
  type State = { stage: Stage, target: Root, listed: Root, files: Root, callable: bool,
    fetched: Fetch, at: Stage, path: Root }
  var s: State
  action init = {
    nondet target = Set(Original, Replacement, Absent).oneOf()
    s' = { stage: Before, target: target, listed: Original, files: Original, callable: false,
      fetched: Waiting, at: Before, path: Original }
  }

  action runWith(rule: Rule): bool = any {
    all { s.stage == Before,
      val removed = if (rule == RemoveEarly) Absent else s.listed
      s' = { ...s, stage: Disposed, listed: removed,
        files: if (rule == ServeLive) Absent else removed } },
    // Even an init that ultimately fails may have declared a new
    // widget already. It can wait for an unrelated live method call.
    all { s.stage == Disposed,
      val staged = if (s.target == Original) Original else Replacement
      val published = if (rule == PublishEarly) staged else s.listed
      s' = { ...s, stage: Applying, listed: published, callable: rule != HoldMethods,
        files: if (rule == ServeLive) staged else published } },
    all { s.stage == Applying, s.callable,
      s' = { ...s, stage: After, listed: s.target, callable: s.target != Absent,
        files: if (rule == KeepOld) Original else s.target } },
    all { s.fetched == Waiting,
      nondet request = Set(Original, Replacement).oneOf()
      s' = { ...s, at: s.stage, path: request,
        fetched: if (s.files == request) Found else Missing } },
    s' = s,
  }
  action removeEarly = runWith(RemoveEarly)
  action publishEarly = runWith(PublishEarly)
  action serveLive = runWith(ServeLive)
  action keepOld = runWith(KeepOld)
  action holdMethods = runWith(HoldMethods)
  action guarded = runWith(Guarded)

  val safe = all {
    s.listed == (if (s.stage == After) s.target else Original),
    (s.stage == Applying) implies s.callable,
    s.fetched != Waiting implies ((s.fetched == Found) ==
      (s.path == (if (s.at == After) s.target else Original))),
  }
  val noGapImport = not(s.stage == After and s.target == Original and s.fetched == Found and s.at == Disposed)
  val noStagedRejection = not(s.stage == After and s.target == Absent and s.fetched == Missing and
    s.path == Replacement and s.at == Applying)
  val noReplacement = not(s.stage == After and s.target == Replacement and s.at == After and s.fetched == Found)
  val noRemoval = not(s.stage == After and s.target == Absent and s.at == After and s.path == Original and s.fetched == Missing)
}
