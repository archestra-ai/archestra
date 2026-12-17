//! `archestra context`, and what the other commands say about contexts: a
//! context file beside the program, and the context of `bridge start`.
//! What they do is in [`super`]; this module says it.

use std::path::{Path, PathBuf};

use serde_json::json;
use tokio::runtime::Runtime;

use super::{
    Added, BridgeControl, BridgeStart, ContextError, Contexts, LEGACY_BRIDGE_CONFIG, Listed,
    Loaded, Removed, Switched, context_file, host_of, line, load, same_address, save, sentence,
    switch, verified_manifest,
};
use crate::bridge::config::{is_secure_base_url, normalize_base_url};
use crate::bridge::remove::DeviceRemoval;
use crate::connect::commands::{Exit, Host, shell_word};
use crate::connect::manifest;
use crate::connect::remote::{Remote, origin_of};
use crate::connect::terminal::Terminal;
use crate::layout;

/// `archestra context …`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContextCommand {
    /// `archestra context`: the list, after a context file beside the
    /// program.
    Show,
    List {
        json: bool,
    },
    /// The deployment of the context is the connected one, with the
    /// clients that it remembers.
    Use {
        name: String,
    },
    /// As `Use`. `None`: the current context.
    Connect {
        name: Option<String>,
    },
    /// The connected context is disconnected, with its clients. `None`:
    /// the current context.
    Disconnect {
        name: Option<String>,
    },
    /// `target`: an address, or the path of a context file.
    Add {
        target: String,
        name: Option<String>,
        use_it: bool,
    },
    Rename {
        name: String,
        new_name: String,
    },
    Remove {
        name: String,
    },
}

/// Runs `archestra context …`.
pub fn run(command: &ContextCommand, host: &mut Host<'_>) -> Exit {
    let home = host.env.home().to_path_buf();
    let terminal: &mut dyn Terminal = &mut *host.terminal;
    let bridge = host.system.bridge();
    let ended = match command {
        ContextCommand::Show => runtime().map(|runtime| {
            take_download(
                &home,
                host.system.program_folder().as_deref(),
                &runtime,
                terminal,
                bridge,
            );
            say_list(&home, false, terminal)
        }),
        ContextCommand::List { json } => Ok(say_list(&home, *json, terminal)),
        ContextCommand::Use { name } => {
            return crate::connect::commands::connect_context(Some(name), host);
        }
        ContextCommand::Connect { name } => {
            return crate::connect::commands::connect_context(name.as_deref(), host);
        }
        ContextCommand::Disconnect { name } => {
            return crate::connect::commands::disconnect_context(name.as_deref(), host);
        }
        ContextCommand::Add {
            target,
            name,
            use_it,
        } => {
            let added = runtime().and_then(|runtime| {
                let added = runtime.block_on(add(&home, target, name.as_deref()))?;
                say_added(&added, terminal);
                Ok(added)
            });
            match added {
                // The clients move with the deployment, as `use` does.
                Ok(added) if *use_it => {
                    return crate::connect::commands::connect_context(Some(&added.name), host);
                }
                Ok(_) => Ok(Exit::Done),
                Err(error) => Err(error),
            }
        }
        ContextCommand::Rename { name, new_name } => {
            super::rename(&home, name, new_name).map(|()| {
                terminal.say(&format!("Renamed the context `{name}` to `{new_name}`."));
                Exit::Done
            })
        }
        ContextCommand::Remove { name } => remove(&home, name, host),
    };
    match ended {
        Ok(exit) => exit,
        Err(error) => {
            host.terminal.warn(&error.to_string());
            error.exit()
        }
    }
}

