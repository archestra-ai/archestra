//! Install a self-contained local Claude Code marketplace from the CLI binary.
//! The picker and hooks share one implementation of gateway sign-in and MCP.

use std::io::{self, BufRead, Write};
use std::path::Path;
use std::process::{Command, ExitCode};

use crate::{connect::files, contexts, layout};

#[derive(Debug, PartialEq, Eq)]
pub enum PluginAction {
    Install,
    Configure,
}

macro_rules! assets {
    ($($path:literal),+ $(,)?) => {
        &[$(($path, include_bytes!(concat!("../../../", $path)))),+]
    };
}

// Only ship runtime files. No repository, git or package manager is needed.
const BUNDLE: &[(&str, &[u8])] = assets![
    ".claude-plugin/marketplace.json",
    "plugins/experimental-archestra-handoff/.claude-plugin/plugin.json",
    "plugins/experimental-archestra-handoff/agents/remote.md",
    "plugins/experimental-archestra-handoff/auth.mjs",
    "plugins/experimental-archestra-handoff/client.mjs",
    "plugins/experimental-archestra-handoff/gateway.mjs",
    "plugins/experimental-archestra-handoff/hooks/hooks.json",
    "plugins/experimental-archestra-handoff/hooks/register.js",
    "plugins/experimental-archestra-handoff/runtime.mjs",
    "plugins/experimental-archestra-handoff/setup.mjs",
    "plugins/experimental-archestra-handoff/skills/delegate/SKILL.md",
];

fn unpack(root: &Path) -> io::Result<()> {
    for &(path, contents) in BUNDLE {
        files::write_private(&root.join(path), contents)?;
    }
    Ok(())
}

fn confirm(mut input: impl BufRead, mut output: impl Write) -> io::Result<bool> {
    writeln!(
        output,
        "this is experimental feature, it might and will be broken in fugure releases"
    )?;
    write!(output, "proceed? y/n ")?;
    output.flush()?;
    let mut answer = String::new();
    input.read_line(&mut answer)?;
    Ok(answer.trim().eq_ignore_ascii_case("y"))
}

pub fn run(action: PluginAction) -> io::Result<ExitCode> {
    if action == PluginAction::Install && !confirm(io::stdin().lock(), io::stdout().lock())? {
        println!("Installation canceled.");
        return Ok(ExitCode::SUCCESS);
    }
    let home = std::env::home_dir().ok_or_else(|| io::Error::other("No home directory"))?;
    let root = layout::archestra_dir(&home).join("plugins/claude-code");
    let picker = root.join("plugins/experimental-archestra-handoff/setup.mjs");
    if action == PluginAction::Install {
        unpack(&root)?;
    } else if !picker.is_file() {
        return Err(io::Error::other(
            "Run archestra plugin install experimental-archestra-handoff first.",
        ));
    }
    let mut command = Command::new("node");
    command.arg(picker);
    if action == PluginAction::Install {
        command.arg("--install");
    }
    if let contexts::Loaded::Ready(known) = contexts::load(&home)
        && let Some(current) = known.current()
    {
        command.arg("--origin").arg(&current.base_url);
    }
    let status = command.status().map_err(|e| {
        io::Error::other(format!(
            "Cannot run the plugin setup. Check that Node.js 20+ is installed. {e}"
        ))
    })?;
    Ok(if status.success() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_explicit_y_accepts_the_experimental_warning() {
        for answer in ["n", "", "\n", "yes", "later", "y", "Y\r\n"] {
            let mut out = Vec::new();
            let accepted = confirm(answer.as_bytes(), &mut out).unwrap();
            assert_eq!(accepted, matches!(answer, "y" | "Y\r\n"));
            assert_eq!(
                String::from_utf8(out).unwrap(),
                "this is experimental feature, it might and will be broken in fugure releases\nproceed? y/n "
            );
        }
    }

    #[test]
    fn marketplace_includes_the_installed_runtime_and_picker() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        unpack(root).unwrap();
        let marketplace: serde_json::Value = serde_json::from_slice(
            &std::fs::read(root.join(".claude-plugin/marketplace.json")).unwrap(),
        )
        .unwrap();
        let plugin = root.join(marketplace["plugins"][0]["source"].as_str().unwrap());
        assert!(plugin.join("setup.mjs").is_file());
        assert!(plugin.join("auth.mjs").is_file());
        assert!(plugin.join("hooks/register.js").is_file());
        assert!(!plugin.join("runtime.test.mjs").exists());
    }
}
