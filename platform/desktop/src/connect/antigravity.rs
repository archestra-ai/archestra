//! The `antigravityPlugin` step: the shared skills, or a plugin of the
//! organization, as a plugin of Antigravity, which the program keeps up to
//! date.
//!
//! The Antigravity app, its IDE and its CLI read the plugins in
//! `~/.gemini/config/plugins/<plugin>/`, and a folder that is put there is
//! one of them. None of the three can add a private marketplace, so the
//! program does what the marketplace of another app does: it fetches them
//! with git, once for all plugins of a setup ([`Shared`]), writes each into
//! its folder, and does it again about once a day from the agent
//! ([`watch_in_agent`]).
//!
//! - The address of the marketplace carries a credential. It is kept in the
//!   credential store of the system ([`link`]). git gets the address with no
//!   credential, and the credential as a header, both through its
//!   environment ([`remote_of`]): git gives the address of a remote to its
//!   helper as an argument, which every user of the computer can read.
//! - The program changes only files that it wrote. A file of the state
//!   ([`State`]) names them with their hashes, and is written before the
//!   first of them, so a run that dies halfway leaves none that nobody
//!   knows. A file of someone else in the place of one fails the step.
//! - The undo removes those files and the folders that are then empty. A
//!   file that someone changed or added stays, and is named.

use std::cell::RefCell;
use std::collections::BTreeMap;
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::command::{CommandEnv, CommandRunner};
use super::edit::StepError;
use super::files;
use super::journal::{self, JournalEntry};
use super::lock::AppLock;
use super::marketplace;
use super::paths::Environment;
use super::plan::{Action, AntigravityPlugin, Plan, Step};
use super::progress::Line;
use super::receipt::{self, Receipt};
use super::steps::{Record, StepCx, journal_entry};
use super::undo::{
    AntigravityPluginEntry, CHANGED_SINCE, LeftAlone, Mode, Target, Undo, UndoCx, UndoEntry, Undone,
};
use crate::startup_check::refresh::{REFRESH_INTERVAL_SECONDS, now_seconds};

pub const CLIENT_ID: &str = "antigravity";

/// The folder of the plugins, from the home folder: a plan names a folder
/// in it.
pub(crate) const PLUGINS_REL: &str = ".gemini/config/plugins";

const STATE_FORMAT: u64 = 1;
const MANIFEST: &str = "plugin.json";
/// How long one command of git may take.
const GIT_LIMIT: Duration = Duration::from_secs(120);
/// How often the agent looks whether the skills are due.
const LOOK_EVERY: Duration = Duration::from_secs(10 * 60);
/// The wait after a refresh that failed.
const AFTER_FAILURE: Duration = Duration::from_secs(60 * 60);

pub(crate) fn apply(
    step: &Step,
    plugin: &AntigravityPlugin,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let home = cx.env.home();
    let folder = cx.path(&plugin.folder)?;
    let target = Target::Plugin(folder.clone());
    let what = if plugin.whole {
        format!("the plugin \"{}\"", plugin.name)
    } else {
        "the shared skills".to_owned()
    };
    let said = |reason: String| format!("Could not add {what} to Antigravity: {reason}");
    let failure = |reason: String| StepError::Failed(said(reason));
    let old = match cx.old_entry(&target) {
        Some(Undo::AntigravityPlugin(old)) => Some(old),
        _ => None,
    };
    // Before the first change: a fetch that fails leaves all as it was.
    let ready = || -> Result<(Files, Option<State>), String> {
        let wanted = cx.antigravity.files(
            cx.runner,
            cx.command_env,
            home,
            &plugin.clone_url,
            &plugin.name,
            plugin.whole,
        )?;
        let state = State::load(home, &folder)?;
        check_free(&folder, &wanted, state.as_ref())?;
        Ok((wanted, state))
    };
    let (wanted, state) = match (ready(), &plugin.on_failure) {
        (Ok(ready), _) => ready,
        (Err(reason), None) => return Err(failure(reason)),
        // As a command that may fail: the setup goes on without this plugin,
        // and one of an earlier setup stays the setup's.
        (Err(reason), Some(_)) => {
            cx.progress.line(Line::Warn(said(reason)));
            let kept: Vec<JournalEntry> = old
                .cloned()
                .map(|old| journal_entry(step, None, Undo::AntigravityPlugin(old)))
                .into_iter()
                .collect();
            record(&kept)?;
            return Ok(kept);
        }
    };

    let created_dirs = cx.antigravity.folders_made(
        folder
            .parent()
            .map(files::missing_folders)
            .unwrap_or_default(),
        cx.old,
    );
    let before = match cx.changed_before(&target) {
        // The step runs again in this run: what was there before it is what
        // its first try found.
        Some(Undo::AntigravityPlugin(first)) => first.clone(),
        _ => AntigravityPluginEntry {
            folder: folder.clone(),
            was_present: state.is_some(),
            created_dirs,
        },
    };
    let entry = AntigravityPluginEntry {
        was_present: false,
        ..before.clone()
    };
    let entries = vec![journal_entry(
        step,
        Some(Undo::AntigravityPlugin(before)),
        Undo::AntigravityPlugin(entry),
    )];
    if cx.changed_before(&target).is_none() {
        link::forget_before(home, &folder).map_err(failure)?;
    }
    record(&entries)?;
    (cx.edit.before_change)()?;
    link::replace(home, &folder, &plugin.clone_url).map_err(failure)?;
    sync(home, &folder, (&plugin.name, plugin.whole), &wanted, state).map_err(failure)?;
    Ok(entries)
}

