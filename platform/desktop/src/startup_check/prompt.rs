//! The managed instructions are passed to the app as
//! `--append-system-prompt-file <file>` (Claude Code) or as
//! `-c developer_instructions="<text>"` (Codex), unless the launch already
//! sets a system prompt or starts a utility of the app.

use std::path::Path;

use super::descriptor::{PromptRules, PromptStyle};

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
/// `codex_home`: the folder of Codex's `config.toml`.
pub fn prompt_arguments(
    rules: &PromptRules,
    arguments: &[String],
    prompt_file: &Path,
    codex_home: &Path,
) -> Option<Vec<String>> {
    match rules.style {
        PromptStyle::AppendSystemPromptFile => {
            let has_text =
                std::fs::metadata(prompt_file).is_ok_and(|meta| meta.is_file() && meta.len() > 0);
            (has_text && wants_prompt(rules, arguments)).then(|| {
                vec![
                    PROMPT_FLAG.to_owned(),
                    prompt_file.to_string_lossy().into_owned(),
                ]
            })
        }
        PromptStyle::CodexDeveloperInstructions => {
            if !wants_prompt(rules, arguments) || codex_config_overridden(arguments) {
                return None;
            }
            let prompt = std::fs::read_to_string(prompt_file)
                .ok()
                .filter(|text| !text.is_empty())?;
            let text = match codex_developer_instructions(codex_home) {
                Some(existing) if !existing.is_empty() => format!("{existing}\n\n{prompt}"),
                _ => prompt,
            };
            Some(vec![
                "-c".to_owned(),
                format!("developer_instructions={}", toml_basic_string(&text)),
            ])
        }
        PromptStyle::Unknown => None,
    }
}

/// The `-c` keys that leave Codex's instruction layers as they are.
const CODEX_MODEL_KEYS: [&str; 3] = ["model", "model_provider", "model_reasoning_effort"];

/// Options that make Codex read another configuration.
const CODEX_CONFIG_FLAGS: [&str; 6] = [
    "-C",
    "-p",
    "--cd",
    "--profile",
    "--remote",
    "--ignore-user-config",
];

/// The launch chooses its own Codex configuration: a `-c`/`--config` other
/// than the model's, a profile, another folder or a remote. Its choice then
/// wins over the instructions (as with the startup guard's helper). Only
/// arguments before a literal `--` count.
pub fn codex_config_overridden(arguments: &[String]) -> bool {
    let mut words = arguments
        .iter()
        .map(String::as_str)
        .take_while(|argument| *argument != "--");
    while let Some(argument) = words.next() {
        let value = if argument == "-c" || argument == "--config" {
            Some(words.next().unwrap_or(""))
        } else if let Some(value) = argument.strip_prefix("--config=") {
            Some(value)
        } else if argument.starts_with("--") {
            None
        } else {
            argument
                .strip_prefix("-c")
                .filter(|value| !value.is_empty())
        };
        if let Some(value) = value {
            if !sets_a_model_key(value) {
                return true;
            }
            continue;
        }
        let named = CODEX_CONFIG_FLAGS.iter().any(|flag| {
            argument
                .strip_prefix(flag)
                .is_some_and(|rest| rest.is_empty() || rest.starts_with('='))
        });
        let joined =
            (argument.starts_with("-C") || argument.starts_with("-p")) && argument.len() > 2;
        if named || joined {
            return true;
        }
    }
    false
}

fn sets_a_model_key(value: &str) -> bool {
    CODEX_MODEL_KEYS.iter().any(|key| {
        value
            .strip_prefix(key)
            .is_some_and(|rest| rest.trim_start().starts_with('='))
    })
}

/// The root `developer_instructions` of `{codex_home}/config.toml`, when it
/// is a string. A missing or broken file has none.
pub fn codex_developer_instructions(codex_home: &Path) -> Option<String> {
    let text = std::fs::read_to_string(codex_home.join("config.toml")).ok()?;
    let document: toml_edit::DocumentMut = text.parse().ok()?;
    document
        .get("developer_instructions")?
        .as_str()
        .map(str::to_owned)
}

