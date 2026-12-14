//! The computer the program runs on, for [`super::System`].

use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::System;
use crate::bridge::{autostart, open_url, sign_in, update};
use crate::connect::cancel::CancelRequest;
use crate::connect::command::{self, CommandEnv, Limited};
use crate::connect::install::{self, Installed};
use crate::connect::manifest::{self, Manifest};
use crate::connect::plan::PROGRAM_VERSION;
use crate::connect::remote::Remote;
use crate::contexts::{self, BridgeControl, OsBridge};
use crate::layout;
use crate::links::{self, register::Registered};

/// Set for the run of a program that `archestra connect` just got from the
/// deployment: a program that is still too old then stops, and does not
/// get itself again.
const UPDATED_VARIABLE: &str = "ARCHESTRA_CONNECT_PROGRAM_UPDATED";

pub struct ThisComputer;

/// Gives the run to the newer program. macOS and Linux: the newer program
/// takes the place of this one, so it reads the same stdin (the cancel of
/// the tray icon), gets the same signals, and ends when the one who
/// started this run ends it. It returns only when the program did not
/// start.
#[cfg(unix)]
fn hand_over(mut command: Command, _cancel: &CancelRequest) -> io::Result<u8> {
    use std::io::Write;
    use std::os::unix::process::CommandExt;

    // What this program said so far comes before what the newer one says.
    let _ = io::stdout().flush();
    let _ = io::stderr().flush();
    Err(command.exec())
}

/// Gives the run to the newer program, and waits for it. Windows has no
/// way to put a program in the place of another one. So this program, which
/// reads the cancel of the tray icon from its stdin, passes it on to the
/// newer one; and the newer one is in a job object that ends it when this
/// program ends, so the one who ends this run ends both. The programs
/// that the newer one starts are not in the job: the browser that it opens
/// lives on.
#[cfg(windows)]
fn hand_over(mut command: Command, cancel: &CancelRequest) -> io::Result<u8> {
    use std::io::Write;
    use std::os::windows::io::AsRawHandle;
    use std::process::Stdio;

    use crate::connect::cancel::{CANCEL_LINE, CANCEL_OPTION};

    /// How often this program looks for the cancel and for the end.
    const TICK: Duration = Duration::from_millis(100);

    crate::bridge::process_tree::share_console(&mut command);
    // In a terminal the newer program reads the person's answers itself.
    if std::env::args().any(|arg| arg == CANCEL_OPTION) {
        command.stdin(Stdio::piped());
    }
    let mut child = command.spawn()?;
    let _job = crate::bridge::process_tree::program_only_job(child.as_raw_handle())
        .inspect_err(|error| {
            tracing::warn!(%error, "the newer program may outlive this one");
        })
        .ok();
    let mut stdin = child.stdin.take();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status
                .code()
                .and_then(|code| u8::try_from(code).ok())
                .unwrap_or(1));
        }
        if cancel.is_requested()
            && let Some(mut stdin) = stdin.take()
        {
            // The newer program reads the line, or ended already.
            let _ = writeln!(stdin, "{CANCEL_LINE}").and_then(|()| stdin.flush());
        }
        std::thread::sleep(TICK);
    }
}

impl System for ThisComputer {
    fn device_name(&self) -> String {
        sign_in::device_name()
    }

    fn program_folder(&self) -> Option<PathBuf> {
        let program = std::env::current_exe().ok()?;
        // A link to the program: the folder of the file it names. Windows
        // gives the file itself, and its canonical form is a path that a
        // person does not type.
        #[cfg(unix)]
        let program = std::fs::canonicalize(&program).unwrap_or(program);
        program.parent().map(Path::to_path_buf)
    }

    fn bridge(&self) -> &dyn BridgeControl {
        &OsBridge
    }

    fn open_url(&self, url: &str) -> bool {
        open_url::open_url(url)
    }

    fn install_program(&self, home: &Path) -> io::Result<Installed> {
        install::install(home)
    }

