//! C1, `diagnose drift`: does landed guidance still hold at a pinned commit?
//!
//! First the passage itself: it must have landed at a commit this checkout's history reaches,
//! and still sit, once, in its file. Only a passage that does is checked against its premises,
//! so absent, reverted or moved guidance can never come out as stale (no ticket for guidance
//! nobody reads). Premises are checked against the commit's objects, never the guidance itself:
//! the passage's own file, every symlink to it, every copy of the passage and every other
//! manifest entry's file are no witness, so a rule cannot certify itself.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;

use nocturne_core::sha256_hex;
use serde::{Deserialize, Serialize};

use super::git::{Checkout, Commit, Resolved, Tree, Walk};
use super::{DiagnoseError, RepoPath};

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct EntryId(pub String);

/// The reviewed manifest of landed guidance.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Manifest {
    pub entries: Vec<Entry>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Entry {
    pub id: EntryId,
    pub repo: String,
    pub branch: String,
    pub owner: String,
    pub path: RepoPath,
    pub landed: Landed,
    /// The passage's exact text: what is looked for in the file.
    pub passage_anchor: String,
    /// The anchor's SHA-256, when the manifest pins it: a hand-edited anchor stops matching.
    #[serde(default)]
    pub passage_hash: Option<String>,
    /// Marked protected: never touched without its owner.
    #[serde(default)]
    pub protected: bool,
    /// Entries this one replaces.
    #[serde(default)]
    pub supersedes: Vec<EntryId>,
    pub premises: Vec<Premise>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum Landed {
    Commit(String),
    /// Guidance kept on a person's device: no commit of this repository records it.
    DeviceState(String),
}

/// What the passage takes for granted, each checkable at a commit (or knowingly not).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Premise {
    PathExists {
        path: String,
    },
    /// A script of exactly this `package.json`, never one of the same name elsewhere.
    PackageScript {
        manifest: String,
        script: String,
    },
    SkillExists {
        path: String,
    },
    TokenInFile {
        path: String,
        token: String,
    },
    /// Something in a repository this checkout is not, such as `website/app`.
    AdjacentRepoRef {
        description: String,
    },
    /// A family of names, such as `release/X.Y`: no single path to check.
    TemplateRef {
        pattern: String,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "verdict", content = "reason", rename_all = "snake_case")]
pub enum Verdict {
    Holds,
    Drifted(String),
    Unknown(String),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct DriftedPremise {
    pub premise: Premise,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "outcome", content = "detail", rename_all = "snake_case")]
pub enum Outcome {
    Valid,
    SurvivingStale(Vec<DriftedPremise>),
    MovedOrAmbiguous,
    Superseded { by: EntryId },
    Absent,
    Reverted { by: Commit },
    Reintroduced,
    Unknown(String),
}

/// Never an action on the file: at most a person to ask.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(tag = "review", rename_all = "snake_case")]
pub enum Review {
    None,
    OwnerReview {
        owner: String,
    },
    /// Protected guidance: only its owner may decide, even about obvious drift.
    ProtectedOwnerReview {
        owner: String,
    },
}

#[derive(Debug, Serialize)]
pub struct EntryReport {
    pub id: EntryId,
    pub path: RepoPath,
    pub owner: String,
    pub outcome: Outcome,
    /// Every premise's verdict; empty when the passage did not survive to be checked.
    pub premises: Vec<PremiseReport>,
    pub review: Review,
}

#[derive(Debug, Serialize)]
pub struct PremiseReport {
    pub premise: Premise,
    #[serde(flatten)]
    pub verdict: Verdict,
}

#[derive(Debug, Serialize)]
pub struct Report {
    pub repo: String,
    pub commit: Commit,
    pub counts: BTreeMap<&'static str, usize>,
    pub entries: Vec<EntryReport>,
}

/// Where a landed passage stands at the pinned commit.
enum Passage {
    /// Once in its file, never gone from it since landing.
    Surviving,
    Gone(Outcome),
}

pub struct Audit<'a> {
    pub checkout: &'a Checkout,
    pub commit: &'a Commit,
    pub repo: &'a str,
}

/// History already read in this run: rules that share a file and a landing share its walk.
#[derive(Default)]
struct Memo {
    texts: BTreeMap<(Commit, RepoPath), Option<String>>,
    walks: BTreeMap<(Commit, Vec<RepoPath>), Vec<Commit>>,
}

impl Memo {
    fn text(
        &mut self,
        checkout: &Checkout,
        commit: &Commit,
        path: &RepoPath,
    ) -> Result<Option<String>, DiagnoseError> {
        let key = (commit.clone(), path.clone());
        if let Some(text) = self.texts.get(&key) {
            return Ok(text.clone());
        }
        let text = checkout.read_at(commit, path)?;
        self.texts.insert(key, text.clone());
        Ok(text)
    }
}

