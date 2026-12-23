//! Undo entries, and their replay: one piece of code for a rollback, a
//! disconnect and the recovery after a crash (design §9.3, rule 3).
//!
//! An undo goes by key, never by file. A key goes back to the value it
//! replaced only when it still holds what the setup wrote (its hash). A
//! value that someone changed since is left alone and listed.

use std::fmt;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::command::{CommandEnv, CommandRunner};
use super::edit::{self, Content, EditCx, JsonChange, LockKind, Planned, StepError};
use super::files::{self, Snapshot};
use super::json_text::{Document, JsonError, missing_parents, value_hash};
use super::paths::Paths;
use super::plan::{Part, Segment, When};
use super::profile::{self, Markers, TakeOut, Text};

pub use super::profile::BlockText;
use super::progress::{Line, Progress};
use super::toml_text::is_toml;

/// One undo entry: what one step did, and how it is undone. Entries are
/// kept in the order the steps ran, and replayed backwards.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoEntry {
    pub step_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<Part>,
    #[serde(flatten)]
    pub undo: Undo,
}

/// The kinds of undo entries. A new kind is one more variant here and one
/// more arm in [`undo_one`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Undo {
    JsonKey(JsonKey),
    JsonKeyRemoved(JsonKeyRemoved),
    JsonListItems(JsonListItems),
    JsonStringLines(JsonStringLines),
    File(FileUndo),
    ProfileBlock(ProfileBlockEntry),
    Command(CommandEntry),
    ClaudeCodeMarketplace(MarketplaceEntry),
    /// A TOML key the setup set (Codex's `config.toml`). The fields are
    /// those of a JSON key; `blank` is not used.
    TomlKey(JsonKey),
    /// A TOML key the setup removed; `position` and `text` are not used.
    TomlKeyRemoved(JsonKeyRemoved),
    CodexMarketplace(CodexMarketplaceEntry),
    /// The setup's profile, listed and applied in Claude Desktop.
    ClaudeDesktopProfile(DesktopProfileEntry),
    /// The credential of Claude Desktop's LLM proxy in the credential
    /// store.
    ClaudeDesktopSecret(DesktopSecretEntry),
    AntigravityPlugin(AntigravityPluginEntry),
}

/// The state of a key before a change: absent, or a value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Prior {
    // First: `{"absent": true}` must not read as a `null` value.
    Absent {
        absent: bool,
    },
    Value {
        value: Value,
        /// The exact text the value had in the file, so that an undo puts
        /// it back byte for byte (key order, number text, white space).
        /// `None`: only the value is known (an adopted setup).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
}

impl Prior {
    pub fn of(value: Option<&Value>) -> Self {
        Self::exact(value, None)
    }

    /// The value with the text it had in the file.
    pub fn exact(value: Option<&Value>, text: Option<&str>) -> Self {
        match value {
            None => Self::Absent { absent: true },
            Some(value) => Self::Value {
                value: value.clone(),
                text: text.map(str::to_owned),
            },
        }
    }

    pub fn value(&self) -> Option<&Value> {
        match self {
            Self::Absent { .. } => None,
            Self::Value { value, .. } => Some(value),
        }
    }

    pub fn text(&self) -> Option<&str> {
        match self {
            Self::Absent { .. } => None,
            Self::Value { text, .. } => text.as_deref(),
        }
    }
}

/// A key the setup set.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonKey {
    pub file: PathBuf,
    pub at: Vec<String>,
    pub replaced: Prior,
    /// The hash of the canonical JSON of the value written.
    pub wrote: String,
    #[serde(default)]
    pub created_parents: usize,
    #[serde(default)]
    pub created_file: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
    /// The file was there and blank (empty, or white space only), with
    /// this text: when an undo leaves `{}`, the text goes back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blank: Option<String>,
    /// The step's `appKeys`: what the app writes there is not a change of
    /// the person, and `wrote` leaves it out.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub app_keys: Vec<Vec<String>>,
    /// The entries that the setup itself wrote under `app_keys` (key paths
    /// from `at`): they stay the setup's, and `wrote` holds them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub app_own: Vec<Vec<String>>,
}

/// A key the setup removed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonKeyRemoved {
    pub file: PathBuf,
    pub at: Vec<String>,
    pub removed: Value,
    /// An earlier setup's own value: a disconnect does not put it back.
    #[serde(default)]
    pub owned: bool,
    /// Its place among its siblings, so that it goes back where it was.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<usize>,
    /// The exact text of the value in the file, so that it goes back byte
    /// for byte.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// Elements the setup owns in a list of strings.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonListItems {
    pub file: PathBuf,
    pub at: Vec<String>,
    pub added: Vec<String>,
    /// Elements that the setup needs and that the setup of another app on
    /// this computer added before it (the allow rules of one gateway, which
    /// Claude Code and Claude Desktop both set). Both setups need them: the
    /// one that leaves first leaves them in the list, and the last one
    /// takes them out ([`list_items_of_other_apps`]).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub borrowed: Vec<String>,
    /// Elements a run took out (an update, or a disconnect), each with its
    /// place in the list; a rollback puts them back there.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removed: Vec<ListItem>,
    #[serde(default)]
    pub created_list: bool,
    #[serde(default)]
    pub created_parents: usize,
    #[serde(default)]
    pub created_file: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blank: Option<String>,
}

/// An element of a list and its place (its index before it was taken out).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(from = "ListItemWire")]
pub struct ListItem {
    pub value: String,
    pub index: usize,
}

/// A [`ListItem`] as stored: a journal of an earlier build kept the
/// element alone, which goes back last.
#[derive(Deserialize)]
#[serde(untagged)]
enum ListItemWire {
    Item { value: String, index: usize },
    Text(String),
}

impl From<ListItemWire> for ListItem {
    fn from(wire: ListItemWire) -> Self {
        match wire {
            ListItemWire::Item { value, index } => Self { value, index },
            ListItemWire::Text(value) => Self {
                value,
                index: usize::MAX,
            },
        }
    }
}

/// Lines the setup manages inside one string value (Claude Code's
/// `env.ANTHROPIC_CUSTOM_HEADERS`). A line can hold a key, so the entry
/// keeps the SHA-256 of each line it added, never the line.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", from = "JsonStringLinesWire")]
pub struct JsonStringLines {
    pub file: PathBuf,
    pub at: Vec<String>,
    /// The SHA-256 of each line the setup added.
    pub added_hashes: Vec<String>,
    /// The text from before the first setup, exactly as it was, without
    /// the lines a setup dropped (the headers of an earlier setup). `None`:
    /// there was no value.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced: Option<String>,
    /// The hash of the value written. While the value still has it, a
    /// disconnect puts `replaced` back byte for byte.
    pub wrote: String,
    #[serde(default)]
    pub created_parents: usize,
    #[serde(default)]
    pub created_file: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blank: Option<String>,
}

/// A [`JsonStringLines`] as stored. A receipt of an earlier build kept the
/// added lines as text (`added`) and whether the key was absent
/// (`keyWasAbsent`), with no `wrote`: its undo takes out the added lines,
/// and the next connect stores the entry in the new shape.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct JsonStringLinesWire {
    file: PathBuf,
    at: Vec<String>,
    #[serde(default)]
    added_hashes: Vec<String>,
    #[serde(default)]
    replaced: Option<String>,
    #[serde(default)]
    wrote: Option<String>,
    #[serde(default)]
    added: Vec<String>,
    #[serde(default)]
    key_was_absent: Option<bool>,
    #[serde(default)]
    created_parents: usize,
    #[serde(default)]
    created_file: bool,
    #[serde(default)]
    created_dirs: Vec<PathBuf>,
    #[serde(default)]
    blank: Option<String>,
}

