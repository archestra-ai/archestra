//! `archestra startup-check`: what the shell function of a connected app
//! asks at each launch. `archestra connect` writes that function into the
//! shell profiles (part `launch` of the app's plan), with a descriptor of
//! what to check next to it.
//!
//! ```text
//! archestra startup-check run <app> --shell <sh|powershell> --protocol 1 [--tty] -- <app arguments…>
//! archestra startup-check after-exit <app> --shell <sh|powershell> --protocol 1 -- <app arguments…>
//! ```
//!
//! `run` checks that the deployment answers for each connected part, offers
//! a disconnect when it does not, keeps the managed instructions current and
//! answers which arguments to add ([`answer`]). The function then starts
//! the app itself: a check that fails or is missing never stops the app.
//! `after-exit` brings the skills marketplace up to date once a day.
//!
//! Nothing here writes to stdout but the answer: the interactive screen
//! draws on the terminal device.

pub mod answer;
pub mod catalog;
pub mod connection;
pub mod descriptor;
pub mod health;
pub mod instructions;
pub mod prompt;
pub mod refresh;
pub mod screen;

use std::collections::BTreeSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;

use answer::Answer;
use descriptor::{Descriptor, Permissions, Resource};
use health::Health;

/// The protocol between the shell function and this program. A newer
/// program keeps answering protocol 1 while such functions can be in a
/// profile; a later function asks for protocol 2.
pub const PROTOCOL: u32 = 1;

/// The apps this program has a startup check for.
pub const APPS: &[&str] = &["claude-code", "codex"];

/// How the answer is written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shell {
    Sh,
    PowerShell,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Run,
    AfterExit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Invocation {
    pub action: Action,
    pub app: String,
    pub shell: Shell,
    /// The function saw a terminal on stdin and stdout.
    pub tty: bool,
    /// The arguments the user gave the app.
    pub app_arguments: Vec<String>,
}

/// Reads the words after `startup-check`. Anything unknown is a usage
/// error: the function then starts the app plainly.
pub fn parse(words: impl IntoIterator<Item = String>) -> Option<Invocation> {
    let mut words = words.into_iter();
    let action = match words.next()?.as_str() {
        "run" => Action::Run,
        "after-exit" => Action::AfterExit,
        _ => return None,
    };
    let app = words.next()?;
    if !APPS.contains(&app.as_str()) {
        return None;
    }
    let (mut shell, mut protocol, mut tty) = (None, None, false);
    let mut app_arguments = Vec::new();
    while let Some(word) = words.next() {
        match word.as_str() {
            "--shell" => {
                shell = match words.next()?.as_str() {
                    "sh" => Some(Shell::Sh),
                    "powershell" => Some(Shell::PowerShell),
                    _ => return None,
                }
            }
            "--protocol" => protocol = words.next()?.parse::<u32>().ok(),
            "--tty" if action == Action::Run => tty = true,
            "--" => {
                app_arguments.extend(words.by_ref());
                break;
            }
            _ => return None,
        }
    }
    (protocol == Some(PROTOCOL)).then_some(())?;
    Some(Invocation {
        action,
        app,
        shell: shell?,
        tty,
        app_arguments,
    })
}

