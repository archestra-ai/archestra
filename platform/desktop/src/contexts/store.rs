//! `~/.archestra/contexts.json`: the contexts and the current one. It is
//! written privately (as receipts are), in one rename, and keeps the fields
//! that a newer program added.
//!
//! A computer from before contexts has no such file: [`load`] then works
//! from the files of before as if they were the file, and writes nothing.
//! The file is written at the first command that changes a context.

use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::names;
use crate::bridge::config::{Config, is_secure_base_url};
use crate::connect::apps::APPS;
use crate::connect::manifest::Manifest;
use crate::connect::remote::origin_of;
use crate::connect::{config as connect_config, files, receipt};
use crate::layout;

/// The `format` of the file that this program writes and reads.
pub const FORMAT: u64 = 1;

/// The config file of the MCP bridge from before contexts, relative to
/// `~/.archestra`. The context that takes it over keeps it there.
pub const LEGACY_BRIDGE_CONFIG: &str = "mcp-bridge/config.yaml";

/// One Archestra this computer knows.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    /// 8 lower-case hex characters, made once and never shown. Folders use
    /// it, so a rename moves no file.
    pub id: String,
    /// What the person sees and types.
    pub name: String,
    /// The origin of the deployment.
    pub base_url: String,
    /// From the manifest: `None` until the program first asks that
    /// Archestra.
    #[serde(default)]
    pub deployment_id: Option<String>,
    #[serde(default)]
    pub app_name: Option<String>,
    /// The config file of the MCP bridge for this context, relative to
    /// `~/.archestra`, with `/`. `None`: this computer is not linked there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bridge_config: Option<String>,
    /// The MCP bridge of this context ran when the person switched away.
    #[serde(default, skip_serializing_if = "is_false")]
    pub bridge_was_running: bool,
    /// What the manifest of the deployment last said: it keeps the setup of
    /// a client that is disconnected here, and gives the setup's fresh plan
    /// for its token. A disconnect with no answer from the deployment goes
    /// by it.
    #[serde(default, skip_serializing_if = "is_false")]
    pub setup_refresh: bool,
    /// The release version of the deployment, as its manifest last said
    /// it. `None`: it did not say, or the program did not ask yet.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_version: Option<String>,
    /// The deployment did not answer when a profile added the context: its
    /// deployment id is the one the profile names, and the first manifest
    /// of a connect must name the same one.
    #[serde(default, skip_serializing_if = "is_false")]
    pub unanswered: bool,
    /// What the manifest of the deployment last said of the apps and of
    /// its sign-in: the menu of the tray icon goes by it while the
    /// deployment has not answered yet, and while it does not answer.
    /// `None`: no program that keeps it has read a manifest of it. It is in
    /// a file of its own ([`Context::offer_path`]): each check of the tray
    /// icon may write it, and never writes the contexts for it, which a
    /// switch in another process may be changing.
    #[serde(skip)]
    offer: Option<Offer>,
    /// `offer` comes from a manifest that this process read, not from the
    /// file: [`save`] writes it. A run may hold the contexts for long, and
    /// an offer that it only loaded may be older than the one in the file.
    #[serde(skip)]
    heard_offer: bool,
    /// The fields of a newer program, kept as they are.
    #[serde(flatten)]
    other: Map<String, Value>,
}

/// What a deployment offers this computer, as its manifest said it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Offer {
    /// The apps that it lets this program connect.
    #[serde(default)]
    pub apps: Vec<String>,
    /// The apps that it shows on its Connect page and has no plan for.
    #[serde(default)]
    pub page_only: Vec<String>,
    /// It offers the sign-in of `archestra login`.
    #[serde(default)]
    pub sign_in: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OfferFile {
    format: u64,
    #[serde(flatten)]
    offer: Offer,
    /// The deployment answers with no manifest now
    /// ([`Context::note_no_manifest`]). Any other answer, and none, takes
    /// it out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    no_manifest: Option<NoManifest>,
}

/// The answers with no manifest that a deployment gave in a row, in seconds
/// since 1970.
#[derive(Clone, Copy, Serialize, Deserialize)]
struct NoManifest {
    /// The first of them.
    since: u64,
    /// The last of them. An answer long after it is not in a row with it:
    /// no check ran in between.
    last: u64,
}

impl OfferFile {
    /// The file at `path`. `None`: there is none, or it cannot be read: the
    /// next answer of the deployment writes it again.
    fn read(path: &Path) -> Option<Self> {
        let file: Self = serde_json::from_slice(&fs::read(path).ok()?).ok()?;
        (file.format == FORMAT).then_some(file)
    }

