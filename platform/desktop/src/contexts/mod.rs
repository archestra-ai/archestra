//! Contexts: the Archestras this computer knows. A context is a name, the
//! address, and this computer's link to that Archestra (its MCP bridge
//! config). One context is the current one: the commands use it, so a
//! person never types an address. `archestra context use` switches.
//!
//! - [`store`]: `~/.archestra/contexts.json`, and the contexts of a
//!   computer from before contexts.
//! - [`names`]: what a person sees and types.
//! - [`context_file`]: the file beside a downloaded program that names its
//!   Archestra.
//! - [`commands`]: `archestra context`, and what the other commands do with
//!   contexts.
//!
//! The functions here take the home folder and return data: they print
//! nothing, so that the commands, and later the tray icon and the links,
//! share them.

pub mod commands;
pub mod context_file;
pub mod line;
pub mod names;
pub mod store;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub use store::{Context, Contexts, LEGACY_BRIDGE_CONFIG, Loaded, Offer, load, same_address, save};

use crate::bridge::autostart::{self, Status};
use crate::bridge::remove::{self, DeviceRemoval};
use crate::connect::apps::{APPS, App};
use crate::connect::commands::Exit;
use crate::connect::manifest::{self, Manifest};
use crate::connect::receipt::{self, Receipt};
use crate::connect::remembered;
use crate::connect::remote::{Remote, origin_of};
use crate::layout;
use context_file::ContextFile;

/// What a command says when it needs a context and there is none.
pub const NO_CONTEXT: &str = "archestra does not know your Archestra yet.\n\
Open the Connect page of your Archestra and download the Archestra CLI there. The download brings a file that names your Archestra.";

/// The rule of a name, for a person whose name it refuses.
pub const BAD_NAME: &str =
    "A name has 1 to 63 characters, no space at its start or its end, and does not begin with `-`.";

/// What a command says when a newer program wrote `contexts.json`.
pub const NEWER_FILE: &str =
    "`~/.archestra/contexts.json` was written by a newer archestra. Run `archestra update`.";

#[derive(Debug, thiserror::Error)]
pub enum ContextError {
    #[error("{NEWER_FILE}")]
    Newer,
    #[error("`~/.archestra/contexts.json` cannot be read: {0}.")]
    Broken(String),
    #[error("{NO_CONTEXT}")]
    NoContext,
    /// A deployment of a newer release line than this program's
    /// ([`line`]): the whole text.
    #[error("{0}")]
    NewerLine(String),
    /// What a person typed names no context: not a name, and not the
    /// address of one. The text names no address.
    #[error(
        "The deployment `{name}` is not on this computer yet. Download its profile on its Connect page (\"Download profile\"), then run `archestra context add <the file>`.\n{}",
        known(names)
    )]
    Unknown { name: String, names: Vec<String> },
    #[error("`{0}` cannot be the name of a context. {BAD_NAME}")]
    BadName(String),
    #[error("The name `{0}` is in use. Choose another one.")]
    NameTaken(String),
    /// An address that archestra cannot use, or whose Archestra did not
    /// answer as one.
    #[error("{0}")]
    Address(String),
    /// A context file that archestra cannot use.
    #[error("archestra did not use {}: {}", path.display(), ended(reason))]
    File { path: PathBuf, reason: String },
    #[error("{}", apps_connected(name, apps))]
    AppsConnected {
        name: String,
        apps: Vec<&'static App>,
    },
    /// There are contexts, and none is the current one: the current one
    /// was removed, and nothing is switched to by itself.
    #[error(
        "No context is the one that commands use. Run `archestra context use` with the name of one.\n{}",
        known(.0)
    )]
    NoneCurrent(Vec<String>),
    #[error("archestra could not write `~/.archestra/contexts.json`: {0}")]
    Write(#[source] io::Error),
}

impl ContextError {
    /// The exit code of a command that ends with this error.
    pub fn exit(&self) -> Exit {
        match self {
            Self::NoContext
            | Self::NoneCurrent(_)
            | Self::Unknown { .. }
            | Self::BadName(_)
            | Self::NameTaken(_) => Exit::Usage,
            _ => Exit::Failed,
        }
    }
}

/// A reason as the end of a sentence: one full stop.
fn ended(reason: &str) -> String {
    format!("{}.", reason.trim_end_matches('.'))
}

fn known(names: &[String]) -> String {
    if names.is_empty() {
        "archestra knows no context yet.".to_owned()
    } else {
        format!("The contexts are: {}.", names.join(", "))
    }
}

