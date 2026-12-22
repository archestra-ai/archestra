//! The `claudeCodeMarketplace` step: registers the organization's skills
//! marketplace with Claude Code (`claude plugin marketplace add`), and turns
//! on its auto-update. A port of `claudeMarketplaceRegistrationBash` and
//! `claudeMarketplaceAutoUpdateBash` of the backend's Claude Code setup.
//!
//! The clone URL carries a credential: it is replaced in everything
//! printed, and it is not stored in a receipt. A run that replaces an
//! earlier setup's source keeps both URLs in its journal only (mode 0600,
//! removed at the end of the run), so that a rollback can register the
//! earlier source again.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::connect::command::CommandOutput;
use crate::connect::edit::{self, JsonChange, StepError};
use crate::connect::git_credentials::Known;
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::Document;
use crate::connect::paths::Base;
use crate::connect::plan::{Marketplace, Segment, Step};
use crate::connect::progress::Line;
use crate::connect::steps::{Record, SetState, StepCx, journal_entry, set_key};
use crate::connect::undo::{
    MarketplaceEntry, MarketplaceRestore, Target, Undo, UndoCx, Undone, remove_matching,
    show_output,
};

/// The text of Claude Code's error when the declared source of a
/// marketplace differs from the one being added.
const SOURCE_DIFFERS: &str = "network source differs from the one declared for it in settings";

/// What the declaration in `settings.json` says about the marketplace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum State {
    /// Declared with this source and these credentials: nothing to run.
    Matching,
    /// Declared with another source or other credentials.
    Replace,
    /// Not declared (or the file cannot be read).
    Add,
}

fn settings_path(config_dir: &Path) -> PathBuf {
    config_dir.join("settings.json")
}

fn config_dir(cx: &StepCx<'_>) -> Result<PathBuf, StepError> {
    cx.paths
        .get(Base::ClaudeConfigDir)
        .map(Path::to_path_buf)
        .ok_or_else(|| StepError::Failed("Claude Code's config folder is not known".to_owned()))
}

