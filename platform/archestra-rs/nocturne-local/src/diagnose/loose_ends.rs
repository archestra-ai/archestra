//! C2, `diagnose loose-ends`: what one owner deferred or abandoned, for that owner alone.
//!
//! A gate comes before anything reads a piece's text: every piece must belong to the one
//! `(tenant, owner)` the caller names (otherwise the whole input is refused, naming nobody), be
//! dated no later than the cutoff, and be `Authorized`. Only an [`AuthorizedPiece`], which the
//! gate alone makes, can be read for items or shown. Items come from the person's own sentences
//! (or a short yes to exactly one proposal of the agent's), never from the agent's prose,
//! pasted text or a negated phrase. Nothing here is promoted: the report is the only output.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use nocturne_core::Role;
use nocturne_core::corpus::Day;
use nocturne_core::evidence::base_session;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use super::git::{Checkout, Commit, Walk};
use super::text::{negated, own_words, sentences, words};
use super::{DiagnoseError, RepoPath, rate};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct TenantId(pub String);
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct OwnerId(pub String);

/// What the owner decided about a piece. An unrecognized value is never authorized.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Authorization {
    Authorized,
    Skipped,
    Private,
    Withdrawn,
    Failed,
    Unreviewed,
    #[serde(other)]
    Unrecognized,
}

/// A snapshot manifest of reviewed pieces.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Pieces {
    pub pieces: Vec<PieceIn>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PieceIn {
    pub tenant_id: TenantId,
    pub owner_id: OwnerId,
    pub repo: String,
    pub piece_key: String,
    pub session_id: String,
    /// The worktree's commit while the piece ran: a full commit id, or it anchors nothing.
    #[serde(default)]
    pub rev: Option<String>,
    pub day: Day,
    pub authorization: Authorization,
    #[serde(default)]
    pub branch: Option<String>,
    #[serde(default)]
    pub pr_ref: Option<String>,
    #[serde(default)]
    pub touched_files: Vec<String>,
    /// Kept as raw JSON until the gate passes the piece: nothing of a refused piece is parsed.
    pub events: Box<RawValue>,
}

#[derive(Debug, Deserialize)]
struct EventIn {
    role: Role,
    text: String,
}

/// A piece the gate let through. Its fields are private and only [`gate`] builds one.
pub struct AuthorizedPiece {
    repo: String,
    piece_key: String,
    session: SessionStem,
    /// The compaction's number in its session (`-c<n>`), 0 for the first part.
    part: u32,
    rev: Option<String>,
    day: Day,
    events: Vec<EventIn>,
}

/// A session across its compactions (`-c1`, `-c2`, ...): one conversation, one stem.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
pub struct SessionStem(String);

impl SessionStem {
    /// The stem as the core names sessions, and which part of it this is.
    fn of(session_id: &str) -> (Self, u32) {
        let stem = base_session(session_id);
        let part = session_id[stem.len()..]
            .strip_prefix("-c")
            .and_then(|n| n.parse().ok())
            .unwrap_or(0);
        (Self(stem.to_owned()), part)
    }
}

/// Who the diagnostic runs for, and up to when.
#[derive(Clone)]
pub struct Scope {
    pub tenant: TenantId,
    pub owner: OwnerId,
    pub cutoff: Option<Day>,
}

#[derive(Debug, thiserror::Error)]
pub enum GateError {
    /// Says how many, never whose: another person's ids stay out of the message.
    #[error(
        "{0} piece(s) belong to another tenant or owner; a loose-ends input holds one owner's pieces only"
    )]
    MixedOwners(usize),
    /// Two rows for one piece could carry two decisions: neither is taken.
    #[error("{0} piece(s) appear more than once (same repository, key and revision)")]
    Repeated(usize),
    /// Where, never what: serde's own message can quote the private text.
    #[error(
        "an authorized piece's events are not a list of {{role, text}} (line {line}, column {column})"
    )]
    Events { line: usize, column: usize },
}

/// The pieces that passed, how many of each kind did not, and the scope they were checked
/// against: a report can only be made for that scope.
pub struct Gated {
    scope: Scope,
    authorized: Vec<AuthorizedPiece>,
    excluded: BTreeMap<Exclusion, usize>,
}

impl Gated {
    pub fn cutoff(&self) -> Option<Day> {
        self.scope.cutoff
    }

