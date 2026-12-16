//! The review, a wizard before anything goes to Archestra:
//!
//! 1. The projects: each repo, or each folder that is no repo, with its
//!    sessions. The person leaves out whole projects, and chooses how many
//!    sessions the review proposes: the newest of the selected projects, up
//!    to a limit.
//! 2. The sessions of the selected projects, up to the limit: the person
//!    leaves out single sessions.
//! 3. The rule files and skills that go with those sessions: the personal
//!    ones and those of their repos and folders. The person leaves out
//!    single files.
//! 4. The upload ([`super::upload`]).
//!
//! On the first two steps, a search of the messages of the sessions
//! ([`super::search`]) shows the sessions with words the person names, so
//! that they can leave out what is private; on the third, a search of the
//! text of the files. The totals show what goes.
//!
//! Plain data with no terminal and no window in it: `archestra sessions
//! review` draws it on the terminal, the tray in its window.

use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

use super::matching::Matcher;
use super::preview::{Preview, PreviewJob};
use super::progress::{self, plural};
use super::scan::Found;
use super::search::{Hit, SearchJob, SearchResult, terms};
use super::store::{DEFAULT_LIMIT, Decision, FileHash, SessionState, Store, StoreState};
use crate::agent_files::claude_dir;
use crate::agent_files::setup::{self, ItemKind, NO_REPO, SetupItem};

/// How many sessions a review proposes: the newest of the selected
/// projects.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    Last(usize),
    All,
}

/// The limits the person chooses from.
pub const LIMITS: [Limit; 5] = [
    Limit::Last(10),
    Limit::Last(100),
    Limit::Last(200),
    Limit::Last(DEFAULT_LIMIT),
    Limit::All,
];

impl Limit {
    pub fn label(self) -> String {
        match self {
            Self::Last(count) => format!("The last {count}"),
            Self::All => "All".to_owned(),
        }
    }

    fn of(saved: Option<usize>) -> Self {
        saved.map_or(Self::All, Self::Last)
    }

    fn saved(self) -> Option<usize> {
        match self {
            Self::Last(count) => Some(count),
            Self::All => None,
        }
    }

    fn count(self) -> usize {
        match self {
            Self::Last(count) => count,
            Self::All => usize::MAX,
        }
    }
}

/// A count of sessions and their bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Totals {
    pub sessions: usize,
    pub bytes: u64,
}

impl Totals {
    fn add(&mut self, row: &ReviewRow) {
        self.sessions += 1;
        self.bytes += row.size;
    }

    /// `12 sessions, 34.5 MB`.
    pub fn line(&self) -> String {
        format!(
            "{}, {}",
            plural(self.sessions, "session"),
            progress::size(self.bytes)
        )
    }
}

/// One project in the first step: a repo, or a folder that is no repo.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProjectRow {
    /// The repo's name, or the folder, from `~`.
    pub name: String,
    /// It is a folder that is no repo.
    pub is_folder: bool,
    /// Its sessions go to the second step.
    pub selected: bool,
    /// Its sessions that are not on Archestra, and their bytes.
    pub open: Totals,
    /// Its sessions on Archestra.
    pub uploaded: usize,
    /// The time of the last message of its newest session, or none.
    pub last_activity: Option<String>,
    /// The person left it out in the last review.
    was_excluded: bool,
}

impl ProjectRow {
    /// The time of its newest session as a person reads it, or "".
    pub fn shown_activity(&self) -> String {
        self.last_activity
            .as_deref()
            .map(progress::shown_time)
            .unwrap_or_default()
    }
}

/// One session in the second step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewRow {
    pub session_id: String,
    /// The time of its last message as the file has it (UTC, RFC 3339), or
    /// none.
    pub last_activity: Option<String>,
    /// The name of its project, as [`ProjectRow::name`].
    pub project: String,
    pub title: String,
    /// Bytes of all its files.
    pub size: u64,
    pub state: SessionState,
    /// It goes with the next upload.
    pub checked: bool,
    /// Its files as the review showed them: an approval holds for these.
    files: Vec<FileHash>,
    /// Its files on this computer, for the search.
    paths: Vec<PathBuf>,
    /// Its project, in [`Review::projects`].
    group: usize,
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

    /// Its state in one word.
    pub fn state_label(&self) -> &'static str {
        match self.state {
            SessionState::New | SessionState::Later => "New",
            SessionState::Changed => "Changed",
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

    /// It can go to Archestra: Archestra does not have it as it is.
    fn is_open(&self) -> bool {
        self.state != SessionState::Uploaded
    }
}

/// A rule file or a skill in the third step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupRow {
    /// Its path from `~`: the key of the choice.
    pub path: String,
    /// Which file it is and whom it is for: `demo: AGENTS.md (shared with
    /// the team)`, or the name of a skill.
    pub label: String,
    pub size: u64,
    /// It goes with the next upload.
    pub checked: bool,
    kind: ItemKind,
    text: String,
}

