//! `archestra login` and `archestra logout`: the program acts as the person
//! in their Archestra.
//!
//! The program is an OAuth client of Archestra: a public client with no
//! secret (`archestra-cli`). `login` opens the authorization page in the
//! browser and listens on this computer for the answer (the authorization
//! code flow with PKCE and a loopback redirect, RFC 8252). The person
//! approves on the consent page, one time. The program then holds:
//!
//! - an access token, which the API takes for about an hour, and
//! - a refresh token, which gets the next access token. Each use gives a new
//!   refresh token; one that is not used for 30 days ends.
//!
//! Both are in `~/.archestra/login.json`, which only the person can read.
//! The rooms and the dreamer, where they are on, use the login: no key is
//! pasted. `logout` revokes the refresh token in Archestra and deletes the
//! file.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

use crate::bridge::control_plane::{self, ControlPlaneError};
use crate::bridge::files::replace_file;
use crate::bridge::open_url::open_url;
use crate::layout;
use crate::rooms::state::write_private;

/// The program as an OAuth client of Archestra. Archestra knows this id
/// (`CLI_OAUTH_CLIENT_ID` in `platform/shared/oauth.ts`).
const CLIENT_ID: &str = "archestra-cli";
/// `api`: act as the person in the API. `offline_access`: a refresh token.
const SCOPE: &str = "api offline_access";
const AUTHORIZE_PATH: &str = "/api/auth/oauth2/authorize";
const TOKEN_PATH: &str = "/api/auth/oauth2/token";
const REVOKE_PATH: &str = "/api/auth/oauth2/revoke";
const ME_PATH: &str = "/api/user/me";
/// The path of the redirect that Archestra knows for this client. The port
/// is the one the listener got.
const CALLBACK_PATH: &str = "/callback";

/// How long the program waits for the person to approve in the browser.
const APPROVAL_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// For the call that revokes the login: the person waits in the terminal.
const REVOKE_TIMEOUT: Duration = Duration::from_secs(10);
/// An access token with less than this left is replaced before it is used.
const REFRESH_BEFORE: u64 = 60;

/// The options of `archestra login`.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct LoginArgs {
    /// The address of Archestra. Necessary for the first login only.
    pub url: Option<String>,
    /// Print the authorization URL; do not open the browser.
    pub no_open: bool,
}

/// What `~/.archestra/login.json` holds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Credential {
    /// The address of the Archestra.
    pub url: String,
    pub access_token: String,
    pub refresh_token: String,
    /// When the access token ends, in seconds since 1970.
    pub expires_at: u64,
    /// Who the person is there.
    #[serde(default)]
    pub user: String,
}

#[derive(Debug, thiserror::Error)]
pub enum LoginError {
    #[error("cannot find the home folder")]
    NoHome,
    #[error("give the address of Archestra with --url")]
    UrlRequired,
    #[error("{0}")]
    InvalidUrl(String),
    #[error(transparent)]
    Archestra(#[from] ControlPlaneError),
    #[error("the login was denied in the browser")]
    Denied,
    #[error("the login was not approved in time; run `archestra login` again")]
    Expired,
    #[error("Archestra did not give a login: {0}")]
    Refused(String),
    #[error(
        "this Archestra has no login for the program yet; its administrator updates it, or connect with an API key"
    )]
    NotSupported,
    #[error("not logged in; run `archestra login`")]
    NotLoggedIn,
    #[error("the login ended; run `archestra login` again")]
    Ended,
    #[error("cannot listen on this computer for the answer of the browser: {0}")]
    Listen(io::Error),
    #[error("cannot read or write {path}: {source}")]
    File { path: PathBuf, source: io::Error },
    #[error("cannot start: {0}")]
    Runtime(io::Error),
}

