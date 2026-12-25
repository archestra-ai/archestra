//! Proposals of earlier runs nobody has rated or applied yet: each is the current answer to its
//! insights. While nothing it rests on has changed, a run leaves its insights alone; else the
//! scope's agent is told of it and replaces it (a new proposal of the same insight), withdraws
//! it, or lets it stand. Saying nothing removes nothing.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::outcome::{StoredChange, excerpt};
use crate::partition::InsightId;
use crate::plan::RunFacts;
use crate::sink::{ChangeKind, ContentHash, Routed};
use crate::{Audience, CanonicalRepo, PIPELINE_VERSION};

/// What a proposal was made from, kept in its body: the same again, a run has nothing to add.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Basis {
    pub pipeline: String,
    /// Its file's text; `None` for a file not there or not read, and a handoff.
    pub base: Option<ContentHash>,
    /// How many entries each of its insights had.
    pub entries: BTreeMap<InsightId, u32>,
}

impl Basis {
    pub(crate) fn of(routed: &Routed, run: &RunFacts) -> Self {
        Self {
            pipeline: PIPELINE_VERSION.to_owned(),
            base: routed.base_hash.clone(),
            entries: entries_of(run, &routed.insight_ids.iter().collect()),
        }
    }
}

fn entries_of(run: &RunFacts, ids: &BTreeSet<&InsightId>) -> BTreeMap<InsightId, u32> {
    let named = run.insights.iter().filter(|i| ids.contains(&i.id));
    named
        .map(|i| (i.id.clone(), crate::fit::saturate(i.entries.len())))
        .collect()
}

/// An open proposal of an earlier run, as a host reads it back.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct StoredPending {
    pub id: String,
    pub change: StoredChange,
    pub insights: Vec<InsightId>,
    /// The hash of its file as it is now; `None` when there is none.
    pub current: Option<ContentHash>,
    /// Why a run hid it, when nothing was proposed for its insights since; `None` while open.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub hidden_because: Option<String>,
}

/// An open proposal as the scope's agent reads it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "ts",
    derive(ts_rs::TS),
    ts(rename = "CuratorPendingProposal")
)]
#[serde(deny_unknown_fields)]
pub struct PendingProposal {
    pub proposal_id: String,
    /// Those of the scope it answers.
    pub insight_ids: Vec<InsightId>,
    pub change: ChangeKind,
    /// The file it changes, or a handoff's title.
    pub target: String,
    pub rationale_excerpt: String,
    /// The text it adds, or what a handoff asks for and of whom.
    pub text_excerpt: String,
    /// It is a handoff that carries tested policy rules.
    #[serde(default)]
    pub has_policy: bool,
    /// Why a run hid it: people no longer see it, and it is told so that it is not proposed
    /// again unawares. `None` for an open one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub hidden_because: Option<String>,
}

impl PendingProposal {
    pub fn is_open(&self) -> bool {
        self.hidden_because.is_none()
    }
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PendingRequest {
    pub run: RunFacts,
    /// The scope's repository, or its person.
    pub repo: Option<CanonicalRepo>,
    pub owner: Option<String>,
    pub insights: Vec<InsightId>,
    pub stored: Vec<StoredPending>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "PendingSettled"))]
pub struct Settled {
    /// Insights whose open proposals all stand as they were made: the agent is not asked.
    pub kept: Vec<InsightId>,
    pub told: Vec<PendingProposal>,
}

pub fn settle(request: &PendingRequest) -> Settled {
    let scope: BTreeSet<&InsightId> = request.insights.iter().collect();
    let reaching: Vec<&StoredPending> = (request.stored.iter())
        .filter(|p| reaches(&p.change, request.repo.as_ref(), request.owner.as_deref()))
        .filter(|p| p.insights.iter().any(|id| scope.contains(id)))
        .collect();
    let mut stands: BTreeMap<&InsightId, bool> = BTreeMap::new();
    for p in reaching.iter().filter(|p| p.hidden_because.is_none()) {
        let unchanged = request.unchanged(p);
        for id in p.insights.iter().filter(|id| scope.contains(id)) {
            *stands.entry(id).or_insert(true) &= unchanged;
        }
    }
    let kept = |id: &InsightId| stands.get(id).copied().unwrap_or_default();
    let tell = |p: &&StoredPending| {
        let asked = |id: &&InsightId| scope.contains(id) && !kept(id);
        let ids: Vec<InsightId> = p.insights.iter().filter(asked).cloned().collect();
        (!ids.is_empty()).then(|| told(p, ids))
    };
    Settled {
        told: reaching.iter().filter_map(tell).collect(),
        kept: (request.insights.iter())
            .filter(|id| kept(id))
            .cloned()
            .collect(),
    }
}

