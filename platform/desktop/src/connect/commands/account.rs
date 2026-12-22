//! The sign-in of this computer to a deployment (the CLI grant,
//! [`crate::grant`]): `archestra logout`, `archestra status`, `archestra
//! token`, and an app run with the LLM proxy off for one session.
//! `archestra login` is a connect of every app ([`super::connect`] with
//! `login`).

use std::ffi::OsString;
use std::io::Write;
use std::path::Path;

use serde_json::json;

use super::{ConnectArgs, DisconnectArgs, Exit, Host, connect, disconnect, disconnect_app};
use crate::connect::plan::Part;
use crate::connect::remote::{Remote, origin_of};
use crate::connect::{choice, receipt, remembered};
use crate::contexts;
use crate::grant::{self, GrantError, Purpose};

/// The variable that turns the LLM proxy off for one app session: the
/// proxy's helper then gives no header.
pub const LLM_PROXY_VARIABLE: &str = "ARCHESTRA_LLM_PROXY";

/// `archestra logout` and `archestra status`: the deployment, as `connect`
/// names it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct LogoutArgs {
    pub url: Option<String>,
    pub context: Option<String>,
    pub host: Option<String>,
    /// `logout --local`: forget the sign-in on this computer only, with no
    /// network.
    pub local: bool,
}

/// What `archestra token` prints a token for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenFor {
    Mcp,
    Llm,
    /// Claude Desktop's credential helper: the credential of its LLM proxy,
    /// with the sign-in's header beside it.
    ClaudeDesktop,
}

/// How `archestra token` prints it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenFormat {
    /// A JSON object of headers, for Claude Code's helpers.
    Headers,
    /// The token alone, for Codex's credential export.
    Raw,
}

/// `archestra token --url <url> --for mcp|llm [--resource <url>] [--format headers|raw]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TokenArgs {
    pub url: String,
    pub purpose: TokenFor,
    /// The gateway (`<origin>/v1/mcp/<gateway>`), for `mcp`.
    pub resource: Option<String>,
    pub format: TokenFormat,
    /// `--lasting <seconds>`: the token lasts that long yet, for an app
    /// that keeps what it was given (Claude Desktop keeps a helper's
    /// headers for five minutes). `None`: any token that still works.
    pub lasting: Option<u64>,
}

/// `archestra mcp-gateway --url <url> --resource <url>`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GatewayArgs {
    /// The Archestra of the sign-in.
    pub url: String,
    /// The gateway (`<origin>/v1/mcp/<gateway>`).
    pub resource: String,
}

/// `archestra --no-llm-proxy <app> [<args>]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunAppArgs {
    /// `claude` or `codex`.
    pub app: String,
    pub args: Vec<OsString>,
}

/// Signs this computer out of the deployment: the apps of the sign-in come
/// off, their setups end, and the sign-in ends in the deployment too.
pub fn logout(args: &LogoutArgs, host: &mut Host<'_>) -> Exit {
    let home = host.env.home().to_path_buf();
    let Some(origin) = deployment_of(args, &home, host) else {
        return Exit::Usage;
    };
    let shown = contexts::host_of(&origin);
    if !grant::holds_sign_in(&home, &origin) {
        // The sign-in ended by itself: a logout still leaves nothing that
        // a setup kept for the deployment.
        crate::connect::removal::forget_what_was_kept_for(&home, &origin);
        host.terminal
            .say(&format!("archestra is not signed in to {shown}."));
        return Exit::Done;
    }
    // The apps first: each sign-out and revoke needs the sign-in.
    let mut exit = Exit::Done;
    // Only the setups connected now: what other deployments remember of
    // the same apps stays theirs.
    for id in apps_of_grant(&home, &origin) {
        let Some(app) = crate::connect::apps::find(&id) else {
            continue;
        };
        if !disconnect_app(app, host) {
            exit = Exit::Failed;
        }
    }
    // Also what a connect that did not end kept for the deployment.
    crate::connect::removal::forget_what_was_kept_for(&home, &origin);
    if args.local {
        return match grant::forget(&home, &origin) {
            Ok(()) => {
                host.terminal.say(&format!(
                    "archestra forgot its sign-in to {shown} on this computer. It stays in Archestra until it ends: an admin can end it there sooner."
                ));
                exit
            }
            Err(error) => {
                host.terminal.warn(&error.to_string());
                Exit::Failed
            }
        };
    }
    // A device of the grant first: it authenticates its removal with the
    // grant, which the sign-out ends. A device with a key goes after a
    // sign-out that went well, as it always did.
    let keyless = device_of_grant(&home, &origin);
    let mut device = keyless.then(|| sign_out_device(&home, &origin)).flatten();
    let signed_out = Remote::new(&origin)
        .map_err(|error| error.to_string())
        .and_then(|remote| {
            runtime()
                .block_on(grant::sign_out(&home, &remote.with_home(&home)))
                .map_err(|error| error.to_string())
        });
    match signed_out {
        Ok(()) => {
            host.terminal
                .say(&format!("archestra is signed out of {shown}."));
            if !keyless {
                device = sign_out_device(&home, &origin);
            }
            if let Some(line) = device {
                host.terminal.say(&line);
            }
            exit
        }
        Err(error) => {
            host.terminal.warn(&format!(
                "archestra could not sign out of {shown}: {error}. Run `archestra logout` again when {shown} answers, or `archestra logout --local` to forget the sign-in on this computer only."
            ));
            // What already happened to the device of the grant.
            if let Some(line) = device {
                host.terminal.say(&line);
            }
            Exit::Failed
        }
    }
}

