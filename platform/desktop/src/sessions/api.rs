//! The calls to Archestra for the upload of sessions, under
//! `/api/session-uploads`. Each carries the device key of this computer
//! ([`super::device`]): the deployment knows the person by it, and no body
//! names them. A sign-in of the MCP bridge can change the key, so each
//! call reads it again, and a key that Archestra refuses is read once more.

use std::path::{Path, PathBuf};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::skip::SkipList;
use super::store::{FileHash, Store};
use crate::agent_files::setup::{ItemKind, SetupItem, SkillScope};
use crate::bridge::config::{is_secure_base_url, normalize_base_url};
use crate::connect::plan::PROGRAM_VERSION;
use crate::contexts::Context;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a call with no file may take.
const CALL_TIMEOUT: Duration = Duration::from_secs(60);
/// How long the call with one file may take: a file can be a hundred
/// megabytes.
const FILE_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// The header with the SHA-256 of the file before its gzip.
const SHA256_HEADER: &str = "x-archestra-sha256";
/// The client the sessions come from, in the paths of the calls.
pub(crate) const SESSIONS_CLIENT: &str = "claude-code";

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error(
        "{0} is not an address archestra can use. It must start with https:// (http:// works only for this computer)."
    )]
    BadUrl(String),
    #[error("archestra could not start its network client: {0}")]
    Client(String),
    /// This computer has no device key of the context.
    #[error("this computer is not connected to {0}.")]
    NotSignedIn(String),
    /// Archestra refused the device key: a sign-in on another computer
    /// replaced it, or the device was removed.
    #[error("{0} did not accept the connection of this computer.")]
    Refused(String),
    /// No answer, or an answer that a later try can change (a 5xx).
    #[error("{base_url} did not answer: {reason}")]
    Network { base_url: String, reason: String },
    #[error("{base_url} answered with an error ({status}){}", detail(message))]
    Status {
        base_url: String,
        status: u16,
        message: Option<String>,
    },
    #[error("{base_url} sent an answer that archestra {PROGRAM_VERSION} cannot read: {reason}")]
    Unreadable { base_url: String, reason: String },
}

fn detail(message: &Option<String>) -> String {
    match message {
        Some(message) => format!(": {message}"),
        None => String::new(),
    }
}

impl ApiError {
    /// A later try of the same call can work.
    pub(crate) fn is_transient(&self) -> bool {
        matches!(self, Self::Network { .. })
    }

    /// No later call of the same upload can work: the upload stops, and
    /// the next one goes on. Any other error is of one session.
    pub(crate) fn stops_the_upload(&self) -> bool {
        matches!(
            self,
            Self::Network { .. }
                | Self::NotSignedIn(_)
                | Self::Refused(_)
                | Self::BadUrl(_)
                | Self::Client(_)
        )
    }
}

/// What Archestra has: `GET /api/session-uploads/state`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub(crate) struct ServerState {
    #[serde(default)]
    pub sessions: Vec<ServerSession>,
    #[serde(default)]
    pub setup: Vec<ServerSetupItem>,
    /// The server needs the end of the first upload even with no setup changes.
    #[serde(default, rename = "needsSetup")]
    pub needs_setup: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ServerSession {
    pub client_id: String,
    pub session_id: String,
    #[serde(default)]
    pub files: Vec<FileHash>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct ServerSetupItem {
    pub path: String,
    pub sha256: String,
}

/// The body of `PUT /api/session-uploads/sessions/:clientId/:sessionId`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionBody<'a> {
    pub repo: &'a str,
    pub project: &'a str,
    pub title: &'a str,
    pub started_at: Option<&'a str>,
    pub ended_at: Option<&'a str>,
    pub checkout: &'a str,
    pub files: &'a [FileHash],
}

/// A rule file or a skill as `PUT /api/session-uploads/setup` takes it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct SetupItemBody<'a> {
    kind: ItemKind,
    path: &'a str,
    label: &'a str,
    name: &'a str,
    scope: &'a SkillScope,
    description: &'a str,
    sha256: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<&'a str>,
    /// When the file last changed, read with its text; an Archestra that
    /// does not know it ignores it.
    #[serde(skip_serializing_if = "Option::is_none")]
    mtime: Option<&'a str>,
}

