//! The sign-out of an app from the MCP gateway, with the app's own command
//! (the plan's `signIn.signOut`, which the receipt keeps: for Claude Code
//! `claude mcp logout <gateway>`). The app clears the sign-in it holds;
//! where the deployment names a place to revoke tokens, the app revokes
//! them there too.
//!
//! One function for every caller:
//!
//! - every connect runs it after its steps and before the sign-in, so that
//!   each connect ends with a sign-in of its own (`commands::signing_in`);
//! - every removal of a setup runs it before the setup comes off, while the
//!   app still finds the gateway in its settings ([`super::removal`]).
//!
//! A setup with no sign-out command (a plan of an earlier server, a receipt
//! of an earlier program) runs nothing.

use std::io;
use std::time::Duration;

use super::command::{CommandRunner, Limited, redact, run_limited};
use super::events::{Event, SignInState};
use super::paths::{Environment, Paths};
use super::plain_lines::plain_text;
use super::progress::{Line, Progress};
use super::receipt::SignInStatus;
use super::status::ask_app;
use super::transaction::command_env;

/// How long a sign-out may take in `archestra connect` and `archestra
/// disconnect`. Claude Code needs no browser for it: it clears its own
/// file, and asks the deployment to revoke the tokens.
pub const SIGN_OUT_LIMIT: Duration = Duration::from_secs(20);

/// How a sign-out ended.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SignedOut {
    /// The app's sign-in is cleared.
    Done,
    /// It may still be there: why, for a person.
    Failed(String),
}

/// What a sign-out runs with.
pub struct SignOut<'s> {
    pub env: &'s Environment,
    pub runner: &'s dyn CommandRunner,
    /// The `signIn` events of the sign-out go here, and the output of a
    /// command that failed as `output` lines.
    pub progress: &'s dyn Progress,
    pub limit: Duration,
}

impl SignOut<'_> {
    /// Signs `app` out with the command its setup keeps. `None`: the setup
    /// has no sign-out command, and nothing ran.
    ///
    /// It finds the app's command and runs it with the time limit, with no
    /// window and no terminal. It is done when the command ends well, or
    /// when the app's sign-in check then says that it is signed out. What
    /// the command printed goes to the progress only when it failed.
    pub fn run(&self, app: &str, paths: &Paths, sign_in: &SignInStatus) -> Option<SignedOut> {
        let argv = sign_in.sign_out_argv()?;
        self.progress
            .event(&Event::sign_in(app, SignInState::SigningOut, None));
        let signed_out = self.command(app, argv, paths, sign_in);
        let (state, detail) = match &signed_out {
            SignedOut::Done => (SignInState::SignedOut, None),
            SignedOut::Failed(reason) => (SignInState::SignOutFailed, Some(reason.clone())),
        };
        self.progress.event(&Event::sign_in(app, state, detail));
        Some(signed_out)
    }

    fn command(
        &self,
        app: &str,
        argv: &[String],
        paths: &Paths,
        sign_in: &SignInStatus,
    ) -> SignedOut {
        let command_env = command_env(self.env, paths, app);
        let Some(program) = self.runner.find(&argv[0], &command_env) else {
            return SignedOut::Failed(format!("archestra did not find {}.", argv[0]));
        };
        // What the app prints for a sign-out that went well says how to
        // sign in again with its own command: of no use in a connect, which
        // signs in next, and wrong in a disconnect, which takes the gateway
        // out of the app. The lines show only when the sign-out failed.
        let mut lines = Vec::new();
        let ended = run_limited(
            &program,
            &argv[1..],
            &command_env,
            self.limit,
            false,
            &mut |line| lines.push(redact(line, &[])),
        );
        if matches!(ended, Ok(Limited::Ended(true))) {
            return SignedOut::Done;
        }
        // The app knows better than the end of its command.
        let check = sign_in.check.as_ref();
        if check
            .is_some_and(|check| ask_app(self.env, self.runner, app, paths, check) == Some(false))
        {
            return SignedOut::Done;
        }
        let last = lines
            .iter()
            .rev()
            .map(|line| line.trim())
            .find(|line| !line.is_empty())
            .map(str::to_owned);
        for line in lines {
            self.progress.line(Line::Output(line));
        }
        SignedOut::Failed(failure(&ended, last.as_deref(), self.limit))
    }
}

/// The note after a removal whose sign-out failed: the app may still hold
/// its sign-in, and why.
pub fn still_signed_in(label: &str, reason: &str) -> String {
    format!(
        "{label} may still hold its sign-in to the MCP gateway. {}",
        sentence(reason)
    )
}

/// The warning of a connect whose sign-out failed. The sign-in goes on.
pub fn earlier_sign_in_stays(label: &str, reason: &str) -> String {
    format!(
        "{label} was not signed out of its earlier sign-in to the MCP gateway. {}",
        sentence(reason)
    )
}

/// `text` as a sentence: with a full stop at its end.
fn sentence(text: &str) -> String {
    let text = text.trim();
    if text.ends_with(['.', '!', '?']) {
        text.to_owned()
    } else {
        format!("{text}.")
    }
}

/// Why a sign-out failed, for a person: what the command said last, or how
/// it ended.
fn failure(ended: &io::Result<Limited>, said: Option<&str>, limit: Duration) -> String {
    match ended {
        Ok(Limited::TimedOut) => format!(
            "The sign-out did not finish in {} seconds.",
            limit.as_secs().max(1)
        ),
        Err(error) => format!("The sign-out did not start: {error}."),
        Ok(Limited::Ended(_) | Limited::Cancelled) => match said.map(plain_text) {
            Some(said) if !said.trim().is_empty() => said.trim().to_owned(),
            _ => "The sign-out did not finish.".to_owned(),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_sign_out_says_why_in_plain_words() {
        let limit = Duration::from_secs(20);
        assert_eq!(
            failure(&Ok(Limited::TimedOut), Some("Waiting…"), limit),
            "The sign-out did not finish in 20 seconds."
        );
        assert_eq!(
            failure(
                &Ok(Limited::Ended(false)),
                Some("No MCP server found with name: gw"),
                limit
            ),
            "No MCP server found with name: gw"
        );
        // What a command wrote for a screen: only its text.
        assert_eq!(
            failure(
                &Ok(Limited::Ended(false)),
                Some("\u{1b}[31mNot signed out\u{1b}[0m"),
                limit
            ),
            "Not signed out"
        );
        assert_eq!(
            failure(&Ok(Limited::Ended(false)), None, limit),
            "The sign-out did not finish."
        );
        let error = io::Error::new(io::ErrorKind::PermissionDenied, "permission denied");
        assert_eq!(
            failure(&Err(error), None, limit),
            "The sign-out did not start: permission denied."
        );
    }

    #[test]
    fn the_note_and_the_warning_say_why_in_one_sentence_each() {
        assert_eq!(
            still_signed_in("Claude Code", "archestra did not find claude."),
            "Claude Code may still hold its sign-in to the MCP gateway. archestra did not find claude."
        );
        assert_eq!(
            earlier_sign_in_stays("Claude Code", "No MCP server found with name: gw"),
            "Claude Code was not signed out of its earlier sign-in to the MCP gateway. No MCP server found with name: gw."
        );
    }
}
