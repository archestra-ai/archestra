//! One app, all or nothing (contract §8): the app lock, connect (apply,
//! commit, the removal of what the new plan no longer has, rollback),
//! disconnect (all of an app, or some of its parts), and the recovery of a
//! run that did not finish.
//!
//! [`Engine::open`] takes the app lock and recovers an earlier run first.
//! The caller then redeems its ticket (network, not here) and hands the
//! plan to [`AppSession::connect`].

use std::cell::{Cell, RefCell};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use thiserror::Error;

use super::command::{CommandEnv, CommandRunner};
use super::earlier::{Earlier, Group};
use super::edit::{EditCx, StepError};
use super::events::{Event, PartState};
use super::journal::{
    self, Journal, JournalEntry, JournalError, JournalMode, JournalState, JournalWriter,
};
use super::lock::{AppLock, LockError, LockStats};
use super::paths::{Base, CLAUDE_CONFIG_DIR, CODEX_HOME, Environment, Paths};
use super::plan::{Action, AppSpec, PROGRAM_VERSION, Part, Plan, PlanError};
use super::progress::{Line, Progress, Quiet};
use super::receipt::{
    self, PART_DONE, PART_NEEDS_STEP, PartStatus, RECEIPT_FORMAT, Receipt, ReceiptError,
    SIGN_IN_NEEDED, SignInStatus,
};
use super::steps::{self, StepCx};
use super::undo::{self, LeftAlone, Mode, Order, Target, Undo, UndoCx, UndoEntry};
use super::{Options, Stop, StopAt, files, running_sessions};
use crate::layout;

/// The app whose open sessions follow its settings file.
const CLAUDE_CODE: &str = "claude-code";

/// What a run needs from its caller.
pub struct Engine<'a> {
    pub env: &'a Environment,
    pub runner: &'a dyn CommandRunner,
    pub progress: &'a dyn Progress,
    pub options: Options,
}

/// What a connect needs besides the plan.
#[derive(Debug, Clone, Default)]
pub struct ConnectRequest {
    /// The deployment this run talks to: the plan must name it.
    pub base_url: String,
    /// The entries of a setup from before receipts, in the shape of a
    /// receipt's. They count as the old receipt when the app has none.
    pub adopted: Vec<UndoEntry>,
    /// The parts of the setup that the person keeps off on this computer.
    /// The plan comes without their steps ([`Plan::without_parts`]); the
    /// receipt records them, so that the next fresh plan leaves them out
    /// too.
    pub off: Vec<Part>,
}

/// A connect that committed.
#[derive(Debug)]
pub struct ConnectOutcome {
    pub receipt: Receipt,
    /// Parts of the earlier setup that the new plan no longer has, and that
    /// someone changed since: left as they are.
    pub left_alone: Vec<LeftAlone>,
    /// Parts of the earlier setup that could not be removed: the receipt
    /// keeps them, and the next run tries again.
    pub kept: Vec<UndoEntry>,
    /// The steps that failed with a warning (`onFailure`), in plan order:
    /// the setup is in place without them, and the person does them by
    /// hand.
    pub warned: Vec<Warned>,
    /// The longest time one file lock was held.
    pub longest_lock_hold: Duration,
}

/// A step that failed with a warning, and the run went on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Warned {
    pub step: String,
    pub part: Option<Part>,
    /// The warning of the plan: what failed, and what to do by hand.
    pub text: String,
}

/// What a rollback did.
#[derive(Debug, Clone, Default)]
pub struct Rollback {
    pub left_alone: Vec<LeftAlone>,
    /// What could not be put back. The journal keeps it (`undo_failed`),
    /// and the next run tries again.
    pub not_put_back: Vec<String>,
    /// Changes that stay in place of what was there, each a sentence that
    /// says what stays (a marketplace whose earlier source could not be
    /// registered again keeps the source of the run; a new file that another
    /// program made while the run changed the one from before).
    pub kept: Vec<String>,
}

impl Rollback {
    /// Everything was put back exactly as it was.
    pub fn is_complete(&self) -> bool {
        self.not_put_back.is_empty() && self.left_alone.is_empty() && self.kept.is_empty()
    }
}

/// A disconnect that is done.
#[derive(Debug)]
pub struct DisconnectOutcome {
    /// Values the setup wrote that someone changed since: left as they are.
    pub left_alone: Vec<LeftAlone>,
    /// The app's own commands that could not be undone: the receipt keeps
    /// them ("App removed, setup left behind"), and the next disconnect
    /// tries again.
    pub left_behind: Vec<UndoEntry>,
    /// The receipt that stays: other parts, or what was left behind.
    /// `None`: the receipt is deleted.
    pub receipt: Option<Receipt>,
    /// The token that revokes the setup in Archestra, when the whole app was
    /// disconnected.
    pub revoke_token: Option<String>,
    pub longest_lock_hold: Duration,
}

/// What the recovery of an earlier run did.
#[derive(Debug)]
pub struct Recovery {
    pub mode: JournalMode,
    /// The deployment the earlier run talked to.
    pub base_url: String,
    pub setup_id: Option<String>,
    /// Report the earlier connect as `failed` with this token.
    pub revoke_token: Option<String>,
    pub rollback: Rollback,
    /// The earlier run had committed: only its journal was left.
    pub committed: bool,
}

#[derive(Debug, Error)]
pub enum SessionError {
    #[error("another archestra run is working on {0}. Wait for it to finish, then try again.")]
    Busy(String),
    #[error("\"{0}\" is not a name archestra can keep files for")]
    BadClientId(String),
    #[error("archestra could not take the lock of {app}: {source}")]
    Lock { app: String, source: io::Error },
    #[error("archestra could not read the journal of an earlier run on {app}: {source}")]
    Journal { app: String, source: io::Error },
    /// The journal of an earlier run is of a newer format, or cannot be
    /// read: nothing is changed until it can be.
    #[error(transparent)]
    JournalFile(JournalError),
}

#[derive(Debug, Error)]
pub enum ConnectError {
    #[error(transparent)]
    Refused(#[from] PlanError),
    #[error(transparent)]
    Receipt(#[from] ReceiptError),
    #[error("Install git, or untick skills and plugins on the approval page. Nothing was changed.")]
    GitMissing { revoke_token: String },
    #[error(
        "Claude Code is connected with the config folder {}, and this terminal uses {}. archestra supports one Claude Code config folder per computer: set CLAUDE_CONFIG_DIR to {} or run `archestra disconnect` first. Nothing was changed.",
        connected.display(), current.display(), connected.display()
    )]
    OtherConfigFolder {
        connected: PathBuf,
        current: PathBuf,
    },
    #[error(
        "{app} still has changes of an earlier run that archestra could not put back ({}). archestra tries again at its next run.",
        not_put_back.join("; ")
    )]
    Pending {
        app: String,
        not_put_back: Vec<String>,
    },
    #[error("{message}")]
    Failed {
        step: String,
        message: String,
        /// Boxed: it keeps the error small.
        rollback: Box<Rollback>,
        revoke_token: String,
    },
    #[error("archestra could not write the journal of {app}: {source}. Nothing was changed.")]
    Journal { app: String, source: io::Error },
    /// A test stopped the run as if the process had died.
    #[error("the run stopped on purpose (a test)")]
    Stopped,
}

impl ConnectError {
    /// The token to report the run as `failed` with, when the plan came.
    pub fn revoke_token(&self) -> Option<&str> {
        match self {
            Self::GitMissing { revoke_token } | Self::Failed { revoke_token, .. } => {
                Some(revoke_token)
            }
            _ => None,
        }
    }
}

#[derive(Debug, Error)]
pub enum DisconnectError {
    #[error("{app} is not connected by archestra on this computer.")]
    NotConnected { app: String },
    #[error(transparent)]
    Receipt(#[from] ReceiptError),
    #[error(
        "{app} still has changes of an earlier run that archestra could not put back ({}). archestra tries again at its next run.",
        not_put_back.join("; ")
    )]
    Pending {
        app: String,
        not_put_back: Vec<String>,
    },
    #[error("{message}")]
    Failed { message: String, put_back: Rollback },
    #[error("archestra could not write the journal of {app}: {source}. Nothing was changed.")]
    Journal { app: String, source: io::Error },
}

