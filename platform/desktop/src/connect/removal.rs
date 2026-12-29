//! Takes an app's setup off this computer: what `archestra disconnect
//! <app>` does for one app, and what the startup check does when a person
//! disconnects there. The engine undoes the receipt; this module adds what
//! is around it.
//!
//! A disconnect keeps the setup ([`disconnect_app`]) where the deployment
//! gives a setup's fresh plan for its token (`setupRefresh` in its
//! manifest): the app's files go back to what they were, the context of
//! the deployment remembers the client with the setup's id and token
//! ([`super::remembered`]), and the deployment hears that the setup is off
//! this computer. No sign-out of the app runs, and nothing is revoked: the
//! client connects again with no approval, and with the sign-in the app
//! still holds.
//!
//! What ends a setup for good ([`forget_app`], [`forget_remembered`]), and
//! every disconnect for a deployment of before:
//!
//! - first, the app's sign-out from the MCP gateway, with the command the
//!   receipt keeps ([`super::sign_out`]): it runs while the app still finds
//!   the gateway in its settings. One that fails does not stop the removal;
//!   [`Removed::sign_out_note`] says why;
//! - the revoke of the setup, with the token of the receipt. When the
//!   deployment does not answer, the token waits in [`super::pending`].
//!
//! Both kinds remove the files the startup check keeps for the app outside
//! the receipt (the managed instructions and the time of the last
//! marketplace refresh).
//!
//! Call it from plain code, not from inside an async task: the calls to the
//! deployment run on a small runtime of their own.

use std::path::Path;
use std::time::Duration;

use thiserror::Error;

use super::apps;
use super::manifest::{self, ManifestError};
use super::pending::{self, PendingRevoke};
use super::plan::{AppSpec, Part};
use super::progress::Line;
use super::receipt::{self, Receipt};
use super::remembered::{self, Remembered};
use super::remote::{Outcome, Remote, RemoteError};
use super::sign_out::{self, SignOut, SignedOut};
use super::transaction::{AppSession, DisconnectError, DisconnectOutcome, Engine, SessionError};
use super::undo::{Undo, UndoEntry};
use crate::contexts::{self, Context};
use crate::layout;
use crate::startup_check::descriptor;

/// What a person still does by hand after the LLM proxy of a Bedrock setup
/// of Claude Code is disconnected: the setup took its own keys out of
/// Claude Code's settings, and a key the person set in their shell stays
/// there.
#[cfg(not(windows))]
pub const BEDROCK_NOTE: &str =
    "If you exported AWS_BEARER_TOKEN_BEDROCK in your shell profile, remove it there too.";
#[cfg(windows)]
pub const BEDROCK_NOTE: &str =
    "If you set AWS_BEARER_TOKEN_BEDROCK in your environment, remove it there too.";

/// The key a Bedrock setup of Claude Code sets in the `env` of
/// `settings.json`; no other setup sets it.
const BEDROCK_SWITCH: &str = "CLAUDE_CODE_USE_BEDROCK";

/// Do these entries of a setup hold the LLM proxy of a Bedrock setup?
pub fn proxy_is_bedrock(entries: &[UndoEntry]) -> bool {
    entries.iter().any(|entry| {
        entry.part == Some(Part::Proxy)
            && matches!(&entry.undo, Undo::JsonKey(key)
                if key.at.len() == 2 && key.at[0] == "env" && key.at[1] == BEDROCK_SWITCH)
    })
}

