//! `archestra connect`: the apps of a deployment, their statuses on this
//! computer, one approval, and then one app after another.

use std::cell::Cell;
use std::collections::BTreeSet;
use std::path::Path;

use serde_json::json;
use tokio::runtime::Runtime;

use super::moving::{self, Client, Done, Reconnected, Trail, Wanted};
use super::signing_in::{self, Seams, SignInRequest, SignedIn};
use super::{
    ConnectArgs, Exit, Host, Stop, System, columns, failed, host_of, known_app, names,
    recover_interrupted, report_failed, runtime, shell_word, shell_words, unknown_app, usage,
};
use crate::connect::approval::{
    self, Approved, Begun, Fresh, Mode, PlanFetchError, PreparedSetup, RequestedApp, Started,
};
use crate::connect::cancel::CancelRequest;
use crate::connect::command::CommandRunner;
use crate::connect::events::{AppState, ApprovalState, Event, SignInState};
use crate::connect::install::Installed;
use crate::connect::legacy::{self, LegacySetup};
use crate::connect::manifest::{self, Manifest, ManifestApp};
use crate::connect::paths::Environment;
use crate::connect::plan::{AppSpec, Ending, PROGRAM_VERSION, Part, Plan, parts_named};
use crate::connect::progress::Progress;
use crate::connect::receipt::{self, PartStatus, Receipt, SignInStatus};
use crate::connect::remembered;
use crate::connect::remote::{Outcome, Remote, RemoteError};
use crate::connect::removal::{self, RevokeWait};
use crate::connect::setup_check::{self, EndedSetup};
use crate::connect::status::{self, AppStatus};
use crate::connect::terminal::{Choice, Terminal};
use crate::connect::transaction::{ConnectError, ConnectOutcome, ConnectRequest, Engine, Warned};
use crate::connect::{apps, config, pending};
use crate::contexts::{self, Context, ContextError, Shown};
use crate::links::register::Registered;
use crate::loopback::Answer;

/// The approval page opens by hand: the browser comes back to this
/// computer, so it is a browser of this computer.
const BY_HAND: &str = "Open the address in a browser on this computer. On a computer with no browser, copy the login command from the Connect page in Archestra instead.";
const NO_TERMINAL: &str = "archestra connect asks which apps to connect, and no person is at this terminal. Add --yes to connect the apps it would tick, --list to only see them, or name one app.";
const NOTHING_CHANGED: &str = "Nothing was changed.";
/// The last line of [`contexts::NO_CONTEXT`] where links open this program.
pub const PRESS_CONNECT: &str = "Or press Connect on that page.";
/// The status of an app that is gone, with its setup still here.
pub(super) const APP_REMOVED: &str = "App removed, setup left behind";

/// Runs `archestra connect`.
pub fn connect(args: &ConnectArgs, host: &mut Host<'_>) -> Exit {
    let mut handed_over = false;
    let exit = match run(args, &[], host, &mut handed_over) {
        Ok(exit) => exit,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            stop.exit
        }
    };
    // A newer program that this run started ends the events itself.
    if !handed_over {
        host.progress.event(&Event::End { code: exit.code() });
    }
    exit
}

/// [`connect`] as a step of another run, which ends the events itself.
pub(super) fn connect_within(args: &ConnectArgs, host: &mut Host<'_>) -> Exit {
    connect_within_or_handed_over(args, &[], host).0
}

/// [`connect_within`], and whether a newer program took the run over: it
/// ran the whole command again and ended the events, so the caller is
/// done.
///
/// `parts_off`: parts that this run turns off for the named app, which is
/// connected: its fresh plan is fitted without them, and its receipt keeps
/// them off from then on. `archestra disconnect <app> --part` asks for it,
/// for an app whose other parts depend on the one that goes off.
pub(super) fn connect_within_or_handed_over(
    args: &ConnectArgs,
    parts_off: &[Part],
    host: &mut Host<'_>,
) -> (Exit, bool) {
    let mut handed_over = false;
    let exit = match run(args, parts_off, host, &mut handed_over) {
        Ok(exit) => exit,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            stop.exit
        }
    };
    (exit, handed_over)
}