/// Every file of the plugin is as the program wrote it.
pub(crate) fn holds(plugin: &AntigravityPlugin, cx: &StepCx<'_>) -> bool {
    let Ok(folder) = cx.path(&plugin.folder) else {
        return false;
    };
    State::load(cx.env.home(), &folder)
        .ok()
        .flatten()
        .is_some_and(|state| {
            state.previous.is_empty()
                && state
                    .files
                    .iter()
                    .all(|(rel, hash)| hash_at(&folder, rel).as_ref() == Some(hash))
        })
}

pub(crate) fn undo(
    entry: &AntigravityPluginEntry,
    mode: Mode,
    cx: &UndoCx<'_>,
) -> Result<Undone, StepError> {
    let home = cx
        .paths
        .home()
        .ok_or_else(|| StepError::Failed("the home folder is not known".to_owned()))?;
    // The skills of the setup of before were there: the new ones stay in
    // their place, as after a refresh, and that setup's address comes back.
    if mode == Mode::Rollback && entry.was_present {
        return link::put_back(home, &entry.folder)
            .map(|()| Undone::default())
            .map_err(StepError::Failed);
    }
    let left_alone = remove(home, &entry.folder).map_err(StepError::Failed)?;
    files::remove_empty_folders(&entry.created_dirs);
    Ok(Undone {
        left_alone,
        ..Undone::default()
    })
}

/// The setup that is connected has a new address from the moment its fresh
/// plan comes: the deployment ended the one of before. It is kept at once,
/// so the skills stay up to date when the run then fails.
pub(crate) fn keep_address(home: &Path, receipt: &Receipt, plan: &Plan) -> Result<(), String> {
    let url = plan.steps.iter().find_map(|step| match &step.action {
        Action::AntigravityPlugin(plugin) => Some(&plugin.clone_url),
        _ => None,
    });
    match url {
        Some(url) if receipt.setup_id == plan.setup_id => plugin_folders(&receipt.undo)
            .iter()
            .try_for_each(|folder| link::keep(home, folder, url)),
        _ => Ok(()),
    }
}

/// The run that wrote these entries is not rolled back any more.
pub(crate) fn committed(home: &Path, entries: &[UndoEntry]) {
    for folder in plugin_folders(entries) {
        if let Err(error) = link::forget_before(home, &folder) {
            tracing::warn!(%error, "the address of an earlier setup of Antigravity stays");
        }
    }
}