/// The MCP bridge of the context of `origin` is a device of the grant, with
/// no key of its own, as its config file says. Reads no secret.
fn device_of_grant(home: &Path, origin: &str) -> bool {
    let Ok(contexts) = contexts::load(home).ready() else {
        return false;
    };
    contexts
        .contexts
        .iter()
        .find(|context| origin_of(&context.base_url) == origin)
        .and_then(|context| context.bridge_config_path(home))
        .and_then(|path| crate::bridge::config::Config::load(&path).ok().flatten())
        .is_some_and(|config| config.control_plane.grant)
}

/// Prints a short-lived token of the grant for an app. With the LLM proxy
/// off for the session, or signed out, the proxy's headers are none: the
/// app's model requests go out as they would without Archestra.
pub fn token(args: &TokenArgs, home: &Path, out: &mut dyn Write, err: &mut dyn Write) -> Exit {
    // An app runs this as its helper, and may start it with another `HOME`
    // than the one the program was installed for.
    let installed = home_of_program();
    let home = installed.as_deref().unwrap_or(home);
    if args.purpose == TokenFor::ClaudeDesktop {
        return claude_desktop_token(args, home, out, err);
    }
    let off = std::env::var(LLM_PROXY_VARIABLE).is_ok_and(|value| value == "off");
    if args.purpose == TokenFor::Llm && off {
        return print_headers(out, args, None);
    }
    let origin = origin_of(&args.url);
    let purpose = match (args.purpose, &args.resource) {
        (TokenFor::Llm | TokenFor::ClaudeDesktop, _) => Purpose::Llm,
        (TokenFor::Mcp, Some(resource)) => Purpose::Mcp {
            resource: resource.clone(),
        },
        (TokenFor::Mcp, None) => {
            let _ = writeln!(
                err,
                "archestra token --for mcp needs --resource <gateway URL>"
            );
            return Exit::Usage;
        }
    };
    let remote = match Remote::new(&origin) {
        Ok(remote) => remote.with_home(home),
        Err(error) => {
            let _ = writeln!(err, "{error}");
            return Exit::Usage;
        }
    };
    match runtime().block_on(grant::token_lasting(
        home,
        &remote,
        &purpose,
        args.lasting.unwrap_or(0),
    )) {
        Ok(held) => match args.format {
            TokenFormat::Raw => {
                let _ = writeln!(out, "{}", held.token);
                Exit::Done
            }
            TokenFormat::Headers => print_headers(out, args, Some(&held.token)),
        },
        Err(error) => {
            let _ = writeln!(err, "{error}");
            if args.purpose == TokenFor::Llm
                && args.format == TokenFormat::Headers
                && let GrantError::SignedOut(_) = error
            {
                return print_headers(out, args, None);
            }
            Exit::Failed
        }
    }
}

