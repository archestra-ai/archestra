//! The pseudo-console (ConPTY) on Windows.
//!
//! The command starts with `EXTENDED_STARTUPINFO_PRESENT` and the
//! pseudo-console attribute, and without `CREATE_NO_WINDOW`: that flag is a
//! console of its own for the command, one with no window ("the console
//! handle for the application is not set", say the process creation flags),
//! in place of the pseudo-console, so its output would never come. The
//! pseudo-console itself has no window. Its standard handles are none of
//! this program's (`STARTF_USESTDHANDLES` with none, as Windows Terminal's
//! node-pty does): Windows gives a process that gets a new console the
//! console's own for them. It inherits no handle.
//!
//! The command is in a job object that ends it when this program ends. Only
//! the command is in it: the processes that it starts (a browser that a
//! sign-in opens) live on. Its console processes end with the
//! pseudo-console.
//!
//! The pseudo-console functions came with Windows 10 version 1809. They are
//! looked up when they are needed, so that the program still starts on a
//! Windows before them; there, such a command does not start.

use std::ffi::{OsStr, OsString, c_void};
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, OwnedHandle};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};

use windows_sys::Win32::Foundation::{HANDLE, WAIT_OBJECT_0};
use windows_sys::Win32::Storage::FileSystem::ReadFile;
use windows_sys::Win32::System::Console::{COORD, HPCON};
use windows_sys::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
use windows_sys::Win32::System::Pipes::CreatePipe;
use windows_sys::Win32::System::Threading::{
    CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW, DeleteProcThreadAttributeList,
    EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess, InitializeProcThreadAttributeList,
    PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES,
    STARTUPINFOEXW, TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject,
};
use windows_sys::core::HRESULT;

use super::{COLUMNS, ROWS, Running, send_lines};
use crate::bridge::win32::{owned_handle, wide};
use crate::connect::command::CommandEnv;

/// A command in its pseudo-console. Dropping it ends the command if it
/// still runs, and closes the pseudo-console.
pub(super) struct InConsole {
    console: Option<PseudoConsole>,
    process: OwnedHandle,
    /// Ends the command when this program ends.
    _job: Option<OwnedHandle>,
    /// The input of the pseudo-console: kept open, never written.
    _input: OwnedHandle,
    done: bool,
    stop: Arc<AtomicBool>,
}

struct PseudoConsole {
    handle: HPCON,
    close: ClosePseudoConsole,
}

impl Drop for PseudoConsole {
    fn drop(&mut self) {
        // SAFETY: the handle came from CreatePseudoConsole and is closed
        // once, here, with the function of the same library.
        unsafe { (self.close)(self.handle) };
    }
}

type CreatePseudoConsole =
    unsafe extern "system" fn(COORD, HANDLE, HANDLE, u32, *mut HPCON) -> HRESULT;
type ClosePseudoConsole = unsafe extern "system" fn(HPCON);

/// The pseudo-console functions of this Windows.
fn console_functions() -> io::Result<(CreatePseudoConsole, ClosePseudoConsole)> {
    let library = wide("kernel32.dll");
    // SAFETY: the name is NUL-terminated; kernel32 is loaded in every
    // process, and stays loaded.
    let kernel32 = unsafe { GetModuleHandleW(library.as_ptr()) };
    if kernel32.is_null() {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: the library is loaded, and the names are C strings.
    let found = |name: &std::ffi::CStr| unsafe { GetProcAddress(kernel32, name.as_ptr().cast()) };
    match (found(c"CreatePseudoConsole"), found(c"ClosePseudoConsole")) {
        // SAFETY: the types are those of the two functions in the Windows
        // documentation; both sides are pointers to a function.
        (Some(create), Some(close)) => Ok(unsafe {
            (
                std::mem::transmute::<unsafe extern "system" fn() -> isize, CreatePseudoConsole>(
                    create,
                ),
                std::mem::transmute::<unsafe extern "system" fn() -> isize, ClosePseudoConsole>(
                    close,
                ),
            )
        }),
        _ => Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "it needs Windows 10 version 1809 or later",
        )),
    }
}

