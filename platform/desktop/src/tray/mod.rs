//! The tray icon: `archestra tray`, a process of the same program that
//! shows an icon in the notification area (the system tray on Linux) and a
//! menu that connects the apps, switches the context, and starts and stops
//! the MCP bridge. It holds no tunnel: the MCP bridge stays its own process
//! in the background, and quitting the tray icon leaves it and every app as
//! they are. It does not update the program either: `archestra` in the
//! background does ([`crate::background`]), and the tray icon keeps it
//! running and starts again from each program it installs
//! ([`follow_updates`]).
//!
//! - [`model`]: what the menu shows, built from plain data.
//! - [`snapshot`]: that data, read from this computer.
//! - [`actions`]: what a click does: a run of the program as a child
//!   ([`child`]).
//! - [`instance`]: one tray icon for each user.
//! - [`handover`]: how `archestra link`, a setup and `archestra uninstall`
//!   reach the tray icon that runs.
//! - [`status`]: the window of a run: its steps, from the events of the run.
//! - [`login`]: takes it out of the start at login of older programs.
//! - [`look`]: light, dark or high contrast, and the sizes at a scale.
//! - `app_icons`: the logos of the apps, for their lines of the menu.
//! - `windows`: the drawing on Windows.
//! - `linux`: the drawing on Linux: a StatusNotifierItem on the session bus,
//!   where the desktop has a tray; the parts of it that need no bus are in
//!   [`freedesktop`].
//! - `macos`: the drawing on macOS: an item in the menu bar of an app with
//!   no Dock icon, which is also the app that macOS gives the
//!   `archestra://` links to ([`launcher`]); its picture is in
//!   [`menu_bar`].

pub mod actions;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
mod app_icons;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
mod badge;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
mod child;
#[cfg(any(target_os = "linux", test))]
mod freedesktop;
mod handover;
mod instance;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
pub(crate) mod launcher;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
pub(crate) mod login;
#[cfg(any(windows, test))]
mod look;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(any(target_os = "macos", test))]
mod menu_bar;
pub mod model;
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
mod nocturne_watch;
pub(crate) mod pulse;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
mod sessions_watch;
pub mod snapshot;
pub mod status;
mod terminal;
// The record of the menu is taken on macOS, where the tests against an
// Archestra that runs drive the tray icon.
#[cfg(feature = "dev-commands")]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod trace;
#[cfg(windows)]
mod windows;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use self::handover::Message;
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
use self::instance::TrayLock;
use crate::layout;

/// What `archestra tray` says on a Linux desktop with no tray: no
/// StatusNotifierWatcher answers on the session bus (plain GNOME), or there
/// is no desktop session.
pub const NO_TRAY: &str = "This desktop has no tray. Use the commands: `archestra --help`.";

/// Where the tray icon is, in the words of this system.
pub const PLACE: &str = if cfg!(windows) {
    "the notification area"
} else if cfg!(target_os = "macos") {
    "the menu bar"
} else {
    "the system tray"
};

/// Where the system lists its apps, in the words of this system: the place
/// of the entry that starts the tray icon again after Quit.
pub const APPS_PLACE: &str = if cfg!(windows) {
    "the Start menu"
} else if cfg!(target_os = "macos") {
    "the Applications folder"
} else {
    "the apps of the desktop"
};

/// How long the tray icon that runs gets to end, for `archestra uninstall`.
const STOP_WAIT: Duration = Duration::from_secs(10);
/// How long a tray icon that an update started waits for the one before it
/// to end, and how long a start waits for the new tray icon.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
const START_WAIT: Duration = Duration::from_secs(10);

/// The options of `archestra tray`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TrayArgs {
    /// Keep the tray icon in this process, instead of starting it in the
    /// background.
    pub foreground: bool,
    /// A double-click set the computer up: the tray icon says so.
    pub after_setup: bool,
    /// An update started the tray icon again from the new program.
    pub after_update: bool,
    /// The person started it from the apps of the system (the Start menu,
    /// the app menu of the desktop): a tray icon that runs already says
    /// where it is.
    pub from_menu: bool,
}

/// Runs `archestra tray`.
pub fn run(args: TrayArgs) -> ExitCode {
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        let Some(home) = std::env::home_dir() else {
            eprintln!("archestra: cannot find the home folder");
            return ExitCode::FAILURE;
        };
        if args.foreground {
            #[cfg(windows)]
            return windows::run(&home, args);
            #[cfg(target_os = "linux")]
            return linux::run(&home, args);
            #[cfg(target_os = "macos")]
            return macos::run(&home, args);
        }
        #[cfg(target_os = "linux")]
        if !linux::has_tray() {
            println!("{NO_TRAY}");
            return ExitCode::SUCCESS;
        }
        match start(&home, args.after_setup) {
            Ok(()) => {
                println!("{} is in {PLACE}.", model::PRODUCT);
                ExitCode::SUCCESS
            }
            Err(error) => {
                eprintln!("archestra: the tray icon did not start: {error}");
                ExitCode::FAILURE
            }
        }
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = args;
        println!("{NO_TRAY}");
        ExitCode::SUCCESS
    }
}

