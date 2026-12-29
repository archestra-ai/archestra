//! The engine of `archestra connect` and `archestra disconnect`: it carries
//! out the plan that Archestra sends for one app, all or nothing, and
//! undoes it again.
//!
//! - [`plan`]: the plan and its steps, checked as a whole before anything
//!   changes.
//! - [`paths`]: the path bases of a plan, resolved from an [`Environment`]
//!   that the caller passes in.
//! - [`json_text`]: a JSON editor that keeps the text of a file.
//! - `edit`: one short, checked edit of a file under its lock.
//! - `steps` and `marketplace`: the executors of the step types; `profile`:
//!   the shell profile files and the marked block a `profileBlock` step
//!   keeps in them.
//! - [`undo`]: undo entries and their replay, the same for a rollback, a
//!   disconnect and the recovery after a crash.
//! - [`receipt`] and [`journal`]: what a setup and a running run keep in
//!   `~/.archestra`.
//! - [`transaction`]: the app lock, connect, disconnect and recovery.
//!
//! Around the engine:
//!
//! - [`apps`]: the apps the program knows by itself.
//! - [`remote`]: the calls to a deployment; [`pending`]: revokes that wait
//!   for a deployment to answer.
//! - [`remembered`]: the setups that were taken off this computer and
//!   kept, so that their clients connect again with no approval.
//! - [`removal`]: one app's disconnect as a whole: the app's sign-out from
//!   the MCP gateway ([`sign_out`]), the engine's undo, the launch check's
//!   own files and the revoke.
//! - [`legacy`]: the setups that the installer scripts of an earlier
//!   version wrote, as undo entries for a connect to take over or a
//!   disconnect to remove.
//! - [`leftover`]: what an earlier version of this program left of such a
//!   setup and that keeps the app from starting, taken out by the next run
//!   on the app, at its launch and by the tray icon.
//! - [`tool_prefix`]: the permission rules follow the gateway's tool
//!   prefix, at a launch of the app.
//!
//! The engine does no network call and parses no command line: a caller
//! gives it a plan and gets an outcome. It prints through [`Progress`] and
//! runs commands through [`CommandRunner`], so that a test can stand in for
//! both.

pub mod antigravity;
pub mod approval;
pub mod apps;
pub(crate) mod base64;
pub mod cancel;
pub mod choice;
mod codex_marketplace;
pub mod command;
pub mod commands;
pub mod config;
pub mod desktop;
mod earlier;
mod edit;
pub mod events;
pub(crate) mod files;
pub(crate) mod git_credentials;
pub mod install;
pub mod journal;
pub mod json_text;
pub mod kept;
pub mod leftover;
pub mod legacy;
pub(crate) mod lock;
pub mod manifest;
mod marketplace;
pub mod paths;
pub mod pending;
pub(crate) mod plain_lines;
pub mod plan;
mod profile;
pub mod progress;
mod pty;
pub mod receipt;
pub mod remembered;
pub mod remote;
pub mod removal;
pub mod running_sessions;
pub mod setup_check;
pub mod sign_out;
pub mod status;
mod steps;
pub mod terminal;
pub mod toml_text;
pub mod tool_prefix;
pub mod transaction;
pub mod undo;

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

pub use command::{CommandEnv, CommandOutput, CommandRunner, SystemRunner};
pub use edit::StepError;
pub use lock::LockStats;
pub use paths::{Base, Environment, Paths};
pub use plan::{AppSpec, Part, Plan, PlanError};
pub use progress::{Line, Progress, Quiet, Recorder};
pub use receipt::Receipt;
pub use transaction::{
    AppSession, ConnectError, ConnectOutcome, ConnectRequest, DisconnectError, DisconnectOutcome,
    Engine, Recovery, Rollback, SessionError, Warned,
};
pub use undo::{LeftAlone, UndoEntry};

