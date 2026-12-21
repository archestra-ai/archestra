//! Pure part of the Curator host. An untrusted target can only refer to
//! the scope's repository or to a single person identified by citations.
//! Adapters freeze bases, look up grounding, execute blame and persist receipts.
use crate::CanonicalRepo;
use crate::corpus::PieceKey;
use crate::eligibility::TeamFloor;
use crate::later_edit::{self, BlamePlan};
use crate::sink::{
    self, Abstain, BatchContext, OwnerId, ProposalDraft, Rejected, Resolved, ResolvedScope, Routed,
    SinkLedger, TargetRef,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Where a change would land. The host fills in the repo from the scope, and a personal
/// target's owner from the scope or from the one person the citations come from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorTargetRef"))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum CuratorTargetRef {
    RepoFile {
        rel_path: String,
    },
    RepoSkill {
        skill_path: String,
    },
    PersonalSettings {
        path: String,
    },
    PersonalSkill {
        name: String,
    },
    PersonalRule,
    /// A handoff for the repository's team: no file.
    RepoHandoff,
    /// A handoff for one person alone: no file. The host fills in the owner like a personal
    /// target's.
    PersonalHandoff,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TargetBinding {
    pub target: CuratorTargetRef,
    pub repo: Option<CanonicalRepo>,
    pub owner: Option<OwnerId>,
    pub cited: BTreeSet<OwnerId>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BindingError {
    NoCheckout,
    ForeignEvidence,
}

impl BindingError {
    pub fn reason(&self) -> &'static str {
        match self {
            Self::NoCheckout => "no_checkout: this scope has no repository",
            Self::ForeignEvidence => {
                "foreign_evidence: a personal target cites one person's evidence only"
            }
        }
    }
}
impl TargetBinding {
    pub fn bind(self) -> Result<TargetRef, BindingError> {
        use CuratorTargetRef::*;
        let repo = || self.repo.clone().ok_or(BindingError::NoCheckout);
        let owner = || {
            self.owner
                .clone()
                .or_else(|| {
                    if self.cited.len() == 1 {
                        self.cited.first().cloned()
                    } else {
                        None
                    }
                })
                .ok_or(BindingError::ForeignEvidence)
        };
        Ok(match self.target {
            RepoFile { rel_path } => TargetRef::RepoFile {
                repo: repo()?,
                rel_path,
            },
            RepoSkill { skill_path } => TargetRef::RepoSkill {
                repo: repo()?,
                skill_path,
            },
            RepoHandoff => TargetRef::RepoHandoff { repo: repo()? },
            PersonalSettings { path } => TargetRef::PersonalSettings {
                owner: owner()?,
                path,
            },
            PersonalSkill { name } => TargetRef::PersonalSkill {
                owner: owner()?,
                name,
            },
            PersonalRule => TargetRef::PersonalRule { owner: owner()? },
            PersonalHandoff => TargetRef::PersonalHandoff { owner: owner()? },
        })
    }
}

/// The resolves a draft rests on: its file's, with those of a multi-file setup's other files in
/// draft order, or its handoff scope's, which leaves the ledger as it is.
#[derive(Clone, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SinkReceipt {
    File {
        resolved: Box<Resolved>,
        #[serde(default)]
        #[cfg_attr(feature="ts", ts(optional = nullable))]
        additional: Vec<Resolved>,
    },
    Scope(Box<ResolvedScope>),
}

pub fn resolve(
    target: &TargetRef,
    citations: &[PieceKey],
    ledger: &SinkLedger,
    context: &BatchContext,
    floor: TeamFloor,
) -> Result<SinkReceipt, Abstain> {
    match target {
        TargetRef::RepoHandoff { .. } | TargetRef::PersonalHandoff { .. } => {
            sink::resolve_scope(target, citations, context, floor)
                .map(|scope| SinkReceipt::Scope(Box::new(scope)))
        }
        _ => {
            sink::resolve(target, citations, ledger, context, floor).map(|file| SinkReceipt::File {
                resolved: Box::new(file),
                additional: vec![],
            })
        }
    }
}

/// The scratch ledger is committed only after the caller has checked the
/// returned blame plan and the run's previous proposals.
pub fn submit(
    draft: &ProposalDraft,
    receipt: &SinkReceipt,
    ledger: &mut SinkLedger,
    context: &BatchContext,
    floor: TeamFloor,
) -> Result<(Routed, Option<BlamePlan>), Rejected> {
    let routed = match receipt {
        SinkReceipt::File {
            resolved,
            additional,
        } => sink::submit(draft, resolved, additional, ledger, context, floor)?,
        SinkReceipt::Scope(scope) => sink::submit_handoff(draft, scope, context, floor)?,
    };
    let plan = later_edit::plan(&routed, context).ok().flatten();
    Ok((routed, plan))
}
