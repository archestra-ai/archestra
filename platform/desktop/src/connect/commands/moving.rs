//! What moves clients between "connected" and "remembered", and a whole
//! deployment with them.
//!
//! - [`reconnect`]: a client whose setup is kept (connected, or remembered
//!   by the context of the deployment) gets the setup's fresh plan for the
//!   setup's token, and the engine applies it. No approval, no browser tab,
//!   no sign-in step: the app keeps the sign-in it has.
//! - [`make_connected`]: a deployment is the connected one. The clients of
//!   another deployment come off first (each kept by its own deployment),
//!   the MCP bridge follows, and every client that the deployment
//!   remembers is connected again.
//! - [`connect_context`] and [`disconnect_context`]: `archestra context
//!   connect`, `archestra context use` and `archestra context disconnect`.
//!
//! The engine is a transaction for one client. A run keeps a [`Trail`] of
//! what it did, and [`undo`] takes it back in reverse order when a client
//! of a run over several fails, or when the person cancels the run: a
//! client that was taken off is connected again from what was kept, one
//! that was put on is disconnected, and the contexts are what they were. A
//! client that cannot be put back is named with its state.

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::time::Duration;

use tokio::runtime::Runtime;

use super::ConnectArgs;
use super::connecting::{Connected, Reporter, SETUP_GONE, failure_text, stop_of};
use super::disconnecting::{Gone, How, remove_client};
use super::signing_in::{self, SignedIn};
use super::{
    Exit, Host, Stop, columns, failed, names, recover_interrupted, report_failed, runtime,
    shell_word, usage,
};
use crate::connect::approval::{self, Fresh, Mode, PlanFetchError, RequestedApp};
use crate::connect::apps::{self, App};
use crate::connect::choice;
use crate::connect::events::{AppState, Event, SignInState};
use crate::connect::lock::AppLock;
use crate::connect::manifest::{self, Manifest};
use crate::connect::plan::{AppSpec, PROGRAM_VERSION, Part, Plan};
use crate::connect::progress::Line;
use crate::connect::receipt::{self, Receipt};
use crate::connect::remembered;
use crate::connect::remote::{Outcome, Remote};
use crate::connect::removal::{self, RevokeWait};
use crate::connect::status::ask_app;
use crate::connect::terminal::Terminal;
use crate::connect::transaction::{ConnectError, ConnectRequest, Engine, lock_path};
use crate::connect::{config, legacy, pending};
use crate::contexts::{self, BridgeControl, Context, line, same_address};

/// What a run says of a client whose kept setup the deployment no longer
/// gives: the person approves it again, with a connect of that client.
pub(super) fn needs_approval(label: &str) -> String {
    format!("{label} needs your approval again: connect it on the Connect page.")
}

/// A client of a run.
pub(super) struct Client<'c> {
    pub id: &'c str,
    pub label: &'c str,
    pub spec: AppSpec,
    /// Parts this run turns on (`archestra connect <app> --part`): they
    /// leave the parts that the kept setup keeps off on this computer.
    pub turn_on: Vec<Part>,
    /// Parts this run turns off: they join the parts that are kept off,
    /// and the fresh plan is fitted without them. For an app whose other
    /// parts depend on the one that goes off
    /// ([`crate::connect::apps::App::fits_its_parts`]).
    pub turn_off: Vec<Part>,
    /// The run takes itself back: the client gets the setup that it had,
    /// never a new one in its place.
    pub as_it_was: bool,
}

impl Client<'static> {
    pub(super) fn of(app: &'static App) -> Self {
        Self {
            id: app.id,
            label: app.label,
            spec: app.spec(),
            turn_on: Vec::new(),
            turn_off: Vec::new(),
            as_it_was: false,
        }
    }
}

/// What the approval of a client that turns on a part its setup does not
/// have starts from, and what stays off on this computer after it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Wanted {
    /// The parts the approval starts without: the ones that are not on
    /// here, and not turned on by this run.
    pub exclude: Vec<Part>,
    /// The parts kept off on this computer that this run does not turn on:
    /// they stay off in the new setup.
    pub off: Vec<Part>,
}

/// How a connect with a kept setup ended.
pub(super) enum Reconnected {
    Connected(Box<Connected>),
    /// A part to turn on is not in the setup: the client needs the
    /// approval, which adds it. The setup stays as it was.
    NeedsParts(Wanted),
    /// The deployment no longer gives the setup, or nothing is kept: the
    /// client is first time, and needs the approval. The id of the setup
    /// that the deployment refused.
    FirstTime(Option<String>),
    /// The deployment gives the kept setup, and makes none without a part
    /// that is off and that the kept one cannot leave out. A client that was
    /// connected stays so, with the fresh plan of its setup; another one
    /// stays off.
    Refused(String),
    /// The client is as it was.
    Failed(String),
}

/// Before the setup of the client `id` goes in place: Codex and ChatGPT
/// change the same settings ([`apps::shares_settings_with`]), so the setup
/// of the other comes off this computer for good, and the setup that goes
/// in place records what the person had. A run that fails later does not
/// put the other back: the tray icon connects that app again where it
/// waits.
///
/// What it gives holds the lock of the other app, until the setup is in
/// place: of two runs that connect the two at one time, each holds its
/// own app's lock, and the second finds this one taken. `None`: no app
/// shares the settings of this one.
pub(super) fn make_room(
    id: &str,
    label: &str,
    engine: &Engine<'_>,
) -> Result<Option<AppLock>, String> {
    let Some(other) = apps::shares_settings_with(id, engine.env) else {
        return Ok(None);
    };
    let home = engine.env.home();
    if apps::shared_settings_in_use(id, engine.env).is_some() {
        let stays = |reason: &str| {
            format!(
                "{} uses the same settings as {label}, and its setup could not be removed: {reason} Run `archestra disconnect {}`, then try again.",
                other.label, other.id
            )
        };
        // A setup from before receipts comes off by what it left in the
        // files.
        let adopted = match receipt::load(home, other.id) {
            Ok(None) => legacy::find(other.id, engine.env).map(|setup| setup.entries),
            _ => None,
        };
        let removed = removal::forget_app(
            engine,
            other.spec(),
            adopted,
            RevokeWait::COMMAND,
            &mut || {},
        )
        .map_err(|error| stays(&format!("{error}.")))?;
        if removed.outcome.receipt.is_some() || !removed.outcome.left_behind.is_empty() {
            return Err(stays("some of it stays."));
        }
        engine.progress.line(Line::Info(format!(
            "{label} and {} use the same settings, so the setup of {} was removed first.",
            other.label, other.label
        )));
    }
    let timings = &engine.options.timings;
    AppLock::acquire(
        &lock_path(engine.env, other.id),
        Duration::ZERO,
        timings.app_lock_stale,
        timings.app_lock_refresh,
    )
    .map(Some)
    .map_err(|_| {
        format!(
            "{} uses the same settings as {label}, and another run changes its setup now. Try again when that run is done.",
            other.label
        )
    })
}

