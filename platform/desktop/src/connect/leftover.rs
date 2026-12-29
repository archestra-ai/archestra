//! Leftovers: what a version of this program from before left of an
//! installer's setup when it took the setup over, and that keeps the app
//! from starting ([`legacy::leftover`]). No receipt has an entry for them,
//! so a connect and a disconnect do not find them by themselves.
//!
//! They are taken out in three places:
//!
//! - A run on the app ([`Engine::open`]) takes them out first, under its
//!   app lock: a connect, a disconnect, a change of the parts.
//! - The startup check of the app takes them out at a launch, before the
//!   app starts, under the app lock taken without waiting. When another
//!   run holds the lock, or an earlier run left its journal, the launch
//!   skips it, and a later one tries again.
//! - The tray icon takes them out at each of its checks while no run or
//!   dialog of its own is open, as a launch does. So an app with no
//!   receipt and no startup check is put right too.
//!
//! The edits are those of a disconnect: each key under the lock of its
//! file, read fresh, and only while it still holds what was found. No
//! journal: a sweep that stops halfway leaves the rest for the next one.

use std::cell::RefCell;
use std::sync::Arc;
use std::time::Duration;

use super::edit::EditCx;
use super::files;
use super::journal;
use super::legacy;
use super::lock::{AppLock, LockError, LockStats};
use super::paths::{Base, Paths};
use super::plan::AppSpec;
use super::transaction::{Engine, command_env, lock_path};
use super::undo::{self, Mode, Order, UndoCx};
use crate::layout;

/// How long a launch waits for the lock of a file. A later launch tries
/// again.
const LAUNCH_EDIT_WAIT: Duration = Duration::from_secs(2);

/// What a sweep did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Swept {
    /// A leftover was taken out.
    Changed,
    /// There was none, or none that could go now (a key that someone
    /// changed since stays as it is).
    Nothing,
    /// Another run holds the app, or an earlier run did not finish: a later
    /// launch tries again.
    Skipped,
}

/// The sweep of a launch and of the tray icon: under the app lock, taken
/// without waiting.
pub fn sweep(engine: &Engine<'_>, app: &AppSpec) -> Swept {
    // Most launches end here, with no lock taken.
    if legacy::leftover(&app.client_id, engine.env).is_empty() {
        return Swept::Nothing;
    }
    let timings = &engine.options.timings;
    let Ok(lock) = AppLock::acquire(
        &lock_path(engine.env, &app.client_id),
        Duration::ZERO,
        timings.app_lock_stale,
        timings.app_lock_refresh,
    )
    .map_err(|error| {
        if !matches!(error, LockError::Busy(_)) {
            tracing::debug!(%error, "the leftovers of an earlier setup stay for now");
        }
    }) else {
        return Swept::Skipped;
    };
    let swept = sweep_locked(engine, app, LAUNCH_EDIT_WAIT);
    drop(lock);
    let connect = layout::connect_dir(engine.env.home());
    files::remove_empty_folders(&[connect.join("locks"), connect]);
    swept
}

/// The sweep of a run that holds the app lock. `edit_wait`: the longest
/// wait for the lock of a file.
pub(crate) fn sweep_locked(engine: &Engine<'_>, app: &AppSpec, edit_wait: Duration) -> Swept {
    let entries = legacy::leftover(&app.client_id, engine.env);
    if entries.is_empty() {
        return Swept::Nothing;
    }
    // An earlier run left its journal: the run that recovers it goes first.
    if !matches!(journal::load(engine.env.home(), &app.client_id), Ok(None)) {
        return Swept::Skipped;
    }
    let paths = Paths::resolve(
        [
            Base::ArchestraDir,
            Base::ClaudeConfigDir,
            Base::ClaudeConfigHome,
            Base::CodexHome,
        ],
        engine.env,
        None,
    );
    let command_env = command_env(engine.env, &paths, &app.client_id);
    let stats = Arc::new(LockStats::default());
    let go_on = || Ok(());
    let mut timings = engine.options.timings.clone();
    timings.edit_lock_wait = timings.edit_lock_wait.min(edit_wait);
    let cx = UndoCx {
        edit: EditCx {
            timings: &timings,
            hooks: &engine.options.hooks,
            stats: &stats,
            progress: engine.progress,
            set_aside: &RefCell::default(),
            journal: None,
            before_change: &go_on,
        },
        env: engine.env,
        paths: &paths,
        runner: engine.runner,
        progress: engine.progress,
        command_env: &command_env,
        app_command: &app.command,
        client_id: &app.client_id,
    };
    let mut taken_out = 0;
    let replayed = undo::replay(
        &entries,
        Mode::Disconnect,
        Order::Backwards,
        &cx,
        false,
        &mut |_, _| Ok(()),
        &mut |_| taken_out += 1,
    );
    undo::tidy(&cx, &replayed.tidy);
    for (index, reason) in &replayed.failed {
        tracing::debug!(entry = %entries[*index], %reason, "a leftover of an earlier setup stays for now");
    }
    let changed = taken_out > replayed.left_alone.len();
    if changed {
        tracing::info!(
            app = %app.client_id,
            "took out what an earlier version left of the setup from before"
        );
    }
    if changed {
        Swept::Changed
    } else {
        Swept::Nothing
    }
}