    /// How many repositories the authorized pieces come from.
    pub fn repos(&self) -> usize {
        self.authorized
            .iter()
            .map(|p| &p.repo)
            .collect::<BTreeSet<_>>()
            .len()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Exclusion {
    AfterCutoff,
    Skipped,
    Private,
    Withdrawn,
    Failed,
    Unreviewed,
    Unrecognized,
    /// Authorized in this row, refused in another row of the same piece.
    RefusedInAnotherVersion,
}

pub fn gate(input: Pieces, scope: Scope) -> Result<Gated, GateError> {
    let foreign = input
        .pieces
        .iter()
        .filter(|p| p.tenant_id != scope.tenant || p.owner_id != scope.owner)
        .count();
    if foreign > 0 {
        return Err(GateError::MixedOwners(foreign));
    }
    let mut seen = BTreeSet::new();
    let repeated = input
        .pieces
        .iter()
        .filter(|p| {
            !seen.insert((
                &p.repo,
                &p.piece_key,
                p.rev.as_deref().map(str::to_ascii_lowercase),
            ))
        })
        .count();
    if repeated > 0 {
        return Err(GateError::Repeated(repeated));
    }
    // A refusal is the piece's, not one version's: a withdrawn or private row refuses every
    // other row of the same piece, whatever its revision or repository label says.
    let refused_pieces: BTreeSet<String> = input
        .pieces
        .iter()
        .filter(|p| p.authorization != Authorization::Authorized)
        .map(|p| p.piece_key.clone())
        .collect();
    let mut authorized = Vec::new();
    let mut excluded = BTreeMap::new();
    for piece in input.pieces {
        let refused = match (scope.cutoff, piece.authorization) {
            (Some(cutoff), _) if piece.day > cutoff => Some(Exclusion::AfterCutoff),
            (_, Authorization::Authorized) if refused_pieces.contains(&piece.piece_key) => {
                Some(Exclusion::RefusedInAnotherVersion)
            }
            (_, Authorization::Authorized) => None,
            (_, Authorization::Skipped) => Some(Exclusion::Skipped),
            (_, Authorization::Private) => Some(Exclusion::Private),
            (_, Authorization::Withdrawn) => Some(Exclusion::Withdrawn),
            (_, Authorization::Failed) => Some(Exclusion::Failed),
            (_, Authorization::Unreviewed) => Some(Exclusion::Unreviewed),
            (_, Authorization::Unrecognized) => Some(Exclusion::Unrecognized),
        };
        if let Some(why) = refused {
            *excluded.entry(why).or_default() += 1;
            continue;
        }
        let events = serde_json::from_str(piece.events.get()).map_err(|e| GateError::Events {
            line: e.line(),
            column: e.column(),
        })?;
        let (session, part) = SessionStem::of(&piece.session_id);
        authorized.push(AuthorizedPiece {
            repo: piece.repo,
            session,
            part,
            piece_key: piece.piece_key,
            rev: piece.rev.map(|r| r.to_ascii_lowercase()),
            day: piece.day,
            events,
        });
    }
    authorized.sort_by(|a, b| {
        (a.day, &a.session, a.part, &a.piece_key).cmp(&(b.day, &b.session, b.part, &b.piece_key))
    });
    Ok(Gated {
        scope,
        authorized,
        excluded,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    DeferredDebt,
    DeadEnd,
}

/// Phrases that put work off. Matched as whole words.
const DEFERRAL: &[&str] = &[
    "later",
    "follow up",
    "followup",
    "separate pr",
    "next pr",
    "another pr",
    "defer",
    "todo",
    "come back to",
    "park this",
];
/// Phrases that give a line of work up.
const DEAD_END: &[&str] = &[
    "give up",
    "giving up",
    "abandon",
    "dead end",
    "scrap this",
    "scrap that",
    "drop this approach",
    "drop that approach",
    "not worth pursuing",
];
/// A whole prompt that only says yes.
const ACKS: &[&str] = &[
    "yes",
    "yep",
    "ok",
    "okay",
    "sure",
    "agreed",
    "sounds good",
    "do that",
    "go ahead",
    "lets do that",
    "yes please",
    "fine",
];
/// How a later prompt opens when it takes the open items back: done, cancelled, handed off.
const CLOSURES: &[&str] = &[
    "never mind",
    "nevermind",
    "cancel that",
    "forget that",
    "done",
    "fixed it",
    "already done",
    "do it now",
    "lets do it now",
    "ill handle",
    "i will handle",
    "delegated",
    "handing off",
    "assigned to",
];

/// The kind a sentence states, if exactly one, un-negated, and not a question.
fn signal(sentence: &str, question: bool) -> Option<Kind> {
    if question {
        return None;
    }
    let w = words(sentence);
    let hit = |phrases: &[&str]| {
        phrases.iter().any(|p| {
            let p = words(p);
            // Every occurrence, not just the first: "not later, but later" still says later.
            (0..w.len()).any(|i| w[i..].starts_with(&p) && !negated(&w, i))
        })
    };
    match (hit(DEFERRAL), hit(DEAD_END)) {
        (true, false) => Some(Kind::DeferredDebt),
        (false, true) => Some(Kind::DeadEnd),
        _ => None,
    }
}

fn is_ack(text: &str) -> bool {
    let w = words(text).join(" ");
    ACKS.contains(&w.as_str())
}

fn closes(text: &str) -> bool {
    let w = words(text);
    CLOSURES.iter().any(|c| w.starts_with(&words(c)))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    /// The person said it.
    UserStated,
    /// The person said yes to the one proposal the agent had just made.
    UserAcknowledged,
}

/// An item's words, taken from an authorized piece: `piece` indexes the gate's output.
struct Candidate {
    kind: Kind,
    source: Source,
    text: String,
    piece: usize,
}

/// The candidates of one session's pieces, in order, less those a later prompt took back.
fn session_items(pieces: &[(usize, &AuthorizedPiece)]) -> Vec<Candidate> {
    let mut open: Vec<Candidate> = Vec::new();
    for &(index, piece) in pieces {
        let mut proposals: Vec<(Kind, String)> = Vec::new();
        // A question of the agent's that is no proposal: a yes may answer it instead.
        let mut asked = false;
        for event in &piece.events {
            match event.role {
                Role::Assistant => {
                    for s in sentences(&own_words(&event.text)) {
                        match signal(s.text, s.question) {
                            Some(kind) => proposals.push((kind, s.text.to_owned())),
                            None => asked |= s.question,
                        }
                    }
                }
                Role::User => {
                    let own = own_words(&event.text);
                    if closes(&own) {
                        // "done with a.rs" closes what names a.rs; a closure naming nothing
                        // takes back everything open.
                        let closing = references(&own);
                        match closing.is_empty() {
                            true => open.clear(),
                            false => open.retain(|c| references(&c.text).is_disjoint(&closing)),
                        }
                    }
                    match (is_ack(&own), proposals.as_slice()) {
                        (true, [(kind, text)]) if !asked => open.push(Candidate {
                            kind: *kind,
                            source: Source::UserAcknowledged,
                            text: text.clone(),
                            piece: index,
                        }),
                        (true, _) => {}
                        (false, _) => {
                            for s in sentences(&own) {
                                if let Some(kind) = signal(s.text, s.question) {
                                    open.push(Candidate {
                                        kind,
                                        source: Source::UserStated,
                                        text: s.text.to_owned(),
                                        piece: index,
                                    });
                                }
                            }
                        }
                    }
                    proposals.clear();
                    asked = false;
                }
                Role::Tool | Role::Error | Role::Interrupted | Role::Recovered => {}
            }
        }
    }
    open
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(tag = "ref", content = "value", rename_all = "snake_case")]
pub enum AnchorRef {
    Path(RepoPath),
    PullRequest(String),
    Symbol(String),
    /// A symbol, redacted with the quotes: a backticked token can be a secret, not code.
    RedactedSymbol {
        chars: usize,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "anchor", rename_all = "snake_case")]
pub enum Anchor {
    Anchored {
        rev: String,
        refs: Vec<AnchorRef>,
    },
    /// No contemporaneous revision, or no explicit file, symbol or PR in the item's words.
    Unanchored,
}

/// An item's anchor: a contemporaneous commit and the explicit references of its words, never
/// guessed from what the session touched.
fn anchor(text: &str, rev: Option<&str>) -> Anchor {
    let refs = references(text);
    match (rev.filter(|r| is_commit_id(r)), refs.is_empty()) {
        (Some(rev), false) => Anchor::Anchored {
            rev: rev.to_owned(),
            refs: refs.into_iter().collect(),
        },
        _ => Anchor::Unanchored,
    }
}

/// The files, symbols and pull requests an item's words name explicitly.
fn references(text: &str) -> BTreeSet<AnchorRef> {
    let mut refs = BTreeSet::new();
    for (i, part) in text.split('`').enumerate() {
        if i % 2 == 0 {
            continue;
        }
        match (path_like(part), symbol_like(part)) {
            (Some(path), _) => refs.insert(AnchorRef::Path(path)),
            (None, true) => refs.insert(AnchorRef::Symbol(part.to_owned())),
            // Anything else in backticks (an assignment, a command) is words, not a reference.
            (None, false) => false,
        };
    }
    for token in text.split_whitespace() {
        let token = token.trim_matches(|c: char| {
            !(c.is_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '#'))
        });
        let token = token.trim_end_matches('.');
        if let Some(n) = token.strip_prefix('#')
            && !n.is_empty()
            && n.chars().all(|c| c.is_ascii_digit())
        {
            refs.insert(AnchorRef::PullRequest(token.to_owned()));
        } else if let Some(pr) = pull_request(token) {
            refs.insert(AnchorRef::PullRequest(pr));
        } else if let Some(path) = path_like(token) {
            refs.insert(AnchorRef::Path(path));
        }
    }
    refs
}

fn paths_of(refs: &[AnchorRef]) -> Vec<RepoPath> {
    refs.iter()
        .filter_map(|r| match r {
            AnchorRef::Path(p) => Some(p.clone()),
            AnchorRef::PullRequest(_) | AnchorRef::Symbol(_) | AnchorRef::RedactedSymbol { .. } => {
                None
            }
        })
        .collect()
}

/// A full commit id: a branch name or `HEAD` moves, so it anchors nothing in time.
fn is_commit_id(rev: &str) -> bool {
    matches!(rev.len(), 40 | 64) && rev.chars().all(|c| c.is_ascii_hexdigit())
}

/// An identifier, as code spells one: `parse_config`, `Foo::bar`, `a.b`.
fn symbol_like(token: &str) -> bool {
    token.chars().any(char::is_alphabetic)
        && token
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | ':' | '.' | '-'))
}

/// A pull request URL cut to `.../pull/<number>`: no query, fragment or trailing path.
fn pull_request(token: &str) -> Option<String> {
    let (base, rest) = token.split_once("/pull/")?;
    let number: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let base_ok = base
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '.' | '-' | '_' | '/' | ':'));
    (!number.is_empty() && base_ok).then(|| format!("{base}/pull/{number}"))
}

