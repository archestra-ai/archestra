//! The way back from the browser of a sign-in (RFC 8252 with PKCE, RFC
//! 7636). The program listens on an address of this computer only, and
//! starts its request with that address, a challenge and a state. The
//! person approves in the browser, and Archestra sends the browser to the
//! address with a one-time code. Only this program holds the verifier that
//! turns the code into the request's secret, and only a browser on this
//! computer reaches the address: an approval of a request that someone else
//! started gives them nothing. No code is shown to compare.

use std::io;
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::time::Instant;

/// The path of the address the browser comes back to.
const CALLBACK_PATH: &str = "/callback";
/// A request of the browser is read in this time, up to this size.
const READ_LIMIT: Duration = Duration::from_secs(5);
const MAX_REQUEST: usize = 16 * 1024;
/// How often a wait looks for a cancel.
const TICK: Duration = Duration::from_millis(200);
/// The wait when the request named no expiry, or one this program cannot
/// read: as long as Archestra keeps a request.
const DEFAULT_WAIT: Duration = Duration::from_secs(10 * 60);
/// The longest wait, whatever the request says.
const MAX_WAIT: Duration = Duration::from_secs(30 * 60);

/// A listener for one sign-in, with its PKCE verifier and state.
pub struct Loopback {
    listener: TcpListener,
    redirect_uri: String,
    state: String,
    verifier: String,
    challenge: String,
    landing: Option<Landing>,
}

/// The pages of Archestra the browser goes on to once it brought the
/// answer: the deployment's own page of the result, in its look, instead of
/// a bare page of this program. The code leaves the address bar with it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Landing {
    /// After an approval.
    pub approved: String,
    /// After a denial.
    pub denied: String,
}

impl Landing {
    /// The Connect page of `base_url`, which shows the computer that signed
    /// in while it connects its agents (`archestra login`, `connect`, the
    /// tray icon).
    pub fn connect(base_url: &str) -> Self {
        let base = base_url.trim_end_matches('/');
        Self {
            approved: format!("{base}/connection?signIn=approved"),
            denied: format!("{base}/connection?signIn=denied"),
        }
    }
}

/// What came back from the browser.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    /// The person approved: the code to exchange with the verifier.
    Code(String),
    /// The person denied the request.
    Denied,
    /// No answer came before the request's expiry.
    Expired,
    /// The run was asked to stop.
    Cancelled,
}

impl Loopback {
    /// Listens on a free port of 127.0.0.1, or of ::1 where IPv4 has no
    /// loopback.
    pub async fn bind() -> io::Result<Self> {
        let (listener, host) = match TcpListener::bind("127.0.0.1:0").await {
            Ok(listener) => (listener, "127.0.0.1"),
            Err(error) => match TcpListener::bind("[::1]:0").await {
                Ok(listener) => (listener, "[::1]"),
                Err(_) => return Err(error),
            },
        };
        let port = listener.local_addr()?.port();
        let verifier = random_text(32)?;
        let challenge = challenge_of(&verifier);
        Ok(Self {
            listener,
            redirect_uri: format!("http://{host}:{port}{CALLBACK_PATH}"),
            state: random_text(16)?,
            verifier,
            challenge,
            landing: None,
        })
    }

    /// Sends the browser on to `landing` once it brought the answer. With
    /// none, the browser gets a short page of this program.
    #[must_use]
    pub fn landing(mut self, landing: Landing) -> Self {
        self.landing = Some(landing);
        self
    }

    pub fn redirect_uri(&self) -> &str {
        &self.redirect_uri
    }

    pub fn state(&self) -> &str {
        &self.state
    }

    /// The PKCE verifier: it goes with the code to the exchange, never in a
    /// URL.
    pub fn verifier(&self) -> &str {
        &self.verifier
    }

    pub fn challenge(&self) -> &str {
        &self.challenge
    }

    /// Adds the fields of a start to `body`: `redirectUri`,
    /// `codeChallenge` and `state`.
    pub fn add_start_fields(&self, body: &mut Value) {
        body["redirectUri"] = json!(self.redirect_uri);
        body["codeChallenge"] = json!(self.challenge);
        body["state"] = json!(self.state);
    }

