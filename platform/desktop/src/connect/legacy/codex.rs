//! Codex's setup from before receipts: what the installer script of
//! Archestra wrote (the backend's `agents/codex.ts`, its startup guard
//! `guard/clients/codex.ts` and the guard's helper `payloads/codex-handoff.ts`),
//! each piece with how it is recognised here and the undo entry that removes
//! it. It is the inventory of the Disconnect prompt
//! (`setup-documents/disconnect.ts`). `config.toml` is
//! `${CODEX_HOME:-~/.codex}/config.toml`.
//!
//! | Piece | Where | Recognised by | Removed by |
//! |---|---|---|---|
//! | Gateway | `[mcp_servers.<name>]` of `config.toml`, with the `required = true` of an installer that still wrote it and the `tools.<tool>` approvals under it | the name the startup check names, with an address of the setup | removing the table (`codex.mcp`) |
//! | LLM proxy | `[model_providers.<proxy>]` and its `http_headers`, between `# >>> archestra:<proxy> >>>` and `# <<< archestra:<proxy> <<<` | the markers (or an address the startup check names), and a base URL at an address of the setup | removing the table (`codex.proxy.provider`) |
//! | Its selection | the top-level `model_provider = "<proxy>"` | that name | putting back the user's own value from `config.toml.archestra-backup`, or removing it (`codex.proxy.select`) |
//! | Direct tool mode | the `# >>> archestra:codex-direct:<section> >>>` blocks: `web_search`, `model_catalog_json` and `[features] code_mode_host`, with the user's earlier lines as `# original: ...` | the markers | each key back to its `# original` value, or removed |
//! | Its model list | `archestra-direct-model-catalog.json` in the Codex folder | its name, beside the blocks | deleting it while it is unchanged |
//! | Sign-in | `auth.json` in the Codex folder (`codex login --with-api-key`) | an `OPENAI_API_KEY` that starts with `arch_` or `archestra_`, no ChatGPT sign-in, beside a proxy of the setup | `codex logout`; without `codex`, removing that key |
//! | Marketplace | `[marketplaces.<name>]` and Codex's clone | the name the startup check names, or a source at an address of the setup | `codex plugin marketplace remove`, then the table (`codex.marketplace`) |
//! | Plugins | `[plugins."<plugin>@<marketplace>"]` | the marketplace | `codex plugin remove`, then the table (`codex.plugin.<slug>`) |
//! | Startup check | `~/.archestra/codex-startup-guard.*` (`.sh`, `.ps1`, `.skip`, `.sh.prompt.md`, `.sh.handoff.cjs`, `.sh.update.*`, `.sh.instructions-*`, `.ps1.verify.ps1`, and the files beside them) | its name | deleting each file while it is unchanged |
//! | Its shell function | the `# >>> archestra codex guard >>>` block of `~/.bashrc`, `~/.zshrc`, `~/.bash_profile`, `~/.bash_login`, `~/.profile`; `profile.ps1` under `Documents\WindowsPowerShell` and `Documents\PowerShell` | the markers | taking the block out; a file that held only the block goes |
//! | Refresh time | `${XDG_STATE_HOME:-~/.local/state}/archestra/codex-<marketplace>.refresh` (`%LOCALAPPDATA%\Archestra` on Windows) | its name | deleting it |
//! | Backup | `config.toml.archestra-backup`, and the work files of an interrupted run (`.archestra-tmp`, `.archestra-next`, `.archestra-required`) | their names | deleting each file while it is unchanged |
//!
//! The user's own values from before the installer are known in two places:
//! the backup the installer made once, before its first change, and the
//! `# original:` lines of the direct tool mode blocks. A value goes back
//! only where one of them shows it; everything else of the setup is
//! removed. An `# original:` line can hold the installer's own value: on
//! some computers it wrote a block over the lines of its block of before.
//! Such a line names the installer's model list, or stands beside a line
//! that does and holds what the block sets. It is not the user's, and the
//! key is removed: put back, `model_catalog_json` would name a file that
//! the same disconnect deletes, and Codex would not start.
//!
//! The entries of the gateway, the provider, its selection, the marketplace
//! and the plugins target what the plan of `archestra connect` targets, so
//! that a connect takes them over.
//!
//! The marker comments: `config.toml` is edited key by key. A start
//! marker and the `# original:` lines go with the first key of their block;
//! the user's lines above the marker stay where they were, and an end
//! marker whose start marker is gone goes too (`toml_text`). So a
//! disconnect gives back the user's text, but for their `model_provider`
//! line, which the installer moved to the top of the file.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{LegacySetup, origin_of};
use crate::connect::files::{bytes_hash, real_path};
use crate::connect::json_text::value_hash;
use crate::connect::paths::{Base, Environment, ZDOTDIR};
use crate::connect::plan::{Part, Segment, When};
use crate::connect::profile::{self, Markers, Os, TakeOut, Text};
use crate::connect::steps::toml::read_file;
use crate::connect::toml_text::TomlDoc;
use crate::connect::undo::{
    CodexMarketplaceEntry, CommandEntry, FilePrior, FileUndo, JsonKey, Prior, ProfileBlockEntry,
    StoredCommandUndo, StoredKey, StoredRemoval, Undo, UndoEntry,
};

pub const CLIENT_ID: &str = "codex";