    fn write(&self, path: &Path) -> io::Result<()> {
        let mut text = serde_json::to_string_pretty(self).map_err(io::Error::other)?;
        text.push('\n');
        files::write_private(path, text.as_bytes())
    }
}

/// How long an Archestra that gave a manifest before answers with none
/// until it is taken at its word, in seconds: longer than a proxy answers
/// for one that starts.
const NO_MANIFEST_STANDS: u64 = 5 * 60;

/// The longest time between two answers that are in a row, in seconds: the
/// tray icon checks each minute. After more, the computer slept or nothing
/// checked, and the time starts again.
const NO_MANIFEST_APART: u64 = 3 * 60;

impl Offer {
    /// What an Archestra from before `archestra connect` offers: it sets
    /// every app up on its Connect page, and signs no computer in.
    pub fn before_the_program() -> Self {
        Self {
            apps: Vec::new(),
            page_only: APPS.iter().map(|app| app.id.to_owned()).collect(),
            sign_in: false,
        }
    }

    /// What `manifest` offers.
    pub fn of(manifest: &Manifest) -> Self {
        let apps = |has_plan: bool| {
            manifest
                .apps
                .iter()
                .filter(|app| app.enabled && app.has_plan == has_plan)
                .map(|app| app.id.clone())
                .collect()
        };
        Self {
            apps: apps(true),
            page_only: apps(false),
            sign_in: manifest.cli_grant,
        }
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl Context {
    /// The config file of the MCP bridge for this context, when it has one.
    pub fn bridge_config_path(&self, home: &Path) -> Option<PathBuf> {
        let relative = self.bridge_config.as_deref()?;
        Some(
            relative
                .split('/')
                .fold(layout::archestra_dir(home), |path, part| path.join(part)),
        )
    }

    /// This computer is linked to the context: its config file is there.
    pub fn is_linked(&self, home: &Path) -> bool {
        self.bridge_config_path(home)
            .is_some_and(|path| path.is_file())
    }

    /// The config file that the first sign-in of this context writes,
    /// relative to `~/.archestra`.
    pub fn new_bridge_config(&self) -> String {
        format!("contexts/{}/mcp-bridge.yaml", self.id)
    }

    /// What the manifest of the deployment last said that it offers.
    /// `None`: no program that keeps it has read a manifest of it.
    pub fn offer(&self) -> Option<&Offer> {
        self.offer.as_ref()
    }

    /// The deployment says `offer` now: [`save`] writes it.
    pub fn hear_offer(&mut self, offer: Offer) {
        self.offer = Some(offer);
        self.heard_offer = true;
    }

    /// The file of [`Context::offer`].
    pub fn offer_path(&self, home: &Path) -> PathBuf {
        self.folder(home).join("offer.json")
    }

    /// Writes what the deployment offers, when it is not in the file yet.
    /// `true`: it was written.
    pub(super) fn keep_offer(&self, home: &Path, offer: &Offer) -> io::Result<bool> {
        let path = self.offer_path(home);
        if OfferFile::read(&path)
            .is_some_and(|file| file.offer == *offer && file.no_manifest.is_none())
        {
            return Ok(false);
        }
        OfferFile {
            format: FORMAT,
            offer: offer.clone(),
            no_manifest: None,
        }
        .write(&path)?;
        Ok(true)
    }

    /// The deployment answered with no manifest at `now`. `true`: what it
    /// offered before still stands, as a proxy may have answered in its
    /// place. `false`: it offers what an Archestra from before the program
    /// does. It never gave a manifest here, or it answers so for
    /// [`NO_MANIFEST_STANDS`], check after check: it was put back to such a
    /// version, and the file says so from then on.
    pub(super) fn note_no_manifest(&self, home: &Path, now: u64) -> io::Result<bool> {
        let path = self.offer_path(home);
        let Some(mut file) = OfferFile::read(&path) else {
            return Ok(false);
        };
        if file.offer == Offer::before_the_program() {
            return Ok(false);
        }
        // A clock that went back, and a time with no check, start again.
        let since = file
            .no_manifest
            .filter(|no| no.since <= no.last && no.last <= now)
            .filter(|no| now - no.last <= NO_MANIFEST_APART)
            .map_or(now, |no| no.since);
        if now - since >= NO_MANIFEST_STANDS {
            self.keep_offer(home, &Offer::before_the_program())?;
            return Ok(false);
        }
        file.no_manifest = Some(NoManifest { since, last: now });
        file.write(&path)?;
        Ok(true)
    }

    /// The deployment did not answer, or gave a manifest that this program
    /// cannot read: it is not known to answer with none any more.
    pub(super) fn note_no_answer(&self, home: &Path) -> io::Result<()> {
        let path = self.offer_path(home);
        match OfferFile::read(&path) {
            Some(file) if file.no_manifest.is_some() => OfferFile {
                no_manifest: None,
                ..file
            }
            .write(&path),
            _ => Ok(()),
        }
    }

    /// The folder of this context, for its files.
    pub fn folder(&self, home: &Path) -> PathBuf {
        layout::contexts_dir(home).join(&self.id)
    }
}

/// The contexts of this computer, and the current one.
#[derive(Debug, Clone, PartialEq)]
pub struct Contexts {
    /// The id of the context that commands use.
    pub current: Option<String>,
    /// The current context is disconnected: its clients were taken off this
    /// computer together, and it remembers them. At most one context is
    /// connected, the current one. A file of before has no such field: its
    /// current context is connected.
    pub disconnected: bool,
    /// In the order they were added.
    pub contexts: Vec<Context>,
    /// The newest deployment that served this program
    /// ([`super::line`]). A file of before has none.
    pub served_by: Option<ServedBy>,
    /// The top-level fields of a newer program.
    other: Map<String, Value>,
    /// Read from the file, not worked out from the files of before.
    stored: bool,
}

/// A deployment that served a program: the program is of its release line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServedBy {
    /// The version of the program that it served.
    pub program_version: String,
    /// The release version of the deployment.
    pub platform_version: String,
}

/// What [`load`] found.
#[derive(Debug, Clone, PartialEq)]
pub enum Loaded {
    Ready(Contexts),
    /// A newer program wrote the file: nothing in it is changed.
    Newer,
    /// The file cannot be read, for this reason: nothing in it is changed.
    Broken(String),
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContextsFile {
    format: u64,
    #[serde(default)]
    current: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    disconnected: bool,
    #[serde(default)]
    contexts: Vec<Context>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    served_by: Option<ServedBy>,
    #[serde(flatten)]
    other: Map<String, Value>,
}

/// Reads the contexts. With no file, the ones of the files of before
/// contexts. It writes nothing.
pub fn load(home: &Path) -> Loaded {
    let path = layout::contexts_path(home);
    let bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Loaded::Ready(from_files_of_before(home));
        }
        Err(error) => return Loaded::Broken(error.to_string()),
    };
    let value: Value = match serde_json::from_slice(&bytes) {
        Ok(value) => value,
        Err(error) => return Loaded::Broken(error.to_string()),
    };
    match value.get("format").and_then(Value::as_u64) {
        Some(FORMAT) => {}
        Some(format) if format > FORMAT => return Loaded::Newer,
        _ => return Loaded::Broken("it has no format that archestra knows".to_owned()),
    }
    let file: ContextsFile = match serde_json::from_value(value) {
        Ok(file) => file,
        Err(error) => return Loaded::Broken(error.to_string()),
    };
    if let Err(reason) = check(&file.contexts) {
        return Loaded::Broken(reason);
    }
    let mut kept = file.contexts;
    for context in &mut kept {
        context.offer = OfferFile::read(&context.offer_path(home)).map(|file| file.offer);
    }
    let current = file
        .current
        .filter(|id| kept.iter().any(|context| context.id == *id));
    Loaded::Ready(Contexts {
        // No current context is not a disconnected one.
        disconnected: file.disconnected && current.is_some(),
        current,
        contexts: kept,
        served_by: file.served_by,
        other: file.other,
        stored: true,
    })
}

