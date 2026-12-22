//! The sign-in to the person's Claude subscription, for Claude Desktop's
//! LLM proxy: the browser asks the person, and Claude gives this program a
//! credential that only makes model requests. It is the sign-in that
//! Archestra's installer for Claude Desktop runs.
//!
//! The program listens on this computer for the answer of the browser
//! (`http://localhost:<port>/callback`), with a secret of this run (PKCE),
//! so a code that someone else caught opens nothing. The credential goes
//! to the step that asked for it, which keeps it in the credential store
//! of the system, and nowhere else: not to Archestra, not into a receipt,
//! not into a line of the run.
//!
//! Anything on this computer can connect to the listener. A connection
//! gets a few seconds and a few kilobytes for its request, so that none
//! holds the wait past its limit or past a cancel.

use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use super::{SignInAsk, http, random_bytes};
use crate::connect::base64::encode_url;
use crate::connect::progress::Line;

/// Where the sign-in goes. A test names a stand-in.
pub(super) struct Endpoints {
    pub authorize: String,
    pub token: String,
    pub client_id: String,
}

impl Default for Endpoints {
    fn default() -> Self {
        Self {
            authorize: "https://claude.ai/oauth/authorize".to_owned(),
            token: "https://platform.claude.com/v1/oauth/token".to_owned(),
            // The public client of Claude's own subscription sign-in. The
            // consent page names it "Claude Code".
            client_id: "9d1c250a-e61b-44d9-88ed-5944d1962f5e".to_owned(),
        }
    }
}

/// What a credential of a Claude subscription starts with.
pub(super) const SUBSCRIPTION_PREFIX: &str = "sk-ant-oat";

/// How long the credential lasts, in seconds: a year, the longest Claude
/// gives.
const LIFETIME_SECONDS: u64 = 31_536_000;

/// The longest head of a request that is read, and how long a connection
/// has to send it. The browser sends a few hundred bytes at once.
const HEAD_LIMIT: usize = 16 * 1024;
const HEAD_TIME: Duration = Duration::from_secs(5);

const CANCELLED: &str = "The sign-in to your Claude subscription was cancelled";
const NOT_FINISHED: &str = "The sign-in to your Claude subscription did not finish in time";

