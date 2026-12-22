//! C3, `diagnose quotes`: is each mined problem's quote the person's words, in the prompts it
//! cites?
//!
//! Only `Problem.quote` from the Miner's records is checked, never an insight's quote: the
//! Grouper falls back to an entry's own text when its quote is empty, and that text is the
//! Miner's summary, not the person's words. Quotes are checked against privacy-approved,
//! immutable snapshots of the pieces, keyed by piece and revision; a snapshot that is not
//! `Authorized` is never read, and the quotes citing it are unverifiable.

use std::collections::BTreeMap;
use std::fmt::Write as _;

use nocturne_core::{Problem, sha256_hex};
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::loose_ends::Authorization;
use super::rate;
use super::text::{any_negator, find, negated, own_words, words};

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Snapshots {
    pub snapshots: Vec<SnapshotIn>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SnapshotIn {
    pub piece_key: String,
    pub revision: String,
    pub authorization: Authorization,
    /// `[{ordinal, text}]`, the person's prompts by their position in the whole session
    /// (`[U<ordinal>]`). Raw JSON until the snapshot is authorized: a refused one is never parsed.
    pub prompts: Box<RawValue>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct PromptIn {
    ordinal: u32,
    text: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Records {
    pub records: Vec<RecordIn>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RecordIn {
    pub piece_key: String,
    pub revision: String,
    pub problems: Vec<Problem>,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
struct SnapshotKey {
    piece_key: String,
    revision: String,
}

enum Snapshot {
    Authorized(BTreeMap<u32, String>),
    Refused,
}

#[derive(Debug, thiserror::Error)]
pub enum BadSnapshot {
    /// Where, never what: serde's own message can quote the private text.
    #[error(
        "an authorized snapshot's prompts are not a list of {{ordinal, text}} (line {line}, column {column})"
    )]
    Prompts { line: usize, column: usize },
    /// Two rows for one snapshot could carry two decisions: neither is taken.
    #[error("{0} snapshot(s) appear more than once (same piece key and revision)")]
    Repeated(usize),
    /// Two texts for one prompt: which one the quote cites is unknowable.
    #[error("a snapshot has prompt U{0} twice")]
    RepeatedPrompt(u32),
}

/// Every class, in the report's order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteClass {
    /// No quote: allowed, and never replaced by the problem's own text.
    AllowedEmpty,
    /// No authorized snapshot, no cited prompt, or a cited prompt the snapshot lacks.
    UnverifiableSource,
    ExactMatch,
    /// The same words, up to case, punctuation, whitespace and `...` elisions.
    NormalizedMatch,
    /// The words are in another prompt of the piece than the ones cited.
    WrongPrompt,
    /// Too few words to tell where they came from.
    ShortOrAmbiguous,
    /// The words are there, but only in text the person pasted, or right after a negation
    /// ("don't use rebase" quoted as "use rebase").
    ContextuallyMisleading,
    /// The words are in no prompt of the piece.
    NotFound,
}

const CLASSES: [QuoteClass; 8] = [
    QuoteClass::AllowedEmpty,
    QuoteClass::UnverifiableSource,
    QuoteClass::ExactMatch,
    QuoteClass::NormalizedMatch,
    QuoteClass::WrongPrompt,
    QuoteClass::ShortOrAmbiguous,
    QuoteClass::ContextuallyMisleading,
    QuoteClass::NotFound,
];

/// Fewer words than this could come from almost any prompt.
const MIN_QUOTE_WORDS: usize = 3;
/// Characters of a cited prompt a sample shows.
const SAMPLE_PROMPT_CHARS: usize = 400;

pub struct Checker {
    snapshots: BTreeMap<SnapshotKey, Snapshot>,
}

impl Checker {
    pub fn new(input: Snapshots) -> Result<Self, BadSnapshot> {
        let mut seen = std::collections::BTreeSet::new();
        let repeated = input
            .snapshots
            .iter()
            .filter(|s| !seen.insert((&s.piece_key, &s.revision)))
            .count();
        if repeated > 0 {
            return Err(BadSnapshot::Repeated(repeated));
        }
        // A refusal is the piece's: one refused revision refuses every revision of the piece.
        let refused_pieces: std::collections::BTreeSet<String> = input
            .snapshots
            .iter()
            .filter(|s| s.authorization != Authorization::Authorized)
            .map(|s| s.piece_key.clone())
            .collect();
        let mut snapshots = BTreeMap::new();
        for s in input.snapshots {
            let refused = refused_pieces.contains(&s.piece_key);
            let key = SnapshotKey {
                piece_key: s.piece_key,
                revision: s.revision,
            };
            let snapshot =
                match (s.authorization, refused) {
                    (Authorization::Authorized, false) => {
                        let prompts: Vec<PromptIn> = serde_json::from_str(s.prompts.get())
                            .map_err(|e| BadSnapshot::Prompts {
                                line: e.line(),
                                column: e.column(),
                            })?;
                        let mut by_ordinal = BTreeMap::new();
                        for p in prompts {
                            if by_ordinal.insert(p.ordinal, p.text).is_some() {
                                return Err(BadSnapshot::RepeatedPrompt(p.ordinal));
                            }
                        }
                        Snapshot::Authorized(by_ordinal)
                    }
                    _ => Snapshot::Refused,
                };
            snapshots.insert(key, snapshot);
        }
        Ok(Self { snapshots })
    }

    fn classify(&self, key: &SnapshotKey, problem: &Problem) -> QuoteClass {
        let quote = problem.quote.trim();
        if quote.is_empty() {
            return QuoteClass::AllowedEmpty;
        }
        let Some(Snapshot::Authorized(prompts)) = self.snapshots.get(key) else {
            return QuoteClass::UnverifiableSource;
        };
        let cited: Option<Vec<&String>> = problem.prompts.iter().map(|n| prompts.get(n)).collect();
        let cited = match cited {
            Some(cited) if !cited.is_empty() => cited,
            _ => return QuoteClass::UnverifiableSource,
        };
        if words(quote).len() < MIN_QUOTE_WORDS {
            return QuoteClass::ShortOrAmbiguous;
        }
        let matches: Vec<Match> = cited.iter().filter_map(|p| matched(p, quote)).collect();
        let best = matches
            .iter()
            .filter(|m| !m.misleading)
            .map(|m| m.exact)
            .max();
        match (best, matches.is_empty()) {
            (Some(true), _) => QuoteClass::ExactMatch,
            (Some(false), _) => QuoteClass::NormalizedMatch,
            (None, false) => QuoteClass::ContextuallyMisleading,
            (None, true) => {
                let elsewhere = prompts
                    .iter()
                    .filter(|(n, _)| !problem.prompts.contains(n))
                    .any(|(_, p)| matched(p, quote).is_some());
                match elsewhere {
                    true => QuoteClass::WrongPrompt,
                    false => QuoteClass::NotFound,
                }
            }
        }
    }
}

struct Match {
    exact: bool,
    misleading: bool,
}

/// Where `quote` sits in `prompt`, if it does: verbatim, or word for word with each `...`
/// standing for any gap. Each placement is judged on its own: it is faithful when it lies in
/// the person's own words with no negation just before it and none in a gap the quote elided
/// ("Please ... deploy" of "Please do not deploy"); exact only when that faithful placement
/// is verbatim. Misleading when no placement is faithful.
fn matched(prompt: &str, quote: &str) -> Option<Match> {
    let segments: Vec<Vec<String>> = quote
        .split("...")
        .flat_map(|s| s.split('\u{2026}'))
        .map(words)
        .filter(|w| !w.is_empty())
        .collect();
    if !prompt.contains(quote) && placements(&words(prompt), &segments).is_empty() {
        return None;
    }
    let own_text = own_words(prompt);
    let exact = own_text.match_indices(quote).any(|(at, _)| {
        let before = words(&own_text[..at]);
        !negated(&before, before.len())
    });
    let own = words(&own_text);
    let faithful = placements(&own, &segments).iter().any(|spans| {
        let before = spans
            .first()
            .is_some_and(|(start, _)| !negated(&own, *start));
        let gaps = spans.windows(2).all(|w| !any_negator(&own[w[0].1..w[1].0]));
        before && gaps
    });
    Some(Match {
        exact,
        misleading: !(exact || faithful),
    })
}

/// Every placement of `segments` in order: each start of the first, the rest placed at their
/// next occurrence after it; each as the segments' `(start, end)` word spans. Once the rest
/// cannot follow one start, no later start can do better: the search stops there.
fn placements(haystack: &[String], segments: &[Vec<String>]) -> Vec<Vec<(usize, usize)>> {
    let Some((first, rest)) = segments.split_first() else {
        return Vec::new();
    };
    let mut found = Vec::new();
    let mut from_start = 0;
    while let Some(offset) = find(&haystack[from_start..], first) {
        let start = from_start + offset;
        let mut spans = vec![(start, start + first.len())];
        for segment in rest {
            let from = spans[spans.len() - 1].1;
            match find(&haystack[from..], segment) {
                Some(at) => spans.push((from + at, from + at + segment.len())),
                None => return found,
            }
        }
        found.push(spans);
        from_start = start + 1;
    }
    found
}

#[derive(Debug, Serialize)]
pub struct Sample {
    pub piece_key: String,
    pub revision: String,
    pub problem: String,
    pub quote: String,
    pub cited: Vec<u32>,
    /// The cited prompts, cut short, one per cited ordinal: none where the snapshot lacks it.
    pub cited_text: Vec<Option<String>>,
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub problems: usize,
    pub refused_snapshots: usize,
    pub counts: BTreeMap<QuoteClass, usize>,
    pub rates: BTreeMap<QuoteClass, f64>,
    /// Matches and misses alike, picked by a hash of their key: the same on every run. Only
    /// problems of authorized snapshots are sampled.
    pub samples: BTreeMap<QuoteClass, Vec<Sample>>,
}

pub fn check(checker: &Checker, records: &Records, per_class: usize) -> Report {
    let mut counts: BTreeMap<QuoteClass, usize> = CLASSES.iter().map(|c| (*c, 0)).collect();
    let mut sampled: BTreeMap<QuoteClass, Vec<(String, Sample)>> = BTreeMap::new();
    for record in &records.records {
        let key = SnapshotKey {
            piece_key: record.piece_key.clone(),
            revision: record.revision.clone(),
        };
        for problem in &record.problems {
            let class = checker.classify(&key, problem);
            *counts.entry(class).or_default() += 1;
            // Only a problem of an authorized snapshot may show its words: a refused or missing
            // snapshot's quotes are counted, never displayed.
            let Some(Snapshot::Authorized(prompts)) = checker.snapshots.get(&key) else {
                continue;
            };
            let order = sha256_hex(
                format!("{}\0{}\0{}", key.piece_key, key.revision, problem.id).as_bytes(),
            );
            sampled.entry(class).or_default().push((
                order,
                Sample {
                    piece_key: key.piece_key.clone(),
                    revision: key.revision.clone(),
                    problem: problem.id.clone(),
                    quote: problem.quote.clone(),
                    cited: problem.prompts.clone(),
                    cited_text: problem
                        .prompts
                        .iter()
                        .map(|n| {
                            prompts
                                .get(n)
                                .map(|t| t.chars().take(SAMPLE_PROMPT_CHARS).collect())
                        })
                        .collect(),
                },
            ));
        }
    }
    let problems = counts.values().sum();
    let rates = counts
        .iter()
        .map(|(c, n)| (*c, rate(*n, problems)))
        .collect();
    let samples = sampled
        .into_iter()
        .map(|(class, mut rows)| {
            rows.sort_by(|a, b| a.0.cmp(&b.0));
            (
                class,
                rows.into_iter().take(per_class).map(|(_, s)| s).collect(),
            )
        })
        .collect();
    Report {
        problems,
        refused_snapshots: checker
            .snapshots
            .values()
            .filter(|s| matches!(s, Snapshot::Refused))
            .count(),
        counts,
        rates,
        samples,
    }
}

pub fn markdown(report: &Report) -> String {
    let mut md = format!(
        "# Quote authenticity\n\n{} problems; {} snapshots refused (not authorized)\n\n| class | count | rate |\n|---|---|---|\n",
        report.problems, report.refused_snapshots
    );
    for (class, n) in &report.counts {
        let r = report.rates.get(class).copied().unwrap_or(0.0);
        let _ = writeln!(md, "| {class:?} | {n} | {r:.3} |");
    }
    for (class, samples) in &report.samples {
        let _ = writeln!(md, "\n## {class:?}\n");
        for s in samples {
            let _ = writeln!(
                md,
                "- {} @ {} {} {:?}: “{}”",
                s.piece_key, s.revision, s.problem, s.cited, s.quote
            );
        }
    }
    md
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn checker(authorization: &str) -> Checker {
        let input: Snapshots = serde_json::from_value(json!({"snapshots": [{
            "piece_key": "s1", "revision": "r1", "authorization": authorization,
            "prompts": [
                {"ordinal": 3, "text": "Please run the migration before the tests, always."},
                {"ordinal": 4, "text": "Don't use rebase on shared branches here."},
                {"ordinal": 5, "text": "<pasted_content>\nerror: the build cache is corrupt\n</pasted_content>\nwhy?"},
                {"ordinal": 6, "text": "Keep the changelog short and in past tense."},
            ],
        }]}))
        .unwrap();
        Checker::new(input).unwrap()
    }

    fn class(checker: &Checker, quote: &str, prompts: &[u32]) -> QuoteClass {
        let key = SnapshotKey {
            piece_key: "s1".into(),
            revision: "r1".into(),
        };
        let problem = Problem {
            id: "p1".into(),
            what: "Please run the migration before the tests, always.".into(),
            quote: quote.into(),
            prompts: prompts.to_vec(),
            ..Problem::default()
        };
        checker.classify(&key, &problem)
    }

    #[test]
    fn every_class_is_reachable() {
        let c = checker("authorized");
        let cases = [
            ("", vec![3], QuoteClass::AllowedEmpty),
            ("run the migration", vec![], QuoteClass::UnverifiableSource),
            ("run the migration", vec![9], QuoteClass::UnverifiableSource),
            (
                "run the migration before the tests",
                vec![3],
                QuoteClass::ExactMatch,
            ),
            (
                "RUN the migration, before the tests",
                vec![3],
                QuoteClass::NormalizedMatch,
            ),
            (
                "run the migration ... always",
                vec![3],
                QuoteClass::NormalizedMatch,
            ),
            ("run the migration before", vec![6], QuoteClass::WrongPrompt),
            ("the tests", vec![3], QuoteClass::ShortOrAmbiguous),
            (
                "use rebase on shared branches",
                vec![4],
                QuoteClass::ContextuallyMisleading,
            ),
            (
                "the build cache is corrupt",
                vec![5],
                QuoteClass::ContextuallyMisleading,
            ),
            ("never touch the lockfile", vec![3], QuoteClass::NotFound),
        ];
        for (quote, prompts, want) in cases {
            assert_eq!(class(&c, quote, &prompts), want, "{quote:?} {prompts:?}");
        }
    }

    #[test]
    fn a_short_exact_quote_is_still_short() {
        assert_eq!(
            class(&checker("authorized"), "run the", &[3]),
            QuoteClass::ShortOrAmbiguous
        );
    }

    #[test]
    fn an_empty_quote_is_never_verified_by_the_problems_own_text() {
        // `what` matches prompt 3 verbatim: the Grouper would show it as the quote. It is not one.
        assert_eq!(
            class(&checker("authorized"), "  ", &[3]),
            QuoteClass::AllowedEmpty
        );
    }

    #[test]
    fn an_unauthorized_snapshot_is_never_read() {
        for auth in [
            "skipped",
            "private",
            "withdrawn",
            "failed",
            "unreviewed",
            "new_state",
        ] {
            let c = checker(auth);
            assert_eq!(
                class(&c, "run the migration before the tests", &[3]),
                QuoteClass::UnverifiableSource
            );
            let records: Records = serde_json::from_value(json!({"records": [{
                "piece_key": "s1", "revision": "r1",
                "problems": [{"id": "p1", "what": "", "quote": "run the migration before", "skill": "", "needed": "", "prompts": [3]}],
            }]}))
            .unwrap();
            let report = check(&c, &records, 5);
            assert_eq!(report.refused_snapshots, 1);
            let out = serde_json::to_string(&report).unwrap();
            assert!(!out.contains("Please run"), "{auth}");
        }
    }

    #[test]
    fn a_refused_snapshot_with_malformed_prompts_is_not_parsed() {
        let input: Snapshots = serde_json::from_value(json!({"snapshots": [{
            "piece_key": "s", "revision": "r", "authorization": "private", "prompts": "x",
        }]}))
        .unwrap();
        assert!(Checker::new(input).is_ok());
    }

    #[test]
    fn the_report_counts_every_class_and_samples_the_same_way_each_run() {
        let c = checker("authorized");
        let records: Records = serde_json::from_value(json!({"records": [
            {"piece_key": "s1", "revision": "r1", "problems": [
                {"id": "p1", "what": "", "quote": "run the migration before the tests", "skill": "", "needed": "", "prompts": [3]},
                {"id": "p2", "what": "", "quote": "made up words entirely here", "skill": "", "needed": "", "prompts": [3]},
            ]},
            {"piece_key": "gone", "revision": "r", "problems": [
                {"id": "p3", "what": "", "quote": "anything at all here", "skill": "", "needed": "", "prompts": [0]},
            ]},
        ]}))
        .unwrap();
        let report = check(&c, &records, 5);
        assert_eq!(report.problems, 3);
        assert_eq!(report.counts.len(), CLASSES.len());
        assert_eq!(report.counts[&QuoteClass::ExactMatch], 1);
        assert_eq!(report.counts[&QuoteClass::NotFound], 1);
        assert_eq!(report.counts[&QuoteClass::UnverifiableSource], 1);
        assert_eq!(report.samples[&QuoteClass::NotFound].len(), 1);
        let again = check(&c, &records, 5);
        assert_eq!(
            serde_json::to_string(&report).unwrap() + &markdown(&report),
            serde_json::to_string(&again).unwrap() + &markdown(&again)
        );
    }

    #[test]
    fn an_elided_negation_is_misleading() {
        let input: Snapshots = serde_json::from_value(json!({"snapshots": [{
            "piece_key": "s1", "revision": "r1", "authorization": "authorized",
            "prompts": [
                {"ordinal": 1, "text": "Please do not deploy to production on Fridays."},
                {"ordinal": 2, "text": "Never run the seed script. Okay, run the seed script now."},
            ],
        }]}))
        .unwrap();
        let c = Checker::new(input).unwrap();
        assert_eq!(
            class(&c, "Please ... deploy to production", &[1]),
            QuoteClass::ContextuallyMisleading
        );
        // A negated first occurrence does not hide a faithful later one.
        assert_eq!(
            class(&c, "run the seed script", &[2]),
            QuoteClass::ExactMatch
        );
    }

    #[test]
    fn a_snapshot_listed_twice_is_refused() {
        let snapshot = json!({"piece_key": "s", "revision": "r", "authorization": "authorized", "prompts": []});
        let input: Snapshots =
            serde_json::from_value(json!({"snapshots": [snapshot.clone(), snapshot]})).unwrap();
        assert!(matches!(Checker::new(input), Err(BadSnapshot::Repeated(1))));
    }

    #[test]
    fn quotes_of_refused_or_missing_snapshots_are_counted_never_shown() {
        let records: Records = serde_json::from_value(json!({"records": [
            {"piece_key": "gone", "revision": "r", "problems": [
                {"id": "p1", "what": "", "quote": "CANARY words of a missing piece", "skill": "", "needed": "", "prompts": [0]},
            ]},
        ]}))
        .unwrap();
        let report = check(&checker("withdrawn"), &records, 5);
        assert_eq!(report.counts[&QuoteClass::UnverifiableSource], 1);
        let out = serde_json::to_string(&report).unwrap() + &markdown(&report);
        assert!(!out.contains("CANARY"));
    }

    #[test]
    fn samples_are_picked_by_hash_whatever_the_input_order() {
        let c = checker("authorized");
        let problem = |id: &str| json!({"id": id, "what": "", "quote": "made up words entirely here", "skill": "", "needed": "", "prompts": [3]});
        let pick = |order: [&str; 2]| {
            let records: Records = serde_json::from_value(json!({"records": [
                {"piece_key": "s1", "revision": "r1", "problems": [problem(order[0]), problem(order[1])]},
            ]}))
            .unwrap();
            let report = check(&c, &records, 1);
            let samples = &report.samples[&QuoteClass::NotFound];
            assert_eq!(samples.len(), 1);
            samples[0].problem.clone()
        };
        assert_eq!(pick(["p1", "p2"]), pick(["p2", "p1"]));
    }

    #[test]
    fn a_refused_revision_refuses_every_revision_and_repeated_prompts_are_refused() {
        let input: Snapshots = serde_json::from_value(json!({"snapshots": [
            {"piece_key": "s1", "revision": "r1", "authorization": "authorized",
             "prompts": [{"ordinal": 3, "text": "Please run the migration before the tests."}]},
            {"piece_key": "s1", "revision": "r2", "authorization": "withdrawn", "prompts": []},
        ]}))
        .unwrap();
        let c = Checker::new(input).unwrap();
        assert_eq!(
            class(&c, "run the migration before", &[3]),
            QuoteClass::UnverifiableSource
        );
        let input: Snapshots = serde_json::from_value(json!({"snapshots": [
            {"piece_key": "s", "revision": "r", "authorization": "authorized",
             "prompts": [{"ordinal": 3, "text": "a"}, {"ordinal": 3, "text": "b"}]},
        ]}))
        .unwrap();
        assert!(matches!(
            Checker::new(input),
            Err(BadSnapshot::RepeatedPrompt(3))
        ));
    }

    #[test]
    fn exact_credit_comes_only_from_a_faithful_occurrence() {
        let input: Snapshots = serde_json::from_value(json!({"snapshots": [{
            "piece_key": "s1", "revision": "r1", "authorization": "authorized",
            "prompts": [{"ordinal": 1, "text": "Never run the seed script. Okay, RUN THE SEED SCRIPT now."}],
        }]}))
        .unwrap();
        let c = Checker::new(input).unwrap();
        assert_eq!(
            class(&c, "run the seed script", &[1]),
            QuoteClass::NormalizedMatch
        );
    }

    #[test]
    fn a_missing_cited_prompt_keeps_its_place_in_the_sample() {
        let records: Records = serde_json::from_value(json!({"records": [
            {"piece_key": "s1", "revision": "r1", "problems": [
                {"id": "p1", "what": "", "quote": "made up words entirely here", "skill": "", "needed": "", "prompts": [9, 3]},
            ]},
        ]}))
        .unwrap();
        let report = check(&checker("authorized"), &records, 5);
        let sample = &report.samples[&QuoteClass::UnverifiableSource][0];
        assert_eq!(sample.cited, vec![9, 3]);
        assert!(sample.cited_text[0].is_none());
        assert!(sample.cited_text[1].is_some());
    }
}