/// This computer shows a tray icon: on Windows and macOS always, on Linux
/// where the desktop has a tray. The help and the end of a connect offer
/// it only then.
pub fn offered() -> bool {
    #[cfg(any(windows, target_os = "macos"))]
    {
        true
    }
    #[cfg(target_os = "linux")]
    {
        linux::has_tray()
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

/// Starts the tray icon in the background, from the program in
/// `~/.archestra/bin` when it is there, and waits until it runs. A tray icon
/// that runs already is left as it is; `after_setup` tells it of the
/// setup ([`handover::Message::SetUp`]). One of a program that a setup replaced since
/// it started ends, and the new one starts in its place. On macOS it starts
/// as the app in `~/Applications`, through `open`, so that it is the app
/// that macOS gives the links to.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub fn start(home: &Path, after_setup: bool) -> io::Result<()> {
    use crate::bridge::wait::wait_until;

    #[cfg(target_os = "linux")]
    if !linux::has_tray() {
        return Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "this desktop has no tray",
        ));
    }
    if instance::is_running(home)? {
        if !instance::is_outdated(home, &program_to_start(home)) {
            if after_setup && let Err(error) = handover::send(home, &Message::SetUp) {
                tracing::debug!(%error, "the tray icon that runs did not take the setup");
            }
            return Ok(());
        }
        tracing::info!("the tray icon that runs is of the program before: it starts again");
        instance::stop(home, STOP_WAIT)?;
    }
    let mut arguments: Vec<std::ffi::OsString> = vec!["tray".into(), "--foreground".into()];
    if after_setup {
        arguments.push("--after-setup".into());
    }
    let (mut child, through_open) = spawn_tray(home, &arguments)?;
    let started = wait_until(START_WAIT, Duration::from_millis(100), || {
        if instance::is_running(home)? {
            return Ok(Some(()));
        }
        match child.try_wait()? {
            // `open` ends when the app runs: the tray icon takes its lock
            // a moment later.
            Some(status) if through_open && status.success() => Ok(None),
            Some(status) => Err(io::Error::other(format!(
                "it ended at once ({status}); its log file is {}",
                layout::tray_log_path(home).display()
            ))),
            None => Ok(None),
        }
    })?;
    started.ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "it did not start in time"))
}

/// Starts `archestra tray --foreground` with `arguments` as a process of
/// its own. On macOS the app of `~/Applications` brought up to date with
/// the program and started with `open`, where there is one. `true`: through
/// `open`, which ends when the app runs.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn spawn_tray(
    home: &Path,
    arguments: &[std::ffi::OsString],
) -> io::Result<(std::process::Child, bool)> {
    #[cfg(target_os = "macos")]
    {
        launcher::ensure(home);
        let app = launcher::app_path(home);
        // Only an app that runs the installed program: one that an older
        // program left with another stays closed.
        if launcher::app_runs_the_installed(home) {
            // A new instance (`-n`) in the background (`-g`): the app that
            // asks is the downloaded one, which has the same identifier.
            let child = std::process::Command::new("/usr/bin/open")
                .arg("-n")
                .arg("-g")
                .arg(&app)
                .arg("--args")
                .args(arguments)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .spawn()?;
            return Ok((child, true));
        }
    }
    let child = crate::agent::autostart::spawn_detached(&program_to_start(home), arguments)?;
    Ok((child, false))
}

/// What the setup by a double-click and a link from the OS ask: the tray
/// icon, started. `false`: it did not start, or this system (or desktop)
/// has none.
pub fn start_in_background(home: &Path, after_setup: bool) -> bool {
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        start(home, after_setup)
            .inspect_err(|error| match error.kind() {
                // A desktop with no tray: no fault, the caller goes on
                // without it.
                io::ErrorKind::Unsupported => tracing::info!(%error, "no tray icon"),
                _ => tracing::warn!(%error, "the tray icon did not start"),
            })
            .is_ok()
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = (home, after_setup);
        false
    }
}

/// The end of a run that has no terminal and no tray icon, in a dialog
/// with OK. On Linux a dialog of the desktop's helper, else a line in the
/// log. On macOS an alert.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub fn tell(home: &Path, text: &str) {
    #[cfg(windows)]
    {
        let _ = home;
        windows::tell(text);
    }
    #[cfg(target_os = "linux")]
    linux::tell(home, text);
    #[cfg(target_os = "macos")]
    {
        let _ = home;
        macos::tell(text);
    }
}

/// A link that the OS gave a run with no terminal, where no tray icon took
/// it (a desktop with no tray, such as plain GNOME). On Linux the run
/// follows it here, with the checklist of apps in a dialog of the desktop,
/// and shows its steps and its end in notifications. Where nothing can show
/// the run, a terminal window
/// opens with the run, except for a link that changes the deployment.
/// `false`: neither could be done; the caller follows the link with no
/// window.
pub fn follow_without_terminal(home: &Path, link: &str) -> bool {
    #[cfg(target_os = "linux")]
    {
        // A link that only changes the deployment never opens a terminal
        // window: with nothing to ask in, the run goes on with no window,
        // switches to a deployment that this computer knows, and adds none.
        let switches = matches!(
            crate::links::parse(link),
            Ok(crate::links::Link::Context { .. })
        );
        linux::follow_here(home, link) || (!switches && linux::open_terminal(link))
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (home, link);
        false
    }
}

/// A tray icon runs that waits for the Nocturne proposals with a watch of
/// its own next to any agent ([`instance::watches_nocturne_itself`]): one
/// of a program from before the local API of the agent.
pub(crate) fn watches_nocturne_itself(home: &Path) -> bool {
    instance::watches_nocturne_itself(home)
}

/// Hands a link to the tray icon that runs. `false`: none runs, or it did
/// not take the link.
pub fn hand_link(home: &Path, link: &str) -> bool {
    instance::is_running(home).unwrap_or(false)
        && handover::send(home, &Message::Link(link.to_owned()))
            .inspect_err(|error| tracing::debug!(%error, "the tray icon did not take the link"))
            .is_ok()
}

/// How the app was opened on macOS, with no command line: by the Finder,
/// or by LaunchServices for a link.
#[cfg(target_os = "macos")]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Launched {
    /// For an `archestra://` link.
    Link(String),
    /// The app of this user in `~/Applications`, with no link: the tray
    /// icon.
    Installed,
    /// Another app, with no link: the download, which sets the computer
    /// up.
    Downloaded,
}

/// The program that runs is the program of an app (`Archestra.app`).
#[cfg(target_os = "macos")]
pub fn opened_as_app() -> bool {
    std::env::current_exe()
        .ok()
        .is_some_and(|program| launcher::app_of_program(&program).is_some())
}

/// How the app that runs was opened: it waits a moment for the link that
/// LaunchServices sends with the start.
#[cfg(target_os = "macos")]
pub fn launched() -> Launched {
    macos::launched()
}

/// What [`remove`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrayRemoval {
    /// A tray icon ran and ended.
    pub stopped: bool,
    /// The start at login of an older program was there and is gone.
    pub login_removed: bool,
}