/// Writes the contexts in one rename. No context leaves no file.
pub fn save(home: &Path, contexts: &Contexts) -> io::Result<()> {
    let path = layout::contexts_path(home);
    if contexts.contexts.is_empty() {
        let removed = match fs::remove_file(&path) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        };
        let _ = fs::remove_dir(layout::contexts_dir(home));
        return removed;
    }
    let file = ContextsFile {
        format: FORMAT,
        current: contexts.current.clone(),
        disconnected: contexts.disconnected && contexts.current().is_some(),
        contexts: contexts.contexts.clone(),
        served_by: contexts.served_by.clone(),
        other: contexts.other.clone(),
    };
    let mut text = serde_json::to_string_pretty(&file).map_err(io::Error::other)?;
    text.push('\n');
    files::write_private(&path, text.as_bytes())?;
    for context in contexts.contexts.iter().filter(|c| c.heard_offer) {
        if let Some(offer) = &context.offer
            && let Err(error) = context.keep_offer(home, offer)
        {
            // The menu then waits for the next answer of the deployment.
            tracing::warn!(%error, "what a deployment offers was not kept");
        }
    }
    Ok(())
}

/// The two addresses are one Archestra: the same origin.
pub fn same_address(a: &str, b: &str) -> bool {
    origin_of(a) == origin_of(b)
}