/// Keeps the plugins up to date for as long as the process runs, on a thread
/// of its own: git and the credential store can both wait.
pub fn watch_in_agent(home: &Path) -> io::Result<()> {
    let home = home.to_path_buf();
    std::thread::Builder::new()
        .name("antigravity-skills".to_owned())
        .spawn(move || {
            loop {
                let wait = match refresh(&home, &super::SystemRunner, now_seconds()) {
                    Ok(done) => {
                        if done == Refreshed::Done {
                            tracing::info!("Antigravity's skills and plugins are up to date");
                        }
                        LOOK_EVERY
                    }
                    Err(error) => {
                        tracing::warn!(%error, "Antigravity's skills and plugins were not all updated");
                        AFTER_FAILURE
                    }
                };
                std::thread::sleep(wait);
            }
        })
        .map(|_| ())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Refreshed {
    Done,
    /// There is no such setup, it is not due, or a run on Antigravity is in
    /// work: a later look tries again.
    NotNow,
}

/// Fetches again each plugin whose last time was a day ago. One that does
/// not work keeps no other from its update.
fn refresh(home: &Path, runner: &dyn CommandRunner, now: u64) -> Result<Refreshed, String> {
    let Some(setup) = connected_plugins(home) else {
        return Ok(Refreshed::NotNow);
    };
    let env = Environment::of_this_process(home);
    let paths = super::paths::Paths::resolve([super::paths::Base::Home], &env, None);
    let command_env = super::transaction::command_env(&env, &paths, CLIENT_ID);
    let shared = Shared::default();
    let mut ready = Vec::new();
    let mut failed = Vec::new();
    // With no lock held: a connect of the person does not wait for it.
    for folder in &setup.1 {
        let fetched = || -> Result<Option<(String, Files)>, String> {
            // A time in the future is one of a clock that was wrong.
            let Some(state) = State::load(home, folder)?.filter(|state| {
                now.checked_sub(state.refreshed_at)
                    .is_none_or(|age| age >= REFRESH_INTERVAL_SECONDS)
            }) else {
                return Ok(None);
            };
            let Some(url) = link::read(home, folder)? else {
                return Err("the credential store has no address for them".to_owned());
            };
            shared
                .files(runner, &command_env, home, &url, &state.name, state.whole)
                .map(|wanted| Some((url, wanted)))
        };
        match fetched() {
            Ok(Some((url, wanted))) => ready.push((folder, url, wanted)),
            Ok(None) => {}
            Err(error) => failed.push(error),
        }
    }
    let mut done = Refreshed::NotNow;
    if !ready.is_empty() {
        let timings = super::Timings::default();
        let Ok(_lock) = AppLock::acquire(
            &super::transaction::lock_path(&env, CLIENT_ID),
            Duration::ZERO,
            timings.app_lock_stale,
            timings.app_lock_refresh,
        ) else {
            return Ok(Refreshed::NotNow);
        };
        // A run in between may have changed or removed the setup, or left a
        // journal that the next run recovers first.
        if connected_plugins(home).as_ref() != Some(&setup)
            || !matches!(journal::load(home, CLIENT_ID), Ok(None))
        {
            return Ok(Refreshed::NotNow);
        }
        for (folder, url, wanted) in &ready {
            let write = || -> Result<bool, String> {
                if link::read(home, folder)?.as_ref() != Some(url) {
                    return Ok(false);
                }
                let Some(state) = State::load(home, folder)? else {
                    return Ok(false);
                };
                check_free(folder, wanted, Some(&state))?;
                let (name, whole) = (state.name.clone(), state.whole);
                sync(home, folder, (&name, whole), wanted, Some(state)).map(|()| true)
            };
            match write() {
                Ok(true) => done = Refreshed::Done,
                Ok(false) => {}
                Err(error) => failed.push(error),
            }
        }
    }
    if failed.is_empty() {
        Ok(done)
    } else {
        failed.dedup();
        Err(failed.join("; "))
    }
}

/// The setup of Antigravity on this computer, and its plugins' folders.
fn connected_plugins(home: &Path) -> Option<(String, Vec<PathBuf>)> {
    let receipt = receipt::load(home, CLIENT_ID).ok()??;
    let folders = plugin_folders(&receipt.undo);
    (!folders.is_empty()).then_some((receipt.setup_id, folders))
}

fn plugin_folders(entries: &[UndoEntry]) -> Vec<PathBuf> {
    entries
        .iter()
        .filter_map(|entry| match &entry.undo {
            Undo::AntigravityPlugin(plugin) => Some(plugin.folder.clone()),
            _ => None,
        })
        .collect()
}

// ===================================================================
// The files

/// A file of the plugin.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Wanted {
    bytes: Vec<u8>,
    executable: bool,
}

/// The files of the plugin by their path in it, with `/`.
type Files = BTreeMap<String, Wanted>;

/// What the program wrote into one plugin's folder. An instruction for a
/// removal by hand names this file (`disconnect.md` of the deployment).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct State {
    format: u64,
    folder: PathBuf,
    /// The name of the plugin.
    name: String,
    /// The plugin is there with all its files, not only its skills.
    #[serde(default)]
    whole: bool,
    /// The seconds since 1970 of the last fetch.
    #[serde(default)]
    refreshed_at: u64,
    /// The SHA-256 of each file, by its path in the folder.
    files: BTreeMap<String, String>,
    /// Only while the files change: those of before.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    previous: BTreeMap<String, String>,
}

impl State {
    fn path(home: &Path, folder: &Path) -> PathBuf {
        own_folder(home).join(format!("{}.json", short_hash(folder)))
    }

    fn load(home: &Path, folder: &Path) -> Result<Option<Self>, String> {
        let path = Self::path(home, folder);
        let text = match std::fs::read(&path) {
            Ok(text) => text,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(at(&path, error)),
        };
        let state: Self = serde_json::from_slice(&text).map_err(|error| at(&path, error.into()))?;
        if state.format != STATE_FORMAT {
            return Err(format!(
                "{} is of a newer archestra. Run `archestra update`, then try again",
                path.display()
            ));
        }
        Ok(Some(state))
    }