fn run(
    args: &ConnectArgs,
    parts_off: &[Part],
    host: &mut Host<'_>,
    handed_over: &mut bool,
) -> Result<Exit, Stop> {
    if args.sign_in {
        return sign_in_only(args, host);
    }
    let (env, runner, system, progress) = (host.env, host.runner, host.system, host.progress);
    let engine = Engine {
        env,
        runner,
        progress: host.progress,
        options: crate::connect::Options {
            unattended: args.unattended || host.options.unattended,
            ..host.options.clone()
        },
    };
    let terminal: &mut dyn Terminal = &mut *host.terminal;
    let home = env.home().to_path_buf();

    let runtime = runtime()?;
    let remote = deployment(args, system, terminal, &home, &runtime)?;
    let deployment = host_of(remote.base_url());
    // A list changes nothing, on this computer and in Archestra.
    let mut links_open = false;
    if !args.list {
        links_open = register_links(system, &home);
        runtime.block_on(pending::send_all(&home));
        recover_interrupted(&engine, &runtime, terminal);
    }
    if !(args.list && args.json) {
        terminal.say(&format!(
            "Looking for apps on this computer that connect to {deployment}..."
        ));
    }
    let manifest = runtime.block_on(manifest::fetch(&remote)).map_err(failed)?;
    if let Some(needed) = manifest.needs_newer_program() {
        if args.list {
            return Err(failed(format!(
                "{deployment} needs archestra {needed} or newer; this is {PROGRAM_VERSION}. Run `archestra update`, then try again."
            )));
        }
        terminal.say(&format!(
            "{deployment} needs archestra {needed} or newer; this is {PROGRAM_VERSION}. Getting the newer program..."
        ));
        let updated = system.update_program(&remote, &manifest, &home, &engine.options.cancel);
        *handed_over = matches!(updated, Ok(Some(_)));
        return match updated {
            Ok(Some(0)) => Ok(Exit::Done),
            Ok(Some(2)) => Ok(Exit::Usage),
            Ok(Some(_)) => Ok(Exit::Failed),
            // The person cancelled while the newer program came: the run
            // changed no client.
            Ok(None) => {
                moving::say_cancelled(terminal);
                moving::say_undone(terminal, &moving::Undone::of_nothing());
                Ok(Exit::Failed)
            }
            Err(reason) => Err(failed(format!(
                "archestra could not update itself: {reason}. Download the program from the Connect page of {deployment}, then try again."
            ))),
        };
    }
    if args.login {
        if !manifest.cli_grant {
            return Err(failed(format!(
                "{deployment} cannot sign archestra in yet: it needs a newer Archestra. Run `archestra connect` to connect your apps."
            )));
        }
        if crate::grant::signed_in(&home, remote.base_url()).is_some() {
            match runtime.block_on(crate::grant::whoami(&home, &remote)) {
                Ok(who) => {
                    // A computer signed in before the bridge linked itself
                    // gets its local MCP servers now. Before the last line,
                    // which the tray icon shows.
                    if runs_installed_program(&home) {
                        link_bridge(&home, &remote, &runtime, system.bridge(), true, terminal);
                    }
                    terminal.say(&format!(
                        "archestra is signed in to {deployment} as {}. Run `archestra connect` to connect more apps.",
                        who.describe()
                    ));
                    return Ok(Exit::Done);
                }
                // It ended: this login signs in again.
                Err(crate::grant::GrantError::SignedOut(_)) => {}
                Err(error) => return Err(failed(format!("{error}. {NOTHING_CHANGED}"))),
            }
        }
    }
    // A deployment of a newer release line than this program's is not
    // switched to. Before the run of the page is taken, and before the
    // program installs itself: nothing changed yet.
    if !args.list {
        moving::admit(&home, &remote, Some(&manifest))?;
    }
    // The page waits a moment for the take before it offers the download:
    // it comes before the look at the apps.
    let (app, run) = match &args.run {
        Some(run) => match take_run(&remote, &runtime, run, args.app.as_deref())? {
            Taken::Yes(app) => (Some(app), Some(run.as_str())),
            Taken::No if args.app.is_some() => (args.app.clone(), None),
            Taken::No => {
                terminal.say(&run_not_taken(links_open, args));
                return Ok(Exit::Done);
            }
        },
        None => (args.app.clone(), None),
    };
    let shown = Shown::load(&home);
    let bridge = system.bridge();
    // A list asks each connected app whether it is signed in.
    let look = |ask: bool| {
        let context = context_of_run(&home, &remote, &manifest);
        scan(
            &manifest,
            &remote,
            &runtime,
            env,
            runner,
            &shown,
            context.as_ref(),
            ask,
        )
    };
    let mut rows = look(args.list);
    if args.list && manifest.setup_check {
        mark_ended(&mut rows, &home, &remote, &runtime);
    }

    if args.list {
        let connected = is_connected(&home, &remote, &manifest);
        if args.json {
            terminal.say(&list_json(&remote, connected, &rows));
        } else {
            say_statuses(terminal, &rows, true);
            terminal.say("");
            terminal.say(&if connected {
                format!("{deployment} is connected.")
            } else {
                format!("{deployment} is disconnected. A connect of an app connects it too.")
            });
        }
        return Ok(Exit::Done);
    }

    // One operation over several clients: when one of them fails, the run
    // takes back what it did. Any run takes it back when the person
    // cancels it.
    let whole = args.all || args.again || args.login;
    let ids: Vec<String> = match &app {
        Some(id) => vec![named(id, &manifest, &rows, &remote, env)?.app.id.clone()],
        None if args.login => match every_connectable(&rows, &deployment, env) {
            Ok(ids) => ids,
            // No app to connect: the computer still signs in. The MCP
            // bridge and the uploads need only the sign-in.
            Err(_) if manifest.cli_grant => {
                return sign_in_alone(
                    args,
                    &remote,
                    &manifest,
                    &runtime,
                    system,
                    progress,
                    terminal,
                    &home,
                    &host.options.cancel,
                );
            }
            Err(stop) => return Err(stop),
        },
        // Every app is connected already (a switch back to a deployment
        // whose apps the switch put back): the run ends well, and the MCP
        // bridge links itself as at the end of any connect, with no line:
        // the last paragraph (the notification of the tray icon) is said.
        None if args.all => match every_unconnected(&rows, &deployment, env, terminal) {
            Some(ids) => ids,
            None => {
                if runs_installed_program(&home) {
                    link_bridge(&home, &remote, &runtime, bridge, false, terminal);
                }
                return Ok(Exit::Done);
            }
        },
        None if args.again => match every_kept(&rows, &manifest, &deployment, terminal)? {
            Some(ids) => ids,
            None => {
                if runs_installed_program(&home) {
                    link_bridge(&home, &remote, &runtime, bridge, false, terminal);
                }
                return Ok(Exit::Done);
            }
        },
        None => match choose(&rows, args.yes, terminal)? {
            Some(chosen) => {
                let chosen: Vec<String> = chosen.iter().map(|row| row.app.id.clone()).collect();
                let ids = one_of_shared_settings(chosen.clone(), &rows, env);
                // Both of two clients that share their settings were
                // chosen: the run says which one it leaves, and how to
                // choose that one instead.
                for left in rows
                    .iter()
                    .filter(|row| chosen.contains(&row.app.id) && !ids.contains(&row.app.id))
                {
                    if let Some(other) = apps::shares_settings_with(&left.app.id, env) {
                        terminal.say(&format!(
                            "{} and {} use the same settings, so this run leaves {} out. Run `archestra connect {}` to set it up in place of {}.",
                            left.app.label, other.label, left.app.label, left.app.id, other.label
                        ));
                    }
                }
                if ids.is_empty() {
                    return Ok(Exit::Done);
                }
                ids
            }
            None => return Ok(Exit::Done),
        },
    };

    install_here(system, &home, terminal)?;
    let closed: Vec<&str> = rows
        .iter()
        .filter(|row| row.app.quits_app && ids.contains(&row.app.id))
        .map(|row| row.app.label.as_str())
        .collect();
    if !closed.is_empty() {
        terminal.say("");
        terminal.say(&format!(
            "The setup closes and reopens {}. Save your work there first.",
            names(&closed)
        ));
    }

    let reporter = Reporter {
        remote: &remote,
        runtime: &runtime,
        details: Cell::new(manifest.takes_result_details()),
    };
    // First, the deployment of the run is the connected one: the clients
    // of another deployment come off, and the ones that this deployment
    // remembers are connected again.
    let mut trail = Trail::start(&home);
    // A run that the person cancels stops before its next client, and
    // takes back what it did: a run for one client too, which then leaves
    // the client and the deployments as they were before it.
    let cancel = host.options.cancel.clone();
    let cancelled = || cancel.is_requested();
    let made = match moving::make_connected(
        &engine,
        bridge,
        &reporter,
        Some(&manifest),
        &mut trail,
        terminal,
    ) {
        Ok(made) => made,
        Err(_) if cancel.is_requested() => {
            return Ok(moving::end_cancelled(
                &engine, &runtime, bridge, trail, terminal,
            ));
        }
        Err(reason) => {
            let undone = moving::undo(&engine, &runtime, bridge, trail, terminal);
            terminal.say("");
            terminal.warn(&format!("{reason}."));
            for line in undone.lines() {
                terminal.say(&line);
            }
            return Ok(Exit::Failed);
        }
    };
    // The statuses are other ones now.
    let moved_any = !made.already;
    let rows = if moved_any { look(false) } else { rows };
    let context = context_of_run(&home, &remote, &manifest);
    // Signed in to the deployment: it builds the setup of each app that is
    // first time for this sign-in, with no approval.
    let signed_in = manifest.cli_grant
        && !args.login
        && crate::grant::signed_in(&home, remote.base_url()).is_some();
    let mut chosen: Vec<&Row<'_>> = ids
        .iter()
        .filter_map(|id| rows.iter().find(|row| row.app.id == *id))
        .collect();
    // The apps that are closed for their setup go last.
    chosen.sort_by_key(|row| row.app.quits_app);

    let mut ended: Vec<(&Row<'_>, Ended)> = Vec::new();
    // The clients that need the approval, each with the setup that the
    // deployment no longer gives.
    let mut first: Vec<(&Row<'_>, Option<String>)> = Vec::new();
    // The clients that turn on a part their setup does not have: what
    // their approval starts from.
    let mut wanted: Vec<(String, Wanted)> = Vec::new();
    let mut stopped = false;
    // A client that this run asked for by name fails when the deployment
    // refuses it. One of a run over several stays as it was, and the others
    // go on.
    let refusal = |id: &str, reason: String| {
        if whole || !ids.iter().any(|asked| asked == id) {
            (AppState::Unchanged, Ended::Refused(reason))
        } else {
            (AppState::Failed, Ended::Failed(reason))
        }
    };
    // What the deployment connected again on its way in.
    for moved in made.on {
        let Some(row) = rows.iter().find(|row| row.app.id == moved.app.id) else {
            continue;
        };
        match moved.end {
            Reconnected::Connected(connected) => ended.push((row, Ended::Connected(connected))),
            Reconnected::FirstTime(stale)
                if (!args.again || signed_in) && ids.contains(&row.app.id) =>
            {
                first.push((row, stale));
            }
            Reconnected::NeedsParts(parts) if ids.contains(&row.app.id) => {
                wanted.push((row.app.id.clone(), parts));
                first.push((row, None));
            }
            Reconnected::FirstTime(_) | Reconnected::NeedsParts(_) => {
                moving::say_needs_approval(&engine, &row.app.id, &row.app.label);
                ended.push((row, Ended::NeedsApproval));
            }
            Reconnected::Refused(reason) => {
                ended.push((row, refusal(&row.app.id, reason).1));
            }
            Reconnected::Failed(reason) => ended.push((row, Ended::Failed(reason))),
        }
    }
    // The clients with a kept setup: no approval.
    for row in &chosen {
        if cancelled() {
            stopped = true;
            break;
        }
        let id = row.app.id.as_str();
        if ended.iter().any(|(done, _)| done.app.id == id)
            || first.iter().any(|(waiting, _)| waiting.app.id == id)
        {
            continue;
        }
        if !row.status.can_connect() {
            continue;
        }
        // A login signs in with the approval: no app connects with a setup
        // token of its own.
        if args.login {
            first.push((*row, None));
            continue;
        }
        // A run of the Connect page brings the page's choices: signed in,
        // the deployment builds a new setup from them, and the kept one is
        // revoked once the new one is on.
        if signed_in && run.is_some() {
            first.push((*row, None));
            continue;
        }
        let Some(spec) = row.spec.clone().filter(|_| row.keeps_a_setup(&manifest)) else {
            first.push((*row, None));
            continue;
        };
        terminal.say("");
        terminal.say(&row.app.label);
        let client = Client {
            id,
            label: &row.app.label,
            spec,
            turn_on: args.parts.clone(),
            turn_off: parts_off.to_vec(),
            as_it_was: false,
        };
        // The page follows a run that names one client.
        let page_run = run.filter(|_| ids.len() == 1);
        match moving::reconnect(&engine, &reporter, &client, context.as_ref(), page_run) {
            Reconnected::Connected(connected) => {
                progress.event(&Event::ended(id, AppState::Connected, None));
                if let (Status::Remembered, Some(app)) = (&row.status, apps::find(id)) {
                    trail.done.push(Done::On {
                        app,
                        first: false,
                        earlier: false,
                    });
                }
                ended.push((*row, Ended::Connected(connected)));
            }
            Reconnected::FirstTime(_) if args.again && !signed_in => {
                moving::say_needs_approval(&engine, id, &row.app.label);
                ended.push((*row, Ended::NeedsApproval));
            }
            Reconnected::FirstTime(stale) => first.push((*row, stale)),
            // The approval adds the parts the setup does not have.
            Reconnected::NeedsParts(parts) => {
                wanted.push((row.app.id.clone(), parts));
                first.push((*row, None));
            }
            Reconnected::Refused(reason) => {
                let (state, end) = refusal(id, reason.clone());
                progress.event(&Event::ended(id, state, Some(reason)));
                ended.push((*row, end));
            }
            Reconnected::Failed(reason) => {
                progress.event(&Event::ended(id, AppState::Failed, Some(reason.clone())));
                ended.push((*row, Ended::Failed(reason)));
                if whole {
                    stopped = true;
                    break;
                }
            }
        }
    }

    // The clients that are first time: one approval for all of them.
    if !first.is_empty() && !stopped {
        let changed = moved_any
            || ended
                .iter()
                .any(|(_, ended)| matches!(ended, Ended::Connected(_)));
        let nothing_else = if changed {
            "The clients that need the approval were not connected."
        } else {
            NOTHING_CHANGED
        };
        // A deployment of before starts the approval from the earlier setup:
        // the person ticks the part there.
        if !manifest.takes_start_exclude() && !args.parts.is_empty() {
            for (id, _) in &wanted {
                if let Some((row, _)) = first.iter().find(|(row, _)| row.app.id == *id) {
                    // The launch check comes with the others: none to tick.
                    let names: Vec<&str> = args
                        .parts
                        .iter()
                        .filter(|part| part.is_resource())
                        .map(|part| part.label())
                        .collect();
                    if names.is_empty() {
                        continue;
                    }
                    terminal.say(&format!(
                        "{}: the approval starts from the earlier setup. Turn on {} there.",
                        row.app.label,
                        names.join(", ")
                    ));
                }
            }
        }
        // A run of the page names one client: it is named where the run
        // asks for one client only.
        let page_run = run.filter(|_| ids.len() == 1);
        // The parts each client keeps off on this computer, but the ones this
        // run turns on. A fresh approval keeps them off, unless it starts
        // from the Connect page's choices. Read now, while the old receipt
        // is still here. The parts that this run turns off are off in a
        // setup that it makes anew too (the kept one is gone in Archestra):
        // it does not set up what the person asked to take out.
        let offs: Vec<(String, Vec<Part>)> = first
            .iter()
            .map(|(row, _)| {
                let id = &row.app.id;
                let mut off: Vec<Part> = match wanted.iter().find(|(wanted, _)| wanted == id) {
                    Some((_, parts)) => parts.off.clone(),
                    None => moving::kept_off(&home, &remote, context.as_ref(), id)
                        .into_iter()
                        .filter(|part| !args.parts.contains(part))
                        .collect(),
                };
                for part in parts_off {
                    if !off.contains(part) {
                        off.push(*part);
                    }
                }
                (id.clone(), off)
            })
            .collect();
        let requested: Vec<RequestedApp> = first
            .iter()
            .zip(&offs)
            .map(|((row, stale), (_, off))| {
                let new = stale.is_none() && !row.status.is_own() && page_run.is_none();
                RequestedApp {
                    exclude: wanted
                        .iter()
                        .find(|(id, _)| *id == row.app.id)
                        .map(|(_, parts)| parts.exclude.clone())
                        .or_else(|| {
                            if stale.is_some() {
                                let id = &row.app.id;
                                let had = match &row.receipt {
                                    Some(receipt) => Some(apps::parts_of(receipt)),
                                    None => context
                                        .as_ref()
                                        .and_then(|context| remembered::load(&home, context, id))
                                        .and_then(|kept| kept.parts),
                                };
                                return starts_again_without(id, had.as_deref(), off, &args.parts);
                            }
                            new.then(|| starts_without(&row.app.id, off, args.unattended, env))?
                        })
                        .filter(|_| manifest.takes_start_exclude()),
                    ..row.requested(stale.as_deref())
                }
            })
            .collect();
        // Signed in: no approval. A deployment that no longer has the sign-in
        // (or that is older than the route) asks for the approval.
        let prepared = if signed_in {
            match runtime.block_on(approval::prepare(
                &remote,
                &requested,
                &system.device_name(),
                page_run,
            )) {
                Ok(prepared) => Some(prepared),
                Err(RemoteError::SignedOut { .. }) => None,
                Err(error) if error.status() == Some(404) => None,
                Err(error) => return Err(failed(format!("{error}. {nothing_else}"))),
            }
        } else {
            None
        };
        let (given, approved) = match &prepared {
            Some(prepared) => {
                for (row, _) in &first {
                    let id = &row.app.id;
                    if prepared.setups.iter().any(|setup| setup.client_id == *id) {
                        continue;
                    }
                    let reason = prepared
                        .refused
                        .iter()
                        .find(|refused| refused.client_id == *id)
                        .map_or_else(|| made_no_setup(id), |refused| refused.reason.clone());
                    let (state, end) = refusal(id, reason.clone());
                    progress.event(&Event::ended(id, state, Some(reason)));
                    ended.push((*row, end));
                }
                let approved: Vec<String> = prepared
                    .setups
                    .iter()
                    .map(|setup| setup.client_id.clone())
                    .collect();
                (
                    Given::Prepared {
                        setups: &prepared.setups,
                        run: page_run,
                    },
                    approved,
                )
            }
            None if args.grant_only => {
                return Err(failed(format!(
                    "archestra is not signed in to {}, so it connects no app with no approval. Run `archestra login`. {nothing_else}",
                    crate::contexts::host_of(remote.base_url())
                )));
            }
            None => {
                // With no sign-in yet, the approval is this program's
                // sign-in: the browser approves it alone, and the deployment
                // builds each app's setup. A run of the Connect page keeps
                // the page's own choices.
                let signs_in = manifest.cli_grant
                    && run.is_none()
                    && crate::grant::signed_in(&home, remote.base_url()).is_none();
                let loopback = runtime
                    .block_on(crate::loopback::Loopback::bind())
                    .map(|loopback| {
                        loopback.landing(crate::loopback::Landing::connect(remote.base_url()))
                    })
                    .map_err(|error| {
                        failed(format!(
                            "archestra could not listen for the browser on this computer: {error}. {nothing_else}"
                        ))
                    })?;
                let setup_code = args.setup_code.as_deref().filter(|_| signs_in);
                let begun = runtime
                    .block_on(approval::start(
                        &remote,
                        &requested,
                        &system.device_name(),
                        page_run,
                        signs_in,
                        &loopback,
                        setup_code,
                    ))
                    .map_err(|error| failed(format!("{error}. {nothing_else}")))?;
                let approved = match begun {
                    Begun::Approved(approved) => Some(approved),
                    Begun::Waiting(started) => {
                        let approval_url =
                            format!("{}{}", remote.base_url(), started.verification_path);
                        terminal.say("");
                        terminal.say(&approval_text(&approval_url, signs_in));
                        progress.event(&Event::Approval {
                            state: ApprovalState::Waiting,
                            url: Some(approval_url.clone()),
                        });
                        if args.no_open || !system.open_url(&approval_url) {
                            if !args.no_open {
                                terminal.say("archestra could not open the browser.");
                            }
                            terminal.say(BY_HAND);
                        }
                        // An approval that is not given is the person's
                        // answer: what the run connected again stays. A
                        // cancel takes that back too.
                        wait_for_approval(
                            &remote,
                            &runtime,
                            &started,
                            &loopback,
                            progress,
                            nothing_else,
                            &cancel,
                        )?
                    }
                };
                stopped = approved.is_none();
                let approved = approved.unwrap_or_default();
                if !stopped {
                    progress.event(&Event::Approval {
                        state: ApprovalState::Approved,
                        url: None,
                    });
                    terminal.say("Approved.");
                }
                let approved_ids: Vec<String> = approved
                    .clients
                    .iter()
                    .map(|client| client.client_id.clone())
                    .collect();
                // The approval signs this computer in to the deployment (the
                // CLI grant), or adds its setups to the sign-in it has: every
                // plan of the run is for the grant.
                // A sign-in is a grant also when no setup came of it (the
                // apps had nothing to set up): the device needs only it.
                let grant =
                    !stopped && manifest.cli_grant && (signs_in || !approved_ids.is_empty());
                if grant {
                    match runtime.block_on(crate::grant::redeem(
                        &home,
                        &remote,
                        &approved.device_code,
                        manifest.takes_grant_lifetime(),
                    )) {
                        Ok(who) => terminal.say(&format!("Signed in as {}.", who.describe())),
                        Err(error) => return Err(failed(format!("{error}. {nothing_else}"))),
                    }
                }
                (Given::Approval { approved, grant }, approved_ids)
            }
        };

        let seams = Seams {
            env,
            runner,
            progress,
            system,
            limit: host.options.timings.sign_in_limit,
            cancel: &host.options.cancel,
        };
        // Several first connects at once would open a sign-in page each:
        // none of them signs in, and the person signs in from the app.
        let one_sign_in = first
            .iter()
            .filter(|(row, _)| approved.contains(&row.app.id))
            .count()
            == 1;
        for (row, _) in &first {
            if stopped || cancelled() {
                break;
            }
            let id = row.app.id.as_str();
            if ended.iter().any(|(done, _)| done.app.id == row.app.id) {
                continue;
            }
            if !approved.contains(&row.app.id) {
                progress.event(&Event::ended(
                    id,
                    AppState::Unchanged,
                    Some("Not approved in Archestra.".to_owned()),
                ));
                ended.push((*row, Ended::NotApproved));
                continue;
            }
            terminal.say("");
            terminal.say(&row.app.label);
            // A run that starts from the Connect page's choices applies its
            // plan whole.
            let from_page = match &given {
                Given::Approval { approved, .. } => approved.from_page,
                Given::Prepared { run, .. } => run.is_some(),
            };
            let off = offs
                .iter()
                .find(|(id, _)| *id == row.app.id)
                .map(|(_, off)| off.clone())
                .filter(|_| !from_page)
                .unwrap_or_default();
            let mut one = apply(row, &given, &reporter, &engine, context.as_ref(), off);
            match &mut one {
                Ended::Connected(connected) => {
                    // The person asked for the part, and the approved
                    // setup has none: it was left out there, or the
                    // deployment does not give it.
                    let given = connected.plan.shown_parts();
                    for part in args.parts.iter().filter(|part| !given.contains(part)) {
                        terminal.say(&format!(
                            "{}: the approved setup has no {}, so it stays off.",
                            row.app.label,
                            part.label()
                        ));
                    }
                    // A cancel during the setup takes the setup back: a
                    // sign-in would open its page for nothing.
                    if one_sign_in && !cancelled() {
                        finish_sign_in(row, connected, args, &seams, terminal, &engine, &reporter);
                    } else {
                        leave_sign_in(row, connected, progress);
                    }
                    progress.event(&Event::ended(id, AppState::Connected, None));
                    if let Some(app) = apps::find(id).filter(|_| !row.status.is_own()) {
                        trail.done.push(Done::On {
                            app,
                            first: true,
                            earlier: row.legacy.is_some(),
                        });
                    }
                }
                Ended::Failed(text) => {
                    progress.event(&Event::ended(id, AppState::Failed, Some(text.clone())));
                    stopped = whole;
                }
                Ended::NotApproved | Ended::NeedsApproval | Ended::Refused(_) => {}
            }
            ended.push((*row, one));
            if stopped {
                break;
            }
        }
    }

    let any_failed = ended
        .iter()
        .any(|(_, ended)| matches!(ended, Ended::Failed(_)));
    // One operation: a client that failed takes the others back. The
    // person's cancel takes back any run, also one for some clients. A run
    // for some clients that fails keeps what it did to the deployments.
    let cancelled = cancelled();
    if cancelled {
        moving::say_cancelled(terminal);
    }
    let undone = ((whole && any_failed) || cancelled)
        .then(|| moving::undo(&engine, &runtime, bridge, trail, terminal));
    let connected = undone.is_none()
        && ended
            .iter()
            .any(|(_, ended)| matches!(ended, Ended::Connected(_)));
    // The context first: with no file yet, it starts from the connect
    // before this one.
    let noted = if connected {
        note(&home, remote.base_url(), &manifest)
    } else {
        None
    };
    if connected && let Err(error) = config::save(&home, remote.base_url()) {
        tracing::warn!(%error, "the address of the deployment could not be saved");
    }
    // Only a run that ended well: after a failure, the tray icon links the
    // bridge at its next check. Before the summary, so that the last
    // paragraph (the notification of the tray icon) stays the run's.
    if !cancelled && !any_failed {
        link_bridge(&home, &remote, &runtime, bridge, true, terminal);
    }
    terminal.say("");
    let mut summary: Vec<(String, String)> = made
        .off
        .iter()
        .filter(|(label, _)| !ended.iter().any(|(row, _)| row.app.label == *label))
        .map(|(label, from)| (label.clone(), format!("disconnected from `{from}`")))
        .collect();
    summary.extend(ended.iter().map(|(row, ended)| {
        let from = made
            .off
            .iter()
            .find(|(label, _)| *label == row.app.label)
            .map(|(_, from)| from.as_str());
        (row.app.label.clone(), ended.summary(row, from))
    }));
    summary.extend(
        made.left
            .iter()
            .map(|(label, why)| (label.clone(), format!("stays disconnected: {why}"))),
    );
    // A run that was cancelled connected nothing: its last lines say what
    // it put back.
    if !cancelled {
        for line in columns(&summary) {
            terminal.say(&line);
        }
    }
    if let Some(undone) = undone {
        moving::say_undone(terminal, &undone);
        return Ok(Exit::Failed);
    }
    let left_out = if args.all {
        left_out_lines(&rows)
    } else {
        Vec::new()
    };
    if !left_out.is_empty() {
        terminal.say("");
        for line in &left_out {
            terminal.say(line);
        }
    }
    for (row, ended) in &ended {
        if let Ended::Connected(connected) = ended {
            say_ending(row, connected, terminal);
        }
    }
    if let Some(noted) = noted.filter(|noted| !noted.current) {
        let name = &noted.name;
        terminal.say("");
        terminal.say(&format!(
            "`{name}` is saved as a context. `archestra context use {name}` makes it the one that commands use."
        ));
    }
    Ok(if any_failed { Exit::Failed } else { Exit::Done })
}

/// This run is the program in `~/.archestra/bin`. A link that starts the
/// bridge before the run installs the program would have the OS run this
/// copy (a download, which may go): before the install, only the installed
/// program links, and else the end of a run or the tray icon does.
fn runs_installed_program(home: &Path) -> bool {
    let this = std::env::current_exe().and_then(|program| program.canonicalize());
    let installed = crate::layout::program_path(home).canonicalize();
    matches!((this, installed), (Ok(this), Ok(installed)) if this == installed)
}

/// The MCP bridge of the deployment of a run that ended well links itself
/// with the sign-in of this computer, and starts ([`crate::bridge::link`]):
/// the local MCP servers run with no second approval. `say`: a line says
/// that they run; a bridge that did not start is said in any case.
fn link_bridge(
    home: &Path,
    remote: &Remote,
    runtime: &tokio::runtime::Runtime,
    bridge: &dyn crate::contexts::BridgeControl,
    say: bool,
    terminal: &mut dyn Terminal,
) {
    use crate::bridge::link::{Linked, with_login};
    match runtime.block_on(with_login(home, remote.base_url(), bridge)) {
        Linked::Nothing => {}
        Linked::Started if !say => {}
        Linked::Started => {
            terminal.say("");
            terminal.say(&format!(
                "The local MCP servers of {} run on this computer.",
                host_of(remote.base_url())
            ));
        }
        Linked::NotStarted(reason) => terminal.warn(&format!(
            "The local MCP servers did not start: {reason}. Run `archestra bridge start` to start them."
        )),
    }
}

/// The context of the deployment of a run, when it has one: by its
/// address, else by its deployment.
fn context_of_run(home: &Path, remote: &Remote, manifest: &Manifest) -> Option<Context> {
    let contexts = contexts::load(home).ready().ok()?;
    contexts
        .by_address(remote.base_url())
        .or_else(|| {
            manifest
                .deployment_id
                .as_deref()
                .and_then(|id| contexts.by_deployment(id))
        })
        .cloned()
}

/// Is the deployment of the run the connected one of this computer?
fn is_connected(home: &Path, remote: &Remote, manifest: &Manifest) -> bool {
    let Some(context) = context_of_run(home, remote, manifest) else {
        return false;
    };
    contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.connected().map(|connected| connected.id.clone()))
        .is_some_and(|id| id == context.id)
}

/// The clients of `archestra connect --all`: every installed client that
/// the deployment offers and that is not connected to it. `None`: there is
/// nothing to do, and the person knows why.
fn every_unconnected(
    rows: &[Row<'_>],
    deployment: &str,
    env: &Environment,
    terminal: &mut dyn Terminal,
) -> Option<Vec<String>> {
    let ids: Vec<String> = rows
        .iter()
        .filter(|row| {
            // A setup of an earlier revision gets today's.
            matches!(
                row.status,
                Status::NotConnected
                    | Status::Remembered
                    | Status::UpdateAvailable
                    | Status::Elsewhere { .. }
                    | Status::ElsewhereUnknown
            )
        })
        .map(|row| row.app.id.clone())
        .collect();
    let ids = one_of_shared_settings(ids, rows, env);
    if ids.is_empty() {
        // A paragraph of its own: the tray icon shows the last one, and the
        // line of the search before it is no part of it.
        terminal.say("");
        let connected: Vec<&str> = rows
            .iter()
            .filter(|row| row.status.is_own())
            .map(|row| row.app.label.as_str())
            .collect();
        let left_out = left_out_lines(rows);
        // The sentences of the clients left out say what there is to do;
        // with none of them, the run says that there is nothing.
        match connected.as_slice() {
            [] if !left_out.is_empty() => {}
            [] => terminal.say(&format!(
                "No client on this computer can connect to {deployment}."
            )),
            [one] => terminal.say(&format!("{one} is already connected to {deployment}.")),
            many => terminal.say(&format!(
                "{} are already connected to {deployment}.",
                names(many)
            )),
        }
        for line in &left_out {
            terminal.say(line);
        }
        return None;
    }
    Some(ids)
}

/// Of two clients whose setups change the same settings
/// ([`apps::shares_settings_with`]: Codex and ChatGPT), a run for several
/// clients connects one: the one that is set up on this computer, else the
/// one that the deployment keeps for a client the person turned off, else
/// the first of the list. Only a connect of a client by its name replaces
/// the setup of the other.
fn one_of_shared_settings(ids: Vec<String>, rows: &[Row<'_>], env: &Environment) -> Vec<String> {
    let kept = |id: &str| {
        rows.iter()
            .any(|row| row.app.id == id && row.status == Status::Remembered)
    };
    let place = |id: &str| ids.iter().position(|listed| listed == id);
    ids.iter()
        .filter(|id| {
            let Some(other) = apps::shares_settings_with(id, env) else {
                return true;
            };
            // The setups on the computer, also of a client that the
            // deployment no longer shows.
            if apps::shared_settings_in_use(other.id, env).is_some() {
                return true;
            }
            if apps::shared_settings_in_use(id, env).is_some() {
                return false;
            }
            // Of the two in this run: the one that the deployment keeps,
            // else the first.
            let Some(first) = place(other.id) else {
                return true;
            };
            if kept(id) != kept(other.id) {
                return kept(id);
            }
            Some(first) > place(id)
        })
        .cloned()
        .collect()
}

/// The clients of `archestra login`: every client on this computer that the
/// deployment can set up, connected or not.
fn every_connectable(
    rows: &[Row<'_>],
    deployment: &str,
    env: &Environment,
) -> Result<Vec<String>, Stop> {
    let ids: Vec<String> = rows
        .iter()
        .filter(|row| row.status.can_connect())
        .map(|row| row.app.id.clone())
        .collect();
    let ids = one_of_shared_settings(ids, rows, env);
    if ids.is_empty() {
        let mut text = format!(
            "archestra found no app on this computer that it can connect to {deployment}. Install Claude Code, then run `archestra login` again."
        );
        for line in left_out_lines(rows) {
            text = format!("{text} {line}");
        }
        return Err(failed(format!("{text} {NOTHING_CHANGED}")));
    }
    Ok(ids)
}

/// `archestra login` on a computer with no app to connect: the computer
/// signs in alone, with the same one approval (or setup code). The MCP
/// bridge and the uploads need only the sign-in. It ends as any login that
/// went well: the program is installed, the deployment is kept as a
/// context (the others stay), and the MCP bridge links with the sign-in.
#[allow(clippy::too_many_arguments)]
fn sign_in_alone(
    args: &ConnectArgs,
    remote: &Remote,
    manifest: &Manifest,
    runtime: &Runtime,
    system: &dyn System,
    progress: &dyn Progress,
    terminal: &mut dyn Terminal,
    home: &Path,
    cancel: &CancelRequest,
) -> Result<Exit, Stop> {
    let deployment = host_of(remote.base_url());
    let no_app = "archestra found no app on this computer to connect. Install Claude Code or Codex, then run `archestra connect`.";
    if crate::grant::signed_in(home, remote.base_url()).is_some() {
        terminal.say(&format!("archestra is signed in to {deployment}. {no_app}"));
        return Ok(Exit::Done);
    }
    install_here(system, home, terminal)?;
    let loopback = runtime
        .block_on(crate::loopback::Loopback::bind())
        .map(|loopback| loopback.landing(crate::loopback::Landing::connect(remote.base_url())))
        .map_err(|error| {
            failed(format!(
                "archestra could not listen for the browser on this computer: {error}. {NOTHING_CHANGED}"
            ))
        })?;
    let begun = runtime
        .block_on(approval::start(
            remote,
            &[],
            &system.device_name(),
            None,
            true,
            &loopback,
            args.setup_code.as_deref(),
        ))
        .map_err(|error| failed(format!("{error}. {NOTHING_CHANGED}")))?;
    let approved = match begun {
        Begun::Approved(approved) => Some(approved),
        Begun::Waiting(started) => {
            let approval_url = format!("{}{}", remote.base_url(), started.verification_path);
            terminal.say("");
            terminal.say(&approval_text(&approval_url, true));
            progress.event(&Event::Approval {
                state: ApprovalState::Waiting,
                url: Some(approval_url.clone()),
            });
            if args.no_open || !system.open_url(&approval_url) {
                if !args.no_open {
                    terminal.say("archestra could not open the browser.");
                }
                terminal.say(BY_HAND);
            }
            wait_for_approval(
                remote,
                runtime,
                &started,
                &loopback,
                progress,
                NOTHING_CHANGED,
                cancel,
            )?
        }
    };
    let Some(approved) = approved else {
        return Ok(Exit::Done);
    };
    progress.event(&Event::Approval {
        state: ApprovalState::Approved,
        url: None,
    });
    terminal.say("Approved.");
    let who = runtime
        .block_on(crate::grant::redeem(
            home,
            remote,
            &approved.device_code,
            manifest.takes_grant_lifetime(),
        ))
        .map_err(|error| failed(format!("{error}. {NOTHING_CHANGED}")))?;
    terminal.say(&format!("Signed in as {}.", who.describe()));
    // As at the end of a login that connected apps: this deployment is the
    // connected one, also on a computer whose current context is another,
    // and its MCP bridge links with the sign-in.
    make_connected_alone(home, remote, manifest, system.bridge(), terminal);
    note(home, remote.base_url(), manifest);
    if let Err(error) = config::save(home, remote.base_url()) {
        tracing::warn!(%error, "the address of the deployment could not be saved");
    }
    link_bridge(home, remote, runtime, system.bridge(), true, terminal);
    terminal.say("");
    terminal.say(no_app);
    Ok(Exit::Done)
}

/// Makes the deployment of a sign-in with no app the connected context, as
/// a login that connects apps does before it links the MCP bridge: the
/// context is added when this computer has none for it, and the switch
/// moves the MCP bridge. Apps connected to another deployment stay as they
/// are, and the run says so. A step that fails is logged: the sign-in
/// stands.
fn make_connected_alone(
    home: &Path,
    remote: &Remote,
    manifest: &Manifest,
    bridge: &dyn contexts::BridgeControl,
    terminal: &mut dyn Terminal,
) {
    let contexts::Loaded::Ready(mut contexts) = contexts::load(home) else {
        return;
    };
    let known = contexts
        .by_address(remote.base_url())
        .or_else(|| {
            manifest
                .deployment_id
                .as_deref()
                .and_then(|id| contexts.by_deployment(id))
        })
        .map(|context| context.id.clone());
    let id = match known {
        Some(id) => id,
        None => contexts.add(remote.base_url(), None),
    };
    if contexts
        .by_id(&id)
        .is_some_and(|context| contexts::same_address(&context.base_url, remote.base_url()))
    {
        contexts::fill_from(&mut contexts, &id, manifest);
    }
    match contexts::switch(
        home,
        &mut contexts,
        &id,
        bridge,
        contexts::BridgeStart::Connect,
    ) {
        Ok(switched) => {
            for warning in &switched.warnings {
                terminal.warn(warning);
            }
            for (label, other) in &switched.elsewhere {
                terminal.say(&format!("{label} stays connected to `{other}`."));
            }
        }
        Err(error) => {
            tracing::warn!(%error, "the deployment did not become the connected one");
        }
    }
}

/// Installs this program in `~/.archestra/bin`, as a connect or a login does
/// before it changes anything: the links open the installed program from
/// then on.
fn install_here(system: &dyn System, home: &Path, terminal: &mut dyn Terminal) -> Result<(), Stop> {
    match system.install_program(home, false) {
        Ok(installed) => {
            if matches!(installed, Installed::Copied { .. }) {
                register_links(system, home);
            }
            if let Some(line) = installed.line(terminal.is_interactive()) {
                terminal.say("");
                terminal.say(&line);
            }
            Ok(())
        }
        Err(error) => Err(failed(format!(
            "archestra could not install itself in {}: {error}. {NOTHING_CHANGED}",
            crate::layout::bin_dir(home).display()
        ))),
    }
}

/// The clients of `archestra connect --again`: every client that is
/// connected to the deployment, and every one that it remembers. `None`:
/// there is nothing to do, and the person knows why.
fn every_kept(
    rows: &[Row<'_>],
    manifest: &Manifest,
    deployment: &str,
    terminal: &mut dyn Terminal,
) -> Result<Option<Vec<String>>, Stop> {
    if !manifest.setup_refresh {
        return Err(failed(format!(
            "{deployment} cannot connect a client again without an approval. Run `archestra connect` to connect with an approval. {NOTHING_CHANGED}"
        )));
    }
    let ids: Vec<String> = rows
        .iter()
        .filter(|row| row.keeps_a_setup(manifest))
        .map(|row| row.app.id.clone())
        .collect();
    if ids.is_empty() {
        // A paragraph of its own, as in `every_unconnected`.
        terminal.say("");
        terminal.say(&format!("There is no client to reconnect to {deployment}."));
        return Ok(None);
    }
    Ok(Some(ids))
}

/// Why `archestra connect --all` leaves an installed client out, as the
/// start and the end of a sentence with the clients between them. One
/// sentence for each reason, so a long list names its reason once.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LeftOut {
    /// The deployment sets the client up on its Connect page only.
    ConnectPage,
    /// This program is too old for the client's setup.
    Update,
    /// The setup on this computer cannot be read.
    Unreadable,
}

impl LeftOut {
    const ALL: [Self; 3] = [Self::ConnectPage, Self::Update, Self::Unreadable];

    fn words(self) -> (&'static str, &'static str) {
        match self {
            Self::ConnectPage => ("Connect ", " on the Connect page."),
            Self::Update => ("Update archestra to connect ", "."),
            Self::Unreadable => ("Can't read the setup of ", "."),
        }
    }

    fn of(status: &Status) -> Option<Self> {
        match status {
            Status::ConnectPageOnly => Some(Self::ConnectPage),
            Status::NeedsNewerProgram => Some(Self::Update),
            Status::Unreadable { .. } => Some(Self::Unreadable),
            _ => None,
        }
    }

    /// The reason of a sentence of [`left_out_lines`], as the tray icon
    /// reads it in the lines of a run. `None`: another sentence.
    pub fn said_in(line: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|reason| {
            let (start, end) = reason.words();
            line.len() > start.len() + end.len() && line.starts_with(start) && line.ends_with(end)
        })
    }
}

/// The sentences of `archestra connect --all` for the installed clients
/// that it left out: one for each reason, in the order of [`LeftOut`].
fn left_out_lines(rows: &[Row<'_>]) -> Vec<String> {
    LeftOut::ALL
        .into_iter()
        .filter_map(|reason| {
            let labels: Vec<&str> = rows
                .iter()
                .filter(|row| LeftOut::of(&row.status) == Some(reason))
                .map(|row| row.app.label.as_str())
                .collect();
            let (start, end) = reason.words();
            (!labels.is_empty()).then(|| format!("{start}{}{end}", names(&labels)))
        })
        .collect()
}

/// Connects one app for the context `name`, and asks nothing: what the
/// tray icon and the links of Archestra run. The person approves in the
/// browser tab that it opens; what it says goes to `host.terminal`.
pub fn connect_app(name: &str, app: &str, host: &mut Host<'_>) -> Exit {
    let args = ConnectArgs {
        app: Some(app.to_owned()),
        context: Some(name.to_owned()),
        yes: true,
        ..ConnectArgs::default()
    };
    connect(&args, host)
}

/// The deployment of the run: `--url`, else `--context`, else a context
/// file beside the program, else the current context. The person is never
/// asked for an address.
fn deployment(
    args: &ConnectArgs,
    system: &dyn System,
    terminal: &mut dyn Terminal,
    home: &Path,
    runtime: &Runtime,
) -> Result<Remote, Stop> {
    if args.url.is_none() && args.context.is_none() && args.host.is_none() && !args.list {
        contexts::commands::take_download(
            home,
            system.program_folder().as_deref(),
            runtime,
            terminal,
            system.bridge(),
        );
    }
    let named = contexts::Named::new(args.context.as_deref(), args.host.as_deref());
    let base_url = match contexts::base_url_of_run(home, args.url.as_deref(), named) {
        Ok(base_url) => base_url,
        // The Connect button of the page then works at once: its link
        // starts this program.
        Err(ContextError::NoContext) if register_links(system, home) => {
            return Err(usage(format!("{}\n{PRESS_CONNECT}", contexts::NO_CONTEXT)));
        }
        Err(error) => return Err(stop_of(error)),
    };
    Remote::new(&base_url)
        .map(|remote| remote.with_home(home))
        .map_err(|error| usage(error.to_string()))
}

/// Makes the OS open `archestra://` links with this program. `true`: they
/// do. A failure is only a debug line: links are a convenience.
pub(super) fn register_links(system: &dyn System, home: &Path) -> bool {
    match system.register_links(home) {
        Ok(Registered::Written | Registered::Unchanged) => true,
        Ok(Registered::NotOnThisSystem) => false,
        Err(error) => {
            tracing::debug!(%error, "archestra:// links do not open this program");
            false
        }
    }
}

pub(super) fn stop_of(error: ContextError) -> Stop {
    Stop {
        exit: error.exit(),
        text: error.to_string(),
    }
}

/// The last line of a run that names no app when its connect run was not
/// taken: the page's button makes a new one.
pub const RUN_NOT_TAKEN: &str = "Go back to the Connect page in your browser and press Connect.";

/// [`RUN_NOT_TAKEN`], or where links do not open this program (a system
/// with no desktop) the command to run, with the context of the run.
fn run_not_taken(links_open: bool, args: &ConnectArgs) -> String {
    let named = match (&args.context, &args.host) {
        (Some(context), _) => format!(" --context {}", shell_word(context)),
        (None, Some(host)) => format!(" --host {}", shell_word(host)),
        (None, None) => String::new(),
    };
    if links_open {
        RUN_NOT_TAKEN.to_owned()
    } else {
        format!("Run `archestra connect{named}` in a terminal.")
    }
}

/// What came of the take of a connect run.
enum Taken {
    /// The run is this program's: the app it is for.
    Yes(String),
    /// Archestra did not give it: taken already, expired, unknown, or a
    /// deployment of before that has no runs.
    No,
}

/// Takes the connect run of a link or a download, so that the page can
/// follow the connect. A run that Archestra does not give never stops the
/// connect: it goes on without it, and only the log says why. `app`: the
/// app of the link; a run for another app stops the run.
fn take_run(
    remote: &Remote,
    runtime: &Runtime,
    run: &str,
    app: Option<&str>,
) -> Result<Taken, Stop> {
    let client_id = match runtime.block_on(approval::take_run(remote, run)) {
        Ok(client_id) => client_id,
        Err(error) => {
            tracing::info!(%error, "the connect run was not taken: the connect goes on without it");
            return Ok(Taken::No);
        }
    };
    let label = |id: &str| apps::find(id).map_or_else(|| id.to_owned(), |app| app.label.to_owned());
    match app {
        Some(named) if named != client_id => Err(usage(format!(
            "The Connect page asked to connect {}, and the link names {}. {NOTHING_CHANGED} Press Connect on the Connect page again.",
            label(&client_id),
            label(named)
        ))),
        _ => Ok(Taken::Yes(client_id)),
    }
}

/// Keeps the deployment of a connect that succeeded as a context. A
/// failure leaves the apps connected: it is only a warning.
fn note(home: &Path, base_url: &str, manifest: &Manifest) -> Option<contexts::Noted> {
    match contexts::note_connect(home, base_url, manifest) {
        Ok(noted) => noted,
        Err(error) => {
            tracing::warn!(%error, "the context of the deployment could not be saved");
            None
        }
    }
}

/// How an app of the deployment is on this computer.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Status {
    NotConnected,
    /// Not connected, and the context of this deployment remembers it: it
    /// connects again with no approval.
    Remembered,
    /// Connected to this deployment by an older revision of the setup.
    UpdateAvailable,
    Connected,
    /// Connected to another deployment.
    Elsewhere {
        host: String,
    },
    /// Set up by an earlier version for a deployment that nothing on this
    /// computer names any more.
    ElsewhereUnknown,
    NotFound,
    /// The app is gone from this computer, and its setup (a receipt) is
    /// still here: `archestra disconnect` takes it off.
    AppRemoved,
    /// The app is here, and the command that its setup runs is not: a
    /// ChatGPT that carries no Codex, on a computer with no Codex.
    NeedsCommand,
    /// The deployment sets the app up on the Connect page only.
    ConnectPageOnly,
    /// This program is too old for the app's setup, or does not know the
    /// app.
    NeedsNewerProgram,
    /// The receipt cannot be read.
    Unreadable {
        reason: String,
    },
}

impl Status {
    /// The name in `--list --json`.
    fn name(&self) -> &'static str {
        match self {
            Self::NotConnected => "not_connected",
            Self::Remembered => "remembered",
            Self::UpdateAvailable => "update_available",
            Self::Connected => "connected",
            Self::Elsewhere { .. } => "connected_elsewhere",
            Self::ElsewhereUnknown => "connected_unknown",
            Self::NotFound => "not_found",
            Self::NeedsCommand => "needs_command",
            Self::AppRemoved => "app_removed",
            Self::ConnectPageOnly => "connect_page_only",
            Self::NeedsNewerProgram => "needs_newer_program",
            Self::Unreadable { .. } => "unreadable",
        }
    }

    /// A row of the checklist.
    fn can_connect(&self) -> bool {
        matches!(
            self,
            Self::NotConnected
                | Self::Remembered
                | Self::UpdateAvailable
                | Self::Connected
                | Self::Elsewhere { .. }
                | Self::ElsewhereUnknown
        )
    }

    /// Ticked when the checklist opens: found, and not connected or behind.
    fn ticked(&self) -> bool {
        matches!(
            self,
            Self::NotConnected | Self::Remembered | Self::UpdateAvailable
        )
    }

    /// The setup on this computer is of this deployment.
    fn is_own(&self) -> bool {
        matches!(self, Self::UpdateAvailable | Self::Connected)
    }
}

struct Row<'m> {
    app: &'m ManifestApp,
    /// `None`: this program does not know the app.
    spec: Option<AppSpec>,
    status: Status,
    receipt: Option<Receipt>,
    /// The setup an earlier version wrote, when there is no receipt: the
    /// connect takes it over.
    legacy: Option<LegacySetup>,
    /// The parts and the sign-in of a setup of this deployment.
    setup: Option<AppStatus>,
    /// The setup of this deployment no longer works there. Only a list asks
    /// ([`mark_ended`]).
    ended: Option<EndedSetup>,
}

impl Row<'_> {
    /// The name of the status in `--list --json`.
    fn status_name(&self) -> &'static str {
        match &self.ended {
            Some(_) => "setup_ended",
            None => self.status.name(),
        }
    }

    fn detail(&self) -> String {
        if self.ended.is_some() {
            return setup_check::ENDED.to_owned();
        }
        let closes = if self.app.quits_app && self.status.can_connect() {
            format!(" (closes and reopens {})", self.app.label)
        } else {
            String::new()
        };
        match &self.status {
            Status::NotConnected => format!("Not connected{closes}"),
            Status::Remembered => {
                format!("Disconnected (connects again with no approval){closes}")
            }
            Status::UpdateAvailable => format!("Update available{closes}"),
            Status::Connected if self.setup.as_ref().is_some_and(|setup| !setup.signed_in()) => {
                format!("Sign-in needed{closes}")
            }
            Status::Connected => format!("Connected{closes}"),
            // A setup with a receipt comes off first, kept by its own
            // deployment; one of an earlier version is taken over.
            Status::Elsewhere { host } if self.receipt.is_some() => {
                format!("Connected to {host} (connecting disconnects it there){closes}")
            }
            Status::Elsewhere { host } => {
                format!("Connected to {host} (connecting replaces that setup){closes}")
            }
            Status::ElsewhereUnknown => {
                format!(
                    "Connected to an unknown deployment (connecting replaces that setup){closes}"
                )
            }
            Status::NotFound => "Not found".to_owned(),
            Status::NeedsCommand => "Needs Codex".to_owned(),
            Status::AppRemoved => APP_REMOVED.to_owned(),
            Status::ConnectPageOnly => "Set it up on the Connect page".to_owned(),
            Status::NeedsNewerProgram => "Needs a newer archestra".to_owned(),
            Status::Unreadable { reason } => reason.clone(),
        }
    }

    /// `stale`: the setup that this computer kept for the app, and that
    /// the deployment no longer gives.
    fn requested(&self, stale: Option<&str>) -> RequestedApp {
        let own = self.status.is_own();
        if let Some(stale) = stale {
            return RequestedApp {
                client_id: self.app.id.clone(),
                mode: Mode::Current,
                previous_setup_id: Some(stale.to_owned()),
                exclude: None,
            };
        }
        RequestedApp {
            client_id: self.app.id.clone(),
            mode: if own { Mode::Update } else { Mode::New },
            // Only a setup of this deployment: another deployment's id says
            // nothing here.
            previous_setup_id: self
                .receipt
                .as_ref()
                .filter(|_| own)
                .map(|receipt| receipt.setup_id.clone()),
            exclude: None,
        }
    }

    /// The deployment gives the fresh plan of a setup that this computer
    /// keeps for the app: it connects with no approval.
    fn keeps_a_setup(&self, manifest: &Manifest) -> bool {
        manifest.setup_refresh
            && match &self.status {
                Status::Remembered => true,
                status if status.is_own() => self
                    .receipt
                    .as_ref()
                    .is_some_and(|receipt| !receipt.revoke_token.is_empty()),
                _ => false,
            }
    }
}