fn apps_connected(name: &str, apps: &[&'static App]) -> String {
    let labels: Vec<&str> = apps.iter().map(|app| app.label).collect();
    let commands: Vec<String> = apps
        .iter()
        .map(|app| format!("`archestra disconnect {}`", app.id))
        .collect();
    let verb = if apps.len() == 1 { "is" } else { "are" };
    format!(
        "{} {verb} connected to `{name}`. Run {} first.",
        sentence(&labels),
        sentence(&commands.iter().map(String::as_str).collect::<Vec<_>>())
    )
}

/// "A", "A and B", "A, B and C".
pub(crate) fn sentence(words: &[&str]) -> String {
    match words {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

impl Loaded {
    /// The contexts, or why a command that needs them cannot go on.
    pub fn ready(self) -> Result<Contexts, ContextError> {
        match self {
            Self::Ready(contexts) => Ok(contexts),
            Self::Newer => Err(ContextError::Newer),
            Self::Broken(reason) => Err(ContextError::Broken(reason)),
        }
    }
}

/// What a command needs of the MCP bridge and of `archestra` in the
/// background ([`crate::background`]), which runs it. [`OsBridge`] is the
/// real one; a test gives a recorder, so that no test touches launchd,
/// systemd or the registry.
///
/// `archestra` in the background runs the MCP bridge of the connected
/// context, while that bridge is on. So a switch of context or a disconnect
/// stops nothing here: the file of the contexts says which MCP bridge runs.
pub trait BridgeControl {
    /// `running`: `archestra` runs in the background, with the MCP bridge
    /// of the connected context.
    fn status(&self, home: &Path) -> Result<Status, String>;
    /// Turns the MCP bridge of `config` on, and starts `archestra` in the
    /// background when it does not run.
    fn start(&self, home: &Path, config: &Path) -> Result<(), String>;
}

/// `archestra` in the background on this computer, through [`autostart`].
pub struct OsBridge;

impl BridgeControl for OsBridge {
    fn status(&self, home: &Path) -> Result<Status, String> {
        let os = autostart::status_at(home).map_err(|error| error.to_string())?;
        let on = bridge_config_to_run(home).is_some_and(|config| crate::bridge::is_on(&config));
        Ok(Status {
            running: os.running && on,
        })
    }

    fn start(&self, home: &Path, config: &Path) -> Result<(), String> {
        crate::bridge::turn_on(config).map_err(|error| error.to_string())?;
        let os = autostart::status_at(home).map_err(|error| error.to_string())?;
        if os.running {
            return Ok(());
        }
        // With the config file of before contexts, it follows the contexts.
        autostart::start_at(home, &layout::bridge_config_path(home))
            .map_err(|error| error.to_string())
    }
}

// ---- The list ---------------------------------------------------------

/// One context, as `archestra context list` shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Listed {
    pub name: String,
    pub base_url: String,
    pub app_name: Option<String>,
    pub current: bool,
    /// It is the connected one: the current one, and not disconnected.
    pub connected: bool,
    /// The apps connected to it.
    pub apps: Vec<&'static App>,
    /// The apps that it remembers: they were connected to it when it was
    /// disconnected, or were disconnected alone, and connect again with no
    /// approval.
    pub remembered: Vec<&'static App>,
    /// This computer's MCP bridge is linked to it.
    pub bridge: bool,
    /// It keeps the setup of a client that is disconnected, as its
    /// manifest last said.
    pub keeps_setups: bool,
    /// What it offers this computer, as its manifest last said. `None`:
    /// not known yet.
    pub offer: Option<Offer>,
}

/// The contexts with what uses each. It writes nothing.
pub fn list(home: &Path) -> Result<Vec<Listed>, ContextError> {
    let contexts = load(home).ready()?;
    let connected = connected_apps(home);
    Ok(contexts
        .contexts
        .iter()
        .map(|context| Listed {
            name: context.name.clone(),
            base_url: context.base_url.clone(),
            app_name: context.app_name.clone(),
            current: contexts.current.as_deref() == Some(context.id.as_str()),
            connected: contexts
                .connected()
                .is_some_and(|connected| connected.id == context.id),
            remembered: remembered::of_context(home, context)
                .into_iter()
                .map(|(app, _)| app)
                .collect(),
            apps: connected
                .iter()
                .filter(|(_, receipt)| {
                    context_of(&contexts, receipt).is_some_and(|of| of.id == context.id)
                })
                .map(|(app, _)| *app)
                .collect(),
            bridge: context.is_linked(home),
            keeps_setups: context.setup_refresh,
            offer: context.offer().cloned(),
        })
        .collect())
}

/// The apps with a receipt that can be read, and their receipts.
pub(crate) fn connected_apps(home: &Path) -> Vec<(&'static App, Receipt)> {
    APPS.iter()
        .filter_map(|app| Some((app, receipt::load(home, app.id).ok()??)))
        .collect()
}

/// The context of a receipt: the one with its address, else the one of its
/// deployment (another address of the same Archestra).
pub(crate) fn context_of<'c>(contexts: &'c Contexts, receipt: &Receipt) -> Option<&'c Context> {
    contexts.by_address(&receipt.base_url).or_else(|| {
        receipt
            .deployment_id
            .as_deref()
            .and_then(|id| contexts.by_deployment(id))
    })
}

/// How a person sees the Archestra of an address: the name of its context,
/// else its host.
pub struct Shown {
    contexts: Option<Contexts>,
}

impl Shown {
    /// The names of the contexts, as they are. It writes nothing.
    pub fn load(home: &Path) -> Self {
        Self {
            contexts: match load(home) {
                Loaded::Ready(contexts) => Some(contexts),
                _ => None,
            },
        }
    }

    pub fn of(&self, base_url: &str) -> String {
        self.contexts
            .as_ref()
            .and_then(|contexts| contexts.by_address(base_url))
            .map_or_else(|| host_of(base_url), |context| context.name.clone())
    }
}

/// The host of an address, for a person: `archestra.example.com`, or
/// `localhost:3000`.
pub fn host_of(base_url: &str) -> String {
    match reqwest::Url::parse(base_url) {
        Ok(url) => match (url.host_str(), url.port()) {
            (Some(host), Some(port)) => format!("{host}:{port}"),
            (Some(host), None) => host.to_owned(),
            _ => base_url.to_owned(),
        },
        Err(_) => base_url.to_owned(),
    }
}

// ---- The Archestra of a run ------------------------------------------------

/// How a run names its Archestra: by the name of a context on this
/// computer (`--context <name>`), or by the host of its deployment
/// (`--host <host>`). Neither: the current context.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Named<'a> {
    pub context: Option<&'a str>,
    pub host: Option<&'a str>,
}