impl From<JsonStringLinesWire> for JsonStringLines {
    fn from(wire: JsonStringLinesWire) -> Self {
        let mut added_hashes = wire.added_hashes;
        added_hashes.extend(wire.added.iter().map(|line| line_hash(line)));
        // The earlier shape kept an empty value when the key was there
        // before; an empty `replaced` does the same.
        let replaced = match (wire.replaced, wire.key_was_absent) {
            (Some(text), _) => Some(text),
            (None, Some(false)) => Some(String::new()),
            (None, _) => None,
        };
        Self {
            file: wire.file,
            at: wire.at,
            added_hashes,
            replaced,
            // No hash: never the value now, so only the added lines go.
            wrote: wire.wrote.unwrap_or_default(),
            created_parents: wire.created_parents,
            created_file: wire.created_file,
            created_dirs: wire.created_dirs,
            blank: wire.blank,
        }
    }
}

/// A whole file the setup wrote.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileUndo {
    pub path: PathBuf,
    pub replaced: FilePrior,
    /// The SHA-256 of the bytes written. `None` (in a journal only): the
    /// change removed the file.
    pub wrote: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
}

/// A marked block the setup keeps in a shell profile file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileBlockEntry {
    /// The file, after symbolic links.
    pub file: PathBuf,
    pub block: String,
    /// The SHA-256 of the text written between the markers.
    pub wrote: String,
    /// The text that was between the markers before; none: there was no
    /// block.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replaced: Option<BlockText>,
    /// A line end was added after the file's last line.
    #[serde(default)]
    pub added_line_end: bool,
    #[serde(default)]
    pub created_file: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
}

/// A file before a change.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum FilePrior {
    Absent {
        absent: bool,
    },
    Text {
        content: String,
        mode: u32,
    },
    /// Contents that are not UTF-8 text.
    #[serde(rename_all = "camelCase")]
    Bytes {
        content_base64: String,
        mode: u32,
    },
}

impl FilePrior {
    pub(crate) fn of(snapshot: &Snapshot) -> Self {
        match snapshot.bytes() {
            None => Self::Absent { absent: true },
            Some(bytes) => {
                let mode = snapshot.mode.unwrap_or(0o600);
                match std::str::from_utf8(bytes) {
                    Ok(text) => Self::Text {
                        content: text.to_owned(),
                        mode,
                    },
                    Err(_) => Self::Bytes {
                        content_base64: super::base64::encode(bytes),
                        mode,
                    },
                }
            }
        }
    }

    /// The bytes and mode, or `None` for no file.
    pub(crate) fn contents(&self) -> Option<(Vec<u8>, u32)> {
        match self {
            Self::Absent { .. } => None,
            Self::Text { content, mode } => Some((content.clone().into_bytes(), *mode)),
            Self::Bytes {
                content_base64,
                mode,
            } => Some((
                super::base64::decode(content_base64).unwrap_or_default(),
                *mode,
            )),
        }
    }
}

/// A command the setup ran.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandEntry {
    /// The result was in place before the setup's first run: the undo
    /// leaves it alone.
    pub was_present: bool,
    pub undo: StoredCommandUndo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub present: Option<StoredKey>,
}

/// The `undo` of a command step, with absolute paths. It holds no secret:
/// a plan whose undo command holds one is refused.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredCommandUndo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub cleanup: Vec<StoredRemoval>,
}

/// A `jsonRemove` of a command's cleanup, with an absolute path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRemoval {
    pub file: PathBuf,
    pub at: Vec<Segment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<When>,
}

/// A JSON key, with an absolute path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoredKey {
    pub file: PathBuf,
    pub at: Vec<String>,
}

impl StoredKey {
    /// `true` when the key is in the file now.
    pub(crate) fn exists(&self) -> bool {
        if is_toml(&self.file) {
            return super::steps::toml::read_file(&self.file)
                .is_some_and(|document| document.get(&self.at).is_some());
        }
        std::fs::read(&self.file)
            .ok()
            .and_then(|bytes| Document::parse(&bytes).ok())
            .is_some_and(|document| document.get(&self.at).is_some())
    }
}

/// The setting in the git config of the user that keeps the credential of
/// a marketplace from git's credential helpers
/// ([`super::git_credentials`]).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoHelper {
    /// The address of the marketplace: its clone URL with no user part. It
    /// holds no credential.
    pub address: String,
    /// The setting was the user's own before the first setup: an undo
    /// leaves it.
    pub was_present: bool,
    /// The config file, when it held nothing else after the setup wrote
    /// the setting: an undo that leaves it empty deletes it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<PathBuf>,
}

/// Claude Code's marketplace, registered by the setup.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceEntry {
    pub name: String,
    pub was_present: bool,
    pub claude_config_dir: PathBuf,
    /// In a journal only (mode 0600, removed at the end of the run), never
    /// in a receipt: the sources to register again when this run replaced
    /// an earlier setup's source and is rolled back. Both URLs hold a
    /// credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore: Option<MarketplaceRestore>,
    /// What keeps the credential of the marketplace from git's credential
    /// helpers: one setting for each address that the marketplace had in a
    /// run of the setup. Optional both ways: a receipt of an earlier
    /// program has none, and an earlier program ignores them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub no_helper: Vec<NoHelper>,
}

/// The sources of a marketplace that a run replaced.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MarketplaceRestore {
    /// The earlier setup's clone URL, which a rollback registers again.
    /// `None`: the earlier source is not one that `marketplace add` can
    /// register again; the marketplace keeps this run's source.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
    /// This run's clone URL: registered again when the earlier one cannot
    /// be, so that the marketplace stays registered.
    pub current: String,
    /// The other members of the earlier declaration (`autoUpdate`), put
    /// back after `marketplace add`.
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub extras: serde_json::Map<String, Value>,
    /// The plugins from the marketplace that were installed before the run
    /// (`<plugin>@<marketplace>`), each with its value in `enabledPlugins`.
    /// Claude Code uninstalls them when it removes the marketplace: a
    /// rollback installs them again.
    #[serde(default, skip_serializing_if = "serde_json::Map::is_empty")]
    pub plugins: serde_json::Map<String, Value>,
}

impl fmt::Debug for MarketplaceEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("MarketplaceEntry")
            .field("name", &self.name)
            .field("was_present", &self.was_present)
            .field("claude_config_dir", &self.claude_config_dir)
            .field("restore", &self.restore.as_ref().map(|_| "<hidden>"))
            .field("no_helper", &self.no_helper)
            .finish()
    }
}

/// Codex's marketplace, registered by the setup.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexMarketplaceEntry {
    pub name: String,
    pub was_present: bool,
    pub codex_home: PathBuf,
    /// In a journal only, never in a receipt: the earlier setup's source,
    /// which a rollback registers again. It holds a credential.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub restore: Option<CodexMarketplaceRestore>,
    /// As [`MarketplaceEntry::no_helper`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub no_helper: Vec<NoHelper>,
}

/// The source of a Codex marketplace that a run replaced.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CodexMarketplaceRestore {
    /// The earlier source, when `codex plugin marketplace add` can
    /// register it again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous: Option<String>,
    /// This run's clone URL.
    pub current: String,
}

impl fmt::Debug for CodexMarketplaceEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CodexMarketplaceEntry")
            .field("name", &self.name)
            .field("was_present", &self.was_present)
            .field("codex_home", &self.codex_home)
            .field("restore", &self.restore.as_ref().map(|_| "<hidden>"))
            .field("no_helper", &self.no_helper)
            .finish()
    }
}

