//! The CLI grant: what `archestra login` gets for one approval in the
//! browser, and the only long-lived credential of this computer for a
//! deployment.
//!
//! - The refresh token is in the credential store of the system
//!   ([`secrets`]), never in the configuration of an app.
//! - `~/.archestra/grants/<key>.json` (mode 0600) holds who signed in and
//!   where the refresh token is: no secret. The short-lived tokens, while
//!   they last (the 15-minute `connect` token of the program, and the tokens
//!   it exchanged it for: `mcp` for one gateway, `llm:proxy`), are in the
//!   same store as the refresh token: one item of the system store
//!   ([`tokens_account`]), or the file where the computer has no system
//!   store. A file of an older program that has them is rewritten without
//!   them at the next refresh or exchange.
//! - The tray icon reads only the file ([`signed_in`]): a read of the system
//!   store from the app of the tray icon, another program than `archestra`
//!   for the Keychain of macOS, would ask the person for their password.
//! - A refresh rotates the refresh token, so every refresh runs under the
//!   grant's lock (`<key>.lock`) and reads the file and the store again once
//!   it holds the lock: two apps that ask for a token at once refresh once.
//!
//! A setup of the grant keeps no token of its own: its receipt holds
//! [`marker`], and a call to the deployment ([`crate::connect::remote`])
//! sends a fresh `connect` token and the setup's id in its place.

pub mod secrets;

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use thiserror::Error;

use crate::connect::lock::{LockError, OwnedLock};
use crate::connect::remote::{Remote, RemoteError};
pub use secrets::Store;

/// The first-party OAuth client of the program.
pub const CLIENT_ID: &str = "archestra-cli";

/// A short-lived token is renewed this long before it ends.
const EARLY: u64 = 60;

/// What a receipt holds in place of a setup token, for a setup of the grant.
const MARKER: &str = "archestra-grant:";

const FORMAT: u64 = 1;
const LOCK_WAIT: Duration = Duration::from_secs(20);
const LOCK_STALE: Duration = Duration::from_secs(30);

const TOKEN_ROUTE: &str = "/api/auth/oauth2/token";
const REVOKE_ROUTE: &str = "/api/auth/oauth2/revoke";
const GRANT_ROUTE: &str = "/api/client-connections/grant";
const WHOAMI_ROUTE: &str = "/api/client-connections/whoami";

/// The receipt token of a setup of the grant.
pub fn marker(setup_id: &str) -> String {
    format!("{MARKER}{setup_id}")
}

/// The setup a receipt token of the grant names. `None`: a setup token of
/// its own.
pub fn marked_setup(token: &str) -> Option<&str> {
    token.strip_prefix(MARKER).filter(|id| !id.is_empty())
}

/// What a file keeps for a setup's own token (a setup of a deployment from
/// before the CLI grant) that is in the credential store of the system:
/// the receipt, what a context remembers and a revoke that waits name it,
/// and only a call to the deployment reads it ([`kept_token`]).
const KEPT: &str = "archestra-kept:";

/// Keeps a setup's own token in the credential store of the system, under
/// `id` (the setup's id, else a digest of the token), and gives what files
/// keep in its place. A marker of the grant, a token kept already, and any
/// token on a computer with no store (or whose store refuses it) stay as
/// they are: such a computer keeps it in its files of mode 0600.
pub fn keep_token(id: &str, token: &str) -> String {
    if token.starts_with(MARKER)
        || token.starts_with(KEPT)
        || token.is_empty()
        || secrets::preferred() != Store::System
    {
        return token.to_owned();
    }
    let id = if id.is_empty() {
        key(token)
    } else {
        id.to_owned()
    };
    match secrets::write(&kept_account(&id), token) {
        Ok(()) => format!("{KEPT}{id}"),
        Err(error) => {
            tracing::warn!(%error, "the token of the setup stays in its file");
            token.to_owned()
        }
    }
}

/// A setup's own token for a call to the deployment: from the credential
/// store when a file keeps it there ([`keep_token`]), else the token
/// itself. `None`: the store has it no more (removed by hand, or a store of
/// another computer): the setup can no longer be named. Reads the store: for
/// `archestra`, never for the tray icon.
/// A setup's own token that an earlier build kept in the system store,
/// which a dev build never reads ([`secrets::dev_build`]): only the release
/// can revoke its setup.
pub fn kept_out_of_reach(token: &str) -> bool {
    token.starts_with(KEPT) && secrets::dev_build()
}

pub fn kept_token(token: &str) -> Result<Option<String>, GrantError> {
    let Some(id) = token.strip_prefix(KEPT).filter(|id| !id.is_empty()) else {
        return Ok(Some(token.to_owned()));
    };
    Ok(secrets::read(&kept_account(id))?)
}

