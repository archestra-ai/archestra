//! The status of an app's setup on this computer: its parts and its
//! sign-in to the MCP gateway. One read-only function ([`app_status`]) for
//! `archestra connect --list` and the tray icon. It may be slow: where the
//! plan says how, it asks the app whether it is signed in, so a caller with
//! a window runs it off the UI thread.

use std::time::Duration;

use super::command::{CommandRunner, Limited, run_limited};
use super::paths::{Environment, Paths};
use super::plan::SignInCheck;
use super::receipt::{
    self, PART_DONE, PART_NEEDS_STEP, PART_OFF, PartStatus, Receipt, ReceiptError, SIGN_IN_FAILED,
    SIGN_IN_NEEDED, SIGNED_IN, SignInStatus,
};
use super::transaction::command_env;

/// How long the app may take to say whether it is signed in. Claude Code
/// answers in well under a second; with a gateway it cannot reach, it
/// waits 30 seconds before it says so.
pub const CHECK_LIMIT: Duration = Duration::from_secs(20);

/// The name of the connection of an app to the MCP gateway (its sign-in)
/// in the lines a person reads.
pub const SIGN_IN_LABEL: &str = "Connection to the MCP gateway";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppStatus {
    /// The parts of the setup, in the order shown. Empty: the setup was
    /// made by a program of before, which kept none.
    pub parts: Vec<PartStatus>,
    pub sign_in: Option<SignInNow>,
}

impl AppStatus {
    /// The sign-in is there, or the setup has none.
    pub fn signed_in(&self) -> bool {
        self.sign_in
            .as_ref()
            .is_none_or(|sign_in| sign_in.status.is_done())
    }
}

/// The sign-in as the app says it is now, or as it was recorded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignInNow {
    pub status: SignInStatus,
    /// The app said so now; else it is the recorded state.
    pub asked: bool,
}

/// The status of the app's setup, from its receipt. `None`: no receipt.
pub fn app_status(
    env: &Environment,
    runner: &dyn CommandRunner,
    client_id: &str,
) -> Result<Option<AppStatus>, ReceiptError> {
    Ok(receipt::load(env.home(), client_id)?.map(|receipt| status_of(env, runner, &receipt)))
}

/// The status of the setup of a receipt. Asks the app when the receipt has
/// a check; a check that cannot run keeps the recorded state.
pub fn status_of(env: &Environment, runner: &dyn CommandRunner, receipt: &Receipt) -> AppStatus {
    let sign_in = receipt.sign_in.as_ref().map(|recorded| {
        let said = recorded
            .check
            .as_ref()
            .and_then(|check| ask_app(env, runner, &receipt.client_id, &receipt.paths, check));
        let state = match said {
            Some(true) => SIGNED_IN,
            // A sign-in that failed stays failed until one is done.
            Some(false) if recorded.state == SIGN_IN_FAILED => SIGN_IN_FAILED,
            Some(false) => SIGN_IN_NEEDED,
            None => recorded.state.as_str(),
        };
        SignInNow {
            status: SignInStatus {
                state: state.to_owned(),
                ..recorded.clone()
            },
            asked: said.is_some(),
        }
    });
    AppStatus {
        parts: receipt.parts_with_off(),
        sign_in,
    }
}

/// The status as the receipt recorded it, without asking the app.
pub fn recorded(receipt: &Receipt) -> AppStatus {
    AppStatus {
        parts: receipt.parts_with_off(),
        sign_in: receipt.sign_in.as_ref().map(|status| SignInNow {
            status: status.clone(),
            asked: false,
        }),
    }
}

