//! git stores no credential of a marketplace of Archestra.
//!
//! The clone URL of a marketplace carries a credential. A client's
//! `plugin marketplace add` clones it with git, and git hands a credential
//! that worked to the credential helpers of the user: on macOS the git of
//! Xcode has `osxkeychain`, which writes it to the Keychain (and asks for a
//! keychain where there is none, as in a home of its own). The URL already
//! holds the credential, so the program keeps it out of every helper.
//!
//! One setting does it, in two places: `credential.<address>.helper` empty,
//! which clears the list of helpers for the address of the marketplace and
//! for no other repository.
//!
//! - In the environment of the commands of the program that can make a
//!   client clone or fetch the marketplace ([`without_credential_store`]):
//!   every command of a connect, for the marketplaces of its plan, the
//!   registration that a rollback makes again, and the refresh after the
//!   client exits ([`keep_from_credential_store`]). It reaches only the git
//!   that those commands start.
//! - In the git config of the user ([`settle`]). It reaches what a client
//!   runs by itself: a setup turns on the automatic update of the
//!   marketplace, and Claude Code then checks it in the background of each
//!   session with the helpers of the user. A
//!   connect writes it through `git config --global`, and the undo of the
//!   marketplace takes it out again when the marketplace is gone
//!   ([`give_back`]).
//!
//! The setting of the config is the user's to change: a value that is
//! there is left as it is, and an undo takes out only the value that a
//! setup wrote, when it is still as written and no other connected app has
//! a marketplace at the address. git reads its config in order, so a
//! helper that the user adds after the setting gets the credential again.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;

use super::command::{CommandEnv, CommandOutput, CommandRunner};
use super::edit::StepError;
use super::journal::JournalEntry;
use super::progress::Line;
use super::receipt;
use super::steps::StepCx;
use super::undo::{NoHelper, Undo, UndoCx, UndoEntry};

const COUNT: &str = "GIT_CONFIG_COUNT";

/// The environment of a command that makes a client run git for the
/// marketplaces of `clone_urls`: `env`, and for the address of each an
/// empty `credential.<address>.helper`. The settings go after those that
/// the command already gives git in its environment (its own, else those
/// of this process), which stay as they are.
pub(crate) fn without_credential_store(env: &CommandEnv, clone_urls: &[&str]) -> CommandEnv {
    let mut addresses: Vec<String> = Vec::new();
    for address in clone_urls.iter().filter_map(|url| address(url)) {
        if !addresses.contains(&address) {
            addresses.push(address);
        }
    }
    let inherited = std::env::var("GIT_CONFIG_COUNT").ok();
    after_settings(env, inherited.as_deref(), &addresses)
}

/// The same for a command that starts with the environment of this
/// process, for the marketplaces at `addresses`.
pub(crate) fn keep_from_credential_store(command: &mut Command, addresses: &[String]) {
    let inherited = std::env::var("GIT_CONFIG_COUNT").ok();
    for (name, value) in after_settings(&CommandEnv::default(), inherited.as_deref(), addresses).set
    {
        command.env(name, value);
    }
}

/// The addresses that the marketplaces of a receipt's entries are
/// registered at now, as the client's own files say.
pub(crate) fn registered_addresses(entries: &[UndoEntry]) -> Vec<String> {
    let mut addresses = Vec::new();
    for entry in entries {
        let address = match &entry.undo {
            Undo::ClaudeCodeMarketplace(entry) => super::marketplace::registered_address(entry),
            Undo::CodexMarketplace(entry) => super::codex_marketplace::registered_address(entry),
            _ => None,
        };
        if let Some(address) = address.filter(|address| !addresses.contains(address)) {
            addresses.push(address);
        }
    }
    addresses
}

/// `env` with the setting for each address, given the `GIT_CONFIG_COUNT`
/// that the command inherits.
fn after_settings(
    env: &CommandEnv,
    inherited_count: Option<&str>,
    addresses: &[String],
) -> CommandEnv {
    let env = env.clone();
    // A setting that the command has already (that of the run) stays one.
    let addresses: Vec<&String> = addresses
        .iter()
        .filter(|address| {
            let key = key(address);
            !env.set.iter().any(|(name, value)| {
                name.starts_with("GIT_CONFIG_KEY_") && value.to_str() == Some(key.as_str())
            })
        })
        .collect();
    let settings: Vec<(String, OsString)> = addresses
        .into_iter()
        .map(|address| (key(address), OsString::new()))
        .collect();
    append_settings(env, inherited_count, settings)
}

/// `env` with these settings of git after those that it has: git reads
/// them from its environment, so none is in an argument or a file.
pub(crate) fn with_settings(env: &CommandEnv, settings: &[(&str, String)]) -> CommandEnv {
    let inherited = std::env::var("GIT_CONFIG_COUNT").ok();
    let settings = settings
        .iter()
        .map(|(key, value)| ((*key).to_owned(), OsString::from(value)))
        .collect();
    append_settings(env.clone(), inherited.as_deref(), settings)
}

fn append_settings(
    mut env: CommandEnv,
    inherited_count: Option<&str>,
    added: Vec<(String, OsString)>,
) -> CommandEnv {
    if added.is_empty() {
        return env;
    }
    let own = env
        .set
        .iter()
        .rev()
        .find(|(name, _)| name == COUNT)
        .map(|(_, value)| value.to_string_lossy().into_owned());
    let removed = env.remove.iter().any(|name| name == COUNT);
    // A count that git cannot read makes it fail anyway: the settings
    // start again with these.
    let count = own
        .or_else(|| inherited_count.filter(|_| !removed).map(str::to_owned))
        .and_then(|count| count.trim().parse::<usize>().ok())
        .unwrap_or(0);
    let end = count + added.len();
    let settings: Vec<(String, OsString)> = added
        .into_iter()
        .enumerate()
        .flat_map(|(index, (key, value))| {
            let at = count + index;
            [
                (format!("GIT_CONFIG_KEY_{at}"), key.into()),
                (format!("GIT_CONFIG_VALUE_{at}"), value),
            ]
        })
        .collect();
    let ours = |name: &str| name == COUNT || settings.iter().any(|(set, _)| set == name);
    env.set.retain(|(name, _)| !ours(name));
    env.remove.retain(|name| !ours(name));
    env.set.push((COUNT.to_owned(), end.to_string().into()));
    env.set.extend(settings);
    env
}

