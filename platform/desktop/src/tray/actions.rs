//! What a click on the menu does, and what a link handed to the tray icon
//! does. Each step that changes something runs the program itself as a
//! child with no window ([`Program`]): a click does what the command does,
//! and a run that crashes cannot take the tray icon down. Nothing asks
//! first: the run gets `--yes`, and its end shows in the menu. A connect, a
//! sign-in and a disconnect run with `--events` and show their steps in the
//! submenu of their app ([`super::status`]), with the step that waits for
//! the person (the code of the approval, the sign-in). The tray icon shows
//! no notifications: a notice goes to the log ([`log_notice`]).
//!
//! The seams are traits ([`Program`], [`Desktop`]), so that
//! the tests run every action with recorders on every system.

use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use super::instance::RunningProgram;
use super::model::{self, Action, AppStatus, HostRun, PRODUCT, PROFILE_SOURCE, PartRun, Waits};
use super::snapshot::Check;
use super::status::{self, Board, End, NO_APP, RunStatus, Tracked};
use crate::connect::apps::{self, APPS, App, SharedSetup};
use crate::connect::cancel::CANCEL_OPTION;
use crate::connect::command::CommandRunner;
use crate::connect::commands::{LeftOut, NOT_PUT_BACK, PUT_BACK};
use crate::connect::desktop::NEEDS_CLAUDE_SIGN_IN;
use crate::connect::manifest::ProxyOffer;
use crate::connect::paths::Environment;
use crate::connect::status::{self as setup, AppStatus as Setup};
use crate::connect::{receipt, remembered};
use crate::contexts::{self, Context, ContextError, context_file, names, same_address};
use crate::links::{self, Intent};

pub mod sessions;

/// How long a start of the MCP bridge may take: a first start waits for
/// the sign-in in the browser. A start that falls back to running the MCP
/// bridge in its own process would never end; this ends it.
const BRIDGE_START_LIMIT: Duration = Duration::from_secs(10 * 60);
const BUSY: &str = "Another run is in work. Try again when it ends.";

/// What the end of a cancelled run says when the run did not say how far
/// it took itself back.
const NOT_FINISHED: &str =
    "The run ended before it put everything back. Check your clients in the menu.";
/// The files that the dialog of "Add from profile" shows first: the
/// profile that a Connect page downloads, as a browser names it.
pub const PROFILE_PATTERN: &str = "archestra-context*.json";

/// A question whose answer is a text, in a small window with one text
/// field and two buttons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextQuestion {
    /// The title of the window.
    pub title: String,
    /// What the field holds, for a desktop whose dialog names its field.
    pub label: String,
    /// The text in the field when the window opens, selected.
    pub text: String,
    /// One line that the person reads and cannot change: what the thing
    /// they name is.
    pub note: Option<String>,
    pub yes: String,
    pub no: String,
    /// What a desktop that has no such window notes in the log: the command
    /// that does the same.
    pub otherwise: String,
}

impl TextQuestion {
    /// The text over the field in a dialog of the desktop that has one
    /// text: the note, then what the field holds.
    pub fn text_over_field(&self) -> String {
        match &self.note {
            Some(note) => format!("{note}\n{}", self.label),
            None => self.label.clone(),
        }
    }
}

/// A question whose answer is a file, in the dialog of the system that
/// chooses one. It opens in the Downloads folder of the person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FileQuestion {
    /// The title of the dialog.
    pub title: String,
    /// The files it shows: what a person reads, and the pattern of the
    /// names (`*`: every file). The first one is chosen.
    pub filters: Vec<(String, String)>,
    /// What a desktop that has no such dialog notes in the log: the command
    /// that does the same.
    pub otherwise: String,
}

/// A question whose answer is one line of a list, in a dialog with two
/// buttons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListQuestion {
    /// The title of the dialog.
    pub title: String,
    /// The text over the list.
    pub text: String,
    pub rows: Vec<String>,
    pub yes: String,
    pub no: String,
    /// What a desktop that has no such dialog notes in the log: the command
    /// that does the same.
    pub otherwise: String,
}

/// What the tray icon has to say about a run: a failure, a warning, the
/// command that does what this desktop cannot. The tray icon shows no
/// notifications or banners on any system: [`log_notice`] writes each
/// notice to the log, and the menu shows the state.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Notice {
    pub text: String,
    /// Something did not work.
    pub failed: bool,
}

/// Writes `notice` to the log of the tray icon: the one place it goes. The
/// tray icon shows no notifications or banners.
pub fn log_notice(notice: &Notice) {
    tracing::info!(text = %notice.text, failed = notice.failed, "a notice");
}

impl Notice {
    /// A notice with a text and nothing more.
    pub fn plain(text: String) -> Self {
        Self {
            text,
            failed: false,
        }
    }

    fn failed(ran: &Ran, fallback: &str) -> Self {
        Self {
            text: ran.failure().unwrap_or_else(|| fallback.to_owned()),
            failed: true,
        }
    }

    pub fn warning(text: String) -> Self {
        Self { text, failed: true }
    }
}

/// The dialogs, the notices and the browser.
pub trait Desktop {
    /// A text with an OK button.
    fn tell(&self, text: &str);
    /// A question for a text. `None`: the person cancelled, or this
    /// desktop cannot ask (it then says [`TextQuestion::otherwise`]).
    fn ask_text(&self, question: &TextQuestion) -> Option<String>;
    /// A question for a file. `None`: the person cancelled, or this
    /// desktop cannot ask (it then says [`FileQuestion::otherwise`]).
    fn choose_file(&self, question: &FileQuestion) -> Option<PathBuf>;
    /// A question for one line of a list: its place. `None`: the person
    /// cancelled, or this desktop cannot ask (it then says
    /// [`ListQuestion::otherwise`]). Only a desktop with no hosts window of
    /// its own asks it ([`Action::ManageHosts`]).
    fn choose(&self, question: &ListQuestion) -> Option<usize> {
        self.notify(Notice::plain(question.otherwise.clone()));
        None
    }
    /// A notice: it goes to the log ([`log_notice`]). No system shows it.
    fn notify(&self, notice: Notice);
    /// Opens an address in the default browser. `false`: it did not open.
    fn open(&self, url: &str) -> bool;
    /// Opens a text file in a text editor. `false`: it did not open.
    fn open_text(&self, path: &Path) -> bool {
        crate::bridge::open_url::open_text_file(path)
    }
    /// Opens a terminal window that runs `command` (a name the shell finds,
    /// or the path of a program) in `folder`: a client that runs in a
    /// terminal. An error: no terminal started.
    fn run_in_terminal(&self, command: &OsStr, folder: &Path) -> std::io::Result<()> {
        super::terminal::open(command, folder)
    }
    /// Starts an app of the desktop. An error: it did not start.
    fn open_app(&self, app: &apps::DesktopApp, env: &Environment) -> std::io::Result<()> {
        super::terminal::open_app(app, env)
    }
    /// Starts the first window of the app that this computer has. `false`:
    /// it has none ([`super::terminal::open_window`]).
    fn open_window(&self, windows: &apps::Windows, env: &Environment) -> bool {
        super::terminal::open_window(windows, env)
    }
    /// An app whose setup closes it runs now ([`App::closed_for_its_setup`]):
    /// the person may work in it.
    fn app_runs(&self, app: &App, env: &Environment) -> bool {
        open_now(app, env)
    }
    /// The status of `tracked` changed. The menu shows its steps the next
    /// time it opens, with the step that waits for the person (the code to
    /// compare with the browser, the sign-in).
    fn status_changed(&self, tracked: &Arc<Tracked>) {
        let _ = tracked;
    }
    /// A run of `tracked` starts: a connect, a sign-in, a disconnect, an
    /// update or a run over the deployment.
    fn run_started(&self, tracked: &Arc<Tracked>) {
        self.status_changed(tracked);
    }
}

/// One line that a run printed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Line {
    pub text: String,
    /// It came on the error stream.
    pub error: bool,
}

/// How a run of the program ended.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ran {
    /// The exit code. `None`: it did not start, or it was stopped.
    pub code: Option<i32>,
    /// What it printed, in the order it came.
    pub lines: Vec<Line>,
    /// [`Cancel`] stopped it.
    pub cancelled: bool,
}

impl Ran {
    fn succeeded(&self) -> bool {
        self.code == Some(0) && !self.cancelled
    }

    /// The first line of the failure: the first line of the error stream,
    /// else the last line that it printed.
    fn failure(&self) -> Option<String> {
        let said = |line: &&Line| !line.text.trim().is_empty();
        self.lines
            .iter()
            .filter(said)
            .find(|line| line.error)
            .or_else(|| self.lines.iter().rfind(said))
            .map(|line| plain(&line.text))
    }
}

/// Runs the program itself, as a command in a terminal would.
pub trait Program {
    /// Runs `archestra <arguments>` until it ends, or until `cancel` says
    /// so.
    fn run(&self, arguments: &[String], cancel: &Cancel) -> Ran;

    /// [`Program::run`], which gives each line to `each` as it comes. Here:
    /// at the end, for a program that cannot do better.
    fn run_watched(
        &self,
        arguments: &[String],
        cancel: &Cancel,
        each: &mut dyn FnMut(&Line),
    ) -> Ran {
        let ran = self.run(arguments, cancel);
        ran.lines.iter().for_each(each);
        ran
    }

    /// Whether the Archestra at `base_url` answers now, as the check of the
    /// tray icon finds it ([`super::snapshot::answers`]). `None`: not
    /// known.
    fn answers(&self, _base_url: &str) -> Option<bool> {
        None
    }

    /// Whether the Archestra at `base_url` gives this computer a credential
    /// ([`super::snapshot::offers_credential`]). `None`: not known.
    fn offers_credential(&self, _base_url: &str) -> Option<bool> {
        None
    }

    /// Starts the window of the local app (`archestra app`) on its own,
    /// without waiting for it. An error: it did not start.
    #[cfg(target_os = "macos")]
    fn start_app_window(&self) -> std::io::Result<()> {
        Err(std::io::Error::from(std::io::ErrorKind::Unsupported))
    }

    /// The program that this tray icon runs, as it was at its start. A
    /// newer one in `~/.archestra/bin` is an update that it has not
    /// started from yet.
    fn running(&self) -> RunningProgram {
        super::instance::started().cloned().unwrap_or_default()
    }
}

/// Stops a run: by a click on Cancel, or when its time is up.
#[derive(Debug, Clone, Default)]
pub struct Cancel {
    flag: Arc<AtomicBool>,
    deadline: Option<Instant>,
    /// The run is asked first, and takes back what it did before it ends
    /// (`--cancel-on-stdin`). Without it, the run is ended where it stands.
    asks: bool,
}

impl Cancel {
    /// A run that Cancel asks to take itself back.
    pub fn asking() -> Self {
        Self {
            asks: true,
            ..Self::default()
        }
    }

    pub fn asks_first(&self) -> bool {
        self.asks
    }

    /// A run that is stopped after `limit`.
    pub fn after(limit: Duration) -> Self {
        Self {
            flag: Arc::default(),
            deadline: Instant::now().checked_add(limit),
            asks: false,
        }
    }

    pub fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
    }

    /// The person clicked Cancel: the run did not end because its time
    /// was up.
    pub fn asked(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
    }

    pub fn is_cancelled(&self) -> bool {
        self.flag.load(Ordering::SeqCst)
            || self
                .deadline
                .is_some_and(|deadline| Instant::now() >= deadline)
    }
}

/// The key of the status of the run `job` that a Cancel of `id` stops.
/// `None`: that Cancel is not for it.
fn cancel_key(job: Job, id: &str) -> Option<&'static str> {
    match job {
        // A run of no app of its own stops with the Cancel of any client,
        // not with the one of the MCP bridge or of the upload of the
        // sessions.
        Job::Connect(None) | Job::Switch | Job::Clients | Job::Login
            if id != model::BRIDGE_KEY && id != sessions::SESSIONS_KEY =>
        {
            Some(NO_APP)
        }
        Job::Sessions if id == sessions::SESSIONS_KEY => Some(sessions::SESSIONS_KEY),
        Job::BridgeStart if id == model::BRIDGE_KEY => Some(model::BRIDGE_KEY),
        Job::Connect(Some(app))
        | Job::SignIn(app)
        | Job::Disconnect(app)
        | Job::Part { app, .. }
            if app == id =>
        {
            Some(app)
        }
        _ => None,
    }
}

/// A run in work.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Job {
    /// A connect of one app; `None`: of the apps the run chooses.
    Connect(Option<&'static str>),
    Disconnect(&'static str),
    /// The sign-in of an app that is set up.
    SignIn(&'static str),
    /// One part of the setup of an app turns on (`on`) or off. The rest of
    /// the setup stays as it is.
    Part {
        app: &'static str,
        part: crate::connect::plan::Part,
        on: bool,
    },
    /// A start or a stop of the MCP bridge.
    Bridge,
    /// A start of the MCP bridge. The first one of a computer waits for
    /// the person, who approves the link in the browser: it has Cancel
    /// ([`model::BRIDGE_KEY`]).
    BridgeStart,
    /// A deployment connects or disconnects, with its clients and its MCP
    /// bridge.
    Switch,
    /// "Connect all".
    Clients,
    /// "Log in": `archestra login`. It waits for the approval in the
    /// browser, and the account lines of the menu offer its Cancel.
    Login,
    /// A change of the contexts themselves: a rename, a removal.
    Contexts,
    /// "Revoke" of a host: `archestra logout`. No Cancel stops it: one
    /// stopped half way would leave apps disconnected and the sign-in
    /// alive.
    SignOut,
    /// The upload of the Claude Code sessions.
    Sessions,
}

impl Job {
    /// Two runs that must not run at the same time: two of one app, two
    /// that move the MCP bridge, and an update, a change of the contexts,
    /// a sign-out or a run over the clients of a deployment with any other.
    fn conflicts(self, other: Self) -> bool {
        // An upload goes on beside the clients and the MCP bridge: only a
        // second one, a removal of its context and a sign-out, which ends
        // the device it uploads with, stop it.
        if self == Self::Sessions || other == Self::Sessions {
            return matches!(
                (self, other),
                (
                    Self::Sessions,
                    Self::Sessions | Self::Contexts | Self::SignOut
                ) | (Self::Contexts | Self::SignOut, Self::Sessions)
            );
        }
        let app = |job: Self| match job {
            Self::Connect(app) => Some(app),
            Self::Disconnect(app) | Self::SignIn(app) | Self::Part { app, .. } => Some(Some(app)),
            _ => None,
        };
        let moves_bridge = |job: Self| matches!(job, Self::Bridge | Self::BridgeStart);
        let alone = |job: Self| {
            matches!(
                job,
                Self::Contexts | Self::Switch | Self::Clients | Self::Login | Self::SignOut
            )
        };
        if alone(self) || alone(other) {
            return true;
        }
        match (app(self), app(other)) {
            (Some(one), Some(two)) => one.is_none() || two.is_none() || one == two,
            _ => moves_bridge(self) && moves_bridge(other),
        }
    }
}

/// The runs in work, for the menu and for Cancel, and the status of the
/// last run of each app, for its menu. The workers share it.
#[derive(Debug, Default)]
pub struct Runs {
    jobs: Mutex<Vec<(Job, Cancel)>>,
    statuses: Board,
    /// The work of the menu in progress ([`Runs::work`]): a run, and also a
    /// dialog that asks before one starts.
    working: std::sync::atomic::AtomicUsize,
    /// The list of the hosts is open ([`Runs::open_hosts`]).
    hosts_open: AtomicBool,
    /// The hosts that runs connect or take off this computer, each with
    /// the number of its guard ([`Runs::host`], [`Runs::leaving`]).
    hosts: Mutex<Vec<(u64, String, HostRun)>>,
    /// The clients that a run over several of them works on now, each with
    /// the number of its guard: the run has no job of one client
    /// ([`Runs::app`]).
    apps: Mutex<Vec<(u64, &'static str, AppStatus)>>,
    /// The number of the next guard of the two lists.
    next_mark: std::sync::atomic::AtomicU64,
    /// A window of the tray icon that lives on the thread of the GUI is
    /// open (the hosts window of macOS): it holds the start again.
    window_open: AtomicBool,
    /// When the menu opened, while it is open: it holds the start again for
    /// at most [`MENU_HOLD_MAX`], as a desktop may not say that it closed.
    menu_opened_at: Mutex<Option<Instant>>,
    /// The last check that the Archestra of the current context answered:
    /// its address, and whether it gives this computer a credential
    /// ([`Runs::note_check`]).
    credential_offered: Mutex<Option<(String, bool)>>,
    /// When a run of all clients last ended well (not failed, not
    /// cancelled). The status of the next such run takes the place of its
    /// own, so this keeps the time: a failure of one client before it is
    /// old news ([`super::snapshot`]).
    shared_success_at: Mutex<Option<std::time::SystemTime>>,
    /// The host whose last connect failed, and why, as the run said it:
    /// the line of the host shows it until the next run of a host, or a
    /// run of all clients that goes well ([`Runs::host_failure`]).
    host_failure: Mutex<Option<(String, String)>>,
    /// Why a client that connects on its own is not connected yet, each
    /// with the address of the deployment ([`Runs::wait_of`]).
    waits: Mutex<Vec<(String, &'static str, Waits)>>,
}

/// The longest an open menu holds the start again. A desktop that never
/// says that its menu closed must not hold an update for ever.
const MENU_HOLD_MAX: Duration = Duration::from_secs(2 * 60);

/// The list of the hosts, open while it lives.
pub struct HostsOpen<'r> {
    runs: &'r Runs,
}

impl Drop for HostsOpen<'_> {
    fn drop(&mut self) {
        self.runs.hosts_open.store(false, Ordering::SeqCst);
    }
}

impl Runs {
    /// What a run in work does to the line of an app. A run that the
    /// person cancelled takes back what it did: its line has no Cancel.
    pub fn app(&self, id: &str) -> Option<AppStatus> {
        let job = self.lock().iter().find_map(|(job, _)| match *job {
            Job::Connect(None) => Some((AppStatus::Connecting, NO_APP)),
            Job::Connect(Some(app)) if app == id => Some((AppStatus::Connecting, app)),
            Job::Disconnect(app) if app == id => Some((AppStatus::Disconnecting, app)),
            Job::SignIn(app) if app == id => Some((AppStatus::SigningIn, app)),
            _ => None,
        });
        let Some((status, key)) = job else {
            // A run over several clients that has no status of its own: the
            // tray's own connect, and "Log out".
            return self
                .apps
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .iter()
                .rev()
                .find_map(|(_, app, status)| (*app == id).then(|| status.clone()));
        };
        let cancelling = self
            .statuses
            .running(key)
            .is_some_and(|tracked| tracked.status().cancelling());
        Some(if cancelling {
            AppStatus::Cancelling
        } else {
            status
        })
    }

    /// A connect of no single app is in work: [`Runs::app`] says
    /// "Connecting" of every client, also of one that the run does not set
    /// up.
    pub fn connects_all(&self) -> bool {
        self.lock()
            .iter()
            .any(|(job, _)| matches!(job, Job::Connect(None)))
    }

    /// Keeps what the last check that got an answer says: whether the
    /// Archestra gives this computer a credential. A run reads it with no
    /// request of its own ([`connects_host`]).
    pub fn note_check(&self, check: Option<&Check>) {
        if let Some(check) = check.filter(|check| check.reachable) {
            *self
                .credential_offered
                .lock()
                .unwrap_or_else(PoisonError::into_inner) =
                Some((check.base_url.clone(), check.sign_in));
        }
    }

    /// Whether the Archestra at `base_url` gives this computer a credential,
    /// as the last check found. `None`: no check of it got an answer.
    fn credential_offered(&self, base_url: &str) -> Option<bool> {
        self.credential_offered
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .filter(|(of, _)| of == base_url)
            .map(|(_, offered)| *offered)
    }

    /// The part of the app `id` that a run turns on or off. The line of the
    /// app stays as it is, with its parts: only that part is in work.
    pub fn part(&self, id: &str) -> Option<PartRun> {
        let (part, on) = self.lock().iter().find_map(|(job, _)| match *job {
            Job::Part { app, part, on } if app == id => Some((part, on)),
            _ => None,
        })?;
        let cancelling = self
            .statuses
            .running(id)
            .is_some_and(|tracked| tracked.status().cancelling());
        Some(PartRun {
            part: part.name(),
            on,
            cancelling,
        })
    }

    /// The status of the last run of each app.
    pub fn statuses(&self) -> &Board {
        &self.statuses
    }

    /// A start or a stop of the MCP bridge is in work.
    pub fn bridge(&self) -> bool {
        self.has(Job::Bridge) || self.bridge_starting()
    }

    /// A start of the MCP bridge is in work: its line has Cancel.
    pub fn bridge_starting(&self) -> bool {
        self.has(Job::BridgeStart)
    }

    /// A switch is in work, or a change of the contexts: no click
    /// switches meanwhile.
    pub fn switching(&self) -> bool {
        self.has(Job::Switch) || self.has(Job::Contexts)
    }

    /// An upload of the sessions is in work.
    pub fn uploading(&self) -> bool {
        self.has(Job::Sessions)
    }

    /// "Log in" is in work.
    pub fn logging_in(&self) -> bool {
        self.has(Job::Login)
    }

    /// A window of the tray icon on the thread of the GUI opened or closed.
    pub fn window_shown(&self, open: bool) {
        self.window_open.store(open, Ordering::SeqCst);
    }

    /// A run of all clients ended well at `at`.
    pub fn note_shared_success(&self, at: std::time::SystemTime) {
        *self
            .shared_success_at
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = Some(at);
        self.set_host_failure(None);
    }

    /// The host whose last connect failed: its address, and why. The
    /// person clicked the host, so its line says why, and not a
    /// notification that the menu bar does not show.
    pub fn host_failure(&self) -> Option<(String, String)> {
        self.host_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Why the client `id` has not connected on its own yet to the
    /// deployment at `base_url`, as the last try found ([`auto_connect`]).
    pub fn wait_of(&self, base_url: &str, id: &str) -> Option<Waits> {
        self.waits
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(of, app, _)| *app == id && same_address(of, base_url))
            .map(|(_, _, why)| why.clone())
    }

    pub(super) fn note_wait(&self, base_url: &str, id: &'static str, why: Waits) {
        let mut waits = self.waits.lock().unwrap_or_else(PoisonError::into_inner);
        waits.retain(|(of, app, _)| *app != id || !same_address(of, base_url));
        waits.push((base_url.to_owned(), id, why));
    }

    fn set_host_failure(&self, failure: Option<(String, String)>) {
        *self
            .host_failure
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = failure;
    }

    /// A run of all clients ended well after `at`.
    pub fn shared_success_after(&self, at: std::time::SystemTime) -> bool {
        self.shared_success_at
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some_and(|success| success > at)
    }

    /// The menu opened or closed.
    pub fn menu_opened(&self, open: bool) {
        *self
            .menu_opened_at
            .lock()
            .unwrap_or_else(PoisonError::into_inner) = open.then(Instant::now);
    }

    /// What holds the start again for an installed update now. `None`: the
    /// tray icon is quiet, and starts again at this check.
    pub fn holder(&self) -> Option<&'static str> {
        if !self.idle() {
            Some("a run is in work")
        } else if self.working.load(Ordering::SeqCst) > 0 {
            Some("a window or a question of the tray icon is open")
        } else if self.window_open.load(Ordering::SeqCst) {
            Some("the hosts window is open")
        } else if self
            .menu_opened_at
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .is_some_and(|at| at.elapsed() < MENU_HOLD_MAX)
        {
            Some("the menu is open")
        } else {
            None
        }
    }

    /// Nothing runs: the tray icon can end without leaving a run alone.
    pub fn idle(&self) -> bool {
        self.lock().is_empty()
    }

    /// A run is in work that holds the menu: anything but an upload of the
    /// sessions, which goes on beside the rest. Also a connect of a host
    /// that has not begun its run yet: it first asks the host what it
    /// offers ([`connect_host`]), and the lines of the menu, which stays
    /// open at the click on a host, do nothing meanwhile.
    pub fn busy(&self) -> bool {
        let runs = self.lock().iter().any(|(job, _)| *job != Job::Sessions);
        runs || self.host().is_some()
    }

    /// A piece of work of the menu, on a worker, until the guard is
    /// dropped. Its dialogs (a question, a message) are open in it.
    pub fn work(&self) -> Working<'_> {
        self.reserve();
        self.adopt()
    }

    /// Counts a work in before its thread starts, so that a check right
    /// after the dispatch sees it ([`Runs::quiet`]): the thread takes it
    /// over with [`Runs::adopt`].
    pub fn reserve(&self) {
        self.working.fetch_add(1, Ordering::SeqCst);
    }

    /// The work that [`Runs::reserve`] counted in, until it is dropped.
    pub fn adopt(&self) -> Working<'_> {
        Working { runs: self }
    }

    /// Opens the list of the hosts. `None`: it is open already.
    pub fn open_hosts(&self) -> Option<HostsOpen<'_>> {
        (!self.hosts_open.swap(true, Ordering::SeqCst)).then_some(HostsOpen { runs: self })
    }

    /// The address of the deployment that a run in work disconnects or
    /// removes. The icon shows it as not connected from the click on: the
    /// run marks it disconnected only at its end, once its clients are off.
    pub fn leaving(&self) -> Option<String> {
        self.hosts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .rev()
            .find_map(|(_, base_url, run)| {
                (*run == HostRun::Disconnecting).then(|| base_url.clone())
            })
    }

    /// The host that a run in work connects, disconnects or removes: its
    /// address, and what the run does to it. Its line says so until the run
    /// ends.
    pub fn host(&self) -> Option<(String, HostRun)> {
        self.hosts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .last()
            .map(|(_, base_url, run)| (base_url.clone(), *run))
    }

    /// The deployment of `base_url` is leaving until the guard is dropped.
    /// Each guard takes back only its own entry.
    fn leave(&self, base_url: &str) -> Marked<'_> {
        self.mark_host(base_url, HostRun::Disconnecting)
    }

    /// A run connects the deployment of `base_url` until the guard is
    /// dropped.
    fn join(&self, base_url: &str) -> Marked<'_> {
        self.mark_host(base_url, HostRun::Connecting)
    }

    /// The deployment of `base_url` connects from now on, before the run
    /// that connects it begins, until the guard is dropped. `None`: a run
    /// is in work, or another host connects ([`Runs::busy`]); nothing is
    /// marked then, and the failure of the last connect stays on its host.
    /// The look and the mark are one step: of two connects at once, one
    /// gets the mark.
    fn join_before_the_run(&self, base_url: &str) -> Option<Marked<'_>> {
        let jobs = self.lock();
        if jobs.iter().any(|(job, _)| *job != Job::Sessions) {
            return None;
        }
        let mut hosts = self.hosts.lock().unwrap_or_else(PoisonError::into_inner);
        if !hosts.is_empty() {
            return None;
        }
        // A new run of a host: the failure of the last one is old news.
        self.set_host_failure(None);
        let number = self.next_mark.fetch_add(1, Ordering::SeqCst);
        hosts.push((number, base_url.to_owned(), HostRun::Connecting));
        Some(Marked { runs: self, number })
    }

    fn mark_host(&self, base_url: &str, run: HostRun) -> Marked<'_> {
        // A new run of a host: the failure of the last one is old news.
        self.set_host_failure(None);
        let number = self.next_mark.fetch_add(1, Ordering::SeqCst);
        self.hosts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push((number, base_url.to_owned(), run));
        Marked { runs: self, number }
    }

    /// A run over several clients works on the client `app` until the guard
    /// is dropped: its line says `status` meanwhile.
    fn mark_app(&self, app: &'static str, status: AppStatus) -> Marked<'_> {
        let number = self.next_mark.fetch_add(1, Ordering::SeqCst);
        self.apps
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .push((number, app, status));
        Marked { runs: self, number }
    }

    /// Ready: no run, no work of the menu with a dialog that the person may
    /// be reading, no window of the tray icon, and no open menu. Only then
    /// does the tray icon start again from a program that an update
    /// installed; the first check after it is ready again does it.
    pub fn quiet(&self) -> bool {
        self.holder().is_none()
    }

    fn has(&self, wanted: Job) -> bool {
        self.lock().iter().any(|(job, _)| *job == wanted)
    }

    fn begin(&self, job: Job, cancel: Cancel) -> Option<Running<'_>> {
        let mut jobs = self.lock();
        if jobs.iter().any(|(running, _)| running.conflicts(job)) {
            return None;
        }
        jobs.push((job, cancel));
        Some(Running { runs: self, job })
    }

    /// Stops the connect, the sign-in or the disconnect of the app `id`,
    /// and a run over the clients of a deployment, or over the apps that
    /// the run picks ([`NO_APP`]): each line of its clients offers Cancel.
    /// [`model::BRIDGE_KEY`] stops the start of the MCP bridge.
    /// A Cancel of `id` stops a run with no harm: one that takes itself
    /// back (`--cancel-on-stdin`), or a sign-in, which ends at once by
    /// design. A run that does neither (a connect that the tray icon made
    /// by itself, a sign-out) would stop in the middle of a change.
    pub fn can_cancel(&self, id: &str) -> bool {
        self.lock().iter().any(|(job, cancel)| {
            cancel_key(*job, id).is_some() && (cancel.asks_first() || matches!(job, Job::SignIn(_)))
        })
    }

    /// A run of all clients, a switch or a connect of a host, that a Cancel
    /// of its own stops with no harm, before it works on any client (the
    /// approval in the browser).
    pub fn shared_cancellable(&self) -> bool {
        self.lock().iter().any(|(job, cancel)| {
            matches!(job, Job::Connect(None) | Job::Switch | Job::Clients) && cancel.asks_first()
        })
    }

    pub fn cancel(&self, id: &str) {
        for (job, cancel) in self.lock().iter() {
            let Some(key) = cancel_key(*job, id) else {
                continue;
            };
            cancel.cancel();
            // A run that takes itself back goes on for a while: its menu
            // says so, and offers no second Cancel.
            if cancel.asks_first()
                && let Some(tracked) = self.statuses.running(key)
            {
                tracked.update(RunStatus::cancel_requested);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, Vec<(Job, Cancel)>> {
        // A worker that panicked left the list whole.
        self.jobs.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// A host or a client that a run works on, in [`Runs`] until it is
/// dropped.
struct Marked<'r> {
    runs: &'r Runs,
    number: u64,
}

impl Drop for Marked<'_> {
    fn drop(&mut self) {
        self.runs
            .hosts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|(number, ..)| *number != self.number);
        self.runs
            .apps
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .retain(|(number, ..)| *number != self.number);
    }
}

/// A piece of work of the menu, in [`Runs`] until it is dropped.
pub struct Working<'r> {
    runs: &'r Runs,
}

impl Drop for Working<'_> {
    fn drop(&mut self) {
        self.runs.working.fetch_sub(1, Ordering::SeqCst);
    }
}

/// A run in [`Runs`] until it is dropped.
struct Running<'r> {
    runs: &'r Runs,
    job: Job,
}

impl Drop for Running<'_> {
    fn drop(&mut self) {
        self.runs.lock().retain(|(job, _)| *job != self.job);
    }
}

/// What an action needs.
pub struct Seams<'a> {
    /// The home folder, and the variables that a link reads.
    pub env: &'a Environment,
    /// Asks an app whether it is signed in (`connect::status`).
    pub runner: &'a dyn CommandRunner,
    pub program: &'a dyn Program,
    pub desktop: &'a dyn Desktop,
    pub runs: &'a Runs,
}

/// What the tray icon does after an action.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum After {
    Nothing,
    Quit,
    /// A new program is installed: the tray icon starts again from it.
    Restart,
    /// What the Archestra of the current context serves may have changed
    /// for the menu: the tray icon asks it again now.
    AskAgain,
}