/// An app that this run holds the lock of.
pub struct AppSession<'s, 'a> {
    engine: &'s Engine<'a>,
    app: AppSpec,
    lock: Option<AppLock>,
    recovered: Option<Recovery>,
    /// The app that a setup closes ([`super::desktop::app`]) was closed by
    /// this run, and opens again at its end.
    closed: Cell<bool>,
}

impl<'a> Engine<'a> {
    /// Takes the app lock and recovers an earlier run of the app that did
    /// not finish.
    pub fn open(&self, app: AppSpec) -> Result<AppSession<'_, 'a>, SessionError> {
        let id = &app.client_id;
        let valid = !id.is_empty()
            && !id.starts_with('.')
            && id
                .chars()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || "-_.".contains(c));
        if !valid {
            return Err(SessionError::BadClientId(id.clone()));
        }
        let timings = &self.options.timings;
        let lock = AppLock::acquire(
            &lock_path(self.env, id),
            timings.app_lock_wait,
            timings.app_lock_stale,
            timings.app_lock_refresh,
        )
        .map_err(|error| match error {
            LockError::Busy(_) => SessionError::Busy(id.clone()),
            LockError::Io { source, .. } => SessionError::Lock {
                app: id.clone(),
                source,
            },
        })?;
        let mut session = AppSession {
            engine: self,
            app,
            lock: Some(lock),
            recovered: None,
            closed: Cell::new(false),
        };
        session.recovered = session.recover()?;
        // What an earlier version left of a setup from before receipts, and
        // that keeps the app from starting, goes before the run reads the
        // app's files.
        super::leftover::sweep_locked(self, &session.app, timings.edit_lock_wait);
        Ok(session)
    }
}

/// The app lock of `client_id`.
pub(crate) fn lock_path(env: &Environment, client_id: &str) -> PathBuf {
    layout::connect_dir(env.home())
        .join("locks")
        .join(format!("{client_id}.lock"))
}

fn now() -> String {
    crate::bridge::timestamp::format(SystemTime::now())
}

/// What the commands of the setup of app `client_id` start with: its home
/// folder, Claude Code's config folder and Codex's, and the `PATH` of the
/// environment, after the folder of a command that the app carries
/// ([`super::apps::command_path`]).
pub(crate) fn command_env(env: &Environment, paths: &Paths, client_id: &str) -> CommandEnv {
    let mut set = Vec::new();
    let mut remove = Vec::new();
    if let Some(home) = paths.home() {
        let name = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
        set.push((name.to_owned(), home.as_os_str().to_owned()));
    }
    match paths.claude_config_dir_variable() {
        Some(Some(dir)) => set.push((CLAUDE_CONFIG_DIR.to_owned(), dir.into_os_string())),
        Some(None) => remove.push(CLAUDE_CONFIG_DIR.to_owned()),
        None => match env.var(CLAUDE_CONFIG_DIR) {
            Some(value) => set.push((CLAUDE_CONFIG_DIR.to_owned(), value.to_owned())),
            None => remove.push(CLAUDE_CONFIG_DIR.to_owned()),
        },
    }
    match paths.codex_home_variable() {
        Some(Some(dir)) => set.push((CODEX_HOME.to_owned(), dir.into_os_string())),
        Some(None) => remove.push(CODEX_HOME.to_owned()),
        None => {
            if let Some(value) = env.var(CODEX_HOME) {
                set.push((CODEX_HOME.to_owned(), value.to_owned()));
            }
        }
    }
    CommandEnv {
        path: super::apps::command_path(client_id, env),
        pathext: env.var("PATHEXT").map(ToOwned::to_owned),
        set,
        remove,
    }
}

/// The step at `index`, when its part needs a step by hand after it: a
/// note that says so, or a command or a plugin of Antigravity that failed
/// with a warning. One that failed so keeps no change of this run, so no entry of its slot has
/// a state to put back. `going`: the entries of the setup of before that
/// the run still takes out.
fn warned_at(
    plan: &Plan,
    index: usize,
    writer: &JournalWriter<'_>,
    env: &Environment,
    going: &[UndoEntry],
) -> Option<Warned> {
    let step = plan.steps.get(index)?;
    // A local server that Claude Desktop does not read in the mode that
    // the person keeps it in.
    if let Action::ClaudeDesktopLocalGateway(_) = &step.action {
        return super::desktop::local_gateway::not_read(env, going).map(|text| Warned {
            step: step.id.clone(),
            part: step.part,
            text,
        });
    }
    // A note that leaves its part to the person: the part needs that step.
    if let Action::Note(note) = &step.action {
        return note.by_hand.then(|| Warned {
            step: step.id.clone(),
            part: step.part,
            text: note.text.clone(),
        });
    }
    // A marketplace that Claude Desktop does not take as it is served.
    if let Action::ClaudeDesktopMarketplace(marketplace) = &step.action {
        return super::desktop::marketplace::needs_https(marketplace).map(|text| Warned {
            step: step.id.clone(),
            part: step.part,
            text,
        });
    }
    let on_failure = match &step.action {
        Action::Command(command) => &command.on_failure,
        Action::AntigravityPlugin(plugin) => &plugin.on_failure,
        _ => return None,
    };
    if !writer
        .slot(index)
        .iter()
        .all(|entry| entry.before.is_none())
    {
        return None;
    }
    on_failure.as_ref().map(|failure| Warned {
        step: step.id.clone(),
        part: step.part,
        text: failure.warn.clone(),
    })
}

/// The parts of a setup that committed, for its receipt: each done, or
/// needing a step by hand with the warnings of its steps.
pub fn part_statuses(plan: &Plan, warned: &[Warned]) -> Vec<PartStatus> {
    plan.shown_parts()
        .into_iter()
        .map(|part| {
            let texts: Vec<&str> = warned
                .iter()
                .filter(|warning| warning.part == Some(part))
                .map(|warning| warning.text.trim())
                .collect();
            let (state, detail) = if texts.is_empty() {
                (PART_DONE, plan.detail_of(part))
            } else {
                (PART_NEEDS_STEP, Some(texts.join(" ")))
            };
            PartStatus {
                part: part.name().to_owned(),
                label: part.label().to_owned(),
                state: state.to_owned(),
                detail,
            }
        })
        .collect()
}

/// No test stop: the `before_change` of undos.
fn go_on() -> Result<(), StepError> {
    Ok(())
}

/// Everything the steps and undos of one run share.
struct RunCx<'r, 'a> {
    engine: &'r Engine<'a>,
    app: &'r AppSpec,
    paths: Paths,
    command_env: CommandEnv,
    stats: Arc<LockStats>,
    /// What the edits of the run could not put back at its name
    /// ([`EditCx::set_aside`]).
    set_aside: RefCell<Vec<String>>,
    /// What names the setup of the run, and where an earlier one is.
    earlier: Earlier,
    antigravity: super::antigravity::Shared,
}

impl<'r, 'a> RunCx<'r, 'a> {
    fn new(engine: &'r Engine<'a>, app: &'r AppSpec, paths: Paths) -> Self {
        let command_env = command_env(engine.env, &paths, &app.client_id);
        Self {
            engine,
            app,
            paths,
            command_env,
            stats: Arc::default(),
            set_aside: RefCell::default(),
            earlier: Earlier::default(),
            antigravity: super::antigravity::Shared::default(),
        }
    }

    fn edit_cx<'c>(&'c self, before_change: &'c dyn Fn() -> Result<(), StepError>) -> EditCx<'c> {
        EditCx {
            timings: &self.engine.options.timings,
            hooks: &self.engine.options.hooks,
            stats: &self.stats,
            progress: self.engine.progress,
            set_aside: &self.set_aside,
            journal: Some((self.engine.env.home(), &self.app.client_id)),
            before_change,
        }
    }

    fn step_cx<'c>(
        &'c self,
        old: &'c [UndoEntry],
        before_change: &'c dyn Fn() -> Result<(), StepError>,
    ) -> StepCx<'c> {
        StepCx {
            edit: self.edit_cx(before_change),
            paths: &self.paths,
            env: self.engine.env,
            runner: self.engine.runner,
            progress: self.engine.progress,
            command_env: &self.command_env,
            app: self.app,
            old,
            again: &[],
            earlier: &self.earlier,
            desktop: self.engine.options.desktop.services(),
            antigravity: &self.antigravity,
            cancel: &self.engine.options.cancel,
            unattended: self.engine.options.unattended,
        }
    }

    fn undo_cx(&self) -> UndoCx<'_> {
        UndoCx {
            edit: self.edit_cx(&go_on),
            env: self.engine.env,
            paths: &self.paths,
            runner: self.engine.runner,
            progress: self.engine.progress,
            command_env: &self.command_env,
            app_command: &self.app.command,
            client_id: &self.app.client_id,
        }
    }
}