/// For `archestra uninstall`: ends the tray icon and removes its folder,
/// and the start at login of an older program.
pub fn remove(home: &Path) -> io::Result<TrayRemoval> {
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        remove_with(home, || login::remove(home))
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        remove_with(home, || Ok(false))
    }
}

fn remove_with(
    home: &Path,
    remove_login: impl FnOnce() -> io::Result<bool>,
) -> io::Result<TrayRemoval> {
    let stopped = instance::stop(home, STOP_WAIT)?;
    let login_removed = remove_login()?;
    match fs::remove_dir_all(layout::tray_dir(home)) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
        _ => {}
    }
    Ok(TrayRemoval {
        stopped,
        login_removed,
    })
}

/// For `archestra uninstall`: removes the entry of Archestra among the apps
/// of the system. `false`: there was none.
pub fn remove_launcher(home: &Path) -> io::Result<bool> {
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    {
        launcher::remove(home)
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        let _ = home;
        Ok(false)
    }
}

/// What a start of `archestra tray --foreground` does when a tray icon runs
/// already: that one shows the notification of a setup, or says where it
/// is to a person who started it from the apps of the system.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn tell_the_one_that_runs(home: &Path, args: TrayArgs) {
    let message = if args.after_setup {
        Message::SetUp
    } else if args.from_menu {
        Message::Show
    } else {
        return;
    };
    if let Err(error) = handover::send(home, &message) {
        tracing::warn!(%error, "the tray icon that runs did not answer");
    }
}

/// After the tray icon has its lock: the MCP bridge of the connected
/// deployment runs while the tray icon does, also when `archestra bridge
/// stop` turned it off. In a thread of its own: the start may copy the
/// program and ask the OS. A computer that is not linked, or a deployment
/// that is disconnected, has no MCP bridge to start.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn start_the_bridge(home: &Path) {
    use crate::contexts::{BridgeControl, OsBridge};

    let home = home.to_owned();
    std::thread::spawn(move || {
        let Some(config) =
            crate::contexts::bridge_config_to_run(&home).filter(|config| config.is_file())
        else {
            // No MCP bridge to run: the agent still updates the program. One
            // that an older program ran may have been retired at this start.
            match crate::agent::autostart::agent_runs_at(&home) {
                Ok(false) if crate::layout::program_path(&home).is_file() => {
                    if let Err(error) = crate::agent::autostart::start_at(&home, None) {
                        tracing::warn!(%error, "the agent did not start with the tray icon");
                    }
                }
                Ok(_) => {}
                // Not known: an agent that runs is not stopped for a start.
                Err(error) => tracing::warn!(%error, "whether the agent runs is not known"),
            }
            return;
        };
        if let Err(error) = OsBridge.start(&home, &config) {
            tracing::warn!(%error, "the MCP bridge did not start with the tray icon");
        }
    });
}

/// Takes the tray icon and `archestra` in the background out of the start
/// at login where an older program put them: nothing starts at login.
/// `true`: one of them was there.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn leave_the_start_at_login(home: &Path) -> io::Result<bool> {
    let tray = login::remove(home);
    let bridge = crate::agent::autostart::remove_login(home).map_err(io::Error::other);
    Ok(tray? | bridge?)
}

/// After the tray icon has its lock: the entry among the apps of the
/// system, in a thread of its own, so that the icon does not wait for it.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn list_among_the_apps(home: &Path) {
    let home = home.to_owned();
    std::thread::spawn(move || write_the_entries(&home));
}

/// How often the tray icon reads what the agent found, between two checks:
/// the agent answers from memory, and asks Archestra itself once a minute.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
const AGENT_LOOK_EVERY: std::time::Duration = std::time::Duration::from_secs(5);

/// What the agent found at an Archestra, as a check.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct Found {
    check: snapshot::Check,
    /// The regular answer ([`crate::agent::watch::Observation::is_whole`]):
    /// the menu takes the check as it is. For any other one (no answer, no
    /// manifest, no answer to the ask for the proposals) the tray icon
    /// asks Archestra itself: it may reach what the agent does not, and
    /// its own check knows what to make of an answer with no manifest.
    whole: bool,
}

/// What the agent found at the Archestra at `base_url`. `None`: no agent
/// answers the local API, or its watch does not turn (what it found is
/// old). `Some(None)`: one answers, and found nothing there yet (it
/// starts, or the context changed just now).
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn from_agent(home: &Path, base_url: &str) -> Option<Option<Found>> {
    let state = crate::agent::api::state(home).filter(|state| !state.is_stale())?;
    let origin = crate::connect::remote::origin_of(base_url);
    Some(
        state
            .observation
            .filter(|observation| {
                crate::connect::remote::origin_of(&observation.base_url) == origin
            })
            .map(|observation| Found {
                check: snapshot::check_of(home, &observation),
                whole: observation.is_whole(),
            }),
    )
}

/// How long the tray icon waits for an agent that answers to find the
/// current Archestra at the start of the tray icon, before it asks
/// Archestra itself, and how often it looks meanwhile.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
const AGENT_FIRST_LOOK: std::time::Duration = std::time::Duration::from_secs(3);
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
const AGENT_FIRST_LOOK_EVERY: std::time::Duration = std::time::Duration::from_millis(200);

/// What one look of the tray icon gave ([`look`]).
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
struct Looked {
    /// The check for the menu. `None`: there is no current context.
    check: Option<snapshot::Check>,
    /// What the agent had found then ([`from_agent`]). The wait for the
    /// next check ends when the agent found something else.
    agent: Option<Option<Found>>,
    /// The wait until the next check ([`snapshot::check_wait`]).
    wait: std::time::Duration,
}

