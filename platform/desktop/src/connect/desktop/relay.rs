//! Archestra's MCP gateway as a local MCP server: `archestra mcp-gateway`.
//!
//! Claude Desktop signed in to Claude.ai (its standard mode) takes an MCP
//! server of the computer only as a program that it starts, which speaks
//! MCP on its standard input and output. It reads no connector from a
//! profile there. So the setup names this program as that server
//! ([`super::local_gateway`]), and this module is what runs: each message
//! Claude Desktop writes goes to the gateway as one HTTP POST with a token
//! of the program's sign-in, and what the gateway answers (a JSON body, or
//! a stream of events) goes back, one message a line.
//!
//! - The token is asked for with each message: it is the kept one until it
//!   is about to end. No token is in Claude Desktop's files, and none is
//!   printed. One message asks at a time: a new token is fetched under a
//!   lock of the sign-in, and a second task that waited for that lock
//!   would hold up the one thread that the first needs to finish.
//! - A request that the gateway does not answer gets an error as its
//!   answer, so the app does not wait for it. What went wrong is on the
//!   standard error as well, which Claude Desktop keeps in its log.
//! - The gateway can ask the app something while a tool runs (an approval,
//!   for one): its request comes on the stream of the tool's call and goes
//!   to the app, and the app's answer goes back as a message of its own.
//! - Messages go out as they come, so a tool that takes long holds nothing
//!   else up. Only the first one (`initialize`) is waited for: the session
//!   starts with its answer.

use std::cell::{RefCell, RefMut};
use std::future::Future;
use std::io::Write;
use std::pin::Pin;
use std::rc::Rc;
use std::time::Duration;

use serde_json::{Value, json};
use tokio::sync::mpsc;
use tokio::task::JoinSet;

use crate::bridge::http_server::SseParser;
use crate::bridge::jsonrpc::{self, MessageKind};

const SESSION_ID_HEADER: &str = "Mcp-Session-Id";
const PROTOCOL_VERSION_HEADER: &str = "MCP-Protocol-Version";
const EVENT_STREAM: &str = "text/event-stream";

/// JSON-RPC: the message is not JSON.
const PARSE_ERROR: i64 = -32700;
/// JSON-RPC: an error of the server's own.
const SERVER_ERROR: i64 = -32000;

/// The most of the gateway's own words that an error repeats.
const MOST_OF_A_REASON: usize = 300;

/// How long the end may take, for what is on its way and then for the end
/// of the session: the app is closing.
const END_WAIT: Duration = Duration::from_secs(2);

type Answer<T> = Pin<Box<dyn Future<Output = T>>>;

/// Gives the token of the sign-in for the gateway, or says why there is
/// none.
pub(crate) type Tokens = Box<dyn Fn() -> Answer<Result<String, String>>>;

/// One run of the server: one session of the app with the gateway. It
/// works on one thread: nothing of it is borrowed while a message is on its
/// way.
pub(crate) struct Relay {
    http: reqwest::Client,
    /// The address of the gateway.
    url: String,
    tokens: Tokens,
    /// One message asks for the token at a time.
    token_turn: tokio::sync::Mutex<()>,
    session: RefCell<Session>,
    /// Where the app reads: one message a line.
    out: RefCell<Box<dyn Write>>,
}

/// What the gateway said of the session at its start, which each later
/// message repeats.
#[derive(Default, Clone)]
struct Session {
    id: Option<String>,
    protocol_version: Option<String>,
}

impl Relay {
    pub(crate) fn new(
        http: reqwest::Client,
        url: String,
        tokens: Tokens,
        out: Box<dyn Write>,
    ) -> Self {
        Self {
            http,
            url,
            tokens,
            token_turn: tokio::sync::Mutex::new(()),
            session: RefCell::new(Session::default()),
            out: RefCell::new(out),
        }
    }