    /// Waits for the browser until `deadline`, or until `cancelled` says
    /// so. Requests that are not the answer of this sign-in (another path,
    /// another state) get an error page, and the wait goes on.
    pub async fn wait(
        &self,
        deadline: Instant,
        cancelled: &dyn Fn() -> bool,
    ) -> io::Result<Answer> {
        // Each connection is served on its own: one that sends nothing (a
        // browser's speculative preconnect, a local process that holds a
        // socket open) never holds up the callback behind it.
        let expected = Arc::new(Expected {
            state: self.state.clone(),
            landing: self.landing.clone(),
        });
        let (answers, mut answered) = tokio::sync::mpsc::channel::<Answer>(4);
        let mut served = tokio::task::JoinSet::new();
        loop {
            if cancelled() {
                return Ok(Answer::Cancelled);
            }
            let now = Instant::now();
            if now >= deadline {
                return Ok(Answer::Expired);
            }
            let tick = (deadline - now).min(TICK);
            tokio::select! {
                accepted = self.listener.accept() => {
                    let Ok((stream, _)) = accepted else {
                        continue;
                    };
                    let expected = Arc::clone(&expected);
                    let answers = answers.clone();
                    served.spawn(async move {
                        if let Some(answer) = serve(&expected, stream).await {
                            let _ = answers.send(answer).await;
                        }
                    });
                }
                Some(answer) = answered.recv() => return Ok(answer),
                () = tokio::time::sleep(tick) => {}
            }
        }
    }
}

/// What a callback of this sign-in must carry, and where the browser goes
/// on to.
struct Expected {
    state: String,
    landing: Option<Landing>,
}

/// Answers one request of the browser. The answer of the sign-in, if it is
/// one.
async fn serve(expected: &Expected, mut stream: TcpStream) -> Option<Answer> {
    let target = match tokio::time::timeout(READ_LIMIT, read_target(&mut stream)).await {
        Ok(Some(target)) => target,
        _ => {
            respond(
                &mut stream,
                400,
                "This request is not one this sign-in reads.",
            )
            .await;
            return None;
        }
    };
    let Some(query) = callback_query(&target) else {
        respond(&mut stream, 404, "Nothing here.").await;
        return None;
    };
    let field = |name: &str| {
        query
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    };
    let state_matches = field("state").is_some_and(|state| same_text(&state, &expected.state));
    if !state_matches {
        respond(
            &mut stream,
            400,
            "This page belongs to another sign-in. Go back to the one you started.",
        )
        .await;
        return None;
    }
    if let Some(code) = field("code").filter(|code| !code.is_empty()) {
        match &expected.landing {
            Some(landing) => redirect(&mut stream, &landing.approved).await,
            None => respond(&mut stream, 200, "Approved. You can close this tab.").await,
        }
        return Some(Answer::Code(code));
    }
    if field("error").is_some() {
        match &expected.landing {
            Some(landing) => redirect(&mut stream, &landing.denied).await,
            None => respond(&mut stream, 200, "Not approved. You can close this tab.").await,
        }
        return Some(Answer::Denied);
    }
    respond(
        &mut stream,
        400,
        "This request is not one this sign-in reads.",
    )
    .await;
    None
}

/// Compares two texts in a time that does not depend on where they differ.
fn same_text(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |differ, (x, y)| differ | (x ^ y))
            == 0
}

/// The deadline of a request that expires at `expires_at` (an ISO 8601
/// time, as Archestra writes it): never more than [`MAX_WAIT`] away.
pub fn deadline_of(expires_at: Option<&str>) -> Instant {
    let wait = expires_at
        .and_then(parse_time)
        .map(|at| {
            at.duration_since(SystemTime::now())
                .unwrap_or(Duration::ZERO)
        })
        .unwrap_or(DEFAULT_WAIT)
        .min(MAX_WAIT);
    Instant::now() + wait
}