impl Audit<'_> {
    pub fn run(&self, manifest: &Manifest) -> Result<Report, DiagnoseError> {
        let tree = self.checkout.tree(self.commit)?;
        // Only this repository's guidance: the same path in another repository is evidence.
        let mut guidance = BTreeSet::new();
        for entry in manifest.entries.iter().filter(|e| e.repo == self.repo) {
            if let Resolved::File(file) = tree.resolve(self.checkout, &entry.path)? {
                guidance.insert(file);
            }
        }
        let mut memo = Memo::default();
        let mut entries = Vec::new();
        for entry in &manifest.entries {
            entries.push(self.entry(entry, manifest, &tree, &guidance, &mut memo)?);
        }
        entries.sort_by(|a, b| a.id.cmp(&b.id));
        let mut counts = BTreeMap::new();
        for e in &entries {
            *counts.entry(outcome_name(&e.outcome)).or_default() += 1;
        }
        Ok(Report {
            repo: self.repo.to_owned(),
            commit: self.commit.clone(),
            counts,
            entries,
        })
    }

    fn entry(
        &self,
        entry: &Entry,
        manifest: &Manifest,
        tree: &Tree,
        guidance: &BTreeSet<RepoPath>,
        memo: &mut Memo,
    ) -> Result<EntryReport, DiagnoseError> {
        let report = |outcome, premises| EntryReport {
            id: entry.id.clone(),
            path: entry.path.clone(),
            owner: entry.owner.clone(),
            review: review(entry, &outcome),
            outcome,
            premises,
        };
        match self.passage(entry, manifest, tree, memo)? {
            Passage::Gone(outcome) => Ok(report(outcome, Vec::new())),
            Passage::Surviving => {
                let checker = Witnesses {
                    checkout: self.checkout,
                    tree,
                    guidance,
                    anchor: &entry.passage_anchor,
                };
                let mut premises = Vec::new();
                for premise in &entry.premises {
                    premises.push(PremiseReport {
                        premise: premise.clone(),
                        verdict: checker.check(premise)?,
                    });
                }
                Ok(report(judge(&premises), premises))
            }
        }
    }

    fn passage(
        &self,
        entry: &Entry,
        manifest: &Manifest,
        tree: &Tree,
        memo: &mut Memo,
    ) -> Result<Passage, DiagnoseError> {
        let landed = match self.landing(entry, memo)? {
            Ok(landed) => landed,
            Err(why) => return Ok(Passage::Gone(Outcome::Unknown(why.to_owned()))),
        };
        let anchor = entry.passage_anchor.as_str();
        let in_file = self
            .checkout
            .read(tree, &entry.path)?
            .map_or(0, |text| text.matches(anchor).count());
        Ok(match in_file {
            1 => match self.removed_since(entry, &landed, tree, memo)? {
                true => Passage::Gone(Outcome::Reintroduced),
                false => Passage::Surviving,
            },
            0 => {
                let elsewhere = self.checkout.files_containing(self.commit, tree, anchor)?;
                match elsewhere.is_empty() {
                    true => Passage::Gone(self.why_absent(entry, manifest, &landed, tree, memo)?),
                    false => Passage::Gone(Outcome::MovedOrAmbiguous),
                }
            }
            _ => Passage::Gone(Outcome::MovedOrAmbiguous),
        })
    }

    /// The commit the entry's passage landed at, if its provenance checks out: this
    /// repository, a pinned anchor, a full commit id (a ref would move) the pin's history
    /// reaches, and the passage in its file there.
    fn landing(
        &self,
        entry: &Entry,
        memo: &mut Memo,
    ) -> Result<Result<Commit, &'static str>, DiagnoseError> {
        if entry.repo != self.repo {
            return Ok(Err(
                "the entry is for another repository than this checkout",
            ));
        }
        let anchor = entry.passage_anchor.as_str();
        if anchor.trim().is_empty() {
            return Ok(Err("the passage anchor is empty"));
        }
        if let Some(hash) = &entry.passage_hash
            && !hash.eq_ignore_ascii_case(&sha256_hex(anchor.as_bytes()))
        {
            return Ok(Err("the passage hash does not match its anchor"));
        }
        let landed = match &entry.landed {
            Landed::DeviceState(_) => {
                return Ok(Err(
                    "landed as device state: no commit of this repository records it",
                ));
            }
            Landed::Commit(rev) => match self.checkout.commit(rev) {
                Some(landed) if landed.as_str().eq_ignore_ascii_case(rev) => landed,
                Some(_) => {
                    return Ok(Err(
                        "the landing is a ref or short id, not a full commit id",
                    ));
                }
                None => return Ok(Err("the landed commit is not in this checkout")),
            },
        };
        if !self.checkout.is_ancestor(&landed, self.commit)? {
            return Ok(Err(
                "the landed commit is not reachable from the pinned commit",
            ));
        }
        let there = memo
            .text(self.checkout, &landed, &entry.path)?
            .is_some_and(|text| text.contains(anchor));
        Ok(match there {
            true => Ok(landed),
            false => Err("the passage is not in its file at the landed commit"),
        })
    }

    /// Whether some commit descending from the landing had the passage out of its file, as
    /// that commit's own tree resolves the entry's path (an alias's target is followed there).
    fn removed_since(
        &self,
        entry: &Entry,
        landed: &Commit,
        tree: &Tree,
        memo: &mut Memo,
    ) -> Result<bool, DiagnoseError> {
        let mut paths = vec![entry.path.clone()];
        if let Resolved::File(file) = tree.resolve(self.checkout, &entry.path)?
            && file != entry.path
        {
            paths.push(file);
        }
        let key = (landed.clone(), paths.clone());
        let walk = match memo.walks.get(&key) {
            Some(walk) => walk.clone(),
            None => {
                let refs: Vec<&RepoPath> = paths.iter().collect();
                let walk = self
                    .checkout
                    .changes(landed, self.commit, &refs, Walk::Descendants)?;
                memo.walks.insert(key, walk.clone());
                walk
            }
        };
        for commit in &walk {
            let kept = memo
                .text(self.checkout, commit, &entry.path)?
                .is_some_and(|text| text.contains(&entry.passage_anchor));
            if !kept {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// A revert names the landing commit; a superseding entry of this repository, itself
    /// landed and present at the pin, names this one. Neither: absent.
    fn why_absent(
        &self,
        entry: &Entry,
        manifest: &Manifest,
        landed: &Commit,
        tree: &Tree,
        memo: &mut Memo,
    ) -> Result<Outcome, DiagnoseError> {
        if let Some(by) = self.checkout.revert_of(landed, self.commit)? {
            return Ok(Outcome::Reverted { by });
        }
        let mut successors: Vec<&Entry> = manifest
            .entries
            .iter()
            .filter(|e| e.supersedes.contains(&entry.id))
            .collect();
        successors.sort_by(|a, b| a.id.cmp(&b.id));
        for successor in successors {
            let present = self
                .checkout
                .read(tree, &successor.path)?
                .is_some_and(|text| text.contains(&successor.passage_anchor));
            if present && self.landing(successor, memo)?.is_ok() {
                return Ok(Outcome::Superseded {
                    by: successor.id.clone(),
                });
            }
        }
        Ok(Outcome::Absent)
    }
}

/// Any drifted premise makes the passage stale; otherwise one unknown makes it unknown: a
/// premise nobody could check never counts as holding.
fn judge(premises: &[PremiseReport]) -> Outcome {
    let drifted: Vec<DriftedPremise> = premises
        .iter()
        .filter_map(|p| match &p.verdict {
            Verdict::Drifted(reason) => Some(DriftedPremise {
                premise: p.premise.clone(),
                reason: reason.clone(),
            }),
            _ => None,
        })
        .collect();
    let unknown = premises
        .iter()
        .filter(|p| matches!(p.verdict, Verdict::Unknown(_)))
        .count();
    match (drifted.is_empty(), unknown) {
        (false, _) => Outcome::SurvivingStale(drifted),
        (true, 0) => Outcome::Valid,
        (true, n) => Outcome::Unknown(format!("{n} premise(s) could not be checked")),
    }
}

fn review(entry: &Entry, outcome: &Outcome) -> Review {
    let owner = entry.owner.clone();
    match (outcome, entry.protected) {
        (Outcome::SurvivingStale(_), true) => Review::ProtectedOwnerReview { owner },
        (Outcome::SurvivingStale(_), false) => Review::OwnerReview { owner },
        _ => Review::None,
    }
}

pub fn outcome_name(outcome: &Outcome) -> &'static str {
    match outcome {
        Outcome::Valid => "valid",
        Outcome::SurvivingStale(_) => "surviving_stale",
        Outcome::MovedOrAmbiguous => "moved_or_ambiguous",
        Outcome::Superseded { .. } => "superseded",
        Outcome::Absent => "absent",
        Outcome::Reverted { .. } => "reverted",
        Outcome::Reintroduced => "reintroduced",
        Outcome::Unknown(_) => "unknown",
    }
}

/// The files a premise may be checked against: everything at the commit but the guidance —
/// every entry's file once symlinks are followed, and any file holding this passage (a copy).
struct Witnesses<'a> {
    checkout: &'a Checkout,
    tree: &'a Tree,
    guidance: &'a BTreeSet<RepoPath>,
    anchor: &'a str,
}