/// After the setup of the client `id` is in place: `context` forgets what
/// it remembers of the client that shares its settings, so that one of the
/// two is set up or kept, never both. Only after: a connect that fails
/// leaves a client that the person turned off as it was.
pub(super) fn forget_the_other(id: &str, engine: &Engine<'_>, context: Option<&Context>) {
    if let (Some(other), Some(context)) = (apps::shares_settings_with(id, engine.env), context) {
        removal::forget_remembered(engine.env.home(), context, other.id, RevokeWait::COMMAND);
    }
}

/// Connects a client again with the setup that is kept for it: its fresh
/// plan, for the setup's token, with no approval. `context`: the context
/// of the deployment, which may remember the client. `page_run`: a connect
/// run of the Connect page that this program took, for this client.
///
/// The app lock is taken first, and the token is read under it: of two
/// asks with one token, the deployment refuses one. The token of the fresh
/// plan is written before anything else: the one that was sent no longer
/// works. The caller says how the client ended ([`Event::ended`]).
pub(super) fn reconnect(
    engine: &Engine<'_>,
    reporter: &Reporter<'_>,
    client: &Client<'_>,
    context: Option<&Context>,
    page_run: Option<&str>,
) -> Reconnected {
    let (remote, runtime) = (reporter.remote, reporter.runtime);
    let home = engine.env.home().to_path_buf();
    let id = client.id;
    let mut session = match engine.open(client.spec.clone()) {
        Ok(session) => session,
        Err(error) => return Reconnected::Failed(error.to_string()),
    };
    let on_disk = receipt::load(&home, id).ok().flatten();
    let own = on_disk
        .as_ref()
        .filter(|receipt| is_of(receipt, remote, context) && !receipt.revoke_token.is_empty());
    let record = context.and_then(|context| remembered::load(&home, context, id));
    let kept = match (own, &record) {
        (Some(receipt), _) => Kept::Receipt(Box::new(receipt.clone())),
        (None, Some(record)) if !record.token.is_empty() => Kept::Record,
        _ => return Reconnected::FirstTime(None),
    };
    let (token, setup_id) = match (&kept, &record) {
        (Kept::Receipt(receipt), _) => (receipt.revoke_token.clone(), receipt.setup_id.clone()),
        (Kept::Record, Some(record)) => (record.token.clone(), record.setup_id.clone()),
        (Kept::Record, None) => return Reconnected::FirstTime(None),
    };
    // The setup has a new token from the moment the plan comes.
    let keep_token = |token: &str| {
        let written = match (&kept, context) {
            (Kept::Receipt(receipt), _) => Receipt {
                revoke_token: token.to_owned(),
                ..Receipt::clone(receipt)
            }
            .save(&home)
            .map_err(|error| error.to_string()),
            (Kept::Record, Some(context)) => {
                remembered::rotate(&home, context, id, &setup_id, token)
                    .map(|_| ())
                    .map_err(|error| error.to_string())
            }
            (Kept::Record, None) => Ok(()),
        };
        if let Err(error) = written {
            tracing::warn!(%error, "the new token of a setup could not be written");
        }
    };
    // The client is off this computer, and stays so: the fresh plan made
    // the deployment forget that.
    let stays_off = |token: &str| {
        if matches!(kept, Kept::Record)
            && let Err(error) = runtime.block_on(remote.report_result(token, Outcome::Disconnected))
        {
            tracing::warn!(%error, "the disconnect could not be reported");
        }
    };
    // A setup of the CLI grant: its plan follows the app's version.
    let app_version = crate::grant::marked_setup(&token)
        .and_then(|_| crate::connect::apps::version_of(id, engine.env, engine.runner));
    let (plan, from_page) = match runtime.block_on(approval::refresh(
        remote,
        &token,
        page_run,
        app_version.as_deref(),
    )) {
        Ok(Fresh::Plan { plan, from_page }) => (*plan, from_page),
        Ok(Fresh::FirstTime) => return Reconnected::FirstTime(Some(setup_id)),
        Err(PlanFetchError::Remote(error)) => return Reconnected::Failed(error.to_string()),
        Err(PlanFetchError::Refused {
            source,
            revoke_token,
        }) => {
            if let Some(token) = revoke_token {
                keep_token(&token);
                stays_off(&token);
            }
            return Reconnected::Failed(source.to_string());
        }
    };
    keep_token(&plan.revoke_token);
    if let Kept::Receipt(receipt) = &kept
        && let Err(error) = crate::connect::antigravity::keep_address(&home, receipt, &plan)
    {
        tracing::warn!(%error, "the new address of Antigravity's skills could not be kept");
    }
    // The parts the person keeps off on this computer stay off, unless this
    // run turns them on again. A Connect page click chose the parts: the
    // plan gives what it asked for, the parts turned off here included.
    // The parts chosen off for every app stay off too.
    let kept_off: Vec<Part> = match (&kept, &record) {
        _ if from_page => Vec::new(),
        (Kept::Receipt(receipt), _) => choice::with_chosen(engine.env.home(), &receipt.off),
        (Kept::Record, Some(record)) => choice::with_chosen(engine.env.home(), &record.off),
        (Kept::Record, None) => choice::off(engine.env.home()),
    };
    let mut off: Vec<Part> = kept_off
        .iter()
        .copied()
        .filter(|part| !client.turn_on.contains(part))
        .collect();
    for part in &client.turn_off {
        if !off.contains(part) {
            off.push(*part);
        }
    }
    // A part to turn on that the setup does not give needs the approval:
    // the setup changes in Archestra. It starts from the parts that are on
    // here, and the ones this run turns on.
    // The approval chooses only the parts that connect the app to
    // Archestra: a part that comes with them (the launch check) cannot be
    // asked for. An approval for the other parts may bring it; with none
    // to ask for, there is no approval to start.
    let given = plan.shown_parts();
    let carries_skills = plan.tools_carry_the_skills();
    let gives = |part: &Part| given.contains(part) || (carries_skills && *part == Part::Skills);
    let missing = |part: &&Part| !gives(part);
    let asks = client
        .turn_on
        .iter()
        .filter(missing)
        .any(|part| part.is_resource());
    if let Some(part) = client
        .turn_on
        .iter()
        .filter(missing)
        .find(|part| !asks && !part.is_resource())
    {
        stays_off(&plan.revoke_token);
        return Reconnected::Failed(format!(
            "its setup has no {}, so archestra cannot turn it on",
            part.label()
        ));
    }
    let without = |on: &dyn Fn(&Part) -> bool| -> Vec<Part> {
        Part::ALL
            .into_iter()
            .filter(|part| part.is_resource() && !on(part))
            .collect()
    };
    if client.turn_on.iter().any(|part| !gives(part)) {
        stays_off(&plan.revoke_token);
        let on =
            |part: &Part| client.turn_on.contains(part) || (gives(part) && !off.contains(part));
        return Reconnected::NeedsParts(Wanted {
            exclude: without(&on),
            off,
        });
    }
    // The shared skills are off, and they come in the plugin of the tools:
    // the kept setup cannot leave them out. Signed in, another one with none
    // is made from its choices, and takes its place.
    let skills_go = !client.as_it_was
        && carries_skills
        && off.contains(&Part::Skills)
        && !off.contains(&Part::Tools);
    let mut refused = None;
    let (plan, replaced) = if skills_go
        && crate::grant::signed_in(&home, remote.base_url()).is_some()
    {
        let exclude = without(&|part| gives(part) && !off.contains(part));
        match made_anew(engine, reporter, id, &setup_id, exclude) {
            Ok(anew) => (anew, Some(plan.revoke_token)),
            // The ask for the fresh plan ended the address of the
            // marketplace that the client has: it gets the new one.
            Err(reason) if let Kept::Receipt(receipt) = &kept => {
                off.retain(|part| *part != Part::Skills || receipt.off.contains(part));
                refused = Some(format!(
                    "its setup still has the shared skills, which are off: {reason}"
                ));
                (plan, None)
            }
            Err(reason) => {
                stays_off(&plan.revoke_token);
                return Reconnected::Refused(format!(
                    "it could not get a setup without the shared skills, which are off: {reason}"
                ));
            }
        }
    } else {
        (plan, None)
    };
    // The kept setup stays, as it was, when the client does not connect. One
    // that was made for this run goes.
    let not_connected = |token: &str| match &replaced {
        Some(kept) => {
            report_failed(&home, remote.base_url(), id, token, runtime);
            stays_off(kept);
        }
        // Never `failed`: that would revoke the setup that is kept.
        None => stays_off(token),
    };
    let plan = plan.without_parts(&off);
    engine
        .progress
        .event(&Event::started(id, client.label, plan.shown_parts(), false));
    let request = ConnectRequest {
        off,
        base_url: remote.base_url().to_owned(),
        // Beside a receipt there is no listed setup of before, only what an
        // installer left in the way of this plan.
        adopted: legacy::taken_over(id, engine.env, on_disk.is_none(), &plan, on_disk.as_ref()),
    };
    // With the plan and the lock in hand, and nothing changed yet.
    let room = match make_room(id, client.label, engine) {
        Ok(room) => room,
        Err(reason) => {
            not_connected(&plan.revoke_token);
            return Reconnected::Failed(reason);
        }
    };
    let connected = session.connect(&plan, &request);
    // Before the session ends: it takes the folder of the locks away.
    drop(room);
    if connected.is_ok() {
        forget_the_other(id, engine, context);
    }
    match connected {
        Ok(mut outcome) => {
            // No sign-in runs: the app says whether it holds one.
            if let Some(sign_in) = outcome.receipt.sign_in.clone() {
                let holds = sign_in.check.as_ref().is_some_and(|check| {
                    ask_app(engine.env, engine.runner, id, &outcome.receipt.paths, check)
                        == Some(true)
                });
                let (signed_in, state, detail) = if holds {
                    (SignedIn::Done, SignInState::Done, None)
                } else {
                    (
                        SignedIn::Skipped,
                        SignInState::Skipped,
                        Some(sign_in.how_to.clone()),
                    )
                };
                outcome.receipt.sign_in = Some(signing_in::recorded(&sign_in, &signed_in));
                if let Err(error) = outcome.receipt.save(&home) {
                    tracing::warn!(%error, "the sign-in of a setup could not be kept");
                }
                engine.progress.event(&Event::sign_in(id, state, detail));
            }
            drop(session);
            reporter.applied(&outcome.receipt);
            if let Some(context) = context
                && let Err(error) = remembered::remove(&home, context, id)
            {
                tracing::warn!(%error, "what a context remembered of a client could not be deleted");
            }
            // The kept setup, when another one took its place.
            if let Some(token) = &replaced {
                removal::revoke_or_keep(&home, remote.base_url(), id, token, RevokeWait::COMMAND);
            }
            // A setup of another deployment that this one took the place of.
            if let Some(old) = on_disk
                .as_ref()
                .filter(|old| old.setup_id != setup_id)
                .filter(|old| !old.revoke_token.is_empty())
            {
                removal::revoke_or_keep(
                    &home,
                    &old.base_url,
                    id,
                    &old.revoke_token,
                    RevokeWait::COMMAND,
                );
            }
            match refused {
                Some(reason) => Reconnected::Refused(reason),
                None => Reconnected::Connected(Box::new(Connected { plan, outcome })),
            }
        }
        // A test stopped the run as if the process had died: nothing is
        // reported, and the next run recovers.
        Err(error @ ConnectError::Stopped) => Reconnected::Failed(error.to_string()),
        Err(error) => {
            drop(session);
            not_connected(&plan.revoke_token);
            Reconnected::Failed(failure_text(&error))
        }
    }
}

