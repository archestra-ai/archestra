//! The `claudeDesktopCredential` step: the credential Claude Desktop sends
//! to the LLM proxy.
//!
//! The program checks the credential with one small request before the
//! first change, so a setup whose proxy does not take it changes nothing.
//! It keeps the credential in the credential store of the system
//! ([`super::secret`]) and names itself as the profile's credential helper:
//! Claude Desktop runs `archestra token --url <deployment> --for
//! claude-desktop` and reads the credential from what it prints. The
//! profile holds the program's path and those arguments, never the
//! credential.
//!
//! Claude Desktop keeps what the helper printed for
//! [`HELPER_TTL_SECONDS`], which the step writes too. Beside a Claude
//! subscription the helper prints a token of the program's sign-in, which
//! lasts 15 minutes: it prints one that lasts longer than Claude Desktop
//! keeps it ([`HELPER_TOKEN_LASTS`]), else the proxy would refuse the
//! requests of the minutes between.
//!
//! A key of Archestra comes with the plan. The person's Claude subscription
//! does not: the program keeps the one it has while the proxy takes it,
//! else takes the one an installer of before wrote into the profile, else
//! signs the person in with the browser ([`super::sign_in`]).

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::{Value, json};

use super::secret::{self, Kept};
use super::sign_in::SUBSCRIPTION_PREFIX;
use super::{Check, Checked, SignInAsk};
use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::Document;
use crate::connect::plan::{DesktopCredential, Step};
use crate::connect::progress::Line;
use crate::connect::steps::{Record, StepCx, journal_change, set_key};
use crate::connect::undo::{DesktopSecretEntry, Undo};

/// What every failure of the step ends with: the check comes before the
/// first change.
const UNCHANGED: &str = "Claude Desktop's LLM proxy was not changed";

/// How long Claude Desktop keeps what the helper printed, in seconds
/// (`inferenceCredentialHelperTtlSec`).
pub(crate) const HELPER_TTL_SECONDS: u64 = 300;

/// How long the token of the sign-in that the helper prints must still
/// last: as long as Claude Desktop keeps it, and two minutes more for a
/// request that is on its way and for clocks that differ.
pub(crate) const HELPER_TOKEN_LASTS: u64 = HELPER_TTL_SECONDS + 120;

/// The arguments Claude Desktop runs the program with.
pub(crate) fn helper_args(deployment: &str) -> Vec<String> {
    [
        "token",
        "--url",
        &crate::connect::remote::origin_of(deployment),
        "--for",
        "claude-desktop",
    ]
    .map(str::to_owned)
    .to_vec()
}

pub(crate) fn apply(
    step: &Step,
    credential: &DesktopCredential,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&credential.file)?;
    let home = cx.env.home();
    let account = secret::account(&credential.deployment);
    // Read once, before anything is asked of the person: a store that
    // cannot be read ends the run here, not after a sign-in in the browser
    // whose result could not be kept.
    let before = secret::read(home, &account)
        .map_err(|reason| StepError::Failed(format!("{reason}. {UNCHANGED}")))?;
    secret::start_run(home, &account);
    let kept = obtain(credential, cx, home, before.as_ref(), &file)?;

    // A rollback keeps again what was kept before the run; a disconnect
    // takes it away.
    let mut entries = vec![journal_change(
        step,
        Some(Undo::ClaudeDesktopSecret(DesktopSecretEntry {
            account: account.clone(),
            was_present: before.is_some(),
        })),
        Some(Undo::ClaudeDesktopSecret(DesktopSecretEntry {
            account: account.clone(),
            was_present: false,
        })),
    )];
    record(&entries)?;
    // Before Claude Desktop is closed for the changes of its files: the
    // store is not one of them, and a Desktop that does not close must not
    // cost the person the sign-in to Claude they just made in the browser.
    if before.as_ref() != Some(&kept) {
        secret::replace(home, &account, before.as_ref(), &kept).map_err(|reason| {
            StepError::Failed(format!(
                "archestra could not keep the credential of the LLM proxy: {reason}"
            ))
        })?;
    }

    let program = crate::layout::program_path(home);
    for (name, value) in [
        (
            DesktopCredential::HELPER,
            Value::String(program.to_string_lossy().into_owned()),
        ),
        (
            DesktopCredential::HELPER_ARGS,
            json!(helper_args(&credential.deployment)),
        ),
        // The program's own promise: what the helper prints lasts longer.
        (DesktopCredential::HELPER_TTL, json!(HELPER_TTL_SECONDS)),
    ] {
        let first = entries.clone();
        let outcome = set_key(
            step,
            cx,
            &file,
            &[name.to_owned()],
            &value,
            false,
            false,
            &|current| {
                super::profile::of_an_earlier_setup(cx, step, &file, current, current == &value)
            },
            &mut |more| {
                let mut all = first.clone();
                all.extend_from_slice(more);
                record(&all)
            },
        )?;
        entries.extend(outcome.entries);
    }
    Ok(entries)
}