    fn save(&self, home: &Path) -> Result<(), String> {
        let path = Self::path(home, &self.folder);
        let mut text = serde_json::to_vec_pretty(self).map_err(|error| at(&path, error.into()))?;
        text.push(b'\n');
        files::write_private(&path, &text).map_err(|error| at(&path, error))
    }

    /// The program wrote these bytes at `rel`, in this run or an earlier.
    fn wrote(&self, rel: &str, hash: &str) -> bool {
        [&self.files, &self.previous]
            .into_iter()
            .any(|files| files.get(rel).is_some_and(|known| known == hash))
    }

    /// The name that the program wrote the file at `rel` under. On a disk
    /// where `README.md` and `readme.md` are one file, it can be the other.
    fn name_of(&self, folder: &Path, rel: &str) -> Option<&str> {
        let names = || self.files.keys().chain(self.previous.keys());
        names()
            .find(|name| *name == rel)
            .or_else(|| {
                let there = std::fs::canonicalize(place(folder, rel)).ok()?;
                names().find(|name| {
                    name.to_lowercase() == rel.to_lowercase()
                        && std::fs::canonicalize(place(folder, name)).ok().as_ref() == Some(&there)
                })
            })
            .map(String::as_str)
    }

    /// The file at `rel` is as the program wrote it, and is not in `wanted`:
    /// [`sync`] removes it.
    fn goes(&self, folder: &Path, rel: &str, wanted: &Files) -> bool {
        self.name_of(folder, rel).is_some_and(|name| {
            !wanted.contains_key(name)
                && hash_at(folder, name).is_some_and(|hash| self.wrote(name, &hash))
        })
    }

    /// The folder at `rel` holds only files that go, so it goes too.
    fn folder_goes(&self, folder: &Path, rel: &str, wanted: &Files) -> bool {
        let Ok(entries) = std::fs::read_dir(place(folder, rel)) else {
            return false;
        };
        let mut any = false;
        for entry in entries {
            any = true;
            let Ok(entry) = entry else { return false };
            let name = entry.file_name();
            let Some(rel) = name.to_str().map(|name| format!("{rel}/{name}")) else {
                return false;
            };
            let goes = match entry.file_type() {
                Ok(kind) if kind.is_dir() => self.folder_goes(folder, &rel, wanted),
                Ok(kind) if kind.is_file() => self.goes(folder, &rel, wanted),
                _ => false,
            };
            if !goes {
                return false;
            }
        }
        any
    }

    /// The files that a run left when it was killed between a write and its
    /// rename, beside those of the plugin and beside the state.
    fn remove_dead_temporaries(home: &Path, folder: &Path, state: Option<&Self>) {
        let mut files = vec![Self::path(home, folder)];
        if let Some(state) = state {
            let rels = state.files.keys().chain(state.previous.keys());
            files.extend(
                rels.filter(|rel| link_on_the_way(folder, rel).is_none())
                    .map(|rel| place(folder, rel)),
            );
        }
        files::remove_dead_temporaries(&files);
    }
}

/// Refuses to write over what the program did not write: another plugin in
/// the folder, or a file of the person in the place of a skill's.
fn check_free(folder: &Path, wanted: &Files, state: Option<&State>) -> Result<(), String> {
    for (rel, file) in wanted {
        if let Some(link) = link_on_the_way(folder, rel) {
            return Err(format!(
                "{} is a link, and archestra does not write through it. Remove it, then try again",
                link.display()
            ));
        }
        if let Some(path) = in_the_way(folder, rel, file, wanted, state) {
            return Err(format!(
                "{} is there already, and archestra did not make it. Move it to another folder, then try again",
                path.display()
            ));
        }
    }
    Ok(())
}

/// What is in the place of the file at `rel`, or of a folder above it, and
/// is not the program's to replace.
fn in_the_way(
    folder: &Path,
    rel: &str,
    file: &Wanted,
    wanted: &Files,
    state: Option<&State>,
) -> Option<PathBuf> {
    // A file where the new skills have a folder.
    for (end, _) in rel.match_indices('/') {
        let above = &rel[..end];
        let path = place(folder, above);
        if path.is_file() {
            return (!state.is_some_and(|state| state.goes(folder, above, wanted))).then_some(path);
        }
    }
    let path = place(folder, rel);
    let free = if path.is_dir() {
        state.is_some_and(|state| state.folder_goes(folder, rel, wanted))
    } else {
        state.is_some_and(|state| state.name_of(folder, rel).is_some())
            || match std::fs::read(&path) {
                Ok(bytes) => bytes == file.bytes,
                Err(error) => error.kind() == io::ErrorKind::NotFound,
            }
    };
    (!free).then_some(path)
}

