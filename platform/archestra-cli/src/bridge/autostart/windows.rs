//! The MCP bridge on Windows: a copy of the program in
//! `%USERPROFILE%\.archestra\bin\archestra.exe` that runs as a process of its
//! own ([`super::Background`]). It does not start at login. Older programs
//! put it there with the value `Archestra MCP bridge` in the key
//! `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run`, and
//! [`remove_from_login`] deletes that value.
//!
//! [`install_and_start`] stops the MCP bridge that runs (a running `.exe`
//! cannot be replaced), copies the program, and starts the copy as a process
//! of its own: the command in the terminal then ends. [`stop_and_remove`]
//! stops the MCP bridge and deletes the value.
//!
//! The parts take the home folder, a [`RunKey`] and a [`Background`], so that
//! a test never writes to the real home folder or the registry.

use std::io;
use std::path::Path;

use super::{AutostartError, Background, Removal, background_arguments, install_program};

/// The name of the value in the `Run` key.
const RUN_VALUE_NAME: &str = "Archestra MCP bridge";

#[derive(Debug, thiserror::Error)]
pub enum WindowsError {
    #[error("cannot delete the Run value: {0}")]
    Delete(#[source] io::Error),
}

/// The values of the `Run` key of the user. [`SystemRunKey`] is the real
/// key; a test gives a recorder. The tray icon deletes the value of an older
/// tray icon through it.
pub(crate) trait RunKey {
    /// `false`: there was no such value.
    fn delete(&mut self, name: &str) -> io::Result<bool>;
}

/// `archestra bridge start` on Windows.
#[cfg(windows)]
pub(super) fn start(options: &super::Options<'_>) -> Result<(), AutostartError> {
    install_and_start(
        options,
        &mut SystemRunKey,
        &mut super::SystemBackground { home: options.home },
    )
}

/// `archestra bridge stop` on Windows.
#[cfg(windows)]
pub(super) fn stop(home: &Path) -> Result<bool, AutostartError> {
    use super::Background as _;

    super::SystemBackground { home }
        .stop()
        .map_err(AutostartError::StopRunning)
}

/// Deletes the `Run` value of an older program on Windows.
#[cfg(windows)]
pub(super) fn remove_login(_home: &Path) -> Result<bool, AutostartError> {
    remove_from_login(&mut SystemRunKey)
}

/// `archestra bridge status` on Windows.
#[cfg(windows)]
pub(super) fn status(home: &Path) -> Result<super::Status, AutostartError> {
    let running = crate::bridge::instance::is_running(home).unwrap_or(false);
    Ok(super::Status { running })
}

/// The MCP bridge part of `archestra uninstall` on Windows.
#[cfg(windows)]
pub(super) fn remove(home: &Path) -> Result<Removal, AutostartError> {
    stop_and_remove(&mut SystemRunKey, &mut super::SystemBackground { home })
}

/// Copies the program and starts the copy as a process of its own. The
/// `Run` value of an older program goes: nothing starts at login.
fn install_and_start(
    options: &super::Options<'_>,
    run_key: &mut impl RunKey,
    background: &mut impl Background,
) -> Result<(), AutostartError> {
    // The lock of the update first, for the stop, the copy and the start: an
    // update in work leaves the MCP bridge that runs as it is.
    let _lock = super::lock_for_copy(options.home)?;
    // Then the stop: the copy cannot replace the program of a running MCP
    // bridge.
    background.stop().map_err(AutostartError::StopRunning)?;
    let program = install_program(options.home, options.current_program)?;
    let arguments = background_arguments(options.config_path);
    remove_from_login(run_key)?;
    background
        .start(&program, &arguments)
        .map_err(AutostartError::StartBackground)?;
    Ok(())
}

/// Deletes the `Run` value of an older program. An MCP bridge that runs
/// keeps running. `false`: there was no value.
fn remove_from_login(run_key: &mut impl RunKey) -> Result<bool, AutostartError> {
    Ok(run_key
        .delete(RUN_VALUE_NAME)
        .map_err(WindowsError::Delete)?)
}

/// Stops the MCP bridge and deletes the `Run` value.
fn stop_and_remove(
    run_key: &mut impl RunKey,
    background: &mut impl Background,
) -> Result<Removal, AutostartError> {
    let stopped = background.stop().map_err(AutostartError::StopRunning)?;
    remove_from_login(run_key)?;
    Ok(Removal { stopped })
}

/// The `Run` key of the user who runs the program, through the registry API.
#[cfg(windows)]
pub(crate) struct SystemRunKey;

#[cfg(windows)]
impl SystemRunKey {
    const SUBKEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
}

#[cfg(windows)]
impl RunKey for SystemRunKey {
    fn delete(&mut self, name: &str) -> io::Result<bool> {
        use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteKeyValueW};

