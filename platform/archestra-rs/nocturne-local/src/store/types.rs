//! What the store reads and writes, as the page reads it: the shapes of `shared/nocturne.ts`,
//! with dates as ISO 8601 strings. Nothing here is specific to one database.

use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Default)]
pub struct ProposalHistory {
    pub fingerprints: std::collections::BTreeSet<(String, String)>,
    pub pending_handoffs: std::collections::BTreeSet<String>,
}

/// The one person of the local app: every row is theirs.
pub const OWNER_NAME: &str = "You";

// ---------------------------------------------------------------------------------------------
// Runs

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Queued,
    Running,
    Done,
    Failed,
}

impl RunStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "queued" => Self::Queued,
            "running" => Self::Running,
            "done" => Self::Done,
            "failed" => Self::Failed,
            _ => return None,
        })
    }
}

/// `NocturneRunSchema`, and what the run cost when its prices were known.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Run {
    pub id: String,
    pub seq: i64,
    pub status: RunStatus,
    pub pipeline_version: String,
    pub error: Option<String>,
    pub started_by_user_id: Option<String>,
    pub started_by_name: Option<String>,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub sessions_limit: Option<i64>,
    pub sessions: Option<i64>,
    pub sessions_mined: i64,
    /// `miner`, `grouper` or `curator`.
    pub stage: Option<String>,
    pub calls_done: i64,
    /// USD at the models' list prices; null when no price was known.
    pub cost_usd: Option<f64>,
}

/// What a run has found so far, oldest first (`NocturneLocalDiscoveriesSchema`): for the page
/// that shows a run as it goes.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Discoveries {
    pub problems: Vec<FoundProblem>,
    pub insights: Vec<FoundInsight>,
    pub proposals: Vec<FoundProposal>,
}

/// A problem of a session the run mined.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundProblem {
    pub record_id: String,
    pub entry_id: String,
    pub what: String,
    pub project: String,
    pub day: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundInsight {
    pub id: String,
    pub what: String,
    pub kind: String,
    pub entries: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundProposal {
    pub id: String,
    pub change_kind: String,
    pub scope: String,
    pub target: String,
    pub rationale: String,
}

/// A run to start.
#[derive(Clone, Debug)]
pub struct NewRun {
    pub pipeline_version: String,
    pub sessions_limit: Option<i64>,
}

/// Where a run is, as the runner reports it while it goes.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RunProgress {
    pub stage: Option<String>,
    pub sessions: Option<i64>,
    pub sessions_mined: i64,
    pub calls_done: i64,
    pub cost_usd: Option<f64>,
}

/// How a run ended.
#[derive(Clone, Debug, PartialEq)]
pub struct RunEnd {
    pub status: RunStatus,
    pub error: Option<String>,
    pub sessions_succeeded: Option<i64>,
    pub sessions_skipped: Option<i64>,
    pub sessions_failed: Option<i64>,
    /// `{"miner": {"input": n, "output": n}, ...}`.
    pub stage_tokens: Option<Value>,
    pub cost_usd: Option<f64>,
}

