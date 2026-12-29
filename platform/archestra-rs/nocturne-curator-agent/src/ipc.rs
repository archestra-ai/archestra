//! The wire contract between the backend worker and this binary; the backend mirrors these types.
//!
//! - stdin: one [`CuratorInput`] (snake_case). stdout: one [`CuratorOutput`] on success, nothing
//!   otherwise.
//! - The Unix socket: one newline-terminated JSON request and one newline-terminated JSON reply per
//!   connection (camelCase). A request is a [`ChatTurnRequest`] or a [`HostToolRequest`]; a reply
//!   is the success shape, or an [`ErrorReply`].

use std::fmt;
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::PathBuf;

use nitpicker_agent::llm::CacheBreakpoints;
pub use nocturne_core::corpus::PieceKey;
pub use nocturne_core::host_tools::{
    AgentFileEdits as FileEdits, AgentTarget as TargetRef, EditPart, ResolveTargetArgs,
    ResolveTargetResult, SubmitProposalArgs, SubmitProposalResult,
};
pub use nocturne_core::outcome::{RunProposal, SkipReason, Skipped};
pub use nocturne_core::partition::InsightId;
pub use nocturne_core::pending::PendingProposal;
pub use nocturne_core::sink::{
    ChangeKind as Change, Grounding, GroundingKind, HandoffBrief, HandoffOwner, Removal,
    RemovalReason, SkillReference,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub type JsonObject = Map<String, Value>;

/// The virtual root the agent's file tools read [`CuratorInput::evidence_dir`] under: a path
/// that is exactly this or starts with it and `/` resolves inside the evidence dir.
pub const EVIDENCE_ROOT: &str = "/evidence";

/// The per-run secret the relay checks on every frame. Debug never prints it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct BearerToken(String);

impl BearerToken {
    pub fn new(token: String) -> Self {
        Self(token)
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

impl fmt::Debug for BearerToken {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("BearerToken(..)")
    }
}

// ---------------------------------------------------------------------------------------------
// stdin / stdout

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct CuratorInput {
    pub socket_path: PathBuf,
    pub token: BearerToken,
    /// `None` for a personal scope that spans no single repo.
    pub canonical_repo: Option<String>,
    pub commit_sha: Option<String>,
    /// The read-only checkout at `commit_sha`. `None` runs the agent without repo tools.
    pub repo_root: Option<PathBuf>,
    /// An existing host dir of per-insight evidence files, read-only, shown to the agent as
    /// [`EVIDENCE_ROOT`].
    pub evidence_dir: Option<PathBuf>,
    // The next fields are context for the model. Their schema is owned by the host (nocturne-core
    // builds them); this binary forwards them verbatim and only needs each insight's id.
    pub corpus_stats: JsonObject,
    pub insights: Vec<InsightBrief>,
    pub budgets: JsonObject,
    pub rejected_feedback: Vec<Value>,
    pub dismissed_insight_keys: Vec<String>,
    /// Earlier proposals of this scope that landed, so the agent can tell guidance that came too
    /// late from guidance that did not work.
    pub merged_proposals: Vec<MergedProposal>,
    /// A personal scope's only: what this run's repository scopes already proposed that reaches
    /// its person. Never another person's own proposals.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub run_proposals: Vec<RunProposal>,
    /// Earlier runs' open proposals of the scope's insights that something changed for since.
    /// The model is told of one only when it skips its insight: shown first, a ready answer is
    /// copied instead of decided on.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub pending_proposals: Vec<PendingProposal>,
    /// A personal scope's only: the names of the repository skills its person already has, which
    /// a new personal skill must not take. Never set for a repository scope, whose brief is
    /// shared.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub repo_skill_names: Vec<String>,
    /// The organization's steering, frozen when the run started. Untrusted text: focus and
    /// preserve guidance, never a rule the sink checks.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub org_instructions: Option<String>,
    /// A personal scope's only: its owner's own steering, frozen with the organization's.
    /// Never set for a repository scope, whose brief is shared.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub personal_instructions: Option<String>,
    pub system_prompt: String,
    pub model: String,
    #[serde(default = "default_max_turns")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub max_turns: NonZeroUsize,
    /// Seconds the agent may go without accounting for one more insight.
    #[serde(default = "default_timeout_secs")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub timeout_secs: NonZeroU64,
    /// The model's context window, `None` when unknown. The agent compacts its history at
    /// [`crate::compact_threshold`] of it; the host keeps the value fixed for the scope, so a
    /// resumed agent compacts at the same turn as the first one did.
    pub context_window_tokens: Option<NonZeroU64>,
}

/// A proposal that landed: its pull request merged, or its change applied on the person's
/// computer and not undone. The excerpt is the Curator's own rationale, not the text that landed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(rename = "CuratorMergedProposal")
)]
#[serde(deny_unknown_fields)]
pub struct MergedProposal {
    pub change: Change,
    /// The file it changed; `None` for a handoff.
    pub path: Option<String>,
    /// When it landed, as an ISO 8601 time.
    pub merged_at: String,
    pub rationale_excerpt: String,
}

