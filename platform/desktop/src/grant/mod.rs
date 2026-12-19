//! The CLI grant: what `archestra login` gets for one approval in the
//! browser, and the only long-lived credential of this computer for a
//! deployment.
//!
//! - The refresh token is in the credential store of the system
//!   ([`secrets`]), never in the configuration of an app.
//! - `~/.archestra/grants/<key>.json` (mode 0600) holds who signed in, where
//!   the refresh token is, and the short-lived tokens while they last: the
//!   15-minute `connect` token of the program, and the tokens it exchanged
//!   it for (`mcp` for one gateway, `llm:proxy`).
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
}

/// What a short-lived token is for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Purpose {
    /// The MCP gateway at `resource` (`<origin>/v1/mcp/<gateway>`).
    Mcp { resource: String },
    /// The LLM proxy.
    Llm,
    /// The device of this computer: the MCP bridge's tunnel and the
    /// uploads of the sessions. The grant links the device
    /// ([`crate::bridge::control_plane::register_with_grant`]); a token is
    /// refused while it is not linked (`invalid_target`).
    Device,
}

impl Purpose {
    fn scope(&self) -> &'static str {
        match self {
            Self::Mcp { .. } => "mcp",
            Self::Llm => "llm:proxy",
            Self::Device => "device",
        }
    }

    fn key(&self) -> String {
        match self {
            Self::Mcp { resource } => format!("mcp {resource}"),
            Self::Llm => "llm".to_owned(),
            Self::Device => "device".to_owned(),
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
    /// A `device` token was refused: the grant has no device of this
    /// computer linked (yet).
    #[error("this computer's device is not linked to the sign-in at {0}")]
    NotLinked(String),
}

/// The sign-in of this computer to `origin`, from its file. Reads no
/// credential.
pub fn signed_in(home: &Path, origin: &str) -> Option<SignedIn> {
    let file = GrantFile::read(home, origin).ok().flatten()?;
    Some(SignedIn {
        origin: file.origin,
        account: file.account,
        store: file.store,
        signed_in_at: file.signed_in_at,
    })
}

/// Every deployment this computer is signed in to.
pub fn every_sign_in(home: &Path) -> Vec<SignedIn> {
    let Ok(entries) = fs::read_dir(grants_dir(home)) else {
        return Vec::new();
    };
    let mut found: Vec<SignedIn> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.path().extension().is_some_and(|ext| ext == "json"))
        .filter_map(|entry| fs::read(entry.path()).ok())
        .filter_map(|bytes| serde_json::from_slice::<GrantFile>(&bytes).ok())
        .filter(|file| file.format == FORMAT)
        .map(|file| SignedIn {
            origin: file.origin,
            account: file.account,
            store: file.store,
            signed_in_at: file.signed_in_at,
        })
        .collect();
    found.sort_by(|a, b| a.origin.cmp(&b.origin));
    found
}