/// What the tray icon knows of the Archestra at `base_url`. The agent asks
/// Archestra ([`crate::agent::watch`]), and the tray icon reads what it
/// found from the local API. It takes the regular answer as it is
/// ([`Found::whole`]), and keeps what the Archestra offers in its context,
/// as its own check does. The tray icon asks Archestra itself:
///
/// - where no agent answers (none runs yet, or one of an older program),
///   or what it found is old;
/// - when the agent found anything else than the regular answer: the agent
///   may not reach Archestra, or not have the device key, where this
///   session does (a proxy or a credential store that only the session
///   has);
/// - after it was `woken` (a run ended, a sign-in, a switch of the
///   context): what the agent found is from before that. The agent was
///   asked to ask again too ([`wait_for_the_next_check`]);
/// - at its start, when the agent found nothing yet and does not in the
///   moment that the tray icon waits for it.
///
/// So the menu is never without a check for long.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn look(home: &Path, base_url: Option<&str>, woken: bool) -> Looked {
    if woken {
        snapshot::ask_for_setups_again();
    }
    look_with(home, base_url, woken, AGENT_FIRST_LOOK, snapshot::check)
}

/// [`look`], with the wait for the agent and the ask of the tray icon
/// itself.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn look_with(
    home: &Path,
    base_url: Option<&str>,
    woken: bool,
    first_look: std::time::Duration,
    own_check: impl Fn(&Path, &str) -> snapshot::Check,
) -> Looked {
    let Some(base_url) = base_url else {
        return Looked {
            check: None,
            agent: None,
            wait: snapshot::check_wait(None, fastrand::f64()),
        };
    };
    let mut agent = from_agent(home, base_url);
    if !woken && agent == Some(None) {
        // The agent found nothing there yet: it asks now, and the tray
        // icon waits a moment for it.
        crate::agent::api::ask_again(home);
        let found = crate::bridge::wait::wait_until(first_look, AGENT_FIRST_LOOK_EVERY, || {
            Ok::<_, std::convert::Infallible>(from_agent(home, base_url).flatten())
        })
        .ok()
        .flatten();
        if found.is_some() {
            agent = Some(found);
        }
    }
    let check = match agent.as_ref().and_then(Option::as_ref) {
        Some(found) if !woken && found.whole => {
            snapshot::keep_offer(home, &found.check);
            found.check.clone()
        }
        _ => own_check(home, base_url),
    };
    Looked {
        wait: snapshot::check_wait(Some(&check), fastrand::f64()),
        check: Some(check),
        agent,
    }
}

/// How a wait for the next check ended.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Waited {
    /// The next check is due.
    Due,
    /// The tray icon was woken, as after a switch of the context or a run
    /// that ended: the agent was asked to ask Archestra again, and the next
    /// check asks Archestra and the apps itself.
    Woken,
    /// An app was installed or removed, or one that connects once it is
    /// closed was closed: the check comes now, so that the app connects in
    /// seconds rather than at the next check.
    AppsChanged,
    /// The tray icon ends.
    Ended,
}

/// How often the tray icon looks for an app that came or went while it
/// waits for its next check: a few file checks each time.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
const APPS_WATCH: Duration = Duration::from_secs(3);

/// Waits for the next check after `looked`: for its wait, or less. The
/// wait ends when the tray icon is woken, when the agent found something
/// else at the Archestra at `base_url` than it had then, or when an app
/// came or went on this computer ([`found_apps`]), or one that connects once
/// it is closed was closed ([`open_before_its_setup`]). So the menu follows the
/// agent in seconds, a new app connects in seconds, and what comes after a
/// check (the connect of an app that waits, the sweep, the start from an
/// updated program) runs about once a minute as before, and when something
/// changed.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn wait_for_the_next_check(
    home: &Path,
    woken: &std::sync::mpsc::Receiver<()>,
    looked: &Looked,
    base_url: Option<&str>,
) -> Waited {
    wait_for_the_next_check_every(home, woken, looked, AGENT_LOOK_EVERY, base_url, &|| {
        (found_apps(home), open_before_its_setup(home))
    })
}

/// [`wait_for_the_next_check`], with a look at the agent each `every`, and
/// the apps that `found` gives.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn wait_for_the_next_check_every<T: PartialEq>(
    home: &Path,
    woken: &std::sync::mpsc::Receiver<()>,
    looked: &Looked,
    every: std::time::Duration,
    base_url: Option<&str>,
    found: &dyn Fn() -> T,
) -> Waited {
    use std::sync::mpsc::RecvTimeoutError;
    use std::time::Instant;

    let had = looked.agent.as_ref().and_then(Option::as_ref);
    let apps_before = found();
    let started = Instant::now();
    let until = started + looked.wait;
    let mut agent_at = started + every;
    let mut apps_at = started + APPS_WATCH;
    loop {
        let now = Instant::now();
        if now >= until {
            return Waited::Due;
        }
        let next = until.min(agent_at).min(apps_at);
        match woken.recv_timeout(next.saturating_duration_since(now)) {
            Ok(()) => {
                while woken.try_recv().is_ok() {}
                // What woke it (a switch, a run that ended) may have
                // changed what Archestra says: the agent asks it again now.
                crate::agent::api::ask_again(home);
                return Waited::Woken;
            }
            Err(RecvTimeoutError::Disconnected) => return Waited::Ended,
            Err(RecvTimeoutError::Timeout) => {}
        }
        let now = Instant::now();
        if now >= apps_at {
            if found() != apps_before {
                return Waited::AppsChanged;
            }
            apps_at = now + APPS_WATCH;
        }
        if now >= agent_at {
            // An agent that found nothing there yet, or that no longer
            // answers, is no change: the menu keeps what it shows.
            if let Some(base_url) = base_url
                && let Some(Some(found)) = from_agent(home, base_url)
                && had != Some(&found)
            {
                return Waited::Due;
            }
            agent_at = now + every;
        }
    }
}

/// After each check of the tray icon. `archestra` in the background is the
/// one updater of the program. When an update installed
/// another program meanwhile, the tray icon starts again from it, as soon as
/// it is `quiet` (no run, window, question or open menu): `true`, it starts
/// again now ([`instance::restart_for_installed`]).
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn follow_updates(home: &Path, quiet: bool) -> bool {
    let running = instance::at_start(home);
    instance::restart_for_installed(home, running, quiet)
}

