//! The sign-in of an app to the MCP gateway: the last part of a connect,
//! and all of `archestra connect <app> --sign-in`.
//!
//! - It asks nothing: a connect includes its sign-in. In a terminal it runs
//!   in that terminal.
//! - With no terminal (the tray icon, `--events`), it runs as a child with
//!   its output captured and no window, with a time limit, and it ends with
//!   the run.
//! - `--no-sign-in` skips it.
//!
//! Before it, the app is signed out of its earlier sign-in, with the
//! command the plan names ([`sign_out`]): each connect ends with a sign-in
//! of its own, even where the app still held one. The sign-out also runs
//! with `--no-sign-in`. A setup with no sign-out command (a plan of an
//! earlier server) keeps the shortcut of before: an app that says it is
//! signed in already is not signed in again.
//!
//! A sign-in that fails or is skipped leaves the app set up: the end of the
//! run says that the sign-in is needed, and how.

use std::time::{Duration, SystemTime};

use super::System;
use crate::connect::cancel::CancelRequest;
use crate::connect::command::{CommandRunner, Limited, redact};
use crate::connect::events::{Event, SignInState};
use crate::connect::paths::{Environment, Paths};
use crate::connect::progress::{Line, Progress};
use crate::connect::receipt::{SIGN_IN_FAILED, SIGN_IN_NEEDED, SIGNED_IN, SignInStatus};
use crate::connect::sign_out::{self, SIGN_OUT_LIMIT, SignOut, SignedOut};
use crate::connect::status::ask_app;
use crate::connect::terminal::Terminal;
use crate::connect::transaction::command_env;

/// What a sign-in runs with, besides the terminal.
pub(super) struct Seams<'s> {
    pub env: &'s Environment,
    pub runner: &'s dyn CommandRunner,
    pub progress: &'s dyn Progress,
    pub system: &'s dyn System,
    /// How long a sign-in with no terminal may take.
    pub limit: Duration,
    /// The request to cancel the run: it ends a sign-in with no terminal.
    pub cancel: &'s CancelRequest,
}

/// A sign-in to run.
pub(super) struct SignInRequest<'r> {
    pub app: &'r str,
    pub label: &'r str,
    /// The command, the how-to and the check (its state is not read).
    pub sign_in: &'r SignInStatus,
    pub paths: &'r Paths,
    /// `--no-sign-in`.
    pub skip: bool,
}

/// How a sign-in ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum SignedIn {
    Done,
    Failed(String),
    Skipped,
}

impl SignedIn {
    /// The state the receipt keeps.
    pub(super) fn recorded(&self) -> &'static str {
        match self {
            Self::Done => SIGNED_IN,
            Self::Failed(_) => SIGN_IN_FAILED,
            Self::Skipped => SIGN_IN_NEEDED,
        }
    }
}

/// Runs the sign-in of an app, with its events.
pub(super) fn sign_in(
    request: &SignInRequest<'_>,
    seams: &Seams<'_>,
    terminal: &mut dyn Terminal,
) -> SignedIn {
    let (signed_in, detail) = run(request, seams, terminal);
    let state = match &signed_in {
        SignedIn::Done => SignInState::Done,
        SignedIn::Failed(_) => SignInState::Failed,
        SignedIn::Skipped => SignInState::Skipped,
    };
    let detail = match &signed_in {
        SignedIn::Failed(reason) => Some(reason.clone()),
        _ => detail,
    };
    seams.progress.event(&Event::SignIn {
        app: request.app.to_owned(),
        state,
        detail,
    });
    signed_in
}

