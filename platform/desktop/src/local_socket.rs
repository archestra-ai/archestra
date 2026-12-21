//! A local channel between two processes of the program of one user: the
//! tray icon takes the messages of other runs on it
//! ([`crate::tray::handover`]), and the agent answers the tray icon on it
//! ([`crate::agent::api`]).
//!
//! - Unix: a socket of mode 0600 in a folder that only the user reads (its
//!   mode is made 0700).
//! - Windows: a named pipe that takes no remote client and that only the
//!   user opens. Its name has a random part and is in a file that only the
//!   user reads. A run that connects checks that a process of this user
//!   listens there: the name is free again when its listener ended.
//!
//! One process listens at an endpoint at a time: it holds the lock file
//! beside it (`<socket>.lock`, on Windows `<address>.lock`) for as long as
//! it listens. Each read and each write of a connection waits for a time
//! that its side gives, on both systems: a run that connects and says
//! nothing holds no one.
//!
//! Each side reads and writes lines; what a line means is the business of
//! its caller.

use std::fs::{File, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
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
pub(crate) type Stream = windows::PipeStream;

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

/// Where one process takes connections. It holds the lock of the endpoint
/// for as long as it lives, so a second listener there is refused, and what
/// a process before it left (a socket that no one listens on) is replaced.
#[cfg_attr(not(any(unix, windows)), allow(dead_code))]
pub(crate) struct Listener {
    #[cfg(unix)]
    socket: std::os::unix::net::UnixListener,
    #[cfg(windows)]
    pipe: windows::Pipe,
    wait: Duration,
    /// Held while this process listens.
    _lock: File,
}

impl Listener {
    /// Listens at `endpoint`. Each accepted stream has `wait` for each read
    /// and write. [`io::ErrorKind::AddrInUse`]: another process listens
    /// there.
    pub(crate) fn bind(endpoint: &Endpoint, wait: Duration) -> io::Result<Self> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;

            let path = &endpoint.socket;
            if let Some(folder) = path.parent() {
                make_private_folder(folder)?;
            }
            let lock = lock_beside(path)?;
            // No listener holds the lock: a socket that is there is what a
            // process before this one left.
            match std::fs::remove_file(path) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => return Err(error),
                _ => {}
            }
            let socket = std::os::unix::net::UnixListener::bind(path)?;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
            Ok(Self {
                socket,
                wait,
                _lock: lock,
            })
        }
        #[cfg(windows)]
        {
            if let Some(folder) = endpoint.address.parent() {
                std::fs::create_dir_all(folder)?;
            }
            let lock = lock_beside(&endpoint.address)?;
            Ok(Self {
                pipe: windows::Pipe::create(endpoint)?,
                wait,
                _lock: lock,
            })
        }
    }

    /// Waits for the next connection.
    pub(crate) fn accept(&mut self) -> io::Result<Stream> {
        #[cfg(unix)]
        loop {
            let (stream, _) = self.socket.accept()?;
            // A run that left already: macOS gives its stream no timeouts.
            // The next run is taken.
            if stream.set_read_timeout(Some(self.wait)).is_ok()
                && stream.set_write_timeout(Some(self.wait)).is_ok()
            {
                return Ok(stream);
            }
        }
        #[cfg(windows)]
        {
            self.pipe.accept(self.wait)
        }
    }
}

/// How long [`Listener::bind`] waits for the lock of a listener that is
/// ending: a tray icon that starts again takes the place of the one before
/// it, which lets go of the lock when its process ends.
const LOCK_WAIT: Duration = Duration::from_secs(2);

/// Takes the lock file beside `path` (`<path>.lock`), which the listener
/// there holds. The OS frees it when the process ends, in any way.
fn lock_beside(path: &Path) -> io::Result<File> {
    let mut name = path.as_os_str().to_owned();
    name.push(".lock");
    let file = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(PathBuf::from(name))?;
    let until = std::time::Instant::now() + LOCK_WAIT;
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(file),
            Err(TryLockError::WouldBlock) if std::time::Instant::now() < until => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(io::Error::new(
                    io::ErrorKind::AddrInUse,
                    "another process listens there",
                ));
            }
            Err(TryLockError::Error(error)) => return Err(error),
        }
    }
}

