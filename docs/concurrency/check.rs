#!/usr/bin/env rust-script
// Check the small daemon models in README.md, including negative controls
// and reachability witnesses. DMN-1740, DMN-1753, DMN-1800, DMN-1910, TST-003.

use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    net::TcpListener,
    path::Path,
    process::{self, Command, ExitStatus, Output},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Complete,
    Trace,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Invariant,
    Temporal,
}

impl Kind {
    fn flag(self) -> &'static str {
        match self {
            Self::Invariant => "--invariants",
            Self::Temporal => "--temporal",
        }
    }
}

struct Check<'a> {
    model: &'a str,
    step: &'a str,
    kind: Kind,
    property: &'a str,
    expected: Outcome,
}

fn parse(line: &str) -> Option<Check<'_>> {
    let words: Vec<_> = line.split_whitespace().collect();
    let [
        "quint",
        "verify",
        file,
        "--backend",
        "tlc",
        "--step",
        step,
        flag,
        property,
        "#",
        expectation,
    ] = words.as_slice()
    else {
        return None;
    };
    let model = file.strip_suffix(".qnt")?;
    for name in [model, *step, *property] {
        if name.is_empty() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
            return None;
        }
    }
    let kind = match *flag {
        "--invariants" => Kind::Invariant,
        "--temporal" => Kind::Temporal,
        _ => return None,
    };
    let expected = match *expectation {
        "complete" => Outcome::Complete,
        "trace" => Outcome::Trace,
        _ => return None,
    };
    Some(Check {
        model,
        step,
        kind,
        property,
        expected,
    })
}

// Check the whole runbook before filtering by model. A misspelled row
// or an unlisted model must not silently reduce the search.
fn suite<'a>(text: &'a str, models: &BTreeSet<String>) -> Result<Vec<Check<'a>>, String> {
    #[derive(Default)]
    struct Coverage {
        safe: bool,
        control: bool,
        witness: bool,
        progress: bool,
        stall: bool,
    }

    let mut coverage: BTreeMap<_, _> = models
        .iter()
        .map(|name| (name.as_str(), Coverage::default()))
        .collect();
    let mut labels = BTreeSet::new();
    let mut checks = Vec::new();
    for (i, line) in text.lines().enumerate() {
        if line.split_whitespace().next() != Some("quint") {
            continue;
        }
        let line_number = i + 1;
        let check = parse(line)
            .ok_or_else(|| format!("Unrecognised check in README.md line {line_number}"))?;
        let group = coverage.get_mut(check.model).ok_or_else(|| {
            format!(
                "README.md line {line_number} refers to missing model {}.qnt",
                check.model
            )
        })?;
        if !labels.insert((check.model, check.step, check.property)) {
            return Err(format!(
                "Duplicate log name in README.md line {line_number}. Each check needs a unique model, step and property."
            ));
        }
        match (check.kind, check.expected, check.step) {
            (Kind::Invariant, Outcome::Complete, "guarded") => {
                group.safe |= check.property == "safe"
            }
            (Kind::Invariant, Outcome::Trace, "guarded") => group.witness = true,
            (Kind::Invariant, Outcome::Trace, _) => group.control = true,
            (Kind::Temporal, Outcome::Complete, "guarded") => group.progress = true,
            (Kind::Temporal, Outcome::Trace, _) => group.stall = true,
            _ => {
                return Err(format!(
                    "Unexpected successful control at README.md line {line_number}. Only guarded searches should complete."
                ));
            }
        }
        checks.push(check);
    }
    for (model, group) in coverage {
        if !group.safe || !group.control || !group.witness {
            return Err(format!(
                "{model}.qnt needs a completed guarded safety search, a broken-rule trace and a guarded witness in README.md."
            ));
        }
        if group.progress != group.stall {
            return Err(format!(
                "{model}.qnt needs both a guarded temporal check and a trace that demonstrates a progress failure."
            ));
        }
    }
    Ok(checks)
}

fn model_names(root: &Path) -> Result<BTreeSet<String>, String> {
    let mut names = BTreeSet::new();
    for file in fs::read_dir(root).map_err(|e| format!("Cannot list {}. {e}", root.display()))? {
        let path = file
            .map_err(|e| format!("Cannot read model directory entry. {e}"))?
            .path();
        if path.extension().is_some_and(|ext| ext == "qnt") {
            let name = path
                .file_stem()
                .and_then(|s| s.to_str())
                .ok_or_else(|| format!("Invalid Quint model name in {}", path.display()))?;
            names.insert(name.to_owned());
        }
    }
    Ok(names)
}

