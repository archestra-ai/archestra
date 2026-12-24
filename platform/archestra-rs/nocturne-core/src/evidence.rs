//! The Curator's evidence: one text file per insight with its entries, and one per piece with
//! that piece's whole record, under the reserved root `/evidence` the agent reads with its file
//! tools. The first message of the Curator is an index of the insights; the raw entries are only
//! in these files.
//!
//! Rendering is deterministic (sorted, no timestamps, no host paths): the backend rebuilds the
//! files on resume and replays the agent's turns by request hash, so a rebuild must be
//! byte-identical.

use std::cmp::Ordering;
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::Audience;
use crate::corpus::PieceKey;
use crate::entry::EntryKind;
use crate::hash::sha256_hex;
use crate::miner::Record;
use crate::partition::InsightId;
use crate::text::{flat, variant_name};

/// The virtual root the agent sees the evidence files under.
pub const EVIDENCE_ROOT: &str = "/evidence";

// Longer ids are cut and hashed, so a file name stays well below the usual 255-byte limit.
const NAME_MAX: usize = 100;

/// What an insight is about. A pure topic or work-history cluster is neither, and the Grouper
/// does not make it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum InsightKind {
    /// A trigger, the failure it leads to, and the fix that worked.
    Problem,
    /// A recurring task, how it is done, and what of it could be automated.
    Chore,
    /// A section of a rule file that most sessions load and have no use for. Code counts it; the
    /// Grouper neither makes nor sees one.
    Load,
}

/// A representative entry of an insight, verbatim: the entry's quote when it has one, else its
/// text. The Grouper names the entry; code copies the text.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightQuote {
    /// The entry's id.
    pub entry: String,
    /// The piece the entry comes from, as the host cites it; the Grouper fills in the entry's
    /// session, and a host that cites pieces by another key replaces it.
    pub piece: String,
    pub text: String,
}

/// One entry of an insight, as its evidence file shows it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EvidenceEntry {
    /// The entry's id, such as `0a1b2c3d:p0`.
    pub id: String,
    /// The key the Curator cites the entry's piece by.
    pub piece: PieceKey,
    /// The session id of the piece, `<session>-c<n>` for a continuation: counts sessions, and
    /// is not shown.
    pub session: String,
    /// The owner's pseudonym.
    pub owner: String,
    pub kind: EntryKind,
    pub text: String,
    pub quote: String,
    pub needed: String,
    pub skill: String,
    /// `YYYY-MM-DD`.
    pub day: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightEvidence {
    pub id: InsightId,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    pub quotes: Vec<InsightQuote>,
    pub entries: Vec<EvidenceEntry>,
}

/// A piece's whole record: the context around an entry of it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PieceEvidence {
    /// Unique across owners: the key the entries cite it by.
    pub piece: PieceKey,
    pub day: String,
    pub owner: String,
    pub record: Record,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EvidenceInput {
    pub insights: Vec<InsightEvidence>,
    pub pieces: Vec<PieceEvidence>,
}

/// A file to write under the evidence root.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EvidenceFile {
    /// Relative to the root, such as `I009.md` or `pieces/<piece>.md`.
    pub path: String,
    pub text: String,
    pub lines: usize,
}

/// An insight as the Curator's index lists it; the host adds its weight and budget.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightIndexFacts {
    pub insight_id: InsightId,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    /// Distinct (owner, base session): the continuations of a session are one session.
    pub sessions: usize,
    /// Distinct pieces: what the weight counts.
    pub pieces: usize,
    pub days: usize,
    /// The agent's path of the insight's file, such as `/evidence/I009.md`.
    pub evidence_file: String,
    pub evidence_lines: usize,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EvidenceOutput {
    pub files: Vec<EvidenceFile>,
    pub index: Vec<InsightIndexFacts>,
}

/// An insight as the Curator's first message and `INDEX.md` list it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BriefInsight {
    #[serde(flatten)]
    pub facts: InsightIndexFacts,
    pub weight: f64,
    /// How many people it comes from, and so whom a change for it may reach. What it may change
    /// depends on the target too: only `resolve_target` says.
    pub people: u32,
    pub audience: Audience,
    /// The files of the earlier proposals for it that people decided on.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional, as = "Option<Vec<String>>"))]
    pub decided: Vec<String>,
}

/// Its words a space apart. Whitespace is JavaScript's `\s`: these texts were first written there.
pub(crate) fn one_line(text: &str) -> String {
    let space = |c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}';
    let words: Vec<&str> = text.split(space).filter(|w| !w.is_empty()).collect();
    words.join(" ")
}

