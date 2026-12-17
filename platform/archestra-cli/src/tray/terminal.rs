//! A terminal window that runs `archestra` with some words: "Filter out…"
//! in the menu runs `archestra sessions filter` there, where the person
//! watches Claude Code.

use std::path::Path;

/// Opens a terminal window with `<program> <words>`. `false`: none opened.
pub fn open(program: &Path, words: &[&str]) -> bool {
    #[cfg(target_os = "macos")]
    return macos(program, words);
    #[cfg(target_os = "linux")]
    return super::linux::run_in_terminal(program, words);
    #[cfg(windows)]
    return windows(program, words);
    #[allow(unreachable_code)]
    {
        let _ = (program, words);
        false
    }
}

/// Terminal opens a `.command` file and runs it in the person's shell.
#[cfg(target_os = "macos")]
fn macos(program: &Path, words: &[&str]) -> bool {
    use std::os::unix::fs::PermissionsExt;
    let script = std::env::temp_dir().join(format!("archestra-{}.command", words.join("-")));
    let line: Vec<String> = std::iter::once(program.to_string_lossy().into_owned())
        .chain(words.iter().map(|word| (*word).to_owned()))
        .map(|word| shell_quoted(&word))
        .collect();
    let text = format!("#!/bin/sh\nclear\nexec {}\n", line.join(" "));
    let written = std::fs::write(&script, text)
        .and_then(|()| std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700)));
    if let Err(error) = written {
        tracing::warn!(%error, "archestra could not write the script of the terminal");
        return false;
    }
    std::process::Command::new("open")
        .args(["-a", "Terminal"])
        .arg(&script)
        .status()
        .is_ok_and(|status| status.success())
}

/// A console window of its own.
#[cfg(windows)]
fn windows(program: &Path, words: &[&str]) -> bool {
    use std::os::windows::process::CommandExt;
    const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
    std::process::Command::new(program)
        .args(words)
        .creation_flags(CREATE_NEW_CONSOLE)
        .spawn()
        .is_ok()
}

/// A word for `sh`, in single quotes.
#[cfg(any(target_os = "macos", test))]
fn shell_quoted(word: &str) -> String {
    format!("'{}'", word.replace('\'', r"'\''"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_word_with_a_quote_stays_one_word() {
        assert_eq!(
            shell_quoted("/Users/me/it's/archestra"),
            r"'/Users/me/it'\''s/archestra'"
        );
    }
}
