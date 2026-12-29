//! The calls that `archestra connect` and `archestra disconnect` make to a
//! deployment of Archestra. Every call goes to one base URL: the address of
//! the run's context, or the `baseUrl` of a receipt.
//!
//! The program talks to a deployment over `https://` only, or over
//! `http://` on this computer, and follows no redirect: a ticket or a
//! revoke token never goes to another host.

use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use thiserror::Error;

use super::plan::PROGRAM_VERSION;
use crate::bridge::config::{is_secure_base_url, normalize_base_url};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Error)]
pub enum RemoteError {
    #[error(
        "{0} is not an address archestra can use. It must start with https:// (http:// works only for this computer)."
    )]
    BadUrl(String),
    #[error("archestra could not start its network client: {0}")]
    Client(#[source] reqwest::Error),
    #[error("{base_url} did not answer: {source}")]
    NoAnswer {
        base_url: String,
        #[source]
        source: reqwest::Error,
    },
    #[error("{base_url} answered with an error ({status}){}", detail(message))]
    Status {
        base_url: String,
        status: u16,
        /// The text of the error, when the answer had one.
        message: Option<String>,
    },
    #[error("{base_url} sent an answer that archestra {PROGRAM_VERSION} cannot read: {reason}")]
    Unreadable { base_url: String, reason: String },
    /// A setup of the CLI grant, and this computer is not signed in to its
    /// deployment.
    #[error("archestra is not signed in to {base_url}. Run `archestra login`.")]
    SignedOut { base_url: String },
    /// The grant could not give a token for another reason.
    #[error("{0}")]
    Grant(String),
}

fn detail(message: &Option<String>) -> String {
    match message {
        Some(message) => format!(": {message}"),
        None => String::new(),
    }
}

impl RemoteError {
    /// The HTTP status of an error answer.
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Status { status, .. } => Some(*status),
            _ => None,
        }
    }
}

/// How one app's run ended, for the report to the deployment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Applied,
    /// The deployment revokes the setup.
    Failed,
    /// The setup is off this computer and kept, to connect again: the
    /// deployment revokes nothing. Only for a deployment whose manifest
    /// says `setupRefresh`.
    Disconnected,
}

/// What a revoke did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Revoked {
    /// The setup is revoked now, or was already.
    Done,
    /// The deployment does not know the token: there is nothing to revoke.
    Unknown,
}

/// One deployment of Archestra.
#[derive(Debug, Clone)]
pub struct Remote {
    http: reqwest::Client,
    base_url: String,
    /// The home folder whose CLI grant gives the tokens of the grant's
    /// setups. `None`: the user's.
    home: Option<PathBuf>,
}

impl Remote {
    /// `base_url` as the user gave it or as a receipt holds it.
    pub fn new(base_url: &str) -> Result<Self, RemoteError> {
        Self::with_timeouts(base_url, CONNECT_TIMEOUT, REQUEST_TIMEOUT)
    }

    /// As [`Remote::new`], with shorter waits: the startup check must not
    /// hold up the start of an app.
    pub fn with_timeouts(
        base_url: &str,
        connect: Duration,
        request: Duration,
    ) -> Result<Self, RemoteError> {
        let base_url = normalize_base_url(base_url);
        if !is_secure_base_url(&base_url) {
            return Err(RemoteError::BadUrl(base_url));
        }
        let http = reqwest::Client::builder()
            .user_agent(format!("archestra/{PROGRAM_VERSION}"))
            .connect_timeout(connect)
            .timeout(request)
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .map_err(RemoteError::Client)?;
        Ok(Self {
            http,
            base_url,
            home: None,
        })
    }

    /// The grant's tokens come from the grant of `home`.
    #[must_use]
    pub fn with_home(mut self, home: &std::path::Path) -> Self {
        self.home = Some(home.to_path_buf());
        self
    }

    /// What a call sends for a receipt's token: the token itself, or, for a
    /// setup of the CLI grant ([`crate::grant::marker`]), a fresh `connect`
    /// token of the grant and the setup's id.
    pub async fn credential(&self, token: &str) -> Result<(String, Option<String>), RemoteError> {
        let Some(setup_id) = crate::grant::marked_setup(token) else {
            // A setup's own token, from the credential store of the system
            // when its file names it there. One that the store has no more
            // names no setup, as a sign-in that ended: a revoke of it is
            // unknown, and a connect asks for a new approval.
            let token = crate::grant::kept_token(token)
                .map_err(|error| RemoteError::Grant(error.to_string()))?
                .ok_or_else(|| RemoteError::SignedOut {
                    base_url: self.base_url.clone(),
                })?;
            return Ok((token, None));
        };
        Ok((self.connect_token().await?, Some(setup_id.to_owned())))
    }

    /// A fresh `connect` token of this computer's sign-in to the deployment.
    pub async fn connect_token(&self) -> Result<String, RemoteError> {
        let home = self.grant_home()?;
        self.of_grant(crate::grant::connect_token(&home, self).await)
    }

