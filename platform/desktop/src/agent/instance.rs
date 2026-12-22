//! The agent, `archestra` in the background, on Windows and on Linux with
//! no systemd: one at a time, and a stop finds it. launchd and systemd know
//! their job by themselves.
//!
//! The agent holds a lock on `~/.archestra/agent/agent.lock` while it runs
//! and writes its process id to `agent.pid`. The OS frees the lock when the
//! process ends, in any way. So:
//!
//! - A held lock means that the agent runs, and the process id is the one
//!   of that agent, not of a later process that got the same number. An old
//!   pid file of a process that ended is never used.
//! - A second agent does not get the lock, and ends.
//!
//! [`stop_running`] asks the agent to stop and waits until the lock is free:
//! on Linux with SIGTERM, on Windows with the named event
//! `Local\ArchestraAgentStop` that the agent waits for. Both are normal
//! ends: the agent stops the MCP servers of its MCP bridge. An agent on
//! Windows that does not stop in time is terminated; its job objects then
//! end the MCP servers. It stops the agent of an older program too, which
//! kept its files in the folder of the MCP bridge and waits for
//! `Local\ArchestraMcpBridgeStop`.

use std::fs::{self, File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use crate::bridge::files;
use crate::bridge::wait::wait_until;
use crate::layout;

/// How often [`stop_running`] and [`running_pid`] look at the lock.
const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// The tries of [`InstanceLock::acquire`] when the lock is held.
const ACQUIRE_TRIES: u32 = 5;
const ACQUIRE_PAUSE: Duration = Duration::from_millis(60);
/// How long [`running_pid`] waits for the process id of a new holder.
const PID_WAIT: Duration = Duration::from_secs(1);

/// Where an agent keeps its lock and its process id: the agent of this
/// program, or the one of an older program, which kept them in the folder
/// of the MCP bridge and waits for another stop event on Windows.
#[derive(Debug, Clone)]
struct Place {
    lock_path: PathBuf,
    pid_path: PathBuf,
    #[cfg_attr(not(windows), allow(dead_code))]
    stop_event: &'static str,
}

impl Place {
    fn agent(home: &Path) -> Self {
        Self {
            lock_path: layout::agent_lock_path(home),
            pid_path: layout::agent_pid_path(home),
            stop_event: r"Local\ArchestraAgentStop",
        }
    }

    fn of_an_older_program(home: &Path) -> Self {
        Self {
            lock_path: layout::bridge_lock_path(home),
            pid_path: layout::bridge_pid_path(home),
            stop_event: r"Local\ArchestraMcpBridgeStop",
        }
    }
}

/// The lock of the agent. The agent holds it for as long as it runs.
#[derive(Debug)]
pub struct InstanceLock {
    _file: File,
}

impl InstanceLock {
    /// Takes the lock and writes the process id of this process. `None`: a
    /// different MCP bridge in the background has it.
    pub fn acquire(home: &Path) -> io::Result<Option<Self>> {
        let place = Place::agent(home);
        let lock_path = place.lock_path;
        if let Some(parent) = lock_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = open_lock_file(&lock_path, true)?;
        // [`is_running`] holds the lock for a moment when it looks: a few
        // tries, so that a look is not taken for a running MCP bridge.
        let mut tries = 0;
        loop {
            match file.try_lock() {
                Ok(()) => break,
                Err(TryLockError::WouldBlock) if tries < ACQUIRE_TRIES => {
                    tries += 1;
                    std::thread::sleep(ACQUIRE_PAUSE);
                }
                Err(TryLockError::WouldBlock) => return Ok(None),
                Err(TryLockError::Error(error)) => return Err(error),
            }
        }
        // In one step: a reader never sees a half-written id.
        files::replace_file(&place.pid_path, |temporary| {
            fs::write(temporary, std::process::id().to_string())
        })?;
        Ok(Some(Self { _file: file }))
    }
}

/// `true` while the agent holds the lock.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn is_running(home: &Path) -> io::Result<bool> {
    held(&Place::agent(home))
}

/// `true` while the agent, or an older program's, holds its lock: the
/// status of the agent counts an older one that still runs.
#[cfg_attr(not(any(target_os = "linux", windows)), allow(dead_code))]
pub fn any_running(home: &Path) -> io::Result<bool> {
    Ok(held(&Place::agent(home))? || held(&Place::of_an_older_program(home))?)
}

/// `true` while an agent holds the lock of `place`.
fn held(place: &Place) -> io::Result<bool> {
    let file = match open_lock_file(&place.lock_path, false) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(error),
    };
    match file.try_lock() {
        // Nobody holds it. Dropping the file frees it again.
        Ok(()) => Ok(false),
        Err(TryLockError::WouldBlock) => Ok(true),
        Err(TryLockError::Error(error)) => Err(error),
    }
}