/// Runs `archestra login`.
pub fn login(args: LoginArgs) -> Result<ExitCode, LoginError> {
    let home = std::env::home_dir().ok_or(LoginError::NoHome)?;
    runtime()?.block_on(async {
        let open = |url: &str| {
            if !args.no_open && !open_url(url) {
                eprintln!("archestra: could not open the browser; open the URL by hand");
            }
        };
        let credential = login_in(&home, &args, open).await?;
        println!("{}", logged_in_text(&credential));
        connect_components(&home, &credential).await;
        Ok(ExitCode::SUCCESS)
    })
}

/// Runs `archestra logout`. Not logged in is a success.
pub fn logout() -> Result<ExitCode, LoginError> {
    let home = std::env::home_dir().ok_or(LoginError::NoHome)?;
    let outcome = runtime()?.block_on(logout_in(&home))?;
    println!("{}", outcome.text());
    Ok(ExitCode::SUCCESS)
}

/// The login of this device, when there is one.
pub fn credential(home: &Path) -> Result<Option<Credential>, LoginError> {
    let path = layout::login_path(home);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => return Err(LoginError::File { path, source }),
    };
    serde_json::from_str(&text)
        .map(Some)
        .map_err(|error| LoginError::File {
            path,
            source: io::Error::new(io::ErrorKind::InvalidData, error),
        })
}

/// Logs in at the Archestra of `args`, or of the login or the install
/// before, and keeps the tokens. `open` gets the authorization URL: it opens
/// the browser there. The login before it on this device is revoked.
pub async fn login_in(
    home: &Path,
    args: &LoginArgs,
    open: impl FnOnce(&str),
) -> Result<Credential, LoginError> {
    let before = credential(home).ok().flatten();
    let url = match &args.url {
        Some(url) => crate::rooms::api::base(url).map_err(LoginError::InvalidUrl)?,
        None => before
            .as_ref()
            .map(|before| before.url.clone())
            .or_else(|| crate::update::archestra_url(home))
            .ok_or(LoginError::UrlRequired)?,
    };
    let http = control_plane::http_client()?;

    // The answer of the browser comes to a port of this computer that only
    // this login uses.
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(LoginError::Listen)?;
    let port = listener.local_addr().map_err(LoginError::Listen)?.port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");
    let verifier = random_token(32);
    let state = random_token(16);
    let authorize_url = authorize_url(&url, &redirect_uri, &verifier, &state);

    println!("{}", approval_text(&authorize_url));
    open(&authorize_url);
    let code = tokio::time::timeout(APPROVAL_TIMEOUT, wait_for_code(&listener, &state))
        .await
        .map_err(|_| LoginError::Expired)??;
    drop(listener);

    let tokens = token_request(
        &http,
        &url,
        &[
            ("grant_type", "authorization_code"),
            ("code", &code),
            ("code_verifier", &verifier),
            ("client_id", CLIENT_ID),
            ("redirect_uri", &redirect_uri),
        ],
    )
    .await?;
    let refresh_token = tokens
        .refresh_token
        .ok_or_else(|| LoginError::Refused("no refresh token came with it".to_owned()))?;
    let user = who(&http, &url, &tokens.access_token).await;
    let credential = Credential {
        url: url.clone(),
        expires_at: now() + tokens.expires_in,
        access_token: tokens.access_token,
        refresh_token,
        user,
    };
    save(home, &credential)?;
    // An install after this login needs no --url.
    if crate::update::archestra_url(home).is_none() {
        let _ = crate::update::save_archestra_url(home, &url);
    }
    if let Some(before) = before {
        // Best effort: the new login works without it.
        let _ = revoke(&http, &before).await;
    }
    Ok(credential)
}

/// What `archestra logout` did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LogoutOutcome {
    NotLoggedIn,
    /// The login is revoked in Archestra and deleted on this device.
    LoggedOut {
        url: String,
    },
    /// The login is deleted on this device only: Archestra did not answer.
    LeftInArchestra {
        url: String,
        problem: String,
    },
}

impl LogoutOutcome {
    pub fn text(&self) -> String {
        match self {
            Self::NotLoggedIn => "Not logged in.".to_owned(),
            Self::LoggedOut { url } => format!("Logged out of {url}."),
            Self::LeftInArchestra { url, problem } => format!(
                "Logged out on this device. Archestra could not be told ({problem}).\n\
                 To end the login there too, disconnect it by hand: {url}/account/sessions"
            ),
        }
    }
}