impl Contexts {
    /// No context, as on a new computer.
    pub fn empty() -> Self {
        Self {
            current: None,
            disconnected: false,
            contexts: Vec::new(),
            served_by: None,
            other: Map::new(),
            stored: false,
        }
    }

    /// Read from `contexts.json`, not worked out from the files of before.
    pub fn is_stored(&self) -> bool {
        self.stored
    }

    pub fn current(&self) -> Option<&Context> {
        self.by_id(self.current.as_deref()?)
    }

    /// The connected context: the current one, unless it is disconnected.
    pub fn connected(&self) -> Option<&Context> {
        self.current().filter(|_| !self.disconnected)
    }

    pub fn by_id(&self, id: &str) -> Option<&Context> {
        self.contexts.iter().find(|context| context.id == id)
    }

    pub fn by_id_mut(&mut self, id: &str) -> Option<&mut Context> {
        self.contexts.iter_mut().find(|context| context.id == id)
    }

    /// The context with this name: the exact one, else the one that
    /// differs only in case.
    pub fn by_name(&self, name: &str) -> Option<&Context> {
        self.contexts
            .iter()
            .find(|context| context.name == name)
            .or_else(|| {
                self.contexts
                    .iter()
                    .find(|context| names::same(&context.name, name))
            })
    }

    /// The context that a person means with `value` (`--context`): the one
    /// with that name, else the one context whose address has that default
    /// name or that host (`127.0.0.1-3611`, `127.0.0.1:3611`, `127.0.0.1`).
    /// So a context is still found under what the menu showed before a
    /// person renamed it. A host of several contexts names none.
    pub fn find(&self, value: &str) -> Option<&Context> {
        self.by_name(value).or_else(|| self.by_host(value))
    }

    /// The context of the deployment at `host` (`--host`): the one context
    /// whose address has that host, with its port when it has one
    /// (`127.0.0.1:3611`, `archestra.example.com`), or that default name
    /// (`127.0.0.1-3611`). A host of several contexts names none.
    pub fn by_host(&self, host: &str) -> Option<&Context> {
        let mut of_address = self.contexts.iter().filter(|context| {
            names::of_address(&context.base_url)
                .iter()
                .any(|known| names::same(known, host))
        });
        match (of_address.next(), of_address.next()) {
            (Some(context), None) => Some(context),
            _ => None,
        }
    }

    pub fn by_address(&self, base_url: &str) -> Option<&Context> {
        self.contexts
            .iter()
            .find(|context| same_address(&context.base_url, base_url))
    }

    /// The context of this deployment id.
    pub fn by_deployment(&self, deployment_id: &str) -> Option<&Context> {
        self.contexts
            .iter()
            .find(|context| context.deployment_id.as_deref() == Some(deployment_id))
    }

    /// The names, in the order of the file.
    pub fn names(&self) -> Vec<String> {
        self.contexts
            .iter()
            .map(|context| context.name.clone())
            .collect()
    }

    /// Adds a context for `base_url` and gives its id. `name`: the
    /// person's name for it, else the default name of the address. The
    /// caller checks a given name first.
    pub fn add(&mut self, base_url: &str, name: Option<&str>) -> String {
        let name = match name {
            Some(name) => name.to_owned(),
            None => names::default_for(base_url, |name| self.by_name(name).is_some()),
        };
        let id = self.new_id();
        self.contexts.push(Context {
            id: id.clone(),
            name,
            base_url: origin_of(base_url),
            deployment_id: None,
            app_name: None,
            bridge_config: None,
            bridge_was_running: false,
            setup_refresh: false,
            platform_version: None,
            unanswered: false,
            offer: None,
            heard_offer: false,
            other: Map::new(),
        });
        id
    }