/// The block of the startup guard: its markers are
/// `# >>> archestra codex guard >>>` and `# <<< archestra codex guard <<<`.
pub const GUARD_BLOCK: &str = "codex guard";

/// The startup guard and every file beside it:
/// `~/.archestra/codex-startup-guard.*`.
pub const GUARD_FILES: &str = "codex-startup-guard.";

/// The suffixes of the files the installer made beside `config.toml`: its
/// backup, then the work files of a run that stopped half way.
pub const CONFIG_FILES: [&str; 4] = [
    ".archestra-backup",
    ".archestra-tmp",
    ".archestra-next",
    ".archestra-required",
];

/// The model list of the direct tool mode, in the Codex folder.
pub const DIRECT_CATALOG: &str = "archestra-direct-model-catalog.json";

/// The prefixes of Archestra's keys.
pub const TOKEN_PREFIXES: [&str; 2] = ["arch_", "archestra_"];

/// `archestra:codex-direct:<section>`: the blocks of the direct tool mode.
const DIRECT_PREFIX: &str = "codex-direct:";

/// The step ids of the entries that no step of the plan has.
const STEP: &str = "codex.earlier";

/// The installer's paths on this computer.
struct Places {
    /// `~/.archestra`: the startup guard (always under the home folder).
    archestra: PathBuf,
    /// `${CODEX_HOME:-~/.codex}`.
    codex_home: PathBuf,
}

impl Places {
    fn new(env: &Environment) -> Self {
        Self {
            archestra: env.home().join(".archestra"),
            codex_home: env.resolve(Base::CodexHome),
        }
    }

    fn config(&self) -> PathBuf {
        self.codex_home.join("config.toml")
    }

    fn auth(&self) -> PathBuf {
        self.codex_home.join("auth.json")
    }
}

/// Codex's setup from before receipts, when one of its startup check's
/// files or shell blocks is here. The rest of the setup is only taken for
/// the installer's when it points at an address the startup check names
/// (or, with no startup check left, the provider block names).
pub(crate) fn find(os: Os, env: &Environment) -> Option<LegacySetup> {
    let places = Places::new(env);
    let guard_files = guard_files(&places.archestra);
    let blocks = profile_blocks(os, env);
    if guard_files.is_empty() && blocks.is_empty() {
        return None;
    }
    let guard = Guard::read(os, &places.archestra).unwrap_or_default();
    let config_file = places.config();
    let text = fs::read(&config_file)
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned());
    let config = Config {
        file: config_file.clone(),
        doc: text
            .as_deref()
            .and_then(|text| TomlDoc::parse(text.as_bytes()).ok()),
        text: text.unwrap_or_default(),
        before: Before::of(&with_suffix(&config_file, CONFIG_FILES[0])),
    };
    let marked = marked_providers(&config.text);
    let mut own = guard.origins();
    if own.is_empty() {
        // No startup check left to name the deployment: the provider blocks
        // the installer marked name it by their addresses.
        own = marked
            .iter()
            .filter_map(|name| provider_url(&config, name))
            .filter_map(|url| origin_of(&url))
            .collect();
    }

    let mut found = Found::default();
    gateway(&config, &guard, &own, &mut found);
    let proxies = proxy(&config, &guard, &marked, &own, &mut found);
    if !proxies.is_empty() || guard.kinds.iter().any(|kind| kind == "proxy") {
        direct(&config, &places, &mut found);
        sign_in(&places, &mut found);
    }
    let marketplaces = marketplaces(&config, &places, &guard, &own, &mut found);
    for (index, block) in blocks.into_iter().enumerate() {
        found.push(
            format!("{STEP}.launch.profile.{index}"),
            Some(Part::Launch),
            Undo::ProfileBlock(block),
        );
    }
    for (index, (path, dirs)) in guard_files.into_iter().enumerate() {
        if let Some(file) = file_entry(&path, dirs) {
            found.push(
                format!("{STEP}.launch.file.{index}"),
                Some(Part::Launch),
                Undo::File(file),
            );
        }
    }
    for (index, name) in marketplaces
        .iter()
        .chain(guard.marketplace.iter())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .enumerate()
    {
        let stamp = refresh_stamp(os, env, name);
        let folder = stamp.parent().map(Path::to_path_buf);
        if let Some(file) = file_entry(&stamp, folder.into_iter().collect()) {
            found.push(
                format!("{STEP}.launch.refresh.{index}"),
                Some(Part::Launch),
                Undo::File(file),
            );
        }
    }
    let mut index = 0;
    for suffix in CONFIG_FILES {
        if let Some(file) = file_entry(&with_suffix(&config_file, suffix), Vec::new()) {
            found.push(format!("{STEP}.backup.{index}"), None, Undo::File(file));
            index += 1;
        }
    }
    for origin in own {
        found.origin(origin);
    }
    Some(LegacySetup {
        origins: found.origins,
        entries: found.entries,
    })
}

#[derive(Default)]
struct Found {
    entries: Vec<UndoEntry>,
    origins: Vec<String>,
}

impl Found {
    fn push(&mut self, step_id: String, part: Option<Part>, undo: Undo) {
        self.entries.push(UndoEntry {
            step_id,
            part,
            undo,
        });
    }

    fn origin(&mut self, origin: String) {
        if !self.origins.contains(&origin) {
            self.origins.push(origin);
        }
    }
}

