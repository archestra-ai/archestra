//! How another run of the program reaches the tray icon that runs: one line
//! to it, and `ok` back.
//!
//! - `archestra link` hands it a link that the OS gave;
//! - a double-click that set up the computer tells it of the setup (a
//!   tray icon of an earlier version shows a notification for it; this
//!   one shows none);
//! - `archestra uninstall` asks it to quit.
//!
//! Windows: a named pipe that takes no remote client. Its name has a random
//! part and is in `~/.archestra/tray/tray.address`, which only the user
//! reads. Other systems: the socket `~/.archestra/tray/tray.sock`, in the
//! private folder of the tray icon.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::time::Duration;

use crate::layout;

/// What the tray icon is asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Message {
    /// An `archestra://` link to follow.
    Link(String),
    /// A setup ended. A tray icon of an earlier version shows a
    /// notification for it; this one shows none.
    SetUp,
    /// A person started the tray icon again while it runs. A tray icon of
    /// an earlier version says where it is; this one shows nothing.
    Show,
    Quit,
}

impl Message {
    fn line(&self) -> String {
        match self {
            Self::Link(link) => format!("link {link}"),
            Self::SetUp => "set-up".to_owned(),
            Self::Show => "show".to_owned(),
            Self::Quit => "quit".to_owned(),
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    fn parse(line: &str) -> Option<Self> {
        match line.trim_end_matches(['\r', '\n']) {
            "set-up" => Some(Self::SetUp),
            "show" => Some(Self::Show),
            "quit" => Some(Self::Quit),
            line => line
                .strip_prefix("link ")
                .filter(|link| !link.is_empty())
                .map(|link| Self::Link(link.to_owned())),
        }
    }
}

const REPLY: &str = "ok";
/// The longest line, in bytes: a link has at most 2048 characters.
const MAX_LINE: u64 = 16 * 1024;
/// How long a run waits for the tray icon.
const WAIT: Duration = Duration::from_secs(5);

/// Gives the tray icon that runs a message. An error: none runs, or it did
/// not take it.
pub fn send(home: &Path, message: &Message) -> io::Result<()> {
    let line = message.line();
    if line.contains(['\r', '\n']) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "a message is one line",
        ));
    }
    let mut stream = connect(home)?;
    stream.write_all(format!("{line}\n").as_bytes())?;
    stream.flush()?;
    let mut reply = String::new();
    BufReader::new(stream.take(MAX_LINE)).read_line(&mut reply)?;
    if reply.trim_end() == REPLY {
        Ok(())
    } else {
        Err(io::Error::other("the tray icon did not take the message"))
    }
}

/// Reads one message from a run that connected, and answers it.
#[cfg_attr(not(windows), allow(dead_code))]
fn take(stream: &mut (impl Read + Write)) -> io::Result<Option<Message>> {
    let mut line = String::new();
    BufReader::new(Read::by_ref(stream).take(MAX_LINE)).read_line(&mut line)?;
    let message = Message::parse(&line);
    let reply = if message.is_some() { REPLY } else { "no" };
    stream.write_all(format!("{reply}\n").as_bytes())?;
    stream.flush()?;
    Ok(message)
}

#[cfg(unix)]
fn connect(home: &Path) -> io::Result<std::os::unix::net::UnixStream> {
    let stream = std::os::unix::net::UnixStream::connect(layout::tray_socket_path(home))?;
    stream.set_read_timeout(Some(WAIT))?;
    stream.set_write_timeout(Some(WAIT))?;
    Ok(stream)
}