#[derive(Debug, Error)]
pub enum RemovalError {
    #[error(transparent)]
    Session(#[from] SessionError),
    #[error(transparent)]
    Disconnect(#[from] DisconnectError),
    #[error("archestra could not keep the setup for a later connect: {0}. Nothing was changed.")]
    Keep(#[source] std::io::Error),
}

/// What became of the setup in Archestra.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Revoke {
    /// Revoked now.
    Revoked,
    /// The deployment did not answer. The next `archestra connect` or
    /// `archestra disconnect` sends the revoke again.
    Waiting,
    /// Nothing to revoke: a setup from before receipts has no token, and a
    /// setup of which a part stays is still in use.
    Nothing,
}

/// A removal that is done.
#[derive(Debug)]
pub struct Removed {
    pub outcome: DisconnectOutcome,
    pub revoke: Revoke,
    /// The deployment the setup belonged to. Empty for a setup from before
    /// receipts.
    pub base_url: String,
    /// How the app's sign-out from the MCP gateway ended. `None`: none ran
    /// (the setup keeps no sign-out command, its Tools part stays, or the
    /// setup is kept).
    pub signed_out: Option<SignedOut>,
    /// The setup is kept: the context of its deployment remembers the
    /// client, and nothing was revoked.
    pub kept: bool,
}

impl Removed {
    /// What a person should know when the sign-out failed: the app may
    /// still hold its sign-in, and why.
    pub fn sign_out_note(&self, label: &str) -> Option<String> {
        match &self.signed_out {
            Some(SignedOut::Failed(reason)) => Some(sign_out::still_signed_in(label, reason)),
            _ => None,
        }
    }
}

/// How long the calls of a removal may take: the revoke, and the app's
/// sign-out.
#[derive(Debug, Clone, Copy)]
pub struct RevokeWait {
    pub connect: Duration,
    pub request: Duration,
    /// The app's sign-out from the MCP gateway.
    pub sign_out: Duration,
}

impl RevokeWait {
    /// For `archestra disconnect`: a person waits for the result.
    pub const COMMAND: Self = Self {
        connect: Duration::from_secs(5),
        request: Duration::from_secs(20),
        sign_out: sign_out::SIGN_OUT_LIMIT,
    };
    /// For the startup check: the app starts right after.
    pub const LAUNCH: Self = Self {
        connect: Duration::from_secs(2),
        request: Duration::from_secs(4),
        sign_out: Duration::from_secs(10),
    };
}

/// Disconnects `app`: its whole setup comes off this computer. Where the
/// deployment gives a setup's fresh plan for its token, the setup is kept
/// and the context of the deployment remembers the client; elsewhere, and
/// for a setup from before receipts, it is the removal for good of
/// [`forget_app`]. `adopted`: the entries of a setup from before receipts,
/// used when the app has no receipt. `taking_off` runs right before the
/// setup comes off (the events of the parts of `archestra disconnect`).
pub fn disconnect_app(
    engine: &Engine<'_>,
    app: AppSpec,
    adopted: Option<Vec<UndoEntry>>,
    wait: RevokeWait,
    taking_off: &mut dyn FnMut(),
) -> Result<Removed, RemovalError> {
    let keeper = keeper_for(engine.env.home(), &app.client_id, wait);
    disconnect_with(engine, app, adopted, wait, keeper, taking_off)
}

/// [`disconnect_app`], for a caller that asked who keeps the setup
/// ([`keeper_for`]) before: it says so in what it shows first. `keeper`:
/// `None` is the removal for good.
pub fn disconnect_with(
    engine: &Engine<'_>,
    app: AppSpec,
    adopted: Option<Vec<UndoEntry>>,
    wait: RevokeWait,
    keeper: Option<Keeper>,
    taking_off: &mut dyn FnMut(),
) -> Result<Removed, RemovalError> {
    let home = engine.env.home().to_path_buf();
    let mut session = engine.open(app)?;
    let id = session.app().client_id.clone();
    let before = receipt::load(&home, &id).ok().flatten();
    // The answer was for the setup as it was then.
    let keeper = keeper.filter(|keeper| {
        before
            .as_ref()
            .is_some_and(|receipt| receipt.setup_id == keeper.setup_id)
    });
    let (Some(receipt), Some(keeper)) = (&before, keeper) else {
        let (outcome, signed_out) = take_off(
            engine,
            &mut session,
            before.as_ref(),
            adopted,
            Some(wait.sign_out),
            taking_off,
        )?;
        drop(session);
        // For good: the Claude subscription that Claude Desktop's setup
        // kept for a connect again goes too.
        if let Some(receipt) = &before {
            super::desktop::secret::forget(&home, &id, &receipt.base_url);
        }
        return Ok(finish(&home, &id, before, outcome, wait, signed_out));
    };
    // First, so that a run that dies in between loses nothing: beside a
    // receipt of the same setup the file says nothing.
    remembered::save(&home, &keeper.context, &Remembered::of(receipt))
        .map_err(RemovalError::Keep)?;
    taking_off();
    remove_launch_files(&home, &id, None);
    let outcome = match session.disconnect(None) {
        Ok(outcome) => outcome,
        Err(error) => {
            let _ = remembered::remove(&home, &keeper.context, &id);
            return Err(error.into());
        }
    };
    drop(session);
    let whole = outcome.receipt.is_none() && outcome.left_behind.is_empty();
    if whole {
        if keeper.answered {
            report_disconnected(&receipt.base_url, &receipt.revoke_token, wait);
        }
    } else {
        // The receipt stays with what was left behind, and the token in it.
        let _ = remembered::remove(&home, &keeper.context, &id);
    }
    Ok(Removed {
        outcome,
        revoke: Revoke::Nothing,
        base_url: receipt.base_url.clone(),
        signed_out: None,
        kept: whole,
    })
}

/// Ends the setup of `app` for good: the app is signed out of the MCP
/// gateway, its whole setup comes off this computer, and the setup is
/// revoked in Archestra. What the contexts remember of the app is not its
/// matter ([`forget_remembered`]). `adopted` and `taking_off`: as for
/// [`disconnect_app`]; `taking_off` runs after the sign-out.
pub fn forget_app(
    engine: &Engine<'_>,
    app: AppSpec,
    adopted: Option<Vec<UndoEntry>>,
    wait: RevokeWait,
    taking_off: &mut dyn FnMut(),
) -> Result<Removed, RemovalError> {
    disconnect_with(engine, app, adopted, wait, None, taking_off)
}

/// Nothing that a setup kept for the deployment at `base_url` stays in the
/// store of this computer: the sign-in to the deployment ends, its context
/// goes, or the program is uninstalled. A connect of Claude Desktop that
/// did not end can have kept the person's Claude subscription with no
/// receipt and no remembered setup to name it, so this asks for neither.
/// A Claude Desktop that is still connected to the deployment (its
/// disconnect did not work) keeps what it reads: its helper would have
/// nothing to print.
pub fn forget_what_was_kept_for(home: &Path, base_url: &str) {
    let origin = super::remote::origin_of(base_url);
    let still_connected = receipt::load(home, super::desktop::CLIENT_ID)
        .ok()
        .flatten()
        .is_some_and(|receipt| super::remote::origin_of(&receipt.base_url) == origin);
    if !still_connected {
        super::desktop::secret::forget(home, super::desktop::CLIENT_ID, base_url);
    }
}

/// A context forgets a client for good: the setup that it remembers is
/// revoked in Archestra, and its file goes. `None`: it remembered none.
/// The app is not signed out: with its setup off this computer, the app
/// has no gateway to sign out of, and its sign-in stays where the app
/// keeps it, unused.
pub fn forget_remembered(
    home: &Path,
    context: &Context,
    client_id: &str,
    wait: RevokeWait,
) -> Option<Revoke> {
    let remembered = remembered::load(home, context, client_id)?;
    // A client that is connected with the same setup: its receipt has the
    // token of now, and its removal revokes.
    let connected = receipt::load(home, client_id)
        .ok()
        .flatten()
        .is_some_and(|receipt| receipt.setup_id == remembered.setup_id);
    let revoke = if connected || remembered.token.is_empty() {
        Revoke::Nothing
    } else {
        revoke_or_keep(
            home,
            &remembered.base_url,
            client_id,
            &remembered.token,
            wait,
        )
    };
    if let Err(error) = remembered::remove(home, context, client_id) {
        tracing::warn!(%error, "what a context remembers of a client could not be deleted");
    }
    // The Claude subscription that Claude Desktop's setup kept for a
    // connect again goes with it, unless the client is connected to the
    // same deployment now: a new setup took the place of the remembered
    // one, and uses that sign-in.
    let in_use = receipt::load(home, client_id)
        .ok()
        .flatten()
        .is_some_and(|receipt| {
            super::remote::origin_of(&receipt.base_url)
                == super::remote::origin_of(&remembered.base_url)
        });
    if !in_use {
        super::desktop::secret::forget(home, client_id, &remembered.base_url);
    }
    Some(revoke)
}

/// The context that keeps the setup of a receipt, when its deployment
/// gives a setup's fresh plan for its token.
#[derive(Debug)]
pub struct Keeper {
    context: Context,
    /// The setup that the answer is for.
    setup_id: String,
    /// The deployment said so now. Else it did not answer, and its context
    /// says what it said at the last connect.
    answered: bool,
}

/// Who keeps the setup of the app when it comes off this computer. `None`:
/// nobody; a disconnect ends the setup, and signs the app out first.
pub fn keeper_for(home: &Path, client_id: &str, wait: RevokeWait) -> Option<Keeper> {
    let receipt = receipt::load(home, client_id).ok().flatten()?;
    keeper_of(home, &receipt, wait)
}

/// Who keeps the setup of `receipt` when it comes off this computer.
/// `None`: nobody; the disconnect ends the setup (a deployment of before,
/// a setup with no token, or contexts that cannot be written).
fn keeper_of(home: &Path, receipt: &Receipt, wait: RevokeWait) -> Option<Keeper> {
    if receipt.revoke_token.is_empty() || receipt.base_url.is_empty() {
        return None;
    }
    let mut contexts = contexts::load(home).ready().ok()?;
    let (id, added) = match contexts::context_of(&contexts, receipt) {
        Some(context) => (context.id.clone(), false),
        None => (contexts.add(&receipt.base_url, None), true),
    };
    let said_before = contexts.by_id(&id)?.setup_refresh;
    let (keeps, answered) = match setup_refresh_of(&receipt.base_url, wait) {
        Some(keeps) => (keeps, true),
        None => (said_before, false),
    };
    if !keeps {
        return None;
    }
    if let Some(context) = contexts.by_id_mut(&id) {
        context.setup_refresh = true;
    }
    // The folder of a context is named by its id: the file must name it.
    if added || !contexts.is_stored() || !said_before {
        contexts::save(home, &contexts).ok()?;
    }
    Some(Keeper {
        context: contexts.by_id(&id)?.clone(),
        setup_id: receipt.setup_id.clone(),
        answered,
    })
}

/// Does the deployment keep the setup of a client that is disconnected
/// here? `None`: it did not answer.
fn setup_refresh_of(base_url: &str, wait: RevokeWait) -> Option<bool> {
    let remote = Remote::with_timeouts(base_url, wait.connect, wait.request).ok()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    match runtime.block_on(manifest::fetch(&remote)) {
        Ok(manifest) => Some(manifest.setup_refresh),
        Err(ManifestError::Remote(RemoteError::NoAnswer { .. })) => None,
        // A deployment of before, or one that this program is too old for.
        Err(_) => Some(false),
    }
}

/// Tells the deployment that a setup is off this computer, and kept. With
/// no answer nothing is lost: the next fresh plan of the setup says that
/// it is connected again.
pub fn report_disconnected(base_url: &str, token: &str, wait: RevokeWait) -> bool {
    let sent = Remote::with_timeouts(base_url, wait.connect, wait.request)
        .ok()
        .and_then(|remote| {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            runtime
                .block_on(remote.report_result(token, Outcome::Disconnected))
                .map_err(|error| {
                    tracing::warn!(%error, "the disconnect could not be reported");
                })
                .ok()
        });
    sent.is_some()
}

/// What [`disconnect_app`] does on this computer, with no revoke, no
/// network and no sign-out (no command of the app): the setup comes off,
/// and its receipt says nothing to anyone. For `archestra dev undo`, which
/// tests run with no deployment.
#[cfg(feature = "dev-commands")]
pub fn disconnect_offline(
    engine: &Engine<'_>,
    app: AppSpec,
    adopted: Option<Vec<UndoEntry>>,
) -> Result<DisconnectOutcome, RemovalError> {
    let home = engine.env.home().to_path_buf();
    let mut session = engine.open(app)?;
    let before = receipt::load(&home, &session.app().client_id)
        .ok()
        .flatten();
    take_off(
        engine,
        &mut session,
        before.as_ref(),
        adopted,
        None,
        &mut || {},
    )
    .map(|(outcome, _)| outcome)
}

/// Takes the whole setup off this computer, under the lock of `session`.
/// `sign_out`: the time limit of the app's sign-out, which runs first;
/// `None`: none runs. What the engine did, and how the sign-out ended.
fn take_off(
    engine: &Engine<'_>,
    session: &mut AppSession<'_, '_>,
    before: Option<&Receipt>,
    adopted: Option<Vec<UndoEntry>>,
    sign_out: Option<Duration>,
    taking_off: &mut dyn FnMut(),
) -> Result<(DisconnectOutcome, Option<SignedOut>), RemovalError> {
    let home = engine.env.home().to_path_buf();
    let id = session.app().client_id.clone();
    let signed_out = sign_out.and_then(|limit| sign_out_of(engine, &id, before, limit));
    taking_off();
    // First, so that the engine finds the folder of the descriptor empty
    // and removes it. A disconnect that fails puts the receipt's files
    // back; the startup check then fetches the instructions again.
    remove_launch_files(&home, &id, None);
    let outcome = session.disconnect(adopted)?;
    Ok((outcome, signed_out))
}

/// Signs the app out of the MCP gateway with the command its receipt
/// keeps, under the app lock and while the setup is still there: the app
/// finds its sign-in by the name and the address of the server in its
/// settings. `None`: no receipt, or one with no sign-out command (a setup
/// of an earlier program); nothing runs.
fn sign_out_of(
    engine: &Engine<'_>,
    client_id: &str,
    receipt: Option<&Receipt>,
    limit: Duration,
) -> Option<SignedOut> {
    let receipt = receipt?;
    let sign_in = receipt.sign_in.as_ref()?;
    sign_in.sign_out_argv()?;
    let label = apps::find(client_id).map_or(client_id, |app| app.label);
    engine.progress.line(Line::Say(format!(
        "Signing {label} out of the MCP gateway."
    )));
    SignOut {
        env: engine.env,
        runner: engine.runner,
        progress: engine.progress,
        limit,
    }
    .run(client_id, &receipt.paths, sign_in)
}

/// Removes some parts of the setup (for example only the LLM proxy) and
/// keeps the others. When no part that connects the app to Archestra is
/// left, the rest of the setup goes too: a startup check with nothing to
/// check serves nobody. When the Tools part goes, the app is signed out of
/// the MCP gateway first.
pub fn disconnect_parts(
    engine: &Engine<'_>,
    app: AppSpec,
    parts: &[Part],
    wait: RevokeWait,
) -> Result<Removed, RemovalError> {
    let home = engine.env.home().to_path_buf();
    let mut session = engine.open(app)?;
    let id = session.app().client_id.clone();
    let before = receipt::load(&home, &id).ok().flatten();
    let tools_go = parts.contains(&Part::Tools)
        && before
            .as_ref()
            .is_some_and(|receipt| connected_parts(receipt).any(|part| part == Part::Tools));
    let signed_out = if tools_go {
        sign_out_of(engine, &id, before.as_ref(), wait.sign_out)
    } else {
        None
    };
    let mut outcome = session.disconnect_parts(parts)?;
    let serves_nothing = outcome
        .receipt
        .as_ref()
        .is_some_and(|receipt| connected_parts(receipt).all(|part| !part.is_resource()));
    if serves_nothing && outcome.left_behind.is_empty() {
        remove_launch_files(&home, &id, None);
        let rest = session.disconnect(None)?;
        outcome.left_alone.extend(rest.left_alone);
        outcome = DisconnectOutcome {
            left_alone: outcome.left_alone,
            longest_lock_hold: outcome.longest_lock_hold.max(rest.longest_lock_hold),
            ..rest
        };
    } else if let Some(receipt) = &outcome.receipt {
        remove_launch_files(&home, &id, Some(receipt));
    } else {
        remove_launch_files(&home, &id, None);
    }
    drop(session);
    Ok(finish(&home, &id, before, outcome, wait, signed_out))
}

/// The parts the receipt still holds.
pub fn connected_parts(receipt: &Receipt) -> impl Iterator<Item = Part> + '_ {
    receipt.undo.iter().filter_map(|entry| entry.part)
}

fn finish(
    home: &Path,
    client_id: &str,
    before: Option<Receipt>,
    outcome: DisconnectOutcome,
    wait: RevokeWait,
    signed_out: Option<SignedOut>,
) -> Removed {
    let base_url = before.map(|receipt| receipt.base_url).unwrap_or_default();
    let revoke = match outcome.revoke_token.as_deref() {
        Some(token) if !token.is_empty() && !base_url.is_empty() => {
            revoke_or_keep(home, &base_url, client_id, token, wait)
        }
        _ => Revoke::Nothing,
    };
    Removed {
        outcome,
        revoke,
        base_url,
        signed_out,
        kept: false,
    }
}

/// Sends the revoke. A deployment that does not answer keeps nothing from
/// the disconnect: the token then waits for the next run.
pub fn revoke_or_keep(
    home: &Path,
    base_url: &str,
    client_id: &str,
    token: &str,
    wait: RevokeWait,
) -> Revoke {
    let sent = Remote::with_timeouts(base_url, wait.connect, wait.request)
        .map(|remote| remote.with_home(home))
        .ok()
        .and_then(|remote| {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .ok()?;
            runtime.block_on(remote.revoke(token)).ok()
        });
    if sent.is_some() {
        return Revoke::Revoked;
    }
    let kept = pending::add(
        home,
        PendingRevoke {
            base_url: base_url.to_owned(),
            client_id: client_id.to_owned(),
            token: token.to_owned(),
            since: crate::bridge::timestamp::format(std::time::SystemTime::now()),
        },
    );
    if let Err(error) = kept {
        tracing::warn!(%error, "the revoke could not be kept for a later run");
    }
    Revoke::Waiting
}

/// Deletes the startup check's own files of the app that no connected part
/// needs any more. `receipt`: what stays connected; `None`: nothing.
fn remove_launch_files(home: &Path, client_id: &str, receipt: Option<&Receipt>) {
    let has =
        |part: Part| receipt.is_some_and(|receipt| connected_parts(receipt).any(|p| p == part));
    let archestra_dir = layout::archestra_dir(home);
    // The managed instructions belong to the gateway.
    if !has(Part::Tools) {
        let _ = std::fs::remove_file(descriptor::prompt_path(&archestra_dir, client_id));
    }
    // The refresh is for the marketplace of the skills and plugins.
    if !has(Part::Skills) && !has(Part::Plugins) {
        let _ = std::fs::remove_file(descriptor::refresh_stamp_path(&archestra_dir, client_id));
    }
}
