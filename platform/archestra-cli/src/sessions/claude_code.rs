//! The MCP server of the sessions ([`super::mcp`]) in Claude Code: whether
//! Claude Code has it, and adding it, for all the folders of the user.
//! `archestra sessions mcp install` and the button of the review window use
//! these. Both run `claude mcp`, so Claude Code keeps its own config.

use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

use crate::connect::command::{CommandEnv, find_program};

/// The name of the MCP server in Claude Code.
pub const MCP_NAME: &str = "archestra-sessions";

/// Whether Claude Code has the MCP server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpState {
    /// Claude Code has an MCP server of this name, in any scope.
    Added,
    NotAdded,
    /// `claude` is not on the `PATH`.
    NoClaude,
}

/// How an add ended, for a person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Added {
    /// Claude Code has it now.
    Now,
    /// Claude Code had it already, with this program.
    Already,
}

impl Added {
    pub fn text(&self) -> String {
        match self {
            Self::Now => format!(
                "Added {MCP_NAME} to Claude Code. In a new Claude Code session, ask Claude to help you choose the sessions to upload to the Dreamer."
            ),
            Self::Already => format!(
                "Claude Code has {MCP_NAME} already. In a Claude Code session, ask Claude to help you choose the sessions to upload to the Dreamer."
            ),
        }
    }
}

/// The program that Claude Code runs: the copy in `~/.archestra/bin`,
/// which stays where it is across updates, else this program.
pub fn program(home: &Path) -> PathBuf {
    let installed = crate::layout::program_path(home);
    if installed.is_file() {
        return installed;
    }
    std::env::current_exe().unwrap_or(installed)
}

/// The arguments of `claude` that add the MCP server.
pub fn add_arguments(program: &Path) -> Vec<String> {
    [
        "mcp",
        "add",
        "--scope",
        "user",
        MCP_NAME,
        "--",
        &program.to_string_lossy(),
        "sessions",
        "mcp",
    ]
    .iter()
    .map(|word| (*word).to_owned())
    .collect()
}

/// The command that adds the MCP server, as a person types it.
pub fn add_command(program: &Path) -> String {
    let words: Vec<String> = add_arguments(program)
        .iter()
        .map(|word| shell_word(word))
        .collect();
    format!("claude {}", words.join(" "))
}

fn shell_word(word: &str) -> String {
    if !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '\\'))
    {
        word.to_owned()
    } else {
        format!("\"{word}\"")
    }
}

/// `claude` on the `PATH` of this process, else where a terminal of the
/// user finds it: a run that the OS started (the tray icon) has a short
/// `PATH`, and asks the shell for its own ([`crate::user_path`]).
fn claude() -> Option<PathBuf> {
    let find = |path: Option<std::ffi::OsString>| {
        find_program(
            "claude",
            &CommandEnv {
                path,
                pathext: std::env::var_os("PATHEXT"),
                ..CommandEnv::default()
            },
        )
    };
    find(std::env::var_os("PATH")).or_else(|| find(crate::user_path::path()))
}

fn run(claude: &Path, arguments: &[String]) -> std::io::Result<Output> {
    let mut command = Command::new(claude);
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(path) = crate::user_path::path() {
        command.env("PATH", path);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // From the tray icon: no console window.
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    command.output()
}

/// What `claude mcp get` says of the MCP server: `None` when Claude Code
/// has none of this name.
fn get(claude: &Path) -> std::io::Result<Option<String>> {
    let output = run(claude, &["mcp".into(), "get".into(), MCP_NAME.into()])?;
    Ok(output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).into_owned()))
}

/// Whether Claude Code has the MCP server. It runs `claude`, so a window
/// asks off its thread.
pub fn state() -> McpState {
    let Some(claude) = claude() else {
        return McpState::NoClaude;
    };
    match get(&claude) {
        Ok(Some(_)) => McpState::Added,
        _ => McpState::NotAdded,
    }
}

/// Adds the MCP server to Claude Code for all the folders of the user. One
/// of this name with another program is replaced. `Err`: why not, with the
/// command to run by hand.
pub fn add(home: &Path) -> Result<Added, String> {
    let program = program(home);
    let by_hand = add_command(&program);
    let Some(claude) = claude() else {
        return Err(format!(
            "Claude Code is not on the PATH. Install it, or add the MCP server with: {by_hand}"
        ));
    };
    let failed = |why: String| {
        format!("Claude Code did not add the MCP server: {why}. Add it with: {by_hand}")
    };
    match get(&claude) {
        Ok(Some(shown)) if shown.contains(&*program.to_string_lossy()) => {
            return Ok(Added::Already);
        }
        Ok(Some(_)) => {
            // Another program under this name, from an earlier install.
            let remove: Vec<String> = ["mcp", "remove", MCP_NAME, "--scope", "user"]
                .iter()
                .map(|word| (*word).to_owned())
                .collect();
            let _ = run(&claude, &remove);
        }
        Ok(None) => {}
        Err(error) => return Err(failed(error.to_string())),
    }
    let output =
        run(&claude, &add_arguments(&program)).map_err(|error| failed(error.to_string()))?;
    if output.status.success() {
        return Ok(Added::Now);
    }
    let said = String::from_utf8_lossy(&output.stderr);
    let said = said.trim();
    let said = if said.is_empty() {
        String::from_utf8_lossy(&output.stdout).trim().to_owned()
    } else {
        said.to_owned()
    };
    Err(failed(if said.is_empty() {
        format!("it ended with {}", output.status)
    } else {
        said.lines().last().unwrap_or_default().to_owned()
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_by_hand_quotes_a_path_with_spaces() {
        let program = Path::new("/Users/a b/.archestra/bin/archestra");
        assert_eq!(
            add_command(program),
            "claude mcp add --scope user archestra-sessions -- \"/Users/a b/.archestra/bin/archestra\" sessions mcp"
        );
    }
}
