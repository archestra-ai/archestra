//! The tray icon does not start at login. Older programs put it in the
//! start at login, and [`remove`] takes out what they wrote: at each start
//! of the tray icon, and in `archestra uninstall`.
//!
//! - Windows: the value `ArchestraTray` in the `Run` key of the user.
//! - Linux: the XDG autostart entry `~/.config/autostart/archestra-tray.desktop`.
//! - macOS: the LaunchAgent `~/Library/LaunchAgents/ai.archestra.tray.plist`.
//!   A tray icon that launchd started runs on until it quits.
//!
//! The tray icon also takes the MCP bridge of an older program out of the
//! start at login, with [`crate::bridge::autostart::remove_login`].

#[cfg(any(target_os = "linux", target_os = "macos", test))]
use std::path::{Path, PathBuf};

#[cfg(any(windows, test))]
use crate::bridge::autostart::RunKey;

/// The name of the value in the `Run` key.
#[cfg(any(windows, test))]
const RUN_VALUE_NAME: &str = "ArchestraTray";

/// Takes the value out of `key`. `false`: it was not there.
#[cfg(any(windows, test))]
fn remove_run_value(key: &mut impl RunKey) -> std::io::Result<bool> {
    key.delete(RUN_VALUE_NAME)
}

/// The XDG autostart entry of an older tray icon.
#[cfg(any(target_os = "linux", test))]
fn autostart_entry(home: &Path) -> PathBuf {
    home.join(".config/autostart/archestra-tray.desktop")
}

/// The LaunchAgent of an older tray icon.
#[cfg(any(target_os = "macos", test))]
fn launch_agent(home: &Path) -> PathBuf {
    home.join("Library/LaunchAgents/ai.archestra.tray.plist")
}

/// Removes a file. `false`: it was not there.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn remove_file(path: &Path) -> std::io::Result<bool> {
    match std::fs::remove_file(path) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

/// Takes the tray icon of this user out of the start at login. `false`: it
/// was not there.
#[cfg(windows)]
pub(crate) fn remove(_home: &std::path::Path) -> std::io::Result<bool> {
    remove_run_value(&mut crate::bridge::autostart::SystemRunKey)
}

/// Takes the tray icon of this user out of the start at login. `false`: it
/// was not there.
#[cfg(target_os = "linux")]
pub(crate) fn remove(home: &Path) -> std::io::Result<bool> {
    remove_file(&autostart_entry(home))
}

/// Takes the tray icon of this user out of the start at login. `false`: it
/// was not there.
#[cfg(target_os = "macos")]
pub(crate) fn remove(home: &Path) -> std::io::Result<bool> {
    remove_file(&launch_agent(home))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::autostart::MemoryRunKey;

    #[test]
    fn the_run_value_of_an_older_tray_icon_goes() {
        let mut key = MemoryRunKey::default();
        key.values.insert(
            RUN_VALUE_NAME.to_owned(),
            r#""C:\archestra.exe" tray --foreground"#.to_owned(),
        );
        key.values
            .insert("Archestra MCP bridge".to_owned(), "bridge".to_owned());
        assert!(remove_run_value(&mut key).expect("remove"));
        assert!(!key.values.contains_key(RUN_VALUE_NAME));
        // The value of the MCP bridge stays.
        assert!(key.values.contains_key("Archestra MCP bridge"));
        assert!(!remove_run_value(&mut key).expect("again"));
    }

    #[test]
    fn the_files_of_an_older_tray_icon_go() {
        let home = tempfile::tempdir().expect("home");
        for path in [autostart_entry(home.path()), launch_agent(home.path())] {
            std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
            std::fs::write(&path, "entry").expect("write");
            assert!(remove_file(&path).expect("remove"));
            assert!(!path.exists());
            assert!(!remove_file(&path).expect("again"));
        }
    }
}