/// The insights in the one order the agent meets them in, heaviest first and by id among
/// equals, and the text of `INDEX.md` that lists them so. Deterministic, as the files are.
pub fn brief(mut insights: Vec<BriefInsight>) -> (Vec<BriefInsight>, String) {
    insights.sort_by(|a, b| {
        let heavier = b.weight.partial_cmp(&a.weight).unwrap_or(Ordering::Equal);
        heavier.then_with(|| a.facts.insight_id.cmp(&b.facts.insight_id))
    });
    let count = insights.len();
    let mut index = format!("# Evidence Index ({count} insights, sorted by weight desc)\n");
    for insight in &insights {
        let facts = &insight.facts;
        // Two decimals with a tie rounded up, as `toFixed` does: a tie is an odd eighth.
        let tie = (insight.weight * 8.0).fract() == 0.0;
        let weight = insight.weight + if tie { 0.001 } else { 0.0 };
        index += &format!(
            "\n## {} | weight={weight:.2} | kind={} | sessions={} pieces={} days={} people={} audience={}\nfile: {} ({} lines)\nwhat: {}\n",
            facts.insight_id.0,
            variant_name(&facts.kind),
            facts.sessions,
            facts.pieces,
            facts.days,
            insight.people,
            variant_name(&insight.audience),
            facts.evidence_file,
            facts.evidence_lines,
            one_line(&facts.what),
        );
        let description = one_line(&facts.description);
        if !description.is_empty() {
            index += &format!("description: {description}\n");
        }
        if !insight.decided.is_empty() {
            index += &format!("decided before: {}\n", insight.decided.join(", "));
        }
    }
    (insights, index)
}

/// The evidence files and the index, sorted: insights by id, an insight's entries by day,
/// piece and id, pieces by key. An insight or a piece listed twice keeps its first copy.
pub fn evidence(input: EvidenceInput) -> EvidenceOutput {
    let mut pieces = input.pieces;
    pieces.sort_by(|a, b| a.piece.cmp(&b.piece));
    pieces.dedup_by(|b, a| a.piece == b.piece);
    let with_file: BTreeSet<&PieceKey> = pieces.iter().map(|p| &p.piece).collect();

    let mut insights = input.insights;
    insights.sort_by(|a, b| a.id.cmp(&b.id));
    insights.dedup_by(|b, a| a.id == b.id);

    let mut files = Vec::new();
    let mut index = Vec::new();
    for mut insight in insights {
        insight
            .entries
            .sort_by(|a, b| entry_order(a).cmp(&entry_order(b)));
        let file = EvidenceFile::of(
            format!("{}.md", file_name(&insight.id.0)),
            insight_text(&insight, &with_file),
        );
        let e = &insight.entries;
        index.push(InsightIndexFacts {
            sessions: distinct(e.iter().map(|x| (&x.owner, base_session(&x.session)))),
            pieces: distinct(e.iter().map(|x| &x.piece)),
            days: distinct(e.iter().map(|x| &x.day)),
            evidence_file: format!("{EVIDENCE_ROOT}/{}", file.path),
            evidence_lines: file.lines,
            insight_id: insight.id,
            kind: insight.kind,
            what: insight.what,
            description: insight.description,
        });
        files.push(file);
    }
    files.extend(
        pieces
            .iter()
            .map(|p| EvidenceFile::of(piece_path(&p.piece), piece_text(p))),
    );
    EvidenceOutput { files, index }
}

/// A file name for an id: the id itself when it is made of `[A-Za-z0-9._-]`, does not start
/// with a dot and does not end like a hashed name; else those characters kept, the others
/// replaced by `_`, and `-<8 hex of its SHA-256>` added. Never empty, `.` or `..`, and two ids
/// get two names.
pub fn file_name(id: &str) -> String {
    let safe: String = id
        .chars()
        .enumerate()
        .take(NAME_MAX)
        .map(|(k, c)| match c {
            '.' if k == 0 => '_',
            'A'..='Z' | 'a'..='z' | '0'..='9' | '.' | '_' | '-' => c,
            _ => '_',
        })
        .collect();
    match !id.is_empty() && safe == id && !looks_hashed(id) {
        true => safe,
        false => format!("{safe}-{}", &sha256_hex(id.as_bytes())[..8]),
    }
}

/// The session a piece belongs to: its id with a trailing `-c<digits>` (a continuation after a
/// compaction) left out.
pub fn base_session(piece: &str) -> &str {
    match piece.rsplit_once("-c") {
        Some((base, n)) if !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()) => base,
        _ => piece,
    }
}