/// The process id of the MCP bridge in the background. `None`: none runs.
///
/// The MCP bridge writes its id (with a rename) just after it takes the lock.
/// A look in that short time finds no file and waits a moment for it. It can
/// also find the id of the MCP bridge before it: that window is the time of
/// one file write, and an id that no process has gets no signal.
fn running_pid(place: &Place) -> io::Result<Option<u32>> {
    let pid_path = &place.pid_path;
    // The value of the wait: `None` when no MCP bridge runs, else its id.
    let found = wait_until(PID_WAIT, POLL_INTERVAL, || -> io::Result<_> {
        if !held(place)? {
            return Ok(Some(None));
        }
        let pid = fs::read_to_string(pid_path)
            .ok()
            .and_then(|text| text.trim().parse::<u32>().ok());
        Ok(pid.map(Some))
    })?;
    found.ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidData,
            "the MCP bridge holds the lock but wrote no process id",
        )
    })
}

/// Stops the agent, and the one of an older program, and waits until they
/// ended. `false`: none ran.
pub fn stop_running(home: &Path, timeout: Duration) -> io::Result<bool> {
    let older = stop_at(&Place::of_an_older_program(home), timeout)?;
    let agent = stop_at(&Place::agent(home), timeout)?;
    Ok(older || agent)
}

/// Stops the agent of `place`. `false`: none ran.
fn stop_at(place: &Place, timeout: Duration) -> io::Result<bool> {
    let Some(pid) = running_pid(place)? else {
        return Ok(false);
    };
    ask_to_stop(pid, place)?;
    if wait_until_stopped(place, timeout)? {
        return Ok(true);
    }
    #[cfg(windows)]
    {
        tracing::warn!(pid, "the agent did not stop in time; terminating it");
        windows::terminate(pid)?;
        if wait_until_stopped(place, timeout)? {
            return Ok(true);
        }
    }
    Err(io::Error::new(
        io::ErrorKind::TimedOut,
        format!("archestra in the background (process {pid}) did not stop"),
    ))
}

fn wait_until_stopped(place: &Place, timeout: Duration) -> io::Result<bool> {
    let stopped = wait_until(timeout, POLL_INTERVAL, || -> io::Result<_> {
        Ok((!held(place)?).then_some(()))
    })?;
    Ok(stopped.is_some())
}

fn open_lock_file(path: &Path, create: bool) -> io::Result<File> {
    fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(create)
        .truncate(false)
        .open(path)
}

/// SIGTERM: the MCP bridge stops as with Ctrl-C.
#[cfg(unix)]
fn ask_to_stop(pid: u32, _place: &Place) -> io::Result<()> {
    use rustix::process::{Pid, Signal, kill_process};

    let pid = i32::try_from(pid)
        .ok()
        .and_then(Pid::from_raw)
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "not a process id"))?;
    match kill_process(pid, Signal::TERM) {
        // It ended in the meantime.
        Err(rustix::io::Errno::SRCH) => Ok(()),
        result => result.map_err(io::Error::from),
    }
}

#[cfg(windows)]
fn ask_to_stop(_pid: u32, place: &Place) -> io::Result<()> {
    windows::request_stop(place.stop_event)
}

#[cfg(windows)]
pub use windows::StopRequests;
/// The tray icon ends a tray icon that does not answer in the same way.
#[cfg(windows)]
pub(crate) use windows::terminate;

#[cfg(windows)]
mod windows {
    use std::io;
    use std::os::windows::io::{AsRawHandle, OwnedHandle};

    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{
        CreateEventW, EVENT_MODIFY_STATE, INFINITE, OpenEventW, OpenProcess, PROCESS_TERMINATE,
        ResetEvent, SetEvent, TerminateProcess, WaitForSingleObject,
    };

    use crate::bridge::win32::{owned_handle, wide};

    /// Local: the session of the user who is logged in.
    const STOP_EVENT: &str = r"Local\ArchestraAgentStop";

    /// The stop requests of `archestra bridge stop`, for the MCP bridge in
    /// the background. Make it after [`super::InstanceLock::acquire`].
    #[derive(Debug)]
    pub struct StopRequests {
        event: OwnedHandle,
    }

    impl StopRequests {
        pub fn listen() -> io::Result<Self> {
            let name = wide(STOP_EVENT);
            // SAFETY: no attributes; manual reset, not set; the name is a
            // NUL-terminated UTF-16 string that lives for the call.
            let event =
                owned_handle(unsafe { CreateEventW(std::ptr::null(), 1, 0, name.as_ptr()) })?;
            // This process holds the lock, so an MCP bridge that was asked to
            // stop has ended: its request is old.
            // SAFETY: the handle is a valid event handle.
            unsafe { ResetEvent(event.as_raw_handle()) };
            Ok(Self { event })
        }

        /// Blocks until `archestra bridge stop` asks for a stop.
        pub fn wait(&self) -> io::Result<()> {
            // SAFETY: the handle is a valid event handle for this call.
            match unsafe { WaitForSingleObject(self.event.as_raw_handle(), INFINITE) } {
                WAIT_OBJECT_0 => Ok(()),
                _ => Err(io::Error::last_os_error()),
            }
        }
    }

