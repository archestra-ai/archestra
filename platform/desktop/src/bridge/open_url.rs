//! Opens an address in the browser of the user: the approval page of the
//! sign-in.

use std::borrow::Cow;
use std::path::Path;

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
/// and the default shell association on Windows (`ShellExecuteExW` with
/// `SEE_MASK_FLAG_NO_UI` for safe plain-text extensions, falling back to
/// Notepad when the extension is not in the safe allowlist or has no
/// handler). Returns false when that did not work.
pub(crate) fn open_text_file(path: &Path) -> bool {
    let target = safe_positional_path(path);
    #[cfg(windows)]
    {
        if target.is_file()
            && is_safe_windows_text_extension(&target)
            && windows::open_path(&target)
        {
            return true;
        }
        std::process::Command::new("notepad.exe")
            .arg(target.as_ref())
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
            .arg(target.as_ref())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .is_ok_and(|status| status.success())
    }
}

/// Prevents a relative filename starting with `-` from being parsed as an
/// option flag by `open`, `xdg-open`, or `notepad.exe`.
fn safe_positional_path(path: &Path) -> Cow<'_, Path> {
    if path.is_relative() && path.to_string_lossy().starts_with('-') {
        Cow::Owned(Path::new(".").join(path))
    } else {
        Cow::Borrowed(path)
    }
}

/// Allowlist of non-executable plain-text extensions safe to pass to Windows
/// `ShellExecuteExW("open")` without risking executing scripts or binaries.
#[cfg(any(windows, test))]
fn is_safe_windows_text_extension(path: &Path) -> bool {
    path.extension()
        .and_then(std::ffi::OsStr::to_str)
        .is_some_and(|ext| {
            matches!(
                ext.to_ascii_lowercase().as_str(),
                "txt" | "md" | "log" | "json" | "toml" | "yaml" | "yml" | "conf" | "ini" | "csv"
            )
        })
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::UI::Shell::{SEE_MASK_FLAG_NO_UI, SHELLEXECUTEINFOW, ShellExecuteExW};
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    use crate::bridge::win32::wide;

    /// The shell opens the address with the default browser. No `cmd /c
    /// start`: the `&` of a query string would end the command there.
    pub(super) fn open(url: &str) -> bool {
        open_os(std::ffi::OsStr::new(url), false)
    }

    /// The shell opens a local file with the default app associated with its
    /// extension, suppressing modal error dialogs so the caller can fall back
    /// cleanly to Notepad.
    pub(super) fn open_path(path: &std::path::Path) -> bool {
        open_os(path.as_os_str(), true)
    }

    fn open_os(target: &std::ffi::OsStr, no_ui: bool) -> bool {
        let operation = wide("open");
        let file = wide(target);
        // Reject interior NULs so `ShellExecuteExW` cannot silently truncate the path.
        if file[..file.len() - 1].contains(&0) {
            return false;
        }
        // SAFETY: an all-zero SHELLEXECUTEINFOW is a valid initial state, and
        // `operation` and `file` stay alive for the duration of the call.
        let mut info: SHELLEXECUTEINFOW = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = if no_ui { SEE_MASK_FLAG_NO_UI } else { 0 };
        info.lpVerb = operation.as_ptr();
        info.lpFile = file.as_ptr();
        info.nShow = SW_SHOWNORMAL;
        // SAFETY: `info` is properly initialized and all pointers live for the call.
        unsafe { ShellExecuteExW(&mut info) != 0 }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn safe_positional_path_prefixes_leading_dash_relative_paths() {
        assert_eq!(
            safe_positional_path(Path::new("-foo.log")).as_ref(),
            Path::new("./-foo.log")
        );
        assert_eq!(
            safe_positional_path(Path::new("notes.log")).as_ref(),
            Path::new("notes.log")
        );
        assert_eq!(
            safe_positional_path(Path::new("/tmp/-foo.log")).as_ref(),
            Path::new("/tmp/-foo.log")
        );
    }

    #[test]
    fn windows_text_extension_allowlist_blocks_executables_and_scripts() {
        for safe in [
            "periodic.log",
            "privacy.md",
            "notes.TXT",
            "config.json",
            "settings.toml",
            "app.yaml",
        ] {
            assert!(is_safe_windows_text_extension(Path::new(safe)), "{safe}");
        }
        for unsafe_path in [
            "run.bat",
            "run.cmd",
            "evil.exe",
            "script.ps1",
            "script.vbs",
            "link.lnk",
            "noext",
        ] {
            assert!(
                !is_safe_windows_text_extension(Path::new(unsafe_path)),
                "{unsafe_path}"
            );
        }
    }
}
