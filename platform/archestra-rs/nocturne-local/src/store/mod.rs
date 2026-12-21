//! Where a local run keeps what the page shows: runs, records, insights, proposals,
//! trajectories, applies, labels, tombstones and settings.
//!
//! `Store` is the storage boundary: the pipeline, the runner and the server's routes use the
//! trait only, and all SQL stays in `sqlite`. A second implementation (Postgres was considered
//! for later) replaces that module and nothing else, so the trait's types say nothing of SQLite.
//! The methods are synchronous: one local file, one writer, short statements.

mod sqlite;
pub mod types;

use std::collections::BTreeSet;

pub use sqlite::SqliteStore;
use types::{
    Apply, ApplyState, BadLabel, Discoveries, InsightDetail, InsightSummary, LabelTarget,
    LabelValue, LabelWithTarget, LandedApply, NewInsight, NewProposal, NewRecord, NewRun, NewTurn,
    NoChange, OwnerFilter, Page, Paged, Proposal, ProposalDetail, Record, RecordSummary, Run,
    RunEnd, RunProgress, SettingsFields, StoredSettings, Trajectory, TrajectorySummary,
};

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("the database: {0}")]
    Database(String),
    #[error("a stored value does not read back: {0}")]
    Corrupt(String),
    /// A run is already running: one at a time.
    #[error("a run is already running")]
    Busy,
    #[error("not found")]
    NotFound,
}

/// The storage of the local app. Implementations are safe to share between threads.
pub trait Store: Send + Sync {
    // --- Runs -----------------------------------------------------------------------------

    /// A new run in status `running`, numbered after the last; `Busy` while one runs.
    fn start_run(&self, run: NewRun) -> Result<Run, StoreError>;
    fn update_run_progress(&self, id: &str, progress: &RunProgress) -> Result<(), StoreError>;
    /// Ends a running run; a run that already ended stays as it was.
    fn end_run(&self, id: &str, end: &RunEnd) -> Result<Option<Run>, StoreError>;
    /// Marks every run still `queued` or `running` failed with `error`: what a program that
    /// starts finds was cut short. Returns how many.
    fn fail_unfinished_runs(&self, error: &str) -> Result<usize, StoreError>;
    /// The newest first.
    fn runs(&self) -> Result<Vec<Run>, StoreError>;
    fn run(&self, id: &str) -> Result<Option<Run>, StoreError>;

    // --- What a run writes as each stage ends -----------------------------------------------

    /// The piece keys (session ids) never to mine again: deleted records, private sessions.
    fn withdrawn_pieces(&self) -> Result<BTreeSet<String>, StoreError>;
    /// The piece keys whose stored record has a task or a problem: an empty record must never
    /// replace one of these.
    fn populated_pieces(&self) -> Result<BTreeSet<String>, StoreError>;
    /// Withdraws a piece found private, so no later run reads it again; a record an earlier run
    /// mined of it goes as `delete_record` takes one, quotes included.
    fn withdraw_piece(&self, piece_key: &str, reason: &str) -> Result<(), StoreError>;
    fn pending_triage(
        &self,
        pieces: &[&str],
    ) -> Result<std::collections::BTreeMap<String, nocturne_core::decisions::Triage>, StoreError>;
    fn keep_triage(
        &self,
        piece: &str,
        triage: &nocturne_core::decisions::Triage,
    ) -> Result<(), StoreError>;
    fn reviews(
        &self,
        pieces: &[&str],
    ) -> Result<std::collections::BTreeMap<String, types::PreviousReview>, StoreError>;
    fn group_history(
        &self,
        records: &std::collections::BTreeMap<usize, String>,
    ) -> Result<types::GroupHistory, StoreError>;
    fn proposal_history(&self) -> Result<types::ProposalHistory, StoreError>;
    /// All derived rows become visible together, after score succeeds.
    fn publish(
        &self,
        run: &str,
        insights: &[NewInsight],
        proposals: &[NewProposal],
        no_change: &[(String, NoChange)],
        seen: &BTreeSet<String>,
    ) -> Result<(), StoreError>;
    /// Forget obsolete compaction pieces and reviews that are now too short.
    fn supersede(
        &self,
        pieces: &[String],
        cuts: &std::collections::BTreeMap<String, BTreeSet<String>>,
    ) -> Result<(), StoreError>;
    /// Writes the records, replacing those of the same sessions; returns their ids in order.
    fn put_records(&self, records: &[NewRecord]) -> Result<Vec<String>, StoreError>;
    /// Writes the run's insights with their entries; returns their ids in order.
    fn put_insights(
        &self,
        run_id: &str,
        insights: &[NewInsight],
    ) -> Result<Vec<String>, StoreError>;
    /// Opens a curator scope's trajectory; returns its id.
    fn open_trajectory(&self, run_id: &str, scope_key: &str) -> Result<String, StoreError>;
    fn add_turn(&self, trajectory_id: &str, turn: &NewTurn) -> Result<(), StoreError>;
    /// Adds the host's answer to a tool call to the turn that made the call.
    fn add_host_result(
        &self,
        trajectory_id: &str,
        call_id: &str,
        result: &serde_json::Value,
    ) -> Result<(), StoreError>;
    fn close_trajectory(
        &self,
        trajectory_id: &str,
        outcome: &serde_json::Value,
    ) -> Result<(), StoreError>;
    /// Writes the routed proposals of a run; returns their ids in order.
    fn put_proposals(
        &self,
        run_id: &str,
        proposals: &[NewProposal],
    ) -> Result<Vec<String>, StoreError>;
    fn set_no_change(&self, insight_id: &str, no_change: &NoChange) -> Result<(), StoreError>;