impl EvidenceFile {
    fn of(path: String, text: String) -> Self {
        let lines = text.lines().count();
        Self { path, text, lines }
    }
}

/// Ends with `-` and 8 lowercase hex digits, as a hashed name does: such an id is hashed too,
/// so it cannot take the name of another id.
fn looks_hashed(id: &str) -> bool {
    let tail = id.len().checked_sub(9).and_then(|at| id.get(at..));
    tail.is_some_and(|tail| {
        tail.starts_with('-')
            && tail[1..]
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    })
}

fn piece_path(piece: &PieceKey) -> String {
    format!("pieces/{}.md", file_name(&piece.0))
}

fn distinct<T: Ord>(items: impl Iterator<Item = T>) -> usize {
    items.collect::<BTreeSet<T>>().len()
}

fn entry_order(e: &EvidenceEntry) -> impl Ord + '_ {
    let kind = match e.kind {
        EntryKind::Task => 0,
        EntryKind::Problem => 1,
    };
    (
        (&e.day, &e.piece, &e.id, &e.owner, &e.session),
        (kind, &e.text, &e.quote, &e.needed, &e.skill),
    )
}

fn insight_text(insight: &InsightEvidence, with_file: &BTreeSet<&PieceKey>) -> String {
    let mut out = format!("# insight {}\n", flat(&insight.id.0));
    out += &format!("kind: {}\n", variant_name(&insight.kind));
    field(&mut out, "what", &insight.what);
    field(&mut out, "description", &insight.description);
    for q in &insight.quotes {
        // The piece as the entries cite it: the quote's own may be a session id.
        let name = match insight.entries.iter().find(|e| e.id == q.entry) {
            Some(e) => format!("quote {} piece={}", flat(&q.entry), flat(&e.piece.0)),
            None => format!("quote {}", flat(&q.entry)),
        };
        field(&mut out, &name, &q.text);
    }
    out += &format!("entries: {}\n", insight.entries.len());
    for e in &insight.entries {
        out += &format!(
            "\n## {} piece={} owner={} kind={} day={}",
            flat(&e.id),
            flat(&e.piece.0),
            flat(&e.owner),
            variant_name(&e.kind),
            flat(&e.day),
        );
        if !e.skill.trim().is_empty() {
            out += &format!(" skill={}", flat(&e.skill));
        }
        out.push('\n');
        field(&mut out, "text", &e.text);
        field(&mut out, "quote", &e.quote);
        field(&mut out, "needed", &e.needed);
        if with_file.contains(&e.piece) {
            out += &format!("record: {EVIDENCE_ROOT}/{}\n", piece_path(&e.piece));
        }
    }
    out
}

fn piece_text(p: &PieceEvidence) -> String {
    let mut out = format!(
        "# piece {}\nowner: {}\nday: {}\n",
        flat(&p.piece.0),
        flat(&p.owner),
        flat(&p.day)
    );
    let header = |kind: &str, id: &str, prompts: &[u32], skill: &str| {
        let mut h = format!("\n## {kind} {}", flat(id));
        if !prompts.is_empty() {
            let labels: Vec<String> = prompts.iter().map(|n| format!("[U{n}]")).collect();
            h += &format!(" prompts={}", labels.join(","));
        }
        if !skill.trim().is_empty() {
            h += &format!(" skill={}", flat(skill));
        }
        h + "\n"
    };
    for t in &p.record.tasks {
        out += &header("task", &t.id, &t.prompts, &t.skill);
        field(&mut out, "did", &t.did);
        field(&mut out, "steps", &t.steps);
    }
    for x in &p.record.problems {
        out += &header("problem", &x.id, &x.prompts, &x.skill);
        field(&mut out, "what", &x.what);
        field(&mut out, "quote", &x.quote);
        field(&mut out, "needed", &x.needed);
    }
    out
}