/// The profile names this program as its helper, for this deployment.
pub(crate) fn holds(credential: &DesktopCredential, cx: &StepCx<'_>) -> bool {
    let program = crate::layout::program_path(cx.env.home());
    cx.path(&credential.file)
        .ok()
        .and_then(|file| std::fs::read(file).ok())
        .and_then(|bytes| Document::parse(&bytes).ok())
        .is_some_and(|document| {
            document.get(&[DesktopCredential::HELPER.to_owned()])
                == Some(&Value::String(program.to_string_lossy().into_owned()))
                && document.get(&[DesktopCredential::HELPER_ARGS.to_owned()])
                    == Some(&json!(helper_args(&credential.deployment)))
                && document.get(&[DesktopCredential::HELPER_TTL.to_owned()])
                    == Some(&json!(HELPER_TTL_SECONDS))
        })
}

/// The setup's LLM proxy is in place as the plan has it: the profile names
/// this program as its helper, at the address of the plan.
fn in_place(credential: &DesktopCredential, cx: &StepCx<'_>) -> bool {
    holds(credential, cx)
        && cx
            .path(&credential.file)
            .ok()
            .and_then(|file| std::fs::read(file).ok())
            .and_then(|bytes| Document::parse(&bytes).ok())
            .is_some_and(|document| {
                document.get(&[DesktopCredential::BASE_URL.to_owned()])
                    == Some(&Value::String(credential.url.clone()))
            })
}