impl<'a> Named<'a> {
    pub fn new(context: Option<&'a str>, host: Option<&'a str>) -> Self {
        Self { context, host }
    }
}

/// The context of a run: the one that `named` names, else the current one.
pub fn context_of_run(home: &Path, named: Named<'_>) -> Result<Context, ContextError> {
    let contexts = load(home).ready()?;
    match named {
        Named {
            context: Some(name),
            ..
        } => by_name(&contexts, name).cloned(),
        Named {
            host: Some(host), ..
        } => contexts
            .by_host(host)
            .cloned()
            .ok_or_else(|| unknown(&contexts, host)),
        Named { .. } => current_of(&contexts).cloned(),
    }
}

/// The current context. With none: there is no context yet, or the current
/// one was removed and the person names the next one.
pub fn current_of(contexts: &Contexts) -> Result<&Context, ContextError> {
    contexts.current().ok_or_else(|| {
        if contexts.contexts.is_empty() {
            ContextError::NoContext
        } else {
            ContextError::NoneCurrent(
                contexts
                    .contexts
                    .iter()
                    .map(|context| context.name.clone())
                    .collect(),
            )
        }
    })
}

/// The address of a run of `connect`: `url` (`--url`) for this run, else
/// that of [`context_of_run`].
pub fn base_url_of_run(
    home: &Path,
    url: Option<&str>,
    named: Named<'_>,
) -> Result<String, ContextError> {
    match url {
        Some(url) => Ok(origin_of(url)),
        None => context_of_run(home, named).map(|context| context.base_url),
    }
}

// ---- The switch ---------------------------------------------------------

/// What a switch did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Switched {
    pub name: String,
    pub base_url: String,
    /// It was the current one already: nothing changed.
    pub already: bool,
    /// The MCP bridge of the context before was stopped, and this context
    /// has no link: no MCP bridge runs now.
    pub bridge_stopped: bool,
    /// What did not work while the MCP bridge moved. The switch stands.
    pub warnings: Vec<String>,
    /// The apps that stay connected to another Archestra: the label, and
    /// the name of that context (or its host).
    pub elsewhere: Vec<(String, String)>,
}

/// Makes `id` the connected context of `contexts`, writes the file, and
/// moves the MCP bridge:
///
/// 1. The context being left keeps whether its MCP bridge ran.
/// 2. `id` is the current one, and it is connected. `archestra` in the
///    background stops the MCP bridge of the context before within a few
///    seconds: it runs the one of the connected context only.
/// 3. When `id` is linked, its MCP bridge starts ([`BridgeStart`]): the MCP
///    bridge runs with the connected deployment.
///
/// A current context that is disconnected gave its MCP bridge up already.
/// A step of the MCP bridge that fails is a warning: the switch stands.
/// The clients are not its matter: [`crate::connect::commands`] moves them.
pub(crate) fn switch(
    home: &Path,
    contexts: &mut Contexts,
    id: &str,
    bridge: &dyn BridgeControl,
    start_bridge: BridgeStart,
) -> Result<Switched, ContextError> {
    let target = contexts
        .by_id(id)
        .cloned()
        .ok_or_else(|| unknown(contexts, id))?;
    let mut switched = Switched {
        name: target.name.clone(),
        base_url: target.base_url.clone(),
        already: contexts
            .connected()
            .is_some_and(|connected| connected.id == id),
        bridge_stopped: false,
        warnings: Vec::new(),
        elsewhere: elsewhere(home, contexts, &target),
    };
    if switched.already {
        return Ok(switched);
    }
    let gave_up = park_bridge(home, contexts, bridge, &mut switched.warnings);
    contexts.current = Some(id.to_owned());
    contexts.disconnected = false;
    save(home, contexts).map_err(ContextError::Write)?;
    let linked = resume_bridge(home, &target, bridge, start_bridge, &mut switched.warnings);
    switched.bridge_stopped = gave_up && !linked;
    Ok(switched)
}

/// The connected context gives its MCP bridge up: it keeps whether the
/// bridge ran. `true`: it ran. A context that is disconnected gave it up
/// before: nothing runs. The caller writes the contexts, and `archestra` in
/// the background then stops the MCP bridge: it runs the one of the
/// connected context only.
fn park_bridge(
    home: &Path,
    contexts: &mut Contexts,
    bridge: &dyn BridgeControl,
    warnings: &mut Vec<String>,
) -> bool {
    if contexts.disconnected {
        return false;
    }
    let running = match bridge.status(home) {
        Ok(status) => status.running,
        Err(error) => {
            warnings.push(format!(
                "The MCP bridge could not be asked how it runs: {error}"
            ));
            false
        }
    };
    if let Some(leaving) = contexts.current.clone()
        && let Some(leaving) = contexts.by_id_mut(&leaving)
        && leaving.bridge_config.is_some()
    {
        leaving.bridge_was_running = running;
    }
    running
}

/// Whether the MCP bridge of a context starts when that context is the
/// connected one again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BridgeStart {
    /// A connect: the MCP bridge runs with the connected deployment.
    Connect,
    /// A run that failed goes back: it starts only if it ran before.
    AsLeft,
    /// `bridge start` made the switch: that run starts it.
    Caller,
}

/// The MCP bridge of a context that is connected again: started
/// (`start`). `false`: the context is not linked.
fn resume_bridge(
    home: &Path,
    target: &Context,
    bridge: &dyn BridgeControl,
    start: BridgeStart,
    warnings: &mut Vec<String>,
) -> bool {
    let failed = |what: &str, error: String| format!("The MCP bridge {what}: {error}");
    let Some(config) = target
        .bridge_config_path(home)
        .filter(|path| path.is_file())
    else {
        return false;
    };
    let start = match start {
        BridgeStart::Connect => true,
        BridgeStart::AsLeft => target.bridge_was_running,
        BridgeStart::Caller => false,
    };
    if start && let Err(error) = bridge.start(home, &config) {
        warnings.push(failed("did not start", error));
    }
    true
}

