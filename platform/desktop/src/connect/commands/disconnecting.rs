//! `archestra disconnect`: takes the setups of the apps off this computer.
//! Running the command and confirming the checklist is the consent: there
//! is no approval in the browser.
//!
//! A disconnect keeps the setup where its deployment gives a setup's fresh
//! plan ([`removal::disconnect_app`]): the context of the deployment
//! remembers the client, the app keeps its sign-in to the MCP gateway, and
//! `archestra connect` connects it again with no approval. `--forget` ends
//! the setup for good ([`removal::forget_app`]): the app is signed out of
//! the MCP gateway first, with the command its receipt keeps, and the
//! setup is revoked in Archestra, with what the contexts remember of the
//! app. A sign-out that fails does not stop it: a note at the end says
//! that the app may still hold its sign-in, and why.
//!
//! `--all` disconnects every client of the connected deployment in one
//! run: when one of them fails, the ones before it are connected again.
//!
//! The person can cancel a run (`--cancel-on-stdin`, for the tray icon). It
//! stops before its next client and takes back what it did, also after its
//! last client: a client whose setup is kept is connected again from it. A
//! setup that ended for good (`--forget`, or a deployment that keeps none)
//! cannot be put back, and the last lines say so.
//!
//! A setup that an earlier version's installer wrote has no receipt: it is
//! found by [`legacy`] and removed by its built-in list, with no deployment
//! and no revoke.
//!
//! A setup whose app is gone from the computer ("App removed, setup left
//! behind") is removed as any other: what needs the app's own command is
//! removed from the files without it.

use std::path::Path;

use serde_json::json;

use super::connecting::APP_REMOVED;
use super::moving::{self, Done, Trail};
use super::{
    DisconnectArgs, Exit, Host, Stop, columns, host_of, known_app, recover_interrupted, runtime,
    usage,
};
use crate::connect::apps::{self, APPS, App};
use crate::connect::events::{AppState, Event, PartState};
use crate::connect::legacy::{self, LegacySetup};
use crate::connect::plan::Part;
use crate::connect::progress::Progress;
use crate::connect::receipt::{self, Receipt};
use crate::connect::remembered;
use crate::connect::removal::{self, Removed, Revoke, RevokeWait};
use crate::connect::terminal::{Choice, Terminal};
use crate::connect::transaction::Engine;
use crate::connect::undo::UndoEntry;
use crate::connect::{config, pending};
use crate::contexts::{self, Shown};

const NO_TERMINAL: &str = "archestra disconnect asks which apps to disconnect, and no person is at this terminal. Add --yes to disconnect all of them, --list to only see them, or name one app.";
const NOTHING_CHANGED: &str = "Nothing was changed.";
const EARLIER: &str = "Set up by an earlier version";

/// Runs `archestra disconnect`.
pub fn disconnect(args: &DisconnectArgs, host: &mut Host<'_>) -> Exit {
    if let Some((exit, handed_over)) = fitted_off(args, host) {
        // A newer program that took the run over ended the events itself.
        if !handed_over {
            host.progress.event(&Event::End { code: exit.code() });
        }
        return exit;
    }
    let exit = match run(args, host) {
        Ok(Ran::AllOut) => Exit::Done,
        Ok(Ran::LeftBehind | Ran::StillConnected | Ran::Cancelled) => Exit::Failed,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            stop.exit
        }
    };
    host.progress.event(&Event::End { code: exit.code() });
    exit
}

