//! The pseudo-terminal on Linux and macOS.

use std::io;
use std::os::fd::OwnedFd;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};

use rustix::event::{PollFd, PollFlags, Timespec, poll};
use rustix::fs::{Mode, OFlags};
use rustix::io::{FdFlags, fcntl_setfd};
use rustix::pty::{OpenptFlags, grantpt, openpt, ptsname, unlockpt};
use rustix::termios::{LocalModes, OptionalActions, Winsize, tcgetattr, tcsetattr, tcsetwinsize};

use super::{COLUMNS, ROWS, Running, send_lines};
use crate::connect::command::CommandEnv;

/// A command in its terminal. Dropping it ends the command if it still
/// runs, and the reading of its terminal.
pub(super) struct InTerminal {
    child: Child,
    done: bool,
    stop: Arc<AtomicBool>,
}

/// Starts `program` in a new pseudo-terminal.
pub(super) fn start(
    program: &Path,
    args: &[String],
    env: &CommandEnv,
) -> io::Result<(InTerminal, Receiver<String>)> {
    let (main, replica) = open()?;
    let mut command = Command::new(program);
    command
        .args(args)
        .stdin(Stdio::from(replica.try_clone()?))
        .stdout(Stdio::from(replica.try_clone()?))
        .stderr(Stdio::from(replica));
    if let Some(path) = &env.path {
        command.env("PATH", path);
    }
    for name in &env.remove {
        command.env_remove(name);
    }
    for (name, value) in &env.set {
        command.env(name, value);
    }
    // SAFETY: the closure runs in the child between fork and exec, after its
    // three streams are the terminal, and makes only system calls.
    unsafe {
        command.pre_exec(|| {
            // A session of its own.
            rustix::process::setsid()?;
            // Linux: the end of this program ends it (SIGTERM), and the
            // terminal is not its controlling terminal. A session leader
            // that has one hangs up its process group when it ends, and
            // Claude Code starts the browser of its sign-in in that group:
            // the browser would close right after the sign-in.
            #[cfg(target_os = "linux")]
            rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::TERM))?;
            // macOS has no such signal: there the terminal is its
            // controlling terminal, so that the end of this program, which
            // closes the main side, hangs it up (SIGHUP). A browser there
            // opens through the system (`open`), outside its group.
            #[cfg(not(target_os = "linux"))]
            rustix::process::ioctl_tiocsctty(rustix::stdio::stdin())?;
            Ok(())
        });
    }
    let child = command.spawn()?;
    // The copies of the terminal that the command got: only its own are
    // left, so that the reading ends with it.
    drop(command);

    let (sender, lines) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let reading = Arc::clone(&stop);
    std::thread::Builder::new()
        .name("pseudo-terminal".to_owned())
        .spawn(move || {
            let read = |buffer: &mut [u8]| -> io::Result<Option<usize>> {
                let mut fds = [PollFd::new(&main, PollFlags::IN)];
                let wait = Timespec {
                    tv_sec: 0,
                    tv_nsec: 100_000_000,
                };
                // macOS's poll does not take devices: it answers at once
                // (POLLNVAL, or an error), and there the read waits.
                if matches!(poll(&mut fds, Some(&wait)), Ok(0)) {
                    return Ok(None);
                }
                // Linux says EIO once the command and every process it
                // started have let the terminal go; macOS says 0.
                Ok(Some(rustix::io::read(&main, buffer)?))
            };
            send_lines(read, &sender, &reading);
        })?;
    Ok((
        InTerminal {
            child,
            done: false,
            stop,
        },
        lines,
    ))
}

/// A pseudo-terminal pair: the side this program reads, and the side the
/// command gets. Neither becomes the controlling terminal of this program,
/// and no other command that this program starts gets a copy.
fn open() -> io::Result<(OwnedFd, OwnedFd)> {
    #[cfg(target_os = "linux")]
    let main = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY | OpenptFlags::CLOEXEC)?;
    #[cfg(not(target_os = "linux"))]
    let main = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY)?;
    fcntl_setfd(&main, FdFlags::CLOEXEC)?;
    grantpt(&main)?;
    unlockpt(&main)?;
    let name = ptsname(&main, Vec::new())?;
    let replica = rustix::fs::open(
        name.as_c_str(),
        OFlags::RDWR | OFlags::NOCTTY | OFlags::CLOEXEC,
        Mode::empty(),
    )?;
    // Nothing is typed into it, so nothing comes back as echo.
    let mut modes = tcgetattr(&replica)?;
    modes
        .local_modes
        .remove(LocalModes::ECHO | LocalModes::ECHONL);
    tcsetattr(&replica, OptionalActions::Now, &modes)?;
    tcsetwinsize(
        &replica,
        Winsize {
            ws_row: ROWS,
            ws_col: COLUMNS,
            ws_xpixel: 0,
            ws_ypixel: 0,
        },
    )?;
    Ok((main, replica))
}

impl Running for InTerminal {
    fn ended(&mut self) -> io::Result<Option<bool>> {
        let status = self.child.try_wait()?;
        self.done = status.is_some();
        Ok(status.map(|status| status.success()))
    }

    fn end(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.done = true;
    }

    fn close(&mut self) {}
}

impl Drop for InTerminal {
    fn drop(&mut self) {
        if !self.done {
            self.end();
        }
        self.stop.store(true, Ordering::Relaxed);
    }
}