/// The plan of a new setup of the client, without the parts of `exclude`:
/// the deployment makes it for this computer's sign-in, from the choices of
/// the setup `kept`. The error says why there is none.
fn made_anew(
    engine: &Engine<'_>,
    reporter: &Reporter<'_>,
    id: &str,
    kept: &str,
    exclude: Vec<Part>,
) -> Result<Plan, String> {
    let (remote, runtime) = (reporter.remote, reporter.runtime);
    let requested = RequestedApp {
        client_id: id.to_owned(),
        mode: Mode::Update,
        previous_setup_id: Some(kept.to_owned()),
        exclude: Some(exclude),
    };
    let device_name = crate::bridge::sign_in::device_name();
    let prepared = runtime
        .block_on(approval::prepare(remote, &[requested], &device_name, None))
        .map_err(|error| error.to_string())?;
    if let Some(refused) = prepared.refused.first() {
        return Err(refused.reason.clone());
    }
    let setup = prepared.setups.first().ok_or(SETUP_GONE)?;
    let app_version = crate::connect::apps::version_of(id, engine.env, engine.runner);
    match runtime.block_on(approval::refresh(
        remote,
        &crate::grant::marker(&setup.setup_id),
        None,
        app_version.as_deref(),
    )) {
        Ok(Fresh::Plan { plan, .. }) => Ok(*plan),
        Ok(Fresh::FirstTime) => Err(SETUP_GONE.to_owned()),
        Err(PlanFetchError::Remote(error)) => Err(error.to_string()),
        Err(PlanFetchError::Refused {
            source,
            revoke_token,
        }) => {
            if let Some(token) = revoke_token {
                report_failed(engine.env.home(), remote.base_url(), id, &token, runtime);
            }
            Err(source.to_string())
        }
    }
}