/// Takes a token that [`keep_token`] kept out of the credential store: its
/// setup is revoked. Any other token has nothing there.
pub fn forget_kept(token: &str) {
    if let Some(id) = token.strip_prefix(KEPT).filter(|id| !id.is_empty())
        && let Err(error) = secrets::delete(&kept_account(id))
    {
        tracing::warn!(%error, "the token of a revoked setup stays in the credential store");
    }
}

/// The account of a setup's own token in the credential store.
fn kept_account(id: &str) -> String {
    format!("setup {id}")
}

/// The person and organization of a grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Account {
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub organization_name: Option<String>,
}

impl Account {
    /// `ada@example.com (Example Inc)`.
    pub fn describe(&self) -> String {
        match &self.organization_name {
            Some(organization) => format!("{} ({organization})", self.email),
            None => self.email.clone(),
        }
    }
}

/// What this computer holds of a sign-in, as `archestra status` shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SignedIn {
    pub origin: String,
    pub account: Account,
    pub store: Store,
    /// Seconds since 1970.
    pub signed_in_at: u64,
    /// When the deployment last gave this computer a token of the sign-in,
    /// in seconds since 1970: the last time an app or the program used it
    /// there, as the deployment's "Last active" of the device counts it.
    pub last_used_at: u64,
}

/// What a short-lived token is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purpose {
    /// The MCP gateway at `resource` (`<origin>/v1/mcp/<gateway>`).
    Mcp { resource: String },
    /// The LLM proxy.
    Llm,
}

impl Purpose {
    fn scope(&self) -> &'static str {
        match self {
            Self::Mcp { .. } => "mcp",
            Self::Llm => "llm:proxy",
        }
    }

    fn key(&self) -> String {
        match self {
            Self::Mcp { resource } => format!("mcp {resource}"),
            Self::Llm => "llm".to_owned(),
        }
    }
}

