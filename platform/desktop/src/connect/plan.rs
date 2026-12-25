//! The plan that Archestra sends for one app: an ordered list of typed
//! steps, and the ending that the terminal shows after them.
//!
//! A plan is checked as a whole before the first step runs. A wrong
//! `format`, a step type or a path base that this program does not know, a
//! path that leaves its base, or a command that is not the app's own (or
//! `git`) makes the whole plan refused, and nothing changes.

use std::collections::BTreeSet;
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::paths::Base;

/// The `format` of the plans that this program reads.
pub const PLAN_FORMAT: u64 = 1;

/// The version of this program, as errors name it.
pub(crate) const PROGRAM_VERSION: &str = env!("CARGO_PKG_VERSION");

/// The step types that this program carries out.
const STEP_TYPES: [&str; 21] = [
    "fileWrite",
    "jsonSet",
    "jsonSetProgramCommand",
    "jsonRemove",
    "jsonListAdd",
    "jsonStringLines",
    "tomlSet",
    "tomlRemove",
    "command",
    "profileBlock",
    "claudeCodeMarketplace",
    "codexMarketplace",
    "codexModelCatalog",
    "claudeDesktopProfile",
    "claudeDesktopCredential",
    "claudeDesktopGateway",
    "claudeDesktopLocalGateway",
    "claudeDesktopMarketplace",
    "localGateway",
    "antigravityPlugin",
    "note",
];

/// One app's plan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub format: u64,
    pub client_id: String,
    pub setup_id: String,
    pub revision: u64,
    pub base_url: String,
    /// `None`: the server could not read the organization's id.
    #[serde(default)]
    pub deployment_id: Option<String>,
    #[serde(default)]
    pub needs_git: bool,
    pub steps: Vec<Step>,
    pub ending: Ending,
    /// The one secret of this setup: it revokes it (design §10.3), and it is
    /// what a run reports its result with.
    pub revoke_token: String,
    /// The steps that [`Plan::without_parts`] left out, never sent or
    /// kept: a connect takes out with them what an earlier setup left of
    /// a part that is off.
    #[serde(skip)]
    pub set_aside: Option<SetAside>,
}

/// The parts that are off for a run, and the steps of the whole plan.
#[derive(Debug, Clone, PartialEq)]
pub struct SetAside {
    pub off: Vec<Part>,
    pub steps: Vec<Step>,
}

/// One step: what it does, its id (stable across revisions for the same
/// target), the line the terminal prints before it, and the part of the
/// app it belongs to.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub say: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub part: Option<Part>,
    /// The step is of the plan only while these parts are on on this
    /// computer: what an app takes only together with another part (Claude
    /// Desktop reads a connector of its profile only in the mode that the
    /// LLM proxy turns on).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub if_on: Vec<Part>,
    /// The step is of the plan only while these parts are off on this
    /// computer: what stands in for a step of [`Self::if_on`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub if_off: Vec<Part>,
    #[serde(flatten)]
    pub action: Action,
}

/// The part of an app that a step belongs to. No part: the app as a whole.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Part {
    Tools,
    Proxy,
    Skills,
    Plugins,
    Launch,
}

impl Part {
    pub const ALL: [Self; 5] = [
        Self::Tools,
        Self::Proxy,
        Self::Skills,
        Self::Plugins,
        Self::Launch,
    ];

    /// The name in a plan and a receipt.
    pub fn name(self) -> &'static str {
        match self {
            Self::Tools => "tools",
            Self::Proxy => "proxy",
            Self::Skills => "skills",
            Self::Plugins => "plugins",
            Self::Launch => "launch",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|part| part.name() == name)
    }

    /// The name a person reads: the one the Connect page gives the part.
    pub fn label(self) -> &'static str {
        match self {
            Self::Tools => "Tools",
            Self::Proxy => "LLM proxy",
            Self::Skills => "Skills",
            Self::Plugins => "Plugins",
            Self::Launch => "Launch check",
        }
    }

    /// A part that connects the app to Archestra. `launch` only serves the
    /// others: the check at the start of the app.
    pub fn is_resource(self) -> bool {
        self != Self::Launch
    }
}

/// What a step does. A new step type is one more variant here, one more
/// name in `STEP_TYPES` and one more executor in `steps`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    FileWrite(FileWrite),
    JsonSet(JsonSet),
    JsonSetProgramCommand(JsonSetProgramCommand),
    JsonRemove(JsonRemove),
    JsonListAdd(JsonListAdd),
    JsonStringLines(JsonStringLines),
    TomlSet(JsonSet),
    TomlRemove(JsonRemove),
    Command(CommandStep),
    ProfileBlock(ProfileBlock),
    ClaudeCodeMarketplace(Marketplace),
    CodexMarketplace(Marketplace),
    CodexModelCatalog(ModelCatalog),
    ClaudeDesktopProfile(DesktopProfile),
    ClaudeDesktopCredential(DesktopCredential),
    ClaudeDesktopGateway(DesktopGateway),
    ClaudeDesktopLocalGateway(DesktopLocalGateway),
    ClaudeDesktopMarketplace(DesktopMarketplace),
    /// The MCP gateway as a local MCP server of an app that starts its
    /// servers itself (Antigravity): the entry of
    /// [`Self::ClaudeDesktopLocalGateway`], in a file of that app.
    LocalGateway(DesktopLocalGateway),
    AntigravityPlugin(AntigravityPlugin),
    Note(Note),
}

/// A path: a base that the program resolves, and a relative part with `/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathRef {
    pub base: Base,
    #[serde(default)]
    pub rel: String,
}

/// Writes a whole file that the setup owns.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWrite {
    pub path: PathRef,
    pub content: String,
    #[serde(default)]
    pub mode: FileMode,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FileMode {
    /// 0600.
    #[default]
    Private,
    /// 0644.
    Readable,
    /// 0755.
    Executable,
}

impl FileMode {
    pub fn bits(self) -> u32 {
        match self {
            Self::Private => 0o600,
            Self::Readable => 0o644,
            Self::Executable => 0o755,
        }
    }
}

/// Sets the value at a key path of a JSON object file (`jsonSet`), or of a
/// TOML file (`tomlSet`: an object is a table).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonSet {
    pub file: PathRef,
    pub at: Vec<String>,
    pub value: Value,
    #[serde(default)]
    pub if_absent: bool,
    /// Key paths inside `value` that the app writes itself as well, such as
    /// Codex's approval of each tool of an MCP server (`tools`). What is
    /// there is the app's, not the person's: a connect keeps it, and a
    /// disconnect takes it away with the value.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub app_keys: Vec<Vec<String>>,
}

/// Sets the value at a key path of a JSON object file to the command line
/// that runs this program (`~/.archestra/bin/archestra`) with `args`,
/// quoted for the system shell: `/bin/sh`, or `cmd` on Windows. An app runs
/// it for a short-lived credential of the CLI grant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonSetProgramCommand {
    pub file: PathRef,
    pub at: Vec<String>,
    pub args: Vec<String>,
    /// The value is this object with the command line at its key: one step
    /// writes the whole entry, as two steps cannot change one place.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub within: Option<Within>,
}

/// An object around the command line of [`JsonSetProgramCommand`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Within {
    pub value: serde_json::Map<String, serde_json::Value>,
    pub key: String,
}

impl JsonSetProgramCommand {
    /// The value the step writes, with the command line `line`.
    pub fn value(&self, line: String) -> serde_json::Value {
        match &self.within {
            Some(within) => {
                let mut object = within.value.clone();
                object.insert(within.key.clone(), serde_json::Value::String(line));
                serde_json::Value::Object(object)
            }
            None => serde_json::Value::String(line),
        }
    }

    /// `value` is what an earlier setup of this step wrote, with no command
    /// line or another one: the object around it, as it is. No receipt
    /// may keep it any more (a setup made with no grant, or one whose
    /// receipt is gone), yet it is not the person's own: a disconnect does
    /// not put it back, or the app would stay connected.
    pub fn is_earlier_setup(&self, value: &serde_json::Value) -> bool {
        let (Some(within), Some(object)) = (&self.within, value.as_object()) else {
            return false;
        };
        let mut rest = object.clone();
        rest.remove(&within.key);
        rest == within.value
    }
}

/// Removes a key, when it is there and `when` matches: of a JSON file
/// (`jsonRemove`) or of a TOML file (`tomlRemove`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonRemove {
    pub file: PathRef,
    pub at: Vec<Segment>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub when: Option<When>,
    /// The removed value was an earlier setup's own: a disconnect does not
    /// put it back.
    #[serde(default)]
    pub owned: bool,
}

