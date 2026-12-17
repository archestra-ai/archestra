//! Whether an insight may become a proposal, and for whom. The host counts the final live cited
//! evidence; this module only applies the equation:
//!
//! ```text
//! repo_eligible   = canonical_repo != None AND U_repo > 0 AND distinct_users >= min(2, U_repo)
//! audience        = team iff NOT personal_only_workflow AND canonical_repo != None
//!                   AND distinct_users >= max(2, teamPeople)
//! spread_eligible = team: distinct_users >= max(2, teamPeople); personal: distinct_days >= 2
//! eligible        = (personal_only_workflow OR repo_eligible) AND spread_eligible
//!                   AND w >= w_min AND NOT dismissed
//! ```

use std::num::NonZeroU32;

use serde::{Deserialize, Serialize};

use crate::Audience;
use crate::weight::{Weight, WeightConfig};

/// The repository the cited evidence is bound to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RepoEvidence {
    /// Every citation is in one canonical repository, which `uploaders` people (`U_repo`)
    /// uploaded non-skipped sessions of within the active window.
    Bound { uploaders: u32 },
    /// Unknown repository, or citations from several repositories.
    Unbound,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Workflow {
    RepoScoped,
    /// A habit of one person, not tied to a repository.
    PersonalOnly,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Dismissal {
    Active,
    Dismissed,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct EligibilityInput {
    pub repo: RepoEvidence,
    pub workflow: Workflow,
    pub distinct_users: u32,
    pub distinct_days: u32,
    pub weight: Weight,
    pub dismissal: Dismissal,
    /// `Thresholds::team_people`; read as at least 2, so one person is never a team.
    pub team_people: u32,
    /// `BatchContext::local_team_floor`: a local replay's own floor, never from the host's JSON.
    #[serde(skip)]
    pub local_team_floor: Option<NonZeroU32>,
}

/// The people a team change needs: at least 2, unless a local replay set its own floor.
pub fn team_floor(team_people: u32, local: Option<NonZeroU32>) -> u32 {
    match local {
        Some(floor) => floor.get(),
        None => team_people.max(2),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IneligibleReason {
    /// No canonical repository, and not a personal-only workflow.
    NoRepo,
    /// Nobody uploaded sessions of the repository in the window.
    NoUploaders,
    /// Fewer people than `min(2, U_repo)`.
    TooFewUsers,
    /// A personal proposal needs evidence from two days.
    TooFewDays,
    BelowWeight,
    Dismissed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Eligibility {
    Eligible(Audience),
    Ineligible(IneligibleReason),
}

/// Reasons are checked in the order of the equation; the first failing one is returned.
pub fn eligibility(input: &EligibilityInput, config: &WeightConfig) -> Eligibility {
    let team_floor = team_floor(input.team_people, input.local_team_floor);
    // Personal setup is never shared, whoever else hit the same habit.
    let audience = match (input.workflow, input.repo) {
        (Workflow::RepoScoped, RepoEvidence::Bound { .. })
            if input.distinct_users >= team_floor =>
        {
            Audience::Team
        }
        _ => Audience::Personal,
    };
    let repo_eligible = match input.repo {
        RepoEvidence::Unbound => Err(IneligibleReason::NoRepo),
        RepoEvidence::Bound { uploaders: 0 } => Err(IneligibleReason::NoUploaders),
        RepoEvidence::Bound { uploaders } if input.distinct_users < uploaders.min(2) => {
            Err(IneligibleReason::TooFewUsers)
        }
        RepoEvidence::Bound { .. } => Ok(()),
    };
    if let (Workflow::RepoScoped, Err(reason)) = (input.workflow, repo_eligible) {
        return Eligibility::Ineligible(reason);
    }
    // The team spread condition is the audience condition itself, so only personal can fail.
    if let (Audience::Personal, 0..=1) = (audience, input.distinct_days) {
        return Eligibility::Ineligible(IneligibleReason::TooFewDays);
    }
    if input.weight.value() < config.w_min {
        return Eligibility::Ineligible(IneligibleReason::BelowWeight);
    }
    match input.dismissal {
        Dismissal::Dismissed => Eligibility::Ineligible(IneligibleReason::Dismissed),
        Dismissal::Active => Eligibility::Eligible(audience),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> EligibilityInput {
        EligibilityInput {
            repo: RepoEvidence::Bound { uploaders: 5 },
            workflow: Workflow::RepoScoped,
            distinct_users: 2,
            distinct_days: 3,
            weight: Weight::new(0.5).unwrap(),
            dismissal: Dismissal::Active,
            team_people: 2,
            local_team_floor: None,
        }
    }

    #[test]
    fn the_equation_table() {
        use Eligibility::{Eligible, Ineligible};
        use IneligibleReason::*;
        let w = |v| Weight::new(v).unwrap();
        let cases: Vec<(&str, EligibilityInput, Eligibility)> = vec![
            (
                "two people in a shared repo",
                base(),
                Eligible(Audience::Team),
            ),
            (
                "solo repo: one uploader, one user, personal",
                EligibilityInput {
                    repo: RepoEvidence::Bound { uploaders: 1 },
                    distinct_users: 1,
                    ..base()
                },
                Eligible(Audience::Personal),
            ),
            (
                "solo repo on a single day",
                EligibilityInput {
                    repo: RepoEvidence::Bound { uploaders: 1 },
                    distinct_users: 1,
                    distinct_days: 1,
                    ..base()
                },
                Ineligible(TooFewDays),
            ),
            (
                "shared repo, one user: needs min(2, U_repo) = 2",
                EligibilityInput {
                    distinct_users: 1,
                    ..base()
                },
                Ineligible(TooFewUsers),
            ),
            (
                "zero uploaders",
                EligibilityInput {
                    repo: RepoEvidence::Bound { uploaders: 0 },
                    ..base()
                },
                Ineligible(NoUploaders),
            ),
            (
                "cross-repo or unknown repo, repo-scoped",
                EligibilityInput {
                    repo: RepoEvidence::Unbound,
                    distinct_users: 9,
                    ..base()
                },
                Ineligible(NoRepo),
            ),
            (
                "unbound personal-only workflow is never team",
                EligibilityInput {
                    repo: RepoEvidence::Unbound,
                    workflow: Workflow::PersonalOnly,
                    distinct_users: 9,
                    ..base()
                },
                Eligible(Audience::Personal),
            ),
            (
                "personal-only workflow bypasses repo_eligible",
                EligibilityInput {
                    repo: RepoEvidence::Bound { uploaders: 0 },
                    workflow: Workflow::PersonalOnly,
                    distinct_users: 1,
                    ..base()
                },
                Eligible(Audience::Personal),
            ),
            (
                "team_people 3: two people are personal",
                EligibilityInput {
                    team_people: 3,
                    ..base()
                },
                Eligible(Audience::Personal),
            ),
            (
                "team_people 1 is clamped to 2",
                EligibilityInput {
                    repo: RepoEvidence::Bound { uploaders: 1 },
                    distinct_users: 1,
                    team_people: 1,
                    ..base()
                },
                Eligible(Audience::Personal),
            ),
            (
                "personal-only workflow is never team, even bound with many users",
                EligibilityInput {
                    workflow: Workflow::PersonalOnly,
                    distinct_users: 5,
                    ..base()
                },
                Eligible(Audience::Personal),
            ),
            (
                "team needs no second day",
                EligibilityInput {
                    distinct_days: 1,
                    ..base()
                },
                Eligible(Audience::Team),
            ),
            (
                "below w_min",
                EligibilityInput {
                    weight: w(0.19),
                    ..base()
                },
                Ineligible(BelowWeight),
            ),
            (
                "exactly w_min",
                EligibilityInput {
                    weight: w(0.20),
                    ..base()
                },
                Eligible(Audience::Team),
            ),
            (
                "dismissed",
                EligibilityInput {
                    dismissal: Dismissal::Dismissed,
                    ..base()
                },
                Ineligible(Dismissed),
            ),
        ];
        let config = WeightConfig::default();
        for (name, input, want) in cases {
            assert_eq!(eligibility(&input, &config), want, "{name}");
        }
    }
}