    /// Passes each line of the app on, until the app closes its end. Call
    /// it inside a [`tokio::task::LocalSet`].
    pub(crate) async fn serve(self: Rc<Self>, mut lines: mpsc::UnboundedReceiver<String>) {
        let mut running = JoinSet::new();
        while let Some(line) = lines.recv().await {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Ok(message) = serde_json::from_str::<Value>(line) else {
                self.write(&error_answer(
                    &Value::Null,
                    PARSE_ERROR,
                    "the message is not JSON",
                ));
                continue;
            };
            if starts_session(&message) {
                self.forward(message).await;
            } else {
                let relay = Rc::clone(&self);
                running.spawn_local(async move { relay.forward(message).await });
            }
            while running.try_join_next().is_some() {}
        }
        // The app is done with the server. What is on its way gets a
        // moment to arrive (a notification that came last), and no more:
        // nothing reads an answer now.
        let _ = tokio::time::timeout(END_WAIT, async {
            while running.join_next().await.is_some() {}
        })
        .await;
        running.shutdown().await;
        self.end_session().await;
    }

    /// Sends one message, and writes what the gateway answers. A request
    /// always gets an answer: the gateway's, or an error.
    async fn forward(&self, message: Value) {
        let asked = match jsonrpc::classify(&message) {
            MessageKind::Request { id, .. } => Some(id),
            _ => None,
        };
        let mut answered = false;
        let problem = self
            .exchange(&message, asked.as_ref(), &mut answered)
            .await
            .err()
            .or_else(|| {
                (asked.is_some() && !answered)
                    .then(|| "Archestra's MCP gateway gave no answer".to_owned())
            });
        let Some(problem) = problem else {
            return;
        };
        eprintln!("archestra mcp-gateway: {problem}");
        if let Some(id) = asked.filter(|_| !answered) {
            self.write(&error_answer(&id, SERVER_ERROR, &problem));
        }
    }

    async fn exchange(
        &self,
        message: &Value,
        asked: Option<&Value>,
        answered: &mut bool,
    ) -> Result<(), String> {
        let token = self.token().await?;
        let session = self.session().clone();
        let mut request = self
            .http
            .post(&self.url)
            .header(reqwest::header::CONTENT_TYPE, "application/json")
            .header(
                reqwest::header::ACCEPT,
                "application/json, text/event-stream",
            )
            .bearer_auth(token)
            .body(message.to_string());
        if let Some(id) = &session.id {
            request = request.header(SESSION_ID_HEADER, id);
        }
        if let Some(version) = &session.protocol_version {
            request = request.header(PROTOCOL_VERSION_HEADER, version);
        }
        let mut response = request.send().await.map_err(|error| {
            format!("Archestra's MCP gateway did not answer: {}", plain(&error))
        })?;
        let status = response.status();
        if let Some(id) = header(&response, SESSION_ID_HEADER) {
            self.session().id = Some(id);
        }
        let first = starts_session(message);
        let is_stream = header(&response, reqwest::header::CONTENT_TYPE.as_str())
            .is_some_and(|kind| kind.starts_with(EVENT_STREAM));
        if is_stream && status.is_success() {
            let mut events = SseParser::default();
            loop {
                match response.chunk().await {
                    Ok(Some(chunk)) => {
                        for data in events.push(&chunk) {
                            self.pass(data.as_bytes(), asked, first, answered);
                        }
                    }
                    Ok(None) => return Ok(()),
                    Err(error) => {
                        return Err(format!(
                            "the answer of Archestra's MCP gateway broke off: {}",
                            plain(&error)
                        ));
                    }
                }
            }
        }
        let body = response.bytes().await.map_err(|error| {
            format!(
                "the answer of Archestra's MCP gateway broke off: {}",
                plain(&error)
            )
        })?;
        if status.is_success() {
            // A notification and an answer of the app get an empty one.
            if !body.iter().all(u8::is_ascii_whitespace) {
                self.pass(&body, asked, first, answered);
            }
            return Ok(());
        }
        let said = serde_json::from_slice::<Value>(&body).ok();
        // The gateway's own answer to this request says more than a status.
        if let (Some(answer), Some(id)) = (&said, asked)
            && answers(answer, id)
        {
            self.write(answer);
            *answered = true;
            return Ok(());
        }
        Err(refusal(status.as_u16(), said.as_ref()))
    }