/// Does what a click on the menu asks. It blocks until the run ended: the
/// caller runs it off the thread of the menu.
pub fn perform(action: &Action, seams: &Seams<'_>) -> After {
    let home = seams.env.home();
    match action {
        Action::Connect { app } => {
            let Some(app) = apps::find(app) else {
                return After::Nothing;
            };
            match current(home) {
                Some(context) => connect(Some(app), &context, seams),
                None => seams.desktop.notify(no_current(home)),
            }
        }
        Action::Cancel { app } => seams.runs.cancel(app),
        Action::SignIn { app } => {
            if let Some(app) = apps::find(app) {
                sign_in(app, seams);
            }
        }
        Action::Disconnect { app } => {
            if let Some(app) = apps::find(app) {
                let _ = disconnect(app, false, seams);
            }
        }
        Action::TogglePart { app, part, on } => {
            if let (Some(app), Some(part)) =
                (apps::find(app), crate::connect::plan::Part::from_name(part))
            {
                toggle_part(app, part, *on, seams);
            }
        }
        Action::ChooseParts { part, on } => {
            if let Some(part) = crate::connect::plan::Part::from_name(part) {
                choose_part(part, *on, seams);
            }
        }
        Action::UseContext { name } | Action::ConnectContext { name } => {
            if let Some(context) = known(home, name) {
                connect_host(&context, None, seams);
            }
        }
        Action::DisconnectContext { name } => {
            if let Some(context) = known(home, name) {
                operate(&Operation::Disconnect(&context), None, seams);
            }
        }
        Action::ConnectAll => match current(home) {
            Some(context) => {
                operate(&Operation::ConnectAll(&context), None, seams);
            }
            None => seams.desktop.notify(no_current(home)),
        },
        // macOS and Windows open their hosts window from the menu, on the
        // thread of their windows. Here: the same with the dialogs of the
        // desktop.
        Action::ManageHosts => return manage_hosts(seams),
        Action::AddContext => add_from_file(seams),
        Action::RenameContext { name } => rename(name, seams),
        Action::RemoveContext { name } => remove(name, seams),
        Action::RevokeContext { name } => {
            if let Some(context) = known(home, name) {
                revoke(&context, seams);
            }
        }
        Action::StartBridge => bridge(
            Job::BridgeStart,
            "The MCP bridge did not start.",
            Cancel::after(BRIDGE_START_LIMIT),
            seams,
        ),
        Action::Install { app } => {
            if let Some(page) = crate::connect::apps::install_page(app) {
                open_page(page, seams);
            }
        }
        Action::Open { app } => open_client(app, seams),
        Action::OpenMcpServer { channel, .. } => {
            if let Some(context) = current(home) {
                open_page(
                    &mcp_server_page(&context.base_url, channel.as_deref()),
                    seams,
                );
            }
        }
        Action::OpenConnectPage => {
            if let Some(context) = current(home) {
                let base_url = context.base_url.trim_end_matches('/');
                open_page(&format!("{base_url}/connection"), seams);
            }
        }
        Action::UploadSessions => sessions::upload(seams),
        Action::StopUpload => sessions::stop(seams),
        Action::UploadChecked => sessions::upload_checked(seams),
        Action::FilterSessions => sessions::filter(seams),
        Action::EditPrivacyPrompt => sessions::edit_prompt(seams),
        Action::OpenPeriodicLog => sessions::open_log(seams),
        Action::PeriodicUpload { on, ask } => sessions::set_periodic(seams, *on, *ask),
        Action::OpenProposal { url } => open_page(url, seams),
        // The person closed the approval page of a connect, or lost it: the
        // run still waits for it.
        Action::OpenApprovalPage => {
            let page = seams
                .runs
                .statuses()
                .running(NO_APP)
                .and_then(|tracked| tracked.status().waiting_page());
            if let Some(page) = page {
                open_page(&page, seams);
            }
        }
        Action::OpenLocalApp => open_local_app(seams),
        Action::Quit => return After::Quit,
    }
    After::Nothing
}

/// "Open Archestra": the local app that this tray icon serves. On macOS in its
/// window: the program starts `archestra app`, which gets a launch link of
/// its own from `server.json`, or brings the open window to the front.
/// Elsewhere, and when that process does not start, in the browser, with a
/// new launch link (which signs one tab in, once). The link is not shown
/// when the browser does not open: a click on the line again makes
/// another.
fn open_local_app(seams: &Seams<'_>) {
    #[cfg(target_os = "macos")]
    match seams.program.start_app_window() {
        Ok(()) => return,
        Err(error) => {
            tracing::warn!(%error, "the Archestra window did not start: the browser opens the app");
        }
    }
    #[cfg(unix)]
    let opened = crate::local::tray::launch_url();
    #[cfg(not(unix))]
    let opened: Result<String, String> = Err(crate::local::NOT_HERE.to_owned());
    match opened {
        Ok(url) => {
            if !seams.desktop.open(&url) {
                seams.desktop.notify(Notice::warning(
                    "The browser did not open. Click Open Archestra in the menu again.".to_owned(),
                ));
            }
        }
        Err(reason) => seams
            .desktop
            .notify(Notice::warning(format!("Archestra did not open: {reason}"))),
    }
}

/// "Choose what to connect": the part on or off for every app, now and at
/// each connect.
fn choose_part(part: crate::connect::plan::Part, on: bool, seams: &Seams<'_>) {
    let label = super::model::chosen_label(part);
    let cancel = Cancel::default();
    let Some(_running) = seams.runs.begin(Job::Clients, cancel.clone()) else {
        return busy(seams);
    };
    let home = seams.env.home();
    let mut arguments = vec!["parts", if on { "on" } else { "off" }, part.name()];
    let context = current(home);
    if let Some(context) = &context {
        arguments.extend(["--context", &context.name]);
    }
    // Never an approval in the browser from a switch.
    arguments.push("--grant-only");
    let ran = run(seams, &arguments, &cancel);
    let state = if on { "on" } else { "off" };
    if ran.succeeded() {
        seams.desktop.notify(Notice::plain(format!(
            "{label} is {state} for every client."
        )));
    } else {
        seams.desktop.notify(Notice::failed(
            &ran,
            &format!("{label} is {state} from now on, but not every client took it."),
        ));
    }
}

/// What the tray icon connected on its own lately: an app whose connect did
/// not finish is not tried again at every check.
#[derive(Debug, Default)]
pub struct AutoConnect {
    /// The apps whose connect did not finish, each with the deployment (its
    /// address) and when it is tried again. Another deployment may set the
    /// app up in another way: what one refused holds nothing there.
    tried: Mutex<Vec<(String, &'static str, NextTry)>>,
    /// The deployment whose MCP bridge the tray icon last tried to link
    /// ([`auto_link_bridge`]), and when.
    bridge_tried: Mutex<Option<(String, Instant)>>,
}

/// How long an app whose connect did not finish waits before the tray icon
/// tries it again.
const AUTO_CONNECT_RETRY: Duration = Duration::from_secs(10 * 60);

/// When the tray icon tries an app again whose connect did not finish.
#[derive(Debug, Clone, Copy)]
enum NextTry {
    /// [`AUTO_CONNECT_RETRY`] after this.
    After(Instant),
    /// Not while this tray icon runs: another try would end the same way,
    /// or take the setup of another app out once more.
    ByThePerson,
}

/// The apps that a signed-in computer connects on its own now: on this
/// computer, offered by the connected deployment, and neither connected nor
/// kept by it (a client that the person disconnected stays off), or
/// connected by an earlier revision of their setup, or without the LLM proxy
/// that an admin added a key for since. None while the
/// deployment does not answer, offers no sign-in, or this computer is not
/// signed in to it.
pub fn waiting_apps(
    env: &Environment,
    runner: &dyn CommandRunner,
    check: &Check,
) -> Vec<&'static str> {
    let home = env.home();
    if !check.reachable || !check.sign_in {
        return Vec::new();
    }
    let Ok(contexts) = contexts::load(home).ready() else {
        return Vec::new();
    };
    let Some(context) = contexts
        .connected()
        .filter(|context| same_address(&context.base_url, &check.base_url))
    else {
        return Vec::new();
    };
    if crate::grant::signed_in(home, &crate::connect::remote::origin_of(&check.base_url)).is_none()
    {
        return Vec::new();
    }
    let offered = check.offered.as_deref().unwrap_or_default();
    let waiting = apps::APPS
        .iter()
        .filter(|app| offered.iter().any(|id| id == app.id))
        .filter(|app| match receipt::load(home, app.id) {
            Ok(Some(receipt)) => {
                check.outdated.iter().any(|id| id == app.id)
                    || check.missing_proxy(home, &receipt) == Some(ProxyOffer::Ready)
            }
            Ok(None) => {
                remembered::load(home, context, app.id).is_none()
                    && crate::connect::legacy::find(app.id, env).is_none()
                    && app.is_found(env, runner)
                    // An app of the desktop is found by its app, and its
                    // setup runs a command: with no such command here, the
                    // connect would fail at every try.
                    && (app.desktop.is_none() || app.command_found(env, runner))
                    && !other_holds_the_settings(app, home, context, env)
            }
            Err(_) => false,
        })
        .map(|app| app.id)
        .collect::<Vec<_>>();
    // Where both apps of one set of settings wait, the first of the list
    // (Codex) connects. The next check says whether its setup does for the
    // other one too.
    waiting
        .iter()
        .copied()
        .filter(|id| {
            apps::shares_settings_with(id, env).is_none_or(|other| {
                let place = |id: &str| waiting.iter().position(|listed| *listed == id);
                place(other.id).is_none_or(|first| Some(first) > place(id))
            })
        })
        .collect()
}

/// An app whose setup changes the settings of another app's setup
/// ([`apps::shares_settings_with`]: Codex and ChatGPT) does not connect on
/// its own where the person disconnected the other, which would get its
/// setup back, or where the other is set up. A setup of the other mostly
/// does for both. Where it does not ([`SharedSetup::ToolCallsUnseen`]), the
/// app connects and its setup, which does for both, takes the place of the
/// other's: but not of one at another deployment, and not where the other
/// app would lose or get back something by it
/// ([`apps::change_for_codex`]).
fn other_holds_the_settings(
    app: &apps::App,
    home: &Path,
    context: &contexts::Context,
    env: &Environment,
) -> bool {
    let Some(other) = apps::shares_settings_with(app.id, env) else {
        return false;
    };
    if remembered::load(home, context, other.id).is_some() {
        return true;
    }
    match receipt::load(home, other.id) {
        Ok(None) => crate::connect::legacy::find(other.id, env).is_some(),
        Ok(Some(receipt)) => {
            apps::shared_setup(app.id, &receipt) == SharedSetup::Whole
                || !same_address(&receipt.base_url, &context.base_url)
                || apps::change_for_codex(&receipt, &crate::connect::choice::off(home)).is_some()
        }
        Err(_) => true,
    }
}

/// The [`waiting_apps`] that connect at this check: not one whose connect
/// failed lately, and not one that must be closed for its setup and runs,
/// because nothing closes an app under the person's hands on its own. The
/// line of such an app says that it waits. The tray icon asks this before
/// it starts a worker: a worker with nothing to do would keep the tray icon
/// from being quiet at each check, and so from its updates.
pub fn ready_apps(
    env: &Environment,
    runner: &dyn CommandRunner,
    check: &Check,
    memory: &AutoConnect,
    runs: &Runs,
    app_runs: &dyn Fn(&App) -> bool,
) -> Vec<&'static str> {
    let (open, ready): (Vec<&'static str>, Vec<&'static str>) = waiting_apps(env, runner, check)
        .into_iter()
        .filter(|id| memory.due(&check.base_url, id))
        .partition(|id| apps::find(id).is_some_and(app_runs));
    for id in open {
        runs.note_wait(&check.base_url, id, Waits::Closed);
    }
    ready
}

/// Whether an app that must be closed for its setup runs now
/// ([`App::closed_for_its_setup`]): the person may work in it.
pub(super) fn open_now(app: &App, env: &Environment) -> bool {
    app.closed_for_its_setup() && crate::connect::desktop::runs(env)
}

/// Connects the [`ready_apps`] with the sign-in, with no question and no
/// approval, when no run is in work. `true`: it ran.
pub fn auto_connect(check: &Check, memory: &AutoConnect, seams: &Seams<'_>) -> bool {
    let runs_now = |app: &App| seams.desktop.app_runs(app, seams.env);
    let waiting = ready_apps(
        seams.env,
        seams.runner,
        check,
        memory,
        seams.runs,
        &runs_now,
    );
    // The caller dispatches it only while the tray icon is quiet: here no
    // run of its own may have started since.
    if waiting.is_empty() || !seams.runs.idle() {
        return false;
    }
    let home = seams.env.home();
    let Some(context) = current(home) else {
        return false;
    };
    let cancel = Cancel::default();
    let Some(_running) = seams.runs.begin(Job::Clients, cancel.clone()) else {
        return false;
    };
    tracing::info!(apps = ?waiting, "the tray icon connects the apps that wait, with the sign-in");
    // Each app that waits by its name: `--all` would also bring back an app
    // that the person disconnected.
    let mut ran = None;
    for id in &waiting {
        // The line of the client says the connect while it runs.
        let _connecting = seams.runs.mark_app(id, AppStatus::Connecting);
        let took_a_place = apps::shared_settings_in_use(id, seams.env).is_some();
        let lacks_proxy = || {
            let receipt = receipt::load(home, id).ok().flatten()?;
            check.missing_proxy(home, &receipt)
        };
        let mut args = vec![
            "connect",
            id,
            "--yes",
            "--grant-only",
            "--no-open",
            // No person asked: no page opens (Claude's sign-in).
            "--unattended",
            "--context",
            &context.name,
        ];
        // A connect of a connected app keeps the parts of its setup: the new
        // one is asked for by its name.
        let adds_proxy = lacks_proxy() == Some(ProxyOffer::Ready);
        if adds_proxy {
            args.extend(["--part", "llm-proxy"]);
        }
        let one = run(seams, &args, &cancel);
        memory.settle(&check.base_url, id, None);
        // The deployment gave the setup without it (the person may make no
        // key there): the next check would ask again, with the same end.
        if one.succeeded() && adds_proxy && lacks_proxy().is_some() {
            memory.settle(&check.base_url, id, Some(NextTry::ByThePerson));
        }
        if !one.succeeded() {
            let said = one.failure().unwrap_or_default();
            let needs_sign_in = one
                .lines
                .iter()
                .any(|line| line.text.contains(NEEDS_CLAUDE_SIGN_IN));
            let (next, why) = if needs_sign_in {
                (Some(NextTry::ByThePerson), Waits::ClaudeSignIn)
            } else if apps::find(id).is_some_and(runs_now) {
                // The person opened it meanwhile: it waits as before.
                (None, Waits::Closed)
            } else if took_a_place && apps::shared_settings_in_use(id, seams.env).is_none() {
                // The setup of the other app came out for it, and connects
                // again at the next check. Once is enough.
                (Some(NextTry::ByThePerson), Waits::Failed(said))
            } else {
                (Some(NextTry::After(Instant::now())), Waits::Failed(said))
            };
            memory.settle(&check.base_url, id, next);
            seams.runs.note_wait(&check.base_url, id, why);
        }
        // The first run that failed is the one the notice tells about.
        if ran.as_ref().is_none_or(|kept: &Ran| kept.succeeded()) {
            ran = Some(one);
        }
    }
    let Some(ran) = ran else {
        return false;
    };
    let connected: Vec<&str> = waiting
        .iter()
        .filter(|id| {
            receipt::load(home, id)
                .ok()
                .flatten()
                .is_some_and(|receipt| {
                    same_address(&receipt.base_url, &check.base_url)
                        && !check.outdated.iter().any(|outdated| outdated == *id)
                })
        })
        .filter_map(|id| apps::find(id).map(|app| app.label))
        .collect();
    if ran.succeeded() {
        if !connected.is_empty() {
            seams.desktop.notify(Notice::plain(format!(
                "Connected {} to {PRODUCT}.",
                names_of(&connected)
            )));
        }
    } else {
        seams.desktop.notify(Notice::failed(
            &ran,
            &format!("A new client did not connect to {PRODUCT}."),
        ));
    }
    true
}

impl AutoConnect {
    /// The app `id` may be tried now at the deployment of `base_url`: no
    /// connect of it failed there lately.
    fn due(&self, base_url: &str, id: &str) -> bool {
        self.tried
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .iter()
            .find(|(of, app, _)| *app == id && same_address(of, base_url))
            .is_none_or(|(_, _, next)| match next {
                NextTry::After(at) => at.elapsed() >= AUTO_CONNECT_RETRY,
                NextTry::ByThePerson => false,
            })
    }

    /// Keeps when the app `id` is tried again at the deployment of
    /// `base_url`. `None`: at the next check.
    fn settle(&self, base_url: &str, id: &'static str, next: Option<NextTry>) {
        let mut tried = self.tried.lock().unwrap_or_else(PoisonError::into_inner);
        tried.retain(|(of, app, _)| *app != id || !same_address(of, base_url));
        tried.extend(next.map(|next| (base_url.to_owned(), id, next)));
    }

    /// The link of the MCP bridge of `base_url` may be tried now: no try
    /// of it in the last [`AUTO_LINK_RETRY`].
    pub fn link_due(&self, base_url: &str) -> bool {
        self.bridge_tried
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .is_none_or(|(url, at)| url != base_url || at.elapsed() >= AUTO_LINK_RETRY)
    }
}

/// How long a link of the MCP bridge that did not happen (no answer, a
/// deployment that registers no device with the sign-in) waits before the
/// tray icon tries it again.
const AUTO_LINK_RETRY: Duration = Duration::from_secs(15 * 60);

/// The address of the connected deployment whose MCP bridge links itself
/// now, with the sign-in of this computer: it answered the check and offers
/// the sign-in, this computer is signed in to it, and its MCP bridge was
/// never set up here, or a logout turned it off. A bridge that the person
/// stopped keeps its state. Only a removal of the context deletes the
/// config file of a bridge, so a connected deployment with none never had
/// one.
pub fn bridge_to_link(home: &Path, check: &Check) -> Option<String> {
    if !check.reachable || !check.sign_in {
        return None;
    }
    let contexts = contexts::load(home).ready().ok()?;
    let connected = contexts.connected()?;
    if !same_address(&connected.base_url, &check.base_url)
        || !crate::bridge::link::needs_link(home, connected)
    {
        return None;
    }
    crate::grant::signed_in(
        home,
        &crate::connect::remote::origin_of(&connected.base_url),
    )?;
    Some(connected.base_url.clone())
}

/// Links the MCP bridge of the connected deployment with the sign-in of
/// this computer, and starts it ([`crate::bridge::link::with_login`]), when
/// it is [`bridge_to_link`] and no run is in work: a computer that was
/// connected and signed in before the program linked the bridge on a
/// connect gets its local MCP servers with no click. Never the approval in
/// the browser: with no link, the line stays "Set up local MCPs".
/// `true`: it tried.
pub fn auto_link_bridge(
    check: &Check,
    memory: &AutoConnect,
    seams: &Seams<'_>,
    bridge: &dyn contexts::BridgeControl,
) -> bool {
    let home = seams.env.home();
    let Some(base_url) = bridge_to_link(home, check) else {
        return false;
    };
    if !seams.runs.idle() || !memory.link_due(&base_url) {
        return false;
    }
    *memory
        .bridge_tried
        .lock()
        .unwrap_or_else(PoisonError::into_inner) = Some((base_url.clone(), Instant::now()));
    // The line of the MCP bridge says that it works meanwhile, and its
    // start waits.
    let Some(_running) = seams.runs.begin(Job::Bridge, Cancel::default()) else {
        return false;
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return false;
    };
    tracing::info!("the tray icon links the MCP bridge with the sign-in");
    match runtime.block_on(crate::bridge::link::with_login(home, &base_url, bridge)) {
        crate::bridge::link::Linked::Started => {
            tracing::info!("the MCP bridge is linked with the sign-in and runs");
        }
        crate::bridge::link::Linked::NotStarted(why) => {
            tracing::warn!(%why, "the MCP bridge is linked with the sign-in, but did not start");
        }
        crate::bridge::link::Linked::Nothing => {
            tracing::info!(
                "the MCP bridge was not linked with the sign-in: it waits for its setup"
            );
        }
    }
    true
}

/// "A", "A and B", "A, B and C".
fn names_of(labels: &[&str]) -> String {
    match labels {
        [] => String::new(),
        [one] => (*one).to_owned(),
        [first @ .., last] => format!("{} and {last}", first.join(", ")),
    }
}

/// A followed link that ends before any run starts: the person clicked it
/// on a page and waits for an answer, and no menu line shows one. A dialog
/// with OK says why (the log has it too); the tray icon shows no
/// notification.
fn link_failed(seams: &Seams<'_>, notice: Notice) {
    log_notice(&notice);
    seams.desktop.tell(&notice.text);
}

/// Follows an `archestra://` link that `archestra link` handed over, as
/// that command does in a terminal.
pub fn follow_link(text: &str, seams: &Seams<'_>) {
    let home = seams.env.home();
    let link = match links::parse(text) {
        Ok(link) => link,
        Err(error) => {
            return link_failed(
                seams,
                Notice::warning(format!("archestra cannot open this link: {error}.")),
            );
        }
    };
    let intent = match links::intent(seams.env, &link) {
        Ok(intent) => intent,
        Err(error) => {
            return link_failed(seams, Notice::warning(plain(&error.to_string())));
        }
    };
    match intent {
        Intent::Connect {
            context, app, run, ..
        } => {
            match contexts::load(home)
                .ready()
                .ok()
                .and_then(|contexts| contexts.by_name(&context).cloned())
            {
                Some(context) => connect_run(app, &context, run.as_deref(), false, seams),
                None => link_failed(seams, Notice::warning(plain(contexts::NO_CONTEXT))),
            }
        }
        Intent::Add {
            base_url,
            app,
            run: link_run,
            ..
        } => {
            let ran = run(seams, &["context", "add", &base_url], &Cancel::default());
            let added = contexts::load(home)
                .ready()
                .ok()
                .and_then(|contexts| contexts.by_address(&base_url).cloned());
            match added {
                Some(context) if ran.succeeded() => {
                    // The link added the host: its connect connects it, also
                    // when the add made it the connected one at once.
                    connect_run(app, &context, link_run.as_deref(), true, seams)
                }
                _ => link_failed(
                    seams,
                    Notice::failed(&ran, "The deployment of the link was not added."),
                ),
            }
        }
        Intent::Disconnect {
            app, set_up: false, ..
        } => link_failed(
            seams,
            Notice::warning(format!("{} is not connected.", app.label)),
        ),
        Intent::Disconnect { app, .. } => {
            let _ = disconnect(app, false, seams);
        }
        Intent::Use {
            base_url,
            known: None,
            ..
        } => add_and_use(&base_url, seams),
        // It is the deployment in use already: nothing to do.
        Intent::Use {
            known: Some(known), ..
        } if known.current && is_connected(home, &known.name) => {}
        Intent::Use {
            known: Some(known), ..
        } => {
            if let Some(context) = self::known(home, &known.name) {
                let said = Said {
                    title: format!("{PRODUCT} now uses {}", known.shown),
                    body: None,
                };
                connect_host(&context, Some(said), seams);
            }
        }
    }
}

/// The context `name` is the connected one.
fn is_connected(home: &Path, name: &str) -> bool {
    contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.connected().map(|context| context.name == name))
        .unwrap_or(false)
}

/// A connect of `context` connects its host: the host is not the connected
/// one, or it gives this computer a credential, as the last check found,
/// and this computer has none (it was revoked), so the run signs in again.
/// Before the first check the icon and the host say "Connecting" anyway.
fn connects_host(context: &Context, seams: &Seams<'_>) -> bool {
    let home = seams.env.home();
    !is_connected(home, &context.name)
        || (seams.runs.credential_offered(&context.base_url) == Some(true)
            && crate::grant::signed_in(home, &crate::connect::remote::origin_of(&context.base_url))
                .is_none())
}

/// `archestra connect [<app>] --yes --context <name>`. The end is read from
/// the receipts: a connect that the person did not approve in the browser
/// also ends with 0.
fn connect(app: Option<&'static App>, context: &Context, seams: &Seams<'_>) {
    connect_run(app, context, None, false, seams);
}

/// [`connect`] with the connect run of a link (`--run`): the command takes
/// it, and with no app it connects the app that the run names.
fn connect_run(
    app: Option<&'static App>,
    context: &Context,
    link_run: Option<&str>,
    new_host: bool,
    seams: &Seams<'_>,
) {
    let home = seams.env.home();
    let key = app.map_or(NO_APP, |app| app.id);
    // Cancel asks the run to take itself back, and waits for it.
    let cancel = Cancel::asking();
    let Some(_running) = seams
        .runs
        .begin(Job::Connect(app.map(|app| app.id)), cancel.clone())
    else {
        return busy(seams);
    };
    // A connect of a host that is not connected yet, or that a link has
    // just added (`new_host`): the icon and the line of the host say so
    // until it ends. A connect on the connected host works on its clients
    // only, whose lines are on or off.
    let joining =
        (new_host || connects_host(context, seams)).then(|| seams.runs.join(&context.base_url));
    // A client that the deployment keeps the setup of connects with no
    // approval: its status shows none.
    let start = match app {
        Some(app) if keeps_setup(home, context, app) => {
            RunStatus::connect_again((app.id, app.label))
        }
        _ => RunStatus::connect(app.map(|app| (app.id, app.label))),
    };
    let tracked = seams.runs.statuses().put(key, start);
    seams.desktop.run_started(&tracked);
    let before = setups(home);
    let mut arguments = vec!["connect"];
    arguments.extend(app.map(|app| app.id));
    arguments.extend(["--yes", "--context", &context.name]);
    if let Some(link_run) = link_run {
        arguments.extend(["--run", link_run]);
    }
    arguments.extend(["--events", CANCEL_OPTION]);
    let ran = watched(seams, &arguments, &cancel, &tracked);
    let after = setups(home);
    // An app with a new setup is connected, or waits for its sign-in: the
    // receipts say which. One that connected again keeps its setup: the
    // run says that it is connected.
    let again_now = tracked.status().connected();
    let (mut connected, mut sign_in_needed) = (Vec::new(), Vec::new());
    for app in APPS {
        let now = after.iter().find(|(id, _)| *id == app.id);
        let same = now == before.iter().find(|(id, _)| *id == app.id);
        if now.is_none() || (same && !again_now.iter().any(|label| label == app.label)) {
            continue;
        }
        if signed_in(home, app) {
            connected.push(app.label);
        } else {
            sign_in_needed.push(app.label);
        }
    }
    // The app of the run; with none (a link that names no app, where
    // `connect --yes` picks them), the apps that it started.
    let labels: Vec<&str> = match app {
        Some(app) => vec![app.label],
        None => {
            let started = tracked.status().app_labels();
            APPS.iter()
                .filter(|app| started.iter().any(|label| label == app.label))
                .map(|app| app.label)
                .collect()
        }
    };
    // An app that had a setup before the run keeps it: "not connected"
    // would be wrong for it.
    let again = !labels.is_empty()
        && labels.iter().all(|label| {
            APPS.iter()
                .find(|app| app.label == *label)
                .is_some_and(|app| before.iter().any(|(id, _)| *id == app.id))
        });
    // A cancelled run took back what it did: its last lines say how far.
    let outcome = if ran.cancelled {
        End::connect_cancelled(&labels, again, not_put_back(&tracked.status()))
    } else if !connected.is_empty() || !sign_in_needed.is_empty() {
        End::connect(&connected, &sign_in_needed)
    } else {
        End::not_connected(&labels, again, failure(&tracked))
    };
    // A connect of the host that failed, and left it not connected: its
    // line says why, as after a connect of the host from the menu. A host
    // that connected while a client of the run failed did not fail. A host
    // that the link added is the connected one already: the end of the run
    // says why, and its line keeps no failure, whose Try again would
    // disconnect it.
    let failed = !ran.succeeded() || failure(&tracked).is_some();
    if joining.is_some()
        && failed
        && !ran.cancelled
        && connected.is_empty()
        && sign_in_needed.is_empty()
        && connects_host(context, seams)
    {
        let why = failure(&tracked).unwrap_or_else(|| outcome.text.clone());
        seams
            .runs
            .set_host_failure(Some((context.base_url.clone(), why)));
    }
    end(seams, &tracked, outcome, ran.cancelled);
}

/// `archestra connect <app> --sign-in --yes`: the sign-in to the MCP
/// gateway of an app that is set up, in the status of the app.
fn sign_in(app: &'static App, seams: &Seams<'_>) {
    let home = seams.env.home();
    let cancel = Cancel::default();
    let Some(_running) = seams.runs.begin(Job::SignIn(app.id), cancel.clone()) else {
        return busy(seams);
    };
    let recorded = receipt::load(home, app.id)
        .ok()
        .flatten()
        .map(|receipt| setup::recorded(&receipt));
    let start = RunStatus::setup(
        (app.id, app.label),
        recorded.as_ref().unwrap_or(&Setup {
            parts: Vec::new(),
            sign_in: None,
        }),
    );
    let tracked = seams.runs.statuses().put(app.id, start.signing_in());
    seams.desktop.run_started(&tracked);
    let ran = watched(
        seams,
        &["connect", app.id, "--sign-in", "--yes", "--events"],
        &cancel,
        &tracked,
    );
    let set_up = receipt::load(home, app.id).ok().flatten();
    let outcome = match set_up {
        Some(receipt) if ran.succeeded() && setup::recorded(&receipt).signed_in() => {
            End::signed_in(app.label)
        }
        Some(_) if ran.cancelled => End::sign_in_not_finished(app.label, None),
        Some(_) => {
            let reason = tracked
                .status()
                .sign_in_failure(app.id)
                .map(|reason| plain(&reason))
                .or_else(|| failure(&tracked))
                .unwrap_or_else(|| "The connection to the MCP gateway did not finish.".to_owned());
            End::sign_in_not_finished(app.label, Some(&reason))
        }
        None => End::not_connected(&[app.label], false, failure(&tracked)),
    };
    end(seams, &tracked, outcome, ran.cancelled);
}

/// Runs `archestra <arguments>` (with `--events`): each line goes to the
/// status of the run, and the menu shows it.
fn watched(seams: &Seams<'_>, arguments: &[&str], cancel: &Cancel, tracked: &Arc<Tracked>) -> Ran {
    let arguments: Vec<String> = arguments.iter().map(|word| (*word).to_owned()).collect();
    seams.program.run_watched(&arguments, cancel, &mut |line| {
        tracked.update(|status| status.apply(&line.text));
        seams.desktop.status_changed(tracked);
    })
}

/// The end of a run: the menu shows it. A run that failed is also a notice
/// in the log, with the lines of the run.
fn end(seams: &Seams<'_>, tracked: &Arc<Tracked>, outcome: End, cancelled: bool) {
    let (text, failed) = (outcome.text.clone(), outcome.failed);
    tracked.update(|status| status.finish(outcome, cancelled));
    if tracked.key() == NO_APP && !failed && !cancelled {
        seams.runs.note_shared_success(std::time::SystemTime::now());
    }
    seams.desktop.status_changed(tracked);
    if failed {
        seams.desktop.notify(Notice { text, failed });
    }
}

/// Why a run failed, as it said it.
fn failure(tracked: &Tracked) -> Option<String> {
    tracked.status().failure().map(|text| plain(&text))
}

/// Another run is in work: what the person started (a click, a link from a
/// page) did not start. A dialog with OK says so, as no menu line shows
/// it; the menu shows the steps of the run that is in work.
fn busy(seams: &Seams<'_>) {
    let notice = Notice::warning(BUSY.to_owned());
    log_notice(&notice);
    seams.desktop.tell(&notice.text);
}

/// The app's sign-in to the MCP gateway is done, or its setup has none, as
/// its receipt says.
fn signed_in(home: &Path, app: &App) -> bool {
    receipt::load(home, app.id)
        .ok()
        .flatten()
        .is_none_or(|receipt| setup::recorded(&receipt).signed_in())
}

/// The setup of each app that has a receipt.
fn setups(home: &Path) -> Vec<(&'static str, String)> {
    APPS.iter()
        .filter_map(|app| {
            let receipt = receipt::load(home, app.id).ok()??;
            Some((app.id, receipt.setup_id))
        })
        .collect()
}

/// The clients that are connected to the deployment of `context`, as their
/// receipts say: at its address, or at another address of the same
/// deployment, as `connect --all` counts them.
fn connected_to(home: &Path, context: &Context) -> Vec<&'static App> {
    let Ok(contexts) = contexts::load(home).ready() else {
        return Vec::new();
    };
    contexts::connected_apps(home)
        .into_iter()
        .filter(|(_, receipt)| {
            contexts::context_of(&contexts, receipt).is_some_and(|of| of.id == context.id)
        })
        .map(|(app, _)| app)
        .collect()
}

/// How a disconnect from the tray ended.
#[derive(Debug, PartialEq, Eq)]
enum Disconnected {
    /// The setup of the app is gone.
    Yes,
    /// The app is still connected: why, as the run said it.
    No(Option<String>),
    /// The person cancelled the run: its notice says what came of it.
    Cancelled,
}