/// The apps the deployment shows, each with its status here. `ask`: the
/// sign-in of a connected app is what the app says now, not only what was
/// recorded ([`status::status_of`]); that can take a while.
#[allow(clippy::too_many_arguments)]
fn scan<'m>(
    manifest: &'m Manifest,
    remote: &Remote,
    runtime: &Runtime,
    env: &Environment,
    runner: &dyn CommandRunner,
    contexts: &Shown,
    context: Option<&Context>,
    ask: bool,
) -> Vec<Row<'m>> {
    let home = env.home();
    let shown: Vec<&ManifestApp> = manifest.apps.iter().filter(|app| app.enabled).collect();
    // Only the apps this program knows have a receipt it can read.
    let receipts: Vec<_> = shown
        .iter()
        .map(|app| match apps::find(&app.id) {
            Some(known) => receipt::load(home, known.id),
            None => Ok(None),
        })
        .collect();
    // With no receipt, the setup an earlier version wrote, by its addresses.
    let legacies: Vec<Option<LegacySetup>> = shown
        .iter()
        .zip(&receipts)
        .map(|(app, receipt)| match (apps::find(&app.id), receipt) {
            (Some(known), Ok(None)) => legacy::find(known.id, env),
            _ => None,
        })
        .collect();
    // A receipt with another address can still be of this deployment: one
    // deployment serves several addresses.
    let other_addresses: Vec<String> = receipts
        .iter()
        .filter_map(|receipt| receipt.as_ref().ok()?.as_ref())
        .filter(|receipt| !is_named_by(receipt, manifest, remote))
        .map(|receipt| receipt.base_url.clone())
        .chain(
            legacies
                .iter()
                .flatten()
                .filter(|setup| {
                    !setup
                        .origins
                        .iter()
                        .any(|origin| origin == remote.base_url())
                })
                .flat_map(|setup| setup.origins.iter().cloned()),
        )
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let served = runtime.block_on(manifest::known_origins(remote, &other_addresses));

    shown
        .into_iter()
        .zip(receipts)
        .zip(legacies)
        .map(|((app, receipt), legacy)| {
            let spec = apps::find(&app.id).map(apps::App::spec);
            let (receipt, unreadable) = match receipt {
                Ok(receipt) => (receipt, None),
                Err(error) => (None, Some(error.to_string())),
            };
            // What the context of this deployment keeps for the app.
            let remembered = context
                .filter(|_| manifest.setup_refresh)
                .zip(apps::find(&app.id))
                .and_then(|(context, known)| remembered::load(home, context, known.id))
                .filter(|record| {
                    receipt
                        .as_ref()
                        .is_none_or(|receipt| receipt.setup_id != record.setup_id)
                });
            // An app of the desktop is the app itself, not a folder of data
            // that a removed app left.
            let found = app.is_found(env, runner)
                && apps::find(&app.id).is_none_or(|known| known.installed(env, runner));
            let status = if !found {
                if receipt.is_some() {
                    Status::AppRemoved
                } else {
                    Status::NotFound
                }
            } else if spec.is_none() || app.needs_newer_program().is_some() {
                Status::NeedsNewerProgram
            } else if !app.has_plan {
                Status::ConnectPageOnly
            } else if receipt.is_none()
                && apps::find(&app.id).is_some_and(|known| {
                    known.desktop.is_some() && !known.command_found(env, runner)
                })
            {
                Status::NeedsCommand
            } else if let Some(reason) = unreadable {
                Status::Unreadable { reason }
            } else {
                match (&receipt, &legacy) {
                    (None, None) if remembered.is_some() => Status::Remembered,
                    (None, None) => Status::NotConnected,
                    (None, Some(setup)) => legacy_status(setup, remote, &served, contexts),
                    (Some(receipt), _) => {
                        receipt_status(receipt, app, manifest, remote, &served, contexts)
                    }
                }
            };
            let setup = receipt.as_ref().filter(|_| status.is_own()).map(|receipt| {
                if ask {
                    status::status_of(env, runner, receipt)
                } else {
                    status::recorded(receipt)
                }
            });
            Row {
                app,
                spec,
                status,
                receipt,
                legacy,
                setup,
                ended: None,
            }
        })
        .collect()
}