    /// The token of the sign-in for the gateway, asked for by one message
    /// at a time.
    async fn token(&self) -> Result<String, String> {
        let _turn = self.token_turn.lock().await;
        (self.tokens)().await
    }

    /// Writes one message of the gateway to the app. `first`: it may be the
    /// answer to `initialize`, which names the protocol version that every
    /// later message repeats.
    fn pass(&self, data: &[u8], asked: Option<&Value>, first: bool, answered: &mut bool) {
        let Ok(message) = serde_json::from_slice::<Value>(data) else {
            eprintln!("archestra mcp-gateway: left out a message of the gateway that is not JSON");
            return;
        };
        if asked.is_some_and(|id| answers(&message, id)) {
            *answered = true;
            if first
                && let Some(version) = message
                    .pointer("/result/protocolVersion")
                    .and_then(Value::as_str)
            {
                self.session().protocol_version = Some(version.to_owned());
            }
        }
        self.write(&message);
    }

    /// One message, on one line. A write that fails changes nothing: the
    /// app closed its end, and the end of its lines stops the server.
    fn write(&self, message: &Value) {
        let mut out = self.out.borrow_mut();
        let _ = writeln!(out, "{message}");
        let _ = out.flush();
    }

    fn session(&self) -> RefMut<'_, Session> {
        self.session.borrow_mut()
    }

    /// Tells the gateway that the session is over. Best effort: the gateway
    /// ends a session that nothing uses by itself.
    async fn end_session(&self) {
        let Some(id) = self.session().id.clone() else {
            return;
        };
        let Ok(token) = self.token().await else {
            return;
        };
        let _ = self
            .http
            .delete(&self.url)
            .header(SESSION_ID_HEADER, id)
            .bearer_auth(token)
            .timeout(END_WAIT)
            .send()
            .await;
    }
}

/// The request that starts a session.
fn starts_session(message: &Value) -> bool {
    matches!(
        jsonrpc::classify(message),
        MessageKind::Request { method, .. } if method == jsonrpc::INITIALIZE
    )
}

/// `message` is the answer to the request `id`.
fn answers(message: &Value, id: &Value) -> bool {
    matches!(jsonrpc::classify(message), MessageKind::Response { id: answered } if answered == *id)
}