impl AppSession<'_, '_> {
    /// What the recovery of an earlier run did, when there was one.
    pub fn recovered(&self) -> Option<&Recovery> {
        self.recovered.as_ref()
    }

    pub fn app(&self) -> &AppSpec {
        &self.app
    }

    fn home(&self) -> &std::path::Path {
        self.engine.env.home()
    }

    /// The environment that the app's own folders are found in. The system
    /// starts an app of the desktop (ChatGPT, Claude Desktop), not a shell:
    /// a `CODEX_HOME` or a `CLAUDE_CONFIG_DIR` of the shell that runs this
    /// program is not the app's, which reads Codex's and Claude Code's own
    /// folders in the home folder.
    fn env_of_the_app(&self) -> Environment {
        let env = self.engine.env.clone();
        match super::apps::find(&self.app.client_id) {
            // The same folder as [`super::apps::settings_folder`].
            Some(app) if app.desktop.is_some() => {
                env.without(CODEX_HOME).without(CLAUDE_CONFIG_DIR)
            }
            _ => env,
        }
    }

    fn say(&self, line: Line) {
        self.engine.progress.line(line);
    }

    /// The not-put-back list of a journal that is still there.
    fn pending(&self) -> Option<Vec<String>> {
        let journal = journal::load(self.home(), &self.app.client_id).ok()??;
        Some(
            journal
                .entries
                .iter()
                .filter_map(JournalEntry::name)
                .collect(),
        )
    }

    fn recover(&self) -> Result<Option<Recovery>, SessionError> {
        let home = self.home();
        let id = &self.app.client_id;
        let io_error = |source| SessionError::Journal {
            app: id.clone(),
            source,
        };
        let loaded = journal::load(home, id).map_err(|error| match error {
            JournalError::Io { source, .. } => io_error(source),
            other => SessionError::JournalFile(other),
        })?;
        let Some(mut journal) = loaded else {
            return Ok(None);
        };
        remove_dead_temporaries(home, id, &journal);
        let mut recovery = Recovery {
            mode: journal.mode,
            base_url: journal.base_url.clone(),
            setup_id: journal.setup_id.clone(),
            revoke_token: None,
            rollback: Rollback::default(),
            committed: false,
        };
        let committed = journal.mode == JournalMode::Connect
            && journal.commit.is_some()
            && std::fs::read(receipt::receipt_path(home, id))
                .ok()
                .map(|bytes| files::bytes_hash(&bytes))
                == journal.commit;
        if committed {
            journal::remove(home, id).map_err(io_error)?;
            recovery.committed = true;
            return Ok(Some(recovery));
        }
        // An app that reads its settings only at its start is closed while
        // they are put back, as for a setup: the person may have opened it
        // since the run that did not finish. One that stays open keeps the
        // journal: the run of this session then says that the earlier
        // changes wait, and the next run tries again. A run that stopped
        // before it changed a file of the app closes nothing.
        let befores = journal
            .entries
            .iter()
            .filter_map(|entry| entry.before.as_ref());
        if self.in_the_apps_settings(befores, &journal.paths)
            && let Err(error) = self.close_app()
        {
            self.say(Line::Warn(format!(
                "An earlier archestra run on {id} did not finish, and what it changed cannot be put back now: {error}."
            )));
            return Ok(None);
        }
        self.say(Line::Info(format!(
            "An earlier archestra run on {id} did not finish. archestra puts back what it changed."
        )));
        let run = RunCx::new(self.engine, &self.app, journal.paths.clone());
        recovery.rollback = self.roll_back(&run, &mut journal);
        // Open again now: this session may make no run of its own.
        self.open_app();
        if journal.mode == JournalMode::Connect {
            recovery.revoke_token = journal.revoke_token.clone();
        }
        Ok(Some(recovery))
    }

    /// Replays the `before` entries of a journal: a connect's backwards,
    /// the put-back entries of a disconnect forwards (the disconnect took
    /// the receipt's entries out last first). Entries that are undone leave
    /// the journal file; when none is left the file goes, else it stays
    /// with the state `undo_failed`.
    fn roll_back(&self, run: &RunCx<'_, '_>, journal: &mut Journal) -> Rollback {
        let home = self.home();
        let entries = journal.entries.clone();
        let with_before: Vec<usize> = (0..entries.len())
            .filter(|&index| entries[index].before.is_some())
            .collect();
        let befores: Vec<UndoEntry> = with_before
            .iter()
            .filter_map(|&index| entries[index].before.clone())
            .collect();
        let mut undone: Vec<bool> = entries.iter().map(|entry| entry.before.is_none()).collect();
        let cx = run.undo_cx();
        let order = match journal.mode {
            JournalMode::Connect => Order::Backwards,
            JournalMode::Disconnect => Order::Forwards,
        };
        let replayed = undo::replay(
            &befores,
            Mode::Rollback,
            order,
            &cx,
            false,
            &mut |_, _| Ok(()),
            &mut |index| {
                undone[with_before[index]] = true;
                journal.entries = remaining(&entries, &undone);
                // Best effort: an entry that stays is undone again, which
                // changes nothing.
                let _ = journal.save(home);
            },
        );
        undo::tidy(&cx, &replayed.tidy);
        for item in &replayed.left_alone {
            self.say(Line::Warn(item.to_string()));
        }
        for item in &replayed.kept {
            self.say(Line::Warn(item.clone()));
        }
        let not_put_back: Vec<String> = replayed
            .failed
            .iter()
            .map(|(index, reason)| format!("{}: {reason}", befores[*index]))
            .collect();
        if not_put_back.is_empty() {
            let _ = journal::remove(home, &self.app.client_id);
        } else {
            for item in &not_put_back {
                self.say(Line::Warn(format!(
                    "Could not put back {item}. archestra tries again at its next run."
                )));
            }
            journal.state = JournalState::UndoFailed;
            journal.entries = remaining(&entries, &undone);
            let _ = journal.save(home);
        }
        // The edit that found each said so already.
        let mut kept = replayed.kept;
        kept.append(&mut run.set_aside.borrow_mut());
        Rollback {
            left_alone: replayed.left_alone,
            not_put_back,
            kept,
        }
    }

    fn checkpoint(&self, step: usize, at: StopAt) -> Result<(), StepError> {
        let hooks = &self.engine.options.hooks;
        let here = Some(Stop { step, at });
        if hooks.crash == here {
            return Err(StepError::Crashed);
        }
        if hooks.fault == here {
            return Err(StepError::Fault);
        }
        Ok(())
    }

    fn run_step(
        &self,
        index: usize,
        step: &super::plan::Step,
        run: &RunCx<'_, '_>,
        old: &[UndoEntry],
        writer: &mut JournalWriter<'_>,
        quiet: bool,
    ) -> Result<(), StepError> {
        let stopped = Cell::new(false);
        // The app is closed for a step that changes its own settings: for
        // its allow rules in Claude Code's settings it stays open.
        let in_settings = self.step_in_the_apps_settings(step);
        let before_change = || {
            if stopped.replace(true) {
                return Ok(());
            }
            self.checkpoint(index, StopAt::BeforeChange)?;
            if in_settings {
                self.close_app()
            } else {
                Ok(())
            }
        };
        let again = writer.slot(index).to_vec();
        let mut cx = run.step_cx(old, &before_change);
        cx.again = &again;
        // A part that is off: what it takes out of an earlier setup is not
        // shown as a setup.
        if quiet {
            cx.progress = &Quiet;
            cx.edit.progress = &Quiet;
        }
        steps::apply(step, &cx, &mut |entries| {
            writer
                .set(index, entries.to_vec())
                .map_err(StepError::Journal)
        })?;
        Ok(())
    }

    fn part_event(&self, part: Part, state: PartState, detail: Option<String>) {
        self.engine.progress.event(&Event::Part {
            app: self.app.client_id.clone(),
            part,
            state,
            detail,
        });
    }