/// Where the setup of a reconnect is kept.
enum Kept {
    /// The client is connected: the receipt has the token.
    Receipt(Box<Receipt>),
    /// The context of the deployment remembers the client.
    Record,
}

/// The receipt is of the deployment at `remote`, whose context is
/// `context`.
/// The parts the person turned off on this computer for the app `id` of
/// this deployment: in its receipt, or in what the deployment remembers,
/// and the parts chosen off for every app.
pub(super) fn kept_off(
    home: &std::path::Path,
    remote: &Remote,
    context: Option<&Context>,
    id: &str,
) -> Vec<Part> {
    if let Some(receipt) = receipt::load(home, id)
        .ok()
        .flatten()
        .filter(|receipt| is_of(receipt, remote, context))
    {
        return choice::with_chosen(home, &receipt.off);
    }
    let kept = context
        .and_then(|context| remembered::load(home, context, id))
        .map(|record| record.off)
        .unwrap_or_default();
    choice::with_chosen(home, &kept)
}

fn is_of(receipt: &Receipt, remote: &Remote, context: Option<&Context>) -> bool {
    same_address(&receipt.base_url, remote.base_url())
        || matches!(
            (&receipt.deployment_id, context.and_then(|context| context.deployment_id.as_ref())),
            (Some(receipt), Some(context)) if receipt == context
        )
}

// ---- The trail of a run -----------------------------------------------------

/// What a run did to one client.
pub(super) enum Done {
    /// It took the client off. `kept`: the deployment at `base_url` keeps
    /// the setup, so the client can be connected again from it.
    Off {
        app: &'static App,
        base_url: String,
        kept: bool,
    },
    /// It connected the client. `first`: with an approval of this run;
    /// before it the client had no setup at this deployment. `earlier`: the
    /// connect took the place of a setup that an earlier version made, for
    /// another deployment; nothing keeps that one.
    On {
        app: &'static App,
        first: bool,
        earlier: bool,
    },
}

/// What a run did to the clients, in order, and the contexts as they were
/// before it.
pub(super) struct Trail {
    home: PathBuf,
    before: Option<contexts::Before>,
    /// The deployment of the last connect ([`config`]) before the run.
    last_connect: Option<String>,
    pub done: Vec<Done>,
}

impl Trail {
    pub(super) fn start(home: &Path) -> Self {
        Self {
            home: home.to_path_buf(),
            before: contexts::load(home)
                .ready()
                .ok()
                .map(|contexts| contexts::Before::of(&contexts)),
            last_connect: config::base_url(home),
            done: Vec::new(),
        }
    }
}

/// How a run that the person cancelled says it, as its reason and as a
/// line of its own.
pub(super) const CANCELLED: &str = "Cancelled";

/// The start of the line of a run that took itself back whole.
pub const PUT_BACK: &str = "archestra put back what this run changed";

/// The start of the line of a run that could not take itself back whole;
/// the clients that are not as before follow it.
pub const NOT_PUT_BACK: &str = "archestra could not put everything back";

/// What came of taking a run back.
pub(super) struct Undone {
    /// The clients that are as they were before the run again.
    put_back: Vec<String>,
    /// The clients that are not, each with its state now.
    not_put_back: Vec<String>,
}

impl Undone {
    /// Of a run that changed no client before it ended.
    pub(super) fn of_nothing() -> Self {
        Self {
            put_back: Vec::new(),
            not_put_back: Vec::new(),
        }
    }

    /// A client that the run changed and that the trail cannot put back,
    /// with its state.
    pub(super) fn also_not_put_back(&mut self, line: String) {
        self.not_put_back.push(line);
    }

    /// What the run says of it.
    pub(super) fn lines(&self) -> Vec<String> {
        if self.not_put_back.is_empty() {
            return vec![format!("{PUT_BACK}: every client is as it was before.")];
        }
        let mut lines = vec![format!("{NOT_PUT_BACK}. {}", self.not_put_back.join(" "))];
        if !self.put_back.is_empty() {
            let labels: Vec<&str> = self.put_back.iter().map(String::as_str).collect();
            lines.push(format!("As before the run: {}.", names(&labels)));
        }
        lines
    }
}