/// Turns parts of one app off where the rest of its setup depends on them
/// ([`App::fits_its_parts`]): the app gets its fresh plan, fitted to what
/// is on without them, which takes them out with the rest in its order and
/// keeps them off in the receipt. Without it, Claude Desktop with the LLM
/// proxy off would keep a gateway in a profile that it no longer reads,
/// and show its tools as connected. The receipt changes only with the plan
/// that is applied: a run that stops halfway leaves both as they were.
///
/// `None`: the run takes the parts off as for any app. That is so for
/// another app, for no part of it that is on, for the last part that
/// connects the app (the app is then disconnected, and its setup kept),
/// and where no fresh plan comes: from a deployment that gives none
/// without an approval, or that does not answer now. A person can always
/// turn a part off. `Some(_, true)`: a newer program took the run over and
/// ended the events.
fn fitted_off(args: &DisconnectArgs, host: &mut Host<'_>) -> Option<(Exit, bool)> {
    let app = args
        .app
        .as_deref()
        .and_then(apps::find)
        .filter(|app| app.fits_its_parts())?;
    if args.parts.is_empty() || args.list || args.forget {
        return None;
    }
    let home = host.env.home().to_path_buf();
    let before = receipt::load(&home, app.id).ok().flatten()?;
    let going: Vec<Part> = before
        .part_switches()
        .into_iter()
        .filter(|(part, on)| *on && args.parts.contains(part))
        .map(|(part, _)| part)
        .collect();
    let origin = crate::connect::remote::origin_of(&before.base_url);
    if going.is_empty() || !super::account::keeps_setups(&home, &origin) {
        return None;
    }
    // Nothing that connects the app would stay: that is a disconnect of
    // the app, which the run does as for any app.
    let stays_connected =
        removal::connected_parts(&before).any(|part| part.is_resource() && !going.contains(&part));
    if !stays_connected {
        return None;
    }
    let (fitted, handed_over) = super::connecting::connect_within_or_handed_over(
        &super::ConnectArgs {
            app: Some(app.id.to_owned()),
            url: Some(origin),
            yes: true,
            grant_only: true,
            no_open: true,
            ..super::ConnectArgs::default()
        },
        &going,
        host,
    );
    if handed_over {
        return Some((fitted, true));
    }
    let names: Vec<&str> = going.iter().map(|part| part.label()).collect();
    // The run can end well with the plan not applied (the deployment
    // refused it, or wants an approval): only a setup that has nothing of
    // the parts any more went through.
    let applied = fitted == Exit::Done
        && receipt::load(&home, app.id)
            .ok()
            .flatten()
            .is_some_and(|now| {
                going.iter().all(|part| now.off.contains(part))
                    && now
                        .undo
                        .iter()
                        .all(|entry| entry.part.is_none_or(|part| !going.contains(&part)))
            });
    if applied {
        host.terminal.say("");
        host.terminal.say(&format!(
            "{}: {} off. The rest stays connected. `archestra connect {} --part <part>` turns a part on again.",
            app.label,
            names.join(", "),
            app.id
        ));
        return Some((Exit::Done, false));
    }
    // No fresh plan (the deployment does not answer, or the run could not
    // go on): the part itself still comes off, as for any app.
    host.terminal.say(&format!(
        "{}: its setup could not be fitted to {} being off now, so only that comes off. `archestra connect {}` fits the rest later.",
        app.label,
        names.join(", "),
        app.id
    ));
    None
}

/// Ends every setup for good, for `archestra uninstall`: every app is
/// disconnected, and what the contexts remember is revoked and deleted.
/// `false`: an app is still connected, so the program must stay to
/// disconnect it. Leftovers that the app's own command did not remove do
/// not keep the program: the setup itself is out of the app's files.
pub fn disconnect_all(host: &mut Host<'_>) -> bool {
    let everything = DisconnectArgs {
        yes: true,
        forget: true,
        ..DisconnectArgs::default()
    };
    let out = match run(&everything, host) {
        Ok(Ran::AllOut | Ran::LeftBehind) => true,
        Ok(Ran::StillConnected | Ran::Cancelled) => false,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            false
        }
    };
    end_what_contexts_remember(host.env.home());
    out
}

/// The part of [`disconnect_all`] that needs no connected app: the setups
/// that the contexts remember since a disconnect are revoked and deleted,
/// with what the credential store of the system keeps for them.
pub fn end_what_contexts_remember(home: &Path) {
    let Ok(contexts) = contexts::load(home).ready() else {
        return;
    };
    for context in &contexts.contexts {
        for (app, _) in remembered::of_context(home, context) {
            removal::forget_remembered(home, context, app.id, RevokeWait::COMMAND);
        }
        removal::forget_what_was_kept_for(home, &context.base_url);
    }
}

/// Ends the setup of one app for good, for `archestra context remove`: the
/// removal of a context disconnects the apps that are connected to it.
/// What the context remembers is the matter of its removal. `false`: the
/// app is still connected.
pub fn disconnect_app(app: &App, host: &mut Host<'_>) -> bool {
    let one = DisconnectArgs {
        app: Some(app.id.to_owned()),
        yes: true,
        forget: true,
        ..DisconnectArgs::default()
    };
    // Only the setup that is connected: the records of other contexts stay.
    match run_with(&one, host, false) {
        Ok(Ran::AllOut | Ran::LeftBehind) => true,
        Ok(Ran::StillConnected | Ran::Cancelled) => false,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            false
        }
    }
}

