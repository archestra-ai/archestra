//! The `antigravityPlugin` step: the shared skills as a plugin of
//! Antigravity, which the program keeps up to date.
//!
//! The Antigravity app, its IDE and its CLI read the plugins in
//! `~/.gemini/config/plugins/<plugin>/`, and a folder that is put there is
//! one of them. None of the three can add a private marketplace, so the
//! program does what the marketplace of another app does: it fetches the
//! skills with git, writes them into the plugin's folder, and does it again
//! about once a day from the agent ([`watch_in_agent`]).
//!
//! - The address of the marketplace carries a credential. It is kept in the
//!   credential store of the system ([`link`]), and git gets it through its
//!   environment: it is in no argument, and in no file of the fetch.
//! - The program changes only files that it wrote. A file of the state
//!   ([`State`]) names them with their hashes, and is written before the
//!   first of them, so a run that dies halfway leaves none that nobody
//!   knows. A file of someone else in the place of one fails the step.
//! - The undo removes those files and the folders that are then empty. A
//!   file that someone changed or added stays, and is named.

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
use super::paths::Environment;
use super::plan::{AntigravityPlugin, Step};
use super::receipt;
use super::steps::{Record, StepCx, journal_entry};
use super::undo::{
    AntigravityPluginEntry, CHANGED_SINCE, LeftAlone, Mode, Target, Undo, UndoCx, Undone,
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
    let failure = |reason: String| {
        StepError::Failed(format!(
            "Could not add the shared skills to Antigravity: {reason}"
        ))
    };
    // Before the first change: a fetch that fails leaves all as it was.
    let wanted = fetch(
        cx.runner,
        cx.command_env,
        home,
        &plugin.name,
        &plugin.clone_url,
    )
    .map_err(failure)?;
    let state = State::load(home, &folder).map_err(failure)?;
    check_free(&folder, &wanted, state.as_ref()).map_err(failure)?;

    let old = match cx.old_entry(&target) {
        Some(Undo::AntigravityPlugin(old)) => Some(old),
        _ => None,
    };
    let before = match cx.changed_before(&target) {
        // The step runs again in this run: what was there before it is what
        // its first try found.
        Some(Undo::AntigravityPlugin(first)) => first.clone(),
        _ => AntigravityPluginEntry {
            folder: folder.clone(),
            was_present: state.is_some(),
            created_dirs: folder
                .parent()
                .map(files::missing_folders)
                .unwrap_or_default(),
        },
    };
    let entry = AntigravityPluginEntry {
        was_present: false,
        created_dirs: old.map_or_else(
            || before.created_dirs.clone(),
            |old| old.created_dirs.clone(),
        ),
        ..before.clone()
    };
    let entries = vec![journal_entry(
        step,
        Some(Undo::AntigravityPlugin(before)),
        Undo::AntigravityPlugin(entry),
    )];
    record(&entries)?;
    (cx.edit.before_change)()?;
    link::replace(home, &folder, &plugin.clone_url).map_err(failure)?;
    sync(home, &folder, &plugin.name, &wanted, state).map_err(failure)?;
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

/// Keeps the skills up to date for as long as the process runs, on a thread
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
                            tracing::info!("Antigravity's shared skills are up to date");
                        }
                        LOOK_EVERY
                    }
                    Err(error) => {
                        tracing::warn!(%error, "Antigravity's shared skills were not updated");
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

/// Fetches the skills again when the last time was a day ago.
fn refresh(home: &Path, runner: &dyn CommandRunner, now: u64) -> Result<Refreshed, String> {
    let Some((setup_id, folder)) = connected_plugin(home) else {
        return Ok(Refreshed::NotNow);
    };
    let Some(state) = State::load(home, &folder)? else {
        return Ok(Refreshed::NotNow);
    };
    // A time in the future is one of a clock that was wrong.
    if now
        .checked_sub(state.refreshed_at)
        .is_some_and(|age| age < REFRESH_INTERVAL_SECONDS)
    {
        return Ok(Refreshed::NotNow);
    }
    let Some(url) = link::read(home, &folder)? else {
        return Err("the credential store has no address for them".to_owned());
    };
    let env = Environment::of_this_process(home);
    let paths = super::paths::Paths::resolve([super::paths::Base::Home], &env, None);
    let command_env = super::git_credentials::without_credential_store(
        &super::transaction::command_env(&env, &paths, CLIENT_ID),
        &[&url],
    );
    // With no lock held: a connect of the person does not wait for it.
    let wanted = fetch(runner, &command_env, home, &state.name, &url)?;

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
    if connected_plugin(home) != Some((setup_id, folder.clone()))
        || !matches!(journal::load(home, CLIENT_ID), Ok(None))
        || link::read(home, &folder)?.as_ref() != Some(&url)
    {
        return Ok(Refreshed::NotNow);
    }
    let Some(state) = State::load(home, &folder)? else {
        return Ok(Refreshed::NotNow);
    };
    check_free(&folder, &wanted, Some(&state))?;
    let name = state.name.clone();
    sync(home, &folder, &name, &wanted, Some(state))?;
    Ok(Refreshed::Done)
}

/// The setup of Antigravity on this computer, and its plugin's folder.
fn connected_plugin(home: &Path) -> Option<(String, PathBuf)> {
    let receipt = receipt::load(home, CLIENT_ID).ok()??;
    let folder = receipt.undo.iter().find_map(|entry| match &entry.undo {
        Undo::AntigravityPlugin(plugin) => Some(plugin.folder.clone()),
        _ => None,
    })?;
    Some((receipt.setup_id, folder))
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

    fn knows(&self, rel: &str) -> bool {
        self.files.contains_key(rel) || self.previous.contains_key(rel)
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
        if state.is_some_and(|state| state.knows(rel)) {
            continue;
        }
        let path = place(folder, rel);
        match std::fs::read(&path) {
            Ok(bytes) if bytes == file.bytes => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            _ => {
                return Err(format!(
                    "{} is there already, and archestra did not make it. Move it to another folder, then try again",
                    path.display()
                ));
            }
        }
    }
    Ok(())
}

/// Makes the plugin's folder hold `wanted`: writes what differs, and
/// removes what the program wrote before and is no longer in it.
fn sync(
    home: &Path,
    folder: &Path,
    name: &str,
    wanted: &Files,
    state: Option<State>,
) -> Result<(), String> {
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
            refreshed_at,
            files,
            previous,
        }
    };
    // Before the first change: it names the files of before and of now.
    state.save(home)?;
    for (rel, file) in wanted {
        write(&place(folder, rel), file)?;
    }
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
    state.previous.clear();
    state.refreshed_at = now_seconds();
    state.save(home)
}