/// Asks the deployment which of its setups on this computer no longer work,
/// and says so in their rows. With no answer the rows stay as they are.
fn mark_ended(rows: &mut [Row<'_>], home: &Path, remote: &Remote, runtime: &Runtime) {
    let setups = setup_check::setups_to_ask(home, remote.base_url());
    let ended = runtime
        .block_on(setup_check::ask(home, remote.base_url(), &setups))
        .unwrap_or_default();
    for row in rows.iter_mut().filter(|row| row.status.is_own()) {
        row.ended = row.receipt.as_ref().and_then(|receipt| {
            ended
                .iter()
                .find(|ended| ended.setup_id == receipt.setup_id)
                .cloned()
        });
    }
}

/// The status of an app with a receipt.
fn receipt_status(
    receipt: &Receipt,
    app: &ManifestApp,
    manifest: &Manifest,
    remote: &Remote,
    served: &[String],
    shown: &Shown,
) -> Status {
    if !is_named_by(receipt, manifest, remote) && !served.contains(&receipt.base_url) {
        Status::Elsewhere {
            host: shown.of(&receipt.base_url),
        }
    } else if receipt.revision < app.revision {
        Status::UpdateAvailable
    } else {
        Status::Connected
    }
}

/// The status of a setup an earlier version wrote: of this deployment it is
/// behind; of another deployment it is replaced only when the person says
/// so, as is one whose deployment is unknown.
fn legacy_status(setup: &LegacySetup, remote: &Remote, served: &[String], shown: &Shown) -> Status {
    let own = |origin: &String| origin == remote.base_url() || served.contains(origin);
    if setup.origins.iter().any(own) {
        Status::UpdateAvailable
    } else if let Some(origin) = setup.origins.first() {
        Status::Elsewhere {
            host: shown.of(origin),
        }
    } else {
        Status::ElsewhereUnknown
    }
}

/// The receipt is of this deployment by what both sides hold: the same
/// deployment id, or the same address.
fn is_named_by(receipt: &Receipt, manifest: &Manifest, remote: &Remote) -> bool {
    let same_id = matches!(
        (&receipt.deployment_id, &manifest.deployment_id),
        (Some(receipt), Some(deployment)) if receipt == deployment
    );
    same_id || receipt.base_url.trim_end_matches('/') == remote.base_url()
}

/// The rows a person cannot tick, each kind on one line.
fn other_lines(rows: &[Row<'_>]) -> Vec<String> {
    let labels = |wanted: fn(&Status) -> bool| -> Vec<&str> {
        rows.iter()
            .filter(|row| wanted(&row.status))
            .map(|row| row.app.label.as_str())
            .collect()
    };
    let mut lines = Vec::new();
    for row in rows {
        if let Status::Unreadable { reason } = &row.status {
            lines.push(format!("  {}: {reason}", row.app.label));
        }
    }
    let page_only = labels(|status| *status == Status::ConnectPageOnly);
    if !page_only.is_empty() {
        lines.push(format!(
            "  On the Connect page only, not from the terminal yet: {}",
            page_only.join(", ")
        ));
    }
    let newer = labels(|status| *status == Status::NeedsNewerProgram);
    if !newer.is_empty() {
        lines.push(format!(
            "  Need a newer archestra (run `archestra update`): {}",
            newer.join(", ")
        ));
    }
    let not_found = labels(|status| *status == Status::NotFound);
    if !not_found.is_empty() {
        lines.push(format!("  Not found: {}", not_found.join(", ")));
    }
    let no_command = labels(|status| *status == Status::NeedsCommand);
    if !no_command.is_empty() {
        lines.push(format!(
            "  Need Codex on this computer: {}",
            no_command.join(", ")
        ));
    }
    let removed = labels(|status| *status == Status::AppRemoved);
    if !removed.is_empty() {
        lines.push(format!(
            "  {APP_REMOVED} (`archestra disconnect` removes it): {}",
            removed.join(", ")
        ));
    }
    lines
}

/// The statuses with no checklist: for `--list`, and for a run with no
/// person to ask. `parts`: under each connected app, a line per part of
/// its setup and its sign-in.
fn say_statuses(terminal: &mut dyn Terminal, rows: &[Row<'_>], parts: bool) {
    if rows.is_empty() {
        terminal.say("This Archestra shows no app to connect.");
        return;
    }
    terminal.say("");
    let connectable: Vec<&Row<'_>> = rows.iter().filter(|row| row.status.can_connect()).collect();
    let labels: Vec<(String, String)> = connectable
        .iter()
        .map(|row| (row.app.label.clone(), row.detail()))
        .collect();
    for (line, row) in columns(&labels).into_iter().zip(&connectable) {
        terminal.say(&line);
        if let Some(ended) = &row.ended {
            // Its parts are as they were set up, and none of them works.
            terminal.say(&format!("      {}", ended.reason));
            terminal.say(&format!("      {}", ended.how_to(&row.app.id)));
        } else if let Some(setup) = row.setup.as_ref().filter(|_| parts) {
            for line in status::status_lines(setup) {
                terminal.say(&format!("      {line}"));
            }
        }
    }
    for line in other_lines(rows) {
        terminal.say(&line);
    }
}

fn list_json(remote: &Remote, connected: bool, rows: &[Row<'_>]) -> String {
    let apps: Vec<_> = rows
        .iter()
        .map(|row| {
            let mut app = json!({
                "id": row.app.id,
                "label": row.app.label,
                "status": row.status_name(),
                "detail": row.detail(),
            });
            if let Some(ended) = &row.ended {
                app["ended"] = json!({
                    "reason": ended.reason,
                    "remedy": ended.remedy,
                    "howTo": ended.how_to(&row.app.id),
                });
            }
            if let Some(setup) = &row.setup {
                app["parts"] = json!(setup.parts);
                if let Some(sign_in) = &setup.sign_in {
                    app["signIn"] = json!({
                        "state": sign_in.status.state,
                        "at": sign_in.status.at,
                        "asked": sign_in.asked,
                        "howTo": sign_in.status.how_to,
                    });
                }
            }
            app
        })
        .collect();
    serde_json::to_string_pretty(&json!({
        "deployment": remote.base_url(),
        "connected": connected,
        "apps": apps,
    }))
    .unwrap_or_default()
}

/// The apps of a run with no named app. `None`: there is nothing to do, and
/// the person knows why.
fn choose<'r, 'm>(
    rows: &'r [Row<'m>],
    yes: bool,
    terminal: &mut dyn Terminal,
) -> Result<Option<Vec<&'r Row<'m>>>, Stop> {
    let connectable: Vec<&Row<'m>> = rows.iter().filter(|row| row.status.can_connect()).collect();
    if connectable.is_empty() {
        say_statuses(terminal, rows, false);
        terminal.say("");
        terminal.say("archestra found no app on this computer that it can connect.");
        return Ok(None);
    }
    if yes {
        say_statuses(terminal, rows, false);
        let ticked: Vec<&Row<'m>> = connectable
            .into_iter()
            .filter(|row| row.status.ticked())
            .collect();
        if ticked.is_empty() {
            terminal.say("");
            terminal.say("Every app found on this computer is connected already.");
            return Ok(None);
        }
        return Ok(Some(ticked));
    }
    if !terminal.is_interactive() {
        say_statuses(terminal, rows, false);
        return Err(usage(format!("\n{NO_TERMINAL}")));
    }
    terminal.say("");
    let others = other_lines(rows);
    for line in &others {
        terminal.say(line);
    }
    if !others.is_empty() {
        terminal.say("");
    }
    let mut choices: Vec<Choice> = connectable
        .iter()
        .map(|row| Choice {
            label: row.app.label.clone(),
            detail: row.detail(),
            ticked: row.status.ticked(),
        })
        .collect();
    if !terminal.choose(&mut choices, "connect the ticked apps") {
        terminal.say(NOTHING_CHANGED);
        return Ok(None);
    }
    let ticked: Vec<&Row<'m>> = connectable
        .into_iter()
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

/// The row of `archestra connect <app>`, or why the app cannot be
/// connected.
fn named<'r, 'm>(
    id: &str,
    manifest: &'m Manifest,
    rows: &'r [Row<'m>],
    remote: &Remote,
    env: &Environment,
) -> Result<&'r Row<'m>, Stop> {
    let deployment = host_of(remote.base_url());
    let Some(app) = manifest.app(id) else {
        return Err(match apps::find(id) {
            Some(known) => failed(format!("{deployment} does not offer {}.", known.label)),
            None => unknown_app(id),
        });
    };
    let label = &app.label;
    let row = rows.iter().find(|row| row.app.id == id).ok_or_else(|| {
        failed(format!(
            "{label} is turned off for {deployment}. An admin can turn it on in Settings, on the Connect Page tab."
        ))
    })?;
    match &row.status {
        Status::NotFound => {
            let looked_for: Vec<String> = app
                .detect
                .iter()
                .filter_map(|probe| probe.describe(env))
                .collect();
            Err(failed(if looked_for.is_empty() {
                format!("archestra did not find {label} on this computer.")
            } else {
                format!(
                    "archestra did not find {label} on this computer. It looked for: {}.",
                    looked_for.join(", ")
                )
            }))
        }
        Status::AppRemoved => Err(failed(format!(
            "archestra did not find {label} on this computer, and its Archestra setup is still here. Run `archestra disconnect {id}` to remove the setup, or install {label} again and then connect it."
        ))),
        Status::NeedsCommand => Err(failed(format!(
            "The setup of {label} runs Codex, and archestra did not find a Codex on this computer. Update {label}, or install Codex, then try again."
        ))),
        Status::ConnectPageOnly => Err(failed(format!(
            "archestra cannot set up {label} from the terminal yet. Use the Connect page for it: {}/connection",
            remote.base_url()
        ))),
        Status::NeedsNewerProgram => Err(failed(format!(
            "The setup of {label} needs a newer archestra than {PROGRAM_VERSION}. Run `archestra update`, then try again."
        ))),
        Status::Unreadable { reason } => Err(failed(reason)),
        // A setup for another Archestra is replaced: the person asked for
        // this one. The end of the run says which setup went.
        _ => Ok(row),
    }
}

/// What the terminal says while the run waits for the person.
fn approval_text(approval_url: &str, signs_in: bool) -> String {
    let what = if signs_in { "sign-in" } else { "connection" };
    format!(
        "Approve the {what} in the browser:\n\
         {approval_url}\n\
         \n\
         Waiting for approval..."
    )
}

/// Waits for the person's answer in the browser, then exchanges the code
/// it brought back. `nothing_else`: what a refusal says of the rest of the
/// run. `None`: the person asked the run to cancel (`cancel`) before the
/// answer came.
fn wait_for_approval(
    remote: &Remote,
    runtime: &Runtime,
    started: &Started,
    loopback: &crate::loopback::Loopback,
    progress: &dyn Progress,
    nothing_else: &str,
    cancel: &CancelRequest,
) -> Result<Option<Approved>, Stop> {
    let answered = |state| {
        progress.event(&Event::Approval { state, url: None });
    };
    runtime.block_on(async {
        let deadline = crate::loopback::deadline_of(started.expires_at.as_deref());
        let answer = loopback
            .wait(deadline, &|| cancel.is_requested())
            .await
            .map_err(|error| {
                failed(format!(
                    "archestra stopped listening for the browser: {error}. {nothing_else}"
                ))
            })?;
        match answer {
            Answer::Cancelled => Ok(None),
            Answer::Denied => {
                answered(ApprovalState::Declined);
                Err(failed(format!(
                    "The connection was denied in Archestra. {nothing_else}"
                )))
            }
            Answer::Expired => {
                answered(ApprovalState::Expired);
                Err(failed(format!(
                    "The approval did not come in time. {nothing_else} Run the command again."
                )))
            }
            Answer::Code(code) => approval::exchange(remote, started, &code, loopback.verifier())
                .await
                .map(Some)
                .map_err(|error| failed(format!("{error}. {nothing_else}"))),
        }
    })
}

/// How one app of the run ended.
enum Ended {
    Connected(Box<Connected>),
    /// The person took the app off the approval.
    NotApproved,
    /// The deployment builds no setup of the app for this computer's
    /// sign-in, or none without a part that is off: why.
    Refused(String),
    /// The deployment no longer gives the setup that this computer kept,
    /// and the run asks for no approval: the app is as it was.
    NeedsApproval,
    Failed(String),
}

pub(super) struct Connected {
    pub(super) plan: Plan,
    /// Its receipt has the sign-in as it ended.
    pub(super) outcome: ConnectOutcome,
}

impl Connected {
    /// The setup has no sign-in, or it is done.
    pub(super) fn signed_in(&self) -> bool {
        self.outcome
            .receipt
            .sign_in
            .as_ref()
            .is_none_or(SignInStatus::is_done)
    }
}

impl Ended {
    /// `from`: the deployment that the run took the app off first.
    fn summary(&self, row: &Row<'_>, from: Option<&str>) -> String {
        match self {
            Self::Connected(connected) => {
                let done = match &row.status {
                    _ if from.is_some() => format!(
                        "connected (it was disconnected from `{}`)",
                        from.unwrap_or_default()
                    ),
                    Status::Elsewhere { host } => {
                        format!("connected (it replaced the setup for {host})")
                    }
                    Status::ElsewhereUnknown => {
                        "connected (it replaced the setup for an unknown deployment)".to_owned()
                    }
                    Status::Remembered => "connected again".to_owned(),
                    status if status.is_own() => "updated".to_owned(),
                    _ => "connected".to_owned(),
                };
                // Never "connected" alone while the sign-in is not done.
                if connected.signed_in() {
                    done
                } else {
                    format!("{done}, sign-in needed")
                }
            }
            Self::NotApproved => "not approved in Archestra, and not changed".to_owned(),
            Self::Refused(reason) => format!("not changed: {reason}"),
            Self::NeedsApproval => moving::needs_approval_line(&row.app.id),
            Self::Failed(reason) => format!("failed: {reason}"),
        }
    }
}

/// Reports the result of a setup to its deployment: with its parts and
/// sign-in when the deployment takes them.
pub(super) struct Reporter<'r> {
    pub(super) remote: &'r Remote,
    pub(super) runtime: &'r Runtime,
    /// The manifest says that the result route takes `parts` and `signIn`,
    /// and it did not refuse them.
    pub(super) details: Cell<bool>,
}

impl Reporter<'_> {
    /// The setup of the receipt is in place. A report that does not go
    /// through is only a warning: the setup stays.
    pub(super) fn applied(&self, receipt: &Receipt) {
        let details = self.details.get().then(|| receipt.result_details());
        let reported = self.runtime.block_on(self.remote.report_result_with(
            &receipt.revoke_token,
            Outcome::Applied,
            details.as_ref(),
        ));
        match reported {
            // Refused: a report after the sign-in would say nothing new.
            Ok(taken) => self.details.set(self.details.get() && taken),
            Err(error) => tracing::warn!(%error, "the result of the setup could not be reported"),
        }
    }
}

/// Sets one approved app up: all of its plan, or nothing. `context`: the
/// context of the deployment; what it remembered of the app ends with the
/// new setup. `grant`: the approval was redeemed for the CLI grant.
fn apply(
    row: &Row<'_>,
    given: &Given<'_>,
    reporter: &Reporter<'_>,
    engine: &Engine<'_>,
    context: Option<&Context>,
    off: Vec<Part>,
) -> Ended {
    let (remote, runtime) = (reporter.remote, reporter.runtime);
    let home = engine.env.home().to_path_buf();
    let id = row.app.id.as_str();
    let Some(spec) = row.spec.clone() else {
        return Ended::Failed("this archestra does not know the app".to_owned());
    };
    let mut session = match engine.open(spec) {
        Ok(session) => session,
        Err(error) => return Ended::Failed(error.to_string()),
    };
    let fetched = match given {
        Given::Approval { approved, grant } => {
            let for_grant = grant.then(|| GrantPlan {
                home: &home,
                app_version: apps::version_of(id, engine.env, engine.runner),
            });
            plan_of(remote, runtime, approved, id, for_grant.as_ref())
        }
        Given::Prepared { setups, run } => {
            let Some(setup) = setups.iter().find(|setup| setup.client_id == id) else {
                return Ended::Failed(SETUP_GONE.to_owned());
            };
            let app_version = apps::version_of(id, engine.env, engine.runner);
            match runtime.block_on(approval::refresh(
                remote,
                &crate::grant::marker(&setup.setup_id),
                *run,
                app_version.as_deref(),
            )) {
                Ok(Fresh::Plan { plan, .. }) => Ok(*plan),
                Ok(Fresh::FirstTime) => return Ended::Failed(SETUP_GONE.to_owned()),
                Err(error) => Err(error),
            }
        }
    };
    let plan = match fetched {
        Ok(plan) => plan,
        Err(PlanFetchError::Remote(error)) => return Ended::Failed(error.to_string()),
        Err(PlanFetchError::Refused {
            source,
            revoke_token,
        }) => {
            if let Some(token) = revoke_token {
                report_failed(&home, remote.base_url(), id, &token, runtime);
            }
            return Ended::Failed(source.to_string());
        }
    };
    // An approved setup gives what the person approved, but for the parts
    // that the person keeps off on this computer and did not turn on.
    let plan = plan.without_parts(&off);
    engine.progress.event(&Event::started(
        id,
        &row.app.label,
        plan.shown_parts(),
        plan.ending.sign_in.is_some(),
    ));
    let request = ConnectRequest {
        off,
        base_url: remote.base_url().to_owned(),
        // The setup an earlier version wrote, as it is now (its startup
        // check may have refreshed while the person approved): what the plan
        // does not take over goes once the new setup is in place.
        adopted: legacy::taken_over(
            id,
            engine.env,
            row.legacy.is_some(),
            &plan,
            receipt::load(&home, id).ok().flatten().as_ref(),
        ),
    };
    // With the plan and the lock in hand, and nothing changed yet.
    let room = match moving::make_room(id, &row.app.label, engine) {
        Ok(room) => room,
        Err(reason) => {
            drop(session);
            report_failed(&home, remote.base_url(), id, &plan.revoke_token, runtime);
            return Ended::Failed(reason);
        }
    };
    let connected = session.connect(&plan, &request);
    // Before the session ends: it takes the folder of the locks away.
    drop(room);
    match connected {
        Ok(outcome) => {
            drop(session);
            reporter.applied(&outcome.receipt);
            revoke_replaced(&home, row, &outcome);
            moving::forget_the_other(id, engine, context);
            // A setup that the context kept for the app, and that this one
            // took the place of: revoked, and forgotten.
            if let Some(context) = context {
                removal::forget_remembered(&home, context, id, RevokeWait::COMMAND);
            }
            Ended::Connected(Box::new(Connected { plan, outcome }))
        }
        // A test stopped the run as if the process had died: nothing is
        // reported, and the next run recovers.
        Err(error @ ConnectError::Stopped) => Ended::Failed(error.to_string()),
        Err(error) => {
            drop(session);
            // The setup was made for this run: with no setup on the
            // computer, Archestra revokes it.
            let token = error.revoke_token().unwrap_or(&plan.revoke_token);
            report_failed(&home, remote.base_url(), id, token, runtime);
            Ended::Failed(failure_text(&error))
        }
    }
}

/// Where the plan of a first connect comes from.
enum Given<'g> {
    /// The person approved the run. `grant`: the approval signed this
    /// computer in, and every plan is for the grant.
    Approval { approved: Approved, grant: bool },
    /// This computer is signed in: the deployment built the setups for the
    /// grant, with no approval. `run`: the run of the Connect page.
    Prepared {
        setups: &'g [PreparedSetup],
        run: Option<&'g str>,
    },
}