/// Makes the plugin's folder hold `wanted`: removes what the program wrote
/// before and is no longer in it, and writes what differs. The removal goes
/// first: a new name can be that of a file or folder that goes, in other
/// capitals too.
fn sync(
    home: &Path,
    folder: &Path,
    (name, whole): (&str, bool),
    wanted: &Files,
    state: Option<State>,
) -> Result<(), String> {
    State::remove_dead_temporaries(home, folder, state.as_ref());
    let mut state = {
        let (mut previous, refreshed_at) = state.map_or_else(Default::default, |state| {
            let mut previous = state.previous;
            previous.extend(state.files);
            (previous, state.refreshed_at)
        });
        let files: BTreeMap<String, String> = wanted
            .iter()
            .map(|(rel, file)| (rel.clone(), files::bytes_hash(&file.bytes)))
            .collect();
        previous.retain(|rel, hash| files.get(rel) != Some(hash));
        State {
            format: STATE_FORMAT,
            folder: folder.to_path_buf(),
            name: name.to_owned(),
            whole,
            refreshed_at,
            files,
            previous,
        }
    };
    // Before the first change: it names the files of before and of now.
    state.save(home)?;
    let gone: Vec<&String> = state
        .previous
        .keys()
        .filter(|rel| !wanted.contains_key(*rel))
        .collect();
    for rel in &gone {
        // The folder is the program's to replace, but a file that someone
        // changed is not removed under their hands.
        if link_on_the_way(folder, rel).is_none()
            && hash_at(folder, rel).is_some_and(|hash| state.wrote(rel, &hash))
        {
            delete(&place(folder, rel))?;
        }
    }
    files::remove_empty_folders(&folders_of(folder, gone.into_iter()));
    for (rel, file) in wanted {
        write(&place(folder, rel), file)?;
    }
    state.previous.clear();
    state.refreshed_at = now_seconds();
    state.save(home)
}

/// Takes the plugin out: the files that are still as the program wrote
/// them, the folders that are then empty, the address and the state.
fn remove(home: &Path, folder: &Path) -> Result<Vec<LeftAlone>, String> {
    let mut left_alone = Vec::new();
    let state = State::load(home, folder)?;
    State::remove_dead_temporaries(home, folder, state.as_ref());
    if let Some(state) = state {
        let rels: std::collections::BTreeSet<&String> =
            state.files.keys().chain(state.previous.keys()).collect();
        for rel in &rels {
            let path = place(folder, rel);
            let ours = match (link_on_the_way(folder, rel), hash_at(folder, rel)) {
                (None, None) if !path.exists() => continue,
                (None, Some(hash)) => state.wrote(rel, &hash),
                _ => false,
            };
            if ours {
                delete(&path)?;
            } else {
                left_alone.push(LeftAlone {
                    file: path,
                    key: String::new(),
                    reason: CHANGED_SINCE.to_owned(),
                });
            }
        }
        // One that a run left halfway has under two names went by the other.
        left_alone.retain(|left| std::fs::symlink_metadata(&left.file).is_ok());
        files::remove_empty_folders(&folders_of(folder, rels.into_iter()));
    }
    link::delete(home, folder)?;
    delete(&State::path(home, folder))?;
    files::remove_empty_folders(&[own_folder(home)]);
    Ok(left_alone)
}

fn write(path: &Path, file: &Wanted) -> Result<(), String> {
    let mode = if file.executable { 0o755 } else { 0o644 };
    let same = std::fs::read(path).is_ok_and(|bytes| bytes == file.bytes)
        && std::fs::metadata(path)
            .is_ok_and(|metadata| files::same_mode(files::mode_of(&metadata), mode));
    if same {
        return Ok(());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|error| at(parent, error))?;
    }
    files::write_temporary(path, &file.bytes, mode)
        .and_then(|temporary| files::rename_into_place(&temporary, path))
        .map_err(|error| at(path, error))
}

fn delete(path: &Path) -> Result<(), String> {
    match std::fs::remove_file(path) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(at(path, error)),
        _ => Ok(()),
    }
}

/// The folders of the files `rels`, the plugin's own folder included.
fn folders_of<'a>(folder: &Path, rels: impl Iterator<Item = &'a String>) -> Vec<PathBuf> {
    let mut folders: Vec<PathBuf> = rels
        .flat_map(|rel| {
            place(folder, rel)
                .ancestors()
                .skip(1)
                .take_while(|parent| parent.starts_with(folder))
                .map(Path::to_path_buf)
                .collect::<Vec<_>>()
        })
        .collect();
    folders.sort();
    folders.dedup();
    folders
}