/// The connected context is disconnected: it stays the current one, its
/// MCP bridge stops, and it remembers that the bridge ran. The warnings of
/// the MCP bridge. The clients are not its matter.
pub(crate) fn mark_disconnected(
    home: &Path,
    contexts: &mut Contexts,
    bridge: &dyn BridgeControl,
) -> Result<Vec<String>, ContextError> {
    let mut warnings = Vec::new();
    if contexts.connected().is_none() {
        return Ok(warnings);
    }
    park_bridge(home, contexts, bridge, &mut warnings);
    contexts.disconnected = true;
    save(home, contexts).map_err(ContextError::Write)?;
    Ok(warnings)
}

/// Which context was the current one, and whether it was connected: what a
/// run that fails goes back to ([`restore`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Before {
    current: Option<String>,
    disconnected: bool,
}

impl Before {
    pub(crate) fn of(contexts: &Contexts) -> Self {
        Self {
            current: contexts.current.clone(),
            disconnected: contexts.disconnected,
        }
    }
}

/// Puts the current context, whether it is connected and the MCP bridge
/// back to what they were before a run. The warnings of the MCP bridge.
pub(crate) fn restore(
    home: &Path,
    before: &Before,
    bridge: &dyn BridgeControl,
) -> Result<Vec<String>, ContextError> {
    let mut contexts = load(home).ready()?;
    if Before::of(&contexts) == *before {
        return Ok(Vec::new());
    }
    let known = before
        .current
        .as_deref()
        .filter(|id| contexts.by_id(id).is_some());
    match known {
        Some(id) if !before.disconnected => {
            switch(home, &mut contexts, id, bridge, BridgeStart::AsLeft)
                .map(|switched| switched.warnings)
        }
        _ => {
            let mut warnings = Vec::new();
            park_bridge(home, &mut contexts, bridge, &mut warnings);
            contexts.current = known.map(str::to_owned);
            contexts.disconnected = before.disconnected && known.is_some();
            save(home, &contexts).map_err(ContextError::Write)?;
            Ok(warnings)
        }
    }
}

/// The apps connected to an Archestra that is not `target`.
fn elsewhere(home: &Path, contexts: &Contexts, target: &Context) -> Vec<(String, String)> {
    connected_apps(home)
        .into_iter()
        .filter_map(|(app, receipt)| {
            let of = context_of(contexts, &receipt);
            if of.is_some_and(|of| of.id == target.id) {
                return None;
            }
            let shown = of.map_or_else(|| host_of(&receipt.base_url), |of| of.name.clone());
            Some((app.label.to_owned(), shown))
        })
        .collect()
}

/// The context that a person named: by its name, else by its address
/// ([`Contexts::find`]).
pub(crate) fn by_name<'c>(contexts: &'c Contexts, name: &str) -> Result<&'c Context, ContextError> {
    contexts.find(name).ok_or_else(|| unknown(contexts, name))
}

fn unknown(contexts: &Contexts, name: &str) -> ContextError {
    ContextError::Unknown {
        name: name.to_owned(),
        names: contexts.names(),
    }
}

// ---- Adding -------------------------------------------------------------

/// What an add did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Added {
    pub name: String,
    pub base_url: String,
    /// The address was a context already: nothing changed.
    pub already: bool,
    /// It is the current one: there was none.
    pub current: bool,
    /// The deployment did not answer: a profile added it with what the
    /// file says, and it is checked when it is connected.
    pub unanswered: Option<String>,
}

/// `archestra context add <url>`: a context for an Archestra that answers
/// at `address`. `name`: the person's name for it.
pub async fn add_from_address(
    home: &Path,
    address: &str,
    name: Option<&str>,
) -> Result<Added, ContextError> {
    add(home, &origin_of(address), name, None).await
}

/// `archestra context add <file>`: a context for the Archestra that a
/// context file names. The file goes once its address is a context.
pub async fn add_from_file(
    home: &Path,
    path: &Path,
    name: Option<&str>,
) -> Result<Added, ContextError> {
    let file = context_file::read(path).map_err(|reason| ContextError::File {
        path: path.to_owned(),
        reason,
    })?;
    let added =
        add(home, &file.base_url, name, Some(&file))
            .await
            .map_err(|error| match error {
                ContextError::Address(reason) => ContextError::File {
                    path: path.to_owned(),
                    reason,
                },
                error => error,
            })?;
    context_file::delete(path);
    Ok(added)
}

