//! Claude Code's setup from before receipts: what the installer script of
//! Archestra wrote (the backend's `agents/claude-code.ts`, its startup guard
//! and their helpers), each piece with how it is recognised here and the
//! undo entry that removes it. It is the inventory of the Disconnect prompt
//! (`setup-documents/disconnect.ts`):
//!
//! | Piece | Where | Recognised by | Removed by |
//! |---|---|---|---|
//! | Startup check | `~/.archestra/claude-startup-guard.*` (`.sh`, `.ps1` and the files beside them) | its name | deleting each file while it is unchanged |
//! | Its shell function | the `# >>> archestra claude guard >>>` block of `~/.bashrc`, `~/.zshrc`, `~/.bash_profile`, `~/.bash_login`, `~/.profile`; `profile.ps1` under `Documents\WindowsPowerShell` and `Documents\PowerShell` | the markers | taking the block out; a file that held only the block goes |
//! | Gateway | `mcpServers.<name>` of `.claude.json`, and `projects.<folder>.mcpServers.<name>` (local scope) | the name the startup check names (or the permission ledger), with an address of the setup | removing the key |
//! | Tool permissions | `permissions.allow` of `settings.json`, and the ledger `.archestra/claude-appa-permissions.json` | the rules the ledger lists for that gateway | taking out those rules, and the gateway's ledger entry |
//! | LLM proxy | `env` of `~/.claude/settings.json` (and of `$CLAUDE_CONFIG_DIR/settings.json`) | a base URL at an address of the setup, then the keys of its provider; keys only when they hold an Archestra key | removing each key, or putting back the user's own value from the installer's backup |
//! | Headers | the `X-Archestra-*` lines of `env.ANTHROPIC_CUSTOM_HEADERS` | their names, beside a proxy of the setup | taking out those lines (the key when nothing else is left) |
//! | Marketplace | `extraKnownMarketplaces.<name>` and Claude Code's plugin files | the name the startup check names, or a source at an address of the setup | `claude plugin marketplace remove`, then the declaration, the index entry and the clone |
//! | Skills, plugins | `enabledPlugins.<plugin>@<marketplace>` | the marketplace | `claude plugin uninstall`, then the key |
//! | Backups | `settings.json.archestra-backup`, `settings.json.archestra-guard-backup` | their names | deleting each file while it is unchanged |
//! | Refresh time | `${XDG_STATE_HOME:-~/.local/state}/archestra/claude-<marketplace>.refresh` (`%LOCALAPPDATA%\Archestra` on Windows) | its name | deleting it |
//!
//! The user's own values from before the installer are not known exactly:
//! the installer rewrote `settings.json` as a whole and kept one backup of
//! the first run. A value goes back only where the backup shows one under
//! the same key; everything else of the setup is removed.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{LegacySetup, origin_of};
use crate::connect::files::{bytes_hash, real_path};
use crate::connect::json_text::{Document, value_hash};
use crate::connect::paths::{Base, CLAUDE_CONFIG_DIR, Environment, ZDOTDIR};
use crate::connect::plan::{Part, Segment};
use crate::connect::profile::{self, Markers, Os, TakeOut, Text};
use crate::connect::undo::{
    CommandEntry, FilePrior, FileUndo, JsonKey, JsonListItems, JsonStringLines, MarketplaceEntry,
    Prior, ProfileBlockEntry, StoredCommandUndo, StoredKey, StoredRemoval, Undo, UndoEntry,
    line_hash, split_lines, without_lines,
};

pub const CLIENT_ID: &str = "claude-code";

/// The block of the startup guard: its markers are
/// `# >>> archestra claude guard >>>` and `# <<< archestra claude guard <<<`.
pub const GUARD_BLOCK: &str = "claude guard";

/// The startup guard and every file beside it (`.sh`, `.ps1`, `.skip`,
/// `.sh.prompt.md`, `.sh.instructions-*`, `.sh.update.*`, `.previous`,
/// `.update-lock/`): `~/.archestra/claude-startup-guard.*`.
pub const GUARD_FILES: &str = "claude-startup-guard.";