fn run(
    request: &SignInRequest<'_>,
    seams: &Seams<'_>,
    terminal: &mut dyn Terminal,
) -> (SignedIn, Option<String>) {
    let SignInRequest {
        app,
        label,
        sign_in,
        paths,
        ..
    } = request;
    let argv = sign_in.argv.as_ref().filter(|argv| !argv.is_empty());
    let check = sign_in.check.as_ref();
    let asked =
        |check: &_| ask_app(seams.env, seams.runner, request.app, paths, check) == Some(true);
    let signs_out = sign_in.sign_out_argv().is_some();
    let runs = argv.is_some() && !request.skip;
    // With no sign-out command, a sign-in that is there already needs no
    // browser. With one, the app is signed out and in again.
    if runs && !signs_out && check.is_some_and(asked) {
        terminal.say(&format!(
            "  {label} is signed in to the MCP gateway already."
        ));
        return (SignedIn::Done, Some("Signed in already.".to_owned()));
    }
    let interactive = terminal.is_interactive();
    let signed_out = signs_out
        .then(|| sign_out_first(request, seams, terminal))
        .flatten();
    let Some(argv) = argv else {
        // Only the person can do it, by hand.
        return (SignedIn::Skipped, Some(sign_in.how_to.clone()));
    };
    if request.skip {
        return (SignedIn::Skipped, None);
    }
    let command_env = command_env(seams.env, paths, request.app);
    let Some(program) = seams.runner.find(&argv[0], &command_env) else {
        return (
            SignedIn::Failed(format!("archestra did not find {}.", argv[0])),
            None,
        );
    };
    let waiting = || Event::SignIn {
        app: (*app).to_owned(),
        state: SignInState::Waiting,
        detail: None,
    };
    let finished = if interactive {
        seams.progress.event(&waiting());
        match seams
            .system
            .run_in_terminal(&program, &argv[1..], &command_env)
        {
            Ok(true) => Ok(()),
            Ok(false) => Err("The sign-in did not finish.".to_owned()),
            Err(error) => Err(format!("The sign-in did not start: {error}.")),
        }
    } else {
        seams.progress.event(&waiting());
        terminal.say(&format!(
            "  Signing in {label} to the MCP gateway. Finish it in the browser when it opens."
        ));
        let (limit, progress) = (seams.limit, seams.progress);
        let ended = seams.system.run_captured(
            &program,
            &argv[1..],
            &command_env,
            limit,
            sign_in.terminal,
            seams.cancel,
            &mut |line| progress.line(Line::Output(redact(line, &[]))),
        );
        match ended {
            Ok(Limited::Ended(true)) => Ok(()),
            Ok(Limited::Ended(false)) => Err("The sign-in did not finish.".to_owned()),
            Ok(Limited::Cancelled) => Err("The sign-in was cancelled.".to_owned()),
            Ok(Limited::TimedOut) => Err(format!(
                "The sign-in did not finish in {} minutes.",
                limit.as_secs().div_ceil(60)
            )),
            Err(error) => Err(format!("The sign-in did not start: {error}.")),
        }
    };
    // After a sign-out that failed, the app may only see its earlier
    // sign-in: its word does not count then.
    let trusted = !matches!(signed_out, Some(SignedOut::Failed(_)));
    match finished {
        Ok(()) => (SignedIn::Done, None),
        // The app knows better than the end of its command.
        Err(_) if trusted && check.is_some_and(asked) => (SignedIn::Done, None),
        Err(reason) => (SignedIn::Failed(reason), None),
    }
}

/// Signs the app out of its earlier sign-in before the sign-in. One that
/// fails is one warning line, and the run goes on.
fn sign_out_first(
    request: &SignInRequest<'_>,
    seams: &Seams<'_>,
    terminal: &mut dyn Terminal,
) -> Option<SignedOut> {
    let label = request.label;
    terminal.say(&format!(
        "  Signing {label} out of its earlier sign-in to the MCP gateway."
    ));
    let signed_out = SignOut {
        env: seams.env,
        runner: seams.runner,
        progress: seams.progress,
        limit: SIGN_OUT_LIMIT,
    }
    .run(request.app, request.paths, request.sign_in);
    if let Some(SignedOut::Failed(reason)) = &signed_out {
        terminal.warn(&format!(
            "  {}",
            sign_out::earlier_sign_in_stays(label, reason)
        ));
    }
    signed_out
}

/// The sign-in of a receipt after a run.
pub(super) fn recorded(sign_in: &SignInStatus, signed_in: &SignedIn) -> SignInStatus {
    SignInStatus {
        state: signed_in.recorded().to_owned(),
        at: Some(crate::bridge::timestamp::format(SystemTime::now())),
        ..sign_in.clone()
    }
}