/// The first symbolic link from the plugin's folder to the file at `rel`,
/// both included: a change behind one would be a change elsewhere.
fn link_on_the_way(folder: &Path, rel: &str) -> Option<PathBuf> {
    let path = place(folder, rel);
    path.ancestors()
        .take_while(|at| at.starts_with(folder))
        .filter(|at| {
            std::fs::symlink_metadata(at).is_ok_and(|metadata| metadata.file_type().is_symlink())
        })
        .last()
        .map(Path::to_path_buf)
}

fn place(folder: &Path, rel: &str) -> PathBuf {
    rel.split('/')
        .fold(folder.to_path_buf(), |path, part| path.join(part))
}

fn hash_at(folder: &Path, rel: &str) -> Option<String> {
    std::fs::read(place(folder, rel))
        .ok()
        .map(|bytes| files::bytes_hash(&bytes))
}

fn at(path: &Path, error: io::Error) -> String {
    format!("{}: {error}", path.display())
}

/// The program's own folder for the plugins of Antigravity.
fn own_folder(home: &Path) -> PathBuf {
    crate::layout::connect_dir(home).join(CLIENT_ID)
}

fn short_hash(folder: &Path) -> String {
    files::bytes_hash(folder.to_string_lossy().as_bytes())[..32].to_owned()
}

// ===================================================================
// The fetch

/// A folder that goes with this value.
struct Scratch(PathBuf);

impl Scratch {
    const START: &'static str = "fetch-";

    fn new(home: &Path) -> io::Result<Self> {
        let own = own_folder(home);
        // Those of a process that was killed.
        for entry in std::fs::read_dir(&own).into_iter().flatten().flatten() {
            let dead = entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix(Self::START)?.split('-').next())
                .and_then(|pid| pid.parse().ok())
                .is_some_and(|pid: u32| !files::is_running(pid));
            if dead {
                let _ = std::fs::remove_dir_all(entry.path());
            }
        }
        let folder = own.join(format!(
            "{}{}-{:08x}",
            Self::START,
            std::process::id(),
            fastrand::u32(..)
        ));
        std::fs::create_dir_all(&folder)?;
        Ok(Self(folder))
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
        if let Some(own) = self.0.parent() {
            files::remove_empty_folders(&[own.to_path_buf()]);
        }
    }
}

/// A marketplace as it was fetched. The folder goes with this value.
struct Checkout {
    copy: PathBuf,
    _scratch: Scratch,
}

/// What the plugins of one run share.
#[derive(Default)]
pub(crate) struct Shared {
    /// Each marketplace once, also one that could not be fetched: the
    /// plugins of a setup come from the same one.
    fetched: RefCell<BTreeMap<String, Result<Checkout, String>>>,
    /// The folders above the plugins that this run made.
    made: RefCell<Vec<PathBuf>>,
}

impl Shared {
    /// The files of the plugin `name` from the marketplace at `url`.
    fn files(
        &self,
        runner: &dyn CommandRunner,
        env: &CommandEnv,
        home: &Path,
        url: &str,
        name: &str,
        whole: bool,
    ) -> Result<Files, String> {
        let mut fetched = self.fetched.borrow_mut();
        let checkout = fetched
            .entry(url.to_owned())
            .or_insert_with(|| fetch(runner, env, home, url));
        match checkout {
            Ok(checkout) => files_of(&checkout.copy, name, whole),
            Err(error) => Err(error.clone()),
        }
    }

    /// The folders above the plugins that the setup made: `missing`, those
    /// of the plugins before in this run, and those of the earlier setup
    /// (`old`). Each plugin names them all: the last one that goes finds
    /// them empty.
    fn folders_made(&self, missing: Vec<PathBuf>, old: &[UndoEntry]) -> Vec<PathBuf> {
        let mut made = self.made.borrow_mut();
        let earlier = old.iter().filter_map(|entry| match &entry.undo {
            Undo::AntigravityPlugin(plugin) => Some(&plugin.created_dirs),
            _ => None,
        });
        for folder in missing.into_iter().chain(earlier.flatten().cloned()) {
            if !made.contains(&folder) {
                made.push(folder);
            }
        }
        made.clone()
    }
}