#[derive(Debug, Deserialize)]
struct Missing {
    #[serde(default)]
    missing: Vec<String>,
}

/// The Archestra of one context.
pub(crate) struct Api {
    http: reqwest::Client,
    base_url: String,
    home: PathBuf,
    store: Store,
}

impl Api {
    pub(crate) fn new(home: &Path, context: &Context) -> Result<Self, ApiError> {
        let base_url = normalize_base_url(&context.base_url);
        if !is_secure_base_url(&base_url) {
            return Err(ApiError::BadUrl(base_url));
        }
        let http = reqwest::Client::builder()
            .user_agent(format!("archestra/{PROGRAM_VERSION}"))
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(|error| ApiError::Client(error.to_string()))?;
        Ok(Self {
            http,
            base_url,
            home: home.to_path_buf(),
            store: Store::of(home, context),
        })
    }

    pub(crate) fn base_url(&self) -> &str {
        &self.base_url
    }

    /// Whether this computer has a device key of the context, as the config
    /// file says: no secret is read.
    pub(crate) fn is_signed_in(&self) -> bool {
        super::device::has_key(&self.home, &self.base_url)
    }

    /// The bearer of a call: the device key, or, for a device of the CLI
    /// grant, a `connect` token of the sign-in of `archestra login`. `None`:
    /// this computer has no credential that works here (no device, a key gone
    /// from the credential store, a sign-in that ended). A token that did not
    /// come for another reason (no answer, a store that did not answer) is a
    /// network error: the call can be tried again.
    async fn key(&self) -> Result<Option<String>, ApiError> {
        match self.device_auth()? {
            None => Ok(None),
            Some(super::device::DeviceAuth::Key(key)) => Ok(Some(key)),
            Some(super::device::DeviceAuth::Grant) => {
                self.grant_token(self.grant()?.connect_token().await)
            }
        }
    }

    /// The bearer after Archestra refused `refused`: the device key read
    /// again (a sign-in of the MCP bridge since can have changed it), or a
    /// new `connect` token of the grant. A grant that Archestra ended gives
    /// none: the caller signs in again.
    async fn key_after_refusal(&self, refused: &str) -> Result<Option<String>, ApiError> {
        let fresh = match self.device_auth()? {
            None => None,
            Some(super::device::DeviceAuth::Key(key)) => Some(key),
            Some(super::device::DeviceAuth::Grant) => {
                let remote = self.grant()?;
                let renewed =
                    crate::grant::connect_token_after_refusal(&self.home, &remote, refused).await;
                self.grant_token(renewed.map_err(|error| match error {
                    crate::grant::GrantError::SignedOut(base_url) => {
                        crate::connect::remote::RemoteError::SignedOut { base_url }
                    }
                    crate::grant::GrantError::Remote(error) => error,
                    other => crate::connect::remote::RemoteError::Grant(other.to_string()),
                }))?
            }
        };
        Ok(fresh.filter(|fresh| fresh != refused))
    }

    /// How the device authenticates: a credential store that did not answer
    /// is a network error, which a later try can get past.
    fn device_auth(&self) -> Result<Option<super::device::DeviceAuth>, ApiError> {
        super::device::auth(&self.home, &self.base_url).map_err(|reason| ApiError::Network {
            base_url: self.base_url.clone(),
            reason: format!("the credential store of the system did not answer: {reason}"),
        })
    }

    /// A token of the grant, as [`Api::key`] takes it: a sign-in that ended
    /// is no credential, and anything else that kept the token from coming is
    /// a network error.
    fn grant_token(
        &self,
        token: Result<String, crate::connect::remote::RemoteError>,
    ) -> Result<Option<String>, ApiError> {
        match token {
            Ok(token) => Ok(Some(token)),
            Err(crate::connect::remote::RemoteError::SignedOut { .. }) => Ok(None),
            Err(error) => Err(ApiError::Network {
                base_url: self.base_url.clone(),
                reason: error.to_string(),
            }),
        }
    }