/// Serves the MCP gateway of the sign-in as a local MCP server, on the
/// standard input and output, until the app that started it closes them
/// ([`crate::connect::desktop::relay`]). Nothing but MCP messages goes to
/// the standard output.
pub fn mcp_gateway(args: &GatewayArgs, home: &Path, err: &mut dyn Write) -> Exit {
    use crate::connect::desktop::relay::{Relay, Tokens};
    // The app starts this with its own environment: see `token`.
    let installed = home_of_program();
    let home = installed.as_deref().unwrap_or(home).to_path_buf();
    let remote = match Remote::new(&origin_of(&args.url)) {
        Ok(remote) => remote.with_home(&home),
        Err(error) => {
            let _ = writeln!(err, "{error}");
            return Exit::Usage;
        }
    };
    let http = match crate::bridge::http_client() {
        Ok(http) => http,
        Err(error) => {
            let _ = writeln!(err, "archestra could not start: {error}");
            return Exit::Failed;
        }
    };
    let purpose = Purpose::Mcp {
        resource: args.resource.clone(),
    };
    let tokens: Tokens = Box::new(move || {
        let (home, remote, purpose) = (home.clone(), remote.clone(), purpose.clone());
        Box::pin(async move {
            grant::token_for(&home, &remote, &purpose)
                .await
                .map(|held| held.token)
                .map_err(|error| error.to_string())
        })
    });
    let relay = std::rc::Rc::new(Relay::new(
        http,
        args.resource.clone(),
        tokens,
        Box::new(std::io::stdout()),
    ));
    // The lines of the app, read on a thread of their own: the end of the
    // input ends the server.
    let (lines, read) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::BufRead::lines(std::io::stdin().lock()) {
            let Ok(line) = line else { break };
            if lines.send(line).is_err() {
                break;
            }
        }
    });
    runtime().block_on(tokio::task::LocalSet::new().run_until(relay.serve(read)));
    Exit::Done
}

/// Runs `claude` or `codex` with the LLM proxy off for this session only:
/// its model requests go to the provider as they would without Archestra.
/// The tools of the MCP gateway stay.
pub fn run_without_llm_proxy(args: &RunAppArgs) -> Result<u8, String> {
    let (program, mut extra): (&str, Vec<OsString>) = match args.app.as_str() {
        // Settings of `--settings` come before the user's, and their `env`
        // before the shell's: the base URL is the default one again.
        "claude" => (
            "claude",
            vec![
                "--settings".into(),
                json!({ "env": { "ANTHROPIC_BASE_URL": "", LLM_PROXY_VARIABLE: "off" } })
                    .to_string()
                    .into(),
            ],
        ),
        // The built-in provider in place of Archestra's.
        "codex" => (
            "codex",
            vec!["-c".into(), "model_provider=\"openai\"".into()],
        ),
        other => {
            return Err(format!(
                "archestra --no-llm-proxy runs claude or codex, not {other}"
            ));
        }
    };
    extra.extend(args.args.iter().cloned());
    let mut command = std::process::Command::new(program);
    command.args(&extra).env(LLM_PROXY_VARIABLE, "off");
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let error = command.exec();
        Err(format!("archestra could not start {program}: {error}"))
    }
    #[cfg(not(unix))]
    {
        let status = command
            .status()
            .map_err(|error| format!("archestra could not start {program}: {error}"))?;
        Ok(u8::try_from(status.code().unwrap_or(1)).unwrap_or(1))
    }
}

// ===================================================================
// Internal helpers

/// The home folder that the running program was installed for, when it
/// runs from `<home>/.archestra/bin`: an app that runs it as a helper may
/// start it with another `HOME`.
fn home_of_program() -> Option<std::path::PathBuf> {
    let program = std::env::current_exe().ok()?;
    let home = program.parent()?.parent()?.parent()?.to_path_buf();
    (crate::layout::program_path(&home) == program).then_some(home)
}

