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
//! that it runs. Each command of the program that makes a client clone or
//! fetch the marketplace gets it: the registration of a connect, the
//! registration that a rollback makes again, and the refresh after the
//! client exits ([`keep_from_credential_store`]).
//!
//! It does not reach what the client runs by itself: a setup turns on the
//! automatic update of the marketplace, and Claude Code then fetches it at
//! launch with the helpers of the user.

use std::process::Command;

use super::command::CommandEnv;

/// The environment of a command that runs git for a client: `env`, and an
/// empty `credential.helper` for each git it starts. The setting goes after
/// those that the command already gives git in its environment (its own,
/// else those of this process), which stay as they are.
pub(crate) fn without_credential_store(env: &CommandEnv) -> CommandEnv {
    let inherited = std::env::var("GIT_CONFIG_COUNT").ok();
    after_settings(env, inherited.as_deref())
}

/// The same for a command that starts with the environment of this
/// process.
pub(crate) fn keep_from_credential_store(command: &mut Command) {
    for (name, value) in without_credential_store(&CommandEnv::default()).set {
        command.env(name, value);
    }
}

/// As [`without_credential_store`], with the `GIT_CONFIG_COUNT` that the
/// command inherits given.
fn after_settings(env: &CommandEnv, inherited_count: Option<&str>) -> CommandEnv {
    const COUNT: &str = "GIT_CONFIG_COUNT";
    let mut env = env.clone();
    let own = env
        .set
        .iter()
        .rev()
        .find(|(name, _)| name == COUNT)
        .map(|(_, value)| value.to_string_lossy().into_owned());
    let removed = env.remove.iter().any(|name| name == COUNT);
    // A count that git cannot read makes it fail anyway: the settings
    // start again with this one.
    let count = own
        .or_else(|| inherited_count.filter(|_| !removed).map(str::to_owned))
        .and_then(|count| count.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let key = format!("GIT_CONFIG_KEY_{count}");
    let value = format!("GIT_CONFIG_VALUE_{count}");
    let ours = |name: &str| name == COUNT || name == key || name == value;
    env.set.retain(|(name, _)| !ours(name));
    env.remove.retain(|name| !ours(name));
    env.set.extend([
        (COUNT.to_owned(), (count + 1).to_string().into()),
        (key, "credential.helper".into()),
        (value, "".into()),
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
        let cleared = after_settings(&env, Some("3"));
        let value = |name: &str| value_of(&cleared, name);
        // The command's own setting stays, and the helper goes after it.
        assert_eq!(value("GIT_CONFIG_COUNT"), Some("2".into()));
        assert_eq!(value("GIT_CONFIG_KEY_0"), Some("user.name".into()));
        assert_eq!(value("GIT_CONFIG_KEY_1"), Some("credential.helper".into()));
        assert_eq!(value("GIT_CONFIG_VALUE_1"), Some("".into()));
        assert_eq!(value("HTTPS_PROXY"), Some("http://proxy".into()));
    }

    fn value_of(env: &CommandEnv, name: &str) -> Option<std::ffi::OsString> {
        env.set
            .iter()
            .rev()
            .find(|(set, _)| set == name)
            .map(|(_, value)| value.clone())
    }

    /// Settings that the user gives git in the environment of this process
    /// (a CA for a proxy, say) and the other `GIT_CONFIG_*` variables stay.
    #[test]
    fn the_inherited_settings_of_git_stay() {
        let env = CommandEnv {
            set: vec![(
                "GIT_CONFIG_GLOBAL".to_owned(),
                "/etc/gitconfig.d/user".into(),
            )],
            ..CommandEnv::default()
        };
        let cleared = after_settings(&env, Some("2"));
        assert_eq!(value_of(&cleared, "GIT_CONFIG_COUNT"), Some("3".into()));
        assert_eq!(
            value_of(&cleared, "GIT_CONFIG_KEY_0"),
            None,
            "inherited, untouched"
        );
        assert_eq!(
            value_of(&cleared, "GIT_CONFIG_KEY_2"),
            Some("credential.helper".into())
        );
        assert_eq!(
            value_of(&cleared, "GIT_CONFIG_GLOBAL"),
            Some("/etc/gitconfig.d/user".into())
        );
        // None inherited, or a count the command removes: the helper is the
        // first setting.
        for (env, inherited) in [
            (CommandEnv::default(), None),
            (
                CommandEnv {
                    remove: vec!["GIT_CONFIG_COUNT".to_owned()],
                    ..CommandEnv::default()
                },
                Some("4"),
            ),
        ] {
            let cleared = after_settings(&env, inherited);
            assert_eq!(value_of(&cleared, "GIT_CONFIG_COUNT"), Some("1".into()));
            assert_eq!(
                value_of(&cleared, "GIT_CONFIG_KEY_0"),
                Some("credential.helper".into())
            );
            assert!(cleared.remove.is_empty());
        }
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