/// Takes the plugin out: the files that are still as the program wrote
/// them, the folders that are then empty, the address and the state.
fn remove(home: &Path, folder: &Path) -> Result<Vec<LeftAlone>, String> {
    let mut left_alone = Vec::new();
    if let Some(state) = State::load(home, folder)? {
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

/// The files of the plugin `name` from the marketplace at `url`: its
/// skills, and the manifest that Antigravity asks for.
fn fetch(
    runner: &dyn CommandRunner,
    env: &CommandEnv,
    home: &Path,
    name: &str,
    url: &str,
) -> Result<Files, String> {
    let git = runner
        .find("git", env)
        .ok_or_else(|| "git was not found on this computer".to_owned())?;
    let scratch = Scratch::new(home).map_err(|error| at(&own_folder(home), error))?;
    let copy = scratch.0.join("copy");
    let hooks = scratch.0.join("no-hooks");
    let settings = [
        ("remote.archestra.url", url.to_owned()),
        // The files as they are served, on every system.
        ("core.autocrlf", "false".to_owned()),
        ("core.symlinks", "false".to_owned()),
        ("core.longpaths", "true".to_owned()),
        // Nothing of the person's git runs on them.
        ("core.hooksPath", hooks.to_string_lossy().into_owned()),
        ("core.fsmonitor", "false".to_owned()),
    ];
    let mut env = super::git_credentials::with_settings(env, &settings);
    // The address has the credential: git asks no person for one.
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
    let plugin = copy.join("plugins").join(name);
    if !plugin.is_dir() {
        return Err(format!("the marketplace has no plugin \"{name}\""));
    }
    let mut wanted = Files::new();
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
        let rel = format!("{rel}/{name}");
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

/// What a message of git must not show: the address, and the credential in
/// it.
fn secrets_of(url: &str) -> Vec<String> {
    let mut secrets = vec![url.to_owned()];
    if let Ok(parsed) = reqwest::Url::parse(url) {
        secrets.extend(parsed.password().map(str::to_owned));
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
mod link {
    use std::io;
    use std::path::{Path, PathBuf};
    use std::sync::Mutex;

    use super::{at, own_folder, short_hash};
    use crate::connect::files;
    use crate::grant::secrets;

    fn account(folder: &Path) -> String {
        format!("antigravity-skills {}", folder.display())
    }

    pub(super) fn file_of(home: &Path, folder: &Path) -> PathBuf {
        own_folder(home).join(format!("{}.link", short_hash(folder)))
    }

    /// What a run of this process replaced, for its rollback: in memory
    /// only, as a journal holds no credential.
    static REPLACED: Mutex<Vec<(PathBuf, String)>> = Mutex::new(Vec::new());

    fn take_replaced(folder: &Path) -> Option<String> {
        let mut replaced = REPLACED.lock().unwrap_or_else(|error| error.into_inner());
        let index = replaced.iter().position(|(of, _)| of == folder)?;
        Some(replaced.swap_remove(index).1)
    }

    pub(super) fn read(home: &Path, folder: &Path) -> Result<Option<String>, String> {
        let file = file_of(home, folder);
        match std::fs::read_to_string(&file) {
            Ok(text) => Ok(Some(text)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                secrets::read(&account(folder)).map_err(|error| error.to_string())
            }
            Err(error) => Err(at(&file, error)),
        }
    }

    fn write(home: &Path, folder: &Path, url: &str) -> Result<(), String> {
        let file = file_of(home, folder);
        if secrets::preferred() == secrets::Store::File {
            return files::write_private(&file, url.as_bytes()).map_err(|error| at(&file, error));
        }
        secrets::write(&account(folder), url).map_err(|error| error.to_string())?;
        super::delete(&file)
    }

    /// Keeps `url`, and what was there for a rollback ([`put_back`]).
    pub(super) fn replace(home: &Path, folder: &Path, url: &str) -> Result<(), String> {
        let before = read(home, folder)?;
        if before.as_deref() == Some(url) {
            return Ok(());
        }
        write(home, folder, url)?;
        take_replaced(folder);
        if let Some(before) = before {
            REPLACED
                .lock()
                .unwrap_or_else(|error| error.into_inner())
                .push((folder.to_path_buf(), before));
        }
        Ok(())
    }

    pub(super) fn put_back(home: &Path, folder: &Path) -> Result<(), String> {
        match take_replaced(folder) {
            Some(before) => write(home, folder, &before),
            None => Ok(()),
        }
    }

    pub(super) fn delete(home: &Path, folder: &Path) -> Result<(), String> {
        super::delete(&file_of(home, folder))?;
        match secrets::delete(&account(folder)) {
            Ok(()) => Ok(()),
            // A computer with no system store has nothing there.
            Err(_) if secrets::preferred() == secrets::Store::File => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(test)]
mod tests;