/// Whether the proposal is of the scope's own recipients. A repository's brief is shared, so it
/// never tells a person's own proposals.
pub(crate) fn reaches(p: &StoredChange, repo: Option<&CanonicalRepo>, owner: Option<&str>) -> bool {
    let cited = p.citations.as_deref().unwrap_or_default();
    match (p.scope, repo, owner) {
        (Audience::Team, Some(repo), _) => p.repo.as_ref() == Some(repo),
        (Audience::Personal, _, Some(owner)) => {
            !cited.is_empty() && cited.iter().all(|c| c.user_id == *owner)
        }
        (Audience::Team, None, _) | (Audience::Personal, _, None) => false,
    }
}

impl PendingRequest {
    fn unchanged(&self, p: &StoredPending) -> bool {
        let Ok(basis) = serde_json::from_value::<Basis>(p.change.body["basis"].clone()) else {
            return false;
        };
        basis.pipeline == PIPELINE_VERSION
            && basis.base == p.current
            && basis.entries == entries_of(&self.run, &p.insights.iter().collect())
    }
}

fn told(p: &StoredPending, insight_ids: Vec<InsightId>) -> PendingProposal {
    let body = &p.change.body;
    let added = |edit: &Value| edit["new"].as_str().map(str::to_owned);
    let edits = body["edits"].as_array().into_iter().flatten();
    let text: Vec<String> = (asked_of(&body["handoff"]).into_iter())
        .chain(edits.filter_map(added))
        .collect();
    PendingProposal {
        proposal_id: p.id.clone(),
        insight_ids,
        change: p.change.change_kind,
        target: match &body["handoff"]["title"] {
            Value::String(title) => title.clone(),
            _ => p.change.target.clone(),
        },
        rationale_excerpt: excerpt(body["rationale"].as_str().unwrap_or_default()),
        text_excerpt: excerpt(&text.join("\n")),
        has_policy: body["handoff"]["policy"].is_object(),
        hidden_because: p.hidden_because.as_deref().map(excerpt),
    }
}