/// Fetches the marketplace at `url`.
fn fetch(
    runner: &dyn CommandRunner,
    env: &CommandEnv,
    home: &Path,
    url: &str,
) -> Result<Checkout, String> {
    let git = runner
        .find("git", env)
        .ok_or_else(|| "git was not found on this computer".to_owned())?;
    let scratch = Scratch::new(home).map_err(|error| at(&own_folder(home), error))?;
    let copy = scratch.0.join("copy");
    let hooks = scratch.0.join("no-hooks");
    let (address, header) = remote_of(url);
    let mut settings = vec![
        ("remote.archestra.url", address.clone()),
        // The files as they are served, on every system.
        ("core.autocrlf", "false".to_owned()),
        ("core.symlinks", "false".to_owned()),
        ("core.longpaths", "true".to_owned()),
        // Nothing of the person's git runs on them.
        ("core.hooksPath", hooks.to_string_lossy().into_owned()),
        ("core.fsmonitor", "false".to_owned()),
    ];
    let of_the_address = format!("http.{address}.extraHeader");
    if let Some(header) = header {
        settings.push((&of_the_address, header));
    }
    let env = super::git_credentials::without_credential_store(env, &[url]);
    let mut env = super::git_credentials::with_settings(&env, &settings);
    // The setup has the credential: git asks no person for one.
    for (variable, value) in [
        ("GIT_TERMINAL_PROMPT", "0"),
        ("GIT_ASKPASS", ""),
        ("GCM_INTERACTIVE", "never"),
    ] {
        env.set.push((variable.to_owned(), value.into()));
    }
    for variable in ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"] {
        env.remove.push(variable.to_owned());
    }
    let at_copy = copy.to_string_lossy().into_owned();
    let commands: [&[&str]; 3] = [
        &["init", "--quiet", "--template=", &at_copy],
        &[
            "-C",
            &at_copy,
            "fetch",
            "--quiet",
            "--depth",
            "1",
            "--no-tags",
            "archestra",
            "HEAD",
        ],
        &[
            "-C",
            &at_copy,
            "checkout",
            "--quiet",
            "--detach",
            "FETCH_HEAD",
        ],
    ];
    let secrets = secrets_of(url);
    for command in commands {
        let args: Vec<String> = command.iter().map(|arg| (*arg).to_owned()).collect();
        let output = runner
            .run_within(&git, &args, &env, GIT_LIMIT)
            .map_err(|error| format!("git did not fetch them ({error})"))?;
        if !output.success {
            let said = super::command::redact(output.output.trim(), &secrets);
            let said = said.lines().last().unwrap_or("it gave no reason");
            return Err(format!("git did not fetch them ({said})"));
        }
    }
    Ok(Checkout {
        copy,
        _scratch: scratch,
    })
}

/// The files of the plugin `name` in the marketplace at `copy`: all of them,
/// or its skills and the manifest that Antigravity asks for.
fn files_of(copy: &Path, name: &str, whole: bool) -> Result<Files, String> {
    let plugin = copy.join("plugins").join(name);
    if !plugin.is_dir() {
        return Err(format!("the marketplace has no plugin \"{name}\""));
    }
    let mut wanted = Files::new();
    if whole {
        collect(&plugin, "", &mut wanted)?;
        return Ok(wanted);
    }
    collect(&plugin.join("skills"), "skills", &mut wanted)?;
    let manifest = json!({
        "name": name,
        "description": "Skills that your organization shares with you. archestra keeps them up to date.",
    });
    wanted.insert(
        MANIFEST.to_owned(),
        Wanted {
            bytes: format!("{manifest:#}\n").into_bytes(),
            executable: false,
        },
    );
    Ok(wanted)
}

/// The files below `folder`, as `rel` and their names. Only files: a link
/// is not one of them.
fn collect(folder: &Path, rel: &str, wanted: &mut Files) -> Result<(), String> {
    let entries = match std::fs::read_dir(folder) {
        Ok(entries) => entries,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(at(folder, error)),
    };
    for entry in entries {
        let entry = entry.map_err(|error| at(folder, error))?;
        let path = entry.path();
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Err(format!("{} has a name that is not text", path.display()));
        };
        let rel = if rel.is_empty() {
            name.to_owned()
        } else {
            format!("{rel}/{name}")
        };
        // Of the entry itself: it follows no link.
        let metadata = entry.metadata().map_err(|error| at(&path, error))?;
        if metadata.is_dir() {
            collect(&path, &rel, wanted)?;
        } else if metadata.is_file() {
            wanted.insert(
                rel,
                Wanted {
                    bytes: std::fs::read(&path).map_err(|error| at(&path, error))?,
                    executable: files::mode_of(&metadata) & 0o100 != 0,
                },
            );
        }
    }
    Ok(())
}

