//! `archestra setup`: this computer as a first `archestra connect` leaves
//! it, with no app connected. The program is in `~/.archestra/bin` and on
//! the `PATH`, `archestra://` links open it, and the Archestra of the
//! download is a context. The Connect button of the page then works, so a
//! person on Windows needs no command: a double-click on the downloaded
//! program runs this.
//!
//! A program that the Connect page downloaded after a click that nothing
//! took carries the connect run of that click in the record of its
//! download ([`crate::links::download`]). The setup then goes on with that
//! connect at once, as the page's link would have.
//!
//! A double-click opens no terminal window. The setup starts the tray icon,
//! which says that the computer is set up, or takes the link of the
//! download's run and shows that connect in its own window. Where the tray
//! icon does not start, the setup goes on by itself and says its end in a
//! dialog. On macOS the downloaded app does the same when it is opened with
//! no link (`main.rs`).
//!
//! The downloaded app of macOS is an installer: opened, it puts its program
//! in the place of whatever program is installed, and the tray icon starts
//! from the app of this user in `~/Applications`, again when it ran already
//! from the program before. A copy of the download that the person dragged
//! to Applications then goes to the Trash, so that the apps of the computer
//! list Archestra one time ([`super::System::trash_download`]).

use std::time::{Duration, Instant};

use tokio::runtime::Runtime;

use super::connecting::register_links;
use super::{ConnectArgs, Exit, Host, runtime};
use crate::contexts::{self, host_of};
use crate::links::download::{self, DownloadRun};

/// The last line where links open this program.
pub const SET_UP_PRESS_CONNECT: &str = "Archestra is set up on this computer. Go back to the Connect page in your browser and press Connect.";
/// The last line where they do not (the entry could not be written).
pub const SET_UP_RUN_CONNECT: &str =
    "Archestra is set up on this computer. Run `archestra connect` in a new terminal.";
/// The line before the connect of a download's run, in the setup's window.
pub const SET_UP: &str = "Archestra is set up on this computer.";
/// The last line when the tray icon goes on with the connect of a
/// download's run.
pub const SET_UP_IN_TRAY: &str = if cfg!(target_os = "macos") {
    "Archestra is set up on this computer. The icon in the menu bar goes on with the connect."
} else {
    "Archestra is set up on this computer. The icon in the notification area goes on with the connect."
};

/// How often a setup tries to hand its link to the tray icon it started.
const TRAY_LINK_TICK: Duration = Duration::from_millis(100);

/// Runs `archestra setup`. `by_double_click`: Windows or macOS started
/// this run for a double-click, with no terminal. The tray icon then starts and says
/// that the computer is set up, or goes on with the connect of the
/// download's run; when the tray icon cannot start, the person reads the
/// end of the run before it goes.
pub fn setup(by_double_click: bool, host: &mut Host<'_>) -> Exit {
    let home = host.env.home().to_path_buf();
    let mut tray_started = false;
    let exit = set_up_and_go_on(by_double_click, &mut tray_started, host);
    if tray_started {
        // Last, after all that reads the download: its record is with its
        // app, and the program that runs is in it.
        host.system.trash_download(&home);
    }
    exit
}

/// The setup, and what comes after it: the tray icon, or the connect of
/// the download's run. `tray_started`: the tray icon started for this run.
fn set_up_and_go_on(by_double_click: bool, tray_started: &mut bool, host: &mut Host<'_>) -> Exit {
    let home = host.env.home().to_path_buf();
    let runtime = match runtime() {
        Ok(runtime) => runtime,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            return keep_window(by_double_click, stop.exit, host);
        }
    };
    let links_open = match set_up(by_double_click, host, &runtime) {
        Ok(links_open) => links_open,
        Err(exit) => return keep_window(by_double_click, exit, host),
    };
    *tray_started = by_double_click && host.system.start_tray(&home, true);
    if *tray_started {
        // The tray icon takes the link of the download's run as it takes
        // the page's: it asks before it adds an Archestra, in a dialog.
        let run = download::run_of(&host.system.download_record(&home));
        let Some(run) = run else {
            return Exit::Done;
        };
        if hand_to_started_tray(host, &link_of(&run)) {
            host.terminal.say(SET_UP_IN_TRAY);
            return Exit::Done;
        }
    }
    if let Some(run) = run_of_download(host, &runtime) {
        // No tray icon: the connect runs here, as the link would.
        host.terminal.say(SET_UP);
        let args = ConnectArgs {
            context: Some(run.context),
            run: Some(run.run),
            ..ConnectArgs::default()
        };
        let exit = super::connect(&args, host);
        return keep_window(by_double_click, exit, host);
    }
    host.terminal.say(if links_open {
        SET_UP_PRESS_CONNECT
    } else {
        SET_UP_RUN_CONNECT
    });
    keep_window(by_double_click, Exit::Done, host)
}

/// The run of a double-click has no tray icon to say its end: the person
/// reads it before it goes.
fn keep_window(by_double_click: bool, exit: Exit, host: &mut Host<'_>) -> Exit {
    if by_double_click {
        host.terminal.end_of_window();
    }
    exit
}

/// The steps of a first connect before the apps, in its order: the
/// download's Archestra, the program, the links. A second run changes
/// nothing, but for the downloaded app of macOS that a person opened
/// (`by_double_click`), which installs its program over any other one.
/// `true`: the links open this program.
fn set_up(by_double_click: bool, host: &mut Host<'_>, runtime: &Runtime) -> Result<bool, Exit> {
    let home = host.env.home().to_path_buf();
    let system = host.system;
    contexts::commands::take_download(
        &home,
        system.program_folder().as_deref(),
        runtime,
        host.terminal,
        system.bridge(),
    );
    match system.install_program(&home, by_double_click) {
        Ok(installed) => {
            if let Some(line) = installed.line(host.terminal.is_interactive()) {
                host.terminal.say(&line);
            }
        }
        Err(error) => {
            host.terminal.warn(&format!(
                "archestra could not install itself in {}: {error}.",
                crate::layout::bin_dir(&home).display()
            ));
            return Err(Exit::Failed);
        }
    }
    Ok(register_links(system, &home))
}

