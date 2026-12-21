//! The wire contract between the backend worker and this binary; the backend mirrors these types.
//!
//! - stdin: one [`CuratorInput`] (snake_case). stdout: one [`CuratorOutput`] on success, nothing
//!   otherwise.
//! - The Unix socket: one newline-terminated JSON request and one newline-terminated JSON reply per
//!   connection (camelCase). A request is a [`ChatTurnRequest`] or a [`HostToolRequest`]; a reply
//!   is the success shape, or an [`ErrorReply`].

use std::fmt;
use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::PathBuf;

use nitpicker_agent::llm::CacheBreakpoints;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub type JsonObject = Map<String, Value>;

/// The virtual root the agent's file tools read [`CuratorInput::evidence_dir`] under: a path
/// that is exactly this or starts with it and `/` resolves inside the evidence dir.
pub const EVIDENCE_ROOT: &str = "/evidence";

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorInsightId"))]
#[serde(transparent)]
pub struct InsightId(pub String);

/// A cited evidence piece, as the host keys it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorPieceKey"))]
#[serde(transparent)]
pub struct PieceKey(pub String);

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

/// A nullable field the wire requires is read with `Option::deserialize`: `null` is `None`, and
/// a peer that leaves it out is refused, not read as `None`.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct CuratorInput {
    pub socket_path: PathBuf,
    pub token: BearerToken,
    /// `None` for a personal scope that spans no single repo.
    #[serde(deserialize_with = "Option::deserialize")]
    pub canonical_repo: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub commit_sha: Option<String>,
    /// The read-only checkout at `commit_sha`. `None` runs the agent without repo tools.
    #[serde(deserialize_with = "Option::deserialize")]
    pub repo_root: Option<PathBuf>,
    /// An existing host dir of per-insight evidence files, read-only, shown to the agent as
    /// [`EVIDENCE_ROOT`].
    #[serde(deserialize_with = "Option::deserialize")]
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
    #[serde(default = "default_timeout_secs")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub timeout_secs: NonZeroU64,
    /// The model's context window, `None` when unknown. The agent compacts its history at
    /// [`crate::compact_threshold`] of it; the host keeps the value fixed for the scope, so a
    /// resumed agent compacts at the same turn as the first one did.
    #[serde(deserialize_with = "Option::deserialize")]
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
    #[serde(deserialize_with = "Option::deserialize")]
    pub path: Option<String>,
    /// When it landed, as an ISO 8601 time.
    pub merged_at: String,
    pub rationale_excerpt: String,
}

fn default_max_turns() -> NonZeroUsize {
    NonZeroUsize::new(200).expect("200 is non-zero")
}

fn default_timeout_secs() -> NonZeroU64 {
    NonZeroU64::new(2400).expect("2400 is non-zero")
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

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct Skipped {
    pub insight_id: InsightId,
    pub category: SkipReason,
    pub detail: String,
}

/// Why an insight got no accepted proposal. Typed so a strong pattern with no sink yet
/// (`no_matching_sink`) stays apart from one the setup already states and from noise.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorSkipReason"))]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    /// The setup already states it.
    AlreadyCovered,
    /// A real pattern, but no target can carry a change for it.
    NoMatchingSink,
    /// No concrete, grounded change would help.
    NotActionable,
    /// Too few people back it for the target it needs.
    InsufficientAudience,
    /// A person dismissed it.
    Dismissed,
}

impl SkipReason {
    /// Every reason, advertised to the model through serde, so the schema spells each value
    /// the way the decoder reads it.
    pub const ALL: [Self; 5] = [
        Self::AlreadyCovered,
        Self::NoMatchingSink,
        Self::NotActionable,
        Self::InsufficientAudience,
        Self::Dismissed,
    ];
}

// ---------------------------------------------------------------------------------------------
// Socket: model turns

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ChatTurnRequest {
    pub token: BearerToken,
    pub purpose: TurnPurpose,
    /// Where the turn's prompt-cache breakpoints go, as nitpicker chose them for this request.
    #[cfg_attr(feature = "ts", ts(type = r#""none" | "system" | "system_and_last""#))]
    pub cache: CacheBreakpoints,
    pub messages: Vec<WireMessage>,
    pub tools: Vec<WireTool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<WireToolChoice>,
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

/// Where a change would land. The host fills in the repo from the scope, and a personal
/// target's owner from the scope or from the one person the citations come from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorTargetRef"))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TargetRef {
    RepoFile {
        rel_path: String,
    },
    RepoSkill {
        skill_path: String,
    },
    PersonalSettings {
        path: String,
    },
    PersonalSkill {
        name: String,
    },
    PersonalRule,
    /// A handoff for the repository's team: no file.
    RepoHandoff,
    /// A handoff for one person alone: no file. The host fills in the owner like a personal
    /// target's.
    PersonalHandoff,
}

/// A resolved file's base, as the host has it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[cfg_attr(feature = "ts", ts(rename = "ResolvedBaseState"))]
#[serde(rename_all = "snake_case")]
pub enum BaseState {
    Existing,
    New,
    Unread,
}