/// A setup built for the grant that the deployment no longer gives.
pub(super) const SETUP_GONE: &str =
    "Archestra no longer has the setup. Run archestra connect again";

/// Why an app of a signed-in computer was not connected, where the
/// deployment gave no setup and no reason: one of before does so for an app
/// whose setup ended and was not revoked. It makes one for an app that this
/// computer keeps nothing of.
fn made_no_setup(id: &str) -> String {
    format!(
        "its setup in Archestra has ended. Run `archestra disconnect {id} --forget`, then `archestra connect {id}`"
    )
}

/// The parts that the deployment leaves out of a first setup of the app.
/// `None`: none, because this program takes a part that is `off` out of the
/// plan itself. It cannot for the shared skills of ChatGPT: they are in the
/// plugin of its tools. Where no person asked for the run and the setup
/// takes the place of Codex's, they stay out as well when Codex has none.
fn starts_without(
    id: &str,
    off: &[Part],
    unattended: bool,
    env: &Environment,
) -> Option<Vec<Part>> {
    if id != "chatgpt" {
        return None;
    }
    let codex_has_none = || {
        apps::shares_settings_with(id, env)
            .and_then(|codex| receipt::load(env.home(), codex.id).ok().flatten())
            .is_some_and(|codex| !apps::has_part(&codex, Part::Skills))
    };
    (off.contains(&Part::Skills) || (unattended && codex_has_none())).then(|| vec![Part::Skills])
}

