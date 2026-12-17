//! `archestra install`: puts the program on this device, with no MCP bridge
//! and no sign-in. The install command of Archestra runs it.
//!
//! 1. Saves the address of Archestra (`--url`), which the updates ask.
//! 2. Copies the program to `~/.archestra/bin/` and makes the OS run
//!    `archestra` in the background ([`crate::background`]), which keeps the
//!    program up to date. The first install also adds it to the start at
//!    login.
//! 3. Puts `~/.archestra/bin` on the `PATH` of the user
//!    ([`crate::shell_path`]), at each install.
//! 4. With `--url`: adds that Archestra as a context ([`add_context`]), so
//!    `archestra connect --host` of its Connect page finds it. It does not
//!    switch from another current context. A context that cannot be added is
//!    a warning: the program is installed.
//!
//! A program that an update downloaded runs this too, with no `--url`: it
//! installs itself over the old one and starts `archestra` in the background
//! again. `archestra bridge start` turns the MCP bridge on later.

use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use crate::bridge::autostart::{self, AutostartError, Started};
use crate::bridge::config;
use crate::contexts::{self, Added, ContextError};
use crate::{layout, shell_path, update};

/// The options of `archestra install`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct InstallArgs {
    /// The address of Archestra. Necessary for the first install only.
    pub url: Option<String>,
}

#[derive(Debug, thiserror::Error)]
pub enum InstallError {
    #[error("cannot find the home folder")]
    NoHome,
    #[error("give the address of Archestra with --url")]
    UrlRequired,
    #[error("--url must be an https:// address (http:// works only for localhost)")]
    InvalidUrl,
    #[error("cannot save the address of Archestra to {path}: {source}")]
    SaveUrl { path: PathBuf, source: io::Error },
    #[error(transparent)]
    Autostart(#[from] AutostartError),
    /// Another update installs a program now: this install does not go on.
    #[error("{0}: try again when it ends")]
    Busy(String),
}

/// How long an install waits for the lock of the update: `archestra` in
/// the background that started it lets go of it right after.
const INSTALL_LOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(30);

/// Runs `archestra install`.
pub fn run(args: InstallArgs) -> Result<ExitCode, InstallError> {
    let home = std::env::home_dir().ok_or(InstallError::NoHome)?;
    // One update at a time: this install holds the lock of the update until
    // it ends, also when `archestra` in the background started it and is
    // stopped by it. `archestra update` and a connect that started it hold
    // the lock for it already. An install that hangs ends after the time an
    // install may take, so it never holds the lock for good.
    // Also when another process holds the lock for it: that one may end
    // first, and the install then holds the lock itself.
    let _lock =
        update::UpdateLock::for_install(&home, INSTALL_LOCK_WAIT).map_err(InstallError::Busy)?;
    std::thread::spawn(|| {
        std::thread::sleep(update::INSTALL_TIMEOUT);
        tracing::warn!("the install did not end in time: it stops");
        std::process::exit(1);
    });
    let named = args.url.is_some();
    let url = match args.url {
        Some(url) => {
            let url = config::normalize_base_url(&url);
            if !config::is_secure_base_url(&url) {
                return Err(InstallError::InvalidUrl);
            }
            url
        }
        None => update::archestra_url(&home).ok_or(InstallError::UrlRequired)?,
    };
    // Only an address that the person gave is saved: it is the one this
    // program came from, and automatic updates trust it
    // ([`update::trusted_source`]). Without --url (an install that an update
    // started) the current context could be one that a link made current.
    if named {
        update::save_archestra_url(&home, &url).map_err(|source| InstallError::SaveUrl {
            path: layout::archestra_url_path(&home),
            source,
        })?;
    }
    let first_install = !layout::program_path(&home).is_file();
    let started = autostart::start(&layout::bridge_config_path(&home), first_install)?;
    shell_path::put_the_program_on_the_path(&home);
    println!("{}", installed_message(started));
    if named {
        match add_context(&home, &url) {
            Ok(added) => {
                if let Some(line) = added_line(&added) {
                    println!("{line}");
                }
            }
            Err(error) => eprintln!("{}", not_added_line(&url, &error)),
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// Adds the Archestra at `url` as a context, as `archestra context add <url>`
/// does: only once its manifest answers. An address that is a context
/// already changes nothing. The first context becomes the current one;
/// another current context stays current.
pub fn add_context(home: &Path, url: &str) -> Result<Added, ContextError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| ContextError::Address(format!("archestra could not start: {error}")))?
        .block_on(contexts::add_from_address(home, url, None))
}

/// What the install says of a context it added. Nothing for an address that
/// was a context already: the install changed nothing there.
pub fn added_line(added: &Added) -> Option<String> {
    if added.already {
        return None;
    }
    Some(if added.current {
        format!("Added the context `{}`. Commands now use it.", added.name)
    } else {
        format!("Added the context `{}`.", added.name)
    })
}

/// The warning for a context that the install could not add, with the
/// command that adds it later. A contexts file that archestra cannot use
/// would stop that command too: its error is the whole text.
pub fn not_added_line(url: &str, error: &ContextError) -> String {
    match error {
        ContextError::Newer | ContextError::Broken(_) => {
            format!("archestra: cannot add the context of {url}. {error}")
        }
        _ => format!(
            "archestra: cannot add the context of {url} ({error}). \
             To add it, run in a new terminal: archestra context add {url}"
        ),
    }
}

/// What the terminal shows after the install. The command is for a new
/// terminal: this one has the old `PATH`.
fn installed_message(started: Started) -> String {
    let at_login = if started.at_login {
        ""
    } else {
        "Auto-start is off. To start it at each login, \
         run in a new terminal: archestra enable-auto-start\n"
    };
    format!(
        "Installed archestra. It runs in the background and keeps itself up to date.\n\
         {at_login}\
         Open a new terminal to use the archestra command."
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_message_says_that_it_updates_itself_and_names_no_path() {
        let message = installed_message(Started { at_login: true });
        assert_eq!(
            message,
            "Installed archestra. It runs in the background and keeps itself up to date.\n\
             Open a new terminal to use the archestra command."
        );
        assert!(!message.contains(".archestra"));
        assert!(
            installed_message(Started { at_login: false })
                .contains("\nAuto-start is off. To start it at each login, ")
        );
    }
}