/// `config.toml` now, and as its backup shows it before the installer.
struct Config {
    file: PathBuf,
    /// `None`: no file, or not TOML.
    doc: Option<TomlDoc>,
    text: String,
    before: Before,
}

impl Config {
    fn get(&self, at: &[String]) -> Option<Value> {
        self.doc.as_ref()?.get(at)
    }

    /// A key the installer set: removed, or put back to `prior`.
    fn key(&self, at: Vec<String>, prior: Option<&Value>, created_parents: usize) -> Option<Undo> {
        let value = self.get(&at)?;
        Some(Undo::TomlKey(JsonKey {
            file: self.file.clone(),
            replaced: Prior::of(prior),
            wrote: value_hash(&value),
            created_parents,
            created_file: self.before.0.is_none(),
            created_dirs: Vec::new(),
            blank: None,
            app_keys: Vec::new(),
            app_own: Vec::new(),
            at,
        }))
    }
}

/// What `config.toml` held before the installer, as far as its backup
/// shows it. The installer made the backup once, before its first change
/// of the file; with no backup, the file was not there.
struct Before(Option<TomlDoc>);

impl Before {
    fn of(backup: &Path) -> Self {
        if !backup.is_file() {
            return Self(None);
        }
        // A backup that is not TOML shows nothing; the file was there.
        Self(Some(read_file(backup).unwrap_or_else(TomlDoc::empty)))
    }

    fn get(&self, at: &[String]) -> Option<Value> {
        self.0.as_ref()?.get(at)
    }

    /// The parents of `at` the installer made.
    fn made(&self, at: &[String]) -> usize {
        match &self.0 {
            None => at.len().saturating_sub(1),
            Some(doc) => doc.missing_parents(at),
        }
    }
}

/// `true` when `url` is at an address of the setup.
fn at_own(url: &str, own: &[String]) -> bool {
    origin_of(url).is_some_and(|origin| own.contains(&origin))
}

fn has_token_prefix(value: &str) -> bool {
    TOKEN_PREFIXES
        .iter()
        .any(|prefix| value.starts_with(prefix))
}

fn keys(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// A whole file the installer wrote: deleted while it holds what is there
/// now. A rollback puts it back from the journal.
fn file_entry(path: &Path, created_dirs: Vec<PathBuf>) -> Option<FileUndo> {
    let metadata = fs::symlink_metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    Some(FileUndo {
        path: path.to_path_buf(),
        replaced: FilePrior::Absent { absent: true },
        wrote: Some(bytes_hash(&bytes)),
        created_dirs,
    })
}

/// The files of `~/.archestra/codex-startup-guard.*`, by name, each with
/// the folder it is in when that folder is one of them (the lock folder of
/// the guard's refresh).
fn guard_files(archestra: &Path) -> Vec<(PathBuf, Vec<PathBuf>)> {
    let Ok(entries) = fs::read_dir(archestra) else {
        return Vec::new();
    };
    let mut names: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| {
            path.file_name()
                .is_some_and(|name| name.to_string_lossy().starts_with(GUARD_FILES))
        })
        .collect();
    names.sort();
    let mut files = Vec::new();
    for path in names {
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.is_file() {
            files.push((path, Vec::new()));
        } else if metadata.is_dir() {
            let Ok(inside) = fs::read_dir(&path) else {
                continue;
            };
            let mut inner: Vec<PathBuf> = inside.flatten().map(|entry| entry.path()).collect();
            inner.sort();
            for file in inner {
                if fs::symlink_metadata(&file).is_ok_and(|metadata| metadata.is_file()) {
                    files.push((file, vec![path.clone()]));
                }
            }
        }
    }
    files
}

/// The profile files the installer wrote its block into, and those the
/// guard's own uninstall looks at.
fn profile_candidates(os: Os, env: &Environment) -> Vec<PathBuf> {
    let home = env.home();
    let mut files: Vec<PathBuf> = match os {
        Os::Unix => [
            ".zshrc",
            ".bashrc",
            ".bash_profile",
            ".bash_login",
            ".profile",
        ]
        .iter()
        .map(|name| home.join(name))
        .collect(),
        Os::Windows => ["WindowsPowerShell", "PowerShell"]
            .iter()
            .map(|edition| env.documents().join(edition).join("profile.ps1"))
            .collect(),
    };
    if os == Os::Unix
        && let Some(zdotdir) = env.var(ZDOTDIR)
    {
        let zshrc = PathBuf::from(zdotdir).join(".zshrc");
        if !files.contains(&zshrc) {
            files.push(zshrc);
        }
    }
    files
}

/// The guard's block in each profile file that has one. A file that holds
/// nothing but the block was made by the installer (`touch`, or
/// `Set-Content` on Windows): it goes with the block.
fn profile_blocks(os: Os, env: &Environment) -> Vec<ProfileBlockEntry> {
    let markers = Markers::new(GUARD_BLOCK);
    let mut blocks: Vec<ProfileBlockEntry> = Vec::new();
    for candidate in profile_candidates(os, env) {
        let Ok(raw) = fs::read(&candidate) else {
            continue;
        };
        let Ok(text) = Text::decode(&raw) else {
            continue;
        };
        let Some(wrote) = profile::inner_hash(&text.bytes, &markers) else {
            continue;
        };
        let Ok(file) = real_path(&candidate) else {
            continue;
        };
        if blocks.iter().any(|block| block.file == file) {
            continue;
        }
        let created_file = matches!(
            profile::take_out(&text.bytes, &markers, &wrote, None, false),
            TakeOut::Done(after) if after.is_empty()
        );
        blocks.push(ProfileBlockEntry {
            file,
            block: GUARD_BLOCK.to_owned(),
            wrote,
            replaced: None,
            added_line_end: false,
            created_file,
            created_dirs: Vec::new(),
        });
    }
    blocks
}