/// Revokes the login in Archestra, then deletes it on this device, with the
/// connection of the rooms and of the dreamer that used it.
pub async fn logout_in(home: &Path) -> Result<LogoutOutcome, LoginError> {
    let Some(credential) = credential(home)? else {
        return Ok(LogoutOutcome::NotLoggedIn);
    };
    let http = control_plane::http_client()?;
    let revoked = revoke(&http, &credential).await;
    let path = layout::login_path(home);
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(source) => return Err(LoginError::File { path, source }),
    }
    let _ = fs::remove_file(layout::login_lock_path(home));
    forget_in_components(home);
    // The folder of the program stays when other files are in it.
    let _ = fs::remove_dir(layout::archestra_dir(home));
    let url = credential.url;
    Ok(match revoked {
        Ok(()) => LogoutOutcome::LoggedOut { url },
        Err(error) => LogoutOutcome::LeftInArchestra {
            url,
            problem: error.to_string(),
        },
    })
}

/// The `Authorization` header of a call as the person: `Bearer` and an
/// access token that is still good. One that ends within a minute is
/// replaced first. `renew`: replace it in any case, after Archestra refused
/// it (the person signed out of the browser that approved the login).
///
/// Two programs that run at the same time take turns: a refresh token works
/// one time, so the second one reads what the first one got.
pub async fn authorization(home: &Path, renew: bool) -> Result<String, LoginError> {
    let current = credential(home)?.ok_or(LoginError::NotLoggedIn)?;
    if !renew && current.expires_at > now() + REFRESH_BEFORE {
        return Ok(bearer(&current.access_token));
    }
    // Waiting for the turn blocks: not on the thread that runs the calls.
    let lock_home = home.to_owned();
    let _lock = tokio::task::spawn_blocking(move || lock(&lock_home))
        .await
        .map_err(|error| LoginError::Runtime(io::Error::other(error)))??;
    let latest = credential(home)?.ok_or(LoginError::NotLoggedIn)?;
    // Another program replaced it while this one waited for its turn.
    if latest.access_token != current.access_token && latest.expires_at > now() + REFRESH_BEFORE {
        return Ok(bearer(&latest.access_token));
    }
    let http = control_plane::http_client()?;
    let tokens = token_request(
        &http,
        &latest.url,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", &latest.refresh_token),
            ("client_id", CLIENT_ID),
        ],
    )
    .await
    .map_err(|error| match error {
        // The refresh token is revoked, used up or too old.
        LoginError::Refused(_) => LoginError::Ended,
        error => error,
    })?;
    let renewed = Credential {
        expires_at: now() + tokens.expires_in,
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token.unwrap_or(latest.refresh_token),
        url: latest.url,
        user: latest.user,
    };
    save(home, &renewed)?;
    Ok(bearer(&renewed.access_token))
}

fn bearer(access_token: &str) -> String {
    format!("Bearer {access_token}")
}

/// The answer of the token endpoint.
#[derive(Debug, Deserialize)]
struct Tokens {
    access_token: String,
    refresh_token: Option<String>,
    /// Seconds until the access token ends.
    #[serde(default = "an_hour")]
    expires_in: u64,
}

fn an_hour() -> u64 {
    3600
}

/// What the token endpoint says when it gives no token (RFC 6749 5.2).
#[derive(Debug, Default, Deserialize)]
struct TokenError {
    #[serde(default)]
    error: String,
    #[serde(default)]
    error_description: String,
}

