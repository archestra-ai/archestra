//! The Nocturne: finds what repeats in a person's coding agent sessions and proposes changes to
//! the agent's setup. Pure: the host reads the files, calls the model and stores the results;
//! this crate builds the prompts and applies the answers.
//!
//! 1. Miner: `plan_review` of a `Session` from its last `MinerCheckpoint`, a `miner_prompt` for
//!    the part, `miner_answer` into the session's `Record`.
//! 2. Grouper: `lanes::plan_lanes` splits the run into lanes that each fit one call; a
//!    `GrouperState` per lane puts its unseen `Entry`s into insights; `grouper::merge`
//!    reconciles the lanes.
//! 3. Curator: `plan` weighs the insights and pins a scope for each repository and person; an
//!    agent per scope (`curator_agent_system_prompt`) reads the files `evidence` renders, and
//!    `host_tools` answers its tools through `sink`; `outcome` is what the run then publishes.
//!
//! The states serialize to JSON, so the host can keep them between calls.

mod commands;
mod entry;
mod hash;
mod miner;
mod prompts;
mod render;
mod repo;
mod risk;
mod rules;
mod session;
mod text;

pub mod checkout;
pub mod corpus;
pub mod decisions;
pub mod eligibility;
pub mod evidence;
pub mod feedback;
pub mod fit;
pub mod grouper;
pub mod guidance;
pub mod history;
pub mod host_tools;
pub mod lanes;
pub mod later_edit;
pub mod outcome;
pub mod partition;
pub mod pending;
pub mod person;
pub mod plan;
pub mod policy;
pub mod run;
pub mod sink;
pub mod weight;

pub use entry::{Entry, EntryKind, EntryOrigin, project};
pub use evidence::{InsightKind, InsightQuote};
pub use grouper::{GrouperLaneInput, GrouperState};
pub use hash::sha256_hex;
pub use miner::{
    EntryNames, EntryNaming, HashedEntry, MinerAnswer, MinerCheckpoint, MinerOutcome, MinerPlan,
    NextIds, Part, Problem, PromptLabels, Record, SkipReason, Task, TriagePolicy, miner_answer,
    miner_prompt, name_entries, plan_review,
};
pub use prompts::{AgentScope, CURATOR_SUBAGENT, Prompt, curator_agent_system_prompt};
pub use render::RENDERER_VERSION;
pub use repo::{CanonicalRepo, NotCanonical, canonical_repo};
pub use risk::RiskKind;
pub use rules::{LoadedRules, RuleSection, SectionId};
pub use session::{
    Compaction, Event, ListedSkill, PieceLoads, PieceMeta, Role, Session, SessionReadError,
};

use serde::{Deserialize, Serialize};

/// Who a proposal is for: its one person, or the team of its repository.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Audience {
    Personal,
    Team,
}

/// A change is for the team when its cases come from this many people.
const TEAM_PEOPLE: usize = 2;

/// The thresholds of the steps: how much a session, an insight and a team change need.
/// A field the host leaves out keeps its default, the numbers of the pipeline; one it no longer
/// knows (settings stored by an older version) is ignored.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(default)]
pub struct Thresholds {
    /// A session gets a record from this many typed prompts,
    pub min_prompts: usize,
    /// and when it lasted this many minutes.
    pub min_minutes: usize,
    /// A new insight: entries from this many sessions.
    pub insight_sessions: usize,
    /// A change is for the team when its cases come from this many people.
    pub team_people: usize,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            min_prompts: miner::MIN_PROMPTS,
            min_minutes: miner::MIN_MINUTES,
            insight_sessions: grouper::INSIGHT_SESSIONS,
            team_people: TEAM_PEOPLE,
        }
    }
}

/// A short hash of the prompt texts and the numbers of the steps: runs with the same version
/// ran the same pipeline. A test fails when it is out of date.
pub const PIPELINE_VERSION: &str = "81113a447580";

/// The Miner's part of `PIPELINE_VERSION`: a record or checkpoint of another `MINER_VERSION`
/// is reviewed again from scratch, so changing any other step keeps the Miner's cache.
pub const MINER_VERSION: &str = "d56a4f7827b7";

/// A model call for the host to make: send `prompt`, then pass the answer's text to `apply`
/// with `id`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Call {
    pub id: String,
    pub prompt: Prompt,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum NocturneError {
    /// The answer holds no JSON object. Ask again.
    #[error("no JSON object in the answer: {0:?}")]
    NoJson(String),
    /// No call with this id is waiting for an answer.
    #[error("no call {0:?} is waiting for an answer")]
    UnknownCall(String),
    /// Calls are still waiting for answers.
    #[error("calls are still waiting for answers")]
    NotFinished,
}

