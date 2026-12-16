//! What an agent chose for the upload, before the person confirms it
//! (`archestra sessions mcp`, [`super::mcp`]). The agent stages sessions,
//! projects, rule files and skills; nothing of it counts until the person
//! confirms the [`Plan`]: in the agent's app, or with `archestra sessions
//! confirm` in a terminal. Only then does [`apply`] write the decisions as
//! a review would.
//!
//! The selection is kept in `staged.json` of the context's sessions folder,
//! so that it outlives the agent's MCP server and the terminal sees it.

use std::collections::BTreeSet;
use std::io;

use serde::{Deserialize, Serialize};

use super::progress::{plural, size};
use super::review::Review;
use super::store::{Decision, SessionState, Store, read_json, write_json};

const FILE: &str = "staged.json";

/// The choices of an agent. A session is in at most one of `include`,
/// `again` and `exclude`; a rule file or skill in at most one of
/// `include_setup` and `exclude_setup`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Staged {
    /// Sessions to upload.
    #[serde(default)]
    pub include: BTreeSet<String>,
    /// Sessions to upload again, every file.
    #[serde(default)]
    pub again: BTreeSet<String>,
    /// Sessions to leave out.
    #[serde(default)]
    pub exclude: BTreeSet<String>,
    /// Projects whose sessions the next review proposes again.
    #[serde(default)]
    pub include_projects: BTreeSet<String>,
    /// Projects the next review has left out.
    #[serde(default)]
    pub exclude_projects: BTreeSet<String>,
    /// Rule files and skills, by their path from `~`.
    #[serde(default)]
    pub include_setup: BTreeSet<String>,
    #[serde(default)]
    pub exclude_setup: BTreeSet<String>,
}

/// What a session staged as.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Choice {
    Include,
    Again,
    Exclude,
}

impl Choice {
    pub(crate) fn word(self) -> &'static str {
        match self {
            Self::Include => "include",
            Self::Again => "upload_again",
            Self::Exclude => "exclude",
        }
    }
}

impl Staged {
    pub(crate) fn read(store: &Store) -> Self {
        read_json(&store.file(FILE))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    pub(crate) fn save(&self, store: &Store) -> io::Result<()> {
        if self.is_empty() {
            return match std::fs::remove_file(store.file(FILE)) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
                _ => Ok(()),
            };
        }
        write_json(&store.file(FILE), self)
    }

    pub(crate) fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    pub(crate) fn choice(&self, id: &str) -> Option<Choice> {
        if self.exclude.contains(id) {
            Some(Choice::Exclude)
        } else if self.again.contains(id) {
            Some(Choice::Again)
        } else if self.include.contains(id) {
            Some(Choice::Include)
        } else {
            None
        }
    }

    /// Stages a session; `None` takes it out of the selection.
    pub(crate) fn set(&mut self, id: &str, choice: Option<Choice>) {
        self.include.remove(id);
        self.again.remove(id);
        self.exclude.remove(id);
        let set = match choice {
            Some(Choice::Include) => &mut self.include,
            Some(Choice::Again) => &mut self.again,
            Some(Choice::Exclude) => &mut self.exclude,
            None => return,
        };
        set.insert(id.to_owned());
    }

    pub(crate) fn set_project(&mut self, name: &str, included: Option<bool>) {
        self.include_projects.remove(name);
        self.exclude_projects.remove(name);
        match included {
            Some(true) => self.include_projects.insert(name.to_owned()),
            Some(false) => self.exclude_projects.insert(name.to_owned()),
            None => false,
        };
    }

    pub(crate) fn set_setup(&mut self, path: &str, included: Option<bool>) {
        self.include_setup.remove(path);
        self.exclude_setup.remove(path);
        match included {
            Some(true) => self.include_setup.insert(path.to_owned()),
            Some(false) => self.exclude_setup.insert(path.to_owned()),
            None => false,
        };
    }
}

/// A session that goes with the upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Going {
    pub session_id: String,
    pub project: String,
    pub title: String,
    pub last_activity: Option<String>,
    pub size: u64,
    /// Every file again, also those Archestra has.
    pub again: bool,
    /// Approved before: it waits for the upload already.
    pub waiting: bool,
}

/// A rule file or skill of the folders of the sessions on Archestra after
/// the upload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Along {
    pub path: String,
    pub kind: &'static str,
    pub label: String,
    pub goes: bool,
}

/// What an upload sends when the person confirms the selection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Plan {
    pub sessions: Vec<Going>,
    pub bytes: u64,
    /// Sessions the selection leaves out.
    pub excluded: Vec<String>,
    pub setup: Vec<Along>,
    /// Staged sessions that cannot change: Archestra has them, or they
    /// upload now.
    pub unchanged: Vec<String>,
}