    /// Runs the steps, then checks each result once more and runs a step
    /// again whose result is gone. A part is `working` from its first step
    /// on, and done (or needs a step by hand) after its last one.
    fn apply(
        &self,
        plan: &Plan,
        run: &RunCx<'_, '_>,
        old: &[UndoEntry],
        writer: &mut JournalWriter<'_>,
        quiet: &[Part],
    ) -> Result<(), (usize, StepError)> {
        let last_step_of = |part: Part| plan.steps.iter().rposition(|step| step.part == Some(part));
        // The parts that are off, whose earlier setup the run takes out:
        // nothing is said of them.
        let shown = |part: Part| !quiet.contains(&part);
        let shown_step = |step: &super::plan::Step| step.part.is_none_or(shown);
        let mut started = Vec::new();
        let mut by_hand: Vec<(Part, String)> = Vec::new();
        for (index, step) in plan.steps.iter().enumerate() {
            if let Some(part) = step.part
                && !started.contains(&part)
            {
                started.push(part);
                if shown(part) {
                    self.part_event(part, PartState::Working, None);
                }
            }
            if let Some(say) = &step.say {
                self.say(Line::Say(say.clone()));
            }
            self.run_step(index, step, run, old, writer, !shown_step(step))
                .and_then(|()| self.checkpoint(index, StopAt::AfterChange))
                .map_err(|error| (index, error))?;
            if let Some(part) = step.part {
                if let Some(warned) = warned_at(plan, index, writer, self.engine.env, old) {
                    by_hand.push((part, warned.text));
                }
                if last_step_of(part) == Some(index) && shown(part) {
                    let texts: Vec<&str> = by_hand
                        .iter()
                        .filter(|(of, _)| *of == part)
                        .map(|(_, text)| text.trim())
                        .collect();
                    if texts.is_empty() {
                        self.part_event(part, PartState::Done, plan.detail_of(part));
                    } else {
                        self.part_event(part, PartState::NeedsStep, Some(texts.join(" ")));
                    }
                }
            }
            if let Some(hook) = &self.engine.options.hooks.after_step {
                hook(index);
            }
        }
        for (index, step) in plan.steps.iter().enumerate() {
            let cx = run.step_cx(old, &go_on);
            if !steps::holds(step, writer.slot(index), &cx) {
                self.say(Line::Info(format!(
                    "The change of step \"{}\" is gone. archestra makes it again.",
                    step.id
                )));
                self.run_step(index, step, run, old, writer, !shown_step(step))
                    .map_err(|error| (index, error))?;
            }
        }
        Ok(())
    }

    /// What names the setup of `plan`, with the groups where an earlier
    /// setup that no receipt keeps is in place, and the parts that are off
    /// whose earlier setup the run takes out.
    fn earlier_setup(
        &self,
        plan: &Plan,
        old_receipt: Option<&Receipt>,
        old_entries: &[UndoEntry],
    ) -> (Earlier, Vec<Part>) {
        let mut earlier = Earlier::of(plan);
        let bases = Plan {
            steps: plan.all_steps().to_vec(),
            set_aside: None,
            ..plan.clone()
        }
        .bases();
        let mut probe = RunCx::new(
            self.engine,
            &self.app,
            Paths::resolve(
                bases,
                &self.env_of_the_app(),
                old_receipt.map(|old| &old.paths),
            ),
        );
        probe.earlier = earlier.clone();
        let cx = probe.step_cx(old_entries, &go_on);
        let found: Vec<Group> = plan
            .all_steps()
            .iter()
            .filter(|step| steps::earlier_setup_in_place(step, &cx))
            .filter_map(|step| Group::of(step.part))
            .collect();
        for group in found {
            earlier.set_found(group);
        }
        let swept = plan
            .set_aside
            .as_ref()
            .map(|aside| {
                aside
                    .off
                    .iter()
                    .copied()
                    .filter(|part| earlier.found(Some(*part)))
                    .filter(|part| aside.steps.iter().any(|step| step.part == Some(*part)))
                    .collect()
            })
            .unwrap_or_default();
        (earlier, swept)
    }

    /// Carries out a plan for the app, all or nothing.
    pub fn connect(
        &mut self,
        plan: &Plan,
        request: &ConnectRequest,
    ) -> Result<ConnectOutcome, ConnectError> {
        let sessions = self.sessions_watch();
        // A plan that no one fitted to the parts that are off has none off.
        let fitted;
        let plan = if plan.has_open_steps() {
            fitted = plan.without_parts(&[]);
            &fitted
        } else {
            plan
        };
        let outcome = self.connect_run(plan, request);
        self.open_app();
        let outcome = outcome?;
        self.settle_sessions(sessions);
        Ok(outcome)
    }

