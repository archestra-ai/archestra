//! A local channel between two processes of the program of one user: the
//! tray icon takes the messages of other runs on it
//! ([`crate::tray::handover`]), and the agent answers the tray icon on it
//! ([`crate::agent::api`]).
//!
//! - Unix: a socket of mode 0600 in a folder of mode 0700 that only the user
//!   reads.
//! - Windows: a named pipe that takes no remote client. Its name has a
//!   random part and is in a file that only the user reads.
//!
//! Each side reads and writes lines; what a line means is the business of
//! its caller.

use std::io;
#[cfg(unix)]
use std::path::Path;
use std::path::PathBuf;
use std::time::Duration;

/// Where one listener takes connections.
#[derive(Debug, Clone)]
pub(crate) struct Endpoint {
    /// Unix: the socket.
    #[cfg_attr(windows, allow(dead_code))]
    pub socket: PathBuf,
    /// Windows: the file with the name of the pipe.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub address: PathBuf,
    /// Windows: the start of the name of the pipe.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub pipe_prefix: &'static str,
    /// Windows: the listener may bring a window to the front, with the
    /// right that a click gave the connecting run.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub foreground: bool,
}

/// The stream of one connection.
#[cfg(unix)]
pub(crate) type Stream = std::os::unix::net::UnixStream;
#[cfg(windows)]
pub(crate) type Stream = std::fs::File;

/// Connects to the listener of `endpoint`, with `wait` for each read and
/// write. An error: no listener runs there.
pub(crate) fn connect(endpoint: &Endpoint, wait: Duration) -> io::Result<Stream> {
    #[cfg(unix)]
    {
        let stream = std::os::unix::net::UnixStream::connect(&endpoint.socket)?;
        stream.set_read_timeout(Some(wait))?;
        stream.set_write_timeout(Some(wait))?;
        Ok(stream)
    }
    #[cfg(windows)]
    {
        windows::connect(endpoint, wait)
    }
}

/// Where one process takes connections. Make it while holding the lock of
/// that process: it replaces what a process before it left.
#[cfg_attr(not(any(unix, windows)), allow(dead_code))]
pub(crate) struct Listener {
    #[cfg(unix)]
    socket: std::os::unix::net::UnixListener,
    #[cfg(windows)]
    pipe: windows::Pipe,
    #[cfg(unix)]
    wait: Duration,
}

impl Listener {
    /// Listens at `endpoint`. Each accepted stream has `wait` for each read
    /// and write.
    pub(crate) fn bind(endpoint: &Endpoint, wait: Duration) -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let path = &endpoint.socket;
            if let Some(folder) = path.parent() {
                make_private_folder(folder)?;
            }
            match std::fs::remove_file(path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
            let socket = std::os::unix::net::UnixListener::bind(path)?;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            Ok(Self { socket, wait })
        }
        #[cfg(windows)]
        {
            let _ = wait;
            if let Some(folder) = endpoint.address.parent() {
                std::fs::create_dir_all(folder)?;
            }
            Ok(Self {
                pipe: windows::Pipe::create(endpoint)?,
            })
        }
    }

    /// Waits for the next connection.
    pub(crate) fn accept(&mut self) -> io::Result<Stream> {
        #[cfg(unix)]
        {
            let (stream, _) = self.socket.accept()?;
            stream.set_read_timeout(Some(self.wait))?;
            stream.set_write_timeout(Some(self.wait))?;
            Ok(stream)
        }
        #[cfg(windows)]
        {
            self.pipe.accept()
        }
    }
}

/// A folder that only the user reads (mode 0700).
#[cfg(unix)]
fn make_private_folder(folder: &Path) -> io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)
}

#[cfg(windows)]
mod windows {
    use std::fs::File;
    use std::io;
    use std::os::windows::io::{FromRawHandle, OwnedHandle};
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

    use super::Endpoint;
    use crate::bridge::wait::wait_until;
    use crate::bridge::win32::wide;

    const BUFFER: u32 = 4096;

    /// The pipe of a listener: always one instance that waits for the next
    /// connection.
    pub(super) struct Pipe {
        name: Vec<u16>,
        waiting: OwnedHandle,
    }

    impl Pipe {
        pub(super) fn create(endpoint: &Endpoint) -> io::Result<Self> {
            let name = format!("{}{:016x}", endpoint.pipe_prefix, fastrand::u64(..));
            let wide_name = wide(&name);
            let waiting = instance(&wide_name, true)?;
            crate::connect::files::write_private(&endpoint.address, name.as_bytes())?;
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

    /// Opens the pipe of the listener of `endpoint`.
    pub(super) fn connect(endpoint: &Endpoint, wait: Duration) -> io::Result<File> {
        let name = std::fs::read_to_string(&endpoint.address)?;
        let name = name.trim();
        if !name.starts_with(endpoint.pipe_prefix) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "the address is not a pipe of the program",
            ));
        }
        if endpoint.foreground {
            // The listener may bring its dialog to the front: this run has
            // the right that a click gave, and passes it on.
            // SAFETY: plain call.
            unsafe { AllowSetForegroundWindow(ASFW_ANY) };
        }
        let opened = wait_until(
            wait,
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
        opened.ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "the listener is busy"))
    }
}