/// One segment of the key path of a removal: a key, or every key of the
/// object at that depth.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Segment {
    Key(String),
    Any(AnyKey),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnyKey {
    pub any_key: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct When {
    /// The value is a string that starts with one of these.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub string_starts_with: Option<Vec<String>>,
}

impl When {
    pub fn matches(&self, value: &Value) -> bool {
        match &self.string_starts_with {
            None => true,
            Some(prefixes) => value
                .as_str()
                .is_some_and(|text| prefixes.iter().any(|prefix| text.starts_with(prefix))),
        }
    }
}

/// Makes sure each string is in the list at the key path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonListAdd {
    pub file: PathRef,
    pub at: Vec<String>,
    pub values: Vec<String>,
}

/// Manages lines inside one string value.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonStringLines {
    pub file: PathRef,
    pub at: Vec<String>,
    pub drop_names: Vec<String>,
    pub lines: Vec<String>,
}

/// Runs the app's own command (or `git`).
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandStep {
    pub argv: Vec<String>,
    /// Text that is replaced wherever the program prints it.
    #[serde(default)]
    pub redact: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_failure: Option<OnFailure>,
    pub undo: CommandUndo,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub present: Option<Present>,
}

impl fmt::Debug for CommandStep {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("CommandStep")
            .field(
                "argv",
                &super::command::redact_all(&self.argv, &self.redact),
            )
            .field("undo", &self.undo)
            .field("present", &self.present)
            .finish_non_exhaustive()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnFailure {
    pub warn: String,
}

/// How a command step is undone: the app's removing command, then
/// removals that also work where the app is gone.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandUndo {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub argv: Option<Vec<String>>,
    #[serde(default)]
    pub cleanup: Vec<JsonRemove>,
}

/// A JSON key that exists exactly when the command's result is in place.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Present {
    pub file: PathRef,
    pub at: Vec<String>,
}

/// Keeps one marked block of text in the shell profile files that the
/// program picks (contract-startup-check §3). The text of a shell this
/// system does not use is ignored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileBlock {
    /// The name in the marker lines, for example `claude-code-startup-check`.
    pub block: String,
    pub shells: Shells,
}

/// The text between the markers, for each shell.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Shells {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub zsh: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub powershell: Option<String>,
}

/// Registers the skills marketplace with the app's own command: Claude
/// Code's (`claudeCodeMarketplace`) or Codex's (`codexMarketplace`, which
/// has no `autoUpdate`).
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Marketplace {
    pub name: String,
    /// Carries a credential: never printed and never stored.
    pub clone_url: String,
    #[serde(default)]
    pub auto_update: bool,
}

impl fmt::Debug for Marketplace {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Marketplace")
            .field("name", &self.name)
            .field("auto_update", &self.auto_update)
            .finish_non_exhaustive()
    }
}

/// Makes the setup's profile the one Claude Desktop applies
/// (`configLibrary/_meta.json` of its third-party folder). The profile is
/// the file `configLibrary/<id>.json`, which the other steps fill key by
/// key. A profile with this id that an installer of before made is the
/// setup's own: the step takes it away first, so that nothing of it stays.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopProfile {
    /// The id of the profile: a UUID, the same on every computer.
    pub profile_id: String,
    /// The name Claude Desktop shows for the profile.
    pub name: String,
}

/// The credential Claude Desktop sends to the LLM proxy. The program checks
/// it with one small request to the proxy, keeps it in the credential store
/// of the system, and names itself as the profile's credential helper
/// (`inferenceCredentialHelper`, `inferenceCredentialHelperArgs` and
/// `inferenceCredentialHelperTtlSec`): Claude Desktop runs `archestra token
/// --for claude-desktop`, which prints the credential with the sign-in's
/// own header. No credential is in a file.
///
/// With no `key` it is the person's Claude subscription: the program keeps
/// the one it has while the proxy takes it, else the one an installer of
/// before wrote into the profile, else it signs the person in with the
/// browser.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCredential {
    /// The profile.
    pub file: PathRef,
    /// The deployment of the setup: the credential is kept for it.
    pub deployment: String,
    /// The address of the LLM proxy, as the profile has it.
    pub url: String,
    /// The headers Claude Desktop sends with each request.
    #[serde(default)]
    pub headers: std::collections::BTreeMap<String, String>,
    /// The model of the check.
    pub model: String,
    /// A key of Archestra. `None`: the person's Claude subscription.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
}

impl DesktopCredential {
    /// The keys of the profile the step writes.
    pub const HELPER: &str = "inferenceCredentialHelper";
    pub const HELPER_ARGS: &str = "inferenceCredentialHelperArgs";
    pub const HELPER_TTL: &str = "inferenceCredentialHelperTtlSec";
    /// Where an installer of before kept the credential, in the clear.
    pub const API_KEY: &str = "inferenceGatewayApiKey";
    /// Where the profile has the address of the LLM proxy ([`Self::url`]).
    pub const BASE_URL: &str = "inferenceGatewayBaseUrl";
}

impl fmt::Debug for DesktopCredential {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DesktopCredential")
            .field("file", &self.file)
            .field("deployment", &self.deployment)
            .field("url", &self.url)
            .field("subscription", &self.key.is_none())
            .finish_non_exhaustive()
    }
}

/// The MCP gateway as a connector of Claude Desktop that needs no sign-in
/// of its own: the program names itself as the connector's headers helper
/// (`headersHelper`, `headersHelperArgs`, `headersHelperTtlSec`), and
/// Claude Desktop runs `archestra token --for mcp`, which prints the
/// gateway's header with a token of the program's sign-in. Only a setup of
/// a signed-in program gets this step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopGateway {
    /// The profile.
    pub file: PathRef,
    /// The list of the managed MCP servers in it.
    pub at: Vec<String>,
    /// The name of the connector in Claude Desktop.
    pub name: String,
    /// The address of the gateway.
    pub url: String,
    /// The deployment of the setup: its sign-in gives the token.
    pub deployment: String,
}

/// The MCP gateway as a local MCP server of a Claude Desktop that is signed
/// in to Claude.ai, where it reads no connector from the setup's profile:
/// the program names itself under `mcpServers` of Claude Desktop's own
/// file, and Claude Desktop runs `archestra mcp-gateway`, which passes its
/// messages to the gateway with a token of the program's sign-in. Only a
/// setup of a signed-in program gets this step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopLocalGateway {
    /// Claude Desktop's own `claude_desktop_config.json`.
    pub file: PathRef,
    /// The entry of the server in it: `mcpServers`, then its name.
    pub at: Vec<String>,
    /// The address of the gateway.
    pub url: String,
    /// The deployment of the setup: its sign-in gives the token.
    pub deployment: String,
}

/// The organization's marketplace in the setup's profile, pinned to the
/// revision it has now: Claude Desktop installs a marketplace by itself
/// only when it names a commit.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopMarketplace {
    pub file: PathRef,
    pub at: Vec<String>,
    pub name: String,
    /// Carries the link of the snapshot: never printed.
    pub clone_url: String,
}

impl fmt::Debug for DesktopMarketplace {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DesktopMarketplace")
            .field("file", &self.file)
            .field("at", &self.at)
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

/// The shared skills, or a plugin of the organization, as a plugin of
/// Antigravity, which the program fetches from the marketplace and keeps up
/// to date.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AntigravityPlugin {
    /// The plugin's folder, among the plugins of Antigravity.
    pub folder: PathRef,
    /// The plugin in the marketplace, and in Antigravity.
    pub name: String,
    /// Carries a credential: never printed.
    pub clone_url: String,
    /// All files of the plugin, not only its skills.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub whole: bool,
    /// The setup goes on without the plugin, and its part shows this text.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub on_failure: Option<OnFailure>,
}

impl fmt::Debug for AntigravityPlugin {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("AntigravityPlugin")
            .field("folder", &self.folder)
            .field("name", &self.name)
            .field("whole", &self.whole)
            .finish_non_exhaustive()
    }
}

/// Writes Codex's model catalog with direct tool calls for every model
/// (`codexModelCatalog`): the catalog that Codex last downloaded, else the
/// one the app's own command came with. An app whose `config.toml` names
/// the file then calls each MCP tool itself, so the LLM proxy sees every
/// call.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelCatalog {
    pub path: PathRef,
}

/// Prints one line. It has no undo.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub level: NoteLevel,
    pub text: String,
    /// The note's part is not in place until the person does what the note
    /// says: the part shows that it needs a step, with this text, and not
    /// that it is connected.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub by_hand: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum NoteLevel {
    Ok,
    Warn,
    Info,
}