/// `archestra disconnect <app> --yes`, after the person said yes.
/// `for_good`: with `--forget`, as the removal of a deployment does: the
/// setup of the app ends.
fn disconnect(app: &'static App, for_good: bool, seams: &Seams<'_>) -> Disconnected {
    let home = seams.env.home();
    // Cancel asks the run to take itself back, and waits for it.
    let cancel = Cancel::asking();
    let Some(_running) = seams.runs.begin(Job::Disconnect(app.id), cancel.clone()) else {
        busy(seams);
        return Disconnected::No(Some(BUSY.to_owned()));
    };
    let tracked = seams
        .runs
        .statuses()
        .put(app.id, RunStatus::disconnect((app.id, app.label)));
    seams.desktop.run_started(&tracked);
    let mut arguments = vec!["disconnect", app.id];
    arguments.extend(for_good.then_some("--forget"));
    arguments.extend(["--yes", "--events", CANCEL_OPTION]);
    let ran = watched(seams, &arguments, &cancel, &tracked);
    let gone = matches!(receipt::load(home, app.id), Ok(None));
    let (outcome, disconnected) = if ran.cancelled {
        let left = not_put_back(&tracked.status());
        (
            End::disconnect_cancelled(app.label, left),
            Disconnected::Cancelled,
        )
    } else if ran.succeeded() && gone {
        (End::disconnected(app.label), Disconnected::Yes)
    } else {
        let reason = failure(&tracked);
        (
            End::still_connected(app.label, reason.clone()),
            Disconnected::No(reason),
        )
    };
    end(seams, &tracked, outcome, ran.cancelled);
    disconnected
}

/// Turns one part of an app's setup on (`connect <app> --part <part>`) or
/// off (`disconnect <app> --part <part>`), with no question. Turning on a
/// part that the setup does not have opens the approval in the browser.
fn toggle_part(app: &'static App, part: crate::connect::plan::Part, on: bool, seams: &Seams<'_>) {
    let home = seams.env.home();
    let Some(context) = current(home) else {
        return seams.desktop.notify(no_current(home));
    };
    let cancel = Cancel::asking();
    // A job of its own: the menu keeps the other parts of the app as they
    // are, and shows only this one in work.
    let job = Job::Part {
        app: app.id,
        part,
        on,
    };
    let Some(_running) = seams.runs.begin(job, cancel.clone()) else {
        return busy(seams);
    };
    let start = if on {
        RunStatus::connect_again((app.id, app.label))
    } else {
        RunStatus::disconnect((app.id, app.label))
    };
    let tracked = seams.runs.statuses().put(app.id, start);
    seams.desktop.run_started(&tracked);
    let mut arguments = vec![
        if on { "connect" } else { "disconnect" },
        app.id,
        "--part",
        part.name(),
        "--yes",
    ];
    if on {
        arguments.extend(["--context", &context.name]);
    }
    arguments.extend(["--events", CANCEL_OPTION]);
    let ran = watched(seams, &arguments, &cancel, &tracked);
    let kept = receipt::load(home, app.id).ok().flatten();
    // Off with no receipt: no other part connected the app, so the run
    // disconnected it.
    let took_app_off = !on && kept.is_none();
    let switched = kept.is_some_and(|receipt| receipt.part_switches().contains(&(part, on)));
    let outcome = if ran.cancelled {
        End::part_cancelled(app.label, part.label(), on)
    } else if ran.succeeded() && took_app_off {
        End::disconnected(app.label)
    } else if ran.succeeded() && switched {
        End::part_switched(app.label, part.label(), on)
    } else {
        End::part_not_switched(app.label, part.label(), on, failure(&tracked))
    };
    end(seams, &tracked, outcome, ran.cancelled);
}

/// A run over the clients of a deployment: one run of the program.
enum Operation<'a> {
    /// `archestra context use <name>`: the deployment is the connected
    /// one, with the clients that it remembers; the clients of another one
    /// that was connected are disconnected.
    Connect(&'a Context),
    /// `archestra context disconnect <name>`.
    Disconnect(&'a Context),
    /// `archestra connect --all`.
    ConnectAll(&'a Context),
    /// `archestra login`: the connect of a host with no credential. One
    /// approval in the browser gives this computer its credential, makes
    /// the host the connected one and connects every client.
    SignIn(&'a Context),
}

impl Operation<'_> {
    fn context(&self) -> &Context {
        match self {
            Self::Connect(context)
            | Self::Disconnect(context)
            | Self::ConnectAll(context)
            | Self::SignIn(context) => context,
        }
    }

    fn job(&self) -> Job {
        match self {
            Self::Connect(_) | Self::Disconnect(_) => Job::Switch,
            Self::SignIn(_) => Job::Login,
            _ => Job::Clients,
        }
    }

    /// The command. Each one hears Cancel on its stdin, and then takes
    /// back what it did.
    fn arguments(&self) -> Vec<&str> {
        let name = self.context().name.as_str();
        let mut arguments = match self {
            Self::Connect(_) => vec!["context", "use", name],
            Self::Disconnect(_) => vec!["context", "disconnect", name],
            Self::ConnectAll(_) => vec!["connect", "--all", "--yes", "--context", name],
            Self::SignIn(_) => vec!["login", "--context", name],
        };
        arguments.extend(["--events", CANCEL_OPTION]);
        arguments
    }

    /// The title of its status while it runs.
    fn doing(&self, name: &str) -> String {
        match self {
            Self::Connect(_) => format!("Connecting to {name}"),
            Self::Disconnect(_) => format!("Disconnecting from {name}"),
            Self::ConnectAll(_) => format!("Connecting your clients to {PRODUCT}"),
            Self::SignIn(_) => format!("Connecting to {name}"),
        }
    }

    /// The title of a run that went well. `None`: it found nothing to do,
    /// and its last lines say why.
    fn done(&self, name: &str, status: &RunStatus) -> Option<String> {
        let of = |labels: Vec<String>, what: &str| {
            let labels: Vec<&str> = labels.iter().map(String::as_str).collect();
            let verb = if labels.len() == 1 { "is" } else { "are" };
            (!labels.is_empty())
                .then(|| format!("{} {verb} {what} {PRODUCT}", status::clients(&labels)))
        };
        match self {
            Self::Connect(_) => Some(format!("Connected to {name}")),
            Self::Disconnect(_) => Some(format!("Disconnected from {name}")),
            Self::ConnectAll(_) => of(status.connected(), "connected to"),
            Self::SignIn(_) => Some(format!("Connected to {name}")),
        }
    }

    /// The title of a run that found nothing to do. `connected`: the
    /// clients that are connected to the deployment of the run.
    fn nothing(&self, connected: &[&str]) -> String {
        match (self, connected) {
            (Self::Disconnect(_), _) => "Nothing to disconnect".to_owned(),
            (_, []) => "Nothing to connect".to_owned(),
            (_, connected) => format!(
                "{} {} already connected to {PRODUCT}",
                status::clients(connected),
                if connected.len() == 1 { "is" } else { "are" },
            ),
        }
    }

    /// The title of a run that failed. `some`: it left clients connected
    /// that were not before.
    fn not_done(&self, name: &str, some: bool) -> String {
        match self {
            Self::Connect(_) => format!("{name} is not connected"),
            Self::Disconnect(_) => format!("{name} is still connected"),
            Self::ConnectAll(_) if some => "Not every client is connected".to_owned(),
            Self::ConnectAll(_) => "Your clients are not connected".to_owned(),
            Self::SignIn(_) => format!("{name} is not connected"),
        }
    }
}

/// What the end of an operation that went well says in the place of its
/// own title: the words of what the person asked for.
struct Said {
    title: String,
    body: Option<String>,
}

/// Runs an operation in its status: a row for each client, then the rows
/// of the client's parts. `true`: it went well.
fn operate(operation: &Operation<'_>, said: Option<Said>, seams: &Seams<'_>) -> bool {
    let home = seams.env.home();
    let context = operation.context();
    let name = shown(context);
    // Cancel asks the run to take itself back, and waits for it.
    let cancel = Cancel::asking();
    let Some(_running) = seams.runs.begin(operation.job(), cancel.clone()) else {
        busy(seams);
        return false;
    };
    // A disconnect shows on the icon at once, not at the end of the run.
    // The line of the host says what the run does to it meanwhile.
    let host = match operation {
        Operation::Disconnect(_) => Some(seams.runs.leave(&context.base_url)),
        Operation::Connect(_) | Operation::SignIn(_) => Some(seams.runs.join(&context.base_url)),
        // "Connect all" connects a host that is disconnected, with its
        // clients; on the connected host it works on the clients only.
        Operation::ConnectAll(_) => {
            connects_host(context, seams).then(|| seams.runs.join(&context.base_url))
        }
    };
    let tracked = seams
        .runs
        .statuses()
        .put(NO_APP, RunStatus::operation(&operation.doing(&name)));
    seams.desktop.run_started(&tracked);
    let before = setups(home);
    let ran = watched(seams, &operation.arguments(), &cancel, &tracked);
    let status = tracked.status();
    // The clients that "Connect all" left out: one sentence for each
    // reason. Only "Connect all" leaves clients out, and says so once it went well.
    let left_out_said = matches!(operation, Operation::ConnectAll(_)) && ran.succeeded();
    let left_out: Vec<String> = status
        .lines()
        .iter()
        .filter(|line| left_out_said && LeftOut::said_in(line).is_some())
        .map(|line| plain(line))
        .collect();
    // A connect needs no answer of the deployment when no client moves: it
    // is the connected one then, and the end says whether it answers,
    // as the menu says it after the next check. A connect that moved a
    // client had the answer.
    let unanswered = ran.succeeded()
        && matches!(operation, Operation::Connect(_))
        && status.names_no_client()
        && seams.program.answers(&context.base_url) == Some(false);
    let outcome = if unanswered {
        End::operation_failed(
            format!("Can't reach {name}"),
            Some(format!(
                "{name} does not answer. It is the host in use now: your clients reach it once it answers."
            )),
        )
    } else if ran.succeeded() {
        match operation.done(&name, &status) {
            Some(title) => {
                let (title, body) = match said {
                    Some(said) => (said.title, said.body),
                    None => (title, None),
                };
                let body: Vec<String> = body.into_iter().chain(left_out).collect();
                End::operation(title, (!body.is_empty()).then(|| body.join(" ")), &status)
            }
            None => {
                // The title names what is connected, so the body only says
                // what is left: no sentence of the run twice.
                let connected = connected_to(home, context);
                let connected: Vec<&str> = connected.iter().map(|app| app.label).collect();
                let body = if connected.is_empty() || !matches!(operation, Operation::ConnectAll(_))
                {
                    status.closing().map(|text| plain(&text))
                } else {
                    (!left_out.is_empty()).then(|| left_out.join(" "))
                };
                End::operation(operation.nothing(&connected), body, &status)
            }
        }
    } else if ran.cancelled {
        End::operation_cancelled(operation.not_done(&name, false), not_put_back(&status))
    } else {
        let some = setups(home).iter().any(|setup| !before.contains(setup));
        End::operation_failed(
            operation.not_done(&name, some),
            status.operation_failure().map(|text| plain(&text)),
        )
    };
    // A connect of the host that failed: its line says why.
    let connects = match operation {
        Operation::Connect(_) | Operation::SignIn(_) => true,
        // Only when it left the host not connected: a host that connected
        // while a client failed did not fail.
        Operation::ConnectAll(_) => host.is_some() && connects_host(context, seams),
        Operation::Disconnect(_) => false,
    };
    if connects && !ran.succeeded() && !ran.cancelled {
        // The warning of the run says it in one sentence; the last
        // paragraph has what the run printed before it too.
        let why = status
            .failure()
            .or_else(|| status.operation_failure())
            .map(|text| plain(&text))
            .unwrap_or_else(|| outcome.text.clone());
        seams
            .runs
            .set_host_failure(Some((context.base_url.clone(), why)));
    }
    end(seams, &tracked, outcome, ran.cancelled);
    ran.succeeded()
}

/// What a cancelled run could not put back, from its last lines. `None`:
/// it said that every client is as it was before. A run that said neither
/// was ended before it finished.
fn not_put_back(status: &RunStatus) -> Option<String> {
    let lines: Vec<String> = status.lines().iter().map(|line| plain(line)).collect();
    if lines.iter().any(|line| line.starts_with(PUT_BACK)) {
        return None;
    }
    let from = lines.iter().position(|line| line.starts_with(NOT_PUT_BACK));
    Some(match from {
        Some(from) => lines[from..].join(" "),
        None => NOT_FINISHED.to_owned(),
    })
}

/// The deployment of `context` keeps the setup of the app: a connect of
/// it needs no approval.
fn keeps_setup(home: &Path, context: &Context, app: &App) -> bool {
    if !context.setup_refresh {
        return false;
    }
    let connected = receipt::load(home, app.id)
        .ok()
        .flatten()
        .is_some_and(|receipt| {
            contexts::load(home)
                .ready()
                .ok()
                .and_then(|contexts| contexts.by_address(&receipt.base_url).cloned())
                .is_some_and(|of| of.id == context.id)
        });
    connected || remembered::load(home, context, app.id).is_some()
}

/// `archestra bridge start` ([`Job::BridgeStart`]) or `archestra bridge
/// stop`. A failure is a notice in the log; the menu shows the end.
///
/// A start that the person cancelled is neither: they ended it, and the
/// menu shows the MCP bridge as it was before. Nothing is taken back: a
/// start that waits for the approval in the browser wrote nothing yet, and
/// the next start finishes one that was past it.
fn bridge(job: Job, fallback: &str, cancel: Cancel, seams: &Seams<'_>) {
    let command = if job == Job::BridgeStart {
        "start"
    } else {
        "stop"
    };
    let Some(_running) = seams.runs.begin(job, cancel.clone()) else {
        return busy(seams);
    };
    let ran = run(seams, &["bridge", command], &cancel);
    if !ran.succeeded() && !cancel.asked() {
        seams.desktop.notify(Notice::failed(&ran, fallback));
    }
}

/// Runs `archestra <arguments>`: a dialog and the log show the lines it
/// printed.
fn run(seams: &Seams<'_>, arguments: &[&str], cancel: &Cancel) -> Ran {
    let arguments: Vec<String> = arguments.iter().map(|word| (*word).to_owned()).collect();
    seams.program.run(&arguments, cancel)
}

/// "Add from profile": the person chooses the profile that a Connect page
/// downloaded, and its deployment is added ([`add_host`]). The title of the
/// dialog says where a profile comes from, for a person who has none yet.
fn add_from_file(seams: &Seams<'_>) {
    let question = FileQuestion {
        title: profile_title(),
        filters: vec![
            (
                format!("{PRODUCT} profile ({PROFILE_PATTERN})"),
                PROFILE_PATTERN.to_owned(),
            ),
            ("All files".to_owned(), "*".to_owned()),
        ],
        otherwise: "This desktop has no window to choose a file. Run archestra context add <file> in a terminal, with the profile that the Connect page downloads.".to_owned(),
    };
    let Some(path) = seams.desktop.choose_file(&question) else {
        return;
    };
    // What is no profile is refused here: the run would say the same with
    // the path of the file.
    if let Err(reason) = context_file::read(&path) {
        return seams.desktop.tell(&not_added(&reason));
    }
    add_host(&path, seams);
}

/// The hosts window of a desktop with no window of its own: a list of the
/// hosts with their states and "Add from profile", then for a host what
/// to do with it. It comes back to the list after each change, until the
/// person closes it.
///
/// The list is a dialog that the person reads, so the restart after an
/// update waits for it as for every dialog ([`Runs::quiet`]). A second
/// "Manage hosts" while it is open opens no second list.
fn manage_hosts(seams: &Seams<'_>) -> After {
    let home = seams.env.home();
    let Some(_open) = seams.runs.open_hosts() else {
        return After::Nothing;
    };
    loop {
        let view = super::snapshot::hosts(home, None, seams.runs);
        let mut rows: Vec<String> = view
            .hosts
            .iter()
            .map(|host| {
                let mut row = format!("{} · {} · {}", host.shown, host.state, host.address);
                if let Some(last_used) = &host.last_used {
                    row = format!("{row} · {last_used}");
                }
                row
            })
            .collect();
        rows.push(model::ADD_FROM_PROFILE.to_owned());
        let question = ListQuestion {
            title: model::HOSTS_TITLE.to_owned(),
            text: view
                .note
                .clone()
                .unwrap_or_else(|| "Choose a host, or add one.".to_owned()),
            rows,
            yes: "Choose".to_owned(),
            no: "Close".to_owned(),
            otherwise: "This desktop has no window to manage hosts. Run archestra context --help in a terminal.".to_owned(),
        };
        let Some(chosen) = seams.desktop.choose(&question) else {
            return After::Nothing;
        };
        let action = match view.hosts.get(chosen) {
            Some(host) => {
                let mut choices = vec![host.toggle.clone(), ("Rename", host.rename.clone())];
                if let Some(revoke) = &host.revoke {
                    choices.push((model::REVOKE, revoke.clone()));
                }
                choices.push(("Remove", host.remove.clone()));
                let question = ListQuestion {
                    title: model::HOSTS_TITLE.to_owned(),
                    text: format!("{} ({})", host.shown, host.address),
                    rows: choices
                        .iter()
                        .map(|(label, _)| (*label).to_owned())
                        .collect(),
                    yes: "Choose".to_owned(),
                    no: "Back".to_owned(),
                    otherwise: String::new(),
                };
                match seams.desktop.choose(&question) {
                    Some(index) => choices[index].1.clone(),
                    None => continue,
                }
            }
            None => Action::AddContext,
        };
        // Each action says by itself when a run is in work: one that ended
        // while the person chose may go on.
        let after = perform(&action, seams);
        if after != After::Nothing {
            return after;
        }
    }
}

/// What `archestra context add <target> --use` does: the deployment of the
/// address of a link is a context, and the connected one, in the status of
/// that operation. A deployment that is a context already is only
/// connected. What stops the add is a message with the reason, and nothing
/// changes.
fn add_and_use(target: &str, seams: &Seams<'_>) {
    let home = seams.env.home();
    let Some(Adding { context, was_known }) = add_context(target, None, AfterAdd::AsItIs, seams)
    else {
        return;
    };
    // The first deployment of a computer is the connected one at once.
    if is_connected(home, &context.name) {
        return;
    }
    let name = shown(&context);
    let said = Said {
        title: if was_known {
            format!("{name} is on this computer already")
        } else {
            format!("Added {name}")
        },
        body: Some(format!("{PRODUCT} now uses it.")),
    };
    connect_host(&context, Some(said), seams);
}

/// Connects the host of `context`, the one click for it: a host whose
/// deployment gives this computer a credential, and for which it has none,
/// gets it first, with one approval in the browser, and then connects with
/// every client (`archestra login`). Any other connects as it is (`archestra
/// context use`). A deployment that does not answer connects as it is: the
/// end of the run says that it cannot be reached.
fn connect_host(context: &Context, said: Option<Said>, seams: &Seams<'_>) -> bool {
    // The host connects from here on, before its run begins: the question
    // of what it offers takes as long as the host takes to answer. Its line
    // says so at once, and the menu, which stays open at the click on a
    // host, takes no second click that would start a run beside this one
    // ([`Runs::busy`]). With a run in work this connect does not begin, as
    // its run would not, and it changes no line of a host.
    let Some(_connecting) = seams.runs.join_before_the_run(&context.base_url) else {
        busy(seams);
        return false;
    };
    let home = seams.env.home();
    let origin = crate::connect::remote::origin_of(&context.base_url);
    let has_credential = crate::grant::signed_in(home, &origin).is_some();
    // One that gives no manifest now (a proxy in its place, no answer, a
    // version from before) connects as it is: it is the connected host
    // then, and the checks of the tray icon find what it offers. Not the
    // host that is connected already. A switch to it does nothing and ends
    // well, so when it said before that it signs this computer in, the
    // sign-in runs and says what is wrong.
    let signs_in = || {
        seams
            .program
            .offers_credential(&context.base_url)
            .unwrap_or_else(|| {
                is_connected(home, &context.name)
                    && context.offer().is_some_and(|offer| offer.sign_in)
            })
    };
    if !has_credential && signs_in() {
        operate(&Operation::SignIn(context), said, seams)
    } else {
        operate(&Operation::Connect(context), said, seams)
    }
}

/// What `archestra context add <file>` does: the deployment of a profile is
/// a host of this computer. Adding connects nothing, the person connects
/// the host with a click on it. The first host of a computer, which the add
/// makes the current one, is disconnected until then. A deployment that
/// does not answer is added too: the profile names it.
fn add_host(file: &Path, seams: &Seams<'_>) {
    // The menu and the hosts window list the host that was added.
    let _ = add_context(
        &file.to_string_lossy(),
        Some(file),
        AfterAdd::Disconnected,
        seams,
    );
}

/// What an add leaves of a new context that the run made the connected one
/// (the first context of a computer).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AfterAdd {
    /// It stays connected: the caller connects it next.
    AsItIs,
    /// It is disconnected until the person connects it.
    Disconnected,
}

/// What an add left: the context of the target, and whether it was one
/// before.
struct Adding {
    context: Context,
    was_known: bool,
}

/// `archestra context add <target>`, a profile (`file`) or the address of a
/// link. `None`: it added nothing, and the person was told why.
fn add_context(
    target: &str,
    file: Option<&Path>,
    added: AfterAdd,
    seams: &Seams<'_>,
) -> Option<Adding> {
    let home = seams.env.home();
    // The address and the deployment of the target, read before the run:
    // the run takes the profile away.
    let (address, deployment) = match file {
        Some(file) => context_file::read(file)
            .ok()
            .map_or((None, None), |profile| {
                (Some(profile.base_url), profile.deployment_id)
            }),
        None => (Some(target.to_owned()), None),
    };
    // The run and what follows it hold the switch: no other run writes the
    // contexts in between.
    let Some(_running) = seams.runs.begin(Job::Switch, Cancel::default()) else {
        busy(seams);
        return None;
    };
    let before = contexts::load(home).ready().ok();
    let known: Vec<String> = before
        .as_ref()
        .map(|contexts| contexts.contexts.iter().map(|c| c.id.clone()).collect())
        .unwrap_or_default();
    let connected_before = before.as_ref().is_some_and(|c| c.connected().is_some());
    let ran = run(seams, &["context", "add", target], &Cancel::default());
    // The deployment of the target: the context that the run added, else
    // the one of its address or of its deployment.
    let mut contexts = contexts::load(home)
        .ready()
        .ok()
        .filter(|_| ran.succeeded());
    let found = contexts.as_ref().and_then(|contexts| {
        contexts
            .contexts
            .iter()
            .find(|context| !known.contains(&context.id))
            .or_else(|| address.as_deref().and_then(|a| contexts.by_address(a)))
            .or_else(|| {
                deployment
                    .as_deref()
                    .and_then(|d| contexts.by_deployment(d))
            })
            .cloned()
    });
    let Some(context) = found else {
        let said = ran
            .failure()
            .unwrap_or_else(|| "the run did not end".to_owned());
        // The command names the file by its path; the person chose it a
        // moment ago.
        let reason = file
            .and_then(|file| {
                let start = format!("archestra did not use {}: ", file.display());
                said.strip_prefix(&start)
            })
            .unwrap_or(&said);
        seams.desktop.tell(&not_added(reason));
        return None;
    };
    let was_known = known.contains(&context.id);
    // A new context that the add made the connected one has no clients and
    // no MCP bridge yet: marking it disconnected stops nothing.
    if added == AfterAdd::Disconnected
        && !was_known
        && !connected_before
        && let Some(contexts) = contexts.as_mut()
        && contexts.connected().is_some_and(|c| c.id == context.id)
    {
        contexts.disconnected = true;
        if let Err(error) = contexts::save(home, contexts) {
            tracing::warn!("the added host stays connected: {error}");
        }
    }
    Some(Adding { context, was_known })
}

/// The title of the dialog that asks for a profile. It says where a
/// profile comes from: a person who has none learns it where they look for
/// the file.
fn profile_title() -> String {
    format!("Choose a profile. Get one here: {PROFILE_SOURCE}")
}

/// What a file that is no profile gets, with where a profile comes from.
pub const NO_PROFILE: &str = "This file is not the profile of a deployment. Get one here: web app of the deployment → Connect → Download its profile.";

/// Why a deployment was not added, in a message.
fn not_added(reason: &str) -> String {
    let reason = reason.trim().trim_end_matches('.');
    if reason.ends_with("not a context file") || reason.ends_with("for a context file") {
        NO_PROFILE.to_owned()
    } else {
        plain(&format!("The deployment was not added: {reason}."))
    }
}

/// "Rename": a window asks for the name, the one thing of a deployment
/// that a person chooses, and shows the address, which says which
/// deployment it is under any name. An empty or an unchanged name changes
/// nothing. One that is refused is said in a message, and the window opens
/// again with what the person typed.
fn rename(name: &str, seams: &Seams<'_>) {
    let home = seams.env.home();
    let Some(context) = known(home, name) else {
        return;
    };
    let mut text = shown(&context);
    loop {
        let question = TextQuestion {
            title: "Rename deployment".to_owned(),
            label: "Name:".to_owned(),
            text: text.clone(),
            note: Some(format!("Address: {}", context.base_url)),
            yes: "Rename".to_owned(),
            no: "Cancel".to_owned(),
            otherwise: format!(
                "This desktop has no window to type a name. Run archestra context rename {} <new name> in a terminal.",
                crate::connect::commands::shell_word(&context.name)
            ),
        };
        let Some(answer) = seams.desktop.ask_text(&question) else {
            return;
        };
        match renamed(&context, &answer, seams) {
            Renamed::Done => return,
            Renamed::Refused => text = answer.trim().to_owned(),
        }
    }
}

/// Renames the deployment `name` to `typed`, as a window that edits the
/// name in place hands it over: no question, and a message when the name
/// is refused, after which the window shows the name of before.
pub fn rename_to(name: &str, typed: &str, seams: &Seams<'_>) -> After {
    if let Some(context) = known(seams.env.home(), name) {
        renamed(&context, typed, seams);
    }
    After::Nothing
}

/// What came of one name for a deployment.
enum Renamed {
    /// It has the name, or keeps its own: an empty name or the same one
    /// changes nothing, and an error of the file is a notification.
    Done,
    /// The name is taken, or the rule refuses it: the person was told.
    Refused,
}

/// Gives `context` the name `typed`, without the spaces around it.
fn renamed(context: &Context, typed: &str, seams: &Seams<'_>) -> Renamed {
    let home = seams.env.home();
    let new_name = typed.trim();
    if new_name.is_empty() || new_name == shown(context) || new_name == context.name {
        return Renamed::Done;
    }
    let renamed = {
        let Some(_running) = seams.runs.begin(Job::Contexts, Cancel::default()) else {
            busy(seams);
            return Renamed::Done;
        };
        contexts::rename(home, &context.name, new_name)
    };
    match renamed {
        Ok(()) => Renamed::Done,
        Err(ContextError::NameTaken(taken)) => {
            seams
                .desktop
                .tell(&format!("Another deployment has the name {taken}."));
            Renamed::Refused
        }
        Err(ContextError::BadName(_)) => {
            seams
                .desktop
                .tell("A name has at most 63 characters and does not begin with -.");
            Renamed::Refused
        }
        Err(error) => {
            seams
                .desktop
                .notify(Notice::warning(plain(&error.to_string())));
            Renamed::Done
        }
    }
}

/// "Revoke" of a host: `archestra logout --context <name>`, the Revoke of
/// this device on the host's Connect page from this side. The apps of the
/// sign-in come off, the refresh token ends in the deployment, and so does
/// the device of the MCP bridge and the session uploads. The host stays:
/// a connect of it signs in again, with one approval in the browser.
fn revoke(context: &Context, seams: &Seams<'_>) {
    let shown = shown(context);
    let cancel = Cancel::default();
    let Some(_running) = seams.runs.begin(Job::SignOut, cancel.clone()) else {
        return busy(seams);
    };
    // The run takes off the apps of the sign-in, and the host with them:
    // each line says so until the run ends.
    let _leaving = seams.runs.leave(&context.base_url);
    let _apps: Vec<Marked<'_>> = crate::connect::commands::apps_of_grant(
        seams.env.home(),
        &crate::connect::remote::origin_of(&context.base_url),
    )
    .iter()
    .filter_map(|id| apps::find(id))
    .map(|app| seams.runs.mark_app(app.id, AppStatus::Disconnecting))
    .collect();
    let ran = run(seams, &["logout", "--context", &context.name], &cancel);
    if ran.succeeded() {
        seams.desktop.notify(Notice::plain(format!(
            "This computer is signed out of {shown}."
        )));
    } else {
        seams.desktop.tell(
            &ran.failure()
                .unwrap_or_else(|| format!("This computer could not be signed out of {shown}.")),
        );
    }
}

/// "Remove", with no question: every app that is connected to the context is
/// disconnected for good, as `archestra disconnect <app> --forget` does;
/// then `archestra context remove <name>`, which ends the setups that the
/// context remembers. An app that stays connected stops it: the context
/// stays.
///
/// Nothing else changes. The removal of the connected deployment leaves
/// no deployment connected: none of the others is switched to.
fn remove(name: &str, seams: &Seams<'_>) {
    let home = seams.env.home();
    if !seams.runs.idle() {
        return busy(seams);
    }
    let listed = match contexts::list(home) {
        Ok(listed) => listed,
        Err(error) => {
            return seams
                .desktop
                .notify(Notice::warning(plain(&error.to_string())));
        }
    };
    let Some(target) = listed.iter().find(|context| context.name == name) else {
        return;
    };
    let shown = names::shown(&target.name, &target.base_url);
    // The icon shows the deployment as not connected from the start.
    let leaving = seams.runs.leave(&target.base_url);
    for app in &target.apps {
        match disconnect(app, true, seams) {
            Disconnected::Yes => {}
            // The menu says what came of the cancel: the deployment stays.
            Disconnected::Cancelled => return,
            Disconnected::No(reason) => {
                // The deployment stays connected: the icon says so while
                // the message is open.
                drop(leaving);
                let why = reason
                    .map(|reason| format!(" {reason}"))
                    .unwrap_or_default();
                return seams.desktop.tell(&format!(
                    "{} could not be disconnected, so {shown} was not removed.{why}",
                    app.label
                ));
            }
        }
    }
    let Some(_running) = seams.runs.begin(Job::Contexts, Cancel::default()) else {
        return busy(seams);
    };
    let ran = run(
        seams,
        &["context", "remove", &target.name],
        &Cancel::default(),
    );
    if !ran.succeeded() {
        return seams
            .desktop
            .notify(Notice::failed(&ran, &format!("{shown} was not removed.")));
    }
    // What the removal warned of: the device that the deployment did not
    // unlink, the MCP bridge that did not stop.
    let warnings: Vec<String> = ran
        .lines
        .iter()
        .filter(|line| line.error && !line.text.trim().is_empty())
        .map(|line| plain(&line.text))
        .collect();
    if !warnings.is_empty() {
        seams.desktop.notify(Notice {
            text: warnings.join("\n"),
            failed: true,
        });
    }
}

/// A click on the line of a client: the app itself for an app of the
/// desktop (ChatGPT, Claude Desktop), the window of a client that has one
/// beside its command (Antigravity), else a terminal window that runs the
/// client's command, in the home folder of the person. Nothing is asked
/// first, and a client that is not connected opens as it is.
fn open_client(id: &str, seams: &Seams<'_>) {
    let Some(app) = apps::find(id) else {
        return;
    };
    if let Some(desktop) = &app.desktop {
        if let Err(error) = seams.desktop.open_app(desktop, seams.env) {
            tracing::warn!(app = id, %error, "a client did not open");
            seams.desktop.notify(Notice::warning(format!(
                "{} did not open. Start it from your apps.",
                app.label
            )));
        }
        return;
    }
    if let Some(windows) = &app.windows
        && seams.desktop.open_window(windows, seams.env)
    {
        return;
    }
    let Some(program) = app.program(seams.env, seams.runner) else {
        return seams.desktop.notify(Notice::warning(format!(
            "{} was not found on this computer.",
            app.label
        )));
    };
    // A command on `PATH` runs by its name, as the person types it: the
    // shell function of the startup check, which a connect puts in the
    // profile of the shell, then runs first. A program found elsewhere runs
    // by its path.
    let command = match app.program_on_path(seams.env, seams.runner) {
        Some(_) => OsString::from(app.command.unwrap_or_default()),
        None => program.into_os_string(),
    };
    if let Err(error) = seams.desktop.run_in_terminal(&command, seams.env.home()) {
        tracing::warn!(app = id, %error, "the terminal of a client did not open");
        seams.desktop.notify(Notice::warning(format!(
            "{} did not open: no terminal window started.",
            app.label
        )));
    }
}

