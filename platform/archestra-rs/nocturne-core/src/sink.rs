//! The sink: where a Curator's destination-agnostic `ProposalDraft` gets a destination, an
//! audience and a budget, or is turned away. One validator for every scope.
//!
//! D50: how many people the cited evidence comes from decides where it may go, not who may read
//! it. A repository change needs a `TeamFloor` of them: what fewer people showed is likely their
//! own environment or habit, so it goes to their own setup (a personal destination, which only
//! ever cites its owner) or nowhere.
//!
//! Two phases, so the paid write turn only starts on a valid destination:
//! 1. `resolve(target, citations)`: bind the cited evidence to one repo (or one owner), compute
//!    `w` and `B` from the live citations, apply eligibility and dismissals, and validate the
//!    destination against the inventory. The agent then edits the frozen base it returns.
//! 2. `submit(draft)`: resolve again (nothing in `Resolved` is trusted), check the change kind
//!    against the destination, verify grounding (D41), fit the edits into the per-target
//!    cumulative ledger, and produce the `Routed` the save adapter persists.
//!
//! The draft's own scope, repo, weight and budget hints do not exist here: only its target,
//! citations, edits and grounding are read, and each is checked against the host's context.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::ops::Range;

use serde::{Deserialize, Serialize};

use crate::Audience;
use crate::commands::{self, Resolution};
pub use crate::corpus::{Day, PieceKey};
use crate::eligibility::{
    Dismissal, Eligibility, EligibilityInput, IneligibleReason, RepoEvidence, TeamFloor, Workflow,
    eligibility,
};
use crate::fit::{
    ContextCap, Edit, FitOutcome, FitRejection, LineRange, Spent, TargetLedger, estimate_tokens,
    remaining, saturate,
};
use crate::hash::{fields_hash, sha256_hex};
pub use crate::partition::InsightId;
use crate::protect::{
    Admission, AdmittedBase, MarkerError, PROTECTION_POLICY, ProtectedBlocks, ProtectionPolicy,
};
use crate::repo::{CanonicalRepo, canonical_repo};
use crate::text::variant_name;
use crate::weight::{PieceFriction, Support, TokenBudget, Weight, WeightConfig, weight};

/// How many symlink hops an alias may take to its physical file.
const MAX_ALIAS_HOPS: usize = 8;

/// A new skill joins the skill index every session loads: one insight it rests on recurred on at
/// least this many days, so a burst of one short-lived task does not mint one.
const NEW_SKILL_DAYS: usize = 3;

// ---------------------------------------------------------------------------------------------
// Identifiers

/// The user who uploaded a piece, or owns a personal destination.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct OwnerId(pub String);

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct OrgId(pub String);

/// A content hash (of a frozen target, a piece, or a record's entry), SHA-256 hex.
#[derive(Clone, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct ContentHash(pub String);

impl ContentHash {
    /// A frozen target's hash: the SHA-256 of its text's UTF-8 bytes, lowercase hex.
    pub fn of_text(text: &str) -> Self {
        Self(sha256_hex(text.as_bytes()))
    }
}

/// `hash(org | scope | canonical_repo | target | kind | delta)`, SHA-256 hex.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct Fingerprint(pub String);

/// A path relative to the repository root: no leading `/` or `~`, no `.`/`..` or empty
/// segments, no backslashes, no drive letter. A host checkout path never parses as one.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "String", into = "String")]
#[cfg_attr(feature = "ts", ts(as = "String"))]
pub struct RepoPath(String);

impl RepoPath {
    pub fn parse(raw: &str) -> Option<Self> {
        let path = raw.trim();
        let path = path.strip_prefix("./").unwrap_or(path);
        let bad_start = path.starts_with(['/', '~']);
        let drive = path.split('/').next().is_some_and(|s| s.contains(':'));
        let bad_segment = path
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == "..");
        match path.is_empty() || bad_start || drive || bad_segment || path.contains(['\\', '\0']) {
            true => None,
            false => Some(Self(path.to_owned())),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub(crate) fn join(&self, tail: &str) -> Option<Self> {
        Self::parse(&format!("{}/{tail}", self.0))
    }

    pub(crate) fn parent(&self) -> Option<Self> {
        self.0.rsplit_once('/').map(|(dir, _)| Self(dir.to_owned()))
    }

    pub(crate) fn file_name(&self) -> &str {
        self.0.rsplit('/').next().unwrap_or_default()
    }
}

impl TryFrom<String> for RepoPath {
    type Error = String;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        match Self::parse(&value) {
            Some(path) if path.0 == value => Ok(path),
            _ => Err(format!("not a repo-relative path: {value:?}")),
        }
    }
}

impl From<RepoPath> for String {
    fn from(path: RepoPath) -> Self {
        path.0
    }
}

/// A path in a person's home: `~/` then non-empty segments, no `.`/`..`, no backslashes.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "String", into = "String")]
#[cfg_attr(feature = "ts", ts(as = "String"))]
pub struct PersonalPath(String);

impl PersonalPath {
    pub fn parse(raw: &str) -> Option<Self> {
        let path = raw.trim();
        let rest = path.strip_prefix("~/")?;
        let bad = rest
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == "..");
        match bad || path.contains(['\\', '\0']) {
            true => None,
            false => Some(Self(path.to_owned())),
        }
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn join(&self, tail: &str) -> Option<Self> {
        Self::parse(&format!("{}/{tail}", self.0))
    }
}

impl TryFrom<String> for PersonalPath {
    type Error = String;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        match Self::parse(&value) {
            Some(path) if path.0 == value => Ok(path),
            _ => Err(format!("not a personal path: {value:?}")),
        }
    }
}

impl From<PersonalPath> for String {
    fn from(path: PersonalPath) -> Self {
        path.0
    }
}

/// A skill's folder name: ASCII letters, digits, `-`, `_`, `.`, not starting with `.`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "String", into = "String")]
#[cfg_attr(feature = "ts", ts(as = "String"))]
pub struct SkillName(String);

impl SkillName {
    pub fn parse(raw: &str) -> Option<Self> {
        let valid = !raw.is_empty()
            && !raw.starts_with('.')
            && raw
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'));
        valid.then(|| Self(raw.to_owned()))
    }
}

impl TryFrom<String> for SkillName {
    type Error = String;
    fn try_from(value: String) -> Result<Self, Self::Error> {
        Self::parse(&value).ok_or_else(|| format!("not a skill name: {value:?}"))
    }
}

impl From<SkillName> for String {
    fn from(name: SkillName) -> Self {
        name.0
    }
}

// ---------------------------------------------------------------------------------------------
// The draft

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Rule,
    SkillEdit,
    NewSkill,
    /// A fix by a coding agent: a script, a hook, a config, a CI workflow; may span several
    /// files of one repository.
    Setup,
    /// Friction no file edit fixes here: a brief for a coding agent or a person to act on.
    Handoff,
}

/// Where a change would land, as the agent names it; the host fills `repo` from the scope's
/// checkout and `owner` from the scope's person. Paths are untrusted text until `resolve`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TargetRef {
    RepoFile {
        repo: CanonicalRepo,
        rel_path: String,
    },
    /// An existing skill's `SKILL.md` (or its folder), or a new one under a skill root.
    RepoSkill {
        repo: CanonicalRepo,
        skill_path: String,
    },
    PersonalSettings {
        owner: OwnerId,
        path: String,
    },
    PersonalSkill {
        owner: OwnerId,
        name: String,
    },
    PersonalRule {
        owner: OwnerId,
    },
    /// A handoff for the repository's team: no file.
    RepoHandoff {
        repo: CanonicalRepo,
    },
    /// A handoff for one person alone, for their human eyes only: friction in their own tools or
    /// environment (a broken CLI, local credentials, their IDE or VM) that only they can fix.
    PersonalHandoff {
        owner: OwnerId,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum GroundingKind {
    Path,
    Command,
    Script,
    Env,
    Flag,
    Skill,
    Table,
    Route,
    /// An observed fact of the cited sessions (a slow review, a missing permission, an outage),
    /// verified against their evidence text. Only a handoff rests on one.
    Evidence,
}

/// A concrete fact of the repo or tool the proposal rests on; the sink verifies each one.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Grounding {
    pub kind: GroundingKind,
    pub value: String,
}

/// One `references/<file>` of a new skill: detail the compact `SKILL.md` routes to.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SkillReference {
    /// `<name>.md`, placed in the new skill's `references/` folder.
    pub file: String,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ProposalDraft {
    pub change: ChangeKind,
    pub target: TargetRef,
    /// Anchored on the frozen base `resolve` returned; a new file is appends only.
    pub edits: Vec<Edit>,
    /// Only for `NewSkill`.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub references: Vec<SkillReference>,
    /// Only for a repository `Setup`: more files of the same repository, changed together.
    #[serde(default)]
    pub additional_files: Vec<FileEdits>,
    /// Present iff `change` is `Handoff`.
    #[serde(default)]
    pub handoff: Option<HandoffBrief>,
    pub citations: Vec<PieceKey>,
    pub grounding: Vec<Grounding>,
    pub insight_ids: Vec<InsightId>,
    pub rationale: String,
}

/// One more file of a multi-file setup, anchored on its own frozen base.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FileEdits {
    pub target: TargetRef,
    pub edits: Vec<Edit>,
}

/// Who a handoff is for.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum HandoffOwner {
    /// Ready to delegate to a coding agent in an execution runtime: needs code and tests.
    CodingAgent,
    /// Needs a person's decision: process, slow reviews, permissions, ownership, external infra.
    Human,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct HandoffBrief {
    pub title: String,
    pub owner: HandoffOwner,
    /// The observed symptoms and their impact.
    pub problem: String,
    /// The concrete next step, or the brief a coding agent starts from.
    pub recommended_action: String,
    /// What the recipient observes once the problem is gone.
    pub done_condition: String,
}

// ---------------------------------------------------------------------------------------------
// The host's context

/// A live, directly cited piece: what the host knows of it at batch start.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LivePiece {
    pub owner: OwnerId,
    pub day: Day,
    /// The raw git remote of the piece's session, or "".
    pub repo: String,
    /// Set by the host when it knows better than the remote; wins over it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_repo: Option<CanonicalRepo>,
    pub friction: PieceFriction,
    /// The text of the piece's entries the scope's agent was shown: what a personal draft's
    /// commands, scripts and env vars are checked against, with no repository to read.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub evidence: String,
}

impl LivePiece {
    fn repo(&self) -> Option<CanonicalRepo> {
        self.canonical_repo
            .clone()
            .or_else(|| canonical_repo(&self.repo))
    }
}

/// The scope's corpus in the active window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CorpusStats {
    /// `M`: eligible pieces of the scope's repo (or, for a personal scope, of its owner).
    pub eligible_pieces: u64,
    /// `U_repo`: people with a non-skipped session in the repo.
    pub uploaders: u32,
}

/// Evidence a person dismissed (D48): a draft for the same repo and kind is suppressed when its
/// evidence and the dismissed evidence have a Jaccard index of at least 1/2 (D25), wherever it
/// goes, or, for a dismissal of that very destination, when at least half its evidence is
/// dismissed, so citing a few of a dismissed set does not dodge it. Evidence is compared as the
/// prompts behind the entries when both sides know theirs, else as pieces: one long session is
/// one piece, but its tasks come from different prompts. The host passes the scope's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct DismissedIntent {
    pub canonical_repo: Option<CanonicalRepo>,
    pub kind: ChangeKind,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub destination: Option<Destination>,
    pub pieces: BTreeSet<PieceKey>,
    /// The prompts behind the dismissed entries; `None` when a piece's are unknown.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub prompts: Option<BTreeSet<PromptHash>>,
    /// For a dismissed handoff: what identifies it. Such a dismissal holds only for a handoff of
    /// the same issue (or, for one dismissed before handoffs had one, the very same brief), never
    /// by its evidence, so a sibling handoff of another problem on the same sessions stays open.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub handoff: Option<DismissedHandoff>,
}

/// A dismissed handoff's identity, as the host stored it with the proposal.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct DismissedHandoff {
    /// Its `intent_key`: the issue key of a handoff, or the older topic key of one made before.
    pub issue_key: Option<IntentKey>,
    pub fingerprint: Option<Fingerprint>,
}

/// A prompt of an uploaded session, as the host hashes it: the same wherever the session is cut.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PromptHash(pub String);

/// The scope's checkout at the pinned commit, as the host indexed it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Checkout {
    pub repo: CanonicalRepo,
    /// Every tracked file (physical paths).
    pub files: BTreeSet<RepoPath>,
    /// Symlinked alias -> what it points to, such as `CLAUDE.md -> AGENTS.md`.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub symlinks: BTreeMap<RepoPath, RepoPath>,
    /// The always-on instruction files the repo actually uses (root and nested).
    pub rule_files: BTreeSet<RepoPath>,
    /// The `SKILL.md` of every skill in the repo.
    pub skills: BTreeSet<RepoPath>,
    /// Folders new skills go into, such as `.agents/skills`.
    pub skill_roots: BTreeSet<RepoPath>,
    /// Commands, scripts, env vars, flags, tables and routes found in the repo's files.
    pub facts: BTreeSet<String>,
    /// Tracked symlinks whose target leaves the repository: nothing may be created under them.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub opaque: BTreeSet<RepoPath>,
    /// Each `package.json` that parses, by its own path (`package.json` at the root,
    /// `platform/backend/package.json`): the scripts a `pnpm` command may run.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub packages: BTreeMap<RepoPath, Package>,
    /// The lines of the skill and rule files as `doc_line` reads them, by physical path: what a
    /// draft's added line must not repeat.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub doc_lines: BTreeMap<RepoPath, BTreeSet<String>>,
}

/// What a `package.json` says a `pnpm` command may select and run.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Package {
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub name: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub scripts: BTreeSet<String>,
}

/// What a person's own setup has, as far as the host knows it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PersonalInventory {
    /// The always-on personal instructions, such as `~/.claude/CLAUDE.md`.
    pub rule: Option<PersonalPath>,
    /// Settings files a personal setup change may target, such as `~/.claude/settings.json`.
    pub settings: BTreeSet<PersonalPath>,
    /// Existing personal skills: name -> `SKILL.md`.
    pub skills: BTreeMap<SkillName, PersonalPath>,
    /// Where new personal skills go, such as `~/.claude/skills`.
    pub skill_root: Option<PersonalPath>,
    /// The names of the repository skills this person uploaded, of the repositories they worked
    /// in: a new personal skill must not shadow one. Never a target: no edit resolves to them.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub repo_skills: BTreeSet<String>,
}

/// A destination's text at batch start; edits anchor on it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FrozenTarget {
    pub destination: Destination,
    pub text: String,
    pub hash: ContentHash,
    /// Known-good procedures edits may add to but not delete.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub protected: Vec<String>,
}

/// Everything the sink reads, built by the host once per batch (one scope) and not changed
/// during it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BatchContext {
    pub org: OrgId,
    pub run_day: Day,
    /// The live direct citations; a draft citing anything else abstains.
    pub citations: BTreeMap<PieceKey, LivePiece>,
    /// The scope's insights and the pieces of their evidence: a draft names the insights it
    /// acts on and cites only their pieces.
    pub insights: BTreeMap<InsightId, BTreeSet<PieceKey>>,
    /// The prompts behind each insight's entries, by piece; a piece left out has none known.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub insight_prompts: BTreeMap<InsightId, BTreeMap<PieceKey, BTreeSet<PromptHash>>>,
    /// Per insight, its pieces that hold at least one of its `problem` entries. Required, so a
    /// host that does not know them fails at parse rather than passing every rule as unbacked.
    pub insight_problems: BTreeMap<InsightId, BTreeSet<PieceKey>>,
    pub corpus: CorpusStats,
    pub weight: WeightConfig,
    /// `max(B)` over the batch's insights: the cumulative cap per target.
    pub batch_budget_tokens: TokenBudget,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub dismissals: Vec<DismissedIntent>,
    /// `None` for a personal scope, or a repo the host could not check out.
    pub checkout: Option<Checkout>,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub personal: BTreeMap<OwnerId, PersonalInventory>,
    /// Facts README, docs and skills already state.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub documented: BTreeSet<String>,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub frozen: Vec<FrozenTarget>,
}

// ---------------------------------------------------------------------------------------------
// Results

/// A validated destination: a physical file of the bound repo, or of an owner's home, or, for a
/// handoff, the repository's team or the person as a whole.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Destination {
    Repo { repo: CanonicalRepo, path: RepoPath },
    Personal { owner: OwnerId, path: PersonalPath },
    RepoScope { repo: CanonicalRepo },
    PersonalScope { owner: OwnerId },
}

impl Destination {
    /// What a proposal names as its target: the file, the repository of a repository's
    /// handoff, or `personal`.
    pub fn target(&self) -> String {
        match self {
            Self::Repo { path, .. } => path.as_str().to_owned(),
            Self::Personal { path, .. } => path.as_str().to_owned(),
            Self::RepoScope { repo } => repo.as_str().to_owned(),
            Self::PersonalScope { .. } => "personal".to_owned(),
        }
    }
}

impl fmt::Display for Destination {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Repo { repo, path } => write!(f, "repo:{}:{}", repo.as_str(), path.as_str()),
            Self::Personal { owner, path } => write!(f, "personal:{}:{}", owner.0, path.as_str()),
            Self::RepoScope { repo } => write!(f, "repo:{}", repo.as_str()),
            Self::PersonalScope { owner } => write!(f, "personal:{}", owner.0),
        }
    }
}

/// What a destination is; decides which kinds of change it takes and the ceiling it grows to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TargetRole {
    /// An always-on instruction file of the repo: rules only, so no `setup` label lets one
    /// past the rule ceiling.
    RepoRuleFile,
    /// Any other existing repo file: setup only.
    RepoFile,
    PersonalRule,
    PersonalSettings,
    ExistingSkill,
    /// A markdown file of an existing skill other than its `SKILL.md`: read on demand.
    SkillReference,
    /// A `SKILL.md` that does not exist yet.
    NewSkill,
}

impl TargetRole {
    fn admits(self, kind: ChangeKind) -> bool {
        matches!(
            (self, kind),
            (Self::RepoRuleFile, ChangeKind::Rule)
                | (Self::RepoFile, ChangeKind::Setup)
                | (Self::PersonalRule, ChangeKind::Rule)
                | (Self::PersonalSettings, ChangeKind::Setup)
                | (
                    Self::ExistingSkill | Self::SkillReference,
                    ChangeKind::SkillEdit
                )
                | (Self::NewSkill, ChangeKind::NewSkill)
        )
    }

    /// Files an agent loads into its context answer to `E`; the rest (scripts, CI, settings)
    /// to the budget alone. Taxed by what the file is, never by the change's label.
    pub fn context_cap(self, config: &WeightConfig) -> ContextCap {
        match self.capped() {
            true => ContextCap(Some(config.context_cap_tokens)),
            false => ContextCap(None),
        }
    }

    /// Whether the file is loaded into an agent's context: the files that answer to `E`, and
    /// the only ones whose protected blocks are enforced.
    pub fn capped(self) -> bool {
        match self {
            Self::RepoRuleFile | Self::PersonalRule | Self::ExistingSkill | Self::NewSkill => true,
            Self::RepoFile | Self::PersonalSettings | Self::SkillReference => false,
        }
    }
}

/// The text edits anchor on.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Base {
    /// The file does not exist yet: an empty base.
    New,
    Existing {
        text: String,
        hash: ContentHash,
    },
    /// A personal file the host has no text of: an empty base, so only appends fit.
    Unread,
}

impl Base {
    pub fn text(&self) -> &str {
        match self {
            Self::Existing { text, .. } => text,
            Self::New | Self::Unread => "",
        }
    }

    fn hash(&self) -> Option<&ContentHash> {
        match self {
            Self::Existing { hash, .. } => Some(hash),
            Self::New | Self::Unread => None,
        }
    }

    pub fn state(&self) -> BaseState {
        match self {
            Self::New => BaseState::New,
            Self::Existing { .. } => BaseState::Existing,
            Self::Unread => BaseState::Unread,
        }
    }
}

/// Which of the [`Base`] states a base is, without its text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum BaseState {
    New,
    Existing,
    Unread,
}

/// What a resolved file protects, under the policy that read it: every stateful step after
/// `resolve` (submit, the ledger, the kept admission) holds it equal or starts again.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Protection {
    Known {
        policy: ProtectionPolicy,
        /// The protected lines, counted from 1 as `read_file` shows them, merged and in order.
        ranges: Vec<LineRange>,
        /// How many lines they are.
        lines: u32,
        /// The digest of the marked blocks, for a capped file; `None` where markers are not
        /// enforced.
        blocks: Option<ContentHash>,
        /// The digest of the host's protected passages.
        passages: ContentHash,
    },
    /// A capped file the host has no text of: what it protects is not known until it is read.
    Unknown { policy: ProtectionPolicy },
}

impl Protection {
    fn blocks(&self) -> Option<&ContentHash> {
        match self {
            Self::Known { blocks, .. } => blocks.as_ref(),
            Self::Unknown { .. } => None,
        }
    }
}

/// The scope part of a proposal's identity: personal proposals of different people never
/// share a fingerprint or an intent.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "audience", rename_all = "snake_case")]
pub enum ScopeKey {
    Team,
    Personal { owners: BTreeSet<OwnerId> },
}

impl fmt::Display for ScopeKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Team => f.write_str("team"),
            Self::Personal { owners } => {
                let owners: Vec<&str> = owners.iter().map(|o| o.0.as_str()).collect();
                write!(f, "personal:{}", owners.join(","))
            }
        }
    }
}

/// D25: one intent per (scope, repo, kind, physical destination, topic), SHA-256 hashed. The topic is the draft's verified grounding facts, so two rules on different
/// facts of the same rule file are two intents.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct IntentKey(pub String);

/// A citation as the proposal stores it (D23 snapshot).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CitationSnapshot {
    pub piece_key: PieceKey,
    pub owner: OwnerId,
    pub canonical_repo: Option<CanonicalRepo>,
    pub day: Day,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Resolved {
    pub target: TargetRef,
    pub destination: Destination,
    pub role: TargetRole,
    pub base: Base,
    pub audience: Audience,
    pub scope: ScopeKey,
    /// The repo every citation binds to; `None` for personal evidence across repos.
    pub canonical_repo: Option<CanonicalRepo>,
    pub weight: Weight,
    pub budget_tokens: TokenBudget,
    /// `min(B, batch cap - tokens this batch already changed here)`.
    pub remaining_budget_tokens: u32,
    /// `T`: estimated tokens of the frozen base; `None` for an unread base, whose size is not
    /// known.
    pub base_tokens: Option<u32>,
    /// `E`, or `None` for a file no agent loads.
    pub context_cap_tokens: Option<u32>,
    /// How many tokens the file may still grow by: the proposal's own allowance, or what the
    /// batch's allowance has left, whichever is less. `None` where it rests on an unknown `T`:
    /// a capped, unread base, whose growth is checked on the file when applied.
    pub remaining_growth_tokens: Option<u32>,
    /// `None` only in a receipt older than protection, which `submit` sends back to resolve.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub protection: Option<Protection>,
    pub support: Support,
    pub citations: Vec<CitationSnapshot>,
    /// The skill a skill destination belongs to: its folder's name.
    pub skill: Option<SkillName>,
}

/// Everything the save adapter persists; it infers nothing again.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Routed {
    pub change: ChangeKind,
    pub destination: Destination,
    pub audience: Audience,
    pub canonical_repo: Option<CanonicalRepo>,
    /// The skill a skill destination belongs to: its folder's name.
    pub skill: Option<SkillName>,
    pub weight: Weight,
    pub budget_tokens: TokenBudget,
    /// `N` of `M`.
    pub support: Support,
    /// Of the primary file; `None` for a handoff, which edits nothing.
    pub fit: Option<FitOutcome>,
    /// What applying the edits checks the file against; `None` for a handoff, and in a
    /// proposal routed before admissions were kept.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub admission: Option<Admission>,
    pub edits: Vec<Edit>,
    pub references: Vec<SkillReference>,
    /// The other files of a multi-file setup.
    pub additional_files: Vec<RoutedFile>,
    pub handoff: Option<HandoffBrief>,
    pub grounding: Vec<Grounding>,
    pub citations: Vec<CitationSnapshot>,
    pub insight_ids: Vec<InsightId>,
    pub rationale: String,
    pub normalized_delta: String,
    pub fingerprint: Fingerprint,
    pub intent_key: IntentKey,
}

/// One more file of a routed multi-file setup.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RoutedFile {
    pub destination: Destination,
    pub edits: Vec<Edit>,
    pub fit: FitOutcome,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub admission: Option<Admission>,
}

/// A handoff's validated scope: who it is for and what it rests on, with no file.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ResolvedScope {
    pub target: TargetRef,
    pub destination: Destination,
    pub audience: Audience,
    pub scope: ScopeKey,
    pub canonical_repo: Option<CanonicalRepo>,
    pub weight: Weight,
    pub budget_tokens: TokenBudget,
    pub support: Support,
    pub citations: Vec<CitationSnapshot>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum Abstain {
    #[error("no citations")]
    NoCitations,
    #[error("piece {piece:?} is not a live citation")]
    UnknownCitation { piece: PieceKey },
    #[error("a citation has no known repository")]
    UnknownRepo,
    #[error("the citations span several repositories")]
    MixedRepos,
    #[error("the citations are in another repository than the target")]
    RepoMismatch,
    #[error("no checkout of the target repository")]
    NoCheckout,
    #[error("{path:?} is not a valid destination path")]
    InvalidPath { path: String },
    #[error("{path:?} is not a file of the repository")]
    PathNotInRepo { path: String },
    #[error("{path:?} is neither an existing skill nor a new one under a skill root")]
    SkillNotFound { path: String },
    #[error("nothing is known of this person's setup")]
    NoPersonalInventory,
    #[error("a personal destination may only cite its owner's pieces")]
    ForeignEvidence,
    #[error("{path:?} is not a personal file this person has")]
    PersonalPathNotAllowed { path: String },
    #[error(
        "this person already has a repository skill named {name:?}: name a new skill otherwise"
    )]
    SkillNameTaken { name: String },
    #[error("the host gave no text for the existing file")]
    BaseNotFrozen,
    #[error(
        "the file's protected markers are malformed, so nothing may change it until a person fixes them: {error}"
    )]
    MalformedProtection { error: MarkerError },
    #[error("{path:?} is frozen under several names with different text")]
    ConflictingAliasBases { path: String },
    #[error(
        "earlier edits of {path:?} in this run were fit on another version of it, so it takes no more changes in this run"
    )]
    LedgerOutdated { path: String },
    #[error("not eligible: {reason:?}")]
    Ineligible { reason: IneligibleReason },
    #[error(
        "a repository change needs evidence of {needed} people, this has {people}: propose it to the person's own setup (a personal target citing only their evidence), or skip it"
    )]
    TooFewPeople { people: u32, needed: u32 },
    #[error("invalid context: {message}")]
    InvalidContext { message: String },
    #[error("a handoff target names no file: resolve it as a handoff")]
    ScopeTarget,
    #[error("a file target is not a handoff scope")]
    FileTarget,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "code", rename_all = "snake_case")]
