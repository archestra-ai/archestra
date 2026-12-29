//! Who may talk to the server: the person who opened its launch link, from its own page.
//!
//! Two secrets per launch. A launch token, in the link the program opens
//! (`/?launch=…`), works once: the page posts it to [`SESSION_PATH`] and gets a session
//! token, which it keeps in the tab and sends as `Authorization: Bearer …` on every `/api`
//! call. No cookie: a cookie for 127.0.0.1 goes to every port on it, so any other local server
//! would get it. The mint secret, which `server.json` holds, makes new launch tokens at
//! [`LAUNCH_PATH`]; it opens no page by itself.
//!
//! Every request is refused unless its `Host` is the server's own (`127.0.0.1:<port>` or
//! `localhost:<port>`): a page of another site that rebinds its name to 127.0.0.1 reaches the
//! port with its own name. A request that changes anything is refused unless its `Origin` is
//! the server's own. No CORS header is ever sent, so no other origin reads an answer.

use std::collections::{HashSet, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};

use axum::Json;
use axum::extract::{Request, State};
use axum::http::header::{
    AUTHORIZATION, CACHE_CONTROL, HOST, ORIGIN, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS,
};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use serde::{Deserialize, Serialize};

use crate::error::ApiError;

/// Where the page trades its launch token for a session token.
pub const SESSION_PATH: &str = "/api/local/session";
/// Where the embedding program, with the mint secret, gets a new launch token.
pub const LAUNCH_PATH: &str = "/api/local/launch";

/// Where a signed-in page gets a launch link for another tab: the page in the program's
/// window opens the app in the browser with it. Signed in and from the page's own origin, as
/// every other change.
pub const BROWSER_LINK_PATH: &str = "/api/local/browser-link";

/// Launch tokens not yet used, at most: an older one is dropped for a new one.
const MAX_LAUNCHES: usize = 16;

/// The server's secrets and its port, which its `Host` and `Origin` name.
pub(crate) struct Auth {
    port: u16,
    mint: String,
    tokens: Mutex<Tokens>,
}

#[derive(Default)]
struct Tokens {
    /// Launch tokens not yet used, oldest first.
    launches: VecDeque<String>,
    sessions: HashSet<String>,
}

impl Auth {
    pub fn new(port: u16) -> Result<Self, getrandom::Error> {
        Ok(Self {
            port,
            mint: secret()?,
            tokens: Mutex::default(),
        })
    }

    pub fn port(&self) -> u16 {
        self.port
    }

    pub fn mint_secret(&self) -> &str {
        &self.mint
    }

    /// A new launch token, which works once.
    pub fn launch(&self) -> Result<String, getrandom::Error> {
        let token = secret()?;
        let mut tokens = self.tokens();
        if tokens.launches.len() >= MAX_LAUNCHES {
            tokens.launches.pop_front();
        }
        tokens.launches.push_back(token.clone());
        Ok(token)
    }

    /// The session token for a launch token not yet used; none for any other.
    fn trade(&self, launch: &str) -> Result<Option<String>, getrandom::Error> {
        let mut tokens = self.tokens();
        let Some(at) = tokens.launches.iter().position(|t| same(t, launch)) else {
            return Ok(None);
        };
        tokens.launches.remove(at);
        let session = secret()?;
        tokens.sessions.insert(session.clone());
        Ok(Some(session))
    }

    fn signed_in(&self, headers: &HeaderMap) -> bool {
        let Some(token) = bearer(headers) else {
            return false;
        };
        self.tokens().sessions.iter().any(|t| same(t, token))
    }

    fn own_host(&self, host: &str) -> bool {
        host == format!("127.0.0.1:{}", self.port) || host == format!("localhost:{}", self.port)
    }

    fn own_origin(&self, origin: &str) -> bool {
        origin
            .strip_prefix("http://")
            .is_some_and(|host| self.own_host(host))
    }

    // A poisoned lock means a panic while holding it: the sets are still whole.
    fn tokens(&self) -> MutexGuard<'_, Tokens> {
        self.tokens.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 32 random bytes, as hex.
fn secret() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Equal, in a time that does not depend on where they differ.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |diff, (x, y)| diff | (x ^ y))
            == 0
}

fn bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
}

