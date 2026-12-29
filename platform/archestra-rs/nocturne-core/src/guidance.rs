//! How often the sessions of a repository loaded each of its rule files and skills, over the
//! whole window and among the sessions where something went wrong, and which sections of the rule
//! files their work had use for. It prices a nested rule file, and tells the Curator where to look for text nobody needs. A count, not a verdict: a rule may
//! be the reason nothing went wrong.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::checkout::CheckoutIndex;
use crate::corpus::{PieceKey, SkillKey};
use crate::eligibility::TeamFloor;
use crate::evidence::EvidenceFile;
use crate::partition::InsightId;
use crate::plan::{CorpusPiece, piece_id};
use crate::rules::{RuleSection, SectionId};
use crate::run::{RunEntry, RunInsight};
use crate::sink::{OrgId, RepoPath};
use crate::weight::WeightConfig;
use crate::{CanonicalRepo, EntryKind, InsightKind, sha256_hex};

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GuidanceRequest {
    pub repo: CanonicalRepo,
    pub index: CheckoutIndex,
    /// The window's corpus, of every repository.
    pub corpus: Vec<CorpusPiece>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Guidance {
    pub rules: RuleLoads,
    /// The table the scope's agent reads.
    pub file: EvidenceFile,
    /// The sections whose move out of the rule files would save the most, the best first.
    pub idle: Vec<IdleSection>,
}

/// How many sections of a repository become insights: each asks the Curator for a decision.
const IDLE_SECTIONS: usize = 5;

/// A section of a rule file that sessions had and their work had no use for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct IdleSection {
    pub path: RepoPath,
    pub section: RuleSection,
    pub loaded: u64,
    pub used: u64,
    /// The pieces that had no use for it.
    pub idle_in: BTreeSet<PieceKey>,
}

impl IdleSection {
    /// The tokens a move to a skill only its work loads would have saved these sessions:
    /// `tokens * loaded * (1 - price)`, a skill's price being `eps + (1 - eps) * p`. The share of
    /// use `p` is smoothed, so three sessions that did without it prove little.
    fn saving(&self, config: &WeightConfig) -> f64 {
        let p = (self.used + 1) as f64 / (self.loaded + 2) as f64;
        let tokens = f64::from(self.section.tokens) * self.loaded as f64;
        tokens * (1.0 - config.load_floor) * (1.0 - p)
    }

    /// The same for the same text of the same file, so a later run finds its earlier proposal.
    /// Shaped as a UUID, which is what the hosts keep.
    fn insight_id(&self, org: &OrgId, repo: &CanonicalRepo) -> InsightId {
        let named = format!(
            "load\n{}\n{}\n{}\n{}",
            org.0,
            repo.as_str(),
            self.path.as_str(),
            self.section.id.0
        );
        let h = sha256_hex(named.as_bytes());
        InsightId(format!(
            "{}-{}-8{}-8{}-{}",
            &h[..8],
            &h[8..12],
            &h[13..16],
            &h[17..20],
            &h[20..32]
        ))
    }
}

/// The sections of one repository to make insights of.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LoadRequest {
    pub org: OrgId,
    pub repo: CanonicalRepo,
    pub idle: Vec<IdleSection>,
    pub entries: Vec<RunEntry>,
    /// The insights the host has from earlier runs, unless its store tells them apart itself.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub known: BTreeSet<InsightId>,
}