/// Signs the person in. `open` shows an address in the browser.
pub(super) fn subscription(
    ask: &SignInAsk<'_>,
    endpoints: &Endpoints,
    open: &dyn Fn(&str) -> bool,
) -> Result<String, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.set_nonblocking(true).map(|()| listener))
        .map_err(|error| format!("archestra could not listen for the sign-in: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("archestra could not listen for the sign-in: {error}"))?
        .port();
    let redirect = format!("http://localhost:{port}/callback");
    let verifier = encode_url(&random_bytes::<32>());
    let state = encode_url(&random_bytes::<32>());
    let challenge = encode_url(
        aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA256, verifier.as_bytes()).as_ref(),
    );
    let mut address = reqwest::Url::parse(&endpoints.authorize)
        .map_err(|_| "the address of the sign-in is not a URL".to_owned())?;
    address
        .query_pairs_mut()
        .append_pair("code", "true")
        .append_pair("client_id", &endpoints.client_id)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", &redirect)
        .append_pair("scope", "user:inference")
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("state", &state);
    ask.progress.line(Line::Say(
        "Sign in with your Claude subscription in the browser. Its consent page names the connection \"Claude Code\". The sign-in stays on this computer."
            .to_owned(),
    ));
    if !open(address.as_str()) {
        ask.progress.line(Line::Info(format!(
            "Open this address in your browser to sign in: {address}"
        )));
    }
    let code = wait_for_code(&listener, &state, ask)?;
    let body = json!({
        "grant_type": "authorization_code",
        "client_id": endpoints.client_id,
        "code": code,
        "state": state,
        "redirect_uri": redirect,
        "code_verifier": verifier,
        "expires_in": LIFETIME_SECONDS,
    })
    .to_string();
    let token_url = endpoints.token.clone();
    let token = http::block_on(move |client| async move {
        let failed = |error: &reqwest::Error| {
            format!("Claude did not finish the sign-in: {}", http::plain(error))
        };
        let response = client
            .post(&token_url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .body(body)
            .send()
            .await
            .map_err(|error| failed(&error))?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(|error| failed(&error))?;
        if !status.is_success() {
            return Err(format!(
                "Claude did not finish the sign-in: it answered with an error ({})",
                status.as_u16()
            ));
        }
        Ok(serde_json::from_slice::<Value>(&bytes)
            .ok()
            .and_then(|answer| {
                answer
                    .get("access_token")
                    .and_then(Value::as_str)
                    .map(str::to_owned)
            })
            .unwrap_or_default())
    })?;
    if !token.starts_with(SUBSCRIPTION_PREFIX) {
        return Err("Claude did not return a credential of a subscription".to_owned());
    }
    ask.progress.line(Line::Ok(
        "Signed in with your Claude subscription.".to_owned(),
    ));
    Ok(token)
}

/// Waits for the browser to come back with the code of this sign-in.
fn wait_for_code(
    listener: &TcpListener,
    state: &str,
    ask: &SignInAsk<'_>,
) -> Result<String, String> {
    let deadline = Instant::now() + ask.limit;
    loop {
        if ask.cancel.is_requested() {
            return Err(CANCELLED.to_owned());
        }
        if Instant::now() >= deadline {
            return Err(NOT_FINISHED.to_owned());
        }
        let stream = match listener.accept() {
            Ok((stream, _)) => stream,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(error) => {
                return Err(format!(
                    "archestra could not listen for the sign-in: {error}"
                ));
            }
        };
        match answer(stream, state) {
            Some(Ok(code)) => return Ok(code),
            Some(Err(reason)) => return Err(reason),
            // Another request (an icon, a wrong state): the sign-in is
            // still open.
            None => {}
        }
    }
}

/// Reads one request and answers it. `Some`: the request ends the wait,
/// with the code or with why there is none.
fn answer(mut stream: TcpStream, state: &str) -> Option<Result<String, String>> {
    // The listener does not block; a connection of it must.
    stream.set_nonblocking(false).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .ok()?;
    // Only the first line counts: the rest of the request holds nothing
    // the answer depends on.
    let head = read_head(&mut stream, HEAD_TIME)?;
    let first = head.lines().next().unwrap_or_default();
    let mut words = first.split_whitespace();
    let (method, target) = (words.next()?, words.next()?);
    let url = reqwest::Url::parse(&format!("http://localhost{target}")).ok();
    let callback = url
        .as_ref()
        .filter(|url| method == "GET" && url.path() == "/callback");
    let Some(url) = callback else {
        respond(
            &mut stream,
            "404 Not Found",
            "Not found",
            "There is nothing here.",
        );
        return None;
    };
    let parameter = |name: &str| {
        url.query_pairs()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    };
    if parameter("state").as_deref() != Some(state) {
        respond(
            &mut stream,
            "400 Bad Request",
            "This is not the sign-in that is open",
            "Go back to the sign-in that archestra opened, or start the setup again.",
        );
        return None;
    }
    match parameter("code").filter(|code| !code.is_empty() && parameter("error").is_none()) {
        Some(code) => {
            respond(
                &mut stream,
                "200 OK",
                "Signed in",
                "Your Claude subscription is connected. You can close this page: the setup goes on by itself.",
            );
            Some(Ok(code))
        }
        None => {
            respond(
                &mut stream,
                "200 OK",
                "The sign-in was cancelled",
                "Nothing was changed. Start the setup again to sign in.",
            );
            Some(Err(CANCELLED.to_owned()))
        }
    }
}

/// The head of a request: what the connection sends up to the empty line
/// that ends it. `None`: it did not send that within `time` in all, or
/// within [`HEAD_LIMIT`] bytes. Such a connection is dropped with no
/// answer.
fn read_head(stream: &mut TcpStream, time: Duration) -> Option<String> {
    let deadline = Instant::now() + time;
    let mut head: Vec<u8> = Vec::new();
    let mut chunk = [0_u8; 1024];
    let ended = |head: &[u8]| {
        head.windows(4).any(|end| end == b"\r\n\r\n") || head.windows(2).any(|end| end == b"\n\n")
    };
    while !ended(&head) {
        // The time left for the whole head, not for one read: a connection
        // that sends a byte now and then ends with the others.
        let left = deadline
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())?;
        stream.set_read_timeout(Some(left)).ok()?;
        match stream.read(&mut chunk).ok()? {
            // Closed: what came is the request.
            0 => break,
            read => head.extend_from_slice(&chunk[..read]),
        }
        if head.len() > HEAD_LIMIT {
            return None;
        }
    }
    Some(String::from_utf8_lossy(&head).into_owned())
}