/// The ledger of the tool permission rules the installer added, by gateway.
pub const PERMISSIONS_LEDGER: &str = "claude-appa-permissions.json";

/// The backups of `settings.json` the installer and the guard made.
pub const SETTINGS_BACKUPS: [&str; 2] = [".archestra-backup", ".archestra-guard-backup"];

/// The prefixes of Archestra's keys.
pub const TOKEN_PREFIXES: [&str; 2] = ["arch_", "archestra_"];

/// The header lines the LLM proxy setup added, by name (lower case).
pub const HEADER_NAMES: [&str; 2] = ["x-archestra-agent-id", "x-archestra-virtual-key"];

pub const HEADERS_KEY: &str = "ANTHROPIC_CUSTOM_HEADERS";

/// The keys of the LLM proxy, by provider: the base URL first, then the
/// keys set with it, then the key that holds Archestra's key.
const ANTHROPIC_KEYS: ProxyKeys = ProxyKeys {
    base_url: "ANTHROPIC_BASE_URL",
    set_with: &["CLAUDE_CODE_GATEWAY_HINT_HEADERS"],
    token: "ANTHROPIC_AUTH_TOKEN",
};
const BEDROCK_KEYS: ProxyKeys = ProxyKeys {
    base_url: "ANTHROPIC_BEDROCK_BASE_URL",
    set_with: &[
        "CLAUDE_CODE_USE_BEDROCK",
        "AWS_REGION",
        "CLAUDE_CODE_GATEWAY_HINT_HEADERS",
    ],
    token: "AWS_BEARER_TOKEN_BEDROCK",
};

/// The path of the gateway's address: `<origin>/v1/mcp/<gateway>`.
const GATEWAY_PATH: &str = "/v1/mcp/";

/// The step ids of the entries. The commands of the skills and plugins have
/// the ids the plan gives them, so that a connect takes them over.
const STEP: &str = "claude-code.earlier";

struct ProxyKeys {
    base_url: &'static str,
    set_with: &'static [&'static str],
    token: &'static str,
}

/// The installer's paths on this computer.
struct Places {
    home: PathBuf,
    /// `~/.archestra`: the startup guard (always under the home folder).
    archestra: PathBuf,
    /// `${CLAUDE_CONFIG_DIR:-~/.claude}`.
    config_dir: PathBuf,
    /// `${CLAUDE_CONFIG_DIR:-~}`: `.claude.json` and the ledger's folder.
    config_home: PathBuf,
    custom_config: bool,
}

impl Places {
    fn new(env: &Environment) -> Self {
        let home = env.home().to_path_buf();
        Self {
            archestra: home.join(".archestra"),
            config_dir: env.resolve(Base::ClaudeConfigDir),
            config_home: env.resolve(Base::ClaudeConfigHome),
            custom_config: env.var(CLAUDE_CONFIG_DIR).is_some(),
            home,
        }
    }

    fn settings(&self) -> PathBuf {
        self.config_dir.join("settings.json")
    }

    /// The settings files the LLM proxy setup wrote: the shell installer
    /// always used `~/.claude/settings.json`, the rest of the setup the
    /// config folder.
    fn proxy_settings(&self) -> Vec<PathBuf> {
        let mut files = vec![self.home.join(".claude").join("settings.json")];
        if !files.contains(&self.settings()) {
            files.push(self.settings());
        }
        files
    }

    fn ledger(&self) -> PathBuf {
        self.config_home.join(".archestra").join(PERMISSIONS_LEDGER)
    }
}