    /// Posts `body`, whose `token` is a `connect` token of this computer's
    /// sign-in. The deployment refuses a token of a sign-in that was ended
    /// there (a device revoked on the Connect page) with 401, while this
    /// computer still holds it. The call then goes once more with a token
    /// from the refresh token. When that is refused too, the sign-in is
    /// over here as well: [`RemoteError::SignedOut`], and the caller asks
    /// for a new one, as for a computer that was never signed in.
    pub async fn post_signed_in(&self, path: &str, mut body: Value) -> Result<Value, RemoteError> {
        let refused = match self.post(path, &body).await {
            Err(error) if error.status() == Some(401) => error,
            other => return other,
        };
        let Some(token) = body.get("token").and_then(Value::as_str).map(str::to_owned) else {
            return Err(refused);
        };
        let home = self.grant_home()?;
        let renewed =
            self.of_grant(crate::grant::connect_token_after_refusal(&home, self, &token).await)?;
        body["token"] = Value::String(renewed);
        self.post(path, &body).await
    }

    fn grant_home(&self) -> Result<PathBuf, RemoteError> {
        self.home
            .clone()
            .or_else(std::env::home_dir)
            .ok_or_else(|| RemoteError::Grant("archestra cannot find the home folder".to_owned()))
    }

    /// The answer of the grant, with its errors as this module's.
    fn of_grant(
        &self,
        token: Result<String, crate::grant::GrantError>,
    ) -> Result<String, RemoteError> {
        match token {
            Ok(connect) => Ok(connect),
            Err(crate::grant::GrantError::SignedOut(_)) => Err(RemoteError::SignedOut {
                base_url: self.base_url.clone(),
            }),
            Err(crate::grant::GrantError::Remote(error)) => Err(error),
            Err(error) => Err(RemoteError::Grant(error.to_string())),
        }
    }

    /// The address without a trailing `/`.
    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    /// The HTTP client of this deployment, for a call of another module.
    pub fn http(&self) -> &reqwest::Client {
        &self.http
    }

    /// Revokes one setup with the token of its receipt. It revokes the
    /// setup and its skills link, and nothing else of the user.
    pub async fn revoke(&self, token: &str) -> Result<Revoked, RemoteError> {
        // A dev build cannot read it: the revoke waits for the release
        // ([`crate::connect::pending`]), and the setup stays revocable.
        if crate::grant::kept_out_of_reach(token) {
            return Err(RemoteError::Grant(
                "a dev build does not read the token of this setup in the Keychain: the release revokes it".to_owned(),
            ));
        }
        let receipt_token = token;
        let (token, setup_id) = match self.credential(token).await {
            Ok(credential) => credential,
            // Signed out: the sign-out ended the grant's setups, or this
            // computer can no longer name them.
            Err(RemoteError::SignedOut { .. }) => return Ok(Revoked::Unknown),
            Err(error) => return Err(error),
        };
        let mut body = json!({ "token": token });
        if let Some(setup_id) = setup_id {
            body["setupId"] = json!(setup_id);
        }
        let revoked = match self.post("/api/client-connections/revoke", &body).await {
            Ok(_) => Ok(Revoked::Done),
            Err(error) if error.status() == Some(404) => Ok(Revoked::Unknown),
            Err(error) => Err(error),
        };
        // A revoked setup's own token leaves the credential store.
        if revoked.is_ok() {
            crate::grant::forget_kept(receipt_token);
        }
        revoked
    }

    /// Reports how one app's run ended. `Failed` revokes the setup.
    pub async fn report_result(&self, token: &str, outcome: Outcome) -> Result<(), RemoteError> {
        self.report_result_with(token, outcome, None)
            .await
            .map(|_| ())
    }

    /// The result with the fields of `details` (`parts`, `signIn`): only
    /// for a deployment whose manifest says that its route takes them
    /// ([`super::manifest::Manifest::takes_result_details`]). A deployment
    /// that refuses them anyway gets the result without them. `true`: the
    /// details went with the result.
    pub async fn report_result_with(
        &self,
        token: &str,
        outcome: Outcome,
        details: Option<&Value>,
    ) -> Result<bool, RemoteError> {
        const ROUTE: &str = "/api/client-connections/result";
        let (token, setup_id) = self.credential(token).await?;
        let mut plain = json!({ "token": token, "outcome": outcome });
        if let Some(setup_id) = setup_id {
            plain["setupId"] = json!(setup_id);
        }
        let Some(Value::Object(fields)) = details else {
            return self.post(ROUTE, &plain).await.map(|_| false);
        };
        let mut body = plain.clone();
        for (name, value) in fields {
            body[name] = value.clone();
        }
        match self.post(ROUTE, &body).await {
            Err(error) if error.status() == Some(400) => {
                tracing::warn!(%error, "the deployment refused the details of the result");
                self.post(ROUTE, &plain).await.map(|_| false)
            }
            other => other.map(|_| true),
        }
    }