/// A token that names a file: a path with a folder, or a name with a short extension.
fn path_like(token: &str) -> Option<RepoPath> {
    // An email address reads like `name.com`: it is a person, never a file.
    if token.contains('@') {
        return None;
    }
    let plain = token
        .chars()
        .all(|c| c.is_alphanumeric() || matches!(c, '_' | '.' | '-' | '/' | '@' | '+' | '[' | ']'));
    if !plain {
        return None;
    }
    let has_extension = token.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty()
            && (1..=5).contains(&ext.len())
            && ext.chars().all(|c| c.is_ascii_alphanumeric())
            && ext.chars().any(|c| c.is_ascii_alphabetic())
    });
    match token.contains('/') || has_extension {
        true => RepoPath::try_from(token.trim_end_matches('/').to_owned()).ok(),
        false => None,
    }
}

/// Whether an anchored item's files changed after its revision, up to a fixed commit.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "state", content = "detail", rename_all = "snake_case")]
pub enum Openness {
    /// No commit after the item's revision touched its files.
    Open,
    /// Some did: maybe addressed, for a person to judge.
    TouchedAfter(usize),
    Unknown(String),
}

/// The commit a check may look at. Predictors get the one at the cutoff; only the outcome
/// check gets the later one, so nothing after the cutoff reaches a predictor.
struct AsOf(Commit);

struct History<'a> {
    checkout: &'a Checkout,
    /// At the cutoff (or the ref itself without one).
    predictors: AsOf,
    /// At the evaluation window's end, for outcomes only.
    outcome: Option<AsOf>,
}

impl<'a> History<'a> {
    fn new(
        checkout: &'a Checkout,
        reference: &str,
        cutoff: Option<Day>,
        window_end: Option<Day>,
    ) -> Result<Self, DiagnoseError> {
        let head = checkout.commit(reference).ok_or_else(|| {
            DiagnoseError::Usage(format!("--repo-ref {reference} names no commit"))
        })?;
        let at = |day: Option<Day>| -> Result<AsOf, DiagnoseError> {
            match day {
                None => Ok(AsOf(head.clone())),
                Some(day) => checkout.as_of(&head, day)?.map(AsOf).ok_or_else(|| {
                    DiagnoseError::Usage(format!(
                        "no commit of {reference} is as old as {}",
                        String::from(day)
                    ))
                }),
            }
        };
        Ok(Self {
            checkout,
            predictors: at(cutoff)?,
            outcome: window_end.map(|end| at(Some(end))).transpose()?,
        })
    }