/// How a run ended for the apps it chose.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Ran {
    /// Every setup is out, or there was nothing to do.
    AllOut,
    /// Every setup is out of the apps' files, and an app's own command left
    /// something behind.
    LeftBehind,
    /// An app could not be disconnected.
    StillConnected,
    /// The person cancelled the run, and it took back what it could.
    Cancelled,
}

fn run(args: &DisconnectArgs, host: &mut Host<'_>) -> Result<Ran, Stop> {
    run_with(args, host, args.forget)
}

/// `records`: with `--forget`, what every context remembers of the chosen
/// apps ends too.
fn run_with(args: &DisconnectArgs, host: &mut Host<'_>, records: bool) -> Result<Ran, Stop> {
    let engine = Engine {
        env: host.env,
        runner: host.runner,
        progress: host.progress,
        options: host.options.clone(),
    };
    let terminal: &mut dyn Terminal = &mut *host.terminal;
    let progress = host.progress;
    let home = host.env.home().to_path_buf();
    let named = args.app.as_deref().map(known_app).transpose()?;

    // A list changes nothing, on this computer and in Archestra.
    let runtime = runtime()?;
    if !args.list {
        runtime.block_on(pending::send_all(&home));
        recover_interrupted(&engine, &runtime, terminal);
    }
    let shown = Shown::load(&home);
    let rows: Vec<Row> = APPS
        .iter()
        .filter_map(|app| {
            let setup = match receipt::load(&home, app.id) {
                Ok(None) => Setup::Earlier(legacy::find(app.id, host.env)?),
                Ok(Some(receipt)) => Setup::Receipt {
                    app_removed: !app.is_found(host.env, host.runner),
                    receipt: Box::new(receipt),
                },
                Err(error) => Setup::Unreadable(error.to_string()),
            };
            let deployment = match &setup {
                Setup::Receipt { receipt, .. } => shown.of(&receipt.base_url),
                _ => String::new(),
            };
            Some(Row {
                app,
                setup,
                deployment,
            })
        })
        .collect();

    if args.list {
        if args.json {
            terminal.say(&list_json(&rows));
        } else {
            say_statuses(terminal, &rows);
        }
        return Ok(Ran::AllOut);
    }

    // Some parts of one app: the rest of its setup stays.
    if !args.parts.is_empty()
        && let Some(app) = named
    {
        return Ok(match rows.iter().find(|row| row.app.id == app.id) {
            Some(
                row @ Row {
                    setup: Setup::Receipt { .. },
                    ..
                },
            ) => remove_parts(row, &args.parts, &engine, terminal),
            _ => {
                terminal.say(&format!(
                    "{} is not connected on this computer. There is no part to turn off.",
                    app.label
                ));
                Ran::AllOut
            }
        });
    }

    let chosen: Vec<&Row> = match named {
        Some(app) => match rows.iter().find(|row| row.app.id == app.id) {
            Some(row) => vec![row],
            None => {
                let forgotten = records && forget_records(&home, &[app.id]);
                terminal.say(&if forgotten {
                    format!(
                        "{} is not connected on this computer. archestra ended the setup that it kept for a later connect.",
                        app.label
                    )
                } else {
                    format!(
                        "{} has no Archestra setup on this computer. There is nothing to remove.",
                        app.label
                    )
                });
                return Ok(Ran::AllOut);
            }
        },
        None if args.all => match of_the_connected_deployment(&home, &rows, terminal) {
            Some(chosen) => chosen,
            None => return Ok(Ran::AllOut),
        },
        None => match choose(&rows, args.yes, terminal)? {
            Some(chosen) => chosen,
            None => return Ok(Ran::AllOut),
        },
    };

    let how = if args.forget { How::Forget } else { How::Keep };
    let mut summary = Vec::new();
    let mut notes = Vec::new();
    let (mut any_failed, mut any_left_behind, mut any_kept) = (false, false, false);
    // `--all` is one operation: what it took off goes back when a client
    // fails. Any run takes it back when the person cancels it.
    let mut trail = Trail::start(&home);
    let cancel = engine.options.cancel.clone();
    // The clients that came out of their files with something left behind:
    // a take-back cannot put them back.
    let mut in_part = Vec::new();
    for row in &chosen {
        if cancel.is_requested() {
            break;
        }
        let ended = remove_one(row, how, &engine, host.env, progress, terminal);
        match &ended.state {
            Gone::Whole { kept } => {
                any_kept |= *kept;
                trail.done.push(Done::Off {
                    app: row.app,
                    base_url: ended.base_url.clone(),
                    kept: *kept,
                });
            }
            Gone::Partly => {
                any_left_behind = true;
                in_part.push(format!(
                    "{} is disconnected in part: some of its setup could not be removed.",
                    row.app.label
                ));
            }
            Gone::Failed => any_failed = true,
        }
        summary.push((row.app.label.to_owned(), ended.summary));
        notes.extend(ended.notes);
        if args.all && !ended.state.is_whole() {
            break;
        }
    }
    // A cancel before the first removal changes nothing. One that came
    // during a removal is heard after it: the run takes back what it did,
    // and its last lines say what it could not put back.
    if cancel.is_requested() {
        moving::say_cancelled(terminal);
        let mut undone = moving::undo(&engine, &runtime, host.system.bridge(), trail, terminal);
        for line in in_part {
            undone.also_not_put_back(line);
        }
        moving::say_undone(terminal, &undone);
        return Ok(Ran::Cancelled);
    }
    let undone = if args.all && (any_failed || any_left_behind) && !trail.done.is_empty() {
        Some(moving::undo(
            &engine,
            &runtime,
            host.system.bridge(),
            trail,
            terminal,
        ))
    } else {
        None
    };
    if records {
        let ids: Vec<&str> = chosen.iter().map(|row| row.app.id).collect();
        forget_records(&home, &ids);
    }
    config::forget_when_unused(&home);

    terminal.say("");
    for line in columns(&summary) {
        terminal.say(&line);
    }
    if !notes.is_empty() {
        terminal.say("");
    }
    for note in notes {
        terminal.say(&note);
    }
    if let Some(undone) = undone {
        moving::say_undone(terminal, &undone);
        return Ok(Ran::StillConnected);
    }
    terminal.say("");
    if any_kept {
        terminal.say(
            "archestra keeps each setup: `archestra connect` connects the app again with no approval, and `archestra disconnect <app> --forget` ends its setup for good.",
        );
    }
    terminal.say(
        "This computer only: your other computers stay connected. To cut an app off everywhere, use Manage on the Connect page of Archestra.",
    );
    Ok(if any_failed {
        Ran::StillConnected
    } else if any_left_behind {
        Ran::LeftBehind
    } else {
        Ran::AllOut
    })
}

