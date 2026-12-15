//! The review: every session of this computer as a row the person checks
//! or leaves out, before anything goes to Archestra. Plain data with no
//! terminal and no window in it: `archestra sessions review` draws it on the
//! terminal, the tray in its window.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;

use super::progress::{self, plural};
use super::scan::Found;
use super::store::{Decision, FileHash, SessionState, Store};
use crate::agent_files::claude_dir;
use crate::agent_files::setup::{self, ItemKind};

/// One session in the review.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewRow {
    pub session_id: String,
    /// The time of its last message as the file has it (UTC, RFC 3339), or
    /// none.
    pub last_activity: Option<String>,
    /// The repo's name, or "no repo".
    pub project: String,
    pub title: String,
    /// Bytes of all its files.
    pub size: u64,
    pub state: SessionState,
    /// It goes with the next upload.
    pub checked: bool,
    /// Its files as the review showed them: an approval holds for these.
    files: Vec<FileHash>,
    /// Its folder, in [`Review::folders`].
    folder: usize,
}

impl ReviewRow {
    /// The time of its last message as a person reads it, or "".
    pub fn shown_activity(&self) -> String {
        self.last_activity
            .as_deref()
            .map(progress::shown_time)
            .unwrap_or_default()
    }

    /// Its state in one word: a session on Archestra that is checked goes
    /// again.
    pub fn state_label(&self) -> &'static str {
        match self.state {
            SessionState::New => "New",
            SessionState::Changed => "Changed",
            SessionState::Uploaded if self.checked => "Again",
            SessionState::Uploaded => "Uploaded",
            SessionState::Waiting => "Waiting",
            SessionState::Excluded => "Excluded",
            SessionState::Uploading => "Uploading",
        }
    }

    /// The person can change it: a session that uploads now cannot.
    pub fn can_change(&self) -> bool {
        self.state != SessionState::Uploading
    }
}

/// The sessions to review, the newest first.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Review {
    pub rows: Vec<ReviewRow>,
    /// The rule files and skills of each folder of a session: they go with
    /// the sessions of that folder.
    folders: Vec<Vec<(ItemKind, String)>>,
}

impl Review {
    /// Rows from the sessions of a scan. Rows are checked when they wait for
    /// a review or for the upload; a session that uploads now shows as
    /// such, checked.
    pub(crate) fn of(
        found: &[Found],
        uploading: bool,
        mut setup_of: impl FnMut(&str, &str) -> Vec<(ItemKind, String)>,
    ) -> Self {
        let mut folders = Vec::new();
        let mut folder_index: HashMap<(String, String), usize> = HashMap::new();
        let rows = found
            .iter()
            .map(|session| {
                let scanned = &session.entry.scanned;
                let key = (scanned.cwd.clone(), scanned.project.clone());
                let folder = *folder_index.entry(key).or_insert_with(|| {
                    folders.push(setup_of(&scanned.cwd, &scanned.project));
                    folders.len() - 1
                });
                let state = match session.entry.state() {
                    SessionState::Waiting if uploading => SessionState::Uploading,
                    state => state,
                };
                ReviewRow {
                    session_id: session.id.clone(),
                    last_activity: scanned.ended_at.clone().or(scanned.started_at.clone()),
                    project: scanned.project.clone(),
                    title: scanned.title.clone(),
                    size: scanned.size(),
                    state,
                    checked: matches!(
                        state,
                        SessionState::New
                            | SessionState::Changed
                            | SessionState::Waiting
                            | SessionState::Uploading
                    ),
                    files: scanned.hashes(),
                    folder,
                }
            })
            .collect();
        Self { rows, folders }
    }

    /// Checks a row, or leaves it out. A checked session that is on
    /// Archestra already goes again.
    pub fn toggle(&mut self, index: usize) {
        if let Some(row) = self.rows.get_mut(index).filter(|row| row.can_change()) {
            row.checked = !row.checked;
        }
    }

    /// Checks every session that is not on Archestra.
    pub fn select_all(&mut self) {
        for row in &mut self.rows {
            if row.can_change() && row.state != SessionState::Uploaded {
                row.checked = true;
            }
        }
    }

    /// Leaves every session out.
    pub fn select_none(&mut self) {
        for row in &mut self.rows {
            if row.can_change() {
                row.checked = false;
            }
        }
    }

