//! The agent's tools over MCP, for an agent program that runs the turns itself (Claude Code on
//! the person's subscription): streamable HTTP on loopback, each JSON-RPC request answered with
//! one JSON body, no event stream. Every request needs the run's bearer token.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use serde_json::{Value, json};
use tokio::sync::{Mutex, Notify};

use crate::claude::CallObserver;
use crate::ipc::JsonObject;
use crate::relay::HostLink;
use crate::tools::{FINISH_TOOL, HOST_TOOLS, ToolMap};

/// The path the server answers on.
pub(crate) const MCP_PATH: &str = "/mcp";
/// The protocol version answered when the client names none.
const PROTOCOL_VERSION: &str = "2025-06-18";
/// nitpicker's cap on a tool's result, kept so the model reads the same cut either way.
const MAX_RESULT_BYTES: usize = 50_000;

/// What the server holds: the tools and what a call of them updates.
pub(crate) struct McpTools {
    pub tools: ToolMap,
    pub work_dir: PathBuf,
    pub link: Arc<HostLink>,
    /// `Bearer <token>`, as the Authorization header must carry it.
    pub authorization: String,
    pub observer: Option<Arc<dyn CallObserver>>,
    /// Told once a `finish_curation` call is accepted.
    pub finished: Arc<Notify>,
    /// Calls of an exclusive tool (submit_proposal) one at a time, as nitpicker runs them.
    exclusive: Mutex<()>,
    calls: AtomicU64,
}

impl McpTools {
    pub(crate) fn new(
        tools: ToolMap,
        work_dir: PathBuf,
        link: Arc<HostLink>,
        token: &str,
        observer: Option<Arc<dyn CallObserver>>,
    ) -> Self {
        Self {
            tools,
            work_dir,
            link,
            authorization: format!("Bearer {token}"),
            observer,
            finished: Arc::new(Notify::new()),
            exclusive: Mutex::new(()),
            calls: AtomicU64::new(0),
        }
    }

    /// The JSON-RPC answer to one request; `None` for a notification, which has none.
    pub(crate) async fn answer(&self, request: &Value) -> Option<Value> {
        let id = request.get("id").cloned().filter(|id| !id.is_null())?;
        let params = request.get("params").cloned().unwrap_or(Value::Null);
        let result = match request.get("method").and_then(Value::as_str) {
            Some("initialize") => Ok(json!({
                "protocolVersion": params
                    .get("protocolVersion")
                    .and_then(Value::as_str)
                    .unwrap_or(PROTOCOL_VERSION),
                "capabilities": {"tools": {"listChanged": false}},
                "serverInfo": {"name": "curator", "version": env!("CARGO_PKG_VERSION")},
            })),
            Some("ping") => Ok(json!({})),
            Some("tools/list") => Ok(json!({ "tools": self.list() })),
            Some("tools/call") => self.call(&params).await,
            _ => Err((-32601, "method not found".to_owned())),
        };
        Some(match result {
            Ok(result) => json!({"jsonrpc": "2.0", "id": id, "result": result}),
            Err((code, message)) => json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {"code": code, "message": message},
            }),
        })
    }

    fn list(&self) -> Vec<Value> {
        let mut tools: Vec<Value> = self
            .tools
            .values()
            .map(|tool| {
                let definition = tool.definition();
                json!({
                    "name": definition.name.as_str(),
                    "description": definition.description,
                    "inputSchema": definition.parameters,
                })
            })
            .collect();
        tools.sort_by(|a, b| a["name"].as_str().cmp(&b["name"].as_str()));
        tools
    }

    /// Runs one call. A tool's own failure goes back to the model as an error result, as
    /// nitpicker hands it; only a malformed request is a JSON-RPC error.
    async fn call(&self, params: &Value) -> Result<Value, (i64, String)> {
        let name = params
            .get("name")
            .and_then(Value::as_str)
            .ok_or((-32602, "a tool call needs a name".to_owned()))?;
        let arguments: JsonObject = match params.get("arguments") {
            None | Some(Value::Null) => JsonObject::new(),
            Some(Value::Object(arguments)) => arguments.clone(),
            Some(_) => return Err((-32602, "arguments must be an object".to_owned())),
        };
        let Some(tool) = self.tools.get(name) else {
            return Ok(tool_result(format!("unknown tool {name:?}"), true));
        };
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        let id = format!("mcp_{n}");
        self.link.count_turn();
        if HOST_TOOLS.contains(&name) {
            self.link.expect_call(name, &arguments, id.clone());
        }
        let shown = Value::Object(arguments.clone());
        if let Some(observer) = &self.observer {
            observer.call(&id, name, &shown);
        }
        let run = tool.call(shown, self.work_dir.clone());
        let outcome = match tool.exclusive() {
            true => {
                let _one = self.exclusive.lock().await;
                run.await
            }
            false => run.await,
        };
        self.link.forget_call(name, &arguments, &id);
        let (text, is_error) = match outcome {
            Ok(text) => (cut(text), false),
            Err(error) => (format!("{error:#}"), true),
        };
        if let Some(observer) = &self.observer {
            observer.result(&id, name, &text, is_error);
        }
        // The turns are not seen here, so each call is judged as one: an accepted finish ends the run, and so does the refused one
        // that makes a finish loop.
        let refused = name == FINISH_TOOL && is_error;
        let looping = self.link.observe_finish_turn(refused).is_some();
        if looping || (name == FINISH_TOOL && !is_error) {
            self.finished.notify_one();
        }
        Ok(tool_result(text, is_error))
    }
}