/// The protected lines of a resolved file: a person's marked blocks, markers included, and any
/// passage the host protects. Sorted, disjoint ranges counted from 1, as `read_file` numbers
/// lines, and how many lines they cover.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ProtectedLines {
    pub ranges: Vec<ProtectedRange>,
    pub lines: u32,
}

/// Lines `start..=end`, counted from 1.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ProtectedRange {
    pub start: NonZeroU32,
    pub end: NonZeroU32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ResolveTargetArgs {
    pub target: TargetRef,
    pub citations: Vec<PieceKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResolveTargetResult {
    Resolved {
        destination: String,
        /// Whether the file exists with the text below, does not exist yet, or exists on the
        /// person's computer with text the host has not got.
        base_state: BaseState,
        /// The target's text at the pinned commit; edits anchor on it. `None` for an unread
        /// base: its text is not known, so only appends fit.
        #[serde(deserialize_with = "Option::deserialize")]
        base_text: Option<String>,
        /// `None` for a new or an unread base.
        #[serde(deserialize_with = "Option::deserialize")]
        base_hash: Option<String>,
        /// `T`: estimated tokens of `base_text`; `None` when the text is not known.
        #[serde(deserialize_with = "Option::deserialize")]
        base_tokens: Option<u32>,
        /// `E` in tokens: the ceiling an agent-loaded file grows to; `None` for a script or a
        /// config.
        #[serde(deserialize_with = "Option::deserialize")]
        context_cap_tokens: Option<u32>,
        /// How many tokens the change may insert or rewrite; deletions cost nothing.
        remaining_budget_tokens: u32,
        /// How many tokens the file may grow by, net; deletions in the same change free room.
        /// `None` when it rests on the unknown size of an unread file: its growth is checked
        /// against the file when the change is applied.
        #[serde(deserialize_with = "Option::deserialize")]
        remaining_growth_tokens: Option<u32>,
        /// The lines no edit may touch; `None` when they are not known (an unread file).
        #[serde(deserialize_with = "Option::deserialize")]
        protected: Option<ProtectedLines>,
        /// A personal file's only, when its person's program sent it: when the file last
        /// changed on their computer, as an ISO 8601 time. A hint that they may have changed it
        /// after the evidence, never a reason to reject.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        base_mtime: Option<String>,
    },
    /// A handoff target: a scope, with no file to edit.
    ResolvedScope {
        destination: String,
        budget_tokens: u32,
    },
    Abstain {
        reason: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Rule,
    SkillEdit,
    NewSkill,
    /// A fix for a coding agent to make: a script, a hook, a config, a CI workflow.
    Setup,
    /// Friction no file edit fixes here: a brief for a coding agent or a person.
    Handoff,
}

/// Replace `old` (unique in the base) with `new`; `old` empty appends `new`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct EditPart {
    pub old: String,
    pub new: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum GroundingKind {
    Path,
    Command,
    Script,
    Env,
    Flag,
    Skill,
    Table,
    Route,
    /// A fact the cited sessions show; only a handoff rests on one.
    Evidence,
}

/// A concrete fact of the repo or tool the proposal rests on; the host verifies each one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorGrounding"))]
#[serde(deny_unknown_fields)]
pub struct Grounding {
    pub kind: GroundingKind,
    pub value: String,
}

/// One `references/<file>` of a new skill: detail its compact `SKILL.md` routes to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(rename = "CuratorSkillReference")
)]
#[serde(deny_unknown_fields)]
pub struct SkillReference {
    /// `<name>.md`, placed in the new skill's `references/` folder.
    pub file: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct SubmitProposalArgs {
    pub insight_ids: Vec<InsightId>,
    pub change: Change,
    pub target: TargetRef,
    pub edits: Vec<EditPart>,
    /// Only for a new skill; the host caps each file like the entry point.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<SkillReference>,
    /// Only for a repository setup: more files of the repository, changed together.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_files: Vec<FileEdits>,
    /// Required for a handoff, absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<HandoffBrief>,
    pub citations: Vec<PieceKey>,
    pub grounding: Vec<Grounding>,
    pub rationale: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorFileEdits"))]
#[serde(deny_unknown_fields)]
pub struct FileEdits {
    pub target: TargetRef,
    pub edits: Vec<EditPart>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorHandoffOwner"))]
#[serde(rename_all = "snake_case")]
pub enum HandoffOwner {
    /// Needs code and tests in an agent runtime.
    CodingAgent,
    /// Needs a person's decision: process, reviews, permissions, ownership, external infra.
    Human,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorHandoffBrief"))]
#[serde(deny_unknown_fields)]
pub struct HandoffBrief {
    pub title: String,
    pub owner: HandoffOwner,
    pub problem: String,
    pub recommended_action: String,
    /// What the recipient observes once the problem is gone.
    pub done_condition: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum SubmitProposalResult {
    Accepted { proposal_ref: String },
    Rejected { reason: String },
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
            "evidence_dir": null,
            "corpus_stats": {"n": 12, "m": 3},
            "insights": [{"insight_id": "i-1", "title": "flaky test", "pieces": ["p1"]}],
            "budgets": {"batch_budget_tokens": 40},
            "rejected_feedback": [],
            "dismissed_insight_keys": ["k1"],
            "merged_proposals": [{"change": "rule", "path": "AGENTS.md", "merged_at": "2026-12-01T10:00:00Z", "rationale_excerpt": "r"}],
            "system_prompt": "curate",
            "model": "m",
            "context_window_tokens": null,
        })
    }

    #[test]
    fn decodes_valid_input_with_defaults() {
        let input: CuratorInput = serde_json::from_value(valid_input()).unwrap();
        assert_eq!(input.max_turns.get(), 200);
        assert_eq!(input.timeout_secs.get(), 2400);
        assert!(input.evidence_dir.is_none());
        assert_eq!(input.insights[0].insight_id, InsightId("i-1".into()));
        assert_eq!(input.insights[0].detail["title"], "flaky test");
    }

    #[test]
    fn decodes_personal_scope_without_repo() {
        let mut value = valid_input();
        let object = value.as_object_mut().unwrap();
        object.insert("repo_root".into(), Value::Null);
        object.insert("canonical_repo".into(), Value::Null);
        object.insert("commit_sha".into(), Value::Null);
        object.insert("max_turns".into(), json!(5));
        let input: CuratorInput = serde_json::from_value(value).unwrap();
        assert!(input.repo_root.is_none());
        assert_eq!(input.max_turns.get(), 5);
    }

    #[test]
    fn a_required_nullable_field_may_be_null_but_not_left_out() {
        for field in [
            "canonical_repo",
            "commit_sha",
            "repo_root",
            "evidence_dir",
            "context_window_tokens",
        ] {
            let mut value = valid_input();
            value[field] = Value::Null;
            assert!(
                serde_json::from_value::<CuratorInput>(value.clone()).is_ok(),
                "{field}"
            );
            value.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<CuratorInput>(value).is_err(),
                "{field}"
            );
        }
        let resolved = json!({
            "status": "resolved", "destination": "personal:o:~/.claude/CLAUDE.md",
            "base_state": "unread", "base_text": null, "base_hash": null, "base_tokens": null,
            "context_cap_tokens": null, "remaining_budget_tokens": 10,
            "remaining_growth_tokens": null, "protected": null,
        });
        assert!(serde_json::from_value::<ResolveTargetResult>(resolved.clone()).is_ok());
        for field in [
            "base_text",
            "base_hash",
            "base_tokens",
            "context_cap_tokens",
            "remaining_growth_tokens",
            "protected",
        ] {
            let mut value = resolved.clone();
            value.as_object_mut().unwrap().remove(field);
            assert!(
                serde_json::from_value::<ResolveTargetResult>(value).is_err(),
                "{field}"
            );
        }
        let mut merged = valid_input();
        merged["merged_proposals"][0]["path"] = Value::Null;
        assert!(serde_json::from_value::<CuratorInput>(merged.clone()).is_ok());
        merged["merged_proposals"][0]
            .as_object_mut()
            .unwrap()
            .remove("path");
        assert!(serde_json::from_value::<CuratorInput>(merged).is_err());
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
    fn a_resolved_file_carries_its_base_state_and_protected_lines() {
        let existing = json!({
            "status": "resolved", "destination": "repo:r:AGENTS.md", "base_state": "existing",
            "base_text": "a\n", "base_hash": "h", "base_tokens": 1, "context_cap_tokens": 2000,
            "remaining_budget_tokens": 10, "remaining_growth_tokens": 9,
            "protected": {"ranges": [{"start": 3, "end": 5}], "lines": 3},
        });
        let parsed: ResolveTargetResult = serde_json::from_value(existing.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), existing);
        // An unread file: what rests on its text is null, never 0.
        let unread = json!({
            "status": "resolved", "destination": "personal:o:~/.claude/CLAUDE.md",
            "base_state": "unread", "base_text": null, "base_hash": null, "base_tokens": null,
            "context_cap_tokens": 2000, "remaining_budget_tokens": 10,
            "remaining_growth_tokens": null, "protected": null,
        });
        let parsed: ResolveTargetResult = serde_json::from_value(unread.clone()).unwrap();
        assert_eq!(serde_json::to_value(&parsed).unwrap(), unread);
        // Lines count from 1, and a host and an agent of other versions do not half-agree.
        let mut zero = existing.clone();
        zero["protected"]["ranges"][0]["start"] = json!(0);
        assert!(serde_json::from_value::<ResolveTargetResult>(zero).is_err());
        let mut extra = existing;
        extra["protected"]["digest"] = json!("d");
        assert!(serde_json::from_value::<ResolveTargetResult>(extra).is_err());
    }

    #[test]
    fn a_turn_frame_carries_its_cache_breakpoints() {
        let frame = json!({
            "token": "t",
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