/// The rows of `archestra disconnect --all`: the clients that are connected
/// to the connected deployment. `None`: there is nothing to do, and the
/// person knows why.
fn of_the_connected_deployment<'r>(
    home: &std::path::Path,
    rows: &'r [Row],
    terminal: &mut dyn Terminal,
) -> Option<Vec<&'r Row>> {
    let contexts = contexts::load(home).ready().ok();
    let connected = contexts.as_ref().and_then(|contexts| contexts.connected());
    let Some(connected) = connected else {
        terminal
            .say("No deployment is connected on this computer. There is nothing to disconnect.");
        return None;
    };
    let chosen: Vec<&Row> = rows
        .iter()
        .filter(|row| match &row.setup {
            Setup::Receipt { receipt, .. } => contexts
                .as_ref()
                .and_then(|contexts| contexts::context_of(contexts, receipt))
                .is_some_and(|of| of.id == connected.id),
            _ => false,
        })
        .collect();
    if chosen.is_empty() {
        terminal.say(&format!(
            "No client is connected to `{}`. There is nothing to disconnect.",
            connected.name
        ));
        return None;
    }
    Some(chosen)
}

/// Ends what every context remembers of the apps. `true`: there was
/// something.
fn forget_records(home: &std::path::Path, ids: &[&str]) -> bool {
    let Ok(contexts) = contexts::load(home).ready() else {
        return false;
    };
    let mut any = false;
    for context in &contexts.contexts {
        for id in ids {
            any |= removal::forget_remembered(home, context, id, RevokeWait::COMMAND).is_some();
        }
    }
    any
}

/// How a disconnect takes a setup off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum How {
    /// The setup is kept where its deployment can give it again.
    Keep,
    /// For good: the app is signed out, and the setup is revoked.
    Forget,
}

/// How the disconnect of one app ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Gone {
    /// The whole setup is off this computer. `kept`: its deployment keeps
    /// it, and the context remembers the client.
    Whole {
        kept: bool,
    },
    /// Out of the app's files, with something left behind.
    Partly,
    Failed,
}

impl Gone {
    pub(super) fn is_whole(self) -> bool {
        matches!(self, Self::Whole { .. })
    }
}