/// The parts that the deployment leaves out of the setup that takes the place
/// of one that ended there. `None`: none, as for [`starts_without`]. With the
/// shared skills of ChatGPT off, all that is not on: the deployment gives a
/// part that is not named here, also one that the ended setup did not have.
/// `had`: the parts of the ended one, on or off. `None`: not known (a
/// program of before disconnected the app), so only the parts that are off
/// stay out.
fn starts_again_without(
    id: &str,
    had: Option<&[Part]>,
    off: &[Part],
    turned_on: &[Part],
) -> Option<Vec<Part>> {
    if id != "chatgpt" || !off.contains(&Part::Skills) || off.contains(&Part::Tools) {
        return None;
    }
    let had = |part: &Part| had.is_none_or(|had| had.contains(part));
    Some(
        Part::ALL
            .into_iter()
            .filter(|part| part.is_resource())
            .filter(|part| off.contains(part) || !(had(part) || turned_on.contains(part)))
            .collect(),
    )
}

/// The sign-in of an app that was just set up: it runs, its end goes into
/// the receipt, and the deployment gets a second report.
fn finish_sign_in(
    row: &Row<'_>,
    connected: &mut Connected,
    args: &ConnectArgs,
    seams: &Seams<'_>,
    terminal: &mut dyn Terminal,
    engine: &Engine<'_>,
    reporter: &Reporter<'_>,
) {
    let receipt = &mut connected.outcome.receipt;
    let Some(sign_in) = receipt.sign_in.clone() else {
        return;
    };
    let request = SignInRequest {
        app: &row.app.id,
        label: &row.app.label,
        sign_in: &sign_in,
        paths: &receipt.paths,
        // It opens a page in the browser, and no person asked for the run.
        skip: args.no_sign_in || args.unattended,
    };
    let signed_in = signing_in::sign_in(&request, seams, terminal);
    let recorded = signing_in::recorded(&sign_in, &signed_in);
    receipt.sign_in = Some(recorded.clone());
    if let Some(spec) = row.spec.clone()
        && let Err(error) = record_sign_in(engine, spec, &receipt.setup_id, &recorded)
    {
        terminal.warn(&format!(
            "archestra could not keep the end of the sign-in of {}: {error}",
            row.app.label
        ));
    }
    // The first report said that the sign-in is needed.
    if reporter.details.get() && signed_in != SignedIn::Skipped {
        reporter.applied(receipt);
    }
}