/// The credential, checked with the LLM proxy.
fn obtain(
    credential: &DesktopCredential,
    cx: &StepCx<'_>,
    home: &Path,
    before: Option<&Kept>,
    file: &Path,
) -> Result<Kept, StepError> {
    let failed = |reason: String| StepError::Failed(format!("{reason}. {UNCHANGED}"));
    // A subscription goes with the header of the program's sign-in, as the
    // credential helper sends it: the proxy takes it only so. The header
    // is a token that lasts a minute or so: each round of checks reads it
    // anew, as the sign-in in the browser between two of them can take
    // minutes.
    let with_identity = || -> Result<BTreeMap<String, String>, String> {
        let mut headers = credential.headers.clone();
        if credential.key.is_none() {
            let identity = cx
                .desktop
                .identity(home, &credential.deployment)
                .map_err(|reason| reason.trim_end_matches('.').to_owned())?;
            headers.extend(identity);
        }
        Ok(headers)
    };
    let headers = with_identity().map_err(failed)?;
    let check_with = |headers: &BTreeMap<String, String>, token: &str| {
        cx.desktop.check(&Check {
            url: &credential.url,
            headers,
            model: &credential.model,
            token,
            subscription: credential.key.is_none(),
        })
    };
    let check = |token: &str| check_with(&headers, token);
    // A check that fails for another reason than the credential (a limit
    // of the subscription, a proxy that does not answer for a moment) says
    // nothing of it. Where the setup already has this credential in place,
    // at this address, the run changes nothing of the LLM proxy: it goes
    // on with the rest of the plan and says that the check waits, in place
    // of keeping every update and every other part from the person.
    let unchanged = in_place(credential, cx);
    let unchecked = |kept: Kept, reason: String| {
        cx.progress.line(Line::Warn(format!(
            "{reason}. Claude Desktop keeps the credential it has: archestra could not check it now."
        )));
        kept
    };
    if let Some(key) = &credential.key {
        let kept = Kept {
            token: key.clone(),
            subscription: false,
        };
        return match check(key) {
            Checked::Accepted => Ok(kept),
            Checked::Refused => Err(failed(
                "The LLM proxy did not take the key of this setup".to_owned(),
            )),
            Checked::Failed(reason) if unchanged && before == Some(&kept) => {
                Ok(unchecked(kept, reason))
            }
            Checked::Failed(reason) => Err(failed(reason)),
        };
    }
    // The subscription the program keeps, then the one an installer of
    // before wrote into the profile, while the proxy takes it.
    let stored = before
        .filter(|kept| kept.subscription)
        .map(|kept| kept.token.clone());
    let in_profile = std::fs::read(file)
        .ok()
        .and_then(|bytes| Document::parse(&bytes).ok())
        .and_then(|document| {
            document
                .get(&[DesktopCredential::API_KEY.to_owned()])
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    // Only a subscription that the proxy refuses is given up. A check that
    // fails for another reason (the proxy does not answer, a limit) says
    // nothing of the subscription: the run ends with that reason, and
    // opens no sign-in for a subscription that works.
    let mut kept = None;
    for (token, of_the_setup) in stored
        .into_iter()
        .map(|token| (token, unchanged))
        .chain(in_profile.map(|token| (token, false)))
        .filter(|(token, _)| token.starts_with(SUBSCRIPTION_PREFIX))
    {
        match check(&token) {
            Checked::Accepted => {
                kept = Some(token);
                break;
            }
            Checked::Refused => {}
            Checked::Failed(reason) if of_the_setup => {
                return Ok(unchecked(
                    Kept {
                        token,
                        subscription: true,
                    },
                    reason,
                ));
            }
            Checked::Failed(reason) => return Err(failed(reason)),
        }
    }
    if let Some(token) = kept {
        cx.progress.line(Line::Ok(
            "Claude Desktop keeps its sign-in to your Claude subscription.".to_owned(),
        ));
        return Ok(Kept {
            token,
            subscription: true,
        });
    }
    // A run that no person asked for opens no page: the person would not
    // know what it is for.
    if cx.unattended {
        return Err(failed(
            "Claude Desktop needs your sign-in to Claude, which opens in the browser. Connect it yourself: \"Connect all\" in the menu of the tray icon, or `archestra connect claude-desktop`".to_owned(),
        ));
    }
    let token = cx
        .desktop
        .subscription(&SignInAsk {
            progress: cx.progress,
            cancel: cx.cancel,
            limit: cx.edit.timings.sign_in_limit,
        })
        .map_err(failed)?;
    let fresh = Kept {
        token,
        subscription: true,
    };
    // The person just signed in, and what follows can fail for a reason
    // that is not the credential's (the proxy does not answer, a limit):
    // the sign-in is kept for the next run, which checks it and asks for
    // no new one. Only one that the proxy refuses is given up. A key
    // of a setup that is in place stays where it is: that setup, which
    // this run leaves as it was, sends it.
    let keep_for_the_next_run = |reason: String| {
        let account = secret::account(&credential.deployment);
        let kept = before.is_none_or(|kept| kept.subscription)
            && secret::write(home, &account, &fresh).is_ok();
        if kept {
            failed(format!(
                "{reason}. Your sign-in to Claude is kept: the next connect does not ask for it again"
            ))
        } else {
            failed(reason)
        }
    };
    // The sign-in took its time: the header of before may have ended.
    let headers = with_identity().map_err(keep_for_the_next_run)?;
    match check_with(&headers, &fresh.token) {
        Checked::Accepted => Ok(fresh),
        Checked::Refused => Err(failed(
            "The LLM proxy did not take your Claude subscription".to_owned(),
        )),
        Checked::Failed(reason) => Err(keep_for_the_next_run(reason)),
    }
}