/// One call to the token endpoint. A `400` or `401` is a refusal of this
/// grant: [`LoginError::Refused`], with what Archestra said.
async fn token_request(
    http: &reqwest::Client,
    url: &str,
    fields: &[(&str, &str)],
) -> Result<Tokens, LoginError> {
    let response = http
        .post(format!("{url}{TOKEN_PATH}"))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form(fields))
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await
        .map_err(ControlPlaneError::Transport)?;
    let status = response.status().as_u16();
    let body = response
        .bytes()
        .await
        .map_err(ControlPlaneError::Transport)?;
    match status {
        200..=299 => Ok(serde_json::from_slice(&body).map_err(ControlPlaneError::Decode)?),
        400 | 401 => {
            let said: TokenError = serde_json::from_slice(&body).unwrap_or_default();
            Err(LoginError::Refused(if said.error_description.is_empty() {
                said.error
            } else {
                said.error_description
            }))
        }
        404 => Err(LoginError::NotSupported),
        status => Err(ControlPlaneError::Status(status).into()),
    }
}

/// Who the access token belongs to, for the terminal. "" when Archestra does
/// not say: the login stands all the same.
async fn who(http: &reqwest::Client, url: &str, access_token: &str) -> String {
    #[derive(Deserialize)]
    struct Me {
        #[serde(default)]
        email: String,
        #[serde(default)]
        name: String,
    }
    let answer = http
        .get(format!("{url}{ME_PATH}"))
        .header(reqwest::header::AUTHORIZATION, bearer(access_token))
        .timeout(REQUEST_TIMEOUT)
        .send()
        .await;
    let Ok(answer) = answer else {
        return String::new();
    };
    if !answer.status().is_success() {
        return String::new();
    }
    let Ok(body) = answer.bytes().await else {
        return String::new();
    };
    match serde_json::from_slice::<Me>(&body) {
        Ok(me) if !me.email.is_empty() => me.email,
        Ok(me) => me.name,
        Err(_) => String::new(),
    }
}

/// Revokes the refresh token in Archestra (RFC 7009), and with it the access
/// token that came from it.
async fn revoke(http: &reqwest::Client, credential: &Credential) -> Result<(), ControlPlaneError> {
    let response = http
        .post(format!("{}{REVOKE_PATH}", credential.url))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(form(&[
            ("token", &credential.refresh_token),
            ("token_type_hint", "refresh_token"),
            ("client_id", CLIENT_ID),
        ]))
        .timeout(REVOKE_TIMEOUT)
        .send()
        .await?;
    match response.status().as_u16() {
        200..=299 => Ok(()),
        status => Err(ControlPlaneError::Status(status)),
    }
}

/// The page that asks the person to approve: the authorization endpoint,
/// with the challenge of this login (PKCE, S256).
fn authorize_url(url: &str, redirect_uri: &str, verifier: &str, state: &str) -> String {
    let challenge = base64url(
        aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, verifier.as_bytes()).as_ref(),
    );
    format!(
        "{url}{AUTHORIZE_PATH}?{}",
        form(&[
            ("response_type", "code"),
            ("client_id", CLIENT_ID),
            ("redirect_uri", redirect_uri),
            ("scope", SCOPE),
            ("state", state),
            ("code_challenge", &challenge),
            ("code_challenge_method", "S256"),
        ])
    )
}

/// Waits for the browser to come back with the authorization code. A
/// request that is not the answer to this login (another path, another
/// `state`) is refused, and the wait goes on.
async fn wait_for_code(listener: &TcpListener, state: &str) -> Result<String, LoginError> {
    loop {
        let (mut stream, _) = listener.accept().await.map_err(LoginError::Listen)?;
        let Some(query) = read_callback(&mut stream).await else {
            respond(&mut stream, "404 Not Found", "Not found.").await;
            continue;
        };
        if query.get("state").map(String::as_str) != Some(state) {
            respond(
                &mut stream,
                "400 Bad Request",
                "This is not the login that waits.",
            )
            .await;
            continue;
        }
        if let Some(code) = query.get("code").filter(|code| !code.is_empty()) {
            respond(
                &mut stream,
                "200 OK",
                "You are logged in. Go back to your terminal; you can close this page.",
            )
            .await;
            return Ok(code.clone());
        }
        respond(
            &mut stream,
            "200 OK",
            "The login was not approved. Go back to your terminal.",
        )
        .await;
        return Err(match query.get("error").map(String::as_str) {
            Some("access_denied") | None => LoginError::Denied,
            Some(error) => LoginError::Refused(
                query
                    .get("error_description")
                    .cloned()
                    .unwrap_or_else(|| error.to_owned()),
            ),
        });
    }
}