    // --- Reads ----------------------------------------------------------------------------

    /// The newest session day first.
    fn records(&self, page: Page) -> Result<Paged<RecordSummary>, StoreError>;
    fn record(&self, id: &str) -> Result<Option<Record>, StoreError>;
    /// Deletes a record and withdraws its piece: its entries leave every insight, insights left
    /// empty go. False when there was none.
    fn delete_record(&self, id: &str) -> Result<bool, StoreError>;
    /// With a run, the insights it made; without, those of the last run that made any.
    fn insights(
        &self,
        run_id: Option<&str>,
        owner: OwnerFilter,
    ) -> Result<Vec<InsightSummary>, StoreError>;
    fn insight(&self, id: &str) -> Result<Option<InsightDetail>, StoreError>;
    /// With a run, its proposals; without, the last finished run's and the unlabeled ones of
    /// earlier runs that no newer proposal of the same intent supersedes.
    fn proposals(
        &self,
        run_id: Option<&str>,
        owner: OwnerFilter,
    ) -> Result<Vec<Proposal>, StoreError>;
    fn proposal(&self, id: &str) -> Result<Option<ProposalDetail>, StoreError>;
    /// What the run found so far; none when there is no such run. Its problems are those of the
    /// records written while it ran, as records keep no run of their own.
    fn discoveries(&self, run_id: &str) -> Result<Option<Discoveries>, StoreError>;
    fn trajectories(&self, run_id: &str) -> Result<Vec<TrajectorySummary>, StoreError>;
    fn trajectory(&self, id: &str) -> Result<Option<Trajectory>, StoreError>;

    // --- What the person does ---------------------------------------------------------------

    /// `NotFound` when the insight or proposal does not exist.
    fn set_label(
        &self,
        target: LabelTarget,
        target_id: &str,
        label: LabelValue,
        feedback: &str,
    ) -> Result<LabelWithTarget, StoreError>;
    fn delete_label(&self, target: LabelTarget, target_id: &str) -> Result<bool, StoreError>;
    /// The proposal's apply, as the page shows it.
    fn apply_of(&self, proposal_id: &str) -> Result<Option<Apply>, StoreError>;
    /// Sets the apply of a proposal to `state`, with why it failed if it did.
    fn set_apply(
        &self,
        proposal_id: &str,
        state: ApplyState,
        error: Option<&str>,
    ) -> Result<Apply, StoreError>;
    /// Removes the apply of an undone proposal: it can be applied again.
    fn clear_apply(&self, proposal_id: &str) -> Result<(), StoreError>;
    fn settings(&self) -> Result<StoredSettings, StoreError>;

    // --- What the Curator is told of the person's feedback ----------------------------------

    /// Every `bad` label, the newest first.
    fn bad_labels(&self) -> Result<Vec<BadLabel>, StoreError>;
    /// Every proposal applied and not undone, the newest first.
    fn landed(&self) -> Result<Vec<LandedApply>, StoreError>;
    fn put_settings(&self, fields: &SettingsFields) -> Result<StoredSettings, StoreError>;
}

/// Now in UTC as ISO 8601 with milliseconds, as the page's dates read.
pub fn now_iso() -> String {
    crate::local::utc_iso(std::time::SystemTime::now())
}

/// A random v4 UUID.
pub fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