/// Opens `address` in the browser, and says the address when it did not
/// open.
/// The page of a local MCP server in Archestra: the page of its catalog
/// item, or the MCP registry when the config file does not name the item.
/// An id is a UUID: one with other characters than those of a path segment
/// opens the registry too.
fn mcp_server_page(base_url: &str, channel: Option<&str>) -> String {
    let base_url = base_url.trim_end_matches('/');
    let segment = |channel: &&str| {
        !channel.is_empty()
            && channel
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    };
    match channel.filter(segment) {
        Some(channel) => format!("{base_url}/mcp/registry/{channel}"),
        None => format!("{base_url}/mcp/registry"),
    }
}

fn open_page(address: &str, seams: &Seams<'_>) {
    if !seams.desktop.open(address) {
        seams.desktop.notify(Notice::warning(format!(
            "The browser did not open. The address is {address}."
        )));
    }
}

/// The current context. `None` also when `contexts.json` cannot be used.
fn current(home: &Path) -> Option<Context> {
    contexts::load(home).ready().ok()?.current().cloned()
}

/// Why no context is the current one, as a command says it: there is
/// none yet, or the current one was removed.
fn no_current(home: &Path) -> Notice {
    let why = match contexts::context_of_run(home, contexts::Named::default()) {
        Err(error) => error.to_string(),
        Ok(_) => contexts::NO_CONTEXT.to_owned(),
    };
    Notice::warning(plain(&why))
}

/// The context with exactly this name, as the menu passes it.
fn known(home: &Path, name: &str) -> Option<Context> {
    let contexts = contexts::load(home).ready().ok()?;
    contexts
        .contexts
        .into_iter()
        .find(|context| context.name == name)
}

/// What a person reads for a context: the name they gave it, and for a
/// default name the host as an address has it.
fn shown(context: &Context) -> String {
    names::shown(&context.name, &context.base_url)
}