/// Claude Code's setup from before receipts, when one of its startup
/// check's files or shell blocks is here. The rest of the setup is only
/// taken for the installer's when it points at an address the startup
/// check names.
pub(crate) fn find(os: Os, env: &Environment) -> Option<LegacySetup> {
    let places = Places::new(env);
    let guard_files = guard_files(&places.archestra);
    let blocks = profile_blocks(os, env);
    if guard_files.is_empty() && blocks.is_empty() {
        return None;
    }
    let guard = Guard::read(os, &places.archestra).unwrap_or_default();
    let ledger = read_json(&places.ledger());
    let mut own = guard.origins();
    if own.is_empty() {
        // No startup check left to name the deployment: the gateways of the
        // ledger name it by their addresses.
        own = ledger_gateway_origins(&places, ledger.as_ref());
    }

    let mut found = Found::default();
    let gateways = gateways(&places, &guard, ledger.as_ref(), &own, &mut found);
    let rules = permissions(&places, &guard, ledger.as_ref(), &gateways, &mut found);
    proxy(&places, &own, &rules, &mut found);
    let marketplaces = marketplaces(&places, &guard, &own, &mut found);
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
    for settings in places.proxy_settings() {
        for suffix in SETTINGS_BACKUPS {
            if let Some(file) = file_entry(&with_suffix(&settings, suffix), Vec::new()) {
                found.push(format!("{STEP}.backup.{index}"), None, Undo::File(file));
                index += 1;
            }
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

/// `true` when `url` is at an address of the setup.
fn at_own(url: &str, own: &[String]) -> bool {
    origin_of(url).is_some_and(|origin| own.contains(&origin))
}

fn has_token_prefix(value: &str) -> bool {
    TOKEN_PREFIXES
        .iter()
        .any(|prefix| value.starts_with(prefix))
}

fn read_json(path: &Path) -> Option<Document> {
    let bytes = fs::read(path).ok()?;
    Document::parse(&bytes).ok()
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

/// The files of `~/.archestra/claude-startup-guard.*`, by name, each with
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
    let name = format!("claude-{marketplace}.refresh");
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

/// The origins of the gateways the ledger names, when their address is a
/// gateway's (`/v1/mcp/...`).
fn ledger_gateway_origins(places: &Places, ledger: Option<&Document>) -> Vec<String> {
    let (Some(ledger), Some(claude_json)) =
        (ledger, read_json(&places.config_home.join(".claude.json")))
    else {
        return Vec::new();
    };
    let Some(names) = ledger.value().as_object() else {
        return Vec::new();
    };
    let mut origins = Vec::new();
    for name in names.keys() {
        let url = claude_json
            .get(&keys(&["mcpServers", name]))
            .and_then(|server| server.get("url"))
            .and_then(Value::as_str);
        if let Some(url) = url
            && let Ok(parsed) = reqwest::Url::parse(url)
            && parsed.path().starts_with(GATEWAY_PATH)
            && let Some(origin) = origin_of(url)
            && !origins.contains(&origin)
        {
            origins.push(origin);
        }
    }
    origins
}

/// The gateway entries of `.claude.json`: each name the guard or the
/// ledger names, with an address of the setup. Returns the names.
fn gateways(
    places: &Places,
    guard: &Guard,
    ledger: Option<&Document>,
    own: &[String],
    found: &mut Found,
) -> Vec<String> {
    let file = places.config_home.join(".claude.json");
    let Some(claude_json) = read_json(&file) else {
        return Vec::new();
    };
    let mut names: Vec<String> = guard.mcp_name.iter().cloned().collect();
    for name in ledger
        .and_then(|ledger| ledger.value().as_object())
        .into_iter()
        .flat_map(|listed| listed.keys())
    {
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    // The user scope, then the local scope of each project folder (the
    // Disconnect prompt removes both).
    let projects: Vec<String> = claude_json
        .get(&keys(&["projects"]))
        .and_then(Value::as_object)
        .map(|projects| projects.keys().cloned().collect())
        .unwrap_or_default();
    let scopes = std::iter::once(Vec::new()).chain(
        projects
            .into_iter()
            .map(|project| vec!["projects".to_owned(), project]),
    );
    let mut adopted: Vec<String> = Vec::new();
    let mut index = 0;
    for scope in scopes {
        for name in &names {
            let mut at = scope.clone();
            at.extend(keys(&["mcpServers", name]));
            let Some(server) = claude_json.get(&at) else {
                continue;
            };
            let Some(url) = server.get("url").and_then(Value::as_str) else {
                continue;
            };
            if Some(url) != guard.mcp_url.as_deref() && !at_own(url, own) {
                continue;
            }
            if let Some(origin) = origin_of(url) {
                found.origin(origin);
            }
            found.push(
                format!("{STEP}.mcp.{index}"),
                Some(Part::Tools),
                Undo::JsonKey(JsonKey {
                    file: file.clone(),
                    at,
                    replaced: Prior::of(None),
                    wrote: value_hash(server),
                    created_parents: 0,
                    created_file: false,
                    created_dirs: Vec::new(),
                    blank: None,
                    app_keys: Vec::new(),
                    app_own: Vec::new(),
                }),
            );
            index += 1;
            if !adopted.contains(name) {
                adopted.push(name.clone());
            }
        }
    }
    adopted
}

/// The permission rules the ledger lists for the gateways of the setup, and
/// their ledger entries. Rules of other gateways (another app's setup can
/// share the ledger) stay. Returns the rules.
fn permissions(
    places: &Places,
    guard: &Guard,
    ledger: Option<&Document>,
    gateways: &[String],
    found: &mut Found,
) -> Vec<String> {
    let Some(listed) = ledger.and_then(|ledger| ledger.value().as_object()) else {
        return Vec::new();
    };
    let ours: Vec<&String> = listed
        .keys()
        .filter(|name| gateways.contains(name) || guard.mcp_name.as_ref() == Some(*name))
        .collect();
    if ours.is_empty() {
        return Vec::new();
    }
    let mut rules: Vec<String> = Vec::new();
    for name in &ours {
        for rule in listed[name.as_str()]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !rules.iter().any(|known| known == rule) {
                rules.push(rule.to_owned());
            }
        }
    }

    let settings = places.settings();
    if let Some(document) = read_json(&settings) {
        let at = keys(&["permissions", "allow"]);
        let allowed: Vec<&str> = document
            .get(&at)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let added: Vec<String> = allowed
            .iter()
            .filter(|rule| rules.iter().any(|owned| owned == *rule))
            .map(|rule| (*rule).to_owned())
            .collect();
        if !added.is_empty() {
            let before = Before::of(&settings, &rules);
            let created_list = before.get(&at).is_none();
            let (created_parents, created_file) = before.made(&at);
            found.push(
                format!("{STEP}.permissions"),
                Some(Part::Tools),
                Undo::JsonListItems(JsonListItems {
                    file: settings,
                    at,
                    added,
                    borrowed: Vec::new(),
                    removed: Vec::new(),
                    created_list,
                    created_parents,
                    created_file,
                    created_dirs: Vec::new(),
                    blank: None,
                }),
            );
        }
    }

    let file = places.ledger();
    let only_ours = listed.keys().all(|name| ours.contains(&name));
    let created_dirs = if places.custom_config {
        vec![places.config_home.join(".archestra")]
    } else {
        Vec::new()
    };
    for (index, name) in ours.iter().enumerate() {
        found.push(
            format!("{STEP}.permissions-ledger.{index}"),
            Some(Part::Tools),
            Undo::JsonKey(JsonKey {
                file: file.clone(),
                at: vec![(*name).clone()],
                replaced: Prior::of(None),
                wrote: value_hash(&listed[name.as_str()]),
                created_parents: 0,
                created_file: only_ours,
                created_dirs: created_dirs.clone(),
                blank: None,
                app_keys: Vec::new(),
                app_own: Vec::new(),
            }),
        );
    }
    rules
}

/// What a settings file held before the installer, as far as its backup
/// shows it. The installer made the backup once, at its LLM proxy step,
/// after its permission rules went in: those rules come out of it.
struct Before(Option<Value>);

impl Before {
    fn of(file: &Path, rules: &[String]) -> Self {
        let Some(backup) = read_json(&with_suffix(file, SETTINGS_BACKUPS[0])) else {
            return Self(None);
        };
        let mut value = backup.value().clone();
        let mut no_permissions = false;
        if let Some(permissions) = value.get_mut("permissions").and_then(Value::as_object_mut) {
            if let Some(allow) = permissions.get_mut("allow").and_then(Value::as_array_mut) {
                allow.retain(|rule| {
                    !rule
                        .as_str()
                        .is_some_and(|rule| rules.iter().any(|own| own == rule))
                });
                if allow.is_empty() {
                    permissions.remove("allow");
                }
            }
            no_permissions = permissions.is_empty();
        }
        if no_permissions && let Some(object) = value.as_object_mut() {
            object.remove("permissions");
        }
        Self(Some(value))
    }

    fn get(&self, at: &[String]) -> Option<&Value> {
        at.iter()
            .try_fold(self.0.as_ref()?, |value, key| value.get(key))
    }

    /// What the installer made for a key at `at`: its top-level parent
    /// (`env`, `permissions`), and the file. With no backup, the file was
    /// not there either; an undo only takes out what it leaves empty.
    fn made(&self, at: &[String]) -> (usize, bool) {
        match &self.0 {
            None => (1, true),
            Some(value) => (
                usize::from(at.first().is_none_or(|top| value.get(top).is_none())),
                value.as_object().is_some_and(serde_json::Map::is_empty),
            ),
        }
    }
}

/// The LLM proxy keys and header lines in each settings file.
fn proxy(places: &Places, own: &[String], rules: &[String], found: &mut Found) {
    let mut index = 0;
    for file in places.proxy_settings() {
        let Some(document) = read_json(&file) else {
            continue;
        };
        let before = Before::of(&file, rules);
        let env = |key: &str| document.get(&keys(&["env", key]));
        let string = |key: &str| env(key).and_then(Value::as_str);
        let first_of_file = index;
        let mut chosen: Vec<&str> = Vec::new();
        for provider in [&ANTHROPIC_KEYS, &BEDROCK_KEYS] {
            if !string(provider.base_url).is_some_and(|url| at_own(url, own)) {
                continue;
            }
            if let Some(origin) = string(provider.base_url).and_then(origin_of) {
                found.origin(origin);
            }
            let token = string(provider.token).is_some_and(has_token_prefix);
            let wanted = std::iter::once(provider.base_url)
                .chain(provider.set_with.iter().copied())
                .chain(token.then_some(provider.token));
            for key in wanted {
                if env(key).is_some() && !chosen.contains(&key) {
                    chosen.push(key);
                }
            }
        }
        for key in chosen {
            let at = keys(&["env", key]);
            let Some(value) = document.get(&at) else {
                continue;
            };
            // The user's own value from before the installer, as its backup
            // kept it.
            let prior = before
                .get(&at)
                .filter(|value| !is_archestra_value(key, value, own));
            let (created_parents, created_file) = before.made(&at);
            found.push(
                format!("{STEP}.proxy.{index}"),
                Some(Part::Proxy),
                Undo::JsonKey(JsonKey {
                    file: file.clone(),
                    at,
                    replaced: Prior::of(prior),
                    wrote: value_hash(value),
                    created_parents,
                    created_file,
                    created_dirs: Vec::new(),
                    blank: None,
                    app_keys: Vec::new(),
                    app_own: Vec::new(),
                }),
            );
            index += 1;
        }
        // The header lines go with the proxy of the setup: with another
        // proxy (or none) they are not the installer's to take.
        if index == first_of_file {
            continue;
        }
        let at = keys(&["env", HEADERS_KEY]);
        if let Some(Value::String(text)) = document.get(&at) {
            let is_ours = |line: &str| HEADER_NAMES.contains(&header_name(line).as_str());
            let mut added_hashes: Vec<String> = Vec::new();
            for line in split_lines(text).iter().filter(|line| is_ours(line)) {
                let hash = line_hash(line);
                if !added_hashes.contains(&hash) {
                    added_hashes.push(hash);
                }
            }
            if !added_hashes.is_empty() {
                let rest = without_lines(text, is_ours);
                let (created_parents, created_file) = before.made(&at);
                found.push(
                    format!("{STEP}.proxy.headers.{index}"),
                    Some(Part::Proxy),
                    Undo::JsonStringLines(JsonStringLines {
                        file: file.clone(),
                        at,
                        added_hashes,
                        replaced: (!rest.trim().is_empty()).then_some(rest),
                        wrote: value_hash(&Value::String(text.clone())),
                        created_parents,
                        created_file,
                        created_dirs: Vec::new(),
                        blank: None,
                    }),
                );
                index += 1;
            }
        }
    }
}

/// A value of the backup that is itself Archestra's: no value of the user's
/// to put back.
fn is_archestra_value(key: &str, value: &Value, own: &[String]) -> bool {
    let Some(text) = value.as_str() else {
        return false;
    };
    if key == ANTHROPIC_KEYS.base_url || key == BEDROCK_KEYS.base_url {
        return at_own(text, own);
    }
    if key == ANTHROPIC_KEYS.token || key == BEDROCK_KEYS.token {
        return has_token_prefix(text);
    }
    false
}

/// The name of a header line, in lower case.
fn header_name(line: &str) -> String {
    line.split(':')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase()
}

/// The marketplaces of the setup and the skills and plugins installed from
/// them. Returns the names of the marketplaces.
fn marketplaces(places: &Places, guard: &Guard, own: &[String], found: &mut Found) -> Vec<String> {
    let settings_file = places.settings();
    let settings = read_json(&settings_file);
    let plugins = places.config_dir.join("plugins");
    let known = read_json(&plugins.join("known_marketplaces.json"));
    let installed = read_json(&plugins.join("installed_plugins.json"));

    let mut names: Vec<String> = guard.marketplace.iter().cloned().collect();
    let mut more: Vec<String> = Vec::new();
    if let Some(declared) = settings
        .as_ref()
        .and_then(|settings| settings.get(&keys(&["extraKnownMarketplaces"])))
        .and_then(Value::as_object)
    {
        more.extend(declared.keys().cloned());
    }
    if let Some(indexed) = known.as_ref().and_then(|known| known.value().as_object()) {
        more.extend(indexed.keys().cloned());
    }
    for name in more {
        if !names.contains(&name) {
            names.push(name);
        }
    }

    let mut adopted = Vec::new();
    let mut used = BTreeSet::new();
    for name in names {
        let declared = settings
            .as_ref()
            .and_then(|settings| settings.get(&keys(&["extraKnownMarketplaces", &name])));
        let indexed = known.as_ref().and_then(|known| known.get(&keys(&[&name])));
        let url = [declared, indexed]
            .into_iter()
            .flatten()
            .find_map(|entry| entry.get("source")?.get("url")?.as_str());
        let named_by_guard = guard.marketplace.as_ref() == Some(&name);
        let ours = match url.and_then(origin_of) {
            Some(origin) => own.contains(&origin),
            None => {
                named_by_guard
                    && (declared.is_some()
                        || indexed.is_some()
                        || plugins.join("marketplaces").join(&name).is_dir())
            }
        };
        if !ours {
            continue;
        }
        if let Some(origin) = url.and_then(origin_of) {
            found.origin(origin);
        }

        let suffix = format!("@{name}");
        let mut refs: Vec<String> = Vec::new();
        let mut add = |reference: String| {
            if !refs.contains(&reference) {
                refs.push(reference);
            }
        };
        let skills_ref = format!("{name}@{name}");
        let enabled = settings
            .as_ref()
            .and_then(|settings| settings.get(&keys(&["enabledPlugins"])))
            .and_then(Value::as_object);
        let installed_refs = installed
            .as_ref()
            .and_then(|installed| installed.get(&keys(&["plugins"])))
            .and_then(Value::as_object);
        let present = |reference: &str| {
            enabled.is_some_and(|enabled| enabled.contains_key(reference))
                || installed_refs.is_some_and(|installed| installed.contains_key(reference))
        };
        if present(&skills_ref) {
            add(skills_ref.clone());
        }
        if named_by_guard {
            for plugin in &guard.plugins {
                add(format!("{plugin}{suffix}"));
            }
        }
        for reference in enabled
            .into_iter()
            .flat_map(|enabled| enabled.keys())
            .chain(
                installed_refs
                    .into_iter()
                    .flat_map(|installed| installed.keys()),
            )
        {
            if reference.ends_with(&suffix) && reference != &skills_ref {
                add(reference.clone());
            }
        }
        let has_skills = refs.contains(&skills_ref);
        let marketplace_part = if has_skills || refs.is_empty() {
            Part::Skills
        } else {
            Part::Plugins
        };
        found.push(
            "claude-code.marketplace".to_owned(),
            Some(marketplace_part),
            Undo::ClaudeCodeMarketplace(MarketplaceEntry {
                name: name.clone(),
                was_present: false,
                claude_config_dir: places.config_dir.clone(),
                restore: None,
                no_helper: Vec::new(),
            }),
        );
        for reference in refs {
            let (step_id, part) = if reference == skills_ref {
                ("claude-code.skills".to_owned(), Part::Skills)
            } else {
                let plugin = reference.strip_suffix(&suffix).unwrap_or(&reference);
                (plugin_step_id(plugin, &mut used), Part::Plugins)
            };
            let key = vec!["enabledPlugins".to_owned(), reference.clone()];
            found.push(
                step_id,
                Some(part),
                Undo::Command(CommandEntry {
                    was_present: false,
                    undo: StoredCommandUndo {
                        argv: Some(vec![
                            "claude".to_owned(),
                            "plugin".to_owned(),
                            "uninstall".to_owned(),
                            reference.clone(),
                        ]),
                        cleanup: vec![StoredRemoval {
                            file: settings_file.clone(),
                            at: key.iter().cloned().map(Segment::Key).collect(),
                            when: None,
                        }],
                    },
                    present: Some(StoredKey {
                        file: settings_file.clone(),
                        at: key,
                    }),
                }),
            );
        }
        adopted.push(name);
    }
    adopted
}

/// `claude-code.plugin.<slug>`: the step id the plan gives a plugin (the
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
    let mut id = format!("claude-code.plugin.{slug}");
    let mut n = 2;
    while used.contains(&id) {
        id = format!("claude-code.plugin.{slug}-{n}");
        n += 1;
    }
    used.insert(id.clone());
    id
}

/// What the startup guard names at its top: the gateway, the marketplace
/// and its plugins, and the addresses it checks. "Trust them over a guess",
/// as the Disconnect prompt says.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(crate) struct Guard {
    pub mcp_name: Option<String>,
    pub mcp_url: Option<String>,
    pub marketplace: Option<String>,
    pub plugins: Vec<String>,
    /// The addresses it checks (`GUARD_URLS`), then its health address.
    pub urls: Vec<String>,
}

impl Guard {
    /// The guard of this system first, then the other one.
    fn read(os: Os, archestra: &Path) -> Option<Self> {
        let sh = ("claude-startup-guard.sh", parse_sh as fn(&str) -> Self);
        let powershell = (
            "claude-startup-guard.ps1",
            parse_powershell as fn(&str) -> Self,
        );
        let order = match os {
            Os::Unix => [sh, powershell],
            Os::Windows => [powershell, sh],
        };
        order.into_iter().find_map(|(name, parse)| {
            let bytes = fs::read(archestra.join(name)).ok()?;
            let text = String::from_utf8_lossy(&bytes);
            Some(parse(text.trim_start_matches('\u{feff}')))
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

fn parse_powershell(text: &str) -> Guard {
    let after = |name: &str| after_assignment(text, name).map(|rest| rest.trim_start());
    // `$Name = 'value'`: the name with its ` ` before the `=`.
    let scalar = |name: &str| {
        after(name)
            .and_then(ps_string)
            .map(|(value, _)| value)
            .filter(|value| !value.is_empty())
    };
    let mut urls = Vec::new();
    if let Some(remotes) = after("$Remotes ") {
        let end = remotes.find("\n)").unwrap_or(remotes.len());
        let mut rest = &remotes[..end];
        while let Some(at) = rest.find("Url = ") {
            rest = &rest[at + "Url = ".len()..];
            if let Some((url, used)) = ps_string(rest) {
                urls.push(url);
                rest = &rest[used..];
            }
        }
    }
    urls.extend(scalar("$HealthUrl "));
    Guard {
        mcp_name: scalar("$McpServerName "),
        mcp_url: scalar("$McpServerUrl "),
        marketplace: scalar("$SkillsMarketplaceName "),
        plugins: after("$PluginNames ").map(ps_array).unwrap_or_default(),
        urls,
    }
}

#[cfg(test)]
mod tests;