/// What the check needs from the app's connection on this computer: the
/// parts its receipt still holds, and the engine's disconnects. The screen
/// runs a disconnect on its own thread while it animates.
pub trait Connection: Send {
    /// The `part` values of the receipt's undo entries. None: this program
    /// did not connect the app (no receipt, or one it cannot read).
    fn connected_parts(&self) -> Option<BTreeSet<String>>;
    /// `archestra disconnect <app>`: the app's sign-out from the MCP
    /// gateway, the receipt's undo, the check's own files, and the revoke in
    /// Archestra. `Ok`: the notes a person should read (a sign-out that did
    /// not finish).
    fn disconnect_app(&mut self) -> Result<Vec<String>, String>;
    /// The engine's disconnect of these parts. The receipt keeps the rest.
    /// When the Tools part goes, the app is signed out first. `Ok`: the
    /// notes, as for [`Connection::disconnect_app`].
    fn disconnect_parts(&mut self, parts: &[&str]) -> Result<Vec<String>, String>;
    /// Moves the permission rules the receipt owns from the old tool prefix
    /// to the new one, and records the new prefix in the receipt and the
    /// descriptor. Skips when another run holds the app's lock. `true`:
    /// something changed.
    fn sync_tool_prefix(&mut self, permissions: &Permissions, old: &str, new: &str) -> bool;
    /// The addresses that the setup's marketplaces are registered at, for
    /// the setting of git that the refresh gives its commands
    /// ([`crate::connect::git_credentials`]).
    fn marketplace_addresses(&self) -> Vec<String> {
        Vec::new()
    }
    /// The setup's LLM proxy is the Bedrock one. Its disconnect then leaves
    /// a note: a Bedrock key the person set in their own shell stays.
    fn proxy_is_bedrock(&self) -> bool {
        false
    }
    /// Takes out what an earlier version of this program left of a setup
    /// from before receipts, and that keeps the app from starting. Skips
    /// when another run holds the app's lock.
    fn sweep_leftovers(&mut self) {}
}

/// The interactive check, drawn on the terminal device.
pub trait Screen {
    /// None: the terminal device cannot be used, so the check runs as when
    /// no person is at the terminal.
    fn show(&mut self, view: ScreenView<'_>, connection: &mut dyn Connection) -> Option<ScreenEnd>;
}

/// What the screen shows and asks.
pub struct ScreenView<'a> {
    pub descriptor: &'a Descriptor,
    /// The connected resources, in the order shown.
    pub resources: Vec<&'a Resource>,
    pub health_url: Option<reqwest::Url>,
    pub client: &'a reqwest::Client,
    pub runtime: &'a tokio::runtime::Handle,
}

/// How the screen ended.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScreenEnd {
    /// The last health answer. None: nothing answered, or the check was
    /// skipped before an answer came.
    pub health: Option<Health>,
    /// The person skipped the check (Space or `n` during the wait).
    pub skipped: bool,
    /// The whole app was disconnected: it starts plainly.
    pub app_disconnected: bool,
    /// What the person still does by hand after a disconnect on the
    /// screen. These lines stay on the normal screen.
    pub notes: Vec<String>,
}

/// Where the check of an app finds its files, and what the environment
/// says.
#[derive(Debug, Clone)]
pub struct Context {
    pub archestra_dir: PathBuf,
    /// The app's switch is `0` (`ARCHESTRA_CLAUDE_GUARD`,
    /// `ARCHESTRA_CODEX_GUARD`): no health check and no screen (as with the
    /// startup guard). The instructions and their argument stay.
    pub health_check_off: bool,
    /// Codex's folder: `CODEX_HOME` when set and not empty, else
    /// `{home}/.codex`.
    pub codex_home: PathBuf,
}

impl Context {
    pub fn from_env(home: &Path, app: &str) -> Self {
        Self::new(home, app, |name| std::env::var_os(name))
    }

    /// The context of `app`, with `variable` for the environment.
    pub fn new(
        home: &Path,
        app: &str,
        variable: impl Fn(&str) -> Option<std::ffi::OsString>,
    ) -> Self {
        Self {
            archestra_dir: crate::layout::archestra_dir(home),
            health_check_off: health_switch(app)
                .and_then(&variable)
                .is_some_and(|value| value == "0"),
            codex_home: variable("CODEX_HOME")
                .filter(|value| !value.is_empty())
                .map_or_else(|| home.join(".codex"), PathBuf::from),
        }
    }
}

/// The variable that turns the health check of an app off.
pub fn health_switch(app: &str) -> Option<&'static str> {
    match app {
        "claude-code" => Some("ARCHESTRA_CLAUDE_GUARD"),
        "codex" => Some("ARCHESTRA_CODEX_GUARD"),
        _ => None,
    }
}