/// Starts `program` in a new pseudo-console.
pub(super) fn start(
    program: &Path,
    args: &[String],
    env: &CommandEnv,
) -> io::Result<(InConsole, Receiver<String>)> {
    let (create, close) = console_functions()?;
    let (input_read, input_write) = pipe()?;
    let (output_read, output_write) = pipe()?;
    let size = COORD {
        X: COLUMNS as i16,
        Y: ROWS as i16,
    };
    let mut handle: HPCON = 0;
    // SAFETY: both pipe handles are valid, and `handle` lives for the call.
    let result = unsafe {
        create(
            size,
            input_read.as_raw_handle(),
            output_write.as_raw_handle(),
            0,
            &mut handle,
        )
    };
    if result < 0 {
        return Err(io::Error::other(format!(
            "Windows could not make a pseudo-console (0x{result:08x})"
        )));
    }
    let console = PseudoConsole { handle, close };
    let (application, mut command_line) = command_line(program, args)?;
    let mut environment = environment_block(env);
    let mut attributes = Attributes::new(&console)?;

    // SAFETY: an all-zero STARTUPINFOEXW is the empty one.
    let mut startup: STARTUPINFOEXW = unsafe { std::mem::zeroed() };
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.lpAttributeList = attributes.list();
    // SAFETY: an all-zero PROCESS_INFORMATION is the empty one.
    let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
    // SAFETY: the strings are NUL-terminated and live for the call; the
    // command line is writable, as the function wants; the environment is a
    // block of UTF-16 strings that ends with two NULs; the attribute list
    // holds the pseudo-console, which lives on.
    let created = unsafe {
        CreateProcessW(
            application.as_ptr(),
            command_line.as_mut_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            0,
            EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
            environment.as_mut_ptr().cast::<c_void>(),
            std::ptr::null(),
            &startup.StartupInfo,
            &mut info,
        )
    };
    if created == 0 {
        return Err(io::Error::last_os_error());
    }
    drop(attributes);
    let process = owned_handle(info.hProcess)?;
    let thread = owned_handle(info.hThread)?;
    // In the job before it runs, so that nothing it starts is missed.
    let job = crate::bridge::process_tree::program_only_job(process.as_raw_handle())
        .inspect_err(|error| tracing::warn!(%error, "the sign-in may outlive this program"))
        .ok();
    // SAFETY: the thread handle is valid.
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        let error = io::Error::last_os_error();
        // SAFETY: the process handle is valid.
        unsafe { TerminateProcess(process.as_raw_handle(), 1) };
        return Err(error);
    }
    // The pseudo-console has its own copies of these two.
    drop(input_read);
    drop(output_write);

    let (sender, lines) = mpsc::channel();
    let stop = Arc::new(AtomicBool::new(false));
    let reading = Arc::clone(&stop);
    std::thread::Builder::new()
        .name("pseudo-console".to_owned())
        .spawn(move || {
            let read = |buffer: &mut [u8]| -> io::Result<Option<usize>> {
                let mut count = 0u32;
                // SAFETY: the pipe handle is valid, and the buffer and the
                // count live for the call. The pipe is synchronous.
                let read = unsafe {
                    ReadFile(
                        output_read.as_raw_handle(),
                        buffer.as_mut_ptr(),
                        buffer.len() as u32,
                        &mut count,
                        std::ptr::null_mut(),
                    )
                };
                if read == 0 {
                    // The pseudo-console was closed.
                    return Err(io::Error::last_os_error());
                }
                Ok(Some(count as usize))
            };
            send_lines(read, &sender, &reading);
        })?;
    Ok((
        InConsole {
            console: Some(console),
            process,
            _job: job,
            _input: input_write,
            done: false,
            stop,
        },
        lines,
    ))
}