impl SetupRow {
    /// "Rule file" or "Skill".
    pub fn kind_label(&self) -> &'static str {
        match self.kind {
            ItemKind::Rule => "Rule file",
            ItemKind::Skill => "Skill",
        }
    }
}

/// A search of the rule files and skills: the query, and how many lines of
/// each file found have a word of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SetupSearch {
    pub query: String,
    pub hits: HashMap<usize, usize>,
}

/// The sessions to review, the newest first, by project.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Review {
    pub rows: Vec<ReviewRow>,
    /// The projects, the one with the newest session first.
    pub projects: Vec<ProjectRow>,
    /// The rule files and skills of every folder of a session, each once.
    pub setup: Vec<SetupRow>,
    /// The rule files and skills of each folder of a session, in
    /// [`Review::setup`]: they go with the sessions of that folder.
    folders: Vec<Vec<usize>>,
    setup_search: Option<SetupSearch>,
    limit: Limit,
    search: Option<SearchResult>,
    /// The hits of the search by row.
    hits: HashMap<usize, Hit>,
}

impl Review {
    /// The review of the sessions of a scan, with the choices of the last
    /// review: its limit and the projects it left out. A session is checked
    /// unless the person left it out; a session that uploads now shows as
    /// such, checked.
    pub(crate) fn of(
        found: &[Found],
        uploading: bool,
        home: &Path,
        saved: &StoreState,
        mut setup_of: impl FnMut(&str, &str) -> Vec<SetupItem>,
    ) -> Self {
        let mut folders = Vec::new();
        let mut setup: Vec<SetupRow> = Vec::new();
        let mut folder_index: HashMap<(String, String), usize> = HashMap::new();
        let mut projects: Vec<ProjectRow> = Vec::new();
        let mut project_index: HashMap<String, usize> = HashMap::new();
        let mut rows: Vec<ReviewRow> = Vec::new();
        for session in found {
            let scanned = &session.entry.scanned;
            let key = (scanned.cwd.clone(), scanned.project.clone());
            let folder = *folder_index.entry(key).or_insert_with(|| {
                let items = setup_of(&scanned.cwd, &scanned.project)
                    .into_iter()
                    .map(|item| setup_index(&mut setup, item, saved))
                    .collect();
                folders.push(items);
                folders.len() - 1
            });
            let is_folder = scanned.project == NO_REPO;
            let name = if is_folder {
                shown_folder(home, &scanned.cwd)
            } else {
                scanned.project.clone()
            };
            let last_activity = scanned.ended_at.clone().or(scanned.started_at.clone());
            let group = *project_index.entry(name.clone()).or_insert_with(|| {
                let was_excluded = saved.excluded_projects.contains(&name);
                projects.push(ProjectRow {
                    name: name.clone(),
                    is_folder,
                    selected: !was_excluded,
                    open: Totals::default(),
                    uploaded: 0,
                    last_activity: last_activity.clone(),
                    was_excluded,
                });
                projects.len() - 1
            });
            let state = match session.entry.state() {
                SessionState::Waiting if uploading => SessionState::Uploading,
                state => state,
            };
            let row = ReviewRow {
                session_id: session.id.clone(),
                last_activity,
                project: name,
                title: scanned.title.clone(),
                size: scanned.size(),
                state,
                checked: !matches!(state, SessionState::Excluded | SessionState::Uploaded),
                files: scanned.hashes(),
                paths: session.paths.iter().map(|(_, path)| path.clone()).collect(),
                group,
                folder,
            };
            let project = &mut projects[group];
            if row.is_open() {
                project.open.add(&row);
            } else {
                project.uploaded += 1;
            }
            rows.push(row);
        }
        Self {
            rows,
            projects,
            setup,
            folders,
            setup_search: None,
            limit: Limit::of(saved.limit),
            search: None,
            hits: HashMap::new(),
        }
    }

    // The first step: the projects and the limit.

    pub fn limit(&self) -> Limit {
        self.limit
    }

    pub fn set_limit(&mut self, limit: Limit) {
        self.limit = limit;
    }

    /// Selects a project, or leaves it out.
    pub fn toggle_project(&mut self, index: usize) {
        if let Some(selected) = self.projects.get(index).map(|project| project.selected) {
            self.set_project(index, !selected);
        }
    }

    /// Selects every project, or none.
    pub fn select_projects(&mut self, selected: bool) {
        for index in 0..self.projects.len() {
            self.set_project(index, selected);
        }
    }

    /// A project the last review left out has its sessions checked again
    /// when the person selects it.
    pub(crate) fn set_project(&mut self, index: usize, selected: bool) {
        let project = &mut self.projects[index];
        if project.selected == selected {
            return;
        }
        project.selected = selected;
        if selected && project.was_excluded {
            project.was_excluded = false;
            for row in &mut self.rows {
                if row.group == index && row.can_change() && row.is_open() {
                    row.checked = true;
                }
            }
        }
    }

