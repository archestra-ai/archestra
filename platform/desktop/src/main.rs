//! `archestra`: the command line of the Archestra program for a user's
//! computer. `archestra install`, `archestra connect` and `archestra
//! disconnect` for the apps, `archestra context` for the Archestras it
//! knows, the actions of the MCP bridge (`archestra bridge start`, `stop`,
//! `status`), `archestra tray`, `archestra setup`, `archestra update` and `archestra
//! uninstall`, and `archestra sessions` for the upload of Claude Code
//! sessions. Where rooms are on, also `archestra rooms`. The OS runs
//! `archestra background`.

mod cli;

use std::process::ExitCode;

use archestra_desktop::connect::cancel::CancelRequest;
use archestra_desktop::connect::commands::{self, Exit, Host, ThisComputer};
use archestra_desktop::connect::events::{Event, EventStream, EventTerminal};
use archestra_desktop::connect::progress::Quiet;
use archestra_desktop::connect::terminal::{StdProgress, StdTerminal, Terminal};
use archestra_desktop::connect::{self, Environment, Line, Options, Progress, SystemRunner};
use archestra_desktop::windowless::{End, WindowlessTerminal};
use archestra_desktop::{
    background, bridge, contexts, install, links, nocturne, rooms, sessions, startup_check, tray,
    uninstall, update,
};
use cli::{Command, Enabled, Invocation};
use tracing::error;