/// Takes a run back, in reverse order: a client that it took off is
/// connected again from what was kept, one that it connected is
/// disconnected (for good, when the run gave it its first setup), and the
/// contexts and the MCP bridge are what they were.
pub(super) fn undo(
    engine: &Engine<'_>,
    runtime: &Runtime,
    bridge: &dyn BridgeControl,
    trail: Trail,
    terminal: &mut dyn Terminal,
) -> Undone {
    let home = trail.home.clone();
    let mut undone = Undone {
        put_back: Vec::new(),
        not_put_back: Vec::new(),
    };
    if !trail.done.is_empty() {
        terminal.say("");
        terminal.say("Putting back what this run changed.");
    }
    for done in trail.done.into_iter().rev() {
        match done {
            Done::On {
                app,
                first,
                earlier,
            } => match remove_client(
                app,
                if first { How::Forget } else { How::Keep },
                engine,
                terminal,
            ) {
                // The setup of the earlier version went with the connect.
                Some(gone) if gone.state.is_whole() && earlier => {
                    undone.not_put_back.push(format!(
                        "{} is disconnected: the run took the place of a setup that an earlier version of archestra made, and that setup cannot be put back.",
                        app.label
                    ));
                }
                Some(gone) if gone.state.is_whole() => undone.put_back.push(app.label.to_owned()),
                Some(gone) => undone.not_put_back.push(format!(
                    "{} is still connected ({}).",
                    app.label, gone.summary
                )),
                None => undone.put_back.push(app.label.to_owned()),
            },
            Done::Off {
                app, kept: false, ..
            } => undone.not_put_back.push(format!(
                "{} is disconnected: its setup was ended, so it needs a new approval.",
                app.label
            )),
            Done::Off {
                app,
                base_url,
                kept: true,
            } => {
                terminal.say("");
                terminal.say(app.label);
                match put_on_again(engine, runtime, app, &base_url) {
                    Ok(()) => {
                        engine
                            .progress
                            .event(&Event::ended(app.id, AppState::Connected, None));
                        undone.put_back.push(app.label.to_owned());
                    }
                    Err(reason) => {
                        engine.progress.event(&Event::ended(
                            app.id,
                            AppState::Failed,
                            Some(reason.clone()),
                        ));
                        undone
                            .not_put_back
                            .push(format!("{} is disconnected ({reason}).", app.label));
                    }
                }
            }
        }
    }
    if let Some(before) = &trail.before {
        match contexts::restore(&home, before, bridge) {
            Ok(warnings) => {
                for warning in warnings {
                    terminal.warn(&warning);
                }
            }
            Err(error) => undone
                .not_put_back
                .push(format!("The deployments are not as before ({error}).")),
        }
    }
    // A run that takes the last client off forgets the deployment of the
    // last connect. It is kept again, as long as a client is connected.
    if let Some(address) = &trail.last_connect {
        if let Err(error) = config::save(&home, address) {
            tracing::warn!(%error, "the deployment of the last connect could not be kept");
        }
        config::forget_when_unused(&home);
    }
    undone
}

/// Says that the person cancelled the run, before the run takes itself
/// back.
pub(super) fn say_cancelled(terminal: &mut dyn Terminal) {
    terminal.say("");
    terminal.say(&format!("{CANCELLED}."));
}

/// Says what came of taking a run back, in the last lines of the run: the
/// tray icon reads them ([`PUT_BACK`], [`NOT_PUT_BACK`]).
pub(super) fn say_undone(terminal: &mut dyn Terminal, undone: &Undone) {
    terminal.say("");
    for line in undone.lines() {
        terminal.say(&line);
    }
}

/// Ends a run that the person cancelled: it says so, takes back what it
/// did, and says what came of that. A run that changed nothing says that
/// every client is as it was before.
pub(super) fn end_cancelled(
    engine: &Engine<'_>,
    runtime: &Runtime,
    bridge: &dyn BridgeControl,
    trail: Trail,
    terminal: &mut dyn Terminal,
) -> Exit {
    say_cancelled(terminal);
    let undone = undo(engine, runtime, bridge, trail, terminal);
    say_undone(terminal, &undone);
    Exit::Failed
}

/// Connects a client that a run took off again, from what its deployment
/// keeps.
fn put_on_again(
    engine: &Engine<'_>,
    runtime: &Runtime,
    app: &'static App,
    base_url: &str,
) -> Result<(), String> {
    let home = engine.env.home();
    let remote = Remote::new(base_url)
        .map_err(|error| error.to_string())?
        .with_home(home);
    let contexts = contexts::load(home)
        .ready()
        .map_err(|error| error.to_string())?;
    let context = contexts.by_address(base_url);
    let details = runtime
        .block_on(manifest::fetch(&remote))
        .is_ok_and(|manifest| manifest.takes_result_details());
    let reporter = Reporter {
        remote: &remote,
        runtime,
        details: Cell::new(details),
    };
    let client = Client {
        as_it_was: true,
        ..Client::of(app)
    };
    match reconnect(engine, &reporter, &client, context, None) {
        Reconnected::Connected(_) => Ok(()),
        Reconnected::FirstTime(_) | Reconnected::NeedsParts(_) => {
            Err("its deployment no longer gives its setup".to_owned())
        }
        Reconnected::Refused(reason) | Reconnected::Failed(reason) => Err(reason),
    }
}

// ---- The release line ---------------------------------------------------------

/// A run that makes the deployment at `remote` the current context goes on
/// only where this program switches to it: a deployment of the program's
/// release line or of an older one ([`line`]). The current context is no
/// switch. `manifest`: what the deployment says now; with none, what its
/// context last heard. Nothing changed yet: the refusal says so.
pub(super) fn admit(home: &Path, remote: &Remote, manifest: Option<&Manifest>) -> Result<(), Stop> {
    let contexts::Loaded::Ready(mut contexts) = contexts::load(home) else {
        return Ok(());
    };
    // A deployment that serves this very program gives it its line, the
    // current one too.
    if let Some(manifest) = manifest
        && line::note(&mut contexts, manifest)
        && let Err(error) = contexts::save(home, &contexts)
    {
        tracing::warn!(%error, "the release line of the program could not be saved");
    }
    let target = contexts
        .by_address(remote.base_url())
        .or_else(|| {
            manifest
                .and_then(|manifest| manifest.deployment_id.as_deref())
                .and_then(|id| contexts.by_deployment(id))
        })
        .cloned();
    // A profile added the context while its deployment did not answer: the
    // first answer must come from the deployment that the profile names.
    if let (Some(target), Some(manifest)) = (&target, manifest)
        && target.unanswered
        && let (Some(named), Some(answered)) = (
            target.deployment_id.as_deref(),
            manifest.deployment_id.as_deref(),
        )
        && named != answered
    {
        return Err(failed(format!(
            "The Archestra at {} is not the one that the profile of `{}` names. Nothing was changed.",
            contexts::host_of(remote.base_url()),
            target.name
        )));
    }
    if target.is_some() && target.as_ref().map(|target| &target.id) == contexts.current.as_ref() {
        return Ok(());
    }
    let verdict = match manifest {
        Some(manifest) => line::check(&contexts, manifest.platform_version.as_deref()),
        None => line::check(
            &contexts,
            target
                .as_ref()
                .and_then(|target| target.platform_version.as_deref()),
        ),
    };
    verdict.map_err(|newer| {
        let (name, update) = match &target {
            Some(target) => (
                target.name.clone(),
                format!("--context {}", shell_word(&target.name)),
            ),
            None => (
                contexts::host_of(remote.base_url()),
                format!("--url {}", shell_word(remote.base_url())),
            ),
        };
        failed(line::refusal(&name, &update, &newer))
    })
}

// ---- A deployment as the connected one -----------------------------------------