/// The setup's profile in Claude Desktop's list of profiles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopProfileEntry {
    /// The list: `configLibrary/_meta.json`.
    pub meta: PathBuf,
    /// The id of the setup's profile.
    pub id: String,
    /// The profile that was applied before the first setup.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub previous_applied: Option<String>,
    #[serde(default)]
    pub created_file: bool,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
}

/// The credential of Claude Desktop's LLM proxy, by its account in the
/// credential store. The credential itself is kept nowhere else. Its undo
/// removes a key of Archestra; the person's Claude subscription stays for
/// the next connect, until the setup ends for good.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSecretEntry {
    pub account: String,
    /// In a journal: the run found a credential there, so a rollback leaves
    /// one there.
    #[serde(default)]
    pub was_present: bool,
}

/// The plugin with the shared skills in Antigravity. Which files the
/// program wrote is in a file of its own ([`super::antigravity`]): it
/// changes them between two runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityPluginEntry {
    /// The plugin's folder.
    pub folder: PathBuf,
    /// In a journal: the plugin of an earlier setup was there, so a
    /// rollback leaves it.
    #[serde(default)]
    pub was_present: bool,
    /// The folders above it that the setup made.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub created_dirs: Vec<PathBuf>,
}

/// What an entry changes: two entries with the same target are the same
/// change of two setups (contract §5, "same target").
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Target {
    Json(&'static str, PathBuf, Vec<String>),
    File(PathBuf),
    Block(PathBuf, String),
    Step(String),
    Marketplace(String),
    Secret(String),
    /// The folder of a plugin of Antigravity.
    Plugin(PathBuf),
    /// A profile in Claude Desktop's list, by its id: an installer's of
    /// before can be there beside the setup's.
    DesktopProfile(PathBuf, String),
}

impl UndoEntry {
    pub(crate) fn target(&self) -> Target {
        match &self.undo {
            Undo::JsonKey(e) => Target::Json("jsonKey", e.file.clone(), e.at.clone()),
            Undo::JsonKeyRemoved(e) => Target::Json("jsonKeyRemoved", e.file.clone(), e.at.clone()),
            Undo::JsonListItems(e) => Target::Json("jsonListItems", e.file.clone(), e.at.clone()),
            Undo::JsonStringLines(e) => {
                Target::Json("jsonStringLines", e.file.clone(), e.at.clone())
            }
            Undo::File(e) => Target::File(e.path.clone()),
            Undo::ProfileBlock(e) => Target::Block(e.file.clone(), e.block.clone()),
            Undo::Command(_) => Target::Step(self.step_id.clone()),
            Undo::ClaudeCodeMarketplace(e) => Target::Marketplace(e.name.clone()),
            Undo::TomlKey(e) => Target::Json("tomlKey", e.file.clone(), e.at.clone()),
            Undo::TomlKeyRemoved(e) => Target::Json("tomlKeyRemoved", e.file.clone(), e.at.clone()),
            Undo::CodexMarketplace(e) => Target::Marketplace(format!("codex:{}", e.name)),
            Undo::ClaudeDesktopProfile(e) => Target::DesktopProfile(e.meta.clone(), e.id.clone()),
            Undo::ClaudeDesktopSecret(e) => Target::Secret(e.account.clone()),
            Undo::AntigravityPlugin(e) => Target::Plugin(e.folder.clone()),
        }
    }

    /// The files the entry's step and its undo write. A command's own
    /// program writes others: those are its business.
    pub(crate) fn files(&self) -> Vec<PathBuf> {
        match &self.undo {
            Undo::JsonKey(e) => vec![e.file.clone()],
            Undo::JsonKeyRemoved(e) => vec![e.file.clone()],
            Undo::JsonListItems(e) => vec![e.file.clone()],
            Undo::JsonStringLines(e) => vec![e.file.clone()],
            Undo::File(e) => vec![e.path.clone()],
            Undo::ProfileBlock(e) => vec![e.file.clone()],
            Undo::Command(e) => e
                .present
                .iter()
                .map(|key| key.file.clone())
                .chain(e.undo.cleanup.iter().map(|removal| removal.file.clone()))
                .collect(),
            Undo::ClaudeCodeMarketplace(e) => vec![
                e.claude_config_dir.join("settings.json"),
                e.claude_config_dir
                    .join("plugins")
                    .join("known_marketplaces.json"),
            ],
            Undo::TomlKey(e) => vec![e.file.clone()],
            Undo::TomlKeyRemoved(e) => vec![e.file.clone()],
            Undo::CodexMarketplace(e) => vec![e.codex_home.join("config.toml")],
            Undo::ClaudeDesktopProfile(e) => vec![e.meta.clone()],
            Undo::ClaudeDesktopSecret(_) | Undo::AntigravityPlugin(_) => Vec::new(),
        }
    }

    /// The settings of git that the entry's marketplace has.
    pub(crate) fn no_helper(&self) -> &[NoHelper] {
        match &self.undo {
            Undo::ClaudeCodeMarketplace(e) => &e.no_helper,
            Undo::CodexMarketplace(e) => &e.no_helper,
            _ => &[],
        }
    }

    pub(crate) fn no_helper_mut(&mut self) -> Option<&mut Vec<NoHelper>> {
        match &mut self.undo {
            Undo::ClaudeCodeMarketplace(e) => Some(&mut e.no_helper),
            Undo::CodexMarketplace(e) => Some(&mut e.no_helper),
            _ => None,
        }
    }

    /// The file-level entries `gone` come off before this one: a folder that
    /// one of them made is not empty while this one has files in it, so its
    /// removal is this one's from now on.
    pub(crate) fn take_over_folders(&mut self, gone: &[UndoEntry]) {
        let Undo::AntigravityPlugin(plugin) = &mut self.undo else {
            return;
        };
        for entry in gone {
            let made = match &entry.undo {
                Undo::JsonKey(e) => &e.created_dirs,
                Undo::JsonListItems(e) => &e.created_dirs,
                _ => continue,
            };
            for folder in made {
                if plugin.folder.starts_with(folder) && !plugin.created_dirs.contains(folder) {
                    plugin.created_dirs.push(folder.clone());
                }
            }
        }
    }

    /// Commands and the marketplace: undone after the file-level entries
    /// in a disconnect.
    pub fn is_command(&self) -> bool {
        matches!(
            self.undo,
            Undo::Command(_)
                | Undo::ClaudeCodeMarketplace(_)
                | Undo::CodexMarketplace(_)
                | Undo::ClaudeDesktopSecret(_)
                | Undo::AntigravityPlugin(_)
        )
    }
}

impl fmt::Display for UndoEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.undo {
            Undo::JsonKey(JsonKey { file, at, .. })
            | Undo::JsonKeyRemoved(JsonKeyRemoved { file, at, .. })
            | Undo::JsonListItems(JsonListItems { file, at, .. })
            | Undo::JsonStringLines(JsonStringLines { file, at, .. })
            | Undo::TomlKey(JsonKey { file, at, .. })
            | Undo::TomlKeyRemoved(JsonKeyRemoved { file, at, .. }) => {
                write!(f, "{} in {}", at.join("."), file.display())
            }
            Undo::File(e) => write!(f, "{}", e.path.display()),
            Undo::ProfileBlock(e) => {
                write!(f, "the \"{}\" block in {}", e.block, e.file.display())
            }
            Undo::Command(e) => match &e.undo.argv {
                Some(argv) => write!(f, "`{}`", argv.join(" ")),
                None => write!(f, "the result of step \"{}\"", self.step_id),
            },
            Undo::ClaudeCodeMarketplace(e) => write!(f, "the \"{}\" marketplace", e.name),
            Undo::CodexMarketplace(e) => write!(f, "the \"{}\" Codex marketplace", e.name),
            Undo::ClaudeDesktopProfile(e) => {
                write!(f, "the profile of the setup in {}", e.meta.display())
            }
            Undo::ClaudeDesktopSecret(_) => {
                write!(f, "the credential of Claude Desktop's LLM proxy")
            }
            Undo::AntigravityPlugin(e) => {
                write!(
                    f,
                    "the plugin with the shared skills in {}",
                    e.folder.display()
                )
            }
        }
    }
}