/// `archestra context remove <name>`: the context goes for good. The
/// apps that are connected to it are disconnected first, each as
/// `archestra disconnect <app> --forget` does, with no question: the
/// command is the request. The setups that the context remembers are
/// revoked. An app that stays connected keeps the context.
///
/// The other contexts stay as they are. The removal of the current one
/// leaves no current context: nothing is switched to by itself.
fn remove(home: &Path, name: &str, host: &mut Host<'_>) -> Result<Exit, ContextError> {
    let leaving = super::leaving(home, name)?;
    for app in &leaving.apps {
        if !crate::connect::commands::disconnect_app(app, host) {
            host.terminal.warn(&format!(
                "{} is still connected, so the context `{}` stays.",
                app.label, leaving.name
            ));
            return Ok(Exit::Failed);
        }
    }
    let contexts = load(home).ready()?;
    if let Some(context) = contexts.find(name) {
        for (app, _) in crate::connect::remembered::of_context(home, context) {
            crate::connect::removal::forget_remembered(
                home,
                context,
                app.id,
                crate::connect::removal::RevokeWait::COMMAND,
            );
        }
    }
    let runtime = runtime()?;
    let removed = runtime.block_on(super::remove(home, name))?;
    say_removed(&removed, &mut *host.terminal);
    Ok(Exit::Done)
}

fn runtime() -> Result<Runtime, ContextError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| ContextError::Address(format!("archestra could not start: {error}")))
}

/// A word that names a file is a context file; else it is an address.
async fn add(home: &Path, target: &str, name: Option<&str>) -> Result<Added, ContextError> {
    let path = Path::new(target);
    if path.is_file() {
        super::add_from_file(home, path, name).await
    } else {
        super::add_from_address(home, target, name).await
    }
}

/// The list, as `archestra context list` shows it.
fn say_list(home: &Path, as_json: bool, terminal: &mut dyn Terminal) -> Exit {
    let listed = match super::list(home) {
        Ok(listed) => listed,
        Err(error) => {
            terminal.warn(&error.to_string());
            return error.exit();
        }
    };
    if as_json {
        terminal.say(&list_json(&listed));
    } else if listed.is_empty() {
        for line in super::NO_CONTEXT.lines() {
            terminal.say(line);
        }
    } else {
        for line in list_lines(&listed) {
            terminal.say(&line);
        }
    }
    Exit::Done
}

/// One line per context, the current one marked `*`: the name, the
/// address, whether it is connected, and what uses it. A client that the
/// context remembers is marked so.
pub fn list_lines(listed: &[Listed]) -> Vec<String> {
    let width = |of: fn(&Listed) -> &str| {
        listed
            .iter()
            .map(|context| of(context).chars().count())
            .max()
            .unwrap_or(0)
    };
    let (names, addresses) = (width(|c| &c.name), width(|c| &c.base_url));
    listed
        .iter()
        .map(|context| {
            let mut uses: Vec<String> = context
                .apps
                .iter()
                .map(|app| app.label.to_owned())
                .collect();
            uses.extend(
                context
                    .remembered
                    .iter()
                    .map(|app| format!("{} (remembered)", app.label)),
            );
            if context.bridge {
                uses.push("MCP bridge".to_owned());
            }
            let mark = if context.current { '*' } else { ' ' };
            let state = if context.connected {
                "connected"
            } else {
                "disconnected"
            };
            format!(
                "  {mark} {:<names$}   {:<addresses$}   {state:<12}   {}",
                context.name,
                context.base_url,
                uses.join(", ")
            )
            .trim_end()
            .to_owned()
        })
        .collect()
}

pub fn list_json(listed: &[Listed]) -> String {
    let current = listed.iter().find(|context| context.current);
    let contexts: Vec<_> = listed
        .iter()
        .map(|context| {
            json!({
                "name": context.name,
                "baseUrl": context.base_url,
                "appName": context.app_name,
                "current": context.current,
                "connected": context.connected,
                "apps": context.apps.iter().map(|app| app.id).collect::<Vec<_>>(),
                "remembered": context.remembered.iter().map(|app| app.id).collect::<Vec<_>>(),
                "bridge": context.bridge,
            })
        })
        .collect();
    serde_json::to_string_pretty(&json!({
        "current": current.map(|context| &context.name),
        "contexts": contexts,
    }))
    .unwrap_or_default()
}