/// One client that a deployment connected again.
pub(super) struct Moved {
    pub app: &'static App,
    pub end: Reconnected,
}

/// What [`make_connected`] did.
#[derive(Default)]
pub(super) struct Made {
    /// The deployment was the connected one, and no client was connected
    /// elsewhere: nothing changed.
    pub already: bool,
    /// The clients that came off another deployment: the label, and the
    /// name of that deployment.
    pub off: Vec<(String, String)>,
    /// The clients that the deployment remembered, and how each ended. No
    /// one of them failed.
    pub on: Vec<Moved>,
    /// The clients that the deployment remembers and that stay
    /// disconnected, each with why.
    pub left: Vec<(String, String)>,
    /// The MCP bridge of the deployment before stopped, and this one has
    /// no link.
    pub bridge_stopped: bool,
}

/// Makes the deployment at `remote` the connected one:
///
/// 1. every client that is connected to another deployment comes off, kept
///    by its own deployment;
/// 2. the deployment is the current context, and connected; the MCP bridge
///    follows it;
/// 3. every client that the deployment remembers is connected again.
///
/// `manifest`: what the deployment says now; `None` only where it
/// remembers no client. Each step is written to `trail`. `Err`: a client
/// failed, or the person asked the run to cancel ([`CANCELLED`]); the
/// caller takes the run back ([`undo`]).
///
/// A deployment that has no context yet, on a computer with no current
/// one, changes nothing here: its first connect makes its context.
pub(super) fn make_connected(
    engine: &Engine<'_>,
    bridge: &dyn BridgeControl,
    reporter: &Reporter<'_>,
    manifest: Option<&Manifest>,
    trail: &mut Trail,
    terminal: &mut dyn Terminal,
) -> Result<Made, String> {
    let home = engine.env.home().to_path_buf();
    let remote = reporter.remote;
    let mut made = Made::default();
    // A file of a newer program is left alone: the run goes on for its
    // clients, and moves nothing.
    let contexts::Loaded::Ready(mut contexts) = contexts::load(&home) else {
        made.already = true;
        return Ok(made);
    };
    let known = contexts
        .by_address(remote.base_url())
        .or_else(|| {
            manifest
                .and_then(|manifest| manifest.deployment_id.as_deref())
                .and_then(|id| contexts.by_deployment(id))
        })
        .map(|context| context.id.clone());
    let elsewhere: Vec<(&'static App, String)> = contexts::connected_apps(&home)
        .into_iter()
        .filter_map(|(app, receipt)| {
            let of = contexts::context_of(&contexts, &receipt);
            if known.is_some() && of.map(|of| &of.id) == known.as_ref() {
                return None;
            }
            if of.is_none() && is_of(&receipt, remote, None) {
                return None;
            }
            let shown = of.map_or_else(
                || contexts::host_of(&receipt.base_url),
                |of| of.name.clone(),
            );
            Some((app, shown))
        })
        .collect();
    if known.is_none() && elsewhere.is_empty() && contexts.current().is_none() {
        made.already = true;
        return Ok(made);
    }
    let is_connected = known.is_some()
        && contexts
            .connected()
            .is_some_and(|connected| Some(&connected.id) == known.as_ref());
    if is_connected && elsewhere.is_empty() {
        made.already = true;
        return Ok(made);
    }

    // 1. The clients of the other deployments.
    let cancel = &engine.options.cancel;
    for (app, shown) in elsewhere {
        if cancel.is_requested() {
            return Err(CANCELLED.to_owned());
        }
        let Some(gone) = remove_client(app, How::Keep, engine, terminal) else {
            continue;
        };
        match gone.state {
            Gone::Whole { kept } => {
                trail.done.push(Done::Off {
                    app,
                    base_url: gone.base_url,
                    kept,
                });
                made.off.push((app.label.to_owned(), shown));
            }
            Gone::Partly | Gone::Failed => {
                return Err(format!(
                    "{} could not be disconnected from `{shown}`: {}",
                    app.label, gone.summary
                ));
            }
        }
    }

    // The address of the last connect names no deployment that is
    // connected any more.
    config::forget_when_unused(&home);

    // 2. The context, and the MCP bridge. A cancel comes first: the switch
    // would start the MCP bridge only for the take-back to stop it.
    if cancel.is_requested() {
        return Err(CANCELLED.to_owned());
    }
    let id = match known {
        Some(id) => id,
        None => contexts.add(remote.base_url(), None),
    };
    if let Some(manifest) = manifest
        && contexts
            .by_id(&id)
            .is_some_and(|context| same_address(&context.base_url, remote.base_url()))
    {
        contexts::fill_from(&mut contexts, &id, manifest);
    }
    let switched = contexts::switch(
        &home,
        &mut contexts,
        &id,
        bridge,
        contexts::BridgeStart::Connect,
    )
    .map_err(|error| error.to_string())?;
    for warning in &switched.warnings {
        terminal.warn(warning);
    }
    made.bridge_stopped = switched.bridge_stopped;
    let Some(context) = contexts.by_id(&id).cloned() else {
        return Ok(made);
    };

    // 3. The clients that it remembers.
    for (app, _) in remembered::of_context(&home, &context) {
        if cancel.is_requested() {
            return Err(CANCELLED.to_owned());
        }
        let Some(manifest) = manifest else {
            made.left.push((
                app.label.to_owned(),
                "its deployment did not answer".to_owned(),
            ));
            continue;
        };
        if !manifest.setup_refresh {
            // A deployment that gives no fresh plan: nothing is kept there.
            removal::forget_remembered(&home, &context, app.id, RevokeWait::COMMAND);
            continue;
        }
        let offered = manifest
            .app(app.id)
            .filter(|offered| offered.enabled && offered.has_plan);
        let Some(offered) = offered else {
            made.left.push((
                app.label.to_owned(),
                format!("`{}` does not offer it any more", context.name),
            ));
            continue;
        };
        if !offered.is_found(engine.env, engine.runner) || !app.installed(engine.env, engine.runner)
        {
            made.left.push((
                app.label.to_owned(),
                "it is not found on this computer".to_owned(),
            ));
            continue;
        }
        if offered.needs_newer_program().is_some() {
            made.left.push((
                app.label.to_owned(),
                "its setup needs a newer archestra".to_owned(),
            ));
            continue;
        }
        // An app of the desktop is found by its app, and its setup runs a
        // command (ChatGPT runs Codex).
        if app.desktop.is_some() && !app.command_found(engine.env, engine.runner) {
            made.left.push((
                app.label.to_owned(),
                "its setup runs Codex, which is not found on this computer".to_owned(),
            ));
            continue;
        }
        terminal.say("");
        terminal.say(app.label);
        let end = reconnect(engine, reporter, &Client::of(app), Some(&context), None);
        match &end {
            Reconnected::Connected(_) => {
                engine
                    .progress
                    .event(&Event::ended(app.id, AppState::Connected, None));
                trail.done.push(Done::On {
                    app,
                    first: false,
                    earlier: false,
                });
            }
            Reconnected::FirstTime(_) | Reconnected::NeedsParts(_) => {}
            // One client that the deployment refuses does not keep the
            // others from it.
            Reconnected::Refused(reason) => {
                engine.progress.event(&Event::ended(
                    app.id,
                    AppState::Unchanged,
                    Some(reason.clone()),
                ));
            }
            Reconnected::Failed(reason) => {
                engine.progress.event(&Event::ended(
                    app.id,
                    AppState::Failed,
                    Some(reason.clone()),
                ));
                return Err(format!("{} could not be connected: {reason}", app.label));
            }
        }
        made.on.push(Moved { app, end });
    }
    Ok(made)
}

/// What the summary of a run says of such a client, after its name.
pub(super) fn needs_approval_line(id: &str) -> String {
    format!("needs your approval again: run `archestra connect {id}`")
}

/// Says that a client of a run stays as it is, and needs the approval.
pub(super) fn say_needs_approval(engine: &Engine<'_>, id: &str, label: &str) {
    engine.progress.event(&Event::ended(
        id,
        AppState::Unchanged,
        Some(needs_approval(label)),
    ));
}

/// The lines of what [`make_connected`] did to the clients: one per client.
pub(super) fn made_summary(made: &Made) -> Vec<(String, String)> {
    let mut summary: Vec<(String, String)> = made
        .off
        .iter()
        .map(|(label, from)| (label.clone(), format!("disconnected from `{from}`")))
        .collect();
    for moved in &made.on {
        let label = moved.app.label;
        summary.push((
            label.to_owned(),
            match &moved.end {
                Reconnected::Connected(connected) if connected.signed_in() => {
                    "connected".to_owned()
                }
                Reconnected::Connected(_) => "connected, sign-in needed".to_owned(),
                Reconnected::FirstTime(_) | Reconnected::NeedsParts(_) => {
                    needs_approval_line(moved.app.id)
                }
                Reconnected::Refused(reason) => format!("stays disconnected: {reason}"),
                Reconnected::Failed(reason) => format!("failed: {reason}"),
            },
        ));
    }
    for (label, why) in &made.left {
        summary.push((label.clone(), format!("stays disconnected: {why}")));
    }
    summary
}

// ---- `archestra context connect`, `use` and `disconnect` -----------------------

/// `archestra context connect [<name>]` and `archestra context use <name>`:
/// the deployment is the connected one, with the clients that it
/// remembers. `name`: `None` is the current context.
///
/// The person can cancel the run (`--cancel-on-stdin`): it stops before
/// its next client, or after its last one, and takes back what it did.
pub fn connect_context(name: Option<&str>, host: &mut Host<'_>) -> Exit {
    let exit = match connect_deployment(name, host) {
        // A deployment that signs this computer in: every app on it
        // connects with the sign-in, or the sign-in comes first. That
        // connect links the MCP bridge when it can; the hint comes after it,
        // when the bridge is still not linked.
        Ok((Exit::Done, Some(target), bridge_stopped)) => {
            host.terminal.say("");
            let exit = super::connecting::connect_within(
                &ConnectArgs {
                    context: Some(target.clone()),
                    all: true,
                    yes: true,
                    ..ConnectArgs::default()
                },
                host,
            );
            if bridge_stopped && !connected_bridge_linked(host.env.home()) {
                host.terminal.say("");
                host.terminal.say(&bridge_stopped_line(&target));
            }
            exit
        }
        Ok((exit, _, _)) => exit,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            stop.exit
        }
    };
    host.progress.event(&Event::End { code: exit.code() });
    exit
}