impl RunEnd {
    pub fn failed(error: impl Into<String>) -> Self {
        Self {
            status: RunStatus::Failed,
            error: Some(error.into()),
            sessions_succeeded: None,
            sessions_skipped: None,
            sessions_failed: None,
            stage_tokens: None,
            cost_usd: None,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Records

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredTask {
    pub id: String,
    pub did: String,
    pub skill: Option<String>,
    pub steps: String,
    /// The hashes of the prompts it comes from (`prompt_hash`): what a label compares intents
    /// by. Empty when they are not known, as for a record mined before they were kept.
    #[serde(
        default,
        rename = "promptHashes",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub prompt_hashes: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StoredProblem {
    pub id: String,
    pub what: String,
    pub quote: Option<String>,
    pub skill: Option<String>,
    pub needed: Option<String>,
    /// As [`StoredTask::prompt_hashes`].
    #[serde(
        default,
        rename = "promptHashes",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub prompt_hashes: Vec<String>,
}

/// The checkpoint and prompt positions are private to mining, never UI data.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct MinerState {
    pub checkpoint: nocturne_core::MinerCheckpoint,
    pub positions: std::collections::BTreeMap<String, Vec<u32>>,
}

pub struct PreviousReview {
    pub day: String,
    pub repo: String,
    pub friction: u32,
    pub hashes: std::collections::BTreeMap<String, Vec<String>>,
    pub id: String,
    pub record: nocturne_core::Record,
    pub checkpoint: Option<nocturne_core::MinerCheckpoint>,
    pub triage: Option<nocturne_core::decisions::Triage>,
}

#[derive(Default)]
pub struct GroupHistory {
    pub insights: Vec<nocturne_core::grouper::LaneInsight>,
    pub seen: std::collections::BTreeSet<String>,
}

/// What a run writes for one mined piece.
#[derive(Clone, Debug, PartialEq)]
pub struct NewRecord {
    pub state: Option<MinerState>,
    pub floor: nocturne_core::NextIds,
    pub session_id: String,
    pub repo: String,
    pub project: String,
    pub day: String,
    pub title: String,
    pub prompts_reviewed: i64,
    pub miner_version: String,
    pub tasks: Vec<StoredTask>,
    pub problems: Vec<StoredProblem>,
    pub friction: i64,
    /// The pre-Miner triage of the piece; none when none ran.
    pub triage: Option<nocturne_core::decisions::Triage>,
}

/// `NocturneRecordSummarySchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordSummary {
    pub id: String,
    pub session_id: String,
    pub repo: String,
    pub project: String,
    pub day: String,
    pub title: String,
    pub prompts_reviewed: i64,
    pub miner_version: String,
    pub user_id: String,
    pub user_name: String,
    pub created_at: String,
    pub updated_at: String,
    pub task_count: i64,
    pub problem_count: i64,
}

/// The insight a task or problem of a record is in.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EntryInsight {
    pub id: String,
    pub what: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordTask {
    #[serde(flatten)]
    pub task: StoredTask,
    pub insight: Option<EntryInsight>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RecordProblem {
    #[serde(flatten)]
    pub problem: StoredProblem,
    pub insight: Option<EntryInsight>,
}

/// `NocturneRecordSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Record {
    #[serde(flatten)]
    pub summary: RecordSummary,
    pub tasks: Vec<RecordTask>,
    pub problems: Vec<RecordProblem>,
    /// The pre-Miner triage of the piece; none when none ran.
    pub triage: Option<nocturne_core::decisions::Triage>,
}

/// One page of a list, as `createPaginatedResponseSchema` has it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Paged<T> {
    pub data: Vec<T>,
    pub pagination: Pagination,
}

impl<T> Paged<T> {
    /// A list with nothing in it.
    pub fn empty(page: Page) -> Self {
        Self {
            data: Vec::new(),
            pagination: Pagination::of(0, page),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pagination {
    pub current_page: i64,
    pub limit: i64,
    pub total: i64,
    pub total_pages: i64,
    pub has_next: bool,
    pub has_prev: bool,
}

impl Pagination {
    pub fn of(total: i64, page: Page) -> Self {
        let total_pages = (total + page.limit - 1) / page.limit;
        let current_page = page.offset / page.limit + 1;
        Self {
            current_page,
            limit: page.limit,
            total,
            total_pages,
            has_next: current_page < total_pages,
            has_prev: current_page > 1,
        }
    }
}

/// Which page of a list: `limit` 1..=100, `offset` from 0.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Page {
    pub limit: i64,
    pub offset: i64,
}

impl Page {
    pub const MAX_LIMIT: i64 = 100;

    /// The page the query names, clamped as `PaginationQuerySchema` bounds it.
    pub fn new(limit: Option<i64>, offset: Option<i64>) -> Self {
        Self {
            limit: limit.unwrap_or(20).clamp(1, Self::MAX_LIMIT),
            offset: offset.unwrap_or(0).max(0),
        }
    }
}

/// Which items a list keeps (`NocturneOwnerFilterSchema`): the person's own (personal), the
/// repository ones (shared), or all.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OwnerFilter {
    #[default]
    All,
    Mine,
    Shared,
}

impl OwnerFilter {
    /// `mine`, `shared`, or a person's id; the one person's id is all of it, any other none.
    pub fn parse(raw: Option<&str>) -> Option<Self> {
        match raw {
            None => Some(Self::All),
            Some("mine") => Some(Self::Mine),
            Some("shared") => Some(Self::Shared),
            Some(id) if id == crate::local::OWNER => Some(Self::All),
            Some(_) => None,
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Insights

/// An entry of a record an insight groups, by the record's id once it is stored.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct EntryRef {
    pub record_id: String,
    /// `t0`, `p0`, ...
    pub entry_id: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightQuote {
    pub record_id: String,
    pub entry_id: String,
    pub text: String,
}

/// What a run writes for one insight.
#[derive(Clone, Debug, PartialEq)]
pub struct NewInsight {
    pub revised: bool,
    pub existing: Option<String>,
    pub what: String,
    /// `problem` or `chore`.
    pub kind: String,
    pub description: String,
    pub quotes: Vec<InsightQuote>,
    pub entries: Vec<EntryRef>,
}

/// `NocturneNoChangeSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NoChange {
    pub reason: String,
    /// The curator's category; null when it gave none.
    pub category: Option<String>,
}

/// `NocturneLabelSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Label {
    pub label: LabelValue,
    pub feedback: String,
    pub user_id: Option<String>,
    pub user_name: Option<String>,
    pub updated_at: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LabelValue {
    Good,
    Bad,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LabelTarget {
    Insight,
    Proposal,
}

impl LabelTarget {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Insight => "insight",
            Self::Proposal => "proposal",
        }
    }
}

/// `NocturneLabelWithTargetSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelWithTarget {
    #[serde(flatten)]
    pub label: Label,
    pub target_type: LabelTarget,
    pub target_id: String,
}

/// A piece an item cited when it was labeled, as the label keeps it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LabeledPiece {
    pub user_id: String,
    pub piece_key: String,
    /// The prompts behind the item's entries of the piece, each `<user>:<prompt hash>`; none
    /// when an entry of it names no prompt.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub intent_prompts: Option<Vec<String>>,
}

/// What the person said `bad` to, for the Curator: the cloud's `forCuratorScope` row.
#[derive(Clone, Debug, PartialEq)]
pub struct BadLabel {
    pub target_type: LabelTarget,
    pub target_id: String,
    pub feedback: String,
    /// The repository the item was of when labeled; none for none or several.
    pub canonical_repo: Option<String>,
    /// The pieces it cited when labeled.
    pub pieces: Vec<LabeledPiece>,
    pub labeled_at: String,
    /// The proposal's kind, path or handoff target, scope, intent key and fingerprint; none for
    /// an insight or a proposal since gone.
    pub change_kind: Option<String>,
    pub target: Option<String>,
    pub scope: Option<String>,
    pub intent_key: Option<String>,
    pub fingerprint: Option<String>,
    /// The other files of a multi-file setup.
    pub additional_targets: Vec<String>,
    /// The insight's text; none for a proposal or an insight since gone.
    pub insight_what: Option<String>,
}

/// A proposal the person applied and has not undone: the local `merged_proposals`.
#[derive(Clone, Debug, PartialEq)]
pub struct LandedApply {
    pub proposal_id: String,
    pub change_kind: String,
    /// `personal` or `team`.
    pub scope: String,
    pub repo: Option<String>,
    /// The file it changed; none for a handoff.
    pub path: Option<String>,
    pub rationale: String,
    /// When it was applied, ISO 8601.
    pub applied_at: String,
}

/// `NocturneInsightSchema` with the counts of `NocturneInsightSummarySchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightSummary {
    pub id: String,
    pub what: String,
    pub kind: String,
    pub description: String,
    /// `team` when every entry comes from records of one repo.
    pub scope: String,
    pub repo: Option<String>,
    pub created_run_id: Option<String>,
    pub updated_run_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub label: Option<Label>,
    pub task_count: i64,
    pub problem_count: i64,
    pub sessions: i64,
    pub pieces: i64,
    pub corpus_pieces: Option<i64>,
    pub proposal_count: i64,
    pub people_count: i64,
    /// `NoChange::category` of the last run that curated it; none when it proposed a change.
    pub skip_reason: Option<String>,
}