/// What the terminal shows after the steps. The program offers `sign_in`
/// and prints `launch`; it starts no app.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Ending {
    #[serde(default)]
    pub parts: Vec<EndingPart>,
    #[serde(default)]
    pub sign_in: Option<SignIn>,
    /// `null` and no field both mean: nothing to print.
    #[serde(default, deserialize_with = "null_as_empty")]
    pub launch: Vec<String>,
    #[serde(default)]
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EndingPart {
    pub name: String,
    pub detail: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignIn {
    /// `None`: there is no command, only `how_to`.
    #[serde(default)]
    pub argv: Option<Vec<String>>,
    pub how_to: String,
    /// How to ask the app whether it is signed in. Optional: a plan of an
    /// earlier server has none, and an earlier program ignores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<SignInCheck>,
    /// The command runs only in a terminal: with no person at one, it gets
    /// a pseudo-terminal that no one sees. Optional, as `check`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub terminal: bool,
    /// The app's own command that clears its sign-in to the gateway (for
    /// Claude Code `claude mcp logout <gateway>`). It needs no terminal.
    /// Every connect runs it before the sign-in, and every disconnect
    /// before the setup comes off. Optional, as `check`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sign_out: Option<Vec<String>>,
}

/// A command of the app that says whether it is signed in, and how to read
/// what it prints: the first line that starts with `prefix` (after its
/// spaces) holds one of the texts of `signed_in` or `signed_out`. A command
/// that fails, or a line with neither, says nothing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInCheck {
    pub argv: Vec<String>,
    #[serde(default)]
    pub prefix: String,
    pub signed_in: Vec<String>,
    pub signed_out: Vec<String>,
}

impl SignInCheck {
    /// `Some(true)`: signed in; `Some(false)`: not signed in; `None`: the
    /// output does not say.
    pub fn read(&self, output: &str) -> Option<bool> {
        let line = output
            .lines()
            .map(str::trim)
            .find(|line| line.starts_with(self.prefix.as_str()))?;
        let has = |texts: &[String]| {
            texts
                .iter()
                .any(|text| !text.is_empty() && line.contains(text.as_str()))
        };
        if has(&self.signed_out) {
            Some(false)
        } else if has(&self.signed_in) {
            Some(true)
        } else {
            None
        }
    }
}

/// The parts of the app that a line of the ending tells about, by the line's
/// name: the names the deployment gives them. A name this program does not
/// know tells about no part (for example "Setup reference").
pub fn parts_named(name: &str) -> &'static [Part] {
    match name {
        "Tools" => &[Part::Tools],
        "LLM proxy" => &[Part::Proxy],
        "Skills" => &[Part::Skills],
        "Plugins" => &[Part::Plugins],
        "Skills, plugins" => &[Part::Skills, Part::Plugins],
        "Launch check" => &[Part::Launch],
        _ => &[],
    }
}

/// A list that may be `null`.
fn null_as_empty<'de, D, T>(deserializer: D) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Option::<Vec<T>>::deserialize(deserializer)?.unwrap_or_default())
}

/// The app a plan is for: its id and its own command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppSpec {
    pub client_id: String,
    /// The command a step may run, for example `claude`.
    pub command: String,
}

/// Why a plan was refused. Nothing changed on the computer.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PlanError {
    #[error("The plan from Archestra could not be read: {0}. Nothing was changed.")]
    Invalid(String),
    #[error(
        "The plan from Archestra has format {found}, and this archestra ({PROGRAM_VERSION}) reads format {PLAN_FORMAT}. Run `archestra update`, then try again. Nothing was changed."
    )]
    NewerFormat { found: u64 },
    #[error(
        "Step \"{step}\" of the plan has the type \"{kind}\", which needs a newer archestra than {PROGRAM_VERSION}. Run `archestra update`, then try again. Nothing was changed."
    )]
    UnknownStepType { step: String, kind: String },
    #[error(
        "Step \"{step}\" of the plan uses the path base \"{base}\", which needs a newer archestra than {PROGRAM_VERSION}. Run `archestra update`, then try again. Nothing was changed."
    )]
    UnknownBase { step: String, base: String },
    #[error("Step \"{step}\" of the plan was refused: {reason}. Nothing was changed.")]
    Step { step: String, reason: String },
    #[error("The plan is for \"{found}\", not for \"{expected}\". Nothing was changed.")]
    OtherApp { found: String, expected: String },
    #[error(
        "The plan names the deployment {found}, but this run talks to {expected}. Nothing was changed."
    )]
    OtherDeployment { found: String, expected: String },
}

/// The marketplace step of a part that is off belongs to the other part
/// that installs from the marketplace, while that part is on: Skills and
/// Plugins share it, and its removal takes the plugins installed from it.
fn keep_the_marketplace(steps: &mut [Step], off: &[Part]) {
    const SHARING: [Part; 2] = [Part::Skills, Part::Plugins];
    let on: Vec<Part> = SHARING
        .into_iter()
        .filter(|part| !off.contains(part))
        .filter(|part| steps.iter().any(|step| step.part == Some(*part)))
        .collect();
    for step in steps.iter_mut() {
        let marketplace = matches!(
            step.action,
            Action::ClaudeCodeMarketplace(_)
                | Action::CodexMarketplace(_)
                | Action::ClaudeDesktopMarketplace(_)
        );
        if let (true, Some(part), Some(other)) = (marketplace, step.part, on.first())
            && SHARING.contains(&part)
            && off.contains(&part)
        {
            step.part = Some(*other);
        }
    }
}

impl Plan {
    /// Reads a plan from JSON text and checks its shape: the format, the
    /// step types and the path bases.
    pub fn from_json(text: &str) -> Result<Self, PlanError> {
        let value: Value =
            serde_json::from_str(text).map_err(|error| PlanError::Invalid(error.to_string()))?;
        Self::from_value(value)
    }

    pub fn from_value(value: Value) -> Result<Self, PlanError> {
        match value.get("format") {
            Some(Value::Number(number)) if number.as_u64() == Some(PLAN_FORMAT) => {}
            Some(Value::Number(number)) if number.as_u64().is_some_and(|n| n > PLAN_FORMAT) => {
                return Err(PlanError::NewerFormat {
                    found: number.as_u64().unwrap_or_default(),
                });
            }
            _ => {
                return Err(PlanError::Invalid(format!(
                    "its format is not {PLAN_FORMAT}"
                )));
            }
        }
        let steps = value
            .get("steps")
            .and_then(Value::as_array)
            .ok_or_else(|| PlanError::Invalid("it has no list of steps".to_owned()))?;
        for (index, step) in steps.iter().enumerate() {
            let id = step
                .get("id")
                .and_then(Value::as_str)
                .map_or_else(|| format!("#{}", index + 1), str::to_owned);
            let kind = step.get("type").and_then(Value::as_str).unwrap_or_default();
            if !STEP_TYPES.contains(&kind) {
                return Err(PlanError::UnknownStepType {
                    step: id,
                    kind: kind.to_owned(),
                });
            }
            check_bases(&id, step)?;
            if let Some(cleanup) = step.pointer("/undo/cleanup").and_then(Value::as_array) {
                for item in cleanup {
                    match item.get("type").and_then(Value::as_str) {
                        None | Some("jsonRemove") => {}
                        Some(other) => {
                            return Err(PlanError::Step {
                                step: id,
                                reason: format!(
                                    "its undo cleanup has a \"{other}\" step, and only \"jsonRemove\" steps are allowed there"
                                ),
                            });
                        }
                    }
                }
            }
        }
        serde_json::from_value(value).map_err(|error| PlanError::Invalid(error.to_string()))
    }

