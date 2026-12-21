//! The files of a person's coding agents on this computer: what git says of a
//! session's folder ([`git`]), the Claude Code sessions ([`sessions`]), and
//! the rule files and skills those sessions read ([`setup`]), and the MCP
//! servers and skills of Claude Code and Codex ([`inventory`]). The upload of
//! sessions (`crate::sessions`) reads them from here.

pub(crate) mod git;
pub(crate) mod inventory;
pub(crate) mod sessions;
pub(crate) mod setup;

use std::ffi::OsString;
use std::path::{MAIN_SEPARATOR, Path, PathBuf};

/// The variable that moves the folder of Claude Code.
const CLAUDE_CONFIG_DIR: &str = "CLAUDE_CONFIG_DIR";
/// The characters at the start of a skill's file its description is looked
/// for in.
const FRONT_MATTER_CHARS: usize = 3000;
/// The characters of a skill's description.
const DESCRIPTION_CHARS: usize = 300;

/// The folder of Claude Code: `CLAUDE_CONFIG_DIR` when it is set, else
/// `~/.claude`.
pub(crate) fn claude_dir(home: &Path) -> PathBuf {
    claude_dir_of(home, std::env::var_os(CLAUDE_CONFIG_DIR))
}

fn claude_dir_of(home: &Path, variable: Option<OsString>) -> PathBuf {
    match variable {
        Some(value) if !value.is_empty() => PathBuf::from(value),
        _ => home.join(".claude"),
    }
}

/// The `description:` line of a skill's front matter.
pub(crate) fn description(text: &str) -> String {
    let start: String = text.chars().take(FRONT_MATTER_CHARS).collect();
    let found = start.lines().find_map(|line| {
        let value = line.strip_prefix("description:")?.trim();
        (!value.is_empty()).then_some(value)
    });
    let value = found.unwrap_or_default().trim_matches(['"', '\'']);
    if value.chars().count() <= DESCRIPTION_CHARS {
        return value.to_owned();
    }
    let mut cut: String = value.chars().take(DESCRIPTION_CHARS).collect();
    cut.push('…');
    cut
}

/// A path as a proposal shows it: in the home folder, from `~`. A path
/// that was made real (`canonicalize`) is matched with the real home folder.
pub(crate) fn tilde(home: &Path, path: &Path) -> String {
    let real = home.canonicalize().ok();
    let rest = path
        .strip_prefix(home)
        .ok()
        .or_else(|| path.strip_prefix(real.as_deref()?).ok());
    match rest {
        Some(rest) if rest.as_os_str().is_empty() => "~".to_owned(),
        Some(rest) => format!("~{MAIN_SEPARATOR}{}", rest.display()),
        None => path.display().to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_folder_of_claude_code_follows_its_variable() {
        let home = Path::new("/h");
        assert_eq!(claude_dir_of(home, None), home.join(".claude"));
        assert_eq!(claude_dir_of(home, Some("".into())), home.join(".claude"));
        assert_eq!(
            claude_dir_of(home, Some("/elsewhere/claude".into())),
            PathBuf::from("/elsewhere/claude")
        );
    }

    #[test]
    fn a_description_comes_from_the_front_matter_and_is_cut() {
        assert_eq!(
            description("---\nname: a\ndescription: \"Use when.\"\n---"),
            "Use when."
        );
        assert_eq!(description("no front matter"), "");
        let long = description(&format!("description: {}", "x".repeat(400)));
        assert_eq!(long.chars().count(), DESCRIPTION_CHARS + 1);
        assert!(long.ends_with('…'));
    }
}