/// How an entry is undone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Mode {
    /// Back to the state before this run: `before` entries of a journal.
    Rollback,
    /// Back to the state before the first setup: receipt entries.
    Disconnect,
}

/// A change of the setup that someone changed since, and that the undo left
/// as it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LeftAlone {
    pub file: PathBuf,
    /// The key path, with dots; empty for a whole file.
    pub key: String,
    pub reason: String,
}

impl fmt::Display for LeftAlone {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        if self.key.is_empty() {
            write!(f, "{}: {}", self.file.display(), self.reason)
        } else {
            write!(
                f,
                "{} in {}: {}",
                self.key,
                self.file.display(),
                self.reason
            )
        }
    }
}

pub(crate) const CHANGED_SINCE: &str =
    "it was changed after the setup wrote it, so it was left as it is";

/// Parents and files that an undo could not remove yet because something
/// was still in them (a command that runs later can empty them).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Tidy {
    file: PathBuf,
    /// Key paths to remove when they are empty objects, the deepest first.
    parents: Vec<Vec<String>>,
    delete_file: bool,
    folders: Vec<PathBuf>,
    /// The blank text the file had before the setup: it goes back when the
    /// file is `{}`.
    blank: Option<String>,
}

impl Tidy {
    /// The tidy of a TOML file: its empty parent tables, and the file
    /// itself when the setup made it and it is empty.
    pub(crate) fn toml(
        file: &Path,
        parents: Vec<Vec<String>>,
        delete_file: bool,
        folders: Vec<PathBuf>,
    ) -> Self {
        Self {
            file: file.to_path_buf(),
            parents,
            delete_file,
            folders,
            blank: None,
        }
    }
}

/// What undoing one entry did.
#[derive(Debug, Default)]
pub(crate) struct Undone {
    pub left_alone: Vec<LeftAlone>,
    pub tidy: Vec<Tidy>,
    /// Changes that stay instead of being put back exactly, each with what
    /// stays (a rollback could not register an earlier source again).
    pub kept: Vec<String>,
}

/// What an undo needs.
pub(crate) struct UndoCx<'a> {
    pub edit: EditCx<'a>,
    /// The environment: what the setup of another app shares with this
    /// one stays ([`list_items_of_other_apps`]).
    pub env: &'a super::paths::Environment,
    pub paths: &'a Paths,
    pub runner: &'a dyn CommandRunner,
    pub progress: &'a dyn Progress,
    pub command_env: &'a CommandEnv,
    pub app_command: &'a str,
    /// The app whose setup the undo takes back.
    pub client_id: &'a str,
}

impl UndoCx<'_> {
    pub(crate) fn lock_for(&self, file: &Path) -> LockKind {
        lock_for(self.paths, file)
    }
}

/// The lock an edit of `file` takes.
pub(crate) fn lock_for(paths: &Paths, file: &Path) -> LockKind {
    if paths.uses_claude_lock(file) {
        LockKind::Claude
    } else {
        LockKind::Archestra
    }
}

/// Undoes one entry. `journal` gets, before the change, the entries that
/// would put back what this undo takes out (a disconnect journals them; a
/// rollback ignores them).
pub(crate) fn undo_one(
    entry: &UndoEntry,
    mode: Mode,
    cx: &UndoCx<'_>,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let reverse = |undo: Undo| UndoEntry {
        step_id: entry.step_id.clone(),
        part: entry.part,
        undo,
    };
    match &entry.undo {
        Undo::JsonKey(e) => undo_json_key(e, mode, cx, &reverse, journal),
        Undo::JsonKeyRemoved(e) => {
            if mode == Mode::Disconnect && e.owned {
                return Ok(Undone::default());
            }
            undo_key_removed(e, cx, &reverse, journal)
        }
        Undo::JsonListItems(e) => undo_list_items(e, mode, cx, &reverse, journal),
        Undo::JsonStringLines(e) => undo_string_lines(e, cx, &reverse, journal),
        Undo::File(e) => undo_file(e, cx, &reverse, journal),
        Undo::ProfileBlock(e) => undo_profile_block(e, cx, &reverse, journal),
        Undo::Command(e) => undo_command(e, cx).map(|()| Undone::default()),
        Undo::ClaudeCodeMarketplace(e) => super::marketplace::undo(e, cx),
        Undo::TomlKey(e) => super::steps::toml::undo_key(e, cx, &reverse, journal),
        Undo::TomlKeyRemoved(e) => {
            if mode == Mode::Disconnect && e.owned {
                return Ok(Undone::default());
            }
            super::steps::toml::undo_key_removed(e, cx, &reverse, journal)
        }
        Undo::CodexMarketplace(e) => super::codex_marketplace::undo(e, mode, cx),
        Undo::AntigravityPlugin(e) => super::antigravity::undo(e, mode, cx),
        Undo::ClaudeDesktopProfile(e) => super::desktop::profile::undo(e, cx, &reverse, journal),
        Undo::ClaudeDesktopSecret(e) => {
            let home = cx
                .paths
                .home()
                .ok_or_else(|| StepError::Failed("the home folder is not known".to_owned()))?;
            // The run found a credential there: the setup of before, which
            // the rollback puts back, gets it again where the run replaced
            // it (a key of another setup).
            if mode == Mode::Rollback && e.was_present {
                return super::desktop::secret::put_back(home, &e.account)
                    .map(|()| Undone::default())
                    .map_err(StepError::Failed);
            }
            // The person's Claude subscription stays for the next connect:
            // only the end of the setup for good removes it
            // ([`super::desktop::secret::forget`]).
            super::desktop::secret::drop_key(home, &e.account)
                .map(|()| Undone::default())
                .map_err(StepError::Failed)
        }
    }
}

/// The JSON change that ends an undo: `doc` with the parents the setup
/// made removed when they are empty objects, or the file deleted when the
/// setup made it and it is `{}` (or gone), or the blank text the file had
/// put back when it is `{}`. What cannot go yet is a [`Tidy`] for later.
struct Finish<'a> {
    file: &'a Path,
    at: &'a [String],
    created_parents: usize,
    created_file: bool,
    created_dirs: &'a [PathBuf],
    blank: Option<&'a str>,
}