    /// Checks the plan against the app that was asked for and the
    /// deployment the run talks to: every limit of contract §10.
    pub fn check(&self, app: &AppSpec, base_url: &str) -> Result<(), PlanError> {
        if self.client_id != app.client_id {
            return Err(PlanError::OtherApp {
                found: self.client_id.clone(),
                expected: app.client_id.clone(),
            });
        }
        if self.base_url.trim_end_matches('/') != base_url.trim_end_matches('/') {
            return Err(PlanError::OtherDeployment {
                found: self.base_url.clone(),
                expected: base_url.to_owned(),
            });
        }
        let mut ids = BTreeSet::new();
        for step in &self.steps {
            let refuse = |reason: String| PlanError::Step {
                step: step.id.clone(),
                reason,
            };
            if step.id.is_empty() {
                return Err(refuse("it has no id".to_owned()));
            }
            if !ids.insert(step.id.as_str()) {
                return Err(refuse("its id is used by another step too".to_owned()));
            }
            step.check(self, app).map_err(refuse)?;
        }
        self.check_places()?;
        if let Some(argv) = self.ending.sign_in.as_ref().and_then(|s| s.argv.as_ref()) {
            check_argv(argv, self, app).map_err(|reason| PlanError::Step {
                step: "ending".to_owned(),
                reason: format!("its sign-in command {reason}"),
            })?;
        }
        if let Some(check) = self.ending.sign_in.as_ref().and_then(|s| s.check.as_ref()) {
            check_argv(&check.argv, self, app).map_err(|reason| PlanError::Step {
                step: "ending".to_owned(),
                reason: format!("its sign-in check {reason}"),
            })?;
        }
        if let Some(argv) = self
            .ending
            .sign_in
            .as_ref()
            .and_then(|s| s.sign_out.as_ref())
        {
            check_argv(argv, self, app).map_err(|reason| PlanError::Step {
                step: "ending".to_owned(),
                reason: format!("its sign-out command {reason}"),
            })?;
        }
        Ok(())
    }

    /// The parts the plan has steps of, in the order a person sees them.
    pub fn shown_parts(&self) -> Vec<Part> {
        Part::ALL
            .into_iter()
            .filter(|part| self.steps.iter().any(|step| step.part == Some(*part)))
            .collect()
    }

    /// The shared skills come in the plugin of the tools, as in the plan of
    /// ChatGPT. They are no part of their own, so [`Self::without_parts`]
    /// cannot leave them out: only a setup with none does.
    pub fn tools_carry_the_skills(&self) -> bool {
        self.steps
            .iter()
            .any(|step| step.part == Some(Part::Tools) && step.id == "chatgpt.skills")
    }

    /// The plan without the steps of `off`: the parts the person turned
    /// off on this computer. With Tools off, the sign-in to the MCP gateway
    /// goes too. The ending keeps the lines of the parts that stay. The
    /// marketplace stays while Skills or Plugins installs from it.
    pub fn without_parts(&self, off: &[Part]) -> Self {
        let mut plan = self.clone();
        // First the steps that depend on another part: what is left is a
        // plan like any other, for the parts that are off as well.
        let fitting = |steps: &[Step]| -> Vec<Step> {
            steps
                .iter()
                .filter(|step| {
                    step.if_on.iter().all(|part| !off.contains(part))
                        && step.if_off.iter().all(|part| off.contains(part))
                })
                .cloned()
                .map(|mut step| {
                    step.if_on.clear();
                    step.if_off.clear();
                    step
                })
                .collect()
        };
        plan.steps = fitting(&self.steps);
        if off.is_empty() {
            return plan;
        }
        let mut steps = fitting(self.all_steps());
        keep_the_marketplace(&mut steps, off);
        plan.steps = steps.clone();
        plan.set_aside = Some(SetAside {
            off: off.to_vec(),
            steps,
        });
        plan.steps
            .retain(|step| step.part.is_none_or(|part| !off.contains(&part)));
        if off.contains(&Part::Tools) {
            plan.ending.sign_in = None;
        }
        plan.ending.parts.retain(|line| {
            let named = parts_named(&line.name);
            named.is_empty() || named.iter().any(|part| !off.contains(part))
        });
        plan
    }

    /// A step still waits to be kept or left out by what is on
    /// ([`Self::without_parts`] decides it).
    pub fn has_open_steps(&self) -> bool {
        self.all_steps()
            .iter()
            .any(|step| !step.if_on.is_empty() || !step.if_off.is_empty())
    }

    /// The steps of the whole plan, with those of the parts that are off.
    pub fn all_steps(&self) -> &[Step] {
        self.set_aside
            .as_ref()
            .map_or(&self.steps, |aside| &aside.steps)
    }

    /// What the ending says of a part (for example `Added as "archestra"`).
    pub fn detail_of(&self, part: Part) -> Option<String> {
        self.ending
            .parts
            .iter()
            .find(|line| parts_named(&line.name).contains(&part))
            .map(|line| line.detail.clone())
            .filter(|detail| !detail.is_empty())
    }

    /// The path bases the plan uses. A marketplace step uses the config
    /// folder of its app.
    pub fn bases(&self) -> BTreeSet<Base> {
        let mut bases = BTreeSet::new();
        for step in &self.steps {
            step.action.visit_paths(&mut |path| {
                bases.insert(path.base);
            });
            match step.action {
                Action::ClaudeCodeMarketplace(_) => {
                    bases.insert(Base::ClaudeConfigDir);
                }
                Action::CodexMarketplace(_) => {
                    bases.insert(Base::CodexHome);
                }
                Action::ClaudeDesktopProfile(_) => {
                    bases.insert(Base::ClaudeDesktopDir);
                }
                _ => {}
            }
        }
        bases
    }
}

/// A place in the user's files that a step changes.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Place {
    /// A key path in a JSON file; a removal's can have `anyKey` segments.
    Json {
        file: PathRef,
        at: Vec<Segment>,
        removal: bool,
    },
    File(PathRef),
    Block(String),
    Marketplace(String),
    /// A place only one step type changes, by its name.
    Own(&'static str),
}

impl Place {
    fn of(action: &Action) -> Vec<Self> {
        let key = |at: &[String]| at.iter().cloned().map(Segment::Key).collect();
        match action {
            Action::JsonSet(JsonSet { file, at, .. })
            | Action::JsonSetProgramCommand(JsonSetProgramCommand { file, at, .. })
            | Action::TomlSet(JsonSet { file, at, .. })
            | Action::JsonListAdd(JsonListAdd { file, at, .. })
            | Action::JsonStringLines(JsonStringLines { file, at, .. }) => vec![Self::Json {
                file: file.clone(),
                at: key(at),
                removal: false,
            }],
            Action::JsonRemove(remove) | Action::TomlRemove(remove) => vec![Self::Json {
                file: remove.file.clone(),
                at: remove.at.clone(),
                removal: true,
            }],
            Action::FileWrite(write) => vec![Self::File(write.path.clone())],
            Action::CodexModelCatalog(catalog) => vec![Self::File(catalog.path.clone())],
            Action::ProfileBlock(profile) => vec![Self::Block(profile.block.clone())],
            // The marketplace's declaration in Claude Code's settings.
            Action::ClaudeCodeMarketplace(marketplace) => vec![
                Self::Marketplace(marketplace.name.clone()),
                Self::Json {
                    file: PathRef {
                        base: Base::ClaudeConfigDir,
                        rel: "settings.json".to_owned(),
                    },
                    at: key(&[
                        "extraKnownMarketplaces".to_owned(),
                        marketplace.name.clone(),
                    ]),
                    removal: false,
                },
            ],
            // The marketplace's table in Codex's config.toml.
            Action::CodexMarketplace(marketplace) => vec![
                Self::Marketplace(marketplace.name.clone()),
                Self::Json {
                    file: PathRef {
                        base: Base::CodexHome,
                        rel: "config.toml".to_owned(),
                    },
                    at: key(&["marketplaces".to_owned(), marketplace.name.clone()]),
                    removal: false,
                },
            ],
            // The list of profiles: no other step changes that file.
            Action::ClaudeDesktopProfile(_) => vec![
                Self::Own("claudeDesktopProfile"),
                Self::File(PathRef {
                    base: Base::ClaudeDesktopDir,
                    rel: super::desktop::META_REL.to_owned(),
                }),
            ],
            Action::ClaudeDesktopCredential(DesktopCredential { file, .. }) => [
                DesktopCredential::HELPER,
                DesktopCredential::HELPER_ARGS,
                DesktopCredential::HELPER_TTL,
            ]
            .into_iter()
            .map(|name| Self::Json {
                file: file.clone(),
                at: key(&[name.to_owned()]),
                removal: false,
            })
            .collect(),
            Action::ClaudeDesktopGateway(DesktopGateway { file, at, .. })
            | Action::ClaudeDesktopLocalGateway(DesktopLocalGateway { file, at, .. })
            | Action::LocalGateway(DesktopLocalGateway { file, at, .. })
            | Action::ClaudeDesktopMarketplace(DesktopMarketplace { file, at, .. }) => {
                vec![Self::Json {
                    file: file.clone(),
                    at: key(at),
                    removal: false,
                }]
            }
            Action::AntigravityPlugin(plugin) => vec![Self::File(plugin.folder.clone())],
            Action::Command(_) | Action::Note(_) => Vec::new(),
        }
    }