    fn openness(&self, anchor: &Anchor, at: &AsOf) -> Openness {
        let unknown = |why: &str| Openness::Unknown(why.to_owned());
        let Anchor::Anchored { rev, refs } = anchor else {
            return unknown("unanchored");
        };
        let paths = paths_of(refs);
        let paths: Vec<&RepoPath> = paths.iter().collect();
        if paths.is_empty() {
            return unknown("no file to follow");
        }
        let Some(rev) = self.checkout.commit(rev) else {
            return unknown("the item's revision is not in this checkout");
        };
        match self.checkout.is_ancestor(&rev, &at.0) {
            Ok(true) => {}
            Ok(false) => return unknown("the item's revision is not on the checked history"),
            Err(_) => return unknown("cannot compare the item's revision"),
        }
        match self.checkout.changes(&rev, &at.0, &paths, Walk::All) {
            Ok(c) if c.is_empty() => Openness::Open,
            Ok(c) => Openness::TouchedAfter(c.len()),
            Err(_) => unknown("cannot read the history"),
        }
    }
}

/// The item's words, as the report shows them.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "quote", content = "text", rename_all = "snake_case")]
pub enum Quote {
    /// The default: how long the words are, not what they say.
    Redacted { chars: usize },
    /// `--include-quotes`: a bounded snippet.
    Snippet(String),
}

const SNIPPET_CHARS: usize = 160;

#[derive(Debug, Serialize)]
pub struct Item {
    pub kind: Kind,
    pub source: Source,
    pub session: SessionStem,
    pub piece_key: String,
    pub day: Day,
    pub anchor: Anchor,
    /// Judged at the cutoff only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub open_at_cutoff: Option<Openness>,
    /// At the evaluation window's end: the outcome, never a predictor.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub outcome_at_window_end: Option<Openness>,
    /// Other sessions, compactions or worktrees that said the same.
    pub duplicates: usize,
    pub quote: Quote,
}

/// One repository of the owner's.
#[derive(Debug, Serialize)]
pub struct Partition {
    pub repo: String,
    pub summary: Summary,
    pub items: Vec<Item>,
}

#[derive(Debug, Serialize)]
pub struct Summary {
    pub authorized_pieces: usize,
    pub authorized_sessions: usize,
    /// Sessions with no item: kept so recall over whole sessions can be measured.
    pub zero_hit_sessions: Vec<SessionStem>,
    pub items: usize,
    pub duplicates: usize,
    pub duplicate_rate: f64,
    pub unanchored: usize,
    pub unanchored_rate: f64,
    pub owner_weeks: usize,
    pub items_per_owner_week: f64,
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub tenant: TenantId,
    pub owner: OwnerId,
    pub cutoff: Option<Day>,
    pub eval_window_end: Option<Day>,
    pub excluded: BTreeMap<Exclusion, usize>,
    pub partitions: Vec<Partition>,
}

pub struct Options<'a> {
    pub include_quotes: bool,
    /// A checkout and the revision whose history anchored items are followed in.
    pub repo: Option<(&'a Checkout, &'a str)>,
    pub eval_window_end: Option<Day>,
}

/// The report for the gate's own scope: the history its predictors read is cut at the gate's
/// cutoff, so no caller can pair a cutoff with a later state.
pub fn diagnose(gated: &Gated, options: &Options<'_>) -> Result<Report, DiagnoseError> {
    let history = options
        .repo
        .map(|(checkout, reference)| {
            History::new(checkout, reference, gated.cutoff(), options.eval_window_end)
        })
        .transpose()?;
    let options = Resolved {
        include_quotes: options.include_quotes,
        history: history.as_ref(),
        eval_window_end: options.eval_window_end,
    };
    let options = &options;
    let mut by_repo: BTreeMap<&str, Vec<(usize, &AuthorizedPiece)>> = BTreeMap::new();
    for (i, piece) in gated.authorized.iter().enumerate() {
        by_repo.entry(&piece.repo).or_default().push((i, piece));
    }
    let mut seen = Seen::new();
    let partitions = by_repo
        .into_iter()
        .map(|(repo, pieces)| partition(repo, &pieces, &gated.authorized, options, &mut seen))
        .collect();
    Ok(Report {
        tenant: gated.scope.tenant.clone(),
        owner: gated.scope.owner.clone(),
        cutoff: gated.scope.cutoff,
        eval_window_end: options.eval_window_end,
        excluded: gated.excluded.clone(),
        partitions,
    })
}

/// The options with the history built for the gate's cutoff.
struct Resolved<'a> {
    include_quotes: bool,
    history: Option<&'a History<'a>>,
    eval_window_end: Option<Day>,
}

/// Openness already worked out, by revision, the commit checked up to, and files: items that
/// share an anchor share one history walk.
type Seen = BTreeMap<(String, String, Vec<RepoPath>), Openness>;

/// One proposition: its kind, words and explicit references, so two items that read alike
/// but name different files stay two.
type PropositionKey = (Kind, String, BTreeSet<AnchorRef>);

