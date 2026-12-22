//! What people decided on a scope's earlier proposals: each one they rated or applied, as a file
//! the scope's agent reads when it needs it. Nothing is summed up here, and the sink still holds
//! back a repeat of what was turned down.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::corpus::Day;
use crate::evidence::{EvidenceFile, one_line};
use crate::outcome::StoredChange;
use crate::partition::InsightId;
use crate::pending::reaches;
use crate::sink::ChangeKind;
use crate::{Audience, CanonicalRepo};

/// A proposal people decided on, as a host reads it back.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct StoredDecision {
    pub id: String,
    pub day: Day,
    pub change: StoredChange,
    pub insights: Vec<InsightId>,
    pub rating: Option<StoredRating>,
    pub fate: Option<Fate>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct StoredRating {
    pub label: Rating,
    /// What the person wrote beside it; may be empty.
    pub feedback: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Rating {
    Good,
    Bad,
}

/// Where a proposal someone applied is now.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Fate {
    PullRequestOpen,
    PullRequestMerged,
    PullRequestClosed,
    /// Written to the person's own files.
    Applied,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct HistoryRequest {
    /// The scope's repository, or its person.
    pub repo: Option<CanonicalRepo>,
    pub owner: Option<String>,
    pub stored: Vec<StoredDecision>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct History {
    /// The ids of the proposals the files are of.
    pub told: Vec<String>,
    pub files: Vec<EvidenceFile>,
    /// The files of the proposals that answered each insight, for its line of the index.
    pub decided: BTreeMap<InsightId, Vec<String>>,
}

/// The decisions that reach the scope's own recipients, the newest first.
pub fn history(request: HistoryRequest) -> History {
    let HistoryRequest {
        repo,
        owner,
        mut stored,
    } = request;
    stored.retain(|d| reaches(&d.change, repo.as_ref(), owner.as_deref()));
    if stored.is_empty() {
        return History::default();
    }
    stored.sort_by(|a, b| (b.day, &a.id).cmp(&(a.day, &b.id)));
    let mut out = History::default();
    let mut index = format!(
        "# Earlier proposals people decided on ({}, newest first)\n",
        stored.len()
    );
    for decision in &stored {
        out.told.push(decision.id.clone());
        let path = format!("history/{}.md", decision.id);
        let _ = write!(
            index,
            "\n## {}\n{}\nfile: /evidence/{path}\n",
            decision.title(),
            decision.verdict()
        );
        for insight in &decision.insights {
            (out.decided.entry(insight.clone()).or_default()).push(format!("/evidence/{path}"));
        }
        out.files.push(file(path, decision.text()));
    }
    out.files.insert(0, file("history/INDEX.md".into(), index));
    out
}

fn file(path: String, text: String) -> EvidenceFile {
    EvidenceFile {
        path,
        lines: text.lines().count(),
        text,
    }
}

impl StoredDecision {
    fn title(&self) -> String {
        let target = match &self.change.body["handoff"]["title"] {
            Value::String(title) => title,
            _ => &self.change.target,
        };
        format!(
            "{} | {} | {}",
            self.day,
            crate::text::variant_name(&self.change.change_kind),
            one_line(target)
        )
    }

    fn verdict(&self) -> String {
        let mut lines = Vec::new();
        if let Some(StoredRating { label, feedback }) = &self.rating {
            let label = match label {
                Rating::Good => "good",
                Rating::Bad => "bad",
            };
            // What someone says of their own broken tool is read by no agent.
            let private = self.change.scope == Audience::Personal
                && self.change.change_kind == ChangeKind::Handoff;
            lines.push(match one_line(feedback) {
                said if said.is_empty() || private => format!("rated: {label}"),
                said => format!("rated: {label}, with the comment: {said}"),
            });
        }
        if let Some(fate) = self.fate {
            let fate = match fate {
                Fate::PullRequestOpen => "a pull request is open",
                Fate::PullRequestMerged => "its pull request merged",
                Fate::PullRequestClosed => "its pull request was closed without merging",
                Fate::Applied => "applied to the person's files",
            };
            lines.push(format!("then: {fate}"));
        }
        lines.join("\n")
    }

    fn text(&self) -> String {
        let body = &self.change.body;
        let insights: Vec<&str> = self.insights.iter().map(|i| i.0.as_str()).collect();
        let what: Map<String, Value> = ["edits", "additional_files", "references", "handoff"]
            .into_iter()
            .filter(|field| !body[*field].is_null())
            .map(|field| (field.to_owned(), body[field].clone()))
            .collect();
        format!(
            "# {}\n{}\ninsights: {}\n\n## Rationale\n{}\n\n## What it proposed\n{:#}\n",
            self.title(),
            self.verdict(),
            insights.join(", "),
            body["rationale"].as_str().unwrap_or_default(),
            Value::Object(what),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outcome::StoredCitation;
    use serde_json::json;

    fn app() -> CanonicalRepo {
        CanonicalRepo::try_from("github.com/acme/app".to_owned()).unwrap()
    }

    fn decision(id: &str, day: &str, scope: Audience, kind: ChangeKind) -> StoredDecision {
        StoredDecision {
            id: id.into(),
            day: serde_json::from_value(json!(day)).unwrap(),
            change: StoredChange {
                change_kind: kind,
                scope,
                repo: Some(app()),
                target: "AGENTS.md".into(),
                body: json!({"rationale": "why", "edits": [{"old": "", "new": "- a rule"}]}),
                citations: Some(vec![StoredCitation {
                    user_id: "alice".into(),
                    canonical_repo: Some(app()),
                }]),
            },
            insights: vec![InsightId("i1".into())],
            rating: Some(StoredRating {
                label: Rating::Bad,
                feedback: "too\nvague".into(),
            }),
            fate: None,
        }
    }

    #[test]
    fn a_scope_reads_the_decisions_that_reach_it_newest_first() {
        let request = |repo, owner: Option<&str>| HistoryRequest {
            repo,
            owner: owner.map(str::to_owned),
            stored: vec![
                decision("old", "2026-12-01", Audience::Team, ChangeKind::Rule),
                decision("new", "2026-12-09", Audience::Team, ChangeKind::Rule),
                decision("own", "2026-12-05", Audience::Personal, ChangeKind::Rule),
            ],
        };
        let paths =
            |h: &History| -> Vec<String> { h.files.iter().map(|f| f.path.clone()).collect() };
        let team = history(request(Some(app()), None));
        assert_eq!(
            paths(&team),
            ["history/INDEX.md", "history/new.md", "history/old.md"]
        );
        assert_eq!(
            team.decided[&InsightId("i1".into())],
            ["/evidence/history/new.md", "/evidence/history/old.md"]
        );
        assert_eq!(team.told, ["new", "old"]);
        let own = history(request(None, Some("alice")));
        assert_eq!(paths(&own), ["history/INDEX.md", "history/own.md"]);
        assert_eq!(history(request(None, Some("bob"))), History::default());
    }

    #[test]
    fn a_comment_on_a_personal_handoff_reaches_no_agent() {
        let said = |scope, kind| {
            decision("d", "2026-12-01", scope, kind)
                .text()
                .contains("vague")
        };
        assert!(said(Audience::Team, ChangeKind::Handoff));
        assert!(said(Audience::Personal, ChangeKind::Rule));
        assert!(!said(Audience::Personal, ChangeKind::Handoff));
    }
}
