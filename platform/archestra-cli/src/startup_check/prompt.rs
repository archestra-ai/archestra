//! The managed instructions are passed to the app as
//! `--append-system-prompt-file <file>`, unless the launch already sets a
//! system prompt or starts a utility of the app.

use std::path::Path;

use super::descriptor::PromptRules;

/// The flag that passes the instructions file.
pub const PROMPT_FLAG: &str = "--append-system-prompt-file";

/// Whether this launch gets the instructions. Only arguments before a
/// literal `--` are options; after it they belong to the prompt.
pub fn wants_prompt(rules: &PromptRules, arguments: &[String]) -> bool {
    if let Some(first) = arguments.first()
        && rules.skip_subcommands.iter().any(|name| name == first)
    {
        return false;
    }
    !arguments
        .iter()
        .take_while(|argument| argument.as_str() != "--")
        .any(|argument| {
            rules.skip_flags.iter().any(|flag| {
                argument == flag
                    || argument
                        .strip_prefix(flag.as_str())
                        .is_some_and(|rest| rest.starts_with('='))
            })
        })
}

/// The arguments to put before the user's, when the file has instructions.
pub fn prompt_arguments(
    rules: &PromptRules,
    arguments: &[String],
    prompt_file: &Path,
) -> Option<[String; 2]> {
    let has_text =
        std::fs::metadata(prompt_file).is_ok_and(|meta| meta.is_file() && meta.len() > 0);
    (has_text && wants_prompt(rules, arguments)).then(|| {
        [
            PROMPT_FLAG.to_owned(),
            prompt_file.to_string_lossy().into_owned(),
        ]
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Today's lists (the startup guard's prompt step).
    fn rules() -> PromptRules {
        PromptRules {
            skip_subcommands: [
                "auth",
                "mcp",
                "plugin",
                "plugins",
                "install",
                "uninstall",
                "update",
                "upgrade",
                "doctor",
                "setup-token",
                "completion",
                "completions",
                "config",
                "agents",
                "login",
                "logout",
                "mcp-server",
                "app-server",
                "remote-control",
                "app",
                "sandbox",
                "debug",
                "apply",
                "a",
                "archive",
                "delete",
                "unarchive",
                "cloud",
                "exec-server",
                "features",
                "help",
            ]
            .map(str::to_owned)
            .to_vec(),
            skip_flags: [
                "--system-prompt",
                "--system-prompt-file",
                "--append-system-prompt",
                "--append-system-prompt-file",
                "--help",
                "-h",
                "--version",
                "-v",
            ]
            .map(str::to_owned)
            .to_vec(),
        }
    }

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|argument| (*argument).to_owned()).collect()
    }

    #[test]
    fn follows_the_prompt_table() {
        let cases: &[(&[&str], bool)] = &[
            (&[], true),
            (&["fix the bug"], true),
            (&["-p", "hello"], true),
            (&["--model", "opus"], true),
            (&["mcp", "list"], false),
            (&["agents"], false),
            (&["help"], false),
            (&["--system-prompt", "x"], false),
            (&["--system-prompt=x"], false),
            (&["--append-system-prompt-file=/a"], false),
            (&["--help"], false),
            (&["-v"], false),
            (&["--", "--help"], true),
            (&["chat", "--", "-h"], true),
            (&["--system-prompts"], true),
            (&["say", "mcp"], true),
        ];
        for (list, expected) in cases {
            assert_eq!(wants_prompt(&rules(), &args(list)), *expected, "{list:?}");
        }
    }

    #[test]
    fn needs_a_file_with_text() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("claude-code.prompt.md");
        assert_eq!(prompt_arguments(&rules(), &[], &file), None);
        std::fs::write(&file, "").unwrap();
        assert_eq!(prompt_arguments(&rules(), &[], &file), None);
        std::fs::write(&file, "Use the gateway.").unwrap();
        assert_eq!(
            prompt_arguments(&rules(), &[], &file),
            Some([PROMPT_FLAG.to_owned(), file.to_string_lossy().into_owned()])
        );
        assert_eq!(prompt_arguments(&rules(), &args(&["mcp"]), &file), None);
    }
}
