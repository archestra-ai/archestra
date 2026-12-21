//! A scripted model and a synthetic home for it (feature `fake-model`): a whole local run with
//! no network and no spend, for the tests of the programs that embed one. The same script as
//! `tests/fixture.rs`, made to stand on its own: it reads the entry ids from the Grouper's prompt
//! and the turn from the conversation, so it keeps no state between calls.
//!
//! Over `seed`'s home it gives two insights from two sessions in one repository: the repository
//! scope routes the first to the repository's AGENTS.md and leaves the second to the person's own
//! setup, which routes it to `~/.claude/CLAUDE.md`.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use nocturne_core::{AgentScope, curator_agent_system_prompt, pipeline::Submission};
use nocturne_curator_agent::ipc::{WireMessage, WireToolCall};
use serde_json::{Value, json};

use crate::llm::{ChatReply, ChatRequest, LlmError, Stage, Usage};
use crate::local::today;

/// The sessions `seed` writes, which the script cites.
pub const SESSIONS: [&str; 2] = ["nocturne-demo-a", "nocturne-demo-b"];

/// The models the scripted model lists, for the model selects of the settings: any id runs.
pub const MODELS: [&str; 4] = [
    "example/curator-model",
    "example/grouper-model",
    "example/miner-model",
    "example/other-model",
];
/// The line the repository proposal adds to AGENTS.md.
pub const REPO_LINE: &str =
    "- Run the suite with `DEMO_STRICT_MODE=1`: it fails fast on flaky mocks.";
/// The line the personal proposal adds to `~/.claude/CLAUDE.md`.
pub const PERSONAL_LINE: &str = "- Before a rerun, set `DEMO_STRICT_MODE=1` in your shell.";

#[derive(Clone, Debug, Default)]
pub struct FakeOptions {
    /// How long each call takes, so a run can be stopped midway.
    pub delay: Duration,
}

pub struct FakeModel {
    options: FakeOptions,
}

/// What `seed` wrote.
#[derive(Clone, Debug)]
pub struct Seed {
    /// The repository checkout the sessions ran in.
    pub repo: PathBuf,
    /// The session folder.
    pub sessions_dir: PathBuf,
}

/// Writes two synthetic Claude Code sessions, the repository they ran in (a git checkout of
/// `github.com/acme/nocturne-demo`, with no network), and `~/.claude/CLAUDE.md`, under `home`.
pub fn seed(home: &Path) -> std::io::Result<Seed> {
    let repo = home.join("code/nocturne-demo");
    std::fs::create_dir_all(repo.join("scripts"))?;
    std::fs::write(repo.join("AGENTS.md"), "# Demo\n\n- Use pnpm.\n")?;
    std::fs::write(repo.join("README.md"), "# Demo\n\nRun `pnpm test`.\n")?;
    std::fs::write(
        repo.join("scripts/test.sh"),
        "#!/bin/sh\nDEMO_STRICT_MODE=${DEMO_STRICT_MODE:-0} pnpm test\n",
    )?;
    if !repo.join(".git").exists() {
        git(&repo, &["init", "--quiet"])?;
        git(
            &repo,
            &[
                "remote",
                "add",
                "origin",
                "https://github.com/acme/nocturne-demo.git",
            ],
        )?;
        git(&repo, &["add", "."])?;
        git(&repo, &["commit", "--quiet", "-m", "init"])?;
    }
    let repo = repo.canonicalize()?;
    let sessions_dir = home.join(".claude/projects");
    let project = sessions_dir.join("-code-nocturne-demo");
    std::fs::create_dir_all(&project)?;
    let now = today();
    for (n, session) in SESSIONS.iter().enumerate() {
        let day = now.minus(u32::try_from(n + 1).unwrap_or(1)).to_string();
        std::fs::write(
            project.join(format!("{session}.jsonl")),
            session_text(&repo, &day),
        )?;
    }
    let claude = home.join(".claude/CLAUDE.md");
    if !claude.exists() {
        std::fs::write(&claude, "# Notes\n")?;
        // A fixed time, so what a resolve of it shows is the same on every run.
        std::fs::File::options()
            .write(true)
            .open(&claude)?
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_765_000_000))?;
    }
    Ok(Seed { repo, sessions_dir })
}

fn git(dir: &Path, args: &[&str]) -> std::io::Result<()> {
    let status = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .status()?;
    match status.success() {
        true => Ok(()),
        false => Err(std::io::Error::other(format!("git {args:?} failed"))),
    }
}

/// Two prompts five minutes apart, in `cwd`, on `day`.
fn session_text(cwd: &Path, day: &str) -> String {
    let line = |kind: &str, time: &str, content: Value| {
        json!({
            "type": kind,
            "cwd": cwd,
            "timestamp": format!("{day}T{time}Z"),
            "message": {"role": kind, "content": content},
        })
        .to_string()
    };
    let lines = [
        line("user", "10:00:00", json!("run the tests")),
        line(
            "assistant",
            "10:01:00",
            json!([{"type": "text", "text": "They pass."}]),
        ),
        line(
            "user",
            "10:05:00",
            json!("no, use strict mode, the mocks are flaky"),
        ),
        line(
            "assistant",
            "10:06:00",
            json!([{"type": "text", "text": "Rerun strict."}]),
        ),
    ];
    lines.join("\n") + "\n"
}

fn reply(content: &str, tool_calls: Vec<WireToolCall>) -> ChatReply {
    ChatReply {
        truncated: false,
        content: content.to_owned(),
        tool_calls,
        usage: Usage {
            input_tokens: 100,
            output_tokens: 10,
            cached_input_tokens: 0,
            cache_write_tokens: 0,
            cost_usd: Some(0.001),
        },
    }
}