/// Writes the entries of the desktop app in the system again: the entry
/// among the apps, and the one that the system names when a browser asks
/// to open a link. The tray icon calls it at its start. On macOS the app is
/// the entry of the links too.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn write_the_entries(home: &Path) {
    launcher::ensure(home);
    #[cfg(not(target_os = "macos"))]
    if let Err(error) = crate::links::register::refresh(home, &program_to_start(home)) {
        tracing::warn!(%error, "the name of the links stays as it is");
    }
}

/// Takes the lock of the tray icon, then takes it out of the start at
/// login of an older program (`remove_login`). Not the folder: the log file
/// of this start is already in it. `None`: another tray icon runs.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
fn prepare(
    home: &Path,
    wait: Duration,
    remove_login: impl FnOnce() -> io::Result<bool>,
) -> io::Result<Option<TrayLock>> {
    let Some(lock) = TrayLock::acquire(home, wait)? else {
        return Ok(None);
    };
    if let Err(error) = remove_login() {
        tracing::warn!(%error, "the start at login of an older tray icon stays");
    }
    Ok(Some(lock))
}

/// After a check of the current deployment: the check, when there are apps
/// to connect with the sign-in now ([`actions::ready_apps`]) and the tray
/// icon is quiet ([`actions::auto_connect`] connects them on a worker).
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub(super) fn auto_connect_due(
    home: &Path,
    check: Option<&snapshot::Check>,
    runs: &actions::Runs,
    memory: &actions::AutoConnect,
) -> Option<snapshot::Check> {
    let check = check.filter(|check| runs.quiet() && check.reachable && check.sign_in)?;
    let env = crate::connect::paths::Environment::of_this_process(home);
    let ready = actions::ready_apps(
        &env,
        &crate::connect::SystemRunner,
        check,
        memory,
        runs,
        &|app| actions::open_now(app, &env),
    );
    (!ready.is_empty()).then(|| check.clone())
}

/// The apps of the built-in list that are on this computer, by their
/// probes.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub(super) fn found_apps(home: &Path) -> Vec<&'static str> {
    let env = crate::connect::paths::Environment::of_this_process(home);
    crate::connect::apps::APPS
        .iter()
        .filter(|app| app.is_found(&env, &crate::connect::SystemRunner))
        .map(|app| app.id)
        .collect()
}

/// An app that must be closed for its setup (Claude Desktop) is on this
/// computer with no setup, and runs. A person who quits it often opens it
/// again soon: the tray icon has to see the moment between. Not on Windows,
/// where the look starts a PowerShell: there each check looks.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn open_before_its_setup(home: &Path) -> bool {
    if cfg!(windows) {
        return false;
    }
    let env = crate::connect::paths::Environment::of_this_process(home);
    crate::connect::apps::APPS
        .iter()
        .filter(|app| app.closed_for_its_setup())
        .filter(|app| matches!(crate::connect::receipt::load(home, app.id), Ok(None)))
        .filter(|app| app.is_found(&env, &crate::connect::SystemRunner))
        .any(|_| crate::connect::desktop::runs(&env))
}

/// After a check of the current deployment: the check, when the MCP bridge
/// of the connected deployment links itself with the sign-in and the tray
/// icon is quiet, and no try of it was made lately
/// ([`actions::auto_link_bridge`] links it on a worker). The first check is
/// at the start of the tray icon.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub(super) fn auto_link_due(
    home: &Path,
    check: Option<&snapshot::Check>,
    quiet: bool,
    memory: &actions::AutoConnect,
) -> Option<snapshot::Check> {
    let check = check.filter(|_| quiet)?;
    actions::bridge_to_link(home, check)
        .filter(|base_url| memory.link_due(base_url))
        .map(|_| check.clone())
}

/// At each check, while the tray icon is quiet: what an earlier version of
/// this program left of a setup from before receipts, and that keeps an app
/// from starting, is taken out ([`crate::connect::leftover`]). So an update
/// of the program puts such an app right by itself. A run that holds the
/// app is not waited for: the next check tries again.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
pub(super) fn sweep_leftovers(home: &Path, quiet: bool) {
    use crate::connect::{Engine, Options, Quiet, SystemRunner, apps, leftover};
    if !quiet {
        return;
    }
    // The sweep starts no program: no wait for the `PATH` of the user's
    // shell.
    let env = crate::connect::paths::Environment::of_this_process_now(home);
    let engine = Engine {
        env: &env,
        runner: &SystemRunner,
        progress: &Quiet,
        options: Options::default(),
    };
    for app in apps::APPS {
        leftover::sweep(&engine, &app.spec());
    }
}

/// The program that the tray icon starts from: the one in
/// `~/.archestra/bin` when it is there, else the one that runs.
#[cfg_attr(
    not(any(windows, target_os = "linux", target_os = "macos")),
    allow(dead_code)
)]
fn program_to_start(home: &Path) -> PathBuf {
    let installed = layout::program_path(home);
    if installed.is_file() {
        return installed;
    }
    std::env::current_exe().unwrap_or(installed)
}

/// The icon of the tray icon, its windows and its notifications: the mark
/// of Archestra on a dark tile. The same file is the icon of the program
/// file (`build.rs`). It has the small and the large icon of a window at
/// each scale from 100% to 300%, and larger ones for notifications and
/// Explorer.
#[cfg(any(windows, target_os = "linux", test))]
const ICON: &[u8] = include_bytes!("../../assets/archestra.ico");

/// The logo as a PNG of exactly `size` pixels, for the entry among the
/// apps of a Linux desktop. `None`: the icon file has no such image.
#[cfg(any(target_os = "linux", test))]
fn icon_png(size: u32) -> Option<&'static [u8]> {
    pick_image(ICON, size, false)
        .filter(|(width, image)| *width == size && image.starts_with(b"\x89PNG"))
        .map(|(_, image)| image)
}

/// The image in an `.ico` file for an icon of `size` pixels, with its
/// width: the smallest that is at least that large, else the largest.
/// `None`: not an icon file.
#[cfg(any(windows, test))]
fn icon_image(ico: &[u8], size: u32) -> Option<(u32, &[u8])> {
    pick_image(ico, size, false)
}