async fn add(
    home: &Path,
    base_url: &str,
    name: Option<&str>,
    file: Option<&ContextFile>,
) -> Result<Added, ContextError> {
    let mut contexts = load(home).ready()?;
    let remote = Remote::new(base_url).map_err(|error| ContextError::Address(error.to_string()))?;
    let already = |contexts: &Contexts, context: &Context| Added {
        name: context.name.clone(),
        base_url: context.base_url.clone(),
        already: true,
        current: contexts.current.as_deref() == Some(context.id.as_str()),
        unanswered: None,
    };
    if let Some(context) = contexts.by_address(remote.base_url()) {
        return Ok(already(&contexts, context));
    }
    if let Some(name) = name {
        check_name(&contexts, name, None)?;
    }
    // A profile names its deployment, so it is added while that does not
    // answer: a deployment that is down or out of reach now is still the
    // one the person chose. An address alone needs the answer, and so does
    // an Archestra that answered and cannot be used.
    let (manifest, unanswered) = match manifest::fetch(&remote).await {
        Ok(manifest) => {
            named_in(&remote, file, &manifest)?;
            (Some(manifest), None)
        }
        Err(error @ manifest::ManifestError::Remote(_)) if file.is_some() => {
            (None, Some(error.to_string()))
        }
        Err(error) => return Err(ContextError::Address(error.to_string())),
    };
    // Another address of an Archestra that is a context: that one.
    let deployment = manifest
        .as_ref()
        .and_then(|manifest| manifest.deployment_id.as_deref())
        .or_else(|| file.and_then(|file| file.deployment_id.as_deref()));
    if let Some(context) = deployment.and_then(|id| contexts.by_deployment(id)) {
        return Ok(already(&contexts, context));
    }
    let id = contexts.add(remote.base_url(), name);
    match &manifest {
        Some(manifest) => fill_from(&mut contexts, &id, manifest),
        None => {
            let file = file.expect("only a profile is added unanswered");
            if let Some(context) = contexts.by_id_mut(&id) {
                context.deployment_id.clone_from(&file.deployment_id);
                context.app_name.clone_from(&file.app_name);
                context.unanswered = true;
            }
        }
    }
    // With no current context the new one is it, as a switch makes it: a
    // deployment of a newer release line than this program's is added, and
    // is not the current one. One that did not answer is not either: its
    // line is not known, and a switch to it checks the line and the
    // deployment first.
    if let Some(manifest) = &manifest
        && contexts.current().is_none()
        && line::check(&contexts, manifest.platform_version.as_deref()).is_ok()
    {
        contexts.current = Some(id.clone());
    }
    save(home, &contexts).map_err(ContextError::Write)?;
    let context = contexts.by_id(&id).expect("the context just added");
    Ok(Added {
        name: context.name.clone(),
        base_url: context.base_url.clone(),
        already: false,
        current: contexts.current.as_deref() == Some(id.as_str()),
        unanswered,
    })
}

/// The manifest of the Archestra at `remote`: it answers there, and is the
/// deployment that a context file names.
pub(crate) async fn verified_manifest(
    remote: &Remote,
    file: Option<&ContextFile>,
) -> Result<Manifest, ContextError> {
    let manifest = manifest::fetch(remote)
        .await
        .map_err(|error| ContextError::Address(error.to_string()))?;
    named_in(remote, file, &manifest)?;
    Ok(manifest)
}

/// The deployment that answers at `remote` is the one that the context
/// file names, when it names one.
fn named_in(
    remote: &Remote,
    file: Option<&ContextFile>,
    manifest: &Manifest,
) -> Result<(), ContextError> {
    let named = file.and_then(|file| file.deployment_id.as_deref());
    if let (Some(named), Some(answered)) = (named, manifest.deployment_id.as_deref())
        && named != answered
    {
        return Err(ContextError::Address(format!(
            "the Archestra at {} is not the one that the file names",
            host_of(remote.base_url())
        )));
    }
    Ok(())
}

/// Takes the deployment id, the product name and the release version from
/// the manifest, and what it says of the line of this program.
pub(crate) fn fill_from(contexts: &mut Contexts, id: &str, manifest: &Manifest) {
    if let Some(context) = contexts.by_id_mut(id) {
        context.unanswered = false;
        if manifest.deployment_id.is_some() {
            context.deployment_id.clone_from(&manifest.deployment_id);
        }
        context.app_name = Some(manifest.app_name.clone());
        context.setup_refresh = manifest.setup_refresh;
        context
            .platform_version
            .clone_from(&manifest.platform_version);
        context.hear_offer(Offer::of(manifest));
    }
    line::note(contexts, manifest);
}

/// The context of the deployment at `base_url`, with the contexts, for
/// what a check keeps of it. `None` on a computer from before contexts
/// too: its contexts are worked out from the files of before, with another
/// id at each read. They have no folder to keep a file in, and a check does
/// not write them: the commands that add or connect a context do.
fn stored_context(home: &Path, base_url: &str) -> Option<(Contexts, Context)> {
    let contexts = load(home).ready().ok().filter(Contexts::is_stored)?;
    let context = contexts.by_address(base_url).cloned()?;
    Some((contexts, context))
}

/// Records what the deployment at `base_url` says now, for the menu of the
/// tray icon: its product name, and what it offers this computer. `true`:
/// one of them was another, and was written. The contexts are written for
/// another name only: what it offers has a file of its own. An address that
/// is no stored context records nothing ([`stored_context`]).
pub fn note_answer(home: &Path, base_url: &str, app_name: &str, offer: &Offer) -> io::Result<bool> {
    let Some((mut contexts, context)) = stored_context(home, base_url) else {
        return Ok(false);
    };
    let kept = context.keep_offer(home, offer)?;
    if context.app_name.as_deref() == Some(app_name) {
        return Ok(kept);
    }
    if let Some(context) = contexts.by_id_mut(&context.id) {
        context.app_name = Some(app_name.to_owned());
    }
    save(home, &contexts)?;
    Ok(true)
}

/// Records that the deployment at `base_url` answered with no manifest at
/// `now`, in seconds since 1970. `true`: what it offered before still
/// stands ([`Context::note_no_manifest`]). An address that is no stored
/// context has nothing that stands.
pub fn note_no_manifest(home: &Path, base_url: &str, now: u64) -> io::Result<bool> {
    stored_context(home, base_url).map_or(Ok(false), |(_, context)| {
        context.note_no_manifest(home, now)
    })
}