pub enum Rejected {
    #[error("{abstain}")]
    Abstained { abstain: Abstain },
    #[error("the target resolves elsewhere or its base changed since resolve_target")]
    ResolutionMismatch,
    #[error("a {kind:?} cannot go to a {role:?}")]
    KindTargetMismatch { kind: ChangeKind, role: TargetRole },
    #[error("only a new skill has reference files")]
    ReferencesNotAllowed,
    #[error("{file:?} is not a valid, unique reference file name")]
    InvalidReference { file: String },
    #[error(
        "the reference files take {bytes} bytes with their names, at most {cap}: keep the detail a session showed"
    )]
    ReferencesTooLarge { bytes: usize, cap: usize },
    #[error("a proposal must rest on a concrete fact of the repo or tool")]
    NoGrounding,
    #[error("grounding {index} ({value:?}) is not found in the repo, the target or its index")]
    UnverifiedGrounding { index: usize, value: String },
    #[error("every fact the rule rests on is already in README, docs, skills or the rule file")]
    AlreadyDocumented,
    #[error("{command:?} does not run in this repository: {reason}")]
    UnresolvedCommand { command: String, reason: String },
    #[error("the added line {line:?} already stands in {file}")]
    DuplicatesExisting { line: String, file: String },
    #[error("this run already proposed a new skill of this name for this repository")]
    SkillAlreadyProposed,
    #[error(
        "a new skill rests on an insight seen on at least {NEW_SKILL_DAYS} days: extend an existing skill or rule instead"
    )]
    NewSkillTooFewDays,
    #[error("the target changed since this batch's earlier edits")]
    StaleBase,
    #[error("the batch's earlier edits no longer fit: the ledger or config changed")]
    LedgerReplay,
    #[error("{rejection}")]
    Fit { rejection: FitRejection },
    #[error("{file}: {rejection}")]
    FitFile {
        file: String,
        rejection: FitRejection,
    },
    #[error("reference {file:?}: {rejection}")]
    FitReference {
        file: String,
        rejection: FitRejection,
    },
    #[error("a proposal names the insights it acts on")]
    NoInsights,
    #[error(
        "a rule acts on exactly one insight, not {count}: submit one rule per insight, or make it a skill"
    )]
    RuleOfSeveralInsights { count: usize },
    #[error(
        "a rule or a skill edit rests on a failure: cite at least one piece with a problem entry of a named insight"
    )]
    NoProblemCited,
    #[error("insight {insight:?} is not one of this scope's")]
    UnknownInsight { insight: InsightId },
    #[error("piece {piece:?} is not evidence of a named insight")]
    CitationOutsideInsights { piece: PieceKey },
    #[error("insight {insight:?} has no cited piece")]
    InsightNotCited { insight: InsightId },
    #[error(
        "insight {insight:?}: its cited evidence comes from too few people for a repository change"
    )]
    InsightTooFewPeople { insight: InsightId },
    #[error("only a setup of existing repository files may change additional files")]
    AdditionalFilesNotAllowed,
    #[error("{path} is named twice: every file of a setup is a different file")]
    DuplicateFile { path: String },
    #[error("resolve every additional file with resolve_target first, then submit")]
    AdditionalFileNotResolved,
    #[error("a handoff carries a handoff brief and nothing else; every other change carries none")]
    HandoffBriefMismatch,
    #[error("the handoff's {field} is blank")]
    BlankHandoffField { field: String },
    #[error(
        "a person dismissed a handoff of this same problem: hand off a different problem, or nothing"
    )]
    HandoffDismissed,
    #[error(
        "a handoff for a coding agent rests on at least one fact of the repository checkout, not only on session evidence"
    )]
    NoRepoGrounding,
    #[error(
        "a coding agent works in a repository: a person's own handoff is for that person, owner human"
    )]
    CodingAgentNeedsRepo,
    #[error("grounding {index} is session evidence: only a handoff rests on that")]
    EvidenceGroundingNotAllowed { index: usize },
    #[error(
        "a handoff goes to a repository team or a person, not a file; a file change is not a handoff"
    )]
    ScopeTargetMismatch,
    #[error(
        "{file}: commit {commit} edited lines this change rewrites on {committed}, after the newest failure it cites ({evidence}); that edit may already address it"
    )]
    TouchedLinesEditedAfterEvidence {
        file: String,
        commit: String,
        committed: Day,
        evidence: Day,
    },
}

// ---------------------------------------------------------------------------------------------
// The ledger

/// One accepted draft's edits on one target, to replay.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct AcceptedFit {
    pub weight: Weight,
    pub edits: Vec<Edit>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LedgerTarget {
    pub destination: Destination,
    pub base_hash: Option<ContentHash>,
    pub accepted: Vec<AcceptedFit>,
    /// What `accepted` spent, as replaying them counts it; only `resolve` reads it. A ledger
    /// an older version wrote has none.
    #[serde(default)]
    pub spent: Spent,
    /// For a new personal skill: the repository its evidence is bound to, whose new skills
    /// share its name space.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub skill_repo: Option<CanonicalRepo>,
    /// What the accepted edits were fit under; a ledger an older version wrote has none, and
    /// takes no more edits.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub binding: Option<LedgerBinding>,
}

/// The state a target's accepted edits hold only under: the same role, base and protection.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LedgerBinding {
    pub role: TargetRole,
    pub base: BaseState,
    pub protection: Protection,
}

impl LedgerTarget {
    /// Whether its accepted edits were fit on this resolve's file: what they spent counts here.
    fn binds(&self, fresh: &Resolved) -> bool {
        self.base_hash.as_ref() == fresh.base.hash()
            && fresh.protection.as_ref().is_some_and(|protection| {
                self.binding.as_ref()
                    == Some(&LedgerBinding {
                        role: fresh.role,
                        base: fresh.base.state(),
                        protection: protection.clone(),
                    })
            })
    }
}

/// What a batch accepted per physical destination. Serializable, so it can live in the run's
/// durable receipts; `submit` replays it against the frozen base instead of trusting counts.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct SinkLedger {
    pub targets: Vec<LedgerTarget>,
}

impl SinkLedger {
    fn get(&self, destination: &Destination) -> Option<&LedgerTarget> {
        self.targets.iter().find(|t| &t.destination == destination)
    }
}

// ---------------------------------------------------------------------------------------------
// Phase 1

/// Bind the citations, weigh them, check eligibility and dismissals, and validate the
/// destination. `ledger` only feeds the remaining budgets. Without the draft's insights the prompts
/// behind the citations are not known: a dismissal compared by prompts waits for `submit`.
pub fn resolve(
    target: &TargetRef,
    citations: &[PieceKey],
    ledger: &SinkLedger,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Resolved, Abstain> {
    resolve_for(target, citations, None, ledger, ctx, floor)
}

fn resolve_for(
    target: &TargetRef,
    citations: &[PieceKey],
    insights: Option<&[InsightId]>,
    ledger: &SinkLedger,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Resolved, Abstain> {
    ctx.weight.validate().map_err(|e| Abstain::InvalidContext {
        message: e.to_string(),
    })?;
    let pieces = live_pieces(citations, ctx)?;
    let evidence_repo = bound_repo(&pieces);
    let place = match target {
        TargetRef::RepoFile { repo, rel_path } => {
            let checkout = repo_checkout(repo, &evidence_repo, ctx)?;
            repo_file(checkout, rel_path)?
        }
        TargetRef::RepoSkill { repo, skill_path } => {
            let checkout = repo_checkout(repo, &evidence_repo, ctx)?;
            repo_skill(checkout, skill_path)?
        }
        TargetRef::PersonalSettings { owner, path } => {
            let inventory = personal_inventory(owner, &pieces, ctx)?;
            let not_allowed = || Abstain::PersonalPathNotAllowed { path: path.clone() };
            let path = PersonalPath::parse(path).ok_or_else(not_allowed)?;
            match inventory.settings.contains(&path) {
                true => Place::personal(owner, path, TargetRole::PersonalSettings, None),
                false => return Err(not_allowed()),
            }
        }
        TargetRef::PersonalRule { owner } => {
            let inventory = personal_inventory(owner, &pieces, ctx)?;
            let path = inventory
                .rule
                .clone()
                .ok_or(Abstain::PersonalPathNotAllowed {
                    path: String::new(),
                })?;
            Place::personal(owner, path, TargetRole::PersonalRule, None)
        }
        TargetRef::PersonalSkill { owner, name } => {
            let inventory = personal_inventory(owner, &pieces, ctx)?;
            let invalid = || Abstain::InvalidPath { path: name.clone() };
            let skill = SkillName::parse(name).ok_or_else(invalid)?;
            match (inventory.skills.get(&skill), &inventory.skill_root) {
                (Some(path), _) => {
                    Place::personal(owner, path.clone(), TargetRole::ExistingSkill, Some(skill))
                }
                (None, Some(_))
                    if inventory
                        .repo_skills
                        .iter()
                        .any(|n| n.eq_ignore_ascii_case(name)) =>
                {
                    return Err(Abstain::SkillNameTaken { name: name.clone() });
                }
                (None, Some(root)) => {
                    let path = root.join(&format!("{name}/SKILL.md")).ok_or_else(invalid)?;
                    Place::personal(owner, path, TargetRole::NewSkill, Some(skill))
                }
                (None, None) => return Err(Abstain::SkillNotFound { path: name.clone() }),
            }
        }
        TargetRef::RepoHandoff { .. } | TargetRef::PersonalHandoff { .. } => {
            return Err(Abstain::ScopeTarget);
        }
    };
    let frozen = frozen_of(&place.destination, ctx)?;
    let base = frozen_base(&place, frozen.as_ref())?;
    let protection = protection_of(
        place.role,
        &base,
        frozen.as_ref().map_or(&[], |f| f.protected.as_slice()),
        ctx,
    )?;
    let admits = |kind| place.role.admits(kind);
    let weighed = weigh(&place.destination, &admits, &pieces, insights, ctx, floor)?;
    let cap = place.role.context_cap(&ctx.weight);
    let budget = weighed.budget;
    let mut resolved = Resolved {
        target: target.clone(),
        destination: place.destination,
        role: place.role,
        base,
        audience: weighed.audience,
        scope: weighed.scope,
        canonical_repo: weighed.canonical_repo,
        weight: weighed.weight,
        budget_tokens: budget,
        remaining_budget_tokens: 0,
        base_tokens: None,
        context_cap_tokens: cap.0,
        remaining_growth_tokens: None,
        protection: Some(protection),
        support: weighed.support,
        citations: weighed.citations,
        skill: place.skill,
    };
    // Submit takes no edit next to ones fit on another base or protection, whatever is resolved
    // again: say so here, not with a budget no draft could use.
    let spent = match ledger.get(&resolved.destination) {
        Some(t) if !t.binds(&resolved) => {
            return Err(Abstain::LedgerOutdated {
                path: resolved.destination.target(),
            });
        }
        entry => entry.map_or_else(Spent::default, |t| t.spent),
    };
    let left = remaining(
        budget,
        ctx.batch_budget_tokens,
        resolved.base.text().chars().count(),
        cap,
        spent,
    );
    resolved.remaining_budget_tokens = left.budget_tokens;
    (resolved.base_tokens, resolved.remaining_growth_tokens) = match (&resolved.base, cap.0) {
        (Base::Unread, Some(_)) => (None, None),
        (Base::Unread, None) => (None, Some(left.growth_tokens)),
        (Base::New | Base::Existing { .. }, _) => (
            Some(estimate_tokens(resolved.base.text())),
            Some(left.growth_tokens),
        ),
    };
    Ok(resolved)
}

/// What a resolved file protects: a capped file's marked blocks, parsed once here from the
/// frozen base and failing closed when malformed, and the host's protected passages of any file.
fn protection_of(
    role: TargetRole,
    base: &Base,
    passages: &[String],
    ctx: &BatchContext,
) -> Result<Protection, Abstain> {
    let policy = PROTECTION_POLICY;
    let text = match (role.capped(), base) {
        (true, Base::Unread) => return Ok(Protection::Unknown { policy }),
        (_, base) => base.text(),
    };
    let ledger = TargetLedger::new(
        text.to_owned(),
        passages,
        role.context_cap(&ctx.weight),
        ctx.batch_budget_tokens,
    );
    let (ledger, blocks) = match role.capped() {
        false => (ledger, None),
        true => {
            let blocks = ProtectedBlocks::parse(text)
                .map_err(|error| Abstain::MalformedProtection { error })?;
            let digest = blocks.digest(text);
            let ledger = ledger
                .with_blocks(blocks)
                .map_err(|e| Abstain::InvalidContext {
                    message: e.to_string(),
                })?;
            (ledger, Some(digest))
        }
    };
    let (ranges, lines) = ledger.protected_ranges();
    let passages: Vec<&str> = passages.iter().map(String::as_str).collect();
    Ok(Protection::Known {
        policy,
        ranges,
        lines,
        blocks,
        passages: ContentHash(fields_hash(&passages)),
    })
}

/// What the cited evidence weighs and who may see a change resting on it, wherever it goes.
struct Weighed {
    audience: Audience,
    scope: ScopeKey,
    canonical_repo: Option<CanonicalRepo>,
    weight: Weight,
    budget: TokenBudget,
    support: Support,
    citations: Vec<CitationSnapshot>,
}

/// Weigh the cited pieces, apply the team floor, dismissals and eligibility for `destination`.
/// `admits` is the kinds the destination takes, which a dismissal must be of. A dismissed
/// handoff holds by its issue, not its evidence: `submit_handoff` checks it.
fn weigh(
    destination: &Destination,
    admits: &dyn Fn(ChangeKind) -> bool,
    pieces: &[(&PieceKey, &LivePiece)],
    insights: Option<&[InsightId]>,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Weighed, Abstain> {
    let evidence_repo = &bound_repo(pieces);
    let (workflow, canonical) = match (destination, evidence_repo) {
        (Destination::Repo { repo, .. } | Destination::RepoScope { repo }, _) => {
            (Workflow::RepoScoped, Some(repo.clone()))
        }
        (Destination::Personal { .. } | Destination::PersonalScope { .. }, bound) => match bound {
            BoundRepo::One(repo) => (Workflow::PersonalOnly, Some(repo.clone())),
            BoundRepo::Unknown | BoundRepo::Mixed => (Workflow::PersonalOnly, None),
        },
    };
    let repo_evidence = match canonical {
        Some(_) => RepoEvidence::Bound {
            uploaders: ctx.corpus.uploaders,
        },
        None => RepoEvidence::Unbound,
    };
    let owners: BTreeSet<OwnerId> = pieces.iter().map(|(_, p)| p.owner.clone()).collect();
    let people = saturate(owners.len());
    let needed = floor.people();
    if let (Workflow::RepoScoped, true) = (workflow, people < needed) {
        return Err(Abstain::TooFewPeople { people, needed });
    }
    let days: BTreeSet<Day> = pieces.iter().map(|(_, p)| p.day).collect();
    let support = Support {
        supporting: pieces.len() as u64,
        eligible: ctx.corpus.eligible_pieces,
    };
    let newest = days.last().copied().unwrap_or(ctx.run_day);
    let w = weight(
        &crate::weight::WeightInputs {
            support,
            distinct_users: people,
            distinct_days: saturate(days.len()),
            age_days: ctx.run_day.days_since(newest) as f64,
            frictions: pieces.iter().map(|(_, p)| p.friction).collect(),
        },
        &ctx.weight,
    )
    .map_err(|e| Abstain::InvalidContext {
        message: e.to_string(),
    })?;
    let cited: BTreeSet<PieceKey> = pieces.iter().map(|(k, _)| (*k).clone()).collect();
    let cited_prompts = cited_prompts(&cited, insights, ctx);
    let dismissed = ctx.dismissals.iter().any(|d| {
        let here = d.destination.as_ref() == Some(destination);
        d.canonical_repo == canonical
            && admits(d.kind)
            && d.handoff.is_none()
            && match (&cited_prompts, &d.prompts) {
                (Provenance::Known(cited), Some(prompts)) => holds(here, cited, prompts),
                (Provenance::Pending, Some(_)) => false,
                (Provenance::Unknown, _) | (_, None) => holds(here, &cited, &d.pieces),
            }
    });
    let input = EligibilityInput {
        repo: repo_evidence,
        workflow,
        distinct_users: people,
        distinct_days: saturate(days.len()),
        weight: w,
        dismissal: match dismissed {
            true => Dismissal::Dismissed,
            false => Dismissal::Active,
        },
        team_floor: floor,
    };
    let audience = match eligibility(&input, &ctx.weight) {
        Eligibility::Eligible(audience) => audience,
        Eligibility::Ineligible(reason) => return Err(Abstain::Ineligible { reason }),
    };
    let scope = match audience {
        Audience::Team => ScopeKey::Team,
        Audience::Personal => ScopeKey::Personal { owners },
    };
    Ok(Weighed {
        audience,
        scope,
        canonical_repo: canonical,
        weight: w,
        budget: ctx.weight.budget(w),
        support,
        citations: pieces
            .iter()
            .map(|(key, p)| CitationSnapshot {
                piece_key: (*key).clone(),
                owner: p.owner.clone(),
                canonical_repo: p.repo(),
                day: p.day,
            })
            .collect(),
    })
}

struct Place {
    destination: Destination,
    role: TargetRole,
    skill: Option<SkillName>,
}

impl Place {
    fn personal(
        owner: &OwnerId,
        path: PersonalPath,
        role: TargetRole,
        skill: Option<SkillName>,
    ) -> Self {
        Self {
            destination: Destination::Personal {
                owner: owner.clone(),
                path,
            },
            role,
            skill,
        }
    }

    fn repo(checkout: &Checkout, path: RepoPath, role: TargetRole) -> Self {
        let skill = match role {
            TargetRole::ExistingSkill | TargetRole::SkillReference | TargetRole::NewSkill => {
                skill_md_of(checkout, &path)
                    .and_then(|skill_md| skill_md.parent())
                    .or_else(|| skill_folder(checkout, &path))
                    .or_else(|| path.parent())
                    .and_then(|f| SkillName::parse(f.file_name()))
            }
            _ => None,
        };
        Self {
            destination: Destination::Repo {
                repo: checkout.repo.clone(),
                path,
            },
            role,
            skill,
        }
    }
}

enum BoundRepo {
    One(CanonicalRepo),
    /// A citation has no repo.
    Unknown,
    Mixed,
}

/// The cited live pieces, deduplicated, in key order.
fn live_pieces<'a>(
    citations: &'a [PieceKey],
    ctx: &'a BatchContext,
) -> Result<Vec<(&'a PieceKey, &'a LivePiece)>, Abstain> {
    let keys: BTreeSet<&PieceKey> = citations.iter().collect();
    if keys.is_empty() {
        return Err(Abstain::NoCitations);
    }
    keys.into_iter()
        .map(|key| match ctx.citations.get(key) {
            Some(piece) => Ok((key, piece)),
            None => Err(Abstain::UnknownCitation { piece: key.clone() }),
        })
        .collect()
}

fn bound_repo(pieces: &[(&PieceKey, &LivePiece)]) -> BoundRepo {
    let repos: Option<BTreeSet<CanonicalRepo>> = pieces.iter().map(|(_, p)| p.repo()).collect();
    match repos {
        None => BoundRepo::Unknown,
        Some(repos) if repos.len() == 1 => repos
            .into_iter()
            .next()
            .map_or(BoundRepo::Unknown, BoundRepo::One),
        Some(_) => BoundRepo::Mixed,
    }
}

/// Every citation is in `target_repo`.
fn bind(target_repo: &CanonicalRepo, evidence: &BoundRepo) -> Result<(), Abstain> {
    match evidence {
        BoundRepo::Unknown => Err(Abstain::UnknownRepo),
        BoundRepo::Mixed => Err(Abstain::MixedRepos),
        BoundRepo::One(repo) if repo != target_repo => Err(Abstain::RepoMismatch),
        BoundRepo::One(_) => Ok(()),
    }
}

fn repo_checkout<'a>(
    target_repo: &CanonicalRepo,
    evidence: &BoundRepo,
    ctx: &'a BatchContext,
) -> Result<&'a Checkout, Abstain> {
    bind(target_repo, evidence)?;
    ctx.checkout
        .as_ref()
        .filter(|c| &c.repo == target_repo)
        .ok_or(Abstain::NoCheckout)
}

/// Follow symlinked aliases, of the file or of a folder above it, to the physical file, so
/// aliases share one ledger and intent.
mod handoff;
pub use handoff::{resolve_scope, submit_handoff};

pub(crate) fn physical(checkout: &Checkout, path: RepoPath) -> RepoPath {
    follow_links(&checkout.symlinks, path)
}

pub(crate) fn follow_links(symlinks: &BTreeMap<RepoPath, RepoPath>, path: RepoPath) -> RepoPath {
    let mut path = path;
    for _ in 0..MAX_ALIAS_HOPS {
        let linked = std::iter::successors(Some(path.clone()), RepoPath::parent)
            .find_map(|p| symlinks.get(&p).map(|target| (p, target)));
        let Some((link, target)) = linked else {
            break;
        };
        let rest = &path.as_str()[link.as_str().len()..];
        match RepoPath::parse(&format!("{}{rest}", target.as_str())) {
            Some(next) => path = next,
            None => break,
        }
    }
    path
}

/// The `SKILL.md` that loads the physical file `path` as a skill: the file itself, or the first
/// `SKILL.md` symlink leading to it, whatever the file's own name. Its folder names the skill, so
/// every selector of one skill agrees on its role and name.
fn skill_md_of(checkout: &Checkout, path: &RepoPath) -> Option<RepoPath> {
    match checkout.skills.contains(path) {
        true => Some(path.clone()),
        false => checkout
            .symlinks
            .keys()
            .find(|alias| {
                alias.file_name() == "SKILL.md" && physical(checkout, (*alias).clone()) == *path
            })
            .cloned(),
    }
}

/// The folder of the existing skill `path` is in, if any.
fn skill_folder(checkout: &Checkout, path: &RepoPath) -> Option<RepoPath> {
    checkout
        .skills
        .iter()
        .filter_map(RepoPath::parent)
        .find(|folder| path.as_str().starts_with(&format!("{}/", folder.as_str())))
}

fn repo_file(checkout: &Checkout, rel_path: &str) -> Result<Place, Abstain> {
    let path = RepoPath::parse(rel_path).ok_or_else(|| Abstain::InvalidPath {
        path: rel_path.to_owned(),
    })?;
    let path = physical(checkout, path);
    if !checkout.files.contains(&path) {
        return Err(Abstain::PathNotInRepo {
            path: rel_path.to_owned(),
        });
    }
    let role = role_of(checkout, &path);
    Ok(Place::repo(checkout, path, role))
}

/// The role of an existing physical file, whichever selector named it: a rule file before a
/// skill, so a `SKILL.md` linking to `AGENTS.md` is still edited as the rule file.
fn role_of(checkout: &Checkout, path: &RepoPath) -> TargetRole {
    // A skill's markdown, its references included, is edited as the skill (D42).
    let in_skill = path.file_name().ends_with(".md") && skill_folder(checkout, path).is_some();
    let skill = skill_md_of(checkout, path).is_some();
    match (checkout.rule_files.contains(path), skill, in_skill) {
        (true, _, _) => TargetRole::RepoRuleFile,
        (false, true, _) => TargetRole::ExistingSkill,
        (false, false, true) => TargetRole::SkillReference,
        (false, false, false) => TargetRole::RepoFile,
    }
}

fn repo_skill(checkout: &Checkout, skill_path: &str) -> Result<Place, Abstain> {
    let invalid = || Abstain::InvalidPath {
        path: skill_path.to_owned(),
    };
    let path = RepoPath::parse(skill_path).ok_or_else(invalid)?;
    // A skill's folder names the skill as well as its SKILL.md.
    let path = match path.file_name() {
        "SKILL.md" => path,
        _ => path.join("SKILL.md").ok_or_else(invalid)?,
    };
    let linked = physical(checkout, path.clone());
    if skill_md_of(checkout, &linked).is_some() {
        let role = role_of(checkout, &linked);
        return Ok(Place::repo(checkout, linked, role));
    }
    // A new skill is only created at a path no symlink leads through.
    let through_link = linked != path;
    let folder = path.parent();
    let root = folder.as_ref().and_then(RepoPath::parent);
    let named = folder
        .as_ref()
        .is_some_and(|f| SkillName::parse(f.file_name()).is_some());
    let taken = folder.as_ref().is_some_and(|f| {
        let under = |p: &RepoPath| {
            p == f
                || p.as_str().starts_with(&format!("{}/", f.as_str()))
                || f.as_str().starts_with(&format!("{}/", p.as_str()))
        };
        checkout.files.iter().any(under)
            || checkout.symlinks.keys().any(under)
            || checkout.opaque.iter().any(under)
    });
    match root {
        Some(root) if named && !taken && !through_link && checkout.skill_roots.contains(&root) => {
            Ok(Place::repo(checkout, path, TargetRole::NewSkill))
        }
        _ => Err(Abstain::SkillNotFound {
            path: skill_path.to_owned(),
        }),
    }
}

fn personal_inventory<'a>(
    owner: &OwnerId,
    pieces: &[(&PieceKey, &LivePiece)],
    ctx: &'a BatchContext,
) -> Result<&'a PersonalInventory, Abstain> {
    // A person's own setup only ever learns from that person's sessions.
    if pieces.iter().any(|(_, p)| &p.owner != owner) {
        return Err(Abstain::ForeignEvidence);
    }
    ctx.personal.get(owner).ok_or(Abstain::NoPersonalInventory)
}

/// A destination's frozen base, gathered from every name the host froze it under.
pub(crate) struct Frozen {
    pub(crate) text: String,
    pub(crate) hash: ContentHash,
    /// The protected passages of every name, each once.
    pub(crate) protected: Vec<String>,
}

