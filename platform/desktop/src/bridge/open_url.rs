//! Opens an address in the browser of the user: the approval page of the
//! sign-in.

/// Opens `url` in the default browser. Returns false when that did not work;
/// the caller then tells the user to open it by hand.
pub(crate) fn open_url(url: &str) -> bool {
    #[cfg(windows)]
    {
        windows::open(url)
    }
    #[cfg(not(windows))]
    {
        // `open` on macOS, the desktop-neutral `xdg-open` on Linux.
        let program = if cfg!(target_os = "macos") {
            "open"
        } else {
            "xdg-open"
        };
        std::process::Command::new(program)
            .arg(url)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
}

/// Opens a text file in a text editor: the default editor of macOS
/// (`open -t`), the app of the desktop for the file on Linux, Notepad on
/// Windows. Returns false when that did not work.
pub(crate) fn open_text_file(path: &std::path::Path) -> bool {
    let mut command = if cfg!(target_os = "macos") {
        let mut command = std::process::Command::new("open");
        command.arg("-t");
        command
    } else if cfg!(windows) {
        std::process::Command::new("notepad.exe")
    } else {
        std::process::Command::new("xdg-open")
    };
    command
        .arg(path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Notepad stays until it is closed: it is not waited for.
    if cfg!(windows) {
        return command.spawn().is_ok();
    }
    command.status().is_ok_and(|status| status.success())
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    use crate::bridge::win32::wide;

    /// The shell opens the address with the default browser. No `cmd /c
    /// start`: the `&` of a query string would end the command there.
    pub(super) fn open(url: &str) -> bool {
        let operation = wide("open");
        let file = wide(url);
        // SAFETY: both strings are NUL-terminated UTF-16 that live for the
        // call; the other pointers may be null.
        let result = unsafe {
            ShellExecuteW(
                std::ptr::null_mut(),
                operation.as_ptr(),
                file.as_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                SW_SHOWNORMAL,
            )
        };
        // A value above 32 is a success.
        result as isize > 32
    }
}