    pub(super) fn request_stop(event: &str) -> io::Result<()> {
        let name = wide(event);
        // SAFETY: the name is a NUL-terminated UTF-16 string that lives for
        // the call.
        let event = match owned_handle(unsafe { OpenEventW(EVENT_MODIFY_STATE, 0, name.as_ptr()) })
        {
            Ok(event) => event,
            // The MCP bridge ended in the meantime.
            Err(error) if error.raw_os_error() == Some(ERROR_FILE_NOT_FOUND as i32) => {
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        // SAFETY: the handle is a valid event handle with EVENT_MODIFY_STATE.
        if unsafe { SetEvent(event.as_raw_handle()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    /// Ends the process at once. Its job objects close, so its MCP servers
    /// end as well.
    pub(crate) fn terminate(pid: u32) -> io::Result<()> {
        // SAFETY: plain call; a null handle is the failure.
        let process = owned_handle(unsafe { OpenProcess(PROCESS_TERMINATE, 0, pid) })?;
        // SAFETY: the handle is a valid process handle with PROCESS_TERMINATE.
        if unsafe { TerminateProcess(process.as_raw_handle(), 1) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_holder_at_a_time_and_its_pid() {
        let home = tempfile::tempdir().expect("temp home");
        assert_eq!(running_pid(&Place::agent(home.path())).expect("look"), None);

        let lock = InstanceLock::acquire(home.path())
            .expect("acquire")
            .expect("free");
        assert!(
            InstanceLock::acquire(home.path())
                .expect("acquire again")
                .is_none(),
            "a second MCP bridge does not get the lock"
        );
        assert_eq!(
            running_pid(&Place::agent(home.path())).expect("look"),
            Some(std::process::id())
        );

        drop(lock);
        // A process that a parallel test forks holds a copy of the lock until
        // its `exec`: wait for that short time.
        assert!(
            wait_until_stopped(&Place::agent(home.path()), Duration::from_secs(10)).expect("wait")
        );
        assert!(
            InstanceLock::acquire(home.path())
                .expect("acquire after the end")
                .is_some()
        );
    }

    #[test]
    fn an_old_pid_file_with_no_lock_is_not_a_running_bridge() {
        let home = tempfile::tempdir().expect("temp home");
        let lock = InstanceLock::acquire(home.path())
            .expect("acquire")
            .expect("free");
        drop(lock);
        assert!(
            wait_until_stopped(&Place::agent(home.path()), Duration::from_secs(10)).expect("wait")
        );
        // A process id that no process has.
        fs::write(layout::agent_pid_path(home.path()), "999999999").expect("write");

        // Each look takes the lock for a moment, and a process that another
        // test starts in that moment holds it until its `exec`: look again
        // for that short time.
        let place = Place::agent(home.path());
        let none_runs = wait_until(Duration::from_secs(10), POLL_INTERVAL, || {
            let none = running_pid(&place).is_ok_and(|pid| pid.is_none())
                && stop_running(home.path(), Duration::from_secs(1)).is_ok_and(|ran| !ran);
            Ok::<_, io::Error>(none.then_some(()))
        })
        .expect("look");
        assert!(none_runs.is_some(), "the id of the file is no agent");
    }

    /// A process that holds the lock as the MCP bridge does, and ends at
    /// SIGTERM.
    #[cfg(unix)]
    #[test]
    fn stop_running_ends_the_holder_with_sigterm() {
        // The agent, and the one of an older program.
        for older in [false, true] {
            let home = tempfile::tempdir().expect("temp home");
            let place = if older {
                Place::of_an_older_program(home.path())
            } else {
                Place::agent(home.path())
            };
            fs::create_dir_all(place.lock_path.parent().expect("parent")).expect("mkdir");
            let holder = r#"
import fcntl, os, sys, time
lock = open(sys.argv[1], "a")
fcntl.flock(lock, fcntl.LOCK_EX)
with open(sys.argv[2], "w") as pid_file:
    pid_file.write(str(os.getpid()))
while True:
    time.sleep(1)
"#;
            let mut child = std::process::Command::new("python3")
                .args(["-c", holder])
                .arg(&place.lock_path)
                .arg(&place.pid_path)
                .spawn()
                .expect("python3 starts");
            let held = wait_until(
                Duration::from_secs(30),
                Duration::from_millis(20),
                || -> io::Result<_> {
                    Ok((running_pid(&place)? == Some(child.id())).then_some(()))
                },
            );
            assert_eq!(held.expect("look"), Some(()), "the holder took the lock");

            assert!(stop_running(home.path(), Duration::from_secs(30)).expect("stop"));
            assert_eq!(running_pid(&place).expect("look"), None);
            let status = child.wait().expect("wait");
            assert!(!status.success(), "ended by the signal: {status:?}");
        }
    }
}
