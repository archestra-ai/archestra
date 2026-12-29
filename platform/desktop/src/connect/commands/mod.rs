//! `archestra connect` and `archestra disconnect`: what the two commands
//! say, ask and do around the engine.
//!
//! - [`connect`] asks a deployment for the apps it offers, shows which are
//!   on this computer and how each is connected, lets the user choose, gets
//!   one approval for all of them, and then sets the apps up one after
//!   another. Each app is all or nothing ([`super::transaction`]).
//! - [`disconnect`] takes the setups off this computer again. It needs no
//!   deployment: every receipt names its own.
//! - [`setup`] does what a first connect does before the apps: the program,
//!   the `archestra://` links and the Archestra of the download.
//!
//! A command talks to the person through [`Terminal`] and reaches the rest
//! of the computer through [`System`], so a test can stand in for both.
//!
//! A build with the Cargo feature `dev-commands` also has [`dev`]: a plan
//! file on the home folder with no deployment, for tests.

mod account;
mod connecting;
#[cfg(feature = "dev-commands")]
pub mod dev;
mod disconnecting;
mod moving;
mod setting_up;
mod signing_in;
mod system;

use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub(crate) use account::apps_of_grant;
pub use account::{
    GatewayArgs, LLM_PROXY_VARIABLE, LogoutArgs, PartsArgs, RunAppArgs, TokenArgs, TokenFor,
    TokenFormat, logout, mcp_gateway, parts, run_without_llm_proxy, token,
};
pub use connecting::{LeftOut, PRESS_CONNECT, RUN_NOT_TAKEN, connect, connect_app};
pub use disconnecting::{disconnect, disconnect_all, disconnect_app, end_what_contexts_remember};
pub use moving::{NOT_PUT_BACK, PUT_BACK};
pub use moving::{connect_context, disconnect_context};
pub(crate) use setting_up::hand_to_started_tray;
pub use setting_up::{
    SET_UP, SET_UP_IN_TRAY, SET_UP_PRESS_CONNECT, SET_UP_RUN_CONNECT, opened_by_double_click,
    setup, started_without_terminal,
};
pub use system::ThisComputer;
use tokio::runtime::Runtime;

use super::Options;
use super::apps::{self, APPS};
use super::cancel::CancelRequest;
use super::command::{CommandEnv, CommandRunner, Limited};
use super::install::Installed;
use super::journal::{self, JournalMode};
use super::manifest::Manifest;
use super::paths::Environment;
use super::pending::{self, PendingRevoke};
use super::plan::Part;
use super::progress::Progress;
use super::receipt;
use super::remembered;
use super::remote::{Outcome, Remote};
use super::terminal::Terminal;
use super::transaction::{Engine, Recovery};
use crate::contexts::BridgeControl;
use crate::links::register::Registered;