/// What a switch says: the context that commands use now, the apps that
/// stay with another one, and the MCP bridge.
pub fn switched_lines(switched: &Switched) -> Vec<String> {
    let (name, address) = (&switched.name, &switched.base_url);
    if switched.already {
        return vec![format!("Commands use `{name}` (`{address}`) already.")];
    }
    let mut lines = vec![format!(
        "Commands now use `{name}` (`{address}`). Connected apps stay as they are."
    )];
    if !switched.elsewhere.is_empty() {
        let apps: Vec<String> = switched
            .elsewhere
            .iter()
            .map(|(label, context)| format!("{label} (`{context}`)"))
            .collect();
        let other = if switched.elsewhere.len() == 1 {
            "another context"
        } else {
            "other contexts"
        };
        lines.push(format!(
            "Still connected to {other}: {}.",
            sentence(&apps.iter().map(String::as_str).collect::<Vec<_>>())
        ));
    }
    if switched.bridge_stopped {
        lines.push(format!(
            "The MCP bridge is not linked to `{name}`, so it is stopped. `archestra bridge start` links it."
        ));
    }
    lines
}

fn say_switched(switched: &Switched, terminal: &mut dyn Terminal) {
    for line in switched_lines(switched) {
        terminal.say(&line);
    }
    for warning in &switched.warnings {
        terminal.warn(warning);
    }
}

fn say_added(added: &Added, terminal: &mut dyn Terminal) {
    let (name, address) = (&added.name, &added.base_url);
    if added.already {
        terminal.say(&format!("`{address}` is the context `{name}` already."));
    } else {
        terminal.say(&format!("Added the context `{name}`."));
    }
    if added.current && !added.already {
        terminal.say(&format!("Commands now use `{name}` (`{address}`)."));
    }
    if let Some(reason) = &added.unanswered {
        terminal.warn(&format!(
            "It did not answer now ({}). It is checked when you connect it.",
            reason.trim_end_matches('.')
        ));
    }
}

fn say_removed(removed: &Removed, terminal: &mut dyn Terminal) {
    terminal.say(&format!("Removed the context `{}`.", removed.name));
    match &removed.device {
        Some(DeviceRemoval::Removed) => terminal.say("Archestra unlinked this device."),
        Some(DeviceRemoval::Failed { reason, .. }) => terminal.warn(&format!(
            "Archestra did not unlink this device ({reason}). Unlink it by hand: {}/account/devices",
            removed.base_url
        )),
        Some(DeviceRemoval::NotSignedIn) | None => {}
    }
    for warning in &removed.warnings {
        terminal.warn(warning);
    }
}

// ---- A context file beside the program -----------------------------------