    /// Where the app of the run is, for its quit and its start.
    fn app_location<'l>(
        &self,
        home: &'l Path,
        command_env: &'l CommandEnv,
    ) -> super::desktop::Location<'l> {
        super::desktop::Location { home, command_env }
    }

    /// Whether one of `entries` is a change of the settings that the app
    /// reads only at its start: a file in one of Claude Desktop's own
    /// folders. Its allow rules in Claude Code's settings and its
    /// credential in the store are not: the app stays open for those.
    fn in_the_apps_settings<'e>(
        &self,
        entries: impl IntoIterator<Item = &'e UndoEntry>,
        paths: &Paths,
    ) -> bool {
        if self.app.client_id != super::desktop::CLIENT_ID {
            return false;
        }
        let env = self.env_of_the_app();
        let folders: Vec<std::path::PathBuf> =
            [Base::ClaudeDesktopDir, Base::ClaudeDesktopStandardDir]
                .into_iter()
                .flat_map(|base| {
                    [
                        paths.get(base).map(Path::to_path_buf),
                        Some(env.resolve(base)),
                    ]
                })
                .flatten()
                .collect();
        entries.into_iter().any(|entry| {
            entry
                .files()
                .iter()
                .any(|file| folders.iter().any(|folder| file.starts_with(folder)))
        })
    }

    /// [`Self::in_the_apps_settings`], for a step of a plan: it names a
    /// file in one of Claude Desktop's own folders.
    fn step_in_the_apps_settings(&self, step: &super::plan::Step) -> bool {
        if self.app.client_id != super::desktop::CLIENT_ID {
            return false;
        }
        // The profile step names no file: the list of profiles is its own.
        let mut found = matches!(step.action, Action::ClaudeDesktopProfile(_));
        step.action.visit_paths(&mut |path| {
            found |= matches!(
                path.base,
                Base::ClaudeDesktopDir | Base::ClaudeDesktopStandardDir
            );
        });
        found
    }

    /// Closes the app before the first change, when it is one that reads
    /// its settings only at its start (Claude Desktop) and it runs. Once a
    /// run: the app opens again at its end ([`Self::open_app`]).
    fn close_app(&self) -> Result<(), StepError> {
        if self.app.client_id != super::desktop::CLIENT_ID || self.closed.get() {
            return Ok(());
        }
        let env = self.engine.env;
        let command_env = command_env(env, &Paths::resolve([], env, None), &self.app.client_id);
        let at = self.app_location(env.home(), &command_env);
        let services = self.engine.options.desktop.services();
        if !services.is_running(&at) {
            return Ok(());
        }
        // A run that no person asked for closes no app: the person may
        // have opened it since the tray icon looked.
        if self.engine.options.unattended {
            return Err(StepError::Failed(
                "Claude Desktop is open, and no one asked for this run: its setup waits until Claude Desktop is closed. Nothing of Claude Desktop was changed".to_owned(),
            ));
        }
        self.say(Line::Say(
            "Closing Claude Desktop to change its settings".to_owned(),
        ));
        // Asked to quit: it opens again at the end of the run, also when it
        // quit too late for this run to go on.
        self.closed.set(true);
        services.quit(&at).map_err(|reason| {
            StepError::Failed(format!(
                "{}. Nothing of Claude Desktop was changed",
                reason.trim_end_matches('.')
            ))
        })
    }

    /// Opens the app again that this run closed.
    fn open_app(&self) {
        if !self.closed.replace(false) {
            return;
        }
        let env = self.engine.env;
        let command_env = command_env(env, &Paths::resolve([], env, None), &self.app.client_id);
        let at = self.app_location(env.home(), &command_env);
        self.say(Line::Say("Opening Claude Desktop again".to_owned()));
        if let Err(reason) = self.engine.options.desktop.services().open(&at) {
            self.say(Line::Warn(format!(
                "Could not open Claude Desktop again ({reason}). Open it yourself."
            )));
        }
    }

    /// The settings file of Claude Code before a run, for the sessions
    /// that are open while it changes ([`running_sessions`]). `None`:
    /// another app.
    fn sessions_watch(&self) -> Option<running_sessions::Watch> {
        if self.app.client_id != CLAUDE_CODE {
            return None;
        }
        // The folder the setup was made in, when there is one.
        let connected = receipt::load(self.home(), &self.app.client_id)
            .ok()
            .flatten()
            .and_then(|receipt| {
                receipt
                    .paths
                    .get(Base::ClaudeConfigDir)
                    .map(Path::to_path_buf)
            });
        let folder = connected.unwrap_or_else(|| self.engine.env.resolve(Base::ClaudeConfigDir));
        Some(running_sessions::Watch::of(folder.join("settings.json")))
    }

    /// After a run that did its work: the open sessions leave the LLM proxy
    /// that the run took out.
    fn settle_sessions(&self, sessions: Option<running_sessions::Watch>) {
        if let Some(sessions) = sessions {
            let left = sessions.settle(self.engine.options.timings.session_leave_wait);
            if !left.is_empty() {
                tracing::info!(
                    variables = ?left,
                    "the open Claude Code sessions leave the LLM proxy"
                );
            }
        }
    }

    fn connect_run(
        &mut self,
        plan: &Plan,
        request: &ConnectRequest,
    ) -> Result<ConnectOutcome, ConnectError> {
        let home = self.home().to_path_buf();
        let id = self.app.client_id.clone();
        if let Some(not_put_back) = self.pending() {
            return Err(ConnectError::Pending {
                app: id,
                not_put_back,
            });
        }
        plan.check(&self.app, &request.base_url)?;
        let old_receipt = receipt::load(&home, &id)?;
        // The entries of the setup of before: the receipt's, and what the
        // run takes over of a setup that no receipt holds. A receipt can be
        // there beside such a setup: its plan set nothing up in those
        // places (it only said what its parts need), so the receipt has no
        // entry for them, and the first plan that does takes them over.
        let mut old_entries = old_receipt
            .as_ref()
            .map_or_else(Vec::new, |old| old.undo.clone());
        let held: Vec<Target> = old_entries.iter().map(UndoEntry::target).collect();
        old_entries.extend(
            request
                .adopted
                .iter()
                .filter(|entry| !held.contains(&entry.target()))
                .cloned(),
        );
        let (earlier, swept) = self.earlier_setup(plan, old_receipt.as_ref(), &old_entries);
        let wide;
        let plan = if swept.is_empty() {
            plan
        } else {
            wide = with_swept(plan, &swept);
            wide.check(&self.app, &request.base_url)?;
            &wide
        };
        let bases = plan.bases();
        if bases.contains(&Base::ClaudeConfigDir)
            && let Some(connected) = old_receipt
                .as_ref()
                .and_then(|old| old.paths.get(Base::ClaudeConfigDir))
        {
            let current = self.env_of_the_app().resolve(Base::ClaudeConfigDir);
            if connected != current {
                return Err(ConnectError::OtherConfigFolder {
                    connected: connected.to_path_buf(),
                    current,
                });
            }
        }
        // The folders of the setup of before too: what the new plan no
        // longer has there goes after the commit, under the lock of its
        // folder (Claude Code's own for its settings), and a leftover that
        // waits in the new receipt is found there by the next run.
        let bases = bases.into_iter().chain(
            old_receipt
                .iter()
                .flat_map(|old| old.paths.bases())
                .collect::<Vec<_>>(),
        );
        let paths = Paths::resolve(
            bases,
            &self.env_of_the_app(),
            old_receipt.as_ref().map(|old| &old.paths),
        );
        let mut run = RunCx::new(self.engine, &self.app, paths.clone());
        run.earlier = earlier;
        // Every command of the run can make the app fetch a marketplace of
        // the plan: git keeps the credential of each out of the credential
        // helpers of the user.
        let marketplaces: Vec<&str> = plan
            .steps
            .iter()
            .filter_map(|step| match &step.action {
                Action::ClaudeCodeMarketplace(marketplace)
                | Action::CodexMarketplace(marketplace) => Some(marketplace.clone_url.as_str()),
                _ => None,
            })
            .collect();
        run.command_env =
            super::git_credentials::without_credential_store(&run.command_env, &marketplaces);
        if plan.needs_git && self.engine.runner.find("git", &run.command_env).is_none() {
            return Err(ConnectError::GitMissing {
                revoke_token: plan.revoke_token.clone(),
            });
        }
        let journal = Journal {
            format: journal::JOURNAL_FORMAT,
            client_id: id.clone(),
            mode: JournalMode::Connect,
            state: JournalState::Applying,
            started_at: now(),
            base_url: plan.base_url.clone(),
            setup_id: Some(plan.setup_id.clone()),
            revoke_token: Some(plan.revoke_token.clone()),
            paths: paths.clone(),
            commit: None,
            entries: Vec::new(),
        };
        let mut writer =
            JournalWriter::start(&home, journal, plan.steps.len()).map_err(|source| {
                ConnectError::Journal {
                    app: id.clone(),
                    source,
                }
            })?;

        let applied = self.apply(plan, &run, &old_entries, &mut writer, &swept);
        // A command that failed with a warning keeps no change of this run:
        // no entry of its slot has a state to put back.
        let warned_now = |writer: &JournalWriter<'_>, going: &[UndoEntry]| -> Vec<Warned> {
            (0..plan.steps.len())
                .filter_map(|index| warned_at(plan, index, writer, self.engine.env, going))
                .filter(|warned| warned.part.is_none_or(|part| !swept.contains(&part)))
                .collect()
        };
        let mut warned = warned_now(&writer, &old_entries);
        let slots = writer.entries();
        // What the run took over of a part that is off goes with the
        // leftovers, once the new setup is in place.
        let (mut entries, swept_entries): (Vec<UndoEntry>, Vec<UndoEntry>) = slots
            .iter()
            .filter_map(|slot| slot.entry.clone())
            .partition(|entry| entry.part.is_none_or(|part| !swept.contains(&part)));
        // Entries of the earlier setup that a step settled in place are
        // done with, as are those the new entries take over.
        let settled: Vec<UndoEntry> = slots
            .iter()
            .filter_map(|slot| slot.settled.clone())
            .collect();
        let taken: Vec<Target> = entries
            .iter()
            .chain(&swept_entries)
            .chain(&settled)
            .map(UndoEntry::target)
            .collect();
        let mut leftovers: Vec<UndoEntry> = old_entries
            .iter()
            .filter(|entry| !taken.contains(&entry.target()))
            .cloned()
            .collect();
        for gone in leftovers.iter().chain(&settled) {
            take_over_made(gone, &mut entries);
        }
        for gone in &mut leftovers {
            take_over_no_helper(gone, &mut entries);
        }
        leftovers.extend(swept_entries);
        let mut receipt = Receipt {
            format: RECEIPT_FORMAT,
            client_id: id.clone(),
            deployment_id: plan.deployment_id.clone(),
            base_url: plan.base_url.clone(),
            setup_id: plan.setup_id.clone(),
            revision: plan.revision,
            connected_at: now(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths,
            undo: leftovers.iter().chain(&entries).cloned().collect(),
            revoke_token: plan.revoke_token.clone(),
            parts: part_statuses(plan, &warned)
                .into_iter()
                .filter(|status| {
                    Part::from_name(&status.part).is_none_or(|part| !swept.contains(&part))
                })
                .collect(),
            off: request.off.clone(),
            origins: super::desktop::profile::origins_of(plan),
            // The command runs the sign-in after the commit, and records
            // how it ended.
            sign_in: plan.ending.sign_in.as_ref().map(|sign_in| SignInStatus {
                state: SIGN_IN_NEEDED.to_owned(),
                at: None,
                argv: sign_in.argv.clone(),
                how_to: sign_in.how_to.clone(),
                check: sign_in.check.clone(),
                terminal: sign_in.terminal,
                sign_out: sign_in.sign_out.clone(),
            }),
        };
        let committed = applied.and_then(|()| {
            writer.journal.commit = Some(files::bytes_hash(receipt.to_text().as_bytes()));
            writer
                .save()
                .map_err(StepError::Journal)
                .and_then(|()| {
                    receipt
                        .save(&home)
                        .map_err(|error| StepError::Failed(error.to_string()))
                })
                .map_err(|error| (plan.steps.len(), error))
        });
        if let Err((index, error)) = committed {
            if matches!(error, StepError::Crashed) {
                return Err(ConnectError::Stopped);
            }
            let step = plan
                .steps
                .get(index)
                .map_or_else(|| "commit".to_owned(), |step| step.id.clone());
            let mut journal = writer.journal.clone();
            journal.commit = None;
            journal.entries = writer.entries();
            let rollback = self.roll_back(&run, &mut journal);
            // Only a rollback that put everything back exactly says so. A
            // person reads the name of the app, not its id.
            let label = super::apps::find(&id).map_or(id.as_str(), |app| app.label);
            let after = if !rollback.not_put_back.is_empty() {
                "archestra put back what it could, and tries the rest again at its next run."
                    .to_owned()
            } else if rollback.is_complete() {
                format!("Everything archestra changed for {label} was put back.")
            } else {
                let mut text = format!(
                    "archestra put back what it changed for {label}, apart from what follows."
                );
                for kept in &rollback.kept {
                    text.push(' ');
                    text.push_str(kept);
                }
                text
            };
            // A reason can end its own sentence.
            let reason = error.to_string();
            let reason = reason.trim_end_matches('.');
            let failed_part = plan.steps.get(index).and_then(|step| step.part);
            for part in plan.shown_parts() {
                let detail = match failed_part {
                    Some(failed) if failed == part => format!("{reason}."),
                    Some(failed) => format!("Not set up: {} did not work.", failed.label()),
                    None => "Not set up: the setup did not work.".to_owned(),
                };
                self.part_event(part, PartState::Failed, Some(detail));
            }
            return Err(ConnectError::Failed {
                message: format!("Step \"{step}\" did not work: {reason}. {after}"),
                step,
                rollback: Box::new(rollback),
                revoke_token: plan.revoke_token.clone(),
            });
        }
        if let Some(hook) = &self.engine.options.hooks.before_journal_removal {
            hook(&journal::journal_path(&home, &id));
        }
        // A journal whose commit is in the receipt is removed by the next
        // run. While it is there, the receipt must stay as the commit says:
        // the leftovers then wait in the receipt for the next run.
        let journal_gone = journal::remove(&home, &id).is_ok();
        if journal_gone {
            super::antigravity::committed(&home, &entries);
        }

        // After the commit: take out what the new plan did not take over.
        let mut left_alone = Vec::new();
        let mut kept = Vec::new();
        // What goes changes the app's settings as a step does: an app that
        // reads them only at its start is closed for it too. A plan whose
        // steps are all in place closes nothing by itself.
        let closed = if !journal_gone || !self.in_the_apps_settings(&leftovers, &receipt.paths) {
            Ok(())
        } else {
            self.close_app()
        };
        if let Err(error) = &closed {
            self.say(Line::Warn(format!(
                "Could not remove what the earlier setup left: {error}. archestra tries again next time."
            )));
        }
        if !leftovers.is_empty() && (!journal_gone || closed.is_err()) {
            kept.clone_from(&leftovers);
        } else if !leftovers.is_empty() {
            let cx = run.undo_cx();
            let mut done = vec![false; leftovers.len()];
            let replayed = undo::replay(
                &leftovers,
                Mode::Disconnect,
                Order::Backwards,
                &cx,
                false,
                &mut |_, _| Ok(()),
                &mut |index| done[index] = true,
            );
            undo::tidy(&cx, &replayed.tidy);
            for (index, reason) in &replayed.failed {
                self.say(Line::Warn(format!(
                    "Could not remove {} of the earlier setup: {reason}. archestra tries again next time.",
                    leftovers[*index]
                )));
            }
            for item in &replayed.left_alone {
                self.say(Line::Warn(item.to_string()));
            }
            left_alone = replayed.left_alone;
            kept = remaining_entries(&leftovers, &done);
            receipt.undo = kept.iter().chain(&entries).cloned().collect();
            // What went can change what a part needs: with the profile of
            // the setup of before gone, Claude Desktop can be back in a
            // third-party mode of the person's own, where it does not read
            // the local server that the plan wrote. The parts say what is
            // so now, not what was so while the steps ran.
            let now = warned_now(&writer, &kept);
            let not_in = |others: &[Warned], one: &Warned| {
                !others.iter().any(|other| other.step == one.step)
            };
            let late: Vec<&Warned> = now.iter().filter(|one| not_in(&warned, one)).collect();
            for one in &late {
                self.say(Line::Warn(one.text.clone()));
                if let Some(part) = one.part {
                    self.part_event(part, PartState::NeedsStep, Some(one.text.clone()));
                }
            }
            // The other way round too: with the mode of the setup of before
            // gone, Desktop reads the local server again.
            let over: Vec<Part> = warned
                .iter()
                .filter(|one| not_in(&now, one))
                .filter_map(|one| one.part)
                .filter(|part| now.iter().all(|one| one.part != Some(*part)))
                .collect();
            for part in &over {
                self.part_event(*part, PartState::Done, plan.detail_of(*part));
            }
            if !late.is_empty() || warned.len() != now.len() {
                warned = now;
                receipt.parts = part_statuses(plan, &warned)
                    .into_iter()
                    .filter(|status| {
                        Part::from_name(&status.part).is_none_or(|part| !swept.contains(&part))
                    })
                    .collect();
            }
            if let Err(error) = receipt.save(&home) {
                self.say(Line::Warn(error.to_string()));
            }
        }
        if id == super::desktop::CLIENT_ID
            && let Some(text) = super::desktop::profile::none_applied_now(&old_entries)
        {
            self.say(Line::Warn(text));
        }
        Ok(ConnectOutcome {
            receipt,
            left_alone,
            kept,
            warned,
            longest_lock_hold: run.stats.longest(),
        })
    }

    /// Undoes the whole setup of the app. `adopted`: the entries of a setup
    /// from before receipts, used when the app has no receipt.
    pub fn disconnect(
        &mut self,
        adopted: Option<Vec<UndoEntry>>,
    ) -> Result<DisconnectOutcome, DisconnectError> {
        self.take_out(None, adopted)
    }

    /// Undoes the receipt entries of some parts of the app (for example
    /// only its LLM proxy) and keeps the rest. When nothing is left, it is a
    /// full disconnect.
    pub fn disconnect_parts(
        &mut self,
        parts: &[Part],
    ) -> Result<DisconnectOutcome, DisconnectError> {
        self.take_out(Some(parts), None)
    }

    fn take_out(
        &mut self,
        parts: Option<&[Part]>,
        adopted: Option<Vec<UndoEntry>>,
    ) -> Result<DisconnectOutcome, DisconnectError> {
        let sessions = self.sessions_watch();
        // Nothing of the app changes while it runs: a disconnect has no
        // network to wait for, so it closes the app first, where what it
        // takes out is in the app's settings. A receipt that cannot be
        // read closes nothing: the run says what is wrong with it.
        let in_settings = match receipt::load(self.home(), &self.app.client_id) {
            Ok(Some(receipt)) => self.in_the_apps_settings(
                receipt.undo.iter().filter(|entry| {
                    parts.is_none_or(|parts| entry.part.is_some_and(|part| parts.contains(&part)))
                }),
                &receipt.paths,
            ),
            Ok(None) => adopted.as_ref().is_some_and(|entries| {
                self.in_the_apps_settings(entries, &Paths::resolve([], self.engine.env, None))
            }),
            Err(_) => false,
        };
        if in_settings && let Err(error) = self.close_app() {
            self.open_app();
            return Err(DisconnectError::Failed {
                message: error.to_string(),
                put_back: Rollback::default(),
            });
        }
        let before = (self.app.client_id == super::desktop::CLIENT_ID)
            .then(|| {
                receipt::load(self.home(), &self.app.client_id)
                    .ok()
                    .flatten()
            })
            .flatten();
        let outcome = self.take_out_run(parts, adopted);
        self.open_app();
        let outcome = outcome?;
        if let Some(before) = &before
            && let Some(text) = super::desktop::profile::none_applied_now(&before.undo)
        {
            self.say(Line::Warn(text));
        }
        // The setup is gone. One that an installer made is not this
        // program's to take out, and the person hears that it stays.
        if let Some(before) = before
            && !receipt::receipt_path(self.home(), &self.app.client_id).exists()
            && let Some(text) = super::desktop::profile::what_stays(self.engine.env, &before)
        {
            self.say(Line::Warn(text));
        }
        self.settle_sessions(sessions);
        Ok(outcome)
    }

    fn take_out_run(
        &mut self,
        parts: Option<&[Part]>,
        adopted: Option<Vec<UndoEntry>>,
    ) -> Result<DisconnectOutcome, DisconnectError> {
        let home = self.home().to_path_buf();
        let id = self.app.client_id.clone();
        if let Some(not_put_back) = self.pending() {
            return Err(DisconnectError::Pending {
                app: id,
                not_put_back,
            });
        }
        // The entries of the setup itself come first: how many they are.
        let mut own = usize::MAX;
        let goes = |entry: &UndoEntry| {
            parts.is_none_or(|parts| entry.part.is_some_and(|part| parts.contains(&part)))
        };
        let (receipt, from_file) = match (receipt::load(&home, &id)?, adopted) {
            (Some(mut receipt), _) => {
                // What an installer wrote over the setup's profile goes when
                // the profile does, whatever part it is of.
                if id == super::desktop::CLIENT_ID
                    && receipt.undo.iter().any(|entry| {
                        matches!(entry.undo, undo::Undo::ClaudeDesktopProfile(_)) && goes(entry)
                    })
                {
                    own = receipt.undo.len();
                    let over = super::desktop::profile::over_the_setup(&receipt, None);
                    receipt.undo.extend(over);
                }
                (receipt, true)
            }
            (None, Some(entries)) if parts.is_none() && !entries.is_empty() => {
                let all = [
                    Base::ArchestraDir,
                    Base::ClaudeConfigDir,
                    Base::ClaudeConfigHome,
                    Base::CodexHome,
                ];
                let receipt = Receipt {
                    format: RECEIPT_FORMAT,
                    client_id: id.clone(),
                    deployment_id: None,
                    base_url: String::new(),
                    setup_id: String::new(),
                    revision: 0,
                    connected_at: String::new(),
                    program_version: PROGRAM_VERSION.to_owned(),
                    paths: Paths::resolve(all, self.engine.env, None),
                    undo: entries,
                    revoke_token: String::new(),
                    parts: Vec::new(),
                    sign_in: None,
                    off: Vec::new(),
                    origins: Vec::new(),
                };
                (receipt, false)
            }
            _ => return Err(DisconnectError::NotConnected { app: id }),
        };
        let chosen: Vec<usize> = (0..receipt.undo.len())
            .filter(|&index| index >= own || goes(&receipt.undo[index]))
            .collect();
        let (commands, file_level): (Vec<usize>, Vec<usize>) = chosen
            .iter()
            .partition(|&&index| receipt.undo[index].is_command());
        let run = RunCx::new(self.engine, &self.app, receipt.paths.clone());
        let cx = run.undo_cx();

        // 1. File-level entries, each journaled before it changes anything.
        let journal = Journal {
            format: journal::JOURNAL_FORMAT,
            client_id: id.clone(),
            mode: JournalMode::Disconnect,
            state: JournalState::Applying,
            started_at: now(),
            base_url: receipt.base_url.clone(),
            setup_id: from_file.then(|| receipt.setup_id.clone()),
            revoke_token: None,
            paths: receipt.paths.clone(),
            commit: None,
            entries: Vec::new(),
        };
        let mut writer =
            JournalWriter::start(&home, journal, receipt.undo.len()).map_err(|source| {
                DisconnectError::Journal {
                    app: id.clone(),
                    source,
                }
            })?;
        let first: Vec<UndoEntry> = file_level
            .iter()
            .map(|&index| receipt.undo[index].clone())
            .collect();
        let replayed = undo::replay(
            &first,
            Mode::Disconnect,
            Order::Backwards,
            &cx,
            true,
            &mut |index, reverse| {
                let original = &first[index];
                let entries = reverse
                    .into_iter()
                    .map(|before| JournalEntry {
                        step_id: original.step_id.clone(),
                        before: Some(before),
                        entry: Some(original.clone()),
                        settled: None,
                    })
                    .collect();
                writer
                    .set(file_level[index], entries)
                    .map_err(StepError::Journal)
            },
            &mut |_| {},
        );
        if let Some((index, reason)) = replayed.failed.first() {
            let mut journal = writer.journal.clone();
            journal.entries = writer.entries();
            let put_back = self.roll_back(&run, &mut journal);
            let after = stays_connected(&id, &put_back);
            return Err(DisconnectError::Failed {
                message: format!("Could not take out {}: {reason}. {after}", first[*index]),
                put_back,
            });
        }
        if let Some(hook) = &self.engine.options.hooks.before_journal_removal {
            hook(&journal::journal_path(&home, &id));
        }
        // The next run puts back what a journal names. One that stays here
        // would bring the setup back after its receipt is gone: put it back
        // now instead, with the receipt still there, and say so.
        if let Err(error) = journal::remove(&home, &id) {
            let mut journal = writer.journal.clone();
            journal.entries = writer.entries();
            let put_back = self.roll_back(&run, &mut journal);
            let after = stays_connected(&id, &put_back);
            return Err(DisconnectError::Failed {
                message: format!("Could not remove the record of this run ({error}). {after}"),
                put_back,
            });
        }
        let mut rest: Vec<Option<UndoEntry>> = receipt.undo.iter().cloned().map(Some).collect();
        for &index in &file_level {
            rest[index] = None;
        }
        for entry in rest.iter_mut().flatten() {
            entry.take_over_folders(&first);
        }
        let mut reduced = receipt.clone();
        // The parts that come off leave the parts of the setup: the list
        // and the tray icon show what stays. A part with changes still in
        // the receipt (its commands not yet undone, or failed) stays on, at
        // every save: a run that stops part way shows what is on.
        let save = |reduced: &mut Receipt, rest: &[Option<UndoEntry>]| {
            if let Some(parts) = parts {
                reduced.parts = receipt
                    .parts
                    .iter()
                    .filter(|status| {
                        Part::from_name(&status.part).is_none_or(|part| {
                            !parts.contains(&part)
                                || rest.iter().flatten().any(|entry| entry.part == Some(part))
                        })
                    })
                    .cloned()
                    .collect();
            }
            reduced.undo = rest.iter().flatten().cloned().collect();
            if from_file && !reduced.undo.is_empty() {
                reduced.save(&home)
            } else {
                Ok(())
            }
        };
        save(&mut reduced, &rest)?;

        // 2. The app's own commands. One that fails stays in the receipt.
        let second: Vec<UndoEntry> = commands
            .iter()
            .filter_map(|&index| rest[index].clone())
            .collect();
        let replayed_commands = undo::replay(
            &second,
            Mode::Disconnect,
            Order::Backwards,
            &cx,
            false,
            &mut |_, _| Ok(()),
            &mut |index| {
                rest[commands[index]] = None;
                let _ = save(&mut reduced, &rest);
            },
        );
        let tidy: Vec<_> = replayed
            .tidy
            .iter()
            .chain(&replayed_commands.tidy)
            .cloned()
            .collect();
        undo::tidy(&cx, &tidy);
        let left_behind: Vec<UndoEntry> = replayed_commands
            .failed
            .iter()
            .map(|(index, reason)| {
                // A setup from before receipts keeps no receipt to try again
                // from.
                let after = if from_file {
                    "archestra tries again at the next disconnect."
                } else {
                    "It stays on this computer."
                };
                self.say(Line::Warn(format!(
                    "Could not undo {}: {reason}. {after}",
                    second[*index]
                )));
                second[*index].clone()
            })
            .collect();
        let mut left_alone = replayed.left_alone;
        left_alone.extend(replayed_commands.left_alone);
        for item in &left_alone {
            self.say(Line::Warn(item.to_string()));
        }
        let (receipt_after, revoke_token) = if rest.iter().all(Option::is_none) {
            receipt::remove(&home, &id)?;
            (None, from_file.then(|| receipt.revoke_token.clone()))
        } else {
            save(&mut reduced, &rest)?;
            (from_file.then_some(reduced), None)
        };
        Ok(DisconnectOutcome {
            left_alone,
            left_behind,
            receipt: receipt_after,
            revoke_token,
            longest_lock_hold: run.stats.longest(),
        })
    }
}