/// The idle sections as insights: each rests on one task of every piece that had no use for it.
/// One of too few people for the team is none: only the team can change its rule files.
pub fn load_insights(request: &LoadRequest, floor: TeamFloor) -> Vec<RunInsight> {
    let LoadRequest {
        org,
        repo,
        idle,
        entries,
        known,
    } = request;
    let mut tasks: BTreeMap<PieceKey, (&str, &str)> = BTreeMap::new();
    for e in entries.iter().filter(|e| e.entry.kind == EntryKind::Task) {
        tasks
            .entry(e.piece())
            .or_insert((&e.entry.id, &e.entry.person));
    }
    let insight = |s: &IdleSection| {
        let rests: Vec<_> = (s.idle_in.iter())
            .filter_map(|piece| tasks.get(piece))
            .collect();
        let people: BTreeSet<&str> = rests.iter().map(|(_, person)| *person).collect();
        let entries: Vec<String> = rests.iter().map(|(id, _)| (*id).to_owned()).collect();
        let id = s.insight_id(org, repo);
        let existing = known.contains(&id);
        (people.len() >= floor.people() as usize).then(|| RunInsight {
            kind: InsightKind::Load,
            what: format!("{} loads a section most sessions have no use for: {}", s.path.as_str(), s.section.opens),
            description: format!(
                "The section takes {} tokens. {} session pieces had it, and the work of {} of them had use for it.",
                s.section.tokens, s.loaded, s.used
            ),
            quotes: Vec::new(),
            added: entries.clone(),
            entries,
            existing,
            // Its counts are this run's, whichever run first made it.
            revised: true,
            id,
        })
    };
    idle.iter().filter_map(insight).collect()
}

/// How many pieces worked under the folder of each nested rule file.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RuleLoads {
    /// The pieces whose folders are known.
    pub pieces: u64,
    pub loaded: BTreeMap<RepoPath, u64>,
}

/// A piece of the repository whose tool calls were counted.
struct Seen<'a> {
    /// Its folders, each between slashes.
    folders: Vec<String>,
    /// The folders of the rule files its session shows, each between slashes.
    rules: Vec<String>,
    skills: BTreeSet<SkillKey>,
    blamed: BTreeSet<SkillKey>,
    piece: &'a CorpusPiece,
}

#[derive(Default)]
struct Count {
    loaded: u64,
    /// Of those, in a piece with a problem.
    troubled: u64,
    blamed: u64,
}

pub fn guidance(request: &GuidanceRequest) -> Guidance {
    // A piece listed twice is the first, as the plan reads it.
    let mut listed = BTreeSet::new();
    let seen: Vec<Seen<'_>> = (request.corpus.iter())
        .filter(|p| listed.insert((&p.user_id, &p.piece_key)))
        .filter(|p| !p.skipped && p.canonical_repo.as_ref() == Some(&request.repo))
        .filter_map(Seen::of)
        .collect();
    let checkout = &request.index.checkout;
    let mut rules = RuleLoads {
        pieces: seen.len() as u64,
        loaded: BTreeMap::new(),
    };
    let mut rows = Vec::new();
    for (path, tokens) in &request.index.guidance {
        let folder = path.parent();
        let count = match (checkout.rule_files.contains(path), folder) {
            (true, None) => count(&seen, |_| true, |_| false),
            (true, Some(folder)) => {
                let under = format!("/{}/", folder.as_str());
                let count = count(&seen, |s| s.loaded(&under), |_| false);
                rules.loaded.insert(path.clone(), count.loaded);
                count
            }
            (false, folder) => {
                let name = folder.and_then(|f| SkillKey::of(f.file_name()));
                let Some(key) = name else { continue };
                count(
                    &seen,
                    |s| s.skills.contains(&key),
                    |s| s.blamed.contains(&key),
                )
            }
        };
        rows.push((path, *tokens, count));
    }
    // What costs the most first: its size by how often it is loaded.
    rows.sort_by_key(|(path, tokens, n)| {
        let cost = u64::from(*tokens) * n.loaded;
        (std::cmp::Reverse((cost, *tokens)), (*path).clone())
    });
    let troubled = seen.iter().filter(|s| s.piece.problems > 0).count();
    let mut card = format!(
        "# Guidance files of the repository, by tokens x sessions that loaded them\n\n\
         Counted from tool calls over {} session pieces, {troubled} of them with a problem. A nested rule file counts as loaded when the session has its text, or, where the harness does not write that down, when the piece worked under its folder.\n\n\
         | file | tokens | loaded | loaded in pieces with a problem | pieces with a problem blamed on it |\n|---|---|---|---|---|\n",
        seen.len(),
    );
    for (path, tokens, n) in rows {
        let blamed = match checkout.rule_files.contains(path) {
            true => "not known".to_owned(),
            false => n.blamed.to_string(),
        };
        let _ = writeln!(
            card,
            "| {} | {tokens} | {} | {} | {blamed} |",
            path.as_str(),
            n.loaded,
            n.troubled
        );
    }
    let mut sections = idle_sections(&seen, &request.index);
    if !sections.is_empty() {
        let _ = write!(
            card,
            "\n# Sections of the rule files, by tokens x sessions that had no use for them\n\n\
             A model read each session and named the sections its work had use for. Counted over the sessions that had the section as it is now.\n\n\
             | file | section | tokens | loaded | had use for it |\n|---|---|---|---|---|\n{}",
            sections.iter().map(row).collect::<String>()
        );
    }
    let file = EvidenceFile {
        path: "GUIDANCE.md".into(),
        lines: card.lines().count(),
        text: card,
    };
    let config = WeightConfig::default();
    sections.retain(|s| !s.idle_in.is_empty());
    sections.sort_by(|a, b| b.saving(&config).total_cmp(&a.saving(&config)));
    sections.truncate(IDLE_SECTIONS);
    Guidance {
        rules,
        file,
        idle: sections,
    }
}