/// The address of a marketplace, as the setting names it: the clone URL
/// with no user part, query or fragment. `None`: the URL is not one of
/// `http` or `https` with a host, or it carries no credential, so git has
/// none of it to hand on.
pub(crate) fn address(clone_url: &str) -> Option<String> {
    let mut url = reqwest::Url::parse(clone_url).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return None;
    }
    if url.username().is_empty() && url.password().is_none() {
        return None;
    }
    url.set_username("").ok()?;
    url.set_password(None).ok()?;
    url.set_query(None);
    url.set_fragment(None);
    Some(url.to_string())
}

fn key(address: &str) -> String {
    format!("credential.{address}.helper")
}

/// What the git config of the user holds for a key.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Held {
    Nothing,
    /// One empty value: the setting.
    Setting,
    /// Other values: a helper of the user for the address.
    Other,
}

/// The git of the user, for its global config.
struct Git<'a> {
    runner: &'a dyn CommandRunner,
    program: PathBuf,
    env: CommandEnv,
}

impl<'a> Git<'a> {
    /// git with `env`, and with what makes its answers readable: its own
    /// words for a warning, whatever the language of the user, and no
    /// trace.
    fn find(runner: &'a dyn CommandRunner, env: &CommandEnv) -> Option<Self> {
        let program = runner.find("git", env)?;
        let mut env = env.clone();
        let ours = |name: &str| name == "LC_ALL" || name.starts_with("GIT_TRACE");
        env.set.retain(|(name, _)| !ours(name));
        env.remove.extend(
            [
                "GIT_TRACE",
                "GIT_TRACE2",
                "GIT_TRACE2_EVENT",
                "GIT_TRACE2_PERF",
                "GIT_TRACE_SETUP",
                "GIT_TRACE_PERFORMANCE",
            ]
            .map(str::to_owned),
        );
        env.set.push(("LC_ALL".to_owned(), "C".into()));
        Some(Self {
            runner,
            program,
            env,
        })
    }

    /// `git config --global` with `args`.
    fn config(&self, args: &[&str]) -> Option<CommandOutput> {
        let args: Vec<String> = ["config", "--global"]
            .iter()
            .chain(args)
            .map(|arg| (*arg).to_owned())
            .collect();
        self.runner.run(&self.program, &args, &self.env).ok()
    }

    /// `None`: git did not say. Any answer but the three that git gives is
    /// taken as none, so that nothing is changed on it. The answer has what
    /// git wrote to stderr too: its warnings are no values. The files that
    /// the config includes count, as they do for git.
    fn held(&self, key: &str) -> Option<Held> {
        let answer = self.config(&["--includes", "--get-all", key])?;
        let values: Vec<&str> = answer
            .output
            .lines()
            .filter(|line| !is_warning(line))
            .collect();
        match (answer.code, values.as_slice()) {
            (Some(1), []) => Some(Held::Nothing),
            (Some(0), [""]) => Some(Held::Setting),
            (Some(0), values) if values.iter().any(|value| !value.is_empty()) => Some(Held::Other),
            _ => None,
        }
    }

    fn set(&self, key: &str) -> bool {
        self.config(&[key, ""]).is_some_and(|answer| answer.success)
    }

    /// `true`: the config of the user has a helper after the setting of
    /// `address`. git reads the config in order, so that helper gets the
    /// credential in spite of the setting. (The config of the computer
    /// comes before that of the user.)
    fn helper_after(&self, address: &str) -> bool {
        let pattern = r"^credential\.(.*\.)?helper$";
        let Some(answer) = self.config(&["--includes", "--get-regexp", pattern]) else {
            return false;
        };
        let mut helpers = 0_usize;
        for line in answer.output.lines().filter(|line| !is_warning(line)) {
            let (name, value) = line.split_once(' ').unwrap_or((line, ""));
            let Some(of) = name
                .strip_prefix("credential.")
                .and_then(|rest| rest.strip_suffix("helper"))
            else {
                continue;
            };
            // The helpers of every address, or of one that `address` is in.
            // A pattern with a wildcard counts: git matches it by its own
            // rules.
            let of = of.strip_suffix('.').unwrap_or(of);
            let applies = of.is_empty()
                || of.contains('*')
                || address == of
                || address
                    .strip_prefix(of.trim_end_matches('/'))
                    .is_some_and(|rest| rest.starts_with('/'));
            if applies {
                helpers = if value.is_empty() { 0 } else { helpers + 1 };
            }
        }
        answer.code == Some(0) && helpers > 0
    }

    fn unset(&self, key: &str) -> bool {
        self.config(&["--unset-all", key])
            .is_some_and(|answer| answer.success)
    }
}

/// A line that git writes to stderr beside its answer.
fn is_warning(line: &str) -> bool {
    line.starts_with("warning:") || line.starts_with("hint:")
}

/// What a connect does about the setting of one marketplace.
pub(crate) struct Settled<'a> {
    git: Option<Git<'a>>,
    /// For the receipt: the settings of the setup, those of its earlier
    /// runs first.
    pub kept: Vec<NoHelper>,
    /// The setting that this run writes, or wrote before when the step
    /// runs again: a rollback takes it out.
    pub writes: Option<NoHelper>,
}

/// What a marketplace step knows of the setting before it looks.
pub(crate) struct Known<'a> {
    /// The settings in the old receipt's entry of the marketplace.
    pub old: &'a [NoHelper],
    /// What the step wrote before in this run, when it runs again.
    pub wrote: &'a [NoHelper],
}

/// Looks at the git config of the user for the marketplace of `clone_url`,
/// and changes nothing.
pub(crate) fn settle<'a>(clone_url: &str, known: &Known<'_>, cx: &'a StepCx<'_>) -> Settled<'a> {
    settle_with(clone_url, known, cx.runner, cx.command_env, &|address| {
        cx.paths
            .home()
            .map(|home| of_other_apps(address, home, &cx.app.client_id))
            .unwrap_or_default()
    })
}