impl Finish<'_> {
    fn apply(
        &self,
        original: &Document,
        mut doc: Document,
        file_exists: bool,
    ) -> Result<(JsonChange, Option<Tidy>, bool), StepError> {
        let json_error = StepError::json(self.file);
        let mut pending = Vec::new();
        for depth in 1..=self.created_parents.min(self.at.len().saturating_sub(1)) {
            let parent = &self.at[..self.at.len() - depth];
            match doc.get(parent) {
                None => {}
                Some(Value::Object(object)) if object.is_empty() && pending.is_empty() => {
                    doc = doc.remove(parent).map_err(&json_error)?;
                }
                Some(_) => pending.push(parent.to_vec()),
            }
        }
        let empty = doc.is_empty_object();
        if self.created_file && pending.is_empty() && (empty || !file_exists) {
            return Ok((JsonChange::Delete, None, true));
        }
        if let Some(blank) = self.blank
            && pending.is_empty()
            && empty
            && file_exists
        {
            doc = Document::parse(blank.as_bytes()).map_err(&json_error)?;
        }
        let tidy =
            (self.created_file || self.blank.is_some() || !pending.is_empty()).then(|| Tidy {
                file: self.file.to_path_buf(),
                parents: pending,
                delete_file: self.created_file,
                folders: if self.created_file {
                    self.created_dirs.to_vec()
                } else {
                    Vec::new()
                },
                blank: self.blank.map(str::to_owned),
            });
        let change = if doc.text() == original.text() {
            JsonChange::Keep
        } else {
            JsonChange::write(doc)
        };
        Ok((change, tidy, false))
    }
}

/// The result of the compute of one JSON undo.
#[derive(Default)]
struct JsonUndone {
    reverse: Vec<UndoEntry>,
    left_alone: Option<LeftAlone>,
    tidy: Option<Tidy>,
    deleted: bool,
}

pub(crate) fn left_alone(file: &Path, at: &[String], reason: &str) -> Option<LeftAlone> {
    Some(LeftAlone {
        file: file.to_path_buf(),
        key: at.join("."),
        reason: reason.to_owned(),
    })
}

/// Runs a JSON undo through the edit rules, journals its reverse entries,
/// removes the folders of a deleted file, and reports.
fn run_json_undo(
    cx: &UndoCx<'_>,
    file: &Path,
    finish: &Finish<'_>,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
    mut compute: impl FnMut(
        &Document,
        &Snapshot,
        &[PathBuf],
    ) -> Result<(Document, JsonUndone), StepError>,
    holds: impl Fn(&Document) -> bool,
) -> Result<Undone, StepError> {
    let result = edit::json_edit(
        &cx.edit,
        file,
        cx.lock_for(file),
        |document, snapshot, created| {
            let (doc, mut undone) = compute(document, snapshot, created)?;
            if undone.left_alone.is_some() {
                return Ok((JsonChange::Keep, undone));
            }
            let (change, tidy, deleted) = finish.apply(document, doc, snapshot.bytes.is_some())?;
            undone.tidy = tidy;
            undone.deleted = deleted;
            Ok((change, undone))
        },
        |undone| journal(undone.reverse.clone()),
        |document, undone| undone.left_alone.is_some() || holds(document),
    )?;
    if result.deleted {
        files::remove_empty_folders(finish.created_dirs);
    }
    Ok(Undone {
        left_alone: result.left_alone.into_iter().collect(),
        tidy: result.tidy.into_iter().collect(),
        kept: Vec::new(),
    })
}

/// The blank text of a file that a change is about to fill: the text an
/// undo puts back when it leaves `{}`.
pub(crate) fn blank_of(document: &Document, snapshot: &Snapshot) -> Option<String> {
    (snapshot.bytes.is_some() && document.is_blank()).then(|| document.text().to_owned())
}

fn undo_json_key(
    e: &JsonKey,
    mode: Mode,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let json_error = StepError::json(&e.file);
    // Nothing in the setup's own profile of Claude Desktop is the person's:
    // what an installer wrote over the setup there (it can hold a key) goes
    // with the setup, as the setup's value does. A rollback takes back only
    // what its run wrote.
    let setups_own = mode == Mode::Disconnect
        && e.replaced.value().is_none()
        && super::desktop::profile::is_the_setups_file(cx.client_id, &e.file);
    let finish = Finish {
        file: &e.file,
        at: &e.at,
        created_parents: e.created_parents,
        created_file: e.created_file,
        created_dirs: &e.created_dirs,
        blank: e.blank.as_deref(),
    };
    run_json_undo(
        cx,
        &e.file,
        &finish,
        journal,
        |document, _, _| {
            let current = document.get(&e.at);
            let is_replaced = current == e.replaced.value();
            let holds_wrote =
                setups_own || current.is_some_and(|value| value_hash(value) == e.wrote);
            let mut undone = JsonUndone::default();
            if is_replaced {
                return Ok((document.clone(), undone));
            }
            if !holds_wrote {
                undone.left_alone = left_alone(&e.file, &e.at, CHANGED_SINCE);
                return Ok((document.clone(), undone));
            }
            let current = current.cloned().unwrap_or(Value::Null);
            let current_text = document.text_at(&e.at).map(str::to_owned);
            let doc = match e.replaced.value() {
                None => {
                    undone
                        .reverse
                        .push(reverse(Undo::JsonKeyRemoved(JsonKeyRemoved {
                            file: e.file.clone(),
                            at: e.at.clone(),
                            removed: current,
                            owned: false,
                            position: document.position(&e.at),
                            text: current_text,
                        })));
                    document.remove(&e.at).map_err(&json_error)?
                }
                Some(old) => {
                    undone.reverse.push(reverse(Undo::JsonKey(JsonKey {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        replaced: Prior::exact(Some(&current), current_text.as_deref()),
                        wrote: value_hash(old),
                        created_parents: 0,
                        created_file: false,
                        created_dirs: Vec::new(),
                        blank: None,
                        app_keys: Vec::new(),
                        app_own: Vec::new(),
                    })));
                    document
                        .put(&e.at, old, e.replaced.text(), None)
                        .map_err(&json_error)?
                }
            };
            Ok((doc, undone))
        },
        |document| {
            document
                .get(&e.at)
                .is_none_or(|value| !setups_own && value_hash(value) != e.wrote)
        },
    )
}

fn undo_key_removed(
    e: &JsonKeyRemoved,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let json_error = StepError::json(&e.file);
    let finish = Finish {
        file: &e.file,
        at: &e.at,
        created_parents: 0,
        created_file: false,
        created_dirs: &[],
        blank: None,
    };
    run_json_undo(
        cx,
        &e.file,
        &finish,
        journal,
        |document, snapshot, created| {
            let mut undone = JsonUndone::default();
            match document.get(&e.at) {
                Some(value) if value == &e.removed => Ok((document.clone(), undone)),
                Some(_) => {
                    undone.left_alone = left_alone(
                        &e.file,
                        &e.at,
                        "it has another value now, so it was left as it is",
                    );
                    Ok((document.clone(), undone))
                }
                None => {
                    let doc = document
                        .put(&e.at, &e.removed, e.text.as_deref(), e.position)
                        .map_err(&json_error)?;
                    undone.reverse.push(reverse(Undo::JsonKey(JsonKey {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        replaced: Prior::of(None),
                        wrote: value_hash(&e.removed),
                        created_parents: missing_parents(document.value(), &e.at),
                        created_file: snapshot.bytes.is_none(),
                        created_dirs: created.to_vec(),
                        blank: blank_of(document, snapshot),
                        app_keys: Vec::new(),
                        app_own: Vec::new(),
                    })));
                    Ok((doc, undone))
                }
            }
        },
        |document| document.get(&e.at).is_some(),
    )
}

pub(crate) fn strings(value: Option<&Value>) -> Option<Vec<String>> {
    value?
        .as_array()?
        .iter()
        .map(|item| item.as_str().map(str::to_owned))
        .collect()
}