impl Running for InConsole {
    fn ended(&mut self) -> io::Result<Option<bool>> {
        let process = self.process.as_raw_handle();
        // SAFETY: the process handle is valid.
        if unsafe { WaitForSingleObject(process, 0) } != WAIT_OBJECT_0 {
            return Ok(None);
        }
        let mut code = 0u32;
        // SAFETY: the process handle is valid, and `code` lives for the call.
        if unsafe { GetExitCodeProcess(process, &mut code) } == 0 {
            return Err(io::Error::last_os_error());
        }
        self.done = true;
        Ok(Some(code == 0))
    }

    fn end(&mut self) {
        let process = self.process.as_raw_handle();
        // SAFETY: the process handle is valid.
        unsafe {
            TerminateProcess(process, 1);
            WaitForSingleObject(process, 5_000);
        }
        self.done = true;
    }

    fn close(&mut self) {
        // The console processes that are left end, and the reading ends at
        // the end of the output.
        self.console = None;
    }
}

impl Drop for InConsole {
    fn drop(&mut self) {
        if !self.done {
            self.end();
        }
        self.close();
        self.stop.store(true, Ordering::Relaxed);
    }
}

/// A pipe: its read side and its write side.
fn pipe() -> io::Result<(OwnedHandle, OwnedHandle)> {
    let mut read: HANDLE = std::ptr::null_mut();
    let mut write: HANDLE = std::ptr::null_mut();
    // SAFETY: both handles live for the call; no attributes: not inherited.
    if unsafe { CreatePipe(&mut read, &mut write, std::ptr::null(), 0) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok((owned_handle(read)?, owned_handle(write)?))
}

/// The attribute list that hands the pseudo-console to the command.
struct Attributes {
    /// Room for the list, aligned as a pointer.
    room: Vec<usize>,
}

impl Attributes {
    fn new(console: &PseudoConsole) -> io::Result<Self> {
        let mut size = 0usize;
        // SAFETY: a null list asks for the size only.
        unsafe { InitializeProcThreadAttributeList(std::ptr::null_mut(), 1, 0, &mut size) };
        let mut room = vec![0usize; size.div_ceil(size_of::<usize>())];
        // SAFETY: the room is at least `size` bytes.
        if unsafe { InitializeProcThreadAttributeList(room.as_mut_ptr().cast(), 1, 0, &mut size) }
            == 0
        {
            return Err(io::Error::last_os_error());
        }
        // Only an initialized list is deleted (`Drop`).
        let mut attributes = Self { room };
        // SAFETY: the list is initialized; the value of this attribute is
        // the pseudo-console handle itself, not a pointer to it.
        let updated = unsafe {
            UpdateProcThreadAttribute(
                attributes.list(),
                0,
                PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE as usize,
                console.handle as *const c_void,
                size_of::<HPCON>(),
                std::ptr::null_mut(),
                std::ptr::null(),
            )
        };
        if updated == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(attributes)
    }

    fn list(&mut self) -> *mut c_void {
        self.room.as_mut_ptr().cast()
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: the list was initialized in `new`.
        unsafe { DeleteProcThreadAttributeList(self.list()) };
    }
}

/// The program to start and its command line, as NUL-terminated UTF-16.
/// A batch file (`claude.cmd` of an npm install) runs through `cmd.exe`,
/// with only arguments that `cmd.exe` cannot read in another way.
fn command_line(program: &Path, args: &[String]) -> io::Result<(Vec<u16>, Vec<u16>)> {
    let is_batch = program
        .extension()
        .and_then(OsStr::to_str)
        .is_some_and(|extension| {
            extension.eq_ignore_ascii_case("cmd") || extension.eq_ignore_ascii_case("bat")
        });
    let path = program.as_os_str().to_string_lossy();
    if path.contains('"') {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "a program path with a quote in it",
        ));
    }
    let mut line = format!("\"{path}\"");
    if is_batch {
        let unsafe_for_cmd = |text: &str| {
            !text.chars().all(|c| {
                c.is_ascii_alphanumeric()
                    || matches!(
                        c,
                        '-' | '_' | '.' | ':' | '/' | '\\' | '@' | '=' | '+' | ','
                    )
            })
        };
        if path.contains(['%', '!', '^', '&', '|', '<', '>'])
            || args.iter().any(|arg| unsafe_for_cmd(arg))
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "a batch file with arguments that cmd.exe could read in another way",
            ));
        }
        for arg in args {
            line.push(' ');
            line.push_str(arg);
        }
        let shell = std::env::var_os("ComSpec")
            .filter(|value| Path::new(value).is_absolute())
            .unwrap_or_else(|| OsString::from(r"C:\Windows\System32\cmd.exe"));
        let line = format!("cmd.exe /e:ON /v:OFF /d /c \"{line}\"");
        return Ok((wide(shell), wide(line)));
    }
    for arg in args {
        line.push(' ');
        quote(arg, &mut line);
    }
    Ok((wide(program), wide(line)))
}

