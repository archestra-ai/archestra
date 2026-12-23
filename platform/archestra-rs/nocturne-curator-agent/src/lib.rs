//! The Nocturne's agentic Curator for one scope: a nitpicker agent with read-only repo tools whose
//! only way out is the host's Unix socket. Model turns go to the host's `nocturneChatTurn`;
//! proposals go through the host tools `resolve_target`/`submit_proposal`; stdout carries only the
//! insights it skipped.

#[cfg(feature = "claude")]
pub mod claude;
pub mod ipc;
#[cfg(feature = "claude")]
mod mcp;
mod model_args;
mod relay;
mod tools;

use std::collections::BTreeSet;
use std::num::NonZeroU64;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nitpicker_agent::AgentBuilder;
use nitpicker_agent::agent::add_spawn_subagent_tool;
use nitpicker_agent::llm::CacheBreakpoints;
use nocturne_core::CURATOR_SUBAGENT;
use serde::Serialize;
use serde_json::Value;

use crate::ipc::{
    CuratorInput, CuratorOutput, EVIDENCE_ROOT, InsightBrief, JsonObject, MergedProposal,
    PendingProposal, RunProposal,
};
use crate::relay::{HostLink, RelayClient, StopReason, lock};
use crate::tools::{Checkout, CommitSha, FINISH_TOOL, InsightSummary, build_tools};

/// A turn whose prompt reaches this many tokens summarizes the conversation first: the brief is not
/// capped, so a large scope grows its history instead.
pub const MAX_COMPACT_THRESHOLD_TOKENS: u64 = 256_000;

/// Room a turn needs above the threshold: the answer itself plus one more round of tool output.
pub const COMPACT_RESERVE_TOKENS: u64 = 64_000;

/// `min(256k, window - reserve)`. A window too small to leave the reserve compacts at half of it;
/// an unknown window gets the cap.
pub fn compact_threshold(context_window: Option<u64>) -> NonZeroU64 {
    let tokens = match context_window {
        None => MAX_COMPACT_THRESHOLD_TOKENS,
        Some(window) if window > 2 * COMPACT_RESERVE_TOKENS => {
            (window - COMPACT_RESERVE_TOKENS).min(MAX_COMPACT_THRESHOLD_TOKENS)
        }
        Some(window) => window / 2,
    };
    NonZeroU64::new(tokens).unwrap_or(NonZeroU64::MIN)
}

#[derive(Debug, thiserror::Error)]
pub enum CuratorError {
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("the agent failed: {0:#}")]
    Agent(eyre::Report),
    #[error("the host failed: {0}")]
    Host(String),
    #[error("the agent accounted for no insight in {0}s")]
    Stalled(u64),
    #[error("the agent ended without calling {FINISH_TOOL}")]
    NoResult,
    #[error("the agent looped on {FINISH_TOOL} without progress: {0}")]
    FinishLoop(String),
}

/// What the model is told about its scope, rendered as the first user message. The system prompt
/// is the host's.
#[derive(Serialize)]
struct Brief<'a> {
    canonical_repo: Option<&'a str>,
    commit_sha: Option<&'a str>,
    repo_checkout: bool,
    /// Left out when there is none, so a scope without evidence keeps its first message.
    #[serde(skip_serializing_if = "Option::is_none")]
    evidence_root: Option<&'a str>,
    corpus_stats: &'a JsonObject,
    /// Left out for a subagent: its task names those it works on, and the evidence lists all.
    #[serde(skip_serializing_if = "Option::is_none")]
    insights: Option<&'a [InsightBrief]>,
    budgets: &'a JsonObject,
    rejected_feedback: &'a [Value],
    dismissed_insight_keys: &'a [String],
    merged_proposals: &'a [MergedProposal],
    #[serde(skip_serializing_if = "<[RunProposal]>::is_empty")]
    run_proposals: &'a [RunProposal],
    #[serde(skip_serializing_if = "<[PendingProposal]>::is_empty")]
    pending_proposals: &'a [PendingProposal],
    /// Left out when there is none: every repository scope's brief.
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    repo_skill_names: &'a [String],
    /// Left out when nobody wrote any, so a brief without steering reads as it did before.
    #[serde(skip_serializing_if = "Option::is_none")]
    steering: Option<Steering>,
}

/// People's steering, quoted as data in its own field: the prompt frames it as guidance under
/// the sink's rules, and each text is cut to [`STEERING_MAX_CHARS`].
#[derive(Debug, PartialEq, Serialize)]
struct Steering {
    #[serde(skip_serializing_if = "Option::is_none")]
    organization: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    personal: Option<String>,
}

/// The longest steering text the brief quotes, as the backend caps what people write.
pub const STEERING_MAX_CHARS: usize = 4_000;