/// Where the guard kept the time of the last marketplace refresh.
fn refresh_stamp(os: Os, env: &Environment, marketplace: &str) -> PathBuf {
    let name = format!("codex-{marketplace}.refresh");
    match os {
        Os::Unix => env
            .var("XDG_STATE_HOME")
            .map(PathBuf::from)
            .filter(|folder| folder.is_absolute())
            .unwrap_or_else(|| env.home().join(".local").join("state"))
            .join("archestra")
            .join(name),
        Os::Windows => env
            .var("LOCALAPPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| env.home().join("AppData").join("Local"))
            .join("Archestra")
            .join(name),
    }
}

/// The gateway the startup check names, when `config.toml` has it with an
/// address of the setup.
fn gateway(config: &Config, guard: &Guard, own: &[String], found: &mut Found) {
    let Some(name) = &guard.mcp_name else {
        return;
    };
    let at = keys(&["mcp_servers", name]);
    let Some(url) = config
        .get(&at)
        .and_then(|server| server.get("url")?.as_str().map(str::to_owned))
    else {
        return;
    };
    if Some(&url) != guard.mcp_url.as_ref() && !at_own(&url, own) {
        return;
    }
    if let Some(origin) = origin_of(&url) {
        found.origin(origin);
    }
    // A server of the user's under this name, before the installer
    // replaced it.
    let prior = config.before.get(&at).filter(|server| {
        !server
            .get("url")
            .and_then(Value::as_str)
            .is_some_and(|url| at_own(url, own))
    });
    let created_parents = config.before.made(&at);
    if let Some(undo) = config.key(at, prior.as_ref(), created_parents) {
        found.push("codex.mcp".to_owned(), Some(Part::Tools), undo);
    }
}

/// The names of the provider blocks the installer marked in `config.toml`
/// (`# >>> archestra:<proxy> >>>`), in the order of the file.
fn marked_providers(text: &str) -> Vec<String> {
    let mut names: Vec<String> = Vec::new();
    for line in text.lines() {
        let Some(name) = line
            .trim_end()
            .strip_prefix("# >>> archestra:")
            .and_then(|rest| rest.strip_suffix(" >>>"))
        else {
            continue;
        };
        if !name.is_empty() && !name.starts_with(DIRECT_PREFIX) && !names.iter().any(|n| n == name)
        {
            names.push(name.to_owned());
        }
    }
    names
}

fn provider_url(config: &Config, name: &str) -> Option<String> {
    config
        .get(&keys(&["model_providers", name, "base_url"]))?
        .as_str()
        .map(str::to_owned)
}

/// The LLM proxy's providers and their selection. Returns the names of the
/// providers.
fn proxy(
    config: &Config,
    guard: &Guard,
    marked: &[String],
    own: &[String],
    found: &mut Found,
) -> Vec<String> {
    let mut names: Vec<String> = marked.to_vec();
    // A provider whose markers are gone still has the address the startup
    // check checks.
    if let Some(Value::Object(providers)) = config.get(&keys(&["model_providers"])) {
        for (name, provider) in &providers {
            let url = provider.get("base_url").and_then(Value::as_str);
            if url.is_some_and(|url| guard.urls.iter().any(|known| known == url))
                && !names.contains(name)
            {
                names.push(name.clone());
            }
        }
    }
    let mut adopted: Vec<String> = Vec::new();
    for name in names {
        let Some(url) = provider_url(config, &name) else {
            continue;
        };
        if !at_own(&url, own) {
            continue;
        }
        if let Some(origin) = origin_of(&url) {
            found.origin(origin);
        }
        let at = keys(&["model_providers", &name]);
        let prior = config.before.get(&at).filter(|provider| {
            !provider
                .get("base_url")
                .and_then(Value::as_str)
                .is_some_and(|url| at_own(url, own))
        });
        let created_parents = config.before.made(&at);
        if let Some(undo) = config.key(at, prior.as_ref(), created_parents) {
            let step_id = if adopted.is_empty() {
                "codex.proxy.provider".to_owned()
            } else {
                format!("{STEP}.proxy.provider.{}", adopted.len())
            };
            found.push(step_id, Some(Part::Proxy), undo);
            adopted.push(name);
        }
    }
    let at = keys(&["model_provider"]);
    if let Some(Value::String(selected)) = config.get(&at)
        && adopted.contains(&selected)
    {
        // The user's own choice from before the installer, as its backup
        // kept it (the installer took every top-level `model_provider` out).
        let prior = config.before.get(&at).filter(|value| {
            !value
                .as_str()
                .is_some_and(|name| adopted.iter().any(|a| a == name))
        });
        if let Some(undo) = config.key(at, prior.as_ref(), 0) {
            found.push("codex.proxy.select".to_owned(), Some(Part::Proxy), undo);
        }
    }
    adopted
}

/// The keys of the direct tool mode blocks, each back to its `# original`
/// line or removed, and the model list they name.
fn direct(config: &Config, places: &Places, found: &mut Found) {
    let mut index = 0;
    for block in direct_blocks(&config.text) {
        for (at, created_parents) in &block.managed {
            let prior = block.earlier(at, config.get(at).as_ref());
            if let Some(undo) = config.key(at.clone(), prior, *created_parents) {
                found.push(format!("{STEP}.direct.{index}"), Some(Part::Proxy), undo);
                index += 1;
            }
        }
    }
    let catalog = places.codex_home.join(DIRECT_CATALOG);
    if let Some(file) = file_entry(&catalog, Vec::new()) {
        found.push(
            format!("{STEP}.direct.catalog"),
            Some(Part::Proxy),
            Undo::File(file),
        );
    }
}

/// A block of the direct tool mode: the keys it set, each with the number
/// of parent tables it made, and the user's lines it took out.
#[derive(Debug, Default, PartialEq)]
struct DirectBlock {
    managed: Vec<(Vec<String>, usize)>,
    originals: Vec<(Vec<String>, Value)>,
}

impl DirectBlock {
    /// The user's value of `at` from before the installer: the first
    /// `# original:` line of the key that is not the installer's own.
    /// `now`: what the key holds. The installer's own lines are those that
    /// name its model list and, in a block that has one, those that hold
    /// what the installer sets.
    fn earlier(&self, at: &[String], now: Option<&Value>) -> Option<&Value> {
        let over_its_own = self
            .originals
            .iter()
            .any(|(path, value)| names_direct_catalog(path, value));
        self.originals
            .iter()
            .filter(|(path, _)| path == at)
            .map(|(_, value)| value)
            .find(|value| {
                !names_direct_catalog(at, value)
                    && !(over_its_own && installer_sets(at, value, now))
            })
    }
}

/// `model_catalog_json` with the installer's model list as its value: by
/// its name, or by a path to it (the installer wrote the whole path at
/// first, with the separators of its system).
fn names_direct_catalog(at: &[String], value: &Value) -> bool {
    at == ["model_catalog_json"]
        && value
            .as_str()
            .and_then(|file| file.rsplit(['/', '\\']).next())
            == Some(DIRECT_CATALOG)
}

/// `value` is what the direct tool mode sets `at` to (`updateDirectConfig`
/// of the guard's helper). An inline `features` table is the user's with
/// one key changed: there, what the block holds now.
fn installer_sets(at: &[String], value: &Value, now: Option<&Value>) -> bool {
    let path: Vec<&str> = at.iter().map(String::as_str).collect();
    match path.as_slice() {
        ["web_search"] => value == "disabled",
        ["features", "code_mode_host"] => value == &Value::Bool(false),
        _ => Some(value) == now,
    }
}

/// What a version of this program from before left of the direct tool mode
/// when it took the installer's setup over: the keys of the blocks, while
/// their model list is gone. That version put `model_catalog_json` back to
/// an `# original:` line of the installer's own, and deleted the file the
/// line names; Codex then does not start. The entries take the keys out as
/// a disconnect of the old setup does now. Empty: the installer is still on
/// this computer (its startup check builds the list again), the list is
/// there (an installer in WSL can keep it for a `config.toml` that Windows
/// shares), or `config.toml` has no such block.
pub(crate) fn leftover(os: Os, env: &Environment) -> Vec<UndoEntry> {
    let places = Places::new(env);
    let config_file = places.config();
    // Most computers end here: no block of the direct tool mode.
    let Some(text) = fs::read(&config_file)
        .ok()
        .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
        .filter(|text| text.contains(DIRECT_PREFIX))
    else {
        return Vec::new();
    };
    if places.codex_home.join(DIRECT_CATALOG).exists()
        || !guard_files(&places.archestra).is_empty()
        || !profile_blocks(os, env).is_empty()
    {
        return Vec::new();
    }
    let config = Config {
        doc: TomlDoc::parse(text.as_bytes()).ok(),
        text,
        // The installer's backup went with its setup: the file stays, and
        // no table of the user's is taken for the installer's.
        before: Before(Some(TomlDoc::empty())),
        file: config_file,
    };
    let mut found = Found::default();
    direct(&config, &places, &mut found);
    found.entries
}

/// The direct tool mode blocks of `config.toml`, as the guard's helper
/// wrote them (`updateDirectConfig`): the `root` block before the first
/// table, the block of a table right after its header, or at the end of
/// the file with the header in it. A table that Codex added later inside a
/// block is not the block's.
fn direct_blocks(text: &str) -> Vec<DirectBlock> {
    let mut blocks = Vec::new();
    let mut lines = text.lines().map(str::trim_end);
    let mut table: Vec<String> = Vec::new();
    while let Some(line) = lines.next() {
        if let Some(header) = table_header(line) {
            table = header;
            continue;
        }
        let Some(section) = line
            .strip_prefix("# >>> archestra:")
            .and_then(|rest| rest.strip_suffix(" >>>"))
            .and_then(|marker| marker.strip_prefix(DIRECT_PREFIX))
        else {
            continue;
        };
        let end = format!("# <<< archestra:{DIRECT_PREFIX}{section} <<<");
        let mut block = DirectBlock::default();
        let mut scope: Vec<String> = if section == "root" {
            Vec::new()
        } else {
            table.clone()
        };
        let mut made = 0;
        let mut foreign = false;
        for line in lines.by_ref() {
            if line == end {
                break;
            }
            if foreign {
                continue;
            }
            if let Some(original) = line.strip_prefix("# original: ") {
                for (path, value) in assignments(original) {
                    block.originals.push((prefixed(&scope, path), value));
                }
                continue;
            }
            if let Some(header) = table_header(line) {
                if section != "root" && header == [section.to_owned()] && block.managed.is_empty() {
                    scope = header;
                    made = 1;
                    continue;
                }
                foreign = true;
                continue;
            }
            for (path, _) in assignments(line) {
                block.managed.push((prefixed(&scope, path), made));
            }
        }
        // After the block, the table the text is in is the one before it,
        // or the one the block opened.
        table = scope;
        blocks.push(block);
    }
    blocks
}

fn prefixed(scope: &[String], path: Vec<String>) -> Vec<String> {
    scope.iter().cloned().chain(path).collect()
}

/// The key path of a `[table]` header line.
fn table_header(line: &str) -> Option<Vec<String>> {
    let line = line.trim();
    if !line.starts_with('[') || line.starts_with("[[") {
        return None;
    }
    let doc: toml_edit::DocumentMut = line.parse().ok()?;
    let mut path = Vec::new();
    let mut table = doc.as_table();
    loop {
        let mut items = table.iter();
        let (key, item) = items.next()?;
        path.push(key.to_owned());
        let inner = item.as_table()?;
        if inner.is_empty() {
            return Some(path);
        }
        table = inner;
    }
}

/// The key paths and values of one `key = value` line: a dotted key is a
/// path, an inline table one value.
fn assignments(line: &str) -> Vec<(Vec<String>, Value)> {
    let Ok(doc) = TomlDoc::parse(line.as_bytes()) else {
        return Vec::new();
    };
    let Ok(parsed) = line.parse::<toml_edit::DocumentMut>() else {
        return Vec::new();
    };
    fn walk(table: &dyn toml_edit::TableLike, path: &mut Vec<String>, out: &mut Vec<Vec<String>>) {
        for (key, item) in table.iter() {
            path.push(key.to_owned());
            match item.as_table_like() {
                Some(inner) if !item.is_inline_table() => walk(inner, path, out),
                _ => out.push(path.clone()),
            }
            path.pop();
        }
    }
    let mut paths = Vec::new();
    walk(parsed.as_table(), &mut Vec::new(), &mut paths);
    paths
        .into_iter()
        .filter_map(|path| doc.get(&path).map(|value| (path, value)))
        .collect()
}

/// `codex logout`, when Codex is signed in with an Archestra key: the
/// installer's `codex login --with-api-key`. A ChatGPT sign-in or the
/// user's own key stays.
fn sign_in(places: &Places, found: &mut Found) {
    let file = places.auth();
    let Some(auth) = fs::read(&file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
    else {
        return;
    };
    if auth.get("auth_mode").and_then(Value::as_str) == Some("chatgpt") {
        return;
    }
    if !auth
        .get("OPENAI_API_KEY")
        .and_then(Value::as_str)
        .is_some_and(has_token_prefix)
    {
        return;
    }
    found.push(
        format!("{STEP}.sign-in"),
        Some(Part::Proxy),
        Undo::Command(CommandEntry {
            was_present: false,
            undo: StoredCommandUndo {
                argv: Some(keys(&["codex", "logout"])),
                // Without `codex`, only the key goes, and only while it is
                // still Archestra's.
                cleanup: vec![StoredRemoval {
                    file: file.clone(),
                    at: vec![Segment::Key("OPENAI_API_KEY".to_owned())],
                    when: Some(When {
                        string_starts_with: Some(
                            TOKEN_PREFIXES.iter().map(|p| (*p).to_owned()).collect(),
                        ),
                    }),
                }],
            },
            present: Some(StoredKey {
                file,
                at: keys(&["OPENAI_API_KEY"]),
            }),
        }),
    );
}

/// The marketplaces of the setup and the plugins installed from them.
/// Returns the names of the marketplaces.
fn marketplaces(
    config: &Config,
    places: &Places,
    guard: &Guard,
    own: &[String],
    found: &mut Found,
) -> Vec<String> {
    let recorded = config.get(&keys(&["marketplaces"]));
    let plugins = config.get(&keys(&["plugins"]));
    let plugin_refs: Vec<&String> = plugins
        .as_ref()
        .and_then(Value::as_object)
        .map(|plugins| plugins.keys().collect())
        .unwrap_or_default();
    let mut names: Vec<String> = guard.marketplace.iter().cloned().collect();
    for name in recorded
        .as_ref()
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|recorded| recorded.keys())
    {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    let mut adopted = Vec::new();
    let mut used = BTreeSet::new();
    for name in names {
        let entry = recorded.as_ref().and_then(|recorded| recorded.get(&name));
        let suffix = format!("@{name}");
        let mut refs: Vec<String> = Vec::new();
        let named_by_guard = guard.marketplace.as_ref() == Some(&name);
        if named_by_guard {
            for plugin in &guard.plugins {
                let reference = format!("{plugin}{suffix}");
                if plugin_refs.contains(&&reference) {
                    refs.push(reference);
                }
            }
        }
        for reference in &plugin_refs {
            if reference.ends_with(&suffix) && !refs.contains(reference) {
                refs.push((*reference).clone());
            }
        }
        let source = entry.and_then(|entry| entry.get("source")?.as_str());
        let ours = match source.and_then(origin_of) {
            Some(origin) => own.contains(&origin),
            None => named_by_guard && (entry.is_some() || !refs.is_empty()),
        };
        if !ours {
            continue;
        }
        if let Some(origin) = source.and_then(origin_of) {
            found.origin(origin);
        }
        // A marketplace serves skills unless the setup said it has none
        // (the backend's `skillsPart`).
        let part = if named_by_guard && guard.no_skills && !refs.is_empty() {
            Part::Plugins
        } else {
            Part::Skills
        };
        found.push(
            "codex.marketplace".to_owned(),
            Some(part),
            Undo::CodexMarketplace(CodexMarketplaceEntry {
                name: name.clone(),
                was_present: false,
                codex_home: places.codex_home.clone(),
                restore: None,
                no_helper: Vec::new(),
            }),
        );
        for reference in refs {
            let plugin = reference.strip_suffix(&suffix).unwrap_or(&reference);
            let key = keys(&["plugins", &reference]);
            found.push(
                plugin_step_id(plugin, &mut used),
                Some(Part::Plugins),
                Undo::Command(CommandEntry {
                    was_present: false,
                    undo: StoredCommandUndo {
                        argv: Some(keys(&["codex", "plugin", "remove", &reference])),
                        cleanup: vec![StoredRemoval {
                            file: config.file.clone(),
                            at: key.iter().cloned().map(Segment::Key).collect(),
                            when: None,
                        }],
                    },
                    present: Some(StoredKey {
                        file: config.file.clone(),
                        at: key,
                    }),
                }),
            );
        }
        adopted.push(name);
    }
    adopted
}

/// `codex.plugin.<slug>`: the step id the plan gives a plugin (the
/// backend's `pluginStepId`), so that a connect takes the entry over.
fn plugin_step_id(plugin: &str, used: &mut BTreeSet<String>) -> String {
    let mut slug = String::new();
    let mut in_run = false;
    for c in plugin.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-') {
            slug.push(c);
            in_run = false;
        } else if !in_run {
            slug.push('-');
            in_run = true;
        }
    }
    let slug: String = slug
        .trim_start_matches(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .chars()
        .take(96)
        .collect();
    let slug = if slug.is_empty() {
        "plugin".to_owned()
    } else {
        slug
    };
    let mut id = format!("codex.plugin.{slug}");
    let mut n = 2;
    while used.contains(&id) {
        id = format!("codex.plugin.{slug}-{n}");
        n += 1;
    }
    used.insert(id.clone());
    id
}

/// What the startup guard names at its top: the gateway, the marketplace
/// and its plugins, and the addresses it checks with their kinds. "Trust
/// them over a guess", as the Disconnect prompt says.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Guard {
    pub mcp_name: Option<String>,
    pub mcp_url: Option<String>,
    pub marketplace: Option<String>,
    pub plugins: Vec<String>,
    /// The addresses it checks (`GUARD_URLS`), then its health address.
    pub urls: Vec<String>,
    /// The kind of each address it checks: `proxy`, `mcp`, `skills`.
    pub kinds: Vec<String>,
    /// Its refresh state (`.update.json`) says the marketplace has no
    /// skills, only plugins.
    pub no_skills: bool,
}