fn main() -> ExitCode {
    // The shell function of a connected app asks this at each start. It is
    // not a command for a person, so the help does not name it, and nothing
    // but the answer goes to stdout.
    let mut words = std::env::args().skip(1);
    if words.next().as_deref() == Some("startup-check") {
        return run_startup_check(words);
    }
    // Rooms are off by default: where they are off, the command line does
    // not know their word.
    let enabled = Enabled {
        rooms: rooms::enabled(),
    };
    // The hook of a device where rooms were turned off again says nothing.
    let mut words = std::env::args().skip(1);
    if !enabled.rooms
        && words.next().as_deref() == Some("rooms")
        && words.next().as_deref() == Some("hook")
    {
        return ExitCode::SUCCESS;
    }
    let arguments: Vec<String> = std::env::args().skip(1).collect();
    let command = if let Some(command) = opened_by_the_os(&arguments) {
        command
    } else {
        match cli::parse(arguments, enabled) {
            Ok(Invocation::Run(command)) => command,
            Ok(Invocation::Help(help)) => {
                println!("{}", help.shown(enabled));
                return ExitCode::SUCCESS;
            }
            Ok(Invocation::Version) => {
                println!("{}", connect::install::version_text());
                return ExitCode::SUCCESS;
            }
            Err(error) => {
                eprintln!("{error}\n\n{}", error.help().shown(enabled));
                return ExitCode::from(2);
            }
        }
    };

    // The OS started these with its own `PATH` (launchd's is
    // `/usr/bin:/bin:/usr/sbin:/sbin`): their runs find the apps' commands
    // on the `PATH` of the user's shell, asked in the background now.
    if matches!(
        &command,
        Command::Tray(tray::TrayArgs {
            foreground: true,
            ..
        }) | Command::Link { from_os: true, .. }
            | Command::Setup {
                by_double_click: true
            }
    ) {
        archestra_desktop::user_path::start();
    }

    // A double-click, or a link that the OS started with no terminal: the
    // run shows no terminal window. Windows before 11 version 24H2 made a
    // console for it, which closes here.
    let shown = match &command {
        Command::Setup {
            by_double_click: true,
        } => Shown::NoWindow,
        Command::Link { from_os: true, .. } if commands::started_without_terminal() => {
            Shown::NoWindow
        }
        _ => Shown::Terminal,
    };
    #[cfg(windows)]
    match &command {
        _ if shown == Shown::NoWindow => archestra_desktop::windowless::close_own_console(),
        // In the background: they show a tray icon or nothing.
        Command::Tray(_) | Command::BridgeStart(_) | Command::Background(_) => {}
        // A command for a person, from the Run dialog or a shortcut: with
        // no console it would run where nobody sees it.
        _ => archestra_desktop::windowless::open_console_for_a_person(),
    }

    // Who signed the program is settled before an update can replace it on
    // disk. The hook of the rooms, which runs at each step of an agent,
    // checks only if it needs it.
    if !matches!(&command, Command::Rooms(_)) {
        archestra_desktop::program::hold_own_file();
        archestra_desktop::grant::secrets::settle();
    }

    // `archestra` in the background writes to the log file of the MCP
    // bridge. launchd sends the output there on macOS; on Windows and Linux
    // the program does it.
    let background = matches!(
        &command,
        Command::Background(_)
            | Command::BridgeStart(bridge::start::StartArgs {
                background: true,
                ..
            })
    );
    #[cfg(any(target_os = "linux", windows))]
    let log_file = if background {
        bridge::start::write_output_to_log_file().err()
    } else {
        None
    };
    // The tray icon writes to its own log file: it has no console. On Linux
    // the file opens at the first line, so that a desktop with no tray
    // keeps no file.
    #[cfg(any(windows, target_os = "macos"))]
    let tray_log = match &command {
        Command::Tray(args) if args.foreground => {
            std::env::home_dir().and_then(|home| tray::open_log(&home).ok())
        }
        _ => None,
    };
    #[cfg(target_os = "linux")]
    let tray_log = match &command {
        Command::Tray(args) if args.foreground => std::env::home_dir().map(tray::LazyLog::new),
        _ => None,
    };
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let tray_log: Option<std::fs::File> = None;
    // In a terminal the user reads plain sentences: only warnings and errors
    // show there, without a time or a module. The log file keeps everything
    // from info up, and so does the one of the tray icon. RUST_LOG overrides.
    let filter = tracing_subscriber::EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        tracing_subscriber::EnvFilter::new(if background || tray_log.is_some() {
            "info"
        } else {
            "warn"
        })
    });
    if let Some(file) = tray_log {
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::sync::Mutex::new(file))
            .with_ansi(false)
            .init();
    } else if background {
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::stderr)
            .init();
    } else {
        tracing_subscriber::fmt()
            .with_env_filter(filter)
            .with_writer(std::io::stderr)
            .without_time()
            .with_target(false)
            .init();
    }
    #[cfg(any(target_os = "linux", windows))]
    if let Some(error) = log_file {
        tracing::warn!(%error, "cannot write to the log file");
    }

    match command {
        Command::Install(args) => or_report(install::run(args)),
        Command::Background(args) => background::run(args).unwrap_or_else(|error| {
            error!(%error, "archestra cannot run in the background");
            ExitCode::FAILURE
        }),
        Command::Connect(args) => {
            let shown = Shown::events(args.events);
            let cancel = CancelRequest::default();
            // A run takes itself back when the person cancels it: with
            // Cancel in the window of the tray icon, or with Ctrl+C in a
            // terminal for a run over several clients.
            if args.cancel_on_stdin {
                cancel.listen_on_stdin();
            } else if (args.all || args.again) && shown == Shown::Terminal {
                cancel.listen_for_interrupt();
            }
            for_the_apps(shown, cancel, |host| commands::connect(&args, host))
        }
        Command::Logout(args) => {
            for_the_apps_with(Shown::Terminal, |host| commands::logout(&args, host))
        }
        Command::Parts(args) => {
            for_the_apps_with(Shown::Terminal, |host| commands::parts(&args, host))
        }
        Command::Token(args) => {
            let Some(home) = std::env::home_dir() else {
                eprintln!("archestra: cannot find the home folder");
                return ExitCode::FAILURE;
            };
            let exit =
                commands::token(&args, &home, &mut std::io::stdout(), &mut std::io::stderr());
            ExitCode::from(exit.code())
        }
        Command::McpGateway(args) => {
            let Some(home) = std::env::home_dir() else {
                eprintln!("archestra: cannot find the home folder");
                return ExitCode::FAILURE;
            };
            ExitCode::from(commands::mcp_gateway(&args, &home, &mut std::io::stderr()).code())
        }
        Command::RunApp(args) => match commands::run_without_llm_proxy(&args) {
            Ok(code) => ExitCode::from(code),
            Err(error) => {
                eprintln!("{error}");
                ExitCode::FAILURE
            }
        },
        Command::Disconnect(args) => for_the_apps(
            Shown::events(args.events),
            cancel_of_the_tray(args.cancel_on_stdin),
            |host| commands::disconnect(&args, host),
        ),
        Command::BridgeStart(args) => match bridge::start::run(args) {
            Ok(code) => code,
            // No Archestra to start for: the text says what to do.
            Err(bridge::start::StartError::Context(error)) => {
                eprintln!("{error}");
                ExitCode::from(error.exit().code())
            }
            Err(error) => {
                error!(%error, "the MCP bridge cannot start");
                ExitCode::FAILURE
            }
        },
        Command::BridgeStop => or_report(bridge::stop::run()),
        Command::BridgeStatus => or_report(bridge::status::run()),
        Command::Context {
            command,
            events,
            cancel_on_stdin,
        } => for_the_apps(
            Shown::events(events),
            cancel_of_the_tray(cancel_on_stdin),
            |host| contexts::commands::run(&command, host),
        ),
        Command::Tray(args) => tray::run(args),
        Command::Update(args) => match update::run(&args) {
            Ok(code) => code,
            // No Archestra to ask: the text says what to do, as connect does.
            Err(update::UpdateCommandError::Context(error)) => {
                eprintln!("{error}");
                ExitCode::from(error.exit().code())
            }
            Err(error) => {
                eprintln!("archestra: {error}");
                error.exit_code()
            }
        },
        Command::Uninstall => or_report(uninstall::run()),
        Command::Status { json } => or_report(archestra_desktop::status::run(json)),
        Command::EndedSetups { url } => or_report(
            archestra_desktop::connect::setup_check::run(&url).map(|known| match known {
                true => ExitCode::SUCCESS,
                false => ExitCode::FAILURE,
            }),
        ),
        Command::Setup { by_double_click } => {
            for_the_apps_with(shown, |host| commands::setup(by_double_click, host))
        }
        Command::Link { link, from_os } => {
            for_the_apps_with(shown, |host| links::commands::run(&link, from_os, host))
        }
        Command::Rooms(args) => match rooms::run(args) {
            Err(rooms::RoomsError::Context(error)) => {
                eprintln!("{error}");
                ExitCode::from(error.exit().code())
            }
            result => or_report(result),
        },
        Command::App => or_report(archestra_desktop::local::app()),
        Command::Nocturne(command) => match nocturne::run(&command) {
            Err(nocturne::NocturneError::Context(error)) => {
                eprintln!("{error}");
                ExitCode::from(error.exit().code())
            }
            result => or_report(result),
        },
        Command::Sessions(command) => match sessions::run(&command) {
            Err(sessions::SessionsError::Context(error)) => {
                eprintln!("{error}");
                ExitCode::from(error.exit().code())
            }
            result => or_report(result),
        },
        #[cfg(feature = "dev-commands")]
        Command::DevApplyPlan(plan) => for_the_apps_with(Shown::Terminal, |host| {
            commands::dev::apply_plan(&plan, host)
        }),
        #[cfg(feature = "dev-commands")]
        Command::DevUndo(app) => {
            for_the_apps_with(Shown::Terminal, |host| commands::dev::undo(&app, host))
        }
        #[cfg(feature = "dev-commands")]
        Command::DevTerminal { wait } => ExitCode::from(commands::dev::terminal(wait).code()),
    }
}

