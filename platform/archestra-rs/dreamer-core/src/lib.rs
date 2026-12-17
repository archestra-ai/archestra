//! The Dreamer: finds what repeats in a person's coding agent sessions and proposes changes to
//! the agent's setup. Pure: the host reads the files, calls the model and stores the results;
//! this crate builds the prompts and applies the answers.
//!
//! 1. Miner: `plan_review` of a `Session` from its last `MinerCheckpoint`, a `miner_prompt` for
//!    the part, `parse_miner_answer` into the session's `Record`.
//! 2. Grouper: `lanes::plan_lanes` splits the run into lanes; a `GrouperState` per lane puts the
//!    unseen `Entry`s into insights, one call at a time; `grouper::merge` reconciles the lanes.
//! 3. Curator: an agent per scope (`curator_agent_system_prompt`) whose proposals go through
//!    `sink`; `checkout` indexes the scope's repository for it.
//!
//! The states serialize to JSON, so the host can keep them between calls.

mod entry;
mod hash;
mod miner;
mod prompts;
mod render;
mod repo;
mod search;
mod session;
mod text;

pub mod checkout;
pub mod corpus;
pub mod eligibility;
pub mod fit;
pub mod grouper;
pub mod lanes;
pub mod partition;
pub mod sink;
pub mod weight;

pub use entry::{Entry, EntryKind, EntryOrigin, project};
pub use grouper::{GrouperLaneInput, GrouperState};
pub use hash::sha256_hex;
pub use miner::{
    MinerCheckpoint, MinerOutcome, MinerPlan, NextIds, Part, Problem, PromptLabels, Record,
    SkipReason, Task, miner_prompt, parse_miner_answer, plan_review,
};
pub use prompts::{AgentScope, SYSTEM, curator_agent_system_prompt};
pub use render::RENDERER_VERSION;
pub use repo::{CanonicalRepo, NotCanonical, canonical_repo};
pub use session::{ClaudeCode, Compaction, Event, Role, Session, SessionSource};

use serde::{Deserialize, Serialize};

/// Who a proposal is for: its one person, or the team of its repository.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Audience {
    Personal,
    Team,
}

/// Whose a skill is, as a person's setup upload says it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkillScope {
    /// The person's own, for every repo.
    Personal,
    /// Shared in the repo of this name.
    Repo(String),
    /// The person's, in this folder.
    Folder(String),
}

// Thresholds of a change, counted over the sessions of its cases. Kept in `Thresholds` for the
// settings that store them; the agent curator's sink weighs evidence instead.
const RULE_SESSIONS: usize = 3;
const EDIT_SESSIONS: usize = 2;
const SKILL_SESSIONS: usize = 3;
const SKILL_DAYS: usize = 3;
const SETUP_SESSIONS: usize = 2;
/// A change is for the team when its cases come from this many people.
const TEAM_PEOPLE: usize = 2;

/// The thresholds of the steps: how much a session, an insight and each kind of change need.
/// A field the host leaves out keeps its default, the numbers of the pipeline.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Thresholds {
    /// A session gets a record from this many typed prompts,
    pub min_prompts: usize,
    /// and when it lasted this many minutes.
    pub min_minutes: usize,
    /// A new insight: entries from this many sessions.
    pub insight_sessions: usize,
    /// A rule: cases from this many sessions.
    pub rule_sessions: usize,
    /// A skill edit: cases from this many sessions.
    pub edit_sessions: usize,
    /// A fix by a coding agent: cases from this many sessions.
    pub setup_sessions: usize,
    /// A new skill: cases from this many sessions,
    pub skill_sessions: usize,
    /// on this many days.
    pub skill_days: usize,
    /// A change is for the team when its cases come from this many people.
    pub team_people: usize,
}

impl Default for Thresholds {
    fn default() -> Self {
        Self {
            min_prompts: miner::MIN_PROMPTS,
            min_minutes: miner::MIN_MINUTES,
            insight_sessions: grouper::INSIGHT_SESSIONS,
            rule_sessions: RULE_SESSIONS,
            edit_sessions: EDIT_SESSIONS,
            setup_sessions: SETUP_SESSIONS,
            skill_sessions: SKILL_SESSIONS,
            skill_days: SKILL_DAYS,
            team_people: TEAM_PEOPLE,
        }
    }
}

/// A short hash of the prompt texts and the numbers of the steps: runs with the same version
/// ran the same pipeline. A test fails when it is out of date.
pub const PIPELINE_VERSION: &str = "d350a63681d9";

/// The Miner's part of `PIPELINE_VERSION`: a record or checkpoint of another `MINER_VERSION`
/// is reviewed again from scratch, so changing any other step keeps the Miner's cache.
pub const MINER_VERSION: &str = "9fc4f16a3989";

/// A model call for the host to make: send `prompt` with the `SYSTEM` prompt, then pass the
/// answer's text to `apply` with `id`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Call {
    pub id: String,
    pub prompt: String,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum DreamerError {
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

impl DreamerError {
    fn no_json(answer: &str) -> Self {
        Self::NoJson(text::head(answer, 200).to_owned())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::grouper::{CLOSEST, EARLIER_MAX, INSIGHT_SESSIONS, NEEDED_CHARS, PER_CALL};
    use crate::miner::{MIN_MINUTES, MIN_PROMPTS};
    use crate::prompts::{
        CURATOR_AGENT, CURATOR_AGENT_PERSONAL, CURATOR_AGENT_REPO, GROUPER, MINER,
    };
    use crate::render::RENDERER_VERSION;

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
            ],
        )
    }

    fn fingerprint() -> String {
        let numbers = [
            ("MIN_PROMPTS", MIN_PROMPTS),
            ("MIN_MINUTES", MIN_MINUTES),
            ("INSIGHT_SESSIONS", INSIGHT_SESSIONS),
            ("PER_CALL", PER_CALL),
            ("CLOSEST", CLOSEST),
            ("EARLIER_MAX", EARLIER_MAX),
            ("NEEDED_CHARS", NEEDED_CHARS),
            ("TEAM_PEOPLE", TEAM_PEOPLE),
            ("RENDERER_VERSION", RENDERER_VERSION),
        ];
        fnv12(
            &[
                SYSTEM,
                MINER,
                GROUPER,
                CURATOR_AGENT,
                CURATOR_AGENT_REPO,
                CURATOR_AGENT_PERSONAL,
            ],
            &numbers,
        )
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