/// Puts elements back into the list at `at`, each at its place, the lowest
/// place first, so that a list that lost them gets its order back. An
/// element that is there already is not put in twice. Returns the new
/// document and the elements put back.
pub(crate) fn put_back_items(
    document: Document,
    at: &[String],
    items: &[ListItem],
    file: &Path,
) -> Result<(Document, Vec<String>), StepError> {
    let json_error = StepError::json(file);
    let mut sorted: Vec<&ListItem> = items.iter().collect();
    sorted.sort_by_key(|item| item.index);
    let mut doc = document;
    let mut back = Vec::new();
    for item in sorted {
        if strings(doc.get(at))
            .unwrap_or_default()
            .contains(&item.value)
        {
            continue;
        }
        doc = doc
            .insert_element(at, &Value::from(item.value.as_str()), item.index)
            .map_err(&json_error)?;
        back.push(item.value.clone());
    }
    Ok((doc, back))
}

/// What the setups of the other apps on this computer keep in the list at
/// `at` of `file`: each entry with the elements it added or shares. Two
/// apps can need the same elements of one list (Claude Code and Claude
/// Desktop both set the allow rules of a gateway in Claude Code's
/// settings): an element goes when the last setup that needs it goes. A
/// setup from before receipts counts as one with a receipt does
/// ([`super::legacy::find`]): an installer's Claude Code needs its rules
/// as much.
pub(crate) fn list_items_of_other_apps(
    env: &super::paths::Environment,
    this: &str,
    file: &Path,
    at: &[String],
) -> Vec<JsonListItems> {
    let home = env.home();
    super::apps::APPS
        .iter()
        .filter(|app| app.id != this)
        .flat_map(|app| match super::receipt::load(home, app.id) {
            Ok(Some(receipt)) => receipt.undo,
            Ok(None) => super::legacy::find(app.id, env)
                .map(|setup| setup.entries)
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        })
        .filter_map(|entry| match entry.undo {
            Undo::JsonListItems(list) if list.file == file && list.at == at => Some(list),
            _ => None,
        })
        .collect()
}

fn undo_list_items(
    e: &JsonListItems,
    mode: Mode,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let json_error = StepError::json(&e.file);
    // What the setup of another app still needs stays in the list.
    let kept_by_others: Vec<String> =
        list_items_of_other_apps(cx.env, cx.client_id, &e.file, &e.at)
            .into_iter()
            .flat_map(|other| other.added.into_iter().chain(other.borrowed))
            .collect();
    let going: Vec<&String> = e
        .added
        .iter()
        .chain(&e.borrowed)
        .filter(|item| !kept_by_others.contains(item))
        .collect();
    let finish = Finish {
        file: &e.file,
        at: &e.at,
        created_parents: e.created_parents,
        created_file: e.created_file,
        created_dirs: &e.created_dirs,
        blank: e.blank.as_deref(),
    };
    let put_back: &[ListItem] = if mode == Mode::Rollback {
        &e.removed
    } else {
        &[]
    };
    run_json_undo(
        cx,
        &e.file,
        &finish,
        journal,
        |document, snapshot, created| {
            let mut undone = JsonUndone::default();
            let Some(list) = document.get(&e.at) else {
                if put_back.is_empty() {
                    return Ok((document.clone(), undone));
                }
                let mut sorted = put_back.to_vec();
                sorted.sort_by_key(|item| item.index);
                let values: Vec<String> = sorted.into_iter().map(|item| item.value).collect();
                undone
                    .reverse
                    .push(reverse(Undo::JsonListItems(JsonListItems {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        added: values.clone(),
                        borrowed: Vec::new(),
                        removed: Vec::new(),
                        created_list: true,
                        created_parents: missing_parents(document.value(), &e.at),
                        created_file: snapshot.bytes.is_none(),
                        created_dirs: created.to_vec(),
                        blank: blank_of(document, snapshot),
                    })));
                let doc = document
                    .set(&e.at, &Value::from(values))
                    .map_err(&json_error)?;
                return Ok((doc, undone));
            };
            let Some(items) = strings(Some(list)) else {
                undone.left_alone = left_alone(
                    &e.file,
                    &e.at,
                    "it is not a list of strings any more, so it was left as it is",
                );
                return Ok((document.clone(), undone));
            };
            let mut doc = document.clone();
            let taken_out: Vec<ListItem> = going
                .iter()
                .filter_map(|item| {
                    let index = items.iter().position(|present| present == *item)?;
                    Some(ListItem {
                        value: (*item).clone(),
                        index,
                    })
                })
                .collect();
            for item in &taken_out {
                doc = doc
                    .remove_equal(&e.at, &Value::from(item.value.as_str()))
                    .map_err(&json_error)?;
            }
            let (put, back) = put_back_items(doc, &e.at, put_back, &e.file)?;
            doc = put;
            if e.created_list && strings(doc.get(&e.at)).is_some_and(|items| items.is_empty()) {
                doc = doc.remove(&e.at).map_err(&json_error)?;
            }
            if !taken_out.is_empty() || !back.is_empty() {
                undone
                    .reverse
                    .push(reverse(Undo::JsonListItems(JsonListItems {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        added: back,
                        borrowed: Vec::new(),
                        removed: taken_out,
                        created_list: false,
                        created_parents: 0,
                        created_file: false,
                        created_dirs: Vec::new(),
                        blank: None,
                    })));
            }
            Ok((doc, undone))
        },
        |document| {
            let items = strings(document.get(&e.at)).unwrap_or_default();
            going
                .iter()
                .filter(|item| !put_back.iter().any(|back| &back.value == **item))
                .all(|item| !items.contains(item))
        },
    )
}

/// The lines of a string value: split on `\r?\n`.
pub(crate) fn split_lines(text: &str) -> Vec<String> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line).to_owned())
        .collect()
}

/// The SHA-256 of one line of a string value, as entries keep it.
pub(crate) fn line_hash(line: &str) -> String {
    files::bytes_hash(line.as_bytes())
}

/// `text` without the lines for which `out` is true, each taken out with
/// its own line end (the last line: with the line end before it). All
/// else stays byte for byte: the other lines, their `\r\n` or `\n`, blank
/// lines and a final line end.
pub(crate) fn without_lines(text: &str, out: impl Fn(&str) -> bool) -> String {
    let mut pieces: Vec<(&str, &str)> = Vec::new();
    let mut rest = text;
    while !rest.is_empty() {
        let (line, end, after) = match rest.find('\n') {
            Some(at) => {
                let line = &rest[..at];
                match line.strip_suffix('\r') {
                    Some(line) => (line, "\r\n", &rest[at + 1..]),
                    None => (line, "\n", &rest[at + 1..]),
                }
            }
            None => (rest, "", ""),
        };
        pieces.push((line, end));
        rest = after;
    }
    let kept: Vec<(&str, &str)> = pieces
        .iter()
        .copied()
        .filter(|(line, _)| !out(line))
        .collect();
    let mut result = String::with_capacity(text.len());
    for (index, (line, end)) in kept.iter().enumerate() {
        result.push_str(line);
        // The last line kept takes the line end the text ended with.
        if index + 1 < kept.len() {
            result.push_str(if end.is_empty() { "\n" } else { end });
        } else if pieces.last().is_some_and(|(_, end)| !end.is_empty()) {
            result.push_str(pieces.last().map_or("", |(_, end)| end));
        }
    }
    result
}