/// A run with no `--url` and no `--context` that finds a context file
/// beside the program (the first run of a download) takes its Archestra:
///
/// - no current context: it becomes the current one;
/// - the current context: nothing to say;
/// - another context, or an Archestra that is no context while another one
///   is current: commands use it from now on, with no question.
///
/// A file that cannot be used is one warning, and the run goes on as if it
/// were not there. Once its address is a context, the file goes.
pub fn take_download(
    home: &Path,
    program_folder: Option<&Path>,
    runtime: &Runtime,
    terminal: &mut dyn Terminal,
    bridge: &dyn BridgeControl,
) {
    let Some(path) = program_folder.and_then(context_file::find) else {
        return;
    };
    let refused = |terminal: &mut dyn Terminal, reason: String| {
        terminal.warn(
            &ContextError::File {
                path: path.clone(),
                reason,
            }
            .to_string(),
        );
    };
    let file = match context_file::read(&path) {
        Ok(file) => file,
        Err(reason) => return refused(terminal, reason),
    };
    // A file that cannot be written: the command says why it cannot go on.
    let Loaded::Ready(mut contexts) = load(home) else {
        return;
    };
    let current = contexts.current().cloned();
    // The person downloaded the program from this Archestra and started it:
    // once the deployment answers as the file names it, it is the one the
    // program came from, which automatic updates trust
    // ([`crate::update::trusted_source`]). A link never brings this file; a
    // file that is refused changes nothing. This trusts the file no more
    // than the setup does already: it makes the deployment the current
    // one with no question, and a connect to it runs the program it serves
    // when it needs a newer one. A check of the SHA-256 of this program
    // would prove nothing more: any Archestra can serve this same program.
    // The address of the context, which the file may name by another one of
    // its addresses: the updates ask the context's own.
    let came_from = |base_url: &str| {
        if let Err(error) = crate::update::save_archestra_url(home, base_url) {
            tracing::warn!(%error, "the address of the download is not saved");
        }
    };
    let manifest = match Remote::new(&file.base_url) {
        Ok(remote) => runtime.block_on(verified_manifest(&remote, Some(&file))),
        Err(error) => Err(ContextError::Address(error.to_string())),
    };
    let manifest = match manifest {
        Ok(manifest) => manifest,
        Err(ContextError::Address(reason)) => return refused(terminal, reason),
        Err(error) => return refused(terminal, error.to_string()),
    };
    // The file's address is a context, or another address of one.
    let known = contexts
        .by_address(&file.base_url)
        .or_else(|| {
            manifest
                .deployment_id
                .as_deref()
                .and_then(|id| contexts.by_deployment(id))
        })
        .map(|context| context.id.clone());
    if let Some(id) = known.as_deref()
        && known == contexts.current
    {
        if let Some(context) = contexts.by_id(id) {
            came_from(&context.base_url);
        }
        context_file::delete(&path);
        return;
    }
    // The person downloaded the program from this Archestra a moment ago:
    // it is used from now on, with no question.
    let host = host_of(&file.base_url);
    // A deployment of a newer release line than this program's is not
    // switched to. The file stays, for the program that can.
    if let Err(newer) = line::admit(&mut contexts, &manifest) {
        let update = format!("--url {}", shell_word(&file.base_url));
        terminal.warn(&line::refusal(&host, &update, &newer));
        return;
    }
    let id = known.unwrap_or_else(|| contexts.add(&file.base_url, None));
    if contexts
        .by_id(&id)
        .is_some_and(|context| same_address(&context.base_url, &file.base_url))
    {
        super::fill_from(&mut contexts, &id, &manifest);
    }
    let source = contexts.by_id(&id).map(|context| context.base_url.clone());
    match switch(home, &mut contexts, &id, bridge, BridgeStart::Connect) {
        Ok(switched) => {
            if let Some(source) = &source {
                came_from(source);
            }
            if current.is_none() {
                terminal.say(&format!("Using the Archestra at `{host}`."));
                for warning in &switched.warnings {
                    terminal.warn(warning);
                }
            } else {
                say_switched(&switched, terminal);
            }
            context_file::delete(&path);
        }
        Err(error) => terminal.warn(&error.to_string()),
    }
}

// ---- The context of `bridge start` -----------------------------------------

/// The config file of a `bridge start` with no `--config`, and what is kept
/// once the MCP bridge is signed in there.
#[derive(Debug)]
pub struct BridgeTarget {
    pub config_path: PathBuf,
    /// The address that the sign-in uses when the config file is not there.
    /// `None`: the device is linked there already.
    pub url: Option<String>,
    /// The contexts as they are after the start: the target is the context
    /// `id`, with its config file. `None`: nothing changes.
    after: Option<(Contexts, String)>,
}

/// Which config file `bridge start` uses with no `--config`:
///
/// - no `--url`: the current context's. A current context that is not
///   linked yet is linked now, as `--url` of its address does. With no
///   context, there is nothing to link to.
/// - `--url` of the current context, or of the first one: its config file,
///   a new one for a context with no link. The first link of a computer
///   has the config file of before contexts.
/// - `--url` of another Archestra: that context's (added first). Once it is
///   signed in, it becomes the current one, as `context use` does.
///
/// `--context <name>` is `--url` of that context's address.
pub fn bridge_target(home: &Path, url: Option<&str>) -> Result<BridgeTarget, ContextError> {
    let mut contexts = load(home).ready()?;
    let url = match url {
        Some(url) => url.to_owned(),
        None => {
            let current = super::current_of(&contexts)?;
            if let Some(config_path) = current
                .bridge_config_path(home)
                .filter(|path| path.is_file())
            {
                return Ok(BridgeTarget {
                    config_path,
                    url: None,
                    after: None,
                });
            }
            current.base_url.clone()
        }
    };
    let url = url.as_str();
    if !is_secure_base_url(&normalize_base_url(url)) {
        return Err(ContextError::Address(format!(
            "{url} is not an address archestra can use. It must start with https:// (http:// works only for this computer)"
        )));
    }
    let id = contexts.ensure(&origin_of(url));
    let config_path = give_bridge_config(home, &mut contexts, &id);
    Ok(BridgeTarget {
        config_path,
        url: Some(url.to_owned()),
        after: Some((contexts, id)),
    })
}