fn error_answer(id: &Value, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

fn header(response: &reqwest::Response, name: &str) -> Option<String> {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

/// Why the gateway did not take a message, for the person: what to do
/// where the sign-in is the reason, else the gateway's own words.
fn refusal(status: u16, said: Option<&Value>) -> String {
    let reason = said
        .and_then(|said| {
            said.pointer("/error/message")
                .or_else(|| said.get("message"))
                .and_then(Value::as_str)
        })
        .map(|reason| reason.chars().take(MOST_OF_A_REASON).collect::<String>())
        .filter(|reason| !reason.trim().is_empty());
    let what = match status {
        401 => "Archestra did not take this computer's sign-in for its MCP gateway. Run `archestra login`, then start a new chat".to_owned(),
        403 => "Archestra does not let this account use the MCP gateway".to_owned(),
        _ => format!("Archestra's MCP gateway answered {status}"),
    };
    match reason {
        Some(reason) => format!("{what} ({reason})"),
        None => what,
    }
}

/// An error of the request with its causes, and with no address: an
/// address can carry what the log should not keep.
fn plain(error: &reqwest::Error) -> String {
    let mut text = if error.is_connect() {
        "no connection".to_owned()
    } else if error.is_timeout() {
        "it took too long".to_owned()
    } else {
        "the request failed".to_owned()
    };
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        text = format!("{text}: {cause}");
        source = cause.source();
    }
    text
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use axum::Router;
    use axum::body::Body;
    use axum::http::{HeaderMap, StatusCode, header};
    use axum::response::Response;
    use axum::routing::post;

    use super::*;

    /// What the app would read: the lines the server wrote.
    #[derive(Clone, Default)]
    struct Written(Arc<Mutex<Vec<u8>>>);

    impl Write for Written {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("lock").extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    impl Written {
        fn messages(&self) -> Vec<Value> {
            String::from_utf8(self.0.lock().expect("lock").clone())
                .expect("text")
                .lines()
                .map(|line| serde_json::from_str(line).expect("one JSON message a line"))
                .collect()
        }
    }

    /// One message the stand-in gateway got: the message, and what came
    /// with it (the sign-in, the session, the protocol version).
    type Got = (Value, Option<String>, Option<String>, Option<String>);

    /// What the stand-in gateway got with each message.
    #[derive(Clone, Default)]
    struct Seen(Arc<Mutex<Vec<Got>>>);

    fn text(headers: &HeaderMap, name: &str) -> Option<String> {
        headers
            .get(name)
            .and_then(|value| value.to_str().ok())
            .map(str::to_owned)
    }

    /// A stand-in gateway: it answers `initialize` with a JSON body and a
    /// session, a tool's call with a stream that first asks the app
    /// something, `fail` with a status, and takes anything else in.
    async fn gateway(seen: Seen) -> String {
        let app = Router::new().route(
            "/v1/mcp/g",
            post(move |headers: HeaderMap, body: String| {
                let seen = seen.clone();
                async move {
                    let message: Value = serde_json::from_str(&body).expect("JSON");
                    seen.0.lock().expect("lock").push((
                        message.clone(),
                        text(&headers, "authorization"),
                        text(&headers, SESSION_ID_HEADER),
                        text(&headers, PROTOCOL_VERSION_HEADER),
                    ));
                    let id = message.get("id").cloned().unwrap_or(Value::Null);
                    let json = |status: StatusCode, value: Value| {
                        Response::builder()
                            .status(status)
                            .header(header::CONTENT_TYPE, "application/json")
                            .header(SESSION_ID_HEADER, "s-1")
                            .body(Body::from(value.to_string()))
                            .expect("response")
                    };
                    match message.get("method").and_then(Value::as_str) {
                        Some("initialize") => json(
                            StatusCode::OK,
                            json!({"jsonrpc": "2.0", "id": id, "result": {"protocolVersion": "2025-06-18", "capabilities": {}}}),
                        ),
                        Some("tools/call") => Response::builder()
                            .header(header::CONTENT_TYPE, "text/event-stream")
                            .body(Body::from(format!(
                                "event: message\ndata: {}\n\ndata: {}\n\n",
                                json!({"jsonrpc": "2.0", "id": "ask-1", "method": "elicitation/create", "params": {}}),
                                json!({"jsonrpc": "2.0", "id": id, "result": {"content": []}}),
                            )))
                            .expect("response"),
                        Some("fail") => json(
                            StatusCode::UNAUTHORIZED,
                            json!({"error": "Unauthorized", "message": "the token ended"}),
                        ),
                        Some("silent") => Response::builder()
                            .header(header::CONTENT_TYPE, "text/event-stream")
                            .body(Body::from(": nothing\n\n"))
                            .expect("response"),
                        _ => Response::builder()
                            .status(StatusCode::ACCEPTED)
                            .body(Body::empty())
                            .expect("response"),
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("a port");
        let address = listener.local_addr().expect("address");
        tokio::spawn(async move {
            axum::serve(listener, app).await.expect("serve");
        });
        format!("http://{address}/v1/mcp/g")
    }

    /// Runs the server over `lines`, as the app would write them, until
    /// the app closes its end.
    async fn relayed(url: String, tokens: Tokens, lines: &[Value]) -> Vec<Value> {
        let written = Written::default();
        let relay = Rc::new(Relay::new(
            reqwest::Client::new(),
            url,
            tokens,
            Box::new(written.clone()),
        ));
        let (sender, receiver) = mpsc::unbounded_channel();
        for line in lines {
            sender.send(line.to_string()).expect("send");
        }
        drop(sender);
        tokio::task::LocalSet::new()
            .run_until(relay.serve(receiver))
            .await;
        written.messages()
    }

    /// As [`relayed`], with an app that closes its end only once `id` has its
    /// answer: Windows takes about two seconds to refuse a connection, as
    /// long as the server waits for an answer after the app closed.
    async fn relayed_until_answered(
        url: String,
        tokens: Tokens,
        lines: &[Value],
        id: &Value,
    ) -> Vec<Value> {
        let written = Written::default();
        let relay = Rc::new(Relay::new(
            reqwest::Client::new(),
            url,
            tokens,
            Box::new(written.clone()),
        ));
        let (sender, receiver) = mpsc::unbounded_channel();
        for line in lines {
            sender.send(line.to_string()).expect("send");
        }
        let app = async {
            // With no answer the test fails on what was written.
            let _ = tokio::time::timeout(Duration::from_secs(30), async {
                while !written.messages().iter().any(|said| answers(said, id)) {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await;
            drop(sender);
        };
        tokio::task::LocalSet::new()
            .run_until(async { tokio::join!(relay.serve(receiver), app) })
            .await;
        written.messages()
    }

    fn signed_in() -> Tokens {
        Box::new(|| Box::pin(async { Ok("cli_at_token".to_owned()) }))
    }

    /// The answers by the id they answer, whatever order they came in.
    fn by_id(messages: &[Value], id: &Value) -> Value {
        messages
            .iter()
            .find(|message| message.get("id") == Some(id) && message.get("method").is_none())
            .cloned()
            .unwrap_or_else(|| panic!("no answer to {id} in {messages:?}"))
    }

    #[tokio::test]
    async fn every_message_goes_to_the_gateway_with_the_sign_in_and_the_session() {
        let seen = Seen::default();
        let url = gateway(seen.clone()).await;
        let written = relayed(
            url,
            signed_in(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}),
                json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            ],
        )
        .await;
        assert_eq!(
            written,
            [
                json!({"jsonrpc": "2.0", "id": 1, "result": {"protocolVersion": "2025-06-18", "capabilities": {}}})
            ]
        );
        let seen = seen.0.lock().expect("lock").clone();
        assert_eq!(seen.len(), 2);
        // The first message starts the session: it names none yet.
        assert_eq!(seen[0].1.as_deref(), Some("Bearer cli_at_token"));
        assert_eq!((seen[0].2.clone(), seen[0].3.clone()), (None, None));
        // What the gateway said then goes with every later message.
        assert_eq!(seen[1].0["method"], "notifications/initialized");
        assert_eq!(seen[1].1.as_deref(), Some("Bearer cli_at_token"));
        assert_eq!(seen[1].2.as_deref(), Some("s-1"));
        assert_eq!(seen[1].3.as_deref(), Some("2025-06-18"));
    }

    #[tokio::test]
    async fn a_stream_gives_the_gateways_question_and_then_the_answer() {
        let seen = Seen::default();
        let url = gateway(seen.clone()).await;
        let written = relayed(
            url,
            signed_in(),
            &[
                json!({"jsonrpc": "2.0", "id": 7, "method": "tools/call", "params": {"name": "t"}}),
                // The app's answer to the gateway's question.
                json!({"jsonrpc": "2.0", "id": "ask-1", "result": {"action": "accept"}}),
            ],
        )
        .await;
        assert_eq!(
            written,
            [
                json!({"jsonrpc": "2.0", "id": "ask-1", "method": "elicitation/create", "params": {}}),
                json!({"jsonrpc": "2.0", "id": 7, "result": {"content": []}}),
            ]
        );
        let sent: Vec<Value> = seen
            .0
            .lock()
            .expect("lock")
            .iter()
            .map(|seen| seen.0.clone())
            .collect();
        assert!(
            sent.contains(
                &json!({"jsonrpc": "2.0", "id": "ask-1", "result": {"action": "accept"}})
            )
        );
    }

    #[tokio::test]
    async fn a_request_that_gets_no_answer_gets_an_error_and_a_notification_gets_nothing() {
        let url = gateway(Seen::default()).await;
        let written = relayed(
            url,
            signed_in(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "fail"}),
                json!({"jsonrpc": "2.0", "id": 2, "method": "silent"}),
                json!({"jsonrpc": "2.0", "method": "fail"}),
            ],
        )
        .await;
        assert_eq!(written.len(), 2, "{written:?}");
        let refused = by_id(&written, &json!(1));
        assert_eq!(refused["error"]["code"], SERVER_ERROR);
        let text = refused["error"]["message"].as_str().expect("text");
        assert!(text.contains("archestra login"), "{text}");
        assert!(text.contains("the token ended"), "{text}");
        assert_eq!(
            by_id(&written, &json!(2))["error"]["message"],
            "Archestra's MCP gateway gave no answer"
        );
    }

    #[tokio::test]
    async fn signed_out_or_unreachable_a_request_gets_an_error_and_no_token_is_written() {
        let asked = Arc::new(AtomicUsize::new(0));
        let counted = Arc::clone(&asked);
        let signed_out: Tokens = Box::new(move || {
            counted.fetch_add(1, Ordering::SeqCst);
            Box::pin(async { Err("This computer is signed out of a.example.com".to_owned()) })
        });
        // Nothing listens there: the gateway is never asked without a token.
        let written = relayed(
            "http://127.0.0.1:9/v1/mcp/g".to_owned(),
            signed_out,
            &[json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})],
        )
        .await;
        assert_eq!(asked.load(Ordering::SeqCst), 1);
        assert_eq!(
            written,
            [
                json!({"jsonrpc": "2.0", "id": 1, "error": {"code": SERVER_ERROR, "message": "This computer is signed out of a.example.com"}})
            ]
        );

        let written = relayed_until_answered(
            "http://127.0.0.1:9/v1/mcp/g".to_owned(),
            signed_in(),
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
                json!("not a message"),
            ],
            &json!(1),
        )
        .await;
        let text = written.iter().map(Value::to_string).collect::<String>();
        assert!(!text.contains("cli_at_token"), "{text}");
        assert!(
            by_id(&written, &json!(1))["error"]["message"]
                .as_str()
                .expect("text")
                .starts_with("Archestra's MCP gateway did not answer"),
            "{written:?}"
        );
    }

    /// Two messages that come together ask for the token one after the
    /// other: the second never waits inside the first one's lock.
    #[tokio::test]
    async fn messages_that_come_together_ask_for_the_token_in_turn() {
        let seen = Seen::default();
        let url = gateway(seen.clone()).await;
        let asking = Arc::new(AtomicUsize::new(0));
        let most = Arc::new(AtomicUsize::new(0));
        let (now, top) = (Arc::clone(&asking), Arc::clone(&most));
        let slow: Tokens = Box::new(move || {
            let (now, top) = (Arc::clone(&now), Arc::clone(&top));
            Box::pin(async move {
                top.fetch_max(now.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                // A token that takes a while, as one that is fetched does.
                tokio::time::sleep(Duration::from_millis(30)).await;
                now.fetch_sub(1, Ordering::SeqCst);
                Ok("cli_at_token".to_owned())
            })
        });
        let written = relayed(
            url,
            slow,
            &[
                json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "a"}}),
                json!({"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": "b"}}),
                json!({"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": "c"}}),
            ],
        )
        .await;
        assert_eq!(most.load(Ordering::SeqCst), 1, "one at a time");
        for id in [1, 2, 3] {
            assert_eq!(
                by_id(&written, &json!(id))["result"],
                json!({"content": []})
            );
        }
    }

    #[tokio::test]
    async fn a_line_that_is_not_json_is_answered_as_such() {
        let written = Written::default();
        let relay = Rc::new(Relay::new(
            reqwest::Client::new(),
            "http://127.0.0.1:9/v1/mcp/g".to_owned(),
            signed_in(),
            Box::new(written.clone()),
        ));
        let (sender, receiver) = mpsc::unbounded_channel();
        sender.send("{not json".to_owned()).expect("send");
        sender.send("   ".to_owned()).expect("send");
        drop(sender);
        tokio::task::LocalSet::new()
            .run_until(relay.serve(receiver))
            .await;
        assert_eq!(
            written.messages(),
            [
                json!({"jsonrpc": "2.0", "id": null, "error": {"code": PARSE_ERROR, "message": "the message is not JSON"}})
            ]
        );
    }
}