/// As [`icon_image`], among the images that are no PNG: the ones that the
/// badge of the tray icon is drawn on.
#[cfg(any(windows, test))]
fn icon_dib(ico: &[u8], size: u32) -> Option<(u32, &[u8])> {
    pick_image(ico, size, true)
}

#[cfg(any(windows, target_os = "linux", test))]
fn pick_image(ico: &[u8], size: u32, no_png: bool) -> Option<(u32, &[u8])> {
    let mut fitting: Option<(u32, &[u8])> = None;
    let mut largest: Option<(u32, &[u8])> = None;
    for (width, image) in ico_images(ico)? {
        if no_png && is_png(image) {
            continue;
        }
        if width >= size && fitting.is_none_or(|(best, _)| width < best) {
            fitting = Some((width, image));
        }
        if largest.is_none_or(|(best, _)| width > best) {
            largest = Some((width, image));
        }
    }
    fitting.or(largest)
}

/// The images of an `.ico` file, each with its width. `None`: not an icon
/// file. An image that the file does not hold in full is left out.
#[cfg(any(windows, target_os = "linux", test))]
fn ico_images(ico: &[u8]) -> Option<Vec<(u32, &[u8])>> {
    let word = |at: usize| Some(u16::from_le_bytes(ico.get(at..at + 2)?.try_into().ok()?));
    let long = |at: usize| Some(u32::from_le_bytes(ico.get(at..at + 4)?.try_into().ok()?));
    if word(0)? != 0 || word(2)? != 1 {
        return None;
    }
    let images = (0..usize::from(word(4)?)).filter_map(|index| {
        let entry = 6 + 16 * index;
        // 0 is 256 pixels.
        let width = match *ico.get(entry)? {
            0 => 256,
            width => u32::from(width),
        };
        let length = usize::try_from(long(entry + 8)?).ok()?;
        let offset = usize::try_from(long(entry + 12)?).ok()?;
        Some((width, ico.get(offset..offset.checked_add(length)?)?))
    });
    Some(images.collect())
}

/// An image of an `.ico` file is a PNG, not an image of the resource
/// format.
#[cfg(any(windows, target_os = "linux", test))]
fn is_png(image: &[u8]) -> bool {
    image.starts_with(b"\x89PNG")
}

/// The log file of the tray icon, opened to add to it. A large one is put
/// aside first, while no tray icon writes to it.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub fn open_log(home: &Path) -> io::Result<fs::File> {
    use crate::bridge::files;

    let path = layout::tray_log_path(home);
    instance::make_folder(&layout::tray_dir(home))?;
    if !matches!(instance::is_running(home), Ok(true)) {
        let _ = files::rotate_log_file(&path, files::MAX_LOG_FILE_LEN);
    }
    fs::OpenOptions::new().create(true).append(true).open(&path)
}

/// The log file of the tray icon on Linux, opened at its first line: a
/// start on a desktop with no tray writes nothing and keeps no file.
#[cfg(target_os = "linux")]
pub struct LazyLog {
    home: PathBuf,
    file: Option<fs::File>,
}

#[cfg(target_os = "linux")]
impl LazyLog {
    pub fn new(home: PathBuf) -> Self {
        Self { home, file: None }
    }

    fn file(&mut self) -> io::Result<&mut fs::File> {
        if self.file.is_none() {
            self.file = Some(open_log(&self.home)?);
        }
        Ok(self.file.as_mut().expect("opened"))
    }
}

#[cfg(target_os = "linux")]
impl io::Write for LazyLog {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.file()?.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        match &mut self.file {
            Some(file) => file.flush(),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// With an agent that answers, the tray icon takes the regular answer
    /// that the agent found at the current Archestra, keeps what it offers,
    /// and asks no Archestra itself. It asks itself for any other answer,
    /// when the agent found nothing in the moment it waits or found it
    /// long ago, and after a wake.
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn the_tray_reads_what_the_agent_found() {
        use crate::agent::watch::{Observation, ObservedApp, Watch};

        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let watch = std::sync::Arc::new(Watch::default());
        crate::agent::api::serve(home, std::sync::Arc::clone(&watch)).expect("serve");
        let base_url = "http://127.0.0.1:9";
        let mut contexts = crate::contexts::Contexts::empty();
        contexts.add(base_url, Some("local"));
        crate::contexts::save(home, &contexts).expect("contexts");
        let found = |base_url: &str| Observation {
            reachable: true,
            apps: Some(vec![ObservedApp {
                id: "claude-code".to_owned(),
                enabled: true,
                has_plan: true,
                revision: 1,
            }]),
            ..Observation::unreachable(base_url)
        };
        // The ask of the tray icon itself, here: an Archestra from before
        // the command answers it, which no agent of this test found.
        let own = |home: &Path, base_url: &str| {
            snapshot::check_of(
                home,
                &Observation {
                    reachable: true,
                    before_the_program: true,
                    ..Observation::unreachable(base_url)
                },
            )
        };
        let own_ask = |looked: &Looked| {
            looked
                .check
                .as_ref()
                .is_some_and(|check| check.offered.as_deref() == Some(&[][..]))
        };
        let kept_offer = || {
            crate::contexts::load(home)
                .ready()
                .expect("contexts")
                .by_address(base_url)
                .and_then(|context| context.offer().cloned())
        };
        let moment = Duration::from_millis(100);
        assert_eq!(kept_offer(), None);
        watch.keep(found(base_url));
        let looked = look_with(home, Some(base_url), false, moment, own);
        let check = looked.check.clone().expect("what the agent found");
        assert!(!own_ask(&looked), "from the agent, not an ask of its own");
        assert_eq!(
            check.offered.as_deref(),
            Some(&["claude-code".to_owned()][..])
        );
        assert_eq!(
            kept_offer().map(|offer| offer.apps),
            Some(vec!["claude-code".to_owned()]),
            "the context keeps what the Archestra offers"
        );
        assert_eq!(looked.agent, Some(Some(Found { check, whole: true })));
        assert!(
            looked.wait >= Duration::from_secs(45),
            "the checks keep their minute: {:?}",
            looked.wait
        );

        // Woken (a run ended): what the agent found is from before it.
        let looked = look_with(home, Some(base_url), true, moment, own);
        assert!(own_ask(&looked), "the tray icon asks itself");
        assert!(looked.agent.is_some_and(|agent| agent.is_some()));

        // The start of the tray icon: the agent finds the Archestra in the
        // moment that the tray icon waits for it.
        let staging = "https://staging.example.com";
        let later = std::sync::Arc::clone(&watch);
        let finds = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            later.keep(found(staging));
        });
        let looked = look_with(home, Some(staging), false, Duration::from_secs(30), own);
        finds.join().expect("the agent");
        assert!(!own_ask(&looked), "from the agent");
        assert_eq!(looked.check.expect("a check").base_url, staging);
        assert!(looked.agent.is_some_and(|agent| agent.is_some()));