    /// The sessions of a project that a search found.
    pub fn project_hits(&self, index: usize) -> usize {
        self.hits
            .keys()
            .filter(|row| self.rows[**row].group == index)
            .count()
    }

    // The second step: the sessions.

    /// The sessions the review proposes, by index: those not on Archestra
    /// of the selected projects, the newest first, up to the limit.
    pub fn proposed(&self) -> Vec<usize> {
        self.rows
            .iter()
            .enumerate()
            .filter(|(_, row)| row.is_open() && self.projects[row.group].selected)
            .map(|(index, _)| index)
            .take(self.limit.count())
            .collect()
    }

    /// The proposed sessions that the list shows: with a search, those it
    /// found, the ones that matched best first ([`Hit::rank`]), else the
    /// newest first.
    pub fn shown(&self) -> Vec<usize> {
        let mut shown = self.proposed();
        if self.search.is_some() {
            shown.retain(|index| self.hits.contains_key(index));
            shown.sort_by_key(|index| self.hits.get(index).map_or(u8::MAX, |hit| hit.rank));
        }
        shown
    }

    /// Checks a session, or leaves it out.
    pub fn toggle(&mut self, index: usize) {
        if let Some(row) = self.rows.get_mut(index).filter(|row| row.can_change()) {
            row.checked = !row.checked;
        }
    }

    /// Checks every session the list shows, or none.
    pub fn select_shown(&mut self, checked: bool) {
        for index in self.shown() {
            let row = &mut self.rows[index];
            if row.can_change() {
                row.checked = checked;
            }
        }
    }

    // By id, for an agent ([`super::mcp`]). It keeps its own choices
    // ([`super::staged`]): these read the review and change nothing in it.

    /// The row of a session.
    pub(crate) fn row_of(&self, session_id: &str) -> Option<usize> {
        self.rows
            .iter()
            .position(|row| row.session_id == session_id)
    }

    /// Archestra has the session of a row as it is: nothing of it goes.
    pub(crate) fn is_uploaded(&self, index: usize) -> bool {
        self.rows.get(index).is_none_or(|row| !row.is_open())
    }

    /// The search of the files of the sessions for which `keep` holds,
    /// also those on Archestra. None: the query has no words.
    pub(crate) fn search_job_where(
        &self,
        query: &str,
        keep: impl Fn(usize) -> bool,
    ) -> Option<SearchJob> {
        let sessions = self
            .rows
            .iter()
            .enumerate()
            .filter(|(index, _)| keep(*index))
            .map(|(index, row)| (index, row.paths.clone()))
            .collect();
        SearchJob::new(query, sessions)
    }

    /// What the preview of a row reads for a search: its places, or with
    /// `whole`, every message.
    pub(crate) fn preview_with(
        &self,
        index: usize,
        query: &str,
        whole: bool,
    ) -> Option<PreviewJob> {
        let row = self.rows.get(index)?;
        let job = PreviewJob::new(index, query, row.paths.clone());
        Some(if whole { job.whole() } else { job })
    }

    /// The rule files and skills of the folders of these rows, each once,
    /// in the order they were found.
    pub(crate) fn setup_of_rows(&self, rows: impl IntoIterator<Item = usize>) -> Vec<usize> {
        let mut found = BTreeSet::new();
        for index in rows {
            if let Some(folder) = self
                .rows
                .get(index)
                .and_then(|row| self.folders.get(row.folder))
            {
                found.extend(folder.iter().copied());
            }
        }
        found.into_iter().collect()
    }

    /// The files of the session of a row on this computer, the main
    /// transcript first.
    pub(crate) fn paths_of(&self, index: usize) -> &[PathBuf] {
        self.rows.get(index).map_or(&[], |row| row.paths.as_slice())
    }

    /// The row of the session that has this file, or whose folder this is
    /// (the folder of its subagents). `~` stands for `home`.
    pub(crate) fn row_of_path(&self, home: &Path, path: &str) -> Option<usize> {
        let path = match path.strip_prefix('~') {
            Some(rest) => home.join(rest.trim_start_matches(['/', '\\'])),
            None => PathBuf::from(path),
        };
        let path = path.canonicalize().unwrap_or(path);
        let same = |file: &PathBuf| {
            let file = file.canonicalize().unwrap_or_else(|_| file.clone());
            file == path || file.starts_with(&path) && file.parent() != path.parent()
        };
        self.rows.iter().position(|row| {
            row.paths.iter().any(same)
                || row
                    .paths
                    .first()
                    .is_some_and(|main| main.with_extension("") == path)
        })
    }

