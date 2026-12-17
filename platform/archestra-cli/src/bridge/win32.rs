//! Small helpers for the Windows API calls of the MCP bridge.

use std::ffi::OsStr;
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{FromRawHandle, OwnedHandle};

use windows_sys::Win32::Foundation::HANDLE;

/// `text` as NUL-terminated UTF-16, the string form of the `W` functions.
pub(crate) fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
    text.as_ref().encode_wide().chain([0]).collect()
}

/// Takes a handle that a `Create…` or `Open…` function returned. Null (the
/// failure value of those functions) is `None`, with the error of the call.
pub(crate) fn owned_handle(handle: HANDLE) -> std::io::Result<OwnedHandle> {
    if handle.is_null() {
        return Err(std::io::Error::last_os_error());
    }
    // SAFETY: the handle is valid and nothing else owns it: the caller just
    // got it from the function that made it.
    Ok(unsafe { OwnedHandle::from_raw_handle(handle) })
}

/// This process is the only one attached to its console: Windows made the
/// console for it (Explorer, the downloads list of a browser, the Run key),
/// and no terminal shares it. `false` with no console.
pub(crate) fn alone_in_console() -> bool {
    use windows_sys::Win32::System::Console::GetConsoleProcessList;

    let mut processes = [0u32; 2];
    // SAFETY: the buffer and its length match.
    unsafe { GetConsoleProcessList(processes.as_mut_ptr(), 2) == 1 }
}

/// This process has no console at all: Windows started it with no terminal
/// and made none (the `consoleAllocationPolicy` of the manifest, on Windows
/// 11 version 24H2 and later), or another program started it detached.
pub(crate) fn no_console() -> bool {
    use windows_sys::Win32::System::Console::GetConsoleProcessList;

    let mut processes = [0u32; 2];
    // SAFETY: the buffer and its length match. 0: no console.
    unsafe { GetConsoleProcessList(processes.as_mut_ptr(), 2) == 0 }
}

/// Something reads what this process prints: stdout is a console, a pipe or
/// a file. `false` for a start by Explorer with no console.
pub(crate) fn has_output() -> bool {
    use windows_sys::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows_sys::Win32::System::Console::{GetStdHandle, STD_OUTPUT_HANDLE};

    // SAFETY: plain call.
    let handle = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
    !handle.is_null() && handle != INVALID_HANDLE_VALUE
}

/// Windows started this process with no terminal: for a link, a
/// double-click, or the `Run` value of an older program at login. It has a console of its own that no
/// terminal shares (Windows before 11 version 24H2), or no console and
/// nothing that reads its output.
pub(crate) fn started_without_terminal() -> bool {
    alone_in_console() || (no_console() && !has_output())
}

/// Closes the console that Windows made for this process alone. A console
/// that it shares with a terminal stays.
pub(crate) fn close_own_console() {
    if alone_in_console() {
        // SAFETY: plain call.
        unsafe { windows_sys::Win32::System::Console::FreeConsole() };
    }
}

/// Makes a console window for a command that a person reads, when Windows
/// started this process with no console and nothing reads its output (the
/// Run dialog, a shortcut). Windows before 11 version 24H2 made that window
/// by itself.
pub(crate) fn open_console_for_a_person() {
    if no_console() && !has_output() {
        // SAFETY: plain call. It sets the standard handles of the process.
        unsafe { windows_sys::Win32::System::Console::AllocConsole() };
    }
}

/// This process has a console window: a program that it starts shares it.
pub(crate) fn has_console_window() -> bool {
    // SAFETY: plain call.
    !unsafe { windows_sys::Win32::System::Console::GetConsoleWindow() }.is_null()
}

// ---- Registry values of the user (`HKEY_CURRENT_USER`) ---------------------
//
// The `Path` value, the Run key and the `archestra://` link type use these.

use windows_sys::Win32::System::Registry::{REG_ROUTINE_FLAGS, REG_VALUE_TYPE};

/// A text value of `subkey`, as `flags` take it, with its type. A name of
/// `""` is the default value of the key. `None`: no such key or value.
pub(crate) fn registry_text(
    subkey: &str,
    name: &str,
    flags: REG_ROUTINE_FLAGS,
) -> std::io::Result<Option<(String, REG_VALUE_TYPE)>> {
    use std::io;

    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegGetValueW};

    let subkey = wide(subkey);
    let name = wide(name);
    let mut kind: REG_VALUE_TYPE = 0;
    let mut size: u32 = 0;
    // SAFETY: the strings are NUL-terminated UTF-16 that live for the
    // call. With no buffer the call gives the size of the value in bytes.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            name.as_ptr(),
            flags,
            &mut kind,
            std::ptr::null_mut(),
            &mut size,
        )
    };
    match status {
        ERROR_SUCCESS => {}
        ERROR_FILE_NOT_FOUND => return Ok(None),
        _ => return Err(io::Error::from_raw_os_error(status as i32)),
    }
    // One more unit than the size: the call adds a NUL to text that has
    // none.
    let mut buffer = vec![0u16; size as usize / size_of::<u16>() + 1];
    let mut size = u32::try_from(buffer.len() * size_of::<u16>())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "the value is too long"))?;
    // SAFETY: as above; the buffer has `size` bytes. A value that grew
    // between the two calls gives an error, not a short read.
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            name.as_ptr(),
            flags,
            &mut kind,
            buffer.as_mut_ptr().cast(),
            &mut size,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    let length = buffer
        .iter()
        .position(|unit| *unit == 0)
        .unwrap_or(buffer.len());
    let value = String::from_utf16(&buffer[..length])
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "the value is not valid UTF-16"))?;
    Ok(Some((value, kind)))
}

/// Writes a text value of type `kind` (`REG_SZ`, `REG_EXPAND_SZ`). The key
/// is made when it is missing.
pub(crate) fn set_registry_value(
    subkey: &str,
    name: &str,
    kind: REG_VALUE_TYPE,
    value: &str,
) -> std::io::Result<()> {
    use std::io;

    use windows_sys::Win32::Foundation::ERROR_SUCCESS;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegSetKeyValueW};

    let subkey = wide(subkey);
    let name = wide(name);
    let data = wide(value);
    let size = u32::try_from(data.len() * size_of::<u16>())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "the value is too long"))?;
    // SAFETY: the strings are NUL-terminated UTF-16 that live for the call;
    // a text value is its UTF-16 text with the NUL, and `size` is its length
    // in bytes.
    let status = unsafe {
        RegSetKeyValueW(
            HKEY_CURRENT_USER,
            subkey.as_ptr(),
            name.as_ptr(),
            kind,
            data.as_ptr().cast(),
            size,
        )
    };
    if status != ERROR_SUCCESS {
        return Err(io::Error::from_raw_os_error(status as i32));
    }
    Ok(())
}

/// Deletes `subkey` with its values and all keys under it. `false`: there
/// was no such key.
pub(crate) fn delete_registry_tree(subkey: &str) -> std::io::Result<bool> {
    use windows_sys::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_SUCCESS};
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, RegDeleteTreeW};

    let subkey = wide(subkey);
    // SAFETY: the string is NUL-terminated UTF-16 that lives for the call.
    let status = unsafe { RegDeleteTreeW(HKEY_CURRENT_USER, subkey.as_ptr()) };
    match status {
        ERROR_SUCCESS => Ok(true),
        ERROR_FILE_NOT_FOUND => Ok(false),
        _ => Err(std::io::Error::from_raw_os_error(status as i32)),
    }
}