impl Plan {
    /// Of the review as it is now and the agent's selection. A staged id
    /// that the review does not have is left aside.
    pub(crate) fn of(review: &Review, staged: &Staged) -> Self {
        let mut plan = Self::default();
        let mut on_archestra = Vec::new();
        for (index, row) in review.rows.iter().enumerate() {
            let choice = staged.choice(&row.session_id);
            let open = !review.is_uploaded(index);
            if !row.can_change() {
                if choice.is_some() {
                    plan.unchanged.push(row.session_id.clone());
                }
                on_archestra.push(index);
                continue;
            }
            let goes = match choice {
                Some(Choice::Exclude) if open => {
                    plan.excluded.push(row.session_id.clone());
                    false
                }
                Some(Choice::Again) => true,
                Some(Choice::Include) if open => true,
                Some(_) => {
                    plan.unchanged.push(row.session_id.clone());
                    false
                }
                None => row.state == SessionState::Waiting,
            };
            if goes {
                plan.bytes += row.size;
                plan.sessions.push(Going {
                    session_id: row.session_id.clone(),
                    project: row.project.clone(),
                    title: row.title.clone(),
                    last_activity: row.last_activity.clone(),
                    size: row.size,
                    again: choice == Some(Choice::Again),
                    waiting: choice.is_none(),
                });
                on_archestra.push(index);
            } else if !open {
                on_archestra.push(index);
            }
        }
        for index in review.setup_of_rows(on_archestra) {
            let row = &review.setup[index];
            let goes = if staged.exclude_setup.contains(&row.path) {
                false
            } else {
                staged.include_setup.contains(&row.path) || row.checked
            };
            plan.setup.push(Along {
                path: row.path.clone(),
                kind: row.kind_label(),
                label: row.label.clone(),
                goes,
            });
        }
        plan
    }

    /// The upload sends something, or the selection changes what the
    /// program keeps.
    pub(crate) fn has_work(&self, staged: &Staged) -> bool {
        !self.sessions.is_empty() || !staged.is_empty()
    }

    /// For the person, before they confirm: what goes, how much, from
    /// where, and the rule files and skills with it.
    pub(crate) fn summary(&self, target: &str, limit: usize) -> String {
        let mut lines = Vec::new();
        if self.sessions.is_empty() {
            lines.push(format!("No session goes to {target}."));
        } else {
            lines.push(format!(
                "Upload {} ({}) to {target}:",
                plural(self.sessions.len(), "session"),
                size(self.bytes)
            ));
            for going in self.sessions.iter().take(limit) {
                let mut line = format!("- {} · {}", going.project, title_of(going));
                if going.again {
                    line.push_str(" · again");
                }
                lines.push(line);
            }
            if self.sessions.len() > limit {
                lines.push(format!("- and {} more", self.sessions.len() - limit));
            }
        }
        if !self.excluded.is_empty() {
            lines.push(format!(
                "Leave out {}: they never go.",
                plural(self.excluded.len(), "session")
            ));
        }
        let along: Vec<&Along> = self.setup.iter().filter(|along| along.goes).collect();
        if !along.is_empty() {
            let rules = along
                .iter()
                .filter(|along| along.kind == "Rule file")
                .count();
            lines.push(format!(
                "With {} and {} of their folders:",
                plural(rules, "rule file"),
                plural(along.len() - rules, "skill")
            ));
            for along in along.iter().take(limit) {
                lines.push(format!("- {}", along.path));
            }
            if along.len() > limit {
                lines.push(format!("- and {} more", along.len() - limit));
            }
        }
        let left_out = self.setup.len() - along.len();
        if left_out > 0 {
            lines.push(format!(
                "Without {} left out.",
                plural(left_out, "rule file or skill")
            ));
        }
        lines.join("\n")
    }
}

fn title_of(going: &Going) -> &str {
    match going.title.trim() {
        "" => &going.session_id,
        title => title,
    }
}

/// Writes the decisions of the selection, as the person confirmed it, and
/// clears it. A session goes at its files as the plan read them: one that
/// changed after it waits for a review again.
pub(crate) fn apply(store: &Store, plan: &Plan, staged: &Staged) -> io::Result<()> {
    for going in plan.sessions.iter().filter(|going| !going.waiting) {
        let Some(mut entry) = store.entry(&going.session_id) else {
            continue;
        };
        entry.decision = Decision::Approved {
            files: entry.scanned.hashes(),
            again: going.again,
        };
        store.save_entry(&going.session_id, &entry)?;
    }
    for id in &plan.excluded {
        if let Some(mut entry) = store.entry(id) {
            entry.decision = Decision::Excluded;
            store.save_entry(id, &entry)?;
        }
    }
    let mut state = store.state();
    state.reviewed = true;
    state
        .excluded_projects
        .retain(|name| !staged.include_projects.contains(name));
    for name in &staged.exclude_projects {
        if !state.excluded_projects.contains(name) {
            state.excluded_projects.push(name.clone());
        }
    }
    state
        .excluded_items
        .retain(|path| !staged.include_setup.contains(path));
    for path in &staged.exclude_setup {
        if !state.excluded_items.contains(path) {
            state.excluded_items.push(path.clone());
        }
    }
    store.save_state(&state)?;
    Staged::default().save(store)
}