/// `2026-11-10T12:10:00Z` or `2026-11-10T12:10:00.000Z`.
fn parse_time(text: &str) -> Option<SystemTime> {
    let text = text.trim();
    let whole = match (text.get(..19), text.get(19..)) {
        (Some(seconds), Some(rest))
            if rest.ends_with('Z')
                && (rest == "Z"
                    || (rest.starts_with('.')
                        && rest[1..rest.len() - 1].bytes().all(|b| b.is_ascii_digit()))) =>
        {
            format!("{seconds}Z")
        }
        _ => return None,
    };
    crate::bridge::timestamp::parse(&whole)
}

/// base64url(sha256(verifier)): the S256 challenge.
pub fn challenge_of(verifier: &str) -> String {
    let digest = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, verifier.as_bytes());
    crate::connect::base64::encode_url(digest.as_ref())
}

fn random_text(bytes: usize) -> io::Result<String> {
    let mut random = vec![0u8; bytes];
    aws_lc_rs::rand::fill(&mut random)
        .map_err(|_| io::Error::other("the system gave no random bytes"))?;
    Ok(crate::connect::base64::encode_url(&random))
}

/// The target of a `GET` request (`/callback?code=…`), read up to the end
/// of its head.
async fn read_target(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut buffer = [0u8; 2048];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        let read = stream.read(&mut buffer).await.ok()?;
        if read == 0 {
            break;
        }
        head.extend_from_slice(&buffer[..read]);
        if head.len() > MAX_REQUEST {
            return None;
        }
    }
    let head = String::from_utf8_lossy(&head);
    let mut words = head.lines().next()?.split(' ');
    match (words.next(), words.next()) {
        (Some("GET"), Some(target)) => Some(target.to_owned()),
        _ => None,
    }
}

/// The fields of the query of a request for the callback path. `None` for
/// any other path.
fn callback_query(target: &str) -> Option<Vec<(String, String)>> {
    let url = reqwest::Url::parse(&format!("http://loopback{target}")).ok()?;
    (url.path() == CALLBACK_PATH).then(|| url.query_pairs().into_owned().collect())
}