/// A folder that only the user reads (mode 0700). One that is there with
/// another mode gets this one: the socket in it is open to its mode for a
/// moment, between its bind and its own mode.
#[cfg(unix)]
fn make_private_folder(folder: &Path) -> io::Result<()> {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    std::fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(folder)?;
    if std::fs::metadata(folder)?.permissions().mode() & 0o077 != 0
        && let Err(error) = std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o700))
    {
        // The socket still gets its own mode.
        tracing::warn!(%error, folder = %folder.display(), "the folder of a local channel stays open to others");
    }
    Ok(())
}

#[cfg(windows)]
mod windows {
    use std::io::{self, Read, Write};
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::time::Duration;

    use windows_sys::Win32::Foundation::{
        ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
        HANDLE, INVALID_HANDLE_VALUE, LocalFree, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Security::Authorization::{
        ConvertSidToStringSidW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
        SDDL_REVISION_1,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY, TOKEN_USER,
        TokenUser,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX, ReadFile,
        SECURITY_IDENTIFICATION, WriteFile,
    };
    use windows_sys::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, GetNamedPipeServerProcessId, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_UNLIMITED_INSTANCES, PIPE_WAIT,
    };
    use windows_sys::Win32::System::Threading::{
        CreateEventW, GetCurrentProcess, INFINITE, OpenProcess, OpenProcessToken,
        PROCESS_QUERY_LIMITED_INFORMATION, WaitForSingleObject,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{ASFW_ANY, AllowSetForegroundWindow};

    use super::Endpoint;
    use crate::bridge::wait::wait_until;
    use crate::bridge::win32::{owned_handle, wide};

    const BUFFER: u32 = 4096;

    /// An event that the system sets when an operation of a pipe ends.
    fn event() -> io::Result<OwnedHandle> {
        // SAFETY: no attributes and no name; manual reset, not set.
        owned_handle(unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) })
    }

    /// Begins an operation on `handle` with `start`, and waits for its end:
    /// for `wait`, or with no limit. `done` is the event of the operations
    /// of that handle. It gives the bytes that the operation moved.
    ///
    /// The handle is one for overlapped I/O: a read or a write on it does
    /// not hold its thread, so the wait can end first. Then the operation is
    /// cancelled, and its end is waited for, as the system writes to the
    /// buffer and to its own record until then.
    fn run(
        handle: HANDLE,
        done: HANDLE,
        wait: Option<Duration>,
        start: impl FnOnce(*mut OVERLAPPED) -> i32,
    ) -> io::Result<u32> {
        // SAFETY: all zero is a valid OVERLAPPED.
        let mut overlapped: OVERLAPPED = unsafe { std::mem::zeroed() };
        overlapped.hEvent = done;
        if start(&mut overlapped) == 0 {
            let error = io::Error::last_os_error();
            if error.raw_os_error() != Some(ERROR_IO_PENDING as i32) {
                return Err(error);
            }
            let milliseconds = match wait {
                Some(wait) => u32::try_from(wait.as_millis()).unwrap_or(INFINITE - 1),
                None => INFINITE,
            };
            // SAFETY: `done` is a valid event handle for the call.
            let waited = unsafe { WaitForSingleObject(done, milliseconds) };
            if waited != WAIT_OBJECT_0 {
                let error = if waited == WAIT_TIMEOUT {
                    io::Error::new(
                        io::ErrorKind::TimedOut,
                        "the other end did not answer in time",
                    )
                } else {
                    io::Error::last_os_error()
                };
                let mut moved = 0;
                // SAFETY: the operation of `overlapped` on this handle; the
                // last call waits until the system no longer uses it.
                unsafe {
                    CancelIoEx(handle, &overlapped);
                    GetOverlappedResult(handle, &overlapped, &mut moved, 1);
                }
                return Err(error);
            }
        }
        let mut moved = 0;
        // SAFETY: the operation of `overlapped` on this handle ended.
        if unsafe { GetOverlappedResult(handle, &overlapped, &mut moved, 0) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(moved)
    }

    /// One end of a connection. Each read and each write waits `wait` at
    /// most, then fails with [`io::ErrorKind::TimedOut`].
    pub(crate) struct PipeStream {
        handle: OwnedHandle,
        done: OwnedHandle,
        wait: Duration,
    }

    impl PipeStream {
        /// `handle`: an end of a pipe, opened for overlapped I/O.
        fn new(handle: OwnedHandle, wait: Duration) -> io::Result<Self> {
            Ok(Self {
                handle,
                done: event()?,
                wait,
            })
        }
    }

    impl Read for PipeStream {
        fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
            let length = u32::try_from(buffer.len()).unwrap_or(u32::MAX);
            let handle = self.handle.as_raw_handle();
            let read = run(
                handle,
                self.done.as_raw_handle(),
                Some(self.wait),
                // SAFETY: the buffer lives until `run` returns, and `run`
                // returns after the operation ended.
                |overlapped| unsafe {
                    ReadFile(
                        handle,
                        buffer.as_mut_ptr(),
                        length,
                        std::ptr::null_mut(),
                        overlapped,
                    )
                },
            );
            match read {
                Ok(read) => Ok(read as usize),
                // The other end closed: the end of the stream.
                Err(error) if error.raw_os_error() == Some(ERROR_BROKEN_PIPE as i32) => Ok(0),
                Err(error) => Err(error),
            }
        }
    }

    impl Write for PipeStream {
        fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
            let length = u32::try_from(buffer.len()).unwrap_or(u32::MAX);
            let handle = self.handle.as_raw_handle();
            let written = run(
                handle,
                self.done.as_raw_handle(),
                Some(self.wait),
                // SAFETY: the buffer lives until `run` returns, and `run`
                // returns after the operation ended.
                |overlapped| unsafe {
                    WriteFile(
                        handle,
                        buffer.as_ptr(),
                        length,
                        std::ptr::null_mut(),
                        overlapped,
                    )
                },
            )?;
            Ok(written as usize)
        }

        /// A write is in the pipe when it returns: nothing is kept here.
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    /// Who may open a pipe: the user of this process, and no other account.
    /// Without it Windows lets every account of the computer open a pipe to
    /// read it, and each such connection holds the listener for the time of
    /// one read.
    struct OnlyThisUser {
        /// From the system, which frees it with `LocalFree`.
        descriptor: PSECURITY_DESCRIPTOR,
    }

    // SAFETY: the descriptor is memory of this process that is only read
    // after it was made, and freed one time, when this value goes.
    unsafe impl Send for OnlyThisUser {}

    impl OnlyThisUser {
        fn new() -> io::Result<Self> {
            // All rights for the user of this process, and a list that takes
            // nothing from a folder above ("P").
            // SAFETY: the handle of this process, which needs no close.
            let this_user = sid_of_the_user_of(unsafe { GetCurrentProcess() })?;
            let rule = wide(format!("D:P(A;;GA;;;{this_user})"));
            let mut descriptor: PSECURITY_DESCRIPTOR = std::ptr::null_mut();
            // SAFETY: the rule is a NUL-terminated UTF-16 string that lives
            // for the call, and `descriptor` takes the result.
            let made = unsafe {
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    rule.as_ptr(),
                    SDDL_REVISION_1,
                    &mut descriptor,
                    std::ptr::null_mut(),
                )
            };
            if made == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { descriptor })
        }

        fn attributes(&self) -> SECURITY_ATTRIBUTES {
            SECURITY_ATTRIBUTES {
                nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                lpSecurityDescriptor: self.descriptor,
                bInheritHandle: 0,
            }
        }
    }

    impl Drop for OnlyThisUser {
        fn drop(&mut self) {
            // SAFETY: the system made the descriptor with `LocalAlloc`, and
            // nothing uses it after this value.
            unsafe { LocalFree(self.descriptor) };
        }
    }

    /// The SID of the user that `process` runs as, as text (`S-1-5-21-…`).
    fn sid_of_the_user_of(process: HANDLE) -> io::Result<String> {
        let mut token: HANDLE = std::ptr::null_mut();
        // SAFETY: a process handle of the caller, and `token` takes the
        // result.
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let token = owned_handle(token)?;
        let mut needed = 0u32;
        // SAFETY: no buffer: the call only says how large one must be.
        unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                std::ptr::null_mut(),
                0,
                &mut needed,
            )
        };
        // Words of 8 bytes: the record starts with a pointer.
        let mut buffer = vec![0u64; (needed as usize).div_ceil(8).max(1)];
        // SAFETY: the buffer has `needed` bytes at least and is aligned for
        // a TOKEN_USER.
        let read = unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                buffer.as_mut_ptr().cast(),
                needed,
                &mut needed,
            )
        };
        if read == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the system wrote a TOKEN_USER at the start of the buffer.
        let user = unsafe { &*buffer.as_ptr().cast::<TOKEN_USER>() };
        let mut text: *mut u16 = std::ptr::null_mut();
        // SAFETY: the SID is in the buffer, which lives for the call, and
        // `text` takes the result.
        if unsafe { ConvertSidToStringSidW(user.User.Sid, &mut text) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: the system wrote a NUL-terminated UTF-16 string at `text`.
        let length = (0..)
            .take_while(|&at| unsafe { *text.add(at) } != 0)
            .count();
        // SAFETY: `length` units before the NUL, as counted above.
        let sid = String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text, length) });
        // SAFETY: the system made the string with `LocalAlloc`, and nothing
        // uses it after this.
        unsafe { LocalFree(text.cast()) };
        Ok(sid)
    }

    /// The process that listens on the pipe runs as the user of this
    /// process. The name of a pipe is in a file, and it is free again when
    /// its listener ended: another account of the computer could take it,
    /// and answer in the place of the tray icon or the agent. A process of
    /// another account that this one may not look at is not of this user.
    fn served_by_this_user(pipe: HANDLE) -> io::Result<bool> {
        let mut server = 0u32;
        // SAFETY: an open end of a pipe, and `server` takes the result.
        if unsafe { GetNamedPipeServerProcessId(pipe, &mut server) } == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: plain call; a process that cannot be opened is an error.
        let process =
            owned_handle(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, server) })?;
        // SAFETY: the handle of this process, which needs no close.
        let this_user = sid_of_the_user_of(unsafe { GetCurrentProcess() })?;
        Ok(sid_of_the_user_of(process.as_raw_handle())? == this_user)
    }

    /// The pipe of a listener: always one instance that waits for the next
    /// connection.
    pub(super) struct Pipe {
        name: Vec<u16>,
        waiting: OwnedHandle,
        connected: OwnedHandle,
        only_this_user: OnlyThisUser,
    }

    impl Pipe {
        /// An error when the rule of the pipe cannot be made: no pipe that
        /// other accounts open.
        pub(super) fn create(endpoint: &Endpoint) -> io::Result<Self> {
            let name = format!("{}{:016x}", endpoint.pipe_prefix, fastrand::u64(..));
            let wide_name = wide(&name);
            let only_this_user = OnlyThisUser::new()?;
            let waiting = instance(&wide_name, true, &only_this_user)?;
            let connected = event()?;
            crate::connect::files::write_private(&endpoint.address, name.as_bytes())?;
            Ok(Self {
                name: wide_name,
                waiting,
                connected,
                only_this_user,
            })
        }

        /// Waits for a run to connect, with no limit, and gives its stream,
        /// which has `wait` for each read and write. The next instance
        /// waits before this one is read, so that a run never finds none.
        pub(super) fn accept(&mut self, wait: Duration) -> io::Result<PipeStream> {
            loop {
                let handle = self.waiting.as_raw_handle();
                let connected = run(
                    handle,
                    self.connected.as_raw_handle(),
                    None,
                    // SAFETY: the handle is a pipe instance of this process,
                    // and `run` keeps `overlapped` until the call ended.
                    |overlapped| unsafe { ConnectNamedPipe(handle, overlapped) },
                );
                match connected.map_err(|error| (error.raw_os_error(), error)) {
                    Ok(_) => break,
                    // The run connected between the instance and the call.
                    Err((Some(code), _)) if code == ERROR_PIPE_CONNECTED as i32 => break,
                    // A run connected and left before the call: its
                    // instance takes no other run. The next one waits.
                    Err((Some(code), _)) if code == ERROR_NO_DATA as i32 => {
                        self.waiting = instance(&self.name, false, &self.only_this_user)?;
                    }
                    Err((_, error)) => return Err(error),
                }
            }
            let next = instance(&self.name, false, &self.only_this_user)?;
            PipeStream::new(std::mem::replace(&mut self.waiting, next), wait)
        }
    }

    /// One instance of the pipe, for overlapped I/O. `first`: no other
    /// process may hold the name already. `only_this_user`: who may open
    /// it.
    fn instance(
        name: &[u16],
        first: bool,
        only_this_user: &OnlyThisUser,
    ) -> io::Result<OwnedHandle> {
        let first = if first {
            FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            0
        };
        let attributes = only_this_user.attributes();
        // SAFETY: the name is a NUL-terminated UTF-16 string that lives for
        // the call, and so do the attributes and their descriptor.
        let handle = unsafe {
            CreateNamedPipeW(
                name.as_ptr(),
                PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED | first,
                PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
                PIPE_UNLIMITED_INSTANCES,
                BUFFER,
                BUFFER,
                0,
                &attributes,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: a valid handle that nothing else owns.
        Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
    }

    /// Opens the pipe of the listener of `endpoint`. `wait`: how long it
    /// waits for a listener that is busy, and then for each read and write.
    /// The listener learns who this process is and cannot act as it, and a
    /// pipe that a process of another account serves is refused.
    pub(super) fn connect(endpoint: &Endpoint, wait: Duration) -> io::Result<PipeStream> {
        use std::os::windows::fs::OpenOptionsExt;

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
                .custom_flags(FILE_FLAG_OVERLAPPED)
                .security_qos_flags(SECURITY_IDENTIFICATION)
                .open(name)
            {
                Ok(file) => Ok(Some(file)),
                Err(error) if error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32) => Ok(None),
                Err(error) => Err(error),
            },
        )?;
        let file = opened
            .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "the listener is busy"))?;
        let handle = OwnedHandle::from(file);
        if !served_by_this_user(handle.as_raw_handle()).unwrap_or(false) {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "the pipe is not one of this user",
            ));
        }
        PipeStream::new(handle, wait)
    }
}