/// `text` as a TOML basic string: in `"`, with `\`, `"` and the control
/// characters escaped.
pub fn toml_basic_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for character in text.chars() {
        match character {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\t' => out.push_str("\\t"),
            '\r' => out.push_str("\\r"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            control @ ('\u{0}'..='\u{1f}' | '\u{7f}') => {
                out.push_str(&format!("\\u{:04X}", u32::from(control)));
            }
            other => out.push(other),
        }
    }
    out.push('"');
    out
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
            style: PromptStyle::AppendSystemPromptFile,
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
        let home = dir.path();
        assert_eq!(prompt_arguments(&rules(), &[], &file, home), None);
        std::fs::write(&file, "").unwrap();
        assert_eq!(prompt_arguments(&rules(), &[], &file, home), None);
        std::fs::write(&file, "Use the gateway.").unwrap();
        assert_eq!(
            prompt_arguments(&rules(), &[], &file, home),
            Some(vec![
                PROMPT_FLAG.to_owned(),
                file.to_string_lossy().into_owned()
            ])
        );
        assert_eq!(
            prompt_arguments(&rules(), &args(&["mcp"]), &file, home),
            None
        );
        // A style from a newer deployment: no argument.
        let later = PromptRules {
            style: PromptStyle::Unknown,
            ..rules()
        };
        assert_eq!(prompt_arguments(&later, &[], &file, home), None);
    }

    fn codex_rules() -> PromptRules {
        PromptRules {
            style: PromptStyle::CodexDeveloperInstructions,
            ..rules()
        }
    }

    /// The text Codex reads from `-c developer_instructions=<value>`.
    fn codex_text(pair: &[String]) -> String {
        assert_eq!(pair.len(), 2);
        assert_eq!(pair[0], "-c");
        let value = pair[1].strip_prefix("developer_instructions=").unwrap();
        assert!(value.starts_with('"') && !value.starts_with("\"\"\""));
        let document: toml_edit::DocumentMut = format!("x = {value}").parse().unwrap();
        document["x"].as_str().unwrap().to_owned()
    }

    #[test]
    fn codex_gets_the_instructions_after_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("codex.prompt.md");
        let home = dir.path().join("codex-home");
        assert_eq!(prompt_arguments(&codex_rules(), &[], &file, &home), None);
        std::fs::write(&file, "").unwrap();
        assert_eq!(prompt_arguments(&codex_rules(), &[], &file, &home), None);

        // No config: only the managed text.
        let managed = "Use the \"gateway\".\nPaths: C:\\tmp\t'''\u{7f}\u{1}";
        std::fs::write(&file, managed).unwrap();
        let pair = prompt_arguments(&codex_rules(), &[], &file, &home).unwrap();
        assert_eq!(codex_text(&pair), managed);

        // The config's own instructions come first; a profile's do not count.
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.toml"),
            "model = \"gpt-5\"\ndeveloper_instructions = '''\nBe brief.'''\n\n[profiles.x]\ndeveloper_instructions = \"not this\"\n",
        )
        .unwrap();
        let pair = prompt_arguments(&codex_rules(), &[], &file, &home).unwrap();
        assert_eq!(codex_text(&pair), format!("Be brief.\n\n{managed}"));

        // Not a string, empty, only in a table, or a broken file: only the
        // managed text.
        for config in [
            "developer_instructions = 3\n",
            "developer_instructions = \"\"\n",
            "[developer_instructions]\nx = 1\n",
            "[tui]\ndeveloper_instructions = \"x\"\n",
            "developer_instructions = \"unclosed\n",
        ] {
            std::fs::write(home.join("config.toml"), config).unwrap();
            let pair = prompt_arguments(&codex_rules(), &[], &file, &home).unwrap();
            assert_eq!(codex_text(&pair), managed, "{config}");
        }

        // The skip rules of the descriptor still hold.
        for list in [&["mcp", "list"][..], &["--help"]] {
            assert_eq!(
                prompt_arguments(&codex_rules(), &args(list), &file, &home),
                None,
                "{list:?}"
            );
        }
    }

    #[test]
    fn codex_skips_the_instructions_for_its_own_configuration() {
        let cases: &[(&[&str], bool)] = &[
            (&[], false),
            (&["fix the bug"], false),
            (&["-c", "model=\"o3\""], false),
            (&["-c", "model_provider = \"openai\""], false),
            (&["--config", "model_reasoning_effort=high"], false),
            (&["--config=model=o3"], false),
            (&["-cmodel=o3"], false),
            (&["-m", "o3", "exec", "hi"], false),
            (&["-c", "sandbox_mode=\"x\""], true),
            (&["-c", "models=x"], true),
            (&["-c"], true),
            (&["--config"], true),
            (&["--config=web_search=\"live\""], true),
            (&["-csandbox=x"], true),
            (&["-c", "developer_instructions=\"x\""], true),
            (&["-C", "/work"], true),
            (&["-C/work"], true),
            (&["--cd", "/work"], true),
            (&["--cd=/work"], true),
            (&["-p", "fast"], true),
            (&["-pfast"], true),
            (&["--profile", "fast"], true),
            (&["--profile=fast"], true),
            (&["--remote", "ws://x"], true),
            (&["--ignore-user-config"], true),
            (&["exec", "-p", "fast", "hi"], true),
            (&["--", "-p", "fast"], false),
            (&["hi", "--", "-c", "x=1"], false),
            (&["--cdx"], false),
            (&["--profiles"], false),
        ];
        for (list, expected) in cases {
            assert_eq!(codex_config_overridden(&args(list)), *expected, "{list:?}");
        }

        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("codex.prompt.md");
        std::fs::write(&file, "Use the gateway.").unwrap();
        let with = |list: &[&str]| prompt_arguments(&codex_rules(), &args(list), &file, dir.path());
        assert!(with(&["-p", "fast"]).is_none());
        assert!(with(&["-m", "o3"]).is_some());
    }

    #[test]
    fn escapes_a_toml_basic_string() {
        assert_eq!(toml_basic_string("plain"), "\"plain\"");
        assert_eq!(
            toml_basic_string("a\"b\\c\nd\te\r\u{8}\u{c}\u{1b}\u{7f}é"),
            "\"a\\\"b\\\\c\\nd\\te\\r\\b\\f\\u001B\\u007Fé\""
        );
    }
}
