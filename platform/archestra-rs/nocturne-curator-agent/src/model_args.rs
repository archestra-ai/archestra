//! The host tools' arguments as models send them, normalized into the strict IPC types.
//!
//! A tool schema cannot say "one selector, chosen by `kind`" to every provider, so the target is
//! advertised flat and models pad the selectors they do not use with `""` or `null`. Padding is
//! accepted here, once, at the model boundary; the host only ever sees the compact tagged form.

use serde::Deserialize;

use crate::ipc::{
    Change, EditPart, FileEdits, Grounding, HandoffBrief, InsightId, PieceKey, Removal,
    RemovalReason, ResolveTargetArgs, SkillReference, SubmitProposalArgs, TargetRef,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
enum TargetKind {
    RepoFile,
    RepoSkill,
    PersonalSettings,
    PersonalSkill,
    PersonalRule,
    RepoHandoff,
    PersonalHandoff,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Selector {
    RelPath,
    SkillPath,
    Path,
    Name,
}

impl Selector {
    fn key(self) -> &'static str {
        match self {
            Selector::RelPath => "rel_path",
            Selector::SkillPath => "skill_path",
            Selector::Path => "path",
            Selector::Name => "name",
        }
    }
}

impl TargetKind {
    fn selector(self) -> Option<Selector> {
        match self {
            TargetKind::RepoFile => Some(Selector::RelPath),
            TargetKind::RepoSkill => Some(Selector::SkillPath),
            TargetKind::PersonalSettings => Some(Selector::Path),
            TargetKind::PersonalSkill => Some(Selector::Name),
            TargetKind::PersonalRule | TargetKind::RepoHandoff | TargetKind::PersonalHandoff => {
                None
            }
        }
    }
}

/// The flat target a model sends: `kind` and every selector, the unused ones blank or `null`.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModelTargetRef {
    kind: TargetKind,
    #[serde(default)]
    rel_path: Option<String>,
    #[serde(default)]
    skill_path: Option<String>,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    name: Option<String>,
}

impl TryFrom<ModelTargetRef> for TargetRef {
    type Error = String;

    fn try_from(raw: ModelTargetRef) -> Result<Self, Self::Error> {
        let given = [
            (Selector::RelPath, raw.rel_path),
            (Selector::SkillPath, raw.skill_path),
            (Selector::Path, raw.path),
            (Selector::Name, raw.name),
        ]
        .into_iter()
        .filter_map(|(selector, value)| {
            // Blankness decides padding; a value that counts keeps its exact bytes.
            value
                .filter(|value| !blank(value))
                .map(|value| (selector, value))
        });
        let wanted = raw.kind.selector();
        let mut chosen = None;
        for (selector, value) in given {
            match Some(selector) == wanted {
                true => chosen = Some(value),
                false => {
                    return Err(format!(
                        "target {}: {} does not belong to this kind; leave it empty",
                        kind_name(raw.kind),
                        selector.key()
                    ));
                }
            }
        }
        match (raw.kind, chosen) {
            (TargetKind::RepoFile, Some(rel_path)) => Ok(TargetRef::RepoFile { rel_path }),
            (TargetKind::RepoSkill, Some(skill_path)) => Ok(TargetRef::RepoSkill { skill_path }),
            (TargetKind::PersonalSettings, Some(path)) => Ok(TargetRef::PersonalSettings { path }),
            (TargetKind::PersonalSkill, Some(name)) => Ok(TargetRef::PersonalSkill { name }),
            (TargetKind::PersonalRule, _) => Ok(TargetRef::PersonalRule),
            (TargetKind::RepoHandoff, _) => Ok(TargetRef::RepoHandoff),
            (TargetKind::PersonalHandoff, _) => Ok(TargetRef::PersonalHandoff),
            (kind, None) => Err(format!(
                "target {} needs a nonblank {}",
                kind_name(kind),
                kind.selector().map_or("selector", Selector::key)
            )),
        }
    }
}

