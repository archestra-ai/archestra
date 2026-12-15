//! The calls to Archestra for the dreamer, under `/api/dreamer`: the records
//! of the sessions, and the agent setup of the person. The user is the one
//! whose API key it is; no body names them. A private session is never sent.

use std::collections::BTreeMap;
use std::time::Duration;

use dreamer_core::{AgentSetup, Problem, RuleFile, Skill, Task};
use serde::{Deserialize, Serialize};

use crate::rooms::api::{Client, Failure};

/// How long one call may take: a batch of records can be a few megabytes.
const DEADLINE: Duration = Duration::from_secs(60);
/// The largest answer read.
const ANSWER_MAX: usize = 1024 * 1024;
/// Records one call sends at most.
pub(crate) const BATCH: usize = 200;

/// One session's record as Archestra takes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RecordBody {
    pub session_id: String,
    /// The git remote of the session's folder, or "".
    pub repo: String,
    /// The repo's name, or "no repo".
    pub project: String,
    /// The date of the session's last message, `YYYY-MM-DD`.
    pub day: String,
    pub title: String,
    pub prompts_reviewed: usize,
    pub miner_version: String,
    pub tasks: Vec<TaskBody>,
    pub problems: Vec<ProblemBody>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct TaskBody {
    pub id: String,
    pub did: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub skill: String,
    pub steps: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct ProblemBody {
    pub id: String,
    pub what: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub quote: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub skill: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub needed: String,
}

impl From<&Task> for TaskBody {
    fn from(task: &Task) -> Self {
        Self {
            id: task.id.clone(),
            did: task.did.clone(),
            skill: task.skill.clone(),
            steps: task.steps.clone(),
        }
    }
}

impl From<&Problem> for ProblemBody {
    fn from(problem: &Problem) -> Self {
        Self {
            id: problem.id.clone(),
            what: problem.what.clone(),
            quote: problem.quote.clone(),
            skill: problem.skill.clone(),
            needed: problem.needed.clone(),
        }
    }
}

/// The agent setup as Archestra takes it: the core's `AgentSetup` with its
/// fields in camelCase.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SetupBody<'a> {
    rule_files: &'a [RuleFile],
    skills: &'a [Skill],
    repo_roots: &'a BTreeMap<String, String>,
}

/// The answer of `POST /api/dreamer/records`.
#[derive(Debug, Deserialize)]
pub(crate) struct Saved {
    pub created: u64,
    pub updated: u64,
}

pub(crate) struct Archestra {
    client: Client,
}

impl Archestra {
    pub(crate) fn new(url: &str, key: &str) -> Result<Self, Failure> {
        Ok(Self {
            client: Client::under("/api/dreamer", url, key, DEADLINE)?,
        })
    }

    /// The Archestra of a connection: with its key, or with the login.
    pub(crate) async fn of(
        home: &std::path::Path,
        connection: &super::state::Connection,
    ) -> Result<Self, Failure> {
        if !connection.login {
            return Self::new(&connection.url, &connection.key);
        }
        Ok(Self {
            client: Client::with_login("/api/dreamer", home, &connection.url, DEADLINE).await?,
        })
    }

    /// Reads one record of the person: the key works and the dreamer is on.
    pub(crate) async fn check(&self) -> Result<(), Failure> {
        self.client
            .call(reqwest::Method::GET, "/records?limit=1", None, ANSWER_MAX)
            .await?;
        Ok(())
    }

    /// Sends at most `BATCH` records. A session sent before has its record
    /// replaced.
    pub(crate) async fn send(&self, records: &[&RecordBody]) -> Result<Saved, Failure> {
        let body = serde_json::to_vec(records).expect("records are JSON");
        let answer = self
            .client
            .call(
                reqwest::Method::POST,
                "/records",
                Some(("application/json", body)),
                ANSWER_MAX,
            )
            .await?;
        serde_json::from_slice(&answer).map_err(|error| {
            Failure::Network(format!(
                "an answer that is not what the API gives ({error})"
            ))
        })
    }

    /// Replaces the agent setup Archestra has of the person.
    pub(crate) async fn put_setup(&self, setup: &AgentSetup) -> Result<(), Failure> {
        let body = SetupBody {
            rule_files: &setup.rule_files,
            skills: &setup.skills,
            repo_roots: &setup.repo_roots,
        };
        let body = serde_json::to_vec(&body).expect("the setup is JSON");
        self.client
            .call(
                reqwest::Method::PUT,
                "/setup",
                Some(("application/json", body)),
                ANSWER_MAX,
            )
            .await?;
        Ok(())
    }
}