    fn update_program(
        &self,
        remote: &Remote,
        manifest: &Manifest,
        home: &Path,
        cancel: &CancelRequest,
    ) -> Result<Option<u8>, String> {
        let served = manifest.program_version.as_deref().unwrap_or("none");
        if std::env::var_os(UPDATED_VARIABLE).is_some()
            || manifest::is_older(served, &manifest.min_program_version)
        {
            return Err(format!(
                "the program it serves ({served}) is older than the one it needs ({})",
                manifest.min_program_version
            ));
        }
        let Some(sha256) = manifest.program_sha256.as_deref() else {
            return Err("it serves no program for this computer".to_owned());
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        // Nothing is touched before the SHA-256 of the download is right.
        let downloaded = runtime
            .block_on(update::download_verified(
                remote.http(),
                remote.base_url(),
                sha256,
                home,
            ))
            .map_err(|error| error.to_string())?;
        let installed = install_downloaded(home, &downloaded);
        update::remove_downloaded_program(home);
        installed.map_err(|error| error.to_string())?;

        // A cancel that came during the download: this program read it,
        // so the newer one would not hear it.
        if cancel.is_requested() {
            return Ok(None);
        }
        let program = layout::program_path(home);
        let mut command = Command::new(&program);
        command
            .args(std::env::args_os().skip(1))
            .env(UPDATED_VARIABLE, PROGRAM_VERSION);
        hand_over(command, cancel)
            .map(Some)
            .map_err(|error| format!("{} did not start: {error}", program.display()))
    }

    fn run_in_terminal(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
    ) -> io::Result<bool> {
        let mut command = Command::new(program);
        command.args(args);
        if let Some(path) = &env.path {
            command.env("PATH", path);
        }
        for name in &env.remove {
            command.env_remove(name);
        }
        for (name, value) in &env.set {
            command.env(name, value);
        }
        crate::bridge::process_tree::share_console(&mut command);
        Ok(command.status()?.success())
    }

    fn run_captured(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
        limit: Duration,
        terminal: bool,
        cancel: &CancelRequest,
        line: &mut dyn FnMut(&str),
    ) -> io::Result<Limited> {
        command::run_cancellable(program, args, env, limit, terminal, cancel, line)
    }

    fn register_links(&self, home: &Path) -> Result<Registered, String> {
        let installed = layout::program_path(home);
        let program = if installed.is_file() {
            installed
        } else {
            std::env::current_exe().map_err(|error| error.to_string())?
        };
        links::register::register(home, &program).map_err(|error| error.to_string())
    }

    fn hand_to_tray(&self, home: &Path, link: &str) -> bool {
        crate::tray::hand_link(home, link)
    }

    fn start_tray(&self, home: &Path, after_setup: bool) -> bool {
        crate::tray::start_in_background(home, after_setup)
    }

    fn follow_without_terminal(&self, home: &Path, link: &str) -> bool {
        crate::tray::follow_without_terminal(home, link)
    }

    fn download_record(&self, home: &Path) -> Vec<String> {
        let Ok(program) = std::env::current_exe() else {
            return Vec::new();
        };
        if install::same_file(&program, &layout::program_path(home)) {
            return Vec::new();
        }
        links::download::record_of(&program)
    }
}

/// Puts a downloaded program into `~/.archestra/bin`. With an MCP bridge in
/// the background, the program does it itself and starts the bridge again
/// on it, as `archestra update` does.
fn install_downloaded(home: &Path, downloaded: &Path) -> io::Result<()> {
    let bridge_config = contexts::current_bridge_config(home)
        .filter(|config| config.is_file())
        .filter(|_| autostart::status_at(home).is_ok_and(|status| status.running));
    let Some(bridge_config) = bridge_config else {
        return install::replace_program(downloaded, &layout::program_path(home));
    };
    let mut command = Command::new(downloaded);
    command
        .args(update::install_arguments(&bridge_config))
        .stdin(std::process::Stdio::null());
    crate::bridge::process_tree::share_console(&mut command);
    let status = command.status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "the downloaded program did not install itself ({status})"
        )))
    }
}