/// The address of the marketplace with no credential in it, and the header
/// that carries the credential.
fn remote_of(url: &str) -> (String, Option<String>) {
    match (
        super::git_credentials::address(url),
        marketplace::credentials(url),
    ) {
        (Some(address), Some(credentials)) => {
            let credentials = super::base64::encode(credentials.as_bytes());
            (address, Some(format!("Authorization: Basic {credentials}")))
        }
        _ => (url.to_owned(), None),
    }
}

/// What a message of git must not show: the address, and the credential in
/// it.
fn secrets_of(url: &str) -> Vec<String> {
    let mut secrets = marketplace::secrets_of(url);
    if let Ok(parsed) = reqwest::Url::parse(url) {
        // A link of a share has its token in the path.
        secrets.extend(
            parsed
                .path_segments()
                .into_iter()
                .flatten()
                .filter(|segment| segment.starts_with("archestra_"))
                .map(str::to_owned),
        );
    }
    secrets
}

// ===================================================================
// The address

/// The address of the marketplace of a plugin's folder, in the credential
/// store of the system. As for Claude Desktop's credential
/// ([`super::desktop::secret`]), only a computer that keeps new sign-ins in
/// files has it in a file of mode 0600 instead.
///
/// A run that puts another address in its place keeps the one of before
/// beside it until the run is committed: a journal holds no credential, and
/// a run that is killed is rolled back by another process.
mod link {
    use std::io;
    use std::path::{Path, PathBuf};

    use super::{at, own_folder, short_hash};
    use crate::connect::files;
    use crate::grant::secrets;

    #[derive(Clone, Copy)]
    enum Which {
        Now,
        Before,
    }

    fn account(folder: &Path, which: Which) -> String {
        let what = match which {
            Which::Now => "antigravity-skills",
            Which::Before => "antigravity-skills-before",
        };
        format!("{what} {}", folder.display())
    }

    fn file_of(home: &Path, folder: &Path, which: Which) -> PathBuf {
        let end = match which {
            Which::Now => "link",
            Which::Before => "before.link",
        };
        own_folder(home).join(format!("{}.{end}", short_hash(folder)))
    }

    fn get(home: &Path, folder: &Path, which: Which) -> Result<Option<String>, String> {
        let file = file_of(home, folder, which);
        match std::fs::read_to_string(&file) {
            Ok(text) => Ok(Some(text)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                match secrets::read(&account(folder, which)) {
                    Ok(text) => Ok(text),
                    // A computer with no system store has nothing there.
                    Err(_) if secrets::preferred() == secrets::Store::File => Ok(None),
                    Err(error) => Err(error.to_string()),
                }
            }
            Err(error) => Err(at(&file, error)),
        }
    }

    fn put(home: &Path, folder: &Path, which: Which, url: &str) -> Result<(), String> {
        let file = file_of(home, folder, which);
        if secrets::preferred() == secrets::Store::File {
            return files::write_private(&file, url.as_bytes()).map_err(|error| at(&file, error));
        }
        secrets::write(&account(folder, which), url).map_err(|error| error.to_string())?;
        super::delete(&file)
    }

    fn drop_one(home: &Path, folder: &Path, which: Which) -> Result<(), String> {
        super::delete(&file_of(home, folder, which))?;
        match secrets::delete(&account(folder, which)) {
            Ok(()) => Ok(()),
            // A computer with no system store has nothing there.
            Err(_) if secrets::preferred() == secrets::Store::File => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }

    pub(super) fn read(home: &Path, folder: &Path) -> Result<Option<String>, String> {
        get(home, folder, Which::Now)
    }

    /// Keeps `url`, with no way back to the one of before.
    pub(super) fn keep(home: &Path, folder: &Path, url: &str) -> Result<(), String> {
        put(home, folder, Which::Now, url)?;
        forget_before(home, folder)
    }

    /// Keeps `url`, and what was there for a rollback ([`put_back`]).
    pub(super) fn replace(home: &Path, folder: &Path, url: &str) -> Result<(), String> {
        match read(home, folder)? {
            Some(before) if before == url => return Ok(()),
            Some(before) => put(home, folder, Which::Before, &before)?,
            None => {}
        }
        put(home, folder, Which::Now, url)
    }

    pub(super) fn put_back(home: &Path, folder: &Path) -> Result<(), String> {
        match get(home, folder, Which::Before)? {
            Some(before) => keep(home, folder, &before),
            None => Ok(()),
        }
    }

    pub(super) fn forget_before(home: &Path, folder: &Path) -> Result<(), String> {
        drop_one(home, folder, Which::Before)
    }

    pub(super) fn delete(home: &Path, folder: &Path) -> Result<(), String> {
        forget_before(home, folder)?;
        drop_one(home, folder, Which::Now)
    }
}

#[cfg(test)]
mod tests;