/// Records that the deployment at `base_url` did not answer, or not in a
/// format that this program reads ([`Context::note_no_answer`]).
pub fn note_no_answer(home: &Path, base_url: &str) -> io::Result<()> {
    stored_context(home, base_url).map_or(Ok(()), |(_, context)| context.note_no_answer(home))
}

/// `name` can be the name of a context. `own`: the id of the context that
/// gets it, whose name of now does not stand in the way (a rename that
/// changes only the case).
fn check_name(contexts: &Contexts, name: &str, own: Option<&str>) -> Result<(), ContextError> {
    if !names::is_valid(name) {
        return Err(ContextError::BadName(name.to_owned()));
    }
    if contexts
        .by_name(name)
        .is_some_and(|other| Some(other.id.as_str()) != own)
    {
        return Err(ContextError::NameTaken(name.to_owned()));
    }
    Ok(())
}

// ---- Rename and remove ----------------------------------------------------

/// `archestra context rename <name> <new name>`: only the name changes.
pub fn rename(home: &Path, name: &str, new_name: &str) -> Result<(), ContextError> {
    let mut contexts = load(home).ready()?;
    let context = by_name(&contexts, name)?;
    if context.name == new_name {
        return Ok(());
    }
    let id = context.id.clone();
    check_name(&contexts, new_name, Some(&id))?;
    if let Some(context) = contexts.by_id_mut(&id) {
        new_name.clone_into(&mut context.name);
    }
    save(home, &contexts).map_err(ContextError::Write)
}

/// What a removal did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Removed {
    pub name: String,
    pub base_url: String,
    /// The context was linked: what Archestra did with this device.
    pub device: Option<DeviceRemoval>,
    /// What did not work with the MCP bridge. The removal stands.
    pub warnings: Vec<String>,
}

/// What a removal of a context finds: the apps that are connected to it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Leaving {
    /// The name of the context.
    pub name: String,
    pub apps: Vec<&'static App>,
}

/// The context that `archestra context remove <name>` would remove, with
/// the apps connected to it: the command disconnects them first.
pub fn leaving(home: &Path, name: &str) -> Result<Leaving, ContextError> {
    let contexts = load(home).ready()?;
    let (context, apps) = to_remove(home, &contexts, name)?;
    Ok(Leaving {
        name: context.name,
        apps,
    })
}

/// The context `name`, and the apps connected to it.
fn to_remove(
    home: &Path,
    contexts: &Contexts,
    name: &str,
) -> Result<(Context, Vec<&'static App>), ContextError> {
    let context = by_name(contexts, name)?.clone();
    let apps = connected_apps(home)
        .into_iter()
        .filter(|(_, receipt)| context_of(contexts, receipt).is_some_and(|of| of.id == context.id))
        .map(|(app, _)| app)
        .collect();
    Ok((context, apps))
}

/// Removes the context `name`, as `archestra context remove <name>` does
/// once the apps connected to it are disconnected. It refuses one that an
/// app is still connected to. A linked context's MCP bridge is turned off,
/// Archestra removes this device, and its config file and folder go.
///
/// Nothing else changes: the other contexts are what they were. When the
/// current one goes, no context is the current one, and none is switched
/// to: the person connects the next one.
pub async fn remove(home: &Path, name: &str) -> Result<Removed, ContextError> {
    let mut contexts = load(home).ready()?;
    let (context, apps) = to_remove(home, &contexts, name)?;
    if !apps.is_empty() {
        return Err(ContextError::AppsConnected {
            name: context.name,
            apps,
        });
    }
    let mut removed = Removed {
        name: context.name.clone(),
        base_url: context.base_url.clone(),
        device: None,
        warnings: Vec::new(),
    };
    if let Some(config) = context.bridge_config_path(home) {
        // Off first: `archestra` in the background stops this MCP bridge,
        // and does not sign in again when Archestra removed the device.
        if config.is_file()
            && let Err(error) = crate::bridge::turn_off(&config)
        {
            removed
                .warnings
                .push(format!("The MCP bridge could not be turned off: {error}"));
        }
        removed.device = Some(remove::unlink(&config).await);
        remove_bridge_config(&config);
    }
    let _ = fs::remove_dir_all(context.folder(home));
    contexts.remove(&context.id);
    save(home, &contexts).map_err(ContextError::Write)?;
    Ok(removed)
}

/// Deletes an MCP bridge config file with the files beside it: its state,
/// and that it is off. The folder `mcp-bridge` stays: the log files are
/// there.
fn remove_bridge_config(config: &Path) {
    let _ = fs::remove_file(config);
    let _ = fs::remove_file(crate::bridge::state_file::path_beside(config));
    let _ = fs::remove_file(crate::bridge::stopped_path(config));
}

// ---- What the other commands keep ------------------------------------------

/// What a connect that succeeded noted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Noted {
    /// The name of the run's context.
    pub name: String,
    /// It is the current one.
    pub current: bool,
}

/// A connect to `base_url` succeeded: the address is a context (added when
/// it is not one), with what the manifest says of it, and the current one
/// when there is none. A manifest whose deployment is another context's,
/// at another address, adds no context. `None`: a newer program wrote
/// the file, and nothing is saved.
pub fn note_connect(
    home: &Path,
    base_url: &str,
    manifest: &Manifest,
) -> Result<Option<Noted>, ContextError> {
    let Loaded::Ready(mut contexts) = load(home) else {
        return Ok(None);
    };
    let id = match contexts.by_address(base_url) {
        Some(context) => context.id.clone(),
        None => match manifest
            .deployment_id
            .as_deref()
            .and_then(|id| contexts.by_deployment(id))
        {
            Some(context) => context.id.clone(),
            None => contexts.add(base_url, None),
        },
    };
    if contexts
        .by_id(&id)
        .is_some_and(|context| same_address(&context.base_url, base_url))
    {
        fill_from(&mut contexts, &id, manifest);
    }
    if contexts.current().is_none() {
        contexts.current = Some(id.clone());
    }
    save(home, &contexts).map_err(ContextError::Write)?;
    let context = contexts.by_id(&id).expect("the run's context");
    Ok(Some(Noted {
        name: context.name.clone(),
        current: contexts.current.as_deref() == Some(id.as_str()),
    }))
}