/// The connected context has a linked MCP bridge.
fn connected_bridge_linked(home: &Path) -> bool {
    contexts::load(home).ready().ok().is_some_and(|contexts| {
        contexts
            .connected()
            .is_some_and(|connected| connected.is_linked(home))
    })
}

/// What a connect says of an MCP bridge that the switch stopped and that is
/// not linked to the deployment `name`.
fn bridge_stopped_line(name: &str) -> String {
    format!(
        "The MCP bridge is not linked to `{name}`, so it is stopped. `archestra bridge start` links it."
    )
}

/// Connects the deployment and the apps it remembers. With it, the name of
/// the context when the deployment signs this computer in, so that the
/// other apps connect with the sign-in too, and whether the switch stopped
/// an MCP bridge that is not linked to it: [`connect_context`] says so
/// after that connect, which may link it.
fn connect_deployment(
    name: Option<&str>,
    host: &mut Host<'_>,
) -> Result<(Exit, Option<String>, bool), Stop> {
    let engine = Engine {
        env: host.env,
        runner: host.runner,
        progress: host.progress,
        options: host.options.clone(),
    };
    let bridge = host.system.bridge();
    let terminal: &mut dyn Terminal = &mut *host.terminal;
    let home = host.env.home().to_path_buf();
    let target = named_or_current(&home, name)?;
    let runtime = runtime()?;
    runtime.block_on(pending::send_all(&home));
    recover_interrupted(&engine, &runtime, terminal);
    let remote = Remote::new(&target.base_url)
        .map_err(|error| usage(error.to_string()))?
        .with_home(&home);
    // Before anything changes: a deployment that remembers clients and
    // does not answer connects nothing. One that remembers none connects
    // with no answer too: the switch to it needs no network.
    let remembers = !remembered::of_context(&home, &target).is_empty();
    let manifest = match runtime.block_on(manifest::fetch(&remote)) {
        Ok(manifest) => Some(manifest),
        Err(error) if remembers => {
            return Err(failed(format!("{error}. Nothing was changed.")));
        }
        Err(_) => None,
    };
    admit(&home, &remote, manifest.as_ref())?;
    if let Some(needed) = manifest
        .as_ref()
        .filter(|_| remembers)
        .and_then(Manifest::needs_newer_program)
    {
        return Err(failed(format!(
            "`{}` needs archestra {needed} or newer; this is {PROGRAM_VERSION}. Run `archestra update`, then try again. Nothing was changed.",
            target.name
        )));
    }
    let reporter = Reporter {
        remote: &remote,
        runtime: &runtime,
        details: Cell::new(
            manifest
                .as_ref()
                .is_some_and(Manifest::takes_result_details),
        ),
    };
    let mut trail = Trail::start(&home);
    let cancel = engine.options.cancel.clone();
    let made = match make_connected(
        &engine,
        bridge,
        &reporter,
        manifest.as_ref(),
        &mut trail,
        terminal,
    ) {
        // The person cancelled, in the middle or after the last client:
        // the run takes back what it did, as `connect --all` does.
        _ if cancel.is_requested() => {
            return Ok((
                end_cancelled(&engine, &runtime, bridge, trail, terminal),
                None,
                false,
            ));
        }
        Ok(made) => made,
        Err(reason) => {
            let undone = undo(&engine, &runtime, bridge, trail, terminal);
            terminal.say("");
            terminal.warn(&format!("{reason}."));
            for line in undone.lines() {
                terminal.say(&line);
            }
            return Ok((Exit::Failed, None, false));
        }
    };
    let signs_in = manifest
        .as_ref()
        .filter(|manifest| manifest.cli_grant)
        .map(|_| target.name.clone());
    let (name, address) = (&target.name, &target.base_url);
    if made.already {
        terminal.say(&format!("`{name}` (`{address}`) is connected already."));
        return Ok((Exit::Done, signs_in, false));
    }
    for moved in &made.on {
        if matches!(moved.end, Reconnected::FirstTime(_)) {
            say_needs_approval(&engine, moved.app.id, moved.app.label);
        }
    }
    let summary = made_summary(&made);
    if !summary.is_empty() {
        terminal.say("");
        for line in columns(&summary) {
            terminal.say(&line);
        }
        terminal.say("");
    }
    terminal.say(&format!(
        "Connected to `{name}` (`{address}`). Commands use it from now on."
    ));
    // With a connect of the apps after it, that connect may link the MCP
    // bridge: the hint waits for its end.
    if made.bridge_stopped && signs_in.is_none() {
        terminal.say(&bridge_stopped_line(name));
    }
    let bridge_stopped = made.bridge_stopped;
    Ok((Exit::Done, signs_in, bridge_stopped))
}