/// `NocturneEntrySchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub record_id: String,
    pub entry_id: String,
    /// `task` or `problem`.
    pub kind: String,
    pub text: String,
    pub quote: Option<String>,
    pub skill: Option<String>,
    pub needed: Option<String>,
    pub steps: Option<String>,
    pub session_id: String,
    pub title: String,
    pub day: String,
    pub repo: String,
    pub user_id: String,
    pub user_name: String,
}

/// `NocturneInsightDetailSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InsightDetail {
    #[serde(flatten)]
    pub summary: InsightSummary,
    pub entries: Vec<Entry>,
    pub quotes: Vec<InsightQuote>,
    pub proposals: Vec<Proposal>,
    pub no_change: Option<NoChange>,
}

// ---------------------------------------------------------------------------------------------
// Proposals

/// A cited piece as the proposal stores it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    pub piece_key: String,
    pub user_id: String,
    pub canonical_repo: Option<String>,
    pub day: String,
    pub record_id: Option<String>,
}

/// What a run writes for one routed proposal.
#[derive(Clone, Debug, PartialEq)]
pub struct NewProposal {
    pub change_kind: String,
    /// `personal` or `team`.
    pub scope: String,
    pub repo: Option<String>,
    pub target: String,
    /// `NocturneProposalBodySchema`.
    pub body: Value,
    pub sessions_n: i64,
    pub sessions_m: i64,
    pub citations: Vec<Citation>,
    pub fingerprint: String,
    pub intent_key: String,
    /// The stored ids of the insights it was made from.
    pub insight_ids: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyState {
    Running,
    Done,
    Failed,
    Undoing,
}

impl ApplyState {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Undoing => "undoing",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "running" => Self::Running,
            "done" => Self::Done,
            "failed" => Self::Failed,
            "undoing" => Self::Undoing,
            _ => return None,
        })
    }
}