impl Steering {
    fn of(organization: Option<&str>, personal: Option<&str>) -> Option<Self> {
        let bounded = |text: Option<&str>| {
            let text = text?.trim();
            (!text.is_empty()).then(|| text.chars().take(STEERING_MAX_CHARS).collect())
        };
        match (bounded(organization), bounded(personal)) {
            (None, None) => None,
            (organization, personal) => Some(Self {
                organization,
                personal,
            }),
        }
    }
}

fn checkout(input: &CuratorInput) -> Result<Option<Checkout>, CuratorError> {
    let invalid = |message: String| Err(CuratorError::InvalidInput(message));
    match (&input.repo_root, &input.commit_sha, &input.canonical_repo) {
        (None, _, _) => Ok(None),
        (Some(root), Some(commit), Some(_)) => {
            let commit = CommitSha::parse(commit).map_err(CuratorError::InvalidInput)?;
            let root = root.canonicalize().map_err(|err| {
                CuratorError::InvalidInput(format!("repo_root {}: {err}", root.display()))
            })?;
            match root.is_dir() {
                true => Ok(Some(Checkout { root, commit })),
                false => invalid(format!("repo_root {} is not a directory", root.display())),
            }
        }
        (Some(_), _, _) => invalid("repo_root needs commit_sha and canonical_repo".into()),
    }
}

fn evidence_dir(input: &CuratorInput) -> Result<Option<PathBuf>, CuratorError> {
    let Some(dir) = &input.evidence_dir else {
        return Ok(None);
    };
    let invalid = |message: String| Err(CuratorError::InvalidInput(message));
    if !dir.is_absolute() {
        return invalid(format!("evidence_dir {} must be absolute", dir.display()));
    }
    let dir = dir.canonicalize().map_err(|err| {
        CuratorError::InvalidInput(format!("evidence_dir {}: {err}", dir.display()))
    })?;
    match dir.is_dir() {
        true => Ok(Some(dir)),
        false => invalid(format!("evidence_dir {} is not a directory", dir.display())),
    }
}

struct Validated {
    checkout: Option<Checkout>,
    evidence_dir: Option<PathBuf>,
    insights: Vec<InsightSummary>,
}

fn validate(input: &CuratorInput) -> Result<Validated, CuratorError> {
    let invalid = |message: &str| Err(CuratorError::InvalidInput(message.to_owned()));
    if !input.socket_path.is_absolute() {
        return invalid("socket_path must be absolute");
    }
    if input.token.is_empty() {
        return invalid("token is empty");
    }
    if input.model.is_empty() || input.system_prompt.is_empty() {
        return invalid("model and system_prompt are required");
    }
    // A repository scope's brief is shared with its whole team.
    if input.canonical_repo.is_some() && input.personal_instructions.is_some() {
        return invalid("personal_instructions is for a personal scope only");
    }
    let mut ids = BTreeSet::new();
    let mut insights = Vec::with_capacity(input.insights.len());
    for insight in &input.insights {
        if !ids.insert(insight.insight_id.clone()) {
            return invalid("insight ids must be unique");
        }
        insights.push(InsightSummary {
            insight_id: insight.insight_id.clone(),
            weight: insight.detail.get("weight").and_then(Value::as_f64),
            what: insight
                .detail
                .get("what")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned(),
            evidence_file: insight
                .detail
                .get("evidence_file")
                .and_then(Value::as_str)
                .map(str::to_owned),
        });
    }
    Ok(Validated {
        checkout: checkout(input)?,
        evidence_dir: evidence_dir(input)?,
        insights,
    })
}

/// What a run of the agent starts from, whoever runs its turns: its tools, its first message and
/// the folder its tools are given.
struct Prepared {
    link: Arc<HostLink>,
    result: Arc<Mutex<Option<CuratorOutput>>>,
    tools: tools::ToolMap,
    message: String,
    /// What a subagent is told besides its task.
    subagent_prompt: String,
    work_dir: PathBuf,
}

fn prepare(input: &CuratorInput) -> Result<Prepared, CuratorError> {
    let Validated {
        checkout,
        evidence_dir,
        insights,
    } = validate(input)?;
    let link = Arc::new(HostLink::new(
        input.socket_path.clone(),
        input.token.clone(),
    ));
    let result = Arc::new(Mutex::new(None));
    let tools = build_tools(
        checkout.as_ref(),
        evidence_dir.as_deref(),
        &link,
        insights,
        &input.pending_proposals,
        input.max_turns.get(),
        Arc::clone(&result),
    );
    let mut brief = Brief {
        canonical_repo: input.canonical_repo.as_deref(),
        commit_sha: input.commit_sha.as_deref(),
        repo_checkout: checkout.is_some(),
        evidence_root: evidence_dir.as_ref().map(|_| EVIDENCE_ROOT),
        corpus_stats: &input.corpus_stats,
        insights: Some(&input.insights),
        budgets: &input.budgets,
        rejected_feedback: &input.rejected_feedback,
        dismissed_insight_keys: &input.dismissed_insight_keys,
        merged_proposals: &input.merged_proposals,
        run_proposals: &input.run_proposals,
        pending_proposals: &input.pending_proposals,
        repo_skill_names: &input.repo_skill_names,
        steering: Steering::of(
            input.org_instructions.as_deref(),
            input.personal_instructions.as_deref(),
        ),
    };
    let message = shown(&brief)?;
    brief.insights = None;
    let subagent_prompt = format!(
        "{}\n\n{CURATOR_SUBAGENT}\n\n{}",
        input.system_prompt,
        shown(&brief)?
    );
    // No tool reads the work dir (file tools resolve against their own roots); nitpicker still
    // wants one.
    let work_dir: PathBuf = checkout
        .as_ref()
        .map_or_else(|| PathBuf::from("/"), |checkout| checkout.root.clone());
    Ok(Prepared {
        link,
        result,
        tools,
        message,
        subagent_prompt,
        work_dir,
    })
}