impl NocturneError {
    /// The error's code, as a host names it.
    pub fn code(&self) -> &'static str {
        match self {
            Self::NoJson(_) => "ARCHESTRA_NOCTURNE_NO_JSON",
            Self::UnknownCall(_) => "ARCHESTRA_NOCTURNE_UNKNOWN_CALL",
            Self::NotFinished => "ARCHESTRA_NOCTURNE_NOT_FINISHED",
        }
    }

    fn no_json(answer: &str) -> Self {
        Self::NoJson(text::head(answer, 200).to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grouper::{INSIGHT_SESSIONS, NEEDED_CHARS, PER_CALL, QUOTES_MAX};
    use crate::miner::{CHECKPOINT_FORMAT, MIN_MINUTES, MIN_PROMPTS};
    use crate::prompts::{
        CURATOR_AGENT, CURATOR_AGENT_PERSONAL, CURATOR_AGENT_REPO, GROUPER, GROUPER_CONSOLIDATE,
        MINER, SYSTEM,
    };
    use crate::render::RENDERER_VERSION;
    use crate::weight::{SkillRuns, WeightConfig};

    /// FNV-1a over the texts and the numbers, as 12 hex digits.
    fn fnv12(texts: &[&str], numbers: &[(&str, usize)]) -> String {
        let mut text = String::new();
        for t in texts {
            text += t;
            text.push('\0');
        }
        for (name, n) in numbers {
            text += &format!("{name}={n}\n");
        }
        let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
        for b in text.bytes() {
            hash ^= u64::from(b);
            hash = hash.wrapping_mul(0x0100_0000_01b3);
        }
        format!("{hash:016x}")[..12].to_owned()
    }

    fn miner_fingerprint() -> String {
        fnv12(
            &[SYSTEM, MINER],
            &[
                ("MIN_PROMPTS", MIN_PROMPTS),
                ("MIN_MINUTES", MIN_MINUTES),
                ("RENDERER_VERSION", RENDERER_VERSION),
                ("CHECKPOINT_FORMAT", CHECKPOINT_FORMAT),
            ],
        )
    }

    fn fingerprint() -> String {
        let numbers = [
            ("MIN_PROMPTS", MIN_PROMPTS),
            ("MIN_MINUTES", MIN_MINUTES),
            ("INSIGHT_SESSIONS", INSIGHT_SESSIONS),
            ("PER_CALL", PER_CALL),
            ("NEEDED_CHARS", NEEDED_CHARS),
            ("QUOTES_MAX", QUOTES_MAX),
            ("TEAM_PEOPLE", TEAM_PEOPLE),
            ("RENDERER_VERSION", RENDERER_VERSION),
            ("CHECKPOINT_FORMAT", CHECKPOINT_FORMAT),
        ];
        // The budgets shape what the Curator may propose as much as its prompt does.
        let budgets = format!("{:?} {}", WeightConfig::default(), SkillRuns::PRIOR_PIECES);
        fnv12(
            &[
                &budgets,
                SYSTEM,
                MINER,
                GROUPER,
                GROUPER_CONSOLIDATE,
                CURATOR_AGENT,
                CURATOR_AGENT_REPO,
                CURATOR_AGENT_PERSONAL,
                CURATOR_SUBAGENT,
            ],
            &numbers,
        )
    }

    #[test]
    fn thresholds_stored_by_an_older_version_still_read() {
        let stored = serde_json::json!({ "min_prompts": 5, "rule_sessions": 3, "skill_days": 3 });
        let read: Thresholds = serde_json::from_value(stored).unwrap();
        assert_eq!(
            read,
            Thresholds {
                min_prompts: 5,
                ..Thresholds::default()
            }
        );
    }

    #[test]
    fn the_pipeline_version_is_up_to_date() {
        let got = fingerprint();
        assert_eq!(
            PIPELINE_VERSION, got,
            "the prompts or the numbers changed: set PIPELINE_VERSION to {got:?}"
        );
    }

    #[test]
    fn the_miner_version_is_up_to_date() {
        let got = miner_fingerprint();
        assert_eq!(
            MINER_VERSION, got,
            "the Miner's prompts or numbers changed: set MINER_VERSION to {got:?}"
        );
    }
}