/// The query of a `GET /callback?...` request. `None`: another request.
async fn read_callback(stream: &mut TcpStream) -> Option<HashMap<String, String>> {
    let mut buffer = vec![0u8; 8192];
    let mut read = 0;
    // The first line is all that is needed; a browser sends it at once.
    while read < buffer.len() && !buffer[..read].contains(&b'\n') {
        let step = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut buffer[read..]));
        match step.await {
            Ok(Ok(count)) if count > 0 => read += count,
            _ => break,
        }
    }
    let text = String::from_utf8_lossy(&buffer[..read]);
    let mut words = text.lines().next()?.split(' ');
    if words.next()? != "GET" {
        return None;
    }
    let target = reqwest::Url::parse(&format!("http://127.0.0.1{}", words.next()?)).ok()?;
    if target.path() != CALLBACK_PATH {
        return None;
    }
    Some(target.query_pairs().into_owned().collect())
}

/// Answers the browser with a small page, and closes the connection.
async fn respond(stream: &mut TcpStream, status: &str, text: &str) {
    let body = format!(
        "<!doctype html><meta charset=\"utf-8\"><title>archestra login</title>\
         <body style=\"font:16px system-ui,sans-serif;margin:3rem\"><p>{text}</p></body>"
    );
    let answer = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(answer.as_bytes()).await;
    let _ = stream.shutdown().await;
}

/// What the terminal says while the login waits for the person.
fn approval_text(authorize_url: &str) -> String {
    format!(
        "Approve this login in the browser, on this computer:\n\
         {authorize_url}\n\
         \n\
         Waiting for approval..."
    )
}

fn logged_in_text(credential: &Credential) -> String {
    if credential.user.is_empty() {
        format!("Logged in to {}.", credential.url)
    } else {
        format!("Logged in to {} as {}.", credential.url, credential.user)
    }
}

/// Fields as `application/x-www-form-urlencoded`, also for a query.
fn form(fields: &[(&str, &str)]) -> String {
    let mut url = reqwest::Url::parse("http://form.invalid/").expect("a URL");
    url.query_pairs_mut().extend_pairs(fields);
    url.query().unwrap_or_default().to_owned()
}

/// `bytes` random bytes from the OS, as base64url text.
fn random_token(bytes: usize) -> String {
    use aws_lc_rs::rand::SecureRandom;
    let mut buffer = vec![0u8; bytes];
    aws_lc_rs::rand::SystemRandom::new()
        .fill(&mut buffer)
        .expect("the OS gives random bytes");
    base64url(&buffer)
}

/// Base64 with the URL alphabet and no padding (RFC 4648 section 5).
fn base64url(bytes: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk
            .iter()
            .enumerate()
            .fold(0u32, |n, (i, byte)| n | (u32::from(*byte) << (16 - 8 * i)));
        for i in 0..=chunk.len() {
            out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
        }
    }
    out
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0)
}

fn save(home: &Path, credential: &Credential) -> Result<(), LoginError> {
    let path = layout::login_path(home);
    let text = serde_json::to_string_pretty(credential).map_err(ControlPlaneError::Decode)?;
    replace_file(&path, |temporary| write_private(temporary, text.as_bytes()))
        .map_err(|source| LoginError::File { path, source })
}

/// Held while one program replaces the tokens.
fn lock(home: &Path) -> Result<fs::File, LoginError> {
    let path = layout::login_lock_path(home);
    let open = || {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&path)?;
        file.lock()?;
        Ok(file)
    };
    open().map_err(|source| LoginError::File {
        path: path.clone(),
        source,
    })
}

