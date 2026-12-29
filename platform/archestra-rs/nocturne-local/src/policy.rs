//! The person's own APPA policy: what the Curator reads of it, and the replays that try a draft
//! of rules on it. Everything runs on a copy: the policy in use is never written to.

use std::path::{Path, PathBuf};
use std::process::Command;

use nocturne_core::evidence::EvidenceFile;
use nocturne_core::policy::{PolicyDraft, Replay, Replayed, Verdict};
use serde::Deserialize;

/// A copy of an APPA deployment's policy and the program that replays it.
#[derive(Debug)]
pub struct LocalPolicy {
    program: PathBuf,
    dir: tempfile::TempDir,
    root: String,
}

const ROOT: &str = "appa.toml";

impl LocalPolicy {
    /// The deployment under `home`; `None` when there is none to read.
    pub fn find(home: &Path) -> Option<Self> {
        let at = home.join("Library/Application Support/appa");
        Self::copy(&at, at.join("bin/appa"))
    }

    fn copy(at: &Path, program: PathBuf) -> Option<Self> {
        let root = std::fs::read_to_string(at.join(ROOT)).ok()?;
        let dir = tempfile::tempdir().ok()?;
        std::fs::write(dir.path().join(ROOT), &root).ok()?;
        copy_dir(&at.join("batteries"), &dir.path().join("batteries")).ok()?;
        program.is_file().then_some(Self { program, dir, root })
    }

    /// The root policy and the batteries it includes, under `policy/`.
    pub fn files(&self) -> Vec<EvidenceFile> {
        let table: toml::Table = toml::from_str(&self.root).unwrap_or_default();
        let include = table.get("include").and_then(toml::Value::as_array);
        let included = (include.into_iter().flatten()).filter_map(toml::Value::as_str);
        std::iter::once(ROOT)
            .chain(included)
            .filter(|path| !path.contains(".."))
            .filter_map(|path| {
                let text = std::fs::read_to_string(self.dir.path().join(path)).ok()?;
                Some(EvidenceFile {
                    path: format!("policy/{path}"),
                    lines: text.lines().count(),
                    text,
                })
            })
            .collect()
    }

    /// Both traces on the policy as it is and with the draft's rules, at once.
    pub fn replay(&self, draft: &PolicyDraft) -> std::io::Result<Replay> {
        let dir = self.dir.path();
        std::fs::write(dir.join("proposed.toml"), draft.applied_to(&self.root))?;
        std::fs::write(dir.join("risk.appa"), &draft.risk)?;
        std::fs::write(dir.join("allowed.appa"), &draft.allowed)?;
        let run = |config: &'static str, trace: &'static str| move || self.run(config, trace);
        Ok(std::thread::scope(|s| {
            let [a, b, c, d] = [
                s.spawn(run(ROOT, "risk.appa")),
                s.spawn(run(ROOT, "allowed.appa")),
                s.spawn(run("proposed.toml", "risk.appa")),
                s.spawn(run("proposed.toml", "allowed.appa")),
            ]
            .map(|t| t.join().expect("a replay does not panic"));
            Replay::Ran {
                current: Replayed {
                    risk: a,
                    allowed: b,
                },
                proposed: Replayed {
                    risk: c,
                    allowed: d,
                },
                repository: None,
            }
        }))
    }

    fn run(&self, config: &str, trace: &str) -> Verdict {
        let done = Command::new(&self.program)
            .current_dir(self.dir.path())
            .args(["replay", "--json", "--config", config, trace])
            .output();
        match done {
            Ok(out) => verdict(
                &String::from_utf8_lossy(&out.stdout),
                &String::from_utf8_lossy(&out.stderr),
            ),
            Err(e) => Verdict::CannotRun(e.to_string()),
        }
    }
}

/// One line of `appa replay --json`: a call, or the summary that ends it.
#[derive(Deserialize)]
#[serde(untagged)]
enum Line {
    Call {
        tool: String,
        got: Option<String>,
        outcome: String,
        detail: Option<String>,
    },
    Summary {
        summary: Summary,
    },
}

#[derive(Deserialize)]
struct Summary {
    failed: u32,
    cannot_run: u32,
}

fn verdict(stdout: &str, stderr: &str) -> Verdict {
    let mut calls = Vec::new();
    let mut end = None;
    for line in stdout.lines().filter_map(|l| serde_json::from_str(l).ok()) {
        match line {
            Line::Summary { summary } => end = Some(summary),
            Line::Call {
                tool,
                got,
                outcome,
                detail,
            } => calls.push(
                [Some(tool), got, Some(format!("({outcome})")), detail]
                    .into_iter()
                    .flatten()
                    .collect::<Vec<_>>()
                    .join(" "),
            ),
        }
    }
    match end {
        Some(Summary {
            failed: 0,
            cannot_run: 0,
        }) => Verdict::Passed,
        Some(Summary { cannot_run: 0, .. }) => Verdict::Failed(calls.join("; ")),
        _ => {
            let said = [calls.join("; "), stderr.trim().to_owned()].join(" ");
            Verdict::CannotRun(said.trim().chars().take(600).collect())
        }
    }
}

fn copy_dir(from: &Path, to: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(to)?;
    for entry in std::fs::read_dir(from)? {
        let entry = entry?;
        let to = to.join(entry.file_name());
        match entry.file_type()?.is_dir() {
            true => copy_dir(&entry.path(), &to)?,
            false => std::fs::copy(entry.path(), &to).map(|_| ())?,
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_trace_passes_only_when_the_replay_says_so() {
        // As `appa replay --json` 0.37 prints them.
        let call = |got: &str, outcome: &str| {
            format!(
                r#"{{"file":"t.appa","line":1,"tool":"host/claude-code/Bash","check":"authority hitl","got":"{got}","offers":[],"taken":"{got}","outcome":"{outcome}","detail":null}}"#
            )
        };
        let end = |ok, failed, cannot| {
            format!(r#"{{"summary":{{"ok":{ok},"failed":{failed},"cannot_run":{cannot}}}}}"#)
        };
        let passed = format!("{}\n{}\n", call("authority hitl", "passed"), end(1, 0, 0));
        assert_eq!(verdict(&passed, ""), Verdict::Passed);
        let failed = format!("{}\n{}\n", call("allow", "failed"), end(0, 1, 0));
        assert_eq!(
            verdict(&failed, ""),
            Verdict::Failed("host/claude-code/Bash allow (failed)".into())
        );
        let broken = verdict("", "appa replay: unknown key");
        assert_eq!(
            broken,
            Verdict::CannotRun("appa replay: unknown key".into())
        );
    }
}