/// Runs the sub-command and writes the answer. Exit 2 for a usage error,
/// with nothing on stdout. `context`: the [`Context`] of an app.
pub fn main(
    words: impl IntoIterator<Item = String>,
    context: impl FnOnce(&str) -> Context,
    open: impl FnOnce(&str) -> Option<Box<dyn Connection>>,
    screen: &mut dyn Screen,
) -> ExitCode {
    let Some(invocation) = parse(words) else {
        return ExitCode::from(2);
    };
    let context = &context(&invocation.app);
    match invocation.action {
        Action::Run => {
            let answer = match open(&invocation.app) {
                Some(mut connection) => {
                    // Before anything starts the app, the check's own
                    // calls of it too: with such a leftover it does not
                    // start.
                    connection.sweep_leftovers();
                    check(&invocation, context, connection.as_mut(), screen)
                }
                None => Answer::start_plainly(),
            };
            let mut stdout = std::io::stdout().lock();
            let _ = match invocation.shell {
                Shell::Sh => stdout.write_all(&answer.sh_records()),
                Shell::PowerShell => stdout.write_all(answer.powershell_line().as_bytes()),
            };
            let _ = stdout.flush();
        }
        Action::AfterExit => {
            if let Some(connection) = open(&invocation.app) {
                after_exit(&invocation, context, connection.as_ref());
            }
        }
    }
    ExitCode::SUCCESS
}

/// `startup-check run`: the answer for this launch. It always starts the app.
pub fn check(
    invocation: &Invocation,
    context: &Context,
    connection: &mut dyn Connection,
    screen: &mut dyn Screen,
) -> Answer {
    check_with(
        invocation,
        context,
        connection,
        screen,
        Arc::new(catalog::run_program),
    )
}