/// The command of a run that the OS started with no command, for a person
/// who opened the program from the desktop. `None`: a run with a command
/// line, or one typed in a terminal.
///
/// - Windows: the downloaded program, opened from the folder or the
///   downloads of the browser, sets the computer up, so that the Connect
///   button of the page works, with no terminal window.
/// - macOS: an app (`Archestra.app`) that the Finder or LaunchServices
///   opened. With a link that came with the start, the run follows it as
///   `archestra link` does: it hands it to the tray icon, which it starts
///   when none runs. With none, the app of this user in `~/Applications`
///   is the tray icon, and the downloaded app sets the computer up, as the
///   double-click on Windows does.
fn opened_by_the_os(arguments: &[String]) -> Option<Command> {
    if commands::opened_by_double_click(
        arguments,
        cfg!(windows),
        commands::started_without_terminal,
    ) {
        return Some(Command::Setup {
            by_double_click: true,
        });
    }
    #[cfg(target_os = "macos")]
    if arguments.is_empty() && tray::opened_as_app() && commands::started_without_terminal() {
        return Some(match tray::launched() {
            tray::Launched::Link(link) => Command::Link {
                link,
                from_os: true,
            },
            tray::Launched::Installed => Command::Tray(archestra_desktop::tray::TrayArgs {
                foreground: true,
                from_menu: true,
                ..archestra_desktop::tray::TrayArgs::default()
            }),
            tray::Launched::Downloaded => Command::Setup {
                by_double_click: true,
            },
        });
    }
    None
}