pub(super) struct OneGone {
    pub state: Gone,
    /// The line of the app in the summary, after its name.
    pub summary: String,
    pub notes: Vec<String>,
    /// The deployment of the setup. Empty: a setup from before receipts.
    pub base_url: String,
}

/// Disconnects the client `app`, which has a receipt, with the events and
/// the lines of `archestra disconnect`: for the runs that move the clients
/// of a deployment ([`moving`]).
pub(super) fn remove_client(
    app: &'static App,
    how: How,
    engine: &Engine<'_>,
    terminal: &mut dyn Terminal,
) -> Option<OneGone> {
    let receipt = receipt::load(engine.env.home(), app.id).ok().flatten()?;
    let row = Row {
        app,
        setup: Setup::Receipt {
            receipt: Box::new(receipt),
            app_removed: false,
        },
        deployment: String::new(),
    };
    Some(remove_one(
        &row,
        how,
        engine,
        engine.env,
        engine.progress,
        terminal,
    ))
}

/// Disconnects the app of one row, with its events and its lines.
fn remove_one(
    row: &Row,
    how: How,
    engine: &Engine<'_>,
    env: &crate::connect::paths::Environment,
    progress: &dyn Progress,
    terminal: &mut dyn Terminal,
) -> OneGone {
    let label = row.app.label;
    let id = row.app.id;
    let mut notes = Vec::new();
    let failed = |reason: String, notes: Vec<String>| OneGone {
        state: Gone::Failed,
        summary: format!("failed: {reason}"),
        notes,
        base_url: String::new(),
    };
    let adopted = match &row.setup {
        Setup::Unreadable(reason) => {
            progress.event(&Event::ended(id, AppState::Failed, Some(reason.clone())));
            return failed(reason.clone(), notes);
        }
        Setup::Receipt { .. } => None,
        // As it is now, in case it changed since the list.
        Setup::Earlier(found) => Some(
            legacy::find(row.app.id, env)
                .map_or_else(|| found.entries.clone(), |setup| setup.entries),
        ),
    };
    let earlier = adopted.is_some();
    let bedrock = match (&row.setup, &adopted) {
        (Setup::Receipt { receipt, .. }, _) => removal::proxy_is_bedrock(&receipt.undo),
        (_, Some(entries)) => removal::proxy_is_bedrock(entries),
        _ => false,
    };
    let parts = parts_of(match (&row.setup, &adopted) {
        (Setup::Receipt { receipt, .. }, _) => &receipt.undo,
        (_, Some(entries)) => entries,
        _ => &[],
    });
    // Who keeps the setup. Nobody: the removal is for good, and signs the
    // app out first, with the command the receipt keeps.
    let keeper = match how {
        How::Keep => removal::keeper_for(env.home(), id, RevokeWait::COMMAND),
        How::Forget => None,
    };
    let signs_out = keeper.is_none()
        && matches!(&row.setup, Setup::Receipt { receipt, .. }
            if receipt.sign_in.as_ref().is_some_and(|sign_in| sign_in.sign_out_argv().is_some()));
    progress.event(&Event::leaving(id, label, parts.clone(), signs_out));
    let part_event = |part: Part, state: PartState, detail: Option<String>| {
        progress.event(&Event::Part {
            app: id.to_owned(),
            part,
            state,
            detail,
        });
    };
    terminal.say("");
    terminal.say(label);
    // After the sign-out, as the setup comes off.
    let mut taking_off = || {
        for part in &parts {
            part_event(*part, PartState::Working, None);
        }
    };
    let removed = removal::disconnect_with(
        engine,
        row.app.spec(),
        adopted,
        RevokeWait::COMMAND,
        keeper,
        &mut taking_off,
    );
    let removed = match removed {
        Ok(removed) => removed,
        Err(error) => {
            for part in &parts {
                part_event(*part, PartState::Failed, Some(error.to_string()));
            }
            progress.event(&Event::ended(id, AppState::Failed, Some(error.to_string())));
            return failed(error.to_string(), notes);
        }
    };
    // A setup with no receipt keeps nothing to try again with: what its
    // app's command left is listed above.
    let whole = removed.outcome.receipt.is_none() && removed.outcome.left_behind.is_empty();
    let stays = parts_of(
        &removed
            .outcome
            .receipt
            .as_ref()
            .map(|receipt| receipt.undo.clone())
            .unwrap_or_default()
            .into_iter()
            .chain(removed.outcome.left_behind.iter().cloned())
            .collect::<Vec<_>>(),
    );
    for part in &parts {
        if stays.contains(part) {
            part_event(
                *part,
                PartState::Failed,
                Some("Some of it could not be removed.".to_owned()),
            );
        } else {
            part_event(*part, PartState::Done, None);
        }
    }
    if whole {
        progress.event(&Event::ended(id, AppState::Disconnected, None));
    } else {
        progress.event(&Event::ended(
            id,
            AppState::Failed,
            Some("Some of its setup could not be removed.".to_owned()),
        ));
    }
    let summary = if whole {
        "disconnected".to_owned()
    } else if earlier {
        "disconnected in part: some of its setup could not be removed, as listed above.".to_owned()
    } else {
        format!(
            "disconnected in part: some of its setup could not be removed. Run `archestra disconnect {}` again.",
            row.app.id
        )
    };
    notes.extend(removal_notes(label, &removed));
    let proxy_stays = removed
        .outcome
        .receipt
        .as_ref()
        .is_some_and(|receipt| removal::proxy_is_bedrock(&receipt.undo));
    if bedrock && !proxy_stays {
        notes.push(format!("{label}: {}", removal::BEDROCK_NOTE));
    }
    if earlier {
        notes.push(earlier_stays_listed(label));
    }
    OneGone {
        state: if whole {
            Gone::Whole { kept: removed.kept }
        } else {
            Gone::Partly
        },
        summary,
        notes,
        base_url: removed.base_url,
    }
}