    /// The rule file or skill at this path from `~`.
    pub(crate) fn setup_of_path(&self, path: &str) -> Option<usize> {
        self.setup.iter().position(|row| row.path == path)
    }

    /// The text of a rule file or skill.
    pub(crate) fn setup_text(&self, index: usize) -> Option<&str> {
        self.setup.get(index).map(|row| row.text.as_str())
    }

    // The search, on both steps.

    /// The search of the files of every session not on Archestra, for
    /// another thread. None: the query has no words.
    pub fn search_job(&self, query: &str) -> Option<SearchJob> {
        let sessions = self
            .rows
            .iter()
            .enumerate()
            .filter(|(_, row)| row.is_open())
            .map(|(index, row)| (index, row.paths.clone()))
            .collect();
        SearchJob::new(query, sessions)
    }

    /// What the preview of a row reads: the places of the search that the
    /// review shows, or the start of the session with none.
    pub fn preview_job(&self, index: usize) -> Option<PreviewJob> {
        let row = self.rows.get(index)?;
        let query = self.search().map_or("", |search| search.query.as_str());
        Some(PreviewJob::new(index, query, row.paths.clone()))
    }

    /// What the full view of a row reads: the whole session, with the words
    /// of the search that the review shows marked.
    pub fn whole_job(&self, index: usize) -> Option<PreviewJob> {
        Some(self.preview_job(index)?.whole())
    }

    /// Shows what a search found; none ends the search.
    pub fn set_search(&mut self, result: Option<SearchResult>) {
        self.hits = result
            .iter()
            .flat_map(|result| result.hits.iter().cloned())
            .collect();
        self.search = result;
    }

    pub fn search(&self) -> Option<&SearchResult> {
        self.search.as_ref()
    }

    pub fn hit(&self, index: usize) -> Option<&Hit> {
        self.hits.get(&index)
    }

    /// Leaves out every session a search found, also those the list does
    /// not show now. How many were checked.
    pub fn exclude_hits(&mut self) -> usize {
        let mut excluded = 0;
        for index in self.hits.keys() {
            let row = &mut self.rows[*index];
            if row.can_change() && row.checked {
                row.checked = false;
                excluded += 1;
            }
        }
        excluded
    }

    // What goes.

    /// The proposed sessions that go with the next upload, and their bytes.
    pub fn totals(&self) -> Totals {
        let mut totals = Totals::default();
        for index in self.proposed() {
            let row = &self.rows[index];
            if row.checked && row.can_change() {
                totals.add(row);
            }
        }
        totals
    }

    /// The sessions that go with the next upload.
    pub fn to_upload(&self) -> usize {
        self.totals().sessions
    }

    /// The text of the button that ends the review.
    pub fn confirm_label(&self) -> String {
        match self.to_upload() {
            0 => "Save".to_owned(),
            count => format!("Upload {}", plural(count, "session")),
        }
    }

    // The third step: the rule files and skills.

    /// The rule files and skills of the folders of the sessions on
    /// Archestra after the upload, by index, in the order they were found:
    /// the personal ones first. With a search, those it found.
    pub fn setup_shown(&self) -> Vec<usize> {
        let mut shown = self.setup_going();
        if let Some(search) = &self.setup_search {
            shown.retain(|index| search.hits.contains_key(index));
        }
        shown
    }

    fn setup_going(&self) -> Vec<usize> {
        let proposed: BTreeSet<usize> = self.proposed().into_iter().collect();
        let mut going = BTreeSet::new();
        for (index, row) in self.rows.iter().enumerate() {
            let goes = (row.checked && row.can_change() && proposed.contains(&index))
                || matches!(row.state, SessionState::Uploaded | SessionState::Uploading);
            if goes && let Some(folder) = self.folders.get(row.folder) {
                going.extend(folder.iter().copied());
            }
        }
        going.into_iter().collect()
    }

    /// Checks a rule file or a skill, or leaves it out.
    pub fn toggle_setup(&mut self, index: usize) {
        if let Some(row) = self.setup.get_mut(index) {
            row.checked = !row.checked;
        }
    }

    /// Checks every rule file and skill the list shows, or none.
    pub fn select_setup_shown(&mut self, checked: bool) {
        for index in self.setup_shown() {
            self.setup[index].checked = checked;
        }
    }

    /// Searches the text of the rule files and skills that go: a file is
    /// found when it has every word. The files are small and already read,
    /// so it runs at once. A query with no words ends the search.
    pub fn search_setup(&mut self, query: &str) {
        let matcher = Matcher::new(&terms(query));
        if matcher.is_empty() {
            self.setup_search = None;
            return;
        }
        let hits = self
            .setup_going()
            .into_iter()
            .filter_map(|index| {
                let mut has = vec![false; matcher.len()];
                let mut lines = 0;
                for line in self.setup[index].text.lines() {
                    let found = matcher.matches(line);
                    for place in &found {
                        has[place.term] = true;
                    }
                    lines += usize::from(!found.is_empty());
                }
                has.iter().all(|has| *has).then_some((index, lines))
            })
            .collect();
        self.setup_search = Some(SetupSearch {
            query: query.trim().to_owned(),
            hits,
        });
    }