    fn grant(&self) -> Result<crate::connect::remote::Remote, ApiError> {
        crate::connect::remote::Remote::new(&self.base_url)
            .map(|remote| remote.with_home(&self.home))
            .map_err(|error| ApiError::Client(error.to_string()))
    }

    pub(crate) async fn state(&self) -> Result<ServerState, ApiError> {
        let url = format!("{}/api/session-uploads/state", self.base_url);
        let bytes = self
            .call(|http, token| http.get(&url).bearer_auth(token).timeout(CALL_TIMEOUT))
            .await?;
        self.read(&bytes)
    }

    /// Announces a session and its files. The files Archestra lacks at
    /// their hashes.
    pub(crate) async fn put_session(
        &self,
        session_id: &str,
        body: &SessionBody<'_>,
    ) -> Result<Vec<String>, ApiError> {
        let url = format!(
            "{}/api/session-uploads/sessions/{SESSIONS_CLIENT}/{session_id}",
            self.base_url
        );
        let json = serde_json::to_vec(body).map_err(|error| ApiError::Client(error.to_string()))?;
        let bytes = self
            .call(|http, token| {
                http.put(&url)
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(json.clone())
                    .timeout(CALL_TIMEOUT)
            })
            .await?;
        Ok(self.read::<Missing>(&bytes)?.missing)
    }

    /// Sends one whole file, as gzip, with the SHA-256 of its bytes.
    pub(crate) async fn put_file(
        &self,
        session_id: &str,
        path: &str,
        sha256: &str,
        gzip: bytes::Bytes,
    ) -> Result<(), ApiError> {
        let mut url = reqwest::Url::parse(&format!(
            "{}/api/session-uploads/sessions/{SESSIONS_CLIENT}/{session_id}/files",
            self.base_url
        ))
        .map_err(|_| ApiError::BadUrl(self.base_url.clone()))?;
        url.query_pairs_mut().append_pair("path", path);
        self.call(|http, token| {
            http.put(url.clone())
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/gzip")
                .header(SHA256_HEADER, sha256)
                .body(gzip.clone())
                .timeout(FILE_TIMEOUT)
        })
        .await?;
        Ok(())
    }

    /// Replaces the rule files and skills Archestra has of the person. An
    /// item whose path Archestra has at the same hash goes without its
    /// text; when Archestra lacks one after all, all go again with the
    /// texts it asks for.
    pub(crate) async fn put_setup(
        &self,
        items: &[SetupItem],
        known: &[ServerSetupItem],
    ) -> Result<(), ApiError> {
        let hashes: Vec<String> = items
            .iter()
            .map(|item| crate::program::sha256_hex(item.text.as_bytes()))
            .collect();
        let has = |item: &SetupItem, sha256: &str| {
            known
                .iter()
                .any(|known| known.path == item.path && known.sha256 == sha256)
        };
        let first: Vec<SetupItemBody> = items
            .iter()
            .zip(&hashes)
            .map(|(item, sha256)| setup_body(item, sha256, !has(item, sha256)))
            .collect();
        let missing = self.send_setup(&first).await?;
        if missing.is_empty() {
            return Ok(());
        }
        let second: Vec<SetupItemBody> = items
            .iter()
            .zip(&hashes)
            .map(|(item, sha256)| {
                let with_text = !has(item, sha256) || missing.contains(&item.path);
                setup_body(item, sha256, with_text)
            })
            .collect();
        match self.send_setup(&second).await? {
            missing if missing.is_empty() => Ok(()),
            missing => Err(ApiError::Unreadable {
                base_url: self.base_url.clone(),
                reason: format!("it still lacks {} rule files and skills", missing.len()),
            }),
        }
    }