/// The first sign-in of the context of `base_url` wrote its MCP bridge
/// config `relative` (to `~/.archestra`).
pub fn note_bridge_link(home: &Path, base_url: &str, relative: &str) -> Result<(), ContextError> {
    let mut contexts = load(home).ready()?;
    let id = contexts.ensure(base_url);
    if let Some(context) = contexts.by_id_mut(&id) {
        context.bridge_config = Some(relative.to_owned());
    }
    save(home, &contexts).map_err(ContextError::Write)
}

/// The MCP bridge config of the current context. `None`: it has none. A
/// file of a newer program, or one that cannot be read: the config file of
/// before contexts, as a program of before used it.
pub fn current_bridge_config(home: &Path) -> Option<PathBuf> {
    match load(home) {
        Loaded::Ready(contexts) => contexts.current()?.bridge_config_path(home),
        Loaded::Newer | Loaded::Broken(_) => Some(layout::bridge_config_path(home)),
    }
}

/// The address of the current context, on a computer whose contexts are
/// in `contexts.json`. `None`: no such file yet (a computer from before
/// contexts), a file this program cannot read, or no current context.
pub fn stored_current_address(home: &Path) -> Option<String> {
    match load(home) {
        Loaded::Ready(contexts) if contexts.is_stored() => {
            contexts.current().map(|context| context.base_url.clone())
        }
        _ => None,
    }
}

/// The config file of the MCP bridge that `archestra` in the background
/// runs: the one of the connected context. `None`: the current context is
/// disconnected or has no link, or there is no current context.
pub fn bridge_config_to_run(home: &Path) -> Option<PathBuf> {
    if let Loaded::Ready(contexts) = load(home)
        && contexts.disconnected
    {
        return None;
    }
    current_bridge_config(home)
}

/// The name of the current context when it is disconnected: its MCP bridge
/// does not run until it is connected.
pub fn disconnected_current(home: &Path) -> Option<String> {
    match load(home) {
        Loaded::Ready(contexts) if contexts.disconnected => {
            contexts.current().map(|context| context.name.clone())
        }
        _ => None,
    }
}

/// One Archestra that `archestra uninstall` asked to remove this device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Unlinked {
    /// The context's name, or the host.
    pub shown: String,
    pub removal: DeviceRemoval,
}

