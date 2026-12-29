//! The agent on Windows: the copy of the program in
//! `%USERPROFILE%\.archestra\bin\archestra.exe` that runs as a process of
//! its own ([`super::Background`]), now and at each login with the value
//! `Archestra agent` in the key
//! `HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Run`.
//!
//! [`install_and_start`] stops the agent that runs (a running `.exe` cannot
//! be replaced), copies the program, writes the value and starts the copy
//! as a process of its own: the command in the terminal then ends.
//! [`stop_and_remove`] stops the agent and deletes the value.
//!
//! An older program ran `archestra` in the background with the value
//! `Archestra MCP bridge`: each start, the removal and [`retire_older`]
//! delete it, and the stop of the agent stops its process too.
//!
//! The parts take the home folder, a [`RunKey`] and a [`Background`], so that
//! a test never writes to the real home folder or the registry.

use std::ffi::OsString;
use std::io;
use std::path::Path;

use super::{AutostartError, Background, Removal, background_arguments, install_program};

/// The name of the value of the agent in the `Run` key.
const RUN_VALUE_NAME: &str = "Archestra agent";
/// The name of the value of an older program.
const OLDER_RUN_VALUE_NAME: &str = "Archestra MCP bridge";

#[derive(Debug, thiserror::Error)]
pub enum WindowsError {
    #[error("cannot delete the Run value: {0}")]
    Delete(#[source] io::Error),
    #[error("cannot write the Run value: {0}")]
    Set(#[source] io::Error),
}

/// The values of the `Run` key of the user. [`SystemRunKey`] is the real
/// key; a test gives a recorder. The tray icon deletes the value of an older
/// tray icon through it.
pub(crate) trait RunKey {
    /// `false`: there was no such value.
    fn delete(&mut self, name: &str) -> io::Result<bool>;
    /// Writes the value `name`, in place of the one before.
    fn set(&mut self, name: &str, value: &str) -> io::Result<()>;
}

/// Starts the agent on Windows, now and at each login.
#[cfg(windows)]
pub(super) fn start(options: &super::Options<'_>) -> Result<(), AutostartError> {
    install_and_start(
        options,
        &mut SystemRunKey,
        &mut super::SystemBackground { home: options.home },
    )
}

/// Stops the agent on Windows. It starts again at the next login.
#[cfg(windows)]
pub(super) fn stop(home: &Path) -> Result<bool, AutostartError> {
    use super::Background as _;

    super::SystemBackground { home }
        .stop()
        .map_err(AutostartError::StopRunning)
}

/// Deletes the `Run` value of an older program on Windows. The tray icon
/// calls it at each start.
#[cfg(windows)]
pub(super) fn remove_login(_home: &Path) -> Result<bool, AutostartError> {
    retire_older(&mut SystemRunKey)
}

/// Whether the agent runs on Windows.
#[cfg(windows)]
pub(super) fn status(home: &Path) -> Result<super::Status, AutostartError> {
    let running = crate::agent::instance::any_running(home).unwrap_or(false);
    Ok(super::Status { running })
}

/// Whether the agent of this program runs (an older program's does not
/// count).
#[cfg(windows)]
pub(super) fn agent_runs(home: &Path) -> Result<bool, AutostartError> {
    Ok(crate::agent::instance::is_running(home).unwrap_or(false))
}

/// The agent part of `archestra uninstall` on Windows.
#[cfg(windows)]
pub(super) fn remove(home: &Path) -> Result<Removal, AutostartError> {
    stop_and_remove(&mut SystemRunKey, &mut super::SystemBackground { home })
}

/// Copies the program, writes the `Run` value of the agent and starts the
/// copy as a process of its own. The `Run` value of an older program goes.
fn install_and_start(
    options: &super::Options<'_>,
    run_key: &mut impl RunKey,
    background: &mut impl Background,
) -> Result<(), AutostartError> {
    // The lock of the update first, for the stop, the copy and the start: an
    // update in work leaves the agent that runs as it is.
    let _lock = super::lock_for_copy(options.home)?;
    // Then the stop: the copy cannot replace the program of a running agent,
    // nor of the one of an older program.
    background.stop().map_err(AutostartError::StopRunning)?;
    let program = install_program(options.home, options.current_program)?;
    let arguments = background_arguments(options.config_path);
    // The start at login is not the start now: a `Run` key that a policy
    // keeps from being written leaves the agent running, until the next
    // login.
    if let Err(error) = retire_older(run_key) {
        tracing::warn!(%error, "the Run value of an older program stays");
    }
    if let Err(error) = run_key.set(RUN_VALUE_NAME, &run_value(&program, &arguments)) {
        tracing::warn!(%error, "the agent does not start at login");
    }
    background
        .start(&program, &arguments)
        .map_err(AutostartError::StartBackground)?;
    Ok(())
}

/// The command of the `Run` value: the program in quotes, and each argument
/// in quotes where it has a space.
fn run_value(program: &Path, arguments: &[OsString]) -> String {
    let quoted = |word: &str| {
        if word.contains(' ') || word.is_empty() {
            format!("\"{word}\"")
        } else {
            word.to_owned()
        }
    };
    std::iter::once(format!("\"{}\"", program.display()))
        .chain(
            arguments
                .iter()
                .map(|argument| quoted(&argument.to_string_lossy())),
        )
        .collect::<Vec<_>>()
        .join(" ")
}

/// Deletes the `Run` value of an older program. Its process stops with the
/// agent's ([`crate::agent::instance::stop_running`]). `false`: there was
/// no value.
fn retire_older(run_key: &mut impl RunKey) -> Result<bool, AutostartError> {
    Ok(run_key
        .delete(OLDER_RUN_VALUE_NAME)
        .map_err(WindowsError::Delete)?)
}

/// Stops the agent and deletes its `Run` value, and the one of an older
/// program.
fn stop_and_remove(
    run_key: &mut impl RunKey,
    background: &mut impl Background,
) -> Result<Removal, AutostartError> {
    let stopped = background.stop().map_err(AutostartError::StopRunning)?;
    run_key
        .delete(RUN_VALUE_NAME)
        .map_err(WindowsError::Delete)?;
    retire_older(run_key)?;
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

    fn set(&mut self, name: &str, value: &str) -> io::Result<()> {
        use windows_sys::Win32::Foundation::ERROR_SUCCESS;
        use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RegSetKeyValueW};

        use crate::bridge::win32::wide;

        let subkey = wide(Self::SUBKEY);
        let name = wide(name);
        let data = wide(value);
        let len = u32::try_from(data.len() * 2)
            .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "the value is too long"))?;
        // SAFETY: the strings are NUL-terminated UTF-16 that live for the
        // call, and `len` is the size of `data` in bytes, its NUL included.
        let status = unsafe {
            RegSetKeyValueW(
                HKEY_CURRENT_USER,
                subkey.as_ptr(),
                name.as_ptr(),
                REG_SZ,
                data.as_ptr().cast(),
                len,
            )
        };
        if status == ERROR_SUCCESS {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(status as i32))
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