    /// `true` when a change of one place can change the other: the same
    /// key, or one key inside the other. Two removals can share a key: the
    /// second finds nothing to remove.
    fn overlaps(&self, other: &Self) -> bool {
        match (self, other) {
            (
                Self::Json {
                    file: a,
                    at: a_at,
                    removal: a_removal,
                },
                Self::Json {
                    file: b,
                    at: b_at,
                    removal: b_removal,
                },
            ) => {
                a == b
                    && !(*a_removal && *b_removal)
                    && a_at.iter().zip(b_at).all(|pair| match pair {
                        (Segment::Key(a), Segment::Key(b)) => a == b,
                        _ => true,
                    })
            }
            (Self::File(a), Self::File(b)) => a == b,
            (Self::File(a), Self::Json { file, .. }) | (Self::Json { file, .. }, Self::File(a)) => {
                a == file
            }
            (Self::Block(a), Self::Block(b)) | (Self::Marketplace(a), Self::Marketplace(b)) => {
                a == b
            }
            (Self::Own(a), Self::Own(b)) => a == b,
            _ => false,
        }
    }
}

impl Plan {
    /// Refuses two steps that change one place. Each would take the other's
    /// result for what was there before, and the user's own value would be
    /// lost at the disconnect.
    fn check_places(&self) -> Result<(), PlanError> {
        let places: Vec<(&str, Place)> = self
            .steps
            .iter()
            .flat_map(|step| {
                Place::of(&step.action)
                    .into_iter()
                    .map(|place| (step.id.as_str(), place))
            })
            .collect();
        for (index, (step, place)) in places.iter().enumerate() {
            if let Some((other, _)) = places[..index]
                .iter()
                .find(|(other, earlier)| other != step && earlier.overlaps(place))
            {
                return Err(PlanError::Step {
                    step: (*step).to_owned(),
                    reason: format!(
                        "it changes what step \"{other}\" changes too, and two steps cannot change one place"
                    ),
                });
            }
        }
        Ok(())
    }
}

impl Step {
    fn check(&self, plan: &Plan, app: &AppSpec) -> Result<(), String> {
        let mut path_error = None;
        self.action.visit_paths(&mut |path| {
            if path_error.is_none() {
                path_error = check_rel(&path.rel).err();
            }
        });
        if let Some(error) = path_error {
            return Err(error);
        }
        // A step that uses what this computer keeps for a deployment (its
        // sign-in, the credential of its LLM proxy) names the deployment of
        // the plan: a plan of one Archestra never reaches what is kept for
        // another. The addresses a step sends them to are the deployment's
        // to say: its LLM proxy and its gateway can have a host of their
        // own.
        let of_this_plan = |deployment: &str| -> Result<(), String> {
            use crate::connect::remote::origin_of;
            if origin_of(deployment) == origin_of(&plan.base_url) {
                Ok(())
            } else {
                Err("it names another deployment than the one of the plan".to_owned())
            }
        };
        match &self.action {
            Action::JsonSet(JsonSet { app_keys, .. }) if !app_keys.is_empty() => {
                Err("it names app keys, which only tomlSet takes".to_owned())
            }
            Action::JsonSet(JsonSet { at, .. })
            | Action::JsonListAdd(JsonListAdd { at, .. })
            | Action::JsonStringLines(JsonStringLines { at, .. }) => check_at(at),
            Action::JsonSetProgramCommand(set) => {
                check_at(&set.at)?;
                if set.args.is_empty() {
                    return Err("it runs the program with no arguments".to_owned());
                }
                if set.args.iter().any(|arg| {
                    arg.is_empty() || arg.chars().any(|c| c.is_control() || c == '"' || c == '%')
                }) {
                    return Err(
                        "an argument of its command is empty or cannot be quoted for every shell"
                            .to_owned(),
                    );
                }
                if set.within.as_ref().is_some_and(|within| {
                    within.key.is_empty() || within.value.contains_key(&within.key)
                }) {
                    return Err(
                        "the key of its command is empty or already in its value".to_owned()
                    );
                }
                Ok(())
            }
            Action::TomlSet(set) => {
                check_at(&set.at)?;
                if set.value.is_null() {
                    return Err("its value is null, which TOML cannot hold".to_owned());
                }
                // A key path inside a table of the value: the setup's own
                // value is never all the app's.
                if set
                    .app_keys
                    .iter()
                    .any(|path| path.is_empty() || !set.value.is_object())
                {
                    return Err("its app keys must be key paths inside its table".to_owned());
                }
                Ok(())
            }
            Action::JsonRemove(remove) | Action::TomlRemove(remove) => check_segments(&remove.at),
            Action::Command(command) => {
                check_argv(&command.argv, plan, app)?;
                if let Some(argv) = &command.undo.argv {
                    check_argv(argv, plan, app).map_err(|reason| format!("its undo {reason}"))?;
                    let secret = command.redact.iter().any(|secret| {
                        !secret.is_empty() && argv.iter().any(|arg| arg.contains(secret.as_str()))
                    });
                    if secret {
                        return Err(
                            "its undo command holds a secret, which a receipt cannot keep"
                                .to_owned(),
                        );
                    }
                }
                for cleanup in &command.undo.cleanup {
                    check_segments(&cleanup.at)?;
                }
                if let Some(present) = &command.present {
                    check_at(&present.at)?;
                }
                Ok(())
            }
            Action::ProfileBlock(profile) => check_profile_block(profile),
            Action::ClaudeCodeMarketplace(marketplace) | Action::CodexMarketplace(marketplace) => {
                let name = &marketplace.name;
                if name.is_empty() || name == "." || name == ".." || name.contains(['/', '\\', ':'])
                {
                    return Err(format!(
                        "the marketplace name \"{name}\" cannot be a folder name"
                    ));
                }
                reqwest::Url::parse(&marketplace.clone_url)
                    .map(|_| ())
                    .map_err(|_| "its clone URL is not a URL".to_owned())
            }
            Action::ClaudeDesktopProfile(profile) => {
                if !super::desktop::is_uuid(&profile.profile_id) {
                    return Err(format!(
                        "the profile id \"{}\" is not a UUID",
                        profile.profile_id
                    ));
                }
                if profile.name.trim().is_empty() || profile.name.chars().any(char::is_control) {
                    return Err("the profile has no name a person can read".to_owned());
                }
                Ok(())
            }
            Action::ClaudeDesktopCredential(credential) => {
                of_this_plan(&credential.deployment)?;
                if !crate::bridge::config::is_secure_base_url(&credential.deployment) {
                    return Err(
                        "the address of its deployment is not one archestra uses".to_owned()
                    );
                }
                if !crate::bridge::config::is_secure_base_url(&credential.url) {
                    return Err(
                        "the address of its LLM proxy must start with https:// (http:// works only for this computer)"
                            .to_owned(),
                    );
                }
                let token = |text: &str| {
                    !text.is_empty()
                        && text
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
                };
                if credential.headers.iter().any(|(name, value)| {
                    !token(name) || value.chars().any(|c| c.is_control() || !c.is_ascii())
                }) {
                    return Err("a header of its LLM proxy cannot be sent".to_owned());
                }
                if !token(&credential.model.replace([':', '/', '@'], "-")) {
                    return Err("the model of its check has no name".to_owned());
                }
                if credential.key.as_deref().is_some_and(str::is_empty) {
                    return Err("its key is empty".to_owned());
                }
                Ok(())
            }
            Action::ClaudeDesktopGateway(gateway) => {
                check_at(&gateway.at)?;
                if gateway.name.trim().is_empty() || gateway.name.chars().any(char::is_control) {
                    return Err("the gateway has no name".to_owned());
                }
                // Claude Desktop passes neither to its helper otherwise.
                let argument = |text: &str| {
                    !text.is_empty()
                        && !text.chars().any(|c| c.is_control() || c == '"' || c == '%')
                };
                of_this_plan(&gateway.deployment)?;
                if !crate::bridge::config::is_secure_base_url(&gateway.deployment)
                    || !argument(&gateway.deployment)
                {
                    return Err(
                        "the address of its deployment is not one archestra uses".to_owned()
                    );
                }
                if !crate::bridge::config::is_http_url(&gateway.url) || !argument(&gateway.url) {
                    return Err(
                        "the address of the gateway cannot be an argument of Claude Desktop's helper"
                            .to_owned(),
                    );
                }
                Ok(())
            }
            Action::ClaudeDesktopLocalGateway(gateway) | Action::LocalGateway(gateway) => {
                check_at(&gateway.at)?;
                // The name of the server is the last key: the app shows it,
                // and names the server's tools with it.
                if gateway.at.len() < 2
                    || gateway.at.last().is_none_or(|name| {
                        name.trim().is_empty() || name.chars().any(char::is_control)
                    })
                {
                    return Err("the gateway has no name".to_owned());
                }
                let argument = |text: &str| !text.is_empty() && !text.chars().any(char::is_control);
                of_this_plan(&gateway.deployment)?;
                if !crate::bridge::config::is_secure_base_url(&gateway.deployment)
                    || !argument(&gateway.deployment)
                {
                    return Err(
                        "the address of its deployment is not one archestra uses".to_owned()
                    );
                }
                if !crate::bridge::config::is_http_url(&gateway.url) || !argument(&gateway.url) {
                    return Err("the address of the gateway is not one archestra uses".to_owned());
                }
                Ok(())
            }
            Action::ClaudeDesktopMarketplace(marketplace) => {
                check_at(&marketplace.at)?;
                if marketplace.name.is_empty() || marketplace.name.chars().any(char::is_control) {
                    return Err("the marketplace has no name".to_owned());
                }
                reqwest::Url::parse(&marketplace.clone_url)
                    .map(|_| ())
                    .map_err(|_| "its clone URL is not a URL".to_owned())
            }
            Action::AntigravityPlugin(plugin) => {
                // The step writes and removes files there: a folder of its
                // own among the plugins, and no other place.
                let own = plugin.folder.base == Base::Home
                    && plugin
                        .folder
                        .rel
                        .strip_prefix(super::antigravity::PLUGINS_REL)
                        .and_then(|rest| rest.strip_prefix('/'))
                        == Some(plugin.name.as_str());
                let name = |text: &str| {
                    text.starts_with(|c: char| c.is_ascii_alphanumeric())
                        && text
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
                };
                if !own || !name(&plugin.name) {
                    return Err("its folder is not one of a plugin of Antigravity".to_owned());
                }
                // git knows other addresses, and some run a command.
                match reqwest::Url::parse(&plugin.clone_url) {
                    Ok(url) if matches!(url.scheme(), "http" | "https") => Ok(()),
                    // The marketplace of a test is a repository on disk.
                    Ok(url) if cfg!(test) && url.scheme() == "file" => Ok(()),
                    _ => Err("its clone URL is not a URL".to_owned()),
                }
            }
            // The catalog comes from the app's own command.
            Action::CodexModelCatalog(_) if app.command.is_empty() => Err(format!(
                "it reads the model catalog with the app's own command, and {} has none",
                app.client_id
            )),
            Action::FileWrite(_) | Action::CodexModelCatalog(_) | Action::Note(_) => Ok(()),
        }
    }
}