/// `name: value`, left out when the value is blank. The value is whole; its later lines are
/// indented, so none of them reads as a `## ` header.
fn field(out: &mut String, name: &str, value: &str) {
    let value = value.trim();
    if value.is_empty() {
        return;
    }
    let mut lines = value.lines();
    *out += &format!("{name}: {}\n", lines.next().unwrap_or_default().trim_end());
    for line in lines {
        *out += &format!("  {}\n", line.trim_end());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::miner::{Problem, Task};

    #[test]
    fn the_brief_is_heaviest_first_and_its_index_reads_as_the_server_first_wrote_it() {
        let insight = |id: &str, weight: f64, what: &str, description: &str| BriefInsight {
            facts: InsightIndexFacts {
                insight_id: InsightId(id.into()),
                kind: InsightKind::Problem,
                what: what.into(),
                description: description.into(),
                sessions: 3,
                pieces: 4,
                days: 2,
                evidence_file: format!("/evidence/{id}.md"),
                evidence_lines: 18,
            },
            weight,
            people: 2,
            audience: Audience::Team,
            decided: Vec::new(),
        };
        let (insights, index) = brief(vec![
            insight("c", 0.125, "  tabs\tand\n lines ", " \n "),
            insight("b", 2.5, "same weight", "two\u{a0}words\u{feff} here"),
            insight("a", 2.5, "first by id", ""),
            insight("d", 1.005, "x", "y\u{85}z"),
        ]);
        let order: Vec<&str> = insights
            .iter()
            .map(|i| i.facts.insight_id.0.as_str())
            .collect();
        assert_eq!(order, ["a", "b", "d", "c"]);
        // What the JavaScript this replaced rendered for the same insights.
        assert_eq!(
            index,
            "# Evidence Index (4 insights, sorted by weight desc)\n\n## a | weight=2.50 | kind=problem | sessions=3 pieces=4 days=2 people=2 audience=team\nfile: /evidence/a.md (18 lines)\nwhat: first by id\n\n## b | weight=2.50 | kind=problem | sessions=3 pieces=4 days=2 people=2 audience=team\nfile: /evidence/b.md (18 lines)\nwhat: same weight\ndescription: two words here\n\n## d | weight=1.00 | kind=problem | sessions=3 pieces=4 days=2 people=2 audience=team\nfile: /evidence/d.md (18 lines)\nwhat: x\ndescription: y\u{85}z\n\n## c | weight=0.13 | kind=problem | sessions=3 pieces=4 days=2 people=2 audience=team\nfile: /evidence/c.md (18 lines)\nwhat: tabs and lines\n"
        );
        assert_eq!(
            brief(Vec::new()).1,
            "# Evidence Index (0 insights, sorted by weight desc)\n"
        );
    }

    fn entry(id: &str, piece: &str, owner: &str, day: &str) -> EvidenceEntry {
        EvidenceEntry {
            id: id.into(),
            piece: PieceKey(piece.into()),
            session: piece.into(),
            owner: owner.into(),
            kind: EntryKind::Problem,
            text: format!("RAW-TEXT-{id}\n## fake header"),
            quote: format!("RAW-QUOTE-{id}"),
            needed: String::new(),
            skill: "deploy".into(),
            day: day.into(),
        }
    }

    fn input() -> EvidenceInput {
        let record = Record {
            used: None,
            tasks: vec![Task {
                id: "t0".into(),
                did: "released".into(),
                prompts: vec![2, 3],
                ..Task::default()
            }],
            problems: vec![Problem {
                id: "p0".into(),
                what: "the login expired".into(),
                quote: "log in again".into(),
                ..Problem::default()
            }],
            next_ids: Default::default(),
        };
        let piece = |key: &str, owner: &str| PieceEvidence {
            piece: PieceKey(key.into()),
            day: "2026-12-01".into(),
            owner: owner.into(),
            record: record.clone(),
        };
        let mut other = entry("t:p0", "T", "bob", "2026-12-03");
        other.kind = EntryKind::Task;
        EvidenceInput {
            insights: vec![
                InsightEvidence {
                    id: InsightId("I009".into()),
                    kind: InsightKind::Problem,
                    what: "the login expires".into(),
                    description: "trigger, failure\nfix".into(),
                    quotes: vec![InsightQuote {
                        entry: "s:p0".into(),
                        piece: "S".into(),
                        text: "log in again".into(),
                    }],
                    entries: vec![
                        entry("s2:p0", "S-c2", "ann", "2026-12-02"),
                        entry("s:p0", "S", "ann", "2026-12-01"),
                        other,
                        entry("s1:p0", "S-c1", "ann", "2026-12-01"),
                    ],
                },
                InsightEvidence {
                    id: InsightId("I002".into()),
                    kind: InsightKind::Chore,
                    what: "old".into(),
                    description: String::new(),
                    quotes: vec![],
                    entries: vec![
                        EvidenceEntry {
                            session: "X".into(),
                            ..entry("x:p0", "X-ann", "ann", "2026-12-01")
                        },
                        EvidenceEntry {
                            session: "X".into(),
                            ..entry("x:p0", "X-bob", "bob", "2026-12-01")
                        },
                    ],
                },
            ],
            pieces: vec![piece("S-c1", "ann"), piece("S", "ann"), piece("T", "bob")],
        }
    }

    #[test]
    fn the_output_does_not_depend_on_the_input_order() {
        let a = evidence(input());
        let mut permuted = input();
        permuted.insights.reverse();
        permuted.pieces.reverse();
        for i in &mut permuted.insights {
            i.entries.reverse();
        }
        let b = evidence(permuted);
        assert_eq!(a, b);
        assert_eq!(
            serde_json::to_string(&a).unwrap(),
            serde_json::to_string(&b).unwrap()
        );
        let paths: Vec<&str> = a.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "I002.md",
                "I009.md",
                "pieces/S.md",
                "pieces/S-c1.md",
                "pieces/T.md"
            ]
        );
        for f in &a.files {
            assert_eq!(f.lines, f.text.lines().count());
        }
    }

    #[test]
    fn continuations_are_one_session_and_two_owners_are_two() {
        let out = evidence(input());
        let of = |id: &str| out.index.iter().find(|i| i.insight_id.0 == id).unwrap();
        let i009 = of("I009");
        assert_eq!((i009.sessions, i009.pieces, i009.days), (2, 4, 3));
        assert_eq!(i009.evidence_file, "/evidence/I009.md");
        assert_eq!(i009.evidence_lines, out.files[1].lines);
        let i002 = of("I002");
        assert_eq!((i002.sessions, i002.pieces), (2, 2));
    }

    #[test]
    fn the_index_holds_no_raw_entry_text() {
        let out = evidence(input());
        let index = serde_json::to_string(&out.index).unwrap();
        assert!(!index.contains("RAW-"));
        let file = &out.files[1].text;
        assert!(file.contains("RAW-TEXT-s:p0") && file.contains("RAW-QUOTE-s:p0"));
        // Entry text cannot forge an entry: only the entries' own headers start a line with `## `.
        let headers = file.lines().filter(|l| l.starts_with("## ")).count();
        assert_eq!(headers, 4);
    }

    #[test]
    fn file_names_are_safe_and_distinct() {
        assert_eq!(file_name("I009"), "I009");
        assert_eq!(file_name("0a1b-c2.x_y"), "0a1b-c2.x_y");
        let ids = [
            "",
            ".",
            "..",
            ".hidden",
            "a/b",
            "a\\b",
            "a_b",
            "a b",
            "../../etc",
            "é",
            "a_b-",
        ];
        let mut names = BTreeSet::new();
        for id in ids {
            let name = file_name(id);
            assert!(!name.is_empty() && name != "." && name != "..", "{id:?}");
            assert!(!name.starts_with('.'), "{id:?}");
            assert!(
                name.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)),
                "{id:?}"
            );
            assert!(names.insert(name), "{id:?}");
        }
        // An id spelled like a hashed name is hashed too, so it cannot take that name.
        let hashed = file_name("a/b");
        assert_ne!(file_name(&hashed), hashed);
        assert!(file_name(&"x".repeat(300)).len() < 120);
    }

    #[test]
    fn a_base_session_drops_only_a_continuation_suffix() {
        assert_eq!(base_session("S-c12"), "S");
        assert_eq!(base_session("S"), "S");
        assert_eq!(base_session("S-c"), "S-c");
        assert_eq!(base_session("S-cx1"), "S-cx1");
        assert_eq!(base_session("a-c1-c2"), "a-c1");
    }

    /// The backend replays the Curator by request hash: the rendered bytes are pinned.
    #[test]
    fn the_rendered_files_are_pinned() {
        let out = evidence(input());
        let got: Vec<(String, String)> = out
            .files
            .iter()
            .filter(|f| f.path != "I002.md")
            .map(|f| (f.path.clone(), sha256_hex(f.text.as_bytes())))
            .collect();
        let want = [
            (
                "I009.md",
                "c1d654151fc751500021a5dce9eeeb777d20e4d7c132bc48e9f3ccd9c765596d",
            ),
            (
                "pieces/S.md",
                "acc6a1b80f8f364674cc8fdb0e85a5cf8ce8468da389abb468584b572933d35f",
            ),
            (
                "pieces/S-c1.md",
                "e055e7d1d358c9bae45755c9cb8d0a393fc329968335349f67cfd469d19ab7f7",
            ),
            (
                "pieces/T.md",
                "47f669c6f9a0594759b2c573c592bd4842fa2630bfdb9a79eb2c37f63d41a45c",
            ),
        ];
        assert_eq!(got, want.map(|(p, h)| (p.to_owned(), h.to_owned())));
    }
}