fn partition(
    repo: &str,
    pieces: &[(usize, &AuthorizedPiece)],
    all: &[AuthorizedPiece],
    options: &Resolved<'_>,
    seen: &mut Seen,
) -> Partition {
    let mut sessions: BTreeMap<&SessionStem, Vec<(usize, &AuthorizedPiece)>> = BTreeMap::new();
    for &(i, piece) in pieces {
        sessions.entry(&piece.session).or_default().push((i, piece));
    }
    // A session's parts in their compaction order: a later part's "never mind" comes after.
    for parts in sessions.values_mut() {
        parts.sort_by(|(_, a), (_, b)| {
            (a.part, a.day, &a.piece_key).cmp(&(b.part, b.day, &b.piece_key))
        });
    }
    // The earliest of each proposition is the item; the rest count as its duplicates.
    let mut kept: BTreeMap<PropositionKey, (Candidate, usize)> = BTreeMap::new();
    let mut hit_sessions = BTreeSet::new();
    for (stem, session_pieces) in &sessions {
        for candidate in session_items(session_pieces) {
            hit_sessions.insert(*stem);
            let key = (
                candidate.kind,
                words(&candidate.text).join(" "),
                references(&candidate.text),
            );
            match kept.get_mut(&key) {
                Some((first, duplicates)) => {
                    *duplicates += 1;
                    if candidate.piece < first.piece {
                        *first = candidate;
                    }
                }
                None => {
                    kept.insert(key, (candidate, 0));
                }
            }
        }
    }
    let mut items: Vec<Item> = kept
        .into_values()
        .map(|(c, duplicates)| item(c, duplicates, all, options, seen))
        .collect();
    items.sort_by(|a, b| (a.day, &a.session, &a.piece_key).cmp(&(b.day, &b.session, &b.piece_key)));
    let duplicates = items.iter().map(|i| i.duplicates).sum();
    let unanchored = items
        .iter()
        .filter(|i| i.anchor == Anchor::Unanchored)
        .count();
    let days: BTreeSet<Day> = pieces.iter().map(|(_, p)| p.day).collect();
    let owner_weeks = match (days.first(), days.last()) {
        (Some(first), Some(last)) => usize::try_from(last.days_since(*first) / 7 + 1).unwrap_or(1),
        _ => 0,
    };
    Partition {
        repo: repo.to_owned(),
        summary: Summary {
            authorized_pieces: pieces.len(),
            authorized_sessions: sessions.len(),
            zero_hit_sessions: sessions
                .keys()
                .filter(|s| !hit_sessions.contains(*s))
                .map(|s| (*s).clone())
                .collect(),
            items: items.len(),
            duplicates,
            duplicate_rate: rate(duplicates, items.len() + duplicates),
            unanchored,
            unanchored_rate: rate(unanchored, items.len()),
            owner_weeks,
            items_per_owner_week: rate(items.len(), owner_weeks),
        },
        items,
    }
}

fn item(
    c: Candidate,
    duplicates: usize,
    all: &[AuthorizedPiece],
    options: &Resolved<'_>,
    seen: &mut Seen,
) -> Item {
    let piece = &all[c.piece];
    let anchor = anchor(&c.text, piece.rev.as_deref());
    let mut open = |h: &History<'_>, at: &AsOf| match &anchor {
        Anchor::Anchored { rev, refs } => seen
            .entry((rev.clone(), at.0.as_str().to_owned(), paths_of(refs)))
            .or_insert_with(|| h.openness(&anchor, at))
            .clone(),
        Anchor::Unanchored => h.openness(&anchor, at),
    };
    let open_at_cutoff = options.history.map(|h| open(h, &h.predictors));
    let outcome_at_window_end = options
        .history
        .and_then(|h| h.outcome.as_ref().map(|at| open(h, at)));
    Item {
        kind: c.kind,
        source: c.source,
        session: piece.session.clone(),
        piece_key: piece.piece_key.clone(),
        day: piece.day,
        anchor: match options.include_quotes {
            true => anchor,
            false => redact_symbols(anchor),
        },
        open_at_cutoff,
        outcome_at_window_end,
        duplicates,
        quote: quote(&c.text, options.include_quotes),
    }
}

fn redact_symbols(anchor: Anchor) -> Anchor {
    match anchor {
        Anchor::Anchored { rev, refs } => Anchor::Anchored {
            rev,
            refs: refs
                .into_iter()
                .map(|r| match r {
                    AnchorRef::Symbol(s) => AnchorRef::RedactedSymbol {
                        chars: s.chars().count(),
                    },
                    other => other,
                })
                .collect(),
        },
        Anchor::Unanchored => Anchor::Unanchored,
    }
}

/// Words to show, only when asked for; a candidate's words only ever come from an
/// [`AuthorizedPiece`], so nothing refused can reach here.
fn quote(text: &str, include: bool) -> Quote {
    match include {
        true => Quote::Snippet(text.chars().take(SNIPPET_CHARS).collect()),
        false => Quote::Redacted {
            chars: text.chars().count(),
        },
    }
}

pub fn markdown(report: &Report) -> String {
    let mut md = format!(
        "# Loose ends (owner-private)\n\nFor {} only. Nothing here is shared or promoted.\n",
        report.owner.0
    );
    if let Some(cutoff) = report.cutoff {
        let _ = writeln!(md, "\nAs of {}.", String::from(cutoff));
    }
    for (why, n) in &report.excluded {
        let _ = writeln!(md, "- excluded ({why:?}): {n}");
    }
    for p in &report.partitions {
        let s = &p.summary;
        let _ = writeln!(
            md,
            "\n## {}\n\n{} items over {} sessions ({} without any), {} duplicates, {} unanchored, {:.2} per owner-week\n",
            p.repo,
            s.items,
            s.authorized_sessions,
            s.zero_hit_sessions.len(),
            s.duplicates,
            s.unanchored,
            s.items_per_owner_week
        );
        for i in &p.items {
            let anchor = match &i.anchor {
                Anchor::Unanchored => "unanchored".to_owned(),
                Anchor::Anchored { rev, refs } => format!(
                    "at `{rev}`: {}",
                    serde_json::to_string(refs).unwrap_or_default()
                ),
            };
            let quote = match &i.quote {
                Quote::Redacted { chars } => format!("({chars} characters, redacted)"),
                Quote::Snippet(text) => format!("“{text}”"),
            };
            let _ = writeln!(
                md,
                "- {:?} ({:?}), {} {}: {anchor} {quote}",
                i.kind,
                i.source,
                String::from(i.day),
                i.session.0
            );
        }
    }
    md
}