fn call(id: &str, name: &str, arguments: Value) -> WireToolCall {
    WireToolCall {
        id: id.to_owned(),
        name: name.to_owned(),
        arguments: match arguments {
            Value::Object(arguments) => arguments,
            _ => serde_json::Map::new(),
        },
    }
}

fn resolve(id: &str, target: Value) -> WireToolCall {
    call(
        id,
        "resolve_target",
        json!({"target": target, "citations": SESSIONS}),
    )
}

fn submit(id: &str, insight: &str, target: Value, line: &str) -> WireToolCall {
    call(
        id,
        "submit_proposal",
        json!({
            "insight_ids": [insight],
            "change": "rule",
            "target": target,
            "edits": [{"old": "", "new": format!("{line}\n")}],
            "citations": SESSIONS,
            "grounding": [{"kind": "env", "value": "DEMO_STRICT_MODE"}],
            "rationale": "Both sessions reran the suite in strict mode by hand.",
        }),
    )
}

/// Every rendered entry handle in the prompt, in order, each once.
fn entry_ids(text: &str) -> Vec<String> {
    let mut ids = Vec::new();
    for line in text.lines() {
        let Some(id) = line
            .trim_start()
            .strip_prefix("- ")
            .and_then(|s| s.split_once(" | "))
            .map(|(id, _)| id)
        else {
            continue;
        };
        let Some((_, suffix)) = id.rsplit_once(':') else {
            continue;
        };
        let Some(number) = suffix.strip_prefix(['p', 't']) else {
            continue;
        };
        if !number.is_empty()
            && number.bytes().all(|b| b.is_ascii_digit())
            && !ids.iter().any(|known| known == id)
        {
            ids.push(id.to_owned());
        }
    }
    ids
}

impl FakeModel {
    pub fn new(options: FakeOptions) -> Self {
        Self { options }
    }

    pub async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        tokio::time::sleep(self.options.delay).await;
        Ok(match stage {
            Stage::Miner => reply(
                r#"{"tasks": [], "problems": [
                  {"id": "p0", "what": "ran the suite without strict mode", "quote": "use strict mode", "skill": "", "needed": "set DEMO_STRICT_MODE=1"},
                  {"id": "p1", "what": "reran by hand after flaky mocks", "quote": "the mocks are flaky", "skill": "", "needed": "DEMO_STRICT_MODE in the shell"}
                ]}"#,
                vec![],
            ),
            Stage::Grouper => {
                let prompt: String = request
                    .messages
                    .iter()
                    .filter_map(|m| match m {
                        WireMessage::User { content } => Some(content.as_str()),
                        _ => None,
                    })
                    .collect();
                let ids = entry_ids(&prompt);
                let of = |kind: &str| -> Vec<&String> {
                    ids.iter().filter(|id| id.ends_with(kind)).collect()
                };
                let (first, second) = (of(":p0"), of(":p1"));
                reply(
                    &json!({"into": [], "new": [
                        {
                            "kind": "problem",
                            "what": "tests need strict mode",
                            "description": "The suite passes without strict mode; strict mode finds the flaky mocks.",
                            "quotes": first.first().map(|q| vec![q]).unwrap_or_default(),
                            "ids": first,
                        },
                        {
                            "kind": "problem",
                            "what": "strict mode is set by hand",
                            "description": "Each rerun sets the strict flag by hand.",
                            "quotes": second.first().map(|q| vec![q]).unwrap_or_default(),
                            "ids": second,
                        },
                    ]})
                    .to_string(),
                    vec![],
                )
            }
            Stage::Curator => {
                let personal = matches!(
                    request.messages.first(),
                    Some(WireMessage::System { content })
                        if *content == curator_agent_system_prompt(AgentScope::Personal)
                );
                let turn = request
                    .messages
                    .iter()
                    .filter(|m| matches!(m, WireMessage::Assistant { .. }))
                    .count();
                let repo_file = json!({"kind": "repo_file", "rel_path": "AGENTS.md"});
                let rule = json!({"kind": "personal_rule"});
                let next = match (personal, turn) {
                    (false, 0) => resolve("r1", repo_file),
                    (false, 1) => submit("r2", "I001", repo_file, REPO_LINE),
                    (true, 0) => resolve("p1", rule),
                    (true, 1) => submit("p2", "I002", rule, PERSONAL_LINE),
                    _ => {
                        let mut skipped = Vec::new();
                        if !personal {
                            skipped.push(json!({
                                "insight_id": "I002",
                                "category": "no_matching_sink",
                                "detail": "no repository file carries a habit of one shell",
                            }));
                        }
                        // An unchanged rerun still curates active insights. Account
                        // for a duplicate explicitly, just as a live agent must.
                        if request.messages.iter().any(|m| matches!(m,
                            WireMessage::Tool { name, content, .. }
                                if name == "submit_proposal" && content.contains(Submission::DUPLICATE_REASON)
                        )) {
                            skipped.push(json!({
                                "insight_id": if personal { "I002" } else { "I001" },
                                "category": "already_covered",
                                "detail": "an earlier proposal covers this exact change",
                            }));
                        }
                        call(
                            if personal { "p3" } else { "r3" },
                            "finish_curation",
                            json!({"skipped": skipped}),
                        )
                    }
                };
                reply("", vec![next])
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_grouper_prompt_s_entry_ids_are_found_once_each() {
        let prompt = "- sess-a:p0 | date | demo\n- sess-a~2:t3 | date | demo\n- sess-a:p0 | again\n- sess-a:x0 | invalid";
        assert_eq!(entry_ids(prompt), ["sess-a:p0", "sess-a~2:t3"]);
    }
}