pub(crate) fn apply(
    step: &Step,
    marketplace: &Marketplace,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let name = &marketplace.name;
    let config_dir = config_dir(cx)?;
    let settings = settings_path(&config_dir);
    let secrets = secrets_of(&marketplace.clone_url);
    let declared = read_settings(&settings);
    let state = decide(declared.as_ref(), name, &marketplace.clone_url);
    let old = match cx.old_entry(&Target::Marketplace(name.clone())) {
        Some(Undo::ClaudeCodeMarketplace(old)) => Some(old),
        _ => None,
    };
    // An earlier setup of this app registered the marketplace (its plugins
    // are installed from it): a rollback must leave it registered. When
    // this run replaces its source, the rollback registers the earlier
    // source again.
    let restore = (state != State::Matching && old.is_some()).then(|| {
        let plugins = declared
            .as_ref()
            .map(|settings| plugins_of(settings, name))
            .unwrap_or_default();
        let declared = declared
            .as_ref()
            .and_then(|settings| declaration(settings, name));
        MarketplaceRestore {
            previous: declared
                .and_then(|declared| declared.get("source"))
                .and_then(source_url),
            current: marketplace.clone_url.clone(),
            extras: declared
                .into_iter()
                .flatten()
                .filter(|(key, _)| key.as_str() != "source")
                .map(|(key, value)| (key.clone(), value.clone()))
                .collect(),
            plugins,
        }
    });
    // git gives the credential of the clone URL to no credential helper of
    // the user, also when Claude Code updates the marketplace by itself.
    let no_helper = super::git_credentials::settle(
        &marketplace.clone_url,
        &Known {
            old: old.map_or(&[], |old| old.no_helper.as_slice()),
            wrote: match cx.changed_before(&Target::Marketplace(name.clone())) {
                Some(Undo::ClaudeCodeMarketplace(before)) => &before.no_helper,
                _ => &[],
            },
        },
        cx,
    );
    let before = MarketplaceEntry {
        name: name.clone(),
        was_present: state == State::Matching || old.is_some(),
        claude_config_dir: config_dir.clone(),
        restore,
        no_helper: no_helper.writes.iter().cloned().collect(),
    };
    let entry = MarketplaceEntry {
        // Registered by an earlier setup that no receipt keeps: the setup's.
        was_present: old.map_or(
            state == State::Matching && !cx.earlier.found(step.part),
            |old| old.was_present,
        ),
        restore: None,
        no_helper: no_helper.kept.clone(),
        ..before.clone()
    };
    let mut entries = vec![journal_entry(
        step,
        Some(Undo::ClaudeCodeMarketplace(before)),
        Undo::ClaudeCodeMarketplace(entry),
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
        "--scope",
        "user",
        &marketplace.clone_url,
    ];
    let remove = [
        "plugin",
        "marketplace",
        "remove",
        "--scope",
        "user",
        name.as_str(),
    ];
    // A run that ended well, or why it did not.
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
        State::Replace => {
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

    if marketplace.auto_update {
        let at = vec![
            "extraKnownMarketplaces".to_owned(),
            name.clone(),
            "autoUpdate".to_owned(),
        ];
        let first = entries.clone();
        let outcome = set_key(
            step,
            cx,
            &settings,
            &at,
            &Value::Bool(true),
            true,
            true,
            &|_| false,
            &mut |more| {
                let mut all = first.clone();
                all.extend_from_slice(more);
                record(&all)
            },
        )?;
        match outcome.state {
            SetState::Written => cx.progress.line(Line::Ok(format!(
                "Enabled auto-update for the \"{name}\" marketplace."
            ))),
            SetState::Kept => {}
            SetState::NoParent => cx.progress.line(Line::Warn(format!(
                "Could not enable auto-update for the \"{name}\" marketplace. Enable it in /plugin > Marketplaces so Claude Code picks up new skill versions."
            ))),
        }
        entries.extend(outcome.entries);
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

/// The commit check: the marketplace is declared in `settings.json`.
pub(crate) fn holds(marketplace: &Marketplace, cx: &StepCx<'_>) -> bool {
    config_dir(cx).is_ok_and(|dir| {
        std::fs::read(settings_path(&dir))
            .ok()
            .and_then(|bytes| Document::parse(&bytes).ok())
            .is_some_and(|document| {
                document
                    .get(&[
                        "extraKnownMarketplaces".to_owned(),
                        marketplace.name.clone(),
                    ])
                    .is_some()
            })
    })
}

/// The undo: `claude plugin marketplace remove` when `claude` is found,
/// then, in any case, the declaration, the entry of
/// `known_marketplaces.json` and the clone folder. A marketplace that was
/// there before is left registered; when the run replaced its source, the
/// earlier source is registered again.
pub(crate) fn undo(entry: &MarketplaceEntry, cx: &UndoCx<'_>) -> Result<Undone, StepError> {
    let undone = undo_registration(entry, cx)?;
    // The setting of git goes once the marketplace is gone, and not when
    // its undo failed.
    super::git_credentials::give_back(&entry.no_helper, source_that_stays(entry).as_deref(), cx);
    Ok(undone)
}

/// The address that the marketplace of `entry` is registered at now, as
/// git's setting names it.
pub(crate) fn registered_address(entry: &MarketplaceEntry) -> Option<String> {
    let settings = read_settings(&settings_path(&entry.claude_config_dir))?;
    let url = declaration(&settings, &entry.name)?
        .get("source")
        .and_then(source_url)?;
    super::git_credentials::address(&url)
}

/// The source of the setup that the marketplace is registered with after
/// its undo: one that was there before the setup and stays, or this run's
/// when a rollback could not register the earlier one again. `None`: the
/// marketplace is gone, or a rollback registered its earlier source again.
fn source_that_stays(entry: &MarketplaceEntry) -> Option<String> {
    let settings = read_settings(&settings_path(&entry.claude_config_dir))?;
    if let Some(restore) = &entry.restore
        && decide(Some(&settings), &entry.name, &restore.current) != State::Matching
    {
        return None;
    }
    declaration(&settings, &entry.name)?
        .get("source")
        .and_then(source_url)
}

fn undo_registration(entry: &MarketplaceEntry, cx: &UndoCx<'_>) -> Result<Undone, StepError> {
    if let Some(restore) = &entry.restore {
        return register_again(entry, restore, cx);
    }
    if entry.was_present {
        return Ok(Undone::default());
    }
    let name = &entry.name;
    let settings = settings_path(&entry.claude_config_dir);
    // `marketplace remove` may print the source it removes.
    let secrets = read_settings(&settings)
        .and_then(|settings| {
            declaration(&settings, name)?
                .get("source")
                .and_then(source_url)
        })
        .map(|url| secrets_of(&url))
        .unwrap_or_default();
    if let Some(program) = cx.runner.find(cx.app_command, cx.command_env) {
        let args: Vec<String> = ["plugin", "marketplace", "remove", "--scope", "user", name]
            .iter()
            .map(|arg| (*arg).to_owned())
            .collect();
        if let Ok(output) = cx.runner.run(&program, &args, cx.command_env) {
            show_output(cx.progress, &output.output, &secrets);
        }
    }
    let dir = &entry.claude_config_dir;
    remove_matching(
        cx,
        &settings_path(dir),
        &[
            Segment::Key("extraKnownMarketplaces".to_owned()),
            Segment::Key(name.clone()),
        ],
        None,
    )?;
    let plugins = dir.join("plugins");
    remove_matching(
        cx,
        &plugins.join("known_marketplaces.json"),
        &[Segment::Key(name.clone())],
        None,
    )?;
    let clone = plugins.join("marketplaces").join(name);
    match std::fs::remove_dir_all(&clone) {
        Ok(()) => Ok(Undone::default()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Undone::default()),
        Err(source) => Err(StepError::Io {
            file: clone,
            source,
        }),
    }
}

/// The rollback of a run that replaced an earlier setup's source: the
/// earlier source is registered again, with the other members its
/// declaration had (`autoUpdate`), and the plugins that Claude Code
/// uninstalled with the marketplace are installed again. When the earlier
/// source cannot be registered, this run's source is registered again, so
/// that the marketplace and the plugins from it stay; the result says so.
fn register_again(
    entry: &MarketplaceEntry,
    restore: &MarketplaceRestore,
    cx: &UndoCx<'_>,
) -> Result<Undone, StepError> {
    let name = &entry.name;
    let settings = settings_path(&entry.claude_config_dir);
    let in_place =
        |url: &str| decide(read_settings(&settings).as_ref(), name, url) == State::Matching;
    let kept = || Undone {
        kept: vec![format!(
            "The \"{name}\" marketplace stays registered with the source of this run: its earlier source could not be registered again."
        )],
        ..Undone::default()
    };
    let Some(previous) = &restore.previous else {
        // Nothing to register again: what this run registered stays.
        return Ok(if in_place(&restore.current) {
            kept()
        } else {
            Undone::default()
        });
    };
    if in_place(previous) {
        // The run stopped before it changed the source.
        return put_back_extras(entry, restore, cx).map(|()| Undone::default());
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
    let add = |url: &str| run(&["plugin", "marketplace", "add", "--scope", "user", url]);
    run(&["plugin", "marketplace", "remove", "--scope", "user", name]);
    if add(previous) {
        put_back_extras(entry, restore, cx)?;
        return Ok(Undone {
            kept: install_again(entry, restore, cx, &run)?,
            ..Undone::default()
        });
    }
    if in_place(&restore.current) || add(&restore.current) {
        put_back_extras(entry, restore, cx)?;
        let mut undone = kept();
        undone.kept.extend(install_again(entry, restore, cx, &run)?);
        return Ok(undone);
    }
    Err(not_again())
}

/// Installs again the plugins that Claude Code uninstalled when the
/// marketplace was removed, and puts back the value each had in
/// `enabledPlugins`. Returns one line for each plugin that could not be
/// installed again.
fn install_again(
    entry: &MarketplaceEntry,
    restore: &MarketplaceRestore,
    cx: &UndoCx<'_>,
    run: &dyn Fn(&[&str]) -> bool,
) -> Result<Vec<String>, StepError> {
    let settings = settings_path(&entry.claude_config_dir);
    let installed = |reference: &str| {
        read_settings(&settings).is_some_and(|settings| {
            settings
                .get("enabledPlugins")
                .is_some_and(|enabled| enabled.get(reference).is_some())
        })
    };
    let mut not_installed = Vec::new();
    for reference in restore.plugins.keys() {
        if !installed(reference) && !run(&["plugin", "install", reference]) {
            not_installed.push(format!(
                "The plugin \"{reference}\" could not be installed again. To install it, run `{} plugin install {reference}`.",
                cx.app_command
            ));
        }
    }
    // `plugin install` enables the plugin: one that was turned off before
    // gets that value back.
    let json_error = StepError::json(&settings);
    let changed = |document: &Document| -> Vec<(Vec<String>, Value)> {
        restore
            .plugins
            .iter()
            .map(|(reference, value)| {
                (
                    vec!["enabledPlugins".to_owned(), reference.clone()],
                    value.clone(),
                )
            })
            .filter(|(at, value)| document.get(at).is_some_and(|now| now != value))
            .collect()
    };
    if restore
        .plugins
        .values()
        .any(|value| value != &Value::Bool(true))
    {
        edit::json_edit(
            &cx.edit,
            &settings,
            cx.lock_for(&settings),
            |document, _, _| {
                let mut doc = document.clone();
                for (at, value) in changed(document) {
                    doc = doc.set(&at, &value).map_err(&json_error)?;
                }
                Ok((JsonChange::write(doc), ()))
            },
            |()| Ok(()),
            |document, ()| changed(document).is_empty(),
        )?;
    }
    Ok(not_installed)
}

/// Puts back the members of the earlier declaration besides its source
/// (`autoUpdate`) that `marketplace add` did not write.
fn put_back_extras(
    entry: &MarketplaceEntry,
    restore: &MarketplaceRestore,
    cx: &UndoCx<'_>,
) -> Result<(), StepError> {
    if restore.extras.is_empty() {
        return Ok(());
    }
    let settings = settings_path(&entry.claude_config_dir);
    let json_error = StepError::json(&settings);
    let base = vec!["extraKnownMarketplaces".to_owned(), entry.name.clone()];
    let missing = |document: &Document| -> Vec<(Vec<String>, Value)> {
        if document
            .get(&base)
            .is_none_or(|declared| !declared.is_object())
        {
            return Vec::new();
        }
        restore
            .extras
            .iter()
            .map(|(key, value)| ([base.clone(), vec![key.clone()]].concat(), value.clone()))
            .filter(|(at, _)| document.get(at).is_none())
            .collect()
    };
    edit::json_edit(
        &cx.edit,
        &settings,
        cx.lock_for(&settings),
        |document, _, _| {
            let mut doc = document.clone();
            for (at, value) in missing(document) {
                doc = doc.set(&at, &value).map_err(&json_error)?;
            }
            Ok((JsonChange::write(doc), ()))
        },
        |()| Ok(()),
        |document, ()| missing(document).is_empty(),
    )
}

/// The plugins installed from the marketplace, as `enabledPlugins` of
/// `settings.json` has them: `<plugin>@<marketplace>` with its value.
fn plugins_of(settings: &Value, name: &str) -> serde_json::Map<String, Value> {
    let suffix = format!("@{name}");
    settings
        .get("enabledPlugins")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(reference, _)| reference.ends_with(&suffix))
        .map(|(reference, value)| (reference.clone(), value.clone()))
        .collect()
}

/// An earlier setup registered the marketplace, and no entry of the old
/// receipt keeps it: its source is the plan's own, or names an address of
/// the setup. A fresh plan gives the marketplace a new credential, so the
/// source of an earlier setup is the same only up to its credential.
pub(crate) fn unkept_earlier(marketplace: &Marketplace, cx: &StepCx<'_>) -> bool {
    let Ok(config_dir) = config_dir(cx) else {
        return false;
    };
    if cx
        .old_entry(&Target::Marketplace(marketplace.name.clone()))
        .is_some()
    {
        return false;
    }
    let settings = read_settings(&settings_path(&config_dir));
    decide(settings.as_ref(), &marketplace.name, &marketplace.clone_url) == State::Matching
        || settings
            .as_ref()
            .and_then(|settings| declaration(settings, &marketplace.name))
            .and_then(|declared| declared.get("source"))
            .and_then(|source| source.get("url"))
            .is_some_and(|url| cx.earlier.names_setup(url))
}

fn read_settings(settings: &Path) -> Option<Value> {
    std::fs::read(settings)
        .ok()
        .and_then(|bytes| Document::parse(&bytes).ok())
        .map(|document| document.value().clone())
}

/// The declaration of the marketplace in the parsed `settings.json`.
fn declaration<'v>(settings: &'v Value, name: &str) -> Option<&'v serde_json::Map<String, Value>> {
    settings
        .get("extraKnownMarketplaces")?
        .as_object()?
        .get(name)?
        .as_object()
}

/// The URL that `claude plugin marketplace add` registers a declared source
/// with: a `git` source with no other fetch shape, its credentials in the
/// URL or in a Basic `Authorization` header. `None`: a source that this
/// command cannot give back as it was.
fn source_url(source: &Value) -> Option<String> {
    let source = source.as_object()?;
    if source.get("source").and_then(Value::as_str) != Some("git") {
        return None;
    }
    if ["ref", "path", "sparsePaths"]
        .iter()
        .any(|key| source.get(*key).is_some_and(|value| !is_empty_like(value)))
    {
        return None;
    }
    let url = source.get("url")?.as_str()?;
    let declared_headers = headers(source.get("headers"));
    if declared_headers.is_empty() {
        return Some(url.to_owned());
    }
    let basic = declared_headers
        .get("authorization")?
        .strip_prefix("Basic ")?;
    if declared_headers.len() != 1 || credentials(url).is_some() {
        return None;
    }
    let decoded = String::from_utf8(super::base64::decode(basic.trim())?).ok()?;
    let (user, password) = decoded.split_once(':')?;
    let mut parsed = reqwest::Url::parse(url).ok()?;
    parsed.set_username(user).ok()?;
    parsed.set_password(Some(password)).ok()?;
    Some(parsed.to_string())
}

/// Decides from the parsed `settings.json` (`None`: missing or not JSON)
/// whether the marketplace is declared with the same source.
pub(crate) fn decide(settings: Option<&Value>, name: &str, clone_url: &str) -> State {
    let source = settings
        .and_then(|settings| settings.get("extraKnownMarketplaces"))
        .and_then(Value::as_object)
        .and_then(|marketplaces| marketplaces.get(name))
        .and_then(Value::as_object)
        .and_then(|entry| entry.get("source"));
    let Some(Value::Object(source)) = source else {
        return State::Add;
    };
    let declared_url = source.get("url").and_then(Value::as_str);
    let desired_credentials = credentials(clone_url);
    let declared_credentials = declared_url.and_then(credentials);
    let declared_headers = headers(source.get("headers"));
    let extra_fetch_shape = ["ref", "path", "sparsePaths"]
        .iter()
        .any(|key| source.get(*key).is_some_and(|value| !is_empty_like(value)));
    let mut matches_credentials =
        declared_credentials == desired_credentials && declared_headers.is_empty();
    if declared_credentials.is_none()
        && let Some(desired) = &desired_credentials
    {
        let basic = super::base64::encode(desired.as_bytes());
        matches_credentials = declared_headers
            == BTreeMap::from([("authorization".to_owned(), format!("Basic {basic}"))]);
    }
    let same_target = declared_url
        .and_then(target)
        .is_some_and(|declared| Some(declared) == target(clone_url));
    if source.get("source").and_then(Value::as_str) == Some("git")
        && same_target
        && matches_credentials
        && !extra_fetch_shape
    {
        State::Matching
    } else {
        State::Replace
    }
}

/// `None`, `""`, `[]` and `{}`.
fn is_empty_like(value: &Value) -> bool {
    match value {
        Value::Null => true,
        Value::String(text) => text.is_empty(),
        Value::Array(items) => items.is_empty(),
        Value::Object(object) => object.is_empty(),
        _ => false,
    }
}

/// What a URL fetches: scheme, host and port, path, and query.
fn target(url: &str) -> Option<(String, String, String, String)> {
    let parsed = reqwest::Url::parse(url).ok()?;
    let host = parsed
        .host_str()
        .filter(|host| !host.is_empty())?
        .to_lowercase();
    let authority = match parsed.port() {
        Some(port) => format!("{host}:{port}"),
        None => host,
    };
    let path = if parsed.path().is_empty() {
        "/".to_owned()
    } else {
        parsed.path().to_owned()
    };
    Some((
        parsed.scheme().to_lowercase(),
        authority,
        path,
        parsed.query().unwrap_or_default().to_owned(),
    ))
}

/// The `user:password` of a URL, decoded; `None` with no user part.
fn credentials(url: &str) -> Option<String> {
    let parsed = reqwest::Url::parse(url).ok()?;
    if parsed.username().is_empty() && parsed.password().is_none() {
        return None;
    }
    Some(format!(
        "{}:{}",
        percent_decode(parsed.username()),
        percent_decode(parsed.password().unwrap_or_default())
    ))
}

/// The declared headers, by name in lower case.
fn headers(value: Option<&Value>) -> BTreeMap<String, String> {
    let text = |value: &Value| match value {
        Value::String(text) => text.clone(),
        other => other.to_string(),
    };
    match value {
        Some(Value::Object(object)) => object
            .iter()
            .map(|(key, value)| (key.to_lowercase(), text(value)))
            .collect(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                let name = item.get("name")?.as_str()?;
                let value = item.get("value").map_or_else(String::new, text);
                Some((name.to_lowercase(), value))
            })
            .collect(),
        _ => BTreeMap::new(),
    }
}

fn percent_decode(text: &str) -> String {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && let Some(hex) = text.get(index + 1..index + 3)
            && let Ok(byte) = u8::from_str_radix(hex, 16)
        {
            out.push(byte);
            index += 3;
            continue;
        }
        out.push(bytes[index]);
        index += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// The texts that are replaced when output is printed: the URL, its
/// password and its credentials, plain and as a Basic header.
pub(crate) fn secrets_of(clone_url: &str) -> Vec<String> {
    let mut secrets = vec![clone_url.to_owned()];
    if let Ok(parsed) = reqwest::Url::parse(clone_url) {
        secrets.push(parsed.to_string());
        if let Some(password) = parsed.password() {
            secrets.push(password.to_owned());
            secrets.push(percent_decode(password));
        }
    }
    if let Some(credentials) = credentials(clone_url) {
        secrets.push(super::base64::encode(credentials.as_bytes()));
        secrets.push(credentials);
    }
    secrets.retain(|secret| secret.len() > 1);
    secrets
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    const URL: &str = "https://user:p%40ss@archestra.example/skills/abc/repo.git";

    fn settings(source: Value) -> Value {
        json!({"extraKnownMarketplaces": {"org": {"source": source}}})
    }

    /// What the setting of git stays with after an undo: a source that
    /// stays registered, but not the earlier one that a rollback registered
    /// again.
    #[test]
    fn the_source_that_stays_after_an_undo() {
        let dir = tempfile::tempdir().expect("folder");
        let entry = |restore: Option<MarketplaceRestore>| MarketplaceEntry {
            name: "org".to_owned(),
            was_present: restore.is_none(),
            claude_config_dir: dir.path().to_path_buf(),
            restore,
            no_helper: Vec::new(),
        };
        let earlier = "https://user:before@archestra.example/skills/abc/repo.git";
        let restore = || MarketplaceRestore {
            previous: Some(earlier.to_owned()),
            current: URL.to_owned(),
            extras: serde_json::Map::new(),
            plugins: serde_json::Map::new(),
        };
        // The marketplace is gone.
        assert_eq!(source_that_stays(&entry(None)), None);
        let register = |url: &str| {
            let text = settings(json!({"source": "git", "url": url})).to_string();
            std::fs::write(settings_path(dir.path()), text).expect("settings");
        };
        assert_eq!(registered_address(&entry(None)), None);
        // It was there before the setup, and a disconnect leaves it.
        register(URL);
        assert_eq!(source_that_stays(&entry(None)).as_deref(), Some(URL));
        // What the refresh after an exit gives git its setting for.
        assert_eq!(
            registered_address(&entry(None)).as_deref(),
            Some("https://archestra.example/skills/abc/repo.git")
        );
        // A rollback could not register the earlier source again.
        assert_eq!(
            source_that_stays(&entry(Some(restore()))).as_deref(),
            Some(URL)
        );
        // A rollback registered the earlier source again.
        register(earlier);
        assert_eq!(source_that_stays(&entry(Some(restore()))), None);
    }

    #[test]
    fn the_same_source_and_credentials_match() {
        let same = settings(json!({"source": "git", "url": URL}));
        assert_eq!(decide(Some(&same), "org", URL), State::Matching);
        // Case of scheme and host, and the default port, do not matter.
        let upper = settings(
            json!({"source": "git", "url": "HTTPS://user:p%40ss@Archestra.Example:443/skills/abc/repo.git"}),
        );
        assert_eq!(decide(Some(&upper), "org", URL), State::Matching);
        // The credentials as a Basic header, and no user part in the URL.
        let basic = crate::connect::base64::encode(b"user:p@ss");
        let header = settings(
            json!({"source": "git", "url": "https://archestra.example/skills/abc/repo.git",
            "headers": {"Authorization": format!("Basic {basic}")}}),
        );
        assert_eq!(decide(Some(&header), "org", URL), State::Matching);
        let list = settings(
            json!({"source": "git", "url": "https://archestra.example/skills/abc/repo.git",
            "headers": [{"name": "authorization", "value": format!("Basic {basic}")}]}),
        );
        assert_eq!(decide(Some(&list), "org", URL), State::Matching);
    }

    #[test]
    fn another_source_is_replaced_and_no_declaration_is_added() {
        for source in [
            json!({"source": "git", "url": "https://user:other@archestra.example/skills/abc/repo.git"}),
            json!({"source": "git", "url": "https://user:p%40ss@archestra.example/skills/xyz/repo.git"}),
            json!({"source": "github", "repo": "a/b"}),
            json!({"source": "git", "url": URL, "ref": "main"}),
            json!({"source": "git", "url": URL, "headers": {"X-Other": "1"}}),
        ] {
            assert_eq!(
                decide(Some(&settings(source.clone())), "org", URL),
                State::Replace,
                "{source}"
            );
        }
        // Empty extras are no extras.
        let empty = settings(
            json!({"source": "git", "url": URL, "ref": "", "sparsePaths": [], "path": null}),
        );
        assert_eq!(decide(Some(&empty), "org", URL), State::Matching);
        assert_eq!(decide(None, "org", URL), State::Add);
        assert_eq!(decide(Some(&json!({})), "org", URL), State::Add);
        assert_eq!(
            decide(Some(&json!({"extraKnownMarketplaces": []})), "org", URL),
            State::Add
        );
        assert_eq!(
            decide(
                Some(&json!({"extraKnownMarketplaces": {"org": {}}})),
                "org",
                URL
            ),
            State::Add
        );
    }

    #[test]
    fn every_form_of_the_credential_is_a_secret() {
        let secrets = secrets_of(URL);
        let text = crate::connect::command::redact(
            &format!(
                "cloning {URL} with p@ss and {}",
                crate::connect::base64::encode(b"user:p@ss")
            ),
            &secrets,
        );
        assert!(!text.contains("p%40ss") && !text.contains("p@ss"), "{text}");
        assert!(
            !text.contains(&crate::connect::base64::encode(b"user:p@ss")),
            "{text}"
        );
    }
}