#[cfg(all(test, any(unix, windows)))]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::time::Instant;

    use super::*;

    const WAIT: Duration = Duration::from_millis(300);

    fn endpoint(folder: &Path) -> Endpoint {
        Endpoint {
            socket: folder.join("test.sock"),
            address: folder.join("test.address"),
            pipe_prefix: r"\\.\pipe\archestra-test-",
            foreground: false,
        }
    }

    /// No answer in the time of a read: on Unix the read of a socket with
    /// a timeout says `WouldBlock`.
    fn timed_out(error: &io::Error) -> bool {
        matches!(
            error.kind(),
            io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
        )
    }

    #[test]
    fn a_line_goes_each_way_and_a_long_one_too() {
        let folder = tempfile::tempdir().expect("folder");
        let endpoint = endpoint(folder.path());
        let mut listener = Listener::bind(&endpoint, Duration::from_secs(10)).expect("bind");
        // Longer than the buffer of a pipe: the writer waits for the reader.
        let long = "x".repeat(256 * 1024);
        let answer = long.clone();
        let server = std::thread::spawn(move || {
            for _ in 0..2 {
                let mut stream = listener.accept().expect("accept");
                let mut line = String::new();
                BufReader::new(Read::by_ref(&mut stream))
                    .read_line(&mut line)
                    .expect("the request");
                let reply = if line.trim_end() == "long" {
                    answer.clone()
                } else {
                    format!("you said {}", line.trim_end())
                };
                stream
                    .write_all(format!("{reply}\n").as_bytes())
                    .expect("the answer");
                stream.flush().expect("flush");
            }
        });
        for (request, reply) in [("hello", "you said hello".to_owned()), ("long", long)] {
            let mut stream = connect(&endpoint, Duration::from_secs(10)).expect("connect");
            stream
                .write_all(format!("{request}\n").as_bytes())
                .expect("write");
            stream.flush().expect("flush");
            let mut line = String::new();
            BufReader::new(stream).read_line(&mut line).expect("read");
            assert_eq!(line.trim_end(), reply);
        }
        server.join().expect("the listener");
    }

    /// A second listener does not take the endpoint of one that runs; it
    /// takes what one that ended left.
    #[test]
    fn one_listener_at_an_endpoint() {
        let folder = tempfile::tempdir().expect("folder");
        let endpoint = endpoint(folder.path());
        let first = Listener::bind(&endpoint, WAIT).expect("bind");
        let second = Listener::bind(&endpoint, WAIT);
        assert_eq!(
            second.err().map(|error| error.kind()),
            Some(io::ErrorKind::AddrInUse)
        );
        // The first still answers at its address.
        connect(&endpoint, WAIT).expect("the first listener is there");

        drop(first);
        let mut again = Listener::bind(&endpoint, WAIT).expect("bind after the first ended");
        let client = connect(&endpoint, WAIT).expect("connect");
        again.accept().expect("accept");
        drop(client);
    }

    /// A run that connects and leaves before the listener takes it does not
    /// end the listener: the next run is answered.
    #[test]
    fn a_run_that_left_does_not_end_the_listener() {
        let folder = tempfile::tempdir().expect("folder");
        let endpoint = endpoint(folder.path());
        let mut listener = Listener::bind(&endpoint, Duration::from_secs(10)).expect("bind");
        drop(connect(&endpoint, WAIT).expect("connect"));

        let server = std::thread::spawn(move || {
            loop {
                let mut stream = listener.accept().expect("accept");
                let mut line = String::new();
                let read = BufReader::new(Read::by_ref(&mut stream)).read_line(&mut line);
                // The run that left: nothing to read.
                if read.is_ok_and(|read| read > 0) {
                    stream.write_all(b"ok\n").expect("the answer");
                    return;
                }
            }
        });
        let mut stream = connect(&endpoint, Duration::from_secs(10)).expect("connect");
        stream.write_all(b"here\n").expect("write");
        let mut line = String::new();
        BufReader::new(stream).read_line(&mut line).expect("read");
        assert_eq!(line, "ok\n");
        server.join().expect("the listener");
    }

    /// A run that connects and sends nothing, or gets no answer, waits for
    /// its time only: no read holds its thread for good.
    #[test]
    fn a_read_with_no_answer_ends_after_its_wait() {
        let folder = tempfile::tempdir().expect("folder");
        let endpoint = endpoint(folder.path());
        let mut listener = Listener::bind(&endpoint, WAIT).expect("bind");

        let mut silent = connect(&endpoint, WAIT).expect("connect");
        let mut accepted = listener.accept().expect("accept");
        let started = Instant::now();
        let mut line = String::new();
        let read = BufReader::new(Read::by_ref(&mut accepted)).read_line(&mut line);
        assert!(
            read.as_ref().is_err_and(timed_out),
            "the listener stops waiting: {read:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(5));

        // The other way: the run reads an answer that never comes.
        let started = Instant::now();
        let mut byte = [0u8; 1];
        let read = silent.read(&mut byte);
        assert!(
            read.as_ref().is_err_and(timed_out),
            "the run stops waiting: {read:?}"
        );
        assert!(started.elapsed() < Duration::from_secs(5));

        // The connection still works after a wait that ended.
        accepted.write_all(b"late\n").expect("write");
        let mut line = String::new();
        BufReader::new(silent).read_line(&mut line).expect("read");
        assert_eq!(line, "late\n");
    }
}