fn undo_string_lines(
    e: &JsonStringLines,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let json_error = StepError::json(&e.file);
    let finish = Finish {
        file: &e.file,
        at: &e.at,
        created_parents: e.created_parents,
        created_file: e.created_file,
        created_dirs: &e.created_dirs,
        blank: e.blank.as_deref(),
    };
    let added = |line: &str| e.added_hashes.contains(&line_hash(line));
    run_json_undo(
        cx,
        &e.file,
        &finish,
        journal,
        |document, _, _| {
            let mut undone = JsonUndone::default();
            let text = match document.get(&e.at) {
                None => return Ok((document.clone(), undone)),
                Some(Value::String(text)) => text.clone(),
                Some(_) => {
                    undone.left_alone = left_alone(
                        &e.file,
                        &e.at,
                        "it is not text any more, so it was left as it is",
                    );
                    return Ok((document.clone(), undone));
                }
            };
            // The value is still the one the setup wrote: the text from
            // before goes back exactly. Else only the setup's lines go.
            let new = if value_hash(&Value::String(text.clone())) == e.wrote {
                e.replaced.clone()
            } else {
                let rest = without_lines(&text, added);
                (!(rest.is_empty() && e.replaced.is_none())).then_some(rest)
            };
            let current_text = document.text_at(&e.at).map(str::to_owned);
            let doc = match new {
                None => {
                    undone
                        .reverse
                        .push(reverse(Undo::JsonKeyRemoved(JsonKeyRemoved {
                            file: e.file.clone(),
                            at: e.at.clone(),
                            removed: Value::String(text),
                            owned: false,
                            position: document.position(&e.at),
                            text: current_text,
                        })));
                    document.remove(&e.at).map_err(&json_error)?
                }
                Some(new) if new != text => {
                    let new = Value::String(new);
                    undone.reverse.push(reverse(Undo::JsonKey(JsonKey {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        replaced: Prior::exact(Some(&Value::String(text)), current_text.as_deref()),
                        wrote: value_hash(&new),
                        created_parents: 0,
                        created_file: false,
                        created_dirs: Vec::new(),
                        blank: None,
                        app_keys: Vec::new(),
                        app_own: Vec::new(),
                    })));
                    document.set(&e.at, &new).map_err(&json_error)?
                }
                Some(_) => document.clone(),
            };
            Ok((doc, undone))
        },
        |document| match document.get(&e.at) {
            // The text from before can hold a line like the setup's own.
            Some(Value::String(text)) => {
                Some(text) == e.replaced.as_ref()
                    || split_lines(text).iter().all(|line| !added(line))
            }
            _ => true,
        },
    )
}

fn undo_file(
    e: &FileUndo,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let replaced = e.replaced.contents();
    let is_replaced = |bytes: Option<&[u8]>| match (&replaced, bytes) {
        (None, None) => true,
        (Some((content, _)), Some(bytes)) => content.as_slice() == bytes,
        _ => false,
    };
    let mut left = None;
    edit::edit(
        &cx.edit,
        &e.path,
        LockKind::None,
        |snapshot, _| {
            left = None;
            let bytes = snapshot.bytes();
            if is_replaced(bytes) {
                return Ok(Planned {
                    content: Content::Keep,
                    result: Vec::new(),
                });
            }
            let holds_wrote = match &e.wrote {
                Some(hash) => bytes.is_some_and(|bytes| &files::bytes_hash(bytes) == hash),
                None => bytes.is_none(),
            };
            if !holds_wrote {
                left = Some(LeftAlone {
                    file: e.path.clone(),
                    key: String::new(),
                    reason: CHANGED_SINCE.to_owned(),
                });
                return Ok(Planned {
                    content: Content::Keep,
                    result: Vec::new(),
                });
            }
            let back = reverse(Undo::File(FileUndo {
                path: e.path.clone(),
                replaced: FilePrior::of(snapshot),
                wrote: replaced
                    .as_ref()
                    .map(|(content, _)| files::bytes_hash(content)),
                created_dirs: Vec::new(),
            }));
            let content = match &replaced {
                None => Content::Delete,
                Some((content, mode)) => Content::Write {
                    bytes: content.clone(),
                    mode: Some(*mode),
                },
            };
            Ok(Planned {
                content,
                result: vec![back],
            })
        },
        |reverse| journal(reverse.clone()),
        |bytes, _| is_replaced(bytes),
    )?;
    if !e.path.exists() {
        files::remove_empty_folders(&e.created_dirs);
    }
    Ok(Undone {
        left_alone: left.into_iter().collect(),
        ..Undone::default()
    })
}

/// Takes a profile block out when it still has what the setup wrote: puts
/// the earlier text back between the markers, or removes the block. A
/// file the setup made is deleted when nothing else is left in it. What
/// the undo takes out is journaled as a whole-file entry, which puts the
/// file back as it was before the undo.
fn undo_profile_block(
    e: &ProfileBlockEntry,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let markers = Markers::new(&e.block);
    let replaced = e.replaced.as_ref().map(BlockText::bytes);
    let mut left = None;
    let changed_since = || LeftAlone {
        file: e.file.clone(),
        key: format!("the \"{}\" block", e.block),
        reason: CHANGED_SINCE.to_owned(),
    };
    edit::edit(
        &cx.edit,
        &e.file,
        LockKind::Archestra,
        |snapshot, _| {
            left = None;
            let keep = || Planned {
                content: Content::Keep,
                result: (Vec::new(), None),
            };
            let Some(raw) = snapshot.bytes() else {
                return Ok(keep());
            };
            let Ok(text) = Text::decode(raw) else {
                left = Some(changed_since());
                return Ok(keep());
            };
            let after = match profile::take_out(
                &text.bytes,
                &markers,
                &e.wrote,
                replaced.as_deref(),
                e.added_line_end,
            ) {
                TakeOut::Done(after) => after,
                TakeOut::Absent if e.created_file && text.bytes.is_empty() => Vec::new(),
                TakeOut::Absent => return Ok(keep()),
                TakeOut::Changed => {
                    left = Some(changed_since());
                    return Ok(keep());
                }
            };
            let delete = e.created_file && after.is_empty();
            let bytes = Text {
                encoding: text.encoding,
                bytes: after,
            }
            .encode();
            let back = reverse(Undo::File(FileUndo {
                path: e.file.clone(),
                replaced: FilePrior::of(snapshot),
                wrote: (!delete).then(|| files::bytes_hash(&bytes)),
                created_dirs: Vec::new(),
            }));
            Ok(Planned {
                content: if delete {
                    Content::Delete
                } else {
                    Content::Write {
                        bytes: bytes.clone(),
                        mode: None,
                    }
                },
                result: (vec![back], (!delete).then_some(bytes)),
            })
        },
        |(reverse, _)| journal(reverse.clone()),
        |back, (_, expected)| back == expected.as_deref(),
    )?;
    if !e.file.exists() {
        files::remove_empty_folders(&e.created_dirs);
    }
    Ok(Undone {
        left_alone: left.into_iter().collect(),
        ..Undone::default()
    })
}