/// Turns some parts of an app's setup off on this computer
/// (`archestra disconnect <app> --part`): their changes come off, and its
/// receipt keeps them off, so that the next fresh plan of the setup leaves
/// them out too. The setup in Archestra stays as it is. The last part that
/// connects the app to Archestra disconnects the app, keeping its setup.
fn remove_parts(
    row: &Row,
    parts: &[Part],
    engine: &Engine<'_>,
    terminal: &mut dyn Terminal,
) -> Ran {
    let (label, id) = (row.app.label, row.app.id);
    let Setup::Receipt { receipt, .. } = &row.setup else {
        return Ran::AllOut;
    };
    let on: Vec<Part> = removal::connected_parts(receipt).collect();
    let going: Vec<Part> = Part::ALL
        .into_iter()
        .filter(|part| parts.contains(part) && on.contains(part))
        .collect();
    // A part that the setup shows as on with nothing written for it here (a
    // step the person does by hand): turning it off only notes it, as the
    // menu shows the parts from the same list.
    let noted: Vec<Part> = receipt
        .part_switches()
        .into_iter()
        .filter(|(part, is_on)| *is_on && parts.contains(part) && !on.contains(part))
        .map(|(part, _)| part)
        .collect();
    for part in parts
        .iter()
        .filter(|part| !on.contains(part) && !noted.contains(part))
    {
        terminal.say(&format!(
            "{label}: {} is not on. Nothing to turn off.",
            part.label()
        ));
    }
    if going.is_empty() {
        if noted.is_empty() {
            return Ran::AllOut;
        }
        return note_off(receipt, &noted, engine, terminal, label, id);
    }
    // Nothing that connects the app would stay: the app is disconnected,
    // and its setup kept for its next connect.
    let stays_connected = on
        .iter()
        .any(|part| part.is_resource() && !going.contains(part));
    if !stays_connected {
        terminal.say(&format!(
            "{label}: no other part connects it to Archestra, so archestra disconnects it."
        ));
        let ended = remove_one(
            row,
            How::Keep,
            engine,
            engine.env,
            engine.progress,
            terminal,
        );
        terminal.say("");
        terminal.say(&format!("{label}: {}", ended.summary));
        for note in ended.notes {
            terminal.say(&note);
        }
        return match ended.state {
            Gone::Whole { .. } => Ran::AllOut,
            Gone::Partly => Ran::LeftBehind,
            Gone::Failed => Ran::StillConnected,
        };
    }
    let progress = engine.progress;
    let signs_out = going.contains(&Part::Tools)
        && receipt
            .sign_in
            .as_ref()
            .is_some_and(|sign_in| sign_in.sign_out_argv().is_some());
    progress.event(&Event::leaving(id, label, going.clone(), signs_out));
    let part_event = |part: Part, state: PartState, detail: Option<String>| {
        progress.event(&Event::Part {
            app: id.to_owned(),
            part,
            state,
            detail,
        });
    };
    terminal.say("");
    terminal.say(label);
    for part in &going {
        part_event(*part, PartState::Working, None);
    }
    let removed =
        match removal::disconnect_parts(engine, row.app.spec(), &going, RevokeWait::COMMAND) {
            Ok(removed) => removed,
            Err(error) => {
                for part in &going {
                    part_event(*part, PartState::Failed, Some(error.to_string()));
                }
                progress.event(&Event::ended(id, AppState::Failed, Some(error.to_string())));
                terminal.warn(&format!("{label}: {error}."));
                return Ran::StillConnected;
            }
        };
    // What could not come off stays on, and in the receipt.
    let stays = parts_of(
        &removed
            .outcome
            .receipt
            .as_ref()
            .map(|receipt| receipt.undo.clone())
            .unwrap_or_default()
            .into_iter()
            .chain(removed.outcome.left_behind.iter().cloned())
            .collect::<Vec<_>>(),
    );
    let off: Vec<Part> = going
        .iter()
        .copied()
        .filter(|part| !stays.contains(part))
        .chain(noted.iter().copied())
        .collect();
    if let Some(mut kept) = removed.outcome.receipt.clone() {
        kept.turn_off(&off);
        if let Err(error) = kept.save(engine.env.home()) {
            terminal.warn(&format!(
                "{label}: archestra could not note the parts that are off ({error}). Its next connect turns them on again."
            ));
        }
    }
    for part in going.iter().chain(&noted) {
        if off.contains(part) {
            part_event(*part, PartState::Done, None);
        } else {
            part_event(
                *part,
                PartState::Failed,
                Some("Some of it could not be removed.".to_owned()),
            );
        }
    }
    for note in removal_notes(label, &removed) {
        terminal.say(&note);
    }
    let names: Vec<&str> = off.iter().map(|part| part.label()).collect();
    if off.len() == going.len() + noted.len() {
        progress.event(&Event::ended(id, AppState::Connected, None));
        terminal.say("");
        terminal.say(&format!(
            "{label}: {} off. The rest stays connected. `archestra connect {id} --part <part>` turns a part on again.",
            names.join(", ")
        ));
        Ran::AllOut
    } else {
        progress.event(&Event::ended(
            id,
            AppState::Failed,
            Some("Some of its setup could not be removed.".to_owned()),
        ));
        Ran::LeftBehind
    }
}