/// What Claude Desktop reads from its credential helper: the credential it
/// sends as its bearer token, and the headers to add. A Claude
/// subscription goes with the header of the sign-in, which names the
/// person; signed out, it goes alone.
fn claude_desktop_token(
    args: &TokenArgs,
    home: &Path,
    out: &mut dyn Write,
    err: &mut dyn Write,
) -> Exit {
    use crate::connect::desktop::secret;
    let kept = match secret::read(home, &secret::account(&args.url)) {
        Ok(Some(kept)) => kept,
        Ok(None) => {
            let _ = writeln!(
                err,
                "Claude Desktop's credential for {} is not on this computer. Run `archestra connect claude-desktop` again.",
                origin_of(&args.url)
            );
            return Exit::Failed;
        }
        Err(reason) => {
            let _ = writeln!(err, "{reason}");
            return Exit::Failed;
        }
    };
    let mut headers = std::collections::BTreeMap::new();
    // Signed out, a subscription goes alone. Signed in, it never does: a
    // header that could not be read now (the network for a moment) fails
    // the helper, so that Claude Desktop asks again. It would keep an
    // answer with no header for minutes, and the proxy refuses that.
    let signed_in = grant::signed_in(home, &origin_of(&args.url)).is_some();
    if kept.subscription && signed_in {
        match crate::connect::desktop::identity_headers(
            home,
            &args.url,
            crate::connect::desktop::credential::HELPER_TOKEN_LASTS,
        ) {
            Ok(identity) => headers = identity,
            Err(error) => {
                let _ = writeln!(err, "{error}");
                return Exit::Failed;
            }
        }
    }
    let _ = writeln!(
        out,
        "{}",
        json!({ "token": kept.token, "headers": headers })
    );
    Exit::Done
}

fn print_headers(out: &mut dyn Write, args: &TokenArgs, token: Option<&str>) -> Exit {
    let headers = match (token, args.purpose) {
        (None, _) => json!({}),
        (Some(token), TokenFor::Mcp) => json!({ "Authorization": format!("Bearer {token}") }),
        (Some(token), TokenFor::Llm | TokenFor::ClaudeDesktop) => {
            json!({ "X-Archestra-Virtual-Key": format!("Bearer {token}") })
        }
    };
    let _ = writeln!(out, "{headers}");
    Exit::Done
}

/// The origin of the deployment of `args`, as `connect` picks it.
fn deployment_of(args: &LogoutArgs, home: &Path, host: &mut Host<'_>) -> Option<String> {
    let named = contexts::Named::new(args.context.as_deref(), args.host.as_deref());
    match contexts::base_url_of_run(home, args.url.as_deref(), named) {
        Ok(base_url) => Some(origin_of(&base_url)),
        Err(error) => {
            host.terminal.warn(&error.to_string());
            None
        }
    }
}

/// `archestra parts [on|off <part>]`: what this computer connects, for
/// every app and every deployment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartsArgs {
    /// `None`: show the choice.
    pub set: Option<(Part, bool)>,
    pub url: Option<String>,
    pub context: Option<String>,
    pub host: Option<String>,
    /// The tray icon's run: an approval in the browser is not started.
    pub grant_only: bool,
}

/// Shows or changes what this computer connects. A change applies to every
/// app connected to the deployment now; the others take it when they
/// connect.
pub fn parts(args: &PartsArgs, host: &mut Host<'_>) -> Exit {
    let home = host.env.home().to_path_buf();
    let Some((part, on)) = args.set else {
        let off = choice::off(&home);
        for part in choice::CHOOSABLE {
            let state = if off.contains(&part) { "off" } else { "on" };
            host.terminal
                .say(&format!("{:<14}{state}", choice::label(part)));
        }
        return Exit::Done;
    };
    if let Err(error) = choice::set(&home, part, on) {
        host.terminal
            .warn(&format!("archestra could not keep the choice: {error}"));
        return Exit::Failed;
    }
    if on {
        forget_kept_off(&home, part);
    }
    let Some(origin) = deployment_of(
        &LogoutArgs {
            url: args.url.clone(),
            context: args.context.clone(),
            host: args.host.clone(),
            local: false,
        },
        &home,
        host,
    ) else {
        // No deployment: the choice is kept for the next connect.
        return Exit::Done;
    };
    let mut exit = Exit::Done;
    for id in apps_of(&home, &origin) {
        let changed = if on {
            connect(
                &ConnectArgs {
                    app: Some(id),
                    url: Some(origin.clone()),
                    yes: true,
                    parts: vec![part],
                    grant_only: args.grant_only,
                    no_open: args.grant_only,
                    ..ConnectArgs::default()
                },
                host,
            )
        } else {
            // The setup's fresh plan with the part off: what the setup has
            // of the part goes, and what an earlier setup left of it that
            // no receipt keeps goes too. Never an approval: with no fresh
            // plan, the receipt's part comes off as it is.
            let refreshed = keeps_setups(&home, &origin).then(|| {
                connect(
                    &ConnectArgs {
                        app: Some(id.clone()),
                        url: Some(origin.clone()),
                        yes: true,
                        grant_only: true,
                        no_open: true,
                        ..ConnectArgs::default()
                    },
                    host,
                )
            });
            if has_part(&home, &id, part) {
                disconnect(
                    &DisconnectArgs {
                        app: Some(id),
                        yes: true,
                        parts: vec![part],
                        ..DisconnectArgs::default()
                    },
                    host,
                )
            } else {
                // Nothing of the part in the receipt: the refresh was the
                // only way to take out what an earlier setup left.
                refreshed.unwrap_or(Exit::Done)
            }
        };
        if changed != Exit::Done {
            exit = Exit::Failed;
        }
    }
    if exit == Exit::Done {
        host.terminal.say(&format!(
            "{} is {} for every app.",
            choice::label(part),
            if on { "on" } else { "off" }
        ));
    }
    exit
}