/// `archestra connect [<app>] [options]`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ConnectArgs {
    /// One app, with no checklist.
    pub app: Option<String>,
    /// The address of the deployment, for this run.
    pub url: Option<String>,
    /// The context of the run, when it is not the current one: by its
    /// name (`--context`).
    pub context: Option<String>,
    /// The context of the run, by the host of its deployment (`--host`).
    pub host: Option<String>,
    /// Accept the default ticks, or the named app, and ask nothing.
    pub yes: bool,
    /// Print the statuses and stop.
    pub list: bool,
    /// With `list`: as JSON.
    pub json: bool,
    /// Print the approval address; do not open the browser.
    pub no_open: bool,
    /// `archestra login --setup-code`: from the login command copied from
    /// Archestra. It is the approval of this computer's sign-in: no browser
    /// opens. Sent only when the run signs in.
    pub setup_code: Option<String>,
    /// Leave out the sign-in to the MCP gateway.
    pub no_sign_in: bool,
    /// Only the sign-in of the named app, which is set up.
    pub sign_in: bool,
    /// One JSON object per line on stdout ([`super::events`]).
    pub events: bool,
    /// The connect run of a link or a download (`--run`, not in the help):
    /// the run takes it, and with no app the app is the one it names.
    pub run: Option<String>,
    /// Every installed client that the deployment offers and that is not
    /// connected, as one operation.
    pub all: bool,
    /// Every client that is connected or remembered gets its fresh setup,
    /// as one operation, with no approval.
    pub again: bool,
    /// The line `cancel` on stdin asks the run to cancel
    /// (`--cancel-on-stdin`, for the tray icon; not in the help).
    pub cancel_on_stdin: bool,
    /// `--part`, with one app: turn these parts of its setup on, and keep
    /// the others as they are. A part the setup does not have needs the
    /// approval, which starts from the parts the app has, with these.
    pub parts: Vec<Part>,
    /// `archestra login`: every app that the deployment can set up, each
    /// through the one approval, which signs this computer in.
    pub login: bool,
    /// `--grant-only` (the tray icon's connect of a new app): only with the
    /// sign-in of this computer. A run that would need an approval in the
    /// browser fails instead.
    pub grant_only: bool,
    /// `--unattended` (the tray icon's own connect of an app that waits;
    /// not in the help): no person asked for the run. A step that would
    /// open a page in the browser (the sign-in to Claude of Claude Desktop)
    /// or close an app that runs fails instead, and says why. A sign-in to
    /// the MCP gateway is left for the person, as with `--no-sign-in`.
    pub unattended: bool,
}

/// `archestra disconnect [<app>] [options]`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct DisconnectArgs {
    pub app: Option<String>,
    pub yes: bool,
    pub list: bool,
    pub json: bool,
    /// One JSON object per line on stdout ([`super::events`]).
    pub events: bool,
    /// Every client of the connected deployment, as one operation.
    pub all: bool,
    /// End the setups for good: sign the apps out, revoke the setups, and
    /// delete what the contexts remember of the apps.
    pub forget: bool,
    /// The line `cancel` on stdin asks the run to cancel
    /// (`--cancel-on-stdin`, for the tray icon; not in the help).
    pub cancel_on_stdin: bool,
    /// `--part`, with one app: take only these parts of its setup off this
    /// computer, and keep them off at its next connects. The last part that
    /// connects the app to Archestra disconnects the app.
    pub parts: Vec<Part>,
}

/// How a command ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Exit {
    /// Every chosen app succeeded, or there was nothing to do.
    Done,
    /// At least one app failed.
    Failed,
    /// The command line asks for something this run cannot do.
    Usage,
}

impl Exit {
    pub fn code(self) -> u8 {
        match self {
            Self::Done => 0,
            Self::Failed => 1,
            Self::Usage => 2,
        }
    }
}

/// What a command runs with.
pub struct Host<'a> {
    pub env: &'a Environment,
    pub runner: &'a dyn CommandRunner,
    /// Where the lines of the engine go.
    pub progress: &'a dyn Progress,
    pub terminal: &'a mut dyn Terminal,
    pub system: &'a dyn System,
    pub options: Options,
}

