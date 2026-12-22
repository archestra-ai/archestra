//! The `codexMarketplace` step: registers the organization's skills
//! marketplace with Codex (`codex plugin marketplace add <url>`). Codex
//! records it as `[marketplaces.<name>]` in `config.toml`, with the URL as
//! its `source`, and clones it under its home folder.
//!
//! The clone URL carries a credential: it is replaced in everything
//! printed, and it is not stored in a receipt. A run that replaces an
//! earlier setup's source keeps both URLs in its journal only, so that a
//! rollback can register the earlier source again. Unlike Claude Code,
//! `codex plugin marketplace remove` leaves the plugins installed from the
//! marketplace in place, so a rollback has no plugin to install again.

use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::connect::command::CommandOutput;
use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::paths::Base;
use crate::connect::plan::{Marketplace, Segment, Step};
use crate::connect::progress::Line;
use crate::connect::steps::toml::read_file;
use crate::connect::steps::{Record, StepCx, journal_entry};
use crate::connect::undo::{
    CodexMarketplaceEntry, CodexMarketplaceRestore, Target, Undo, UndoCx, Undone, remove_matching,
    show_output,
};

/// The text of Codex's error when a marketplace of this name came from
/// another source.
const SOURCE_DIFFERS: &str = "already added from a different source";

/// What `config.toml` says about the marketplace.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum State {
    /// Recorded with this source: nothing to run.
    Matching,
    /// Recorded with another source (`None`: not a git URL).
    Replace(Option<String>),
    /// Not recorded (or the file cannot be read).
    Add,
}

fn config_path(codex_home: &Path) -> PathBuf {
    codex_home.join("config.toml")
}

fn codex_home(cx: &StepCx<'_>) -> Result<PathBuf, StepError> {
    cx.paths
        .get(Base::CodexHome)
        .map(Path::to_path_buf)
        .ok_or_else(|| StepError::Failed("Codex's home folder is not known".to_owned()))
}

fn key(name: &str) -> Vec<String> {
    vec!["marketplaces".to_owned(), name.to_owned()]
}