/// One argument as the C runtime of Windows reads it back.
fn quote(arg: &str, line: &mut String) {
    if !arg.is_empty() && !arg.contains([' ', '\t', '\n', '"']) {
        line.push_str(arg);
        return;
    }
    line.push('"');
    let mut backslashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            backslashes += 1;
            continue;
        }
        let doubled = if c == '"' {
            backslashes * 2 + 1
        } else {
            backslashes
        };
        line.extend(std::iter::repeat_n('\\', doubled));
        backslashes = 0;
        line.push(c);
    }
    line.extend(std::iter::repeat_n('\\', backslashes * 2));
    line.push('"');
}

/// The environment of this process with the changes of `env`, as the block
/// that CreateProcessW takes: sorted by name, each `name=value` ending with
/// a NUL, and a NUL at the end.
fn environment_block(env: &CommandEnv) -> Vec<u16> {
    let key = |name: &OsStr| name.to_string_lossy().to_uppercase();
    let mut variables: std::collections::BTreeMap<String, (OsString, OsString)> =
        std::env::vars_os()
            .map(|(name, value)| (key(&name), (name, value)))
            .collect();
    if let Some(path) = &env.path {
        variables.insert("PATH".to_owned(), ("Path".into(), path.clone()));
    }
    for name in &env.remove {
        variables.remove(&key(OsStr::new(name)));
    }
    for (name, value) in &env.set {
        variables.insert(key(OsStr::new(name)), (name.into(), value.clone()));
    }
    let mut block = Vec::new();
    for (name, value) in variables.values() {
        block.extend(name.encode_wide());
        block.push(u16::from(b'='));
        block.extend(value.encode_wide());
        block.push(0);
    }
    if block.is_empty() {
        block.push(0);
    }
    block.push(0);
    block
}

#[cfg(test)]
mod tests {
    use super::*;

    fn quoted(arg: &str) -> String {
        let mut line = String::new();
        quote(arg, &mut line);
        line
    }

    #[test]
    fn an_argument_is_quoted_as_the_c_runtime_reads_it() {
        assert_eq!(quoted("prod_gateway"), "prod_gateway");
        assert_eq!(quoted(""), "\"\"");
        assert_eq!(quoted("a b"), "\"a b\"");
        assert_eq!(quoted(r#"say "hi""#), r#""say \"hi\"""#);
        assert_eq!(quoted(r"C:\a b\"), r#""C:\a b\\""#);
    }

    #[test]
    fn a_batch_file_runs_through_cmd_with_plain_arguments_only() {
        let args = |words: &[&str]| {
            words
                .iter()
                .map(|word| (*word).to_owned())
                .collect::<Vec<_>>()
        };
        let (_, line) = command_line(
            Path::new(r"C:\Users\A B\AppData\Roaming\npm\claude.cmd"),
            &args(&["mcp", "login", "prod_gateway"]),
        )
        .expect("a line");
        assert_eq!(
            String::from_utf16_lossy(&line[..line.len() - 1]),
            r#"cmd.exe /e:ON /v:OFF /d /c ""C:\Users\A B\AppData\Roaming\npm\claude.cmd" mcp login prod_gateway""#
        );
        assert!(command_line(Path::new(r"C:\npm\claude.cmd"), &args(&["a&b"])).is_err());
        assert!(command_line(Path::new(r"C:\npm\claude.cmd"), &args(&["%PATH%"])).is_err());
    }
}