fn settle_with<'a>(
    clone_url: &str,
    known: &Known<'_>,
    runner: &'a dyn CommandRunner,
    env: &'a CommandEnv,
    others: &dyn Fn(&str) -> Others,
) -> Settled<'a> {
    let mut settled = Settled {
        git: None,
        kept: known.old.to_vec(),
        writes: None,
    };
    let Some(address) = address(clone_url) else {
        return settled;
    };
    let Some(git) = Git::find(runner, env) else {
        return settled;
    };
    let wrote = known
        .wrote
        .iter()
        .find(|setting| setting.address == address);
    let recorded = settled
        .kept
        .iter()
        .position(|setting| setting.address == address);
    let mut keep = |setting: NoHelper| match recorded {
        Some(index) => settled.kept[index] = setting,
        None => settled.kept.push(setting),
    };
    match (git.held(&key(&address)), wrote) {
        (Some(Held::Nothing), _) => {
            let setting = NoHelper {
                address,
                was_present: false,
                file: wrote
                    .and_then(|wrote| wrote.file.clone())
                    .or_else(|| file_to_make(env)),
            };
            keep(setting.clone());
            settled.writes = Some(setting);
            settled.git = Some(git);
        }
        // The step runs again, and what it wrote is in place: it stays this
        // run's, for the rollback and for the receipt.
        (Some(Held::Setting), Some(wrote)) => {
            keep(wrote.clone());
            settled.writes = Some(wrote.clone());
        }
        // In place, and the old receipt does not have it: the setting of
        // another connected app, or else the user's. A setting that no
        // receipt has is never taken for a setup's: an undo that kept a
        // source registered can leave one, and it then stays.
        (Some(Held::Setting), None) if recorded.is_none() => {
            let written = others(&address)
                .settings
                .into_iter()
                .find(|setting| !setting.was_present);
            keep(NoHelper {
                address,
                was_present: written.is_none(),
                file: written.and_then(|setting| setting.file),
            });
        }
        (Some(Held::Other), _) if recorded.is_none() => keep(NoHelper {
            address,
            was_present: true,
            file: None,
        }),
        // The old receipt says whose it is, or git did not say.
        _ => {}
    }
    settled
}

impl Settled<'_> {
    /// Writes the setting, when the config has none. A git that does not
    /// take it is no failure of the step: the setting of the program's own
    /// commands stays. `false`: git did not take it, and the step's entries
    /// must [`forget`](Self::forget) it.
    pub(crate) fn write(&self, name: &str, cx: &StepCx<'_>) -> Result<bool, StepError> {
        if self.git.is_none() || self.writes.is_none() {
            return Ok(true);
        }
        (cx.edit.before_change)()?;
        if !self.set() {
            cx.progress.line(Line::Info(format!(
                "Could not set your git config for the \"{name}\" marketplace. git can hand its credential to your credential helpers when {} updates the marketplace by itself.",
                cx.app.command
            )));
            return Ok(false);
        }
        cx.progress.line(if self.helper_after() {
            Line::Info(format!(
                "Your git config has a credential helper after the setting for the \"{name}\" marketplace, so git still hands its credential to that helper. Move the helper above the setting to stop that."
            ))
        } else {
            Line::Ok(format!(
                "Set your git config to keep the credential of the \"{name}\" marketplace out of git's credential helpers."
            ))
        });
        Ok(true)
    }

    /// Takes the setting that git did not take out of the step's entries:
    /// no undo has it to take out, and one that the user writes later is
    /// the user's.
    pub(crate) fn forget(&self, entries: &mut [JournalEntry]) {
        let Some(setting) = &self.writes else {
            return;
        };
        for entry in entries {
            for undo in entry.before.iter_mut().chain(entry.entry.iter_mut()) {
                if let Some(settings) = undo.no_helper_mut() {
                    settings.retain(|kept| kept.address != setting.address);
                }
            }
        }
    }

    /// `false`: git did not take the setting, or there is none to write.
    fn set(&self) -> bool {
        match (&self.git, &self.writes) {
            (Some(git), Some(setting)) => git.set(&key(&setting.address)),
            _ => false,
        }
    }

    /// The config has a helper after the setting that this run writes.
    fn helper_after(&self) -> bool {
        match (&self.git, &self.writes) {
            (Some(git), Some(setting)) => git.helper_after(&setting.address),
            _ => false,
        }
    }
}

/// The undo, after that of the marketplace: takes out each setting that the
/// setup wrote, when the config still has it as written and no other
/// connected app has a marketplace at its address. The config file goes
/// with it when the setup made it and nothing is left in it.
///
/// `registered`: the source that the marketplace stays registered with,
/// when the undo left one of the setup in place. The setting of its
/// address stays with it.
pub(crate) fn give_back(settings: &[NoHelper], registered: Option<&str>, cx: &UndoCx<'_>) {
    let gone = that_go(settings, registered);
    give_back_with(&gone, cx.runner, cx.command_env, &|address| {
        cx.paths
            .home()
            .is_none_or(|home| of_other_apps(address, home, cx.client_id).in_use())
    });
}

/// The settings that go with an undo: all but that of the address of the
/// source that stays registered.
fn that_go(settings: &[NoHelper], registered: Option<&str>) -> Vec<NoHelper> {
    let stays = registered.and_then(address);
    settings
        .iter()
        .filter(|setting| Some(&setting.address) != stays.as_ref())
        .cloned()
        .collect()
}

fn give_back_with(
    settings: &[NoHelper],
    runner: &dyn CommandRunner,
    env: &CommandEnv,
    in_use: &dyn Fn(&str) -> bool,
) {
    let written = || settings.iter().filter(|setting| !setting.was_present);
    if written().next().is_none() {
        return;
    }
    let Some(git) = Git::find(runner, env) else {
        return;
    };
    for setting in written() {
        let key = key(&setting.address);
        if in_use(&setting.address) || git.held(&key) != Some(Held::Setting) || !git.unset(&key) {
            continue;
        }
        if let Some(file) = &setting.file
            && std::fs::read_to_string(file).is_ok_and(|text| text.trim().is_empty())
        {
            let _ = std::fs::remove_file(file);
        }
    }
}