    /// The id of the context of `base_url`, added when it is not there.
    pub fn ensure(&mut self, base_url: &str) -> String {
        match self.by_address(base_url) {
            Some(context) => context.id.clone(),
            None => self.add(base_url, None),
        }
    }

    /// Drops a context. It is not the current one any more.
    pub fn remove(&mut self, id: &str) {
        self.contexts.retain(|context| context.id != id);
        if self.current.as_deref() == Some(id) {
            self.current = None;
            self.disconnected = false;
        }
    }

    fn new_id(&self) -> String {
        loop {
            let id = format!("{:08x}", fastrand::u32(..));
            if self.by_id(&id).is_none() {
                return id;
            }
        }
    }
}

/// The contexts of a computer from before contexts:
///
/// 1. the MCP bridge's address: a context that takes over its config file;
/// 2. the address of the last connect: a context (the same one for the same
///    origin);
/// 3. the address of each receipt, when it is not one yet.
///
/// The current one is the context of 2, else of 1.
fn from_files_of_before(home: &Path) -> Contexts {
    let mut contexts = Contexts::empty();
    let bridge = Config::load(&layout::bridge_config_path(home))
        .ok()
        .flatten()
        .map(|config| {
            let id = contexts.ensure(&config.control_plane.base_url);
            if let Some(context) = contexts.by_id_mut(&id) {
                context.bridge_config = Some(LEGACY_BRIDGE_CONFIG.to_owned());
            }
            id
        });
    let connect = connect_config::base_url(home).map(|base_url| contexts.ensure(&base_url));
    for app in APPS {
        if let Ok(Some(receipt)) = receipt::load(home, app.id) {
            contexts.ensure(&receipt.base_url);
        }
    }
    contexts.current = connect.or(bridge);
    contexts
}

