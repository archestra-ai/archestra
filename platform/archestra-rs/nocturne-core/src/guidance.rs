//! How often the sessions of a repository loaded each of its rule files and skills, over the
//! whole window and among the sessions where something went wrong, and which sections of the rule
//! files their work had use for. It prices a nested rule file, and tells the Curator where to look for text nobody needs. A count, not a verdict: a rule may
//! be the reason nothing went wrong.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use serde::{Deserialize, Serialize};

use crate::CanonicalRepo;
use crate::checkout::CheckoutIndex;
use crate::corpus::SkillKey;
use crate::evidence::EvidenceFile;
use crate::plan::CorpusPiece;
use crate::rules::SectionId;
use crate::sink::RepoPath;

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
    /// The rows of the sections that cost the most, to end the agent's system prompt with; empty
    /// when no section was counted. Only that prompt outlives a compaction and reaches subagents.
    pub costliest: String,
}

/// How many sections the system prompt names: a hint of where to look, paid for on every turn.
const COSTLIEST: usize = 5;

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
    let sections = section_rows(&seen, &request.index);
    if !sections.is_empty() {
        let _ = write!(
            card,
            "\n# Sections of the rule files, by tokens x sessions that had no use for them\n\n\
             A model read each session and named the sections its work had use for. Counted over the sessions that had the section as it is now.\n\n\
             {SECTION_HEAD}{}",
            sections.concat()
        );
    }
    let costliest = match sections.get(..COSTLIEST.min(sections.len())) {
        Some(top) if !top.is_empty() => format!(
            "\n\nTHE COSTLIEST SECTIONS\nThe first rows of the second table of /evidence/GUIDANCE.md, as data. A weak hint of where text may go or move, as TAKING TEXT OUT says.\n{SECTION_HEAD}{}",
            top.concat()
        ),
        _ => String::new(),
    };
    let file = EvidenceFile {
        path: "GUIDANCE.md".into(),
        lines: card.lines().count(),
        text: card,
    };
    Guidance {
        rules,
        file,
        costliest,
    }
}

const SECTION_HEAD: &str =
    "| file | section | tokens | loaded | had use for it |\n|---|---|---|---|---|\n";

/// Each section of the rule files as they are now, by the tokens it took from sessions that had
/// no use for it. Only sessions that had this very text and that the Miner was asked about count.
fn section_rows(seen: &[Seen<'_>], index: &CheckoutIndex) -> Vec<String> {
    let asked: Vec<(BTreeSet<&SectionId>, BTreeSet<&SectionId>)> = (seen.iter())
        .filter_map(|s| {
            let loads = s.piece.loads.as_ref()?;
            let used = loads.used.as_ref()?;
            Some((loads.sections.iter().collect(), used.iter().collect()))
        })
        .collect();
    let mut rows: Vec<_> = (index.sections.iter())
        .flat_map(|(path, sections)| sections.iter().map(move |s| (path, s)))
        .filter_map(|(path, s)| {
            let had = asked.iter().filter(|(loaded, _)| loaded.contains(&s.id));
            let (loaded, used) = had.fold((0u64, 0u64), |(loaded, used), (_, u)| {
                (loaded + 1, used + u64::from(u.contains(&s.id)))
            });
            (loaded > 0).then_some((path, s, loaded, used))
        })
        .collect();
    rows.sort_by_key(|(path, s, loaded, used)| {
        let idle = u64::from(s.tokens) * (loaded - used);
        (std::cmp::Reverse(idle), (*path).clone())
    });
    (rows.into_iter())
        .map(|(path, s, loaded, used)| {
            let opens = s.opens.replace('|', "/");
            let path = path.as_str();
            format!("| {path} | {opens} | {} | {loaded} | {used} |\n", s.tokens)
        })
        .collect()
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
    fn the_prompt_names_only_the_sections_that_cost_the_most() {
        let mut request = request(Vec::new());
        assert_eq!(guidance(&request).costliest, "");
        let text: String = (1..=7)
            .map(|n| format!("## Part {n}\n{}\n", "Some words of it. ".repeat(n * 10)))
            .collect();
        let now = crate::rules::sections(&text);
        let mut had = piece("a", &["~/app/web"], &[]);
        let loads = had.loads.as_mut().unwrap();
        loads.sections = now.iter().map(|s| s.id.clone()).collect();
        // The largest one was of use, so it cost nothing.
        loads.used = Some(vec![now[6].id.clone()]);
        request.corpus = vec![had];
        let path = RepoPath::parse("web/AGENTS.md").unwrap();
        request.index.sections = BTreeMap::from([(path, now)]);
        let named: Vec<usize> = (guidance(&request).costliest.lines())
            .filter_map(|l| l.split_once("## Part ")?.1.chars().next()?.to_digit(10))
            .map(|n| n as usize)
            .collect();
        assert_eq!(named, [6, 5, 4, 3, 2]);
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
