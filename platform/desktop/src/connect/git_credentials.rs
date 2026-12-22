//! git stores no credential of a marketplace of Archestra.
//!
//! The clone URL of a marketplace carries a credential. A client's
//! `plugin marketplace add` clones it with git, and git hands a credential
//! that worked to the credential helpers of the user: on macOS the git of
//! Xcode has `osxkeychain`, which writes it to the Keychain (and asks for a
//! keychain where there is none, as in a home of its own). The URL already
//! holds the credential, so the program keeps it out of every helper.
//!
//! Two settings do it, both the empty `credential.helper`, which clears
//! the list of helpers:
//!
//! - In the environment of each command of the program that makes a client
//!   clone or fetch the marketplace ([`without_credential_store`]): the
//!   registration of a connect, the registration that a rollback makes
//!   again, and the refresh after the client exits
//!   ([`keep_from_credential_store`]). It reaches only the git that those
//!   commands start.
//! - In the git config of the user, for the address of the marketplace only
//!   (`credential.<address>.helper`, [`settle`]). It reaches what a client
//!   runs by itself: a setup turns on the automatic update of the
//!   marketplace, and Claude Code then checks it in the background of each
//!   session with the helpers of the user. A connect writes it through
//!   `git config --global`, and the undo of the marketplace takes it out
//!   again when the marketplace is gone ([`give_back`]).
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
use super::progress::Line;
use super::receipt;
use super::steps::StepCx;
use super::undo::{NoHelper, UndoCx};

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
    env: &'a CommandEnv,
}

impl<'a> Git<'a> {
    fn find(runner: &'a dyn CommandRunner, env: &'a CommandEnv) -> Option<Self> {
        runner.find("git", env).map(|program| Self {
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
        self.runner.run(&self.program, &args, self.env).ok()
    }

    /// `None`: git did not say. Any answer but the three that git gives is
    /// taken as none, so that nothing is changed on it.
    fn held(&self, key: &str) -> Option<Held> {
        let answer = self.config(&["--get-all", key])?;
        match (answer.code, answer.output.as_str()) {
            (Some(1), "") => Some(Held::Nothing),
            (Some(0), "\n" | "\r\n") => Some(Held::Setting),
            (Some(0), values) if !values.trim().is_empty() => Some(Held::Other),
            _ => None,
        }
    }

    fn set(&self, key: &str) -> bool {
        self.config(&[key, ""]).is_some_and(|answer| answer.success)
    }

    fn unset(&self, key: &str) -> bool {
        self.config(&["--unset-all", key])
            .is_some_and(|answer| answer.success)
    }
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
    /// The app had the marketplace from a setup before this run (an old
    /// receipt has it, or an earlier setup that no receipt keeps): a
    /// setting in place that no receipt has is that setup's, not the
    /// user's.
    pub had_setup: bool,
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
        // another connected app or of a setup before, or else the user's.
        (Some(Held::Setting), None) if recorded.is_none() => {
            let written = others(&address)
                .settings
                .into_iter()
                .find(|setting| !setting.was_present);
            keep(NoHelper {
                address,
                was_present: written.is_none() && !known.had_setup,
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
    /// commands stays.
    pub(crate) fn write(&self, name: &str, cx: &StepCx<'_>) -> Result<(), StepError> {
        if self.git.is_none() || self.writes.is_none() {
            return Ok(());
        }
        (cx.edit.before_change)()?;
        if self.set() {
            cx.progress.line(Line::Ok(format!(
                "Set your git config to keep the credential of the \"{name}\" marketplace out of git's credential helpers."
            )));
        } else {
            tracing::info!(
                marketplace = name,
                "git did not take the setting that keeps the credential from its helpers"
            );
        }
        Ok(())
    }

    /// `false`: git did not take the setting, or there is none to write.
    fn set(&self) -> bool {
        match (&self.git, &self.writes) {
            (Some(git), Some(setting)) => git.set(&key(&setting.address)),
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
        Known {
            old,
            wrote: &[],
            had_setup: false,
        }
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
                had_setup: false,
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

    /// A setting in place that no receipt has, where the app had the
    /// marketplace from a setup before (a rollback that kept this run's
    /// source left it): that setup's, so a disconnect takes it out.
    #[test]
    fn a_setting_that_no_receipt_has_is_that_of_the_setup_before() {
        let Some(home) = Home::new() else { return };
        assert!(home.settle(&[], &no_others).set());
        let known = Known {
            old: &[],
            wrote: &[],
            had_setup: true,
        };
        let settled = home.settle_known(&known, &no_others);
        assert_eq!(settled.writes, None);
        assert_eq!(settled.kept, [written(None)]);
        // A helper of the user for the address is never a setup's.
        let text = format!("[credential \"{ADDRESS}\"]\n\thelper = store\n");
        std::fs::write(home.config(), text).expect("config");
        assert!(home.settle_known(&known, &no_others).kept[0].was_present);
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

    /// git itself: with the setting, a credential of the marketplace that
    /// worked goes to no helper, and one of another address still does.
    #[cfg(unix)]
    #[test]
    fn git_hands_the_credential_of_the_address_to_no_helper() {
        use std::io::Write;
        use std::os::unix::fs::PermissionsExt;
        let Some(home) = Home::new() else { return };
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
        assert!(home.settle(&[], &no_others).set());
        let approve = |url: &str| {
            let mut git = Command::new("git");
            git.args(["credential", "approve"])
                .env("HOME", home.dir.path())
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env_remove("GIT_CONFIG_GLOBAL")
                .env_remove("XDG_CONFIG_HOME")
                .env_remove("GIT_CONFIG_COUNT")
                .stdin(std::process::Stdio::piped());
            let mut child = git.spawn().expect("git");
            let mut stdin = child.stdin.take().expect("stdin");
            writeln!(stdin, "url={url}\n").expect("write");
            drop(stdin);
            assert!(child.wait().expect("wait").success());
        };
        approve(URL);
        assert!(!log.exists(), "the helper got the marketplace credential");
        approve("https://user:password@archestra.example/other/repo.git");
        assert_eq!(std::fs::read_to_string(&log).expect("log"), "store\n");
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