impl Guard {
    /// The guard of this system first, then the other one.
    fn read(os: Os, archestra: &Path) -> Option<Self> {
        let sh = ("codex-startup-guard.sh", parse_sh as fn(&str) -> Self);
        let powershell = (
            "codex-startup-guard.ps1",
            parse_powershell as fn(&str) -> Self,
        );
        let order = match os {
            Os::Unix => [sh, powershell],
            Os::Windows => [powershell, sh],
        };
        order.into_iter().find_map(|(name, parse)| {
            let bytes = fs::read(archestra.join(name)).ok()?;
            let text = String::from_utf8_lossy(&bytes);
            let mut guard = parse(text.trim_start_matches('\u{feff}'));
            // Only this flag is read: the state also holds the clone URL.
            guard.no_skills = fs::read(archestra.join(format!("{name}.update.json")))
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                .and_then(|state| state.pointer("/context/skills/hasSkills")?.as_bool())
                == Some(false);
            Some(guard)
        })
    }

    /// The origins of its addresses: the gateway's first.
    fn origins(&self) -> Vec<String> {
        let mut origins: Vec<String> = Vec::new();
        for url in self.mcp_url.iter().chain(&self.urls) {
            if let Some(origin) = origin_of(url)
                && !origins.contains(&origin)
            {
                origins.push(origin);
            }
        }
        origins
    }
}