#[cfg(test)]
mod tests {
    use super::super::git::fixture::Repo;
    use super::*;
    use serde_json::json;

    const TENANT: &str = "tenant-a";
    const OWNER: &str = "owner-a";
    const REV: &str = "0123456789abcdef0123456789abcdef01234567";

    fn scope(cutoff: Option<&str>) -> Scope {
        Scope {
            tenant: TenantId(TENANT.into()),
            owner: OwnerId(OWNER.into()),
            cutoff: cutoff.map(|d| Day::try_from(d).unwrap()),
        }
    }

    fn piece(key: &str, day: &str, auth: &str, events: serde_json::Value) -> serde_json::Value {
        json!({
            "tenant_id": TENANT, "owner_id": OWNER, "repo": "github.com/acme/widgets",
            "piece_key": key, "session_id": key, "rev": REV, "day": day,
            "authorization": auth, "events": events,
        })
    }

    fn user(text: &str) -> serde_json::Value {
        json!({"role": "user", "text": text})
    }

    fn assistant(text: &str) -> serde_json::Value {
        json!({"role": "assistant", "text": text})
    }

    fn run(pieces: Vec<serde_json::Value>, options: &Options<'_>, cutoff: Option<&str>) -> Report {
        let input: Pieces = serde_json::from_value(json!({ "pieces": pieces })).unwrap();
        let scope = scope(cutoff);
        diagnose(&gate(input, scope).unwrap(), options).unwrap()
    }

