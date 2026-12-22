//! The shadow failure-class sheet: every insight a run produced, whatever became of it, as a
//! row for a person to label with one preregistered failure class. Curated proposals alone
//! would hide what never became one, so skipped insights, turned-away drafts, insights no scope
//! took up and those of a failed scope are rows too.
//!
//! Rows are keyed and ordered by an opaque hash, so a blind sheet and an open one of the same
//! run share row ids (to join labels back to strata afterwards) while the blind one shows
//! neither the stratum nor any of the model's own reasons.

use std::collections::{BTreeMap, BTreeSet};

use nocturne_core::sha256_hex;
use serde::{Deserialize, Serialize};

/// The preregistered label domain.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum FailureClass {
    Routing,
    Contract,
    Workflow,
    Check,
    ToolService,
    Capability,
    Horizon,
    Unknown,
    Mixed,
    NotApplicable,
}

const DOMAIN: [FailureClass; 10] = [
    FailureClass::Routing,
    FailureClass::Contract,
    FailureClass::Workflow,
    FailureClass::Check,
    FailureClass::ToolService,
    FailureClass::Capability,
    FailureClass::Horizon,
    FailureClass::Unknown,
    FailureClass::Mixed,
    FailureClass::NotApplicable,
];

/// What of a run's `report.json` the sheet reads; the rest is ignored.
#[derive(Debug, Deserialize)]
pub struct RunReport {
    #[serde(default)]
    insights: Vec<InsightIn>,
    #[serde(default)]
    scopes: Vec<ScopeIn>,
}

#[derive(Debug, Deserialize)]
struct InsightIn {
    id: String,
    #[serde(default)]
    what: String,
    #[serde(default)]
    description: String,
}

#[derive(Debug, Deserialize)]
struct ScopeIn {
    #[serde(default)]
    insights: Vec<String>,
    #[serde(default)]
    failure: Option<String>,
    #[serde(default)]
    failures: Vec<String>,
    #[serde(default)]
    skipped: Vec<SkippedIn>,
    #[serde(default)]
    routed: Vec<RoutedIn>,
    #[serde(default)]
    rejected: Vec<TurnedIn>,
    #[serde(default)]
    abstained: Vec<TurnedIn>,
}

#[derive(Debug, Deserialize)]
struct SkippedIn {
    insight_id: String,
    #[serde(default)]
    category: String,
    #[serde(default)]
    detail: String,
}

#[derive(Debug, Deserialize)]
struct RoutedIn {
    #[serde(default)]
    insight_ids: Vec<String>,
    #[serde(default)]
    rationale: String,
}