/// A small page for the browser. Its texts are the program's own.
fn respond(stream: &mut TcpStream, status: &str, title: &str, text: &str) {
    let page = format!(
        "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>{title}</title><style>body{{margin:0;background:#faf9f6;color:#292824;font:16px/1.6 system-ui,sans-serif}}main{{max-width:520px;margin:12vh auto;padding:32px}}h1{{font-size:28px;line-height:1.2;font-weight:600}}p{{color:#605e56}}</style><main><h1>{title}</h1><p>{text}</p></main></html>"
    );
    let _ = write!(
        stream,
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use std::io::Read;
    use std::io::{BufRead, BufReader};
    use std::sync::Mutex;

    use super::*;
    use crate::connect::cancel::CancelRequest;
    use crate::connect::progress::Recorder;

    /// A stand-in of Claude's token address: answers each request with
    /// `answer`, and keeps what it was sent.
    fn token_server(answer: &'static str) -> (String, std::sync::Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("listen");
        let address = format!(
            "http://127.0.0.1:{}/v1/oauth/token",
            listener.local_addr().expect("address").port()
        );
        let bodies = std::sync::Arc::new(Mutex::new(Vec::new()));
        let kept = bodies.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut reader = BufReader::new(stream);
                let mut length = 0;
                let mut line = String::new();
                while reader.read_line(&mut line).is_ok_and(|read| read > 2) {
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().unwrap_or(0);
                    }
                    line.clear();
                }
                let mut body = vec![0; length];
                let _ = reader.read_exact(&mut body);
                kept.lock()
                    .expect("bodies")
                    .push(String::from_utf8_lossy(&body).into_owned());
                let mut stream = reader.into_inner();
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{answer}",
                    answer.len()
                );
            }
        });
        (address, bodies)
    }

    /// The browser: it goes to the callback of the address it is shown,
    /// with what `reply` makes of the state.
    fn browser(reply: impl Fn(&str) -> String + Send + Sync + 'static) -> impl Fn(&str) -> bool {
        move |address: &str| {
            let url = reqwest::Url::parse(address).expect("address");
            let get = |name: &str| {
                url.query_pairs()
                    .find(|(key, _)| key == name)
                    .map(|(_, value)| value.into_owned())
                    .unwrap_or_default()
            };
            assert_eq!(get("scope"), "user:inference");
            assert_eq!(get("code_challenge_method"), "S256");
            assert_eq!(get("response_type"), "code");
            let redirect = reqwest::Url::parse(&get("redirect_uri")).expect("redirect");
            let port = redirect.port().expect("port");
            let query = reply(&get("state"));
            std::thread::spawn(move || {
                let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
                write!(
                    stream,
                    "GET /callback?{query} HTTP/1.1\r\nHost: localhost:{port}\r\n\r\n"
                )
                .expect("request");
                let mut page = String::new();
                let _ = stream.read_to_string(&mut page);
            });
            true
        }
    }

    fn ask<'a>(
        progress: &'a Recorder,
        cancel: &'a CancelRequest,
        limit: Duration,
    ) -> SignInAsk<'a> {
        SignInAsk {
            progress,
            cancel,
            limit,
        }
    }

    /// A connected pair: the listener's end, and the other program's.
    fn pair() -> (TcpStream, TcpStream) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).expect("listen");
        let port = listener.local_addr().expect("address").port();
        let other = TcpStream::connect(("127.0.0.1", port)).expect("connect");
        let (ours, _) = listener.accept().expect("accept");
        (ours, other)
    }

    /// Another program on the computer connects and sends a byte now and
    /// then, with no end of a line, or sends without end. Its connection
    /// has the time and the room of one request, and no more: it cannot
    /// hold the wait for the browser past the limit or past a cancel.
    #[test]
    fn a_connection_gets_the_time_and_the_room_of_one_request() {
        // A request as the browser sends it.
        let (mut ours, mut other) = pair();
        write!(
            other,
            "GET /callback?code=c HTTP/1.1\r\nHost: localhost\r\n\r\n"
        )
        .expect("request");
        let head = read_head(&mut ours, Duration::from_secs(5)).expect("a head");
        assert_eq!(head.lines().next(), Some("GET /callback?code=c HTTP/1.1"));

        // A byte now and then, and never the end of the head.
        let (mut ours, mut other) = pair();
        let slow = std::thread::spawn(move || {
            while other.write_all(b"G").is_ok() {
                std::thread::sleep(Duration::from_millis(20));
            }
        });
        let started = Instant::now();
        assert_eq!(read_head(&mut ours, Duration::from_millis(300)), None);
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{:?}",
            started.elapsed()
        );
        drop(ours);
        slow.join().expect("the other program");

        // More than a request holds, with no end.
        let (mut ours, mut other) = pair();
        let big = std::thread::spawn(move || {
            let _ = other.write_all(&vec![b'x'; 4 * HEAD_LIMIT]);
        });
        assert_eq!(read_head(&mut ours, Duration::from_secs(5)), None);
        drop(ours);
        big.join().expect("the other program");
    }

    #[test]
    fn a_sign_in_gives_the_credential_of_the_code_the_browser_brings() {
        let (token, bodies) =
            token_server(r#"{"access_token":"sk-ant-oat01-secret","expires_in":31536000}"#);
        let endpoints = Endpoints {
            authorize: "https://claude.example/oauth/authorize".to_owned(),
            token,
            client_id: "client".to_owned(),
        };
        let (progress, cancel) = (Recorder::default(), CancelRequest::default());
        let credential = subscription(
            &ask(&progress, &cancel, Duration::from_secs(20)),
            &endpoints,
            &browser(|state| format!("code=the-code&state={state}")),
        )
        .expect("credential");
        assert_eq!(credential, "sk-ant-oat01-secret");
        let sent: Value = serde_json::from_str(&bodies.lock().expect("bodies")[0]).expect("body");
        assert_eq!(sent["grant_type"], "authorization_code");
        assert_eq!(sent["code"], "the-code");
        assert_eq!(sent["client_id"], "client");
        assert!(
            sent["redirect_uri"].as_str().is_some_and(
                |uri| uri.starts_with("http://localhost:") && uri.ends_with("/callback")
            )
        );
        assert!(
            sent["code_verifier"]
                .as_str()
                .is_some_and(|v| v.len() >= 43)
        );
        // No line of the run holds the credential.
        assert!(!progress.text().contains("sk-ant-oat01-secret"));
    }

    #[test]
    fn a_sign_in_the_person_refuses_gives_no_credential() {
        let (token, bodies) = token_server("{}");
        let endpoints = Endpoints {
            authorize: "https://claude.example/oauth/authorize".to_owned(),
            token,
            client_id: "client".to_owned(),
        };
        let (progress, cancel) = (Recorder::default(), CancelRequest::default());
        let refused = subscription(
            &ask(&progress, &cancel, Duration::from_secs(20)),
            &endpoints,
            &browser(|state| format!("error=access_denied&state={state}")),
        );
        assert_eq!(refused, Err(CANCELLED.to_owned()));
        assert!(bodies.lock().expect("bodies").is_empty());
    }

    #[test]
    fn a_code_of_another_sign_in_is_not_taken_and_the_wait_ends_in_time() {
        let (token, bodies) = token_server("{}");
        let endpoints = Endpoints {
            authorize: "https://claude.example/oauth/authorize".to_owned(),
            token,
            client_id: "client".to_owned(),
        };
        let (progress, cancel) = (Recorder::default(), CancelRequest::default());
        let late = subscription(
            &ask(&progress, &cancel, Duration::from_millis(600)),
            &endpoints,
            &browser(|_| "code=stolen&state=another".to_owned()),
        );
        assert_eq!(late, Err(NOT_FINISHED.to_owned()));
        assert!(bodies.lock().expect("bodies").is_empty());
    }

    #[test]
    fn a_cancel_ends_the_wait_and_what_claude_returns_must_be_a_subscription() {
        let (token, _) = token_server(r#"{"access_token":"sk-ant-api03-key"}"#);
        let endpoints = Endpoints {
            authorize: "https://claude.example/oauth/authorize".to_owned(),
            token,
            client_id: "client".to_owned(),
        };
        let (progress, cancel) = (Recorder::default(), CancelRequest::default());
        cancel.request();
        // The browser does not open: the address is a line of the run.
        let cancelled = subscription(
            &ask(&progress, &cancel, Duration::from_secs(20)),
            &endpoints,
            &|_| false,
        );
        assert_eq!(cancelled, Err(CANCELLED.to_owned()));
        assert!(
            progress
                .text()
                .contains("Open this address in your browser")
        );

        let cancel = CancelRequest::default();
        let other = subscription(
            &ask(&progress, &cancel, Duration::from_secs(20)),
            &endpoints,
            &browser(|state| format!("code=c&state={state}")),
        );
        assert_eq!(
            other,
            Err("Claude did not return a credential of a subscription".to_owned())
        );
    }
}