        // An agent that does not find it in that moment: the tray icon
        // asks itself, and the menu has a check.
        let other = "https://other.example.com";
        let looked = look_with(home, Some(other), false, moment, own);
        assert!(own_ask(&looked), "from its own ask");
        assert_eq!(looked.agent, Some(None));

        // Any other answer than the regular one: it may be the agent that
        // cannot reach Archestra, or has no device key, so the tray icon
        // asks itself.
        for other in [
            Observation::unreachable(base_url),
            Observation {
                apps: None,
                ..found(base_url)
            },
            Observation {
                before_the_program: true,
                apps: None,
                ..found(base_url)
            },
            Observation {
                proposals_failed: true,
                ..found(base_url)
            },
        ] {
            watch.keep(other);
            let looked = look_with(home, Some(base_url), false, moment, own);
            assert!(own_ask(&looked));
            assert!(
                looked
                    .agent
                    .is_some_and(|agent| agent.is_some_and(|found| !found.whole))
            );
        }

        // What the agent found long ago: its watch does not turn, and the
        // tray icon asks itself.
        watch.keep_from(found(base_url), Duration::from_secs(600));
        let looked = look_with(home, Some(base_url), false, moment, own);
        assert!(own_ask(&looked));
        assert_eq!(looked.agent, None, "as no agent");