    fn plain() -> Options<'static> {
        Options {
            include_quotes: false,
            repo: None,
            eval_window_end: None,
        }
    }

    fn items(report: &Report) -> Vec<&Item> {
        report.partitions.iter().flat_map(|p| &p.items).collect()
    }

    fn rendered(report: &Report) -> String {
        serde_json::to_string(report).unwrap() + &markdown(report)
    }

    #[test]
    fn only_authorized_pieces_are_read_and_nothing_else_leaks() {
        let mut pieces = vec![piece(
            "ok",
            "2025-03-01",
            "authorized",
            json!([user("fix `a.rs` later")]),
        )];
        for auth in [
            "skipped",
            "private",
            "withdrawn",
            "failed",
            "unreviewed",
            "some_new_state",
        ] {
            pieces.push(piece(
                &format!("canary-{auth}"),
                "2025-03-01",
                auth,
                json!([user(&format!("CANARY_{auth} let's do it later"))]),
            ));
        }
        let mut options = plain();
        options.include_quotes = true;
        let report = run(pieces, &options, None);
        assert_eq!(items(&report).len(), 1);
        assert_eq!(report.excluded.values().sum::<usize>(), 6);
        assert_eq!(report.excluded[&Exclusion::Unrecognized], 1);
        let out = rendered(&report);
        assert!(!out.contains("CANARY"));
        assert!(!out.contains("canary-"));
    }

    #[test]
    fn a_refused_piece_with_malformed_events_is_never_parsed() {
        let report = run(
            vec![piece("p", "2025-03-01", "private", json!("not events"))],
            &plain(),
            None,
        );
        assert_eq!(report.excluded[&Exclusion::Private], 1);
    }

    #[test]
    fn another_owner_or_tenant_refuses_the_whole_input_without_naming_them() {
        for (field, value) in [
            ("owner_id", "OTHER_OWNER_X"),
            ("tenant_id", "OTHER_TENANT_X"),
        ] {
            let mut foreign = piece("f", "2025-03-01", "authorized", json!([user("later")]));
            foreign[field] = value.into();
            let input: Pieces = serde_json::from_value(json!({
                "pieces": [piece("p", "2025-03-01", "authorized", json!([])), foreign]
            }))
            .unwrap();
            let err = gate(input, scope(None)).err().unwrap();
            assert!(matches!(err, GateError::MixedOwners(1)));
            assert!(!err.to_string().contains(value));
        }
    }

    #[test]
    fn the_agents_prose_and_pasted_text_are_not_the_persons() {
        let report = run(
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([
                    assistant("We could defer the migration to a follow-up PR."),
                    user(
                        "<pasted_content>\nTODO: give up on retries\n</pasted_content>\nwhat does this log say"
                    ),
                    user("```\nlater\n```"),
                    user("> we should defer this"),
                ]),
            )],
            &plain(),
            None,
        );
        assert!(items(&report).is_empty());
    }

    #[test]
    fn negated_and_questioning_phrases_are_not_decisions() {
        let report = run(
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([user("Don't leave this for later. Should we defer it?")]),
            )],
            &plain(),
            None,
        );
        assert!(items(&report).is_empty());
    }

    #[test]
    fn a_yes_counts_only_after_exactly_one_proposal() {
        let one = run(
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([
                    assistant("I suggest we defer `parse_config` to a separate PR."),
                    user("yes"),
                ]),
            )],
            &plain(),
            None,
        );
        let got = items(&one);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].source, Source::UserAcknowledged);
        assert_eq!(got[0].kind, Kind::DeferredDebt);

        let two = run(
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([
                    assistant(
                        "We could defer the cache to a follow-up. Or we could abandon the rewrite."
                    ),
                    user("ok"),
                ]),
            )],
            &plain(),
            None,
        );
        assert!(items(&two).is_empty());
    }

    #[test]
    fn a_later_closure_in_the_session_takes_items_back_across_compactions() {
        let mut first = piece(
            "s1-c1",
            "2025-03-01",
            "authorized",
            json!([user("Let's give up on the websocket approach.")]),
        );
        first["session_id"] = "s1-c1".into();
        let mut second = piece(
            "s1-c2",
            "2025-03-01",
            "authorized",
            json!([user("never mind, do it now")]),
        );
        second["session_id"] = "s1-c2".into();
        let report = run(vec![first, second], &plain(), None);
        assert!(items(&report).is_empty());
        assert_eq!(report.partitions[0].summary.authorized_sessions, 1);
    }

    #[test]
    fn items_without_an_explicit_reference_or_revision_are_unanchored() {
        let mut no_rev = piece(
            "b",
            "2025-03-01",
            "authorized",
            json!([user("handle `src/lib.rs` later")]),
        );
        no_rev["rev"] = serde_json::Value::Null;
        // The touched files are not an anchor: the words name nothing.
        let mut touched = piece(
            "a",
            "2025-03-01",
            "authorized",
            json!([user("we will clean this up later")]),
        );
        touched["touched_files"] = json!(["src/main.rs"]);
        let report = run(vec![touched, no_rev], &plain(), None);
        let got = items(&report);
        assert_eq!(got.len(), 2);
        assert!(got.iter().all(|i| i.anchor == Anchor::Unanchored));
        assert_eq!(report.partitions[0].summary.unanchored_rate, 1.0);

        let anchored = anchor("fix `src/lib.rs` in #42 later", Some(REV));
        assert_eq!(
            anchored,
            Anchor::Anchored {
                rev: REV.into(),
                refs: vec![
                    AnchorRef::Path(RepoPath::try_from("src/lib.rs".to_owned()).unwrap()),
                    AnchorRef::PullRequest("#42".into()),
                ],
            }
        );
    }

    #[test]
    fn the_same_item_across_worktrees_is_one_with_a_duplicate() {
        let say = json!([user("Let's do the README.md cleanup later.")]);
        let mut a = piece("w1", "2025-03-01", "authorized", say.clone());
        a["session_id"] = "w1".into();
        let mut b = piece("w2", "2025-03-02", "authorized", say);
        b["session_id"] = "w2".into();
        let report = run(vec![a, b], &plain(), None);
        let got = items(&report);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].duplicates, 1);
        assert_eq!(report.partitions[0].summary.duplicate_rate, 0.5);
    }

    #[test]
    fn zero_hit_sessions_stay_in_the_summary() {
        let report = run(
            vec![
                piece(
                    "hit",
                    "2025-03-01",
                    "authorized",
                    json!([user("do `x.rs` later")]),
                ),
                piece(
                    "quiet",
                    "2025-03-09",
                    "authorized",
                    json!([user("rename the button")]),
                ),
            ],
            &plain(),
            None,
        );
        let s = &report.partitions[0].summary;
        assert_eq!(s.authorized_sessions, 2);
        assert_eq!(s.zero_hit_sessions, vec![SessionStem("quiet".into())]);
        assert_eq!(s.owner_weeks, 2);
    }

    #[test]
    fn quotes_are_redacted_unless_asked_for() {
        let pieces = || {
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([user("SECRET_WORDS later")]),
            )]
        };
        let report = run(pieces(), &plain(), None);
        assert!(matches!(items(&report)[0].quote, Quote::Redacted { .. }));
        assert!(!rendered(&report).contains("SECRET_WORDS"));
        let mut options = plain();
        options.include_quotes = true;
        let report = run(pieces(), &options, None);
        assert!(
            matches!(&items(&report)[0].quote, Quote::Snippet(s) if s.contains("SECRET_WORDS"))
        );
    }

    #[test]
    fn nothing_after_the_cutoff_reaches_a_predictor() {
        let repo = Repo::new();
        repo.write("src/a.rs", "1");
        let rev = repo.commit("start", "2025-03-01");
        repo.write("src/a.rs", "2");
        repo.commit("fix after the cutoff", "2025-03-20");
        let checkout = Checkout::open(repo.path()).unwrap();
        let end = Day::try_from("2025-03-31").unwrap();
        let mut said = piece(
            "p",
            "2025-03-02",
            "authorized",
            json!([user("fix `src/a.rs` later")]),
        );
        said["rev"] = rev.into();
        let late = piece(
            "late",
            "2025-03-15",
            "authorized",
            json!([user("POST_CUTOFF_CANARY later")]),
        );
        let options = Options {
            include_quotes: true,
            repo: Some((&checkout, "HEAD")),
            eval_window_end: Some(end),
        };
        let report = run(vec![said, late], &options, Some("2025-03-10"));
        let got = items(&report);
        assert_eq!(got.len(), 1);
        assert_eq!(got[0].open_at_cutoff, Some(Openness::Open));
        assert_eq!(
            got[0].outcome_at_window_end,
            Some(Openness::TouchedAfter(1))
        );
        assert_eq!(report.excluded[&Exclusion::AfterCutoff], 1);
        assert!(!rendered(&report).contains("POST_CUTOFF_CANARY"));
    }

    #[test]
    fn compaction_suffixes_share_a_stem() {
        assert_eq!(SessionStem::of("abc-c12"), (SessionStem("abc".into()), 12));
        assert_eq!(SessionStem::of("abc-cx"), (SessionStem("abc-cx".into()), 0));
        assert_eq!(SessionStem::of("abc"), (SessionStem("abc".into()), 0));
    }

    fn session(
        key: &str,
        session: &str,
        day: &str,
        events: serde_json::Value,
    ) -> serde_json::Value {
        let mut p = piece(key, day, "authorized", events);
        p["session_id"] = session.into();
        p
    }

    #[test]
    fn a_piece_listed_twice_refuses_the_input() {
        let input: Pieces = serde_json::from_value(json!({"pieces": [
            piece("p", "2025-03-01", "authorized", json!([user("later")])),
            piece("p", "2025-03-01", "withdrawn", json!([])),
        ]}))
        .unwrap();
        assert!(matches!(
            gate(input, scope(None)).err().unwrap(),
            GateError::Repeated(1)
        ));
    }

    #[test]
    fn a_yes_to_another_question_acknowledges_nothing() {
        let report = run(
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([
                    assistant(
                        "We could defer `parse_config` to a follow-up. Should I run the tests?"
                    ),
                    user("yes"),
                ]),
            )],
            &plain(),
            None,
        );
        assert!(items(&report).is_empty());
    }

    #[test]
    fn a_later_compaction_takes_items_back_even_when_its_number_sorts_first() {
        let report = run(
            vec![
                session(
                    "k9",
                    "s1-c9",
                    "2025-03-01",
                    json!([user("Let's defer `a.rs` later.")]),
                ),
                session("k10", "s1-c10", "2025-03-01", json!([user("never mind")])),
            ],
            &plain(),
            None,
        );
        assert!(items(&report).is_empty());
    }

    #[test]
    fn anchors_keep_references_only_never_assignments_or_url_queries() {
        let rev = Some(REV);
        let Anchor::Anchored { refs, .. } = anchor(
            "defer `password=CANARY` and https://github.com/a/b/pull/7?token=CANARY later, see `parse_config`",
            rev,
        ) else {
            panic!("anchored");
        };
        assert_eq!(
            refs,
            vec![
                AnchorRef::PullRequest("https://github.com/a/b/pull/7".into()),
                AnchorRef::Symbol("parse_config".into()),
            ]
        );
        assert_eq!(anchor("fix `a.rs` later", Some("HEAD")), Anchor::Unanchored);
    }

    #[test]
    fn duplicates_keep_the_earliest_and_different_files_stay_apart() {
        let report = run(
            vec![
                session("z", "z", "2025-03-01", json!([user("fix a/b.rs later")])),
                session("a", "a", "2025-03-05", json!([user("fix a/b.rs later")])),
                session("m", "m", "2025-03-02", json!([user("fix a-b.rs later")])),
            ],
            &plain(),
            None,
        );
        let got = items(&report);
        assert_eq!(got.len(), 2);
        let kept = got.iter().find(|i| i.duplicates == 1).unwrap();
        assert_eq!(kept.session, SessionStem("z".into()));
    }

    #[test]
    fn a_refusal_of_any_version_refuses_every_version_of_the_piece() {
        let mut authorized = piece(
            "p",
            "2025-03-01",
            "authorized",
            json!([user("WITHDRAWN_CANARY later")]),
        );
        authorized["rev"] = REV.to_uppercase().into();
        let mut withdrawn = piece("p", "2025-03-01", "withdrawn", json!([]));
        withdrawn["rev"] = "fedcba9876543210fedcba9876543210fedcba98".into();
        let mut options = plain();
        options.include_quotes = true;
        let report = run(vec![authorized, withdrawn], &options, None);
        assert!(items(&report).is_empty());
        assert_eq!(report.excluded[&Exclusion::RefusedInAnotherVersion], 1);
        assert!(!rendered(&report).contains("WITHDRAWN_CANARY"));

        // The same full commit id in two cases is one version, listed twice.
        let mut lower = piece("q", "2025-03-01", "authorized", json!([]));
        lower["rev"] = REV.into();
        let mut upper = piece("q", "2025-03-01", "authorized", json!([]));
        upper["rev"] = REV.to_uppercase().into();
        let input: Pieces = serde_json::from_value(json!({"pieces": [lower, upper]})).unwrap();
        assert!(matches!(
            gate(input, scope(None)),
            Err(GateError::Repeated(1))
        ));
    }

    #[test]
    fn an_email_address_is_no_file_anchor() {
        assert_eq!(
            anchor("contact alice@example.com later", Some(REV)),
            Anchor::Unanchored
        );
    }

    #[test]
    fn a_closure_naming_a_file_closes_only_what_names_it() {
        let report = run(
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([
                    user("fix a.rs later"),
                    user("fix b.rs later"),
                    user("done with a.rs"),
                ]),
            )],
            &plain(),
            None,
        );
        let got = items(&report);
        assert_eq!(got.len(), 1);
        let Anchor::Anchored { refs, .. } = &got[0].anchor else {
            panic!("anchored");
        };
        assert_eq!(
            refs,
            &vec![AnchorRef::Path(
                RepoPath::try_from("b.rs".to_owned()).unwrap()
            )]
        );
    }

    #[test]
    fn a_refusal_holds_across_repository_labels_and_errors_never_quote_the_piece() {
        let authorized = piece(
            "p",
            "2025-03-01",
            "authorized",
            json!([user("RELABELED_CANARY later")]),
        );
        let mut skipped = piece("p", "2025-03-01", "skipped", json!([]));
        skipped["repo"] = "github.com/acme/relabeled".into();
        skipped["rev"] = "fedcba9876543210fedcba9876543210fedcba98".into();
        let report = run(vec![authorized, skipped], &plain(), None);
        assert!(items(&report).is_empty());

        let input: Pieces = serde_json::from_value(json!({"pieces": [
            piece("q", "2025-03-01", "authorized", json!(["PRIVATE_CANARY"])),
        ]}))
        .unwrap();
        let err = gate(input, scope(None)).err().unwrap();
        assert!(!err.to_string().contains("PRIVATE_CANARY"));
    }

    #[test]
    fn backticked_symbols_are_redacted_with_the_quotes() {
        let pieces = || {
            vec![piece(
                "p",
                "2025-03-01",
                "authorized",
                json!([user("rotate `sk-live-CANARY` later")]),
            )]
        };
        let report = run(pieces(), &plain(), None);
        assert!(!rendered(&report).contains("CANARY"));
        let mut options = plain();
        options.include_quotes = true;
        assert!(rendered(&run(pieces(), &options, None)).contains("sk-live-CANARY"));
    }
}