/// [`check`], with `models` to start the app for its model catalog.
pub fn check_with(
    invocation: &Invocation,
    context: &Context,
    connection: &mut dyn Connection,
    screen: &mut dyn Screen,
    models: Arc<catalog::Runner>,
) -> Answer {
    let Some(descriptor) = descriptor::load(&context.archestra_dir, &invocation.app) else {
        return Answer::start_plainly();
    };
    let arguments = &invocation.app_arguments;
    if arguments
        .first()
        .is_some_and(|first| descriptor.utility_subcommands.contains(first))
    {
        return Answer::start_plainly();
    }
    let Some(parts) = connection.connected_parts() else {
        return Answer::start_plainly();
    };
    if descriptor.quiet {
        return quiet_answer(&descriptor, &parts, context, invocation, &*models);
    }
    let resources: Vec<&Resource> = descriptor
        .resources
        .iter()
        .filter(|resource| parts.contains(&resource.part))
        .collect();
    if resources.is_empty() {
        return Answer::start_plainly();
    }
    let interactive = invocation.tty
        && !arguments
            .iter()
            .any(|argument| descriptor.non_interactive_args.contains(argument));
    let tools_connected = parts.contains("tools");
    let prompt_file = descriptor::prompt_path(&context.archestra_dir, &invocation.app);

    // The model catalog for direct tool calls is built while the check runs.
    let catalog_task = (descriptor.direct_tools && parts.contains("proxy")).then(|| {
        let command = descriptor.command().to_owned();
        let file = descriptor::model_catalog_path(&context.archestra_dir, &invocation.app);
        std::thread::spawn(move || {
            catalog::ensure(&*models, &command, &file, std::time::SystemTime::now())
        })
    });

    let Ok(runtime) = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
    else {
        return Answer::start_plainly();
    };
    let Some(client) = health::client() else {
        return Answer::start_plainly();
    };

    // The instructions come in while the check runs. Their file is written
    // after the screen, and only while the gateway is still connected.
    let instructions = descriptor
        .instructions
        .clone()
        .filter(|_| tools_connected)
        .map(|source| {
            let client = client.clone();
            runtime.spawn(async move { instructions::ask(&client, &source).await })
        });

    let health_url = health::health_url(&descriptor.origin, &resources);
    let mut answer = Answer::start_plainly();
    let mut health = None;
    let mut checked = false;

    if !context.health_check_off {
        let shown = interactive
            .then(|| {
                let view = ScreenView {
                    descriptor: &descriptor,
                    resources: resources.clone(),
                    health_url: health_url.clone(),
                    client: &client,
                    runtime: runtime.handle(),
                };
                screen.show(view, connection)
            })
            .flatten();
        match shown {
            Some(end) if end.app_disconnected => {
                if let Some(task) = instructions {
                    task.abort();
                }
                return Answer::start_plainly();
            }
            Some(end) => {
                checked = !end.skipped;
                health = end.health;
            }
            None => {
                health = health_url
                    .clone()
                    .and_then(|url| runtime.block_on(health::fetch(&client, url)));
                answer.messages = warnings(&descriptor, &resources, health.as_ref());
                checked = true;
            }
        }
    }

    // A person can have disconnected the gateway on the screen: its
    // instructions then went with it, and must not come back.
    let parts_now = connection.connected_parts().unwrap_or_default();
    let still_tools = parts_now.contains("tools");
    if let Some(task) = instructions {
        if still_tools {
            if let Ok(outcome) = runtime.block_on(task) {
                instructions::apply(&outcome, &prompt_file);
            }
        } else {
            task.abort();
        }
    }

    // The gateway moved its tools to another prefix: the rules follow.
    if checked
        && still_tools
        && let (Some(health), Some(permissions), Some(old)) = (
            health.as_ref(),
            descriptor.permissions.as_ref(),
            descriptor.tool_prefix.as_deref(),
        )
        && let Some(new) = health.tool_prefix()
        && new != old
        && !resources
            .iter()
            .any(|resource| resource.part == "tools" && health.is_down(resource))
    {
        connection.sync_tool_prefix(permissions, old, new);
    }

    // Direct tool calls while the proxy is still connected. A catalog not
    // built in time only leaves out its own argument.
    if let Some(task) = catalog_task
        && parts_now.contains("proxy")
    {
        let file = task.join().ok().flatten();
        answer
            .prepend
            .extend(catalog::direct_tool_arguments(file.as_deref()));
    }

    if still_tools
        && let Some(rules) = descriptor.prompt.as_ref()
        && let Some(pair) =
            prompt::prompt_arguments(rules, arguments, &prompt_file, &context.codex_home)
    {
        answer.prepend.extend(pair);
    }
    answer
}

/// The launch of a quiet setup ([`Descriptor::quiet`]): nothing on the
/// screen and no call to the deployment. With the LLM proxy connected and
/// `direct_tools`, the app starts with the arguments that make it call each
/// tool itself, and with the model catalog when one is built. The one call
/// it makes is to the gateway, on a launch with no person at the terminal
/// ([`unattended_gateway_arguments`]).
fn quiet_answer(
    descriptor: &descriptor::Descriptor,
    parts: &std::collections::BTreeSet<String>,
    context: &Context,
    invocation: &Invocation,
    models: &catalog::Runner,
) -> Answer {
    let mut answer = Answer::start_plainly();
    if descriptor.direct_tools && parts.contains("proxy") {
        let file = descriptor::model_catalog_path(&context.archestra_dir, &invocation.app);
        let catalog = catalog::ensure(
            models,
            descriptor.command(),
            &file,
            std::time::SystemTime::now(),
        );
        answer
            .prepend
            .extend(catalog::direct_tool_arguments(catalog.as_deref()));
    }
    if parts.contains("tools") {
        answer.prepend.extend(unattended_gateway_arguments(
            descriptor,
            &invocation.app_arguments,
            context,
        ));
    }
    answer
}

