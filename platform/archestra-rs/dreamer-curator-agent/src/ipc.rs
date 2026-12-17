//! The wire contract between the backend worker and this binary; the backend mirrors these types.
//!
//! - stdin: one [`CuratorInput`] (snake_case). stdout: one [`CuratorOutput`] on success, nothing
//!   otherwise.
//! - The Unix socket: one newline-terminated JSON request and one newline-terminated JSON reply per
//!   connection (camelCase). A request is a [`ChatTurnRequest`] or a [`HostToolRequest`]; a reply
//!   is the success shape, or `{"error": "..."}`.

use std::fmt;
use std::num::{NonZeroU64, NonZeroUsize};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub type JsonObject = Map<String, Value>;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct InsightId(pub String);

/// A cited evidence piece, as the host keys it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PieceKey(pub String);

/// The per-run secret the relay checks on every frame. Debug never prints it.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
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
#[serde(deny_unknown_fields)]
pub struct CuratorInput {
    pub socket_path: PathBuf,
    pub token: BearerToken,
    /// `None` for a personal scope that spans no single repo.
    pub canonical_repo: Option<String>,
    pub commit_sha: Option<String>,
    /// The read-only checkout at `commit_sha`. `None` runs the agent without repo tools.
    pub repo_root: Option<PathBuf>,
    // The next fields are context for the model. Their schema is owned by the host (dreamer-core
    // builds them); this binary forwards them verbatim and only needs each insight's id.
    pub corpus_stats: JsonObject,
    pub insights: Vec<InsightBrief>,
    pub budgets: JsonObject,
    pub rejected_feedback: Vec<Value>,
    pub dismissed_insight_keys: Vec<String>,
    pub system_prompt: String,
    pub model: String,
    #[serde(default = "default_max_turns")]
    pub max_turns: NonZeroUsize,
    #[serde(default = "default_timeout_secs")]
    pub timeout_secs: NonZeroU64,
}

fn default_max_turns() -> NonZeroUsize {
    NonZeroUsize::new(20).expect("20 is non-zero")
}

fn default_timeout_secs() -> NonZeroU64 {
    NonZeroU64::new(300).expect("300 is non-zero")
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InsightBrief {
    pub insight_id: InsightId,
    #[serde(flatten)]
    pub detail: JsonObject,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CuratorOutput {
    pub skipped: Vec<Skipped>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Skipped {
    pub insight_id: InsightId,
    pub reason: String,
}

// ---------------------------------------------------------------------------------------------
// Socket: model turns

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChatTurnRequest {
    pub token: BearerToken,
    pub messages: Vec<WireMessage>,
    pub tools: Vec<WireTool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<WireToolChoice>,
    /// The previous reply's `providerMeta`, returned untouched.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider_meta: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
#[serde(deny_unknown_fields)]
pub struct WireToolCall {
    pub id: String,
    pub name: String,
    pub arguments: JsonObject,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct WireTool {
    pub name: String,
    pub description: String,
    pub parameters: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChatTurnReply {
    pub content: String,
    pub tool_calls: Vec<WireToolCall>,
    pub usage: WireUsage,
    #[serde(default)]
    pub provider_meta: Option<Value>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    #[serde(default)]
    pub cached_input_tokens: u64,
}

// ---------------------------------------------------------------------------------------------
// Socket: host tools

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HostToolName {
    ResolveTarget,
    SubmitProposal,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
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

/// Where a change would land. The host fills in the repo and the owner from the scope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum TargetRef {
    RepoFile { rel_path: String },
    RepoSkill { skill_path: String },
    PersonalSettings { path: String },
    PersonalSkill { name: String },
    PersonalRule,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResolveTargetArgs {
    pub target: TargetRef,
    pub citations: Vec<PieceKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResolveTargetResult {
    Resolved {
        destination: String,
        /// The target's text at the pinned commit; edits anchor on it.
        base_text: String,
        base_hash: String,
        remaining_budget_lines: u32,
    },
    Abstain {
        reason: String,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Change {
    Rule,
    SkillEdit,
    NewSkill,
    /// A fix for a coding agent to make: a script, a hook, a config.
    Setup,
}

/// Replace `old` (unique in the base) with `new`; `old` empty appends `new`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditPart {
    pub old: String,
    pub new: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
}

/// A concrete fact of the repo or tool the proposal rests on; the host verifies each one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Grounding {
    pub kind: GroundingKind,
    pub value: String,
}

/// One `references/<file>` of a new skill: detail its compact `SKILL.md` routes to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SkillReference {
    /// `<name>.md`, placed in the new skill's `references/` folder.
    pub file: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SubmitProposalArgs {
    pub insight_ids: Vec<InsightId>,
    pub change: Change,
    pub target: TargetRef,
    pub edits: Vec<EditPart>,
    /// Only for a new skill; the host caps each file like the entry point.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<SkillReference>,
    pub citations: Vec<PieceKey>,
    pub grounding: Vec<Grounding>,
    pub rationale: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
            "socket_path": "/run/dreamer/relay.sock",
            "token": "secret",
            "canonical_repo": "github.com/acme/app",
            "commit_sha": "0123456789abcdef0123456789abcdef01234567",
            "repo_root": "/work/checkout",
            "corpus_stats": {"n": 12, "m": 3},
            "insights": [{"insight_id": "i-1", "title": "flaky test", "pieces": ["p1"]}],
            "budgets": {"rule_lines": 4},
            "rejected_feedback": [],
            "dismissed_insight_keys": ["k1"],
            "system_prompt": "curate",
            "model": "m",
        })
    }

    #[test]
    fn decodes_valid_input_with_defaults() {
        let input: CuratorInput = serde_json::from_value(valid_input()).unwrap();
        assert_eq!(input.max_turns.get(), 20);
        assert_eq!(input.timeout_secs.get(), 300);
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
        let ok: CuratorOutput =
            serde_json::from_value(json!({"skipped": [{"insight_id": "i", "reason": "r"}]}))
                .unwrap();
        assert_eq!(ok.skipped.len(), 1);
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
    fn token_is_not_debug_printed() {
        let input: CuratorInput = serde_json::from_value(valid_input()).unwrap();
        assert!(!format!("{input:?}").contains("secret"));
    }
}