    async fn send_setup(&self, items: &[SetupItemBody<'_>]) -> Result<Vec<String>, ApiError> {
        let url = format!("{}/api/session-uploads/setup", self.base_url);
        let json = serde_json::to_vec(&serde_json::json!({ "items": items }))
            .map_err(|error| ApiError::Client(error.to_string()))?;
        let bytes = self
            .call(|http, token| {
                http.put(&url)
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(json.clone())
                    .timeout(CALL_TIMEOUT)
            })
            .await?;
        Ok(self.read::<Missing>(&bytes)?.missing)
    }

    /// Refresh just the changed file. A full setup PUT would replace the
    /// other files and signal the end of an unrelated session upload.
    pub(crate) async fn sync_setup_item(&self, file: &Path, undo: bool) -> Result<(), ApiError> {
        let local_error = |error: std::io::Error| ApiError::Client(error.to_string());
        let target = crate::agent_files::tilde(&self.home, file);
        let skip = SkipList::read(&self.home).map_err(ApiError::Client)?;
        if skip.skips_file(&self.home, &target)
            || self
                .store
                .read_state()
                .map_err(local_error)?
                .excluded_items
                .contains(&target)
        {
            return Ok(());
        }
        let body = if undo && !file.try_exists().map_err(local_error)? {
            serde_json::json!({"remove":target})
        } else {
            let item =
                crate::agent_files::setup::personal_item(&self.home, file).ok_or_else(|| {
                    ApiError::Client("could not read the changed personal rule or skill".into())
                })?;
            let hash = crate::program::sha256_hex(item.text.as_bytes());
            serde_json::json!({"item":setup_body(&item, &hash, true)})
        };
        let url = format!("{}/api/session-uploads/setup/item", self.base_url);
        let json =
            serde_json::to_vec(&body).map_err(|error| ApiError::Client(error.to_string()))?;
        match self
            .call(|http, token| {
                http.put(&url)
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, "application/json")
                    .body(json.clone())
                    .timeout(Duration::from_secs(5))
            })
            .await
        {
            // Older deployments get the file with the next normal upload.
            Ok(_)
            | Err(ApiError::Status {
                status: 400 | 404, ..
            }) => Ok(()),
            Err(error) => Err(error),
        }
    }

    /// The person's personal Nocturne proposals that this program applies
    /// to their own files and that are not applied yet:
    /// `GET /api/nocturne-device/proposals`.
    pub(crate) async fn nocturne_proposals(
        &self,
    ) -> Result<Vec<crate::nocturne::change::Proposal>, ApiError> {
        let url = format!("{}/api/nocturne-device/proposals", self.base_url);
        let bytes = self
            .call(|http, token| http.get(&url).bearer_auth(token).timeout(CALL_TIMEOUT))
            .await?;
        self.read(&bytes)
    }

    /// The team's Nocturne proposals that are up for review, to show them:
    /// `GET /api/nocturne-device/proposals/team`. An Archestra older than the
    /// route answers 404.
    pub(crate) async fn nocturne_team_proposals(
        &self,
    ) -> Result<Vec<crate::nocturne::change::Proposal>, ApiError> {
        let url = format!("{}/api/nocturne-device/proposals/team", self.base_url);
        let bytes = self
            .call(|http, token| http.get(&url).bearer_auth(token).timeout(CALL_TIMEOUT))
            .await?;
        self.read(&bytes)
    }

    /// Has Archestra open the pull request of a team proposal, and returns
    /// how that went: `PUT /api/nocturne-device/proposals/{id}/pull-request`.
    pub(crate) async fn put_nocturne_pull_request(
        &self,
        id: &str,
    ) -> Result<crate::nocturne::change::Apply, ApiError> {
        let url = format!(
            "{}/api/nocturne-device/proposals/{id}/pull-request",
            self.base_url
        );
        let bytes = self
            .call(|http, token| http.put(&url).bearer_auth(token).timeout(CALL_TIMEOUT))
            .await?;
        self.read(&bytes)
    }

    /// The proposals whose Apply button was clicked and that wait for this
    /// computer, as soon as one does: a long poll of at most `wait`, which
    /// Archestra may hold for less. Empty when the wait ended with none:
    /// `GET /api/nocturne-device/proposals/waiting`.
    pub(crate) async fn nocturne_waiting(
        &self,
        wait: Duration,
    ) -> Result<Vec<crate::nocturne::change::Proposal>, ApiError> {
        let url = format!(
            "{}/api/nocturne-device/proposals/waiting?timeout_ms={}",
            self.base_url,
            wait.as_millis()
        );
        let bytes = self
            .call(|http, token| {
                http.get(&url)
                    .bearer_auth(token)
                    .timeout(wait + CALL_TIMEOUT)
            })
            .await?;
        self.read(&bytes)
    }