/// The waits of a run. Tests make them short.
#[derive(Debug, Clone)]
pub struct Timings {
    /// How long an edit waits for the lock of its file.
    pub edit_lock_wait: Duration,
    /// A file lock folder older than this is stale and is taken over.
    /// Claude Code takes over after about 13 s and refreshes about every
    /// 5 s, so a live holder is never robbed.
    pub edit_lock_stale: Duration,
    /// How long a run waits for the app lock.
    pub app_lock_wait: Duration,
    /// An app lock folder older than this is stale.
    pub app_lock_stale: Duration,
    /// How often the holder of the app lock refreshes it.
    pub app_lock_refresh: Duration,
    /// How long a sign-in with no terminal may take.
    pub sign_in_limit: Duration,
    /// How long a setup tries to hand the connect of its download to the
    /// tray icon it started: the icon takes links a moment after it runs.
    pub tray_link_wait: Duration,
    /// How long a variable that a run took out of Claude Code's settings
    /// stays there as the empty text, for the open sessions to read it
    /// ([`running_sessions`]). Claude Code reads its settings again about a
    /// second after the file is still: a shorter wait than that is lost.
    pub session_leave_wait: Duration,
}

impl Default for Timings {
    fn default() -> Self {
        Self {
            edit_lock_wait: Duration::from_secs(10),
            edit_lock_stale: Duration::from_secs(20),
            app_lock_wait: Duration::from_secs(2),
            app_lock_stale: Duration::from_secs(60),
            app_lock_refresh: Duration::from_secs(5),
            sign_in_limit: Duration::from_secs(5 * 60),
            tray_link_wait: Duration::from_secs(5),
            session_leave_wait: Duration::from_secs(2),
        }
    }
}

/// Where in a step a test stops the run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StopAt {
    /// After the step's journal entry, before its first change.
    BeforeChange,
    /// After the step is done.
    AfterChange,
}

/// A point of a run: the step (by its index in the plan) and where in it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stop {
    pub step: usize,
    pub at: StopAt,
}

/// A hook that sees the path of a file.
pub type FileHook = Arc<dyn Fn(&Path) + Send + Sync>;

/// Hooks for tests: other writers, faults and crashes at chosen points.
/// The defaults do nothing.
#[derive(Clone, Default)]
pub struct Hooks {
    /// Runs in each edit after the temporary file is written and before the
    /// target is read again: another writer that replaces the file between
    /// the run's read and its rename.
    pub before_rename: Option<FileHook>,
    /// Runs in each edit after the check that the target is still the file
    /// that was read, right before the rename: a person who deletes the
    /// file between the two.
    pub after_check: Option<FileHook>,
    /// Runs in each edit after the rename, with no lock held, before the
    /// read back: another writer that saves an older copy.
    pub after_rename: Option<FileHook>,
    /// Runs after each step of a connect, with its index.
    pub after_step: Option<Arc<dyn Fn(usize) + Send + Sync>>,
    /// Makes a step fail at this point; the run rolls back.
    pub fault: Option<Stop>,
    /// Stops the run at this point without a rollback, as if the process
    /// died: the journal stays for the recovery of the next run.
    pub crash: Option<Stop>,
    /// Runs before a run that did its work removes its journal, with the
    /// journal's path: a journal that cannot be removed.
    pub before_journal_removal: Option<FileHook>,
}

/// How a run behaves.
#[derive(Clone, Default)]
pub struct Options {
    pub timings: Timings,
    pub hooks: Hooks,
    /// The person's request to cancel a connect or a disconnect
    /// ([`cancel`]). No one asks, unless the command listens for it.
    pub cancel: cancel::CancelRequest,
    /// What Claude Desktop's steps reach outside the files: the network,
    /// the browser and the app. A test gives stand-ins.
    pub desktop: desktop::Desktop,
    /// No person asked for this run (the tray icon's own connect of an app
    /// that waits). It opens no page in the browser and closes no app that
    /// runs: it fails and says what the person has to do, or waits.
    pub unattended: bool,
}