    /// Leaves out every session of a project.
    pub fn exclude_project(&mut self, project: &str) {
        for row in &mut self.rows {
            if row.can_change() && row.project == project {
                row.checked = false;
            }
        }
    }

    /// Sends a session again, also when Archestra has it.
    pub fn upload_again(&mut self, index: usize) {
        if let Some(row) = self.rows.get_mut(index).filter(|row| row.can_change()) {
            row.checked = true;
        }
    }

    /// The sessions that go with the next upload: checked now, or uploading.
    pub fn to_upload(&self) -> usize {
        self.rows
            .iter()
            .filter(|row| row.checked && row.can_change())
            .count()
    }

    /// The text of the button that ends the review.
    pub fn confirm_label(&self) -> String {
        match self.to_upload() {
            0 => "Save".to_owned(),
            count => format!("Upload {}", plural(count, "session")),
        }
    }

    /// The rule files and skills that go along: those of the folders of the
    /// sessions on Archestra after the upload. With no session there, none.
    pub fn setup_line(&self) -> String {
        let mut items: BTreeSet<&(ItemKind, String)> = BTreeSet::new();
        for row in &self.rows {
            let goes = row.checked
                || matches!(row.state, SessionState::Uploaded | SessionState::Uploading);
            if goes && let Some(folder) = self.folders.get(row.folder) {
                items.extend(folder);
            }
        }
        let rules = items
            .iter()
            .filter(|(kind, _)| *kind == ItemKind::Rule)
            .count();
        let skills = items.len() - rules;
        if items.is_empty() {
            return "It sends no rule files or skills.".to_owned();
        }
        format!(
            "It also sends {} and {} from the folders of the sessions.",
            plural(rules, "rule file"),
            plural(skills, "skill")
        )
    }

    /// The projects of the rows, each once, in the order of the rows.
    pub fn projects(&self) -> Vec<&str> {
        let mut projects: Vec<&str> = Vec::new();
        for row in &self.rows {
            if !projects.contains(&row.project.as_str()) {
                projects.push(&row.project);
            }
        }
        projects
    }

    /// Writes what the person decided. A checked session is approved at
    /// its files of the review: when it changed since, it waits for a
    /// review again. A session left out that is not on Archestra is
    /// excluded; one on Archestra stays as it is.
    pub(crate) fn apply(&self, store: &Store) -> std::io::Result<()> {
        for row in self.rows.iter().filter(|row| row.can_change()) {
            let Some(mut entry) = store.entry(&row.session_id) else {
                continue;
            };
            let decision = if row.checked {
                Decision::Approved {
                    files: row.files.clone(),
                    again: row.state == SessionState::Uploaded,
                }
            } else if row.state == SessionState::Uploaded {
                continue;
            } else {
                Decision::Excluded
            };
            if entry.decision != decision {
                entry.decision = decision;
                store.save_entry(&row.session_id, &entry)?;
            }
        }
        let mut state = store.state();
        state.reviewed = true;
        store.save_state(&state)
    }
}