    /// Says how the apply of a proposal went: done, or failed with why.
    pub(crate) async fn put_nocturne_apply(
        &self,
        id: &str,
        error: Option<&str>,
    ) -> Result<(), ApiError> {
        self.put_nocturne_report(id, "apply", error).await
    }

    /// Says how the undo of a proposal went: done, or failed with why.
    pub(crate) async fn put_nocturne_undo(
        &self,
        id: &str,
        error: Option<&str>,
    ) -> Result<(), ApiError> {
        self.put_nocturne_report(id, "undo", error).await
    }

    async fn put_nocturne_report(
        &self,
        id: &str,
        what: &str,
        error: Option<&str>,
    ) -> Result<(), ApiError> {
        let url = format!(
            "{}/api/nocturne-device/proposals/{id}/{what}",
            self.base_url
        );
        let json = serde_json::to_vec(&serde_json::json!({
            "state": if error.is_some() { "failed" } else { "done" },
            "error": error,
        }))
        .map_err(|error| ApiError::Client(error.to_string()))?;
        self.call(|http, token| {
            http.put(&url)
                .bearer_auth(token)
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(json.clone())
                .timeout(CALL_TIMEOUT)
        })
        .await?;
        Ok(())
    }

    /// One call with the device's credential ([`Api::key`]). A 401 gets it
    /// again ([`Api::key_after_refusal`]), tried once.
    async fn call(
        &self,
        request: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    ) -> Result<bytes::Bytes, ApiError> {
        // The config names a device, and no credential works for it: as a
        // refusal, so the caller signs in again.
        let Some(mut key) = self.key().await? else {
            return Err(ApiError::Refused(self.base_url.clone()));
        };
        let mut read_again = false;
        loop {
            match self.send(request(&self.http, &key)).await {
                Err(ApiError::Status { status: 401, .. }) if !read_again => {
                    read_again = true;
                    match self.key_after_refusal(&key).await? {
                        Some(fresh) => key = fresh,
                        None => return Err(ApiError::Refused(self.base_url.clone())),
                    }
                }
                Err(ApiError::Status { status: 401, .. }) => {
                    return Err(ApiError::Refused(self.base_url.clone()));
                }
                other => return other,
            }
        }
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<bytes::Bytes, ApiError> {
        let network = |reason: String| ApiError::Network {
            base_url: self.base_url.clone(),
            reason,
        };
        let response = request
            .send()
            .await
            .map_err(|error| network(error.to_string()))?;
        let status = response.status();
        let bytes = response
            .bytes()
            .await
            .map_err(|error| network(error.to_string()))?;
        if status.is_server_error() {
            return Err(network(format!("an error ({})", status.as_u16())));
        }
        if !status.is_success() {
            return Err(ApiError::Status {
                base_url: self.base_url.clone(),
                status: status.as_u16(),
                message: error_message(&bytes),
            });
        }
        Ok(bytes)
    }

    fn read<T: serde::de::DeserializeOwned>(&self, bytes: &[u8]) -> Result<T, ApiError> {
        serde_json::from_slice(bytes).map_err(|error| ApiError::Unreadable {
            base_url: self.base_url.clone(),
            reason: error.to_string(),
        })
    }
}

fn setup_body<'a>(item: &'a SetupItem, sha256: &'a str, with_text: bool) -> SetupItemBody<'a> {
    SetupItemBody {
        kind: item.kind,
        path: &item.path,
        label: &item.label,
        name: &item.name,
        scope: &item.scope,
        description: &item.description,
        sha256,
        text: with_text.then_some(item.text.as_str()),
        mtime: item.modified.as_deref(),
    }
}

/// The message of an error answer: `{"error": {"message": …}}`.
fn error_message(bytes: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let message = value.get("error")?.get("message")?.as_str()?;
    Some(message.chars().take(300).collect())
}