fn tool_result(text: String, is_error: bool) -> Value {
    json!({"content": [{"type": "text", "text": text}], "isError": is_error})
}

fn cut(mut text: String) -> String {
    if text.len() <= MAX_RESULT_BYTES {
        return text;
    }
    let mut end = MAX_RESULT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    let omitted = text.len() - end;
    text.truncate(end);
    text.push_str(&format!("\n... truncated; {omitted} bytes omitted"));
    text
}

pub(crate) fn router(tools: Arc<McpTools>) -> Router {
    Router::new()
        .route(MCP_PATH, post(handle).get(no_stream).delete(no_stream))
        .with_state(tools)
}

/// No event stream and no session to end: every answer comes with its request.
async fn no_stream() -> StatusCode {
    StatusCode::METHOD_NOT_ALLOWED
}

async fn handle(
    State(tools): State<Arc<McpTools>>,
    headers: HeaderMap,
    body: Result<Json<Value>, JsonRejection>,
) -> Response {
    let authorized = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v == tools.authorization);
    if !authorized {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Ok(Json(request)) = body else {
        let error = json!({
            "jsonrpc": "2.0",
            "id": null,
            "error": {"code": -32700, "message": "parse error"},
        });
        return (StatusCode::BAD_REQUEST, axum::Json(error)).into_response();
    };
    let answer = match &request {
        Value::Array(batch) => {
            let mut answers = Vec::with_capacity(batch.len());
            for one in batch {
                answers.extend(tools.answer(one).await);
            }
            (!answers.is_empty()).then_some(Value::Array(answers))
        }
        one => tools.answer(one).await,
    };
    match answer {
        Some(answer) => axum::Json(answer).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

#[cfg(test)]
mod tests {
    use nitpicker_agent::tools::Tool;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::*;
    use crate::ipc::BearerToken;

    /// Answers its arguments back, or fails when asked to.
    struct Echo(&'static str);

    impl Tool for Echo {
        fn name(&self) -> String {
            self.0.into()
        }

        fn definition(&self) -> rig_core::completion::ToolDefinition {
            crate::tools::definition(self.0, "echoes", json!({"type": "object"}))
        }

        fn call(
            &self,
            args: Value,
            _work_dir: PathBuf,
        ) -> std::pin::Pin<Box<dyn std::future::Future<Output = eyre::Result<String>> + Send>>
        {
            Box::pin(async move {
                match args.get("fail") {
                    Some(_) => Err(eyre::eyre!("asked to fail")),
                    None => Ok(args.to_string()),
                }
            })
        }
    }

    fn server() -> McpTools {
        let tools: ToolMap = ["echo", FINISH_TOOL]
            .map(|name| (name.to_owned(), Arc::new(Echo(name)) as Arc<dyn Tool>))
            .into();
        let link = Arc::new(HostLink::new(
            PathBuf::from("/nowhere"),
            BearerToken::new("t".into()),
        ));
        McpTools::new(tools, PathBuf::from("/"), link, "secret", None)
    }

    fn rpc(method: &str, params: Value) -> Value {
        json!({"jsonrpc": "2.0", "id": 7, "method": method, "params": params})
    }

    #[tokio::test]
    async fn initialize_answers_the_clients_protocol_version_with_tools() {
        let answer = server()
            .answer(&rpc("initialize", json!({"protocolVersion": "2025-03-26"})))
            .await
            .unwrap();
        assert_eq!(answer["id"], 7);
        assert_eq!(answer["result"]["protocolVersion"], "2025-03-26");
        assert!(answer["result"]["capabilities"]["tools"].is_object());
    }

    #[tokio::test]
    async fn a_notification_gets_no_answer() {
        let note = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
        assert_eq!(server().answer(&note).await, None);
    }

    #[tokio::test]
    async fn tools_are_listed_with_their_input_schema() {
        let answer = server()
            .answer(&rpc("tools/list", json!({})))
            .await
            .unwrap();
        let tools = answer["result"]["tools"].as_array().unwrap();
        let echo = tools.iter().find(|t| t["name"] == "echo").unwrap();
        assert_eq!(echo["inputSchema"], json!({"type": "object"}));
    }

    #[tokio::test]
    async fn a_call_counts_as_a_turn_and_a_failure_is_a_result_the_model_reads() {
        let server = server();
        let ok = server
            .answer(&rpc(
                "tools/call",
                json!({"name": "echo", "arguments": {"a": 1}}),
            ))
            .await
            .unwrap();
        assert_eq!(ok["result"]["isError"], false);
        assert_eq!(ok["result"]["content"][0]["text"], r#"{"a":1}"#);
        let failed = server
            .answer(&rpc(
                "tools/call",
                json!({"name": "echo", "arguments": {"fail": true}}),
            ))
            .await
            .unwrap();
        assert_eq!(failed["result"]["isError"], true);
        assert_eq!(failed["result"]["content"][0]["text"], "asked to fail");
        let unknown = server
            .answer(&rpc("tools/call", json!({"name": "bash", "arguments": {}})))
            .await
            .unwrap();
        assert_eq!(unknown["result"]["isError"], true);
        assert_eq!(server.link.agent_turns(), 2);
    }

    #[tokio::test]
    async fn the_third_refused_finish_in_a_row_without_progress_stops_the_run() {
        let server = server();
        let call = |name: &'static str| {
            let server = &server;
            async move {
                let params = json!({"name": name, "arguments": {"fail": true}});
                server.answer(&rpc("tools/call", params)).await.unwrap()
            }
        };
        for _ in 0..2 {
            call(FINISH_TOOL).await;
        }
        // An insight accounted for in between starts the count again.
        server.link.record_progress();
        call("echo").await;
        for _ in 0..2 {
            call(FINISH_TOOL).await;
        }
        assert_eq!(server.link.stop_reason(), None);
        call(FINISH_TOOL).await;
        assert!(matches!(
            server.link.stop_reason(),
            Some(crate::relay::StopReason::FinishLoop(_))
        ));
        // The run is told to end.
        server.finished.notified().await;
    }

    #[tokio::test]
    async fn an_unknown_method_is_a_json_rpc_error() {
        let answer = server()
            .answer(&rpc("resources/list", json!({})))
            .await
            .unwrap();
        assert_eq!(answer["error"]["code"], -32601);
    }

    /// The status line of a raw HTTP POST to the server.
    async fn post(address: std::net::SocketAddr, authorization: &str, body: &str) -> String {
        let mut stream = tokio::net::TcpStream::connect(address).await.unwrap();
        let request = format!(
            "POST {MCP_PATH} HTTP/1.1\r\nhost: x\r\nauthorization: {authorization}\r\n\
             content-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut reply = String::new();
        stream.read_to_string(&mut reply).await.unwrap();
        reply
    }

    #[tokio::test]
    async fn a_request_without_the_token_is_refused() {
        let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
            .await
            .unwrap();
        let address = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, router(Arc::new(server()))).await });
        let body = rpc("tools/list", json!({})).to_string();
        let refused = post(address, "Bearer wrong", &body).await;
        assert!(refused.starts_with("HTTP/1.1 401"), "{refused}");
        let answered = post(address, "Bearer secret", &body).await;
        assert!(answered.starts_with("HTTP/1.1 200"), "{answered}");
        assert!(answered.contains(r#""name":"echo""#), "{answered}");
    }
}