/// The auth layer, in front of every route and file.
pub(crate) async fn guard(State(auth): State<Arc<Auth>>, request: Request, next: Next) -> Response {
    let mut response = match check(&auth, &request) {
        Ok(()) => next.run(request).await,
        Err(e) => e.into_response(),
    };
    let headers = response.headers_mut();
    headers.insert(X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    // The launch link carries a token: no page sends this address on.
    headers.insert(REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    if !headers.contains_key(CACHE_CONTROL) {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

fn check(auth: &Auth, request: &Request) -> Result<(), ApiError> {
    let headers = request.headers();
    let host = headers.get(HOST).and_then(|h| h.to_str().ok());
    if !host.is_some_and(|h| auth.own_host(h)) {
        return Err(ApiError::new(
            StatusCode::MISDIRECTED_REQUEST,
            format!(
                "This server answers only as 127.0.0.1:{} or localhost:{}",
                auth.port, auth.port
            ),
        ));
    }
    let path = request.uri().path();
    let changes = !matches!(*request.method(), Method::GET | Method::HEAD);
    let origin = headers.get(ORIGIN).map(|o| o.to_str().unwrap_or(""));
    if path == LAUNCH_PATH {
        // The program's own call: a browser always names its page's origin on a POST.
        return match (origin, bearer(headers)) {
            (None, Some(token)) if same(token, &auth.mint) => Ok(()),
            _ => Err(ApiError::forbidden(
                "Only the archestra program makes launch links",
            )),
        };
    }
    if changes && !origin.is_some_and(|o| auth.own_origin(o)) {
        return Err(ApiError::forbidden(
            "Only this server's own page may change anything",
        ));
    }
    if path == SESSION_PATH || !path.starts_with("/api/") {
        return Ok(());
    }
    match auth.signed_in(headers) {
        true => Ok(()),
        false => Err(ApiError::unauthorized()),
    }
}

#[derive(Deserialize)]
pub(crate) struct SessionBody {
    launch: String,
}

#[derive(Serialize)]
pub(crate) struct Session {
    token: String,
}

/// `POST /api/local/session`: a launch token, used once, for a session token.
pub(crate) async fn start_session(
    State(auth): State<Arc<Auth>>,
    Json(body): Json<SessionBody>,
) -> Result<Json<Session>, ApiError> {
    match auth.trade(&body.launch) {
        Ok(Some(token)) => {
            tracing::info!("a launch link signed a page in");
            Ok(Json(Session { token }))
        }
        Ok(None) => Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "This link was used already: open the page from the archestra program again",
        )),
        Err(e) => Err(random_failed(e)),
    }
}

#[derive(Serialize)]
pub(crate) struct Launch {
    launch: String,
}

/// `POST /api/local/launch`: a new launch token, for the holder of the mint secret.
pub(crate) async fn mint_launch(State(auth): State<Arc<Auth>>) -> Result<Json<Launch>, ApiError> {
    auth.launch()
        .map(|launch| Json(Launch { launch }))
        .map_err(random_failed)
}

#[derive(Serialize)]
pub(crate) struct BrowserLink {
    url: String,
}

/// `POST /api/local/browser-link`: a new launch link of this server, for the signed-in page.
pub(crate) async fn browser_link(
    State(auth): State<Arc<Auth>>,
) -> Result<Json<BrowserLink>, ApiError> {
    let launch = auth.launch().map_err(random_failed)?;
    Ok(Json(BrowserLink {
        url: format!("http://127.0.0.1:{}/?launch={launch}", auth.port()),
    }))
}

fn random_failed(e: getrandom::Error) -> ApiError {
    ApiError::new(
        StatusCode::INTERNAL_SERVER_ERROR,
        format!("The system's random numbers failed: {e}"),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_launch_token_trades_once_and_the_oldest_is_dropped_past_the_limit() {
        let auth = Auth::new(4000).unwrap();
        let first = auth.launch().unwrap();
        for _ in 0..MAX_LAUNCHES - 1 {
            auth.launch().unwrap();
        }
        let last = auth.launch().unwrap();
        assert_eq!(auth.trade(&first).unwrap(), None, "dropped for a newer one");
        let session = auth.trade(&last).unwrap().unwrap();
        assert_eq!(auth.trade(&last).unwrap(), None, "used once");
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, format!("Bearer {session}").parse().unwrap());
        assert!(auth.signed_in(&headers));
    }

    #[test]
    fn an_origin_is_the_servers_only_on_its_own_port_over_http() {
        let auth = Auth::new(4000).unwrap();
        assert!(auth.own_origin("http://127.0.0.1:4000"));
        assert!(auth.own_origin("http://localhost:4000"));
        assert!(!auth.own_origin("http://127.0.0.1:4001"));
        assert!(!auth.own_origin("https://127.0.0.1:4000"));
        assert!(!auth.own_origin("http://127.0.0.1:4000.evil.example"));
        assert!(!auth.own_origin("null"));
    }
}