/// `NocturneApplySchema` of a change written to the person's own files: no link.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Apply {
    /// Always `archestra_cli`: the local app writes every change on this computer.
    pub sink: String,
    pub state: ApplyState,
    pub url: Option<String>,
    pub pull_request_state: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

/// The Sink of a change written on this computer: to the person's own files, or a
/// repository's to their checkout of it.
pub const PERSONAL_SINK: &str = "archestra_cli";

/// `NocturneProposalSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Proposal {
    pub id: String,
    pub run_id: String,
    pub change_kind: String,
    pub scope: String,
    pub repo: Option<String>,
    pub target: String,
    pub body: Value,
    pub support_pieces: i64,
    pub corpus_pieces: i64,
    pub people_count: i64,
    pub from_viewer: bool,
    pub label: Option<Label>,
    /// `archestra_cli` for a proposal that may be applied; null for a repository's handoff
    /// (no file to write), one labeled bad, or one a newer proposal supersedes.
    pub sink: Option<String>,
    pub apply: Option<Apply>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProposalInsight {
    pub id: String,
    pub title: String,
    pub entries: Vec<Entry>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Person {
    pub user_id: String,
    pub name: String,
}

/// `NocturneProposalDetailSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ProposalDetail {
    #[serde(flatten)]
    pub proposal: Proposal,
    pub insights: Vec<ProposalInsight>,
    pub people: Vec<Person>,
    pub repos: Vec<String>,
}

/// `NocturnePeopleSchema`: the one person, who may do everything.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct People {
    pub user_id: String,
    pub admin: bool,
    pub people: Vec<Person>,
}

impl People {
    pub fn local() -> Self {
        Self {
            user_id: crate::local::OWNER.to_owned(),
            admin: true,
            people: vec![Person {
                user_id: crate::local::OWNER.to_owned(),
                name: OWNER_NAME.to_owned(),
            }],
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Trajectories

/// One model turn of a curator scope, as the relay saw it.
#[derive(Clone, Debug, PartialEq)]
pub struct NewTurn {
    /// `agent` or `compaction`.
    pub purpose: String,
    /// `NocturneCuratorTurnInputSchema`; null when there is none.
    pub input: Option<Value>,
    /// `NocturneCuratorTurnOutputSchema`.
    pub output: Value,
}

/// `NocturneTrajectorySummarySchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrajectorySummary {
    pub id: String,
    pub scope_key: String,
    pub turn_count: i64,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub outcome: Option<Value>,
    pub created_at: String,
}

/// `NocturneTrajectoryTurnSchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrajectoryTurn {
    pub id: String,
    pub ordinal: i64,
    pub purpose: String,
    pub input: Option<Value>,
    pub output: Value,
    pub host_results: Value,
    pub created_at: String,
}

/// `NocturneTrajectorySchema`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trajectory {
    #[serde(flatten)]
    pub summary: TrajectorySummary,
    pub run_id: String,
    pub turns: Vec<TrajectoryTurn>,
}