/// The frozen base of the physical `destination`: a frozen target names it directly or by a
/// symlinked alias (`CLAUDE.md -> AGENTS.md`), so an alias never hides a base or the passages
/// it protects. Names that disagree on the text fail closed.
pub(crate) fn frozen_of(
    destination: &Destination,
    ctx: &BatchContext,
) -> Result<Option<Frozen>, Abstain> {
    let physical_of = |d: &Destination| match (d, &ctx.checkout) {
        (Destination::Repo { repo, path }, Some(checkout)) if &checkout.repo == repo => {
            Destination::Repo {
                repo: repo.clone(),
                path: physical(checkout, path.clone()),
            }
        }
        (d, _) => d.clone(),
    };
    let mut found: Option<Frozen> = None;
    for f in ctx
        .frozen
        .iter()
        .filter(|f| &physical_of(&f.destination) == destination)
    {
        match &mut found {
            None => {
                found = Some(Frozen {
                    text: f.text.clone(),
                    hash: f.hash.clone(),
                    protected: Vec::new(),
                });
            }
            Some(seen) if seen.hash == f.hash && seen.text == f.text => {}
            Some(_) => {
                return Err(Abstain::ConflictingAliasBases {
                    path: destination.target(),
                });
            }
        }
        if let Some(seen) = &mut found {
            for p in &f.protected {
                if !seen.protected.contains(p) {
                    seen.protected.push(p.clone());
                }
            }
        }
    }
    Ok(found)
}

fn frozen_base(place: &Place, frozen: Option<&Frozen>) -> Result<Base, Abstain> {
    match (place.role, &place.destination, frozen) {
        (TargetRole::NewSkill, _, _) => Ok(Base::New),
        (_, _, Some(f)) => Ok(Base::Existing {
            text: f.text.clone(),
            hash: f.hash.clone(),
        }),
        (_, Destination::Personal { .. }, None) => Ok(Base::Unread),
        (_, Destination::Repo { .. }, None) => Err(Abstain::BaseNotFrozen),
        // A `Place` is a file; handoff scopes never reach here.
        (_, Destination::RepoScope { .. } | Destination::PersonalScope { .. }, None) => {
            Err(Abstain::ScopeTarget)
        }
    }
}

/// The prompts behind a draft's citations: what its insights' entries of each cited piece come
/// from.
enum Provenance {
    Known(BTreeSet<PromptHash>),
    /// A cited piece has no known prompts in any insight: compared as pieces.
    Unknown,
    /// Every cited piece has prompts in some insight, but the draft's insights are not named yet.
    Pending,
}

fn cited_prompts(
    cited: &BTreeSet<PieceKey>,
    insights: Option<&[InsightId]>,
    ctx: &BatchContext,
) -> Provenance {
    let of =
        |piece: &PieceKey, ids: &mut dyn Iterator<Item = &InsightId>| -> BTreeSet<PromptHash> {
            ids.filter_map(|id| ctx.insight_prompts.get(id)?.get(piece))
                .flatten()
                .cloned()
                .collect()
        };
    let known = |piece: &PieceKey| !of(piece, &mut ctx.insight_prompts.keys()).is_empty();
    if cited.is_empty() || !cited.iter().all(known) {
        return Provenance::Unknown;
    }
    let Some(ids) = insights else {
        return Provenance::Pending;
    };
    // A piece known for one insight but not another is known only in part: comparing that
    // part as the whole would miss a dismissal of the rest, so the piece compares as a piece.
    let mut prompts = BTreeSet::new();
    for piece in cited {
        let mut holders = ids
            .iter()
            .filter(|id| ctx.insights.get(*id).is_some_and(|ps| ps.contains(piece)))
            .peekable();
        if holders.peek().is_none() {
            return Provenance::Unknown;
        }
        for id in holders {
            match ctx.insight_prompts.get(id).and_then(|by| by.get(piece)) {
                Some(own) if !own.is_empty() => prompts.extend(own.iter().cloned()),
                _ => return Provenance::Unknown,
            }
        }
    }
    Provenance::Known(prompts)
}

/// D25: the Jaccard index of the cited and the dismissed evidence is at least 1/2. The host's
/// `sameIntent` is the same rule.
fn same_intent<T: Ord>(cited: &BTreeSet<T>, dismissed: &BTreeSet<T>) -> bool {
    let inter = dismissed.intersection(cited).count();
    let union = cited.len() + dismissed.len() - inter;
    union > 0 && 2 * inter >= union
}

/// Whether a dismissal holds for the cited evidence; `here` when it dismissed this destination.
fn holds<T: Ord>(here: bool, cited: &BTreeSet<T>, dismissed: &BTreeSet<T>) -> bool {
    same_intent(cited, dismissed) || (here && mostly_dismissed(cited, dismissed))
}

/// `|cited ∩ dismissed| / |cited| >= 1/2`: a subset of a dismissed set, however small.
fn mostly_dismissed<T: Ord>(cited: &BTreeSet<T>, dismissed: &BTreeSet<T>) -> bool {
    let inter = dismissed.intersection(cited).count();
    inter > 0 && 2 * inter >= cited.len()
}

// ---------------------------------------------------------------------------------------------
// Phase 2