/// Turns off parts that have nothing written on this computer: the receipt
/// notes them as off, and nothing else changes.
fn note_off(
    receipt: &Receipt,
    parts: &[Part],
    engine: &Engine<'_>,
    terminal: &mut dyn Terminal,
    label: &str,
    id: &str,
) -> Ran {
    let progress = engine.progress;
    let mut kept = receipt.clone();
    kept.turn_off(parts);
    if let Err(error) = kept.save(engine.env.home()) {
        terminal.warn(&format!(
            "{label}: archestra could not note the parts that are off ({error})."
        ));
        progress.event(&Event::ended(id, AppState::Failed, Some(error.to_string())));
        return Ran::StillConnected;
    }
    for part in parts {
        progress.event(&Event::Part {
            app: id.to_owned(),
            part: *part,
            state: PartState::Done,
            detail: None,
        });
    }
    progress.event(&Event::ended(id, AppState::Connected, None));
    let names: Vec<&str> = parts.iter().map(|part| part.label()).collect();
    terminal.say("");
    terminal.say(&format!(
        "{label}: {} off. The rest stays connected. `archestra connect {id} --part <part>` turns a part on again.",
        names.join(", ")
    ));
    Ran::AllOut
}

/// The parts that entries of a setup belong to, in the order shown.
fn parts_of(entries: &[UndoEntry]) -> Vec<Part> {
    Part::ALL
        .into_iter()
        .filter(|part| entries.iter().any(|entry| entry.part == Some(*part)))
        .collect()
}

/// The note after an earlier version's setup is removed. Manage on the
/// Connect page disconnects the app for the user as a whole, on every
/// computer: the note says so.
fn earlier_stays_listed(label: &str) -> String {
    format!(
        "{label}: the earlier version left nothing here to revoke its setup with, so Archestra still lists it. Manage on the Connect page of Archestra revokes it, together with {label} on your other computers."
    )
}

/// An app with a setup on this computer.
struct Row {
    app: &'static App,
    setup: Setup,
    /// The context of a receipt's Archestra, else its host.
    deployment: String,
}