// ---------------------------------------------------------------------------------------------
// Settings

/// The steps' thresholds, as `NocturneThresholdsSchema` names them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Thresholds {
    pub min_prompts: u32,
    pub min_minutes: u32,
    pub insight_sessions: u32,
    pub team_people: u32,
}

impl Thresholds {
    pub fn of(t: &nocturne_core::Thresholds) -> Self {
        let n = |v: usize| u32::try_from(v).unwrap_or(u32::MAX);
        Self {
            min_prompts: n(t.min_prompts),
            min_minutes: n(t.min_minutes),
            insight_sessions: n(t.insight_sessions),
            team_people: n(t.team_people),
        }
    }

    pub fn core(&self) -> nocturne_core::Thresholds {
        let n = |v: u32| usize::try_from(v).unwrap_or(usize::MAX);
        nocturne_core::Thresholds {
            min_prompts: n(self.min_prompts),
            min_minutes: n(self.min_minutes),
            insight_sessions: n(self.insight_sessions),
            team_people: n(self.team_people),
        }
    }

    /// Each in 0..=1000, and a team at least 2 people, as `NocturneThresholdsSchema` bounds them.
    pub fn valid(&self) -> bool {
        let fields = [
            self.min_prompts,
            self.min_minutes,
            self.insight_sessions,
            self.team_people,
        ];
        fields.iter().all(|v| *v <= 1000) && self.team_people >= 2
    }
}

/// What the person sets: the models of the three steps, the folders read, and the thresholds.
/// The model ids are the model provider's own, such as `anthropic/claude-sonnet-4.5`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsFields {
    pub miner_model: Option<String>,
    pub grouper_model: Option<String>,
    pub curator_model: Option<String>,
    /// Repository checkouts the sessions ran in: read, never written.
    pub repos: Vec<String>,
    /// Sessions last written within this many days.
    pub window_days: u32,
    /// The session folder; null for `~/.claude/projects`.
    pub sessions_dir: Option<String>,
    pub thresholds: Thresholds,
    /// The decision model that triages and scores; none makes no decision call.
    pub decisions: Option<DecisionChoice>,
    /// The person's own steering, read by their personal scope only. An organization's
    /// steering is never kept on the device.
    pub personal_instructions: Option<String>,
}

/// The decision model a local run asks. Its key is a file of its own, never in the database.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionChoice {
    pub provider: nocturne_core::decisions::DecisionProvider,
    /// None for the provider's default; only Jev has one.
    pub model: Option<String>,
    /// The provider's endpoint in place of its public one.
    pub base_url: Option<String>,
}

impl DecisionChoice {
    /// The model asked: the chosen one, else the provider's default.
    pub fn model(&self) -> Option<&str> {
        self.model.as_deref().or(self.provider.default_model())
    }
}

impl Default for SettingsFields {
    fn default() -> Self {
        Self {
            miner_model: None,
            grouper_model: None,
            curator_model: None,
            repos: Vec::new(),
            window_days: DEFAULT_WINDOW_DAYS,
            sessions_dir: None,
            thresholds: Thresholds::of(&nocturne_core::Thresholds::default()),
            decisions: None,
            personal_instructions: None,
        }
    }
}

pub const DEFAULT_WINDOW_DAYS: u32 = 90;

/// The local settings as the page reads them: never the key, only whether one is saved.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Settings {
    #[serde(flatten)]
    pub fields: SettingsFields,
    pub default_thresholds: Thresholds,
    /// What `window_days` is when nothing is saved.
    pub default_window_days: u32,
    /// Where the calls go; an older program sends none, which reads as OpenRouter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_source: Option<crate::llm::ModelSource>,
    pub has_key: bool,
    pub has_decision_key: bool,
    pub updated_at: Option<String>,
}

/// The settings as the store keeps them; `updated_at` null until first saved.
#[derive(Clone, Debug, PartialEq)]
pub struct StoredSettings {
    pub fields: SettingsFields,
    pub updated_at: Option<String>,
}