/// The arguments that make the gateway required on a launch with no person
/// at the terminal ([`descriptor::UnattendedGateway`]). None when a person
/// starts a session, when Codex's config no longer has the gateway, or when
/// the gateway does not answer.
fn unattended_gateway_arguments(
    descriptor: &Descriptor,
    arguments: &[String],
    context: &Context,
) -> Vec<String> {
    let Some(gateway) = &descriptor.unattended_gateway else {
        return Vec::new();
    };
    let unattended = arguments
        .iter()
        .take_while(|argument| argument.as_str() != "--")
        .any(|argument| descriptor.non_interactive_args.contains(argument));
    let configured = std::fs::read_to_string(context.codex_home.join("config.toml"))
        .is_ok_and(|text| text.lines().any(|line| line == gateway.config_line));
    if !unattended || !configured {
        return Vec::new();
    }
    let answers = || {
        let url = reqwest::Url::parse(&gateway.url).ok()?;
        let client = health::client()?;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .ok()?;
        runtime
            .block_on(health::answers(&client, url))
            .then_some(())
    };
    if answers().is_none() {
        return Vec::new();
    }
    gateway.arguments.clone()
}

/// The lines for stderr when no person is at the terminal.
pub fn warnings(
    descriptor: &Descriptor,
    resources: &[&Resource],
    health: Option<&Health>,
) -> Vec<String> {
    let command = descriptor.command();
    let mut lines = Vec::new();
    if health.is_none() {
        lines.extend(unreachable_lines(descriptor));
    }
    for resource in resources {
        if health.is_none_or(|health| health.is_down(resource)) {
            lines.push(format!(
                "archestra: failed to connect to {} — {command} is configured to use it and may fail. Disconnect it from the {} /connection page, or run {command} interactively to be offered a disconnect.",
                resource.fail_name, screen::PRODUCT_NAME
            ));
        }
    }
    lines
}

/// Today's four lines when the deployment did not answer.
pub fn unreachable_lines(descriptor: &Descriptor) -> [String; 4] {
    let (app, label, command) = (
        screen::PRODUCT_NAME,
        &descriptor.label,
        descriptor.command(),
    );
    [
        format!("{app} is unreachable at {}.", descriptor.origin),
        format!("{label} is still connected to {app}, so it can report a connection error."),
        format!(
            "Check that {app} is running and that your network or VPN reaches it, then start {command} again."
        ),
        format!("To disconnect instead, start {command} in a terminal and press Enter when asked."),
    ]
}

/// `startup-check after-exit`: the marketplace refresh, once a day.
pub fn after_exit(invocation: &Invocation, context: &Context, connection: &dyn Connection) {
    if let Some(due) = refresh_due(invocation, context, connection, refresh::now_seconds()) {
        let program = crate::bridge::command_line::program(&due.command);
        refresh::run(
            &program,
            &due.refresh,
            &connection.marketplace_addresses(),
            &due.stamp,
            refresh::REFRESH_TIMEOUT,
        );
    }
}

/// A marketplace refresh to run now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DueRefresh {
    pub command: String,
    pub refresh: descriptor::Refresh,
    pub stamp: PathBuf,
}

/// The refresh runs when the setup has skills or plugins, the launch had a
/// person at it (no `-p`), and the last one is a day old.
pub fn refresh_due(
    invocation: &Invocation,
    context: &Context,
    connection: &dyn Connection,
    now: u64,
) -> Option<DueRefresh> {
    let descriptor = descriptor::load(&context.archestra_dir, &invocation.app)?;
    let refresh = descriptor.refresh.clone()?;
    let parts = connection.connected_parts()?;
    if !parts.contains("skills") && !parts.contains("plugins") {
        return None;
    }
    if invocation
        .app_arguments
        .iter()
        .any(|argument| descriptor.non_interactive_args.contains(argument))
    {
        return None;
    }
    let stamp = descriptor::refresh_stamp_path(&context.archestra_dir, &invocation.app);
    refresh::is_due(&stamp, now).then(|| DueRefresh {
        command: descriptor.command().to_owned(),
        refresh,
        stamp,
    })
}

#[cfg(test)]
mod tests;