#[derive(Debug, Deserialize)]
struct TurnedIn {
    #[serde(default)]
    insight_ids: Vec<String>,
    #[serde(default)]
    code: String,
    #[serde(default)]
    reason: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Stratum {
    CuratedProposal,
    SkippedInsight,
    /// A draft turned away, or an insight no scope took up.
    NonProposal,
    /// An insight of a scope whose agent run failed before deciding about it.
    UpstreamFailure,
}

#[derive(Debug, Serialize)]
pub struct Insight {
    pub id: String,
    pub what: String,
    pub description: String,
}

#[derive(Debug, Serialize)]
pub struct Row {
    pub row: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stratum: Option<Stratum>,
    pub insights: Vec<Insight>,
    /// The model's own reason (rationale, skip category and detail, rejection reason).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_hint: Option<String>,
    /// For the rater.
    pub label: Option<FailureClass>,
}

#[derive(Debug, Serialize)]
pub struct Sheet {
    pub blind: bool,
    pub label_domain: [FailureClass; 10],
    pub rows: Vec<Row>,
}

struct Draft {
    stratum: Stratum,
    insight_ids: Vec<String>,
    hint: Option<String>,
}

pub fn sheet(report: &RunReport, blind: bool) -> Sheet {
    let mut drafts = Vec::new();
    let mut curated = BTreeSet::new();
    for scope in &report.scopes {
        let mut decided = BTreeSet::new();
        for r in &scope.routed {
            decided.extend(r.insight_ids.iter().cloned());
            drafts.push(Draft {
                stratum: Stratum::CuratedProposal,
                insight_ids: r.insight_ids.clone(),
                hint: Some(r.rationale.clone()),
            });
        }
        for s in &scope.skipped {
            decided.insert(s.insight_id.clone());
            drafts.push(Draft {
                stratum: Stratum::SkippedInsight,
                insight_ids: vec![s.insight_id.clone()],
                hint: Some(format!("{}: {}", s.category, s.detail)),
            });
        }
        // A turn-away tied to no insight (a target that did not resolve) has nothing to label.
        for t in scope
            .rejected
            .iter()
            .chain(&scope.abstained)
            .filter(|t| !t.insight_ids.is_empty())
        {
            decided.extend(t.insight_ids.iter().cloned());
            drafts.push(Draft {
                stratum: Stratum::NonProposal,
                insight_ids: t.insight_ids.clone(),
                hint: Some(format!("{}: {}", t.code, t.reason)),
            });
        }
        let failure = scope
            .failure
            .iter()
            .chain(&scope.failures)
            .cloned()
            .collect::<Vec<_>>()
            .join("; ");
        for id in scope.insights.iter().filter(|id| !decided.contains(*id)) {
            drafts.push(Draft {
                stratum: match failure.is_empty() {
                    true => Stratum::NonProposal,
                    false => Stratum::UpstreamFailure,
                },
                insight_ids: vec![id.clone()],
                hint: (!failure.is_empty()).then(|| failure.clone()),
            });
        }
        curated.extend(scope.insights.iter().cloned());
        curated.extend(decided);
    }
    for insight in report.insights.iter().filter(|i| !curated.contains(&i.id)) {
        drafts.push(Draft {
            stratum: Stratum::NonProposal,
            insight_ids: vec![insight.id.clone()],
            hint: None,
        });
    }
    let by_id: BTreeMap<&str, &InsightIn> =
        report.insights.iter().map(|i| (i.id.as_str(), i)).collect();
    // A row's id hashes its insights and how many rows of the same insights came before it:
    // nothing of the stratum, so the id cannot tell a blind rater what became of the row.
    let mut occurrences: BTreeMap<Vec<String>, usize> = BTreeMap::new();
    let mut rows: Vec<Row> = drafts
        .into_iter()
        // Only insights the run reported: an id the model made up is no evidence to label.
        .filter_map(|mut d| {
            d.insight_ids.retain(|id| by_id.contains_key(id.as_str()));
            (!d.insight_ids.is_empty()).then_some(d)
        })
        .map(|d| {
            let mut ids = d.insight_ids.clone();
            ids.sort();
            let n = occurrences.entry(ids.clone()).or_default();
            let id = sha256_hex(format!("{}\0{n}", ids.join("\0")).as_bytes())[..16].to_owned();
            *n += 1;
            (id, d)
        })
        .map(|(row, d)| Row {
            row,
            stratum: (!blind).then_some(d.stratum),
            insights: d
                .insight_ids
                .iter()
                .map(|id| Insight {
                    id: id.clone(),
                    what: by_id
                        .get(id.as_str())
                        .map_or_else(String::new, |i| i.what.clone()),
                    description: by_id
                        .get(id.as_str())
                        .map_or_else(String::new, |i| i.description.clone()),
                })
                .collect(),
            model_hint: d.hint.filter(|_| !blind),
            label: None,
        })
        .collect();
    rows.sort_by(|a, b| a.row.cmp(&b.row));
    Sheet {
        blind,
        label_domain: DOMAIN,
        rows,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn report() -> RunReport {
        serde_json::from_value(json!({
            "run_folder": "ignored",
            "insights": [
                {"id": "i1", "what": "lint step missing", "description": "d1", "weight": 3.0},
                {"id": "i2", "what": "flaky e2e", "description": "d2"},
                {"id": "i3", "what": "wrong branch", "description": "d3"},
                {"id": "i4", "what": "never curated", "description": "d4"},
                {"id": "i5", "what": "lost to a crash", "description": "d5"},
            ],
            "scopes": [
                {"scope": "repo:x", "insights": ["i1", "i2", "i3"], "failure": null,
                 "routed": [{"insight_ids": ["i1"], "rationale": "RATIONALE_HINT"}],
                 "skipped": [{"insight_id": "i2", "category": "no_matching_sink", "detail": "SKIP_HINT"}],
                 "rejected": [{"insight_ids": ["i3"], "code": "no_grounding", "reason": "REJECT_HINT"}],
                 "abstained": [], "failures": []},
                {"scope": "personal", "insights": ["i5"], "failure": "FAILURE_HINT",
                 "routed": [], "skipped": [], "rejected": [], "abstained": [], "failures": []},
            ],
        }))
        .unwrap()
    }

    #[test]
    fn every_insight_is_a_row_whatever_became_of_it() {
        let sheet = sheet(&report(), false);
        let strata: BTreeMap<String, Stratum> = sheet
            .rows
            .iter()
            .map(|r| (r.insights[0].id.clone(), r.stratum.unwrap()))
            .collect();
        assert_eq!(strata["i1"], Stratum::CuratedProposal);
        assert_eq!(strata["i2"], Stratum::SkippedInsight);
        assert_eq!(strata["i3"], Stratum::NonProposal);
        assert_eq!(strata["i4"], Stratum::NonProposal);
        assert_eq!(strata["i5"], Stratum::UpstreamFailure);
        assert_eq!(sheet.rows.len(), 5);
    }

    #[test]
    fn a_blind_sheet_shows_no_stratum_and_no_model_reason_and_keeps_row_ids() {
        let open = sheet(&report(), false);
        let blind = sheet(&report(), true);
        let out = serde_json::to_string(&blind).unwrap();
        for hint in [
            "RATIONALE_HINT",
            "SKIP_HINT",
            "no_matching_sink",
            "REJECT_HINT",
            "FAILURE_HINT",
        ] {
            assert!(!out.contains(hint), "{hint}");
        }
        assert!(
            blind
                .rows
                .iter()
                .all(|r| r.stratum.is_none() && r.model_hint.is_none())
        );
        let ids = |s: &Sheet| s.rows.iter().map(|r| r.row.clone()).collect::<Vec<_>>();
        assert_eq!(ids(&open), ids(&blind));
        assert!(
            serde_json::to_string(&open)
                .unwrap()
                .contains("RATIONALE_HINT")
        );
    }

    #[test]
    fn a_turn_away_tied_to_no_insight_is_no_row() {
        let mut r = report();
        r.scopes[0].abstained.push(TurnedIn {
            insight_ids: Vec::new(),
            code: "unresolved".into(),
            reason: "x".into(),
        });
        assert_eq!(sheet(&r, false).rows.len(), 5);
    }

    #[test]
    fn a_row_id_does_not_depend_on_its_stratum() {
        let one = |scope: serde_json::Value| -> String {
            let r: RunReport = serde_json::from_value(json!({
                "insights": [{"id": "i1", "what": "w", "description": "d"}],
                "scopes": [scope],
            }))
            .unwrap();
            sheet(&r, true).rows[0].row.clone()
        };
        let routed =
            one(json!({"insights": ["i1"], "routed": [{"insight_ids": ["i1"], "rationale": "r"}]}));
        let skipped = one(
            json!({"insights": ["i1"], "skipped": [{"insight_id": "i1", "category": "c", "detail": "d"}]}),
        );
        assert_eq!(routed, skipped);
    }

    #[test]
    fn an_id_the_run_never_reported_is_no_row() {
        let mut r = report();
        r.scopes[0].rejected.push(TurnedIn {
            insight_ids: vec!["I999".into()],
            code: "unknown_insight".into(),
            reason: "x".into(),
        });
        let sheet = sheet(&r, true);
        assert_eq!(sheet.rows.len(), 5);
        assert!(
            sheet
                .rows
                .iter()
                .all(|row| row.insights.iter().all(|i| i.id != "I999"))
        );
    }
}