impl Action {
    /// Calls `visit` with every path of the step.
    pub(crate) fn visit_paths(&self, visit: &mut dyn FnMut(&PathRef)) {
        match self {
            Self::FileWrite(step) => visit(&step.path),
            Self::CodexModelCatalog(step) => visit(&step.path),
            Self::JsonSet(step) | Self::TomlSet(step) => visit(&step.file),
            Self::JsonSetProgramCommand(step) => visit(&step.file),
            Self::JsonRemove(step) | Self::TomlRemove(step) => visit(&step.file),
            Self::JsonListAdd(step) => visit(&step.file),
            Self::JsonStringLines(step) => visit(&step.file),
            Self::Command(step) => {
                for cleanup in &step.undo.cleanup {
                    visit(&cleanup.file);
                }
                if let Some(present) = &step.present {
                    visit(&present.file);
                }
            }
            Self::ClaudeDesktopCredential(step) => visit(&step.file),
            Self::ClaudeDesktopGateway(step) => visit(&step.file),
            Self::ClaudeDesktopLocalGateway(step) | Self::LocalGateway(step) => visit(&step.file),
            Self::AntigravityPlugin(step) => visit(&step.folder),
            Self::ClaudeDesktopMarketplace(step) => visit(&step.file),
            Self::ProfileBlock(_)
            | Self::ClaudeCodeMarketplace(_)
            | Self::CodexMarketplace(_)
            | Self::ClaudeDesktopProfile(_)
            | Self::Note(_) => {}
        }
    }
}

/// `argv[0]` is the app's own command, or `git` in a plan that needs git.
fn check_argv(argv: &[String], plan: &Plan, app: &AppSpec) -> Result<(), String> {
    let Some(program) = argv.first().filter(|program| !program.is_empty()) else {
        return Err("is empty".to_owned());
    };
    // An app with no command of its own (an empty name) runs none.
    if program == &app.command || (program == "git" && plan.needs_git) {
        Ok(())
    } else {
        Err(format!(
            "runs \"{program}\", and a plan for {} may run only \"{}\"{}",
            app.client_id,
            app.command,
            if plan.needs_git { " or \"git\"" } else { "" }
        ))
    }
}

/// The block name goes into the marker lines: `[a-z0-9-]{1,64}`, as the
/// server allows. A text must not hold a marker line of its own block.
fn check_profile_block(profile: &ProfileBlock) -> Result<(), String> {
    let name = &profile.block;
    let valid = (1..=64).contains(&name.len())
        && name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if !valid {
        return Err(format!(
            "the block name \"{name}\" may have only a-z, 0-9 and \"-\" (64 at most)"
        ));
    }
    let markers = super::profile::Markers::new(name);
    let shells = &profile.shells;
    for text in [&shells.bash, &shells.zsh, &shells.powershell]
        .into_iter()
        .flatten()
    {
        if markers.in_text(text) {
            return Err("its text holds a marker line of the block".to_owned());
        }
    }
    Ok(())
}

fn check_at(at: &[String]) -> Result<(), String> {
    if at.is_empty() {
        Err("its key path is empty".to_owned())
    } else {
        Ok(())
    }
}

fn check_segments(at: &[Segment]) -> Result<(), String> {
    match at.last() {
        None => Err("its key path is empty".to_owned()),
        Some(Segment::Any(_)) => Err("its key path ends with \"anyKey\"".to_owned()),
        Some(Segment::Key(_)) => {
            if at
                .iter()
                .any(|segment| matches!(segment, Segment::Any(AnyKey { any_key: false })))
            {
                Err("\"anyKey\" must be true".to_owned())
            } else {
                Ok(())
            }
        }
    }
}

/// A relative path uses `/`, is not absolute and has no empty, `.` or `..`
/// segment. Empty: the base itself.
pub(crate) fn check_rel(rel: &str) -> Result<(), String> {
    if rel.is_empty() {
        return Ok(());
    }
    if rel.contains(['\\', ':', '\0']) {
        return Err(format!("the path \"{rel}\" must use \"/\" and no drive"));
    }
    if rel
        .split('/')
        .any(|segment| segment.is_empty() || segment == "." || segment == "..")
    {
        return Err(format!(
            "the path \"{rel}\" must be relative, with no empty, \".\" or \"..\" part"
        ));
    }
    Ok(())
}