/// What the receipts of the other connected apps have for an address.
#[derive(Debug, Default)]
struct Others {
    settings: Vec<NoHelper>,
    /// A receipt could not be read: what it has is not known.
    unread: bool,
}

impl Others {
    fn in_use(&self) -> bool {
        self.unread || !self.settings.is_empty()
    }
}

fn of_other_apps(address: &str, home: &Path, client_id: &str) -> Others {
    let mut others = Others::default();
    let Ok(receipts) = std::fs::read_dir(crate::layout::connections_dir(home)) else {
        return others;
    };
    for file in receipts.flatten().map(|file| file.path()) {
        let app = file.file_stem().and_then(|stem| stem.to_str());
        let Some(app) = app.filter(|app| {
            *app != client_id
                && file
                    .extension()
                    .is_some_and(|extension| extension == "json")
        }) else {
            continue;
        };
        match receipt::load(home, app) {
            Ok(Some(receipt)) => others.settings.extend(
                receipt
                    .undo
                    .iter()
                    .flat_map(|entry| entry.no_helper())
                    .filter(|setting| setting.address == address)
                    .cloned(),
            ),
            Ok(None) => {}
            Err(_) => others.unread = true,
        }
    }
    others
}

/// The file that `git config --global` makes for a first setting, by the
/// rule of git-config(1): the one that `GIT_CONFIG_GLOBAL` names, else
/// `~/.gitconfig`, unless that is missing and the file of the XDG folder is
/// there. `None`: the file that git writes to is there.
fn file_to_make(env: &CommandEnv) -> Option<PathBuf> {
    let missing = |file: PathBuf| (file.is_absolute() && !file.exists()).then_some(file);
    if let Some(file) = variable(env, "GIT_CONFIG_GLOBAL") {
        return missing(PathBuf::from(file));
    }
    let home = home_of_git(env)?;
    let xdg = variable(env, "XDG_CONFIG_HOME")
        .map_or_else(|| home.join(".config"), PathBuf::from)
        .join("git")
        .join("config");
    if xdg.exists() {
        return None;
    }
    missing(home.join(".gitconfig"))
}

/// The home folder as git finds it. Git for Windows takes `HOME`, else
/// `HOMEDRIVE` with `HOMEPATH` when that folder is there, else
/// `USERPROFILE`.
fn home_of_git(env: &CommandEnv) -> Option<PathBuf> {
    if let Some(home) = variable(env, "HOME") {
        return Some(PathBuf::from(home));
    }
    if !cfg!(windows) {
        return None;
    }
    if let (Some(drive), Some(path)) = (variable(env, "HOMEDRIVE"), variable(env, "HOMEPATH")) {
        let mut home = drive;
        home.push(path);
        let home = PathBuf::from(home);
        if home.is_dir() {
            return Some(home);
        }
    }
    variable(env, "USERPROFILE").map(PathBuf::from)
}