        use crate::bridge::win32::wide;

        let subkey = wide(Self::SUBKEY);
        let name = wide(name);
        // SAFETY: the strings are NUL-terminated UTF-16 that live for the
        // call.
        let status =
            unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, subkey.as_ptr(), name.as_ptr()) };
        match status {
            ERROR_SUCCESS => Ok(true),
            ERROR_FILE_NOT_FOUND => Ok(false),
            _ => Err(io::Error::from_raw_os_error(status as i32)),
        }
    }
}

/// A `Run` key in memory, for the tests here and those of the tray icon.
#[cfg(test)]
#[derive(Debug, Default)]
pub(crate) struct MemoryRunKey {
    pub(crate) values: std::collections::BTreeMap<String, String>,
}

#[cfg(test)]
impl RunKey for MemoryRunKey {
    fn delete(&mut self, name: &str) -> io::Result<bool> {
        Ok(self.values.remove(name).is_some())
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::fs;

    use super::*;
    use crate::layout;

    /// Records the calls; `running` says if an MCP bridge runs.
    #[derive(Default)]
    struct Recorder {
        calls: Vec<String>,
        running: bool,
        /// The program file at the time of the start.
        started_program: Option<Vec<u8>>,
    }

    impl Background for Recorder {
        fn stop(&mut self) -> io::Result<bool> {
            self.calls.push("stop".to_owned());
            Ok(std::mem::take(&mut self.running))
        }

        fn start(&mut self, program: &Path, arguments: &[OsString]) -> io::Result<()> {
            let arguments: Vec<String> = arguments
                .iter()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect();
            self.calls.push(format!("start {}", arguments.join(" ")));
            self.started_program = Some(fs::read(program)?);
            self.running = true;
            Ok(())
        }
    }

    /// A home folder with a downloaded program.
    struct Fixture {
        home: tempfile::TempDir,
        downloaded: std::path::PathBuf,
        config_path: std::path::PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let home = tempfile::tempdir().expect("temp home");
            let downloaded = home.path().join("Downloads").join("archestra.exe");
            fs::create_dir_all(downloaded.parent().expect("parent")).expect("mkdir");
            fs::write(&downloaded, b"new program").expect("write");
            let config_path = layout::bridge_config_path(home.path());
            Self {
                home,
                downloaded,
                config_path,
            }
        }

        fn options(&self) -> super::super::Options<'_> {
            super::super::Options {
                home: self.home.path(),
                current_program: &self.downloaded,
                config_path: &self.config_path,
                #[cfg(unix)]
                search_path: None,
            }
        }
    }

    #[test]
    fn a_start_stops_the_old_bridge_copies_and_starts_with_no_start_at_login() {
        let fixture = Fixture::new();
        let mut run_key = MemoryRunKey::default();
        // The value of an older program, and of another app.
        run_key
            .values
            .insert(RUN_VALUE_NAME.to_owned(), "old".to_owned());
        run_key
            .values
            .insert("Other app".to_owned(), "other.exe".to_owned());
        let mut background = Recorder {
            running: true,
            ..Recorder::default()
        };

        install_and_start(&fixture.options(), &mut run_key, &mut background).expect("start");

        assert_eq!(
            background.calls,
            [
                "stop".to_owned(),
                format!(
                    "start background --config {}",
                    fixture.config_path.display()
                ),
            ]
        );
        assert_eq!(
            background.started_program.as_deref(),
            Some(&b"new program"[..])
        );
        assert_eq!(run_key.values.keys().collect::<Vec<_>>(), ["Other app"]);

        // Again: nothing to delete, and it starts all the same.
        install_and_start(&fixture.options(), &mut run_key, &mut background).expect("again");
        assert!(background.running);
    }

    #[test]
    fn stop_and_remove_stops_and_deletes_the_value() {
        let mut run_key = MemoryRunKey::default();
        run_key.values.insert(
            RUN_VALUE_NAME.to_owned(),
            "\"C:\\a.exe\" bridge start".to_owned(),
        );
        run_key
            .values
            .insert("Other app".to_owned(), "other.exe".to_owned());
        let mut background = Recorder {
            running: true,
            ..Recorder::default()
        };

        let removal = stop_and_remove(&mut run_key, &mut background).expect("stop");

        assert_eq!(removal, Removal { stopped: true });
        // The value of a different program stays.
        assert_eq!(run_key.values.keys().collect::<Vec<_>>(), ["Other app"]);

        let again = stop_and_remove(&mut run_key, &mut background).expect("stop again");
        assert_eq!(again, Removal { stopped: false });
    }
}