/// Refuses a path base that this program does not know, before the plan is
/// read into its types (whose error would be harder to read). The value of
/// a `jsonSet` is data and is not looked into.
fn check_bases(step: &str, value: &Value) -> Result<(), PlanError> {
    match value {
        Value::Object(object) => {
            if let Some(Value::String(base)) = object.get("base")
                && object.keys().all(|key| key == "base" || key == "rel")
                && serde_json::from_value::<Base>(Value::String(base.clone())).is_err()
            {
                return Err(PlanError::UnknownBase {
                    step: step.to_owned(),
                    base: base.clone(),
                });
            }
            object
                .iter()
                .filter(|(key, _)| key.as_str() != "value")
                .try_for_each(|(_, inner)| check_bases(step, inner))
        }
        Value::Array(items) => items.iter().try_for_each(|item| check_bases(step, item)),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn app() -> AppSpec {
        AppSpec {
            client_id: "claude-code".to_owned(),
            command: "claude".to_owned(),
        }
    }

    fn plan(steps: Value) -> Value {
        json!({
            "format": 1, "clientId": "claude-code", "setupId": "s1", "revision": 1,
            "baseUrl": "https://a.example", "deploymentId": "d1", "needsGit": false,
            "steps": steps, "ending": {"parts": [], "signIn": null, "launch": [], "notes": []},
            "revokeToken": "t"
        })
    }

    fn checked(steps: Value) -> Result<Plan, PlanError> {
        let plan = Plan::from_value(plan(steps))?;
        plan.check(&app(), "https://a.example/")?;
        Ok(plan)
    }

    #[test]
    fn every_step_type_reads_and_writes_back() {
        let steps = json!([
            {"id": "w", "type": "fileWrite", "path": {"base": "archestraDir", "rel": "x/y.txt"}, "content": "hi\n", "mode": "executable"},
            {"id": "s", "type": "jsonSet", "part": "tools", "say": "Adding", "file": {"base": "claudeConfigHome", "rel": ".claude.json"}, "at": ["mcpServers", "a"], "value": {"type": "http"}},
            {"id": "r", "type": "jsonRemove", "file": {"base": "claudeConfigHome", "rel": ".claude.json"}, "at": ["projects", {"anyKey": true}, "mcpServers", "a"], "when": {"stringStartsWith": ["arch_"]}, "owned": true},
            {"id": "l", "type": "jsonListAdd", "file": {"base": "claudeConfigDir", "rel": "settings.json"}, "at": ["permissions", "allow"], "values": ["x"]},
            {"id": "h", "type": "jsonStringLines", "file": {"base": "claudeConfigDir", "rel": "settings.json"}, "at": ["env", "H"], "dropNames": ["x-a"], "lines": ["X-A: 1"]},
            {"id": "c", "type": "command", "argv": ["claude", "plugin", "install", "p@m"], "onFailure": {"warn": "w"},
             "undo": {"argv": ["claude", "plugin", "uninstall", "p@m"], "cleanup": [{"type": "jsonRemove", "file": {"base": "claudeConfigDir", "rel": "settings.json"}, "at": ["enabledPlugins", "p@m"]}]},
             "present": {"file": {"base": "claudeConfigDir", "rel": "plugins/installed_plugins.json"}, "at": ["plugins", "p@m"]}},
            {"id": "m", "type": "claudeCodeMarketplace", "name": "m", "cloneUrl": "https://u:p@a.example/m.git", "autoUpdate": true},
            {"id": "n", "type": "note", "level": "warn", "text": "careful"},
            {"id": "b", "type": "profileBlock", "part": "launch", "block": "claude-code-startup-check", "shells": {"bash": "a\n", "zsh": "b\n"}}
        ]);
        let plan = checked(steps).expect("valid");
        assert_eq!(plan.steps.len(), 9);
        assert!(matches!(
            &plan.steps[8].action,
            Action::ProfileBlock(ProfileBlock { block, shells }) if block == "claude-code-startup-check" && shells.powershell.is_none()
        ));
        assert_eq!(plan.steps[1].part, Some(Part::Tools));
        assert!(
            matches!(&plan.steps[0].action, Action::FileWrite(w) if w.mode == FileMode::Executable)
        );
        assert_eq!(
            plan.bases(),
            BTreeSet::from([
                Base::ArchestraDir,
                Base::ClaudeConfigDir,
                Base::ClaudeConfigHome
            ])
        );
        let again = Plan::from_value(serde_json::to_value(&plan).expect("write")).expect("read");
        assert_eq!(again, plan);
        // The credential of the clone URL is not in the debug text.
        assert!(!format!("{plan:?}").contains("u:p@"));
    }

    /// The check of the sign-in is optional, its command is the app's own,
    /// and it reads what Claude Code 2.1.340 prints for `claude mcp get`.
    #[test]
    fn a_sign_in_check_reads_the_status_line_of_the_app() {
        let mut value = plan(json!([]));
        value["ending"] = json!({"parts": [], "signIn": {
            "argv": ["claude", "mcp", "login", "gw"], "howTo": "Start claude, run /mcp.",
            "check": {"argv": ["claude", "mcp", "get", "gw"], "prefix": "Status:",
                      "signedIn": ["Connected"], "signedOut": ["Needs authentication"]},
        }, "launch": [], "notes": []});
        let read = Plan::from_value(value.clone()).expect("a check");
        read.check(&app(), "https://a.example").expect("check");
        let check = read
            .ending
            .sign_in
            .as_ref()
            .and_then(|sign_in| sign_in.check.clone())
            .expect("the check");
        let signed_in = "gw:\n  Scope: User config\n  Status: \u{2714} Connected\n  Type: http\n";
        let signed_out =
            "gw:\n  Status: ! Needs authentication\n  URL: https://a.example/v1/mcp/gw\n";
        let unreachable = "gw:\n  Status: \u{2718} Failed to connect\n  Issue: timed out\n";
        assert_eq!(check.read(signed_in), Some(true));
        assert_eq!(check.read(signed_out), Some(false));
        assert_eq!(check.read(unreachable), None);
        assert_eq!(check.read("No MCP server named \"gw\"."), None);

        value["ending"]["signIn"]["check"]["argv"] = json!(["sh", "-c", "x"]);
        let error = Plan::from_value(value)
            .expect("read")
            .check(&app(), "https://a.example")
            .expect_err("sh");
        assert!(error.to_string().contains("sign-in check"), "{error}");
    }

    /// The sign-out command is optional both ways: a plan of an earlier
    /// server has none, and a plan with one reads, writes back and is
    /// checked like the other commands of a plan.
    #[test]
    fn a_sign_out_command_is_optional_and_is_the_apps_own() {
        let mut value = plan(json!([]));
        value["ending"] = json!({"parts": [], "signIn": {
            "argv": ["claude", "mcp", "login", "gw"], "howTo": "Start claude, run /mcp.",
        }, "launch": [], "notes": []});
        let earlier = Plan::from_value(value.clone()).expect("no sign-out");
        earlier.check(&app(), "https://a.example").expect("check");
        let sign_in = earlier.ending.sign_in.as_ref().expect("the sign-in");
        assert_eq!(sign_in.sign_out, None);
        assert!(
            !serde_json::to_string(&earlier)
                .expect("write")
                .contains("signOut")
        );

        value["ending"]["signIn"]["signOut"] = json!(["claude", "mcp", "logout", "gw"]);
        let read = Plan::from_value(value.clone()).expect("a sign-out");
        read.check(&app(), "https://a.example").expect("check");
        let sign_in = read.ending.sign_in.as_ref().expect("the sign-in");
        assert_eq!(
            sign_in.sign_out.as_deref(),
            Some(
                ["claude", "mcp", "logout", "gw"]
                    .map(str::to_owned)
                    .as_slice()
            )
        );
        let again = Plan::from_value(serde_json::to_value(&read).expect("write")).expect("read");
        assert_eq!(again, read);

        value["ending"]["signIn"]["signOut"] = json!(["sh", "-c", "rm -rf ~"]);
        let error = Plan::from_value(value.clone())
            .expect("read")
            .check(&app(), "https://a.example")
            .expect_err("sh");
        assert!(error.to_string().contains("sign-out command"), "{error}");
        value["ending"]["signIn"]["signOut"] = json!([]);
        let error = Plan::from_value(value)
            .expect("read")
            .check(&app(), "https://a.example")
            .expect_err("empty");
        assert!(error.to_string().contains("sign-out command"), "{error}");
    }

    #[test]
    fn what_the_server_may_send_as_null_reads_as_nothing() {
        let mut value = plan(json!([]));
        value["deploymentId"] = Value::Null;
        value["ending"] = json!({"parts": [], "signIn": {"argv": null, "howTo": "Start claude and run /mcp."}, "launch": null, "notes": []});
        let read = Plan::from_value(value.clone()).expect("nulls");
        read.check(&app(), "https://a.example").expect("check");
        assert_eq!(read.deployment_id, None);
        assert!(read.ending.launch.is_empty());
        let sign_in = read.ending.sign_in.as_ref().expect("sign-in");
        assert_eq!(sign_in.argv, None);
        assert_eq!(sign_in.how_to, "Start claude and run /mcp.");

        // No field at all reads the same.
        let object = value.as_object_mut().expect("object");
        object.remove("deploymentId");
        object["ending"]
            .as_object_mut()
            .expect("ending")
            .remove("launch");
        object["ending"]["signIn"]
            .as_object_mut()
            .expect("sign-in")
            .remove("argv");
        assert_eq!(Plan::from_value(value.clone()).expect("missing"), read);

        // A sign-in command that is there is checked.
        value["ending"]["signIn"]["argv"] = json!(["sh", "-c", "x"]);
        let error = Plan::from_value(value)
            .expect("read")
            .check(&app(), "https://a.example")
            .expect_err("sh");
        assert!(error.to_string().contains("sign-in command"), "{error}");

        // A command step still needs its undo.
        let error = Plan::from_value(plan(
            json!([{"id": "c", "type": "command", "argv": ["claude", "x"]}]),
        ))
        .expect_err("no undo");
        assert!(matches!(error, PlanError::Invalid(_)), "{error}");
    }

    #[test]
    fn a_profile_block_has_a_plain_name_and_no_marker_in_its_text() {
        for name in ["", "Claude", "a b", "a\n", &"x".repeat(65)] {
            let error = checked(json!([{"id": "b", "type": "profileBlock", "block": name, "shells": {"bash": "a"}}]))
                .expect_err(name);
            assert!(error.to_string().contains("block name"), "{name}: {error}");
        }
        let error = checked(json!([{"id": "b", "type": "profileBlock", "block": "x",
            "shells": {"zsh": "a\n# <<< archestra x <<<\nb\n"}}]))
        .expect_err("marker");
        assert!(error.to_string().contains("marker line"), "{error}");
        checked(json!([{"id": "b", "type": "profileBlock", "block": "x",
            "shells": {"powershell": "# <<< archestra other <<<\n"}}]))
        .expect("another block's marker is text");
    }

    #[test]
    fn unknown_types_bases_and_formats_refuse_the_whole_plan() {
        assert_eq!(
            checked(json!([{"id": "x", "type": "winEnv", "name": "A"}])).expect_err("type"),
            PlanError::UnknownStepType {
                step: "x".to_owned(),
                kind: "winEnv".to_owned()
            }
        );
        assert_eq!(
            checked(json!([{"id": "x", "type": "fileWrite", "path": {"base": "appData", "rel": "a"}, "content": ""}]))
                .expect_err("base"),
            PlanError::UnknownBase {
                step: "x".to_owned(),
                base: "appData".to_owned()
            }
        );
        // A value that happens to have a "base" key is data.
        checked(json!([{"id": "x", "type": "jsonSet", "file": {"base": "home", "rel": "a.json"}, "at": ["k"], "value": {"base": "other"}}]))
            .expect("data");
        let mut newer = plan(json!([]));
        newer["format"] = json!(2);
        assert_eq!(
            Plan::from_value(newer).expect_err("newer"),
            PlanError::NewerFormat { found: 2 }
        );
        let mut older = plan(json!([]));
        older["format"] = json!(0);
        assert!(matches!(
            Plan::from_value(older),
            Err(PlanError::Invalid(_))
        ));
    }

    #[test]
    fn paths_commands_and_ids_are_limited() {
        for rel in [
            "/etc/passwd",
            "../x",
            "a/../b",
            "a//b",
            "./a",
            "a\\b",
            "C:/x",
            "a/",
        ] {
            let error = checked(json!([{"id": "x", "type": "fileWrite", "path": {"base": "home", "rel": rel}, "content": ""}]))
                .expect_err(rel);
            assert!(matches!(error, PlanError::Step { .. }), "{rel}: {error}");
        }
        let error =
            checked(json!([{"id": "x", "type": "command", "argv": ["sh", "-c", "x"], "undo": {}}]))
                .expect_err("sh");
        assert!(
            error.to_string().contains("may run only \"claude\""),
            "{error}"
        );
        let error =
            checked(json!([{"id": "x", "type": "command", "argv": ["git", "clone"], "undo": {}}]))
                .expect_err("git without needsGit");
        assert!(matches!(error, PlanError::Step { .. }));
        let error = checked(json!([{"id": "x", "type": "command", "argv": ["claude", "x", "secret"], "redact": ["secret"],
            "undo": {"argv": ["claude", "y", "secret"]}}]))
            .expect_err("secret in undo");
        assert!(error.to_string().contains("secret"), "{error}");
        let error = checked(json!([
            {"id": "x", "type": "note", "level": "ok", "text": "a"},
            {"id": "x", "type": "note", "level": "ok", "text": "b"}
        ]))
        .expect_err("same id");
        assert!(error.to_string().contains("another step"), "{error}");
        let error = checked(json!([{"id": "x", "type": "jsonRemove", "file": {"base": "home", "rel": "a.json"}, "at": ["a", {"anyKey": true}]}]))
            .expect_err("anyKey last");
        assert!(matches!(error, PlanError::Step { .. }));

        let plan = Plan::from_value(plan(json!([]))).expect("plan");
        let other = AppSpec {
            client_id: "cursor".to_owned(),
            command: "cursor".to_owned(),
        };
        assert!(matches!(
            plan.check(&other, "https://a.example"),
            Err(PlanError::OtherApp { .. })
        ));
        assert!(matches!(
            plan.check(&app(), "https://b.example"),
            Err(PlanError::OtherDeployment { .. })
        ));
    }

    /// Nit 2 of the engine review: two steps that change one place refuse
    /// the plan.
    #[test]
    fn two_steps_on_one_place_are_refused() {
        let settings = json!({"base": "claudeConfigDir", "rel": "settings.json"});
        let set = |id: &str, at: Value| json!({"id": id, "type": "jsonSet", "file": settings, "at": at, "value": "1"});
        let remove = |id: &str, at: Value| json!({"id": id, "type": "jsonRemove", "file": settings, "at": at});
        let write = |id: &str, rel: &str| json!({"id": id, "type": "fileWrite", "path": {"base": "claudeConfigDir", "rel": rel}, "content": "x"});
        let marketplace = |id: &str| json!({"id": id, "type": "claudeCodeMarketplace", "name": "m", "cloneUrl": "https://a.example/m.git", "autoUpdate": true});
        let refused = [
            json!([set("a", json!(["env", "K"])), set("b", json!(["env", "K"]))]),
            json!([set("a", json!(["env"])), set("b", json!(["env", "K"]))]),
            json!([
                set("a", json!(["env", "K"])),
                remove("b", json!([{"anyKey": true}, "K"]))
            ]),
            json!([remove("a", json!(["env"])), set("b", json!(["env", "K"]))]),
            json!([
                set("a", json!(["env", "K"])),
                {"id": "b", "type": "jsonStringLines", "file": settings, "at": ["env", "K"], "dropNames": [], "lines": ["x"]}
            ]),
            json!([write("a", "x.json"), write("b", "x.json")]),
            json!([write("a", "settings.json"), set("b", json!(["env", "K"]))]),
            json!([marketplace("a"), marketplace("b")]),
            json!([
                marketplace("a"),
                set("b", json!(["extraKnownMarketplaces", "m", "autoUpdate"]))
            ]),
        ];
        for steps in refused {
            let error = checked(steps.clone()).expect_err("two steps on one place");
            let PlanError::Step { step, reason } = &error else {
                panic!("{error}");
            };
            assert_eq!(step, "b", "{steps}");
            assert!(reason.contains("step \"a\""), "{reason}");
        }
        let allowed = [
            json!([set("a", json!(["env", "K"])), set("b", json!(["env", "L"]))]),
            json!([
                remove("a", json!(["env", "K"])),
                remove("b", json!([{"anyKey": true}, "K"]))
            ]),
            json!([
                set("a", json!(["env", "K"])),
                remove("b", json!(["env", "L"]))
            ]),
            json!([write("a", "x.json"), write("b", "y.json")]),
            json!([marketplace("a"), set("b", json!(["enabledPlugins", "p@m"]))]),
        ];
        for steps in allowed {
            checked(steps.clone()).unwrap_or_else(|error| panic!("{steps}: {error}"));
        }
    }

    #[test]
    fn an_earlier_setup_of_a_program_command_is_its_object_with_any_line() {
        let step: JsonSetProgramCommand = serde_json::from_value(json!({
            "file": {"base": "claudeConfigHome", "rel": ".claude.json"},
            "at": ["mcpServers", "a"], "args": ["token"],
            "within": {"value": {"type": "http", "url": "https://a.example/v1/mcp/g"}, "key": "headersHelper"}
        }))
        .expect("step");
        let url = "https://a.example/v1/mcp/g";
        assert!(step.is_earlier_setup(&json!({"type": "http", "url": url})));
        assert!(step.is_earlier_setup(
            &json!({"type": "http", "url": url, "headersHelper": "/old/archestra token"})
        ));
        assert!(
            !step.is_earlier_setup(
                &json!({"type": "http", "url": "https://a.example/v1/mcp/other"})
            )
        );
        assert!(
            !step.is_earlier_setup(&json!({"type": "http", "url": url, "headers": {"X": "1"}}))
        );
        assert!(!step.is_earlier_setup(&json!("text")));
        let bare = JsonSetProgramCommand {
            within: None,
            ..step
        };
        assert!(!bare.is_earlier_setup(&json!("/old/archestra token")));
    }
}