/// The rooms and the dreamer, where they are on, connect with the login.
/// One that cannot connect says why; the login stands.
async fn connect_components(home: &Path, credential: &Credential) {
    if crate::rooms::enabled_in(home)
        && let Err(error) = crate::rooms::connect_with_login(home, &credential.url).await
    {
        eprintln!("archestra: rooms are not connected: {error}");
    }
    if crate::dreamer::enabled_in(home)
        && let Err(error) = crate::dreamer::connect_with_login(home, &credential.url).await
    {
        eprintln!("archestra: the dreamer is not connected: {error}");
    }
}

/// The rooms and the dreamer forget a connection that used the login. One
/// made with a pasted key (`rooms connect`, `dreamer connect`) stays.
fn forget_in_components(home: &Path) {
    if let Err(error) = crate::rooms::forget_login(home) {
        eprintln!("archestra: the connection of the rooms was left as it is: {error}");
    }
    if let Err(error) = crate::dreamer::forget_login(home) {
        eprintln!("archestra: the connection of the dreamer was left as it is: {error}");
    }
}

fn runtime() -> Result<tokio::runtime::Runtime, LoginError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(LoginError::Runtime)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64url_has_no_padding_and_the_url_alphabet() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(b"foob"), "Zm9vYg");
        assert_eq!(base64url(&[0xfb, 0xff, 0xfe]), "-__-");
    }

    #[test]
    fn the_authorize_url_has_the_s256_challenge_of_the_verifier() {
        // The pair of RFC 7636 appendix B.
        let url = authorize_url(
            "https://archestra.example.com",
            "http://127.0.0.1:49152/callback",
            "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
            "s1",
        );
        let parsed = reqwest::Url::parse(&url).unwrap();
        assert_eq!(parsed.path(), AUTHORIZE_PATH);
        let query: HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(
            query["code_challenge"],
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(query["code_challenge_method"], "S256");
        assert_eq!(query["client_id"], "archestra-cli");
        assert_eq!(query["redirect_uri"], "http://127.0.0.1:49152/callback");
        assert_eq!(query["scope"], "api offline_access");
        assert_eq!(query["state"], "s1");
        assert_eq!(query["response_type"], "code");
    }

    #[test]
    fn two_random_tokens_differ_and_have_the_length_of_their_bytes() {
        let (a, b) = (random_token(32), random_token(32));
        assert_ne!(a, b);
        // 32 bytes are 43 base64url characters: a PKCE verifier (43 to 128).
        assert_eq!(a.len(), 43);
    }

    #[test]
    fn the_login_is_kept_private_and_read_again() {
        let home = tempfile::tempdir().unwrap();
        assert_eq!(credential(home.path()).unwrap(), None);
        let kept = Credential {
            url: "https://archestra.example.com".to_owned(),
            access_token: "a1".to_owned(),
            refresh_token: "r1".to_owned(),
            expires_at: 1_800_000_000,
            user: "anna@example.com".to_owned(),
        };

        save(home.path(), &kept).unwrap();

        assert_eq!(credential(home.path()).unwrap(), Some(kept));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(layout::login_path(home.path()))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn what_the_terminal_says() {
        assert_eq!(LogoutOutcome::NotLoggedIn.text(), "Not logged in.");
        let left = LogoutOutcome::LeftInArchestra {
            url: "https://archestra.example.com".to_owned(),
            problem: "Archestra answered with HTTP status 503".to_owned(),
        };
        assert!(
            left.text()
                .ends_with("disconnect it by hand: https://archestra.example.com/account/sessions")
        );
        let mut credential = Credential {
            url: "https://archestra.example.com".to_owned(),
            access_token: String::new(),
            refresh_token: String::new(),
            expires_at: 0,
            user: "anna@example.com".to_owned(),
        };
        assert_eq!(
            logged_in_text(&credential),
            "Logged in to https://archestra.example.com as anna@example.com."
        );
        credential.user.clear();
        assert_eq!(
            logged_in_text(&credential),
            "Logged in to https://archestra.example.com."
        );
    }
}