        // No context: no check.
        assert_eq!(look_with(home, None, false, moment, own).check, None);
    }

    /// Between two checks the tray icon reads the agent often: the wait
    /// ends at once when the agent found something else than it had at
    /// the check, and lasts its time when it did not.
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn the_wait_for_a_check_ends_when_the_agent_found_something_else() {
        use crate::agent::watch::{Observation, Watch};

        const EVERY: Duration = Duration::from_millis(20);
        const SHORT: Duration = Duration::from_millis(200);
        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let watch = std::sync::Arc::new(Watch::default());
        crate::agent::api::serve(home, std::sync::Arc::clone(&watch)).expect("serve");
        let base_url = "http://127.0.0.1:9";
        let (wake, woken) = std::sync::mpsc::channel::<()>();
        // The check, as the agent has it now, with this wait.
        let looked_now = |wait| Looked {
            check: None,
            agent: from_agent(home, base_url),
            wait,
        };
        let wait_after = |looked: &Looked| {
            let started = std::time::Instant::now();
            let waited =
                wait_for_the_next_check_every(home, &woken, looked, EVERY, Some(base_url), &|| {
                    Vec::<&str>::new()
                });
            (waited, started.elapsed())
        };
        let lasts = |looked: &Looked| {
            let (waited, took) = wait_after(looked);
            assert_eq!(waited, Waited::Due);
            assert!(took >= SHORT, "{took:?}");
        };
        let ends_early = |looked: &Looked| {
            let (waited, took) = wait_after(looked);
            assert_eq!(waited, Waited::Due);
            assert!(took < Duration::from_secs(30), "{took:?}");
        };

        // The agent found nothing yet, and finds nothing: the wait lasts.
        lasts(&looked_now(SHORT));

        // It finds the Archestra during the wait.
        let before = looked_now(Duration::from_secs(60));
        watch.keep(Observation {
            reachable: true,
            ..Observation::unreachable(base_url)
        });
        ends_early(&before);
        // Nothing else since the check: the wait lasts.
        lasts(&looked_now(SHORT));

        // What it found at another Archestra changes nothing here.
        let before = looked_now(SHORT);
        watch.keep(Observation::unreachable("https://staging.example.com"));
        lasts(&before);

        // Archestra no longer answers the agent: the check comes at once,
        // and one time only.
        watch.keep(Observation {
            reachable: true,
            ..Observation::unreachable(base_url)
        });
        let before = looked_now(Duration::from_secs(60));
        watch.keep(Observation::unreachable(base_url));
        ends_early(&before);
        lasts(&looked_now(SHORT));

        // A wake ends the wait, and so does the end of the tray icon.
        wake.send(()).expect("wake");
        assert_eq!(
            wait_after(&looked_now(Duration::from_secs(60))).0,
            Waited::Woken
        );
        drop(wake);
        assert_eq!(
            wait_after(&looked_now(Duration::from_secs(60))).0,
            Waited::Ended
        );
    }
    use std::cell::Cell;

    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    #[test]
    fn the_check_comes_at_once_when_an_app_is_installed() {
        let home = tempfile::tempdir().expect("home");
        let (send, woken) = std::sync::mpsc::channel::<()>();
        // No agent answers here: the wait looks at the apps only.
        let wait_for_check = |woken: &std::sync::mpsc::Receiver<()>,
                              wait: Duration,
                              found: &dyn Fn() -> Vec<&'static str>| {
            let looked = Looked {
                check: None,
                agent: None,
                wait,
            };
            wait_for_the_next_check_every(
                home.path(),
                woken,
                &looked,
                AGENT_LOOK_EVERY,
                None,
                found,
            )
        };
        // Nothing changes: the wait is the whole wait.
        let started = std::time::Instant::now();
        let none = || Vec::new();
        assert_eq!(
            wait_for_check(&woken, Duration::from_millis(200), &none),
            Waited::Due
        );
        assert!(started.elapsed() >= Duration::from_millis(200));
        // A wake ends it at once.
        send.send(()).expect("wake");
        assert_eq!(
            wait_for_check(&woken, Duration::from_secs(60), &none),
            Waited::Woken
        );
        // An app that comes during a long wait ends it at its next look.
        let looks = Cell::new(0);
        let found = || {
            looks.set(looks.get() + 1);
            if looks.get() > 1 {
                vec!["chatgpt"]
            } else {
                Vec::new()
            }
        };
        let started = std::time::Instant::now();
        assert_eq!(
            wait_for_check(&woken, Duration::from_secs(60), &found),
            Waited::AppsChanged
        );
        assert!(started.elapsed() < APPS_WATCH * 2);
        drop(send);
        assert_eq!(
            wait_for_check(&woken, Duration::from_secs(60), &none),
            Waited::Ended
        );
    }

    #[test]
    fn a_start_takes_the_lock_and_leaves_the_start_at_login_of_before() {
        let home = tempfile::tempdir().expect("home");
        let removed = Cell::new(0);
        let remove_login = || {
            removed.set(removed.get() + 1);
            Ok(true)
        };
        // The log file of the start comes first.
        instance::make_folder(&layout::tray_dir(home.path())).expect("folder");
        std::fs::write(layout::tray_log_path(home.path()), "").expect("log");
        let lock = prepare(home.path(), Duration::ZERO, remove_login)
            .expect("prepare")
            .expect("the lock");
        assert_eq!(removed.get(), 1);
        // A second tray icon ends at once, and changes nothing.
        assert!(
            prepare(home.path(), Duration::ZERO, remove_login)
                .expect("prepare")
                .is_none()
        );
        assert_eq!(removed.get(), 1);
        drop(lock);

        // A failure to remove it does not stop the start.
        let _lock = prepare(home.path(), START_WAIT, || Err(io::Error::other("denied")))
            .expect("prepare")
            .expect("the lock");
    }

    /// `config.toml` of Codex as a version from before left it: the block
    /// of the old setup names a model list that is gone, and Codex does
    /// not start.
    #[test]
    fn a_check_takes_out_what_keeps_codex_from_starting() {
        let home = tempfile::tempdir().expect("home");
        let config = home.path().join(".codex").join("config.toml");
        std::fs::create_dir_all(config.parent().expect("parent")).expect("folder");
        let broken = "model = \"gpt-5.1-codex\"\n# >>> archestra:codex-direct:root >>>\n# original: model_catalog_json = \"archestra-direct-model-catalog.json\"\nweb_search = \"disabled\"\nmodel_catalog_json = \"archestra-direct-model-catalog.json\"\n# <<< archestra:codex-direct:root <<<\n\n[features]\nhooks = true\n";
        std::fs::write(&config, broken).expect("config");
        // A run or a dialog is open: not now.
        sweep_leftovers(home.path(), false);
        assert_eq!(std::fs::read_to_string(&config).expect("read"), broken);
        sweep_leftovers(home.path(), true);
        assert_eq!(
            std::fs::read_to_string(&config).expect("read"),
            "model = \"gpt-5.1-codex\"\n\n[features]\nhooks = true\n"
        );
    }

    #[test]
    fn the_uninstall_leaves_no_tray_entry_and_no_folder() {
        let home = tempfile::tempdir().expect("home");
        drop(prepare(home.path(), Duration::ZERO, || Ok(false)).expect("prepare"));
        assert!(layout::tray_dir(home.path()).is_dir());

        let removal = remove_with(home.path(), || Ok(true)).expect("remove");
        assert_eq!(
            removal,
            TrayRemoval {
                stopped: false,
                login_removed: true,
            }
        );
        assert!(!layout::tray_dir(home.path()).exists());
        // Again: nothing there, no error.
        let again = remove_with(home.path(), || Ok(false)).expect("remove");
        assert_eq!(
            again,
            TrayRemoval {
                stopped: false,
                login_removed: false,
            }
        );
    }

    const ICO: &[u8] = include_bytes!("../../assets/archestra.ico");

    #[test]
    fn the_icon_picks_the_smallest_image_that_is_large_enough() {
        let picked: Vec<u32> = [16, 17, 30, 1, 300]
            .into_iter()
            .map(|size| icon_image(ICO, size).expect("an image").0)
            .collect();
        assert_eq!(picked, [16, 20, 32, 16, 256]);
        // The small images are 32-bit images of the resource format: a
        // header, n * n * 4 bytes and a mask.
        let (width, image) = icon_image(ICO, 24).expect("24");
        let n = width as usize;
        assert_eq!(image.len(), 40 + n * n * 4 + n * n.div_ceil(32) * 4);
        // From 64 pixels up the images are PNG, which Windows reads too.
        assert!(icon_image(ICO, 64).expect("64").1.starts_with(b"\x89PNG"));
        assert_eq!(icon_image(b"not an icon", 16), None);
    }

    /// The icons of a window, small and large, come from an image of their
    /// own size at each scale that Windows offers up to 300%: none is made
    /// larger, which blurs it. The tray icon is the small one.
    #[test]
    fn the_icon_has_an_image_of_the_exact_size_at_each_scale() {
        for dpi in [96, 120, 144, 168, 192, 216, 240, 288] {
            for size in [look::scaled(16, dpi), look::scaled(32, dpi)] {
                let size = size as u32;
                assert_eq!(icon_image(ICO, size).expect("an image").0, size, "{dpi}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_link_goes_to_the_tray_icon_that_runs_and_only_then() {
        let home = tempfile::tempdir().expect("home");
        let link = "archestra://disconnect?app=codex";
        assert!(!hand_link(home.path(), link), "no tray icon runs");

        let _lock = TrayLock::acquire(home.path(), Duration::ZERO)
            .expect("acquire")
            .expect("the lock");
        let mut listener = handover::Listener::bind(home.path()).expect("bind");
        let taken = std::thread::spawn(move || listener.next().expect("a message"));
        assert!(hand_link(home.path(), link));
        assert_eq!(
            taken.join().expect("the listener"),
            Message::Link(link.to_owned())
        );
    }
}