fn default_max_turns() -> NonZeroUsize {
    NonZeroUsize::new(200).expect("200 is non-zero")
}

fn default_timeout_secs() -> NonZeroU64 {
    NonZeroU64::new(1200).expect("1200 is non-zero")
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightBrief {
    pub insight_id: InsightId,
    #[serde(flatten)]
    pub detail: JsonObject,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct CuratorOutput {
    pub skipped: Vec<Skipped>,
}

// ---------------------------------------------------------------------------------------------
// Socket: model turns

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ChatTurnRequest {
    pub token: BearerToken,
    pub lane: AgentLane,
    pub purpose: TurnPurpose,
    /// Where the turn's prompt-cache breakpoints go, as nitpicker chose them for this request.
    #[cfg_attr(feature = "ts", ts(type = r#""none" | "system" | "system_and_last""#))]
    pub cache: CacheBreakpoints,
    pub messages: Vec<WireMessage>,
    pub tools: Vec<WireTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<WireToolChoice>,
}

/// One conversation of the scope's run: the agent's own (`main`), or a subagent's, named after the
/// one that spawned it (`main.2` is its second). Turns of a conversation come one after another,
/// those of several at once.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct AgentLane(String);

impl AgentLane {
    pub fn main() -> Self {
        Self("main".to_owned())
    }

    pub fn is_main(&self) -> bool {
        self.0 == "main"
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    /// The lane of its `nth` subagent, from 1.
    pub fn child(&self, nth: usize) -> Self {
        Self(format!("{}.{nth}", self.0))
    }
}

/// What a model turn is for. A failed compaction turn does not end the run: the agent goes on
/// with its history uncompacted.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "lowercase")]
pub enum TurnPurpose {
    Agent,
    Compaction,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "role", rename_all = "lowercase", deny_unknown_fields)]
pub enum WireMessage {
    System {
        content: String,
    },
    User {
        content: String,
    },
    Assistant {
        content: String,
        #[serde(rename = "toolCalls")]
        tool_calls: Vec<WireToolCall>,
    },
    Tool {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        name: String,
        content: String,
        #[serde(rename = "isError")]
        is_error: bool,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct WireToolCall {
    pub id: String,
    pub name: String,
    pub arguments: JsonObject,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct WireTool {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum WireToolChoice {
    Auto,
    None,
    Required,
    /// Only these tools.
    Tools {
        names: Vec<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatTurnReply {
    pub content: String,
    pub tool_calls: Vec<WireToolCall>,
    pub usage: WireUsage,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub cached_input_tokens: u64,
}

// ---------------------------------------------------------------------------------------------
// Socket: host tools

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum HostToolName {
    ResolveTarget,
    SubmitProposal,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct HostToolRequest<A> {
    pub token: BearerToken,
    pub host_tool: HostToolName,
    pub args: A,
    /// The conversation whose latest turn made the call.
    pub lane: AgentLane,
    /// The model's id for the call; the host keys its receipts on it.
    pub tool_call_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct HostToolReply<R> {
    pub result: R,
}

/// The reply to any socket request the host could not serve; it ends the agent's run.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ErrorReply {
    pub error: String,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn valid_input() -> Value {
        json!({
            "socket_path": "/run/nocturne/relay.sock",
            "token": "secret",
            "canonical_repo": "github.com/acme/app",
            "commit_sha": "0123456789abcdef0123456789abcdef01234567",
            "repo_root": "/work/checkout",
            "corpus_stats": {"n": 12, "m": 3},
            "insights": [{"insight_id": "i-1", "title": "flaky test", "pieces": ["p1"]}],
            "budgets": {"team_people": 2},
            "rejected_feedback": [],
            "dismissed_insight_keys": ["k1"],
            "merged_proposals": [{"change": "rule", "path": "AGENTS.md", "merged_at": "2026-12-01T10:00:00Z", "rationale_excerpt": "r"}],
            "system_prompt": "curate",
            "model": "m",
        })
    }

    #[test]
    fn decodes_valid_input_with_defaults() {
        let input: CuratorInput = serde_json::from_value(valid_input()).unwrap();
        assert_eq!(input.max_turns.get(), 200);
        assert_eq!(input.timeout_secs.get(), 1200);
        assert!(input.evidence_dir.is_none());
        assert_eq!(input.insights[0].insight_id, InsightId("i-1".into()));
        assert_eq!(input.insights[0].detail["title"], "flaky test");
    }

    #[test]
    fn decodes_personal_scope_without_repo() {
        let mut value = valid_input();
        let object = value.as_object_mut().unwrap();
        object.remove("repo_root");
        object.insert("canonical_repo".into(), Value::Null);
        object.insert("commit_sha".into(), Value::Null);
        object.insert("max_turns".into(), json!(5));
        let input: CuratorInput = serde_json::from_value(value).unwrap();
        assert!(input.repo_root.is_none());
        assert_eq!(input.max_turns.get(), 5);
    }

    #[test]
    fn rejects_unknown_input_field() {
        let mut value = valid_input();
        value["proposals"] = json!([]);
        let err = serde_json::from_value::<CuratorInput>(value).unwrap_err();
        assert!(
            err.to_string().contains("unknown field `proposals`"),
            "{err}"
        );
    }

    #[test]
    fn rejects_zero_turns() {
        let mut value = valid_input();
        value["max_turns"] = json!(0);
        assert!(serde_json::from_value::<CuratorInput>(value).is_err());
    }

    #[test]
    fn output_rejects_unknown_fields() {
        let ok: CuratorOutput = serde_json::from_value(json!({"skipped": [
            {"insight_id": "i", "category": "no_matching_sink", "detail": "d"}
        ]}))
        .unwrap();
        assert_eq!(ok.skipped[0].category, SkipReason::NoMatchingSink);
        for skipped in [
            json!({"insight_id": "i", "category": "boring", "detail": "d"}),
            json!({"insight_id": "i", "reason": "r"}),
            json!({"insight_id": "i", "category": "dismissed"}),
        ] {
            assert!(
                serde_json::from_value::<CuratorOutput>(json!({"skipped": [skipped]})).is_err()
            );
        }
        assert!(
            serde_json::from_value::<CuratorOutput>(json!({"skipped": [], "proposals": []}))
                .is_err()
        );
    }

    #[test]
    fn host_tool_args_are_strict() {
        let args: ResolveTargetArgs = serde_json::from_value(
            json!({"target": {"kind": "repo_file", "rel_path": "AGENTS.md"}, "citations": ["p1"]}),
        )
        .unwrap();
        assert_eq!(
            args.target,
            TargetRef::RepoFile {
                rel_path: "AGENTS.md".into()
            }
        );
        assert!(
            serde_json::from_value::<ResolveTargetArgs>(json!({
                "target": {"kind": "repo_file", "rel_path": "a", "repo": "x"},
                "citations": []
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ResolveTargetResult>(
                json!({"status": "abstain", "reason": "r", "extra": 1})
            )
            .is_err()
        );
    }

    #[test]
    fn a_turn_frame_carries_its_cache_breakpoints() {
        let frame = json!({
            "token": "t",
            "lane": "main",
            "purpose": "agent",
            "cache": "system_and_last",
            "messages": [{"role": "user", "content": "brief"}],
            "tools": [],
        });
        let request: ChatTurnRequest = serde_json::from_value(frame.clone()).unwrap();
        assert_eq!(request.cache, CacheBreakpoints::SystemAndLast);
        assert_eq!(serde_json::to_value(&request).unwrap(), frame);
        let mut unknown = frame.clone();
        unknown["cache"] = json!("conversation");
        assert!(serde_json::from_value::<ChatTurnRequest>(unknown).is_err());
        let mut missing = frame;
        missing.as_object_mut().unwrap().remove("cache");
        assert!(serde_json::from_value::<ChatTurnRequest>(missing).is_err());
    }

    #[test]
    fn submit_args_take_optional_skill_references() {
        let base = json!({
            "insight_ids": ["i-1"],
            "change": "new_skill",
            "target": {"kind": "repo_skill", "skill_path": ".agents/skills/deploy"},
            "edits": [{"old": "", "new": "# Deploy\n"}],
            "citations": ["p1"],
            "grounding": [{"kind": "command", "value": "make deploy"}],
            "rationale": "r",
        });
        let without: SubmitProposalArgs = serde_json::from_value(base.clone()).unwrap();
        assert!(without.references.is_empty());
        let mut with = base;
        with["references"] = json!([{"file": "rollback.md", "text": "Roll back with make undo."}]);
        let args: SubmitProposalArgs = serde_json::from_value(with.clone()).unwrap();
        assert_eq!(args.references[0].file, "rollback.md");
        with["references"][0]["path"] = json!("x");
        assert!(serde_json::from_value::<SubmitProposalArgs>(with).is_err());
    }

    #[test]
    fn submit_args_take_additional_files_and_a_handoff_brief() {
        let setup: SubmitProposalArgs = serde_json::from_value(json!({
            "insight_ids": ["i-1"],
            "change": "setup",
            "target": {"kind": "repo_file", "rel_path": ".github/workflows/ci.yml"},
            "edits": [{"old": "TZ: ''", "new": "TZ: UTC"}],
            "additional_files": [{
                "target": {"kind": "repo_file", "rel_path": "package.json"},
                "edits": [{"old": "\"test\": \"vitest\"", "new": "\"test\": \"TZ=UTC vitest\""}],
            }],
            "citations": ["p1"],
            "grounding": [{"kind": "path", "value": "package.json"}],
            "rationale": "r",
        }))
        .unwrap();
        assert_eq!(setup.additional_files.len(), 1);
        let handoff = json!({
            "insight_ids": ["i-1"],
            "change": "handoff",
            "target": {"kind": "repo_handoff"},
            "edits": [],
            "handoff": {
                "title": "Reviews block merges",
                "owner": "human",
                "problem": "PRs wait two days",
                "recommended_action": "Add a reviewer",
                "done_condition": "A pull request is reviewed within a day",
            },
            "citations": ["p1"],
            "grounding": [{"kind": "evidence", "value": "waits for review"}],
            "rationale": "r",
        });
        let args: SubmitProposalArgs = serde_json::from_value(handoff.clone()).unwrap();
        assert_eq!(args.handoff.map(|h| h.owner), Some(HandoffOwner::Human));
        let mut unknown = handoff;
        unknown["handoff"]["owner"] = json!("robot");
        assert!(serde_json::from_value::<SubmitProposalArgs>(unknown).is_err());
    }

    #[test]
    fn token_is_not_debug_printed() {
        let input: CuratorInput = serde_json::from_value(valid_input()).unwrap();
        assert!(!format!("{input:?}").contains("secret"));
    }
}