/// Runs the removing command of a command entry when the program is
/// found, then its file-level cleanup, whether the command worked or not.
///
/// A command that failed counts as done only when its result is gone
/// (its `present` key is not there, read right after the command): for
/// example `claude plugin uninstall` of a plugin the user had removed. When
/// the result is still there, the entry stays, and the next run tries
/// again. The cleanup then keeps the `present` key itself: it is how that
/// next run sees that the result is still in place.
fn undo_command(e: &CommandEntry, cx: &UndoCx<'_>) -> Result<(), StepError> {
    if e.was_present {
        return Ok(());
    }
    let mut failure = None;
    if let Some(argv) = e.undo.argv.as_ref().filter(|argv| !argv.is_empty())
        && let Some(program) = cx.runner.find(&argv[0], cx.command_env)
    {
        match cx.runner.run(&program, &argv[1..], cx.command_env) {
            Ok(output) => {
                show_output(cx.progress, &output.output, &[]);
                if !output.success {
                    failure = Some(format!("`{}` did not work", argv.join(" ")));
                }
            }
            Err(error) => {
                failure = Some(format!("`{}` could not start: {error}", argv.join(" ")));
            }
        }
    }
    let still_there =
        failure.is_some() && e.present.as_ref().is_none_or(|present| present.exists());
    for removal in &e.undo.cleanup {
        let is_present_key = e.present.as_ref().is_some_and(|present| {
            removal.file == present.file
                && removal.when.is_none()
                && removal.at.len() == present.at.len()
                && removal
                    .at
                    .iter()
                    .zip(&present.at)
                    .all(|(segment, key)| matches!(segment, Segment::Key(name) if name == key))
        });
        if still_there && is_present_key {
            continue;
        }
        remove_matching(cx, &removal.file, &removal.at, removal.when.as_ref())?;
    }
    match failure {
        Some(failure) if still_there => Err(StepError::Failed(failure)),
        _ => Ok(()),
    }
}

/// Prints a command's output, one line each, as plain text (no terminal
/// control sequence) with secrets replaced.
pub(crate) fn show_output(progress: &dyn Progress, output: &str, secrets: &[String]) {
    for line in super::plain_lines::plain_lines(output) {
        let line = super::command::redact(&line, secrets);
        if !line.trim().is_empty() {
            progress.line(Line::Output(line));
        }
    }
}

/// The concrete key paths that a removal names in `value`: each `anyKey`
/// segment stands for every key of the object at its depth. Only keys whose
/// value matches `when` count.
pub(crate) fn expand(value: &Value, at: &[Segment], when: Option<&When>) -> Vec<Vec<String>> {
    fn walk(
        value: &Value,
        at: &[Segment],
        prefix: &mut Vec<String>,
        when: Option<&When>,
        out: &mut Vec<Vec<String>>,
    ) {
        let Some((first, rest)) = at.split_first() else {
            if when.is_none_or(|when| when.matches(value)) {
                out.push(prefix.clone());
            }
            return;
        };
        let Some(object) = value.as_object() else {
            return;
        };
        let keys: Vec<&String> = match first {
            Segment::Key(key) => object
                .get_key_value(key)
                .map(|(key, _)| key)
                .into_iter()
                .collect(),
            Segment::Any(_) => object.keys().collect(),
        };
        for key in keys {
            prefix.push(key.clone());
            walk(&object[key], rest, prefix, when, out);
            prefix.pop();
        }
    }
    let mut out = Vec::new();
    walk(value, at, &mut Vec::new(), when, &mut out);
    out
}

/// Removes every key a removal names, in one edit, with no journal: the
/// cleanup of a command, which is not put back.
pub(crate) fn remove_matching(
    cx: &UndoCx<'_>,
    file: &Path,
    at: &[Segment],
    when: Option<&When>,
) -> Result<(), StepError> {
    if is_toml(file) {
        return super::steps::toml::remove_matching(cx, file, at, when);
    }
    let json_error = StepError::json(file);
    let result = edit::json_edit(
        &cx.edit,
        file,
        cx.lock_for(file),
        |document, _, _| {
            let found = expand(document.value(), at, when);
            if found.is_empty() {
                return Ok((JsonChange::Keep, ()));
            }
            let doc = document.remove_all(&found).map_err(&json_error)?;
            Ok((JsonChange::write(doc), ()))
        },
        |()| Ok(()),
        |document, ()| expand(document.value(), at, when).is_empty(),
    );
    match result {
        // A file that is not JSON any more has nothing of the setup to take
        // out.
        Err(StepError::Json {
            source: JsonError::Invalid(_) | JsonError::NotAnObject,
            ..
        }) => Ok(()),
        other => other,
    }
}

/// What a replay of entries did.
#[derive(Debug, Default)]
pub(crate) struct Replayed {
    pub left_alone: Vec<LeftAlone>,
    /// Entries that could not be undone, by index, with the reason.
    pub failed: Vec<(usize, String)>,
    pub tidy: Vec<Tidy>,
    /// Changes that stay instead of being put back exactly.
    pub kept: Vec<String>,
    /// The replay stopped at the first failure.
    pub stopped: bool,
}

/// The order of a replay.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Order {
    /// The last entry first: entries in the order the changes were made.
    Backwards,
    /// The first entry first: the put-back of a disconnect, whose entries
    /// are in receipt order while the disconnect took them out last first.
    Forwards,
}

/// Undoes `entries` in `order`. `journal` records, before each change, the
/// entries that put it back; `done` is told each entry that is undone (or
/// left alone). With `stop_on_failure` the replay ends at the first
/// failure; else it goes on and lists each failure.
pub(crate) fn replay(
    entries: &[UndoEntry],
    mode: Mode,
    order: Order,
    cx: &UndoCx<'_>,
    stop_on_failure: bool,
    journal: &mut dyn FnMut(usize, Vec<UndoEntry>) -> Result<(), StepError>,
    done: &mut dyn FnMut(usize),
) -> Replayed {
    let mut replayed = Replayed::default();
    let indices: Vec<usize> = match order {
        Order::Backwards => (0..entries.len()).rev().collect(),
        Order::Forwards => (0..entries.len()).collect(),
    };
    for index in indices {
        let entry = &entries[index];
        let result = undo_one(entry, mode, cx, &mut |reverse| journal(index, reverse));
        match result {
            Ok(undone) => {
                replayed.left_alone.extend(undone.left_alone);
                replayed.tidy.extend(undone.tidy);
                replayed.kept.extend(undone.kept);
                done(index);
            }
            Err(StepError::Crashed) => {
                replayed
                    .failed
                    .push((index, StepError::Crashed.to_string()));
                replayed.stopped = true;
                return replayed;
            }
            Err(error) => {
                replayed.failed.push((index, error.to_string()));
                if stop_on_failure {
                    replayed.stopped = true;
                    return replayed;
                }
            }
        }
    }
    replayed
}

/// Removes what earlier undos could not remove yet: parents that are empty
/// objects now, and files the setup made that are `{}` now. A file that
/// was blank before the setup and is `{}` now gets its blank text back.
pub(crate) fn tidy(cx: &UndoCx<'_>, items: &[Tidy]) {
    for item in items {
        if is_toml(&item.file) {
            super::steps::toml::tidy(cx, &item.file, &item.parents, item.delete_file);
            if !item.file.exists() {
                files::remove_empty_folders(&item.folders);
            }
            continue;
        }
        let json_error = StepError::json(&item.file);
        let result = edit::json_edit(
            &cx.edit,
            &item.file,
            cx.lock_for(&item.file),
            |document, snapshot, _| {
                let mut doc = document.clone();
                for parent in &item.parents {
                    if doc
                        .get(parent)
                        .is_some_and(|value| value.as_object().is_some_and(|o| o.is_empty()))
                    {
                        doc = doc.remove(parent).map_err(&json_error)?;
                    }
                }
                if item.delete_file && snapshot.bytes.is_some() && doc.is_empty_object() {
                    return Ok((JsonChange::Delete, ()));
                }
                if let Some(blank) = &item.blank
                    && snapshot.bytes.is_some()
                    && doc.is_empty_object()
                {
                    doc = Document::parse(blank.as_bytes()).map_err(&json_error)?;
                }
                Ok((JsonChange::write(doc), ()))
            },
            |()| Ok(()),
            |_, ()| true,
        );
        // Best effort: what stays is listed nowhere, and harms nothing.
        if result.is_ok() && !item.file.exists() {
            files::remove_empty_folders(&item.folders);
        }
    }
}