/// Sends the browser on to `location` (303: a GET of it, whatever came).
async fn redirect(stream: &mut TcpStream, location: &str) {
    let response = format!(
        "HTTP/1.1 303 See Other\r\nLocation: {location}\r\nContent-Length: 0\r\n\
         Cache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

async fn respond(stream: &mut TcpStream, status: u16, text: &str) {
    let reason = match status {
        200 => "OK",
        404 => "Not Found",
        _ => "Bad Request",
    };
    let body = format!(
        "<!DOCTYPE html><html><head><meta charset=\"utf-8\"><title>{text}</title></head>\
         <body style=\"font-family: system-ui, sans-serif; margin: 4rem auto; max-width: 32rem\">\
         <p>{text}</p></body></html>"
    );
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\n\
         Content-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\n\
         Connection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn get(url: &str) -> (u16, String) {
        let response = reqwest::get(url).await.expect("the listener answers");
        let status = response.status().as_u16();
        (status, response.text().await.unwrap_or_default())
    }

    #[test]
    fn the_challenge_is_s256_of_the_verifier() {
        // RFC 7636, appendix B.
        assert_eq!(
            challenge_of("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[tokio::test]
    async fn the_code_of_this_sign_in_comes_back() {
        let loopback = Loopback::bind().await.expect("binds");
        assert!(loopback.redirect_uri().starts_with("http://127.0.0.1:"));
        assert!(loopback.redirect_uri().ends_with("/callback"));
        assert_eq!(loopback.verifier().len(), 43);
        assert_eq!(loopback.challenge(), challenge_of(loopback.verifier()));
        let base = loopback.redirect_uri().to_owned();
        let state = loopback.state().to_owned();
        let browser = tokio::spawn(async move {
            // Another path, and another sign-in's state: the wait goes on.
            assert_eq!(get(&base.replace("/callback", "/favicon.ico")).await.0, 404);
            assert_eq!(get(&format!("{base}?code=c0&state=other")).await.0, 400);
            get(&format!("{base}?code=c1&state={state}")).await
        });
        let answer = loopback
            .wait(Instant::now() + Duration::from_secs(10), &|| false)
            .await
            .expect("waits");
        assert_eq!(answer, Answer::Code("c1".to_owned()));
        let (status, page) = browser.await.expect("the browser");
        assert_eq!(status, 200);
        assert!(page.contains("You can close this tab"));
    }

    #[tokio::test]
    async fn the_browser_goes_on_to_the_page_of_archestra() {
        let no_follow = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("a client");
        for (query, location) in [
            (
                "code=c1",
                "https://archestra.example/connection?signIn=approved",
            ),
            (
                "error=access_denied",
                "https://archestra.example/connection?signIn=denied",
            ),
        ] {
            let loopback = Loopback::bind()
                .await
                .expect("binds")
                .landing(Landing::connect("https://archestra.example/"));
            let url = format!(
                "{}?{query}&state={}",
                loopback.redirect_uri(),
                loopback.state()
            );
            let client = no_follow.clone();
            let browser = tokio::spawn(async move { client.get(url).send().await });
            loopback
                .wait(Instant::now() + Duration::from_secs(10), &|| false)
                .await
                .expect("waits");
            let response = browser.await.expect("the browser").expect("an answer");
            assert_eq!(response.status().as_u16(), 303);
            assert_eq!(response.headers()["location"], location);
        }
    }

    #[tokio::test]
    async fn a_connection_that_sends_nothing_does_not_hold_up_the_callback() {
        let loopback = Loopback::bind().await.expect("binds");
        let address = loopback
            .redirect_uri()
            .trim_start_matches("http://")
            .trim_end_matches("/callback")
            .to_owned();
        let url = format!(
            "{}?code=c1&state={}",
            loopback.redirect_uri(),
            loopback.state()
        );
        let browser = tokio::spawn(async move {
            // A preconnect that never sends a request, open the whole time.
            let _idle = TcpStream::connect(&address).await.expect("connects");
            tokio::time::sleep(Duration::from_millis(100)).await;
            get(&url).await
        });
        let started = Instant::now();
        let answer = loopback
            .wait(Instant::now() + Duration::from_secs(10), &|| false)
            .await
            .expect("waits");
        assert_eq!(answer, Answer::Code("c1".to_owned()));
        assert!(started.elapsed() < READ_LIMIT, "{:?}", started.elapsed());
        browser.await.expect("the browser");
    }

    #[test]
    fn states_compare_whole() {
        assert!(same_text("abc", "abc"));
        assert!(!same_text("abc", "abd"));
        assert!(!same_text("abc", "abcd"));
        assert!(!same_text("", "a"));
    }

    #[tokio::test]
    async fn a_denial_an_expiry_and_a_cancel_end_the_wait() {
        let loopback = Loopback::bind().await.expect("binds");
        let url = format!(
            "{}?error=access_denied&state={}",
            loopback.redirect_uri(),
            loopback.state()
        );
        let browser = tokio::spawn(async move { get(&url).await });
        let answer = loopback
            .wait(Instant::now() + Duration::from_secs(10), &|| false)
            .await
            .expect("waits");
        assert_eq!(answer, Answer::Denied);
        assert_eq!(browser.await.expect("the browser").0, 200);

        let answer = loopback
            .wait(Instant::now() + Duration::from_millis(50), &|| false)
            .await
            .expect("waits");
        assert_eq!(answer, Answer::Expired);
        let answer = loopback
            .wait(Instant::now() + Duration::from_secs(10), &|| true)
            .await
            .expect("waits");
        assert_eq!(answer, Answer::Cancelled);
    }

    #[test]
    fn the_deadline_follows_the_request_within_bounds() {
        let soon = deadline_of(Some("2000-01-01T00:00:00.000Z"));
        assert!(soon <= Instant::now());
        let later = deadline_of(Some("2999-01-01T00:00:00Z"));
        assert!(later <= Instant::now() + MAX_WAIT);
        assert!(later > Instant::now() + MAX_WAIT - Duration::from_secs(5));
        let unknown = deadline_of(Some("tomorrow"));
        assert!(unknown <= Instant::now() + DEFAULT_WAIT);
        assert!(parse_time("2026-11-10T12:10:00.123Z").is_some());
        assert!(parse_time("2026-11-10T12:10:00Z").is_some());
        assert!(parse_time("2026-11-10T12:10:00+01:00").is_none());
    }
}
