//! What the person chose to connect, for every app and every deployment of
//! this computer: the parts that stay off (`~/.archestra/connect/choice.json`).
//! The tray icon's "Choose what to connect" and `archestra parts` write it;
//! every connect and reconnect leaves these parts out, as it leaves out the
//! parts an app's receipt keeps off.

use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use super::plan::Part;

/// The parts a person chooses, in the order the menu shows them.
pub const CHOOSABLE: [Part; 4] = [Part::Proxy, Part::Tools, Part::Skills, Part::Plugins];

const FORMAT: u32 = 1;

/// The words of a part where the person chooses it: the tools are the MCP
/// gateway's.
pub fn label(part: Part) -> &'static str {
    match part {
        Part::Tools => "MCP gateway",
        other => other.label(),
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct Choice {
    format: u32,
    #[serde(default)]
    off: Vec<Part>,
}

fn path(home: &Path) -> PathBuf {
    crate::layout::connect_dir(home).join("choice.json")
}

/// The parts that stay off for every app. None when nothing was chosen, or
/// the file cannot be read: a broken file turns nothing off.
pub fn off(home: &Path) -> Vec<Part> {
    std::fs::read_to_string(path(home))
        .ok()
        .and_then(|text| serde_json::from_str::<Choice>(&text).ok())
        .map(|choice| {
            choice
                .off
                .into_iter()
                .filter(|part| CHOOSABLE.contains(part))
                .collect()
        })
        .unwrap_or_default()
}

/// Turns `part` on or off for every app from now on.
pub fn set(home: &Path, part: Part, on: bool) -> io::Result<()> {
    let mut off = off(home);
    off.retain(|kept| *kept != part);
    if !on {
        off.push(part);
    }
    off.sort_by_key(|part| CHOOSABLE.iter().position(|choosable| choosable == part));
    let choice = Choice {
        format: FORMAT,
        off,
    };
    let mut text = serde_json::to_string_pretty(&choice).map_err(io::Error::other)?;
    text.push('\n');
    let file = path(home);
    if let Some(folder) = file.parent() {
        std::fs::create_dir_all(folder)?;
    }
    crate::bridge::files::replace_file(&file, |temporary| std::fs::write(temporary, &text))
}

/// `kept` and the parts chosen off for every app, each once.
pub fn with_chosen(home: &Path, kept: &[Part]) -> Vec<Part> {
    let mut all = kept.to_vec();
    for part in off(home) {
        if !all.contains(&part) {
            all.push(part);
        }
    }
    all
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_choice_is_kept_and_joins_what_an_app_keeps_off() {
        let home = tempfile::tempdir().expect("home");
        assert!(off(home.path()).is_empty());
        set(home.path(), Part::Tools, false).expect("off");
        set(home.path(), Part::Proxy, false).expect("off");
        assert_eq!(off(home.path()), vec![Part::Proxy, Part::Tools]);
        assert_eq!(
            with_chosen(home.path(), &[Part::Launch, Part::Proxy]),
            vec![Part::Launch, Part::Proxy, Part::Tools]
        );
        set(home.path(), Part::Proxy, true).expect("on");
        assert_eq!(off(home.path()), vec![Part::Tools]);
    }

    #[test]
    fn a_broken_file_turns_nothing_off() {
        let home = tempfile::tempdir().expect("home");
        let file = path(home.path());
        std::fs::create_dir_all(file.parent().expect("folder")).expect("folder");
        std::fs::write(&file, "{not json").expect("write");
        assert!(off(home.path()).is_empty());
    }
}