/// A variable as a command with `env` gets it: its own, else that of this
/// process. An empty value counts as not set.
fn variable(env: &CommandEnv, name: &str) -> Option<OsString> {
    let own = env.set.iter().rev().find(|(set, _)| set == name);
    let value = match own {
        Some((_, value)) => Some(value.clone()),
        None if env.remove.iter().any(|removed| removed == name) => None,
        None => std::env::var_os(name),
    };
    value.filter(|value| !value.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::command::SystemRunner;

    const URL: &str = "https://token:archestra_mkt_secret@archestra.example/skills/marketplace.git";
    const ADDRESS: &str = "https://archestra.example/skills/marketplace.git";

    #[test]
    fn the_address_is_the_url_with_no_credential() {
        assert_eq!(address(URL).as_deref(), Some(ADDRESS));
        assert_eq!(
            address("http://token:s@localhost:3000/skills/marketplace.git?a=b#c").as_deref(),
            Some("http://localhost:3000/skills/marketplace.git")
        );
        // No credential in the URL (a share link has its token in the
        // path): git has none to hand to a helper.
        assert_eq!(
            address("https://archestra.example/skills/m/t/repo.git"),
            None
        );
        assert_eq!(address("ssh://git@archestra.example/skills.git"), None);
        assert_eq!(address("not a url"), None);
    }

    /// A home folder of its own for a real git: the config of the user is
    /// `.gitconfig` in it, and no config of the computer counts.
    struct Home {
        dir: tempfile::TempDir,
        env: CommandEnv,
    }

    impl Home {
        /// `None`: no git on this computer.
        fn new() -> Option<Self> {
            let dir = tempfile::tempdir().expect("folder");
            let env = CommandEnv {
                path: std::env::var_os("PATH"),
                pathext: std::env::var_os("PATHEXT"),
                set: vec![
                    ("HOME".to_owned(), dir.path().into()),
                    ("GIT_CONFIG_NOSYSTEM".to_owned(), "1".into()),
                ],
                remove: vec![
                    "GIT_CONFIG_GLOBAL".to_owned(),
                    "XDG_CONFIG_HOME".to_owned(),
                    "GIT_CONFIG_COUNT".to_owned(),
                ],
            };
            SystemRunner.find("git", &env)?;
            Some(Self { dir, env })
        }

        fn config(&self) -> PathBuf {
            self.dir.path().join(".gitconfig")
        }

        fn text(&self) -> Option<String> {
            std::fs::read_to_string(self.config()).ok()
        }

        fn held(&self) -> Option<Held> {
            Git::find(&SystemRunner, &self.env)?.held(&key(ADDRESS))
        }

        fn settle(&self, old: &[NoHelper], others: &dyn Fn(&str) -> Others) -> Settled<'_> {
            self.settle_known(&known(old), others)
        }

        fn settle_known(&self, known: &Known<'_>, others: &dyn Fn(&str) -> Others) -> Settled<'_> {
            settle_with(URL, known, &SystemRunner, &self.env, others)
        }

        fn give_back(&self, settings: &[NoHelper], in_use: bool) {
            give_back_with(settings, &SystemRunner, &self.env, &|_| in_use);
        }
    }

    fn no_others(_: &str) -> Others {
        Others::default()
    }

    /// The first run of an app that had no setup, with `old` in its receipt.
    fn known(old: &[NoHelper]) -> Known<'_> {
        Known { old, wrote: &[] }
    }

    fn written(file: Option<PathBuf>) -> NoHelper {
        NoHelper {
            address: ADDRESS.to_owned(),
            was_present: false,
            file,
        }
    }

    #[test]
    fn a_connect_writes_the_setting_and_the_undo_takes_it_and_its_file_out() {
        let Some(home) = Home::new() else { return };
        let settled = home.settle(&[], &no_others);
        // The config file is not there: the setup makes it.
        let setting = written(Some(home.config()));
        assert_eq!(settled.writes, Some(setting.clone()));
        assert_eq!(settled.kept, std::slice::from_ref(&setting));
        assert_eq!(home.text(), None, "the look changes nothing");
        assert!(settled.set());
        assert_eq!(home.held(), Some(Held::Setting));

        // A connect again: the old receipt says that the setting is the
        // setup's, and nothing is written.
        let again = home.settle(&settled.kept, &no_others);
        assert_eq!(again.writes, None);
        assert_eq!(again.kept, std::slice::from_ref(&setting));

        home.give_back(&settled.kept, false);
        assert!(!home.config().exists());
    }

    #[test]
    fn what_the_user_has_in_the_config_stays() {
        let Some(home) = Home::new() else { return };
        std::fs::write(home.config(), "[user]\n\tname = Ada\n").expect("config");
        let settled = home.settle(&[], &no_others);
        // The file is the user's: the undo does not delete it.
        assert_eq!(settled.writes, Some(written(None)));
        assert!(settled.set());
        home.give_back(&settled.kept, false);
        assert_eq!(home.text().as_deref(), Some("[user]\n\tname = Ada\n"));
    }

    #[test]
    fn a_setting_of_the_user_is_not_the_setup_s() {
        let Some(home) = Home::new() else { return };
        for (own, held) in [("", Held::Setting), ("store", Held::Other)] {
            let text = format!("[credential \"{ADDRESS}\"]\n\thelper = {own}\n");
            std::fs::write(home.config(), &text).expect("config");
            let settled = home.settle(&[], &no_others);
            assert_eq!(settled.writes, None);
            assert_eq!(
                settled.kept,
                [NoHelper {
                    address: ADDRESS.to_owned(),
                    was_present: true,
                    file: None,
                }]
            );
            home.give_back(&settled.kept, false);
            assert_eq!(home.held(), Some(held));
            assert_eq!(home.text(), Some(text));
        }
    }

    #[test]
    fn the_setting_stays_while_another_app_has_the_marketplace() {
        let Some(home) = Home::new() else { return };
        let first = home.settle(&[], &no_others);
        assert!(first.set());
        // The second app finds the setting of the first: it is a setup's,
        // not the user's, and so is the file.
        let second = home.settle(&[], &|_| Others {
            settings: first.kept.clone(),
            unread: false,
        });
        assert_eq!(second.writes, None);
        assert_eq!(second.kept, first.kept);

        home.give_back(&first.kept, true);
        assert_eq!(home.held(), Some(Held::Setting));
        home.give_back(&second.kept, false);
        assert!(!home.config().exists());
    }

    #[test]
    fn a_setting_changed_since_is_left_as_it_is() {
        let Some(home) = Home::new() else { return };
        let settled = home.settle(&[], &no_others);
        assert!(settled.set());
        let text = format!("[credential \"{ADDRESS}\"]\n\thelper = \n\thelper = store\n");
        std::fs::write(home.config(), &text).expect("config");
        home.give_back(&settled.kept, false);
        assert_eq!(home.text(), Some(text));
        // A setting that the user took out: written again by the next run.
        std::fs::remove_file(home.config()).expect("remove");
        let again = home.settle(&settled.kept, &no_others);
        assert_eq!(again.writes, Some(written(Some(home.config()))));
        assert_eq!(again.kept.len(), 1);
    }

    /// A step that runs again in one run finds what it wrote: that stays
    /// this run's, so that a rollback and a disconnect take it out.
    #[test]
    fn a_step_that_runs_again_keeps_what_it_wrote() {
        let Some(home) = Home::new() else { return };
        let first = home.settle(&[], &no_others);
        assert!(first.set());
        let wrote = first.writes.clone().expect("written");
        let again = |home: &Home| {
            let known = Known {
                old: &[],
                wrote: std::slice::from_ref(&wrote),
            };
            let settled = home.settle_known(&known, &no_others);
            assert_eq!(settled.writes.as_ref(), Some(&wrote));
            assert_eq!(settled.kept, std::slice::from_ref(&wrote));
            settled.set()
        };
        assert!(!again(&home), "in place: nothing is written again");
        // Gone again, with the file that the run made: written again.
        home.give_back(std::slice::from_ref(&wrote), false);
        assert!(!home.config().exists());
        assert!(again(&home));
        assert_eq!(home.held(), Some(Held::Setting));
    }

    /// A setting in place that no receipt has is the user's, also for an
    /// app that had a setup before: no undo takes it out.
    #[test]
    fn a_setting_that_no_receipt_has_is_never_taken_out() {
        let Some(home) = Home::new() else { return };
        assert!(home.settle(&[], &no_others).set());
        let text = home.text();
        let settled = home.settle(&[], &no_others);
        assert_eq!(settled.writes, None);
        assert!(settled.kept[0].was_present);
        home.give_back(&settled.kept, false);
        assert_eq!(home.text(), text);
    }

    #[test]
    fn the_setting_of_a_source_that_stays_registered_stays() {
        let other = NoHelper {
            address: "http://localhost:3000/skills/marketplace.git".to_owned(),
            was_present: false,
            file: None,
        };
        let settings = [written(None), other.clone()];
        assert_eq!(that_go(&settings, Some(URL)), std::slice::from_ref(&other));
        assert_eq!(that_go(&settings, None), settings);
        assert_eq!(
            that_go(&settings, Some("https://u:p@elsewhere.example/x.git")),
            settings
        );
    }

    /// The setting of an address that the marketplace had before stays in
    /// the receipt, so that a disconnect takes it out too.
    #[test]
    fn an_earlier_address_of_the_marketplace_is_kept_for_the_undo() {
        let Some(home) = Home::new() else { return };
        let earlier = NoHelper {
            address: "http://localhost:3000/skills/marketplace.git".to_owned(),
            was_present: false,
            file: None,
        };
        let settled = home.settle(std::slice::from_ref(&earlier), &no_others);
        assert_eq!(settled.kept, [earlier, written(Some(home.config()))]);
    }

    /// A helper of the user that only logs what git asks of it, named in
    /// the config of the home folder. Returns its log.
    #[cfg(unix)]
    fn logging_helper(home: &Home) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let log = home.dir.path().join("log");
        let helper = home.dir.path().join("helper");
        std::fs::write(
            &helper,
            format!(
                "#!/bin/sh\necho \"$1\" >> '{}'\ncat > /dev/null\n",
                log.display()
            ),
        )
        .expect("helper");
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).expect("mode");
        std::fs::write(
            home.config(),
            format!("[credential]\n\thelper = {}\n", helper.display()),
        )
        .expect("config");
        log
    }

    /// Tells git, with `env`, that the credential of `url` worked: git then
    /// hands it to the helpers.
    #[cfg(unix)]
    fn approve(env: &CommandEnv, url: &str) {
        use std::io::Write;
        let mut git = Command::new("git");
        git.args(["credential", "approve"])
            .stdin(std::process::Stdio::piped());
        for name in &env.remove {
            git.env_remove(name);
        }
        git.envs(env.set.iter().map(|(name, value)| (name, value)));
        let mut child = git.spawn().expect("git");
        let mut stdin = child.stdin.take().expect("stdin");
        writeln!(stdin, "url={url}\n").expect("write");
        drop(stdin);
        assert!(child.wait().expect("wait").success());
    }

    #[cfg(unix)]
    const ELSEWHERE: &str = "https://user:password@archestra.example/other/repo.git";

    /// git itself: with the setting in the config, a credential of the
    /// marketplace that worked goes to no helper, and one of another
    /// repository of the host still does.
    #[cfg(unix)]
    #[test]
    fn git_hands_the_credential_of_the_address_to_no_helper() {
        let Some(home) = Home::new() else { return };
        let log = logging_helper(&home);
        assert!(home.settle(&[], &no_others).set());
        approve(&home.env, URL);
        assert!(!log.exists(), "the helper got the marketplace credential");
        approve(&home.env, ELSEWHERE);
        assert_eq!(std::fs::read_to_string(&log).expect("log"), "store\n");
    }

    /// The same with the setting in the environment of a command of the
    /// program, and none in the config.
    #[cfg(unix)]
    #[test]
    fn git_takes_the_setting_of_the_address_from_the_environment() {
        let Some(home) = Home::new() else { return };
        let log = logging_helper(&home);
        let mut env = home.env.clone();
        env.remove.retain(|name| name != "GIT_CONFIG_COUNT");
        let env = after_settings(&env, None, &addresses());
        approve(&env, URL);
        assert!(!log.exists(), "the helper got the marketplace credential");
        approve(&env, ELSEWHERE);
        assert_eq!(std::fs::read_to_string(&log).expect("log"), "store\n");
        // Without the setting, the helper gets it.
        approve(&home.env, URL);
        assert_eq!(
            std::fs::read_to_string(&log).expect("log"),
            "store\nstore\n"
        );
    }

    /// A program that is not git (the stand-in of a test, a wrapper that
    /// fails): any answer but git's own changes nothing.
    #[test]
    fn an_answer_that_is_not_git_s_changes_nothing() {
        struct Says(Option<i32>, &'static str);
        impl CommandRunner for Says {
            fn find(&self, name: &str, _env: &CommandEnv) -> Option<PathBuf> {
                Some(PathBuf::from(name))
            }
            fn run(
                &self,
                _program: &Path,
                _args: &[String],
                _env: &CommandEnv,
            ) -> std::io::Result<CommandOutput> {
                Ok(CommandOutput {
                    success: self.0 == Some(0),
                    code: self.0,
                    output: self.1.to_owned(),
                })
            }
        }
        let env = CommandEnv::default();
        for says in [
            Says(Some(0), ""),
            Says(Some(1), "error: no such section\n"),
            Says(Some(128), "fatal: bad config line 1\n"),
            Says(None, ""),
            Says(Some(0), "\n\n"),
        ] {
            let settled = settle_with(URL, &known(&[]), &says, &env, &no_others);
            assert_eq!(settled.writes, None);
            assert!(settled.kept.is_empty());
            give_back_with(&[written(None)], &says, &env, &|_| false);
        }
    }

    #[test]
    fn the_receipts_of_the_other_apps_say_who_has_the_address() {
        use crate::connect::paths::Paths;
        use crate::connect::receipt::{RECEIPT_FORMAT, Receipt};
        use crate::connect::undo::{CodexMarketplaceEntry, Undo, UndoEntry};

        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let save = |client_id: &str, address: &str| {
            Receipt {
                format: RECEIPT_FORMAT,
                client_id: client_id.to_owned(),
                deployment_id: None,
                base_url: "https://archestra.example".to_owned(),
                setup_id: "s".to_owned(),
                revision: 1,
                connected_at: "2026-12-22T12:00:00Z".to_owned(),
                program_version: "1.0.0".to_owned(),
                paths: Paths::default(),
                undo: vec![UndoEntry {
                    step_id: "marketplace".to_owned(),
                    part: None,
                    undo: Undo::CodexMarketplace(CodexMarketplaceEntry {
                        name: "skills".to_owned(),
                        was_present: false,
                        codex_home: home.join(".codex"),
                        restore: None,
                        no_helper: vec![NoHelper {
                            address: address.to_owned(),
                            was_present: false,
                            file: None,
                        }],
                    }),
                }],
                revoke_token: "t".to_owned(),
                parts: Vec::new(),
                sign_in: None,
                off: Vec::new(),
                origins: Vec::new(),
            }
            .save(home)
            .expect("receipt");
        };
        assert!(!of_other_apps(ADDRESS, home, "claude-code").in_use());
        save("claude-code", ADDRESS);
        save("codex", ADDRESS);
        save("chatgpt", "https://other.example/skills/marketplace.git");
        // The app's own receipt and a marketplace elsewhere do not count.
        assert_eq!(
            of_other_apps(ADDRESS, home, "claude-code").settings.len(),
            1
        );
        assert!(of_other_apps(ADDRESS, home, "claude-code").in_use());
        assert!(!of_other_apps(ADDRESS, home, "codex").settings.is_empty());
        save("codex", "https://other.example/skills/marketplace.git");
        assert!(!of_other_apps(ADDRESS, home, "claude-code").in_use());
        // A receipt that cannot be read may have the address: it stays.
        let broken = crate::layout::connections_dir(home).join("cursor.json");
        std::fs::write(broken, "{").expect("file");
        assert!(of_other_apps(ADDRESS, home, "claude-code").in_use());
    }

    /// git writes its warnings to stderr, which the answer has too: they
    /// are no values.
    #[test]
    fn the_warnings_of_git_are_no_values() {
        struct Warns(Option<i32>, String);
        impl CommandRunner for Warns {
            fn find(&self, name: &str, _env: &CommandEnv) -> Option<PathBuf> {
                Some(PathBuf::from(name))
            }
            fn run(
                &self,
                _program: &Path,
                _args: &[String],
                _env: &CommandEnv,
            ) -> std::io::Result<CommandOutput> {
                Ok(CommandOutput {
                    success: self.0 == Some(0),
                    code: self.0,
                    output: self.1.clone(),
                })
            }
        }
        let env = CommandEnv::default();
        let warning = "warning: unable to access '/home/.config/git/config': Permission denied\n";
        for (code, output, held) in [
            (Some(1), warning.to_owned(), Held::Nothing),
            (Some(0), format!("\n{warning}"), Held::Setting),
            (Some(0), format!("{warning}\n"), Held::Setting),
            (
                Some(0),
                format!("store\n{warning}hint: see the manual\n"),
                Held::Other,
            ),
        ] {
            let says = Warns(code, output);
            let git = Git::find(&says, &env).expect("found");
            assert_eq!(git.held(&key(ADDRESS)), Some(held));
        }
    }

    /// git reads the config in order: a helper after the setting gets the
    /// credential, and the program finds that out.
    #[test]
    fn a_helper_after_the_setting_is_found() {
        let Some(home) = Home::new() else { return };
        let git = Git::find(&SystemRunner, &home.env).expect("git");
        // The usual case: a helper of the user before the setting.
        std::fs::write(home.config(), "[credential]\n\thelper = store\n").expect("config");
        assert!(home.settle(&[], &no_others).set());
        assert!(!git.helper_after(ADDRESS));
        // The file has a section for the address above the helper: git
        // writes the setting into it.
        std::fs::write(
            home.config(),
            format!(
                "[credential \"{ADDRESS}\"]\n\tusername = token\n[credential]\n\thelper = store\n"
            ),
        )
        .expect("config");
        assert!(home.settle(&[], &no_others).set());
        assert!(git.helper_after(ADDRESS));
        // A helper for the host of the address, after the setting.
        std::fs::write(
            home.config(),
            format!(
                "[credential \"{ADDRESS}\"]\n\thelper = \n[credential \"https://archestra.example\"]\n\thelper = store\n"
            ),
        )
        .expect("config");
        assert!(git.helper_after(ADDRESS));
        // A helper in a file that the config includes, and one under a
        // pattern with a wildcard. In git's config a backslash starts an
        // escape, so a Windows path has slashes there.
        let included = home.dir.path().join("included");
        std::fs::write(&included, "[credential]\n\thelper = store\n").expect("included");
        std::fs::write(
            home.config(),
            format!(
                "[credential \"{ADDRESS}\"]\n\thelper = \n[include]\n\tpath = {}\n",
                included.display().to_string().replace('\\', "/")
            ),
        )
        .expect("config");
        assert!(git.helper_after(ADDRESS));
        std::fs::write(
            home.config(),
            format!(
                "[credential \"{ADDRESS}\"]\n\thelper = \n[credential \"https://*.example\"]\n\thelper = store\n"
            ),
        )
        .expect("config");
        assert!(git.helper_after(ADDRESS));
        // A helper for another host does not count.
        std::fs::write(
            home.config(),
            format!(
                "[credential \"{ADDRESS}\"]\n\thelper = \n[credential \"https://github.com\"]\n\thelper = store\n"
            ),
        )
        .expect("config");
        assert!(!git.helper_after(ADDRESS));
    }

    /// The answers of git are read in its own words: a trace or another
    /// language of the user does not change them.
    #[test]
    fn a_trace_of_git_does_not_change_its_answers() {
        let Some(home) = Home::new() else { return };
        let mut env = home.env.clone();
        env.set.extend([
            ("GIT_TRACE".to_owned(), "1".into()),
            ("LC_ALL".to_owned(), "de_DE.UTF-8".into()),
        ]);
        let git = Git::find(&SystemRunner, &env).expect("git");
        assert_eq!(git.held(&key(ADDRESS)), Some(Held::Nothing));
        assert!(git.set(&key(ADDRESS)));
        assert_eq!(git.held(&key(ADDRESS)), Some(Held::Setting));
    }

    /// A setting that git did not take leaves the entries of the step: no
    /// undo takes out one that the user writes later.
    #[test]
    fn a_setting_that_git_did_not_take_is_in_no_entry() {
        use crate::connect::undo::{CodexMarketplaceEntry, Undo, UndoEntry};

        let earlier = NoHelper {
            address: "http://localhost:3000/skills/marketplace.git".to_owned(),
            was_present: false,
            file: None,
        };
        let entry = |no_helper: Vec<NoHelper>| UndoEntry {
            step_id: "marketplace".to_owned(),
            part: None,
            undo: Undo::CodexMarketplace(CodexMarketplaceEntry {
                name: "skills".to_owned(),
                was_present: false,
                codex_home: PathBuf::from("/codex"),
                restore: None,
                no_helper,
            }),
        };
        let mut entries = vec![JournalEntry {
            step_id: "marketplace".to_owned(),
            before: Some(entry(vec![written(None)])),
            entry: Some(entry(vec![earlier.clone(), written(None)])),
            settled: None,
        }];
        let settled = Settled {
            git: None,
            kept: vec![earlier.clone(), written(None)],
            writes: Some(written(None)),
        };
        settled.forget(&mut entries);
        assert!(
            entries[0]
                .before
                .as_ref()
                .expect("before")
                .no_helper()
                .is_empty()
        );
        assert_eq!(
            entries[0].entry.as_ref().expect("entry").no_helper(),
            std::slice::from_ref(&earlier)
        );
    }

    #[test]
    fn the_file_that_git_makes_follows_the_rule_of_git() {
        let dir = tempfile::tempdir().expect("folder");
        let home = dir.path();
        let env = |more: &[(&str, PathBuf)]| CommandEnv {
            set: std::iter::once(("HOME".to_owned(), home.into()))
                .chain(
                    more.iter()
                        .map(|(name, value)| ((*name).to_owned(), value.into())),
                )
                .collect(),
            remove: vec!["GIT_CONFIG_GLOBAL".to_owned(), "XDG_CONFIG_HOME".to_owned()],
            ..CommandEnv::default()
        };
        assert_eq!(file_to_make(&env(&[])), Some(home.join(".gitconfig")));
        let named = home.join("named");
        assert_eq!(
            file_to_make(&env(&[("GIT_CONFIG_GLOBAL", named.clone())])),
            Some(named.clone())
        );
        std::fs::write(&named, "").expect("file");
        assert_eq!(file_to_make(&env(&[("GIT_CONFIG_GLOBAL", named)])), None);
        // The file of the XDG folder is there and `.gitconfig` is not: git
        // writes to it.
        let xdg = home.join("xdg");
        std::fs::create_dir_all(xdg.join("git")).expect("folder");
        std::fs::write(xdg.join("git").join("config"), "").expect("file");
        assert_eq!(file_to_make(&env(&[("XDG_CONFIG_HOME", xdg)])), None);
        std::fs::write(home.join(".gitconfig"), "").expect("file");
        assert_eq!(file_to_make(&env(&[])), None);
    }

    fn value_of(env: &CommandEnv, name: &str) -> Option<std::ffi::OsString> {
        env.set
            .iter()
            .rev()
            .find(|(set, _)| set == name)
            .map(|(_, value)| value.clone())
    }

    fn addresses() -> Vec<String> {
        vec![ADDRESS.to_owned()]
    }

    #[test]
    fn the_command_clears_the_helpers_of_the_address_only() {
        let env = CommandEnv {
            set: vec![
                ("GIT_CONFIG_COUNT".to_owned(), "1".into()),
                ("GIT_CONFIG_KEY_0".to_owned(), "user.name".into()),
                ("HTTPS_PROXY".to_owned(), "http://proxy".into()),
            ],
            ..CommandEnv::default()
        };
        let cleared = after_settings(&env, Some("3"), &addresses());
        let value = |name: &str| value_of(&cleared, name);
        // The command's own setting stays, and the helper goes after it.
        assert_eq!(value("GIT_CONFIG_COUNT"), Some("2".into()));
        assert_eq!(value("GIT_CONFIG_KEY_0"), Some("user.name".into()));
        assert_eq!(value("GIT_CONFIG_KEY_1"), Some(key(ADDRESS).into()));
        assert_eq!(value("GIT_CONFIG_VALUE_1"), Some("".into()));
        assert_eq!(value("HTTPS_PROXY"), Some("http://proxy".into()));
        // A clone URL with no credential, or no marketplace: the
        // environment stays as it is.
        assert_eq!(after_settings(&env, Some("3"), &[]), env);
        assert_eq!(
            without_credential_store(&env, &["https://archestra.example/skills/m/t/repo.git"]),
            env
        );
        // A setting that the environment has already is not set again.
        assert_eq!(after_settings(&cleared, Some("3"), &addresses()), cleared);
        // Two sources of one address give one setting.
        let other = "https://token:other@archestra.example/skills/marketplace.git";
        let both = without_credential_store(&CommandEnv::default(), &[URL, other]);
        let keys = both
            .set
            .iter()
            .filter(|(name, _)| name.starts_with("GIT_CONFIG_KEY_"))
            .count();
        assert_eq!(keys, 1);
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
        let two = vec![
            ADDRESS.to_owned(),
            "http://localhost:3000/skills/marketplace.git".to_owned(),
        ];
        let cleared = after_settings(&env, Some("2"), &two);
        assert_eq!(value_of(&cleared, "GIT_CONFIG_COUNT"), Some("4".into()));
        assert_eq!(
            value_of(&cleared, "GIT_CONFIG_KEY_0"),
            None,
            "inherited, untouched"
        );
        assert_eq!(
            value_of(&cleared, "GIT_CONFIG_KEY_2"),
            Some(key(ADDRESS).into())
        );
        assert_eq!(
            value_of(&cleared, "GIT_CONFIG_KEY_3"),
            Some(key(&two[1]).into())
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
            let cleared = after_settings(&env, inherited, &addresses());
            assert_eq!(value_of(&cleared, "GIT_CONFIG_COUNT"), Some("1".into()));
            assert_eq!(
                value_of(&cleared, "GIT_CONFIG_KEY_0"),
                Some(key(ADDRESS).into())
            );
            assert!(cleared.remove.is_empty());
        }
    }
}
