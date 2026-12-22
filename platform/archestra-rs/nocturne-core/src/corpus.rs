//! Corpus statistics (CASD): aggregate counts over every piece in the active window, computed
//! before rendering or lane splitting, so the weight and the Curator see the real denominators
//! instead of the run's sample. Aggregates only: no piece content enters or leaves this module.
//!
//! The host loads the per-piece facts of the window, already scoped to what the run may see.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};

use crate::repo::CanonicalRepo;
use crate::session::days_from_civil;
use crate::weight::{PieceFriction, Support};

/// A calendar day in UTC, as `YYYY-MM-DD` on the wire.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "String", into = "String")]
#[cfg_attr(feature = "ts", ts(as = "String"))]
pub struct Day(i64);

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("not a YYYY-MM-DD day: {0:?}")]
pub struct NotADay(String);

impl Day {
    /// The day `days` before this one.
    pub fn minus(self, days: u32) -> Self {
        Self(self.0 - i64::from(days))
    }

    /// The UTC day of a Unix time in seconds.
    pub fn of_unix_seconds(seconds: i64) -> Self {
        Self(seconds.div_euclid(86_400))
    }

    /// Whole days from `earlier` to this day; negative when `earlier` is later.
    pub fn days_since(self, earlier: Day) -> i64 {
        self.0 - earlier.0
    }
}

impl TryFrom<String> for Day {
    type Error = NotADay;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::try_from(value.as_str())
    }
}

impl TryFrom<&str> for Day {
    type Error = NotADay;

    fn try_from(value: &str) -> Result<Self, Self::Error> {
        let bad = || NotADay(value.to_owned());
        let bytes = value.as_bytes();
        if bytes.len() != 10
            || bytes[4] != b'-'
            || bytes[7] != b'-'
            || !value
                .bytes()
                .enumerate()
                .all(|(i, b)| matches!(i, 4 | 7) || b.is_ascii_digit())
        {
            return Err(bad());
        }
        let num = |range: std::ops::Range<usize>| value[range].parse::<i64>().map_err(|_| bad());
        let (y, m, d) = (num(0..4)?, num(5..7)?, num(8..10)?);
        let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
        let month_days = match m {
            1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
            4 | 6 | 9 | 11 => 30,
            2 if leap => 29,
            2 => 28,
            _ => return Err(bad()),
        };
        match d {
            1.. if d <= month_days => Ok(Self(days_from_civil(y, m, d))),
            _ => Err(bad()),
        }
    }
}

impl fmt::Display for Day {
    /// Inverse of `days_from_civil` (Howard Hinnant's `civil_from_days`).
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let z = self.0 + 719_468;
        let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let d = doy - (153 * mp + 2) / 5 + 1;
        let m = if mp < 10 { mp + 3 } else { mp - 9 };
        let y = yoe + era * 400 + i64::from(m <= 2);
        write!(f, "{y:04}-{m:02}-{d:02}")
    }
}

impl From<Day> for String {
    fn from(day: Day) -> Self {
        day.to_string()
    }
}

/// How far back the active window reaches from the run start.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Window {
    pub days: u32,
}

impl Default for Window {
    fn default() -> Self {
        Self { days: 90 }
    }
}

impl Window {
    /// Whether `day` is inside the window that ends at `now`: the first day of the window,
    /// `now - days`, still counts. Days after `now` (clock skew) count too.
    pub fn contains(self, now: Day, day: Day) -> bool {
        day >= now.minus(self.days)
    }
}

/// The key of a compaction piece, as the host stores it.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PieceKey(pub String);

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct UserId(pub String);

/// The host's classification of a recurring error signature in a piece.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FailureClass {
    Environment,
    Ci,
    Sandbox,
}

/// What the host knows about one piece of the window.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PieceFacts {
    pub key: PieceKey,
    pub owner: UserId,
    pub day: Day,
    pub canonical_repo: Option<CanonicalRepo>,
    /// Skipped by privacy or by the Miner's thresholds: not part of any denominator.
    pub skipped: bool,
    /// Mined with tasks but no problems. Still eligible: it is part of the work done.
    pub task_only: bool,
    pub friction: PieceFriction,
    /// One per recurring failure the host found in the piece; repeats count once per piece.
    pub failures: Vec<FailureClass>,
    /// Tool errors the agent recovered from in the piece.
    pub recovered: u32,
    /// The skills its tasks and problems name, as the Miner wrote them; repeats count once.
    pub skills: Vec<String>,
}

