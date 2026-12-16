//! The Dreamer: finds what repeats in a person's coding agent sessions and proposes changes to
//! the agent's setup. Pure: the host reads the files, calls the model and stores the results;
//! this crate builds the prompts and applies the answers.
//!
//! 1. Miner: `parts` of a `Session`, a `miner_prompt` for each, `parse_miner_answer` into the
//!    session's `Record`.
//! 2. Grouper: `GrouperState` puts the `Entry`s of the records into `Insight`s, one call at a time.
//! 3. Curator: `CuratorState` turns the insights into `Proposal`s; the calls of one phase can run
//!    at the same time.
//!
//! The states serialize to JSON, so the host can keep them between calls.

mod curator;
mod entry;
mod grouper;
mod miner;
mod prompts;
mod render;
mod repo;
mod search;
mod session;
mod text;

pub mod corpus;
pub mod eligibility;
pub mod fit;
pub mod lanes;
pub mod partition;
pub mod sink;
pub mod weight;

pub use curator::{
    AgentSetup, Audience, Change, CuratorInput, CuratorOutput, CuratorState, Destination, Lesson,
    NewSkill, Proposal, ProposalCount, RuleFile, Skill, SkillEditPart, SkillScope,
};
pub use entry::{Entry, EntryKind, EntryOrigin, Insight, InsightCount, Share, project};
pub use grouper::{GrouperInput, GrouperState};
pub use miner::{
    MinerOutcome, NextIds, Part, Problem, Record, SkipReason, Task, miner_prompt,
    parse_miner_answer, parts, parts_with,
};
pub use prompts::SYSTEM;
pub use render::RENDERER_VERSION;
pub use repo::{CanonicalRepo, NotCanonical, canonical_repo};
pub use session::{ClaudeCode, Compaction, Event, Role, Session, SessionSource};

use serde::{Deserialize, Serialize};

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
            rule_sessions: curator::RULE_SESSIONS,
            edit_sessions: curator::EDIT_SESSIONS,
            setup_sessions: curator::SETUP_SESSIONS,
            skill_sessions: curator::SKILL_SESSIONS,
            skill_days: curator::SKILL_DAYS,
            team_people: curator::TEAM_PEOPLE,
        }
    }
}

/// A short hash of the prompt texts and the numbers of the steps: runs with the same version
/// ran the same pipeline. A test fails when it is out of date.
pub const PIPELINE_VERSION: &str = "5591f9e62a52";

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
    use crate::curator::{
        BATCH_CHARS, EDIT_LINES, EDIT_SESSIONS, LINE_CHARS, LINE_CHARS_MAX, RULE_SESSIONS,
        SETUP_SESSIONS, SKILL_DAYS, SKILL_SESSIONS,
    };
    use crate::grouper::{CLOSEST, EARLIER_MAX, INSIGHT_SESSIONS, NEEDED_CHARS, PER_CALL};
    use crate::miner::{MIN_MINUTES, MIN_PROMPTS};
    use crate::prompts::{CURATOR, EDIT_SKILL, GROUPER, MERGE, MINER, NEW_SKILL, RULE};
    use crate::render::RENDERER_VERSION;

    /// FNV-1a over the prompts and the numbers, as 12 hex digits.
    fn fingerprint() -> String {
        let numbers = [
            ("MIN_PROMPTS", MIN_PROMPTS),
            ("MIN_MINUTES", MIN_MINUTES),
            ("INSIGHT_SESSIONS", INSIGHT_SESSIONS),
            ("PER_CALL", PER_CALL),
            ("CLOSEST", CLOSEST),
            ("EARLIER_MAX", EARLIER_MAX),
            ("NEEDED_CHARS", NEEDED_CHARS),
            ("RULE_SESSIONS", RULE_SESSIONS),
            ("EDIT_SESSIONS", EDIT_SESSIONS),
            ("EDIT_LINES", EDIT_LINES),
            ("LINE_CHARS", LINE_CHARS),
            ("LINE_CHARS_MAX", LINE_CHARS_MAX),
            ("SKILL_SESSIONS", SKILL_SESSIONS),
            ("SKILL_DAYS", SKILL_DAYS),
            ("SETUP_SESSIONS", SETUP_SESSIONS),
            ("BATCH_CHARS", BATCH_CHARS),
            ("RENDERER_VERSION", RENDERER_VERSION),
        ];
        let mut text = String::new();
        for prompt in [
            SYSTEM, MINER, GROUPER, CURATOR, MERGE, RULE, EDIT_SKILL, NEW_SKILL,
        ] {
            text += prompt;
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

    #[test]
    fn the_pipeline_version_is_up_to_date() {
        let got = fingerprint();
        assert_eq!(
            PIPELINE_VERSION, got,
            "the prompts or the numbers changed: set PIPELINE_VERSION to {got:?}"
        );
    }
}