const SELF_WITNESS: &str = "the only witness is the guidance itself";

impl Witnesses<'_> {
    fn check(&self, premise: &Premise) -> Result<Verdict, DiagnoseError> {
        let unknown = |why: &str| Ok(Verdict::Unknown(why.to_owned()));
        match premise {
            Premise::AdjacentRepoRef { .. } => {
                unknown("names another repository, not checked out at a pinned commit")
            }
            Premise::TemplateRef { .. } => unknown("a template names no single path to check"),
            Premise::PathExists { path } => self.path_exists(path),
            Premise::SkillExists { path } => {
                let skill = match path.trim_end_matches('/') {
                    p if p == "SKILL.md" || p.ends_with("/SKILL.md") => p.to_owned(),
                    p => format!("{p}/SKILL.md"),
                };
                self.file(&skill, |_| Verdict::Holds)
            }
            Premise::TokenInFile { token, .. } if token.is_empty() => {
                unknown("an empty token is in every file: it witnesses nothing")
            }
            Premise::TokenInFile { path, token } => {
                self.file(path, |text| match text.contains(token.as_str()) {
                    true => Verdict::Holds,
                    false => Verdict::Drifted(format!("{path} no longer mentions {token:?}")),
                })
            }
            Premise::PackageScript { manifest, script } => {
                if manifest.rsplit('/').next() != Some("package.json") {
                    return unknown("the manifest is not a package.json");
                }
                self.file(manifest, |text| package_script(text, manifest, script))
            }
        }
    }

    /// The resolved file's text if it may witness: neither guidance nor a copy of the passage.
    fn witness(&self, file: &RepoPath) -> Result<Option<String>, DiagnoseError> {
        if self.guidance.contains(file) {
            return Ok(None);
        }
        Ok(self
            .checkout
            .read(self.tree, file)?
            .filter(|text| !text.contains(self.anchor)))
    }

    fn path_exists(&self, raw: &str) -> Result<Verdict, DiagnoseError> {
        let Ok(path) = RepoPath::try_from(raw.trim_end_matches('/').to_owned()) else {
            return Ok(Verdict::Unknown("the path leaves the repository".into()));
        };
        Ok(match self.tree.resolve(self.checkout, &path)? {
            Resolved::Escapes => {
                Verdict::Unknown("a symlink on the path leaves the repository".into())
            }
            Resolved::Missing => Verdict::Drifted(format!("{path} does not exist")),
            Resolved::File(file) => match self.witness(&file)? {
                Some(_) => Verdict::Holds,
                None => Verdict::Unknown(SELF_WITNESS.into()),
            },
            Resolved::Dir(dir) => match self.independent_file_under(&dir)? {
                true => Verdict::Holds,
                false => Verdict::Unknown(SELF_WITNESS.into()),
            },
        })
    }

    /// Whether the folder holds a file that may witness once its symlinks are followed: an
    /// alias or copy of the rule in a folder of its own is no witness to the folder.
    fn independent_file_under(&self, dir: &RepoPath) -> Result<bool, DiagnoseError> {
        for path in self.tree.files_under(dir) {
            if let Resolved::File(file) = self.tree.resolve(self.checkout, path)?
                && self.witness(&file)?.is_some()
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `judge` on the text of the regular file `raw` names, unless that file is guidance.
    fn file(
        &self,
        raw: &str,
        judge: impl FnOnce(&str) -> Verdict,
    ) -> Result<Verdict, DiagnoseError> {
        let Ok(path) = RepoPath::try_from(raw.to_owned()) else {
            return Ok(Verdict::Unknown("the path leaves the repository".into()));
        };
        Ok(match self.tree.resolve(self.checkout, &path)? {
            Resolved::Escapes => {
                Verdict::Unknown("a symlink on the path leaves the repository".into())
            }
            Resolved::Missing => Verdict::Drifted(format!("{path} does not exist")),
            Resolved::Dir(_) => Verdict::Drifted(format!("{path} is a folder, not a file")),
            Resolved::File(file) => match self.witness(&file)? {
                Some(text) => judge(&text),
                None => Verdict::Unknown(SELF_WITNESS.into()),
            },
        })
    }
}

fn package_script(text: &str, manifest: &str, script: &str) -> Verdict {
    let Ok(json) = serde_json::from_str::<serde_json::Value>(text) else {
        return Verdict::Unknown(format!("{manifest} is not valid JSON"));
    };
    match json.get("scripts").and_then(|s| s.get(script)) {
        Some(serde_json::Value::String(_)) => Verdict::Holds,
        _ => Verdict::Drifted(format!("{manifest} has no script {script:?}")),
    }
}

pub fn markdown(report: &Report) -> String {
    let mut md = format!(
        "# Landed-guidance drift\n\n{} at `{}`\n\n",
        report.repo,
        report.commit.as_str()
    );
    for (name, n) in &report.counts {
        let _ = writeln!(md, "- {name}: {n}");
    }
    for e in &report.entries {
        let _ = write!(
            md,
            "\n## {} — {}\n\n`{}` (owner {})\n",
            e.id.0,
            outcome_name(&e.outcome),
            e.path,
            e.owner
        );
        match &e.review {
            Review::None => {}
            Review::OwnerReview { owner } => {
                let _ = writeln!(md, "\nNeeds review by its owner, {owner}.");
            }
            Review::ProtectedOwnerReview { owner } => {
                let _ = writeln!(md, "\nProtected: only its owner, {owner}, may change it.");
            }
        }
        match &e.outcome {
            Outcome::Unknown(why) => {
                let _ = writeln!(md, "\n{why}");
            }
            Outcome::Superseded { by } => {
                let _ = writeln!(md, "\nSuperseded by {}", by.0);
            }
            Outcome::Reverted { by } => {
                let _ = writeln!(md, "\nReverted by `{}`", by.as_str());
            }
            _ => {}
        }
        for p in &e.premises {
            let verdict = match &p.verdict {
                Verdict::Holds => "holds".to_owned(),
                Verdict::Drifted(why) => format!("drifted: {why}"),
                Verdict::Unknown(why) => format!("unknown: {why}"),
            };
            let premise = serde_json::to_string(&p.premise).unwrap_or_default();
            let _ = writeln!(md, "- `{premise}` — {verdict}");
        }
    }
    md
}

#[cfg(test)]
mod tests {
    use super::super::git::fixture::Repo;
    use super::*;

    const RULE: &str = "Run `pnpm check:lint` in platform before pushing.";
    const REPO: &str = "github.com/acme/widgets";

    fn entry(id: &str, path: &str, landed: &str, premises: serde_json::Value) -> serde_json::Value {
        serde_json::json!({
            "id": id, "repo": REPO, "branch": "main", "owner": "owner-1",
            "path": path, "landed": {"commit": landed},
            "passage_anchor": RULE, "premises": premises,
        })
    }

    fn audit(repo: &Repo, entries: Vec<serde_json::Value>) -> Report {
        let manifest: Manifest =
            serde_json::from_value(serde_json::json!({ "entries": entries })).unwrap();
        let checkout = Checkout::open(repo.path()).unwrap();
        let commit = checkout.commit("HEAD").unwrap();
        Audit {
            checkout: &checkout,
            commit: &commit,
            repo: REPO,
        }
        .run(&manifest)
        .unwrap()
    }

    fn only(report: &Report) -> &EntryReport {
        assert_eq!(report.entries.len(), 1);
        &report.entries[0]
    }

    /// A repo whose AGENTS.md carries the rule and whose platform package has the script.
    fn seeded() -> (Repo, String) {
        let repo = Repo::new();
        repo.write("AGENTS.md", &format!("# Rules\n\n{RULE}\n"));
        repo.write(
            "platform/package.json",
            r#"{"scripts":{"check:lint":"eslint ."}}"#,
        );
        let landed = repo.commit("land the rule", "2025-02-01");
        (repo, landed)
    }

    #[test]
    fn a_surviving_passage_whose_premise_drifted_is_stale_and_goes_to_its_owner() {
        let (repo, landed) = seeded();
        repo.write(
            "platform/package.json",
            r#"{"scripts":{"lint":"eslint ."}}"#,
        );
        repo.commit("rename the script", "2025-02-03");
        let premises = serde_json::json!([
            {"kind": "package_script", "manifest": "platform/package.json", "script": "check:lint"}
        ]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premises)]);
        let e = only(&report);
        assert!(matches!(&e.outcome, Outcome::SurvivingStale(d) if d.len() == 1));
        assert_eq!(
            e.review,
            Review::OwnerReview {
                owner: "owner-1".into()
            }
        );
    }

    #[test]
    fn a_protected_stale_passage_is_for_its_owner_only() {
        let (repo, landed) = seeded();
        repo.remove("platform/package.json");
        repo.commit("drop the package", "2025-02-03");
        let mut e = entry(
            "r1",
            "AGENTS.md",
            &landed,
            serde_json::json!([{"kind": "path_exists", "path": "platform/package.json"}]),
        );
        e["protected"] = true.into();
        let report = audit(&repo, vec![e]);
        assert!(matches!(
            only(&report).review,
            Review::ProtectedOwnerReview { .. }
        ));
    }

    #[test]
    fn every_premise_holding_is_valid() {
        let (repo, landed) = seeded();
        let premises = serde_json::json!([
            {"kind": "package_script", "manifest": "platform/package.json", "script": "check:lint"},
            {"kind": "path_exists", "path": "platform"},
            {"kind": "token_in_file", "path": "platform/package.json", "token": "eslint"},
        ]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premises)]);
        assert_eq!(only(&report).outcome, Outcome::Valid);
    }

    #[test]
    fn a_bare_script_in_another_package_does_not_satisfy_the_declared_manifest() {
        let (repo, landed) = seeded();
        repo.write("platform/package.json", r#"{"scripts":{}}"#);
        repo.write(
            "website/package.json",
            r#"{"scripts":{"check:lint":"eslint ."}}"#,
        );
        repo.commit("move the script to another package", "2025-02-03");
        let premises = serde_json::json!([
            {"kind": "package_script", "manifest": "platform/package.json", "script": "check:lint"}
        ]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premises)]);
        assert!(matches!(only(&report).outcome, Outcome::SurvivingStale(_)));
    }

    #[test]
    fn a_rule_cannot_certify_itself_through_its_file_an_alias_or_a_copy() {
        let (repo, landed) = seeded();
        repo.link("CLAUDE.md", "AGENTS.md");
        repo.write(
            ".agents/skills/lint/SKILL.md",
            &format!("{RULE}\npnpm check:lint\n"),
        );
        repo.commit("alias and copy", "2025-02-03");
        for premise in [
            serde_json::json!({"kind": "token_in_file", "path": "AGENTS.md", "token": "pnpm check:lint"}),
            serde_json::json!({"kind": "token_in_file", "path": "CLAUDE.md", "token": "pnpm check:lint"}),
            serde_json::json!({"kind": "token_in_file", "path": ".agents/skills/lint/SKILL.md", "token": "pnpm check:lint"}),
            serde_json::json!({"kind": "path_exists", "path": "CLAUDE.md"}),
            serde_json::json!({"kind": "skill_exists", "path": ".agents/skills/lint"}),
        ] {
            let report = audit(
                &repo,
                vec![entry(
                    "r1",
                    "AGENTS.md",
                    &landed,
                    serde_json::json!([premise]),
                )],
            );
            let e = only(&report);
            assert!(matches!(e.outcome, Outcome::Unknown(_)), "{premise}");
            assert_eq!(
                e.premises[0].verdict,
                Verdict::Unknown(SELF_WITNESS.into()),
                "{premise}"
            );
        }
    }

    #[test]
    fn another_entrys_guidance_is_no_witness_either() {
        let (repo, landed) = seeded();
        repo.write("docs/RULES.md", "pnpm check:lint is the lint gate\n");
        let second = repo.commit("second rule", "2025-02-03");
        let mut other = entry("r2", "docs/RULES.md", &second, serde_json::json!([]));
        other["passage_anchor"] = "pnpm check:lint is the lint gate".into();
        let report = audit(
            &repo,
            vec![
                entry(
                    "r1",
                    "AGENTS.md",
                    &landed,
                    serde_json::json!([{"kind": "token_in_file", "path": "docs/RULES.md", "token": "check:lint"}]),
                ),
                other,
            ],
        );
        assert!(matches!(report.entries[0].outcome, Outcome::Unknown(_)));
    }

    #[test]
    fn adjacent_repositories_and_templates_are_unknown_never_valid() {
        let (repo, landed) = seeded();
        let premises = serde_json::json!([
            {"kind": "path_exists", "path": "platform"},
            {"kind": "adjacent_repo_ref", "description": "website/app"},
            {"kind": "template_ref", "pattern": "release/X.Y"},
        ]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premises)]);
        let e = only(&report);
        assert!(matches!(e.outcome, Outcome::Unknown(_)));
        assert_eq!(e.premises[0].verdict, Verdict::Holds);
        assert!(matches!(e.premises[1].verdict, Verdict::Unknown(_)));
        assert!(matches!(e.premises[2].verdict, Verdict::Unknown(_)));
        assert_eq!(e.review, Review::None);
    }

    #[test]
    fn absent_guidance_is_never_stale() {
        let (repo, landed) = seeded();
        repo.write("AGENTS.md", "# Rules\n");
        repo.remove("platform/package.json");
        repo.commit("drop the rule and the package", "2025-02-03");
        let premises =
            serde_json::json!([{"kind": "path_exists", "path": "platform/package.json"}]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premises)]);
        let e = only(&report);
        assert_eq!(e.outcome, Outcome::Absent);
        assert!(e.premises.is_empty());
        assert_eq!(e.review, Review::None);
    }

    #[test]
    fn a_reverted_landing_is_reverted() {
        let (repo, landed) = seeded();
        repo.git(&["revert", "--no-edit", &landed], "2025-02-03");
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &landed, serde_json::json!([]))],
        );
        assert!(matches!(only(&report).outcome, Outcome::Reverted { .. }));
    }

    #[test]
    fn a_passage_that_moved_or_repeats_is_moved_or_ambiguous() {
        let (repo, landed) = seeded();
        repo.write("AGENTS.md", "# Rules\n");
        repo.write("docs/rules.md", &format!("{RULE}\n"));
        repo.commit("move", "2025-02-03");
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &landed, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::MovedOrAmbiguous);

        let (repo, landed) = seeded();
        repo.write("AGENTS.md", &format!("{RULE}\n{RULE}\n"));
        repo.commit("twice", "2025-02-03");
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &landed, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::MovedOrAmbiguous);
    }

    #[test]
    fn a_passage_removed_and_added_back_is_reintroduced() {
        let (repo, landed) = seeded();
        repo.write("AGENTS.md", "# Rules\n");
        repo.commit("drop", "2025-02-03");
        repo.write("AGENTS.md", &format!("# Rules\n\n{RULE}\n"));
        repo.commit("add back", "2025-02-04");
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &landed, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::Reintroduced);
    }

    #[test]
    fn a_superseded_passage_names_its_successor() {
        let (repo, landed) = seeded();
        repo.write("AGENTS.md", "# Rules\n\nLint with `pnpm lint`.\n");
        let next = repo.commit("replace", "2025-02-03");
        let mut successor = entry("r2", "AGENTS.md", &next, serde_json::json!([]));
        successor["passage_anchor"] = "Lint with `pnpm lint`.".into();
        successor["supersedes"] = serde_json::json!(["r1"]);
        let report = audit(
            &repo,
            vec![
                entry("r1", "AGENTS.md", &landed, serde_json::json!([])),
                successor,
            ],
        );
        assert_eq!(
            report.entries[0].outcome,
            Outcome::Superseded {
                by: EntryId("r2".into())
            }
        );
    }

    #[test]
    fn missing_provenance_is_unknown() {
        let (repo, landed) = seeded();
        let mut device = entry("r1", "AGENTS.md", &landed, serde_json::json!([]));
        device["landed"] = serde_json::json!({"device_state": "laptop"});
        let mut nowhere = entry("r2", "AGENTS.md", &"0".repeat(40), serde_json::json!([]));
        nowhere["passage_anchor"] = RULE.into();
        let mut wrong_hash = entry("r3", "AGENTS.md", &landed, serde_json::json!([]));
        wrong_hash["passage_hash"] = "00".into();
        let mut other_repo = entry("r4", "AGENTS.md", &landed, serde_json::json!([]));
        other_repo["repo"] = "github.com/acme/other".into();
        let report = audit(&repo, vec![device, nowhere, wrong_hash, other_repo]);
        assert!(
            report
                .entries
                .iter()
                .all(|e| matches!(e.outcome, Outcome::Unknown(_)))
        );
    }

    #[test]
    fn a_landing_off_the_pinned_history_is_unknown() {
        let (repo, _) = seeded();
        repo.git(&["checkout", "-q", "-b", "side"], "2025-02-02");
        repo.write("AGENTS.md", &format!("# Side\n\n{RULE}\n"));
        let side = repo.commit("side landing", "2025-02-02");
        repo.git(&["checkout", "-q", "main"], "2025-02-02");
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &side, serde_json::json!([]))],
        );
        assert!(matches!(only(&report).outcome, Outcome::Unknown(_)));
    }

    #[test]
    fn the_report_is_the_same_on_every_run() {
        let (repo, landed) = seeded();
        let premises = serde_json::json!([{"kind": "path_exists", "path": "platform"}]);
        let run = || {
            let report = audit(
                &repo,
                vec![entry("r1", "AGENTS.md", &landed, premises.clone())],
            );
            (serde_json::to_string(&report).unwrap(), markdown(&report))
        };
        assert_eq!(run(), run());
    }

    #[test]
    fn a_binary_copy_of_the_rule_is_no_witness() {
        let (repo, landed) = seeded();
        repo.write("docs/rule.bin", &format!("\0{RULE}\npnpm check:lint\n"));
        repo.commit("binary copy", "2025-02-03");
        let premise = serde_json::json!([{"kind": "token_in_file", "path": "docs/rule.bin", "token": "check:lint"}]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premise)]);
        assert_eq!(
            only(&report).premises[0].verdict,
            Verdict::Unknown(SELF_WITNESS.into())
        );
    }

    #[test]
    fn a_folder_holding_only_an_alias_of_the_rule_is_no_witness() {
        let (repo, landed) = seeded();
        repo.link("rules/alias.md", "../AGENTS.md");
        repo.commit("alias folder", "2025-02-03");
        let premise = serde_json::json!([{"kind": "path_exists", "path": "rules"}]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premise)]);
        assert_eq!(
            only(&report).premises[0].verdict,
            Verdict::Unknown(SELF_WITNESS.into())
        );
    }

    #[test]
    fn a_passage_removed_and_restored_behind_an_alias_is_reintroduced() {
        let (repo, _) = seeded();
        repo.link("CLAUDE.md", "AGENTS.md");
        let landed = repo.commit("alias", "2025-02-02");
        repo.write("AGENTS.md", "# Rules\n");
        repo.commit("drop", "2025-02-03");
        repo.write("AGENTS.md", &format!("# Rules\n\n{RULE}\n"));
        repo.commit("restore", "2025-02-04");
        let report = audit(
            &repo,
            vec![entry("r1", "CLAUDE.md", &landed, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::Reintroduced);
    }

    #[test]
    fn a_side_branch_forked_before_landing_is_no_removal() {
        // The merge keeps both edits, so history walks the side branch too: its commit never
        // had the rule, yet it is no removal of a rule that landed after it forked.
        let filler = "a\nb\nc\nd\ne\nf\n";
        let repo = Repo::new();
        repo.write("AGENTS.md", &format!("# Rules\n\n{filler}end\n"));
        repo.commit("base", "2025-01-30");
        repo.git(&["checkout", "-q", "-b", "side"], "2025-01-31");
        repo.write("AGENTS.md", &format!("# Rules\n\n{filler}side end\n"));
        repo.commit("side edit", "2025-01-31");
        repo.git(&["checkout", "-q", "main"], "2025-02-01");
        repo.write("AGENTS.md", &format!("# Rules\n\n{RULE}\n\n{filler}end\n"));
        let landed = repo.commit("land", "2025-02-01");
        repo.git(&["merge", "-q", "--no-edit", "side"], "2025-02-02");
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &landed, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::Valid);
    }

    #[test]
    fn a_successor_that_has_not_landed_does_not_supersede() {
        let (repo, landed) = seeded();
        repo.write("AGENTS.md", "# Rules\n");
        let gone = repo.commit("drop", "2025-02-03");
        let mut successor = entry("r2", "AGENTS.md", &gone, serde_json::json!([]));
        successor["passage_anchor"] = "Lint with `pnpm lint`.".into();
        successor["supersedes"] = serde_json::json!(["r1"]);
        let report = audit(
            &repo,
            vec![
                entry("r1", "AGENTS.md", &landed, serde_json::json!([])),
                successor,
            ],
        );
        assert_eq!(report.entries[0].outcome, Outcome::Absent);
    }

    #[test]
    fn a_landing_named_by_a_ref_or_short_id_is_unknown() {
        let (repo, landed) = seeded();
        for rev in ["HEAD", &landed[..12]] {
            let report = audit(
                &repo,
                vec![entry("r1", "AGENTS.md", rev, serde_json::json!([]))],
            );
            assert!(
                matches!(only(&report).outcome, Outcome::Unknown(_)),
                "{rev}"
            );
        }
        let upper = landed.to_uppercase();
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &upper, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::Valid);
    }

    #[test]
    fn an_alias_deleted_and_restored_is_reintroduced() {
        let (repo, _) = seeded();
        repo.link("CLAUDE.md", "AGENTS.md");
        let landed = repo.commit("alias", "2025-02-02");
        repo.remove("CLAUDE.md");
        repo.commit("drop alias", "2025-02-03");
        repo.link("CLAUDE.md", "AGENTS.md");
        repo.commit("restore alias", "2025-02-04");
        let report = audit(
            &repo,
            vec![entry("r1", "CLAUDE.md", &landed, serde_json::json!([]))],
        );
        assert_eq!(only(&report).outcome, Outcome::Reintroduced);
    }

    #[test]
    fn guidance_of_another_repository_is_evidence_here() {
        let (repo, landed) = seeded();
        repo.write("docs/RULES.md", "check:lint\n");
        repo.commit("docs", "2025-02-03");
        let mut elsewhere = entry("r2", "docs/RULES.md", &landed, serde_json::json!([]));
        elsewhere["repo"] = "github.com/acme/other".into();
        let premise = serde_json::json!([{"kind": "token_in_file", "path": "docs/RULES.md", "token": "check:lint"}]);
        let report = audit(
            &repo,
            vec![entry("r1", "AGENTS.md", &landed, premise), elsewhere],
        );
        assert_eq!(report.entries[0].outcome, Outcome::Valid);
    }

    #[test]
    fn an_empty_token_witnesses_nothing() {
        let (repo, landed) = seeded();
        let premise = serde_json::json!([{"kind": "token_in_file", "path": "platform/package.json", "token": ""}]);
        let report = audit(&repo, vec![entry("r1", "AGENTS.md", &landed, premise)]);
        assert!(matches!(only(&report).outcome, Outcome::Unknown(_)));
    }
}