// Ignore intermediate Progress(...) lines. Each of these models has
// reachable transitions, so an empty or initial-only graph is suspect.
#[derive(Debug, Clone, Copy)]
struct Counts {
    generated: u64,
    distinct: u64,
    pending: u64,
}

fn counts(log: &str) -> Option<Counts> {
    let line = log
        .lines()
        .rev()
        .find(|line| line.ends_with(" states left on queue."))?;
    let (generated, states) = line.split_once(" states generated, ")?;
    let (distinct, queue) = states.split_once(" distinct states found, ")?;
    let result = Counts {
        generated: generated.parse().ok()?,
        distinct: distinct.parse().ok()?,
        pending: queue.strip_suffix(" states left on queue.")?.parse().ok()?,
    };
    (result.distinct >= 2
        && result.generated >= result.distinct
        && result.pending <= result.distinct)
        .then_some(result)
}

fn depth(log: &str) -> Option<u64> {
    log.lines()
        .find_map(|line| line.strip_prefix("The depth of the complete state graph search is "))?
        .strip_suffix('.')?
        .parse()
        .ok()
}

// Quint 0.32.0 and 0.33.1 with TLC. Unknown output needs review, even on exit 0.
fn observed(kind: Kind, code: Option<i32>, log: &str) -> Option<Outcome> {
    let search = log
        .lines()
        .find(|line| line.contains("temporal properties for the complete state space"));
    let temporal = kind == Kind::Temporal;
    if temporal != search.is_some()
        || temporal != log.contains("Finished checking temporal properties")
    {
        return None;
    }
    if let Some(line) = search {
        let (prefix, _) = line
            .strip_prefix("Checking ")?
            .split_once("temporal properties for the complete state space with ")?;
        if !prefix.is_empty() && prefix.strip_suffix(" branches of ")?.parse::<u64>().ok()? < 2 {
            return None;
        }
    }
    match code {
        Some(0)
            if log.contains("[ok] No violation found")
                && log.contains("Model checking completed. No error has been found.") =>
        {
            let stats = counts(log)?;
            (stats.pending == 0 && (2..=stats.distinct).contains(&depth(log)?))
                .then_some(Outcome::Complete)
        }
        Some(1)
            if log.contains("[violation] Found an issue")
                && log.contains("State 1: <Initial predicate>")
                && log.contains("State 2: <") =>
        {
            let violation = match kind {
                Kind::Invariant => log.contains("Error: Invariant q_inv is violated."),
                Kind::Temporal => {
                    (log.contains("Error: Temporal properties were violated.")
                        || log.contains("Error: Temporal property q_temporalProps was violated."))
                        && log.lines().any(|line| {
                            (line.starts_with("State ") && line.ends_with(": Stuttering"))
                                || line.starts_with("Back to state ")
                        })
                }
            };
            violation.then_some(Outcome::Trace)
        }
        _ => None,
    }
}

// Apalache takes a port number, so we must drop the listener before it
// binds. Retry only a confirmed collision on that port before TLC starts.
fn with_port(
    work: &Path,
    label: &str,
    mut launch: impl FnMut(u16) -> Result<Output, String>,
) -> Result<(ExitStatus, String), String> {
    let mut retries = 0;
    loop {
        let port = TcpListener::bind(("127.0.0.1", 0))
            .and_then(|s| s.local_addr())
            .map_err(|e| format!("Cannot select a loopback port for {label}. {e}"))?
            .port();
        let output = launch(port)?;
        let log = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let retry = retries < 2
            && output.status.code() == Some(1)
            && !log.contains("[TLC] Running TLC model checker")
            && !log.contains("TLC2 Version")
            && log.lines().any(|line| {
                line.starts_with("Error while starting Apalache server: Failed to bind to address ")
                    && line.contains(&format!(":{port}: Address already in use"))
            });
        let path = if retry {
            retries += 1;
            work.join(format!("{label}-bind-{retries}.log"))
        } else {
            work.join(format!("{label}.log"))
        };
        fs::write(&path, &log).map_err(|e| format!("Cannot save {}. {e}", path.display()))?;
        if !retry {
            return Ok((output.status, log));
        }
        eprintln!(
            "Port {port} was taken before {label} started. Retrying on a new port. See {}",
            path.display()
        );
    }
}