/// `archestra context disconnect [<name>]`: every client of the connected
/// deployment comes off this computer, kept by the deployment; its MCP
/// bridge stops, and the context remembers that it ran. The context stays
/// the current one, disconnected.
///
/// The person can cancel the run (`--cancel-on-stdin`): it stops before its
/// next client, or before the context is marked disconnected, and connects
/// again the clients that it took off.
pub fn disconnect_context(name: Option<&str>, host: &mut Host<'_>) -> Exit {
    let exit = match disconnect_deployment(name, host) {
        Ok(exit) => exit,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            stop.exit
        }
    };
    host.progress.event(&Event::End { code: exit.code() });
    exit
}

fn disconnect_deployment(name: Option<&str>, host: &mut Host<'_>) -> Result<Exit, Stop> {
    let engine = Engine {
        env: host.env,
        runner: host.runner,
        progress: host.progress,
        options: host.options.clone(),
    };
    let bridge = host.system.bridge();
    let terminal: &mut dyn Terminal = &mut *host.terminal;
    let home = host.env.home().to_path_buf();
    let target = named_or_current(&home, name)?;
    let mut contexts = contexts::load(&home).ready().map_err(stop_of)?;
    let is_connected = contexts
        .connected()
        .is_some_and(|connected| connected.id == target.id);
    if !is_connected {
        terminal.say(&format!("`{}` is disconnected already.", target.name));
        return Ok(Exit::Done);
    }
    let runtime = runtime()?;
    runtime.block_on(pending::send_all(&home));
    recover_interrupted(&engine, &runtime, terminal);
    let clients: Vec<&'static App> = contexts::connected_apps(&home)
        .into_iter()
        .filter(|(_, receipt)| {
            contexts::context_of(&contexts, receipt).is_some_and(|of| of.id == target.id)
        })
        .map(|(app, _)| app)
        .collect();
    let mut trail = Trail::start(&home);
    let cancel = engine.options.cancel.clone();
    let mut summary = Vec::new();
    let mut notes = Vec::new();
    let mut failure = None;
    for app in clients {
        if cancel.is_requested() {
            break;
        }
        let Some(gone) = remove_client(app, How::Keep, &engine, terminal) else {
            continue;
        };
        notes.extend(gone.notes);
        if let Gone::Whole { kept } = gone.state {
            trail.done.push(Done::Off {
                app,
                base_url: gone.base_url,
                kept,
            });
            summary.push((app.label.to_owned(), gone.summary));
        } else {
            failure = Some(format!(
                "{} could not be disconnected: {}",
                app.label, gone.summary
            ));
            break;
        }
    }
    // The contexts must take the change too: else the clients come back.
    // A cancel comes before that, and puts the clients back.
    let marked = match failure {
        Some(reason) => Err(reason),
        None if cancel.is_requested() => {
            return Ok(end_cancelled(&engine, &runtime, bridge, trail, terminal));
        }
        None => contexts::mark_disconnected(&home, &mut contexts, bridge)
            .map_err(|error| error.to_string()),
    };
    let warnings = match marked {
        Ok(warnings) => warnings,
        Err(reason) => {
            let undone = undo(&engine, &runtime, bridge, trail, terminal);
            terminal.say("");
            terminal.warn(&format!("{}.", reason.trim_end_matches('.')));
            for line in undone.lines() {
                terminal.say(&line);
            }
            return Ok(Exit::Failed);
        }
    };
    config::forget_when_unused(&home);
    for warning in warnings {
        terminal.warn(&warning);
    }
    if !summary.is_empty() {
        terminal.say("");
        for line in columns(&summary) {
            terminal.say(&line);
        }
    }
    if !notes.is_empty() {
        terminal.say("");
    }
    for note in notes {
        terminal.say(&note);
    }
    terminal.say("");
    terminal.say(&format!(
        "Disconnected from `{}`. `archestra context connect` connects it again, with the clients that were connected.",
        target.name
    ));
    Ok(Exit::Done)
}

/// The context that a person named, else the current one.
fn named_or_current(home: &Path, name: Option<&str>) -> Result<Context, Stop> {
    let contexts = contexts::load(home).ready().map_err(stop_of)?;
    match name {
        Some(name) => contexts::by_name(&contexts, name).cloned().map_err(stop_of),
        None => contexts::current_of(&contexts).cloned().map_err(stop_of),
    }
}