/// What a file must hold for this program to change it: valid ids and
/// names, once each, and paths that stay in `~/.archestra`.
fn check(contexts: &[Context]) -> Result<(), String> {
    for (index, context) in contexts.iter().enumerate() {
        let others = &contexts[..index];
        let is_id = context.id.len() == 8
            && context
                .id
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte));
        if !is_id || others.iter().any(|other| other.id == context.id) {
            return Err(format!("the id {:?} is not valid", context.id));
        }
        if !names::is_valid(&context.name)
            || others
                .iter()
                .any(|other| names::same(&other.name, &context.name))
        {
            return Err(format!("the name {:?} is not valid", context.name));
        }
        if !is_secure_base_url(&context.base_url) {
            return Err(format!("the address {:?} is not valid", context.base_url));
        }
        if let Some(relative) = &context.bridge_config {
            let stays_inside = !relative.is_empty()
                && Path::new(relative)
                    .components()
                    .all(|component| matches!(component, Component::Normal(_)))
                && !relative.contains('\\');
            if !stays_inside {
                return Err(format!("the path {relative:?} is not valid"));
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::config::ControlPlaneConfig;
    use crate::connect::paths::Paths;
    use crate::connect::receipt::{RECEIPT_FORMAT, Receipt};

    fn bridge_linked_to(home: &Path, base_url: &str) {
        Config::new(ControlPlaneConfig {
            base_url: base_url.to_owned(),
            tunnel_id: "tunnel_abc".to_owned(),
            api_key: "archestra_dev_key".to_owned(),
            grant: false,
        })
        .save(&layout::bridge_config_path(home))
        .expect("bridge config");
    }

    fn receipt_for(home: &Path, client_id: &str, base_url: &str) {
        let path = receipt::receipt_path(home, client_id);
        let receipt = Receipt {
            format: RECEIPT_FORMAT,
            client_id: client_id.to_owned(),
            deployment_id: None,
            base_url: base_url.to_owned(),
            setup_id: "s".to_owned(),
            revision: 1,
            connected_at: "2026-12-11T12:00:00Z".to_owned(),
            program_version: "0.2.0".to_owned(),
            paths: Paths::default(),
            undo: Vec::new(),
            revoke_token: "t".to_owned(),
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
            origins: Vec::new(),
        };
        files::write_private(&path, receipt.to_text().as_bytes()).expect("receipt");
    }

    /// Every file and folder of the home folder, to see that a read wrote
    /// nothing.
    fn tree(home: &Path) -> Vec<(PathBuf, Option<Vec<u8>>)> {
        fn walk(dir: &Path, out: &mut Vec<(PathBuf, Option<Vec<u8>>)>) {
            for entry in fs::read_dir(dir).expect("read dir").flatten() {
                let path = entry.path();
                if path.is_dir() {
                    out.push((path.clone(), None));
                    walk(&path, out);
                } else {
                    out.push((path.clone(), Some(fs::read(&path).expect("read"))));
                }
            }
        }
        let mut out = Vec::new();
        walk(home, &mut out);
        out.sort();
        out
    }

    fn ready(home: &Path) -> Contexts {
        match load(home) {
            Loaded::Ready(contexts) => contexts,
            other => panic!("not ready: {other:?}"),
        }
    }

    fn summary(contexts: &Contexts) -> Vec<(String, String, Option<String>, bool)> {
        contexts
            .contexts
            .iter()
            .map(|context| {
                (
                    context.name.clone(),
                    context.base_url.clone(),
                    context.bridge_config.clone(),
                    contexts.current.as_deref() == Some(context.id.as_str()),
                )
            })
            .collect()
    }

    #[test]
    fn a_new_computer_has_no_context_and_a_read_writes_nothing() {
        let home = tempfile::tempdir().expect("home");
        let contexts = ready(home.path());
        assert!(contexts.contexts.is_empty());
        assert_eq!(contexts.current(), None);
        assert!(!contexts.is_stored());
        assert!(tree(home.path()).is_empty());
    }

    /// A check of the tray icon, and `archestra status`, on a computer from
    /// before contexts: its contexts have another id at each read, so what
    /// the deployment says has no folder to stay in, and no file is written.
    /// The commands that add or connect a context write the contexts.
    #[test]
    fn an_answer_of_a_deployment_writes_nothing_on_a_computer_from_before_contexts() {
        let a = "https://a.example.com";
        let home = tempfile::tempdir().expect("home");
        bridge_linked_to(home.path(), a);
        let before = tree(home.path());
        let offer = Offer {
            sign_in: true,
            ..Offer::before_the_program()
        };
        assert!(!crate::contexts::note_answer(home.path(), a, &offer).expect("noted"));
        assert!(!crate::contexts::note_no_manifest(home.path(), a, 1_000).expect("noted"));
        crate::contexts::note_no_answer(home.path(), a).expect("noted");
        assert_eq!(tree(home.path()), before, "an answer wrote a file");
        assert!(!ready(home.path()).is_stored());
    }

    #[test]
    fn the_files_of_before_are_read_as_contexts() {
        let a = "https://a.example.com";
        let b = "https://b.example.com";
        let legacy = Some(LEGACY_BRIDGE_CONFIG.to_owned());

        // The MCP bridge only.
        let home = tempfile::tempdir().expect("home");
        bridge_linked_to(home.path(), a);
        let before = tree(home.path());
        assert_eq!(
            summary(&ready(home.path())),
            [(
                "a.example.com".to_owned(),
                a.to_owned(),
                legacy.clone(),
                true
            )]
        );
        assert_eq!(tree(home.path()), before, "a read wrote a file");

        // A connect only.
        let home = tempfile::tempdir().expect("home");
        connect_config::save(home.path(), a).expect("config");
        assert_eq!(
            summary(&ready(home.path())),
            [("a.example.com".to_owned(), a.to_owned(), None, true)]
        );

        // The MCP bridge and a connect of the same origin: one context.
        let home = tempfile::tempdir().expect("home");
        bridge_linked_to(home.path(), &format!("{a}/"));
        connect_config::save(home.path(), a).expect("config");
        assert_eq!(
            summary(&ready(home.path())),
            [(
                "a.example.com".to_owned(),
                a.to_owned(),
                legacy.clone(),
                true
            )]
        );

        // Two Archestras: the connect's is the current one.
        let home = tempfile::tempdir().expect("home");
        bridge_linked_to(home.path(), a);
        connect_config::save(home.path(), b).expect("config");
        assert_eq!(
            summary(&ready(home.path())),
            [
                (
                    "a.example.com".to_owned(),
                    a.to_owned(),
                    legacy.clone(),
                    false
                ),
                ("b.example.com".to_owned(), b.to_owned(), None, true),
            ]
        );

        // Receipts add their Archestras; with no connect, the bridge's is
        // the current one.
        let home = tempfile::tempdir().expect("home");
        bridge_linked_to(home.path(), a);
        receipt_for(home.path(), "claude-code", b);
        receipt_for(home.path(), "codex", a);
        let before = tree(home.path());
        assert_eq!(
            summary(&ready(home.path())),
            [
                ("a.example.com".to_owned(), a.to_owned(), legacy, true),
                ("b.example.com".to_owned(), b.to_owned(), None, false),
            ]
        );
        assert_eq!(tree(home.path()), before, "a read wrote a file");

        // Receipts only: no current one.
        let home = tempfile::tempdir().expect("home");
        receipt_for(home.path(), "claude-code", b);
        assert_eq!(
            summary(&ready(home.path())),
            [("b.example.com".to_owned(), b.to_owned(), None, false)]
        );
    }

    #[test]
    fn the_file_round_trips_and_keeps_what_a_newer_program_added() {
        let home = tempfile::tempdir().expect("home");
        let path = layout::contexts_path(home.path());
        fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        fs::write(
            &path,
            r#"{
  "format": 1,
  "current": "0a1b2c3d",
  "later": {"x": 1},
  "contexts": [
    {
      "id": "0a1b2c3d",
      "name": "acme",
      "baseUrl": "https://acme.example.com",
      "deploymentId": "d-1",
      "appName": "Acme AI",
      "bridgeConfig": "contexts/0a1b2c3d/mcp-bridge.yaml",
      "bridgeWasRunning": true,
      "colour": "blue"
    }
  ]
}
"#,
        )
        .expect("write");
        let mut contexts = ready(home.path());
        assert!(contexts.is_stored());
        let context = contexts.current().expect("current").clone();
        assert_eq!(context.name, "acme");
        assert_eq!(context.app_name.as_deref(), Some("Acme AI"));
        assert!(context.bridge_was_running);
        assert_eq!(
            context.bridge_config_path(home.path()),
            Some(
                layout::contexts_dir(home.path())
                    .join("0a1b2c3d")
                    .join("mcp-bridge.yaml")
            )
        );

        contexts.add("https://staging.example.com", Some("staging"));
        save(home.path(), &contexts).expect("save");
        let written: Value =
            serde_json::from_str(&fs::read_to_string(&path).expect("read")).expect("JSON");
        assert_eq!(written["later"], serde_json::json!({"x": 1}));
        assert_eq!(written["contexts"][0]["colour"], "blue");
        assert_eq!(written["contexts"][0]["bridgeWasRunning"], true);
        // Absent means false, and no link is no field.
        assert!(written["contexts"][0].get("bridgeAtLogin").is_none());
        assert!(written["contexts"][1].get("bridgeConfig").is_none());
        assert_eq!(written["contexts"][1]["deploymentId"], Value::Null);
        assert_eq!(written["contexts"][1]["name"], "staging");
        assert_eq!(ready(home.path()), contexts);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).expect("meta").permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // No context left: no file.
        let ids: Vec<String> = contexts.contexts.iter().map(|c| c.id.clone()).collect();
        for id in ids {
            contexts.remove(&id);
        }
        assert_eq!(contexts.current, None);
        save(home.path(), &contexts).expect("save");
        assert!(!path.exists());
    }

    #[test]
    fn a_newer_or_broken_file_is_left_alone() {
        let home = tempfile::tempdir().expect("home");
        let path = layout::contexts_path(home.path());
        fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        fs::write(&path, r#"{"format": 2, "anything": "new"}"#).expect("write");
        assert_eq!(load(home.path()), Loaded::Newer);
        for broken in [
            "{",
            r#"{"contexts": []}"#,
            r#"{"format": 1, "contexts": [{"id": "XYZ", "name": "a", "baseUrl": "https://a.example"}]}"#,
            r#"{"format": 1, "contexts": [{"id": "0a1b2c3d", "name": " a", "baseUrl": "https://a.example"}]}"#,
            r#"{"format": 1, "contexts": [{"id": "0a1b2c3d", "name": "-a", "baseUrl": "https://a.example"}]}"#,
            r#"{"format": 1, "contexts": [
                {"id": "0a1b2c3d", "name": "Staging", "baseUrl": "https://a.example"},
                {"id": "0a1b2c3e", "name": "staging", "baseUrl": "https://b.example"}]}"#,
            r#"{"format": 1, "contexts": [{"id": "0a1b2c3d", "name": "a", "baseUrl": "http://a.example"}]}"#,
            r#"{"format": 1, "contexts": [{"id": "0a1b2c3d", "name": "a", "baseUrl": "https://a.example", "bridgeConfig": "../x"}]}"#,
            r#"{"format": 1, "contexts": [
                {"id": "0a1b2c3d", "name": "a", "baseUrl": "https://a.example"},
                {"id": "0a1b2c3d", "name": "b", "baseUrl": "https://b.example"}]}"#,
        ] {
            fs::write(&path, broken).expect("write");
            assert!(matches!(load(home.path()), Loaded::Broken(_)), "{broken}");
            assert_eq!(fs::read_to_string(&path).expect("read"), broken);
        }
    }

    #[test]
    fn a_current_id_that_names_no_context_is_no_current_one() {
        let home = tempfile::tempdir().expect("home");
        let path = layout::contexts_path(home.path());
        fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        fs::write(
            &path,
            r#"{"format": 1, "current": "ffffffff", "contexts": [{"id": "0a1b2c3d", "name": "a", "baseUrl": "https://a.example"}]}"#,
        )
        .expect("write");
        assert_eq!(ready(home.path()).current(), None);
    }

    #[test]
    fn contexts_are_found_by_name_address_and_deployment() {
        let mut contexts = Contexts::empty();
        let id = contexts.add("https://Acme.Example.com/connection", None);
        assert_eq!(contexts.ensure("https://acme.example.com:443"), id);
        let context = contexts.by_id_mut(&id).expect("context");
        context.deployment_id = Some("d-1".to_owned());
        assert_eq!(context.base_url, "https://acme.example.com");
        assert_eq!(context.name, "acme.example.com");
        assert_eq!(context.id.len(), 8);
        assert_eq!(
            contexts.by_name("acme.example.com").map(|c| &c.id),
            Some(&id)
        );
        assert_eq!(contexts.by_deployment("d-1").map(|c| &c.id), Some(&id));
        assert!(contexts.by_address("https://staging.example.com").is_none());
        // Another context of the same host gets a number.
        let other = contexts.add("https://acme.example.com:8443", None);
        assert_eq!(
            contexts.by_id(&other).map(|c| c.name.as_str()),
            Some("acme.example.com-8443")
        );
        // A name in use gets a number.
        let same_host = contexts.add("http://acme.example.com", None);
        assert_ne!(same_host, id);
        assert_eq!(
            contexts.names(),
            [
                "acme.example.com",
                "acme.example.com-8443",
                "acme.example.com-2"
            ]
        );
    }

    #[test]
    fn a_context_is_found_under_its_name_in_any_case_and_under_its_address() {
        let mut contexts = Contexts::empty();
        let local = contexts.add("http://127.0.0.1:3611", Some("My company"));
        let acme = contexts.add("https://acme.example.com", None);
        let found = |value: &str| contexts.find(value).map(|context| context.id.clone());
        for (value, id) in [
            ("My company", Some(&local)),
            ("my COMPANY", Some(&local)),
            // What the menu showed before the rename, and the default name.
            ("127.0.0.1:3611", Some(&local)),
            ("127.0.0.1-3611", Some(&local)),
            ("127.0.0.1", Some(&local)),
            ("acme.example.com", Some(&acme)),
            ("Acme.Example.com", Some(&acme)),
            ("127.0.0.1:3612", None),
            ("company", None),
            ("", None),
        ] {
            assert_eq!(found(value).as_ref(), id, "{value}");
        }
        assert_eq!(
            contexts.by_name("127.0.0.1:3611"),
            None,
            "an address is not a name"
        );

        // A name wins over the address of another context, and a host of
        // two contexts names none.
        let mut contexts = Contexts::empty();
        let first = contexts.add("http://127.0.0.1:3611", Some("work"));
        let second = contexts.add("http://127.0.0.1:3000", Some("127.0.0.1:3611"));
        assert_eq!(
            contexts.find("127.0.0.1:3611").map(|context| &context.id),
            Some(&second)
        );
        assert_eq!(
            contexts.find("127.0.0.1-3611").map(|context| &context.id),
            Some(&first)
        );
        assert_eq!(contexts.find("127.0.0.1"), None);
        // `--host` goes by the address only: a context's name is no host.
        assert_eq!(
            contexts
                .by_host("127.0.0.1:3611")
                .map(|context| &context.id),
            Some(&first)
        );
        assert_eq!(contexts.by_host("work"), None);
    }

    #[test]
    fn a_default_name_does_not_take_a_name_that_differs_only_in_case() {
        let mut contexts = Contexts::empty();
        contexts.add("https://staging.example.com", Some("ACME.example.com"));
        let id = contexts.add("https://acme.example.com", None);
        assert_eq!(
            contexts.by_id(&id).map(|context| context.name.as_str()),
            Some("acme.example.com-2")
        );
    }
}