    pub fn setup_search(&self) -> Option<&SetupSearch> {
        self.setup_search.as_ref()
    }

    /// Leaves out every rule file and skill the search found. How many were
    /// checked.
    pub fn exclude_setup_hits(&mut self) -> usize {
        let Some(search) = &self.setup_search else {
            return 0;
        };
        let mut excluded = 0;
        for index in search.hits.keys() {
            let row = &mut self.setup[*index];
            if row.checked {
                row.checked = false;
                excluded += 1;
            }
        }
        excluded
    }

    /// What a rule file or skill says: the lines with the words of the
    /// search, or its start.
    pub fn setup_preview(&self, index: usize) -> Option<Preview> {
        let row = self.setup.get(index)?;
        let query = self
            .setup_search
            .as_ref()
            .map_or("", |search| search.query.as_str());
        Some(Preview::of_file(query, &row.text))
    }

    /// The whole of a rule file or skill, for its full view, with the words
    /// of the search marked.
    pub fn setup_whole(&self, index: usize) -> Option<Preview> {
        let row = self.setup.get(index)?;
        let query = self
            .setup_search
            .as_ref()
            .map_or("", |search| search.query.as_str());
        Some(Preview::whole_file(query, &row.text))
    }

    /// The rule files and skills that go along, of those the third step
    /// shows.
    pub fn setup_line(&self) -> String {
        let going = self.setup_going();
        let checked: Vec<&SetupRow> = going
            .iter()
            .map(|index| &self.setup[*index])
            .filter(|row| row.checked)
            .collect();
        if checked.is_empty() {
            return "It sends no rule files or skills.".to_owned();
        }
        let rules = checked
            .iter()
            .filter(|row| row.kind == ItemKind::Rule)
            .count();
        let skills = checked.len() - rules;
        let left_out = going.len() - checked.len();
        let mut line = format!(
            "It also sends {} and {} from the folders of the sessions",
            plural(rules, "rule file"),
            plural(skills, "skill")
        );
        if left_out > 0 {
            line.push_str(&format!(", without {} left out", left_out));
        }
        line.push('.');
        line
    }

    /// Writes what the person decided. A proposed session that is checked
    /// is approved at its files of the review: when it changed since, it
    /// waits for a review again. A session left out, or of a project left
    /// out, is excluded unless Archestra has it. A checked session past the
    /// limit waits for a review with a higher limit, or for its next
    /// change. The limit and the projects left out are the choices of the
    /// next review.
    pub(crate) fn apply(&self, store: &Store) -> std::io::Result<()> {
        let proposed: BTreeSet<usize> = self.proposed().into_iter().collect();
        for (index, row) in self.rows.iter().enumerate() {
            if !row.can_change() || !row.is_open() {
                continue;
            }
            let Some(mut entry) = store.entry(&row.session_id) else {
                continue;
            };
            let decision = if !self.projects[row.group].selected || !row.checked {
                Decision::Excluded
            } else if proposed.contains(&index) {
                Decision::Approved {
                    files: row.files.clone(),
                    again: false,
                }
            } else if row.state == SessionState::Waiting {
                continue;
            } else {
                Decision::Later {
                    files: row.files.clone(),
                }
            };
            if entry.decision != decision {
                entry.decision = decision;
                store.save_entry(&row.session_id, &entry)?;
            }
        }
        let mut state = store.state();
        state.reviewed = true;
        state.limit = self.limit.saved();
        state.excluded_projects = self
            .projects
            .iter()
            .filter(|project| !project.selected)
            .map(|project| project.name.clone())
            .collect();
        // A file this review did not show keeps its choice.
        for row in &self.setup {
            state.excluded_items.retain(|path| *path != row.path);
            if !row.checked {
                state.excluded_items.push(row.path.clone());
            }
        }
        store.save_state(&state)
    }
}

/// A folder from `~` when it is in the home folder.
fn shown_folder(home: &Path, cwd: &str) -> String {
    match Path::new(cwd).strip_prefix(home) {
        Ok(rest) if rest.as_os_str().is_empty() => "~".to_owned(),
        Ok(rest) => format!("~{}{}", std::path::MAIN_SEPARATOR, rest.display()),
        Err(_) => cwd.to_owned(),
    }
}

/// The rule files and skills of one folder.
pub(crate) fn setup_of(home: &Path) -> impl FnMut(&str, &str) -> Vec<SetupItem> {
    let claude = claude_dir(home);
    let home = home.to_path_buf();
    move |cwd, project| setup::collect(&home, &claude, &[(cwd, project)])
}

