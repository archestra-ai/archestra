//! git stores no credential of a marketplace of Archestra.
//!
//! The clone URL of a marketplace carries a credential. A client's
//! `plugin marketplace add` clones it with git, and git hands a credential
//! that worked to the credential helpers of the user: on macOS the git of
//! Xcode has `osxkeychain`, which writes it to the Keychain (and asks for a
//! keychain where there is none, as in a home of its own). The URL already
//! holds the credential, so the program keeps it out of every helper:
//!
//! [`without_credential_store`]: the command that clones gets the setting
//! `credential.helper` empty, which clears the list of helpers for each git
//! that it runs. It does not reach what the client runs later by itself
//! (Claude Code updates a marketplace with a new clone of its own).

use super::command::CommandEnv;

/// The environment of a command that runs git for a client: `env`, and an
/// empty `credential.helper` for each git it starts. Settings that the
/// environment gave git before give way to this one.
pub(crate) fn without_credential_store(env: &CommandEnv) -> CommandEnv {
    let mut env = env.clone();
    env.set.retain(|(name, _)| !name.starts_with("GIT_CONFIG_"));
    env.set.extend([
        ("GIT_CONFIG_COUNT".to_owned(), "1".into()),
        ("GIT_CONFIG_KEY_0".to_owned(), "credential.helper".into()),
        ("GIT_CONFIG_VALUE_0".to_owned(), "".into()),
    ]);
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_command_clears_the_credential_helpers_of_git() {
        let env = CommandEnv {
            set: vec![
                ("GIT_CONFIG_COUNT".to_owned(), "1".into()),
                ("GIT_CONFIG_KEY_0".to_owned(), "user.name".into()),
                ("HTTPS_PROXY".to_owned(), "http://proxy".into()),
            ],
            ..CommandEnv::default()
        };
        let cleared = without_credential_store(&env);
        let value = |name: &str| {
            cleared
                .set
                .iter()
                .find(|(set, _)| set == name)
                .map(|(_, value)| value.clone())
        };
        assert_eq!(value("GIT_CONFIG_COUNT"), Some("1".into()));
        assert_eq!(value("GIT_CONFIG_KEY_0"), Some("credential.helper".into()));
        assert_eq!(value("GIT_CONFIG_VALUE_0"), Some("".into()));
        assert_eq!(value("HTTPS_PROXY"), Some("http://proxy".into()));
    }

    /// git itself reads the setting from the environment as no helper: a
    /// credential that worked goes to no helper of the user.
    #[test]
    fn git_takes_the_empty_helper_from_the_environment() {
        let folder = tempfile::tempdir().expect("folder");
        let git = |env: &[(&str, &str)]| {
            std::process::Command::new("git")
                .args(["config", "--get-all", "credential.helper"])
                .current_dir(folder.path())
                .env("HOME", folder.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .envs(env.iter().copied())
                .output()
        };
        // A helper of the user, as `osxkeychain` is in the config of Xcode.
        std::fs::write(
            folder.path().join(".gitconfig"),
            "[credential]
	helper = osxkeychain
",
        )
        .expect("the config of the user");
        let last = |env: &[(&str, &str)]| {
            git(env).ok().map(|out| {
                String::from_utf8_lossy(&out.stdout)
                    .lines()
                    .last()
                    .map(str::to_owned)
            })
        };
        let Some(before) = last(&[]) else {
            return; // No git on this computer.
        };
        assert_eq!(before.as_deref(), Some("osxkeychain"));
        assert_eq!(
            last(&[
                ("GIT_CONFIG_COUNT", "1"),
                ("GIT_CONFIG_KEY_0", "credential.helper"),
                ("GIT_CONFIG_VALUE_0", ""),
            ])
            .flatten()
            .as_deref(),
            Some("")
        );
    }
}