/// What a handoff asks for, as an excerpt keeps it: who and whether it has rules come first.
fn asked_of(handoff: &Value) -> Option<String> {
    let owner = handoff["owner"].as_str()?;
    let action = handoff["recommended_action"].as_str()?;
    let policy = if handoff["policy"].is_object() {
        ", with policy rules"
    } else {
        ""
    };
    Some(format!("For {owner}{policy}: {action}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::outcome::StoredCitation;
    use crate::plan::tests::{APP, entry, facts, insight};
    use serde_json::json;

    fn id(id: &str) -> InsightId {
        InsightId(id.into())
    }

    fn app() -> CanonicalRepo {
        crate::canonical_repo(&format!("https://{APP}")).unwrap()
    }

    /// A team rule of `insights`, made when each had one entry.
    fn rule(proposal: &str, insights: &[&str]) -> StoredPending {
        let basis = Basis {
            pipeline: PIPELINE_VERSION.into(),
            base: Some(ContentHash("then".into())),
            entries: insights.iter().map(|i| (id(i), 1)).collect(),
        };
        StoredPending {
            id: proposal.into(),
            change: StoredChange {
                change_kind: ChangeKind::Rule,
                scope: Audience::Team,
                repo: Some(app()),
                target: "AGENTS.md".into(),
                body: json!({
                    "rationale": "why",
                    "edits": [{"old": "", "new": "- a rule"}],
                    "basis": basis,
                }),
                citations: Some(vec![StoredCitation {
                    user_id: "alice".into(),
                    canonical_repo: Some(app()),
                }]),
            },
            insights: insights.iter().map(|i| id(i)).collect(),
            current: Some(ContentHash("then".into())),
            hidden_because: None,
        }
    }

    fn request(stored: Vec<StoredPending>) -> PendingRequest {
        let entries = vec![
            entry("a1", "alice", "2026-12-10", Some(APP)),
            entry("a2", "alice", "2026-12-11", Some(APP)),
        ];
        PendingRequest {
            run: facts(
                entries,
                vec![insight("i1", &["a1"]), insight("i2", &["a2"])],
            ),
            repo: Some(app()),
            owner: None,
            insights: vec![id("i1"), id("i2")],
            stored,
        }
    }

    fn told_ids(settled: &Settled) -> Vec<&str> {
        (settled.told.iter())
            .map(|p| p.proposal_id.as_str())
            .collect()
    }

    #[test]
    fn an_insight_is_left_alone_while_nothing_its_proposal_rests_on_changed() {
        let settled = settle(&request(vec![rule("p1", &["i1"])]));
        assert_eq!(settled.kept, [id("i1")]);
        assert!(settled.told.is_empty());

        let mut edited = rule("p1", &["i1"]);
        edited.current = Some(ContentHash("now".into()));
        let mut upgraded = rule("p1", &["i1"]);
        upgraded.change.body["basis"]["pipeline"] = json!("older");
        let mut grown = rule("p1", &["i1"]);
        grown.change.body["basis"]["entries"]["i1"] = json!(7);
        let mut unknown = rule("p1", &["i1"]);
        unknown.change.body["basis"] = Value::Null;
        for changed in [edited, upgraded, grown, unknown] {
            let settled = settle(&request(vec![changed]));
            assert!(settled.kept.is_empty());
            assert_eq!(told_ids(&settled), ["p1"]);
            assert_eq!(settled.told[0].text_excerpt, "- a rule");
        }
    }

    #[test]
    fn a_hidden_proposal_is_told_and_settles_nothing() {
        let hidden = StoredPending {
            hidden_because: Some("fixed since".into()),
            ..rule("p1", &["i1"])
        };
        let settled = settle(&request(vec![hidden.clone()]));
        assert!(settled.kept.is_empty());
        assert_eq!(
            settled.told[0].hidden_because.as_deref(),
            Some("fixed since")
        );
        // Beside an open one that stands, there is nothing to ask.
        let settled = settle(&request(vec![hidden, rule("p2", &["i1"])]));
        assert_eq!(settled.kept, [id("i1")]);
        assert!(settled.told.is_empty());
    }

    #[test]
    fn a_pending_handoff_is_told_by_what_it_asks_for() {
        let told = |policy: Value| {
            let mut handoff = rule("p1", &["i1"]);
            handoff.current = None;
            handoff.change.change_kind = ChangeKind::Handoff;
            handoff.change.body["edits"] = json!([]);
            handoff.change.body["handoff"] = json!({
                "title": "Mail goes out unasked", "owner": "coding_agent",
                "recommended_action": "Ask a person first.", "policy": policy,
            });
            settle(&request(vec![handoff])).told.remove(0)
        };
        let (plain, ruled) = (told(Value::Null), told(json!({"rules": "[[policy.tool]]"})));
        assert_eq!(plain.target, "Mail goes out unasked");
        assert!(plain.text_excerpt.ends_with("Ask a person first."));
        assert_ne!(plain.text_excerpt, ruled.text_excerpt);
    }

    #[test]
    fn an_insight_with_one_changed_proposal_is_told_all_of_its_proposals() {
        let mut changed = rule("p1", &["i1"]);
        changed.current = None;
        let settled = settle(&request(vec![changed, rule("p2", &["i1", "i2"])]));
        assert_eq!(settled.kept, [id("i2")]);
        assert_eq!(told_ids(&settled), ["p1", "p2"]);
        // Only the insight still open is asked about.
        assert_eq!(settled.told[1].insight_ids, [id("i1")]);
    }

    #[test]
    fn a_scope_reads_only_what_reaches_its_own_recipients() {
        let mut other_repo = rule("p1", &["i1"]);
        other_repo.change.repo = None;
        let mut personal = rule("p2", &["i1"]);
        personal.change.scope = Audience::Personal;
        personal.current = None;
        let mut request = request(vec![other_repo, personal]);
        assert_eq!(settle(&request), Settled::default());
        request.repo = None;
        request.owner = Some("alice".into());
        assert_eq!(told_ids(&settle(&request)), ["p2"]);
        request.owner = Some("bob".into());
        assert_eq!(settle(&request), Settled::default());
    }
}