/// The index of an item among the rows of the third step: a file of two
/// folders is one row. It is checked unless the person left it out.
fn setup_index(setup: &mut Vec<SetupRow>, item: SetupItem, saved: &StoreState) -> usize {
    if let Some(index) = setup.iter().position(|row| row.path == item.path) {
        return index;
    }
    let label = match item.kind {
        ItemKind::Rule => item.label,
        ItemKind::Skill => item.name,
    };
    setup.push(SetupRow {
        checked: !saved.excluded_items.contains(&item.path),
        size: item.text.len() as u64,
        path: item.path,
        label,
        kind: item.kind,
        text: item.text,
    });
    setup.len() - 1
}

#[cfg(test)]
pub(crate) mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::sessions::search::Hit;
    use crate::sessions::store::tests::{file, hash};
    use crate::sessions::store::{Entry, Scanned};

    const HOME: &str = "/home/me";

    /// A session; `project` "" is a folder that is no repo.
    fn found(id: &str, project: &str, decision: Decision, uploaded: bool) -> Found {
        let files = vec![file(&format!("{id}.jsonl"), id)];
        let (cwd, project) = if project.is_empty() {
            (format!("{HOME}/notes"), NO_REPO.to_owned())
        } else {
            (format!("/w/{project}"), project.to_owned())
        };
        let entry = Entry {
            scanned: Scanned {
                cwd,
                title: format!("Title {id}"),
                project,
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

    /// The newest first.
    fn sample() -> Vec<Found> {
        vec![
            found("new", "demo", Decision::None, false),
            found("done", "demo", Decision::None, true),
            found("note", "", Decision::None, false),
            found("out", "other", Decision::Excluded, false),
            found("fresh", "other", Decision::None, false),
        ]
    }

    /// The review of [`sample`]: three sessions to review, one uploaded,
    /// one left out.
    pub(crate) fn sample_review() -> Review {
        review_of(&sample(), &StoreState::default())
    }

    fn item(kind: ItemKind, path: String, text: &str) -> SetupItem {
        SetupItem {
            kind,
            label: path.clone(),
            name: "a".to_owned(),
            path,
            scope: dreamer_core::SkillScope::Personal,
            description: String::new(),
            text: text.to_owned(),
        }
    }

    fn setup(cwd: &str, _: &str) -> Vec<SetupItem> {
        vec![
            item(
                ItemKind::Rule,
                "~/.claude/CLAUDE.md".to_owned(),
                "Be brief.\nNo secrets.",
            ),
            item(
                ItemKind::Rule,
                format!("~{cwd}/CLAUDE.md"),
                "Run the tests.",
            ),
            item(
                ItemKind::Skill,
                format!("~{cwd}/.claude/skills/a/SKILL.md"),
                "Deploy with the token in the vault.",
            ),
        ]
    }

    fn review_of(found: &[Found], saved: &StoreState) -> Review {
        Review::of(found, false, Path::new(HOME), saved, setup)
    }

    fn ids(review: &Review, indexes: Vec<usize>) -> Vec<&str> {
        indexes
            .into_iter()
            .map(|index| review.rows[index].session_id.as_str())
            .collect()
    }

    fn checked(review: &Review) -> Vec<&str> {
        let checked = review
            .proposed()
            .into_iter()
            .filter(|index| review.rows[*index].checked)
            .collect();
        ids(review, checked)
    }

    #[test]
    fn the_projects_are_the_repos_and_the_folders_with_no_repo() {
        let review = review_of(&sample(), &StoreState::default());
        let projects: Vec<(&str, bool, usize, usize)> = review
            .projects
            .iter()
            .map(|project| {
                (
                    project.name.as_str(),
                    project.is_folder,
                    project.open.sessions,
                    project.uploaded,
                )
            })
            .collect();
        let notes = format!("~{}notes", std::path::MAIN_SEPARATOR);
        assert_eq!(
            projects,
            [
                ("demo", false, 1, 1),
                (notes.as_str(), true, 1, 0),
                ("other", false, 2, 0),
            ]
        );
        assert!(review.projects.iter().all(|project| project.selected));
        assert_eq!(review.limit(), Limit::Last(500));
        assert_eq!(review.rows[2].project, notes);
        assert_eq!(review.rows[0].shown_activity(), "2026-01-02 11:00");
    }

    #[test]
    fn the_review_proposes_the_newest_open_sessions_of_the_selected_projects() {
        let mut review = review_of(&sample(), &StoreState::default());
        // A session on Archestra is not proposed; one left out is, unchecked.
        assert_eq!(
            ids(&review, review.proposed()),
            ["new", "note", "out", "fresh"]
        );
        assert_eq!(checked(&review), ["new", "note", "fresh"]);
        assert_eq!(review.to_upload(), 3);
        assert_eq!(review.confirm_label(), "Upload 3 sessions");
        assert_eq!(review.totals().line(), "3 sessions, 1 KB");

        review.set_limit(Limit::Last(2));
        assert_eq!(ids(&review, review.proposed()), ["new", "note"]);
        review.toggle_project(0);
        assert_eq!(ids(&review, review.proposed()), ["note", "out"]);
        assert_eq!(checked(&review), ["note"]);
        review.select_projects(false);
        assert!(review.proposed().is_empty());
        assert_eq!(review.confirm_label(), "Save");
        // The session on Archestra still takes its folder's files along.
        assert_eq!(
            review.setup_line(),
            "It also sends 2 rule files and 1 skill from the folders of the sessions."
        );
        review.select_projects(true);
        review.set_limit(Limit::All);
        review.select_shown(false);
        assert!(checked(&review).is_empty());
        review.select_shown(true);
        assert_eq!(checked(&review), ["new", "note", "out", "fresh"]);
        review.toggle(0);
        assert_eq!(checked(&review), ["note", "out", "fresh"]);
        assert_eq!(
            review.setup_line(),
            "It also sends 4 rule files and 3 skills from the folders of the sessions."
        );
    }

    #[test]
    fn a_project_left_out_last_time_starts_unselected_and_comes_back_checked() {
        let mut sessions = sample();
        sessions[4].entry.decision = Decision::Excluded;
        let saved = StoreState {
            excluded_projects: vec!["other".to_owned()],
            limit: Some(10),
            ..StoreState::default()
        };
        let mut review = review_of(&sessions, &saved);
        assert_eq!(review.limit(), Limit::Last(10));
        assert!(!review.projects[2].selected);
        assert_eq!(checked(&review), ["new", "note"]);
        review.toggle_project(2);
        assert_eq!(checked(&review), ["new", "note", "out", "fresh"]);
        // Only the first time: what the person unchecks after stays so.
        review.toggle(4);
        review.toggle_project(2);
        review.toggle_project(2);
        assert_eq!(checked(&review), ["new", "note", "out"]);
    }

    #[test]
    fn a_search_shows_what_it_found_and_leaves_it_out() {
        let mut review = review_of(&sample(), &StoreState::default());
        let job = review.search_job("secret").unwrap();
        assert_eq!(job.query(), "secret");
        assert!(review.search_job("  ").is_none());
        let hit = Hit {
            lines: 2,
            excerpt: "a secret".to_owned(),
            rank: 0,
        };
        review.set_search(Some(SearchResult {
            query: "secret".to_owned(),
            hits: vec![(0, hit.clone()), (4, hit.clone())],
        }));
        assert_eq!(ids(&review, review.shown()), ["new", "fresh"]);
        assert_eq!(review.hit(4), Some(&hit));
        assert_eq!(review.project_hits(0), 1);
        assert_eq!(review.project_hits(1), 0);
        assert_eq!(review.project_hits(2), 1);
        // The totals stay those of all the proposed sessions.
        assert_eq!(review.to_upload(), 3);
        assert_eq!(review.exclude_hits(), 2);
        assert_eq!(review.exclude_hits(), 0);
        review.set_search(None);
        assert_eq!(review.shown().len(), 4);
        assert_eq!(checked(&review), ["note"]);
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
        let saved = StoreState::default();
        let mut review = Review::of(&sessions, true, Path::new(HOME), &saved, setup);
        assert_eq!(review.rows[0].state, SessionState::Uploading);
        assert!(review.rows[0].checked);
        review.select_shown(false);
        review.toggle(0);
        assert!(review.rows[0].checked);
        assert_eq!(review.to_upload(), 0);
        let quiet = review_of(&sessions, &saved);
        assert_eq!(quiet.rows[0].state, SessionState::Waiting);
    }

    #[test]
    fn applying_writes_each_decision_and_the_choices() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::for_folder(dir.path());
        let mut sessions = sample();
        sessions.push(found("old", "demo", Decision::None, false));
        sessions.push(found(
            "approved",
            "demo",
            Decision::Approved {
                files: vec![hash("approved.jsonl", "approved")],
                again: false,
            },
            false,
        ));
        for session in &sessions {
            store.save_entry(&session.id, &session.entry).unwrap();
        }
        let mut review = review_of(&sessions, &StoreState::default());
        // "other" is left out; "approved" is past the limit.
        review.set_limit(Limit::Last(3));
        review.toggle(2);
        review.toggle_project(1);
        review.toggle_project(1);
        review.toggle_project(2);
        assert_eq!(ids(&review, review.proposed()), ["new", "note", "old"]);
        review.toggle(5);
        review.apply(&store).unwrap();

        let decision = |id: &str| store.entry(id).unwrap().decision;
        let approved = |id: &str| Decision::Approved {
            files: vec![hash(&format!("{id}.jsonl"), id)],
            again: false,
        };
        assert_eq!(decision("new"), approved("new"));
        assert_eq!(decision("approved"), approved("approved"));
        // Unchecked: out.
        assert_eq!(decision("old"), Decision::Excluded);
        assert_eq!(decision("note"), Decision::Excluded);
        // Of a project left out.
        assert_eq!(decision("out"), Decision::Excluded);
        assert_eq!(decision("fresh"), Decision::Excluded);
        // On Archestra: as it was.
        assert_eq!(decision("done"), Decision::None);
        assert_eq!(store.entry("new").unwrap().state(), SessionState::Waiting);
        let state = store.state();
        assert!(state.reviewed);
        assert_eq!(state.limit, Some(3));
        assert_eq!(state.excluded_projects, ["other"]);
    }

    #[test]
    fn a_checked_session_past_the_limit_waits_for_its_change() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::for_folder(dir.path());
        let sessions = vec![
            found("a", "demo", Decision::None, false),
            found("b", "demo", Decision::None, false),
            found("c", "demo", Decision::None, false),
        ];
        for session in &sessions {
            store.save_entry(&session.id, &session.entry).unwrap();
        }
        let mut review = review_of(&sessions, &StoreState::default());
        review.set_limit(Limit::Last(1));
        review.apply(&store).unwrap();
        assert_eq!(store.entry("a").unwrap().state(), SessionState::Waiting);
        assert_eq!(store.entry("b").unwrap().state(), SessionState::Later);
        // The next review proposes it with a higher limit, checked.
        let mut later: Vec<Found> = sessions.clone();
        for session in &mut later {
            session.entry = store.entry(&session.id).unwrap();
        }
        let mut next = review_of(&later, &store.state());
        assert_eq!(next.limit(), Limit::Last(1));
        assert_eq!(ids(&next, next.proposed()), ["a"]);
        next.set_limit(Limit::All);
        assert_eq!(checked(&next), ["a", "b", "c"]);
        assert_eq!(next.rows[1].state_label(), "New");
        // A change makes it new again.
        let mut entry = store.entry("b").unwrap();
        entry.scanned.files = vec![file("b.jsonl", "b2")];
        assert_eq!(entry.state(), SessionState::New);
    }

    #[test]
    fn the_third_step_shows_the_files_of_the_sessions_that_go_and_keeps_what_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::for_folder(dir.path());
        let mut review = review_of(&sample(), &StoreState::default());
        // The personal file is one row for every folder.
        let paths = |review: &Review| -> Vec<String> {
            review
                .setup_shown()
                .into_iter()
                .map(|index| review.setup[index].path.clone())
                .collect()
        };
        assert_eq!(
            paths(&review),
            [
                "~/.claude/CLAUDE.md",
                "~/w/demo/CLAUDE.md",
                "~/w/demo/.claude/skills/a/SKILL.md",
                "~/home/me/notes/CLAUDE.md",
                "~/home/me/notes/.claude/skills/a/SKILL.md",
                "~/w/other/CLAUDE.md",
                "~/w/other/.claude/skills/a/SKILL.md",
            ]
        );
        assert_eq!(review.setup[0].kind_label(), "Rule file");

        // The search finds the files with every word, and leaves them out.
        review.search_setup("TOKEN vault");
        let found = paths(&review);
        assert_eq!(found.len(), 3);
        assert!(found.iter().all(|path| path.ends_with("SKILL.md")));
        let preview = review.setup_preview(review.setup_shown()[0]).unwrap();
        assert_eq!(preview.places[0].kind, "Line 1");
        assert_eq!(
            preview.parts()[0].0,
            "“TOKEN vault”: 1 place in this file.\n"
        );
        assert_eq!(review.exclude_setup_hits(), 3);
        review.search_setup("  ");
        assert_eq!(paths(&review).len(), 7);
        assert_eq!(
            review.setup_line(),
            "It also sends 4 rule files and 0 skills from the folders of the sessions, without 3 left out."
        );

        // The next review has them left out, the others checked.
        review.apply(&store).unwrap();
        let saved = store.state();
        assert_eq!(saved.excluded_items.len(), 3);
        let next = review_of(&sample(), &saved);
        let left_out: Vec<&str> = next
            .setup
            .iter()
            .filter(|row| !row.checked)
            .map(|row| row.path.as_str())
            .collect();
        assert_eq!(left_out.len(), 3);
        assert!(left_out.iter().all(|path| path.ends_with("SKILL.md")));
    }

    #[test]
    fn a_file_shows_its_start_with_no_search() {
        let review = review_of(&sample(), &StoreState::default());
        let preview = review.setup_preview(0).unwrap();
        assert_eq!(preview.places[0].text, "Be brief.\nNo secrets.");
        assert!(preview.parts()[0].0.starts_with("The start of the file."));
    }
}
