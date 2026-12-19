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
/// (`open -t`), the app of the desktop for the file on Linux (`xdg-open`),
/// and the default shell association on Windows (`ShellExecuteW`, falling
/// back to Notepad when the extension has no handler). Returns false when
/// that did not work.
pub(crate) fn open_text_file(path: &std::path::Path) -> bool {
    #[cfg(windows)]
    {
        if windows::open_path(path) {
            return true;
        }
        std::process::Command::new("notepad.exe")
            .arg(path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .is_ok()
    }
    #[cfg(not(windows))]
    {
        let mut command = if cfg!(target_os = "macos") {
            let mut command = std::process::Command::new("open");
            command.arg("-t");
            command
        } else {
            std::process::Command::new("xdg-open")
        };
        command
            .arg(path)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::UI::Shell::ShellExecuteW;
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    use crate::bridge::win32::wide;

    /// The shell opens the address with the default browser. No `cmd /c
    /// start`: the `&` of a query string would end the command there.
    pub(super) fn open(url: &str) -> bool {
        open_os(std::ffi::OsStr::new(url))
    }

    /// The shell opens a local file with the default app associated with its
    /// extension.
    pub(super) fn open_path(path: &std::path::Path) -> bool {
        open_os(path.as_os_str())
    }

    fn open_os(target: &std::ffi::OsStr) -> bool {
        use std::os::windows::ffi::OsStrExt;

        let operation = wide("open");
        let file: Vec<u16> = target.encode_wide().chain([0]).collect();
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