fn verify(check: &Check, work: &Path) -> Result<String, String> {
    let Check {
        model,
        step,
        kind,
        property,
        expected,
    } = check;
    let label = format!("{model}-{step}-{property}");
    let (status, log) = with_port(work, &label, |port| {
        Command::new("quint")
            .current_dir(work)
            .arg("verify")
            .arg(format!("{model}.qnt"))
            .args([
                "--backend",
                "tlc",
                "--tlc-config",
                "worker.json",
                "--server-endpoint",
                &format!("localhost:{port}"),
                "--step",
                step,
                kind.flag(),
                property,
            ])
            .output()
            .map_err(|e| format!("Cannot run Quint for {label}. {e}"))
    })?;
    let path = work.join(format!("{label}.log"));
    let actual = observed(*kind, status.code(), &log);
    if actual != Some(*expected) {
        return Err(format!(
            "{label} expected {expected:?}, observed {actual:?} ({}). See {}",
            status,
            path.display()
        ));
    }
    let stats = counts(&log)
        .ok_or_else(|| format!("Missing or invalid TLC counts in {}", path.display()))?;
    let graph = match (expected, depth(&log)) {
        (Outcome::Complete, Some(n)) => format!(" Depth {n}."),
        _ => String::new(),
    };
    Ok(format!(
        "{expected:?} {label}  {} states generated, {} distinct states found, {} states left on queue.{graph}",
        stats.generated, stats.distinct, stats.pending
    ))
}

