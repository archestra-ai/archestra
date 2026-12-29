//! `~/.archestra/connect/config.json`: the deployment the last
//! `archestra connect` set an app up for. A later run with no `--url` uses
//! it, and so does `archestra update` on a computer with no MCP bridge.
//! The file goes when no app is connected any more.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::files;
use crate::layout;

const FORMAT: u64 = 1;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigFile {
    format: u64,
    base_url: String,
}

pub fn config_path(home: &Path) -> PathBuf {
    layout::connect_dir(home).join("config.json")
}

/// The deployment of the last connect. None: no file, or one this program
/// cannot read.
pub fn base_url(home: &Path) -> Option<String> {
    let text = fs::read_to_string(config_path(home)).ok()?;
    let file: ConfigFile = serde_json::from_str(&text).ok()?;
    (file.format == FORMAT && !file.base_url.is_empty()).then_some(file.base_url)
}

/// Keeps the deployment for the next run.
pub fn save(home: &Path, base_url: &str) -> io::Result<()> {
    if self::base_url(home).as_deref() == Some(base_url) {
        return Ok(());
    }
    let path = config_path(home);
    if let Some(folder) = path.parent() {
        fs::create_dir_all(folder)?;
    }
    let file = ConfigFile {
        format: FORMAT,
        base_url: base_url.to_owned(),
    };
    let mut text = serde_json::to_string_pretty(&file).map_err(io::Error::other)?;
    text.push('\n');
    files::write_private(&path, text.as_bytes())
}

/// Removes the file when no app has a receipt any more, and the folders of
/// `archestra connect` that are empty then. A disconnect of the last app
/// leaves nothing of the setups on the computer.
pub fn forget_when_unused(home: &Path) {
    let connections = layout::connections_dir(home);
    let has_receipt = fs::read_dir(&connections)
        .map(|entries| entries.flatten().next().is_some())
        .unwrap_or(false);
    if has_receipt {
        return;
    }
    let _ = fs::remove_file(config_path(home));
    let _ = fs::remove_dir(connections);
    let _ = fs::remove_dir(layout::connect_dir(home));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_deployment_is_kept_until_no_app_is_connected() {
        let home = tempfile::tempdir().expect("home");
        assert_eq!(base_url(home.path()), None);
        save(home.path(), "https://archestra.example.com").expect("save");
        assert_eq!(
            base_url(home.path()).as_deref(),
            Some("https://archestra.example.com")
        );

        // An app is connected: the file stays.
        let connections = layout::connections_dir(home.path());
        fs::create_dir_all(&connections).expect("folder");
        fs::write(connections.join("claude-code.json"), "{}").expect("receipt");
        forget_when_unused(home.path());
        assert!(config_path(home.path()).exists());

        fs::remove_file(connections.join("claude-code.json")).expect("remove");
        forget_when_unused(home.path());
        assert!(!layout::connect_dir(home.path()).exists());
        assert!(!connections.exists());
    }

    #[test]
    fn a_file_of_a_newer_program_is_not_used() {
        let home = tempfile::tempdir().expect("home");
        let path = config_path(home.path());
        fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        fs::write(&path, r#"{"format":2,"baseUrl":"https://a.example"}"#).expect("write");
        assert_eq!(base_url(home.path()), None);
    }
}