impl Drop for AppSession<'_, '_> {
    fn drop(&mut self) {
        drop(self.lock.take());
        let home = self.engine.env.home();
        let connect = layout::connect_dir(home);
        files::remove_empty_folders(&[
            layout::connections_dir(home),
            connect.join("journal"),
            connect.join("locks"),
            connect,
        ]);
    }
}

/// What a JSON entry made: parent objects, the file and its folders, and
/// the blank text the file had.
struct Made {
    file: PathBuf,
    at: Vec<String>,
    created_parents: usize,
    created_file: bool,
    created_dirs: Vec<PathBuf>,
    blank: Option<String>,
}

fn made_by(undo: &Undo) -> Option<Made> {
    let (file, at, created_parents, created_file, created_dirs, blank) = match undo {
        Undo::JsonKey(e) | Undo::TomlKey(e) => (
            &e.file,
            &e.at,
            e.created_parents,
            e.created_file,
            &e.created_dirs,
            &e.blank,
        ),
        Undo::JsonListItems(e) => (
            &e.file,
            &e.at,
            e.created_parents,
            e.created_file,
            &e.created_dirs,
            &e.blank,
        ),
        Undo::JsonStringLines(e) => (
            &e.file,
            &e.at,
            e.created_parents,
            e.created_file,
            &e.created_dirs,
            &e.blank,
        ),
        _ => return None,
    };
    Some(Made {
        file: file.clone(),
        at: at.clone(),
        created_parents,
        created_file,
        created_dirs: created_dirs.clone(),
        blank: blank.clone(),
    })
}

