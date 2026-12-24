#!/usr/bin/env rust-script
// Check the small daemon models in README.md, including negative controls
// and reachability witnesses. DMN-1740, DMN-1753, DMN-1800, TST-003.

use std::{
    env, fs,
    net::TcpListener,
    path::Path,
    process::{self, Command},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Outcome {
    Complete,
    Trace,
}

struct Check<'a> {
    model: &'a str,
    step: &'a str,
    invariant: &'a str,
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
        "--invariants",
        invariant,
        "#",
        expectation,
    ] = words.as_slice()
    else {
        return None;
    };
    let model = file.strip_suffix(".qnt")?;
    for name in [model, *step, *invariant] {
        if name.is_empty() || !name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_') {
            return None;
        }
    }
    let expected = match *expectation {
        "complete" => Outcome::Complete,
        "trace" => Outcome::Trace,
        _ => return None,
    };
    Some(Check {
        model,
        step,
        invariant,
        expected,
    })
}

// Quint 0.32.0 with TLC 2.19. Unknown output needs review, even on exit 0.
fn observed(code: Option<i32>, log: &str) -> Option<Outcome> {
    match code {
        Some(0)
            if log.contains("[ok] No violation found")
                && log.contains(" distinct states found, 0 states left on queue.") =>
        {
            Some(Outcome::Complete)
        }
        Some(1)
            if log.contains("[violation] Found an issue")
                && log.contains("Error: Invariant q_inv is violated.")
                && log.contains("State 1: <Initial predicate>")
                && log.contains("State 2: <") =>
        {
            Some(Outcome::Trace)
        }
        _ => None,
    }
}

fn verify(check: &Check, root: &Path, work: &Path) -> Result<(), String> {
    let Check {
        model,
        step,
        invariant,
        expected,
    } = check;
    let label = format!("{model}-{step}-{invariant}");
    let port = TcpListener::bind(("127.0.0.1", 0))
        .and_then(|s| s.local_addr())
        .map_err(|e| format!("Cannot select a loopback port for {label}. {e}"))?
        .port();
    let output = Command::new("quint")
        .current_dir(work)
        .arg("verify")
        .arg(root.join(format!("{model}.qnt")))
        .args([
            "--backend",
            "tlc",
            "--tlc-config",
            "worker.json",
            "--server-endpoint",
            &format!("localhost:{port}"),
            "--step",
            step,
            "--invariants",
            invariant,
        ])
        .output()
        .map_err(|e| format!("Cannot run Quint for {label}. {e}"))?;
    let log = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let path = work.join(format!("{label}.log"));
    fs::write(&path, &log).map_err(|e| format!("Cannot save {}. {e}", path.display()))?;
    let actual = observed(output.status.code(), &log);
    if actual != Some(*expected) {
        return Err(format!(
            "{label} expected {expected:?}, observed {actual:?} ({}). See {}",
            output.status,
            path.display()
        ));
    }
    let stats = log
        .lines()
        .find(|line| line.contains(" distinct states found, "))
        .unwrap_or("No state count");
    println!("{expected:?} {label}  {stats}");
    Ok(())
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
    let mut checks = Vec::new();
    for (i, line) in text
        .lines()
        .enumerate()
        .filter(|(_, l)| l.trim_start().starts_with("quint "))
    {
        let check =
            parse(line).ok_or_else(|| format!("Unrecognised check in README.md line {}", i + 1))?;
        if args.first().is_none_or(|name| name == check.model) {
            checks.push(check);
        }
    }
    if checks.is_empty() {
        return Err(
            "No matching checks. Use a model name such as peer without the .qnt suffix.".into(),
        );
    }
    let work = Path::new("target").join(format!("quint-{}", process::id()));
    fs::create_dir_all("target")
        .and_then(|_| fs::create_dir(&work))
        .and_then(|_| fs::write(work.join("worker.json"), r#"{"workers":1}"#))
        .map_err(|e| format!("Cannot prepare {} for TLC. {e}", work.display()))?;
    println!("Saving traces in {}", work.display());
    for check in &checks {
        verify(check, &root, &work)?;
    }
    println!("All {} checks matched.", checks.len());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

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
    }

    #[test]
    fn a_tool_failure_is_never_a_counterexample() {
        let trace = "Error: Invariant q_inv is violated.\nState 1: <Initial predicate>\nState 2: <send>\n[violation] Found an issue (8ms).";
        assert_eq!(observed(Some(1), trace), Some(Outcome::Trace));
        assert_eq!(observed(None, trace), None);
        assert_eq!(observed(Some(1), "syntax error"), None);
        assert_eq!(
            observed(Some(1), &trace.replace("State 2", "missing")),
            None
        );
        assert_eq!(
            observed(Some(1), &trace.replace("Invariant q_inv", "Deadlock")),
            None
        );
    }

    #[test]
    fn require_a_finished_search() {
        let done = "10 states generated, 6 distinct states found, 0 states left on queue.\n[ok] No violation found (8ms).";
        assert_eq!(observed(Some(0), done), Some(Outcome::Complete));
        assert_eq!(observed(Some(1), done), None);
        assert_eq!(
            observed(Some(0), &done.replace(", 0 states", ", 10 states")),
            None
        );
    }
}