/// The config file of the MCP bridge of the context `id`, which it gets
/// when it has none (only in `contexts`: the caller saves them). The first
/// link of a computer has the config file of before contexts, as on a
/// computer with one Archestra: a program of before contexts finds it
/// there.
pub(crate) fn give_bridge_config(home: &Path, contexts: &mut Contexts, id: &str) -> PathBuf {
    let first_link = !layout::bridge_config_path(home).exists()
        && contexts
            .contexts
            .iter()
            .all(|context| context.bridge_config.is_none());
    let context = contexts.by_id_mut(id).expect("the context of the address");
    if context.bridge_config.is_none() {
        context.bridge_config = Some(if first_link {
            LEGACY_BRIDGE_CONFIG.to_owned()
        } else {
            context.new_bridge_config()
        });
    }
    context
        .bridge_config_path(home)
        .expect("the config file of the context")
}

/// `bridge start --url` (or `--context`) of another Archestra than the
/// current one is a switch, which this program makes only to a deployment
/// of its own release line or of an older one ([`line`]): by what that
/// one says of its release version now, else by what its context last
/// heard. Before the sign-in: nothing changed yet.
pub fn admit_bridge_switch(home: &Path, url: &str, runtime: &Runtime) -> Result<(), ContextError> {
    let Loaded::Ready(mut contexts) = load(home) else {
        return Ok(());
    };
    // The current context is no switch. With none current, the start makes
    // its deployment the current one: that is a switch.
    if contexts
        .current()
        .is_some_and(|current| same_address(&current.base_url, url))
    {
        return Ok(());
    }
    let target = contexts.by_address(url).cloned();
    let asked = Remote::new(url)
        .ok()
        .and_then(|remote| runtime.block_on(manifest::fetch(&remote)).ok());
    let verdict = match &asked {
        Some(manifest) => {
            if line::note(&mut contexts, manifest) {
                save(home, &contexts).map_err(ContextError::Write)?;
            }
            line::check(&contexts, manifest.platform_version.as_deref())
        }
        None => line::check(
            &contexts,
            target
                .as_ref()
                .and_then(|target| target.platform_version.as_deref()),
        ),
    };
    verdict.map_err(|newer| {
        let (name, update) = match &target {
            Some(target) => (
                target.name.clone(),
                format!("--context {}", shell_word(&target.name)),
            ),
            None => (host_of(url), format!("--url {}", shell_word(url))),
        };
        ContextError::NewerLine(line::refusal(&name, &update, &newer))
    })
}

/// After the sign-in and the sync of `bridge start`: the context keeps its
/// config file, and it is the connected one: the MCP bridge runs only with
/// the connected deployment. Another context before it gives its MCP bridge
/// up, as with `context use`; this start then starts the new one. A start
/// by the OS (`by_person` is false) changes no context. `Some`: it
/// switched.
pub fn bridge_started(
    home: &Path,
    target: BridgeTarget,
    bridge: &dyn BridgeControl,
    by_person: bool,
) -> Result<Option<Switched>, ContextError> {
    let Some((mut contexts, id)) = target.after else {
        // The current context, linked before. Disconnected: this start
        // connects it.
        if by_person
            && let Loaded::Ready(mut contexts) = load(home)
            && contexts.disconnected
        {
            contexts.disconnected = false;
            save(home, &contexts).map_err(ContextError::Write)?;
        }
        return Ok(None);
    };
    match contexts.current.clone() {
        Some(current) if current != id => {
            switch(home, &mut contexts, &id, bridge, BridgeStart::Caller).map(Some)
        }
        _ => {
            contexts.current = Some(id);
            contexts.disconnected = false;
            save(home, &contexts).map_err(ContextError::Write)?;
            Ok(None)
        }
    }
}

/// What `bridge start` says after a switch to another context.
pub fn bridge_switched_line(switched: &Switched) -> String {
    format!("Switched to the context `{}`.", switched.name)
}
