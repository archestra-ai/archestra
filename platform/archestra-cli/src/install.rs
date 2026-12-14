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
//!
//! A program that an update downloaded runs this too, with no `--url`: it
//! installs itself over the old one and starts `archestra` in the background
//! again. `archestra bridge start` turns the MCP bridge on later.

use std::io;
use std::path::PathBuf;
use std::process::ExitCode;

use crate::bridge::autostart::{self, AutostartError, Started};
use crate::bridge::config;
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
}

/// Runs `archestra install`.
pub fn run(args: InstallArgs) -> Result<ExitCode, InstallError> {
    let home = std::env::home_dir().ok_or(InstallError::NoHome)?;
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
    update::save_archestra_url(&home, &url).map_err(|source| InstallError::SaveUrl {
        path: layout::archestra_url_path(&home),
        source,
    })?;
    let first_install = !layout::program_path(&home).is_file();
    let started = autostart::start(&layout::bridge_config_path(&home), first_install)?;
    shell_path::put_the_program_on_the_path(&home);
    println!("{}", installed_message(started));
    Ok(ExitCode::SUCCESS)
}

/// What the terminal shows after the install. The command is for a new
/// terminal: this one has the old `PATH`.
fn installed_message(started: Started) -> String {
    let at_login = if started.at_login {
        ""
    } else {
        "Auto-start is off. To start it at each login, \
         run in a new terminal: archestra bridge enable-auto-start\n"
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