fn shown(brief: &Brief<'_>) -> Result<String, CuratorError> {
    let json = serde_json::to_string_pretty(brief).map_err(|e| CuratorError::Agent(e.into()))?;
    Ok(format!("Curation input:\n```json\n{json}\n```"))
}

pub async fn run(input: CuratorInput) -> Result<CuratorOutput, CuratorError> {
    let Prepared {
        link,
        result,
        mut tools,
        message,
        subagent_prompt,
        work_dir,
    } = prepare(&input)?;
    add_spawn_subagent_tool(&mut tools);
    let mut config = AgentBuilder::new(
        "nocturne-curator",
        input.model,
        input.system_prompt,
        Arc::new(RelayClient::new(Arc::clone(&link))),
    )
    .subagent_system_prompt(subagent_prompt)
    .max_turns(input.max_turns.get())
    // Each turn extends the last one's prefix; nitpicker's summaries go unmarked.
    .cache_breakpoints(CacheBreakpoints::SystemAndLast)
    .compact_threshold(compact_threshold(input.context_window_tokens.map(NonZeroU64::get)).get())
    .build();
    config.terminal_tools = vec![FINISH_TOOL.to_owned()];

    let limit = Duration::from_secs(input.timeout_secs.get());
    let outcome = tokio::select! {
        ended = nitpicker_agent::agent::run_agent(config, &message, &tools, Path::new(&work_dir)) => Some(ended),
        () = link.stalled(limit) => None,
    };
    if let Some(stop) = link.stop_reason() {
        return Err(match stop {
            StopReason::Host(fatal) => CuratorError::Host(fatal),
            StopReason::FinishLoop(detail) => CuratorError::FinishLoop(detail),
        });
    }
    match outcome {
        None => Err(CuratorError::Stalled(input.timeout_secs.get())),
        Some(Err(report)) => Err(CuratorError::Agent(report)),
        Some(Ok(_)) => lock(&result).take().ok_or(CuratorError::NoResult),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compaction_threshold_leaves_the_reserve_and_never_passes_the_cap() {
        let at = |window| compact_threshold(window).get();
        assert_eq!(at(None), MAX_COMPACT_THRESHOLD_TOKENS);
        assert_eq!(at(Some(1_000_000)), MAX_COMPACT_THRESHOLD_TOKENS);
        assert_eq!(at(Some(200_000)), 200_000 - COMPACT_RESERVE_TOKENS);
        assert_eq!(at(Some(100_000)), 50_000);
        assert_eq!(at(Some(0)), 1);
    }

    fn input(org: Option<&str>, personal: Option<&str>, repo: Option<&str>) -> CuratorInput {
        serde_json::from_value(serde_json::json!({
            "socket_path": "/run/relay.sock",
            "token": "t",
            "canonical_repo": repo,
            "commit_sha": null,
            "corpus_stats": {},
            "insights": [],
            "budgets": {},
            "rejected_feedback": [],
            "dismissed_insight_keys": [],
            "merged_proposals": [],
            "org_instructions": org,
            "personal_instructions": personal,
            "system_prompt": "s",
            "model": "m",
            "context_window_tokens": null,
        }))
        .unwrap()
    }

    #[test]
    fn steering_is_left_out_when_blank_and_cut_to_its_bound() {
        assert_eq!(Steering::of(None, Some("  ")), None);
        let long = "é".repeat(STEERING_MAX_CHARS + 10);
        let steering = Steering::of(Some(&long), Some(" keep CI fast ")).unwrap();
        assert_eq!(
            steering.organization.map(|t| t.chars().count()),
            Some(STEERING_MAX_CHARS)
        );
        assert_eq!(steering.personal.as_deref(), Some("keep CI fast"));
    }

    #[test]
    fn a_repository_scope_takes_no_personal_steering() {
        let repo = Some("github.com/acme/app");
        assert!(validate(&input(Some("org"), None, repo)).is_ok());
        assert!(matches!(
            validate(&input(Some("org"), Some("mine"), repo)),
            Err(CuratorError::InvalidInput(_))
        ));
        assert!(validate(&input(Some("org"), Some("mine"), None)).is_ok());
    }
}