/// The sign-in of an app that was set up together with others: no sign-in
/// runs, and no sign-out. Its receipt says that the sign-in is needed, as
/// the first report did; the person signs in from the app, or from the
/// tray icon.
fn leave_sign_in(row: &Row<'_>, connected: &Connected, progress: &dyn Progress) {
    if let Some(sign_in) = &connected.outcome.receipt.sign_in {
        progress.event(&Event::sign_in(
            &row.app.id,
            SignInState::Skipped,
            Some(sign_in.how_to.clone()),
        ));
    }
}

/// Puts the end of a sign-in into the app's receipt, under the app lock.
/// A receipt of another setup (a run in between) is left as it is.
fn record_sign_in(
    engine: &Engine<'_>,
    spec: AppSpec,
    setup_id: &str,
    recorded: &SignInStatus,
) -> Result<(), String> {
    let home = engine.env.home();
    let id = spec.client_id.clone();
    // The lock, and the end of a run of before that left its journal.
    let session = engine.open(spec).map_err(|error| error.to_string())?;
    let mut receipt = receipt::load(home, &id)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "its connection file is gone".to_owned())?;
    if receipt.setup_id != setup_id {
        return Err("another run changed its setup in the meantime".to_owned());
    }
    receipt.sign_in = Some(recorded.clone());
    receipt.save(home).map_err(|error| error.to_string())?;
    drop(session);
    Ok(())
}