/// The deployment of `origin` gives a connected app its setup's fresh plan
/// with no approval.
pub(super) fn keeps_setups(home: &Path, origin: &str) -> bool {
    contexts::load(home).ready().is_ok_and(|contexts| {
        contexts
            .contexts
            .iter()
            .any(|context| origin_of(&context.base_url) == origin && context.setup_refresh)
    })
}

/// The receipt of the app still has changes of `part`.
fn has_part(home: &Path, id: &str, part: Part) -> bool {
    receipt::load(home, id)
        .ok()
        .flatten()
        .is_some_and(|receipt| receipt.undo.iter().any(|entry| entry.part == Some(part)))
}

/// `part` is on again: no app keeps it off on this computer, of any
/// deployment it remembers.
fn forget_kept_off(home: &Path, part: Part) {
    let Ok(contexts) = contexts::load(home).ready() else {
        return;
    };
    for context in &contexts.contexts {
        for (_, mut record) in remembered::of_context(home, context) {
            if !record.off.contains(&part) {
                continue;
            }
            record.off.retain(|kept| *kept != part);
            if let Err(error) = remembered::save(home, context, &record) {
                tracing::warn!(%error, "a remembered setup keeps the part off");
            }
        }
    }
}

/// The device of the MCP bridge and the session uploads at `origin` goes
/// with the sign-in: its bridge turns off and Archestra removes the device.
/// The bridge's config file keeps its MCP servers; the next sign-in
/// registers the device again. What the logout says of it, when there was
/// a device.
fn sign_out_device(home: &Path, origin: &str) -> Option<String> {
    let contexts = contexts::load(home).ready().ok()?;
    let path = contexts
        .contexts
        .iter()
        .find(|context| origin_of(&context.base_url) == origin)?
        .bridge_config_path(home)?;
    let config = crate::bridge::config::Config::load_with_key(&path)
        .ok()
        .flatten()?;
    if origin_of(&config.control_plane.base_url) != origin {
        return None;
    }
    // Off for the logout: the next login turns it on again. One that the
    // person stopped stays stopped.
    let was_on = crate::bridge::turn_off_for_sign_out(&path).unwrap_or_else(|error| {
        tracing::warn!(%error, "the MCP bridge was not turned off");
        false
    });
    // A key that Archestra did not remove stays, refused from now on: the
    // bridge and the uploads sign in again when they meet the refusal.
    let removal = runtime().block_on(crate::bridge::remove::unlink(&path));
    let bridge = if was_on {
        " The MCP bridge is stopped: `archestra login` starts it again."
    } else {
        ""
    };
    Some(match removal {
        crate::bridge::remove::DeviceRemoval::Failed { reason, .. } => format!(
            "Archestra did not remove this device ({reason}): remove it under Account > Devices.{bridge}"
        ),
        _ => format!("This device is signed out too.{bridge}"),
    })
}

/// The apps connected to the deployment of `origin` on this computer.
fn apps_of(home: &Path, origin: &str) -> Vec<String> {
    crate::connect::apps::APPS
        .iter()
        .filter_map(|app| receipt::load(home, app.id).ok().flatten())
        .filter(|receipt| origin_of(&receipt.base_url) == origin)
        .map(|receipt| receipt.client_id)
        .collect()
}