/// Each section of the rule files as they are now, by the tokens it took from sessions that had
/// no use for it. Only sessions that had this very text and that the Miner was asked about count.
fn idle_sections(seen: &[Seen<'_>], index: &CheckoutIndex) -> Vec<IdleSection> {
    let asked: Vec<(PieceKey, BTreeSet<&SectionId>, BTreeSet<&SectionId>)> = (seen.iter())
        .filter_map(|s| {
            let loads = s.piece.loads.as_ref()?;
            let used = loads.used.as_ref()?;
            let piece = piece_id(&s.piece.user_id, &s.piece.piece_key);
            Some((
                piece,
                loads.sections.iter().collect(),
                used.iter().collect(),
            ))
        })
        .collect();
    let mut found: Vec<IdleSection> = (index.sections.iter())
        .flat_map(|(path, sections)| sections.iter().map(move |s| (path, s)))
        .filter_map(|(path, s)| {
            let (used, idle): (Vec<_>, Vec<_>) = (asked.iter())
                .filter(|(_, loaded, _)| loaded.contains(&s.id))
                .partition(|(_, _, used)| used.contains(&s.id));
            let loaded = (used.len() + idle.len()) as u64;
            (loaded > 0).then(|| IdleSection {
                path: path.clone(),
                section: s.clone(),
                loaded,
                used: used.len() as u64,
                idle_in: idle.into_iter().map(|(piece, ..)| piece.clone()).collect(),
            })
        })
        .collect();
    found.sort_by_key(|s| {
        let idle = u64::from(s.section.tokens) * (s.loaded - s.used);
        (std::cmp::Reverse(idle), s.path.clone())
    });
    found
}

fn row(s: &IdleSection) -> String {
    let (path, opens) = (s.path.as_str(), s.section.opens.replace('|', "/"));
    format!(
        "| {path} | {opens} | {} | {} | {} |\n",
        s.section.tokens, s.loaded, s.used
    )
}

fn count(
    seen: &[Seen<'_>],
    loaded: impl Fn(&Seen<'_>) -> bool,
    blamed: impl Fn(&Seen<'_>) -> bool,
) -> Count {
    seen.iter().fold(Count::default(), |mut n, s| {
        let is = loaded(s);
        n.loaded += u64::from(is);
        n.troubled += u64::from(is && s.piece.problems > 0);
        n.blamed += u64::from(blamed(s));
        n
    })
}

impl<'a> Seen<'a> {
    fn of(piece: &'a CorpusPiece) -> Option<Self> {
        let loads = piece.loads.as_ref()?;
        let keys = |names: &[String]| names.iter().flat_map(|n| SkillKey::all(n)).collect();
        let mut skills: BTreeSet<SkillKey> = keys(&loads.skills);
        skills.extend(keys(&piece.skills));
        Some(Self {
            folders: (loads.folders.iter())
                .map(|folder| format!("/{folder}/"))
                .collect(),
            rules: (loads.rules.iter())
                .map(|folder| format!("/{folder}/"))
                .collect(),
            skills,
            blamed: keys(&piece.blamed),
            piece,
        })
    }

    /// Whether it had the rule file of `folder`.
    fn loaded(&self, folder: &str) -> bool {
        match self.rules.is_empty() {
            true => self.under(folder),
            false => self.rules.iter().any(|f| f.ends_with(folder)),
        }
    }

    /// The clone's own place is not known, so a folder of the repository is looked for anywhere
    /// in the path.
    fn under(&self, folder: &str) -> bool {
        self.folders.iter().any(|f| f.contains(folder))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::checkout::{TrackedFile, index};
    use crate::session::PieceLoads;

    fn repo() -> CanonicalRepo {
        CanonicalRepo::try_from("github.com/acme/app".to_owned()).unwrap()
    }

    fn piece(key: &str, folders: &[&str], skills: &[&str]) -> CorpusPiece {
        let own = |names: &[&str]| names.iter().map(|n| (*n).to_owned()).collect();
        serde_json::from_value(serde_json::json!({
            "userId": "alice", "pieceKey": key, "day": "2026-12-10",
            "canonicalRepo": "github.com/acme/app", "skipped": false, "friction": 0,
            "skills": [], "problems": 0, "blamed": [],
            "loads": PieceLoads { skills: own(skills), folders: own(folders), ..PieceLoads::default() },
        }))
        .unwrap()
    }

    fn request(corpus: Vec<CorpusPiece>) -> GuidanceRequest {
        let file = |path: &str| TrackedFile {
            path: path.into(),
            link: None,
            text: Some("Run the checks.\n".into()),
        };
        let files = [
            "AGENTS.md",
            "web/AGENTS.md",
            ".agents/skills/release/SKILL.md",
        ];
        GuidanceRequest {
            repo: repo(),
            index: index(repo(), &files.map(file)),
            corpus,
        }
    }

    #[test]
    fn a_nested_rule_file_is_loaded_by_the_pieces_that_worked_under_its_folder() {
        let mut unknown = piece("e", &["~/app/web"], &[]);
        unknown.loads = None;
        let found = guidance(&request(vec![
            piece("a", &["~/app", "~/app/web/src"], &[]),
            piece("b", &["~/app/web"], &[]),
            piece("c", &["~/app/api", "~/app/web"], &[]),
            piece("d", &["~/app/website", "~/app/api/web2"], &[]),
            unknown,
        ]));
        assert_eq!(found.rules.pieces, 4);
        let web = RepoPath::parse("web/AGENTS.md").unwrap();
        assert_eq!(found.rules.loaded, BTreeMap::from([(web, 3)]));
    }

    #[test]
    fn a_session_that_shows_its_rule_files_loaded_those_and_no_other() {
        // It worked in `web/` and never got the rules there.
        let mut blind = piece("a", &["~/app/web"], &[]);
        blind.loads.as_mut().unwrap().rules = vec!["~/app".into()];
        let mut had = piece("b", &["~/app"], &[]);
        had.loads.as_mut().unwrap().rules = vec!["~/app".into(), "~/app/web".into()];
        let found = guidance(&request(vec![blind, had]));
        let web = RepoPath::parse("web/AGENTS.md").unwrap();
        assert_eq!(found.rules.loaded, BTreeMap::from([(web, 1)]));
    }

    #[test]
    fn a_section_is_counted_over_the_sessions_that_had_it_as_it_is_and_were_read() {
        let mut request = request(Vec::new());
        let now =
            crate::rules::sections("## Billing\nNever round an amount before the last step.\n");
        let id = now[0].id.clone();
        let path = RepoPath::parse("web/AGENTS.md").unwrap();
        request.index.sections = BTreeMap::from([(path, now)]);
        let with = |key: &str, section: &SectionId, used: Option<Vec<SectionId>>| {
            let mut p = piece(key, &["~/app/web"], &[]);
            let loads = p.loads.as_mut().unwrap();
            (loads.sections, loads.used) = (vec![section.clone()], used);
            p
        };
        request.corpus = vec![
            with("a", &id, Some(vec![id.clone()])),
            with("b", &id, Some(Vec::new())),
            with("not-read", &id, None),
            with("older-text", &SectionId("0ld".into()), Some(Vec::new())),
        ];
        let card = guidance(&request).file.text;
        let row = card.lines().find(|l| l.contains("## Billing")).unwrap();
        assert!(row.ends_with("| 2 | 1 |"), "{row}");
    }

    #[test]
    fn the_sections_that_would_save_the_most_become_insights_on_the_pieces_they_were_idle_in() {
        let text: String = (1..=7)
            .map(|n| format!("## Part {n}\n{}\n", "Some words of it. ".repeat(n * 10)))
            .collect();
        let now = crate::rules::sections(&text);
        let had = |key: &str| {
            let mut p = piece(key, &["~/app/web"], &[]);
            let loads = p.loads.as_mut().unwrap();
            loads.sections = now.iter().map(|s| s.id.clone()).collect();
            // The largest one was of use every time.
            loads.used = Some(vec![now[6].id.clone()]);
            p
        };
        let mut request = request(vec![had("s-a"), had("s-b")]);
        let path = RepoPath::parse("web/AGENTS.md").unwrap();
        request.index.sections = BTreeMap::from([(path, now)]);
        let idle = guidance(&request).idle;
        let parts: Vec<&str> = idle.iter().map(|s| &s.section.opens[..9]).collect();
        assert_eq!(
            parts,
            [
                "## Part 6",
                "## Part 5",
                "## Part 4",
                "## Part 3",
                "## Part 2"
            ]
        );

        let task = |id: &str| {
            let on = Some("github.com/acme/app");
            let mut e = crate::plan::tests::entry(id, "alice", "2026-12-10", on);
            e.entry.kind = EntryKind::Task;
            e
        };
        let entries = [task("a"), task("b"), task("c")];
        let made = |org: &str, floor, known| {
            let request = LoadRequest {
                org: OrgId(org.into()),
                repo: repo(),
                idle: idle.clone(),
                entries: entries.to_vec(),
                known,
            };
            load_insights(&request, floor)
        };
        let one = TeamFloor::local(std::num::NonZeroU32::MIN);
        let first = made("acme", one, BTreeSet::new());
        assert_eq!(first.len(), 5);
        assert_eq!(first[0].kind, InsightKind::Load);
        assert_eq!(
            BTreeSet::from_iter(&first[0].entries),
            BTreeSet::from([&"a".to_owned(), &"b".to_owned()])
        );
        // A later run finds the same insight.
        let known = BTreeSet::from([first[0].id.clone()]);
        let again = made("acme", one, known);
        assert_eq!((&again[0].id, again[0].existing), (&first[0].id, true));
        assert!(!again[1].existing);
        // Another organization's are its own, and one person is no team.
        assert_ne!(made("other", one, BTreeSet::new())[0].id, first[0].id);
        assert_eq!(made("acme", TeamFloor::hosted(2), BTreeSet::new()), []);
    }

    #[test]
    fn the_card_counts_a_skills_loads_and_the_problems_blamed_on_it() {
        let mut blamed = piece("a", &["~/app"], &["ops:release"]);
        blamed.problems = 1;
        blamed.blamed = vec!["review; /release".into()];
        let ran = piece("b", &["~/app"], &["release"]);
        let other = piece("c", &["~/app"], &[]);
        let card = guidance(&request(vec![blamed, ran, other])).file.text;
        let row = card.lines().find(|l| l.contains("release/SKILL.md"));
        let cells: Vec<&str> = row.unwrap().split('|').map(str::trim).collect();
        assert_eq!(cells[3..6], ["2", "1", "1"]);
    }
}