fn main() -> Result<(), String> {
    let args: Vec<_> = env::args().skip(1).collect();
    if args.len() > 1 {
        return Err("Usage: rust-script docs/concurrency/check.rs [model]".into());
    }
    let root =
        fs::canonicalize("docs/concurrency").map_err(|e| format!("Run from the OMFP root. {e}"))?;
    let text = fs::read_to_string(root.join("README.md"))
        .map_err(|e| format!("Cannot load the model checks. {e}"))?;
    let mut checks = suite(&text, &model_names(&root)?)?;
    checks.retain(|check| args.first().is_none_or(|name| name == check.model));
    if checks.is_empty() {
        return Err(
            "No matching checks. Use a model name such as peer without the .qnt suffix.".into(),
        );
    }
    let models: BTreeSet<_> = checks.iter().map(|check| check.model).collect();
    let work = Path::new("target").join(format!("quint-{}", process::id()));
    fs::create_dir_all("target")
        .and_then(|_| fs::create_dir(&work))
        .and_then(|_| fs::write(work.join("README.md"), text.as_bytes()))
        .and_then(|_| fs::copy(root.join("check.rs"), work.join("check.rs")))
        .and_then(|_| fs::write(work.join("worker.json"), r#"{"workers":1}"#))
        .map_err(|e| format!("Cannot prepare {} for TLC. {e}", work.display()))?;
    println!("Saving traces in {}", work.display());
    // A long run must use the same bytes for a control and its fix.
    for model in &models {
        let file = format!("{model}.qnt");
        fs::copy(root.join(&file), work.join(&file))
            .map_err(|e| format!("Cannot preserve the input to TLC for {file}. {e}"))?;
    }
    let mut results = String::new();
    for check in &checks {
        let line = verify(check, &work)?;
        println!("{line}");
        results.push_str(&line);
        results.push('\n');
    }
    let complete = checks
        .iter()
        .filter(|c| c.expected == Outcome::Complete)
        .count();
    let temporal = checks
        .iter()
        .filter(|c| c.expected == Outcome::Complete && c.kind == Kind::Temporal)
        .count();
    let summary = format!(
        "All {} checks matched.\nModels checked     {}\nSafety searches    {}\nProgress searches  {temporal}\nExpected traces    {}\n",
        checks.len(),
        models.len(),
        complete - temporal,
        checks.len() - complete
    );
    fs::write(work.join("summary.txt"), format!("{summary}\n{results}"))
        .map_err(|e| format!("Cannot save the result in {}. {e}", work.display()))?;
    print!("{summary}");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(unix)]
    fn only_a_proven_startup_collision_can_retry_and_every_attempt_is_saved() {
        use std::os::unix::process::ExitStatusExt;
        let output = |code: i32, text: String| std::process::Output {
            status: std::process::ExitStatus::from_raw(code << 8),
            stdout: text.into_bytes(),
            stderr: vec![],
        };
        let busy = |port: u16| {
            format!(
                "Error while starting Apalache server: Failed to bind to address 0.0.0.0/0.0.0.0:{port}: Address already in use E@12:40:43.841"
            )
        };
        let dir = env::temp_dir().join(format!("omfp-quint-test-{}", process::id()));
        fs::create_dir(&dir).unwrap();
        let mut calls = 0;
        let (status, log) = with_port(&dir, "recovered", |port| {
            calls += 1;
            Ok(if calls == 1 {
                output(1, busy(port))
            } else {
                output(0, "fresh attempt".into())
            })
        })
        .unwrap();
        assert!(status.success());
        assert_eq!(calls, 2);
        assert!(
            fs::read_to_string(dir.join("recovered-bind-1.log"))
                .unwrap()
                .contains("Address already in use")
        );
        assert_eq!(log.trim(), "fresh attempt");
        assert_eq!(fs::read_to_string(dir.join("recovered.log")).unwrap(), log);
        calls = 0;
        let (status, _) = with_port(&dir, "exhausted", |port| {
            calls += 1;
            Ok(output(1, busy(port)))
        })
        .unwrap();
        assert!(!status.success());
        assert_eq!(calls, 3);
        assert!(dir.join("exhausted-bind-2.log").is_file());
        assert!(dir.join("exhausted.log").is_file());
        for error in ["wrong port", "started", "other error", "wrong exit"] {
            calls = 0;
            with_port(&dir, error, |port| {
                calls += 1;
                Ok(match error {
                    "wrong port" => output(1, busy(0)),
                    "started" => output(
                        1,
                        format!("[TLC] Running TLC model checker...\n{}", busy(port)),
                    ),
                    "other error" => output(
                        1,
                        "Error while starting Apalache server: missing executable".into(),
                    ),
                    _ => output(2, busy(port)),
                })
            })
            .unwrap();
            assert_eq!(calls, 1, "{error}");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn every_model_needs_a_guarded_search_a_control_and_a_witness() {
        let safe = "quint verify t.qnt --backend tlc --step guarded --invariants safe # complete";
        let control = "quint verify t.qnt --backend tlc --step broken --invariants safe # trace";
        let witness = "quint verify t.qnt --backend tlc --step guarded --invariants noSend # trace";
        let good = format!("{safe}\n{control}\n{witness}");
        let models = ["t".to_owned()].into_iter().collect();
        assert_eq!(suite(&good, &models).unwrap().len(), 3);
        for line in [safe, control, witness] {
            assert!(suite(&good.replace(line, ""), &models).is_err());
            assert!(suite(&format!("{good}\n{line}"), &models).is_err());
        }
        assert!(suite(&good.replace("t.qnt", "missing.qnt"), &models).is_err());
        assert!(
            suite(
                &good,
                &["t".to_owned(), "forgotten".to_owned()]
                    .into_iter()
                    .collect()
            )
            .is_err()
        );
        assert!(suite(&good.replace("--step", "--steps"), &models).is_err());
        let progress =
            "quint verify t.qnt --backend tlc --step guarded --temporal progress # complete";
        let stall = "quint verify t.qnt --backend tlc --step broken --temporal stranded # trace";
        assert!(suite(&format!("{good}\n{stall}"), &models).is_err());
        assert!(suite(&format!("{good}\n{progress}"), &models).is_err());
        assert!(suite(&format!("{good}\n{progress}\n{stall}"), &models).is_ok());
    }

    #[test]
    fn read_only_the_documented_quint_form() {
        let example =
            "quint verify peer.qnt --backend tlc --step guarded --invariants safe # complete";
        assert_eq!(
            parse(example).map(|check| (check.model, check.expected)),
            Some(("peer", Outcome::Complete))
        );
        assert!(parse(&example.replace("peer", "../peer")).is_none());
        assert!(parse(&example.replace("complete", "unknown")).is_none());
        assert!(parse(&example.replace("guarded", "--extra")).is_none());
        assert!(parse(&example.replace("--invariants", "--temporal")).is_some());
        assert!(parse(&example.replace("--invariants", "--unsupported")).is_none());
    }

    #[test]
    fn temporal_checks_require_the_temporal_search_and_a_loop_for_a_violation() {
        let temporal = "Checking temporal properties for the complete state space with 2 total distinct states at (now)\nFinished checking temporal properties in 00s at now";
        let violation = format!(
            "{temporal}\nError: Temporal properties were violated.\nState 1: <Initial predicate>\nState 2: <call>\nState 3: Stuttering\n[violation] Found an issue (8ms)."
        );
        let done = format!(
            "{temporal}\nModel checking completed. No error has been found.\n3 states generated, 2 distinct states found, 0 states left on queue.\nThe depth of the complete state graph search is 2.\n[ok] No violation found (8ms)."
        );
        assert_eq!(
            observed(Kind::Temporal, Some(1), &violation),
            Some(Outcome::Trace)
        );
        let current = violation.replace(
            "Temporal properties were violated.",
            "Temporal property q_temporalProps was violated.",
        );
        assert_eq!(
            observed(Kind::Temporal, Some(1), &current),
            Some(Outcome::Trace)
        );
        // TLC reports a branch count for a conjunction of independent progress properties.
        let branches = |log: &str, count: &str| {
            log.replace(
                "Checking temporal",
                &format!("Checking {count} branches of temporal"),
            )
        };
        assert_eq!(
            observed(Kind::Temporal, Some(1), &branches(&current, "2")),
            Some(Outcome::Trace)
        );
        assert_eq!(
            observed(Kind::Temporal, Some(0), &branches(&done, "3")),
            Some(Outcome::Complete)
        );
        for count in ["0", "unknown", ""] {
            assert_eq!(
                observed(Kind::Temporal, Some(0), &branches(&done, count)),
                None
            );
        }
        assert_eq!(
            observed(Kind::Invariant, Some(0), &branches(&done, "2")),
            None
        );
        assert_eq!(
            observed(
                Kind::Temporal,
                Some(1),
                &current.replace("q_temporalProps", "another")
            ),
            None
        );
        assert_eq!(
            observed(
                Kind::Temporal,
                Some(1),
                &violation.replace("Stuttering", "missing")
            ),
            None
        );
        assert_eq!(
            observed(Kind::Temporal, Some(0), &done),
            Some(Outcome::Complete)
        );
        assert_eq!(observed(Kind::Invariant, Some(0), &done), None);
        assert_eq!(
            observed(Kind::Temporal, Some(0), &done.replace(temporal, "")),
            None
        );
    }

    #[test]
    fn a_tool_failure_is_never_a_counterexample() {
        let trace = "Error: Invariant q_inv is violated.\nState 1: <Initial predicate>\nState 2: <send>\n[violation] Found an issue (8ms).";
        assert_eq!(
            observed(Kind::Invariant, Some(1), trace),
            Some(Outcome::Trace)
        );
        assert_eq!(observed(Kind::Invariant, None, trace), None);
        assert_eq!(observed(Kind::Invariant, Some(1), "syntax error"), None);
        assert_eq!(
            observed(
                Kind::Invariant,
                Some(1),
                &trace.replace("State 2", "missing")
            ),
            None
        );
        assert_eq!(
            observed(
                Kind::Invariant,
                Some(1),
                &trace.replace("Invariant q_inv", "Deadlock")
            ),
            None
        );
    }

    #[test]
    fn require_a_finished_search() {
        let done = "Model checking completed. No error has been found.\n10 states generated, 6 distinct states found, 0 states left on queue.\nThe depth of the complete state graph search is 4.\n[ok] No violation found (8ms).";
        assert_eq!(
            observed(Kind::Invariant, Some(0), done),
            Some(Outcome::Complete)
        );
        assert_eq!(observed(Kind::Invariant, Some(1), done), None);
        for incomplete in [
            done.replace("Model checking completed.", ""),
            done.replace("6 distinct", "0 distinct"),
            done.replace("6 distinct", "1 distinct"),
            done.replace("6 distinct", "11 distinct"),
            done.replace(
                "10 states generated",
                "Progress(2) at noon: 10 states generated",
            ),
            done.replace("is 4.", "is 1."),
        ] {
            assert_eq!(
                observed(Kind::Invariant, Some(0), &incomplete),
                None,
                "{incomplete}"
            );
        }
        assert_eq!(
            observed(
                Kind::Invariant,
                Some(0),
                &done.replace(", 0 states", ", 10 states")
            ),
            None
        );
    }
}