/// The connect run of the download that runs, with its Archestra as a
/// context, under the rule of a link: an Archestra that is a context
/// already is used as it is; another one is added with no question.
/// `None`: no run, a record of another shape, or an Archestra that does not
/// answer. The run is not taken here: the connect takes it.
fn run_of_download(host: &mut Host<'_>, runtime: &Runtime) -> Option<RunOfDownload> {
    let home = host.env.home().to_path_buf();
    let DownloadRun { base_url, run } = download::run_of(&host.system.download_record(&home))?;
    let contexts = match contexts::load(&home).ready() {
        Ok(contexts) => contexts,
        Err(error) => {
            tracing::info!(%error, "the run of the download is left: the contexts cannot be read");
            return None;
        }
    };
    if let Some(context) = contexts.by_address(&base_url) {
        return Some(RunOfDownload {
            context: context.name.clone(),
            run,
        });
    }
    let host_name = host_of(&base_url);
    match runtime.block_on(contexts::add_from_address(&home, &base_url, None)) {
        Ok(added) => {
            host.terminal.say(&if added.current {
                format!("Using the Archestra at `{host_name}`.")
            } else {
                format!("Added the context `{}`.", added.name)
            });
            Some(RunOfDownload {
                context: added.name,
                run,
            })
        }
        Err(error) => {
            host.terminal.warn(&error.to_string());
            None
        }
    }
}

/// The run of a download, and the context of its Archestra.
struct RunOfDownload {
    context: String,
    run: String,
}

/// The link of the run of a download, as the Connect page's button makes
/// it, with no app: the run names it.
fn link_of(run: &DownloadRun) -> String {
    let mut link = reqwest::Url::parse("archestra://connect").expect("a link");
    link.query_pairs_mut()
        .append_pair("url", &run.base_url)
        .append_pair("run", &run.run);
    link.to_string()
}

/// Hands the link to the tray icon that this run started. It takes links a
/// moment after it runs, so a few tries. `false`: it did not take it.
pub(crate) fn hand_to_started_tray(host: &Host<'_>, link: &str) -> bool {
    let home = host.env.home();
    let until = Instant::now() + host.options.timings.tray_link_wait;
    loop {
        if host.system.hand_to_tray(home, link) {
            return true;
        }
        if Instant::now() >= until {
            tracing::info!("the tray icon did not take the link of the download");
            return false;
        }
        std::thread::sleep(TRAY_LINK_TICK);
    }
}

/// A run of `archestra` with no arguments that was opened with a
/// double-click: on Windows, started with no terminal. Explorer and the
/// downloads list of a browser start the program with no console, or with
/// one of its own; typed in a terminal, it shares the terminal's.
/// `without_terminal` is asked only when the rest holds.
pub fn opened_by_double_click(
    arguments: &[String],
    windows: bool,
    without_terminal: impl FnOnce() -> bool,
) -> bool {
    arguments.is_empty() && windows && without_terminal()
}

/// The OS started this process with no terminal. Windows: it has no
/// console and nothing reads its output, or a console that no terminal
/// shares. Linux and macOS: none of its standard streams is a terminal (the
/// desktop started it for a link, or the Finder opened the app). `false`
/// on the other systems.
pub fn started_without_terminal() -> bool {
    #[cfg(windows)]
    {
        crate::bridge::win32::started_without_terminal()
    }
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        use std::io::IsTerminal;

        no_terminal([
            std::io::stdin().is_terminal(),
            std::io::stdout().is_terminal(),
            std::io::stderr().is_terminal(),
        ])
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        false
    }
}

/// None of the standard streams is a terminal.
#[cfg_attr(
    not(any(target_os = "linux", target_os = "macos", test)),
    allow(dead_code)
)]
fn no_terminal(streams: [bool; 3]) -> bool {
    !streams.contains(&true)
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;

    use super::*;

    #[test]
    fn only_a_run_with_no_arguments_and_no_terminal_on_windows_sets_up() {
        let asked = Cell::new(0);
        let without = |answer: bool| {
            let asked = &asked;
            move || {
                asked.set(asked.get() + 1);
                answer
            }
        };
        let none: &[String] = &[];
        let connect = ["connect".to_owned()];

        assert!(opened_by_double_click(none, true, without(true)));
        // Typed in a terminal: the terminal shares the console.
        assert!(!opened_by_double_click(none, true, without(false)));
        assert_eq!(asked.get(), 2);
        // A command, or another system: it is not asked.
        assert!(!opened_by_double_click(&connect, true, without(true)));
        assert!(!opened_by_double_click(none, false, without(true)));
        assert!(!opened_by_double_click(&connect, false, without(true)));
        assert_eq!(asked.get(), 2);
    }

    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    #[test]
    fn no_run_is_without_a_terminal_but_on_windows_linux_and_macos() {
        assert!(!started_without_terminal());
    }

    /// On Linux a run that the desktop started has no terminal on any of
    /// its streams; one with a terminal on any stream was typed there, also
    /// with its output in a pipe.
    #[test]
    fn a_run_is_without_a_terminal_when_no_stream_is_one() {
        assert!(no_terminal([false, false, false]));
        assert!(!no_terminal([true, false, false]));
        assert!(!no_terminal([false, true, false]));
        assert!(!no_terminal([false, false, true]));
    }
}