/// Redeems an approval for the grant: a new grant, or, when this computer
/// holds one for the deployment, the approved setups join it.
pub async fn redeem(
    home: &Path,
    remote: &Remote,
    device_code: &str,
) -> Result<Account, GrantError> {
    let origin = remote.base_url().to_owned();
    let _lock = lock(home, &origin)?;
    let mut held = GrantFile::read(home, &origin)?;
    let current = match held.as_mut() {
        Some(file) => match connect_locked(home, remote, file).await {
            Ok(token) => Some(token),
            Err(GrantError::SignedOut(_)) => {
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
    let mut file = match (granted.refresh_token, held) {
        // A new grant: whatever this computer held before is replaced.
        (Some(refresh_token), _) => {
            let mut file = GrantFile {
                format: FORMAT,
                origin: origin.clone(),
                account: granted.account.clone(),
                signed_in_at: now,
                store: secrets::preferred(),
                refresh_token: None,
                tokens: BTreeMap::new(),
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

/// A `connect` token of the grant, renewed when it is about to end.
pub async fn connect_token(home: &Path, remote: &Remote) -> Result<String, GrantError> {
    let origin = remote.base_url().to_owned();
    if let Some(token) = GrantFile::read(home, &origin)?
        .as_ref()
        .and_then(|file| file.fresh(CONNECT))
    {
        return Ok(token);
    }
    let _lock = lock(home, &origin)?;
    let mut file = GrantFile::read(home, &origin)?.ok_or(GrantError::SignedOut(origin))?;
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
    let mut file = GrantFile::read(home, &origin)?.ok_or(GrantError::SignedOut(origin))?;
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
    let origin = remote.base_url().to_owned();
    let key = purpose.key();
    if let Some(held) = GrantFile::read(home, &origin)?
        .as_ref()
        .and_then(|file| file.fresh_held(&key))
    {
        return Ok(held);
    }
    let _lock = lock(home, &origin)?;
    let mut file = GrantFile::read(home, &origin)?.ok_or(GrantError::SignedOut(origin.clone()))?;
    if let Some(held) = file.fresh_held(&key) {
        return Ok(held);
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
            FormAnswer::Refused { error, .. }
                if error == "invalid_target" && matches!(purpose, Purpose::Device) =>
            {
                return Err(GrantError::NotLinked(origin));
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

/// A token for `purpose` after the deployment refused `refused` (401): the
/// held one is dropped when it is that one, and a new one is exchanged.
pub async fn token_after_refusal(
    home: &Path,
    remote: &Remote,
    purpose: &Purpose,
    refused: &str,
) -> Result<Held, GrantError> {
    let origin = remote.base_url().to_owned();
    {
        let _lock = lock(home, &origin)?;
        if let Some(mut file) = GrantFile::read(home, &origin)? {
            let key = purpose.key();
            if file
                .tokens
                .get(&key)
                .is_some_and(|held| held.token == refused)
            {
                file.tokens.remove(&key);
                file.write(home)?;
            }
        }
    }
    token_for(home, remote, purpose).await
}

/// Signs this computer in to `base_url` with `archestra login`, in this
/// terminal: the one sign-in of the computer, which also connects the apps
/// it finds. With a setup code it needs no browser. `true`: the computer
/// holds the sign-in now (one app whose step failed is no reason to stop).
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
    if let Some(code) = setup_code {
        command.args(["--setup-code", code]);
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
    if let Some(refresh_token) = file.refresh_token()? {
        let form = [
            ("token", refresh_token.as_str()),
            ("token_type_hint", "refresh_token"),
            ("client_id", CLIENT_ID),
        ];
        // RFC 7009: an unknown token answers 200 too. A 4xx says that the
        // deployment holds nothing to revoke.
        if let FormAnswer::Refused { status, .. } = post_form(remote, REVOKE_ROUTE, &form).await?
            && status >= 500
        {
            return Err(GrantError::Refused {
                origin,
                status,
                reason: "the sign-out did not go through".to_owned(),
            });
        }
    }
    forget_file(home, &file)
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
    #[serde(default)]
    tokens: BTreeMap<String, Held>,
}

impl GrantFile {
    fn read(home: &Path, origin: &str) -> Result<Option<Self>, GrantError> {
        let path = grant_path(home, origin);
        match fs::read(&path) {
            Ok(bytes) => Ok(serde_json::from_slice::<Self>(&bytes)
                .ok()
                .filter(|file| file.format == FORMAT && file.origin == origin)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(source) => Err(GrantError::File { path, source }),
        }
    }

    fn write(&mut self, home: &Path) -> Result<(), GrantError> {
        let now = now();
        self.tokens.retain(|_, held| held.expires_at > now);
        let path = grant_path(home, &self.origin);
        let bytes = serde_json::to_vec_pretty(self).unwrap_or_default();
        crate::connect::files::write_private(&path, &bytes)
            .map_err(|source| GrantError::File { path, source })
    }

    fn fresh(&self, key: &str) -> Option<String> {
        self.fresh_held(key).map(|held| held.token)
    }

    fn fresh_held(&self, key: &str) -> Option<Held> {
        self.tokens
            .get(key)
            .filter(|held| held.expires_at > now() + EARLY)
            .cloned()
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
    if let Some(token) = file.fresh(CONNECT) {
        return Ok(token);
    }
    let origin = file.origin.clone();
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

fn forget_file(home: &Path, file: &GrantFile) -> Result<(), GrantError> {
    if file.store == Store::System {
        secrets::delete(&file.origin)?;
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
    let path = grants_dir(home).join(format!("{}.lock", key(origin)));
    OwnedLock::acquire(&path, LOCK_WAIT, LOCK_STALE)
}

/// Writes a sign-in of `email` to `origin`, as an approval would on a
/// computer with no credential store (the refresh token in the file), for
/// the tests of what reads it: this crate's and its integration tests.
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
    }
    .write(home)
    .expect("the grant file");
}

fn grants_dir(home: &Path) -> PathBuf {
    crate::layout::archestra_dir(home).join("grants")
}

fn grant_path(home: &Path, origin: &str) -> PathBuf {
    grants_dir(home).join(format!("{}.json", key(origin)))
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
mod tests;