/// The text after the first `name=` at the start of a line.
fn after_assignment<'t>(text: &'t str, name: &str) -> Option<&'t str> {
    let mut start = 0;
    while let Some(found) = text[start..].find(name) {
        let at = start + found;
        let line_start = at == 0 || text.as_bytes()[at - 1] == b'\n';
        if line_start && let Some(rest) = text[at + name.len()..].strip_prefix('=') {
            return Some(rest);
        }
        start = at + name.len();
    }
    None
}

/// One word of a POSIX shell, as the installer quoted it (`'...'`, with
/// `'\''` for a quote), and the bytes it took. Ends at white space or at
/// one of `stop`.
fn sh_word(text: &str, stop: &[char]) -> Option<(String, usize)> {
    let mut word = String::new();
    let mut chars = text.char_indices().peekable();
    let mut any = false;
    while let Some(&(at, c)) = chars.peek() {
        match c {
            c if c.is_whitespace() || stop.contains(&c) => return any.then_some((word, at)),
            '\'' => {
                chars.next();
                any = true;
                loop {
                    match chars.next() {
                        None => return None,
                        Some((_, '\'')) => break,
                        Some((_, c)) => word.push(c),
                    }
                }
            }
            '\\' => {
                chars.next();
                let (_, c) = chars.next()?;
                word.push(c);
                any = true;
            }
            // The installer quoted every value in single quotes.
            '"' | '$' | '`' => return None,
            c => {
                chars.next();
                word.push(c);
                any = true;
            }
        }
    }
    any.then_some((word, text.len()))
}