/// What a command needs of the computer besides files and the apps' own
/// commands.
pub trait System {
    /// The name of this computer in Archestra.
    fn device_name(&self) -> String;
    /// The folder of this program's own file, where a download puts its
    /// context file ([`crate::contexts::context_file`]). `None`: unknown.
    fn program_folder(&self) -> Option<PathBuf>;
    /// The MCP bridge, which follows the current context.
    fn bridge(&self) -> &dyn BridgeControl;
    /// Opens a page in the browser. `false`: it could not.
    fn open_url(&self, url: &str) -> bool;
    /// Puts this program into `~/.archestra/bin` ([`super::install`]).
    /// `by_double_click`: a person opened it from the desktop. The
    /// downloaded app of macOS then replaces whatever program is there, a
    /// newer version too.
    fn install_program(&self, home: &Path, by_double_click: bool) -> io::Result<Installed>;
    /// Gets the program the deployment serves, installs it, and runs it
    /// with the arguments of this run. The exit code of that run, or why it
    /// could not be done. The newer program hears the person's cancel
    /// (`cancel`) as this one would. `None`: the cancel came before the
    /// newer program started, and it did not start.
    fn update_program(
        &self,
        remote: &Remote,
        manifest: &Manifest,
        home: &Path,
        cancel: &CancelRequest,
    ) -> Result<Option<u8>, String>;
    /// Runs a program in this terminal, for a sign-in that asks the person.
    /// `true`: it ended well.
    fn run_in_terminal(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
    ) -> io::Result<bool>;
    /// Runs a sign-in with no person to type and no window
    /// ([`super::command::run_limited`]): in a pseudo-terminal that no one
    /// sees when `terminal`, else with no terminal. Each line it prints goes
    /// to `line`. It ends after `limit`, when the run is asked to cancel
    /// (`cancel`), and with this run.
    #[allow(clippy::too_many_arguments)]
    fn run_captured(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
        limit: Duration,
        terminal: bool,
        cancel: &CancelRequest,
        line: &mut dyn FnMut(&str),
    ) -> io::Result<Limited>;
    /// Makes the OS open `archestra://` links with the program in
    /// `~/.archestra/bin`, or with this one while none is there
    /// ([`crate::links::register`]).
    fn register_links(&self, home: &Path) -> Result<Registered, String>;
    /// Hands a link to the tray icon that runs ([`crate::tray`]). `false`:
    /// none runs, or it did not take the link.
    fn hand_to_tray(&self, home: &Path, link: &str) -> bool;
    /// Starts the tray icon in the background; one that runs stays.
    /// `after_setup`: it shows the notification of a setup. `false`: it did
    /// not start, or this system has none.
    fn start_tray(&self, home: &Path, after_setup: bool) -> bool;
    /// A link that the OS gave a run with no terminal, where no tray icon
    /// took it: on Linux this run follows it with the dialogs and the
    /// notifications of the desktop, or opens a terminal window with it
    /// where nothing else can ask ([`crate::tray::follow_without_terminal`]).
    /// `false`: neither, or another system.
    fn follow_without_terminal(&self, home: &Path, link: &str) -> bool;
    /// The addresses this computer keeps of where the program file that
    /// runs was downloaded from ([`crate::links::download`]). None for the
    /// program in `~/.archestra/bin`: a copy keeps the record of the file
    /// it was copied from.
    fn download_record(&self, home: &Path) -> Vec<String>;
    /// After a setup by double-click started the tray icon. On macOS the
    /// downloaded app that runs goes to the Trash when the person put it
    /// among the apps (`/Applications`): the tray icon runs from the app of
    /// this user in `~/Applications`, and the list of the apps would show
    /// Archestra twice. A download that is elsewhere stays, and so does
    /// every download on the other systems. A failure is a line in the log:
    /// the computer is set up either way.
    fn trash_download(&self, home: &Path);
}

/// A run that ends early, with a line for the person.
struct Stop {
    exit: Exit,
    text: String,
}

fn usage(text: impl Into<String>) -> Stop {
    Stop {
        exit: Exit::Usage,
        text: text.into(),
    }
}

fn failed(text: impl ToString) -> Stop {
    Stop {
        exit: Exit::Failed,
        text: text.to_string(),
    }
}

fn runtime() -> Result<Runtime, Stop> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| failed(format!("archestra could not start: {error}")))
}

/// The ids and names of the apps, for a command line that names none of
/// them.
fn unknown_app(id: &str) -> Stop {
    let known: Vec<String> = APPS
        .iter()
        .map(|app| format!("  {:<16}{}", app.id, app.label))
        .collect();
    usage(format!(
        "archestra does not know the app \"{id}\". The apps are:\n{}",
        known.join("\n")
    ))
}

use crate::contexts::host_of;