/// `archestra connect <app> --sign-in`: only the sign-in of an app that is
/// set up, with the command its receipt keeps. The deployment of the
/// receipt gets the report.
fn sign_in_only(args: &ConnectArgs, host: &mut Host<'_>) -> Result<Exit, Stop> {
    let id = args.app.as_deref().unwrap_or_default();
    let app = known_app(id)?;
    let (env, label) = (host.env, app.label);
    let home = env.home().to_path_buf();
    let receipt = receipt::load(&home, app.id)
        .map_err(failed)?
        .ok_or_else(|| {
            failed(format!(
                "{label} is not connected on this computer. Connect it first."
            ))
        })?;
    let Some(sign_in) = receipt.sign_in.clone() else {
        return Err(failed(format!(
            "The setup of {label} keeps no sign-in. Connect {label} again, then sign in."
        )));
    };
    host.progress
        .event(&Event::started(app.id, label, Vec::new(), true));
    host.terminal.say(label);
    let seams = Seams {
        env,
        runner: host.runner,
        progress: host.progress,
        system: host.system,
        limit: host.options.timings.sign_in_limit,
        cancel: &host.options.cancel,
    };
    let request = SignInRequest {
        app: app.id,
        label,
        sign_in: &sign_in,
        paths: &receipt.paths,
        skip: false,
    };
    let signed_in = signing_in::sign_in(&request, &seams, &mut *host.terminal);
    let recorded = signing_in::recorded(&sign_in, &signed_in);
    let engine = Engine {
        env,
        runner: host.runner,
        progress: host.progress,
        options: host.options.clone(),
    };
    if let Err(error) = record_sign_in(&engine, app.spec(), &receipt.setup_id, &recorded) {
        host.terminal.warn(&format!(
            "archestra could not keep the end of the sign-in of {label}: {error}"
        ));
    }
    let runtime = runtime()?;
    if let Ok(remote) = Remote::new(&receipt.base_url).map(|remote| remote.with_home(env.home())) {
        match runtime.block_on(manifest::fetch(&remote)) {
            Ok(manifest) => {
                let reporter = Reporter {
                    remote: &remote,
                    runtime: &runtime,
                    details: Cell::new(manifest.takes_result_details()),
                };
                if reporter.details.get() {
                    reporter.applied(&Receipt {
                        sign_in: Some(recorded.clone()),
                        ..receipt.clone()
                    });
                }
            }
            Err(error) => tracing::warn!(%error, "the sign-in could not be reported"),
        }
    }
    host.progress
        .event(&Event::ended(app.id, AppState::Connected, None));
    let lines = status::status_lines(&status::recorded(&Receipt {
        sign_in: Some(recorded.clone()),
        ..receipt
    }));
    for line in lines {
        host.terminal.say(&format!("  {line}"));
    }
    Ok(match signed_in {
        SignedIn::Done => Exit::Done,
        _ => Exit::Failed,
    })
}

/// What the plan of an app of the CLI grant is asked with.
struct GrantPlan<'h> {
    home: &'h Path,
    app_version: Option<String>,
}

/// The app's plan for its ticket. A ticket that ran out during a long run
/// gets more time once.
fn plan_of(
    remote: &Remote,
    runtime: &Runtime,
    approved: &Approved,
    client_id: &str,
    grant: Option<&GrantPlan<'_>>,
) -> Result<Plan, PlanFetchError> {
    let ticket = approval::ticket(&approved.device_code, client_id);
    let ask = || {
        runtime.block_on(async {
            let token = match grant {
                Some(grant) => Some(
                    crate::grant::connect_token(grant.home, remote)
                        .await
                        .map_err(|error| RemoteError::Grant(error.to_string()))?,
                ),
                None => None,
            };
            approval::plan(
                remote,
                &ticket,
                token.as_deref(),
                grant.and_then(|grant| grant.app_version.as_deref()),
            )
            .await
        })
    };
    match ask() {
        Err(PlanFetchError::Remote(error)) if error.status() == Some(410) => {
            runtime
                .block_on(approval::reissue(remote, &approved.device_code, client_id))
                .map_err(|_| PlanFetchError::Remote(error))?;
            ask()
        }
        result => result,
    }
}

/// A new setup took the place of another one: the old one is revoked in the
/// deployment it belonged to. Each setup has a token, a skills link and a
/// marketplace credential of its own, so this takes nothing from the new
/// setup.
fn revoke_replaced(home: &Path, row: &Row<'_>, outcome: &ConnectOutcome) {
    let Some(old) = &row.receipt else {
        return;
    };
    if old.setup_id == outcome.receipt.setup_id || old.revoke_token.is_empty() {
        return;
    }
    removal::revoke_or_keep(
        home,
        &old.base_url,
        &row.app.id,
        &old.revoke_token,
        RevokeWait::COMMAND,
    );
}

pub(super) fn failure_text(error: &ConnectError) -> String {
    let mut text = error.to_string();
    if let ConnectError::Failed { rollback, .. } = error {
        if !rollback.not_put_back.is_empty() {
            text.push_str(&format!(
                " Not put back yet: {}.",
                rollback.not_put_back.join("; ")
            ));
        }
        for left in &rollback.left_alone {
            text.push_str(&format!(" Changed since, and left as it is: {left}."));
        }
    }
    text
}

/// What the person does next with a connected app: the parts of the setup,
/// the sign-in, and the command that starts the app. archestra starts no
/// app itself.
fn say_ending(row: &Row<'_>, connected: &Connected, terminal: &mut dyn Terminal) {
    let label = &row.app.label;
    let ending = &connected.plan.ending;
    let receipt = &connected.outcome.receipt;
    terminal.say("");
    terminal.say(label);
    for line in ending_lines(ending, &receipt.parts, &connected.outcome.warned) {
        terminal.say(&line);
    }
    for left in &connected.outcome.left_alone {
        terminal.say(&format!(
            "  Of the earlier setup, changed since and left as it is: {left}"
        ));
    }
    if !connected.outcome.kept.is_empty() {
        terminal.say(
            "  Part of the earlier setup could not be removed. archestra tries again at its next run.",
        );
    }
    if let Some(sign_in) = &receipt.sign_in {
        terminal.say(&format!("  {}", status::sign_in_line(sign_in)));
        // Only a person at a terminal can type a command.
        if !sign_in.is_done() && sign_in.argv.is_some() && terminal.is_interactive() {
            terminal.say(&format!(
                "  Or sign in later with: archestra connect {} --sign-in",
                row.app.id
            ));
        }
    }
    if !ending.launch.is_empty() {
        terminal.say(&format!("  Start it with: {}", shell_words(&ending.launch)));
    }
}

/// The lines of the parts of a setup, the other lines of its ending and its
/// notes. A part is one line, as `archestra connect --list` shows it
/// ([`status::part_line`]): one with a step that failed with a warning says
/// that it needs a manual step, and what the step is. A line of the ending
/// that is of no part (for example "Setup reference") stays as it is, and
/// a warning of no part gets a line of its own.
pub(super) fn ending_lines(
    ending: &Ending,
    parts: &[PartStatus],
    warned: &[Warned],
) -> Vec<String> {
    const MANUAL: &str = "Needs a manual step.";
    let mut lines = Vec::new();
    let mut shown = vec![false; parts.len()];
    let mut say_part = |lines: &mut Vec<String>, index: usize| {
        if !shown[index] {
            shown[index] = true;
            lines.push(format!("  {}", status::part_line(&parts[index])));
        }
    };
    for line in &ending.parts {
        let covers = parts_named(&line.name);
        if covers.is_empty() {
            lines.push(format!("  {}: {}", line.name, line.detail));
            continue;
        }
        for part in covers {
            if let Some(index) = parts.iter().position(|status| status.part == part.name()) {
                say_part(&mut lines, index);
            }
        }
    }
    for index in 0..parts.len() {
        say_part(&mut lines, index);
    }
    for warning in warned.iter().filter(|warning| warning.part.is_none()) {
        lines.push(format!("  {MANUAL} {}", warning.text.trim()));
    }
    // A note tells about the skills and plugins as installed (for example
    // "2 plugins are installed and load on their own."): with one of them
    // not installed, it is left out.
    let some_not_installed = warned
        .iter()
        .any(|warning| matches!(warning.part, Some(Part::Skills | Part::Plugins)));
    for note in &ending.notes {
        let lower = note.to_lowercase();
        if some_not_installed && (lower.contains("plugin") || lower.contains("skill")) {
            continue;
        }
        lines.push(format!("  {note}"));
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::plan::EndingPart;

    fn everything_ending() -> Ending {
        Ending {
            parts: vec![
                EndingPart {
                    name: "Tools".to_owned(),
                    detail: "Added as \"archestra\"".to_owned(),
                },
                EndingPart {
                    name: "Skills, plugins".to_owned(),
                    detail: "Installed from \"acme-skills\"".to_owned(),
                },
                EndingPart {
                    name: "Launch check".to_owned(),
                    detail: "Runs each time you start claude".to_owned(),
                },
            ],
            notes: vec!["2 plugins are installed and load on their own.".to_owned()],
            ..Ending::default()
        }
    }

    fn part(part: Part, state: &str, detail: &str) -> PartStatus {
        PartStatus {
            part: part.name().to_owned(),
            label: part.label().to_owned(),
            state: state.to_owned(),
            detail: Some(detail.to_owned()),
        }
    }

    fn everything_parts(plugins: PartStatus) -> Vec<PartStatus> {
        vec![
            part(Part::Tools, "done", "Added as \"archestra\""),
            part(Part::Skills, "done", "Installed from \"acme-skills\""),
            plugins,
            part(Part::Launch, "done", "Runs each time you start claude"),
        ]
    }

    #[test]
    fn the_ending_says_the_plan_when_no_step_warned() {
        let parts = everything_parts(part(
            Part::Plugins,
            "done",
            "Installed from \"acme-skills\"",
        ));
        assert_eq!(
            ending_lines(&everything_ending(), &parts, &[]),
            [
                "  Tools: Added as \"archestra\"",
                "  Skills: Installed from \"acme-skills\"",
                "  Plugins: Installed from \"acme-skills\"",
                "  Launch check: Runs each time you start claude",
                "  2 plugins are installed and load on their own.",
            ]
        );
    }

    #[test]
    fn a_part_whose_step_warned_needs_a_manual_step() {
        let warned = [
            Warned {
                step: "claude-code.plugin.acme-tools".to_owned(),
                part: Some(Part::Plugins),
                text:
                    "Could not install plugin — run 'claude plugin install acme-tools@acme-skills'."
                        .to_owned(),
            },
            Warned {
                step: "claude-code.other".to_owned(),
                part: None,
                text: "Could not do the other thing.".to_owned(),
            },
        ];
        let parts = everything_parts(part(
            Part::Plugins,
            "needs_step",
            "Could not install plugin — run 'claude plugin install acme-tools@acme-skills'.",
        ));
        assert_eq!(
            ending_lines(&everything_ending(), &parts, &warned),
            [
                "  Tools: Added as \"archestra\"",
                "  Skills: Installed from \"acme-skills\"",
                "  Plugins: Needs a manual step. Could not install plugin — run 'claude plugin install acme-tools@acme-skills'.",
                "  Launch check: Runs each time you start claude",
                "  Needs a manual step. Could not do the other thing.",
            ]
        );
    }

    /// Each line of an ending in the plans of the deployment tells about a
    /// part that the plan has steps of, so that a warning of the part shows
    /// on its line.
    #[test]
    fn each_part_of_the_fixture_endings_is_known() {
        let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/plans");
        let mut seen = 0;
        for entry in std::fs::read_dir(&folder).expect("the plan fixtures") {
            let path = entry.expect("an entry").path();
            if path.extension().is_none_or(|extension| extension != "json") {
                continue;
            }
            let plan =
                Plan::from_json(&std::fs::read_to_string(&path).expect("read")).expect("a plan");
            let parts: BTreeSet<Part> = plan.steps.iter().filter_map(|step| step.part).collect();
            for line in &plan.ending.parts {
                if line.name == "Setup reference" {
                    continue;
                }
                let covers = parts_named(&line.name);
                assert!(
                    !covers.is_empty() && covers.iter().any(|part| parts.contains(part)),
                    "{}: {}",
                    path.display(),
                    line.name
                );
                seen += 1;
            }
        }
        assert!(seen > 0);
    }

    #[test]
    fn the_default_ticks_follow_the_status() {
        let elsewhere = Status::Elsewhere {
            host: "staging.example.com".to_owned(),
        };
        for (status, can_connect, ticked) in [
            (Status::NotConnected, true, true),
            (Status::Remembered, true, true),
            (Status::UpdateAvailable, true, true),
            (Status::Connected, true, false),
            (elsewhere, true, false),
            (Status::ElsewhereUnknown, true, false),
            (Status::NotFound, false, false),
            (Status::NeedsCommand, false, false),
            (Status::AppRemoved, false, false),
            (Status::ConnectPageOnly, false, false),
            (Status::NeedsNewerProgram, false, false),
        ] {
            assert_eq!(status.can_connect(), can_connect, "{status:?}");
            assert_eq!(status.ticked(), ticked, "{status:?}");
        }
    }

    #[test]
    fn the_terminal_names_where_to_approve() {
        let url = "https://archestra.example.com/connection/approve?request=r1";
        let text = approval_text(url, false);
        assert!(text.starts_with("Approve the connection in the browser:\n"));
        assert!(text.contains(url));
        assert!(!text.contains("code"));
        let text = approval_text(url, true);
        assert!(text.starts_with("Approve the sign-in in the browser:\n"));
    }
}