/// The apps whose receipt is a setup of the grant of `origin`.
pub(crate) fn apps_of_grant(home: &Path, origin: &str) -> Vec<String> {
    crate::connect::apps::APPS
        .iter()
        .filter_map(|app| receipt::load(home, app.id).ok().flatten())
        .filter(|receipt| {
            origin_of(&receipt.base_url) == origin
                && grant::marked_setup(&receipt.revoke_token).is_some()
        })
        .map(|receipt| receipt.client_id)
        .collect()
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(purpose: TokenFor, format: TokenFormat) -> TokenArgs {
        TokenArgs {
            lasting: None,
            url: "https://a.example.com".to_owned(),
            purpose,
            resource: (purpose == TokenFor::Mcp)
                .then(|| "https://a.example.com/v1/mcp/1".to_owned()),
            format,
        }
    }

    /// Claude Desktop keeps what its helper printed for minutes. Signed
    /// in, a subscription never goes without the header that names the
    /// person: when that header cannot be read now, the helper fails, and
    /// Claude Desktop asks again. Signed out, the subscription goes alone.
    #[test]
    fn claude_desktops_helper_fails_where_the_sign_ins_header_cannot_be_read() {
        use crate::connect::desktop::secret::{self, Kept};
        let home = tempfile::tempdir().expect("home");
        // Nothing listens there: the header cannot be fetched.
        let deployment = "http://127.0.0.1:9";
        let subscription = Kept {
            token: "sk-ant-oat01-of-the-person".to_owned(),
            subscription: true,
        };
        secret::write(home.path(), &secret::account(deployment), &subscription).expect("kept");
        let helper = TokenArgs {
            url: deployment.to_owned(),
            ..args(TokenFor::ClaudeDesktop, TokenFormat::Headers)
        };
        let run = || {
            let (mut out, mut err) = (Vec::new(), Vec::new());
            let exit = claude_desktop_token(&helper, home.path(), &mut out, &mut err);
            (exit, String::from_utf8(out).expect("text"))
        };

        // Signed out: the subscription alone, as before the sign-in.
        let (exit, printed) = run();
        assert_eq!(exit, Exit::Done);
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&printed).expect("JSON"),
            json!({ "token": "sk-ant-oat01-of-the-person", "headers": {} })
        );

        // Signed in, and the deployment does not answer: nothing is
        // printed for Claude Desktop to keep.
        crate::grant::sign_in_for_tests(home.path(), deployment, "ada@example.com");
        let (exit, printed) = run();
        assert_eq!(exit, Exit::Failed);
        assert_eq!(printed, "");
    }

    #[test]
    fn the_headers_of_each_purpose() {
        let mut out = Vec::new();
        print_headers(
            &mut out,
            &args(TokenFor::Mcp, TokenFormat::Headers),
            Some("t1"),
        );
        print_headers(
            &mut out,
            &args(TokenFor::Llm, TokenFormat::Headers),
            Some("t2"),
        );
        assert_eq!(
            String::from_utf8(out).unwrap(),
            "{\"Authorization\":\"Bearer t1\"}\n{\"X-Archestra-Virtual-Key\":\"Bearer t2\"}\n"
        );
    }

    /// Signed out, the model requests go out with no header of Archestra:
    /// the app keeps working. The tools have no token to send and fail.
    #[test]
    fn signed_out_the_llm_headers_are_none_and_mcp_fails() {
        let home = tempfile::tempdir().unwrap();
        let (mut out, mut err) = (Vec::new(), Vec::new());
        let llm = token(
            &args(TokenFor::Llm, TokenFormat::Headers),
            home.path(),
            &mut out,
            &mut err,
        );
        assert_eq!(
            (llm, String::from_utf8(out).unwrap().as_str()),
            (Exit::Done, "{}\n")
        );
        assert!(String::from_utf8(err).unwrap().contains("archestra login"));

        let (mut out, mut err) = (Vec::new(), Vec::new());
        for purpose in [TokenFor::Mcp, TokenFor::Llm] {
            let code = token(
                &args(purpose, TokenFormat::Raw),
                home.path(),
                &mut out,
                &mut err,
            );
            assert_eq!(code, Exit::Failed, "{purpose:?}");
        }
        assert!(out.is_empty());
    }
}