/// `archestra startup-check …`. Without a home folder there is no setup to
/// check: the function then starts the app plainly.
fn run_startup_check(words: impl Iterator<Item = String>) -> ExitCode {
    let Some(home) = std::env::home_dir() else {
        return ExitCode::FAILURE;
    };
    startup_check::main(
        words,
        |app| startup_check::Context::from_env(&home, app),
        |app| startup_check::connection::open(&home, app),
        &mut startup_check::screen::TerminalScreen,
    )
}

/// Where a run for the apps shows its lines.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shown {
    /// In this terminal.
    Terminal,
    /// stdout is one JSON object per line, and nothing else (`--events`,
    /// for the tray icon).
    Events,
    /// The OS started the run with no terminal: it keeps its lines, and
    /// says its end in a dialog where no tray icon took it.
    NoWindow,
}

impl Shown {
    fn events(events: bool) -> Self {
        if events { Self::Events } else { Self::Terminal }
    }
}

/// Runs a command for the apps (`archestra connect`, `archestra disconnect`,
/// `archestra context`) on this computer, and shows its lines as `shown`
/// says.
fn for_the_apps_with(shown: Shown, run: impl FnOnce(&mut Host<'_>) -> Exit) -> ExitCode {
    for_the_apps(shown, CancelRequest::default(), run)
}

/// The cancel of a run that the tray icon can ask for: it writes the line
/// `cancel` to stdin (`--cancel-on-stdin`). In a terminal no one asks:
/// Ctrl+C ends such a run as before.
fn cancel_of_the_tray(on_stdin: bool) -> CancelRequest {
    let cancel = CancelRequest::default();
    if on_stdin {
        cancel.listen_on_stdin();
    }
    cancel
}

/// [`for_the_apps_with`], for a run that the person can ask to cancel
/// (`cancel`).
fn for_the_apps(
    shown: Shown,
    cancel: CancelRequest,
    run: impl FnOnce(&mut Host<'_>) -> Exit,
) -> ExitCode {
    let events = shown == Shown::Events;
    let Some(home) = std::env::home_dir() else {
        if events {
            let stream = EventStream::stdout();
            stream.emit(&Event::Line(Line::Warn(
                "archestra: cannot find the home folder".to_owned(),
            )));
            stream.emit(&Event::End { code: 1 });
        } else {
            eprintln!("archestra: cannot find the home folder");
        }
        return ExitCode::FAILURE;
    };
    let env = Environment::of_this_process(&home);
    let stream = EventStream::stdout();
    let mut event_terminal = EventTerminal(stream.clone());
    let mut std_terminal = StdTerminal;
    let mut no_window = WindowlessTerminal::new(|end: &End| show_end(&home, end));
    let (progress, terminal): (&dyn Progress, &mut dyn Terminal) = match shown {
        Shown::Events => (&*stream, &mut event_terminal),
        Shown::Terminal => (&StdProgress, &mut std_terminal),
        Shown::NoWindow => (&Quiet, &mut no_window),
    };
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress,
        terminal,
        system: &ThisComputer,
        options: Options {
            cancel,
            ..Options::default()
        },
    };
    let code = run(&mut host).code();
    if shown == Shown::NoWindow {
        no_window.finish(code != 0);
    }
    ExitCode::from(code)
}

/// The end of a run with no terminal that no tray icon took: a dialog.
fn show_end(home: &std::path::Path, end: &End) {
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    tray::tell(home, &end.text);
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    let _ = (home, end);
}

/// The exit code of a command that writes for the user, not to a log.
fn or_report<E: std::fmt::Display>(result: Result<ExitCode, E>) -> ExitCode {
    result.unwrap_or_else(|error| {
        eprintln!("archestra: {error}");
        ExitCode::FAILURE
    })
}