/// Hands what an entry that goes away made to the new entries in the same
/// file that live inside it, so that a disconnect still removes it (an
/// `"env": {}` the earlier setup made, for one).
/// The plan with the steps of the parts in `swept` (off, with an earlier
/// setup in place) back in their places, saying nothing: the run takes over
/// what that setup left, and takes it out after the commit.
fn with_swept(plan: &Plan, swept: &[Part]) -> Plan {
    let Some(aside) = &plan.set_aside else {
        return plan.clone();
    };
    let steps = aside
        .steps
        .iter()
        .filter(|step| {
            step.part
                .is_none_or(|part| !aside.off.contains(&part) || swept.contains(&part))
        })
        // Of a part that is off, only what takes its earlier setup out:
        // no note, and no step that reaches outside the files for a part
        // that the person does not use (the check of Claude Desktop's
        // credential, which can open a sign-in in the browser).
        .filter(|step| {
            !(step.part.is_some_and(|part| swept.contains(&part))
                && matches!(
                    step.action,
                    Action::Note(_) | Action::ClaudeDesktopCredential(_)
                ))
        })
        .map(|step| {
            let mut step = step.clone();
            if step.part.is_some_and(|part| swept.contains(&part)) {
                step.say = None;
            }
            step
        })
        .collect();
    Plan {
        steps,
        ..plan.clone()
    }
}