/// Route one file draft: on success the ledger holds its edits and the `Routed` is ready to
/// save. `resolved` is what the agent saw for the target, `additional` what it saw for the other
/// files of a multi-file setup; every draft file must still resolve to the same place and base.
/// All files fit on a scratch copy of the ledger, which replaces it only when every check passed.
pub fn submit(
    draft: &ProposalDraft,
    resolved: &Resolved,
    additional: &[Resolved],
    ledger: &mut SinkLedger,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Routed, Rejected> {
    if draft.change == ChangeKind::Handoff || draft.handoff.is_some() {
        return Err(Rejected::HandoffBriefMismatch);
    }
    let fresh = resolve_for(
        &draft.target,
        &draft.citations,
        Some(&draft.insight_ids),
        ledger,
        ctx,
        floor,
    )
    .map_err(|abstain| match abstain {
        Abstain::ScopeTarget => Rejected::ScopeTargetMismatch,
        abstain => Rejected::Abstained { abstain },
    })?;
    if !same_resolution(&fresh, resolved) {
        return Err(Rejected::ResolutionMismatch);
    }
    let insight_ids = check_insights(draft, &fresh.scope, ctx, floor)?;
    if !fresh.role.admits(draft.change) {
        return Err(Rejected::KindTargetMismatch {
            kind: draft.change,
            role: fresh.role,
        });
    }
    // Exact-kind dismissal was covered by resolve, which suppresses every kind the
    // destination admits.
    let others = additional_files(draft, &fresh, additional, ledger, ctx, floor)?;
    let references = check_references(draft)?;
    let novel = verify_grounding(draft, &fresh, ctx)?;
    check_added_text(&draft.edits, &draft.references, &fresh, ctx)?;
    for (other, edits) in &others {
        check_added_text(edits, &[], other, ctx)?;
    }

    if draft.change == ChangeKind::NewSkill {
        if !recurring_insight(draft, ctx) {
            return Err(Rejected::NewSkillTooFewDays);
        }
        if skill_proposed(&fresh, ledger) {
            return Err(Rejected::SkillAlreadyProposed);
        }
    }
    let mut scratch = ledger.clone();
    let (outcome, mut changed_chars) =
        fit_file(&mut scratch, &fresh, &draft.edits, ctx, |rejection| {
            Rejected::Fit { rejection }
        })?;
    let mut files = Vec::with_capacity(others.len());
    for (other, edits) in &others {
        let (fit, chars) = fit_file(&mut scratch, other, edits, ctx, |rejection| {
            Rejected::FitFile {
                file: other.destination.to_string(),
                rejection,
            }
        })?;
        changed_chars = changed_chars.saturating_add(chars);
        files.push(RoutedFile {
            destination: other.destination.clone(),
            edits: edits.to_vec(),
            admission: Some(admission(other, &fit)),
            fit,
        });
    }
    // One budget for the whole change, however many files it spans, rounded once on the sum.
    let changed = crate::fit::tokens(changed_chars as usize);
    if changed > fresh.budget_tokens.0 {
        return Err(Rejected::Fit {
            rejection: FitRejection::ChangedOverCap {
                changed,
                cap: fresh.budget_tokens.0,
            },
        });
    }
    // Growing an always-on file must say something new; trimming or compressing it need not.
    if always_on(fresh.role) && outcome.net_tokens > 0 && !novel {
        return Err(Rejected::AlreadyDocumented);
    }
    // A reference file is read on demand, not loaded: only its own budget holds it. The pull
    // request writes its text as given, so that text is what it costs.
    for (name, r) in &references {
        let changed = estimate_tokens(&r.text);
        let rejection = match (r.text.trim().is_empty(), changed > fresh.budget_tokens.0) {
            (true, _) => FitRejection::NoOpEdit { edit: 0 },
            (false, true) => FitRejection::ChangedOverCap {
                changed,
                cap: fresh.budget_tokens.0,
            },
            (false, false) => continue,
        };
        return Err(Rejected::FitReference {
            file: name.clone(),
            rejection,
        });
    }
    *ledger = scratch;

    let repo_key = fresh
        .canonical_repo
        .as_ref()
        .map_or("", CanonicalRepo::as_str);
    // Files in destination order, so which one the agent named first changes no identity; a
    // single file keeps the single-file preimage.
    let mut deltas: Vec<(String, String)> = std::iter::once((
        fresh.destination.to_string(),
        normalized_delta(&draft.edits, &draft.references),
    ))
    .chain(
        files
            .iter()
            .map(|f| (f.destination.to_string(), normalized_delta(&f.edits, &[]))),
    )
    .collect();
    deltas.sort();
    let (target_key, normalized_delta) = match deltas.as_slice() {
        [(target, delta)] => (target.clone(), delta.clone()),
        many => {
            let targets: Vec<&str> = many.iter().map(|(t, _)| t.as_str()).collect();
            let delta: String = many
                .iter()
                .map(|(t, d)| format!("@@ file {t}\n{d}"))
                .collect();
            (
                String::from_utf8_lossy(&preimage(&targets)).into_owned(),
                delta,
            )
        }
    };
    let admitted = admission(&fresh, &outcome);
    let fingerprint = Fingerprint(sha256_hex(&preimage(&[
        &ctx.org.0,
        &fresh.scope.to_string(),
        repo_key,
        &target_key,
        &variant_name(&draft.change),
        &normalized_delta,
    ])));
    Ok(Routed {
        change: draft.change,
        intent_key: IntentKey(sha256_hex(&preimage(&[
            &fresh.scope.to_string(),
            repo_key,
            &target_key,
            &variant_name(&draft.change),
            &topic(draft),
        ]))),
        destination: fresh.destination,
        audience: fresh.audience,
        canonical_repo: fresh.canonical_repo,
        skill: fresh.skill,
        weight: fresh.weight,
        budget_tokens: fresh.budget_tokens,
        support: fresh.support,
        admission: Some(admitted),
        fit: Some(outcome),
        edits: draft.edits.clone(),
        references: draft.references.clone(),
        additional_files: files,
        handoff: None,
        grounding: draft.grounding.clone(),
        citations: fresh.citations,
        insight_ids,
        rationale: draft.rationale.clone(),
        normalized_delta,
        fingerprint,
    })
}

/// Whether a receipt still holds: the target resolves to the same file, role, base and
/// protection, under this policy. A receipt older than protection never does.
fn same_resolution(fresh: &Resolved, receipt: &Resolved) -> bool {
    fresh.destination == receipt.destination
        && fresh.role == receipt.role
        && fresh.base == receipt.base
        && receipt.protection.is_some()
        && fresh.protection == receipt.protection
}

/// What applying a routed file's edits checks the file against later: the base it was fit on,
/// and the room the fit allowed, which an unread base does not have.
fn admission(fresh: &Resolved, fit: &FitOutcome) -> Admission {
    let allowed_growth_tokens = fit.allowed_growth_tokens;
    Admission {
        policy: PROTECTION_POLICY,
        budget_tokens: fresh.budget_tokens.0,
        context_cap_tokens: fresh.context_cap_tokens,
        base: match &fresh.base {
            Base::New => AdmittedBase::New {
                allowed_growth_tokens,
            },
            Base::Existing { .. } => AdmittedBase::Existing {
                blocks: fresh
                    .protection
                    .as_ref()
                    .and_then(Protection::blocks)
                    .cloned(),
                allowed_growth_tokens,
            },
            Base::Unread => AdmittedBase::Unread,
        },
    }
}

/// Whether one named insight's own cited pieces span `NEW_SKILL_DAYS` days.
fn recurring_insight(draft: &ProposalDraft, ctx: &BatchContext) -> bool {
    let cited: BTreeSet<&PieceKey> = draft.citations.iter().collect();
    draft.insight_ids.iter().any(|id| {
        let days: BTreeSet<Day> = ctx
            .insights
            .get(id)
            .into_iter()
            .flatten()
            .filter(|piece| cited.contains(piece))
            .filter_map(|piece| ctx.citations.get(piece).map(|p| p.day))
            .collect();
        days.len() >= NEW_SKILL_DAYS
    })
}

/// Whether the run already accepted a new skill at this destination, or a new skill of the same
/// name (in any case) that shares its repository's name space: a repository skill against
/// another one or a person's of that repository, in either order. The ledger is the run's: a
/// new skill's entry is the one with no base.
fn skill_proposed(fresh: &Resolved, ledger: &SinkLedger) -> bool {
    let Some(name) = &fresh.skill else {
        return false;
    };
    let named = |path: &str| {
        path.strip_suffix("/SKILL.md")
            .and_then(|folder| folder.rsplit('/').next())
            .is_some_and(|folder| folder.eq_ignore_ascii_case(&name.0))
    };
    ledger.targets.iter().any(|t| {
        // An unread personal SKILL.md has no base hash either, but is no new skill.
        let new = t
            .binding
            .as_ref()
            .map_or(t.base_hash.is_none(), |b| b.base == BaseState::New);
        let same_name = || {
            new && match (&t.destination, &fresh.destination) {
                (Destination::Repo { repo, path }, _) => {
                    fresh.canonical_repo.as_ref() == Some(repo) && named(path.as_str())
                }
                (Destination::Personal { path, .. }, Destination::Repo { repo, .. }) => {
                    t.skill_repo.as_ref() == Some(repo) && named(path.as_str())
                }
                (
                    Destination::Personal { .. },
                    Destination::Personal { .. }
                    | Destination::RepoScope { .. }
                    | Destination::PersonalScope { .. },
                )
                | (Destination::RepoScope { .. } | Destination::PersonalScope { .. }, _) => false,
            }
        };
        !t.accepted.is_empty() && (t.destination == fresh.destination || same_name())
    })
}

fn always_on(role: TargetRole) -> bool {
    matches!(role, TargetRole::RepoRuleFile | TargetRole::PersonalRule)
}

/// The other files of a multi-file setup, each resolved again: only a repository setup of an
/// existing file has them, and each is another existing, plain file of the same repository the
/// agent resolved first.
fn additional_files<'a>(
    draft: &'a ProposalDraft,
    fresh: &Resolved,
    receipts: &[Resolved],
    ledger: &SinkLedger,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Vec<(Resolved, &'a [Edit])>, Rejected> {
    if draft.additional_files.is_empty() {
        return Ok(Vec::new());
    }
    match (draft.change, fresh.role, &fresh.base) {
        (ChangeKind::Setup, TargetRole::RepoFile, Base::Existing { .. }) => {}
        _ => return Err(Rejected::AdditionalFilesNotAllowed),
    }
    let mut seen = BTreeSet::from([fresh.destination.clone()]);
    draft
        .additional_files
        .iter()
        .map(|file| {
            let other = resolve_for(
                &file.target,
                &draft.citations,
                Some(&draft.insight_ids),
                ledger,
                ctx,
                floor,
            )
            .map_err(|abstain| match abstain {
                Abstain::ScopeTarget => Rejected::AdditionalFilesNotAllowed,
                abstain => Rejected::Abstained { abstain },
            })?;
            match (&other.destination, other.role, &other.base) {
                (Destination::Repo { .. }, TargetRole::RepoFile, Base::Existing { .. }) => {}
                (Destination::Repo { .. }, TargetRole::RepoFile, _)
                | (Destination::Personal { .. }, _, _)
                | (Destination::RepoScope { .. } | Destination::PersonalScope { .. }, _, _) => {
                    return Err(Rejected::AdditionalFilesNotAllowed);
                }
                (_, role, _) => {
                    return Err(Rejected::KindTargetMismatch {
                        kind: draft.change,
                        role,
                    });
                }
            }
            if !receipts.iter().any(|r| same_resolution(&other, r)) {
                return Err(Rejected::AdditionalFileNotResolved);
            }
            if !seen.insert(other.destination.clone()) {
                return Err(Rejected::DuplicateFile {
                    path: other.destination.to_string(),
                });
            }
            Ok((other, file.edits.as_slice()))
        })
        .collect()
}

/// Fit one file's edits onto `ledger` after replaying what the batch already accepted there;
/// `rejected` names the file in a rejection of the edits themselves.
fn fit_file(
    ledger: &mut SinkLedger,
    fresh: &Resolved,
    edits: &[Edit],
    ctx: &BatchContext,
    rejected: impl Fn(FitRejection) -> Rejected,
) -> Result<(FitOutcome, u32), Rejected> {
    let frozen =
        frozen_of(&fresh.destination, ctx).map_err(|abstain| Rejected::Abstained { abstain })?;
    let protected = frozen.as_ref().map_or(&[][..], |f| f.protected.as_slice());
    let cap = fresh.role.context_cap(&ctx.weight);
    let mut target = TargetLedger::new(
        fresh.base.text().to_owned(),
        protected,
        cap,
        ctx.batch_budget_tokens,
    );
    if let (true, Some(blocks)) = (
        fresh.role.capped(),
        fresh.protection.as_ref().and_then(Protection::blocks),
    ) {
        let parsed =
            ProtectedBlocks::parse(fresh.base.text()).map_err(|error| Rejected::Abstained {
                abstain: Abstain::MalformedProtection { error },
            })?;
        if &parsed.digest(fresh.base.text()) != blocks {
            return Err(Rejected::ResolutionMismatch);
        }
        target = target
            .with_blocks(parsed)
            .map_err(|_| Rejected::ResolutionMismatch)?;
    }
    let binding = LedgerBinding {
        role: fresh.role,
        base: fresh.base.state(),
        protection: fresh
            .protection
            .clone()
            .ok_or(Rejected::ResolutionMismatch)?,
    };
    let entry = ledger
        .targets
        .iter_mut()
        .find(|t| t.destination == fresh.destination);
    if let Some(e) = &entry {
        if !e.binds(fresh) {
            return Err(Rejected::StaleBase);
        }
        for a in &e.accepted {
            target
                .fit(ctx.weight.budget(a.weight), &a.edits)
                .map_err(|_| Rejected::LedgerReplay)?;
        }
    }
    let before = target.spent().changed_chars;
    let outcome = target.fit(fresh.budget_tokens, edits).map_err(rejected)?;
    // An unread base was fit as empty: its size is not known, not nothing.
    let outcome = match fresh.base {
        Base::Unread => FitOutcome {
            base_tokens: None,
            ..outcome
        },
        Base::New | Base::Existing { .. } => outcome,
    };
    let changed_chars = target.spent().changed_chars.saturating_sub(before);
    let accepted = AcceptedFit {
        weight: fresh.weight,
        edits: edits.to_vec(),
    };
    match entry {
        Some(e) => {
            e.accepted.push(accepted);
            e.spent = target.spent();
        }
        None => ledger.targets.push(LedgerTarget {
            destination: fresh.destination.clone(),
            base_hash: fresh.base.hash().cloned(),
            accepted: vec![accepted],
            spent: target.spent(),
            skill_repo: match (fresh.role, &fresh.destination) {
                (TargetRole::NewSkill, Destination::Personal { .. }) => {
                    fresh.canonical_repo.clone()
                }
                _ => None,
            },
            binding: Some(binding),
        }),
    }
    Ok((outcome, changed_chars))
}

/// The draft acts on named insights of the scope, with their evidence only: every cited piece
/// is a named insight's, every named insight has a cited piece, and for a repository change
/// each named insight's own cited pieces come from enough people, so one person's quirk does not
/// ride along a team's finding. A rule is one topic, so one insight; a rule or a skill edit
/// changes guidance agents already follow, so it must answer to a failure, not codify a habit
/// that works. The named insights, each once, in draft order.
fn check_insights(
    draft: &ProposalDraft,
    scope: &ScopeKey,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Vec<InsightId>, Rejected> {
    if draft.insight_ids.is_empty() {
        return Err(Rejected::NoInsights);
    }
    let mut seen = BTreeSet::new();
    let ids: Vec<InsightId> = draft
        .insight_ids
        .iter()
        .filter(|id| seen.insert(*id))
        .cloned()
        .collect();
    let cited: BTreeSet<&PieceKey> = draft.citations.iter().collect();
    let mut named: BTreeSet<&PieceKey> = BTreeSet::new();
    let mut per_insight = Vec::new();
    for id in &ids {
        let pieces = ctx
            .insights
            .get(id)
            .ok_or_else(|| Rejected::UnknownInsight {
                insight: id.clone(),
            })?;
        let own: Vec<&PieceKey> = pieces.iter().filter(|p| cited.contains(p)).collect();
        if own.is_empty() {
            return Err(Rejected::InsightNotCited {
                insight: id.clone(),
            });
        }
        named.extend(pieces.iter());
        per_insight.push((id, own));
    }
    if let Some(piece) = cited.iter().find(|p| !named.contains(*p)) {
        return Err(Rejected::CitationOutsideInsights {
            piece: (*piece).clone(),
        });
    }
    let problem_cited = || {
        ids.iter().any(|id| {
            ctx.insight_problems
                .get(id)
                .is_some_and(|ps| ps.iter().any(|p| cited.contains(p)))
        })
    };
    match (draft.change, ids.len()) {
        (ChangeKind::Rule, count) if count > 1 => {
            return Err(Rejected::RuleOfSeveralInsights { count });
        }
        (ChangeKind::Rule | ChangeKind::SkillEdit, _) if !problem_cited() => {
            return Err(Rejected::NoProblemCited);
        }
        (
            ChangeKind::Rule
            | ChangeKind::SkillEdit
            | ChangeKind::NewSkill
            | ChangeKind::Setup
            | ChangeKind::Handoff,
            _,
        ) => {}
    }
    // A personal destination cites its owner alone (`personal_inventory`).
    if let ScopeKey::Personal { .. } = scope {
        return Ok(ids);
    }
    for (id, own) in per_insight {
        let owners: BTreeSet<&OwnerId> = own
            .iter()
            .filter_map(|p| ctx.citations.get(*p).map(|l| &l.owner))
            .collect();
        if saturate(owners.len()) < floor.people() {
            return Err(Rejected::InsightTooFewPeople {
                insight: id.clone(),
            });
        }
    }
    Ok(ids)
}

/// Whether a new skill's reference file may not have this name: one named like a rule file or a
/// skill would load, capped, as one on a later run, its markers minted by the model; on case-blind
/// disks too. Every writer of references checks it, proposals kept from before it included.
pub fn reserved_reference_name(file: &str) -> bool {
    crate::checkout::RULE_FILES
        .iter()
        .chain(&["SKILL.md"])
        .any(|name| name.eq_ignore_ascii_case(file.trim()))
}

/// Reference files by name: `<skill name>.md`-style, unique, only for a new skill, and all of
/// them, names and framing included, no larger than one base the host would freeze. Each file
/// also answers to the budget, but a count of files does not bound what a reviewer reads; their
/// bytes do, and they are counted before any line of them is scanned.
fn check_references(draft: &ProposalDraft) -> Result<Vec<(String, &SkillReference)>, Rejected> {
    match (draft.change, draft.references.is_empty()) {
        (_, true) => return Ok(Vec::new()),
        (ChangeKind::NewSkill, false) => {}
        (
            ChangeKind::Rule | ChangeKind::SkillEdit | ChangeKind::Setup | ChangeKind::Handoff,
            false,
        ) => return Err(Rejected::ReferencesNotAllowed),
    }
    let cap = crate::checkout::MAX_BASE_BYTES;
    let bytes = serde_json::to_vec(&draft.references).map_or(usize::MAX, |b| b.len());
    if bytes > cap {
        return Err(Rejected::ReferencesTooLarge { bytes, cap });
    }
    let mut seen = BTreeSet::new();
    draft
        .references
        .iter()
        .map(|r| {
            let valid = !reserved_reference_name(&r.file)
                && r.file
                    .strip_suffix(".md")
                    .and_then(SkillName::parse)
                    .is_some();
            match valid && seen.insert(r.file.as_str()) {
                true => Ok((format!("references/{}", r.file), r)),
                false => Err(Rejected::InvalidReference {
                    file: r.file.clone(),
                }),
            }
        })
        .collect()
}

/// D41: every grounding item must be a fact the host can see. Whether the draft adds at least one
/// fact the README, docs, skills and an always-on target itself do not already state, and says
/// it in the text it adds: `submit` requires that of whatever grows an always-on file.
fn verify_grounding(
    draft: &ProposalDraft,
    fresh: &Resolved,
    ctx: &BatchContext,
) -> Result<bool, Rejected> {
    if draft.grounding.is_empty() {
        return Err(Rejected::NoGrounding);
    }
    let base = normalize_fact(fresh.base.text());
    let always_on = always_on(fresh.role);
    let added = always_on.then(|| normalize_fact(&changed_lines(fresh.base.text(), &draft.edits)));
    let personal = matches!(fresh.destination, Destination::Personal { .. });
    // With no repository to read, a personal draft's facts come from its cited sessions.
    let in_evidence = |value: &str| {
        personal
            && fresh.citations.iter().any(|c| {
                ctx.citations
                    .get(&c.piece_key)
                    .is_some_and(|p| contains_token(&normalize_fact(&p.evidence), value))
            })
    };
    // Only a repository destination's commands run in the checkout.
    let checkout = match fresh.destination {
        Destination::Repo { .. } | Destination::RepoScope { .. } => ctx.checkout.as_ref(),
        Destination::Personal { .. } | Destination::PersonalScope { .. } => None,
    };
    let mut novel = false;
    for (index, g) in draft.grounding.iter().enumerate() {
        let value = grounding_key(g);
        let unverified = || Rejected::UnverifiedGrounding {
            index,
            value: g.value.clone(),
        };
        // A value this short occurs almost anywhere: it verifies nothing.
        if !meaningful_fact(&value) {
            return Err(unverified());
        }
        let in_base = contains_token(&base, &value);
        let documented = ctx.documented.contains(&value);
        // A path or a skill is in the inventory or it is not: a doc that names one may be stale.
        // With no repository to list, a person's own sessions show the paths they work with.
        let verified = match g.kind {
            // A session quote would otherwise verify itself into an always-on file.
            GroundingKind::Evidence => {
                return Err(Rejected::EvidenceGroundingNotAllowed { index });
            }
            GroundingKind::Path => {
                path_known(&value, &fresh.destination, ctx) || in_evidence(&value)
            }
            GroundingKind::Skill => skill_known(&value, &fresh.destination, ctx),
            GroundingKind::Command | GroundingKind::Script
                if command_resolves(g.kind, &value, checkout)? =>
            {
                true
            }
            GroundingKind::Command
            | GroundingKind::Script
            | GroundingKind::Env
            | GroundingKind::Flag
            | GroundingKind::Table
            | GroundingKind::Route => {
                documented
                    || in_base
                    || ctx
                        .checkout
                        .as_ref()
                        .is_some_and(|c| c.facts.contains(&value))
                    || in_evidence(&value)
            }
        };
        if !verified {
            return Err(unverified());
        }
        novel |= !(documented || in_base)
            && !bare_folder(g, &value, ctx)
            && added.as_deref().is_some_and(|a| contains_token(a, &value));
    }
    Ok(novel)
}

/// A Command or Script grounding the manifests settle: `Ok(true)` when it runs, an
/// `UnresolvedCommand` when its script is positively absent, `Ok(false)` for the lexical lookup.
fn command_resolves(
    kind: GroundingKind,
    value: &str,
    checkout: Option<&Checkout>,
) -> Result<bool, Rejected> {
    let Some(checkout) = checkout else {
        return Ok(false);
    };
    match commands::resolve_grounding(value, kind == GroundingKind::Script, checkout) {
        Resolution::Resolved => Ok(true),
        Resolution::Unknown => Ok(false),
        Resolution::Missing { reason } => Err(Rejected::UnresolvedCommand {
            command: value.to_owned(),
            reason,
        }),
    }
}

/// What the draft adds, beyond its grounding: every command it states must run in the checkout
/// (a repository destination), and no line it adds may repeat one the target already has or,
/// in a repository, one of another skill or rule file. Only docs agents read are held to the
/// second: a setup line of a script or a config may well repeat.
fn check_added_text(
    edits: &[Edit],
    references: &[SkillReference],
    fresh: &Resolved,
    ctx: &BatchContext,
) -> Result<(), Rejected> {
    let (repo_path, file) = match &fresh.destination {
        Destination::Repo { path, .. } => (Some(path), path.as_str()),
        Destination::Personal { path, .. } => (None, path.as_str()),
        // `resolve` gives a file target a file destination.
        Destination::RepoScope { .. } | Destination::PersonalScope { .. } => return Ok(()),
    };
    let checkout = repo_path.and(ctx.checkout.as_ref());
    // Each edit's new text, less what its anchor already held: a replacement that keeps its
    // anchor's lines adds only the rest.
    let added: Vec<(&str, &str)> = edits
        .iter()
        .map(|e| match e {
            Edit::Replace { anchor, with } => (anchor.as_str(), with.as_str()),
            Edit::Append { text } => ("", text.as_str()),
        })
        .chain(references.iter().map(|r| ("", r.text.as_str())))
        .collect();

    if let Some(checkout) = checkout {
        for (before, after) in &added {
            for command in less(commands::commands_in(after), commands::commands_in(before)) {
                if let Resolution::Missing { reason } = commands::resolve(&command, checkout) {
                    return Err(Rejected::UnresolvedCommand { command, reason });
                }
            }
        }
    }

    let doc = matches!(
        fresh.role,
        TargetRole::RepoRuleFile
            | TargetRole::ExistingSkill
            | TargetRole::SkillReference
            | TargetRole::NewSkill
            | TargetRole::PersonalRule
    );
    if !doc {
        return Ok(());
    }
    let base_text = fresh.base.text();
    let base: BTreeSet<String> = doc_lines(base_text).map(|(n, _)| n).collect();
    let whole = |text: &str| doc_lines_within(text, 0..text.len());
    let in_place = edits
        .iter()
        .map(|e| edit_lines(base_text, e))
        .chain(references.iter().map(|r| (Vec::new(), whole(&r.text))));
    for (before, after) in in_place {
        let mut kept: Vec<String> = before.into_iter().map(|(n, _)| n).collect();
        for (normal, line) in after {
            // A line the anchor already had, however re-spelled, is an edit, not an addition.
            if let Some(i) = kept.iter().position(|k| k == &normal) {
                kept.swap_remove(i);
                continue;
            }
            if base.contains(&normal) {
                return Err(Rejected::DuplicatesExisting {
                    line,
                    file: file.to_owned(),
                });
            }
            let elsewhere = checkout.and_then(|c| {
                c.doc_lines
                    .iter()
                    .find(|(path, set)| Some(*path) != repo_path && set.contains(&normal))
            });
            if let Some((path, _)) = elsewhere {
                return Err(Rejected::DuplicatesExisting {
                    line,
                    file: path.as_str().to_owned(),
                });
            }
        }
    }
    Ok(())
}

/// A prose line as duplicates compare it, and the line as written, trimmed.
type DocLine = (String, String);

/// What an edit's anchor held and what its new text says, as prose lines read where they sit:
/// in the fence state the whole document gives them, so a line put inside an existing example
/// is code, and prose after a fence the edit closes is prose. An anchor the base does not hold
/// is read on its own.
fn edit_lines(base: &str, edit: &Edit) -> (Vec<DocLine>, Vec<DocLine>) {
    match edit {
        Edit::Replace { anchor, with } => match base.find(anchor.as_str()) {
            Some(at) => {
                let end = at + anchor.len();
                let edited = format!("{}{with}{}", &base[..at], &base[end..]);
                (
                    doc_lines_within(base, at..end),
                    doc_lines_within(&edited, at..at + with.len()),
                )
            }
            None => (
                doc_lines_within(anchor, 0..anchor.len()),
                doc_lines_within(with, 0..with.len()),
            ),
        },
        // Appended as `fit` appends: on a line of its own.
        Edit::Append { text } => {
            let separator = match base.is_empty() || base.ends_with('\n') {
                true => "",
                false => "\n",
            };
            let edited = format!("{base}{separator}{text}");
            let start = base.len() + separator.len();
            (Vec::new(), doc_lines_within(&edited, start..edited.len()))
        }
    }
}

/// The prose lines of `text` on the lines `span` touches, read with the whole text's fences.
fn doc_lines_within(text: &str, span: Range<usize>) -> Vec<DocLine> {
    doc_lines_at(text)
        .filter(|(line, _, _)| line.start < span.end && span.start < line.end)
        .map(|(_, normal, raw)| (normal, raw.trim().to_owned()))
        .collect()
}

/// `items` less one of each of `removed` (a multiset difference), in order.
fn less(mut items: Vec<String>, removed: Vec<String>) -> Vec<String> {
    for r in removed {
        if let Some(i) = items.iter().position(|x| x == &r) {
            items.remove(i);
        }
    }
    items
}

/// A doc line as duplicates compare: lowercase, without its list marker, emphasis, backticks
/// or final period, whitespace collapsed. `None` only for markdown structure, which every doc
/// repeats and no doc states: a header, a bare list or quote marker, a code fence, a rule or a
/// table's delimiter row. A short line is a line: two docs that both say it say it twice.
pub(crate) fn doc_line(raw: &str) -> Option<String> {
    let line = commands::strip_list_marker(raw.trim());
    if line.starts_with('#') || bare_marker(line) || fence(line) {
        return None;
    }
    // Emphasis inside a word (`snake_case`) joins its parts, alike in both texts.
    let stripped: String = line
        .to_lowercase()
        .chars()
        .filter(|c| !matches!(c, '*' | '_' | '`'))
        .collect();
    let normal = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    let normal = normal.trim_end_matches('.').trim_end();
    let structure = !normal.chars().any(char::is_alphanumeric);
    (!structure).then(|| normal.to_owned())
}

/// The prose lines of a doc as `doc_line` reads them, each with its raw line. Code inside a
/// fence is skipped: the same `}` or `pnpm install` in two examples is no repeated advice.
pub(crate) fn doc_lines(text: &str) -> impl Iterator<Item = (String, &str)> {
    doc_lines_at(text).map(|(_, normal, raw)| (normal, raw))
}

/// `doc_lines`, each with the byte range of its raw line in `text`.
fn doc_lines_at(text: &str) -> impl Iterator<Item = (Range<usize>, String, &str)> {
    let mut open: Option<Fence> = None;
    let mut at = 0;
    text.split_inclusive('\n').filter_map(move |chunk| {
        let start = at;
        at += chunk.len();
        let raw = chunk.strip_suffix('\n').unwrap_or(chunk);
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let line = commands::strip_list_marker(raw.trim());
        match open {
            Some(fence) => {
                if fence.closed_by(line) {
                    open = None;
                }
                None
            }
            None => match Fence::opened_by(line) {
                Some(fence) => {
                    open = Some(fence);
                    None
                }
                None => doc_line(raw).map(|n| (start..start + raw.len(), n, raw)),
            },
        }
    })
}

/// A list or quote marker with nothing after it, which `strip_list_marker` keeps: it strips a
/// marker only before a space.
fn bare_marker(line: &str) -> bool {
    let digits = line.trim_start_matches(|c: char| c.is_ascii_digit());
    matches!(
        (line, digits.len() < line.len(), digits),
        ("-" | "*" | "+" | ">", _, _) | (_, true, "." | ")")
    )
}

/// A fence line: three or more backticks or tildes, then an optional info string, which a
/// backtick fence's may not hold a backtick in (CommonMark).
fn fence(line: &str) -> bool {
    Fence::opened_by(line).is_some()
}

/// An open code fence: its character and how many of it opened it.
#[derive(Clone, Copy)]
pub(crate) struct Fence {
    mark: char,
    len: usize,
}

impl Fence {
    pub(crate) fn opened_by(line: &str) -> Option<Self> {
        ['`', '~'].into_iter().find_map(|mark| {
            let rest = line.trim_start_matches(mark);
            // Both marks are one byte.
            let len = line.len() - rest.len();
            (len >= 3 && (mark == '~' || !rest.contains('`'))).then_some(Self { mark, len })
        })
    }

    /// CommonMark: the same character, at least as many of it, and nothing after.
    pub(crate) fn closed_by(self, line: &str) -> bool {
        let rest = line.trim_start_matches(self.mark);
        line.len() - rest.len() >= self.len && rest.trim().is_empty()
    }
}

/// The lines the edits leave changed in `base`: an append's text, a replacement with the rest
/// of the anchor's lines around it, so a fact counts only as the edited file reads (`pnpm test`
/// put in `pnpm lint:e2e` reads `pnpm test:e2e`).
/// Reference files go with a new skill only, never into a rule file, so they never make a fact
/// novel.
fn changed_lines(base: &str, edits: &[Edit]) -> String {
    let line_start = |at: usize| base[..at].rfind('\n').map_or(0, |i| i + 1);
    let line_end = |at: usize| base[at..].find('\n').map_or(base.len(), |i| at + i);
    edits
        .iter()
        .map(|e| match e {
            Edit::Replace { anchor, with } => match base.find(anchor.as_str()) {
                Some(at) => {
                    let end = at + anchor.len();
                    format!(
                        "{}{with}{}",
                        &base[line_start(at)..at],
                        &base[end..line_end(end)]
                    )
                }
                None => with.clone(),
            },
            Edit::Append { text } => text.clone(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// One bare name of a folder, such as `src` or `docs/`, whatever kind of fact it claims to be:
/// every repository has some, and a line that names one states no fact of this one. A path is
/// one unless it names a file; another kind, when a folder of the checkout has that name.
fn bare_folder(g: &Grounding, value: &str, ctx: &BatchContext) -> bool {
    let name = value.trim_end_matches('/');
    if name.contains('/') {
        return false;
    }
    let Some(c) = ctx.checkout.as_ref() else {
        return matches!(g.kind, GroundingKind::Path);
    };
    match g.kind {
        GroundingKind::Path => !RepoPath::parse(name)
            .is_some_and(|p| c.files.contains(&p) || c.symlinks.contains_key(&p)),
        _ => c.files.iter().any(|f| {
            f.as_str()
                .split('/')
                .rev()
                .skip(1)
                .any(|folder| folder == name)
        }),
    }
}

/// Fewer characters than this match almost any file, so such a value verifies nothing; the
/// same floor holds for the host's lookups, a base match and novelty.
const MIN_FACT_CHARS: usize = 3;

/// Whether a normalized grounding value is long and concrete enough to verify.
pub(crate) fn meaningful_fact(value: &str) -> bool {
    value.chars().filter(|c| c.is_alphanumeric()).count() >= MIN_FACT_CHARS
}

pub(crate) fn normalize_fact(raw: &str) -> String {
    raw.trim()
        .trim_matches(['`', '"', '\''])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// What a grounding item is looked up and compared by: its normalized value, a path in one
/// spelling, so `./AGENTS.md`, `AGENTS.md/` and `.//AGENTS.md` are the file they name.
pub(crate) fn grounding_key(g: &Grounding) -> String {
    let value = normalize_fact(&g.value);
    match g.kind {
        GroundingKind::Path => {
            let rooted = value.starts_with('/');
            let segments: Vec<&str> = value
                .split('/')
                .filter(|s| !s.is_empty() && *s != ".")
                .collect();
            format!("{}{}", if rooted { "/" } else { "" }, segments.join("/"))
        }
        GroundingKind::Command
        | GroundingKind::Script
        | GroundingKind::Env
        | GroundingKind::Flag
        | GroundingKind::Skill
        | GroundingKind::Table
        | GroundingKind::Route
        | GroundingKind::Evidence => value,
    }
}

/// A character that continues a command, path or name: `pnpm test` is not in `pnpm test:e2e`,
/// nor `AGENTS.md` in `NOT_AGENTS.md`.
fn continues_token(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'/' | b'-')
}

/// Whether `needle` occurs in `haystack` as a whole token: not inside a longer command, path or
/// name. A leading `./` (`./AGENTS.md`) and one trailing `.` or `/` before a boundary (the end
/// of a sentence, a folder written `docs/`) still bound it. `checkout::grep_pattern` is the same
/// rule for `git grep`.
pub(crate) fn contains_token(haystack: &str, needle: &str) -> bool {
    let bytes = haystack.as_bytes();
    let bounded_before = |at: usize| match at.checked_sub(1).map(|i| bytes[i]) {
        None => true,
        Some(b'/') if at >= 2 && bytes[at - 2] == b'.' => {
            at == 2 || !continues_token(bytes[at - 3])
        }
        Some(b) => !continues_token(b),
    };
    let bounded_after = |end: usize| match bytes.get(end) {
        None => true,
        Some(b'.' | b'/') => bytes.get(end + 1).is_none_or(|b| !continues_token(*b)),
        Some(b) => !continues_token(*b),
    };
    if needle.is_empty() {
        return false;
    }
    // Overlapping occurrences too: the first may be inside a longer token, a later one not.
    let mut from = 0;
    while let Some(at) = haystack.get(from..).and_then(|h| h.find(needle)) {
        let at = from + at;
        if bounded_before(at) && bounded_after(at + needle.len()) {
            return true;
        }
        from = at + haystack[at..].chars().next().map_or(1, char::len_utf8);
    }
    false
}

fn path_known(value: &str, destination: &Destination, ctx: &BatchContext) -> bool {
    let in_repo = ctx
        .checkout
        .as_ref()
        .zip(RepoPath::parse(value.trim_end_matches('/')))
        .is_some_and(|(c, p)| {
            let dir = format!("{}/", p.as_str());
            c.files.contains(&p)
                || c.symlinks.contains_key(&p)
                || c.files.iter().any(|f| f.as_str().starts_with(&dir))
        });
    let personal = match destination {
        Destination::Personal { owner, .. } | Destination::PersonalScope { owner } => {
            ctx.personal.get(owner).is_some_and(|i| {
                PersonalPath::parse(value).is_some_and(|p| {
                    i.rule.as_ref() == Some(&p)
                        || i.settings.contains(&p)
                        || i.skills.values().any(|s| s == &p)
                })
            })
        }
        Destination::Repo { .. } | Destination::RepoScope { .. } => false,
    };
    in_repo || personal
}

fn skill_known(value: &str, destination: &Destination, ctx: &BatchContext) -> bool {
    let in_repo = ctx.checkout.as_ref().is_some_and(|c| {
        c.skills
            .iter()
            .any(|s| s.as_str() == value || s.parent().is_some_and(|f| f.file_name() == value))
    });
    let personal = match destination {
        Destination::Personal { owner, .. } | Destination::PersonalScope { owner } => ctx
            .personal
            .get(owner)
            .is_some_and(|i| SkillName::parse(value).is_some_and(|n| i.skills.contains_key(&n))),
        Destination::Repo { .. } | Destination::RepoScope { .. } => false,
    };
    in_repo || personal
}

/// The edits with line endings and trailing spaces normalized, so a re-proposal that differs
/// only in whitespace has the same fingerprint.
fn normalized_delta(edits: &[Edit], references: &[SkillReference]) -> String {
    let norm = |s: &str| {
        s.replace("\r\n", "\n")
            .lines()
            .map(str::trim_end)
            .collect::<Vec<_>>()
            .join("\n")
    };
    let mut out = String::new();
    for edit in edits {
        match edit {
            Edit::Replace { anchor, with } => {
                out += &format!("@@ replace\n{}\n@@ with\n{}\n", norm(anchor), norm(with));
            }
            Edit::Append { text } => out += &format!("@@ append\n{}\n", norm(text)),
        }
    }
    for r in references {
        out += &format!("@@ reference {}\n{}\n", r.file, norm(&r.text));
    }
    out
}

/// The sorted, distinct normalized grounding values (never empty: grounding is verified first).
fn topic(draft: &ProposalDraft) -> String {
    let facts: BTreeSet<String> = draft.grounding.iter().map(grounding_key).collect();
    let parts: Vec<&str> = facts.iter().map(String::as_str).collect();
    String::from_utf8_lossy(&preimage(&parts)).into_owned()
}

/// Length-prefixed fields: free text (the delta, paths) may hold any separator.
fn preimage(fields: &[&str]) -> Vec<u8> {
    let mut out = Vec::new();
    for field in fields {
        out.extend_from_slice(format!("{}:", field.len()).as_bytes());
        out.extend_from_slice(field.as_bytes());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protect::AdmittedBase;

    const REPO_REMOTE: &str = "git@github.com:archestra-ai/archestra.git";
    const SKILL: &str = ".agents/skills/archestra-merge-queue/SKILL.md";
    const REFERENCE: &str = ".agents/skills/archestra-merge-queue/references/ci.md";

    fn repo() -> CanonicalRepo {
        canonical_repo(REPO_REMOTE).unwrap()
    }

    fn rp(s: &str) -> RepoPath {
        RepoPath::parse(s).unwrap()
    }

    fn pp(s: &str) -> PersonalPath {
        PersonalPath::parse(s).unwrap()
    }

    fn owner(s: &str) -> OwnerId {
        OwnerId(s.into())
    }

    fn key(s: &str) -> PieceKey {
        PieceKey(s.into())
    }

    fn piece(who: &str, day: &str, remote: &str) -> LivePiece {
        LivePiece {
            owner: owner(who),
            day: Day::try_from(day).unwrap(),
            repo: remote.into(),
            canonical_repo: None,
            friction: PieceFriction {
                tool_errors: 1,
                user_interruptions: 1,
            },
            evidence: String::new(),
        }
    }

    fn frozen(path: &str, text: &str) -> FrozenTarget {
        FrozenTarget {
            destination: Destination::Repo {
                repo: repo(),
                path: rp(path),
            },
            text: text.into(),
            hash: ContentHash::of_text(text),
            protected: vec![],
        }
    }

    fn ctx() -> BatchContext {
        let files = [
            "AGENTS.md",
            ".gitignore",
            "README.md",
            "package.json",
            SKILL,
            REFERENCE,
        ];
        BatchContext {
            org: OrgId("org-1".into()),
            run_day: Day::try_from("2026-12-16").unwrap(),
            citations: BTreeMap::from([
                (key("a1"), piece("alice", "2026-12-10", REPO_REMOTE)),
                (key("a2"), piece("alice", "2026-12-12", REPO_REMOTE)),
                (
                    key("b1"),
                    piece(
                        "bob",
                        "2026-12-14",
                        "https://github.com/Archestra-AI/archestra",
                    ),
                ),
                (
                    key("o1"),
                    piece("bob", "2026-12-14", "git@github.com:acme/other.git"),
                ),
                (key("n1"), piece("bob", "2026-12-14", "")),
            ]),
            insights: BTreeMap::from([
                (InsightId("i-1".into()), keyset(&["a1", "a2", "b1"])),
                (InsightId("i-o".into()), keyset(&["o1"])),
                (InsightId("i-n".into()), keyset(&["a1", "n1"])),
            ]),
            insight_prompts: BTreeMap::new(),
            insight_problems: BTreeMap::from([
                (InsightId("i-1".into()), keyset(&["a1", "a2", "b1"])),
                (InsightId("i-o".into()), keyset(&["o1"])),
                (InsightId("i-n".into()), keyset(&["a1", "n1"])),
            ]),
            corpus: CorpusStats {
                eligible_pieces: 20,
                uploaders: 2,
            },
            weight: WeightConfig::default(),
            batch_budget_tokens: TokenBudget(1_500),
            dismissals: vec![],
            checkout: Some(Checkout {
                repo: repo(),
                files: files.iter().map(|f| rp(f)).collect(),
                symlinks: BTreeMap::from([(rp("CLAUDE.md"), rp("AGENTS.md"))]),
                rule_files: BTreeSet::from([rp("AGENTS.md")]),
                skills: BTreeSet::from([rp(SKILL)]),
                skill_roots: BTreeSet::from([rp(".agents/skills")]),
                facts: BTreeSet::from([
                    "pnpm enqueue".to_owned(),
                    "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION".to_owned(),
                    "pnpm install".to_owned(),
                ]),
                opaque: BTreeSet::new(),
                packages: BTreeMap::new(),
                doc_lines: BTreeMap::new(),
            }),
            personal: BTreeMap::from([(
                owner("alice"),
                PersonalInventory {
                    rule: Some(pp("~/.claude/CLAUDE.md")),
                    settings: BTreeSet::from([pp("~/.claude/settings.json")]),
                    skills: BTreeMap::new(),
                    skill_root: Some(pp("~/.claude/skills")),
                    repo_skills: BTreeSet::new(),
                },
            )]),
            documented: BTreeSet::from(["pnpm install".to_owned()]),
            frozen: vec![
                frozen("AGENTS.md", "# Agents\n\nRun `pnpm install` first.\n"),
                frozen(".gitignore", "node_modules/\ndist/\n"),
                frozen(SKILL, "# Merge queue\n\n1. Open the PR.\n2. Wait for CI.\n"),
                frozen(REFERENCE, "# CI\n\nRerun a flaky job once.\n"),
            ],
        }
    }

    fn keys(ks: &[&str]) -> Vec<PieceKey> {
        ks.iter().map(|k| key(k)).collect()
    }

    fn keyset(ks: &[&str]) -> BTreeSet<PieceKey> {
        ks.iter().map(|k| key(k)).collect()
    }

    fn ground(kind: GroundingKind, value: &str) -> Vec<Grounding> {
        vec![Grounding {
            kind,
            value: value.into(),
        }]
    }

    fn draft(change: ChangeKind, target: TargetRef, edits: Vec<Edit>) -> ProposalDraft {
        ProposalDraft {
            change,
            target,
            edits,
            references: vec![],
            additional_files: vec![],
            handoff: None,
            citations: keys(&["a1", "a2", "b1"]),
            grounding: ground(GroundingKind::Command, "pnpm enqueue"),
            insight_ids: vec![InsightId("i-1".into())],
            rationale: "seen three times".into(),
        }
    }

    fn append(text: &str) -> Vec<Edit> {
        vec![Edit::Append { text: text.into() }]
    }

    /// The hosted floor of the default `team_people`.
    fn hosted() -> TeamFloor {
        TeamFloor::hosted(2)
    }

    fn route(
        d: &ProposalDraft,
        ledger: &mut SinkLedger,
        ctx: &BatchContext,
    ) -> Result<Routed, Rejected> {
        route_at(d, ledger, ctx, hosted())
    }

    fn route_at(
        d: &ProposalDraft,
        ledger: &mut SinkLedger,
        ctx: &BatchContext,
        floor: TeamFloor,
    ) -> Result<Routed, Rejected> {
        let resolved = resolve(&d.target, &d.citations, ledger, ctx, floor)
            .map_err(|abstain| Rejected::Abstained { abstain })?;
        let additional = d
            .additional_files
            .iter()
            .map(|f| resolve(&f.target, &d.citations, ledger, ctx, floor))
            .collect::<Result<Vec<_>, _>>()
            .map_err(|abstain| Rejected::Abstained { abstain })?;
        submit(d, &resolved, &additional, ledger, ctx, floor)
    }

    fn abstained(r: Result<Routed, Rejected>) -> Abstain {
        match r {
            Err(Rejected::Abstained { abstain }) => abstain,
            other => panic!("expected an abstain, got {other:?}"),
        }
    }

    fn repo_file(path: &str) -> TargetRef {
        TargetRef::RepoFile {
            repo: repo(),
            rel_path: path.into(),
        }
    }

    /// Staging: a merge-queue skill edit whose stored repo was null and whose path was the
    /// author's checkout. Bound by its citations and named repo-relative, it routes to the team.
    #[test]
    fn merge_queue_skill_edit_routes_to_the_repo_skill() {
        let ctx = ctx();
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Skill, "archestra-merge-queue"),
            ..draft(
                ChangeKind::SkillEdit,
                TargetRef::RepoSkill {
                    repo: repo(),
                    skill_path: SKILL.into(),
                },
                vec![Edit::Replace {
                    anchor: "2. Wait for CI.\n".into(),
                    with: "2. Wait for CI.\n3. Run `pnpm enqueue`.\n".into(),
                }],
            )
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(
            routed.destination,
            Destination::Repo {
                repo: repo(),
                path: rp(SKILL)
            }
        );
        assert_eq!(routed.audience, Audience::Team);
        assert_eq!(routed.canonical_repo, Some(repo()));
        assert_eq!(routed.citations.len(), 3);
        assert_eq!(
            routed.support,
            Support {
                supporting: 3,
                eligible: 20
            }
        );

        // The same skill named by its folder resolves to the same file.
        let by_folder = TargetRef::RepoSkill {
            repo: repo(),
            skill_path: ".agents/skills/archestra-merge-queue".into(),
        };
        let r = resolve(
            &by_folder,
            &d.citations,
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(r.destination, routed.destination);

        // The old stored path abstains instead of leaking the host checkout.
        let host = TargetRef::RepoSkill {
            repo: repo(),
            skill_path: format!("~/code/archestra/{SKILL}"),
        };
        assert!(matches!(
            resolve(&host, &d.citations, &SinkLedger::default(), &ctx, hosted()),
            Err(Abstain::InvalidPath { .. })
        ));
    }

    /// Staging: the worktree-anchor `.gitignore` setup whose stored target was "".
    #[test]
    fn root_gitignore_setup_routes_when_the_file_exists() {
        let ctx = ctx();
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append(".worktrees/\n"),
            )
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(
            routed.destination,
            Destination::Repo {
                repo: repo(),
                path: rp(".gitignore")
            }
        );
        assert_eq!(routed.fit.unwrap().changed_tokens, 3);

        let empty = ProposalDraft {
            target: repo_file(""),
            ..d.clone()
        };
        assert!(matches!(
            abstained(route(&empty, &mut SinkLedger::default(), &ctx)),
            Abstain::InvalidPath { .. }
        ));
        let missing = ProposalDraft {
            target: repo_file("sub/.gitignore"),
            ..d
        };
        assert!(matches!(
            abstained(route(&missing, &mut SinkLedger::default(), &ctx)),
            Abstain::PathNotInRepo { .. }
        ));
    }

    #[test]
    fn a_platitude_rule_without_grounding_is_rejected() {
        let d = ProposalDraft {
            grounding: vec![],
            ..draft(
                ChangeKind::Rule,
                repo_file("AGENTS.md"),
                append("Read the code before answering.\n"),
            )
        };
        assert_eq!(
            route(&d, &mut SinkLedger::default(), &ctx()),
            Err(Rejected::NoGrounding)
        );
    }

    #[test]
    fn invented_grounding_is_rejected() {
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Command, "make deploy-everything"),
            ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"))
        };
        assert!(matches!(
            route(&d, &mut SinkLedger::default(), &ctx()),
            Err(Rejected::UnverifiedGrounding { index: 0, .. })
        ));
    }

    #[test]
    fn a_rule_must_add_an_undocumented_fact() {
        let ctx = ctx();
        let documented = ProposalDraft {
            grounding: ground(GroundingKind::Command, "`pnpm install`"),
            ..draft(
                ChangeKind::Rule,
                repo_file("AGENTS.md"),
                append("Run `pnpm install` before tests.\n"),
            )
        };
        assert_eq!(
            route(&documented, &mut SinkLedger::default(), &ctx),
            Err(Rejected::AlreadyDocumented)
        );
        // An undocumented fact the added text does not state credits nothing.
        let unrelated = ProposalDraft {
            grounding: vec![
                ground(GroundingKind::Command, "pnpm install").remove(0),
                ground(GroundingKind::Env, "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION").remove(0),
            ],
            ..documented.clone()
        };
        assert_eq!(
            route(&unrelated, &mut SinkLedger::default(), &ctx),
            Err(Rejected::AlreadyDocumented)
        );
        // A path the docs already name is documented too.
        let documented_path = BatchContext {
            documented: BTreeSet::from(["README.md".to_owned()]),
            ..ctx.clone()
        };
        let readme = ProposalDraft {
            grounding: ground(GroundingKind::Path, "README.md"),
            edits: append("Read README.md first.\n"),
            ..documented.clone()
        };
        assert_eq!(
            route(&readme, &mut SinkLedger::default(), &documented_path),
            Err(Rejected::AlreadyDocumented)
        );
        // Via the CLAUDE.md alias, stating an undocumented env var: routes to AGENTS.md.
        let fresh = ProposalDraft {
            target: repo_file("CLAUDE.md"),
            grounding: ground(GroundingKind::Env, "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION"),
            edits: append("Set `ARCHESTRA_NOCTURNE_CURATOR_ISOLATION` before tests.\n"),
            ..documented
        };
        let routed = route(&fresh, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(
            routed.destination,
            Destination::Repo {
                repo: repo(),
                path: rp("AGENTS.md")
            }
        );
    }

    #[test]
    fn rules_on_other_facts_of_one_rule_file_are_other_intents() {
        let ctx = ctx();
        let rule = |facts: &[&str], text: &str| ProposalDraft {
            grounding: facts
                .iter()
                .map(|f| Grounding {
                    kind: GroundingKind::Command,
                    value: (*f).into(),
                })
                .collect(),
            ..draft(ChangeKind::Rule, repo_file("AGENTS.md"), append(text))
        };
        let key = |d: &ProposalDraft| {
            route(d, &mut SinkLedger::default(), &ctx)
                .unwrap()
                .intent_key
        };
        let queue = key(&rule(&["pnpm enqueue"], "Use `pnpm enqueue`.\n"));
        let isolation = key(&rule(
            &["ARCHESTRA_NOCTURNE_CURATOR_ISOLATION"],
            "Set ARCHESTRA_NOCTURNE_CURATOR_ISOLATION.\n",
        ));
        assert_ne!(queue, isolation);
        // The same facts, in another order, quoting and edit, are the same intent.
        let both = key(&rule(
            &["pnpm enqueue", "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION"],
            "Use `pnpm enqueue` with ARCHESTRA_NOCTURNE_CURATOR_ISOLATION.\n",
        ));
        let both_again = key(&rule(
            &["`ARCHESTRA_NOCTURNE_CURATOR_ISOLATION`", " pnpm enqueue "],
            "Set ARCHESTRA_NOCTURNE_CURATOR_ISOLATION, then pnpm enqueue.\n",
        ));
        assert_eq!(both, both_again);
        assert_ne!(both, queue);
    }

    #[test]
    fn aliases_share_one_cumulative_budget() {
        let ctx = BatchContext {
            batch_budget_tokens: TokenBudget(7),
            ..ctx()
        };
        let mut ledger = SinkLedger::default();
        let rule = |target: &str, text: &str| ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm enqueue"),
            ..draft(ChangeKind::Rule, repo_file(target), append(text))
        };
        route(
            &rule("AGENTS.md", "pnpm enqueue\nb\nc\n"),
            &mut ledger,
            &ctx,
        )
        .unwrap();
        let r = resolve(
            &repo_file("CLAUDE.md"),
            &keys(&["a1", "a2", "b1"]),
            &ledger,
            &ctx,
            hosted(),
        )
        .unwrap();
        // 17 scalars spent 5 of 7 tokens.
        assert_eq!(r.remaining_budget_tokens, 2);
        assert!(matches!(
            route(&rule("CLAUDE.md", "pnpm enqueue\ne\n"), &mut ledger, &ctx),
            Err(Rejected::Fit {
                rejection: FitRejection::BatchChangedOverCap { .. }
            })
        ));

        // The ledger survives JSON, and a changed base is caught.
        let json = serde_json::to_string(&ledger).unwrap();
        let mut back: SinkLedger = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ledger);
        let mut changed = ctx.clone();
        changed.frozen[0].hash = ContentHash("other".into());
        assert_eq!(
            route(&rule("AGENTS.md", "pnpm enqueue\n"), &mut back, &changed),
            Err(Rejected::Abstained {
                abstain: Abstain::LedgerOutdated {
                    path: "AGENTS.md".into()
                }
            })
        );
    }

    fn guarded_agents() -> String {
        format!(
            "# Agents\n\n{}\nNever push to main.\n{}\nRun `pnpm install` first.\n",
            crate::protect::START_MARKER,
            crate::protect::END_MARKER
        )
    }

    fn rule(target: &str, edits: Vec<Edit>) -> ProposalDraft {
        draft(ChangeKind::Rule, repo_file(target), edits)
    }

    fn replace(anchor: &str, with: &str) -> Vec<Edit> {
        vec![Edit::Replace {
            anchor: anchor.into(),
            with: with.into(),
        }]
    }

    #[test]
    fn a_capped_files_blocks_are_shown_and_kept() {
        let mut ctx = ctx();
        ctx.frozen[0] = frozen("AGENTS.md", &guarded_agents());
        let r = resolve(
            &repo_file("AGENTS.md"),
            &keys(&["a1", "a2", "b1"]),
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        let at = |n| std::num::NonZeroU32::new(n).unwrap();
        match r.protection {
            Some(Protection::Known {
                ranges,
                lines,
                blocks,
                ..
            }) => {
                assert_eq!(
                    ranges,
                    [LineRange {
                        start: at(3),
                        end: at(5)
                    }]
                );
                assert_eq!(lines, 3);
                assert!(blocks.is_some());
            }
            other => panic!("{other:?}"),
        }
        let mut ledger = SinkLedger::default();
        assert_eq!(
            route(
                &rule(
                    "AGENTS.md",
                    replace("Never push to main.", "Never push to main or pnpm enqueue.")
                ),
                &mut ledger,
                &ctx
            ),
            Err(Rejected::Fit {
                rejection: FitRejection::TouchesProtectedBlock { edit: 0 }
            })
        );
        let mint = format!(
            "{}\nRun `pnpm enqueue` to merge.\n{}\n",
            crate::protect::START_MARKER,
            crate::protect::END_MARKER
        );
        // Minting needs no blocks already there: the default AGENTS.md has none.
        assert_eq!(
            route(
                &rule("AGENTS.md", append(&mint)),
                &mut SinkLedger::default(),
                &super::tests::ctx()
            ),
            Err(Rejected::Fit {
                rejection: FitRejection::ProtectedBlocksChanged
            })
        );
        // Through the alias too, in either order: one file, one set of blocks, one ledger.
        assert_eq!(
            route(
                &rule("CLAUDE.md", replace("Never push", "Always push")),
                &mut ledger,
                &ctx
            ),
            Err(Rejected::Fit {
                rejection: FitRejection::TouchesProtectedBlock { edit: 0 }
            })
        );
        let routed = route(
            &rule("CLAUDE.md", append("Run `pnpm enqueue` to merge.\n")),
            &mut ledger,
            &ctx,
        )
        .unwrap();
        let admission = routed.admission.unwrap();
        assert_eq!(
            admission.context_cap_tokens,
            Some(ctx.weight.context_cap_tokens)
        );
        match admission.base {
            AdmittedBase::Existing {
                blocks: Some(_), ..
            } => {}
            other => panic!("{other:?}"),
        }
        assert_eq!(
            route(
                &rule(
                    "AGENTS.md",
                    replace(
                        "Run `pnpm install` first.",
                        "Run `pnpm install` first, then `pnpm enqueue`."
                    )
                ),
                &mut ledger,
                &ctx
            )
            .map(|r| r.destination),
            Ok(Destination::Repo {
                repo: repo(),
                path: rp("AGENTS.md")
            })
        );
    }

    #[test]
    fn malformed_markers_fail_closed_on_capped_files_only() {
        let mut ctx = ctx();
        let broken = format!(
            "# Agents\n\n{}\nNever push to main.\n",
            crate::protect::START_MARKER
        );
        ctx.frozen[0] = frozen("AGENTS.md", &broken);
        ctx.frozen[1] = frozen(".gitignore", &format!("{broken}node_modules/\n"));
        ctx.frozen[3] = frozen(REFERENCE, &broken);
        let cited = keys(&["a1", "a2", "b1"]);
        let malformed = Abstain::MalformedProtection {
            error: crate::protect::MarkerError::UnclosedStart { line: 3 },
        };
        assert_eq!(
            resolve(
                &repo_file("AGENTS.md"),
                &cited,
                &SinkLedger::default(),
                &ctx,
                hosted()
            ),
            Err(malformed.clone())
        );
        assert_eq!(
            route(
                &rule("AGENTS.md", append("Run `pnpm enqueue`.\n")),
                &mut SinkLedger::default(),
                &ctx
            ),
            Err(Rejected::Abstained { abstain: malformed })
        );
        // A plain file and a skill's reference file are not loaded into context: no markers.
        for path in [".gitignore", REFERENCE] {
            let r = resolve(
                &repo_file(path),
                &cited,
                &SinkLedger::default(),
                &ctx,
                hosted(),
            )
            .unwrap();
            assert!(
                matches!(
                    r.protection,
                    Some(Protection::Known {
                        blocks: None,
                        lines: 0,
                        ..
                    })
                ),
                "{path}"
            );
        }
    }

    #[test]
    fn an_alias_names_the_same_base_or_fails_closed() {
        let cited = keys(&["a1", "a2", "b1"]);
        // A base frozen only under the alias is the physical file's, with its passages.
        let mut ctx = ctx();
        ctx.frozen[0] = FrozenTarget {
            protected: vec!["Run `pnpm install` first.\n".into()],
            ..frozen("CLAUDE.md", "# Agents\n\nRun `pnpm install` first.\n")
        };
        let r = resolve(
            &repo_file("AGENTS.md"),
            &cited,
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert!(matches!(r.base, Base::Existing { .. }));
        assert!(matches!(
            r.protection,
            Some(Protection::Known { lines: 1, .. })
        ));
        // The same text under both names is one base; another text is a conflict.
        ctx.frozen.push(frozen(
            "AGENTS.md",
            "# Agents\n\nRun `pnpm install` first.\n",
        ));
        assert!(
            resolve(
                &repo_file("AGENTS.md"),
                &cited,
                &SinkLedger::default(),
                &ctx,
                hosted()
            )
            .is_ok()
        );
        ctx.frozen.push(frozen("AGENTS.md", "# Agents\n"));
        assert_eq!(
            resolve(
                &repo_file("CLAUDE.md"),
                &cited,
                &SinkLedger::default(),
                &ctx,
                hosted()
            ),
            Err(Abstain::ConflictingAliasBases {
                path: "AGENTS.md".into()
            })
        );
    }

    #[test]
    fn an_unread_base_reports_nothing_that_rests_on_its_text() {
        let mut ctx = ctx();
        if let Some(p) = ctx.citations.get_mut(&key("a1")) {
            p.evidence = "ran make deploy-login again".into();
        }
        let cited = keys(&["a1", "a2"]);
        let rule = TargetRef::PersonalRule {
            owner: owner("alice"),
        };
        let r = resolve(&rule, &cited, &SinkLedger::default(), &ctx, hosted()).unwrap();
        assert_eq!((r.base_tokens, r.remaining_growth_tokens), (None, None));
        assert!(matches!(r.protection, Some(Protection::Unknown { .. })));
        // A settings file has no ceiling: its growth does not rest on its size.
        let settings = TargetRef::PersonalSettings {
            owner: owner("alice"),
            path: "~/.claude/settings.json".into(),
        };
        let s = resolve(&settings, &cited, &SinkLedger::default(), &ctx, hosted()).unwrap();
        assert_eq!(s.base_tokens, None);
        assert_eq!(s.remaining_growth_tokens, Some(s.remaining_budget_tokens));
        // The routed rule leaves its growth to the file as it is when applied.
        let d = ProposalDraft {
            citations: cited.clone(),
            grounding: ground(GroundingKind::Command, "make deploy-login"),
            ..draft(
                ChangeKind::Rule,
                rule,
                append("Run `make deploy-login` before a release.\n"),
            )
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(routed.fit.map(|f| f.base_tokens), Some(None));
        assert_eq!(routed.admission.map(|a| a.base), Some(AdmittedBase::Unread));
    }

    #[test]
    fn a_receipt_holds_only_for_the_same_protection() {
        let mut ctx = ctx();
        ctx.frozen[0] = frozen("AGENTS.md", &guarded_agents());
        let d = rule("AGENTS.md", append("Run `pnpm enqueue` to merge.\n"));
        let cited = keys(&["a1", "a2", "b1"]);
        let receipt = resolve(&d.target, &cited, &SinkLedger::default(), &ctx, hosted()).unwrap();
        let submit_with = |receipt: &Resolved, ctx: &BatchContext| {
            submit(&d, receipt, &[], &mut SinkLedger::default(), ctx, hosted())
        };
        assert!(submit_with(&receipt, &ctx).is_ok());
        // A receipt from before protection, read back from JSON, is resolved again.
        let mut old = serde_json::to_value(&receipt).unwrap();
        old.as_object_mut().unwrap().remove("protection");
        let old: Resolved = serde_json::from_value(old).unwrap();
        assert_eq!(submit_with(&old, &ctx), Err(Rejected::ResolutionMismatch));
        // So is one whose file's protection changed since: the host now protects a passage.
        let mut passages = ctx.clone();
        passages.frozen[0].protected = vec!["Run `pnpm install` first.\n".into()];
        assert_eq!(
            submit_with(&receipt, &passages),
            Err(Rejected::ResolutionMismatch)
        );
        // A ledger an older version wrote takes no more edits on its targets.
        let mut ledger = SinkLedger::default();
        route(&d, &mut ledger, &ctx).unwrap();
        let mut old = serde_json::to_value(&ledger).unwrap();
        old["targets"][0].as_object_mut().unwrap().remove("binding");
        let mut old: SinkLedger = serde_json::from_value(old).unwrap();
        assert_eq!(
            route(
                &rule("AGENTS.md", append("Then `pnpm enqueue` again.\n")),
                &mut old,
                &ctx
            ),
            Err(Rejected::Abstained {
                abstain: Abstain::LedgerOutdated {
                    path: "AGENTS.md".into()
                }
            })
        );
    }

    #[test]
    fn a_file_a_skill_md_links_to_is_the_skill() {
        let mut ctx = ctx();
        let checkout = ctx.checkout.as_mut().unwrap();
        checkout.files.insert(rp("docs/deploy.md"));
        checkout
            .symlinks
            .insert(rp(".agents/skills/deploy/SKILL.md"), rp("docs/deploy.md"));
        ctx.frozen.push(frozen("docs/deploy.md", &guarded_agents()));
        let cited = keys(&["a1", "a2", "b1"]);
        for name in ["docs/deploy.md", ".agents/skills/deploy/SKILL.md"] {
            let r = resolve(
                &repo_file(name),
                &cited,
                &SinkLedger::default(),
                &ctx,
                hosted(),
            )
            .unwrap();
            assert_eq!(r.role, TargetRole::ExistingSkill, "{name}");
            assert!(
                matches!(
                    r.protection,
                    Some(Protection::Known {
                        blocks: Some(_),
                        ..
                    })
                ),
                "{name}"
            );
        }
    }

    #[test]
    fn every_selector_of_a_skill_agrees_on_its_role_and_name() {
        let mut ctx = ctx();
        let checkout = ctx.checkout.as_mut().unwrap();
        checkout.files.insert(rp("docs/deploy.md"));
        checkout.files.insert(rp("SKILL.md"));
        checkout.skills.insert(rp("SKILL.md"));
        checkout
            .symlinks
            .insert(rp(".agents/skills/deploy/SKILL.md"), rp("docs/deploy.md"));
        let checkout = ctx.checkout.as_ref().unwrap();
        let deploy = SkillName::parse("deploy");
        for place in [
            super::repo_file(checkout, "docs/deploy.md").unwrap(),
            super::repo_file(checkout, ".agents/skills/deploy/SKILL.md").unwrap(),
            super::repo_skill(checkout, ".agents/skills/deploy").unwrap(),
            super::repo_skill(checkout, ".agents/skills/deploy/SKILL.md").unwrap(),
        ] {
            assert_eq!(
                (place.role, &place.skill),
                (TargetRole::ExistingSkill, &deploy)
            );
        }
        for place in [
            super::repo_file(checkout, "SKILL.md").unwrap(),
            super::repo_skill(checkout, "SKILL.md").unwrap(),
        ] {
            assert_eq!((place.role, place.skill), (TargetRole::ExistingSkill, None));
        }
        // A skill that is a rule file underneath is edited as the rule file, by either selector.
        let checkout = ctx.checkout.as_mut().unwrap();
        checkout
            .symlinks
            .insert(rp(".agents/skills/rules/SKILL.md"), rp("AGENTS.md"));
        let checkout = ctx.checkout.as_ref().unwrap();
        assert!(checkout.rule_files.contains(&rp("AGENTS.md")));
        for place in [
            super::repo_file(checkout, "AGENTS.md").unwrap(),
            super::repo_skill(checkout, ".agents/skills/rules").unwrap(),
        ] {
            assert_eq!(place.role, TargetRole::RepoRuleFile);
        }
        // As a checkout indexes it: the skill's link is relative to its folder, and every
        // selector of it lands on the rule file, as the rule file.
        let tracked = |path: &str, link: Option<&str>| crate::checkout::TrackedFile {
            path: path.into(),
            link: link.map(Into::into),
            text: None,
        };
        let checkout = crate::checkout::index(
            checkout.repo.clone(),
            &[
                tracked("AGENTS.md", None),
                tracked(".agents/skills/deploy/SKILL.md", Some("../../../AGENTS.md")),
            ],
        )
        .checkout;
        let places = [
            super::repo_file(&checkout, "AGENTS.md").unwrap(),
            super::repo_file(&checkout, ".agents/skills/deploy/SKILL.md").unwrap(),
            super::repo_skill(&checkout, ".agents/skills/deploy").unwrap(),
            super::repo_skill(&checkout, ".agents/skills/deploy/SKILL.md").unwrap(),
        ];
        for place in &places {
            assert_eq!(
                (&place.destination, place.role, &place.skill),
                (&places[0].destination, TargetRole::RepoRuleFile, &None),
            );
        }
    }

    #[test]
    fn repo_binding_comes_from_every_citation() {
        let ctx = ctx();
        let target = repo_file(".gitignore");
        let at = |ks: &[&str]| resolve(&target, &keys(ks), &SinkLedger::default(), &ctx, hosted());
        assert_eq!(at(&["a1", "o1"]).unwrap_err(), Abstain::MixedRepos);
        assert_eq!(at(&["a1", "n1"]).unwrap_err(), Abstain::UnknownRepo);
        assert_eq!(at(&["o1"]).unwrap_err(), Abstain::RepoMismatch);
        assert_eq!(at(&[]).unwrap_err(), Abstain::NoCitations);
        assert!(matches!(
            at(&["a1", "zz"]).unwrap_err(),
            Abstain::UnknownCitation { .. }
        ));
        let no_checkout = BatchContext {
            checkout: None,
            ..ctx.clone()
        };
        assert_eq!(
            resolve(
                &target,
                &keys(&["a1"]),
                &SinkLedger::default(),
                &no_checkout,
                hosted(),
            )
            .unwrap_err(),
            Abstain::NoCheckout
        );
    }

    /// D50: one person's evidence never changes a repository, even one only they work in; it
    /// may change their own setup.
    #[test]
    fn single_person_evidence_routes_only_to_their_own_setup() {
        let solo = BatchContext {
            corpus: CorpusStats {
                eligible_pieces: 20,
                uploaders: 1,
            },
            insights: BTreeMap::from([(InsightId("i-a".into()), keyset(&["a1", "a2"]))]),
            ..ctx()
        };
        let alices = |target: TargetRef, grounding: Vec<Grounding>| ProposalDraft {
            citations: keys(&["a1", "a2"]),
            insight_ids: vec![InsightId("i-a".into())],
            grounding,
            ..draft(ChangeKind::Setup, target, append("x\n"))
        };
        let to_repo = alices(
            repo_file(".gitignore"),
            ground(GroundingKind::Command, "pnpm enqueue"),
        );
        for ctx in [&solo, &ctx()] {
            assert_eq!(
                abstained(route(&to_repo, &mut SinkLedger::default(), ctx)),
                Abstain::TooFewPeople {
                    people: 1,
                    needed: 2
                }
            );
        }
        let to_settings = alices(
            TargetRef::PersonalSettings {
                owner: owner("alice"),
                path: "~/.claude/settings.json".into(),
            },
            ground(GroundingKind::Path, "~/.claude/settings.json"),
        );
        // A local replay may lower the floor.
        let one = TeamFloor::local(std::num::NonZeroU32::MIN);
        let routed = route_at(&to_repo, &mut SinkLedger::default(), &solo, one).unwrap();
        assert_eq!(routed.audience, Audience::Team);

        let routed = route(&to_settings, &mut SinkLedger::default(), &solo).unwrap();
        assert_eq!(routed.audience, Audience::Personal);
        assert_eq!(
            routed.destination,
            Destination::Personal {
                owner: owner("alice"),
                path: pp("~/.claude/settings.json")
            }
        );
    }

    /// D50: the same edit is a team change once two people's evidence backs it, and stays out of
    /// the repository with three people to a team.
    #[test]
    fn two_people_reach_the_repo_at_the_team_threshold() {
        let d = ProposalDraft {
            citations: keys(&["a1", "b1"]),
            ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"))
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx()).unwrap();
        assert_eq!(routed.audience, Audience::Team);
        assert_eq!(
            routed.destination,
            Destination::Repo {
                repo: repo(),
                path: rp(".gitignore")
            }
        );
        assert_eq!(
            abstained(route_at(
                &d,
                &mut SinkLedger::default(),
                &ctx(),
                TeamFloor::hosted(3)
            )),
            Abstain::TooFewPeople {
                people: 2,
                needed: 3
            }
        );
    }

    #[test]
    fn personal_destinations_are_owner_bound() {
        let ctx = ctx();
        let settings = TargetRef::PersonalSettings {
            owner: owner("alice"),
            path: "~/.claude/settings.json".into(),
        };
        let d = ProposalDraft {
            citations: keys(&["a1", "a2"]),
            grounding: ground(GroundingKind::Path, "~/.claude/settings.json"),
            ..draft(ChangeKind::Setup, settings.clone(), append("{\"x\": 1}\n"))
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(routed.audience, Audience::Personal);

        let foreign = ProposalDraft {
            citations: keys(&["a1", "b1"]),
            ..d.clone()
        };
        assert_eq!(
            abstained(route(&foreign, &mut SinkLedger::default(), &ctx)),
            Abstain::ForeignEvidence
        );
        let elsewhere = ProposalDraft {
            target: TargetRef::PersonalSettings {
                owner: owner("alice"),
                path: "~/code/archestra/CLAUDE.md".into(),
            },
            ..d.clone()
        };
        assert!(matches!(
            abstained(route(&elsewhere, &mut SinkLedger::default(), &ctx)),
            Abstain::PersonalPathNotAllowed { .. }
        ));
        let rule_to_settings = ProposalDraft {
            change: ChangeKind::Rule,
            ..d
        };
        assert!(matches!(
            route(&rule_to_settings, &mut SinkLedger::default(), &ctx),
            Err(Rejected::KindTargetMismatch { .. })
        ));
    }

    #[test]
    fn new_skills_need_weight_a_compact_entry_and_valid_references() {
        let ctx = ctx();
        let target = TargetRef::RepoSkill {
            repo: repo(),
            skill_path: ".agents/skills/preview-stack/SKILL.md".into(),
        };
        let new = ProposalDraft {
            references: vec![SkillReference {
                file: "teardown.md".into(),
                text: "Stop the stack with `pnpm enqueue`.\n".into(),
            }],
            ..draft(
                ChangeKind::NewSkill,
                target.clone(),
                append("# Preview\nSee references.\n"),
            )
        };
        let mut ledger = SinkLedger::default();
        let routed = route(&new, &mut ledger, &ctx).unwrap();
        assert_eq!(
            routed.fit.unwrap().context_cap_tokens,
            Some(ctx.weight.context_cap_tokens)
        );
        assert_eq!(
            route(&new, &mut ledger, &ctx),
            Err(Rejected::SkillAlreadyProposed)
        );

        for file in ["../escape.md", "AGENTS.md", "claude.md", "SKILL.md"] {
            let bad_ref = ProposalDraft {
                references: vec![SkillReference {
                    file: file.into(),
                    text: "x\n".into(),
                }],
                ..new.clone()
            };
            assert!(
                matches!(
                    route(&bad_ref, &mut SinkLedger::default(), &ctx),
                    Err(Rejected::InvalidReference { .. })
                ),
                "{file}"
            );
        }
        let long_ref = ProposalDraft {
            references: vec![SkillReference {
                file: "long.md".into(),
                text: "line\n".repeat(2_000),
            }],
            ..new.clone()
        };
        assert!(matches!(
            route(&long_ref, &mut SinkLedger::default(), &ctx),
            Err(Rejected::FitReference { .. })
        ));
        // A reference costs its text as written, with no newline it does not have.
        let full_ref = |chars: usize| ProposalDraft {
            references: vec![SkillReference {
                file: "full.md".into(),
                text: "x".repeat(chars),
            }],
            ..new.clone()
        };
        let budget = routed.budget_tokens.0 as usize;
        assert!(route(&full_ref(4 * budget), &mut SinkLedger::default(), &ctx).is_ok());
        assert!(matches!(
            route(&full_ref(4 * budget + 1), &mut SinkLedger::default(), &ctx),
            Err(Rejected::FitReference { .. })
        ));
        // A new SKILL.md grows from nothing toward the ceiling: at most `min(E, B)` tokens.
        let tight = BatchContext {
            weight: WeightConfig {
                context_cap_tokens: 1,
                ..WeightConfig::default()
            },
            ..ctx.clone()
        };
        assert_eq!(
            route(&new, &mut SinkLedger::default(), &tight),
            Err(Rejected::Fit {
                rejection: FitRejection::GrowthOverCap { net: 7, allowed: 1 }
            })
        );
        // A skill edit cannot create a skill.
        let edit_new = ProposalDraft {
            change: ChangeKind::SkillEdit,
            references: vec![],
            ..new
        };
        assert!(matches!(
            route(&edit_new, &mut SinkLedger::default(), &ctx),
            Err(Rejected::KindTargetMismatch { .. })
        ));
    }

    #[test]
    fn dismissed_evidence_is_suppressed_and_whitespace_keeps_the_fingerprint() {
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append(".worktrees/\n"),
            )
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx()).unwrap();

        let dismissed = BatchContext {
            dismissals: vec![DismissedIntent {
                canonical_repo: Some(repo()),
                kind: ChangeKind::Setup,
                destination: None,
                // Jaccard {a1,a2,b1} vs {a1,a2,x9} = 2/4.
                pieces: BTreeSet::from([key("a1"), key("a2"), key("x9")]),
                prompts: None,
                handoff: None,
            }],
            ..ctx()
        };
        assert_eq!(
            abstained(route(&d, &mut SinkLedger::default(), &dismissed)),
            Abstain::Ineligible {
                reason: IneligibleReason::Dismissed
            }
        );
        let other_kind = BatchContext {
            dismissals: vec![DismissedIntent {
                kind: ChangeKind::SkillEdit,
                ..dismissed.dismissals[0].clone()
            }],
            ..ctx()
        };
        assert!(route(&d, &mut SinkLedger::default(), &other_kind).is_ok());

        // Whitespace-only differences keep the fingerprint.
        let spaced = ProposalDraft {
            edits: append(".worktrees/   \r\n"),
            ..d
        };
        let again = route(&spaced, &mut SinkLedger::default(), &ctx()).unwrap();
        assert_eq!(again.fingerprint, routed.fingerprint);
    }

    #[test]
    fn submit_rejects_a_draft_that_resolves_elsewhere() {
        let ctx = ctx();
        let d = draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"));
        let other = resolve(
            &repo_file("AGENTS.md"),
            &d.citations,
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(
            submit(&d, &other, &[], &mut SinkLedger::default(), &ctx, hosted()),
            Err(Rejected::ResolutionMismatch)
        );
    }

    /// Alice+Bob's insight is short of a team with three people to one; naming it beside a real
    /// team insight, or citing Carol's piece for it, never makes it a repository change.
    #[test]
    fn citations_bind_to_the_named_insights() {
        let mut ctx = ctx();
        ctx.corpus.uploaders = 3;
        ctx.citations
            .insert(key("c1"), piece("carol", "2026-12-15", REPO_REMOTE));
        ctx.insights = BTreeMap::from([
            (InsightId("ab".into()), keyset(&["a1", "b1"])),
            (InsightId("abc".into()), keyset(&["a2", "b1", "c1"])),
            (InsightId("a".into()), keyset(&["a1"])),
        ]);
        let d = |ids: &[&str], cited: &[&str]| ProposalDraft {
            insight_ids: ids.iter().map(|i| InsightId((*i).into())).collect(),
            citations: keys(cited),
            ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"))
        };
        let at = |draft: ProposalDraft| {
            route_at(
                &draft,
                &mut SinkLedger::default(),
                &ctx,
                TeamFloor::hosted(3),
            )
        };
        assert_eq!(at(d(&[], &["a2", "b1", "c1"])), Err(Rejected::NoInsights));
        assert_eq!(
            at(d(&["zz"], &["a2", "b1", "c1"])),
            Err(Rejected::UnknownInsight {
                insight: InsightId("zz".into())
            })
        );
        assert_eq!(
            at(d(&["ab"], &["a1", "b1", "c1"])),
            Err(Rejected::CitationOutsideInsights { piece: key("c1") })
        );
        assert_eq!(
            at(d(&["ab", "abc"], &["a2", "b1", "c1"])),
            Err(Rejected::InsightTooFewPeople {
                insight: InsightId("ab".into())
            })
        );
        assert_eq!(
            at(d(&["abc", "a"], &["a2", "b1", "c1"])),
            Err(Rejected::InsightNotCited {
                insight: InsightId("a".into())
            })
        );
        let team = at(d(&["abc"], &["a2", "b1", "c1"])).unwrap();
        assert_eq!(team.audience, Audience::Team);
        assert_eq!(team.citations.len(), 3);
    }

    #[test]
    fn short_values_verify_nothing() {
        // Even when the repo has them: a value this short is in almost any file.
        let mut ctx = ctx();
        if let Some(c) = ctx.checkout.as_mut() {
            c.facts.extend(["##", "-v", "a"].map(str::to_owned));
        }
        for value in ["##", "-v", "a"] {
            let d = ProposalDraft {
                grounding: ground(GroundingKind::Command, value),
                ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("## x\n"))
            };
            assert!(
                matches!(
                    route(&d, &mut SinkLedger::default(), &ctx),
                    Err(Rejected::UnverifiedGrounding { index: 0, .. })
                ),
                "{value}"
            );
        }
    }

    #[test]
    fn a_path_is_the_file_it_names_however_spelled() {
        let ctx = BatchContext {
            documented: BTreeSet::from(["README.md".to_owned()]),
            ..ctx()
        };
        for spelling in ["./README.md", ".//README.md", "README.md/"] {
            let d = ProposalDraft {
                grounding: ground(GroundingKind::Path, spelling),
                ..draft(
                    ChangeKind::Rule,
                    repo_file("AGENTS.md"),
                    append("Read ./README.md first.\n"),
                )
            };
            assert_eq!(
                route(&d, &mut SinkLedger::default(), &ctx),
                Err(Rejected::AlreadyDocumented),
                "{spelling}"
            );
        }
    }

    #[test]
    fn a_fact_is_a_whole_token() {
        for (haystack, found) in [
            ("Run `pnpm test`.", true),
            ("pnpm test", true),
            ("run pnpm test. Then", true),
            ("run pnpm test:e2e", false),
            ("run xpnpm test", false),
            ("run pnpm tests", false),
            ("run pnpm test/x", false),
            ("pnpm test:e2e, then pnpm test", true),
        ] {
            assert_eq!(contains_token(haystack, "pnpm test"), found, "{haystack}");
        }
        assert!(contains_token("see ./AGENTS.md.", "AGENTS.md"));
        assert!(contains_token("in docs/ and", "docs"));
        assert!(!contains_token("see NOT_AGENTS.md", "AGENTS.md"));
        assert!(!contains_token("see a/AGENTS.md", "AGENTS.md"));

        // A base that has only a longer command does not state the shorter one.
        let mut ctx = ctx();
        ctx.frozen[0] = frozen("AGENTS.md", "# Agents\n\nRun `pnpm test:e2e` for e2e.\n");
        if let Some(c) = ctx.checkout.as_mut() {
            c.facts.insert("pnpm test".to_owned());
        }
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm test"),
            ..draft(
                ChangeKind::Rule,
                repo_file("AGENTS.md"),
                append("Run `pnpm test` before a push.\n"),
            )
        };
        assert!(route(&d, &mut SinkLedger::default(), &ctx).is_ok());
    }

    /// A rule file is always-on: a setup line there must say something new as much as a rule.
    #[test]
    fn a_stale_mention_never_stands_for_a_missing_path() {
        let ctx = BatchContext {
            documented: BTreeSet::from(["scripts/legacy.sh".to_owned()]),
            ..ctx()
        };
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Path, "scripts/legacy.sh"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append("scripts/legacy.sh.log\n"),
            )
        };
        assert!(matches!(
            route(&d, &mut SinkLedger::default(), &ctx),
            Err(Rejected::UnverifiedGrounding { .. })
        ));
    }

    #[test]
    fn a_bare_folder_name_is_no_new_fact() {
        let mut ctx = ctx();
        if let Some(c) = ctx.checkout.as_mut() {
            c.files.insert(rp("src/main.rs"));
        }
        let folder = ProposalDraft {
            grounding: ground(GroundingKind::Path, "src/"),
            ..draft(
                ChangeKind::Rule,
                repo_file("AGENTS.md"),
                append("Keep the code in `src`.\n"),
            )
        };
        assert_eq!(
            route(&folder, &mut SinkLedger::default(), &ctx),
            Err(Rejected::AlreadyDocumented)
        );
        let file = ProposalDraft {
            grounding: ground(GroundingKind::Path, "src/main.rs"),
            edits: append("Start reading at `src/main.rs`.\n"),
            ..folder
        };
        assert!(route(&file, &mut SinkLedger::default(), &ctx).is_ok());
    }

    #[test]
    fn a_folder_name_is_no_new_fact_whatever_its_kind() {
        let mut ctx = ctx();
        if let Some(c) = ctx.checkout.as_mut() {
            c.files.insert(rp("platform/src/main.rs"));
            c.facts.insert("src".to_owned());
            c.facts.insert("ARCHESTRA_MIGRATION_BASE_REF".to_owned());
        }
        let rule = |kind: GroundingKind, value: &str| ProposalDraft {
            grounding: ground(kind, value),
            ..draft(
                ChangeKind::Rule,
                repo_file("AGENTS.md"),
                append(&format!("Mind `{value}` before a merge.\n")),
            )
        };
        for kind in [GroundingKind::Command, GroundingKind::Env] {
            assert_eq!(
                route(&rule(kind, "src"), &mut SinkLedger::default(), &ctx),
                Err(Rejected::AlreadyDocumented)
            );
        }
        // A lone name that no folder has is a fact of this repository.
        let env = rule(GroundingKind::Env, "ARCHESTRA_MIGRATION_BASE_REF");
        assert!(route(&env, &mut SinkLedger::default(), &ctx).is_ok());
    }

    #[test]
    fn a_fact_counts_as_the_edited_line_reads() {
        let mut ctx = ctx();
        ctx.frozen[0] = frozen(
            "AGENTS.md",
            "# Agents\n\nRun `pnpm lint:e2e` before a merge.\n",
        );
        if let Some(c) = ctx.checkout.as_mut() {
            c.facts.insert("pnpm test".to_owned());
        }
        // Each grows the file by a line, so each must state a new fact.
        let rule = |anchor: &str, with: &str| ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm test"),
            ..draft(
                ChangeKind::Rule,
                repo_file("AGENTS.md"),
                vec![
                    Edit::Replace {
                        anchor: anchor.into(),
                        with: with.into(),
                    },
                    Edit::Append {
                        text: "Ask the release owner first.\n".into(),
                    },
                ],
            )
        };
        // The line reads `pnpm test:e2e`: no `pnpm test` in it.
        assert_eq!(
            route(
                &rule("pnpm lint", "pnpm test"),
                &mut SinkLedger::default(),
                &ctx
            ),
            Err(Rejected::AlreadyDocumented)
        );
        assert!(
            route(
                &rule("`pnpm lint:e2e`", "`pnpm test`"),
                &mut SinkLedger::default(),
                &ctx
            )
            .is_ok()
        );
    }

    #[test]
    fn a_rule_file_takes_rules_only_and_trimming_needs_no_new_fact() {
        let mut ctx = ctx();
        let setup = |target: &str| ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm install"),
            ..draft(
                ChangeKind::Setup,
                repo_file(target),
                append("Run `pnpm install` first.\n"),
            )
        };
        // No `setup` label takes a rule file past the rule ceiling.
        assert_eq!(
            route(&setup("AGENTS.md"), &mut SinkLedger::default(), &ctx),
            Err(Rejected::KindTargetMismatch {
                kind: ChangeKind::Setup,
                role: TargetRole::RepoRuleFile
            })
        );
        assert!(route(&setup(".gitignore"), &mut SinkLedger::default(), &ctx).is_ok());

        ctx.frozen[0] = frozen(
            "AGENTS.md",
            "# Agents\n\nRun `pnpm lint:e2e` before a merge.\nRun `pnpm install` first.\n",
        );
        let trim = |edits: Vec<Edit>| ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm install"),
            ..draft(ChangeKind::Rule, repo_file("AGENTS.md"), edits)
        };
        let replace = |anchor: &str, with: &str| Edit::Replace {
            anchor: anchor.into(),
            with: with.into(),
        };
        // Removing a stale line, or rewriting one without growth, states no new fact and need not.
        let removed = route(
            &trim(vec![replace("Run `pnpm lint:e2e` before a merge.\n", "")]),
            &mut SinkLedger::default(),
            &ctx,
        )
        .unwrap();
        assert_eq!(
            removed.fit.map(|f| (f.changed_tokens, f.net_tokens)),
            Some((0, -9))
        );
        assert!(
            route(
                &trim(vec![replace("before a merge", "before pushing")]),
                &mut SinkLedger::default(),
                &ctx
            )
            .is_ok()
        );
        // Growing it with what it already says is still turned away.
        assert!(matches!(
            route(
                &trim(vec![Edit::Append {
                    text: "Always run pnpm install before you start work here.\n".into()
                }]),
                &mut SinkLedger::default(),
                &ctx
            ),
            Err(Rejected::AlreadyDocumented)
        ));
        // A protected passage stays, trimmed or not.
        ctx.frozen[0].protected = vec!["Run `pnpm install` first.\n".into()];
        assert_eq!(
            route(
                &trim(vec![replace("Run `pnpm install` first.\n", "")]),
                &mut SinkLedger::default(),
                &ctx
            ),
            Err(Rejected::Fit {
                rejection: FitRejection::DeletesProtected { edit: 0 }
            })
        );
    }

    #[test]
    fn a_dismissal_takes_a_jaccard_half_or_half_the_citations_on_its_own_destination() {
        let gitignore = Destination::Repo {
            repo: repo(),
            path: rp(".gitignore"),
        };
        let dismissed = |pieces: &[&str], destination: Option<Destination>| BatchContext {
            dismissals: vec![DismissedIntent {
                canonical_repo: Some(repo()),
                kind: ChangeKind::Setup,
                destination,
                pieces: keyset(pieces),
                prompts: None,
                handoff: None,
            }],
            ..ctx()
        };
        let d = |cited: &[&str]| ProposalDraft {
            citations: keys(cited),
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append(".worktrees/\n"),
            )
        };
        let suppressed = |r| {
            abstained(r)
                == Abstain::Ineligible {
                    reason: IneligibleReason::Dismissed,
                }
        };
        let six = ["a1", "b1", "x1", "x2", "x3", "x4"];
        // Every cited piece dismissed, Jaccard 2/6: only a dismissal of this destination holds.
        assert!(suppressed(route(
            &d(&["a1", "b1"]),
            &mut SinkLedger::default(),
            &dismissed(&six, Some(gitignore.clone()))
        )));
        assert!(
            route(
                &d(&["a1", "b1"]),
                &mut SinkLedger::default(),
                &dismissed(&six, None)
            )
            .is_ok()
        );
        let elsewhere = Destination::Repo {
            repo: repo(),
            path: rp("Makefile"),
        };
        assert!(
            route(
                &d(&["a1", "b1"]),
                &mut SinkLedger::default(),
                &dismissed(&six, Some(elsewhere))
            )
            .is_ok()
        );
        // Jaccard {a1,a2,b1} vs {a1,a2,x9} = 2/4 holds with no destination named, and for a
        // dismissal of another destination too.
        assert!(suppressed(route(
            &d(&["a1", "a2", "b1"]),
            &mut SinkLedger::default(),
            &dismissed(&["a1", "a2", "x9"], None)
        )));
        let makefile = Destination::Repo {
            repo: repo(),
            path: rp("Makefile"),
        };
        assert!(suppressed(route(
            &d(&["a1", "a2", "b1"]),
            &mut SinkLedger::default(),
            &dismissed(&["a1", "a2", "x9"], Some(makefile))
        )));
        // One dismissed piece of three cited is new evidence, on that destination too.
        assert!(
            route(
                &d(&["a1", "a2", "b1"]),
                &mut SinkLedger::default(),
                &dismissed(&["a1", "x1"], Some(gitignore))
            )
            .is_ok()
        );
    }

    #[test]
    fn a_dismissal_compares_the_prompts_behind_the_entries_when_both_sides_know_them() {
        let prompts = |ps: &[&str]| -> BTreeSet<PromptHash> {
            ps.iter().map(|p| PromptHash((*p).into())).collect()
        };
        // Two insights from the same two long sessions, out of different prompts of each.
        let by_piece = |a: &[&str], b: &[&str]| {
            BTreeMap::from([(key("a1"), prompts(a)), (key("b1"), prompts(b))])
        };
        let with = |dismissed: Option<BTreeSet<PromptHash>>, known: bool| BatchContext {
            insights: BTreeMap::from([
                (InsightId("i-a".into()), keyset(&["a1", "b1"])),
                (InsightId("i-b".into()), keyset(&["a1", "b1"])),
            ]),
            insight_prompts: match known {
                true => BTreeMap::from([
                    (InsightId("i-a".into()), by_piece(&["a:0", "a:1"], &["b:0"])),
                    (InsightId("i-b".into()), by_piece(&["a:7", "a:8"], &["b:5"])),
                ]),
                false => BTreeMap::new(),
            },
            // What was dismissed: a proposal out of the prompts of `i-b`.
            dismissals: vec![DismissedIntent {
                canonical_repo: Some(repo()),
                kind: ChangeKind::Setup,
                destination: None,
                pieces: keyset(&["a1", "b1"]),
                prompts: dismissed,
                handoff: None,
            }],
            ..ctx()
        };
        let d = |insight: &str| ProposalDraft {
            citations: keys(&["a1", "b1"]),
            insight_ids: vec![InsightId(insight.into())],
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append(".worktrees/\n"),
            )
        };
        let suppressed = |r| {
            abstained(r)
                == Abstain::Ineligible {
                    reason: IneligibleReason::Dismissed,
                }
        };
        let dismissed = Some(prompts(&["a:7", "a:8", "b:5"]));

        // The same pieces, other prompts: another intent.
        let ctx = with(dismissed.clone(), true);
        assert!(route(&d("i-a"), &mut SinkLedger::default(), &ctx).is_ok());
        // The dismissed prompts, under whatever insight and wording they are grouped now.
        assert!(suppressed(route(
            &d("i-b"),
            &mut SinkLedger::default(),
            &ctx
        )));
        // Either side without prompts: the pieces decide, and they are the same.
        assert!(suppressed(route(
            &d("i-a"),
            &mut SinkLedger::default(),
            &with(None, true)
        )));
        assert!(suppressed(route(
            &d("i-a"),
            &mut SinkLedger::default(),
            &with(dismissed, false)
        )));
    }

    #[test]
    fn a_cited_piece_one_selected_insight_has_no_prompts_for_compares_as_a_piece() {
        let prompts = |ps: &[&str]| -> BTreeSet<PromptHash> {
            ps.iter().map(|p| PromptHash((*p).into())).collect()
        };
        let ctx = BatchContext {
            insights: BTreeMap::from([
                (InsightId("i-a".into()), keyset(&["a1", "b1"])),
                (InsightId("i-u".into()), keyset(&["a1", "b1"])),
            ]),
            // `i-u` came from a record sent without prompts.
            insight_prompts: BTreeMap::from([(
                InsightId("i-a".into()),
                BTreeMap::from([
                    (key("a1"), prompts(&["a:0"])),
                    (key("b1"), prompts(&["b:0"])),
                ]),
            )]),
            dismissals: vec![DismissedIntent {
                canonical_repo: Some(repo()),
                kind: ChangeKind::Setup,
                destination: None,
                pieces: keyset(&["a1", "b1"]),
                prompts: Some(prompts(&["a:7", "b:5"])),
                handoff: None,
            }],
            ..ctx()
        };
        let d = |insights: &[&str]| ProposalDraft {
            citations: keys(&["a1", "b1"]),
            insight_ids: insights.iter().map(|i| InsightId((*i).into())).collect(),
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append(".worktrees/\n"),
            )
        };
        // Alone, `i-a`'s prompts are all it rests on, and they are not the dismissed ones.
        assert!(route(&d(&["i-a"]), &mut SinkLedger::default(), &ctx).is_ok());
        // With `i-u`, part of the evidence has unknown prompts: the same pieces decide.
        assert_eq!(
            abstained(route(&d(&["i-a", "i-u"]), &mut SinkLedger::default(), &ctx)),
            Abstain::Ineligible {
                reason: IneligibleReason::Dismissed,
            }
        );
    }

    #[test]
    fn a_new_skills_reference_files_are_bounded_by_their_bytes_not_their_count() {
        let target = TargetRef::RepoSkill {
            repo: repo(),
            skill_path: ".agents/skills/preview-stack/SKILL.md".into(),
        };
        let with = |n: usize, name: &dyn Fn(usize) -> String| ProposalDraft {
            references: (0..n)
                .map(|k| SkillReference {
                    file: format!("{}.md", name(k)),
                    text: "Stop the stack with `pnpm enqueue`.\n".into(),
                })
                .collect(),
            ..draft(
                ChangeKind::NewSkill,
                target.clone(),
                append("# Preview\nSee references.\n"),
            )
        };
        let short = |k: usize| format!("part-{k}");
        assert!(route(&with(12, &short), &mut SinkLedger::default(), &ctx()).is_ok());
        // The same few lines under names long enough to pass the cap: the names count too, and
        // the cap holds before a line of them is checked.
        let long = |k: usize| format!("{k}-{}", "x".repeat(32 * 1024));
        let text_bytes = 12 * "Stop the stack with `pnpm enqueue`.\n".len();
        assert!(text_bytes < crate::checkout::MAX_BASE_BYTES);
        assert!(matches!(
            route(&with(12, &long), &mut SinkLedger::default(), &ctx()),
            Err(Rejected::ReferencesTooLarge { bytes, cap })
                if cap == crate::checkout::MAX_BASE_BYTES && bytes > cap
        ));
    }

    #[test]
    fn an_insight_named_twice_is_routed_once() {
        let d = ProposalDraft {
            insight_ids: vec![InsightId("i-1".into()), InsightId("i-1".into())],
            ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"))
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx()).unwrap();
        assert_eq!(routed.insight_ids, [InsightId("i-1".into())]);
    }

    /// With no repository to read, a personal rule's command is checked against the text of
    /// the sessions it cites.
    #[test]
    fn personal_grounding_comes_from_the_cited_evidence() {
        let mut ctx = ctx();
        let target = TargetRef::PersonalRule {
            owner: owner("alice"),
        };
        let d = ProposalDraft {
            citations: keys(&["a1", "a2"]),
            grounding: ground(GroundingKind::Command, "make deploy-login"),
            ..draft(
                ChangeKind::Rule,
                target,
                append("Run `make deploy-login` before a release.\n"),
            )
        };
        assert!(matches!(
            route(&d, &mut SinkLedger::default(), &ctx),
            Err(Rejected::UnverifiedGrounding { .. })
        ));
        if let Some(p) = ctx.citations.get_mut(&key("a1")) {
            p.evidence = "The deploy login expired; ran make   deploy-login again".into();
        }
        let routed = route(&d, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(routed.audience, Audience::Personal);
    }

    /// Dev replay: a skill edit of a skill's reference file is a skill edit, not a setup fix.
    #[test]
    fn a_skill_reference_file_takes_a_skill_edit() {
        let ctx = ctx();
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Skill, "archestra-merge-queue"),
            ..draft(
                ChangeKind::SkillEdit,
                repo_file(REFERENCE),
                vec![Edit::Replace {
                    anchor: "Rerun a flaky job once.\n".into(),
                    with: "Rerun a flaky job once, then ask in the channel.\n".into(),
                }],
            )
        };
        let routed = route(&d, &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(
            routed.destination,
            Destination::Repo {
                repo: repo(),
                path: rp(REFERENCE)
            }
        );
        assert_eq!(routed.skill, SkillName::parse("archestra-merge-queue"));
        // A setup fix no longer goes there.
        let setup = ProposalDraft {
            change: ChangeKind::Setup,
            ..d
        };
        assert!(matches!(
            route(&setup, &mut SinkLedger::default(), &ctx),
            Err(Rejected::KindTargetMismatch { .. })
        ));
    }

    #[test]
    fn symlinked_skill_folders_are_never_new_skills() {
        let mut ctx = ctx();
        if let Some(c) = ctx.checkout.as_mut() {
            c.symlinks.insert(
                rp(".agents/skills/queue"),
                rp(".agents/skills/archestra-merge-queue"),
            );
            c.opaque.insert(rp(".agents/skills/outside"));
        }
        let skill = |path: &str| TargetRef::RepoSkill {
            repo: repo(),
            skill_path: path.into(),
        };
        let cited = keys(&["a1", "a2", "b1"]);
        let r = resolve(
            &skill(".agents/skills/queue"),
            &cited,
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(r.role, TargetRole::ExistingSkill);
        assert_eq!(
            r.destination,
            Destination::Repo {
                repo: repo(),
                path: rp(SKILL)
            }
        );
        assert!(matches!(
            resolve(
                &skill(".agents/skills/outside"),
                &cited,
                &SinkLedger::default(),
                &ctx,
                hosted(),
            ),
            Err(Abstain::SkillNotFound { .. })
        ));
    }

    #[test]
    fn resolve_reports_the_files_budget() {
        let ctx = ctx();
        // A plain repo file has no ceiling: the whole budget, to change and to grow.
        let r = resolve(
            &repo_file(".gitignore"),
            &keys(&["a1", "a2", "b1"]),
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        let whole = r.budget_tokens.0.min(ctx.batch_budget_tokens.0);
        assert_eq!(r.context_cap_tokens, None);
        assert_eq!(r.remaining_budget_tokens, whole);
        assert_eq!(r.remaining_growth_tokens, Some(whole));
        // A rule file answers to `E`.
        let r = resolve(
            &repo_file("AGENTS.md"),
            &keys(&["a1", "a2", "b1"]),
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(r.context_cap_tokens, Some(ctx.weight.context_cap_tokens));
        // A skill's SKILL.md is loaded with it; its references are read on demand.
        let skill = resolve(
            &repo_file(SKILL),
            &keys(&["a1", "a2", "b1"]),
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(skill.role, TargetRole::ExistingSkill);
        assert_eq!(
            skill.context_cap_tokens,
            Some(ctx.weight.context_cap_tokens)
        );
        let reference = resolve(
            &repo_file(REFERENCE),
            &keys(&["a1", "a2", "b1"]),
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(reference.role, TargetRole::SkillReference);
        assert_eq!(reference.context_cap_tokens, None);
        let e = ContextCap(Some(ctx.weight.context_cap_tokens));
        assert_eq!(r.base_tokens, Some(9));
        assert_eq!(
            r.remaining_growth_tokens,
            Some(
                crate::fit::allowed_growth(r.budget_tokens.0, 9, e)
                    .min(crate::fit::allowed_growth(ctx.batch_budget_tokens.0, 9, e))
            )
        );
    }

    #[test]
    fn resolve_reports_what_is_left_to_change_and_to_grow_apart() {
        let ctx = ctx();
        let keys = keys(&["a1", "a2", "b1"]);
        let fresh = resolve(
            &repo_file(".gitignore"),
            &keys,
            &SinkLedger::default(),
            &ctx,
            hosted(),
        )
        .unwrap();
        // Replacements spent all but one token of the batch's change and grew nothing.
        let ledger = SinkLedger {
            targets: vec![LedgerTarget {
                destination: fresh.destination.clone(),
                base_hash: fresh.base.hash().cloned(),
                accepted: vec![],
                spent: Spent {
                    changed_chars: (ctx.batch_budget_tokens.0 - 1) * 4,
                    grown_chars: 0,
                },
                skill_repo: None,
                binding: Some(LedgerBinding {
                    role: fresh.role,
                    base: fresh.base.state(),
                    protection: fresh.protection.clone().unwrap(),
                }),
            }],
        };
        let after = resolve(&repo_file(".gitignore"), &keys, &ledger, &ctx, hosted()).unwrap();
        assert_eq!(after.remaining_budget_tokens, 1);
        assert_eq!(after.remaining_growth_tokens, fresh.remaining_growth_tokens);
        // Next to edits fit under another binding, or by a version that kept none, no draft
        // would be taken: resolve says so rather than showing a budget.
        for binding in [
            None,
            Some(LedgerBinding {
                role: TargetRole::RepoRuleFile,
                base: fresh.base.state(),
                protection: fresh.protection.clone().unwrap(),
            }),
        ] {
            let mut other = ledger.clone();
            other.targets[0].binding = binding;
            assert_eq!(
                resolve(&repo_file(".gitignore"), &keys, &other, &ctx, hosted()),
                Err(Abstain::LedgerOutdated {
                    path: ".gitignore".into()
                })
            );
        }
    }

    #[test]
    fn the_ceiling_follows_the_file_not_the_label() {
        // AGENTS.md is 36 scalars, 9 tokens: at a ceiling of 9 it may not grow.
        let ctx = BatchContext {
            weight: WeightConfig {
                context_cap_tokens: 9,
                ..WeightConfig::default()
            },
            ..ctx()
        };
        let text = "Run pnpm enqueue to merge, never the merge button.\n";
        for target in ["AGENTS.md", "CLAUDE.md"] {
            assert!(
                matches!(
                    route(
                        &draft(ChangeKind::Rule, repo_file(target), append(text)),
                        &mut SinkLedger::default(),
                        &ctx
                    ),
                    Err(Rejected::Fit {
                        rejection: FitRejection::GrowthOverCap { allowed: 0, .. }
                    })
                ),
                "{target}"
            );
        }
        // A setup label does not lift it onto a rule file.
        assert!(matches!(
            route(
                &draft(ChangeKind::Setup, repo_file("AGENTS.md"), append(text)),
                &mut SinkLedger::default(),
                &ctx
            ),
            Err(Rejected::KindTargetMismatch { .. })
        ));
        // A file no agent loads takes the same text within its budget.
        let routed = route(
            &draft(ChangeKind::Setup, repo_file(".gitignore"), append(text)),
            &mut SinkLedger::default(),
            &ctx,
        )
        .unwrap();
        assert_eq!(routed.fit.map(|f| f.context_cap_tokens), Some(None));
    }

    #[test]
    fn paths_parse_strictly() {
        for bad in [
            "",
            "/etc/passwd",
            "~/code/x",
            "a/../b",
            "a//b",
            "C:/x",
            "a\\b",
        ] {
            assert_eq!(RepoPath::parse(bad), None, "{bad:?}");
        }
        assert_eq!(rp("./.gitignore").as_str(), ".gitignore");
        for bad in ["~", "~/", "/root/.claude", "~/a/../b"] {
            assert_eq!(PersonalPath::parse(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn the_context_round_trips_through_json() {
        let ctx = indexed(
            ctx(),
            &[
                ("package.json", r#"{"name":"root","scripts":{"lint":"x"}}"#),
                (
                    SKILL,
                    "- Always run the merge queue from a clean checkout.\n",
                ),
            ],
        );
        let json = serde_json::to_string(&ctx).unwrap();
        let back: BatchContext = serde_json::from_str(&json).unwrap();
        assert_eq!(back, ctx);
    }

    /// `ctx()` with these files and texts indexed as a host would send them.
    fn indexed(mut ctx: BatchContext, tracked: &[(&str, &str)]) -> BatchContext {
        let tracked: Vec<_> = tracked
            .iter()
            .map(|(path, text)| crate::checkout::TrackedFile {
                path: (*path).into(),
                link: None,
                text: Some((*text).into()),
            })
            .collect();
        let index = crate::checkout::index(repo(), &tracked).checkout;
        let c = ctx.checkout.as_mut().unwrap();
        c.files.extend(index.files);
        c.packages = index.packages;
        c.doc_lines = index.doc_lines;
        ctx
    }

    fn manifests() -> BatchContext {
        indexed(
            ctx(),
            &[
                (
                    "platform/package.json",
                    r#"{"name":"@archestra/platform","scripts":{"enqueue":"x","lint":"x"}}"#,
                ),
                (
                    "platform/backend/package.json",
                    r#"{"name":"@backend","scripts":{"check:layers":"x","test":"x"}}"#,
                ),
                ("platform/frontend/package.json", r#"{"scripts": {"build":"#),
                ("platform/archestra-rs/Cargo.toml", "[workspace]\n"),
            ],
        )
    }

    #[test]
    fn command_groundings_resolve_against_the_manifests() {
        enum Want {
            Ok,
            Unresolved,
            Unverified,
        }
        use GroundingKind::{Command, Script};
        let mut ctx = manifests();
        ctx.checkout
            .as_mut()
            .unwrap()
            .facts
            .insert("make deploy".to_owned());
        let at = |kind, value: &str| {
            let d = ProposalDraft {
                grounding: ground(kind, value),
                ..draft(
                    ChangeKind::Setup,
                    repo_file(".gitignore"),
                    append(".worktrees/\n"),
                )
            };
            route(&d, &mut SinkLedger::default(), &ctx).map(|_| ())
        };
        let cases = [
            // The real case: a script of the package the command names.
            (
                Command,
                "pnpm --dir platform/backend check:layers",
                Want::Ok,
            ),
            (Command, "pnpm -C platform/backend check:layers", Want::Ok),
            (Command, "pnpm --dir=platform/backend run test", Want::Ok),
            // Said from `platform/`, as its rule file has it.
            (Command, "pnpm --dir backend check:layers", Want::Ok),
            (
                Command,
                "pnpm --dir platform/backend check:nope",
                Want::Unresolved,
            ),
            (Command, "pnpm --dir backend run lint", Want::Unresolved),
            // Builtins run whatever the manifests say.
            (Command, "pnpm install", Want::Ok),
            (Command, "pnpm why react", Want::Ok),
            (Command, "cargo clippy --all-targets", Want::Ok),
            (Command, "cargo nextest run", Want::Unverified),
            // A filter by name, a recursive run, no selection: any package so named, or any.
            (Command, "pnpm --filter @backend check:layers", Want::Ok),
            (Command, "pnpm -F @backend run lint", Want::Unresolved),
            (
                Command,
                "pnpm --filter '@archestra/*' check:x",
                Want::Unverified,
            ),
            (
                Command,
                "pnpm --filter ./platform/backend check:x",
                Want::Unverified,
            ),
            (Command, "pnpm -r check:layers", Want::Ok),
            (Command, "pnpm --recursive run check:nope", Want::Unresolved),
            (Command, "pnpm lint", Want::Ok),
            (Command, "pnpm run check:nope", Want::Unresolved),
            // A name no script has may be a binary; an option it does not know may take a
            // value; a placeholder is no name: none of them is absent for sure.
            (Command, "pnpm vitest", Want::Unverified),
            (
                Command,
                "pnpm --reporter silent check:nope",
                Want::Unverified,
            ),
            (Command, "pnpm --dir <pkg> check:nope", Want::Unverified),
            // The malformed frontend manifest is no package: nothing is known to be absent.
            (
                Command,
                "pnpm --dir platform/frontend run build",
                Want::Unverified,
            ),
            // Another tool falls through to the repo's facts.
            (Command, "make deploy", Want::Ok),
            (Command, "make deploy-everything", Want::Unverified),
            (Script, "check:layers", Want::Ok),
            (Script, "check:nope", Want::Unverified),
        ];
        for (kind, value, want) in cases {
            let got = at(kind, value);
            match want {
                Want::Ok => assert_eq!(got, Ok(()), "{value}"),
                Want::Unresolved => assert!(
                    matches!(&got, Err(Rejected::UnresolvedCommand { command, .. }) if command == value),
                    "{value}: {got:?}"
                ),
                Want::Unverified => assert!(
                    matches!(got, Err(Rejected::UnverifiedGrounding { .. })),
                    "{value}: {got:?}"
                ),
            }
        }
    }

    #[test]
    fn no_manifests_leave_commands_to_the_lexical_check() {
        let d = ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm run check:nope"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append("Run `pnpm run check:nope`.\n"),
            )
        };
        assert!(matches!(
            route(&d, &mut SinkLedger::default(), &ctx()),
            Err(Rejected::UnverifiedGrounding { .. })
        ));
    }

    #[test]
    fn every_command_the_draft_adds_must_run() {
        let ctx = manifests();
        let rule = |text: &str| ProposalDraft {
            grounding: ground(
                GroundingKind::Command,
                "pnpm --dir platform/backend check:layers",
            ),
            ..draft(ChangeKind::Rule, repo_file("AGENTS.md"), append(text))
        };
        let at = |text: &str| route(&rule(text), &mut SinkLedger::default(), &ctx);
        assert!(at("Run `pnpm --dir platform/backend check:layers` before a push.\n").is_ok());
        // pnpm named in prose is no command.
        assert!(
            at("pnpm is the package manager; run `pnpm --dir platform/backend check:layers`.\n")
                .is_ok()
        );
        let missing = [
            (
                "Run `pnpm --dir platform/backend check:layers`, then `cd platform && pnpm run check:nope`.\n",
                "pnpm run check:nope",
            ),
            (
                "Run `pnpm --dir platform/backend check:layers`:\n\n```sh\n$ pnpm --dir backend check:nope\n```\n",
                "pnpm --dir backend check:nope",
            ),
            (
                "Run `pnpm --dir platform/backend check:layers`, then:\n- pnpm --filter @backend check:nope\n",
                "pnpm --filter @backend check:nope",
            ),
        ];
        for (text, command) in missing {
            assert!(
                matches!(&at(text), Err(Rejected::UnresolvedCommand { command: c, .. }) if c == command),
                "{text}"
            );
        }
        // A command the anchor already had is the base's, not the draft's.
        let mut stale = ctx.clone();
        stale.frozen[0] = frozen("AGENTS.md", "# Agents\n\nRun `pnpm run check:old` first.\n");
        let keep = ProposalDraft {
            edits: vec![Edit::Replace {
                anchor: "Run `pnpm run check:old` first.\n".into(),
                with: "Run `pnpm run check:old` first.\nRun `pnpm --dir platform/backend check:layers` before a push.\n".into(),
            }],
            ..rule("")
        };
        assert!(route(&keep, &mut SinkLedger::default(), &stale).is_ok());
    }

    #[test]
    fn an_added_line_must_not_repeat_a_skill_or_rule_file() {
        let sibling = "- Always run `pnpm install` from a clean checkout of the PR head.\n- Keep it short.\n}\n```bash\npnpm lint\n";
        let ctx = indexed(ctx(), &[(SKILL, sibling)]);
        let at = |edits: Vec<Edit>, ctx: &BatchContext| {
            let d = ProposalDraft {
                grounding: ground(GroundingKind::Env, "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION"),
                ..draft(ChangeKind::Rule, repo_file("AGENTS.md"), edits)
            };
            route(&d, &mut SinkLedger::default(), ctx)
        };
        let fact = "Set `ARCHESTRA_NOCTURNE_CURATOR_ISOLATION` before tests.\n";
        let with_fact = |line: &str| append(&format!("{fact}{line}\n"));
        let duplicate = |line: &str, file: &str| {
            Err(Rejected::DuplicatesExisting {
                line: line.into(),
                file: file.into(),
            })
        };
        // The sibling skill's line, re-spelled in case, emphasis and backticks.
        let respelled = "1. ALWAYS run **pnpm install** from a clean checkout of the PR head";
        assert_eq!(at(with_fact(respelled), &ctx), duplicate(respelled, SKILL));
        // A short line repeats as much as a long one; another line, a header or a fence does not.
        assert_eq!(
            at(with_fact("Keep it **short**"), &ctx),
            duplicate("Keep it **short**", SKILL)
        );
        assert!(at(with_fact("Always run `pnpm install` there."), &ctx).is_ok());
        assert!(at(with_fact("```bash\npnpm lint\n```"), &ctx).is_ok());
        // Code in a fence and a line of punctuation are no advice, whatever they repeat.
        assert!(at(with_fact("```text\nKeep it short.\n```"), &ctx).is_ok());
        assert!(at(with_fact("}"), &ctx).is_ok());
        assert!(
            at(
                with_fact("## Always run pnpm install from a clean checkout of the PR head"),
                &ctx
            )
            .is_ok()
        );
        // The target's own lines count as well.
        let long = "Run `pnpm install` only after the lockfile is merged.";
        let mut own = ctx.clone();
        own.frozen[0] = frozen("AGENTS.md", &format!("# Agents\n\n{long}\n"));
        let again = "run pnpm install only after the lockfile is merged";
        assert_eq!(at(with_fact(again), &own), duplicate(again, "AGENTS.md"));
        // A replacement that keeps its anchor line, or re-spells it, adds only the rest.
        let kept = vec![Edit::Replace {
            anchor: format!("{long}\n"),
            with: format!("{long}\n{fact}"),
        }];
        assert!(at(kept, &own).is_ok());
        let respell = vec![Edit::Replace {
            anchor: format!("{long}\n"),
            with: format!("Run **pnpm install** only after the lockfile is merged.\n{fact}"),
        }];
        assert!(at(respell, &own).is_ok());
    }

    #[test]
    fn a_fence_closes_only_on_its_own_character_at_least_as_long() {
        let prose = |text: &str| -> Vec<String> { doc_lines(text).map(|(n, _)| n).collect() };
        assert_eq!(prose("```\n~~~\nhidden\n```\nshown\n"), ["shown"]);
        assert_eq!(prose("````md\n```\nhidden\n````\nshown\n"), ["shown"]);
        assert_eq!(
            prose("```\nhidden\n``` not a closer\nhidden too\n"),
            Vec::<String>::new()
        );
    }

    #[test]
    fn an_edits_lines_are_read_in_the_fences_of_the_whole_file() {
        let ctx = indexed(ctx(), &[(SKILL, "- Keep it short.\n")]);
        let mut fenced = ctx.clone();
        fenced.frozen[0] = frozen(
            "AGENTS.md",
            "# Agents\n\n```text\nold example line\n```\n\nSome prose.\n",
        );
        let at = |replace: &str| {
            let d = ProposalDraft {
                grounding: ground(GroundingKind::Env, "ARCHESTRA_NOCTURNE_CURATOR_ISOLATION"),
                ..draft(
                    ChangeKind::Rule,
                    repo_file("AGENTS.md"),
                    vec![
                        Edit::Replace {
                            anchor: "old example line\n".into(),
                            with: replace.into(),
                        },
                        Edit::Append {
                            text: "Set `ARCHESTRA_NOCTURNE_CURATOR_ISOLATION` before tests.\n"
                                .into(),
                        },
                    ],
                )
            };
            route(&d, &mut SinkLedger::default(), &fenced)
        };
        // Inside the existing example: code, whatever it repeats.
        assert!(at("Keep it short.\n").is_ok());
        // A fence the replacement closes leaves what follows it prose.
        assert_eq!(
            at("```\nKeep it short.\n```\n"),
            Err(Rejected::DuplicatesExisting {
                line: "Keep it short.".into(),
                file: SKILL.into(),
            })
        );
    }

    /// Fingerprints and intent keys are stored: the kind's name in their preimage is pinned.
    #[test]
    fn fingerprints_and_intent_keys_are_pinned() {
        let ctx = ctx();
        let skill_edit = ProposalDraft {
            grounding: ground(GroundingKind::Skill, "archestra-merge-queue"),
            ..draft(
                ChangeKind::SkillEdit,
                TargetRef::RepoSkill {
                    repo: repo(),
                    skill_path: SKILL.into(),
                },
                vec![Edit::Replace {
                    anchor: "2. Wait for CI.\n".into(),
                    with: "2. Wait for CI.\n3. Run `pnpm enqueue`.\n".into(),
                }],
            )
        };
        let rule = draft(
            ChangeKind::Rule,
            repo_file("AGENTS.md"),
            append("Use `pnpm enqueue`.\n"),
        );
        let setup = ProposalDraft {
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                append(".worktrees/\n"),
            )
        };
        let got: Vec<(String, String)> = [skill_edit, rule, setup]
            .iter()
            .map(|d| {
                let routed = route(d, &mut SinkLedger::default(), &ctx).unwrap();
                (routed.fingerprint.0, routed.intent_key.0)
            })
            .collect();
        let want = [
            (
                "329a17d7f6bd7f843cc73892f5d3ed31deba9a543a803092dba2ef464d5dd810",
                "74d2def3ee7da978bc2f0c316fa5c800273f128c5e78c02d3f6d85938c1b8483",
            ),
            (
                "2b828fe0056d13f9f59738e0d2035612842fa53a99af82cd8b6d473137994b1e",
                "9b9e91cab702903efb28efac392283b694e5f353dd210be256b4ac89b329086e",
            ),
            (
                "babdf30f06dc6bc32cd903c3a810b741b51b7a96276c9521b49faf4955c5df55",
                "7bd68ef9fedf6beccfad1f051200fb6bdb6c2fbeef5c366eb924af19f62ed474",
            ),
        ];
        assert_eq!(got, want.map(|(f, i)| (f.to_owned(), i.to_owned())));
    }

    /// Expected values from Node's `createHash("sha256")`, as the backend computed them.
    #[test]
    fn a_frozen_target_hash_is_the_sha256_of_its_text() {
        let cases = [
            (
                "# Agents\n\nRun it first.\n",
                "1ba63c7ea56555f2ea659a7062054c96ad0f03572aac8e201fb4b4714c6bf8d1",
            ),
            (
                "zażółć gęślą jaźń\r\n",
                "d4e24117580060d7f62aef89f6abd1c2af797135389eef842278d4e523c01d65",
            ),
            (
                "",
                "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
            ),
        ];
        for (text, hash) in cases {
            assert_eq!(
                ContentHash::of_text(text),
                ContentHash(hash.into()),
                "{text:?}"
            );
        }
    }

    fn multi(primary: &str, other: &str, lines: usize) -> ProposalDraft {
        let text: String = (0..lines).map(|i| format!("setup {i}\n")).collect();
        ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm install"),
            additional_files: vec![FileEdits {
                target: repo_file(other),
                edits: append(&text),
            }],
            ..draft(ChangeKind::Setup, repo_file(primary), append(&text))
        }
    }

    fn setup_ctx() -> BatchContext {
        let mut ctx = ctx();
        ctx.frozen.push(frozen("package.json", "{}\n"));
        if let Some(c) = ctx.checkout.as_mut() {
            c.symlinks.insert(rp("ignore-link"), rp(".gitignore"));
        }
        ctx
    }

    #[test]
    fn a_setup_changes_several_files_of_one_repo_at_once() {
        let ctx = setup_ctx();
        let mut ledger = SinkLedger::default();
        let routed = route(&multi(".gitignore", "package.json", 2), &mut ledger, &ctx).unwrap();
        assert_eq!(routed.additional_files.len(), 1);
        assert_eq!(routed.additional_files[0].fit.changed_tokens, 4);
        assert_eq!(
            routed.fit.map(|f| f.context_cap_tokens),
            Some(None),
            "a plain file has no ceiling"
        );
        assert_eq!(ledger.targets.len(), 2);
        // Which file the agent named first changes no identity.
        let swapped = route(
            &multi("package.json", ".gitignore", 2),
            &mut SinkLedger::default(),
            &ctx,
        )
        .unwrap();
        assert_eq!(swapped.fingerprint, routed.fingerprint);
        assert_eq!(swapped.intent_key, routed.intent_key);
        // One budget for all files, rounded once: 4a + 1 and 4b + 1 scalars cost a + 1 and b + 1
        // tokens alone, a + b + 2 = B + 1 together file by file, but a + b + 1 = B on the sum.
        let budget = routed.budget_tokens.0;
        let (a, b) = ((budget - 1) / 2, budget - 1 - (budget - 1) / 2);
        let line = |tokens: u32| format!("{}\n", "x".repeat(4 * tokens as usize));
        let sized = |a: u32, b: u32| ProposalDraft {
            edits: append(&line(a)),
            additional_files: vec![FileEdits {
                target: repo_file("package.json"),
                edits: append(&line(b)),
            }],
            ..multi(".gitignore", "package.json", 1)
        };
        let joint = route(&sized(a, b), &mut SinkLedger::default(), &ctx).unwrap();
        assert_eq!(
            joint.fit.map(|f| f.changed_tokens).unwrap_or_default()
                + joint.additional_files[0].fit.changed_tokens,
            budget + 1
        );
        // One more token on the sum is over B, though each file fits alone.
        assert_eq!(
            route(&sized(a, b + 1), &mut SinkLedger::default(), &ctx),
            Err(Rejected::Fit {
                rejection: FitRejection::ChangedOverCap {
                    changed: budget + 1,
                    cap: budget
                }
            })
        );
    }

    #[test]
    fn a_multi_file_setup_is_one_repo_distinct_plain_files_all_or_nothing() {
        let ctx = setup_ctx();
        let empty = SinkLedger::default();
        let fails = |d: &ProposalDraft| route(d, &mut SinkLedger::default(), &ctx);
        assert_eq!(
            fails(&multi(".gitignore", ".gitignore", 1)),
            Err(Rejected::DuplicateFile {
                path: format!("repo:{}:.gitignore", repo().as_str())
            })
        );
        assert!(
            matches!(
                fails(&multi(".gitignore", "ignore-link", 1)),
                Err(Rejected::DuplicateFile { .. })
            ),
            "an alias is the file it points to"
        );
        assert_eq!(
            fails(&multi(".gitignore", "CLAUDE.md", 1)),
            Err(Rejected::KindTargetMismatch {
                kind: ChangeKind::Setup,
                role: TargetRole::RepoRuleFile
            })
        );
        let other_repo = ProposalDraft {
            additional_files: vec![FileEdits {
                target: TargetRef::RepoFile {
                    repo: canonical_repo("git@github.com:acme/other.git").unwrap(),
                    rel_path: "package.json".into(),
                },
                edits: append("x\n"),
            }],
            ..multi(".gitignore", "package.json", 1)
        };
        let primary = resolve(
            &other_repo.target,
            &other_repo.citations,
            &empty,
            &ctx,
            hosted(),
        )
        .unwrap();
        assert_eq!(
            submit(
                &other_repo,
                &primary,
                &[],
                &mut SinkLedger::default(),
                &ctx,
                hosted()
            ),
            Err(Rejected::Abstained {
                abstain: Abstain::RepoMismatch
            })
        );
        let rule = ProposalDraft {
            change: ChangeKind::Rule,
            ..multi("AGENTS.md", "package.json", 1)
        };
        assert_eq!(fails(&rule), Err(Rejected::AdditionalFilesNotAllowed));
        // Every additional file needs its own resolve_target receipt.
        let d = multi(".gitignore", "package.json", 1);
        assert_eq!(
            submit(
                &d,
                &primary,
                &[],
                &mut SinkLedger::default(),
                &ctx,
                hosted()
            ),
            Err(Rejected::AdditionalFileNotResolved)
        );
        // A failing last file rolls back the first: the ledger is untouched.
        let mut ledger = SinkLedger::default();
        let stale = ProposalDraft {
            additional_files: vec![FileEdits {
                target: repo_file("package.json"),
                edits: vec![Edit::Replace {
                    anchor: "not there".into(),
                    with: "x".into(),
                }],
            }],
            ..multi(".gitignore", "package.json", 1)
        };
        assert!(matches!(
            route(&stale, &mut ledger, &ctx),
            Err(Rejected::FitFile { .. })
        ));
        assert_eq!(ledger, SinkLedger::default());
    }

    fn handoff_ctx() -> BatchContext {
        let mut ctx = ctx();
        for k in ["a1", "a2", "b1"] {
            if let Some(p) = ctx.citations.get_mut(&key(k)) {
                p.evidence = "PRs wait two days for a review by the release owner".into();
            }
        }
        ctx
    }

    fn brief(owner: HandoffOwner) -> HandoffBrief {
        HandoffBrief {
            title: "Reviews block merges".into(),
            owner,
            problem: "PRs wait two days for a review.".into(),
            recommended_action: "Add a second release reviewer.".into(),
            done_condition: "A pull request gets its first review within a day.".into(),
        }
    }

    fn handoff(target: TargetRef, owner: HandoffOwner, grounding: Vec<Grounding>) -> ProposalDraft {
        ProposalDraft {
            handoff: Some(brief(owner)),
            grounding,
            ..draft(ChangeKind::Handoff, target, vec![])
        }
    }

    fn route_handoff(d: &ProposalDraft, ctx: &BatchContext) -> Result<Routed, Rejected> {
        let resolved = resolve_scope(&d.target, &d.citations, ctx, hosted())
            .map_err(|abstain| Rejected::Abstained { abstain })?;
        submit_handoff(d, &resolved, ctx, hosted())
    }

    fn team() -> TargetRef {
        TargetRef::RepoHandoff { repo: repo() }
    }

    fn slow_review() -> Vec<Grounding> {
        ground(GroundingKind::Evidence, "review by the release owner")
    }

    #[test]
    fn a_handoff_goes_to_a_scope_with_a_brief_and_no_edits() {
        let ctx = handoff_ctx();
        let routed =
            route_handoff(&handoff(team(), HandoffOwner::Human, slow_review()), &ctx).unwrap();
        assert_eq!(routed.destination, Destination::RepoScope { repo: repo() });
        assert_eq!(routed.audience, Audience::Team);
        assert_eq!((routed.fit, routed.edits.len()), (None, 0));
        assert_eq!(routed.handoff, Some(brief(HandoffOwner::Human)));
        // A file target is not a handoff, nor a handoff target a file.
        assert_eq!(
            resolve(
                &team(),
                &keys(&["a1", "a2", "b1"]),
                &SinkLedger::default(),
                &ctx,
                hosted()
            ),
            Err(Abstain::ScopeTarget)
        );
        assert_eq!(
            resolve_scope(
                &repo_file(".gitignore"),
                &keys(&["a1", "a2", "b1"]),
                &ctx,
                hosted()
            ),
            Err(Abstain::FileTarget)
        );
        // The brief comes iff the kind is a handoff, alone and filled in.
        let mismatches = [
            ProposalDraft {
                handoff: None,
                ..handoff(team(), HandoffOwner::Human, slow_review())
            },
            ProposalDraft {
                edits: append("x\n"),
                ..handoff(team(), HandoffOwner::Human, slow_review())
            },
        ];
        for d in &mismatches {
            assert_eq!(route_handoff(d, &ctx), Err(Rejected::HandoffBriefMismatch));
        }
        let with_brief = ProposalDraft {
            handoff: Some(brief(HandoffOwner::Human)),
            grounding: ground(GroundingKind::Command, "pnpm install"),
            ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"))
        };
        assert_eq!(
            route(&with_brief, &mut SinkLedger::default(), &ctx),
            Err(Rejected::HandoffBriefMismatch)
        );
        let mut blank = handoff(team(), HandoffOwner::Human, slow_review());
        if let Some(b) = blank.handoff.as_mut() {
            b.recommended_action = " ".into();
        }
        assert_eq!(
            route_handoff(&blank, &ctx),
            Err(Rejected::BlankHandoffField {
                field: "recommended_action".into()
            })
        );
    }

    #[test]
    fn a_handoff_rests_on_facts_its_recipient_can_act_on() {
        let ctx = handoff_ctx();
        let command = ground(GroundingKind::Command, "pnpm enqueue");
        // A coding agent works in the checkout: session evidence alone is not enough.
        assert_eq!(
            route_handoff(
                &handoff(team(), HandoffOwner::CodingAgent, slow_review()),
                &ctx
            ),
            Err(Rejected::NoRepoGrounding)
        );
        let agent = route_handoff(
            &handoff(
                team(),
                HandoffOwner::CodingAgent,
                [slow_review(), command].concat(),
            ),
            &ctx,
        )
        .unwrap();
        assert!(matches!(
            route_handoff(
                &handoff(
                    team(),
                    HandoffOwner::Human,
                    ground(GroundingKind::Evidence, "a database outage")
                ),
                &ctx
            ),
            Err(Rejected::UnverifiedGrounding { .. })
        ));
        // The same brief for someone else is another handoff and another intent.
        let human =
            route_handoff(&handoff(team(), HandoffOwner::Human, slow_review()), &ctx).unwrap();
        assert_ne!(agent.fingerprint, human.fingerprint);
        assert_ne!(agent.intent_key, human.intent_key);
        // Session evidence never goes into a file.
        let rule = ProposalDraft {
            grounding: slow_review(),
            ..draft(ChangeKind::Rule, repo_file("AGENTS.md"), append("x y z\n"))
        };
        assert_eq!(
            route(&rule, &mut SinkLedger::default(), &ctx),
            Err(Rejected::EvidenceGroundingNotAllowed { index: 0 })
        );
    }

    #[test]
    fn a_handoffs_issue_is_its_repository_owner_and_problem() {
        let ctx = handoff_ctx();
        let base =
            route_handoff(&handoff(team(), HandoffOwner::Human, slow_review()), &ctx).unwrap();
        let with = |f: &dyn Fn(&mut HandoffBrief)| {
            let mut d = handoff(team(), HandoffOwner::Human, slow_review());
            if let Some(b) = d.handoff.as_mut() {
                f(b);
            }
            route_handoff(&d, &ctx).unwrap()
        };
        // A reworded brief of the same problem is the same issue, another handoff.
        let reworded = with(&|b| {
            b.title = "Slow reviews".into();
            b.problem = "  prs WAIT two days for a   review!".into();
            b.recommended_action = "Rotate a reviewer each week.".into();
            b.done_condition = "Median time to first review is under a day.".into();
        });
        assert_eq!(reworded.intent_key, base.intent_key);
        assert_ne!(reworded.fingerprint, base.fingerprint);
        // Another problem on the very same evidence is another issue.
        let sibling = with(&|b| b.problem = "Release notes are written by hand.".into());
        assert_eq!(sibling.citations, base.citations);
        assert_ne!(sibling.intent_key, base.intent_key);
        // One owner, one problem, one observable done condition: none is left blank.
        let blank = ProposalDraft {
            handoff: Some(HandoffBrief {
                done_condition: " \n".into(),
                ..brief(HandoffOwner::Human)
            }),
            ..handoff(team(), HandoffOwner::Human, slow_review())
        };
        assert_eq!(
            route_handoff(&blank, &ctx),
            Err(Rejected::BlankHandoffField {
                field: "done_condition".into()
            })
        );
    }

    #[test]
    fn a_dismissed_handoff_holds_for_its_issue_only() {
        let mut ctx = handoff_ctx();
        let grounding = [
            slow_review(),
            ground(GroundingKind::Command, "pnpm enqueue"),
        ]
        .concat();
        let human = handoff(team(), HandoffOwner::Human, grounding.clone());
        let routed = route_handoff(&human, &ctx).unwrap();
        let dismissed = |handoff| DismissedIntent {
            canonical_repo: Some(repo()),
            kind: ChangeKind::Handoff,
            destination: Some(Destination::RepoScope { repo: repo() }),
            pieces: keyset(&["a1", "a2", "b1"]),
            prompts: None,
            handoff: Some(handoff),
        };
        ctx.dismissals = vec![dismissed(DismissedHandoff {
            issue_key: Some(routed.intent_key.clone()),
            fingerprint: Some(Fingerprint("another brief".into())),
        })];
        let reworded = ProposalDraft {
            handoff: Some(HandoffBrief {
                recommended_action: "Rotate a reviewer each week.".into(),
                ..brief(HandoffOwner::Human)
            }),
            ..human.clone()
        };
        assert_eq!(
            route_handoff(&reworded, &ctx),
            Err(Rejected::HandoffDismissed)
        );
        // The same evidence for another owner or another problem is another issue.
        assert!(
            route_handoff(
                &handoff(team(), HandoffOwner::CodingAgent, grounding.clone()),
                &ctx
            )
            .is_ok()
        );
        let sibling = ProposalDraft {
            handoff: Some(HandoffBrief {
                problem: "Release notes are written by hand.".into(),
                ..brief(HandoffOwner::Human)
            }),
            ..human.clone()
        };
        assert!(route_handoff(&sibling, &ctx).is_ok());
        // One dismissed before handoffs had an issue holds for its very brief alone.
        ctx.dismissals = vec![dismissed(DismissedHandoff {
            issue_key: Some(IntentKey("an older topic key".into())),
            fingerprint: Some(routed.fingerprint.clone()),
        })];
        assert_eq!(route_handoff(&human, &ctx), Err(Rejected::HandoffDismissed));
        assert!(route_handoff(&reworded, &ctx).is_ok());
        // A dismissed insight still holds for every kind by its evidence.
        ctx.dismissals = vec![DismissedIntent {
            handoff: None,
            ..dismissed(DismissedHandoff {
                issue_key: None,
                fingerprint: None,
            })
        }];
        assert_eq!(
            route_handoff(&sibling, &ctx),
            Err(Rejected::Abstained {
                abstain: Abstain::Ineligible {
                    reason: IneligibleReason::Dismissed
                }
            })
        );
        // A handoff dismissal says nothing of a file change on the same evidence.
        ctx.dismissals = vec![dismissed(DismissedHandoff {
            issue_key: Some(routed.intent_key),
            fingerprint: None,
        })];
        let setup = ProposalDraft {
            grounding: ground(GroundingKind::Command, "pnpm install"),
            ..draft(ChangeKind::Setup, repo_file(".gitignore"), append("x\n"))
        };
        assert!(route(&setup, &mut SinkLedger::default(), &ctx).is_ok());
    }

    #[test]
    fn a_personal_handoff_is_its_owners_alone_and_for_a_person() {
        let mut ctx = handoff_ctx();
        let mut elsewhere = piece("alice", "2026-12-13", "git@github.com:acme/other.git");
        elsewhere.evidence = "PRs wait two days for a review by the release owner".into();
        ctx.citations.insert(key("a3"), elsewhere);
        if let Some(pieces) = ctx.insights.get_mut(&InsightId("i-1".into())) {
            pieces.insert(key("a3"));
        }
        let mine = TargetRef::PersonalHandoff {
            owner: owner("alice"),
        };
        let alone = |recipient, cited: &[&str]| ProposalDraft {
            citations: keys(cited),
            ..handoff(mine.clone(), recipient, slow_review())
        };
        let routed = route_handoff(&alone(HandoffOwner::Human, &["a1", "a2"]), &ctx).unwrap();
        assert_eq!(
            routed.destination,
            Destination::PersonalScope {
                owner: owner("alice")
            }
        );
        assert_eq!(routed.audience, Audience::Personal);
        // A coding agent needs a repository, and a person's handoff rests on their sessions only.
        assert_eq!(
            route_handoff(&alone(HandoffOwner::CodingAgent, &["a1", "a2"]), &ctx),
            Err(Rejected::CodingAgentNeedsRepo)
        );
        assert_eq!(
            route_handoff(&alone(HandoffOwner::Human, &["a1", "b1"]), &ctx),
            Err(Rejected::Abstained {
                abstain: Abstain::ForeignEvidence
            })
        );
        // The issue is the person's: citing a session of another repository changes nothing, and
        // the team's handoff of the same problem is another issue.
        let recited =
            route_handoff(&alone(HandoffOwner::Human, &["a1", "a2", "a3"]), &ctx).unwrap();
        assert_eq!(recited.intent_key, routed.intent_key);
        let teams =
            route_handoff(&handoff(team(), HandoffOwner::Human, slow_review()), &ctx).unwrap();
        assert_ne!(teams.intent_key, routed.intent_key);
        // Its dismissal holds by that issue, however it is cited, and not for the team's.
        ctx.dismissals = vec![DismissedIntent {
            canonical_repo: None,
            kind: ChangeKind::Handoff,
            destination: Some(Destination::PersonalScope {
                owner: owner("alice"),
            }),
            pieces: keyset(&["a1", "a2"]),
            prompts: None,
            handoff: Some(DismissedHandoff {
                issue_key: Some(routed.intent_key.clone()),
                fingerprint: None,
            }),
        }];
        assert_eq!(
            route_handoff(&alone(HandoffOwner::Human, &["a1", "a2", "a3"]), &ctx),
            Err(Rejected::HandoffDismissed)
        );
        assert!(route_handoff(&handoff(team(), HandoffOwner::Human, slow_review()), &ctx).is_ok());
    }

    #[test]
    fn a_handoffs_issue_ignores_only_the_punctuation_that_ends_a_sentence() {
        let ctx = handoff_ctx();
        let issue = |problem: &str| {
            let mut d = handoff(team(), HandoffOwner::Human, slow_review());
            if let Some(b) = d.handoff.as_mut() {
                b.problem = problem.into();
            }
            route_handoff(&d, &ctx).unwrap().intent_key
        };
        assert_eq!(issue("X fails."), issue("X fails"));
        assert_eq!(issue("X fails?!"), issue("x  fails;"));
        assert_ne!(
            issue("The build breaks in C++"),
            issue("The build breaks in C#")
        );
    }

    #[test]
    fn a_handoff_dismissed_before_done_conditions_holds_for_its_brief() {
        let mut ctx = handoff_ctx();
        let human = handoff(team(), HandoffOwner::Human, slow_review());
        let routed = route_handoff(&human, &ctx).unwrap();
        // The fingerprint a handoff of this brief had before briefs carried a done condition.
        let b = brief(HandoffOwner::Human);
        let legacy_brief =
            String::from_utf8_lossy(&preimage(&[&b.title, &b.problem, &b.recommended_action]))
                .into_owned();
        let legacy = Fingerprint(sha256_hex(&preimage(&[
            &ctx.org.0,
            &ScopeKey::Team.to_string(),
            repo().as_str(),
            &routed.destination.to_string(),
            &variant_name(&ChangeKind::Handoff),
            "human",
            &legacy_brief,
        ])));
        assert_ne!(legacy, routed.fingerprint);
        ctx.dismissals = vec![DismissedIntent {
            canonical_repo: Some(repo()),
            kind: ChangeKind::Handoff,
            destination: Some(Destination::RepoScope { repo: repo() }),
            pieces: keyset(&["a1", "a2", "b1"]),
            prompts: None,
            handoff: Some(DismissedHandoff {
                issue_key: Some(IntentKey("an older topic key".into())),
                fingerprint: Some(legacy),
            }),
        }];
        assert_eq!(route_handoff(&human, &ctx), Err(Rejected::HandoffDismissed));
        let reworded = ProposalDraft {
            handoff: Some(HandoffBrief {
                recommended_action: "Rotate a reviewer each week.".into(),
                ..brief(HandoffOwner::Human)
            }),
            ..human
        };
        assert!(route_handoff(&reworded, &ctx).is_ok());
    }

    /// Alice's sessions on three days of the repository: one insight, or split in two.
    fn three_days_of_alice() -> BatchContext {
        let mut ctx = ctx();
        ctx.citations
            .insert(key("a3"), piece("alice", "2026-12-13", REPO_REMOTE));
        for k in ["a1", "a2", "a3"] {
            if let Some(p) = ctx.citations.get_mut(&key(k)) {
                p.evidence = "The deploy login expired; ran make deploy-login again".into();
            }
        }
        ctx.insights.extend([
            (InsightId("i-a".into()), keyset(&["a1", "a2", "a3"])),
            (InsightId("i-early".into()), keyset(&["a1", "a2"])),
            (InsightId("i-late".into()), keyset(&["a3"])),
        ]);
        // Each time the login had expired: a problem.
        ctx.insight_problems.extend([
            (InsightId("i-a".into()), keyset(&["a1", "a2", "a3"])),
            (InsightId("i-early".into()), keyset(&["a1", "a2"])),
            (InsightId("i-late".into()), keyset(&["a3"])),
        ]);
        ctx
    }

    fn own_skill(change: ChangeKind, name: &str, insights: &[&str]) -> ProposalDraft {
        ProposalDraft {
            citations: keys(&["a1", "a2", "a3"]),
            insight_ids: insights.iter().map(|i| InsightId((*i).into())).collect(),
            grounding: ground(GroundingKind::Command, "make deploy-login"),
            ..draft(
                change,
                TargetRef::PersonalSkill {
                    owner: owner("alice"),
                    name: name.into(),
                },
                append("# Deploy\n\nRun `make deploy-login` first.\n"),
            )
        }
    }

    #[test]
    fn a_new_skill_rests_on_one_insight_seen_on_three_days() {
        let ctx = three_days_of_alice();
        let one = own_skill(ChangeKind::NewSkill, "deploy", &["i-a"]);
        assert!(route(&one, &mut SinkLedger::default(), &ctx).is_ok());
        // Three days of two insights together are no insight that recurred.
        let split = own_skill(ChangeKind::NewSkill, "deploy", &["i-early", "i-late"]);
        assert_eq!(
            route(&split, &mut SinkLedger::default(), &ctx),
            Err(Rejected::NewSkillTooFewDays)
        );
        // A rule needs no such span.
        let rule = ProposalDraft {
            citations: keys(&["a1", "a2"]),
            insight_ids: vec![InsightId("i-early".into())],
            ..draft(
                ChangeKind::Rule,
                TargetRef::PersonalRule {
                    owner: owner("alice"),
                },
                append("Run `make deploy-login` before a release.\n"),
            )
        };
        let rule = ProposalDraft {
            grounding: ground(GroundingKind::Command, "make deploy-login"),
            ..rule
        };
        assert!(route(&rule, &mut SinkLedger::default(), &ctx).is_ok());
    }

    #[test]
    fn a_rule_acts_on_one_insight_with_any_number_of_its_pieces() {
        let ctx = three_days_of_alice();
        let rule = |insights: &[&str], cited: &[&str]| ProposalDraft {
            citations: keys(cited),
            target: TargetRef::PersonalRule {
                owner: owner("alice"),
            },
            edits: append("Run `make deploy-login` before a release.\n"),
            ..own_skill(ChangeKind::Rule, "deploy", insights)
        };
        assert!(
            route(
                &rule(&["i-a"], &["a1", "a2", "a3"]),
                &mut SinkLedger::default(),
                &ctx
            )
            .is_ok()
        );
        // A personal destination is held to it too, and a repeated id is still one insight.
        assert_eq!(
            route(
                &rule(&["i-early", "i-late"], &["a1", "a2", "a3"]),
                &mut SinkLedger::default(),
                &ctx
            ),
            Err(Rejected::RuleOfSeveralInsights { count: 2 })
        );
        assert!(
            route(
                &rule(&["i-early", "i-early"], &["a1", "a2"]),
                &mut SinkLedger::default(),
                &ctx
            )
            .is_ok()
        );
        // A skill may gather the insights of one workflow.
        let skill = own_skill(
            ChangeKind::NewSkill,
            "deploy",
            &["i-a", "i-early", "i-late"],
        );
        assert!(route(&skill, &mut SinkLedger::default(), &ctx).is_ok());
    }

    #[test]
    fn a_rule_or_a_skill_edit_answers_to_a_cited_failure() {
        let mut ctx = ctx();
        // Of i-1's pieces only b1 holds a problem; a1 and a2 hold only tasks.
        ctx.insight_problems = BTreeMap::from([(InsightId("i-1".into()), keyset(&["b1"]))]);
        let skill_edit = || {
            draft(
                ChangeKind::SkillEdit,
                TargetRef::RepoSkill {
                    repo: repo(),
                    skill_path: SKILL.into(),
                },
                vec![Edit::Replace {
                    anchor: "2. Wait for CI.\n".into(),
                    with: "2. Wait for CI.\n3. Run `pnpm enqueue`.\n".into(),
                }],
            )
        };
        assert!(route(&skill_edit(), &mut SinkLedger::default(), &ctx).is_ok());
        // Two people's tasks alone codify a habit that already works.
        let mut tasks_only = ctx.clone();
        tasks_only.insight_problems = BTreeMap::new();
        assert_eq!(
            route(&skill_edit(), &mut SinkLedger::default(), &tasks_only),
            Err(Rejected::NoProblemCited)
        );
        let rule = draft(
            ChangeKind::Rule,
            repo_file("AGENTS.md"),
            append("Run `pnpm enqueue` to merge.\n"),
        );
        assert_eq!(
            route(&rule, &mut SinkLedger::default(), &tasks_only),
            Err(Rejected::NoProblemCited)
        );
        // A problem of an insight the draft does not name does not count.
        tasks_only.insight_problems = BTreeMap::from([(InsightId("i-n".into()), keyset(&["a1"]))]);
        assert_eq!(
            route(&rule, &mut SinkLedger::default(), &tasks_only),
            Err(Rejected::NoProblemCited)
        );
        // A new skill may capture a chore that never failed.
        let mut chores = three_days_of_alice();
        chores.insight_problems = BTreeMap::new();
        assert!(
            route(
                &own_skill(ChangeKind::NewSkill, "deploy", &["i-a"]),
                &mut SinkLedger::default(),
                &chores
            )
            .is_ok()
        );
    }

    #[test]
    fn a_new_personal_skill_never_shadows_its_owners_repository_skill() {
        // A repository scope: the person's uploaded repository skills reach the sink here too.
        let mut ctx = three_days_of_alice();
        if let Some(inventory) = ctx.personal.get_mut(&owner("alice")) {
            inventory.repo_skills = BTreeSet::from(["Deploy".to_owned()]);
        }
        let taken = Abstain::SkillNameTaken {
            name: "deploy".into(),
        };
        for change in [ChangeKind::NewSkill, ChangeKind::SkillEdit] {
            let d = own_skill(change, "deploy", &["i-a"]);
            assert_eq!(
                abstained(route(&d, &mut SinkLedger::default(), &ctx)),
                taken.clone()
            );
        }
        let other = own_skill(ChangeKind::NewSkill, "deploy-login", &["i-a"]);
        assert!(route(&other, &mut SinkLedger::default(), &ctx).is_ok());
    }

    #[test]
    fn a_run_proposes_a_new_skill_name_once_per_repository() {
        let ctx = three_days_of_alice();
        let mut ledger = SinkLedger::default();
        let team = draft(
            ChangeKind::NewSkill,
            TargetRef::RepoSkill {
                repo: repo(),
                skill_path: ".agents/skills/deploy".into(),
            },
            append("# Deploy\n\nRun `pnpm enqueue` first.\n"),
        );
        route(&team, &mut ledger, &ctx).unwrap();
        // The same name for one person of the same repository, in any case.
        let own = own_skill(ChangeKind::NewSkill, "DEPLOY", &["i-a"]);
        assert_eq!(
            route(&own, &mut ledger, &ctx),
            Err(Rejected::SkillAlreadyProposed)
        );
        let other = own_skill(ChangeKind::NewSkill, "deploy-login", &["i-a"]);
        assert!(route(&other, &mut ledger, &ctx).is_ok());
        // And the other way round: a person's new skill first holds the name for the team.
        let mut ledger = SinkLedger::default();
        route(&own, &mut ledger, &ctx).unwrap();
        let team_upper = ProposalDraft {
            target: TargetRef::RepoSkill {
                repo: repo(),
                skill_path: ".agents/skills/Deploy".into(),
            },
            ..team
        };
        assert_eq!(
            route(&team_upper, &mut ledger, &ctx),
            Err(Rejected::SkillAlreadyProposed)
        );
    }
    /// Blame asks about a replace's rewritten lines only, from the newest problem it cites.
    #[test]
    fn later_edit_plans_the_rewritten_lines_against_the_newest_cited_problem() {
        let mut ctx = ctx();
        let replace = ProposalDraft {
            grounding: ground(GroundingKind::Path, ".gitignore"),
            ..draft(
                ChangeKind::Setup,
                repo_file(".gitignore"),
                vec![Edit::Replace {
                    anchor: "dist/\n".into(),
                    with: "build/\n".into(),
                }],
            )
        };
        let plan_of = |d: &ProposalDraft, ctx: &BatchContext| {
            let routed = route(d, &mut SinkLedger::default(), ctx).unwrap();
            crate::later_edit::plan(&routed, ctx).unwrap()
        };
        let line2 = std::num::NonZeroU32::new(2).unwrap();
        assert_eq!(
            plan_of(&replace, &ctx),
            Some(crate::later_edit::BlamePlan {
                evidence_day: Day::try_from("2026-12-14").unwrap(),
                files: vec![crate::later_edit::BlameFile {
                    path: rp(".gitignore"),
                    ranges: vec![crate::fit::LineRange {
                        start: line2,
                        end: line2
                    }],
                }],
            })
        );
        // Only problem pieces date the evidence.
        ctx.insight_problems = BTreeMap::from([(InsightId("i-1".into()), keyset(&["a1"]))]);
        assert_eq!(
            plan_of(&replace, &ctx).map(|p| p.evidence_day),
            Some(Day::try_from("2026-12-10").unwrap())
        );
        let appended = ProposalDraft {
            edits: append(".worktrees/\n"),
            ..replace.clone()
        };
        assert_eq!(plan_of(&appended, &ctx), None);
        ctx.insight_problems = BTreeMap::new();
        assert_eq!(plan_of(&replace, &ctx), None);
    }
}