enum Setup {
    Receipt {
        /// Boxed: it keeps the other kinds small.
        receipt: Box<Receipt>,
        /// The app is not found on this computer any more.
        app_removed: bool,
    },
    /// Why the receipt cannot be read.
    Unreadable(String),
    /// Set up by an earlier version: no receipt.
    Earlier(LegacySetup),
}

impl Row {
    /// What the row says after the app: the deployment of the setup.
    fn detail(&self) -> String {
        match &self.setup {
            Setup::Receipt {
                app_removed: false, ..
            } => self.deployment.clone(),
            Setup::Receipt {
                app_removed: true, ..
            } => format!("{APP_REMOVED} ({})", self.deployment),
            Setup::Unreadable(reason) => reason.clone(),
            Setup::Earlier(_) => EARLIER.to_owned(),
        }
    }
}

fn say_statuses(terminal: &mut dyn Terminal, rows: &[Row]) {
    if rows.is_empty() {
        terminal.say("archestra connected no app on this computer. There is nothing to remove.");
        return;
    }
    terminal.say("These apps on this computer are connected to Archestra:");
    terminal.say("");
    let lines: Vec<(String, String)> = rows
        .iter()
        .map(|row| (row.app.label.to_owned(), row.detail()))
        .collect();
    for line in columns(&lines) {
        terminal.say(&line);
    }
}

fn list_json(rows: &[Row]) -> String {
    let apps: Vec<_> = rows
        .iter()
        .map(|row| match &row.setup {
            Setup::Receipt {
                receipt,
                app_removed: false,
            } => json!({
                "id": row.app.id,
                "label": row.app.label,
                "status": "connected",
                "deployment": receipt.base_url,
            }),
            Setup::Receipt {
                receipt,
                app_removed: true,
            } => json!({
                "id": row.app.id,
                "label": row.app.label,
                "status": "app_removed",
                "detail": APP_REMOVED,
                "deployment": receipt.base_url,
            }),
            Setup::Unreadable(reason) => json!({
                "id": row.app.id,
                "label": row.app.label,
                "status": "unreadable",
                "detail": reason,
            }),
            Setup::Earlier(setup) => {
                let mut app = json!({
                    "id": row.app.id,
                    "label": row.app.label,
                    "status": "earlier_version",
                    "detail": EARLIER,
                });
                if let Some(origin) = setup.origins.first() {
                    app["deployment"] = json!(origin);
                }
                app
            }
        })
        .collect();
    serde_json::to_string_pretty(&json!({ "apps": apps })).unwrap_or_default()
}

/// The apps of a run with no named app. `None`: there is nothing to do, and
/// the person knows why.
fn choose<'r>(
    rows: &'r [Row],
    yes: bool,
    terminal: &mut dyn Terminal,
) -> Result<Option<Vec<&'r Row>>, Stop> {
    if rows.is_empty() {
        say_statuses(terminal, rows);
        return Ok(None);
    }
    if yes {
        return Ok(Some(rows.iter().collect()));
    }
    if !terminal.is_interactive() {
        say_statuses(terminal, rows);
        return Err(usage(format!("\n{NO_TERMINAL}")));
    }
    terminal.say("These apps on this computer are connected to Archestra:");
    terminal.say("");
    let mut choices: Vec<Choice> = rows
        .iter()
        .map(|row| Choice {
            label: row.app.label.to_owned(),
            detail: row.detail(),
            ticked: true,
        })
        .collect();
    if !terminal.choose(&mut choices, "disconnect the ticked apps") {
        terminal.say(NOTHING_CHANGED);
        return Ok(None);
    }
    let ticked: Vec<&Row> = rows
        .iter()
        .zip(&choices)
        .filter(|(_, choice)| choice.ticked)
        .map(|(row, _)| row)
        .collect();
    if ticked.is_empty() {
        terminal.say(&format!("No app is ticked. {NOTHING_CHANGED}"));
        return Ok(None);
    }
    Ok(Some(ticked))
}

/// What a person should know of a removal besides that it is done.
fn removal_notes(label: &str, removed: &Removed) -> Vec<String> {
    let mut notes: Vec<String> = removed
        .outcome
        .left_alone
        .iter()
        .map(|left| format!("{label}: changed since the setup, and left as it is: {left}"))
        .collect();
    notes.extend(removed.sign_out_note(label));
    if removed.revoke == Revoke::Waiting {
        notes.push(format!(
            "{label}: {} did not take the revoke of the setup. archestra sends the revoke again at its next connect or disconnect.",
            host_of(&removed.base_url)
        ));
    }
    notes
}