/// A skill as the corpus counts it, however a session named it: `/release`, `ops:release` and
/// `Release` are one. `None` for a blank name.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct SkillKey(String);

impl SkillKey {
    pub fn of(name: &str) -> Option<Self> {
        let name = name.trim().trim_start_matches('/');
        let name = name.rsplit(':').next().unwrap_or(name).trim();
        (!name.is_empty()).then(|| Self(name.to_lowercase()))
    }
}

/// The population an insight's support is measured against.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Scope {
    Repo(CanonicalRepo),
    /// Evidence from several repositories or none: measured against the whole window.
    CrossRepo,
    /// A personal-only workflow: measured against its owner's pieces (D19).
    Personal(UserId),
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeStats {
    /// `M`: eligible pieces, task-only ones included.
    pub eligible_pieces: u64,
    /// `U_repo`: distinct users with at least one eligible piece.
    pub users: u32,
    /// Eligible pieces with each kind of recurring failure.
    pub failures: BTreeMap<FailureClass, u64>,
    /// Eligible pieces with at least one recovered error: the recovery examples available.
    pub recovery_pieces: u64,
    /// Eligible pieces that ran each skill.
    pub skill_pieces: BTreeMap<SkillKey, u64>,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CorpusError {
    #[error("piece {0:?} is listed twice")]
    DuplicatePiece(PieceKey),
}

/// The eligible pieces of the window and their per-scope aggregates. Built per run, not stored:
/// a store keeps `stats` of the scopes it needs.
#[derive(Clone, Debug, PartialEq)]
pub struct Corpus {
    pieces: BTreeMap<PieceKey, EligiblePiece>,
    stats: BTreeMap<Scope, ScopeStats>,
}

#[derive(Clone, Debug, PartialEq)]
struct EligiblePiece {
    scopes: [Scope; 3],
    friction: PieceFriction,
}

impl Corpus {
    /// Skipped pieces and pieces before the window are left out of every scope.
    pub fn build(pieces: Vec<PieceFacts>, now: Day, window: Window) -> Result<Self, CorpusError> {
        let mut keys = BTreeSet::new();
        if let Some(dup) = pieces.iter().find(|p| !keys.insert(&p.key)) {
            return Err(CorpusError::DuplicatePiece(dup.key.clone()));
        }
        let mut stats: BTreeMap<Scope, ScopeStats> = BTreeMap::new();
        let mut users: BTreeMap<Scope, BTreeSet<UserId>> = BTreeMap::new();
        let mut eligible = BTreeMap::new();
        for piece in pieces {
            if piece.skipped || !window.contains(now, piece.day) {
                continue;
            }
            let scopes = [
                piece
                    .canonical_repo
                    .clone()
                    .map_or(Scope::CrossRepo, Scope::Repo),
                Scope::CrossRepo,
                Scope::Personal(piece.owner.clone()),
            ];
            // A piece without a repository is in the cross-repo scope once, not twice.
            let distinct: BTreeSet<&Scope> = scopes.iter().collect();
            let classes: BTreeSet<FailureClass> = piece.failures.iter().copied().collect();
            let skills: BTreeSet<SkillKey> = piece
                .skills
                .iter()
                .filter_map(|s| SkillKey::of(s))
                .collect();
            for scope in distinct {
                let s = stats.entry(scope.clone()).or_default();
                s.eligible_pieces += 1;
                for class in &classes {
                    *s.failures.entry(*class).or_default() += 1;
                }
                s.recovery_pieces += u64::from(piece.recovered > 0);
                for skill in &skills {
                    *s.skill_pieces.entry(skill.clone()).or_default() += 1;
                }
                users
                    .entry(scope.clone())
                    .or_default()
                    .insert(piece.owner.clone());
            }
            eligible.insert(
                piece.key,
                EligiblePiece {
                    scopes,
                    friction: piece.friction,
                },
            );
        }
        for (scope, owners) in users {
            if let Some(s) = stats.get_mut(&scope) {
                s.users = u32::try_from(owners.len()).unwrap_or(u32::MAX);
            }
        }
        Ok(Self {
            pieces: eligible,
            stats,
        })
    }

    /// Zero counts for a scope with no eligible piece.
    pub fn stats(&self, scope: &Scope) -> ScopeStats {
        self.stats.get(scope).cloned().unwrap_or_default()
    }

    /// `N` of `M`: the distinct cited pieces that are eligible in `scope`, out of all of them.
    /// A citation outside the scope or the window does not count, so `N <= M` always.
    pub fn support(&self, scope: &Scope, citations: &[PieceKey]) -> Support {
        Support {
            supporting: self.cited(scope, citations).count() as u64,
            eligible: self.stats(scope).eligible_pieces,
        }
    }

    /// The frictions of the cited pieces counted in `support`, one per piece, for `w(I)`.
    pub fn frictions(&self, scope: &Scope, citations: &[PieceKey]) -> Vec<PieceFriction> {
        self.cited(scope, citations).map(|p| p.friction).collect()
    }

    fn cited<'a>(
        &'a self,
        scope: &'a Scope,
        citations: &'a [PieceKey],
    ) -> impl Iterator<Item = &'a EligiblePiece> {
        let distinct: BTreeSet<&PieceKey> = citations.iter().collect();
        distinct
            .into_iter()
            .filter_map(|key| self.pieces.get(key))
            .filter(move |p| p.scopes.contains(scope))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(s: &str) -> Day {
        Day::try_from(s).unwrap()
    }

    fn repo(name: &str) -> Option<CanonicalRepo> {
        Some(CanonicalRepo::try_from(format!("github.com/acme/{name}")).unwrap())
    }

    fn piece(key: &str, owner: &str, d: &str, repo: Option<CanonicalRepo>) -> PieceFacts {
        PieceFacts {
            key: PieceKey(key.into()),
            owner: UserId(owner.into()),
            day: day(d),
            canonical_repo: repo,
            skipped: false,
            task_only: false,
            friction: PieceFriction {
                tool_errors: 0,
                user_interruptions: 0,
            },
            failures: Vec::new(),
            recovered: 0,
            skills: Vec::new(),
        }
    }

    fn keys(keys: &[&str]) -> Vec<PieceKey> {
        keys.iter().map(|k| PieceKey((*k).into())).collect()
    }

    const NOW: &str = "2026-12-16";

    #[test]
    fn days_round_trip_and_reject_impossible_dates() {
        for s in ["2026-12-16", "2024-02-29", "1969-12-31", "2000-03-01"] {
            assert_eq!(day(s).to_string(), s);
        }
        for s in [
            "2026-02-29",
            "2026-13-01",
            "2026-00-10",
            "2026-1-01",
            "2026-12-16T00",
        ] {
            assert!(Day::try_from(s).is_err(), "{s}");
        }
        assert_eq!(day("2026-12-16").minus(90), day("2026-09-17"));
    }

    #[test]
    fn m_counts_task_only_and_excludes_skipped_and_out_of_window() {
        let api = repo("api");
        let mut task_only = piece("p2", "ann", "2026-12-01", api.clone());
        task_only.task_only = true;
        let mut skipped = piece("p3", "bob", "2026-12-01", api.clone());
        skipped.skipped = true;
        let pieces = vec![
            piece("p1", "ann", "2026-12-01", api.clone()),
            task_only,
            skipped,
            piece("p4", "cat", "2026-09-16", api.clone()),
            piece("p5", "cat", "2026-09-17", api.clone()),
        ];
        let corpus = Corpus::build(pieces, day(NOW), Window::default()).unwrap();
        let stats = corpus.stats(&Scope::Repo(api.unwrap()));
        assert_eq!(stats.eligible_pieces, 3);
        // bob's only piece is skipped; cat's in-window piece counts.
        assert_eq!(stats.users, 2);
    }

    #[test]
    fn u_repo_counts_distinct_users_per_repository() {
        let (api, web) = (repo("api"), repo("web"));
        let pieces = vec![
            piece("p1", "ann", "2026-12-01", api.clone()),
            piece("p2", "ann", "2026-12-02", api.clone()),
            piece("p3", "bob", "2026-12-02", api.clone()),
            piece("p4", "cat", "2026-12-02", web.clone()),
            piece("p5", "dan", "2026-12-02", None),
        ];
        let corpus = Corpus::build(pieces, day(NOW), Window::default()).unwrap();
        assert_eq!(corpus.stats(&Scope::Repo(api.unwrap())).users, 2);
        assert_eq!(corpus.stats(&Scope::Repo(web.unwrap())).users, 1);
        let all = corpus.stats(&Scope::CrossRepo);
        assert_eq!((all.eligible_pieces, all.users), (5, 4));
        assert_eq!(
            corpus.stats(&Scope::Repo(repo("none").unwrap())),
            ScopeStats::default()
        );
    }

    #[test]
    fn personal_scope_is_the_owners_pieces_across_repositories() {
        let pieces = vec![
            piece("p1", "ann", "2026-12-01", repo("api")),
            piece("p2", "ann", "2026-12-02", repo("web")),
            piece("p3", "ann", "2026-12-02", None),
            piece("p4", "bob", "2026-12-02", repo("api")),
        ];
        let corpus = Corpus::build(pieces, day(NOW), Window::default()).unwrap();
        let ann = Scope::Personal(UserId("ann".into()));
        assert_eq!(corpus.stats(&ann).eligible_pieces, 3);
        assert_eq!(corpus.stats(&ann).users, 1);
        // bob's piece is not ann's support even when cited.
        assert_eq!(
            corpus.support(&ann, &keys(&["p1", "p4"])),
            Support {
                supporting: 1,
                eligible: 3
            }
        );
    }

    #[test]
    fn support_counts_distinct_cited_pieces_in_scope() {
        let api = repo("api");
        let mut rough = piece("p2", "bob", "2026-12-02", api.clone());
        rough.friction = PieceFriction {
            tool_errors: 3,
            user_interruptions: 1,
        };
        let mut skipped = piece("p3", "bob", "2026-12-02", api.clone());
        skipped.skipped = true;
        let pieces = vec![
            piece("p1", "ann", "2026-12-01", api.clone()),
            rough,
            skipped,
            piece("p4", "cat", "2026-12-02", repo("web")),
        ];
        let corpus = Corpus::build(pieces, day(NOW), Window::default()).unwrap();
        let scope = Scope::Repo(api.unwrap());
        let cited = keys(&["p1", "p2", "p2", "p3", "p4", "gone"]);
        assert_eq!(
            corpus.support(&scope, &cited),
            Support {
                supporting: 2,
                eligible: 2
            }
        );
        assert_eq!(corpus.frictions(&scope, &cited).len(), 2);
    }

    #[test]
    fn failures_and_recoveries_count_pieces() {
        let api = repo("api");
        let mut a = piece("p1", "ann", "2026-12-01", api.clone());
        a.failures = vec![FailureClass::Ci, FailureClass::Ci, FailureClass::Sandbox];
        a.recovered = 4;
        let mut b = piece("p2", "bob", "2026-12-01", api.clone());
        b.failures = vec![FailureClass::Ci];
        let corpus = Corpus::build(vec![a, b], day(NOW), Window::default()).unwrap();
        let stats = corpus.stats(&Scope::Repo(api.unwrap()));
        assert_eq!(
            stats.failures,
            BTreeMap::from([(FailureClass::Ci, 2), (FailureClass::Sandbox, 1)])
        );
        assert_eq!(stats.recovery_pieces, 1);
    }

    #[test]
    fn duplicate_pieces_are_rejected() {
        let pieces = vec![
            piece("p1", "ann", "2026-12-01", None),
            piece("p1", "bob", "2026-12-01", None),
        ];
        assert_eq!(
            Corpus::build(pieces, day(NOW), Window::default()),
            Err(CorpusError::DuplicatePiece(PieceKey("p1".into())))
        );
    }

    #[test]
    fn a_skill_counts_once_per_eligible_piece_however_it_was_named() {
        let app = repo("app");
        let ran = |key: &str, skills: &[&str]| PieceFacts {
            skills: skills.iter().map(|s| (*s).to_owned()).collect(),
            ..piece(key, "alice", "2026-12-10", app.clone())
        };
        let corpus = Corpus::build(
            vec![
                ran("a", &["release", "/release", "ops:Release", ""]),
                ran("b", &["release", "review"]),
                PieceFacts {
                    skipped: true,
                    ..ran("c", &["release"])
                },
                ran("d", &[]),
            ],
            day("2026-12-16"),
            Window::default(),
        )
        .unwrap();
        let stats = corpus.stats(&Scope::Repo(app.unwrap()));
        assert_eq!(stats.eligible_pieces, 3);
        let key = |name: &str| SkillKey::of(name).unwrap();
        assert_eq!(
            stats.skill_pieces,
            BTreeMap::from([(key("release"), 2), (key("review"), 1)])
        );
    }
}