/// Blank as the host's `trim()` sees it: Unicode whitespace and U+FEFF, but not U+0085.
fn blank(value: &str) -> bool {
    value
        .chars()
        .all(|c| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn kind_name(kind: TargetKind) -> &'static str {
    match kind {
        TargetKind::RepoFile => "repo_file",
        TargetKind::RepoSkill => "repo_skill",
        TargetKind::PersonalSettings => "personal_settings",
        TargetKind::PersonalSkill => "personal_skill",
        TargetKind::PersonalRule => "personal_rule",
        TargetKind::RepoHandoff => "repo_handoff",
        TargetKind::PersonalHandoff => "personal_handoff",
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModelResolveTargetArgs {
    target: ModelTargetRef,
    citations: Vec<PieceKey>,
}

impl TryFrom<ModelResolveTargetArgs> for ResolveTargetArgs {
    type Error = String;

    fn try_from(raw: ModelResolveTargetArgs) -> Result<Self, Self::Error> {
        Ok(ResolveTargetArgs {
            target: raw.target.try_into()?,
            citations: raw.citations,
        })
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelFileEdits {
    target: ModelTargetRef,
    edits: Vec<EditPart>,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
enum Because {
    Dead,
    Stated,
}

/// A removal as a model sends it: flat, the fields of the other reason blank or `null`.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelRemoval {
    text: String,
    because: Because,
    #[serde(default)]
    names: Option<String>,
    #[serde(default)]
    file: Option<String>,
    #[serde(default)]
    quote: Option<String>,
}

impl TryFrom<ModelRemoval> for Removal {
    type Error = String;

    fn try_from(raw: ModelRemoval) -> Result<Self, Self::Error> {
        let given = |field: Option<String>| field.filter(|value| !blank(value));
        let because = match (
            raw.because,
            given(raw.names),
            given(raw.file),
            given(raw.quote),
        ) {
            (Because::Dead, Some(names), None, None) => RemovalReason::Dead { names },
            (Because::Stated, None, Some(file), Some(quote)) => {
                RemovalReason::Stated { file, quote }
            }
            (Because::Dead, ..) => return Err("a dead removal has names alone".to_owned()),
            (Because::Stated, ..) => {
                return Err("a stated removal has file and quote, and no names".to_owned());
            }
        };
        Ok(Removal {
            text: raw.text,
            because,
        })
    }
}

/// Optional collections arrive as `null` as often as absent; a malformed element still fails.
#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ModelSubmitProposalArgs {
    insight_ids: Vec<InsightId>,
    change: Change,
    target: ModelTargetRef,
    edits: Vec<EditPart>,
    #[serde(default)]
    references: Option<Vec<SkillReference>>,
    #[serde(default)]
    additional_files: Option<Vec<ModelFileEdits>>,
    #[serde(default)]
    removals: Option<Vec<ModelRemoval>>,
    #[serde(default)]
    handoff: Option<HandoffBrief>,
    citations: Vec<PieceKey>,
    grounding: Vec<Grounding>,
    rationale: String,
    /// For the agent's own check of open proposals: the host is not sent it.
    #[serde(default)]
    beyond_open: Option<String>,
}

impl ModelSubmitProposalArgs {
    /// It says what it gives people over the open proposal it would replace.
    pub(crate) fn says_what_it_adds(&self) -> bool {
        self.beyond_open.as_deref().is_some_and(|b| !blank(b))
    }
}

impl TryFrom<ModelSubmitProposalArgs> for SubmitProposalArgs {
    type Error = String;

    fn try_from(raw: ModelSubmitProposalArgs) -> Result<Self, Self::Error> {
        let additional_files = raw
            .additional_files
            .unwrap_or_default()
            .into_iter()
            .map(|file| {
                Ok(FileEdits {
                    target: file.target.try_into()?,
                    edits: file.edits,
                })
            })
            .collect::<Result<_, String>>()?;
        let removals = raw
            .removals
            .unwrap_or_default()
            .into_iter()
            .map(Removal::try_from)
            .collect::<Result<_, _>>()?;
        Ok(SubmitProposalArgs {
            insight_ids: raw.insight_ids,
            change: raw.change,
            target: raw.target.try_into()?,
            edits: raw.edits,
            references: raw.references.unwrap_or_default(),
            additional_files,
            removals,
            handoff: raw.handoff,
            citations: raw.citations,
            grounding: raw.grounding,
            rationale: raw.rationale,
        })
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn target(value: Value) -> Result<TargetRef, String> {
        let raw: ModelTargetRef = serde_json::from_value(value).map_err(|err| err.to_string())?;
        raw.try_into()
    }

    #[test]
    fn padded_selectors_count_as_absent() {
        assert_eq!(
            target(
                json!({"kind": "personal_rule", "name": "", "path": "", "rel_path": "", "skill_path": ""})
            ),
            Ok(TargetRef::PersonalRule)
        );
        assert_eq!(
            target(json!({"kind": "repo_handoff", "name": null, "path": " \t", "rel_path": null})),
            Ok(TargetRef::RepoHandoff)
        );
        assert_eq!(
            target(json!({"kind": "personal_handoff", "name": "", "path": null})),
            Ok(TargetRef::PersonalHandoff)
        );
        assert_eq!(
            target(
                json!({"kind": "repo_file", "rel_path": "AGENTS.md", "skill_path": "", "path": null, "name": "  "})
            ),
            Ok(TargetRef::RepoFile {
                rel_path: "AGENTS.md".into()
            })
        );
        assert_eq!(
            target(json!({"kind": "personal_skill", "name": "deploy"})),
            Ok(TargetRef::PersonalSkill {
                name: "deploy".into()
            })
        );
    }

    #[test]
    fn the_chosen_selector_keeps_its_exact_bytes() {
        assert_eq!(
            target(json!({"kind": "personal_settings", "path": " CLAUDE.md "})),
            Ok(TargetRef::PersonalSettings {
                path: " CLAUDE.md ".into()
            })
        );
    }

    #[test]
    fn a_target_must_name_its_own_selector_and_only_it() {
        for bad in [
            json!({"kind": "repo_file"}),
            json!({"kind": "repo_file", "rel_path": "  "}),
            json!({"kind": "repo_file", "rel_path": "\u{feff}"}),
            json!({"kind": "repo_skill", "rel_path": "AGENTS.md"}),
            json!({"kind": "repo_file", "rel_path": "a.md", "name": "x"}),
            json!({"kind": "personal_rule", "name": "x"}),
            json!({"kind": "personal_handoff", "path": "~/.claude"}),
            json!({"kind": "repo_wiki", "rel_path": "a.md"}),
            json!({"kind": "repo_file", "rel_path": "a.md", "repo": "x"}),
            json!({"kind": "repo_file", "rel_path": 3}),
        ] {
            assert!(target(bad.clone()).is_err(), "{bad}");
        }
    }

    fn submit(value: Value) -> Result<SubmitProposalArgs, String> {
        let raw: ModelSubmitProposalArgs =
            serde_json::from_value(value).map_err(|err| err.to_string())?;
        raw.try_into()
    }

    fn proposal() -> Value {
        json!({
            "insight_ids": ["i-1"],
            "change": "setup",
            "target": {"kind": "repo_file", "rel_path": "Makefile", "skill_path": "", "path": "", "name": ""},
            "edits": [{"old": "", "new": "x"}],
            "citations": ["s1:e1"],
            "grounding": [],
            "rationale": "r"
        })
    }

    #[test]
    fn null_collections_are_empty_and_padding_is_compacted_for_the_host() {
        let mut padded = proposal();
        padded["references"] = Value::Null;
        padded["handoff"] = Value::Null;
        padded["additional_files"] = json!([{
            "target": {"kind": "repo_file", "rel_path": "ci.sh", "skill_path": null, "path": null, "name": null},
            "edits": []
        }]);
        let args = submit(padded).unwrap();
        assert!(args.references.is_empty());
        assert_eq!(
            serde_json::to_value(&args.additional_files[0].target).unwrap(),
            json!({"kind": "repo_file", "rel_path": "ci.sh"})
        );
        assert_eq!(
            serde_json::to_value(&args.target).unwrap(),
            json!({"kind": "repo_file", "rel_path": "Makefile"})
        );
        let mut nulled = proposal();
        nulled["additional_files"] = Value::Null;
        nulled["removals"] = Value::Null;
        let without = submit(nulled.clone()).unwrap();
        assert!(without.additional_files.is_empty() && without.removals.is_empty());

        nulled["removals"] = json!([{
            "text": "gone", "because": "dead", "names": "docs/old.md", "file": "", "quote": null
        }]);
        assert_eq!(
            submit(nulled.clone()).unwrap().removals[0].because,
            RemovalReason::Dead {
                names: "docs/old.md".into()
            }
        );
        nulled["removals"][0]["because"] = json!("stated");
        assert!(submit(nulled.clone()).is_err());
    }

    #[test]
    fn malformed_nested_elements_still_fail() {
        let mut bad_file = proposal();
        bad_file["additional_files"] =
            json!([{"target": {"kind": "repo_file", "name": "x"}, "edits": []}]);
        assert!(submit(bad_file).is_err());
        let mut bad_reference = proposal();
        bad_reference["references"] = json!([null]);
        assert!(submit(bad_reference).is_err());
        let mut unknown = proposal();
        unknown["extra"] = json!(1);
        assert!(submit(unknown).is_err());
    }
}