/// A marketplace that the new plan has under another name: its entry takes
/// over the setting of git for an address that the entry which goes had,
/// and that entry then gives none back
/// ([`super::git_credentials`]).
fn take_over_no_helper(gone: &mut UndoEntry, entries: &mut [UndoEntry]) {
    let Some(old) = gone.no_helper_mut() else {
        return;
    };
    old.retain(|setting| {
        let mut taken = false;
        for new in entries
            .iter_mut()
            .filter_map(UndoEntry::no_helper_mut)
            .flatten()
        {
            if new.address == setting.address {
                // Written by a setup, in this run or before it: the setup's.
                new.was_present = new.was_present && setting.was_present;
                if new.file.is_none() {
                    new.file.clone_from(&setting.file);
                }
                taken = true;
            }
        }
        !taken
    });
}

fn take_over_made(gone: &UndoEntry, entries: &mut [UndoEntry]) {
    // A profile file that the earlier setup made (`~/.bash_profile` with
    // only its block): the new block in it is the last thing in it, and the
    // file goes when that block goes.
    if let Undo::ProfileBlock(old) = &gone.undo {
        if old.created_file {
            for entry in entries.iter_mut() {
                if let Undo::ProfileBlock(new) = &mut entry.undo
                    && new.file == old.file
                {
                    new.created_file = true;
                    if new.created_dirs.is_empty() {
                        new.created_dirs.clone_from(&old.created_dirs);
                    }
                }
            }
        }
        return;
    }
    let Some(made) = made_by(&gone.undo) else {
        return;
    };
    for entry in entries {
        let (file, at, created_parents, created_file, created_dirs, blank) = match &mut entry.undo {
            Undo::JsonKey(e) | Undo::TomlKey(e) => (
                &e.file,
                &e.at,
                &mut e.created_parents,
                &mut e.created_file,
                &mut e.created_dirs,
                &mut e.blank,
            ),
            Undo::JsonListItems(e) => (
                &e.file,
                &e.at,
                &mut e.created_parents,
                &mut e.created_file,
                &mut e.created_dirs,
                &mut e.blank,
            ),
            Undo::JsonStringLines(e) => (
                &e.file,
                &e.at,
                &mut e.created_parents,
                &mut e.created_file,
                &mut e.created_dirs,
                &mut e.blank,
            ),
            _ => continue,
        };
        if *file != made.file {
            continue;
        }
        // The parents the gone entry made are its key's parents up to
        // `created_parents` levels up. The highest of them that holds this
        // entry's key is now this entry's to remove when empty.
        let depth = made.at.len();
        let highest = (1..=made.created_parents.min(depth.saturating_sub(1)))
            .rev()
            .map(|up| &made.at[..depth - up])
            .find(|parent| at.len() > parent.len() && at.starts_with(parent));
        if let Some(parent) = highest {
            *created_parents = (*created_parents).max(at.len() - parent.len());
        }
        if made.created_file {
            *created_file = true;
            if created_dirs.is_empty() {
                created_dirs.clone_from(&made.created_dirs);
            }
        }
        if blank.is_none() {
            blank.clone_from(&made.blank);
        }
    }
}

fn remaining(entries: &[JournalEntry], undone: &[bool]) -> Vec<JournalEntry> {
    entries
        .iter()
        .zip(undone)
        .filter(|(_, undone)| !**undone)
        .map(|(entry, _)| entry.clone())
        .collect()
}

fn remaining_entries(entries: &[UndoEntry], done: &[bool]) -> Vec<UndoEntry> {
    entries
        .iter()
        .zip(done)
        .filter(|(_, done)| !**done)
        .map(|(entry, _)| entry.clone())
        .collect()
}

/// What a disconnect that failed says of the app after the rollback.
fn stays_connected(id: &str, put_back: &Rollback) -> String {
    if !put_back.not_put_back.is_empty() {
        format!(
            "{id} stays connected, but archestra could not put back all it had taken out. It tries again at its next run."
        )
    } else if put_back.is_complete() {
        format!("{id} stays connected: archestra put back what it had taken out.")
    } else {
        let mut text = format!(
            "{id} stays connected: archestra put back what it had taken out, apart from what follows."
        );
        for kept in &put_back.kept {
            text.push(' ');
            text.push_str(kept);
        }
        text
    }
}

/// A run that died between a write and its rename left a temporary file
/// beside a file of its journal, its journal or its receipt.
fn remove_dead_temporaries(home: &std::path::Path, client_id: &str, journal: &Journal) {
    let files: Vec<PathBuf> = journal
        .entries
        .iter()
        .flat_map(|entry| [&entry.before, &entry.entry, &entry.settled])
        .flatten()
        .flat_map(UndoEntry::files)
        .chain([
            journal::journal_path(home, client_id),
            receipt::receipt_path(home, client_id),
        ])
        .collect();
    files::remove_dead_temporaries(&files);
}

#[cfg(test)]
mod tests;