/// The names of a list, as a person writes them: "A", "A and B",
/// "A, B and C".
fn names(names: &[&str]) -> String {
    match names {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

/// Lines with the first column padded to one width.
fn columns(rows: &[(String, String)]) -> Vec<String> {
    let width = rows
        .iter()
        .map(|(label, _)| label.chars().count())
        .max()
        .unwrap_or(0);
    rows.iter()
        .map(|(label, detail)| {
            let gap = " ".repeat(width - label.chars().count());
            format!("  {label}{gap}   {detail}").trim_end().to_owned()
        })
        .collect()
}

/// Finishes the runs that did not: an app whose journal is still there
/// (after Ctrl-C, a crash or a power loss) gets its files put back, and a
/// connect that did not finish is reported as failed, which revokes its
/// setup in Archestra. A setup that is kept is never reported so: see
/// [`report_recovery`].
fn recover_interrupted(engine: &Engine<'_>, runtime: &Runtime, terminal: &mut dyn Terminal) {
    // The setup tokens of the files of an older program go into the
    // credential store of the system first.
    crate::connect::kept::move_to_store(engine.env);
    let home = engine.env.home().to_path_buf();
    for app in APPS {
        if !journal::journal_path(&home, app.id).exists() {
            continue;
        }
        match engine.open(app.spec()) {
            Ok(session) => {
                if let Some(recovery) = session.recovered() {
                    for line in recovery_lines(app.label, recovery) {
                        terminal.say(&line);
                    }
                    report_recovery(&home, app.id, recovery, runtime);
                }
            }
            Err(error) => terminal.warn(&error.to_string()),
        }
    }
}

fn recovery_lines(label: &str, recovery: &Recovery) -> Vec<String> {
    if recovery.committed {
        return Vec::new();
    }
    let mut lines = vec![match recovery.mode {
        JournalMode::Connect => format!(
            "An earlier run on {label} did not finish. archestra put back what that run changed."
        ),
        JournalMode::Disconnect => format!(
            "An earlier disconnect of {label} did not finish. archestra put its setup back: {label} is still connected."
        ),
    }];
    if !recovery.rollback.not_put_back.is_empty() {
        lines.push(format!(
            "  archestra could not put back: {}. It tries again at its next run.",
            recovery.rollback.not_put_back.join("; ")
        ));
    }
    for left in &recovery.rollback.left_alone {
        lines.push(format!("  Changed since, and left as it is: {left}"));
    }
    lines
}

/// Tells the deployment of the earlier run that its connect failed.
///
/// Not for a setup that is kept, which a run was connecting again: `failed`
/// would revoke it. A client that is still connected with the setup (its
/// receipt names it) is as it was, and nothing is said. A client that a
/// context remembers with the setup is off this computer, and the
/// deployment is told so: the fresh plan had made it forget that.
fn report_recovery(home: &Path, client_id: &str, recovery: &Recovery, runtime: &Runtime) {
    let token = match (&recovery.mode, recovery.committed, &recovery.revoke_token) {
        (JournalMode::Connect, false, Some(token)) if !token.is_empty() => token,
        _ => return,
    };
    if recovery.base_url.is_empty() {
        return;
    }
    match kept_setup(home, client_id, recovery.setup_id.as_deref()) {
        Some(KeptSetup::Connected) => {}
        Some(KeptSetup::Remembered) => {
            let told = Remote::new(&recovery.base_url)
                .ok()
                .map(|remote| remote.with_home(home))
                .and_then(|remote| {
                    runtime
                        .block_on(remote.report_result(token, Outcome::Disconnected))
                        .ok()
                });
            if told.is_none() {
                tracing::warn!("the disconnect of a kept setup could not be reported");
            }
        }
        None => report_failed(home, &recovery.base_url, client_id, token, runtime),
    }
}

/// Where a setup that an interrupted run was applying is kept.
enum KeptSetup {
    /// The receipt of the client is of this setup.
    Connected,
    /// A context remembers the client with this setup.
    Remembered,
}

fn kept_setup(home: &Path, client_id: &str, setup_id: Option<&str>) -> Option<KeptSetup> {
    let setup_id = setup_id.filter(|id| !id.is_empty())?;
    let connected = receipt::load(home, client_id)
        .ok()
        .flatten()
        .is_some_and(|receipt| receipt.setup_id == setup_id);
    if connected {
        return Some(KeptSetup::Connected);
    }
    let crate::contexts::Loaded::Ready(contexts) = crate::contexts::load(home) else {
        return None;
    };
    remembered::of_client(home, &contexts, client_id)
        .into_iter()
        .any(|(_, record)| record.setup_id == setup_id)
        .then_some(KeptSetup::Remembered)
}

/// Reports a setup that was not applied, so that Archestra revokes it. With
/// no answer, the token waits for the next run.
fn report_failed(home: &Path, base_url: &str, client_id: &str, token: &str, runtime: &Runtime) {
    let sent = Remote::new(base_url)
        .map(|remote| remote.with_home(home))
        .ok()
        .and_then(|remote| {
            runtime
                .block_on(remote.report_result(token, Outcome::Failed))
                .ok()
        })
        .is_some();
    if sent {
        return;
    }
    let kept = pending::add(
        home,
        PendingRevoke {
            base_url: base_url.to_owned(),
            client_id: client_id.to_owned(),
            token: token.to_owned(),
            since: crate::bridge::timestamp::format(std::time::SystemTime::now()),
        },
    );
    if let Err(error) = kept {
        tracing::warn!(%error, "the revoke could not be kept for a later run");
    }
}

/// The app of the built-in list, or a line that names the apps.
fn known_app(id: &str) -> Result<&'static apps::App, Stop> {
    apps::find(id).ok_or_else(|| unknown_app(id))
}

/// A command line a person can paste: each word quoted where the shell
/// needs it.
fn shell_words(words: &[String]) -> String {
    words
        .iter()
        .map(|word| shell_word(word))
        .collect::<Vec<_>>()
        .join(" ")
}

pub(crate) fn shell_word(word: &str) -> String {
    let plain = !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c));
    if plain {
        return word.to_owned();
    }
    if cfg!(windows) {
        // PowerShell: a single quote is doubled inside single quotes.
        format!("'{}'", word.replace('\'', "''"))
    } else {
        format!("'{}'", word.replace('\'', "'\\''"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_host_is_shown_without_its_scheme() {
        assert_eq!(
            host_of("https://archestra.example.com"),
            "archestra.example.com"
        );
        assert_eq!(host_of("http://localhost:3000"), "localhost:3000");
        assert_eq!(host_of("not a url"), "not a url");
    }

    #[test]
    fn names_read_as_a_sentence() {
        assert_eq!(names(&[]), "");
        assert_eq!(names(&["Cursor"]), "Cursor");
        assert_eq!(names(&["Cursor", "Pi"]), "Cursor and Pi");
        assert_eq!(names(&["Cursor", "Pi", "Codex"]), "Cursor, Pi and Codex");
    }

    #[test]
    fn columns_line_up() {
        assert_eq!(
            columns(&[
                ("Claude Code".to_owned(), "Connected".to_owned()),
                ("Pi".to_owned(), String::new()),
            ]),
            ["  Claude Code   Connected", "  Pi"]
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_command_line_is_quoted_for_the_shell() {
        assert_eq!(
            shell_words(&[
                "claude".to_owned(),
                "What can't you do?".to_owned(),
                String::new(),
                "--flag=1".to_owned(),
            ]),
            "claude 'What can'\\''t you do?' '' --flag=1"
        );
    }

    #[test]
    fn an_unknown_app_gets_the_list() {
        let stop = unknown_app("emacs");
        assert_eq!(stop.exit, Exit::Usage);
        assert!(stop.text.contains("\"emacs\""));
        assert!(stop.text.contains("claude-code"));
        assert!(stop.text.contains("Grok Build"));
    }
}
