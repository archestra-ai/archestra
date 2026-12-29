//! `archestra link <link>`: what the OS runs for an `archestra://` link. The
//! help does not list it: a person clicks a link on a page of Archestra.
//! Where the system has a tray icon (Windows, macOS, and a Linux desktop
//! with a tray), the link goes to it, which follows it with no question:
//! no terminal window opens. On macOS the link comes to the app
//! `Archestra.app` as an Apple event: the tray icon that runs takes it
//! itself, else the app runs this with it. On a Linux desktop with no tray
//! the run shows its end in the notifications of the desktop, and opens a
//! terminal window only where nothing else can show it.

use super::{Intent, intent, parse};
use crate::connect::commands::{self, ConnectArgs, DisconnectArgs, Exit, Host};
use crate::contexts::commands::ContextCommand;
use crate::contexts::{self, Added};

pub use crate::connect::terminal::PRESS_ENTER;

/// The line of a run that gave the link to the tray icon.
pub const HANDED_TO_TRAY: &str = "The tray icon took the link.";

/// Follows a link. `from_os`: the OS started this run for a link
/// (`--from-os`). The tray icon takes such a link: the one that runs, or
/// one that this run starts where the system has a tray icon. Where there
/// is none, a run with no terminal leaves the link to the desktop when it
/// can ask ([`commands::System::follow_without_terminal`]). Else the run
/// follows the link itself and the person reads its end before it goes. A
/// link typed in a terminal stays there.
pub fn run(link: &str, from_os: bool, host: &mut Host<'_>) -> Exit {
    if from_os && let Some(exit) = through_the_installed_program(link, host.env.home()) {
        return exit;
    }
    if from_os && to_tray(link, host) {
        host.terminal.say(HANDED_TO_TRAY);
        return Exit::Done;
    }
    if from_os
        && !host.terminal.is_interactive()
        && host.system.follow_without_terminal(host.env.home(), link)
    {
        return Exit::Done;
    }
    let exit = follow(link, host);
    if from_os {
        host.terminal.end_of_window();
    }
    exit
}

/// The installed program follows a link that the OS gave the app of this
/// user while the app runs another program, one that no team signed. An
/// older tray icon, after an update, started again with a copy of the new
/// program in the app, signed ad hoc, until the new one links the app
/// again: that copy cannot use the Keychain, and a sign-in that it made
/// would go to a file. `None`: this run follows the link.
#[cfg(not(target_os = "macos"))]
fn through_the_installed_program(_link: &str, _home: &std::path::Path) -> Option<Exit> {
    None
}

#[cfg(target_os = "macos")]
fn through_the_installed_program(link: &str, home: &std::path::Path) -> Option<Exit> {
    if !crate::tray::opened_as_app() || !crate::grant::secrets::dev_build() {
        return None;
    }
    let installed = crate::layout::program_path(home);
    let own = std::env::current_exe().ok()?;
    if !installed.is_file() || crate::connect::install::same_file(&installed, &own) {
        return None;
    }
    let status = std::process::Command::new(&installed)
        .args(["link", "--from-os", link])
        .status()
        .inspect_err(
            |error| tracing::warn!(%error, "the installed program did not follow the link"),
        )
        .ok()?;
    Some(match status.code() {
        Some(0) => Exit::Done,
        Some(2) => Exit::Usage,
        _ => Exit::Failed,
    })
}

/// Gives the link to the tray icon, which this run starts when none runs.
fn to_tray(link: &str, host: &Host<'_>) -> bool {
    let home = host.env.home();
    host.system.hand_to_tray(home, link)
        || (host.system.start_tray(home, false) && commands::hand_to_started_tray(host, link))
}

fn follow(link: &str, host: &mut Host<'_>) -> Exit {
    let parsed = match parse(link) {
        Ok(parsed) => parsed,
        Err(error) => {
            host.terminal
                .warn(&format!("archestra cannot open this link: {error}."));
            return Exit::Usage;
        }
    };
    let intent = match intent(host.env, &parsed) {
        Ok(intent) => intent,
        Err(error) => {
            host.terminal.warn(&error.to_string());
            return error.exit();
        }
    };
    if !host.terminal.is_interactive()
        && let Some(refused) = intent.without_a_person()
    {
        host.terminal.warn(&refused);
        return Exit::Usage;
    }
    match intent {
        Intent::Connect {
            context, app, run, ..
        } => connect(context, app.map(|app| app.id), run, host),
        Intent::Add {
            base_url, app, run, ..
        } => {
            // Only once its manifest answers: a wrong address is refused.
            let added = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| contexts::ContextError::Address(error.to_string()))
                .and_then(|runtime| {
                    runtime.block_on(contexts::add_from_address(host.env.home(), &base_url, None))
                });
            match added {
                Ok(added) => {
                    say_added(&added, host);
                    connect(added.name, app.map(|app| app.id), run, host)
                }
                Err(error) => {
                    host.terminal.warn(&error.to_string());
                    error.exit()
                }
            }
        }
        Intent::Disconnect { app, .. } => {
            let args = DisconnectArgs {
                app: Some(app.id.to_owned()),
                ..DisconnectArgs::default()
            };
            commands::disconnect(&args, host)
        }
        // What `archestra context use` and `archestra context add --use`
        // do and say.
        Intent::Use {
            base_url, known, ..
        } => {
            let command = match known {
                Some(known) => ContextCommand::Use { name: known.name },
                None => ContextCommand::Add {
                    target: base_url,
                    name: None,
                    use_it: true,
                },
            };
            contexts::commands::run(&command, host)
        }
    }
}

/// `archestra connect [<app>] --context <context> [--run <run>]`: the
/// current context stays as it is, and the connect takes the run first.
fn connect(context: String, app: Option<&str>, run: Option<String>, host: &mut Host<'_>) -> Exit {
    let args = ConnectArgs {
        app: app.map(str::to_owned),
        context: Some(context),
        run,
        ..ConnectArgs::default()
    };
    commands::connect(&args, host)
}

fn say_added(added: &Added, host: &mut Host<'_>) {
    if added.already {
        return;
    }
    host.terminal
        .say(&format!("Added the context `{}`.", added.name));
    if added.current {
        host.terminal.say(&format!(
            "Commands now use `{}` (`{}`).",
            added.name, added.base_url
        ));
    }
}
