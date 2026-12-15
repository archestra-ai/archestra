//! The calls to Archestra for the upload of sessions, under
//! `/api/session-uploads`. Each carries the setup token of a client that is
//! connected to the context (`Receipt::revoke_token`): the deployment knows
//! the person by it, and no body names them. The token of a client changes
//! when the client connects again, so each call reads the receipts again;
//! a token that Archestra refuses is read once more, then the next
//! client's is tried.

use std::path::{Path, PathBuf};
use std::time::Duration;

use dreamer_core::SkillScope;
use serde::{Deserialize, Serialize};

use super::store::FileHash;
use crate::agent_files::setup::{ItemKind, SetupItem};
use crate::bridge::config::{is_secure_base_url, normalize_base_url};
use crate::connect::apps::APPS;
use crate::connect::plan::PROGRAM_VERSION;
use crate::connect::receipt;
use crate::contexts::{Context, same_address};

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
    /// No client of the context is connected: there is no token.
    #[error("no app is connected to {0}. Connect an app first: `archestra connect`.")]
    NoClient(String),
    /// Archestra refused the token of every connected client.
    #[error(
        "{0} did not accept the setup of any connected app. Connect an app again: `archestra connect --again`."
    )]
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
                | Self::NoClient(_)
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
        })
    }

    /// Whether a client of the context is connected: the upload has a
    /// token to send.
    pub(crate) fn has_client(&self) -> bool {
        !self.tokens().is_empty()
    }

    /// Why no upload can start now: no client is connected.
    pub(crate) fn require_client(&self) -> Result<(), ApiError> {
        if self.has_client() {
            Ok(())
        } else {
            Err(ApiError::NoClient(self.base_url.clone()))
        }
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

    /// One call with the token of a connected client. A 401 reads the
    /// receipts again: a client that connected again since has a new
    /// token, tried once; then the next client's.
    async fn call(
        &self,
        request: impl Fn(&reqwest::Client, &str) -> reqwest::RequestBuilder,
    ) -> Result<bytes::Bytes, ApiError> {
        let clients = self.tokens();
        if clients.is_empty() {
            return Err(ApiError::NoClient(self.base_url.clone()));
        }
        for (client_id, token) in clients {
            let mut token = token;
            let mut read_again = false;
            loop {
                match self.send(request(&self.http, &token)).await {
                    Err(ApiError::Status { status: 401, .. }) if !read_again => {
                        read_again = true;
                        match self.token_of(client_id) {
                            Some(fresh) if fresh != token => token = fresh,
                            _ => break,
                        }
                    }
                    Err(ApiError::Status { status: 401, .. }) => break,
                    other => return other,
                }
            }
        }
        Err(ApiError::Refused(self.base_url.clone()))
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

    /// The clients connected to this Archestra, each with its token, in
    /// the order of the built-in list.
    fn tokens(&self) -> Vec<(&'static str, String)> {
        APPS.iter()
            .filter_map(|app| Some((app.id, self.token_of(app.id)?)))
            .collect()
    }

    fn token_of(&self, client_id: &str) -> Option<String> {
        let receipt = receipt::load(&self.home, client_id).ok().flatten()?;
        (same_address(&receipt.base_url, &self.base_url) && !receipt.revoke_token.is_empty())
            .then_some(receipt.revoke_token)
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
    }
}

/// The message of an error answer: `{"error": {"message": …}}`.
fn error_message(bytes: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(bytes).ok()?;
    let message = value.get("error")?.get("message")?.as_str()?;
    Some(message.chars().take(300).collect())
}