/// A text of the commands for a dialog or a notice: without the
/// backticks around commands and names.
fn plain(text: &str) -> String {
    text.replace('`', "")
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;

    use super::*;
    use crate::connect::command::{CommandEnv, CommandOutput};
    use crate::connect::paths::Paths;
    use crate::connect::plan::PROGRAM_VERSION;
    use crate::connect::receipt::{
        PART_DONE, PartStatus, RECEIPT_FORMAT, Receipt, SIGN_IN_NEEDED, SIGNED_IN, SignInStatus,
    };
    use crate::contexts::Contexts;
    use crate::tray::status::View;
    use crate::{layout, program};

    /// A local MCP server opens the page of its catalog item, else the
    /// registry: an id that is not one segment of a path opens no other
    /// page.
    #[test]
    fn a_local_mcp_server_opens_the_page_of_its_catalog_item() {
        let id = "0b6f6b1e-6c1d-4f3a-9b1a-2f5e8c7d9a10";
        assert_eq!(
            mcp_server_page("https://acme.example.com/", Some(id)),
            format!("https://acme.example.com/mcp/registry/{id}")
        );
        for channel in [None, Some(""), Some("../settings"), Some("a?b")] {
            assert_eq!(
                mcp_server_page("https://acme.example.com", channel),
                "https://acme.example.com/mcp/registry"
            );
        }
    }
    #[test]
    fn an_upload_of_the_sessions_goes_on_beside_the_clients_and_the_mcp_bridge() {
        let sessions = Job::Sessions;
        for beside in [
            Job::Connect(None),
            Job::Connect(Some("codex")),
            Job::Disconnect("codex"),
            Job::SignIn("codex"),
            Job::Bridge,
            Job::Switch,
            Job::Clients,
        ] {
            assert!(!sessions.conflicts(beside), "{beside:?}");
            assert!(!beside.conflicts(sessions), "{beside:?}");
        }
        for not_beside in [Job::Sessions, Job::Contexts, Job::SignOut] {
            assert!(sessions.conflicts(not_beside), "{not_beside:?}");
            assert!(not_beside.conflicts(sessions), "{not_beside:?}");
        }
        let runs = Runs::default();
        let _upload = runs
            .begin(Job::Sessions, Cancel::default())
            .expect("starts");
        assert!(!runs.busy());
        assert!(!runs.idle());
    }

    /// Finds no command: no app is asked anything.
    struct NoCommands;

    impl CommandRunner for NoCommands {
        fn find(&self, _: &str, _: &CommandEnv) -> Option<std::path::PathBuf> {
            None
        }

        fn run(&self, _: &Path, _: &[String], _: &CommandEnv) -> std::io::Result<CommandOutput> {
            unreachable!("no command is found")
        }
    }

    /// Finds one command, at a path, and runs none.
    struct FindsOnly(&'static str, std::path::PathBuf);

    impl CommandRunner for FindsOnly {
        fn find(&self, name: &str, _: &CommandEnv) -> Option<std::path::PathBuf> {
            (name == self.0).then(|| self.1.clone())
        }

        fn run(&self, _: &Path, _: &[String], _: &CommandEnv) -> std::io::Result<CommandOutput> {
            unreachable!("no command runs")
        }
    }

    /// What a scripted run does: it may write files, and gives its end.
    type Effect = Box<dyn FnOnce(&Path, &Cancel) -> Ran + Send>;

    /// The program, scripted: each run takes the next effect and records its
    /// arguments.
    struct Scripted {
        home: std::path::PathBuf,
        runs: Mutex<Vec<String>>,
        effects: Mutex<VecDeque<Effect>>,
        /// What [`Program::answers`] says of every deployment.
        answers: Option<bool>,
        /// What [`Program::offers_credential`] says of every deployment.
        credential: Option<bool>,
        /// The program that the tray icon runs: the installed one, which
        /// no test writes into `~/.archestra/bin` unless it says so.
        running: RunningProgram,
    }

    /// The SHA-256 of the program that the tray icon of a test runs.
    fn running_sha256() -> String {
        program::sha256_hex(b"the program that runs")
    }

    impl Scripted {
        fn new(home: &Path) -> Self {
            Self {
                home: home.to_owned(),
                runs: Mutex::default(),
                effects: Mutex::default(),
                running: RunningProgram {
                    sha256: Some(running_sha256()),
                    installed: true,
                },
                answers: None,
                credential: None,
            }
        }

        /// Every deployment gives this computer a credential (`true`), or
        /// gives none.
        fn offering_credential(self, offers: bool) -> Self {
            Self {
                credential: Some(offers),
                ..self
            }
        }

        /// Every deployment answers (`true`) or does not.
        fn answering(self, answers: bool) -> Self {
            Self {
                answers: Some(answers),
                ..self
            }
        }

        fn then(self, effect: impl FnOnce(&Path, &Cancel) -> Ran + Send + 'static) -> Self {
            self.effects.lock().unwrap().push_back(Box::new(effect));
            self
        }

        fn runs(&self) -> Vec<String> {
            self.runs.lock().unwrap().clone()
        }
    }

    impl Program for Scripted {
        fn run(&self, arguments: &[String], cancel: &Cancel) -> Ran {
            self.runs.lock().unwrap().push(arguments.join(" "));
            let effect = self.effects.lock().unwrap().pop_front();
            effect.map_or_else(|| said(0, &[]), |effect| effect(&self.home, cancel))
        }

        fn answers(&self, _base_url: &str) -> Option<bool> {
            self.answers
        }

        fn offers_credential(&self, _base_url: &str) -> Option<bool> {
            self.credential
        }

        fn running(&self) -> RunningProgram {
            self.running.clone()
        }
    }

    /// The person at the desktop, with what a test has them do.
    #[derive(Default)]
    struct Person {
        told: Mutex<Vec<String>>,
        /// What the person types into each window that asks for a text.
        /// `None`: Cancel.
        typed: Mutex<VecDeque<Option<String>>>,
        text_questions: Mutex<Vec<TextQuestion>>,
        /// The file that the person chooses in each dialog. `None`: Cancel.
        chosen: Mutex<VecDeque<Option<PathBuf>>>,
        file_questions: Mutex<Vec<FileQuestion>>,
        notices: Mutex<Vec<Notice>>,
        opened: Mutex<Vec<String>>,
        /// The browser does not open.
        no_browser: bool,
        /// The terminal windows that opened: the program of each, and the
        /// folder it started in.
        terminals: Mutex<Vec<(PathBuf, PathBuf)>>,
        /// The apps of the desktop that started, by bundle identifier.
        apps_opened: Mutex<Vec<String>>,
        /// A client that has a window beside its command has it here.
        has_window: bool,
        /// The apps that run now, by id: the person may work in them.
        apps_running: Mutex<Vec<&'static str>>,
        /// No terminal window opens.
        no_terminal: bool,
        /// The runs that started: the key of each.
        windows: Mutex<Vec<String>>,
        /// Each status as it changed.
        drawn: Mutex<Vec<View>>,
    }

    impl Person {
        /// A person who types these texts, one in each window that asks.
        fn typing(texts: &[Option<&str>]) -> Self {
            Self {
                typed: Mutex::new(texts.iter().map(|text| text.map(str::to_owned)).collect()),
                ..Self::default()
            }
        }

        /// A person who chooses this file in the dialog.
        fn choosing(file: Option<&Path>) -> Self {
            Self {
                chosen: Mutex::new([file.map(Path::to_owned)].into()),
                ..Self::default()
            }
        }

        fn notices(&self) -> Vec<Notice> {
            self.notices.lock().unwrap().clone()
        }

        fn told(&self) -> Vec<String> {
            self.told.lock().unwrap().clone()
        }

        /// The text that each window for a text opened with.
        fn fields(&self) -> Vec<String> {
            let questions = self.text_questions.lock().unwrap();
            questions
                .iter()
                .map(|question| question.text.clone())
                .collect()
        }

        /// The title of each run as it ended, as the menu shows it.
        fn ends(&self) -> Vec<String> {
            self.drawn
                .lock()
                .unwrap()
                .iter()
                .filter(|view| !view.running)
                .map(|view| view.title.clone())
                .collect()
        }

        fn texts(&self) -> Vec<String> {
            self.notices()
                .into_iter()
                .map(|notice| notice.text)
                .collect()
        }
    }

    impl Desktop for Person {
        fn tell(&self, text: &str) {
            self.told.lock().unwrap().push(text.to_owned());
        }

        fn ask_text(&self, question: &TextQuestion) -> Option<String> {
            self.text_questions.lock().unwrap().push(question.clone());
            self.typed
                .lock()
                .unwrap()
                .pop_front()
                .expect("a text for the window")
        }

        fn choose_file(&self, question: &FileQuestion) -> Option<PathBuf> {
            self.file_questions.lock().unwrap().push(question.clone());
            self.chosen
                .lock()
                .unwrap()
                .pop_front()
                .expect("a file for the dialog")
        }

        fn notify(&self, notice: Notice) {
            self.notices.lock().unwrap().push(notice);
        }

        fn open(&self, url: &str) -> bool {
            self.opened.lock().unwrap().push(url.to_owned());
            !self.no_browser
        }

        fn open_text(&self, path: &Path) -> bool {
            self.opened
                .lock()
                .unwrap()
                .push(format!("text:{}", path.display()));
            true
        }

        fn open_app(&self, app: &apps::DesktopApp, _: &Environment) -> std::io::Result<()> {
            self.apps_opened
                .lock()
                .unwrap()
                .push(app.bundle_ids[0].to_owned());
            Ok(())
        }

        fn open_window(&self, windows: &apps::Windows, _: &Environment) -> bool {
            if self.has_window {
                self.apps_opened
                    .lock()
                    .unwrap()
                    .push(windows.bundle_ids[0].to_owned());
            }
            self.has_window
        }

        fn app_runs(&self, app: &App, _: &Environment) -> bool {
            self.apps_running.lock().unwrap().contains(&app.id)
        }

        fn run_in_terminal(&self, command: &OsStr, folder: &Path) -> std::io::Result<()> {
            if self.no_terminal {
                return Err(std::io::Error::other("no terminal"));
            }
            self.terminals
                .lock()
                .unwrap()
                .push((command.into(), folder.to_path_buf()));
            Ok(())
        }

        fn run_started(&self, tracked: &Arc<Tracked>) {
            self.windows.lock().unwrap().push(tracked.key().to_owned());
        }

        fn status_changed(&self, tracked: &Arc<Tracked>) {
            self.drawn.lock().unwrap().push(tracked.status().view());
        }
    }

    /// A Claude Code session in the home folder, in a folder that is no
    /// repo.
    fn write_session(home: &Path, id: &str, prompt: &str) {
        let folder = home.join(".claude/projects/-work");
        std::fs::create_dir_all(&folder).expect("the folder of the sessions");
        let cwd = home.join("work").to_string_lossy().into_owned();
        let text = serde_json::json!({
            "type": "user", "cwd": cwd, "timestamp": "2026-12-14T10:00:00Z",
            "message": {"role": "user", "content": prompt},
        });
        std::fs::write(folder.join(format!("{id}.jsonl")), format!("{text}\n")).expect("a session");
    }

    /// A run that ended with `code` and printed `lines` (`!` first: on the
    /// error stream).
    fn said(code: i32, lines: &[&str]) -> Ran {
        Ran {
            code: Some(code),
            lines: lines
                .iter()
                .map(|line| match line.strip_prefix('!') {
                    Some(text) => Line {
                        text: text.to_owned(),
                        error: true,
                    },
                    None => Line {
                        text: (*line).to_owned(),
                        error: false,
                    },
                })
                .collect(),
            cancelled: false,
        }
    }

    fn write_receipt(home: &Path, app: &str, base_url: &str, setup_id: &str) {
        Receipt {
            format: RECEIPT_FORMAT,
            client_id: app.to_owned(),
            deployment_id: None,
            base_url: base_url.to_owned(),
            setup_id: setup_id.to_owned(),
            revision: 1,
            connected_at: "2026-12-11T12:00:00Z".to_owned(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths: Paths::default(),
            undo: Vec::new(),
            revoke_token: "token".to_owned(),
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
            origins: Vec::new(),
        }
        .save(home)
        .expect("a receipt");
    }

    /// "Connect all" with nothing to do names the client that is connected,
    /// also when its receipt has another address of the same deployment:
    /// `connect --all` counts it as connected, and so does the title.
    #[test]
    fn connect_all_with_nothing_to_do_names_a_client_at_another_address_of_the_deployment() {
        let home = home();
        let mut contexts = contexts::load(home.path()).ready().expect("contexts");
        let acme = contexts.find("acme").expect("acme").id.clone();
        contexts.by_id_mut(&acme).expect("acme").deployment_id = Some("d-1".to_owned());
        contexts::save(home.path(), &contexts).expect("save");
        write_receipt(
            home.path(),
            "claude-code",
            "https://old.acme.example.com",
            "setup",
        );
        let mut receipt = receipt::load(home.path(), "claude-code")
            .expect("a receipt")
            .expect("a receipt");
        receipt.deployment_id = Some("d-1".to_owned());
        receipt.save(home.path()).expect("a receipt");
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                0,
                &[
                    "",
                    "Claude Code is already connected to Archestra.",
                    "Connect Cursor on the Connect page.",
                ],
            )
        });
        let person = Person::default();
        perform(&Action::ConnectAll, &test.seams(&program, &person));
        // The menu says it, with no notification.
        let last = person
            .drawn
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("the end");
        assert_eq!(
            (last.title.as_str(), last.body.as_deref()),
            (
                "Claude Code is already connected to Archestra",
                Some("Connect Cursor on the Connect page.")
            )
        );
        assert!(person.notices().is_empty());
    }

    /// What the check of the tray icon found at `acme`: a deployment that
    /// signs this computer in and offers Claude Code.
    fn signing_in_check() -> Check {
        Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: true,
            offered: Some(vec!["claude-code".to_owned()]),
            page_only: Vec::new(),
            sign_in: true,
            outdated: Vec::new(),
            proxies: Vec::new(),
            proposals: Vec::new(),
        }
    }

    /// A computer connected and signed in before a connect linked the MCP
    /// bridge: a check links it with the sign-in and starts it, with no
    /// click and no approval in the browser. Then it is set up, and later
    /// checks leave it as it is.
    #[test]
    fn a_check_links_the_bridge_of_a_signed_in_computer_with_no_click() {
        use crate::grant::tests::{Started, connected_to, signed_in_home};
        let (home, remote, fake) = signed_in_home();
        connected_to(home.path(), remote.base_url());
        let check = Check {
            base_url: remote.base_url().to_owned(),
            ..signing_in_check()
        };
        // No answer, or no sign-in offered: nothing to link with.
        for unusable in [
            Check {
                reachable: false,
                ..check.clone()
            },
            Check {
                sign_in: false,
                ..check.clone()
            },
        ] {
            assert_eq!(bridge_to_link(home.path(), &unusable), None);
        }
        assert_eq!(
            bridge_to_link(home.path(), &check).as_deref(),
            Some(remote.base_url())
        );

        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        let memory = AutoConnect::default();
        let started = Started::default();
        // A run in work: the link waits for the next check.
        {
            let _running = test.runs.begin(Job::Clients, Cancel::default());
            assert!(!auto_link_bridge(
                &check,
                &memory,
                &test.seams(&program, &person),
                &started
            ));
        }
        assert!(auto_link_bridge(
            &check,
            &memory,
            &test.seams(&program, &person),
            &started
        ));
        let contexts = contexts::load(home.path()).ready().expect("contexts");
        let context = contexts.connected().expect("connected");
        assert!(context.is_linked(home.path()));
        assert_eq!(
            *started.0.lock().unwrap(),
            [context.bridge_config_path(home.path()).expect("config")]
        );
        assert_eq!(fake.lock().unwrap().devices.len(), 1);
        assert!(test.runs.idle());
        assert!(program.runs().is_empty());
        assert!(person.notices().is_empty());

        // Set up: the next checks leave it as it is, also once the person
        // stopped it.
        assert_eq!(bridge_to_link(home.path(), &check), None);
        assert!(!auto_link_bridge(
            &check,
            &memory,
            &test.seams(&program, &person),
            &started
        ));
        assert_eq!(fake.lock().unwrap().devices.len(), 1);
        let config = context.bridge_config_path(home.path()).expect("config");
        crate::bridge::turn_off(&config).expect("off");
        assert_eq!(bridge_to_link(home.path(), &check), None);

        // Turned off by a logout, and signed in again: it links again.
        crate::bridge::turn_on(&config).expect("on");
        assert!(crate::bridge::turn_off_for_sign_out(&config).expect("off"));
        assert_eq!(
            bridge_to_link(home.path(), &check).as_deref(),
            Some(remote.base_url())
        );
    }

    /// With no sign-in, nothing links; a link that did not happen is not
    /// tried again at every check.
    #[test]
    fn with_no_sign_in_or_a_recent_try_the_bridge_is_not_linked() {
        use crate::grant::tests::{Started, connected_to, signed_in_home};
        let (signed_in, remote, fake) = signed_in_home();
        let check = Check {
            base_url: remote.base_url().to_owned(),
            ..signing_in_check()
        };
        let home = tempfile::tempdir().expect("home");
        connected_to(home.path(), remote.base_url());
        assert_eq!(bridge_to_link(home.path(), &check), None);

        connected_to(signed_in.path(), remote.base_url());
        let test = Test::new(signed_in.path());
        let program = Scripted::new(signed_in.path());
        let person = Person::default();
        let memory = AutoConnect::default();
        *memory.bridge_tried.lock().unwrap() = Some((remote.base_url().to_owned(), Instant::now()));
        let started = Started::default();
        assert!(!auto_link_bridge(
            &check,
            &memory,
            &test.seams(&program, &person),
            &started
        ));
        assert!(started.0.lock().unwrap().is_empty());
        assert!(fake.lock().unwrap().devices.is_empty());
    }

    /// Claude Code is on the computer of `home`.
    fn with_claude_code(home: &Path) {
        let program = home.join(".local/bin/claude");
        std::fs::create_dir_all(program.parent().expect("a folder")).expect("folder");
        std::fs::write(&program, "").expect("claude");
    }

    /// A client on `PATH` opens by its name, as the person types it: the
    /// shell function of its startup check, which a connect writes in the
    /// profile of the shell, runs first.
    #[test]
    fn a_client_on_the_path_opens_by_its_name() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        let runner = FindsOnly("codex", home.path().join("bin/codex"));
        let seams = Seams {
            runner: &runner,
            ..test.seams(&program, &person)
        };
        assert_eq!(
            perform(&Action::Open { app: "codex" }, &seams),
            After::Nothing
        );
        assert_eq!(
            *person.terminals.lock().unwrap(),
            [(PathBuf::from("codex"), home.path().to_path_buf())]
        );
        assert!(person.notices().is_empty());
    }

    /// A click on the line of a client opens it: a terminal window that
    /// runs its program, in the home folder. No run of the program starts,
    /// and nothing is asked. A client that is not found, or a desktop with
    /// no terminal, says so.
    #[test]
    fn a_click_on_a_client_opens_it_in_a_terminal() {
        let home = home();
        with_claude_code(home.path());
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        assert_eq!(
            perform(
                &Action::Open { app: "claude-code" },
                &test.seams(&program, &person)
            ),
            After::Nothing
        );
        assert_eq!(
            *person.terminals.lock().unwrap(),
            [(
                home.path().join(".local/bin/claude"),
                home.path().to_path_buf()
            )]
        );
        assert!(program.runs().is_empty());
        assert!(person.notices().is_empty());
        assert!(test.runs.idle());

        // Codex is not on this computer.
        perform(
            &Action::Open { app: "codex" },
            &test.seams(&program, &person),
        );
        assert_eq!(person.terminals.lock().unwrap().len(), 1);
        assert_eq!(
            person.notices().last().map(|notice| notice.text.as_str()),
            Some("Codex was not found on this computer.")
        );

        let person = Person {
            no_terminal: true,
            ..Person::default()
        };
        perform(
            &Action::Open { app: "claude-code" },
            &test.seams(&program, &person),
        );
        assert_eq!(
            person.notices().last().map(|notice| notice.text.as_str()),
            Some("Claude Code did not open: no terminal window started.")
        );
    }

    /// Claude Desktop is an app of the desktop with no command at all: a
    /// click opens the app. No run of the program starts, and nothing is
    /// asked.
    #[test]
    fn a_click_on_claude_desktop_opens_the_app() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        assert_eq!(
            perform(
                &Action::Open {
                    app: "claude-desktop"
                },
                &test.seams(&program, &person)
            ),
            After::Nothing
        );
        assert_eq!(
            *person.apps_opened.lock().unwrap(),
            ["com.anthropic.claudefordesktop"]
        );
        assert!(person.terminals.lock().unwrap().is_empty());
        assert!(program.runs().is_empty());
        assert!(person.notices().is_empty());
        assert!(test.runs.idle());
    }

    /// ChatGPT is an app of the desktop: a click opens the app, never its
    /// command (`codex`) in a terminal.
    #[test]
    fn a_click_on_chatgpt_opens_the_app_not_a_terminal() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        let runner = FindsOnly("codex", home.path().join("bin/codex"));
        let seams = Seams {
            runner: &runner,
            ..test.seams(&program, &person)
        };
        assert_eq!(
            perform(&Action::Open { app: "chatgpt" }, &seams),
            After::Nothing
        );
        assert_eq!(*person.apps_opened.lock().unwrap(), ["com.openai.codex"]);
        assert!(person.terminals.lock().unwrap().is_empty());
        assert!(person.notices().is_empty());
        assert!(program.runs().is_empty());
    }

    /// Antigravity is an app and a command: a click opens the app where it
    /// is installed, and a terminal with `agy` where only that is.
    #[test]
    fn a_click_on_antigravity_opens_its_window_or_else_its_command() {
        for has_window in [true, false] {
            let home = home();
            let test = Test::new(home.path());
            let program = Scripted::new(home.path());
            let person = Person {
                has_window,
                ..Person::default()
            };
            let runner = FindsOnly("agy", home.path().join("bin/agy"));
            let seams = Seams {
                runner: &runner,
                ..test.seams(&program, &person)
            };
            assert_eq!(
                perform(&Action::Open { app: "antigravity" }, &seams),
                After::Nothing
            );
            assert_eq!(
                person.apps_opened.lock().unwrap().len(),
                usize::from(has_window)
            );
            assert_eq!(
                person.terminals.lock().unwrap().len(),
                usize::from(!has_window)
            );
            assert!(person.notices().is_empty());
        }
    }

    /// A signed-in computer connects an app that is new on it with the
    /// sign-in, with no question and no approval, and says so once.
    #[test]
    fn a_new_app_connects_on_its_own_with_the_sign_in() {
        let home = home();
        with_claude_code(home.path());
        let check = signing_in_check();
        let test = Test::new(home.path());
        // Not signed in: nothing waits, a connect would need the browser.
        assert!(waiting_apps(&test.env, &NoCommands, &check).is_empty());
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        assert_eq!(
            waiting_apps(&test.env, &NoCommands, &check),
            ["claude-code"]
        );
        // A deployment that does not sign in, or does not answer: none.
        for other in [
            Check {
                sign_in: false,
                ..signing_in_check()
            },
            Check {
                reachable: false,
                ..signing_in_check()
            },
        ] {
            assert!(waiting_apps(&test.env, &NoCommands, &other).is_empty());
        }

        let program = Scripted::new(home.path()).then(|home, _| {
            write_receipt(home, "claude-code", "https://acme.example.com", "setup");
            said(0, &[])
        });
        let person = Person::default();
        let memory = AutoConnect::default();
        assert!(auto_connect(
            &check,
            &memory,
            &test.seams(&program, &person)
        ));
        assert_eq!(
            program.runs(),
            ["connect claude-code --yes --grant-only --no-open --unattended --context acme"]
        );
        assert_eq!(
            person.notices().last().map(|notice| notice.text.clone()),
            Some("Connected Claude Code to Archestra.".to_owned())
        );
        // Connected: nothing waits any more.
        assert!(!auto_connect(
            &check,
            &memory,
            &test.seams(&program, &person)
        ));
        assert_eq!(program.runs().len(), 1);
    }

    /// The setup of Claude Desktop closes the app, which the tray icon does
    /// not do on its own: the first setup, and a newer one of a connected
    /// Claude Desktop, wait until the person closed it. The menu says so.
    #[cfg(target_os = "macos")]
    #[test]
    fn claude_desktop_is_not_closed_by_a_connect_that_no_person_asked_for() {
        let home = home();
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        std::fs::create_dir_all(home.path().join("Applications/Claude.app/Contents/MacOS"))
            .expect("the app");
        let test = Test::new(home.path());
        let offered = Check {
            offered: Some(vec!["claude-desktop".to_owned()]),
            ..signing_in_check()
        };
        let runner = crate::connect::SystemRunner;
        const RUN: &str =
            "connect claude-desktop --yes --grant-only --no-open --unattended --context acme";
        let program = Scripted::new(home.path()).then(|home, _| {
            write_receipt(home, "claude-desktop", "https://acme.example.com", "setup");
            said(0, &[])
        });
        let person = Person::default();
        person.apps_running.lock().unwrap().push("claude-desktop");
        let seams = Seams {
            runner: &runner,
            ..test.seams(&program, &person)
        };
        let memory = AutoConnect::default();
        // The app is here and offered, and never was connected. The person
        // works in it: nothing closes it, and the menu says what it waits
        // for.
        assert_eq!(
            waiting_apps(&test.env, &runner, &offered),
            ["claude-desktop"]
        );
        assert!(!auto_connect(&offered, &memory, &seams));
        assert!(program.runs().is_empty());
        let wait = |base_url: &str| seams.runs.wait_of(base_url, "claude-desktop");
        assert_eq!(wait("https://acme.example.com"), Some(Waits::Closed));
        assert_eq!(wait("https://other.example.com"), None);
        // The person quits it: it connects.
        person.apps_running.lock().unwrap().clear();
        assert!(auto_connect(&offered, &memory, &seams));
        assert_eq!(program.runs(), [RUN]);
        assert!(waiting_apps(&test.env, &runner, &offered).is_empty());

        // Its setup is newer now.
        let outdated = Check {
            outdated: vec!["claude-desktop".to_owned()],
            ..offered
        };
        assert_eq!(
            waiting_apps(&test.env, &runner, &outdated),
            ["claude-desktop"]
        );
        let program = Scripted::new(home.path());
        // The person works in it: nothing closes it.
        let person = Person::default();
        person.apps_running.lock().unwrap().push("claude-desktop");
        let seams = Seams {
            runner: &runner,
            ..test.seams(&program, &person)
        };
        assert!(!auto_connect(&outdated, &AutoConnect::default(), &seams));
        assert!(program.runs().is_empty());
        // It is closed: the newer setup goes in, and opens no page.
        person.apps_running.lock().unwrap().clear();
        assert!(auto_connect(&outdated, &AutoConnect::default(), &seams));
        assert_eq!(program.runs(), [RUN]);
    }

    /// A connect of Claude Desktop that needs the person's sign-in to Claude
    /// is not tried again while this tray icon runs, and the menu says what
    /// to do. One that found the app open again waits for the next time it
    /// is closed, and not for ten minutes.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_connect_of_claude_desktop_that_needs_the_person_is_not_tried_again() {
        let home = home();
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        std::fs::create_dir_all(home.path().join("Applications/Claude.app/Contents/MacOS"))
            .expect("the app");
        let test = Test::new(home.path());
        let check = Check {
            offered: Some(vec!["claude-desktop".to_owned()]),
            ..signing_in_check()
        };
        let runner = crate::connect::SystemRunner;
        let person = Arc::new(Person::default());
        let opened = Arc::clone(&person);
        let program = Scripted::new(home.path())
            .then(move |_, _| {
                opened.apps_running.lock().unwrap().push("claude-desktop");
                said(
                    1,
                    &["!Claude Desktop is open, and no one asked for this run"],
                )
            })
            .then(|_, _| {
                said(
                    1,
                    &[
                        "!Not every client was connected.",
                        "!Claude Desktop needs your sign-in to Claude, which opens in the browser.",
                    ],
                )
            });
        let seams = Seams {
            runner: &runner,
            ..test.seams(&program, &person)
        };
        let memory = AutoConnect::default();
        let wait = || {
            seams
                .runs
                .wait_of("https://acme.example.com", "claude-desktop")
        };
        assert!(auto_connect(&check, &memory, &seams));
        assert_eq!(wait(), Some(Waits::Closed));
        person.apps_running.lock().unwrap().clear();
        assert!(auto_connect(&check, &memory, &seams));
        assert_eq!(wait(), Some(Waits::ClaudeSignIn));
        // Open or closed, it stays the person's.
        for open in [false, true] {
            if open {
                person.apps_running.lock().unwrap().push("claude-desktop");
            }
            assert!(!auto_connect(&check, &memory, &seams));
            assert_eq!(wait(), Some(Waits::ClaudeSignIn));
        }
        assert_eq!(program.runs().len(), 2);
    }

    /// A client that cannot connect now starts no worker: the tray icon
    /// stays quiet, and starts again for an update. What holds a client at
    /// one deployment does not hold it at another.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_client_that_waits_keeps_nothing_else_waiting() {
        const ACME: &str = "https://acme.example.com";
        const OTHER: &str = "https://other.example.com";
        let home = home();
        std::fs::create_dir_all(home.path().join("Applications/Claude.app/Contents/MacOS"))
            .expect("the app");
        let test = Test::new(home.path());
        for url in [ACME, OTHER] {
            crate::grant::sign_in_for_tests(home.path(), url, "ada@example.com");
        }
        let check = |base_url: &str| Check {
            base_url: base_url.to_owned(),
            offered: Some(vec!["claude-desktop".to_owned()]),
            ..signing_in_check()
        };
        let runner = crate::connect::SystemRunner;
        let memory = AutoConnect::default();
        let ready = |base_url: &str, open: bool| {
            let check = check(base_url);
            assert_eq!(
                waiting_apps(&test.env, &runner, &check),
                ["claude-desktop"],
                "{base_url}"
            );
            ready_apps(&test.env, &runner, &check, &memory, &test.runs, &|_| open)
        };
        let wait = |base_url: &str| test.runs.wait_of(base_url, "claude-desktop");

        // Open: it waits, and says so.
        assert!(ready(ACME, true).is_empty());
        assert_eq!(wait(ACME), Some(Waits::Closed));
        assert!(test.runs.quiet());
        assert_eq!(ready(ACME, false), ["claude-desktop"]);

        // Held for the person at this deployment.
        memory.settle(ACME, "claude-desktop", Some(NextTry::ByThePerson));
        test.runs
            .note_wait(ACME, "claude-desktop", Waits::ClaudeSignIn);
        for open in [true, false] {
            assert!(ready(ACME, open).is_empty());
            assert_eq!(wait(ACME), Some(Waits::ClaudeSignIn));
        }
        assert!(test.runs.quiet());

        // Another deployment is the connected one now.
        let mut contexts = contexts::load(home.path()).ready().expect("contexts");
        let acme = contexts.current.clone();
        contexts.current = Some(contexts.add(OTHER, Some("other")));
        contexts::save(home.path(), &contexts).expect("saved");
        assert_eq!(wait(OTHER), None);
        assert_eq!(ready(OTHER, false), ["claude-desktop"]);
        memory.settle(OTHER, "claude-desktop", None);

        // And back: the first one holds it still.
        contexts.current = acme;
        contexts::save(home.path(), &contexts).expect("saved");
        assert!(ready(ACME, false).is_empty());
        assert_eq!(wait(ACME), Some(Waits::ClaudeSignIn));
    }

    /// With the LLM proxy, the setup of Codex does not do for ChatGPT, and
    /// the one of ChatGPT does for both: a ChatGPT that is new connects, and
    /// takes the place of Codex's setup. Not of a setup with a part that the
    /// person turned off for Codex alone or left out, nor of one with
    /// plugins, which ChatGPT's does not have, nor of one at another
    /// deployment.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_new_chatgpt_takes_the_place_of_a_codex_that_does_not_do_for_it() {
        use crate::connect::plan::Part;
        let home = home();
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let test = Test::new(home.path());
        let both = Check {
            offered: Some(vec!["codex".to_owned(), "chatgpt".to_owned()]),
            ..signing_in_check()
        };
        let codex = FindsOnly("codex", home.path().join("bin/codex"));
        std::fs::create_dir_all(home.path().join("Applications/ChatGPT.app/Contents/MacOS"))
            .expect("app");
        const PARTS: [Part; 3] = [Part::Tools, Part::Proxy, Part::Skills];
        fn set_up_with(home: &Path, base_url: &str, parts: &[Part], off: &[Part]) {
            write_receipt(home, "codex", base_url, "setup");
            let mut receipt = receipt::load(home, "codex")
                .expect("a receipt")
                .expect("a receipt");
            receipt.parts = parts
                .iter()
                .map(|part| receipt::PartStatus {
                    part: part.name().to_owned(),
                    label: part.label().to_owned(),
                    state: receipt::PART_DONE.to_owned(),
                    detail: None,
                })
                .collect();
            receipt.turn_off(off);
            receipt.save(home).expect("saved");
        }
        fn set_up(home: &Path, base_url: &str, off: &[Part]) {
            set_up_with(home, base_url, &PARTS, off);
        }
        let acme = "https://acme.example.com";
        let waiting = || waiting_apps(&test.env, &codex, &both);
        set_up(home.path(), acme, &[]);
        assert_eq!(waiting(), ["chatgpt"]);
        // Without the LLM proxy the setup of Codex does for ChatGPT.
        set_up(home.path(), acme, &[Part::Proxy]);
        assert!(waiting().is_empty());
        set_up(home.path(), "https://other.example.com", &[]);
        assert!(waiting().is_empty());
        // A part off for Codex alone would come back on; one that is off for
        // every client stays off with the setup of ChatGPT.
        set_up(home.path(), acme, &[Part::Skills]);
        assert!(waiting().is_empty());
        crate::connect::choice::set(home.path(), Part::Skills, false).expect("chosen");
        assert_eq!(waiting(), ["chatgpt"]);
        // The plugins of Codex would go, and tools that it was set up
        // without would come. Plugins that are off are not there to lose.
        let with_plugins = [PARTS.as_slice(), &[Part::Plugins]].concat();
        set_up_with(home.path(), acme, &with_plugins, &[]);
        assert!(waiting().is_empty());
        crate::connect::choice::set(home.path(), Part::Plugins, false).expect("chosen");
        set_up_with(home.path(), acme, &with_plugins, &[Part::Plugins]);
        assert_eq!(waiting(), ["chatgpt"]);
        set_up_with(home.path(), acme, &[Part::Proxy], &[]);
        assert!(waiting().is_empty());
        set_up(home.path(), acme, &[]);

        // The connect took Codex's setup out and then failed. Codex connects
        // again, and ChatGPT does not take its place a second time.
        let program = Scripted::new(home.path())
            .then(|home, _| {
                std::fs::remove_file(receipt::receipt_path(home, "codex")).expect("out");
                said(1, &["!The settings could not be written."])
            })
            .then(|home, _| {
                set_up(home, "https://acme.example.com", &[]);
                said(0, &[])
            });
        let person = Person::default();
        let seams = Seams {
            runner: &codex,
            ..test.seams(&program, &person)
        };
        let memory = AutoConnect::default();
        assert!(auto_connect(&both, &memory, &seams));
        assert!(auto_connect(&both, &memory, &seams));
        assert_eq!(waiting(), ["chatgpt"]);
        assert!(!auto_connect(&both, &memory, &seams));
        assert_eq!(
            program.runs(),
            ["chatgpt", "codex"].map(|id| format!(
                "connect {id} --yes --grant-only --no-open --unattended --context acme"
            ))
        );
        assert_eq!(
            seams.runs.wait_of(acme, "chatgpt"),
            Some(Waits::Failed(
                "The settings could not be written.".to_owned()
            ))
        );
    }

    /// ChatGPT is found by its app, and its setup runs Codex: it connects
    /// on its own only with a Codex to run, the one that ChatGPT carries or
    /// the person's own.
    #[cfg(target_os = "macos")]
    #[test]
    fn chatgpt_waits_for_a_connect_only_with_a_codex_to_run() {
        use std::os::unix::fs::PermissionsExt;
        let home = home();
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let test = Test::new(home.path());
        let check = Check {
            offered: Some(vec!["chatgpt".to_owned()]),
            ..signing_in_check()
        };
        let runner = crate::connect::SystemRunner;
        // A ChatGPT of before carries no Codex, and none is on `PATH`.
        let app = home.path().join("Applications/ChatGPT.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).expect("app");
        assert!(waiting_apps(&test.env, &runner, &check).is_empty());
        // Today's ChatGPT carries the Codex that it runs.
        let codex = app.join("Contents/Resources/codex-cli/bin/codex");
        std::fs::create_dir_all(codex.parent().expect("a folder")).expect("folder");
        std::fs::write(&codex, "").expect("codex");
        std::fs::set_permissions(&codex, std::fs::Permissions::from_mode(0o755)).expect("mode");
        assert_eq!(waiting_apps(&test.env, &runner, &check), ["chatgpt"]);
        // The person's own Codex does for a ChatGPT that carries none.
        std::fs::remove_file(&codex).expect("remove");
        assert_eq!(
            waiting_apps(
                &test.env,
                &FindsOnly("codex", home.path().join("bin/codex")),
                &check
            ),
            ["chatgpt"]
        );
    }

    /// Codex and ChatGPT change the same settings, so one of the two is set
    /// up at a time: where both wait, Codex connects; ChatGPT does not
    /// connect on its own beside a setup of Codex that does for both, or one
    /// that the person turned off; and a folder that a removed ChatGPT left
    /// is no app.
    #[cfg(target_os = "macos")]
    #[test]
    fn chatgpt_does_not_connect_on_its_own_beside_codex() {
        let home = home();
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let test = Test::new(home.path());
        let both = Check {
            offered: Some(vec!["codex".to_owned(), "chatgpt".to_owned()]),
            ..signing_in_check()
        };
        let chatgpt_alone = Check {
            offered: Some(vec!["chatgpt".to_owned()]),
            ..signing_in_check()
        };
        let codex = FindsOnly("codex", home.path().join("bin/codex"));
        let app = home.path().join("Applications/ChatGPT.app");
        std::fs::create_dir_all(app.join("Contents/MacOS")).expect("app");
        assert_eq!(waiting_apps(&test.env, &codex, &both), ["codex"]);
        // A deployment that does not offer Codex: ChatGPT is the one.
        assert_eq!(waiting_apps(&test.env, &codex, &chatgpt_alone), ["chatgpt"]);

        // Codex is set up.
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup");
        assert!(waiting_apps(&test.env, &codex, &both).is_empty());
        assert!(waiting_apps(&test.env, &codex, &chatgpt_alone).is_empty());

        // The person disconnected Codex: its settings stay as they left them.
        let contexts = contexts::load(home.path()).ready().expect("contexts");
        let acme = contexts.find("acme").expect("acme").clone();
        let receipt = receipt::load(home.path(), "codex")
            .expect("a receipt")
            .expect("a receipt");
        remembered::save(home.path(), &acme, &remembered::Remembered::of(&receipt))
            .expect("remembered");
        std::fs::remove_file(receipt::receipt_path(home.path(), "codex")).expect("off");
        assert!(waiting_apps(&test.env, &codex, &both).is_empty());
        remembered::remove(home.path(), &acme, "codex").expect("forgotten");

        // ChatGPT is gone, and the folder of its data stays.
        std::fs::remove_dir_all(&app).expect("removed");
        std::fs::create_dir_all(
            home.path()
                .join("Library/Application Support/com.openai.chat"),
        )
        .expect("data");
        assert!(waiting_apps(&test.env, &codex, &chatgpt_alone).is_empty());
    }

    /// An app that the person disconnected stays off: the deployment keeps
    /// its setup, and only a connect of the person brings it back. A setup
    /// of an earlier revision is brought up to date.
    #[test]
    fn a_kept_app_stays_off_and_an_earlier_setup_is_brought_up_to_date() {
        let home = home();
        with_claude_code(home.path());
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let test = Test::new(home.path());
        let contexts = contexts::load(home.path()).ready().expect("contexts");
        let acme = contexts.find("acme").expect("acme").clone();
        write_receipt(
            home.path(),
            "claude-code",
            "https://acme.example.com",
            "setup",
        );
        let receipt = receipt::load(home.path(), "claude-code")
            .expect("a receipt")
            .expect("a receipt");
        remembered::save(home.path(), &acme, &remembered::Remembered::of(&receipt))
            .expect("remembered");
        std::fs::remove_file(receipt::receipt_path(home.path(), "claude-code")).expect("off");
        assert!(waiting_apps(&test.env, &NoCommands, &signing_in_check()).is_empty());

        write_receipt(
            home.path(),
            "claude-code",
            "https://acme.example.com",
            "setup",
        );
        assert!(waiting_apps(&test.env, &NoCommands, &signing_in_check()).is_empty());
        let outdated = Check {
            outdated: vec!["claude-code".to_owned()],
            proposals: Vec::new(),
            ..signing_in_check()
        };
        assert_eq!(
            waiting_apps(&test.env, &NoCommands, &outdated),
            ["claude-code"]
        );
    }

    /// An admin adds the key that Antigravity's LLM proxy needs after the
    /// computer connected it: the part is added on its own, once, and not
    /// without the key or where the person turned the part off.
    #[test]
    fn a_connected_app_gets_the_llm_proxy_once_an_admin_added_its_key() {
        use crate::connect::plan::Part;
        const RUN: &str = "connect antigravity --yes --grant-only --no-open --unattended \
                           --context acme --part llm-proxy";
        let home = home();
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        write_receipt(
            home.path(),
            "antigravity",
            "https://acme.example.com",
            "setup",
        );
        let with_proxy = |home: &Path| {
            let mut receipt = receipt::load(home, "antigravity")
                .expect("a receipt")
                .expect("a receipt");
            receipt.parts.push(receipt::PartStatus {
                part: Part::Proxy.name().to_owned(),
                label: Part::Proxy.label().to_owned(),
                state: receipt::PART_DONE.to_owned(),
                detail: None,
            });
            receipt
        };
        let check = |offer: ProxyOffer| Check {
            offered: Some(vec!["antigravity".to_owned()]),
            proxies: vec![("antigravity".to_owned(), offer)],
            ..signing_in_check()
        };
        let test = Test::new(home.path());
        let person = Person::default();
        let waits =
            |offer: ProxyOffer| !waiting_apps(&test.env, &NoCommands, &check(offer)).is_empty();
        assert!(!waits(ProxyOffer::NeedsKey));
        assert!(!waits(ProxyOffer::Unknown));
        assert!(waits(ProxyOffer::Ready));

        // The deployment gave the setup without it: no second try.
        let program = Scripted::new(home.path()).then(|_, _| said(0, &[]));
        let memory = AutoConnect::default();
        let ready = check(ProxyOffer::Ready);
        assert!(auto_connect(
            &ready,
            &memory,
            &test.seams(&program, &person)
        ));
        assert!(!auto_connect(
            &ready,
            &memory,
            &test.seams(&program, &person)
        ));
        assert_eq!(program.runs(), [RUN]);

        // Turned off for this app, or for every app: it stays off.
        let mut off = with_proxy(home.path());
        off.turn_off(&[Part::Proxy]);
        off.save(home.path()).expect("a receipt");
        assert!(!waits(ProxyOffer::Ready));
        write_receipt(
            home.path(),
            "antigravity",
            "https://acme.example.com",
            "setup",
        );
        crate::connect::choice::set(home.path(), Part::Proxy, false).expect("off");
        assert!(!waits(ProxyOffer::Ready));
        crate::connect::choice::set(home.path(), Part::Proxy, true).expect("on");

        let added = with_proxy(home.path());
        let program = Scripted::new(home.path()).then(move |home, _| {
            added.save(home).expect("a receipt");
            said(0, &[])
        });
        assert!(auto_connect(
            &ready,
            &AutoConnect::default(),
            &test.seams(&program, &person)
        ));
        assert_eq!(program.runs(), [RUN]);
        assert!(!waits(ProxyOffer::Ready));
    }

    /// A new app connects by its name, and an app that the person
    /// disconnected stays off beside it: the run names no other app.
    #[test]
    fn an_auto_connect_names_only_the_apps_that_wait() {
        let home = home();
        with_claude_code(home.path());
        std::fs::create_dir_all(home.path().join(".codex")).expect("codex");
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let contexts = contexts::load(home.path()).ready().expect("contexts");
        let acme = contexts.find("acme").expect("acme").clone();
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup");
        let receipt = receipt::load(home.path(), "codex")
            .expect("a receipt")
            .expect("a receipt");
        remembered::save(home.path(), &acme, &remembered::Remembered::of(&receipt))
            .expect("remembered");
        std::fs::remove_file(receipt::receipt_path(home.path(), "codex")).expect("off");
        let check = Check {
            offered: Some(vec!["claude-code".to_owned(), "codex".to_owned()]),
            ..signing_in_check()
        };
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        assert!(auto_connect(
            &check,
            &AutoConnect::default(),
            &test.seams(&program, &person)
        ));
        assert_eq!(
            program.runs(),
            ["connect claude-code --yes --grant-only --no-open --unattended --context acme"]
        );
    }

    /// A connect of its own that did not finish is not tried again at the
    /// next check, but after a while.
    #[test]
    fn an_auto_connect_that_failed_waits_before_it_tries_again() {
        let home = home();
        with_claude_code(home.path());
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let test = Test::new(home.path());
        let program =
            Scripted::new(home.path()).then(|_, _| said(1, &["!The deployment said no."]));
        let person = Person::default();
        let memory = AutoConnect::default();
        let check = signing_in_check();
        assert!(auto_connect(
            &check,
            &memory,
            &test.seams(&program, &person)
        ));
        assert!(person.notices().last().is_some_and(|notice| notice.failed));
        assert!(!auto_connect(
            &check,
            &memory,
            &test.seams(&program, &person)
        ));
        assert_eq!(program.runs().len(), 1);
    }

    /// "Choose what to connect" turns a part off and on for every client,
    /// with no question and no approval in the browser.
    #[test]
    fn a_choice_turns_a_part_off_and_on_for_every_client() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        for on in [false, true] {
            perform(
                &Action::ChooseParts { part: "proxy", on },
                &test.seams(&program, &person),
            );
        }
        assert_eq!(
            program.runs(),
            [
                "parts off proxy --context acme --grant-only",
                "parts on proxy --context acme --grant-only"
            ]
        );
        assert_eq!(
            person.notices().last().map(|notice| notice.text.clone()),
            Some("LLM proxy is on for every client.".to_owned())
        );
    }

    /// A home folder with the contexts `acme` (current, named "Archestra")
    /// and `staging`.
    fn home() -> tempfile::TempDir {
        let home = tempfile::tempdir().expect("home");
        let mut contexts = Contexts::empty();
        let acme = contexts.add("https://acme.example.com", Some("acme"));
        contexts.add("https://staging.example.com", Some("staging"));
        contexts.by_id_mut(&acme).expect("acme").app_name = Some("Acme AI".to_owned());
        contexts.current = Some(acme);
        contexts::save(home.path(), &contexts).expect("contexts");
        home
    }

    struct Test {
        env: Environment,
        runs: Runs,
    }

    impl Test {
        fn new(home: &Path) -> Self {
            Self {
                env: Environment::new(home),
                runs: Runs::default(),
            }
        }

        fn seams<'a>(&'a self, program: &'a dyn Program, person: &'a Person) -> Seams<'a> {
            Seams {
                env: &self.env,
                runner: &NoCommands,
                program,
                desktop: person,
                runs: &self.runs,
            }
        }
    }

    #[test]
    fn upload_all_runs_the_upload_and_a_notification_tells_the_end() {
        let home = home();
        write_session(home.path(), "s1", "Fix the login");
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                0,
                &[
                    "Connect this computer to https://acme.example.com to upload the sessions.",
                    "Uploading 1 of 1: Fix the login",
                ],
            )
        });
        let person = Person::default();
        perform(&Action::UploadSessions, &test.seams(&program, &person));
        assert_eq!(program.runs(), ["sessions upload --now"]);
        assert_eq!(*person.windows.lock().unwrap(), [sessions::SESSIONS_KEY]);
        assert!(
            person
                .drawn
                .lock()
                .unwrap()
                .iter()
                .any(|view| { view.body.as_deref() == Some("Uploading 1 of 1: Fix the login") })
        );
        // The scripted upload wrote no progress.
        assert_eq!(person.texts(), ["Nothing waited for the upload."]);
        assert!(test.runs.idle());

        let program = Scripted::new(home.path()).then(|_, _| said(1, &["archestra: no network"]));
        let person = Person::default();
        perform(&Action::UploadSessions, &test.seams(&program, &person));
        assert_eq!(person.texts(), ["no network"]);
    }

    #[test]
    fn filter_out_opens_claude_in_a_terminal_and_the_switches_keep_the_periodic_upload() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let filter = Person::default();
        perform(&Action::FilterSessions, &test.seams(&program, &filter));
        if cfg!(windows) {
            // The terminal of Windows takes a program with no words: the
            // notice says what to type instead.
            assert!(filter.terminals.lock().unwrap().is_empty());
            assert_eq!(
                filter.texts(),
                [
                    "Run `archestra sessions filter` in a terminal: Claude Code leaves the private sessions out and asks before it uploads the rest."
                ]
            );
        } else {
            assert_eq!(
                *filter.terminals.lock().unwrap(),
                [(
                    PathBuf::from("archestra sessions filter"),
                    home.path().to_path_buf()
                )]
            );
            assert!(filter.notices().is_empty());
        }
        assert!(program.runs().is_empty());

        let person = Person::default();

        assert_eq!(
            crate::sessions::tray_line(home.path()).unwrap().periodic,
            None
        );
        perform(
            &Action::PeriodicUpload {
                on: true,
                ask: true,
            },
            &test.seams(&program, &person),
        );
        assert_eq!(
            crate::sessions::tray_line(home.path()).unwrap().periodic,
            Some(true)
        );
        perform(
            &Action::PeriodicUpload {
                on: false,
                ask: false,
            },
            &test.seams(&program, &person),
        );
        assert_eq!(
            crate::sessions::tray_line(home.path()).unwrap().periodic,
            None
        );
        assert!(person.notices().is_empty());

        // Edit privacy prompt… writes the default list once, then opens it.
        perform(&Action::EditPrivacyPrompt, &test.seams(&program, &person));
        // Joined part by part: on Windows a backslash goes between the parts.
        let file = home.path().join(".archestra").join("privacy.md");
        assert_eq!(
            *person.opened.lock().unwrap(),
            [format!("text:{}", file.display())]
        );
        assert_eq!(
            std::fs::read_to_string(&file).unwrap(),
            crate::sessions::privacy::DEFAULT_LIST
        );
        // A checked upload sends only what Claude checked.
        perform(&Action::UploadChecked, &test.seams(&program, &person));
        assert_eq!(program.runs(), ["sessions upload --now --reviewed"]);
    }

    #[test]
    fn a_connect_runs_the_command_for_the_current_context_and_reads_the_receipt() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|home, _| {
            write_receipt(home, "claude-code", "https://acme.example.com", "setup-1");
            said(0, &["Looking for apps...", "Claude Code   connected"])
        });
        let person = Person::default();
        let action = Action::Connect { app: "claude-code" };

        assert_eq!(
            perform(&action, &test.seams(&program, &person)),
            After::Nothing
        );
        assert_eq!(
            program.runs(),
            ["connect claude-code --yes --context acme --events --cancel-on-stdin"]
        );
        // The menu shows the end; a connect that went well is no
        // notification.
        assert_eq!(person.ends(), ["Claude Code is connected to Archestra"]);
        assert!(person.notices().is_empty());
        assert!(test.runs.idle());

        // Not approved: the run ends with 0 and the receipt is the same.
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                0,
                &["Waiting for the approval...", "Claude Code   not approved"],
            )
        });
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        let notice = &person.notices()[0];
        assert_eq!(notice.text, "Claude Code   not approved");
        assert!(notice.failed);

        // A failure: the warning of the run.
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                1,
                &[
                    r#"{"event":"line","level":"say","text":"Looking for apps..."}"#,
                    r#"{"event":"line","level":"warn","text":"`acme.example.com` did not answer."}"#,
                    "!WARN the log of the run",
                    r#"{"event":"end","code":1}"#,
                ],
            )
        });
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(person.texts(), ["acme.example.com did not answer."]);
        assert!(person.notices()[0].failed);
    }

    #[test]
    fn a_cancel_stops_the_connect_that_runs_and_the_menu_shows_it_while_it_runs() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (asked, taken_back) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path()).then(move |_, cancel: &Cancel| {
            assert!(cancel.asks_first(), "the run is asked, not ended");
            started.send(()).expect("started");
            while !cancel.is_cancelled() {
                std::thread::sleep(Duration::from_millis(5));
            }
            // The run takes itself back, and says so in its last lines.
            taken_back.recv().expect("the test goes on");
            let say = |text: &str| Line {
                text: format!(r#"{{"event":"line","level":"say","text":"{text}"}}"#),
                error: false,
            };
            Ran {
                code: Some(1),
                lines: vec![
                    say("Waiting for approval..."),
                    say("Cancelled."),
                    say("archestra put back what this run changed: every client is as it was before."),
                ],
                cancelled: true,
            }
        });
        let person = Person::default();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                perform(
                    &Action::Connect { app: "claude-code" },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run started");
            assert_eq!(test.runs.app("claude-code"), Some(AppStatus::Connecting));
            assert_eq!(test.runs.app("codex"), None);
            // A second connect of the app says that the first is in work:
            // the menu of the app shows its steps.
            let second = Person::default();
            perform(
                &Action::Connect { app: "claude-code" },
                &test.seams(&program, &second),
            );
            assert_eq!(*second.told.lock().unwrap(), [BUSY]);
            assert!(second.windows.lock().unwrap().is_empty());
            // Another run that waits for it says so.
            let third = Person::default();
            follow_link(
                "archestra://connect?url=https%3A%2F%2Facme.example.com",
                &test.seams(&program, &third),
            );
            assert_eq!(*third.told.lock().unwrap(), [BUSY]);

            perform(
                &Action::Cancel { app: "claude-code" },
                &test.seams(&program, &person),
            );
            // The run takes back what it did: its line offers no second
            // Cancel.
            assert_eq!(test.runs.app("claude-code"), Some(AppStatus::Cancelling));
            asked.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        // The run put everything back: the menu says so, with no
        // notification.
        assert_eq!(person.ends(), ["Claude Code is not connected"]);
        assert!(person.notices().is_empty());
        assert_eq!(test.runs.app("claude-code"), None);
    }

    /// Cancel of "Connect all" asks the run to take itself back, and waits
    /// for it: the window says so with no second Cancel, and the end says
    /// that every client is as before, or what the run could not put back.
    #[test]
    fn a_cancel_of_connect_all_waits_for_the_run_to_take_itself_back() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (asked, taken_back) = std::sync::mpsc::channel::<()>();
        let events = |lines: &[&str]| -> Vec<Line> {
            lines
                .iter()
                .map(|text| Line {
                    text: format!(r#"{{"event":"line","level":"say","text":"{text}"}}"#),
                    error: false,
                })
                .collect()
        };
        // The lines of a run that was cancelled after it had connected a
        // client, as the program prints them: no empty line stands before
        // its last one.
        let whole = events(&[
            "Cancelled.",
            "Putting back what this run changed.",
            "Claude Code",
            "Signing Claude Code out of the MCP gateway.",
            "archestra put back what this run changed: every client is as it was before.",
        ]);
        let program = Scripted::new(home.path())
            .then(move |_, cancel: &Cancel| {
                assert!(cancel.asks_first(), "the run is asked, not ended");
                started.send(()).expect("started");
                while !cancel.is_cancelled() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                // The run takes itself back; the window waits for it.
                taken_back.recv().expect("the test goes on");
                Ran {
                    code: Some(1),
                    lines: whole.clone(),
                    cancelled: true,
                }
            })
            .then(move |_, _| Ran {
                code: Some(1),
                lines: events(&[
                    "Cancelled.",
                    "Putting back what this run changed.",
                    "archestra could not put everything back. Codex is still connected.",
                    "As before the run: Claude Code.",
                ]),
                cancelled: true,
            })
            // A run that was ended before it said how far it got.
            .then(move |_, _| Ran {
                code: None,
                lines: events(&["Cancelled.", "Putting back what this run changed."]),
                cancelled: true,
            });
        let person = Person {
            ..Person::default()
        };
        std::thread::scope(|scope| {
            let worker =
                scope.spawn(|| perform(&Action::ConnectAll, &test.seams(&program, &person)));
            wait.recv().expect("the run started");
            let running = test.runs.statuses().running(NO_APP).expect("the run");
            assert!(running.status().view().can_cancel);
            test.runs.cancel(NO_APP);
            let view = running.status().view();
            assert_eq!(view.title, "Putting back what was changed");
            assert!(!view.can_cancel, "no second Cancel");
            asked.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        let last = person.drawn.lock().unwrap().last().cloned().expect("end");
        assert_eq!(
            (last.title.as_str(), last.body.as_deref()),
            (
                "Your clients are not connected",
                Some("Cancelled. Every client is as it was before.")
            )
        );
        assert!(test.runs.idle());

        // A run that could not put everything back says what is left.
        perform(&Action::ConnectAll, &test.seams(&program, &person));
        let last = person.drawn.lock().unwrap().last().cloned().expect("end");
        assert_eq!(
            last.body.as_deref(),
            Some(
                "Cancelled. archestra could not put everything back. Codex is still connected. As before the run: Claude Code."
            )
        );
        perform(&Action::ConnectAll, &test.seams(&program, &person));
        let last = person.drawn.lock().unwrap().last().cloned().expect("end");
        assert_eq!(
            last.body.as_deref(),
            Some(
                "Cancelled. The run ended before it put everything back. Check your clients in the menu."
            )
        );
    }

    /// The lines that a run prints with `--events`, as they come.
    fn event_lines(lines: &[&str]) -> Vec<Line> {
        lines
            .iter()
            .map(|text| Line {
                text: format!(r#"{{"event":"line","level":"say","text":"{text}"}}"#),
                error: false,
            })
            .collect()
    }

    /// Each guard takes back only its own entry: a removal that ends while
    /// a disconnect still runs leaves that disconnect on the icon.
    #[test]
    fn a_guard_of_leaving_takes_back_only_its_own_entry() {
        let runs = Runs::default();
        let removal = runs.leave("https://acme.example.com");
        let disconnect = runs.leave("https://staging.example.com");
        drop(removal);
        assert_eq!(
            runs.leaving().as_deref(),
            Some("https://staging.example.com")
        );
        drop(disconnect);
        assert_eq!(runs.leaving(), None);
    }

    /// The icon shows a deployment as not connected from the start of its
    /// disconnect: the run marks it disconnected only at its end, once its
    /// clients are off.
    #[test]
    fn a_disconnect_of_the_deployment_is_leaving_while_it_runs() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (go_on, held) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path()).then(move |_, _| {
            started.send(()).expect("started");
            held.recv().expect("the test goes on");
            said(0, &[])
        });
        let person = Person::default();
        assert_eq!(test.runs.leaving(), None);
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                perform(
                    &Action::DisconnectContext {
                        name: "acme".to_owned(),
                    },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run started");
            assert_eq!(
                test.runs.leaving().as_deref(),
                Some("https://acme.example.com")
            );
            // The line of the host says the disconnect meanwhile.
            assert_eq!(
                test.runs.host(),
                Some((
                    "https://acme.example.com".to_owned(),
                    HostRun::Disconnecting
                ))
            );
            go_on.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        assert_eq!(
            program.runs(),
            ["context disconnect acme --events --cancel-on-stdin"]
        );
        assert_eq!(test.runs.leaving(), None);
        assert_eq!(test.runs.host(), None);
    }

    /// The line of a host says "connecting" from the start of its connect
    /// to its end. The icon does not show it as leaving.
    #[test]
    fn a_connect_of_the_deployment_is_connecting_while_it_runs() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (go_on, held) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path()).then(move |_, _| {
            started.send(()).expect("started");
            held.recv().expect("the test goes on");
            said(0, &[])
        });
        let person = Person::default();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                perform(
                    &Action::UseContext {
                        name: "staging".to_owned(),
                    },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run started");
            assert_eq!(
                test.runs.host(),
                Some((
                    "https://staging.example.com".to_owned(),
                    HostRun::Connecting
                ))
            );
            assert_eq!(test.runs.leaving(), None);
            go_on.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        assert_eq!(
            program.runs(),
            ["context use staging --events --cancel-on-stdin"]
        );
        assert_eq!(test.runs.host(), None);
    }

    /// "Log out" takes off the clients of the login: the line of each says
    /// "disconnecting" while the run works. A client with a setup of its
    /// own stays as it is, and so does its line.
    /// The tray icon connects the clients that wait one after the other:
    /// the line of the one in work says "connecting".
    #[test]
    fn an_auto_connect_says_which_client_it_connects() {
        let home = home();
        with_claude_code(home.path());
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (go_on, held) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path()).then(move |_, _| {
            started.send(()).expect("started");
            held.recv().expect("the test goes on");
            said(0, &[])
        });
        let person = Person::default();
        let check = signing_in_check();
        let memory = AutoConnect::default();
        std::thread::scope(|scope| {
            let worker =
                scope.spawn(|| auto_connect(&check, &memory, &test.seams(&program, &person)));
            wait.recv().expect("the run started");
            assert_eq!(test.runs.app("claude-code"), Some(AppStatus::Connecting));
            assert_eq!(test.runs.app("codex"), None);
            go_on.send(()).expect("the run ends");
            assert!(worker.join().expect("the worker"));
        });
        assert_eq!(test.runs.app("claude-code"), None);
    }

    /// Cancel of a disconnect asks the run to put the app back, and waits:
    /// meanwhile the line of the app offers no second Cancel. A removal of
    /// a deployment whose disconnect was cancelled stops there, with no
    /// message: the menu says what came of it.
    #[test]
    fn a_cancelled_disconnect_puts_the_app_back_and_stops_a_removal() {
        let home = home();
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup-1");
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (asked, taken_back) = std::sync::mpsc::channel::<()>();
        let put_back = event_lines(&[
            "Cancelled.",
            "archestra put back what this run changed: every client is as it was before.",
        ]);
        let ended_for_good = event_lines(&[
            "Cancelled.",
            "archestra could not put everything back. Codex is disconnected: its setup was ended, so it needs a new approval.",
        ]);
        let program = Scripted::new(home.path())
            .then(move |_, cancel: &Cancel| {
                assert!(cancel.asks_first(), "the run is asked, not ended");
                started.send(()).expect("started");
                while !cancel.is_cancelled() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                taken_back.recv().expect("the test goes on");
                Ran {
                    code: Some(1),
                    lines: put_back,
                    cancelled: true,
                }
            })
            .then(move |_, _| Ran {
                code: Some(1),
                lines: ended_for_good,
                cancelled: true,
            });
        let person = Person::default();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                perform(
                    &Action::Disconnect { app: "codex" },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run started");
            assert_eq!(test.runs.app("codex"), Some(AppStatus::Disconnecting));
            perform(
                &Action::Cancel { app: "codex" },
                &test.seams(&program, &person),
            );
            assert_eq!(test.runs.app("codex"), Some(AppStatus::Cancelling));
            asked.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        assert_eq!(person.ends(), ["Codex is still connected"]);
        assert!(person.notices().is_empty());

        // The removal disconnects for good; this one was cancelled.
        perform(
            &Action::RemoveContext {
                name: "acme".to_owned(),
            },
            &test.seams(&program, &person),
        );
        assert_eq!(
            program.runs(),
            [
                "disconnect codex --yes --events --cancel-on-stdin",
                "disconnect codex --forget --yes --events --cancel-on-stdin",
            ]
        );
        assert!(person.told().is_empty(), "{:?}", person.told());
        assert_eq!(
            person.notices().last().map(|notice| notice.text.as_str()),
            Some(
                "Cancelled. archestra could not put everything back. Codex is disconnected: its setup was ended, so it needs a new approval."
            )
        );
        assert!(known(home.path(), "acme").is_some(), "the deployment stays");
    }

    /// Every run over the clients of a deployment stops by Cancel: in its
    /// window, and in the line of each of its clients, where the menu shows
    /// the run (the menu of a desktop with no window).
    #[test]
    fn a_switch_stops_by_the_cancel_of_a_client_line() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (asked, taken_back) = std::sync::mpsc::channel::<()>();
        let put_back = event_lines(&[
            "Cancelled.",
            "archestra put back what this run changed: every client is as it was before.",
        ]);
        let program = Scripted::new(home.path()).then(move |_, cancel: &Cancel| {
            assert!(cancel.asks_first(), "the run is asked, not ended");
            started.send(()).expect("started");
            while !cancel.is_cancelled() {
                std::thread::sleep(Duration::from_millis(5));
            }
            taken_back.recv().expect("the test goes on");
            Ran {
                code: Some(1),
                lines: put_back,
                cancelled: true,
            }
        });
        let person = Person {
            ..Person::default()
        };
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                perform(
                    &Action::UseContext {
                        name: "staging".to_owned(),
                    },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run started");
            let running = test.runs.statuses().running(NO_APP).expect("the run");
            assert!(running.status().view().can_cancel);
            perform(
                &Action::Cancel { app: "claude-code" },
                &test.seams(&program, &person),
            );
            let view = running.status().view();
            assert_eq!(view.title, "Putting back what was changed");
            assert!(!view.can_cancel, "no second Cancel");
            asked.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        let last = person.drawn.lock().unwrap().last().cloned().expect("end");
        assert_eq!(
            (last.title.as_str(), last.body.as_deref()),
            (
                "staging is not connected",
                Some("Cancelled. Every client is as it was before.")
            )
        );
        assert!(test.runs.idle());
    }

    /// A cancel after the setup began: the run takes the setup back, and
    /// its last lines say how far. The end says what is left, if anything.
    #[test]
    fn a_cancel_during_the_setup_ends_with_what_the_run_put_back() {
        let home = home();
        let test = Test::new(home.path());
        let cancelled = |last: &[&str]| {
            let mut events: Vec<String> = SIGN_IN_FAILED_EVENTS[..5]
                .iter()
                .map(|event| (*event).to_owned())
                .collect();
            events.extend(
                last.iter()
                    .map(|text| format!(r#"{{"event":"line","level":"say","text":"{text}"}}"#)),
            );
            let events: Vec<&str> = events.iter().map(String::as_str).collect();
            Ran {
                cancelled: true,
                ..said(1, &events)
            }
        };
        let left = [
            "Cancelled.",
            "archestra could not put everything back. Claude Code is connected: its setup could not be ended.",
        ];
        let put_back = cancelled(&[
            "Cancelled.",
            "archestra put back what this run changed: every client is as it was before.",
        ]);
        let not_put_back = cancelled(&left);
        let program = Scripted::new(home.path())
            .then(move |_, _: &Cancel| put_back)
            .then(move |_, _: &Cancel| not_put_back)
            // Ended before it said how far it got.
            .then(|_, _: &Cancel| Ran {
                cancelled: true,
                code: None,
                ..said(0, &SIGN_IN_FAILED_EVENTS[..5])
            });
        let person = Person::default();
        for _ in 0..3 {
            perform(
                &Action::Connect { app: "claude-code" },
                &test.seams(&program, &person),
            );
        }
        let ends: Vec<(String, bool)> = person
            .notices()
            .into_iter()
            .map(|notice| (notice.text, notice.failed))
            .collect();
        // A cancel that put everything back is no notification.
        assert_eq!(
            ends,
            [
                (format!("Cancelled. {}", left[1]), true),
                (format!("Cancelled. {NOT_FINISHED}"), true),
            ]
        );
    }

    #[test]
    fn a_disconnect_runs_with_no_question() {
        let home = home();
        write_receipt(
            home.path(),
            "codex",
            "https://staging.example.com",
            "setup-1",
        );
        let test = Test::new(home.path());
        let action = Action::Disconnect { app: "codex" };

        let program = Scripted::new(home.path()).then(|home, _| {
            std::fs::remove_file(receipt::receipt_path(home, "codex")).expect("remove");
            said(0, &["Codex   disconnected"])
        });
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(
            program.runs(),
            ["disconnect codex --yes --events --cancel-on-stdin"]
        );
        assert_eq!(person.ends(), ["Codex is disconnected from Archestra"]);
        assert!(person.notices().is_empty());

        // A disconnect that leaves the receipt failed.
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup-2");
        let program = Scripted::new(home.path()).then(|_, _| said(1, &["!The file is locked."]));
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(person.texts(), ["The file is locked."]);
        assert!(person.notices()[0].failed);
    }

    /// A run that turns one part on is a run of that part, not a connect of
    /// the app: the app keeps its line, and only the part is in work. A
    /// second run of the app waits for it, and Cancel stops it.
    #[test]
    fn a_part_that_turns_on_is_in_work_and_the_app_is_not() {
        let home = home();
        write_receipt(
            home.path(),
            "claude-code",
            "https://acme.example.com",
            "setup-1",
        );
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (asked, taken_back) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path()).then(move |_, cancel: &Cancel| {
            started.send(()).expect("started");
            while !cancel.is_cancelled() {
                std::thread::sleep(Duration::from_millis(5));
            }
            taken_back.recv().expect("the test goes on");
            Ran {
                code: Some(1),
                lines: Vec::new(),
                cancelled: true,
            }
        });
        let person = Person::default();
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| {
                perform(
                    &Action::TogglePart {
                        app: "claude-code",
                        part: "proxy",
                        on: true,
                    },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run started");
            assert_eq!(test.runs.app("claude-code"), None);
            assert_eq!(
                test.runs.part("claude-code"),
                Some(PartRun {
                    part: "proxy",
                    on: true,
                    cancelling: false,
                })
            );
            assert_eq!(test.runs.part("codex"), None);
            let second = Person::default();
            perform(
                &Action::Connect { app: "claude-code" },
                &test.seams(&program, &second),
            );
            assert_eq!(*second.told.lock().unwrap(), [BUSY]);
            perform(
                &Action::Cancel { app: "claude-code" },
                &test.seams(&program, &person),
            );
            assert!(
                test.runs
                    .part("claude-code")
                    .is_some_and(|run| run.cancelling)
            );
            asked.send(()).expect("the run ends");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        assert_eq!(test.runs.part("claude-code"), None);
    }

    /// The last part that connects an app takes the app off: the end says
    /// that the app is disconnected, not only that the part is off.
    #[test]
    fn turning_off_the_last_part_says_that_the_app_is_disconnected() {
        let home = home();
        write_receipt(
            home.path(),
            "claude-code",
            "https://acme.example.com",
            "setup-1",
        );
        let test = Test::new(home.path());
        let action = Action::TogglePart {
            app: "claude-code",
            part: "tools",
            on: false,
        };
        let program = Scripted::new(home.path()).then(|home, _| {
            std::fs::remove_file(receipt::receipt_path(home, "claude-code")).expect("remove");
            said(0, &["Claude Code   disconnected"])
        });
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(
            program.runs(),
            ["disconnect claude-code --part tools --yes --events --cancel-on-stdin"]
        );
        assert_eq!(
            person.ends(),
            ["Claude Code is disconnected from Archestra"]
        );
        assert!(person.notices().is_empty());
    }

    /// The rows of a window, as text.
    fn rows_of(view: &View) -> Vec<String> {
        view.rows
            .iter()
            .map(|row| {
                let indent = if row.indent { "  " } else { "" };
                let note = row
                    .note
                    .as_ref()
                    .map(|note| format!(" ({note})"))
                    .unwrap_or_default();
                format!("{indent}{} | {}{note}", row.label, row.state)
            })
            .collect()
    }

    /// A switch: Claude Code comes off the deployment that was connected,
    /// Codex connects again to the one that is, and Cursor needs its
    /// approval again there.
    const SWITCH_EVENTS: &[&str] = &[
        r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}],"disconnect":true}"#,
        r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
        r#"{"event":"app","app":"claude-code","state":"disconnected"}"#,
        r#"{"event":"app","app":"codex","label":"Codex","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
        r#"{"event":"part","app":"codex","part":"tools","state":"done"}"#,
        r#"{"event":"signIn","app":"codex","state":"skipped","detail":"Use Sign in to the MCP gateway in the menu."}"#,
        r#"{"event":"app","app":"codex","state":"connected"}"#,
        r#"{"event":"app","app":"cursor","state":"unchanged","text":"Cursor needs your approval again: connect it on the Connect page."}"#,
        r#"{"event":"line","level":"say","text":""}"#,
        r#"{"event":"line","level":"say","text":"Connected to `staging` (`https://staging.example.com`). Commands use it from now on."}"#,
        r#"{"event":"end","code":0}"#,
    ];

    /// A connect that moves no client needs no answer of the deployment:
    /// its end says whether it answers, and says "Connected" only then.
    #[test]
    fn a_connect_to_a_host_that_does_not_answer_ends_with_cant_reach() {
        let home = home();
        let test = Test::new(home.path());
        let use_staging = Action::UseContext {
            name: "staging".to_owned(),
        };
        let connect = |answers: bool| {
            let program = Scripted::new(home.path())
                .answering(answers)
                .then(|home, _| {
                    used(home, "staging");
                    said(0, &[])
                });
            let person = Person::default();
            perform(&use_staging, &test.seams(&program, &person));
            assert_eq!(
                program.runs(),
                ["context use staging --events --cancel-on-stdin"]
            );
            let last = person.drawn.lock().unwrap().last().cloned().expect("end");
            assert!(!last.running);
            (last.title, last.body)
        };
        assert_eq!(
            connect(false),
            (
                "Can't reach staging".to_owned(),
                Some(
                    "staging does not answer. It is the host in use now: your clients reach it once it answers."
                        .to_owned()
                )
            )
        );
        assert_eq!(connect(true), ("Connected to staging".to_owned(), None));
        assert!(test.runs.idle());

        // A connect that moved clients had the answer: no second question
        // to the deployment can turn it into "Can't reach".
        let program = Scripted::new(home.path()).answering(false).then(|home, _| {
            used(home, "staging");
            said(0, SWITCH_EVENTS)
        });
        let person = Person::default();
        perform(&use_staging, &test.seams(&program, &person));
        let last = person.drawn.lock().unwrap().last().cloned().expect("end");
        assert_eq!(last.title, "Connected to staging");
    }

    /// "Revoke" of a host: `archestra logout --context <name>`. While it
    /// runs, the host and the apps of its sign-in say they disconnect; an
    /// app with a setup token of its own is not the sign-in's.
    #[test]
    fn revoke_signs_this_computer_out_of_the_host() {
        let home = home();
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup-1");
        let mut of_sign_in = receipt::load(home.path(), "codex")
            .expect("a receipt")
            .expect("a receipt");
        of_sign_in.revoke_token = crate::grant::marker("setup-1");
        of_sign_in.save(home.path()).expect("a receipt");
        write_receipt(
            home.path(),
            "claude-code",
            "https://acme.example.com",
            "setup-2",
        );
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let (go_on, held) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path()).then(move |_, cancel| {
            started.send(()).expect("started");
            held.recv().expect("the test goes on");
            assert!(!cancel.is_cancelled(), "no Cancel stops a sign-out");
            said(0, &["archestra is signed out of acme.example.com."])
        });
        let person = Person::default();
        let revoke = Action::RevokeContext {
            name: "acme".to_owned(),
        };
        std::thread::scope(|scope| {
            let worker = scope.spawn(|| perform(&revoke, &test.seams(&program, &person)));
            wait.recv().expect("the run started");
            assert_eq!(test.runs.app("codex"), Some(AppStatus::Disconnecting));
            assert_eq!(test.runs.app("claude-code"), None);
            assert_eq!(
                test.runs.host(),
                Some((
                    "https://acme.example.com".to_owned(),
                    HostRun::Disconnecting
                ))
            );
            // A Cancel of a client, from a menu that still shows one, does
            // not stop the sign-out half way.
            test.runs.cancel("codex");
            go_on.send(()).expect("the run ends");
            worker.join().expect("the worker");
        });
        assert_eq!(program.runs(), ["logout --context acme"]);
        assert_eq!(test.runs.app("codex"), None);
        assert_eq!(test.runs.host(), None);
        assert!(test.runs.idle());
        assert_eq!(person.texts(), ["This computer is signed out of acme."]);
        assert!(person.told().is_empty());
    }

    /// A revoke that does not go through says why, in a window: the row
    /// keeps its "Revoke" for another try.
    #[test]
    fn a_revoke_that_fails_says_why() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                1,
                &["!archestra could not sign out of acme.example.com: no answer."],
            )
        });
        let person = Person::default();
        let revoke = Action::RevokeContext {
            name: "acme".to_owned(),
        };
        perform(&revoke, &test.seams(&program, &person));
        assert_eq!(
            person.told(),
            ["archestra could not sign out of acme.example.com: no answer."]
        );
        // An unknown host: nothing runs.
        let unknown = Action::RevokeContext {
            name: "nowhere".to_owned(),
        };
        perform(&unknown, &test.seams(&program, &person));
        assert_eq!(program.runs(), ["logout --context acme"]);
    }

    #[test]
    fn the_list_of_the_hosts_opens_once() {
        let runs = Runs::default();
        let open = runs.open_hosts().expect("the list");
        assert!(runs.open_hosts().is_none(), "a second click opens no list");
        drop(open);
        assert!(runs.open_hosts().is_some());
    }

    /// A click on a deployment moves every client, with no question: one
    /// run of the program, which Cancel stops, with a row for each client,
    /// then the rows of its parts.
    #[test]
    fn a_click_on_a_deployment_moves_it_with_its_clients_in_one_window() {
        let home = home();
        let test = Test::new(home.path());
        let use_staging = Action::UseContext {
            name: "staging".to_owned(),
        };
        // The click runs the switch at once: nothing asks first.
        let program = Scripted::new(home.path()).then(|home, _| {
            used(home, "staging");
            said(0, SWITCH_EVENTS)
        });
        let person = Person::default();
        perform(&use_staging, &test.seams(&program, &person));
        assert_eq!(
            program.runs(),
            ["context use staging --events --cancel-on-stdin"]
        );
        assert_eq!(*person.windows.lock().unwrap(), [NO_APP]);
        // The window shows the end; a move that went well is no
        // notification.
        assert!(person.notices().is_empty());
        let drawn = person.drawn.lock().unwrap().clone();
        assert_eq!(drawn[0].title, "Connecting to staging");
        assert!(drawn[0].can_cancel);
        // A part of a client that comes off says so, in the same window
        // as one that connects.
        assert_eq!(
            rows_of(&drawn[4]),
            [
                "Claude Code | Disconnected",
                "  Tools | Disconnected",
                "Codex | ",
                "  Tools | Connected",
                "  Connection to the MCP gateway | Waiting",
            ]
        );
        let last = drawn.last().expect("the end");
        assert!(!last.running);
        assert_eq!(last.title, "Connected to staging");
        assert_eq!(
            last.body.as_deref(),
            Some(
                "Cursor needs your approval again: connect it on the Connect page. Codex finishes connecting when you first use it."
            )
        );
        // No approval was asked for: the window has no row for one.
        assert_eq!(
            rows_of(last),
            [
                "Claude Code | Disconnected",
                "  Tools | Disconnected",
                "Codex | Connected",
                "  Tools | Connected",
                "  Connection to the MCP gateway | Needed (Use Sign in to the MCP gateway in the menu.)",
                "Cursor | Not changed",
            ]
        );
        assert!(test.runs.idle());

        // The current one that is disconnected connects with the same
        // command; the connected one disconnects. Each end shows in the
        // menu, with no notification.
        let program = Scripted::new(home.path());
        let person = Person::default();
        let test = Test::new(home.path());
        let seams = test.seams(&program, &person);
        perform(
            &Action::ConnectContext {
                name: "staging".to_owned(),
            },
            &seams,
        );
        perform(
            &Action::DisconnectContext {
                name: "staging".to_owned(),
            },
            &seams,
        );
        assert_eq!(
            program.runs(),
            [
                "context use staging --events --cancel-on-stdin",
                "context disconnect staging --events --cancel-on-stdin"
            ]
        );
        // The menu shows both ends: no notification.
        assert!(person.notices().is_empty());
        assert_eq!(
            person.ends(),
            ["Connected to staging", "Disconnected from staging"]
        );
    }

    /// An operation that fails says why, and what it put back.
    #[test]
    fn a_deployment_that_does_not_connect_says_why_and_what_was_put_back() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                1,
                &[
                    r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}],"disconnect":true}"#,
                    r#"{"event":"app","app":"claude-code","state":"disconnected"}"#,
                    r#"{"event":"app","app":"codex","label":"Codex","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
                    r#"{"event":"part","app":"codex","part":"tools","state":"failed","detail":"The file is locked."}"#,
                    r#"{"event":"app","app":"codex","state":"failed","text":"Codex was not connected: the file is locked."}"#,
                    r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
                    r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
                    r#"{"event":"app","app":"claude-code","state":"connected"}"#,
                    r#"{"event":"line","level":"say","text":""}"#,
                    r#"{"event":"line","level":"warn","text":"Codex could not be connected to `staging`."}"#,
                    r#"{"event":"line","level":"say","text":"archestra put back what this run changed: every client is as it was before."}"#,
                    r#"{"event":"end","code":1}"#,
                ],
            )
        });
        let person = Person {
            ..Person::default()
        };
        perform(
            &Action::UseContext {
                name: "staging".to_owned(),
            },
            &test.seams(&program, &person),
        );
        let last = person.drawn.lock().unwrap().last().cloned().expect("end");
        assert_eq!(last.title, "staging is not connected");
        assert_eq!(
            last.body.as_deref(),
            Some(
                "Codex was not connected: the file is locked. Codex could not be connected to staging. archestra put back what this run changed: every client is as it was before."
            )
        );
        // The client that the run put back says what it is now.
        assert_eq!(
            rows_of(&last),
            [
                "Claude Code | Connected",
                "  Tools | Connected",
                "Codex | Failed",
                "  Tools | Failed (The file is locked.)",
            ]
        );
        // With the window closed, the notification says the same.
        let program = Scripted::new(home.path())
            .then(|_, _| said(1, &[r#"{"event":"line","level":"warn","text":"`staging` did not answer. Nothing was changed."}"#]));
        let person = Person::default();
        let test = Test::new(home.path());
        perform(
            &Action::DisconnectContext {
                name: "acme".to_owned(),
            },
            &test.seams(&program, &person),
        );
        assert_eq!(
            person.notices(),
            [Notice {
                text: "staging did not answer. Nothing was changed.".to_owned(),
                failed: true,
            }]
        );
        let view = test
            .runs
            .statuses()
            .get(NO_APP)
            .expect("kept")
            .status()
            .view();
        assert_eq!(view.title, "acme is still connected");
    }

    /// The MCP bridge of the tests: it does not run.
    struct StoppedBridge;

    impl crate::contexts::BridgeControl for StoppedBridge {
        fn status(&self, _: &Path) -> Result<crate::agent::autostart::Status, String> {
            Ok(crate::agent::autostart::Status { running: false })
        }
        fn start(&self, _: &Path, _: &Path) -> Result<(), String> {
            unreachable!("the tests start no MCP bridge")
        }
    }

    /// "Log in" is one run of `archestra login` in its window; "Log out"
    /// runs `archestra logout`. Neither asks first.
    /// A click on a host with no credential, whose deployment gives one,
    /// connects it with one approval in the browser (`archestra login`). The
    /// approval waits until the deployment drops the request, minutes later,
    /// and a closed page does not end it: the line of the host says
    /// "Connecting", opens the page again with the code, and cancels.
    #[test]
    fn a_connect_that_waits_for_a_closed_page_opens_it_again_and_cancels() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let program = Scripted::new(home.path())
            .offering_credential(true)
            .then(move |_, cancel: &Cancel| {
                assert!(cancel.asks_first(), "the run takes itself back");
                started.send(()).expect("started");
                while !cancel.is_cancelled() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                let say = |text: &str| Line {
                    text: format!(r#"{{"event":"line","level":"say","text":"{text}"}}"#),
                    error: false,
                };
                Ran {
                    code: Some(1),
                    lines: vec![
                        say("Cancelled."),
                        say("archestra put back what this run changed: every client is as it was before."),
                    ],
                    cancelled: true,
                }
            });
        let person = Person::default();
        // The line of staging in the menu, with what is behind it.
        let staging = || {
            let state = super::super::snapshot::read(&super::super::snapshot::Sources {
                env: &test.env,
                runner: &NoCommands,
                bridge: &StoppedBridge,
                runs: &test.runs,
                check: None,
                asked: &[],
                signs: false,
            });
            model::menu(&state)
                .into_iter()
                .find_map(|entry| match entry {
                    model::Entry::Submenu { label, entries, .. }
                        if label.starts_with("staging") =>
                    {
                        let behind = entries
                            .iter()
                            .map(|entry| match entry {
                                model::Entry::Item {
                                    label,
                                    subtitle,
                                    action,
                                    ..
                                } => match subtitle {
                                    Some(subtitle) => format!("{label} ({subtitle}) -> {action:?}"),
                                    None => format!("{label} -> {action:?}"),
                                },
                                other => format!("{other:?}"),
                            })
                            .collect();
                        Some((label, behind))
                    }
                    model::Entry::Item { label, .. } if label.starts_with("staging") => {
                        Some((label, Vec::new()))
                    }
                    _ => None,
                })
                .expect("the line of staging")
        };
        // A failed check ends the run as well, so the test fails and does
        // not wait for ever.
        struct CancelOnDrop<'r>(&'r Runs);
        impl Drop for CancelOnDrop<'_> {
            fn drop(&mut self) {
                self.0.cancel(super::super::status::NO_APP);
            }
        }
        std::thread::scope(|scope| {
            let _ends = CancelOnDrop(&test.runs);
            let worker = scope.spawn(|| {
                perform(
                    &Action::UseContext {
                        name: "staging".to_owned(),
                    },
                    &test.seams(&program, &person),
                )
            });
            wait.recv().expect("the run waits");
            let cancel = || {
                format!(
                    "Cancel -> {:?}",
                    Some(Action::Cancel {
                        app: super::super::status::NO_APP
                    })
                )
            };
            assert_eq!(
                staging(),
                ("staging · Connecting".to_owned(), vec![cancel()])
            );
            // The run asks for the approval, as its events say.
            let tracked = test.runs.statuses().running(NO_APP).expect("the run");
            tracked.update(|status| {
                status.apply(
                    r#"{"event":"approval","state":"waiting","url":"https://staging.example.com/approve?request=r1"}"#,
                );
            });
            assert_eq!(
                staging(),
                (
                    "staging · Connecting".to_owned(),
                    vec![
                        "Approve connection in the browser -> Some(OpenApprovalPage)".to_owned(),
                        cancel(),
                    ]
                )
            );
            // The person closed the page: it opens again.
            perform(&Action::OpenApprovalPage, &test.seams(&program, &person));
            assert_eq!(
                *person.opened.lock().unwrap(),
                ["https://staging.example.com/approve?request=r1"]
            );
            perform(
                &Action::Cancel {
                    app: super::super::status::NO_APP,
                },
                &test.seams(&program, &person),
            );
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        assert!(test.runs.idle(), "the host can be connected again");
        assert_eq!(staging().1, Vec::<String>::new());
        assert_eq!(
            program.runs(),
            [format!("login --context staging --events {CANCEL_OPTION}")]
        );
    }

    /// The approval runs only where it gives something: a host with a
    /// credential already, one whose deployment gives none, and one that
    /// does not answer connect as they are.
    #[test]
    fn a_host_click_gets_a_credential_only_when_one_is_missing_and_offered() {
        // `said_before`: what the host said before of its sign-in.
        // `connected`: it is the connected host, and not another one.
        for (offers, said_before, has_credential, connected, signs_in) in [
            (Some(true), false, false, false, true),
            (Some(true), false, true, false, false),
            (Some(false), true, false, false, false),
            (None, false, false, false, false),
            // It gives no manifest now, and said before that it signs this
            // computer in: it may be a version from before now. The switch
            // goes on, and the tray icon then checks it.
            (None, true, false, false, false),
            // The connected host: a switch does nothing and ends well, so
            // the sign-in runs and says what is wrong.
            (None, true, false, true, true),
            (None, false, false, true, false),
            (None, true, true, true, false),
            (Some(true), false, false, true, true),
            (Some(false), true, false, true, false),
        ] {
            let name = if connected { "acme" } else { "staging" };
            let url = format!("https://{name}.example.com");
            let click = if connected {
                Action::ConnectContext {
                    name: name.to_owned(),
                }
            } else {
                Action::UseContext {
                    name: name.to_owned(),
                }
            };
            let ran = if signs_in {
                format!("login --context {name} --events {CANCEL_OPTION}")
            } else {
                format!("context use {name} --events {CANCEL_OPTION}")
            };
            let home = home();
            let offer = crate::contexts::Offer {
                sign_in: said_before,
                ..crate::contexts::Offer::before_the_program()
            };
            contexts::note_answer(home.path(), &url, &offer).expect("kept");
            if has_credential {
                crate::grant::sign_in_for_tests(home.path(), &url, "ada@example.com");
            }
            let test = Test::new(home.path());
            let mut program = Scripted::new(home.path()).then(|_, _| said(0, &[]));
            program.credential = offers;
            let person = Person::default();
            perform(&click, &test.seams(&program, &person));
            assert_eq!(
                program.runs(),
                std::slice::from_ref(&ran),
                "{offers:?} {said_before} {has_credential} {connected}"
            );
            if signs_in {
                let view = test
                    .runs
                    .statuses()
                    .get(NO_APP)
                    .expect("kept")
                    .status()
                    .view();
                assert_eq!(view.title, format!("Connected to {name}"));
            }
        }
    }

    /// A connect of a host that fails: the line of the host says why, as the
    /// run said it, until the next run of a host. A cancel is no failure.
    #[test]
    fn a_failed_host_connect_leaves_its_reason_on_the_host() {
        let use_staging = Action::UseContext {
            name: "staging".to_owned(),
        };
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path())
            .offering_credential(true)
            .then(|_, _| {
                said(
                    1,
                    &[
                        r#"{"event":"line","level":"say","text":"Looking for apps on this computer that connect to staging..."}"#,
                        r#"{"event":"line","level":"warn","text":"https://staging.example.com answered with an error (400): body/programVersion Invalid string. Nothing was changed."}"#,
                    ],
                )
            })
            .then(|_, _| said(0, &[]));
        let person = Person::default();
        perform(&use_staging, &test.seams(&program, &person));
        assert_eq!(
            test.runs.host_failure(),
            Some((
                "https://staging.example.com".to_owned(),
                "https://staging.example.com answered with an error (400): body/programVersion Invalid string. Nothing was changed.".to_owned()
            ))
        );
        // The next connect of the host goes well: the failure is gone.
        perform(&use_staging, &test.seams(&program, &person));
        assert_eq!(test.runs.host_failure(), None);
    }

    /// A program that waits for the test when the tray icon asks whether a
    /// host gives this computer a credential, as a host that is slow to
    /// answer makes it wait.
    struct SlowOffer<'p> {
        program: &'p Scripted,
        asked: Mutex<std::sync::mpsc::Sender<()>>,
        answer: Mutex<std::sync::mpsc::Receiver<()>>,
    }

    impl Program for SlowOffer<'_> {
        fn run(&self, arguments: &[String], cancel: &Cancel) -> Ran {
            self.program.run(arguments, cancel)
        }

        fn answers(&self, base_url: &str) -> Option<bool> {
            self.program.answers(base_url)
        }

        fn offers_credential(&self, base_url: &str) -> Option<bool> {
            self.asked.lock().unwrap().send(()).expect("asked");
            self.answer.lock().unwrap().recv().expect("the answer");
            self.program.offers_credential(base_url)
        }

        fn running(&self) -> RunningProgram {
            self.program.running()
        }
    }

    /// The menu stays open at the click on a host. From that click on the
    /// host connects, also while the tray icon still asks it what it offers
    /// and no run has begun: its line says so, and no line of a host takes
    /// a click meanwhile, which would start a run beside the first one and
    /// end in the dialog that says so.
    #[test]
    fn a_host_connects_from_its_click_on_before_its_run_begins() {
        let use_staging = Action::UseContext {
            name: "staging".to_owned(),
        };
        let home = home();
        let test = Test::new(home.path());
        let scripted = Scripted::new(home.path())
            .offering_credential(true)
            .then(|_, _| said(0, &[]));
        let (asked, was_asked) = std::sync::mpsc::channel();
        let (answer, answered) = std::sync::mpsc::channel();
        let program = SlowOffer {
            program: &scripted,
            asked: Mutex::new(asked),
            answer: Mutex::new(answered),
        };
        let person = Person::default();
        // The lines of the hosts, as the menu shows them now.
        let hosts_in_the_menu = || {
            let state = super::super::snapshot::read(&super::super::snapshot::Sources {
                env: &test.env,
                runner: &NoCommands,
                bridge: &StoppedBridge,
                runs: &test.runs,
                check: None,
                asked: &[],
                signs: true,
            });
            model::menu(&state)
                .into_iter()
                .filter(model::stays_open)
                .filter_map(|entry| match entry {
                    model::Entry::Item {
                        label,
                        action,
                        icon: Some(icon),
                        ..
                    } => Some((label, icon.sign, action)),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        // The sign of the host that the click connects.
        let sign_of_staging = |hosts: &[(String, Option<model::Sign>, Option<Action>)]| {
            hosts
                .iter()
                .find(|(label, ..)| label.contains("staging"))
                .and_then(|(_, sign, _)| *sign)
        };
        let before = hosts_in_the_menu();
        assert!(
            before.len() >= 2 && before.iter().all(|(.., action)| action.is_some()),
            "{before:?}"
        );
        assert_eq!(
            sign_of_staging(&before),
            Some(model::Sign::Off),
            "{before:?}"
        );
        // What the tray icon shows while the host is asked: read first, then
        // the host answers, so that a failed check leaves no worker waiting.
        let (idle, busy, host, meanwhile) = std::thread::scope(|scope| {
            let worker = scope.spawn(|| perform(&use_staging, &test.seams(&program, &person)));
            was_asked.recv().expect("the host is asked");
            let seen = (
                test.runs.idle(),
                test.runs.busy(),
                test.runs.host(),
                hosts_in_the_menu(),
            );
            answer.send(()).expect("the answer");
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
            seen
        });
        // No run had begun, and the host connected already.
        assert!(idle && busy);
        assert_eq!(
            host,
            Some((
                "https://staging.example.com".to_owned(),
                model::HostRun::Connecting
            ))
        );
        assert_eq!(meanwhile.len(), before.len(), "{meanwhile:?}");
        assert!(
            meanwhile.iter().all(|(.., action)| action.is_none()),
            "{meanwhile:?}"
        );
        assert_eq!(
            sign_of_staging(&meanwhile),
            Some(model::Sign::Working),
            "{meanwhile:?}"
        );
        // The run ended: nothing is in work, and nobody was told that a run
        // is in work.
        assert!(test.runs.idle() && !test.runs.busy());
        assert_eq!(test.runs.host(), None);
        assert!(person.told.lock().unwrap().is_empty());
        assert_eq!(scripted.runs().len(), 1, "{:?}", scripted.runs());
    }

    /// A connect of a host that comes while another run is in work (a link
    /// from a page) does not begin. It says so, and it changes no line of a
    /// host: the failure of the last connect stays on its host, and no host
    /// shows as one that connects.
    #[test]
    fn a_connect_that_cannot_begin_leaves_the_hosts_as_they_are() {
        let use_staging = Action::UseContext {
            name: "staging".to_owned(),
        };
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path())
            .offering_credential(true)
            .then(|_, _| {
                said(
                    1,
                    &[r#"{"event":"line","level":"warn","text":"It failed."}"#],
                )
            });
        let person = Person::default();
        perform(&use_staging, &test.seams(&program, &person));
        let failure = test.runs.host_failure();
        assert!(failure.is_some());
        assert_eq!(program.runs().len(), 1, "{:?}", program.runs());
        // The dialogs that the person saw.
        let told = || person.told.lock().unwrap().clone();
        assert!(told().is_empty(), "{:?}", told());

        // Another run is in work.
        let other = test
            .runs
            .begin(Job::Clients, Cancel::default())
            .expect("no run is in work");
        perform(&use_staging, &test.seams(&program, &person));
        assert_eq!(told(), [BUSY]);
        assert_eq!(test.runs.host(), None);
        assert_eq!(test.runs.host_failure(), failure);
        assert_eq!(program.runs().len(), 1, "{:?}", program.runs());
        drop(other);

        // Another host connects, and its run has not begun yet.
        let connecting = test
            .runs
            .join_before_the_run("https://acme.example.com")
            .expect("nothing is in work");
        assert!(
            test.runs
                .join_before_the_run("https://staging.example.com")
                .is_none()
        );
        perform(&use_staging, &test.seams(&program, &person));
        assert_eq!(told(), [BUSY, BUSY]);
        assert_eq!(
            test.runs.host(),
            Some((
                "https://acme.example.com".to_owned(),
                model::HostRun::Connecting
            ))
        );
        assert_eq!(program.runs().len(), 1, "{:?}", program.runs());
        drop(connecting);
        assert!(!test.runs.busy());
    }

    /// "Connect all" is one run for the current deployment, with no
    /// question.
    #[test]
    fn the_items_for_all_the_clients_run_one_command_each() {
        let home = home();
        let test = Test::new(home.path());
        let connected = |app: &str, label: &str| {
            vec![
                format!(
                    r#"{{"event":"app","app":"{app}","label":"{label}","state":"started","parts":[{{"part":"tools","label":"Tools"}}]}}"#
                ),
                format!(r#"{{"event":"part","app":"{app}","part":"tools","state":"done"}}"#),
                format!(
                    r#"{{"event":"signIn","app":"{app}","state":"skipped","detail":"Sign in when you first use it."}}"#
                ),
                format!(r#"{{"event":"app","app":"{app}","state":"connected"}}"#),
            ]
        };
        let both: Vec<String> = [
            vec![
                r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/a"}"#
                    .to_owned(),
                r#"{"event":"approval","state":"approved"}"#.to_owned(),
            ],
            connected("claude-code", "Claude Code"),
            connected("codex", "Codex"),
            vec![
                r#"{"event":"line","level":"say","text":""}"#.to_owned(),
                r#"{"event":"line","level":"say","text":"Connect Cursor on the Connect page."}"#
                    .to_owned(),
                r#"{"event":"end","code":0}"#.to_owned(),
            ],
        ]
        .concat();
        let program = Scripted::new(home.path()).then(move |_, _| {
            let lines: Vec<&str> = both.iter().map(String::as_str).collect();
            said(0, &lines)
        });
        let person = Person::default();
        let seams = test.seams(&program, &person);
        perform(&Action::ConnectAll, &seams);
        // One approval for all of them, and no sign-in.
        let drawn = person.drawn.lock().unwrap().clone();
        assert_eq!(drawn[0].title, "Approve in your browser");
        assert_eq!(
            drawn[0].body.as_deref(),
            Some("Archestra opens your browser to connect your clients.")
        );
        assert!(drawn[0].can_cancel);
        let last = drawn.last().expect("the end");
        assert_eq!(
            last.title,
            "Claude Code and Codex are connected to Archestra"
        );
        // Cursor, left out, gets one sentence: where to connect it.
        let body = "Connect Cursor on the Connect page. Claude Code and Codex finish connecting when you first use them.";
        assert_eq!(last.body.as_deref(), Some(body));
        assert!(person.notices().is_empty());
        assert_eq!(
            rows_of(last),
            [
                "Approval in the browser | Approved",
                "Claude Code | Connected",
                "  Tools | Connected",
                "  Connection to the MCP gateway | Needed (Sign in when you first use it.)",
                "Codex | Connected",
                "  Tools | Connected",
                "  Connection to the MCP gateway | Needed (Sign in when you first use it.)",
            ]
        );
        assert_eq!(
            program.runs(),
            ["connect --all --yes --context acme --events --cancel-on-stdin"]
        );
        assert!(test.runs.idle());
    }

    /// "Set up" waits for the person in the browser, for up to
    /// [`BRIDGE_START_LIMIT`]. A person who closed that page ends the start
    /// with Cancel: the tray icon is free again at once, with no message
    /// that says the start failed, and the next "Set up" starts anew.
    #[test]
    fn cancel_ends_a_start_of_the_bridge_that_waits_for_the_browser() {
        let home = home();
        let test = Test::new(home.path());
        let (started, wait) = std::sync::mpsc::channel();
        let program = Scripted::new(home.path())
            .then(move |_, cancel: &Cancel| {
                assert!(!cancel.asks_first(), "the start is ended where it stands");
                started.send(()).expect("started");
                while !cancel.is_cancelled() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                Ran {
                    code: None,
                    lines: said(0, &["Approve it in the browser on this computer."]).lines,
                    cancelled: true,
                }
            })
            .then(|_, _| {
                said(
                    0,
                    &["Your device is connected and the MCP bridge runs in the background."],
                )
            });
        let person = Person::default();
        // The MCP bridge, as the menu shows it now.
        let in_the_menu = || {
            super::super::snapshot::read(&super::super::snapshot::Sources {
                env: &test.env,
                runner: &NoCommands,
                bridge: &StoppedBridge,
                runs: &test.runs,
                check: None,
                asked: &[],
                signs: false,
            })
            .bridge
        };
        std::thread::scope(|scope| {
            let worker =
                scope.spawn(|| perform(&Action::StartBridge, &test.seams(&program, &person)));
            wait.recv().expect("the start waits");
            // This computer is not linked: the start waits for the person.
            assert_eq!(in_the_menu(), model::Bridge::Starting { linked: false });
            assert!(test.runs.busy(), "the hosts are greyed meanwhile");
            // The Cancel of a client is not the one of the MCP bridge.
            perform(
                &Action::Cancel { app: "claude-code" },
                &test.seams(&program, &person),
            );
            assert!(test.runs.bridge_starting());
            perform(
                &Action::Cancel {
                    app: model::BRIDGE_KEY,
                },
                &test.seams(&program, &person),
            );
            assert_eq!(worker.join().expect("the worker"), After::Nothing);
        });
        assert!(test.runs.idle());
        assert_eq!(in_the_menu(), model::Bridge::NotLinked);
        assert!(person.texts().is_empty(), "{:?}", person.texts());
        // The person starts again.
        perform(&Action::StartBridge, &test.seams(&program, &person));
        assert_eq!(program.runs(), ["bridge start", "bridge start"]);
        assert!(person.texts().is_empty(), "{:?}", person.texts());
    }

    /// A start that its time limit ended, with no Cancel, is a failure.
    #[test]
    fn only_a_cancel_of_the_person_ends_a_start_of_the_bridge_quietly() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|_, _| Ran {
            code: None,
            lines: Vec::new(),
            cancelled: true,
        });
        let person = Person::default();
        perform(&Action::StartBridge, &test.seams(&program, &person));
        assert_eq!(person.texts(), ["The MCP bridge did not start."]);
    }

    #[test]
    fn the_bridge_starts_with_its_command() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path())
            .then(|_, cancel: &Cancel| {
                // A start has a time limit.
                assert!(cancel.deadline.is_some());
                said(
                    0,
                    &["Your device is connected and the MCP bridge runs in the background."],
                )
            })
            .then(|_, _| said(1, &["!the MCP bridge is not set up on this device"]));
        let person = Person::default();
        let seams = test.seams(&program, &person);
        perform(&Action::StartBridge, &seams);
        perform(&Action::StartBridge, &seams);
        assert_eq!(program.runs(), ["bridge start", "bridge start"]);
        // A start shows in the menu: only a failure is a notification.
        assert_eq!(
            person.texts(),
            ["the MCP bridge is not set up on this device"]
        );
    }

    /// An app that this computer does not have opens the page of its maker;
    /// the last line of the clients opens the Connect page of the deployment.
    #[test]
    fn install_and_the_connect_page_open_in_the_browser() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        let seams = test.seams(&program, &person);
        perform(&Action::Install { app: "opencode" }, &seams);
        perform(&Action::OpenConnectPage, &seams);
        assert_eq!(
            *person.opened.lock().unwrap(),
            [
                "https://opencode.ai/docs",
                "https://acme.example.com/connection"
            ]
        );
        assert!(program.runs().is_empty());
        assert!(person.notices().is_empty());

        // No browser: the address, for the person to open.
        let person = Person {
            no_browser: true,
            ..Person::default()
        };
        perform(
            &Action::Install { app: "pi" },
            &test.seams(&program, &person),
        );
        assert_eq!(
            person.texts(),
            ["The browser did not open. The address is https://pi.dev."]
        );
    }

    #[test]
    fn open_and_quit_need_no_run() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person {
            no_browser: true,
            ..Person::default()
        };
        let seams = test.seams(&program, &person);
        perform(&Action::OpenConnectPage, &seams);
        assert_eq!(
            *person.opened.lock().unwrap(),
            ["https://acme.example.com/connection"]
        );
        assert_eq!(
            person.texts(),
            ["The browser did not open. The address is https://acme.example.com/connection."]
        );
        assert_eq!(perform(&Action::Quit, &seams), After::Quit);
        assert!(program.runs().is_empty());
    }

    /// A profile as a Connect page downloads it, in a folder of its own.
    fn profile(folder: &Path, text: &str) -> PathBuf {
        let path = folder.join("archestra-context.json");
        std::fs::write(&path, text).expect("a profile");
        path
    }

    const NEW_PROFILE: &str = r#"{ "format": 1, "kind": "archestra-context", "baseUrl": "https://new.example.com", "appName": "New AI" }"#;

    /// What `context add <target>` leaves: the context of `base_url`,
    /// added when it is not one.
    fn added(home: &Path, base_url: &str, app_name: Option<&str>) {
        let mut contexts = contexts::load(home).ready().expect("contexts");
        let id = contexts.ensure(base_url);
        if let Some(app_name) = app_name {
            contexts.by_id_mut(&id).expect("the context").app_name = Some(app_name.to_owned());
        }
        contexts::save(home, &contexts).expect("save");
    }

    #[test]
    fn add_from_profile_adds_the_host_and_connects_nothing() {
        let home = home();
        let downloads = tempfile::tempdir().expect("downloads");
        let test = Test::new(home.path());
        let file = profile(downloads.path(), NEW_PROFILE);
        let run = format!("context add {}", file.display());

        // A new deployment: added, and the connected one stays connected.
        let program = Scripted::new(home.path()).then(|home, _| {
            added(home, "https://new.example.com", Some("New AI"));
            said(0, &["Added the context `new.example.com`."])
        });
        let person = Person::choosing(Some(&file));
        perform(&Action::AddContext, &test.seams(&program, &person));
        assert_eq!(
            *person.file_questions.lock().unwrap(),
            [FileQuestion {
                title: profile_title(),
                filters: vec![
                    (
                        "Archestra profile (archestra-context*.json)".to_owned(),
                        "archestra-context*.json".to_owned()
                    ),
                    ("All files".to_owned(), "*".to_owned()),
                ],
                otherwise: "This desktop has no window to choose a file. Run archestra context add <file> in a terminal, with the profile that the Connect page downloads.".to_owned(),
            }]
        );
        assert_eq!(program.runs(), [run.as_str()]);
        assert!(person.windows.lock().unwrap().is_empty());
        // The menu lists the host: no notification.
        assert!(person.notices().is_empty());
        assert!(person.told().is_empty());
        assert!(is_connected(home.path(), "acme"));
        assert!(test.runs.idle());

        // One that this computer knows: said, and nothing else.
        let known = profile(
            downloads.path(),
            r#"{ "format": 1, "kind": "archestra-context", "baseUrl": "https://staging.example.com" }"#,
        );
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                0,
                &["`https://staging.example.com` is the context `staging` already."],
            )
        });
        let person = Person::choosing(Some(&known));
        perform(&Action::AddContext, &test.seams(&program, &person));
        assert_eq!(program.runs().len(), 1);
        assert!(person.notices().is_empty());
        assert!(is_connected(home.path(), "acme"));

        // A deployment that is a host at another address: the run names
        // it by its deployment.
        let mut contexts = contexts::load(home.path()).ready().expect("contexts");
        let staging = contexts.find("staging").expect("staging").id.clone();
        contexts.by_id_mut(&staging).expect("staging").deployment_id = Some("d-2".to_owned());
        contexts::save(home.path(), &contexts).expect("save");
        let elsewhere = profile(
            downloads.path(),
            r#"{ "format": 1, "kind": "archestra-context", "baseUrl": "https://other.example.com", "deploymentId": "d-2" }"#,
        );
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                0,
                &["`https://other.example.com` is the context `staging` already."],
            )
        });
        let person = Person::choosing(Some(&elsewhere));
        perform(&Action::AddContext, &test.seams(&program, &person));
        assert!(person.notices().is_empty() && person.told().is_empty());

        // Cancel: nothing.
        let program = Scripted::new(home.path());
        let person = Person::choosing(None);
        perform(&Action::AddContext, &test.seams(&program, &person));
        assert!(program.runs().is_empty());
        assert!(person.notices().is_empty() && person.told().is_empty());
    }

    #[test]
    fn the_first_host_of_a_computer_is_added_disconnected() {
        let home = tempfile::tempdir().expect("home");
        contexts::save(home.path(), &Contexts::empty()).expect("contexts");
        let downloads = tempfile::tempdir().expect("downloads");
        let test = Test::new(home.path());
        let file = profile(downloads.path(), NEW_PROFILE);
        // The add makes the first context the current one.
        let program = Scripted::new(home.path()).then(|home, _| {
            added(home, "https://new.example.com", Some("New AI"));
            used(home, "new.example.com");
            said(0, &["Added the context `new.example.com`."])
        });
        let person = Person::choosing(Some(&file));
        perform(&Action::AddContext, &test.seams(&program, &person));
        assert_eq!(program.runs().len(), 1);
        assert!(person.notices().is_empty());
        let contexts = contexts::load(home.path()).ready().expect("contexts");
        assert_eq!(
            contexts.current().map(|context| context.name.as_str()),
            Some("new.example.com")
        );
        assert!(contexts.connected().is_none());
    }

    #[test]
    fn a_file_that_adds_no_deployment_says_why_and_changes_nothing() {
        let home = home();
        let downloads = tempfile::tempdir().expect("downloads");
        let test = Test::new(home.path());
        let before = std::fs::read(layout::contexts_path(home.path())).expect("contexts");

        // Not a profile, and one with an address that is refused: no run.
        for (text, told) in [
            ("{}", NO_PROFILE),
            ("not JSON", NO_PROFILE),
            (
                r#"{ "format": 1, "kind": "archestra-context", "baseUrl": "http://new.example.com" }"#,
                "The deployment was not added: http://new.example.com is not an address archestra can use. It must start with https:// (http:// works only for this computer).",
            ),
        ] {
            let file = profile(downloads.path(), text);
            let program = Scripted::new(home.path());
            let person = Person::choosing(Some(&file));
            perform(&Action::AddContext, &test.seams(&program, &person));
            assert!(program.runs().is_empty(), "{text}");
            assert_eq!(person.told(), [told], "{text}");
            assert!(person.notices().is_empty());
        }

        // Another deployment answers at its address: the reason of the
        // run, without the path of the file.
        let file = profile(downloads.path(), NEW_PROFILE);
        let warned = format!(
            "!archestra did not use {}: the Archestra at new.example.com is not the one that the file names.",
            file.display()
        );
        let program = Scripted::new(home.path()).then(move |_, _| said(1, &[&warned]));
        let person = Person::choosing(Some(&file));
        perform(&Action::AddContext, &test.seams(&program, &person));
        assert_eq!(
            person.told(),
            [
                "The deployment was not added: the Archestra at new.example.com is not the one that the file names."
            ]
        );
        assert!(person.notices().is_empty());
        assert_eq!(
            std::fs::read(layout::contexts_path(home.path())).expect("contexts"),
            before
        );
        assert!(test.runs.idle());
    }

    /// The names of the contexts, in the order of the file.
    fn names_of(home: &Path) -> Vec<String> {
        contexts::load(home).ready().expect("contexts").names()
    }

    #[test]
    fn a_rename_asks_for_the_name_and_asks_again_after_one_that_is_refused() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let rename = Action::RenameContext {
            name: "staging".to_owned(),
        };

        // A name with capitals and a space, with spaces around it.
        let person = Person::typing(&[Some("  My company ")]);
        perform(&rename, &test.seams(&program, &person));
        assert_eq!(
            *person.text_questions.lock().unwrap(),
            [TextQuestion {
                title: "Rename deployment".to_owned(),
                label: "Name:".to_owned(),
                text: "staging".to_owned(),
                note: Some("Address: https://staging.example.com".to_owned()),
                yes: "Rename".to_owned(),
                no: "Cancel".to_owned(),
                otherwise: "This desktop has no window to type a name. Run archestra context rename staging <new name> in a terminal.".to_owned(),
            }]
        );
        assert_eq!(names_of(home.path()), ["acme", "My company"]);
        assert!(person.told().is_empty() && person.notices().is_empty());

        // Another one has the name, in another case; then one that the
        // rule refuses. Each is a message, and the window opens again with
        // what the person typed. The third one is fine.
        let rename = Action::RenameContext {
            name: "My company".to_owned(),
        };
        let long = "a".repeat(64);
        let person = Person::typing(&[Some("ACME"), Some(&long), Some("Stage")]);
        perform(&rename, &test.seams(&program, &person));
        assert_eq!(
            person.told(),
            [
                "Another deployment has the name ACME.",
                "A name has at most 63 characters and does not begin with -."
            ]
        );
        assert_eq!(person.fields(), ["My company", "ACME", long.as_str()]);
        assert_eq!(names_of(home.path()), ["acme", "Stage"]);

        // Cancel, an empty name and the same name change nothing.
        let rename = Action::RenameContext {
            name: "Stage".to_owned(),
        };
        for typed in [None, Some(""), Some("   "), Some("Stage")] {
            let person = Person::typing(&[typed]);
            perform(&rename, &test.seams(&program, &person));
            assert!(person.told().is_empty(), "{typed:?}");
        }
        assert_eq!(names_of(home.path()), ["acme", "Stage"]);
        assert!(program.runs().is_empty(), "a rename runs no command");
        assert!(test.runs.idle());
    }

    /// A name typed in place in the hosts window: no question; a name that
    /// is refused is a message and changes nothing.
    #[test]
    fn a_rename_in_place_asks_nothing_and_says_why_a_name_is_refused() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let person = Person::default();
        let seams = test.seams(&program, &person);
        rename_to("staging", "  My company ", &seams);
        assert!(person.text_questions.lock().unwrap().is_empty());
        assert_eq!(names_of(home.path()), ["acme", "My company"]);
        rename_to("My company", "ACME", &seams);
        assert_eq!(person.told(), ["Another deployment has the name ACME."]);
        // An empty name and the same name change nothing, and say nothing.
        for typed in ["", "   ", "My company"] {
            rename_to("My company", typed, &seams);
        }
        assert_eq!(person.told().len(), 1);
        assert_eq!(names_of(home.path()), ["acme", "My company"]);
        assert!(program.runs().is_empty() && test.runs.idle());
    }

    /// A context with its default name shows as its host in the window, and
    /// the same text changes nothing.
    #[test]
    fn a_rename_shows_a_default_name_as_the_menu_does() {
        let home = tempfile::tempdir().expect("home");
        let mut contexts = Contexts::empty();
        let id = contexts.add("http://127.0.0.1:3611", None);
        contexts.current = Some(id);
        contexts::save(home.path(), &contexts).expect("contexts");
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let rename = Action::RenameContext {
            name: "127.0.0.1-3611".to_owned(),
        };
        let person = Person::typing(&[Some("127.0.0.1:3611")]);
        perform(&rename, &test.seams(&program, &person));
        assert_eq!(person.fields(), ["127.0.0.1:3611"]);
        assert_eq!(names_of(home.path()), ["127.0.0.1-3611"]);

        let person = Person::typing(&[Some("Local")]);
        perform(&rename, &test.seams(&program, &person));
        assert_eq!(names_of(home.path()), ["Local"]);
    }

    /// What `context remove <name>` leaves.
    fn removed(home: &Path, name: &str) {
        let mut contexts = contexts::load(home).ready().expect("contexts");
        let id = contexts.by_name(name).expect("the context").id.clone();
        contexts.remove(&id);
        contexts::save(home, &contexts).expect("save");
    }

    /// What `context use <name>` leaves.
    fn used(home: &Path, name: &str) {
        let mut contexts = contexts::load(home).ready().expect("contexts");
        contexts.current = contexts.by_name(name).map(|context| context.id.clone());
        contexts::save(home, &contexts).expect("save");
    }

    #[test]
    fn a_remove_runs_with_no_question() {
        let home = home();
        let test = Test::new(home.path());
        let remove = Action::RemoveContext {
            name: "staging".to_owned(),
        };

        // The removal, with what it warned of in a notice of its own.
        let program = Scripted::new(home.path()).then(|home, _| {
            removed(home, "staging");
            said(
                0,
                &[
                    "Removed the context `staging`.",
                    "!Archestra did not unlink this device (it did not answer). Unlink it by hand: https://staging.example.com/account/devices",
                ],
            )
        });
        let person = Person::default();
        let current = || {
            let contexts = contexts::load(home.path()).ready().expect("contexts");
            contexts.current().map(|context| context.name.clone())
        };
        assert_eq!(current().as_deref(), Some("acme"));
        perform(&remove, &test.seams(&program, &person));
        // The one command, and nothing about the connected deployment: it
        // is the current one as before.
        assert_eq!(program.runs(), ["context remove staging"]);
        assert_eq!(current().as_deref(), Some("acme"));
        assert_eq!(names_of(home.path()), ["acme"]);
        // Only the warning: the menu shows the removal.
        assert_eq!(
            person.texts(),
            [
                "Archestra did not unlink this device (it did not answer). Unlink it by hand: https://staging.example.com/account/devices",
            ]
        );
        assert!(person.notices()[0].failed);
        assert!(test.runs.idle());

        // A removal that fails says why.
        let home = self::home();
        let test = Test::new(home.path());
        let program =
            Scripted::new(home.path()).then(|_, _| said(1, &["!The file cannot be written."]));
        let person = Person::default();
        perform(&remove, &test.seams(&program, &person));
        assert_eq!(person.texts(), ["The file cannot be written."]);
        assert_eq!(names_of(home.path()), ["acme", "staging"]);
    }

    /// The connected one of several: its apps are disconnected first, each
    /// as "Disconnect" of its menu does, and it goes. No other deployment
    /// is switched to: none is the current one after it.
    #[test]
    fn a_remove_of_the_connected_deployment_disconnects_its_apps_and_connects_no_other() {
        let home = home();
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup-1");
        write_receipt(
            home.path(),
            "claude-code",
            "https://acme.example.com",
            "setup-2",
        );
        let test = Test::new(home.path());
        let remove = Action::RemoveContext {
            name: "acme".to_owned(),
        };
        let gone = |app: &'static str| {
            move |home: &Path, _: &Cancel| {
                std::fs::remove_file(receipt::receipt_path(home, app)).expect("remove");
                said(0, &[])
            }
        };
        let program = Scripted::new(home.path())
            .then(gone("claude-code"))
            .then(gone("codex"))
            .then(|home, _| {
                removed(home, "acme");
                said(0, &["Removed the context `acme`."])
            });
        let person = Person::default();
        perform(&remove, &test.seams(&program, &person));
        assert_eq!(
            program.runs(),
            [
                "disconnect claude-code --forget --yes --events --cancel-on-stdin",
                "disconnect codex --forget --yes --events --cancel-on-stdin",
                "context remove acme",
            ]
        );
        // Each disconnect is a run of its app, with its window and its end.
        assert_eq!(*person.windows.lock().unwrap(), ["claude-code", "codex"]);
        assert_eq!(
            person.ends(),
            [
                "Claude Code is disconnected from Archestra",
                "Codex is disconnected from Archestra",
            ]
        );
        assert!(person.notices().is_empty());
        assert_eq!(names_of(home.path()), ["staging"]);
        // The deployment that is left is not the current one: nothing is
        // connected until the person connects one.
        let left = contexts::load(home.path()).ready().expect("contexts");
        assert!(left.current().is_none());
        assert!(test.runs.idle());
    }

    #[test]
    fn a_disconnect_that_fails_keeps_the_deployment() {
        let home = home();
        write_receipt(
            home.path(),
            "codex",
            "https://staging.example.com",
            "setup-1",
        );
        write_receipt(
            home.path(),
            "cursor",
            "https://staging.example.com",
            "setup-2",
        );
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|_, _| said(1, &["!The file is locked."]));
        let person = Person::default();
        perform(
            &Action::RemoveContext {
                name: "staging".to_owned(),
            },
            &test.seams(&program, &person),
        );
        // The first disconnect failed: nothing after it runs.
        assert_eq!(
            program.runs(),
            ["disconnect cursor --forget --yes --events --cancel-on-stdin"]
        );
        assert_eq!(
            person.told(),
            ["Cursor could not be disconnected, so staging was not removed. The file is locked."]
        );
        assert_eq!(names_of(home.path()), ["acme", "staging"]);
        assert!(test.runs.idle());
    }

    /// The last context goes with one question, and no switch.
    #[test]
    fn the_only_deployment_is_removed_with_no_switch() {
        let home = tempfile::tempdir().expect("home");
        let mut contexts = Contexts::empty();
        let id = contexts.add("http://127.0.0.1:3611", None);
        contexts.current = Some(id);
        contexts::save(home.path(), &contexts).expect("contexts");
        let test = Test::new(home.path());
        let program = Scripted::new(home.path()).then(|home, _| {
            removed(home, "127.0.0.1-3611");
            said(0, &["Removed the context `127.0.0.1-3611`."])
        });
        let person = Person::default();
        perform(
            &Action::RemoveContext {
                name: "127.0.0.1-3611".to_owned(),
            },
            &test.seams(&program, &person),
        );
        assert_eq!(program.runs(), ["context remove 127.0.0.1-3611"]);
        assert!(person.notices().is_empty());
        assert!(names_of(home.path()).is_empty());
    }

    /// While a run is in work, a rename or a removal that still arrives
    /// (a menu drawn before the run) changes nothing.
    #[test]
    fn the_contexts_do_not_change_during_a_run() {
        let home = home();
        let test = Test::new(home.path());
        let program = Scripted::new(home.path());
        let _running = test
            .runs
            .begin(Job::Connect(Some("codex")), Cancel::default())
            .expect("a run");
        let person = Person::typing(&[Some("Stage")]);
        let seams = test.seams(&program, &person);
        perform(
            &Action::RenameContext {
                name: "staging".to_owned(),
            },
            &seams,
        );
        perform(
            &Action::RemoveContext {
                name: "staging".to_owned(),
            },
            &seams,
        );
        assert_eq!(*person.told.lock().unwrap(), [BUSY, BUSY]);
        assert!(program.runs().is_empty());
        assert_eq!(names_of(home.path()), ["acme", "staging"]);
    }

    #[test]
    fn a_link_adds_a_deployment_and_switches_to_one_it_knows() {
        let home = home();
        let test = Test::new(home.path());

        // The current one: nothing to do.
        let program = Scripted::new(home.path());
        let person = Person::default();
        follow_link(
            "archestra://context?url=https%3A%2F%2Facme.example.com",
            &test.seams(&program, &person),
        );
        // Nothing runs, and nothing says so.
        assert!(person.notices().is_empty() && person.told().is_empty());
        assert!(program.runs().is_empty());

        // An unknown one: added and connected, with no question.
        let link = "archestra://context?url=https%3A%2F%2Fnew.example.com";
        let program = Scripted::new(home.path())
            .then(|home, _| {
                added(home, "https://new.example.com", Some("New AI"));
                said(0, &["Added the context `new.example.com`."])
            })
            .then(|home, _| {
                used(home, "new.example.com");
                said(0, &[])
            });
        let person = Person::default();
        follow_link(link, &test.seams(&program, &person));
        assert_eq!(
            program.runs(),
            [
                "context add https://new.example.com",
                "context use new.example.com --events --cancel-on-stdin"
            ]
        );
        assert_eq!(person.ends(), ["Added new.example.com"]);
        assert!(person.notices().is_empty());

        // One that is known and not the current one: switched to, with no
        // question.
        let program = Scripted::new(home.path()).then(|home, _| {
            used(home, "staging");
            said(0, &[])
        });
        let person = Person::default();
        follow_link(
            "archestra://context?url=https%3A%2F%2Fstaging.example.com",
            &test.seams(&program, &person),
        );
        assert_eq!(
            program.runs(),
            ["context use staging --events --cancel-on-stdin"]
        );
        assert_eq!(person.ends(), ["Archestra now uses staging"]);
        assert!(person.notices().is_empty());

        // An address that does not answer: a message, and nothing changes.
        let program = Scripted::new(home.path())
            .then(|_, _| said(1, &["!https://other.example.com did not answer."]));
        let person = Person::default();
        follow_link(
            "archestra://context?url=https%3A%2F%2Fother.example.com",
            &test.seams(&program, &person),
        );
        assert_eq!(
            person.told(),
            ["The deployment was not added: https://other.example.com did not answer."]
        );
        assert!(person.notices().is_empty());
    }

    /// A deployment whose context keeps a product name of its own, which an
    /// earlier version showed: every text that the tray icon draws says
    /// Archestra, as the commands print it. Its windows that ask for a text
    /// or a file, its messages, its notifications, and the steps of its
    /// runs.
    #[test]
    fn nothing_drawn_for_a_named_deployment_says_its_name() {
        let home = home();
        // The Archestra of the tests is the one this program came from.
        crate::update::save_archestra_url(home.path(), "https://acme.example.com")
            .expect("save the address");
        let mut contexts = contexts::load(home.path()).ready().expect("contexts");
        for context in &mut contexts.contexts {
            context.app_name = Some("Acme AI".to_owned());
        }
        contexts::save(home.path(), &contexts).expect("save");
        let test = Test::new(home.path());
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup-1");

        let program = Scripted::new(home.path())
            // A connect that the deployment denied.
            .then(|_, _| {
                said(
                    1,
                    &[
                        r#"{"event":"line","level":"warn","text":"The connection was denied in Archestra. Nothing was changed."}"#,
                        "!Archestra did not answer.",
                    ],
                )
            })
            // A disconnect that did not finish: the setup stays.
            .then(|_, _| said(1, &["!Archestra did not answer the disconnect."]))
            // A switch.
            .then(|home, _| {
                let mut contexts = contexts::load(home).ready().expect("contexts");
                contexts.current = contexts.by_name("staging").map(|context| context.id.clone());
                contexts::save(home, &contexts).expect("save");
                said(0, &["Using the Archestra at staging.example.com."])
            })
            // A removal: its app is disconnected first, then it warns.
            .then(|home, _| {
                std::fs::remove_file(receipt::receipt_path(home, "codex")).expect("remove");
                said(
                    0,
                    &[r#"{"event":"line","level":"info","text":"Archestra revoked the setup."}"#],
                )
            })
            .then(|home, _| {
                removed(home, "acme");
                said(
                    0,
                    &[
                        "Removed the context `acme`.",
                        "!Archestra did not unlink this device (it did not answer).",
                    ],
                )
            })
            // A profile that the deployment refuses.
            .then(|_, _| {
                said(
                    2,
                    &["!archestra did not use profile.json: the Archestra at new.example.com is not the one that the file names."],
                )
            });
        let downloads = tempfile::tempdir().expect("downloads");
        let profile = profile(downloads.path(), NEW_PROFILE);
        // No name typed.
        let person = Person {
            typed: Mutex::new([None].into_iter().collect()),
            chosen: Mutex::new([None, Some(profile)].into_iter().collect()),
            ..Person::default()
        };
        let seams = test.seams(&program, &person);
        perform(&Action::Connect { app: "claude-code" }, &seams);
        perform(&Action::Disconnect { app: "codex" }, &seams);
        follow_link("archestra://open", &seams);
        perform(&Action::AddContext, &seams);
        perform(
            &Action::RenameContext {
                name: "staging".to_owned(),
            },
            &seams,
        );
        perform(
            &Action::UseContext {
                name: "staging".to_owned(),
            },
            &seams,
        );
        perform(
            &Action::RemoveContext {
                name: "acme".to_owned(),
            },
            &seams,
        );
        perform(&Action::AddContext, &seams);

        let mut drawn: Vec<String> = Vec::new();
        for question in person.text_questions.lock().unwrap().iter() {
            drawn.push(format!("{question:?}"));
        }
        for question in person.file_questions.lock().unwrap().iter() {
            drawn.push(format!("{question:?}"));
        }
        drawn.extend(person.told.lock().unwrap().iter().cloned());
        for notice in person.notices.lock().unwrap().iter() {
            drawn.push(notice.text.clone());
        }
        for view in person.drawn.lock().unwrap().iter() {
            drawn.push(format!("{view:?}"));
        }
        for key in person.windows.lock().unwrap().iter() {
            if let Some(tracked) = test.runs.statuses().get(key) {
                drawn.extend(tracked.status().lines().iter().cloned());
            }
        }
        // Each kind of text was drawn, as the commands printed it.
        assert_eq!(program.runs().len(), 6, "{:?}", program.runs());
        assert_eq!(person.text_questions.lock().unwrap().len(), 1);
        assert_eq!(person.file_questions.lock().unwrap().len(), 2);
        assert!(!person.told.lock().unwrap().is_empty(), "{drawn:#?}");
        assert!(!person.drawn.lock().unwrap().is_empty(), "{drawn:#?}");
        for text in [
            "Archestra did not answer the disconnect.",
            "Using the Archestra at staging.example.com.",
            "Archestra did not unlink this device (it did not answer).",
            "Archestra profile (archestra-context*.json)",
            "The connection was denied in Archestra. Nothing was changed.",
        ] {
            assert!(
                drawn.iter().any(|drawn| drawn.contains(text)),
                "{text}\n{drawn:#?}"
            );
        }
        for text in &drawn {
            assert!(!text.contains("Acme AI"), "{text}");
        }
    }

    /// The restart after an update waits for the work of the menu: a run,
    /// and also a dialog that asks before a run starts.
    #[test]
    fn the_tray_is_quiet_with_no_run_and_no_work_of_the_menu() {
        let runs = Runs::default();
        assert!(runs.quiet());
        let working = runs.work();
        assert!(runs.idle());
        assert!(!runs.quiet());
        drop(working);
        assert!(runs.quiet());
        let running = runs.begin(Job::Contexts, Cancel::default()).expect("free");
        assert!(!runs.quiet());
        drop(running);
        assert!(runs.quiet());
    }

    /// Cancel is for a run that stops with no harm: one that takes itself
    /// back, or a sign-in, which ends at once by design. A connect that the
    /// tray icon made by itself, or a sign-out, would stop in the middle.
    #[test]
    fn only_a_run_that_stops_with_no_harm_can_be_cancelled() {
        let runs = Runs::default();
        let by_itself = runs.begin(Job::Clients, Cancel::default()).expect("free");
        assert!(!runs.can_cancel("codex"));
        assert!(!runs.shared_cancellable());
        drop(by_itself);
        let all = runs
            .begin(Job::Connect(None), Cancel::asking())
            .expect("free");
        assert!(runs.can_cancel("codex"));
        assert!(runs.shared_cancellable());
        drop(all);
        let sign_in = runs
            .begin(Job::SignIn("codex"), Cancel::default())
            .expect("free");
        assert!(runs.can_cancel("codex"));
        assert!(!runs.can_cancel("cursor"));
        drop(sign_in);
    }

    /// A connect of no single app (the Connect button of the deployment's
    /// page, the first thing on a new computer) shows "Connecting" on the
    /// clients that the menu lists. A client that is not on this computer
    /// stays off the menu: the run does not set it up.
    #[test]
    fn a_connect_of_no_app_lists_only_the_clients_on_this_computer() {
        let home = home();
        let test = Test::new(home.path());
        let claude = FindsOnly("claude", PathBuf::from("/usr/bin/claude"));
        let read = || {
            super::super::snapshot::read(&super::super::snapshot::Sources {
                env: &test.env,
                runner: &claude,
                bridge: &StoppedBridge,
                runs: &test.runs,
                check: None,
                asked: &[],
                signs: false,
            })
        };
        let status = |state: &model::State, id: &str| {
            state
                .apps
                .iter()
                .find(|app| app.id == id)
                .expect("app")
                .status
                .clone()
        };
        // Codex is connected to the current host: the run has not touched
        // it yet, so it stays connected.
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup");
        let _all = test
            .runs
            .begin(Job::Connect(None), Cancel::asking())
            .expect("free");
        // A host that has not said yet what it offers: the run names no
        // client that it may not set up.
        let state = read();
        assert_eq!(status(&state, "claude-code"), AppStatus::NotKnown);
        assert_eq!(status(&state, "codex"), AppStatus::Connected);
        // The host offers every client, as the manifest that added it said.
        let every = crate::contexts::Offer {
            apps: apps::APPS.iter().map(|app| app.id.to_owned()).collect(),
            page_only: Vec::new(),
            sign_in: false,
        };
        contexts::note_answer(home.path(), "https://acme.example.com", &every).expect("kept");
        let state = read();
        assert_eq!(status(&state, "claude-code"), AppStatus::Connecting);
        assert_eq!(status(&state, "codex"), AppStatus::Connected);
        for app in apps::APPS
            .iter()
            .filter(|app| !["claude-code", "codex"].contains(&app.id))
        {
            assert_eq!(
                status(&state, app.id),
                AppStatus::NotInstalled,
                "{}",
                app.id
            );
        }
        let listed: Vec<String> = model::menu(&state)
            .into_iter()
            .flat_map(|entry| match entry {
                model::Entry::Submenu { entries, .. } => entries,
                entry => vec![entry],
            })
            .filter_map(|entry| match entry {
                model::Entry::Item { label, .. } | model::Entry::Stated { label, .. } => {
                    Some(label)
                }
                _ => None,
            })
            .filter(|label| apps::APPS.iter().any(|app| label.starts_with(app.label)))
            .collect();
        assert_eq!(listed, ["Claude Code · Connecting", "Codex · Connected"]);
    }

    /// The connect of a link to a host that is not connected (the Connect
    /// button of the deployment's page, the first thing on a new computer)
    /// shows on the icon and on the line of its host from the start to the
    /// end of the run, as does one that signs in again to a connected host
    /// whose credential was revoked. On the connected host, a connect works
    /// on the clients only: the icon and the host keep their state.
    #[test]
    fn the_connect_of_a_link_shows_on_the_icon_and_the_host_it_connects() {
        let home = home();
        let test = Test::new(home.path());
        let base_url = "https://acme.example.com";
        let set_disconnected = |disconnected: bool| {
            let mut contexts = contexts::load(home.path()).ready().expect("contexts");
            contexts.disconnected = disconnected;
            contexts::save(home.path(), &contexts).expect("contexts");
        };
        // What the icon and the host say while the connect of the link runs.
        let during_the_run = || {
            let (started, wait) = std::sync::mpsc::channel();
            let (go, gone) = std::sync::mpsc::channel::<()>();
            let program = Scripted::new(home.path()).then(move |_, _| {
                started.send(()).expect("started");
                gone.recv().expect("the test goes on");
                said(0, &[])
            });
            let person = Person::default();
            std::thread::scope(|scope| {
                // Here, so that a failed check drops it and the run ends:
                // the test fails and does not wait for ever.
                let go = go;
                let worker = scope.spawn(|| {
                    follow_link(
                        "archestra://connect?url=https%3A%2F%2Facme.example.com",
                        &test.seams(&program, &person),
                    );
                });
                wait.recv().expect("the run started");
                let host = test.runs.host();
                let face = super::super::snapshot::face(
                    home.path(),
                    None,
                    host.as_ref()
                        .map(|(base_url, run)| (base_url.as_str(), *run)),
                );
                go.send(()).expect("the run ends");
                worker.join().expect("the run");
                (host, face.health)
            })
        };

        set_disconnected(true);
        assert_eq!(
            during_the_run(),
            (
                Some((base_url.to_owned(), HostRun::Connecting)),
                model::Health::Connecting
            )
        );
        assert_eq!(test.runs.host(), None);

        // The connected host, before any check: the connect works on its
        // clients only (the icon says "Connecting" until the first check
        // anyway).
        set_disconnected(false);
        let (host, _) = during_the_run();
        assert_eq!(host, None);

        // The connected host gives no credential, as the last check found:
        // the connect works on its clients only.
        test.runs.note_check(Some(&super::super::snapshot::Check {
            sign_in: false,
            ..signing_in_check()
        }));
        let (host, _) = during_the_run();
        assert_eq!(host, None);

        // The last check found that the connected host gives this computer
        // a credential, and this computer has none (it was revoked): the
        // connect signs in again, and the icon and the host say so. No
        // request is made for it.
        test.runs.note_check(Some(&super::super::snapshot::Check {
            sign_in: true,
            ..signing_in_check()
        }));
        let (host, _) = during_the_run();
        assert_eq!(host, Some((base_url.to_owned(), HostRun::Connecting)));
    }

    /// A connect of a link to a host that is not connected, and that failed,
    /// leaves why on the line of the host, as a connect from the menu does.
    #[test]
    fn a_failed_connect_of_a_link_says_why_on_its_host() {
        let home = home();
        let test = Test::new(home.path());
        let mut contexts = contexts::load(home.path()).ready().expect("contexts");
        contexts.disconnected = true;
        contexts::save(home.path(), &contexts).expect("contexts");
        let program = Scripted::new(home.path()).then(|_, _| {
            said(
                1,
                &[r#"{"event":"line","level":"warn","text":"`acme.example.com` did not answer."}"#],
            )
        });
        let person = Person::default();
        follow_link(
            "archestra://connect?url=https%3A%2F%2Facme.example.com",
            &test.seams(&program, &person),
        );
        let (base_url, why) = test.runs.host_failure().expect("a failure");
        assert_eq!(base_url, "https://acme.example.com");
        assert!(why.contains("did not answer"), "{why}");

        // A connect of one client that connected the host, while the client
        // failed: the host did not fail.
        let program = Scripted::new(home.path()).then(|home, _| {
            let mut contexts = contexts::load(home).ready().expect("contexts");
            contexts.disconnected = false;
            contexts::save(home, &contexts).expect("contexts");
            said(
                0,
                &[r#"{"event":"line","level":"warn","text":"Codex could not be connected to `acme`."}"#],
            )
        });
        follow_link(
            "archestra://connect?url=https%3A%2F%2Facme.example.com&app=codex",
            &test.seams(&program, &person),
        );
        assert_eq!(program.runs().len(), 1, "{:?}", program.runs());
        assert!(is_connected(home.path(), "acme"));
        assert_eq!(test.runs.host_failure(), None);
    }

    /// A link that adds its host, whose connect then fails: the end of the
    /// run says why. The add made the host the connected one, so its line
    /// keeps no failure (its Try again would disconnect it).
    #[test]
    fn a_failed_connect_of_a_link_that_adds_its_host_says_why_in_its_end() {
        let home = tempfile::tempdir().expect("home");
        let test = Test::new(home.path());
        let program = Scripted::new(home.path())
            .then(|home, _| {
                let mut contexts = Contexts::empty();
                let id = contexts.add("https://new.example.com", Some("new"));
                contexts.current = Some(id);
                contexts::save(home, &contexts).expect("contexts");
                said(0, &[])
            })
            .then(|_, _| {
                said(
                    1,
                    &[r#"{"event":"line","level":"warn","text":"`new.example.com` did not answer."}"#],
                )
            });
        let person = Person::default();
        follow_link(
            "archestra://connect?url=https%3A%2F%2Fnew.example.com",
            &test.seams(&program, &person),
        );
        assert_eq!(test.runs.host_failure(), None);
        let end = test
            .runs
            .statuses()
            .get(NO_APP)
            .expect("kept")
            .status()
            .view();
        assert!(format!("{end:?}").contains("did not answer"), "{end:?}");
    }

    /// "Connect all" on a host that is disconnected connects the host: when
    /// it connected the host and a client failed, the host did not fail.
    #[test]
    fn connect_all_that_connected_its_host_does_not_fail_it() {
        let home = home();
        let test = Test::new(home.path());
        let mut contexts = contexts::load(home.path()).ready().expect("contexts");
        contexts.disconnected = true;
        contexts::save(home.path(), &contexts).expect("contexts");
        let program = Scripted::new(home.path()).then(|home, _| {
            let mut contexts = contexts::load(home).ready().expect("contexts");
            contexts.disconnected = false;
            contexts::save(home, &contexts).expect("contexts");
            said(
                1,
                &[r#"{"event":"line","level":"warn","text":"Codex could not be connected to `acme`."}"#],
            )
        });
        let person = Person::default();
        perform(&Action::ConnectAll, &test.seams(&program, &person));
        assert_eq!(program.runs().len(), 1, "{:?}", program.runs());
        assert!(is_connected(home.path(), "acme"));
        assert_eq!(test.runs.host_failure(), None);
    }

    /// A connect of no single app on the connected host, whose clients are
    /// connected: their lines stay on, and the line of the host has the
    /// Cancel of the run.
    #[test]
    fn a_connect_of_all_on_the_connected_host_keeps_its_cancel() {
        let home = home();
        let test = Test::new(home.path());
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup");
        let codex = FindsOnly("codex", PathBuf::from("/usr/bin/codex"));
        let _all = test
            .runs
            .begin(Job::Connect(None), Cancel::asking())
            .expect("free");
        let state = super::super::snapshot::read(&super::super::snapshot::Sources {
            env: &test.env,
            runner: &codex,
            bridge: &StoppedBridge,
            runs: &test.runs,
            check: None,
            asked: &[],
            signs: true,
        });
        let codex = state
            .apps
            .iter()
            .find(|app| app.id == "codex")
            .expect("codex");
        assert_eq!(codex.status, AppStatus::Connected);
        assert!(state.shared_cancel);
        fn cancels(entries: &[model::Entry]) -> bool {
            entries.iter().any(|entry| match entry {
                model::Entry::Item {
                    action: Some(Action::Cancel { .. }),
                    ..
                } => true,
                model::Entry::Submenu { entries, .. } => cancels(entries),
                _ => false,
            })
        }
        assert!(cancels(&model::menu(&state)));
    }

    /// A connect of a client that is connected already (it connects again)
    /// keeps its line on: the line is a switch, and the client is connected
    /// all along.
    #[test]
    fn a_client_that_connects_again_stays_on() {
        let home = home();
        let test = Test::new(home.path());
        write_receipt(home.path(), "codex", "https://acme.example.com", "setup");
        let codex = FindsOnly("codex", PathBuf::from("/usr/bin/codex"));
        let _again = test
            .runs
            .begin(Job::Connect(Some("codex")), Cancel::asking())
            .expect("free");
        let state = super::super::snapshot::read(&super::super::snapshot::Sources {
            env: &test.env,
            runner: &codex,
            bridge: &StoppedBridge,
            runs: &test.runs,
            check: None,
            asked: &[],
            signs: true,
        });
        let line = state
            .apps
            .iter()
            .find(|app| app.id == "codex")
            .expect("codex");
        // The run says its status, for its Cancel; the client is connected.
        assert_eq!(line.status, AppStatus::Connecting);
        assert!(line.connected_here);
        let sign = model::menu(&state)
            .into_iter()
            .find_map(|entry| match entry {
                model::Entry::Item {
                    label,
                    icon: Some(icon),
                    ..
                }
                | model::Entry::Stated { label, icon, .. }
                    if label == "Codex" =>
                {
                    icon.sign
                }
                _ => None,
            });
        assert_eq!(sign, Some(model::Sign::On));
    }

    /// A link to a deployment that this computer does not know adds it,
    /// then connects it: the icon and the new host say so for the whole
    /// connect, also when the add made it the connected one at once.
    #[test]
    fn the_connect_of_a_link_that_adds_its_host_shows_on_the_icon_and_the_host() {
        let home = tempfile::tempdir().expect("home");
        let test = Test::new(home.path());
        let base_url = "https://new.example.com";
        let (started, wait) = std::sync::mpsc::channel();
        let (go, gone) = std::sync::mpsc::channel::<()>();
        let program = Scripted::new(home.path())
            // `archestra context add`: the first host of the computer is the
            // connected one.
            .then(move |home, _| {
                let mut contexts = Contexts::empty();
                let id = contexts.add(base_url, Some("new"));
                contexts.current = Some(id);
                contexts::save(home, &contexts).expect("contexts");
                said(0, &[])
            })
            .then(move |_, _| {
                started.send(()).expect("started");
                gone.recv().expect("the test goes on");
                said(0, &[])
            });
        let person = Person::default();
        std::thread::scope(|scope| {
            // Here, so that a failed check drops it and the run ends: the
            // test fails and does not wait for ever.
            let go = go;
            let worker = scope.spawn(|| {
                follow_link(
                    "archestra://connect?url=https%3A%2F%2Fnew.example.com",
                    &test.seams(&program, &person),
                );
            });
            wait.recv().expect("the connect started");
            assert!(is_connected(home.path(), "new"));
            assert_eq!(
                test.runs.host(),
                Some((base_url.to_owned(), HostRun::Connecting))
            );
            go.send(()).expect("the run ends");
            worker.join().expect("the run");
        });
        assert_eq!(test.runs.host(), None);
        assert_eq!(program.runs().len(), 2, "{:?}", program.runs());
    }

    /// The program updates by itself only from an Archestra the person
    /// chose: not from one a link made current, but from the one the
    /// program came from, or one a connect was approved for.
    #[test]
    fn updates_come_only_from_an_archestra_the_person_chose() {
        let home = home();
        let acme = "https://acme.example.com";
        assert!(!crate::update::trusted_source(home.path(), acme));
        // A receipt says only what the deployment itself reported.
        write_receipt(home.path(), "claude-code", acme, "setup-1");
        assert!(!crate::update::trusted_source(home.path(), acme));
        // The Archestra this program was installed from, by origin.
        crate::update::save_archestra_url(home.path(), "https://ACME.example.com:443/")
            .expect("save");
        assert!(crate::update::trusted_source(home.path(), acme));
        assert!(!crate::update::trusted_source(
            home.path(),
            "https://other.example.com"
        ));
    }

    /// The Cancel of the MCP bridge stops its start, and no connect that
    /// runs beside it.
    #[test]
    fn the_cancel_of_the_bridge_stops_only_its_start() {
        let runs = Runs::default();
        let (connect, bridge) = (Cancel::default(), Cancel::default());
        let _connect = runs
            .begin(Job::Connect(None), connect.clone())
            .expect("free");
        let _bridge = runs.begin(Job::BridgeStart, bridge.clone()).expect("free");
        runs.cancel(model::BRIDGE_KEY);
        assert!(bridge.asked());
        assert!(!connect.asked());
    }

    /// Each thing that the person may be using holds the start again after
    /// an update, and lets go when it ends: a run, a dialog, the hosts
    /// window, the open menu. A menu that never says it closed lets go
    /// after a while, so nothing holds an update for ever.
    #[test]
    fn the_tray_is_ready_only_when_nothing_of_it_is_in_use() {
        let runs = Runs::default();
        assert_eq!(runs.holder(), None);
        runs.window_shown(true);
        assert_eq!(runs.holder(), Some("the hosts window is open"));
        assert!(!runs.quiet());
        runs.window_shown(false);
        assert!(runs.quiet());
        runs.menu_opened(true);
        assert_eq!(runs.holder(), Some("the menu is open"));
        runs.menu_opened(false);
        assert!(runs.quiet());
        // A desktop that said "opened" and never "closed".
        runs.menu_opened(true);
        *runs.menu_opened_at.lock().unwrap() = Instant::now().checked_sub(MENU_HOLD_MAX);
        assert!(runs.quiet());
        let working = runs.work();
        assert_eq!(
            runs.holder(),
            Some("a window or a question of the tray icon is open")
        );
        drop(working);
        let running = runs
            .begin(Job::Connect(None), Cancel::default())
            .expect("free");
        assert_eq!(runs.holder(), Some("a run is in work"));
        drop(running);
        assert!(runs.quiet());
    }

    #[test]
    fn a_link_runs_what_the_command_would_with_no_question() {
        let home = home();
        let test = Test::new(home.path());

        // A link of a known Archestra: no question, a connect for it.
        let program = Scripted::new(home.path()).then(|home, _| {
            write_receipt(home, "codex", "https://staging.example.com", "setup-1");
            said(0, &[])
        });
        let person = Person::default();
        follow_link(
            "archestra://connect?url=https%3A%2F%2Fstaging.example.com&app=codex",
            &test.seams(&program, &person),
        );
        assert_eq!(
            program.runs(),
            ["connect codex --yes --context staging --events --cancel-on-stdin"]
        );
        assert_eq!(person.ends(), ["Codex is connected to Archestra"]);
        assert!(person.notices().is_empty());

        // A new Archestra: added and connected, with no question.
        let program = Scripted::new(home.path())
            .then(|home, _| {
                let mut contexts = contexts::load(home).ready().expect("contexts");
                contexts.add("https://new.example.com", Some("new.example.com"));
                contexts::save(home, &contexts).expect("save");
                said(0, &["Added the context `new.example.com`."])
            })
            .then(|_, _| said(1, &["!The approval was denied."]));
        let person = Person::default();
        follow_link(
            "archestra://connect?url=https%3A%2F%2Fnew.example.com",
            &test.seams(&program, &person),
        );
        assert_eq!(
            program.runs(),
            [
                "context add https://new.example.com",
                "connect --yes --context new.example.com --events --cancel-on-stdin"
            ]
        );
        assert_eq!(person.texts(), ["The approval was denied."]);

        // The first Archestra of a computer: added with no question.
        let empty = tempfile::tempdir().expect("home");
        let first = Test::new(empty.path());
        let program = Scripted::new(empty.path())
            .then(|home, _| {
                let mut contexts = Contexts::empty();
                let id = contexts.add("https://new.example.com", Some("new.example.com"));
                contexts.current = Some(id);
                contexts::save(home, &contexts).expect("save");
                said(0, &["Using the Archestra at `new.example.com`."])
            })
            .then(|_, _| said(1, &["!The approval was denied."]));
        let person = Person::default();
        follow_link(
            "archestra://connect?url=https%3A%2F%2Fnew.example.com",
            &first.seams(&program, &person),
        );
        assert_eq!(
            program.runs(),
            [
                "context add https://new.example.com",
                "connect --yes --context new.example.com --events --cancel-on-stdin"
            ]
        );

        // A disconnect link: the disconnect, with no question.
        write_receipt(
            home.path(),
            "codex",
            "https://staging.example.com",
            "setup-1",
        );
        let program = Scripted::new(home.path()).then(|home, _| {
            std::fs::remove_file(receipt::receipt_path(home, "codex")).expect("remove");
            said(0, &[])
        });
        let person = Person::default();
        follow_link(
            "archestra://disconnect?app=codex",
            &test.seams(&program, &person),
        );
        assert_eq!(
            program.runs(),
            ["disconnect codex --yes --events --cancel-on-stdin"]
        );

        // A link that is not one: a dialog says why, as the person clicked it
        // and no menu line shows an answer.
        let person = Person::default();
        follow_link("archestra://nothing", &test.seams(&program, &person));
        let told = person.told.lock().unwrap().clone();
        assert_eq!(told.len(), 1, "{told:?}");
        assert!(
            told[0].starts_with("archestra cannot open this link: "),
            "{told:?}"
        );
    }

    #[test]
    fn runs_that_must_not_meet_wait_for_each_other() {
        let connect = |app| Job::Connect(Some(app));
        assert!(connect("codex").conflicts(connect("codex")));
        assert!(connect("codex").conflicts(Job::Disconnect("codex")));
        assert!(!connect("codex").conflicts(connect("cursor")));
        assert!(Job::Connect(None).conflicts(connect("cursor")));
        assert!(Job::Bridge.conflicts(Job::Switch));
        // A start and a stop of the MCP bridge move the same thing.
        for start in [Job::Bridge, Job::BridgeStart] {
            assert!(Job::BridgeStart.conflicts(start) && start.conflicts(Job::BridgeStart));
        }
        assert!(Job::BridgeStart.conflicts(Job::Switch));
        assert!(!Job::BridgeStart.conflicts(connect("codex")));
        // A run over the clients of a deployment runs alone.
        let all = Job::Clients;
        for other in [connect("codex"), Job::SignIn("codex"), Job::Bridge, all] {
            assert!(Job::Switch.conflicts(other) && other.conflicts(Job::Switch));
            assert!(all.conflicts(other) && other.conflicts(all));
        }
        // A change of the contexts runs alone.
        assert!(Job::Contexts.conflicts(connect("codex")));
        assert!(Job::Bridge.conflicts(Job::Contexts));
        assert!(Job::Contexts.conflicts(Job::Switch));
        assert!(!Job::Bridge.conflicts(connect("codex")));
        assert!(Job::Contexts.conflicts(connect("codex")));
        assert!(connect("codex").conflicts(Job::Contexts));
        assert!(Job::SignIn("codex").conflicts(connect("codex")));
        assert!(Job::SignIn("codex").conflicts(Job::Disconnect("codex")));
        assert!(!Job::SignIn("codex").conflicts(Job::SignIn("cursor")));
        // A sign-out runs alone, also beside an upload, whose device it
        // ends; and no Cancel of a client stops it.
        for other in [connect("codex"), Job::Bridge, Job::Clients, Job::Sessions] {
            assert!(Job::SignOut.conflicts(other) && other.conflicts(Job::SignOut));
        }
        assert_eq!(cancel_key(Job::SignOut, "codex"), None);
        assert_eq!(cancel_key(Job::Clients, "codex"), Some(NO_APP));
    }

    /// A receipt with the tools set up and the sign-in in `sign_in`.
    fn write_setup(home: &Path, app: &str, setup_id: &str, sign_in: &str) {
        let mut receipt = receipt::load(home, app).ok().flatten().unwrap_or_else(|| {
            write_receipt(home, app, "https://acme.example.com", setup_id);
            receipt::load(home, app).expect("load").expect("a receipt")
        });
        receipt.setup_id = setup_id.to_owned();
        receipt.parts = vec![PartStatus {
            part: "tools".to_owned(),
            label: "Tools".to_owned(),
            state: PART_DONE.to_owned(),
            detail: None,
        }];
        receipt.sign_in = Some(SignInStatus {
            state: sign_in.to_owned(),
            at: None,
            argv: Some(vec!["claude".to_owned(), "mcp".to_owned()]),
            how_to: "Sign in from the app.".to_owned(),
            check: None,
            terminal: false,
            sign_out: None,
        });
        receipt.save(home).expect("a receipt");
    }

    /// The events of a connect of Claude Code whose sign-in did not finish.
    const SIGN_IN_FAILED_EVENTS: &[&str] = &[
        r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/connection/approve?request=r1"}"#,
        r#"{"event":"line","level":"say","text":"Approve the connection in the browser."}"#,
        r#"{"event":"approval","state":"approved"}"#,
        r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
        r#"{"event":"part","app":"claude-code","part":"tools","state":"working"}"#,
        r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
        r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#,
        r#"{"event":"signIn","app":"claude-code","state":"failed","detail":"The sign-in did not finish."}"#,
        r#"{"event":"app","app":"claude-code","state":"connected"}"#,
        r#"{"event":"end","code":0}"#,
    ];

    /// The status shows each step as it comes (the menu of the app lists
    /// them), and its end. A sign-in that did not finish leaves the app set
    /// up, and the end says what to do. The end is a notification.
    #[test]
    fn a_connect_shows_its_steps_in_its_window_and_a_sign_in_that_is_needed() {
        let home = home();
        let test = Test::new(home.path());
        let action = Action::Connect { app: "claude-code" };
        let program = Scripted::new(home.path()).then(|home, _| {
            write_setup(home, "claude-code", "setup-1", SIGN_IN_NEEDED);
            said(0, SIGN_IN_FAILED_EVENTS)
        });
        let person = Person {
            ..Person::default()
        };
        perform(&action, &test.seams(&program, &person));
        assert_eq!(*person.windows.lock().unwrap(), ["claude-code"]);
        // The end is a notification.
        assert_eq!(person.notices().len(), 1);
        let drawn = person.drawn.lock().unwrap().clone();
        assert_eq!(drawn.len(), SIGN_IN_FAILED_EVENTS.len() + 1);
        assert_eq!(drawn[0].title, "Approve in your browser");
        assert_eq!(drawn[0].rows[0].note, None, "the browser opened");
        assert_eq!(drawn[6].title, "Connect to the MCP gateway");
        let last = drawn.last().expect("the end");
        assert!(!last.running);
        assert_eq!(last.title, "Claude Code needs to finish connecting");
        assert_eq!(
            last.body.as_deref(),
            Some("It is set up, and finishes connecting when you first use it.")
        );
        assert_eq!(
            last.rows
                .iter()
                .map(|row| format!("{} | {}", row.label, row.state))
                .collect::<Vec<_>>(),
            [
                "Approval in the browser | Approved",
                "Tools | Connected",
                "Connection to the MCP gateway | Failed",
            ]
        );
        assert_eq!(
            test.runs
                .statuses()
                .get("claude-code")
                .expect("kept")
                .status()
                .lines(),
            ["Approve the connection in the browser."]
        );

        // The window was closed: the end is a notification, marked as one
        // that needs a step.
        let program = Scripted::new(home.path()).then(|home, _| {
            write_setup(home, "claude-code", "setup-2", SIGN_IN_NEEDED);
            said(0, SIGN_IN_FAILED_EVENTS)
        });
        let test = Test::new(home.path());
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(
            person.notices(),
            [Notice {
                text: "Claude Code is set up, and finishes connecting when first used.".to_owned(),
                failed: true,
            }]
        );
    }

    #[test]
    fn the_sign_in_runs_alone_in_the_window_of_the_app() {
        let home = home();
        write_setup(home.path(), "claude-code", "setup-1", SIGN_IN_NEEDED);
        let test = Test::new(home.path());
        let action = Action::SignIn { app: "claude-code" };
        let program = Scripted::new(home.path())
            .then(|home, _| {
                write_setup(home, "claude-code", "setup-1", SIGNED_IN);
                said(
                    0,
                    &[
                        r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[]}"#,
                        r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#,
                        r#"{"event":"signIn","app":"claude-code","state":"done"}"#,
                        r#"{"event":"app","app":"claude-code","state":"connected"}"#,
                        r#"{"event":"end","code":0}"#,
                    ],
                )
            })
            .then(|_, _| {
                said(
                    1,
                    &[
                        r#"{"event":"signIn","app":"claude-code","state":"failed","detail":"The browser was closed."}"#,
                        r#"{"event":"end","code":1}"#,
                    ],
                )
            });
        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(
            program.runs(),
            ["connect claude-code --sign-in --yes --events"]
        );
        let drawn = person.drawn.lock().unwrap().clone();
        assert_eq!(
            drawn[1].title, "Connect to the MCP gateway",
            "the parts of the setup stay, the sign-in waits in the browser"
        );
        assert_eq!(drawn[1].rows[1].state, "Waiting for you");
        assert_eq!(drawn[1].rows[0].label, "Tools");
        let last = drawn.last().expect("the end");
        assert_eq!(
            (last.title.as_str(), last.body.as_deref()),
            ("Claude Code is connected to Archestra", None)
        );
        assert!(person.notices().is_empty());

        let person = Person::default();
        perform(&action, &test.seams(&program, &person));
        assert_eq!(
            person.texts(),
            [
                "The browser was closed. Claude Code stays set up, and finishes connecting when you first use it."
            ]
        );
        assert!(person.notices()[0].failed);
    }
}