/// Where the tray icon takes messages. Make it while holding the lock of
/// the tray icon: it replaces what a tray icon before it left.
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Listener {
    #[cfg(unix)]
    socket: std::os::unix::net::UnixListener,
    #[cfg(windows)]
    pipe: windows::Pipe,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Listener {
    pub fn bind(home: &Path) -> io::Result<Self> {
        super::instance::make_folder(&layout::tray_dir(home))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let path = layout::tray_socket_path(home);
            match std::fs::remove_file(&path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
            let socket = std::os::unix::net::UnixListener::bind(&path)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
            Ok(Self { socket })
        }
        #[cfg(windows)]
        {
            Ok(Self {
                pipe: windows::Pipe::create(home)?,
            })
        }
    }

    /// Waits for the next message. A run that sends nothing that can be
    /// read is answered `no` and does not end the wait.
    pub fn next(&mut self) -> io::Result<Message> {
        loop {
            #[cfg(unix)]
            let taken = {
                let (mut stream, _) = self.socket.accept()?;
                stream.set_read_timeout(Some(WAIT))?;
                stream.set_write_timeout(Some(WAIT))?;
                take(&mut stream)
            };
            #[cfg(windows)]
            let taken = {
                let mut stream = self.pipe.accept()?;
                take(&mut stream)
            };
            match taken {
                Ok(Some(message)) => return Ok(message),
                Ok(None) => tracing::debug!("a run sent the tray icon no message it knows"),
                Err(error) => tracing::debug!(%error, "a run did not finish its message"),
            }
        }
    }
}

#[cfg(windows)]
fn connect(home: &Path) -> io::Result<std::fs::File> {
    windows::connect(home)
}

#[cfg(windows)]
mod windows {
    use std::fs::File;
    use std::io;
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
    use std::path::Path;
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{
        ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS,
        PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};

    use super::WAIT;
    use crate::bridge::wait::wait_until;
    use crate::bridge::win32::wide;
    use crate::layout;

    const PREFIX: &str = r"\\.\pipe\archestra-tray-";
    const BUFFER: u32 = 4096;

    /// The pipe of the tray icon: always one instance that waits for the
    /// next run.
    pub(super) struct Pipe {
        name: Vec<u16>,
        waiting: OwnedHandle,
    }

    impl Pipe {
        pub(super) fn create(home: &Path) -> io::Result<Self> {
            let name = format!("{PREFIX}{:016x}", fastrand::u64(..));
            let wide_name = wide(&name);
            let waiting = instance(&wide_name, true)?;
            crate::connect::files::write_private(
                &layout::tray_address_path(home),
                name.as_bytes(),
            )?;
            Ok(Self {
                name: wide_name,
                waiting,
            })
        }

        /// Waits for a run to connect, and gives its stream. The next
        /// instance waits before this one is read, so that a run never finds
        /// none.
        pub(super) fn accept(&mut self) -> io::Result<File> {
            // SAFETY: the handle is a pipe instance of this process; no
            // overlapped I/O: the call blocks until a run connects.
            let connected =
                unsafe { ConnectNamedPipe(raw(&self.waiting), std::ptr::null_mut()) } != 0;
            if !connected {
                let error = io::Error::last_os_error();
                // The run connected between the instance and the call.
                if error.raw_os_error() != Some(ERROR_PIPE_CONNECTED as i32) {
                    return Err(error);
                }
            }
            let next = instance(&self.name, false)?;
            Ok(File::from(std::mem::replace(&mut self.waiting, next)))
        }
    }

    fn raw(handle: &OwnedHandle) -> windows_sys::Win32::Foundation::HANDLE {
        use std::os::windows::io::AsRawHandle;
        handle.as_raw_handle()
    }

    /// One instance of the pipe. `first`: no other process may hold the
    /// name already.
    fn instance(name: &[u16], first: bool) -> io::Result<OwnedHandle> {
        let first = if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
        // SAFETY: the name is a NUL-terminated UTF-16 string that lives for
        // the call; no security attributes: the default one of the user.
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX | first,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                BUFFER,
                BUFFER,
                0,
                std::ptr::null(),
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a valid handle that nothing else owns.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    /// Opens the pipe of the tray icon that runs.
    pub(super) fn connect(home: &Path) -> io::Result<File> {
        let name = std::fs::read_to_string(layout::tray_address_path(home))?;
        let name = name.trim();
        if !name.starts_with(PREFIX) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the address of the tray icon is not a pipe of it",
            ));
        }
        // The tray icon may bring its dialog to the front: this run has the
        // right that a click gave, and passes it on.
        // SAFETY: plain call.
        unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        let opened = wait_until(
            WAIT,
            Duration::from_millis(50),
            || match std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(name)
            {
                Ok(file) => Ok(Some(file)),
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => Ok(None),
                Err(error) => Err(error),
            },
        )?;
        opened.ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "the tray icon is busy"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_one_line_and_back() {
        for message in [
            Message::Link("archestra://connect?url=https%3A%2F%2Fa.example.com".to_owned()),
            Message::SetUp,
            Message::Show,
            Message::Quit,
        ] {
            assert_eq!(
                Message::parse(&format!("{}\n", message.line())),
                Some(message)
            );
        }
        assert_eq!(Message::parse("link \n"), None);
        assert_eq!(Message::parse("open the door\n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_running_tray_icon_takes_what_other_runs_send() {
        let home = tempfile::tempdir().expect("home");
        let mut listener = Listener::bind(home.path()).expect("bind");
        let taken = std::thread::spawn(move || {
            (0..4)
                .map(|_| listener.next().expect("a message"))
                .collect::<Vec<_>>()
        });

        // A run that sends no message it knows does not stop it.
        let mut stray =
            std::os::unix::net::UnixStream::connect(layout::tray_socket_path(home.path()))
                .expect("connect");
        stray.write_all(b"hello\n").expect("write");
        let mut reply = String::new();
        BufReader::new(stray).read_line(&mut reply).expect("reply");
        assert_eq!(reply, "no\n");

        let link = "archestra://disconnect?app=codex".to_owned();
        send(home.path(), &Message::Link(link.clone())).expect("the link");
        send(home.path(), &Message::SetUp).expect("the setup");
        send(home.path(), &Message::Show).expect("the show");
        send(home.path(), &Message::Quit).expect("the quit");
        assert_eq!(
            taken.join().expect("the listener"),
            [
                Message::Link(link),
                Message::SetUp,
                Message::Show,
                Message::Quit
            ]
        );
        assert!(
            send(home.path(), &Message::Link("a\nb".to_owned())).is_err(),
            "a link of two lines"
        );
    }

    #[test]
    fn with_no_tray_icon_a_message_goes_nowhere() {
        let home = tempfile::tempdir().expect("home");
        assert!(send(home.path(), &Message::Quit).is_err());
    }
}