/// The rule files and skills of one folder, by kind and path.
pub(crate) fn setup_of(home: &Path) -> impl FnMut(&str, &str) -> Vec<(ItemKind, String)> {
    let claude = claude_dir(home);
    let home = home.to_path_buf();
    move |cwd, project| {
        setup::collect(&home, &claude, &[(cwd, project)])
            .into_iter()
            .map(|item| (item.kind, item.path))
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::sessions::store::tests::{file, hash};
    use crate::sessions::store::{Entry, Scanned};

    fn found(id: &str, project: &str, decision: Decision, uploaded: bool) -> Found {
        let files = vec![file(&format!("{id}.jsonl"), id)];
        let entry = Entry {
            scanned: Scanned {
                cwd: format!("/w/{project}"),
                title: format!("Title {id}"),
                project: project.to_owned(),
                ended_at: Some("2026-01-02T11:00:00Z".into()),
                files,
                ..Scanned::default()
            },
            decision,
            uploaded: if uploaded {
                vec![hash(&format!("{id}.jsonl"), id)]
            } else {
                Vec::new()
            },
        };
        Found {
            id: id.to_owned(),
            entry,
            paths: vec![(
                format!("{id}.jsonl"),
                PathBuf::from(format!("/x/{id}.jsonl")),
            )],
        }
    }

    fn sample() -> Vec<Found> {
        vec![
            found("new", "demo", Decision::None, false),
            found("done", "demo", Decision::None, true),
            found("out", "other", Decision::Excluded, false),
            found("fresh", "other", Decision::None, false),
        ]
    }

    fn setup(cwd: &str, _: &str) -> Vec<(ItemKind, String)> {
        vec![
            (ItemKind::Rule, "~/.claude/CLAUDE.md".to_owned()),
            (ItemKind::Rule, format!("~{cwd}/CLAUDE.md")),
            (ItemKind::Skill, format!("~{cwd}/.claude/skills/a/SKILL.md")),
        ]
    }

    fn checked(review: &Review) -> Vec<&str> {
        review
            .rows
            .iter()
            .filter(|row| row.checked)
            .map(|row| row.session_id.as_str())
            .collect()
    }

    #[test]
    fn new_sessions_are_checked_and_the_rest_are_not() {
        let review = Review::of(&sample(), false, setup);
        let states: Vec<SessionState> = review.rows.iter().map(|row| row.state).collect();
        assert_eq!(
            states,
            [
                SessionState::New,
                SessionState::Uploaded,
                SessionState::Excluded,
                SessionState::New
            ]
        );
        assert_eq!(checked(&review), ["new", "fresh"]);
        assert_eq!(review.confirm_label(), "Upload 2 sessions");
        assert_eq!(review.rows[0].shown_activity(), "2026-01-02 11:00");
        assert_eq!(review.projects(), ["demo", "other"]);
        // One personal rule file for both folders.
        assert_eq!(
            review.setup_line(),
            "It also sends 3 rule files and 2 skills from the folders of the sessions."
        );
    }

    #[test]
    fn the_operations_check_and_leave_out_rows() {
        let mut review = Review::of(&sample(), false, setup);
        review.select_none();
        assert!(checked(&review).is_empty());
        assert_eq!(review.confirm_label(), "Save");
        // The session on Archestra still takes its folder's files along.
        assert_eq!(
            review.setup_line(),
            "It also sends 2 rule files and 1 skill from the folders of the sessions."
        );
        review.select_all();
        assert_eq!(checked(&review), ["new", "out", "fresh"]);
        review.exclude_project("other");
        assert_eq!(checked(&review), ["new"]);
        review.toggle(0);
        review.upload_again(1);
        assert_eq!(checked(&review), ["done"]);
        assert_eq!(review.confirm_label(), "Upload 1 session");
        review.toggle(9);
        assert_eq!(checked(&review), ["done"]);
    }

    #[test]
    fn a_session_that_uploads_now_cannot_change() {
        let sessions = vec![found(
            "wait",
            "demo",
            Decision::Approved {
                files: vec![hash("wait.jsonl", "wait")],
                again: false,
            },
            false,
        )];
        let mut review = Review::of(&sessions, true, setup);
        assert_eq!(review.rows[0].state, SessionState::Uploading);
        assert!(review.rows[0].checked);
        review.select_none();
        review.toggle(0);
        assert!(review.rows[0].checked);
        assert_eq!(review.to_upload(), 0);
        let quiet = Review::of(&sessions, false, setup);
        assert_eq!(quiet.rows[0].state, SessionState::Waiting);
    }

    #[test]
    fn applying_writes_each_decision() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::for_folder(dir.path());
        let sessions = sample();
        for session in &sessions {
            store.save_entry(&session.id, &session.entry).unwrap();
        }
        let mut review = Review::of(&sessions, false, setup);
        review.toggle(3);
        review.upload_again(1);
        review.apply(&store).unwrap();

        let decision = |id: &str| store.entry(id).unwrap().decision;
        assert_eq!(
            decision("new"),
            Decision::Approved {
                files: vec![hash("new.jsonl", "new")],
                again: false
            }
        );
        assert_eq!(
            decision("done"),
            Decision::Approved {
                files: vec![hash("done.jsonl", "done")],
                again: true
            }
        );
        assert_eq!(decision("out"), Decision::Excluded);
        assert_eq!(decision("fresh"), Decision::Excluded);
        assert!(store.state().reviewed);
        assert_eq!(store.entry("new").unwrap().state(), SessionState::Waiting);
        assert_eq!(store.entry("done").unwrap().state(), SessionState::Waiting);
    }
}