    fn set(&mut self, name: &str, value: &str) -> io::Result<()> {
        self.values.insert(name.to_owned(), value.to_owned());
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::ffi::OsString;
    use std::fs;

    use super::*;

    /// Records the calls; `running` says if an agent runs.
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
    }

    impl Fixture {
        fn new() -> Self {
            let home = tempfile::tempdir().expect("temp home");
            let downloaded = home.path().join("Downloads").join("archestra.exe");
            fs::create_dir_all(downloaded.parent().expect("parent")).expect("mkdir");
            fs::write(&downloaded, b"new program").expect("write");
            Self { home, downloaded }
        }

        fn options(&self) -> super::super::Options<'_> {
            super::super::Options {
                home: self.home.path(),
                current_program: &self.downloaded,
                config_path: None,
                #[cfg(unix)]
                search_path: None,
            }
        }
    }

    #[test]
    fn a_start_stops_the_agent_copies_writes_the_run_value_and_starts() {
        let fixture = Fixture::new();
        let mut run_key = MemoryRunKey::default();
        // The value of an older program, and of another app.
        run_key
            .values
            .insert(OLDER_RUN_VALUE_NAME.to_owned(), "old".to_owned());
        run_key
            .values
            .insert("Other app".to_owned(), "other.exe".to_owned());
        let mut background = Recorder {
            running: true,
            ..Recorder::default()
        };

        install_and_start(&fixture.options(), &mut run_key, &mut background).expect("start");

        assert_eq!(background.calls, ["stop", "start background"]);
        assert_eq!(
            background.started_program.as_deref(),
            Some(&b"new program"[..])
        );
        let program = crate::layout::program_path(fixture.home.path());
        assert_eq!(
            run_key.values.get(RUN_VALUE_NAME).map(String::as_str),
            Some(format!("\"{}\" background", program.display()).as_str())
        );
        assert!(!run_key.values.contains_key(OLDER_RUN_VALUE_NAME));
        assert!(run_key.values.contains_key("Other app"));

        // Again: the same value, and it starts all the same.
        install_and_start(&fixture.options(), &mut run_key, &mut background).expect("again");
        assert!(background.running);
    }

    #[test]
    fn a_pinned_config_of_the_mcp_bridge_is_named_in_quotes() {
        let fixture = Fixture::new();
        let pinned = fixture.home.path().join("My Configs").join("other.yaml");
        let options = super::super::Options {
            config_path: Some(&pinned),
            ..fixture.options()
        };
        let mut run_key = MemoryRunKey::default();
        install_and_start(&options, &mut run_key, &mut Recorder::default()).expect("start");
        let value = run_key.values.get(RUN_VALUE_NAME).expect("the value");
        assert!(
            value.ends_with(&format!(" background --config \"{}\"", pinned.display())),
            "{value}"
        );
    }

    #[test]
    fn stop_and_remove_stops_and_deletes_the_values() {
        let mut run_key = MemoryRunKey::default();
        run_key.values.insert(
            RUN_VALUE_NAME.to_owned(),
            "\"C:\\a.exe\" background".to_owned(),
        );
        run_key
            .values
            .insert(OLDER_RUN_VALUE_NAME.to_owned(), "old".to_owned());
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