/// Asks the app whether it is signed in. `None`: the app is not found, the
/// command failed or took too long, or its output does not say.
pub fn ask_app(
    env: &Environment,
    runner: &dyn CommandRunner,
    client_id: &str,
    paths: &Paths,
    check: &SignInCheck,
) -> Option<bool> {
    let command_env = command_env(env, paths, client_id);
    let program = runner.find(check.argv.first()?, &command_env)?;
    let mut output = String::new();
    let ended = run_limited(
        &program,
        &check.argv[1..],
        &command_env,
        CHECK_LIMIT,
        false,
        &mut |line| {
            output.push_str(line);
            output.push('\n');
        },
    );
    match ended {
        Ok(Limited::Ended(true)) => check.read(&output),
        _ => None,
    }
}

/// The line of a part, as `archestra connect` ends and `--list` shows it.
pub fn part_line(part: &PartStatus) -> String {
    let label = &part.label;
    let detail = part.detail.as_deref().unwrap_or_default();
    match part.state.as_str() {
        PART_DONE if detail.is_empty() => format!("{label}: Connected"),
        PART_DONE => format!("{label}: {detail}"),
        PART_OFF => format!("{label}: Off"),
        PART_NEEDS_STEP => format!("{label}: Needs a manual step. {detail}")
            .trim_end()
            .to_owned(),
        other => format!("{label}: {other}. {detail}").trim_end().to_owned(),
    }
}

/// The line of the sign-in.
pub fn sign_in_line(sign_in: &SignInStatus) -> String {
    let how_to = sign_in.how_to.trim();
    match sign_in.state.as_str() {
        SIGNED_IN => format!("{SIGN_IN_LABEL}: Connected"),
        SIGN_IN_FAILED => format!("{SIGN_IN_LABEL}: Did not finish. To connect: {how_to}"),
        _ => format!("{SIGN_IN_LABEL}: Needed. To connect: {how_to}"),
    }
    .trim_end()
    .to_owned()
}

/// The lines of a status: one per part, then the sign-in.
pub fn status_lines(status: &AppStatus) -> Vec<String> {
    status
        .parts
        .iter()
        .map(part_line)
        .chain(
            status
                .sign_in
                .iter()
                .map(|sign_in| sign_in_line(&sign_in.status)),
        )
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn part(name: &str, label: &str, state: &str, detail: Option<&str>) -> PartStatus {
        PartStatus {
            part: name.to_owned(),
            label: label.to_owned(),
            state: state.to_owned(),
            detail: detail.map(str::to_owned),
        }
    }

    #[test]
    fn a_status_reads_as_one_line_per_part_and_the_sign_in() {
        let sign_in = SignInStatus {
            state: SIGN_IN_NEEDED.to_owned(),
            at: None,
            argv: None,
            how_to: "Start claude, run /mcp, pick \"gw\" and sign in.".to_owned(),
            check: None,
            terminal: false,
            sign_out: None,
        };
        let status = AppStatus {
            parts: vec![
                part("tools", "Tools", PART_DONE, Some("Added as \"gw\"")),
                part("proxy", "LLM proxy", PART_DONE, None),
                part(
                    "plugins",
                    "Plugins",
                    PART_NEEDS_STEP,
                    Some("Run 'claude plugin install x'."),
                ),
            ],
            sign_in: Some(SignInNow {
                status: sign_in.clone(),
                asked: false,
            }),
        };
        assert!(!status.signed_in());
        assert_eq!(
            status_lines(&status),
            [
                "Tools: Added as \"gw\"",
                "LLM proxy: Connected",
                "Plugins: Needs a manual step. Run 'claude plugin install x'.",
                "Connection to the MCP gateway: Needed. To connect: Start claude, run /mcp, pick \"gw\" and sign in.",
            ]
        );
        let done = SignInStatus {
            state: SIGNED_IN.to_owned(),
            ..sign_in.clone()
        };
        // No line a person reads says "Done" for a sign-in.
        assert_eq!(
            sign_in_line(&done),
            "Connection to the MCP gateway: Connected"
        );
        let failed = SignInStatus {
            state: SIGN_IN_FAILED.to_owned(),
            ..sign_in
        };
        assert!(
            sign_in_line(&failed).starts_with("Connection to the MCP gateway: Did not finish.")
        );
    }
}