/// For `archestra uninstall`, after the MCP bridge stopped: every linked
/// context asks its Archestra to remove this device, then the MCP bridge
/// folder, the folders of the contexts and `contexts.json` go.
pub async fn unlink_all(home: &Path) -> io::Result<Vec<Unlinked>> {
    let mut configs: Vec<(String, PathBuf)> = match load(home) {
        Loaded::Ready(contexts) => contexts
            .contexts
            .iter()
            .filter_map(|context| Some((context.name.clone(), context.bridge_config_path(home)?)))
            .collect(),
        Loaded::Newer | Loaded::Broken(_) => Vec::new(),
    };
    let legacy = layout::bridge_config_path(home);
    if !configs.iter().any(|(_, path)| *path == legacy) {
        configs.push((String::new(), legacy));
    }
    let mut unlinked = Vec::new();
    for (name, config) in configs {
        let removal = remove::unlink(&config).await;
        if removal == DeviceRemoval::NotSignedIn {
            continue;
        }
        let shown = match (&removal, name.is_empty()) {
            (_, false) => name,
            (
                DeviceRemoval::Failed {
                    base_url: Some(base_url),
                    ..
                },
                true,
            ) => host_of(base_url),
            _ => "Archestra".to_owned(),
        };
        unlinked.push(Unlinked { shown, removal });
    }
    for folder in [layout::bridge_dir(home), layout::contexts_dir(home)] {
        match fs::remove_dir_all(&folder) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
            _ => {}
        }
    }
    match fs::remove_file(layout::contexts_path(home)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(unlinked),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(sign_in: bool) -> Manifest {
        serde_json::from_value(serde_json::json!({
            "format": manifest::MANIFEST_FORMAT,
            "appName": "Acme AI",
            "minProgramVersion": "0.0.0",
            "cliGrant": sign_in,
            "apps": [
                { "id": "claude-code", "label": "Claude Code", "enabled": true, "hasPlan": true },
                { "id": "codex", "label": "Codex", "enabled": false, "hasPlan": true },
                { "id": "cursor", "label": "Cursor", "enabled": true, "hasPlan": false },
                { "id": "pi", "label": "Pi", "enabled": false, "hasPlan": false },
            ],
        }))
        .expect("a manifest")
    }

    /// What a deployment offers this computer, from its manifest: the apps
    /// that its admin shows, apart by whether the program connects them.
    /// An app that the admin hides is in neither list.
    #[test]
    fn an_offer_has_the_shown_apps_by_whether_the_program_connects_them() {
        assert_eq!(
            Offer::of(&manifest(true)),
            Offer {
                apps: vec!["claude-code".to_owned()],
                page_only: vec!["cursor".to_owned()],
                sign_in: true,
            }
        );
    }

    /// The menu of the tray icon lists the apps by what the deployment last
    /// said, so each manifest that the program reads keeps it with the
    /// context: the one that adds or connects the context, and each check
    /// of the tray icon. The file is written only when the answer differs.
    #[test]
    fn what_a_deployment_offers_is_kept_with_its_context() {
        let home = tempfile::tempdir().expect("home");
        let mut contexts = Contexts::empty();
        let acme = contexts.add("https://acme.example.com", Some("acme"));
        contexts.add("https://staging.example.com", Some("staging"));
        contexts.current = Some(acme.clone());
        // A context that no manifest filled yet: nothing is known.
        assert_eq!(contexts.by_id(&acme).expect("acme").offer(), None);
        fill_from(&mut contexts, &acme, &manifest(false));
        let filled = Offer::of(&manifest(false));
        assert_eq!(contexts.by_id(&acme).expect("acme").offer(), Some(&filled));
        save(home.path(), &contexts).expect("contexts");
        let offer_of = |name: &str| {
            list(home.path())
                .expect("list")
                .into_iter()
                .find(|listed| listed.name == name)
                .expect("the context")
                .offer
        };
        assert_eq!(offer_of("acme"), Some(filled.clone()));
        assert_eq!(offer_of("staging"), None);

        // The same answer again writes nothing; another one is kept, with
        // the name of the product.
        let url = "https://acme.example.com";
        assert!(!note_answer(home.path(), url, "Acme AI", &filled).expect("noted"));
        let now = Offer::of(&manifest(true));
        // The contexts are not written for it: a switch that another
        // process makes meanwhile stays.
        let path = layout::contexts_path(home.path());
        let before = fs::read(&path).expect("contexts");
        // A run that loaded the contexts before, and saves them after.
        let held = load(home.path()).ready().expect("contexts");
        assert!(note_answer(home.path(), url, "Acme AI", &now).expect("noted"));
        assert_eq!(fs::read(&path).expect("contexts"), before);
        save(home.path(), &held).expect("saved");
        assert_eq!(offer_of("acme"), Some(now.clone()), "the newer one stays");
        assert_eq!(offer_of("acme"), Some(now.clone()));
        assert!(note_answer(home.path(), url, "Acme", &now).expect("noted"));
        let stored = load(home.path()).ready().expect("contexts");
        assert_eq!(
            stored.by_id(&acme).expect("acme").app_name.as_deref(),
            Some("Acme")
        );
        // The current context and the other contexts stay as they are, and
        // an address that is no context keeps nothing.
        assert_eq!(stored.current.as_deref(), Some(acme.as_str()));
        assert_eq!(offer_of("staging"), None);
        assert!(
            !note_answer(home.path(), "https://other.example.com", "Acme", &now).expect("noted")
        );
    }

    /// A deployment that gave a manifest before, and answers with none now:
    /// what it offered stands for five minutes of such answers, check
    /// after check. The file keeps since when, so the tray icon counts on
    /// after a start, and `archestra status` counts with it. Then it is one
    /// from before the program, and the file says so.
    #[test]
    fn a_deployment_that_gives_no_manifest_for_minutes_is_taken_at_its_word() {
        let home = tempfile::tempdir().expect("home");
        let mut contexts = Contexts::empty();
        let acme = contexts.add("https://acme.example.com", Some("acme"));
        contexts.current = Some(acme.clone());
        save(home.path(), &contexts).expect("contexts");
        let url = "https://acme.example.com";
        let context = || {
            let contexts = load(home.path()).ready().expect("contexts");
            contexts.by_id(&acme).expect("acme").clone()
        };
        let file = || fs::read_to_string(context().offer_path(home.path())).unwrap_or_default();
        let stands = |now: u64| note_no_manifest(home.path(), url, now).expect("noted");

        // It never gave a manifest here: nothing stands.
        assert!(!stands(1_000));
        assert_eq!(context().offer(), None);
        assert_eq!(file(), "");

        let said = Offer::of(&manifest(true));
        note_answer(home.path(), url, "Acme AI", &said).expect("noted");
        assert!(stands(1_000));
        assert!(file().contains("\"since\": 1000"), "{}", file());
        for now in [1_060, 1_120, 1_180, 1_240, 1_299] {
            assert!(stands(now), "{now}");
        }
        // A check with no answer ends it, and so does the next manifest.
        note_no_answer(home.path(), url).expect("noted");
        assert!(!file().contains("noManifest"));
        assert!(stands(1_300));
        note_answer(home.path(), url, "Acme AI", &said).expect("noted");
        assert!(!file().contains("noManifest"));
        // A clock that went back starts the time again.
        assert!(stands(2_000));
        assert!(stands(1_500));
        assert!(file().contains("\"since\": 1500"), "{}", file());
        // So does a time with no check: the computer slept, or the tray
        // icon did not run. Two answers hours apart are not in a row.
        assert!(stands(1_560));
        assert!(stands(9_000));
        assert!(file().contains("\"since\": 9000"), "{}", file());
        for now in [9_060, 9_120, 9_180, 9_240, 9_299] {
            assert!(stands(now), "{now}");
        }
        assert_eq!(context().offer(), Some(&said));

        assert!(!stands(9_300));
        assert_eq!(context().offer(), Some(&Offer::before_the_program()));
        assert!(!file().contains("noManifest"));
        assert!(!stands(9_301));

        // An address that is no context has nothing that stands.
        let other = "https://other.example.com";
        assert!(!note_no_manifest(home.path(), other, 1_000).expect("noted"));
        note_no_answer(home.path(), other).expect("noted");
    }
}