/// The source `config.toml` records for the marketplace, as Codex wrote
/// it. `Some(None)`: recorded with a source that is not a git URL.
fn recorded(codex_home: &Path, name: &str) -> Option<Option<String>> {
    let entry = read_file(&config_path(codex_home))?.get(&key(name))?;
    Some(
        entry
            .get("source_type")
            .and_then(Value::as_str)
            .is_none_or(|kind| kind == "git")
            .then(|| {
                entry
                    .get("source")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .flatten(),
    )
}

/// An earlier setup recorded the marketplace, and no entry of the old
/// receipt keeps it: its source is the plan's own, or names an address of
/// the setup (a fresh plan gives the marketplace a new credential).
pub(crate) fn unkept_earlier(marketplace: &Marketplace, cx: &StepCx<'_>) -> bool {
    let Ok(home) = codex_home(cx) else {
        return false;
    };
    cx.old_entry(&Target::Marketplace(format!("codex:{}", marketplace.name)))
        .is_none()
        && match decide(&home, &marketplace.name, &marketplace.clone_url) {
            State::Matching => true,
            State::Replace(Some(source)) => cx.earlier.names_setup(&Value::String(source)),
            State::Add | State::Replace(None) => false,
        }
}

pub(crate) fn decide(codex_home: &Path, name: &str, clone_url: &str) -> State {
    match recorded(codex_home, name) {
        None => State::Add,
        Some(Some(source)) if source == clone_url => State::Matching,
        Some(source) => State::Replace(source),
    }
}

pub(crate) fn apply(
    step: &Step,
    marketplace: &Marketplace,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let name = &marketplace.name;
    let home = codex_home(cx)?;
    let secrets = secrets_of(&marketplace.clone_url);
    let state = decide(&home, name, &marketplace.clone_url);
    let old = match cx.old_entry(&Target::Marketplace(format!("codex:{name}"))) {
        Some(Undo::CodexMarketplace(old)) => Some(old),
        _ => None,
    };
    // An earlier setup registered the marketplace (its plugins come from
    // it): a rollback leaves it registered, with its earlier source.
    let restore = match (&state, old) {
        (State::Replace(previous), Some(_)) => Some(CodexMarketplaceRestore {
            previous: previous.clone(),
            current: marketplace.clone_url.clone(),
        }),
        (State::Add, Some(_)) => Some(CodexMarketplaceRestore {
            previous: None,
            current: marketplace.clone_url.clone(),
        }),
        _ => None,
    };
    // As for Claude Code: git gives the credential of the clone URL to no
    // credential helper of the user.
    let no_helper = super::git_credentials::settle(
        &marketplace.clone_url,
        &super::git_credentials::Known {
            old: old.map_or(&[], |old| old.no_helper.as_slice()),
            wrote: match cx.changed_before(&Target::Marketplace(format!("codex:{name}"))) {
                Some(Undo::CodexMarketplace(before)) => &before.no_helper,
                _ => &[],
            },
        },
        cx,
    );
    let before = CodexMarketplaceEntry {
        name: name.clone(),
        was_present: state == State::Matching || old.is_some(),
        codex_home: home.clone(),
        restore,
        no_helper: no_helper.writes.iter().cloned().collect(),
    };
    let entry = CodexMarketplaceEntry {
        // Registered by an earlier setup that no receipt keeps: the setup's.
        was_present: old.map_or(
            state == State::Matching && !cx.earlier.found(step.part),
            |old| old.was_present,
        ),
        restore: None,
        no_helper: no_helper.kept.clone(),
        ..before.clone()
    };
    let entries = vec![journal_entry(
        step,
        Some(Undo::CodexMarketplace(before)),
        Undo::CodexMarketplace(entry),
    )];
    record(&entries)?;
    no_helper.write(name, cx)?;

    let failure = |reason: String| {
        StepError::Failed(format!(
            "Could not register the \"{name}\" marketplace: {reason}. Shared skills were not installed."
        ))
    };
    let add = [
        "plugin",
        "marketplace",
        "add",
        marketplace.clone_url.as_str(),
    ];
    let remove = ["plugin", "marketplace", "remove", name.as_str()];
    let succeeded = |output: CommandOutput| {
        let shown = format!("`{} plugin marketplace add`", cx.app.command);
        match output.code {
            _ if output.success => Ok(output),
            Some(code) => Err(format!("{shown} failed with exit code {code}")),
            None => Err(format!("{shown} failed")),
        }
    };
    let updating = || {
        cx.progress.line(Line::Say(format!(
            "Updating the \"{name}\" marketplace source"
        )));
    };
    match state {
        State::Matching => cx.progress.line(Line::Ok(format!(
            "Marketplace \"{name}\" is already registered with the requested source."
        ))),
        State::Replace(_) => {
            (cx.edit.before_change)()?;
            updating();
            let _ = run_app(cx, &remove, &secrets, &marketplace.clone_url);
            run_app(cx, &add, &secrets, &marketplace.clone_url)
                .and_then(succeeded)
                .map_err(failure)?;
        }
        State::Add => {
            (cx.edit.before_change)()?;
            match run_app(cx, &add, &secrets, &marketplace.clone_url) {
                Ok(output) if output.success => {}
                // A clone folder of that name with no entry in the config.
                Ok(output) if output.output.contains(SOURCE_DIFFERS) => {
                    updating();
                    let _ = run_app(cx, &remove, &secrets, &marketplace.clone_url);
                    run_app(cx, &add, &secrets, &marketplace.clone_url)
                        .and_then(succeeded)
                        .map_err(failure)?;
                }
                added => {
                    added.and_then(succeeded).map_err(failure)?;
                }
            }
        }
    }
    Ok(entries)
}

/// Runs the app's command with `args`, prints its output with the secrets
/// replaced, and returns how it ended. `Err`: why it did not run.
fn run_app(
    cx: &StepCx<'_>,
    args: &[&str],
    secrets: &[String],
    clone_url: &str,
) -> Result<CommandOutput, String> {
    let command = &cx.app.command;
    let program = cx
        .runner
        .find(command, cx.command_env)
        .ok_or_else(|| format!("archestra could not find `{command}` on the PATH"))?;
    let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
    // The clone URL carries a credential: git keeps it out of the
    // credential helpers of the user (the Keychain on macOS).
    let env = super::git_credentials::without_credential_store(cx.command_env, &[clone_url]);
    let output = cx
        .runner
        .run(&program, &args, &env)
        .map_err(|error| format!("`{command}` could not start: {error}"))?;
    show_output(cx.progress, &output.output, secrets);
    Ok(output)
}

/// The commit check: the marketplace is recorded in `config.toml`.
pub(crate) fn holds(marketplace: &Marketplace, cx: &StepCx<'_>) -> bool {
    codex_home(cx).is_ok_and(|home| recorded(&home, &marketplace.name).is_some())
}

/// The undo: `codex plugin marketplace remove` when `codex` is found, then,
/// in any case, the entry in `config.toml`. A marketplace that was there
/// before is left registered; when a run replaced its source, a rollback
/// registers the earlier source again.
pub(crate) fn undo(
    entry: &CodexMarketplaceEntry,
    _mode: crate::connect::undo::Mode,
    cx: &UndoCx<'_>,
) -> Result<Undone, StepError> {
    let undone = undo_registration(entry, cx)?;
    // As for Claude Code: the setting of git goes once the marketplace is
    // gone, and not when its undo failed.
    super::git_credentials::give_back(&entry.no_helper, source_that_stays(entry).as_deref(), cx);
    Ok(undone)
}

/// The address that the marketplace of `entry` is registered at now, as
/// git's setting names it.
pub(crate) fn registered_address(entry: &CodexMarketplaceEntry) -> Option<String> {
    super::git_credentials::address(&recorded(&entry.codex_home, &entry.name)??)
}

/// The source of the setup that the marketplace is registered with after
/// its undo ([`super::marketplace`] has the same for Claude Code).
fn source_that_stays(entry: &CodexMarketplaceEntry) -> Option<String> {
    let source = recorded(&entry.codex_home, &entry.name)??;
    match &entry.restore {
        Some(restore) if source != restore.current => None,
        _ => Some(source),
    }
}

fn undo_registration(entry: &CodexMarketplaceEntry, cx: &UndoCx<'_>) -> Result<Undone, StepError> {
    if let Some(restore) = &entry.restore {
        return register_again(entry, restore, cx);
    }
    if entry.was_present {
        return Ok(Undone::default());
    }
    let name = &entry.name;
    // `marketplace remove` may print the source it removes.
    let secrets = recorded(&entry.codex_home, name)
        .flatten()
        .map(|url| secrets_of(&url))
        .unwrap_or_default();
    if let Some(program) = cx.runner.find(cx.app_command, cx.command_env) {
        let args: Vec<String> = ["plugin", "marketplace", "remove", name]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect();
        if let Ok(output) = cx.runner.run(&program, &args, cx.command_env) {
            show_output(cx.progress, &output.output, &secrets);
        }
    }
    remove_matching(
        cx,
        &config_path(&entry.codex_home),
        &[
            Segment::Key("marketplaces".to_owned()),
            Segment::Key(name.clone()),
        ],
        None,
    )?;
    Ok(Undone::default())
}

/// The rollback of a run that replaced an earlier setup's source: the
/// earlier source is registered again. When it cannot be, this run's
/// source stays registered, and the result says so.
fn register_again(
    entry: &CodexMarketplaceEntry,
    restore: &CodexMarketplaceRestore,
    cx: &UndoCx<'_>,
) -> Result<Undone, StepError> {
    let name = &entry.name;
    let in_place = |url: &str| decide(&entry.codex_home, name, url) == State::Matching;
    let kept = || Undone {
        kept: vec![format!(
            "The \"{name}\" marketplace stays registered with the source of this run: its earlier source could not be registered again."
        )],
        ..Undone::default()
    };
    let Some(previous) = &restore.previous else {
        return Ok(if in_place(&restore.current) {
            kept()
        } else {
            Undone::default()
        });
    };
    if in_place(previous) {
        return Ok(Undone::default());
    }
    let mut secrets = secrets_of(previous);
    secrets.extend(secrets_of(&restore.current));
    let not_again = || {
        StepError::Failed(format!(
            "the \"{name}\" marketplace could not be registered again"
        ))
    };
    let program = cx
        .runner
        .find(cx.app_command, cx.command_env)
        .ok_or_else(not_again)?;
    // `marketplace add` clones the earlier source, whose URL carries its
    // credential too.
    let env = super::git_credentials::without_credential_store(
        cx.command_env,
        &[previous.as_str(), restore.current.as_str()],
    );
    let run = |args: &[&str]| {
        let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
        cx.runner
            .run(&program, &args, &env)
            .ok()
            .inspect(|output| show_output(cx.progress, &output.output, &secrets))
            .is_some_and(|output| output.success)
    };
    let add = |url: &str| run(&["plugin", "marketplace", "add", url]);
    run(&["plugin", "marketplace", "remove", name]);
    if add(previous) {
        return Ok(Undone::default());
    }
    if in_place(&restore.current) || add(&restore.current) {
        return Ok(kept());
    }
    Err(not_again())
}

/// The texts that are replaced when output is printed: the URL and its
/// credentials.
fn secrets_of(clone_url: &str) -> Vec<String> {
    super::marketplace::secrets_of(clone_url)
}