    /// Sends `body` as JSON to `path`. The answer's JSON, or `Null` for an
    /// answer with no body.
    pub async fn post(&self, path: &str, body: &Value) -> Result<Value, RemoteError> {
        let request = self
            .http
            .post(format!("{}{path}", self.base_url))
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body.to_string());
        self.send(request).await
    }

    /// Asks `path` (with its query) for JSON.
    pub async fn get(&self, path: &str) -> Result<Value, RemoteError> {
        self.send(self.http.get(format!("{}{path}", self.base_url)))
            .await
    }

    async fn send(&self, request: reqwest::RequestBuilder) -> Result<Value, RemoteError> {
        let no_answer = |source| RemoteError::NoAnswer {
            base_url: self.base_url.clone(),
            source,
        };
        let response = request.send().await.map_err(no_answer)?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(no_answer)?;
        if !status.is_success() {
            return Err(RemoteError::Status {
                base_url: self.base_url.clone(),
                status: status.as_u16(),
                message: error_message(&bytes),
            });
        }
        if bytes.iter().all(u8::is_ascii_whitespace) {
            return Ok(Value::Null);
        }
        serde_json::from_slice(&bytes).map_err(|error| RemoteError::Unreadable {
            base_url: self.base_url.clone(),
            reason: error.to_string(),
        })
    }
}

/// The origin of what a person gives as the address: a page of Archestra
/// (`https://archestra.example.com/connection`) or only its host
/// (`archestra.example.com`) names the same deployment. A deployment names
/// itself by its origin, and a plan is for that name. A host with no scheme
/// is `https://`, except on this computer (`localhost:3000`), where a
/// deployment answers over `http://`. What is no address stays as it is, so
/// that [`Remote::new`] refuses it with its text.
pub fn origin_of(given: &str) -> String {
    let given = given.trim();
    let with_scheme = if given.contains("://") {
        given.to_owned()
    } else if is_secure_base_url(&format!("http://{given}")) {
        format!("http://{given}")
    } else {
        format!("https://{given}")
    };
    match reqwest::Url::parse(&with_scheme) {
        Ok(url) if url.has_host() && matches!(url.scheme(), "http" | "https") => {
            url.origin().ascii_serialization()
        }
        _ => given.to_owned(),
    }
}

/// The text of an error answer: `{ "error": { "message": "…" } }`.
fn error_message(body: &[u8]) -> Option<String> {
    let value: Value = serde_json::from_slice(body).ok()?;
    let message = value.get("error")?.get("message")?.as_str()?.trim();
    (!message.is_empty()).then(|| message.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_deployment_is_https_or_on_this_computer() {
        for url in [
            "https://archestra.example.com",
            "http://localhost:3000/",
            "http://127.0.0.1:9000",
        ] {
            let remote = Remote::new(url).expect(url);
            assert!(!remote.base_url().ends_with('/'), "{url}");
        }
        for url in ["http://archestra.example.com", "ftp://x", "archestra"] {
            assert!(
                matches!(Remote::new(url), Err(RemoteError::BadUrl(_))),
                "{url}"
            );
        }
    }

    #[test]
    fn an_address_is_reduced_to_its_origin() {
        for (given, origin) in [
            (
                "https://archestra.example.com",
                "https://archestra.example.com",
            ),
            (
                "https://archestra.example.com/",
                "https://archestra.example.com",
            ),
            (
                " https://Archestra.Example.com/connection?tab=1 ",
                "https://archestra.example.com",
            ),
            ("archestra.example.com", "https://archestra.example.com"),
            (
                "https://archestra.example.com:443",
                "https://archestra.example.com",
            ),
            ("http://localhost:3000/connection", "http://localhost:3000"),
            ("localhost:3000", "http://localhost:3000"),
            ("127.0.0.1:3000/connection", "http://127.0.0.1:3000"),
            ("[::1]:3000", "http://[::1]:3000"),
            ("localhost.example.com", "https://localhost.example.com"),
        ] {
            assert_eq!(origin_of(given), origin, "{given}");
        }
        // What is no address stays as it is, and is refused with its text.
        assert_eq!(origin_of("ftp://x"), "ftp://x");
    }

    #[test]
    fn an_error_answer_gives_its_text() {
        assert_eq!(
            error_message(br#"{"error":{"message":"Unknown setup token","type":"x"}}"#).as_deref(),
            Some("Unknown setup token")
        );
        assert_eq!(error_message(b"<html>"), None);
        assert_eq!(error_message(br#"{"error":{"message":" "}}"#), None);
        let error = RemoteError::Status {
            base_url: "https://a.example".to_owned(),
            status: 410,
            message: Some("This setup link has expired.".to_owned()),
        };
        assert_eq!(
            error.to_string(),
            "https://a.example answered with an error (410): This setup link has expired."
        );
        assert_eq!(error.status(), Some(410));
    }
}