/// The words of a bash array, `(word word ...)`.
fn sh_array(text: &str) -> Vec<String> {
    let Some(mut rest) = text.strip_prefix('(') else {
        return Vec::new();
    };
    let mut words = Vec::new();
    loop {
        rest = rest.trim_start_matches([' ', '\t']);
        if rest.is_empty() || rest.starts_with([')', '\n', '\r']) {
            return words;
        }
        let Some((word, used)) = sh_word(rest, &[')']) else {
            return words;
        };
        words.push(word);
        rest = &rest[used..];
    }
}

fn parse_sh(text: &str) -> Guard {
    let scalar = |name: &str| {
        after_assignment(text, name)
            .and_then(|rest| sh_word(rest, &[]))
            .map(|(word, _)| word)
            .filter(|word| !word.is_empty())
    };
    let mut urls: Vec<String> = after_assignment(text, "GUARD_URLS")
        .map(sh_array)
        .unwrap_or_default();
    urls.extend(scalar("HEALTH_URL"));
    Guard {
        mcp_name: scalar("MCP_SERVER_NAME"),
        mcp_url: scalar("MCP_SERVER_URL"),
        marketplace: scalar("SKILLS_MARKETPLACE_NAME"),
        plugins: scalar("PLUGIN_NAMES")
            .map(|names| {
                names
                    .lines()
                    .filter(|name| !name.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default(),
        urls,
        kinds: after_assignment(text, "GUARD_KINDS")
            .map(sh_array)
            .unwrap_or_default(),
        no_skills: false,
    }
}

/// A PowerShell string in single quotes (`''` for a quote), and the bytes
/// it took with the quotes.
fn ps_string(text: &str) -> Option<(String, usize)> {
    let rest = text.strip_prefix('\'')?;
    let mut value = String::new();
    let mut chars = rest.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        if c != '\'' {
            value.push(c);
            continue;
        }
        if chars.peek().is_some_and(|&(_, next)| next == '\'') {
            chars.next();
            value.push('\'');
            continue;
        }
        return Some((value, at + 2));
    }
    None
}

/// The strings of `@('a', 'b')`.
fn ps_array(text: &str) -> Vec<String> {
    let Some(mut rest) = text.strip_prefix("@(") else {
        return Vec::new();
    };
    let mut values = Vec::new();
    loop {
        rest = rest.trim_start_matches([' ', ',', '\t']);
        let Some((value, used)) = ps_string(rest) else {
            return values;
        };
        values.push(value);
        rest = &rest[used..];
    }
}

/// The values of `<field> = '...'` in the `$Remotes` list, in order.
fn ps_remote_fields(remotes: &str, field: &str) -> Vec<String> {
    let needle = format!("{field} = ");
    let mut values = Vec::new();
    let mut rest = remotes;
    while let Some(at) = rest.find(&needle) {
        rest = &rest[at + needle.len()..];
        if let Some((value, used)) = ps_string(rest) {
            values.push(value);
            rest = &rest[used..];
        }
    }
    values
}

fn parse_powershell(text: &str) -> Guard {
    let after = |name: &str| after_assignment(text, name).map(|rest| rest.trim_start());
    // `$Name = 'value'`: the name with its ` ` before the `=`.
    let scalar = |name: &str| {
        after(name)
            .and_then(ps_string)
            .map(|(value, _)| value)
            .filter(|value| !value.is_empty())
    };
    let remotes = after("$Remotes ").map(|remotes| {
        let end = remotes.find("\n)").unwrap_or(remotes.len());
        &remotes[..end]
    });
    let mut urls = remotes
        .map(|remotes| ps_remote_fields(remotes, "Url"))
        .unwrap_or_default();
    urls.extend(scalar("$HealthUrl "));
    Guard {
        mcp_name: scalar("$McpServerName "),
        mcp_url: scalar("$McpServerUrl "),
        marketplace: scalar("$SkillsMarketplaceName "),
        plugins: after("$PluginNames ").map(ps_array).unwrap_or_default(),
        urls,
        kinds: remotes
            .map(|remotes| ps_remote_fields(remotes, "Kind"))
            .unwrap_or_default(),
        no_skills: false,
    }
}

#[cfg(test)]
mod tests;