#[derive(Debug, Error)]
pub enum GrantError {
    #[error("archestra is not signed in to {0}. Run `archestra login`.")]
    SignedOut(String),
    #[error(transparent)]
    Remote(#[from] RemoteError),
    #[error("{origin} refused the sign-in ({status}): {reason}")]
    Refused {
        origin: String,
        status: u16,
        reason: String,
    },
    #[error("archestra could not keep the sign-in in the {0}")]
    Store(#[from] secrets::SecretError),
    #[error("archestra could not read or write {}: {source}", path.display())]
    File { path: PathBuf, source: io::Error },
    #[error(transparent)]
    Lock(#[from] LockError),
    /// A dev sign-in past its end whose revoke did not go through: its file
    /// keeps the only token that revokes it, and no new sign-in takes its
    /// place until the deployment answers.
    #[error("the sign-in to {0} ended, and {0} has not revoked it yet. Try again when it answers.")]
    NotRevoked(String),
}

/// The sign-in of this computer to `origin`, from its file. Reads no
/// credential.
pub fn signed_in(home: &Path, origin: &str) -> Option<SignedIn> {
    GrantFile::read(home, origin)
        .ok()
        .flatten()
        // One past its end is over, also while its file waits for the
        // revoke ([`end_here_and_there`]).
        .filter(|file| !file.ended())
        .map(GrantFile::into_signed_in)
}

/// This computer keeps a sign-in to `origin`, also one past its end whose
/// file waits for the revoke: what a sign-out ends.
pub fn holds_sign_in(home: &Path, origin: &str) -> bool {
    GrantFile::read(home, origin).ok().flatten().is_some()
}

/// Every deployment this computer is signed in to.
pub fn every_sign_in(home: &Path) -> Vec<SignedIn> {
    every_file(home)
        .into_iter()
        .filter(|file| !file.ended())
        .map(GrantFile::into_signed_in)
        .collect()
}

/// Redeems an approval for the grant: a new grant, or, when this computer
/// holds one for the deployment, the approved setups join it.
///
/// A dev build asks for a fixed grant of [`DEV_GRANT_LIFETIME_SECONDS`] where
/// the deployment takes it (`takes_lifetime`), and ends its sign-in then in
/// any case ([`GrantFile::ends_at`]).
pub async fn redeem(
    home: &Path,
    remote: &Remote,
    device_code: &str,
    takes_lifetime: bool,
) -> Result<Account, GrantError> {
    let origin = remote.base_url().to_owned();
    let _lock = lock(home, &origin)?;
    let mut held = GrantFile::read_with_tokens(home, &origin)?;
    let current = match held.as_mut() {
        Some(file) => match connect_locked(home, remote, file).await {
            Ok(token) => Some(token),
            Err(GrantError::SignedOut(_)) => {
                // An ended sign-in whose revoke did not go through keeps its
                // file: a new one in its place would lose the token that
                // revokes it.
                if GrantFile::read(home, &origin)?.is_some_and(|file| file.ended()) {
                    return Err(GrantError::NotRevoked(origin));
                }
                held = None;
                None
            }
            Err(error) => return Err(error),
        },
        None => None,
    };
    let mut body = json!({ "deviceCode": device_code });
    if let Some(token) = &current {
        body["token"] = json!(token);
    }
    let dev_build = secrets::dev_build();
    if dev_build && takes_lifetime {
        body["lifetimeSeconds"] = json!(DEV_GRANT_LIFETIME_SECONDS);
    }
    let answer = remote.post(GRANT_ROUTE, &body).await?;
    let granted: Granted =
        serde_json::from_value(answer).map_err(|error| RemoteError::Unreadable {
            base_url: origin.clone(),
            reason: error.to_string(),
        })?;
    let now = now();
    let connect = Held {
        token: granted.access_token,
        expires_at: now + granted.expires_in,
    };
    // The store of a sign-in that is still held: one that ended, or that
    // the deployment refused, says nothing of where a new one goes.
    let held_store = held.as_ref().map(|file| file.store);
    let mut file = match (granted.refresh_token, held) {
        // A new grant: whatever this computer held before is replaced.
        (Some(refresh_token), _) => {
            let mut file = GrantFile {
                format: FORMAT,
                origin: origin.clone(),
                account: granted.account.clone(),
                signed_in_at: now,
                // A new grant in place of one that the release keeps in the
                // Keychain stays there, so that no item is left with no
                // file; any other goes where this build puts a new sign-in.
                // A dev build holds none there.
                store: match (held_store, secrets::preferred()) {
                    (Some(Store::System), Store::File) if !secrets::file_chosen() && !dev_build => {
                        Store::System
                    }
                    (_, preferred) => preferred,
                },
                refresh_token: None,
                tokens: BTreeMap::new(),
                tokens_in_file: false,
                used_at: None,
                ends_at: dev_build.then_some(now + DEV_GRANT_LIFETIME_SECONDS),
            };
            file.keep_refresh_token(&refresh_token)?;
            file
        }
        (None, Some(mut file)) => {
            file.account = granted.account.clone();
            file
        }
        (None, None) => {
            return Err(GrantError::Refused {
                origin,
                status: 200,
                reason: "the answer has no refresh token".to_owned(),
            });
        }
    };
    file.tokens.insert(CONNECT.to_owned(), connect);
    file.write(home)?;
    Ok(granted.account)
}

/// A sign-in past its end ([`GrantFile::ends_at`]): revoked in the
/// deployment (one of before gave it no end), and forgotten here once the
/// deployment answered.
async fn end_here_and_there(home: &Path, remote: &Remote, file: &GrantFile) {
    if let Ok(Some(refresh_token)) = file.refresh_token() {
        let form = [
            ("token", refresh_token.as_str()),
            ("token_type_hint", "refresh_token"),
            ("client_id", CLIENT_ID),
        ];
        // The file keeps the only token that revokes a grant of before,
        // which lasts 30 days: it goes only once the deployment answered.
        // RFC 7009: an unknown token answers 200 too, and a 4xx says that the
        // deployment holds nothing to revoke.
        match post_form(remote, REVOKE_ROUTE, &form).await {
            Ok(FormAnswer::Refused { status, .. }) if status >= 500 => {
                tracing::info!(
                    status,
                    "the ended sign-in was not revoked in the deployment: the next run tries again"
                );
                return;
            }
            Err(error) => {
                tracing::info!(%error, "the ended sign-in was not revoked in the deployment: the next run tries again");
                return;
            }
            Ok(_) => {}
        }
    }
    if let Err(error) = forget_file(home, file) {
        tracing::warn!(%error, "the ended sign-in stays in its file");
    }
}

/// A `connect` token of the grant, renewed when it is about to end.
pub async fn connect_token(home: &Path, remote: &Remote) -> Result<String, GrantError> {
    let origin = remote.base_url().to_owned();
    if let Some(token) = GrantFile::read_with_tokens(home, &origin)?
        .as_ref()
        .filter(|file| !file.tokens_in_file)
        .and_then(|file| file.fresh(CONNECT))
    {
        return Ok(token);
    }
    let _lock = lock(home, &origin)?;
    let mut file =
        GrantFile::read_with_tokens(home, &origin)?.ok_or(GrantError::SignedOut(origin))?;
    if file.tokens_in_file {
        file.write(home)?;
    }
    connect_locked(home, remote, &mut file).await
}

/// A `connect` token after the deployment refused `refused` (401): the
/// token of the file is dropped, and a new one comes from the refresh token.
/// A refresh token that the deployment refuses too ends the sign-in here
/// ([`GrantError::SignedOut`]): the sign-in was revoked in Archestra, and
/// the caller asks for a new one.
pub async fn connect_token_after_refusal(
    home: &Path,
    remote: &Remote,
    refused: &str,
) -> Result<String, GrantError> {
    let origin = remote.base_url().to_owned();
    let _lock = lock(home, &origin)?;
    let mut file =
        GrantFile::read_with_tokens(home, &origin)?.ok_or(GrantError::SignedOut(origin))?;
    // Another run renewed the token meanwhile: that one is tried.
    if file
        .tokens
        .get(CONNECT)
        .is_some_and(|held| held.token == refused)
    {
        file.tokens.remove(CONNECT);
    }
    connect_locked(home, remote, &mut file).await
}

/// A short-lived token for an app: for one MCP gateway, or for the LLM
/// proxy.
pub async fn token_for(
    home: &Path,
    remote: &Remote,
    purpose: &Purpose,
) -> Result<Held, GrantError> {
    token_lasting(home, remote, purpose, EARLY).await
}

/// [`token_for`], with a token that lasts `at_least` seconds more: for an
/// app that keeps what it was given for a while (Claude Desktop keeps what
/// its credential helper printed). A token that ends sooner is replaced.
/// Only a sign-in that ends sooner itself gives one that does.
pub async fn token_lasting(
    home: &Path,
    remote: &Remote,
    purpose: &Purpose,
    at_least: u64,
) -> Result<Held, GrantError> {
    let at_least = at_least.max(EARLY);
    let origin = remote.base_url().to_owned();
    let key = purpose.key();
    if let Some(held) = GrantFile::read_with_tokens(home, &origin)?
        .as_ref()
        .filter(|file| !file.tokens_in_file)
        .and_then(|file| file.held_lasting(&key, at_least))
    {
        return Ok(held);
    }
    let _lock = lock(home, &origin)?;
    let mut file =
        GrantFile::read_with_tokens(home, &origin)?.ok_or(GrantError::SignedOut(origin.clone()))?;
    if file.tokens_in_file {
        file.write(home)?;
    }
    if let Some(held) = file.held_lasting(&key, at_least) {
        return Ok(held);
    }
    // A token of a sign-in with a fixed end lasts no longer than the token
    // it is exchanged for: that one must last as long too.
    if file.held_lasting(CONNECT, at_least).is_none() {
        file.tokens.remove(CONNECT);
    }
    let mut retried = false;
    loop {
        let connect = connect_locked(home, remote, &mut file).await?;
        let mut form = vec![
            (
                "grant_type",
                "urn:ietf:params:oauth:grant-type:token-exchange",
            ),
            ("client_id", CLIENT_ID),
            ("subject_token", connect.as_str()),
            (
                "subject_token_type",
                "urn:ietf:params:oauth:token-type:access_token",
            ),
            ("scope", purpose.scope()),
        ];
        if let Purpose::Mcp { resource } = purpose {
            form.push(("resource", resource.as_str()));
        }
        match post_form(remote, TOKEN_ROUTE, &form).await? {
            FormAnswer::Ok(answer) => {
                let issued: Issued = read(remote, answer)?;
                let held = Held {
                    token: issued.access_token,
                    expires_at: now() + issued.expires_in,
                };
                file.tokens.insert(key, held.clone());
                file.write(home)?;
                return Ok(held);
            }
            // The connect token ended early (another computer cannot hold
            // it, but a revoke of one setup can end it): once more with a
            // new one.
            FormAnswer::Refused { error, .. } if error == "invalid_grant" && !retried => {
                retried = true;
                file.tokens.remove(CONNECT);
            }
            FormAnswer::Refused {
                status,
                error,
                description,
            } => {
                return Err(GrantError::Refused {
                    origin,
                    status,
                    reason: description.unwrap_or(error),
                });
            }
        }
    }
}

/// The environment variable that hands `archestra login` a setup code. A
/// program that runs the login for the person passes the code here, not on
/// the command line, where other users of the computer could read it (`ps`).
pub const SETUP_CODE_ENV: &str = "ARCHESTRA_SETUP_CODE";

/// Signs this computer in to `base_url` with `archestra login`, in this
/// terminal: the one sign-in of the computer, which also connects the apps
/// it finds. With a setup code it needs no browser. `true`: the computer
/// holds the sign-in now (an app whose step failed is no reason to stop).
pub(crate) fn sign_in_with_login(
    home: &Path,
    base_url: &str,
    setup_code: Option<&str>,
    open_browser: bool,
) -> bool {
    let Ok(program) = std::env::current_exe() else {
        return false;
    };
    let mut command = std::process::Command::new(program);
    command.args(["login", "--url", base_url]);
    // Never on the command line: see SETUP_CODE_ENV.
    command.env_remove(SETUP_CODE_ENV);
    if let Some(code) = setup_code {
        command.env(SETUP_CODE_ENV, code);
    }
    if !open_browser {
        command.arg("--no-open");
    }
    if command.status().is_err() {
        return false;
    }
    signed_in(home, &crate::connect::remote::origin_of(base_url)).is_some()
}

/// The person and organization of the grant, as the deployment says now.
pub async fn whoami(home: &Path, remote: &Remote) -> Result<Account, GrantError> {
    let token = connect_token(home, remote).await?;
    #[derive(Deserialize)]
    struct Answer {
        account: Account,
    }
    let answer = match remote.post(WHOAMI_ROUTE, &json!({ "token": token })).await {
        Err(error) if error.status() == Some(401) => {
            forget(home, remote.base_url())?;
            return Err(GrantError::SignedOut(remote.base_url().to_owned()));
        }
        other => other?,
    };
    Ok(read::<Answer>(remote, answer)?.account)
}

/// Ends the grant in the deployment, with every token and setup of it, and
/// then forgets it here. A deployment that does not answer keeps it here,
/// so that the person can try again ([`forget`] removes it here only).
pub async fn sign_out(home: &Path, remote: &Remote) -> Result<(), GrantError> {
    let origin = remote.base_url().to_owned();
    let _lock = lock(home, &origin)?;
    let Some(file) = GrantFile::read(home, &origin)? else {
        return Ok(());
    };
    // A 4xx says that the deployment holds nothing to revoke.
    if let Revoked::Refused(status) = revoke(remote, &file).await?
        && status >= 500
    {
        return Err(GrantError::Refused {
            origin,
            status,
            reason: "the sign-out did not go through".to_owned(),
        });
    }
    forget_file(home, &file)
}

/// How a deployment took the revoke of a grant.
#[derive(Debug, PartialEq, Eq)]
enum Revoked {
    /// The grant is over there. RFC 7009: an unknown token answers 200 too.
    Yes,
    /// With this status. It can also come from a proxy before the deployment.
    Refused(u16),
    /// Nothing was sent: this computer lost the refresh token.
    NoToken,
}

async fn revoke(remote: &Remote, file: &GrantFile) -> Result<Revoked, GrantError> {
    let Some(refresh_token) = file.refresh_token()? else {
        return Ok(Revoked::NoToken);
    };
    let form = [
        ("token", refresh_token.as_str()),
        ("token_type_hint", "refresh_token"),
        ("client_id", CLIENT_ID),
    ];
    Ok(match post_form(remote, REVOKE_ROUTE, &form).await? {
        FormAnswer::Ok(_) => Revoked::Yes,
        FormAnswer::Refused { status, .. } => Revoked::Refused(status),
    })
}

/// One sign-in that `archestra uninstall` ended.
#[derive(Debug)]
pub struct EndedSignIn {
    pub origin: String,
    pub end: SignInEnd,
}

/// Where a sign-in ended.
#[derive(Debug)]
pub enum SignInEnd {
    /// In the deployment and on this computer.
    SignedOut,
    /// On this computer only: the deployment did not end it.
    ForgottenHere,
    /// This computer still keeps it, for this reason.
    StaysHere(String),
}

/// For `archestra uninstall`: signs this computer out of every deployment
/// that it keeps a sign-in to, also one past its end. No later run can try
/// again, so a deployment that does not answer does not keep the sign-in
/// here, as it does for [`sign_out`]. The sign-ins of the other kind of
/// build (the release's for a dev build, and the reverse) stay: only that
/// build can end them ([`secrets::dev_build`]).
pub async fn end_every_sign_in(home: &Path) -> Vec<EndedSignIn> {
    let mut ended = Vec::new();
    for GrantFile { origin, .. } in every_file(home) {
        let end = end_sign_in(home, &origin).await;
        ended.push(EndedSignIn { origin, end });
    }
    // With no sign-in left (the other kind of build may have one), only the
    // lock of a run that was killed can be there.
    let folder = grants_dir(home);
    let has_sign_in = fs::read_dir(&folder).is_ok_and(|entries| {
        entries
            .flatten()
            .any(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
    });
    if !has_sign_in {
        let _ = fs::remove_dir_all(folder);
    }
    ended
}

/// Ends one sign-in for [`end_every_sign_in`]. The lock is held from the
/// revoke to the delete, so that a helper of an app that refreshes its token
/// meanwhile does not write the sign-in again.
async fn end_sign_in(home: &Path, origin: &str) -> SignInEnd {
    // Longer than a holder that hangs keeps it.
    let _lock = lock_within(home, origin, LOCK_STALE + LOCK_WAIT)
        .inspect_err(|error| tracing::warn!(%error, origin, "the sign-in ends with no lock"))
        .ok();
    // Read under the lock: a refresh has replaced the token.
    let file = match GrantFile::read(home, origin) {
        Ok(Some(file)) => file,
        // Another run signed out while this one waited.
        Ok(None) => return SignInEnd::SignedOut,
        Err(error) => return SignInEnd::StaysHere(error.to_string()),
    };
    let revoked = match Remote::new(origin) {
        Ok(remote) => revoke(&remote.with_home(home), &file).await,
        Err(error) => Err(error.into()),
    };
    match forget_file(home, &file) {
        Ok(()) if matches!(revoked, Ok(Revoked::Yes)) => SignInEnd::SignedOut,
        Ok(()) => {
            tracing::info!(
                ?revoked,
                origin,
                "the sign-in did not end in the deployment"
            );
            SignInEnd::ForgottenHere
        }
        // The store names itself in its own error.
        Err(GrantError::Store(error)) => SignInEnd::StaysHere(error.to_string()),
        Err(error) => SignInEnd::StaysHere(error.to_string()),
    }
}

/// What a person reads where only this computer forgot its sign-in to
/// `shown`, the host of a deployment.
pub fn forgotten_here(shown: &str) -> String {
    format!(
        "archestra forgot its sign-in to {shown} on this computer. It stays in Archestra until it ends: an admin can end it there sooner."
    )
}

/// Forgets the grant on this computer only.
pub fn forget(home: &Path, origin: &str) -> Result<(), GrantError> {
    match GrantFile::read(home, origin)? {
        Some(file) => forget_file(home, &file),
        None => Ok(()),
    }
}

/// A short-lived token and when it ends, in seconds since 1970.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Held {
    pub token: String,
    pub expires_at: u64,
}

// ===================================================================
// Internal helpers

const CONNECT: &str = "connect";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantFile {
    format: u64,
    origin: String,
    account: Account,
    signed_in_at: u64,
    store: Store,
    /// Only where the system has no credential store.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    /// The short-lived tokens. Written to the file only where the refresh
    /// token is there too ([`Store::File`]); else they are in the system
    /// store ([`tokens_account`]), and [`GrantFile::read_with_tokens`]
    /// brings them here.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    tokens: BTreeMap<String, Held>,
    /// The file has short-lived tokens while the refresh token is in the
    /// system store: an older program wrote them there. The next write
    /// moves them.
    #[serde(skip)]
    tokens_in_file: bool,
    /// When the file was last written, in seconds since 1970: each write
    /// keeps a token that the deployment just gave. `None`: a file of an
    /// earlier program, which did not note it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    used_at: Option<u64>,
    /// When the sign-in ends, in seconds since 1970, whatever its refreshes:
    /// a dev build's ([`DEV_GRANT_LIFETIME_SECONDS`]). The program ends it
    /// then also where the deployment gave a grant with no end. `None`: it
    /// ends when the deployment ends it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ends_at: Option<u64>,
}

impl GrantFile {
    fn read(home: &Path, origin: &str) -> Result<Option<Self>, GrantError> {
        let path = grant_path(home, origin);
        match fs::read(&path) {
            Ok(bytes) => Ok(serde_json::from_slice::<Self>(&bytes)
                .ok()
                .filter(|file| file.format == FORMAT && file.origin == origin)
                .map(|mut file| {
                    file.tokens_in_file = file.store == Store::System && !file.tokens.is_empty();
                    file
                })),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(GrantError::File { path, source }),
        }
    }

    /// The file with its short-lived tokens: those of the system store when
    /// the refresh token is there, with any that an older program left in
    /// the file (the one that lasts longer of each). Reads the system store:
    /// never from the tray icon.
    fn read_with_tokens(home: &Path, origin: &str) -> Result<Option<Self>, GrantError> {
        let Some(mut file) = Self::read(home, origin)? else {
            return Ok(None);
        };
        if file.store == Store::System {
            let kept = secrets::read(&tokens_account(origin))?
                .and_then(|text| serde_json::from_str::<BTreeMap<String, Held>>(&text).ok())
                .unwrap_or_default();
            for (key, held) in kept {
                let longer = file
                    .tokens
                    .get(&key)
                    .is_none_or(|known| known.expires_at < held.expires_at);
                if longer {
                    file.tokens.insert(key, held);
                }
            }
        }
        Ok(Some(file))
    }

    /// Writes the file: with no secret where the system store keeps the
    /// refresh token, whose item of the short-lived tokens is written
    /// first. A system store that refuses them keeps none: the next run
    /// gets new ones, and the file never has them.
    fn write(&mut self, home: &Path) -> Result<(), GrantError> {
        let now = now();
        self.tokens.retain(|_, held| held.expires_at > now);
        self.used_at = Some(now);
        let mut on_disk = self.clone();
        if self.store == Store::System {
            on_disk.tokens.clear();
            let account = tokens_account(&self.origin);
            let kept = if self.tokens.is_empty() {
                secrets::delete(&account)
            } else {
                secrets::write(
                    &account,
                    &serde_json::to_string(&self.tokens).unwrap_or_default(),
                )
            };
            if let Err(error) = kept {
                tracing::warn!(%error, "the short-lived tokens are not kept: the next run gets new ones");
            }
            self.tokens_in_file = false;
        }
        let path = grant_path(home, &self.origin);
        let bytes = serde_json::to_vec_pretty(&on_disk).unwrap_or_default();
        crate::connect::files::write_private(&path, &bytes)
            .map_err(|source| GrantError::File { path, source })
    }

    /// What `archestra status` and the hosts window show of it. The last
    /// use of a file that did not note it is the sign-in.
    fn into_signed_in(self) -> SignedIn {
        SignedIn {
            last_used_at: self
                .used_at
                .unwrap_or(self.signed_in_at)
                .max(self.signed_in_at),
            origin: self.origin,
            account: self.account,
            store: self.store,
            signed_in_at: self.signed_in_at,
        }
    }

    fn fresh(&self, key: &str) -> Option<String> {
        self.fresh_held(key).map(|held| held.token)
    }

    /// A token that lasts a while yet. None once the sign-in ended
    /// ([`Self::ends_at`]): the caller then asks [`connect_locked`], which
    /// ends it.
    fn fresh_held(&self, key: &str) -> Option<Held> {
        self.held_lasting(key, EARLY)
    }

    /// A token that lasts `at_least` seconds more.
    fn held_lasting(&self, key: &str, at_least: u64) -> Option<Held> {
        if self.ended() {
            return None;
        }
        self.tokens
            .get(key)
            .filter(|held| held.expires_at > now() + at_least)
            .cloned()
    }

    fn ended(&self) -> bool {
        self.ends_at.is_some_and(|ends_at| ends_at <= now())
    }

    fn refresh_token(&self) -> Result<Option<String>, GrantError> {
        match self.store {
            Store::File => Ok(self.refresh_token.clone()),
            Store::System => Ok(secrets::read(&self.origin)?),
        }
    }

    /// Keeps the refresh token where the file says. A system store that
    /// refuses makes it the file's.
    fn keep_refresh_token(&mut self, token: &str) -> Result<(), GrantError> {
        if self.store == Store::System {
            match secrets::write(&self.origin, token) {
                Ok(()) => {
                    self.refresh_token = None;
                    return Ok(());
                }
                Err(error) => {
                    tracing::warn!(%error, "the refresh token goes into the grant's file");
                    self.store = Store::File;
                }
            }
        }
        self.refresh_token = Some(token.to_owned());
        Ok(())
    }
}

#[derive(Deserialize)]
struct Granted {
    access_token: String,
    expires_in: u64,
    #[serde(default)]
    refresh_token: Option<String>,
    account: Account,
}

#[derive(Deserialize)]
struct Issued {
    access_token: String,
    expires_in: u64,
    #[serde(default)]
    refresh_token: Option<String>,
}

/// A `connect` token, with the grant's lock held: the one in the file, or
/// a new one from the refresh token. A refresh token that the deployment
/// refuses ends the sign-in here.
async fn connect_locked(
    home: &Path,
    remote: &Remote,
    file: &mut GrantFile,
) -> Result<String, GrantError> {
    let origin = file.origin.clone();
    if file.ended() {
        end_here_and_there(home, remote, file).await;
        return Err(GrantError::SignedOut(origin));
    }
    if let Some(token) = file.fresh(CONNECT) {
        return Ok(token);
    }
    let Some(refresh_token) = file.refresh_token()? else {
        forget_file(home, file)?;
        return Err(GrantError::SignedOut(origin));
    };
    let form = [
        ("grant_type", "refresh_token"),
        ("client_id", CLIENT_ID),
        ("refresh_token", refresh_token.as_str()),
    ];
    match post_form(remote, TOKEN_ROUTE, &form).await? {
        FormAnswer::Ok(answer) => {
            let issued: Issued = read(remote, answer)?;
            if let Some(next) = &issued.refresh_token {
                file.keep_refresh_token(next)?;
            }
            file.tokens.insert(
                CONNECT.to_owned(),
                Held {
                    token: issued.access_token.clone(),
                    expires_at: now() + issued.expires_in,
                },
            );
            file.write(home)?;
            Ok(issued.access_token)
        }
        FormAnswer::Refused { status, error, .. }
            if matches!(status, 400 | 401)
                && matches!(error.as_str(), "invalid_grant" | "invalid_client") =>
        {
            forget_file(home, file)?;
            Err(GrantError::SignedOut(origin))
        }
        FormAnswer::Refused {
            status,
            error,
            description,
        } => Err(GrantError::Refused {
            origin,
            status,
            reason: description.unwrap_or(error),
        }),
    }
}

/// The grant files of this build, by origin. A dev build's sign-ins and the
/// release's are apart.
fn every_file(home: &Path) -> Vec<GrantFile> {
    let Ok(entries) = fs::read_dir(grants_dir(home)) else {
        return Vec::new();
    };
    let mut found: Vec<GrantFile> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter(|entry| is_dev_file(&entry.path()) == secrets::dev_build())
        .filter_map(|entry| fs::read(entry.path()).ok())
        .filter_map(|bytes| serde_json::from_slice::<GrantFile>(&bytes).ok())
        .filter(|file| file.format == FORMAT)
        .collect();
    found.sort_by(|a, b| a.origin.cmp(&b.origin));
    found
}

fn forget_file(home: &Path, file: &GrantFile) -> Result<(), GrantError> {
    if file.store == Store::System {
        secrets::delete(&file.origin)?;
        secrets::delete(&tokens_account(&file.origin))?;
    }
    let path = grant_path(home, &file.origin);
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(source) => Err(GrantError::File { path, source }),
    }
}

enum FormAnswer {
    Ok(Value),
    Refused {
        status: u16,
        error: String,
        description: Option<String>,
    },
}

/// An OAuth request: a form, and an answer that is JSON or an OAuth error.
async fn post_form(
    remote: &Remote,
    route: &str,
    form: &[(&str, &str)],
) -> Result<FormAnswer, RemoteError> {
    let base_url = remote.base_url().to_owned();
    let response = remote
        .http()
        .post(format!("{base_url}{route}"))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form_body(form))
        .send()
        .await
        .map_err(|source| RemoteError::NoAnswer {
            base_url: base_url.clone(),
            source,
        })?;
    let status = response.status().as_u16();
    let bytes = response
        .bytes()
        .await
        .map_err(|source| RemoteError::NoAnswer {
            base_url: base_url.clone(),
            source,
        })?;
    let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
    if (200..300).contains(&status) {
        return Ok(FormAnswer::Ok(value));
    }
    let text = |name: &str| value.get(name).and_then(Value::as_str).map(str::to_owned);
    Ok(FormAnswer::Refused {
        status,
        error: text("error").unwrap_or_else(|| format!("status {status}")),
        description: text("error_description"),
    })
}

fn form_body(form: &[(&str, &str)]) -> String {
    let mut url = reqwest::Url::parse("http://form.invalid/").expect("a valid address");
    url.query_pairs_mut().extend_pairs(form);
    url.query().unwrap_or_default().to_owned()
}

fn read<T: serde::de::DeserializeOwned>(remote: &Remote, answer: Value) -> Result<T, RemoteError> {
    serde_json::from_value(answer).map_err(|error| RemoteError::Unreadable {
        base_url: remote.base_url().to_owned(),
        reason: error.to_string(),
    })
}

/// The lock of a grant. Its holder names itself, so a holder that was ended
/// (a helper killed while the system's credential store asked the person)
/// gives it up at once. It is not refreshed: a holder that waits on the
/// credential store loses it once it is stale, so the apps' helpers go on.
fn lock(home: &Path, origin: &str) -> Result<OwnedLock, LockError> {
    lock_within(home, origin, LOCK_WAIT)
}

fn lock_within(home: &Path, origin: &str, wait: Duration) -> Result<OwnedLock, LockError> {
    let path = grants_dir(home).join(format!("{}.lock", file_key(origin)));
    OwnedLock::acquire(&path, wait, LOCK_STALE)
}

/// Writes a sign-in of `email` to `origin`, as an approval would, for the
/// tests of what reads it (the integration tests too).
#[doc(hidden)]
pub fn sign_in_for_tests(home: &Path, origin: &str, email: &str) {
    GrantFile {
        format: FORMAT,
        origin: origin.to_owned(),
        account: Account {
            email: email.to_owned(),
            name: "Ada".to_owned(),
            organization_name: None,
        },
        signed_in_at: now(),
        store: Store::File,
        refresh_token: Some("cli_rt_test".to_owned()),
        tokens: BTreeMap::new(),
        tokens_in_file: false,
        used_at: None,
        ends_at: None,
    }
    .write(home)
    .expect("the grant file");
}

fn grants_dir(home: &Path) -> PathBuf {
    crate::layout::archestra_dir(home).join("grants")
}

fn grant_path(home: &Path, origin: &str) -> PathBuf {
    grants_dir(home).join(format!("{}.json", file_key(origin)))
}

/// The name of the grant file of `origin`, with no extension: a dev build
/// keeps its own beside the release's ([`secrets::dev_build`]).
fn file_key(origin: &str) -> String {
    if secrets::dev_build() {
        format!("{}{DEV_SUFFIX}", key(origin))
    } else {
        key(origin)
    }
}

/// The grant file at `path` is a dev build's.
fn is_dev_file(path: &Path) -> bool {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .is_some_and(|stem| stem.ends_with(DEV_SUFFIX))
}

const DEV_SUFFIX: &str = ".dev";

/// How long a dev build's sign-in lasts: one hour, then `archestra login`
/// again. With no refresh beyond it, a copy of the file is of use for an
/// hour at most.
pub const DEV_GRANT_LIFETIME_SECONDS: u64 = 60 * 60;

/// The account of the item of the short-lived tokens of `origin` in the
/// system store: beside the refresh token, whose account is the origin.
fn tokens_account(origin: &str) -> String {
    format!("{origin} tokens")
}

/// The first 16 hex digits of the SHA-256 of the origin.
fn key(origin: &str) -> String {
    let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, origin.as_bytes());
    digest.as_ref()[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |since| since.as_secs())
}

#[cfg(test)]
pub(crate) mod tests;
