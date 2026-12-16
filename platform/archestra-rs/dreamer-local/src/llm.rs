//! Model calls: one chat-completions turn, the OpenRouter client, and the per-stage meter every
//! call goes through.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::io::{IsTerminal, Write};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use dreamer_curator_agent::ipc::{JsonObject, WireMessage, WireTool, WireToolCall, WireToolChoice};
use serde::Serialize;
use serde_json::{Value, json};

const OPENROUTER_URL: &str = "https://openrouter.ai/api/v1/chat/completions";
/// Attempts per call for transport failures, 429 and 5xx; other statuses fail at once.
const ATTEMPTS: u32 = 4;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Stage {
    Miner,
    Grouper,
    Curator,
}

impl fmt::Display for Stage {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Miner => "miner",
            Self::Grouper => "grouper",
            Self::Curator => "curator",
        })
    }
}

#[derive(Clone, Debug)]
pub struct ChatRequest {
    pub model: String,
    pub messages: Vec<WireMessage>,
    pub tools: Vec<WireTool>,
    pub tool_choice: Option<WireToolChoice>,
}

impl ChatRequest {
    /// A single-shot prompt: the pipeline's system prompt and one user message.
    pub fn prompt(model: &str, system: &str, user: String) -> Self {
        Self {
            model: model.to_owned(),
            messages: vec![
                WireMessage::System {
                    content: system.to_owned(),
                },
                WireMessage::User { content: user },
            ],
            tools: Vec::new(),
            tool_choice: None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct Usage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    /// What the call cost, when the provider says.
    pub cost_usd: Option<f64>,
    /// Billed to the person's own provider key (OpenRouter BYOK), not to the OpenRouter balance.
    pub byok: bool,
}

#[derive(Clone, Debug)]
pub struct ChatReply {
    pub content: String,
    pub tool_calls: Vec<WireToolCall>,
    pub usage: Usage,
}

#[derive(Debug, thiserror::Error)]
pub enum LlmError {
    #[error("the request failed: {0}")]
    Transport(String),
    #[error("the provider answered {status}: {body}")]
    Status { status: u16, body: String },
    #[error("malformed provider reply: {0}")]
    Malformed(String),
}

/// One model turn. The OpenRouter client in production; a scripted model in tests.
pub trait Llm: Send + Sync + 'static {
    fn chat(
        &self,
        stage: Stage,
        request: ChatRequest,
    ) -> impl Future<Output = Result<ChatReply, LlmError>> + Send;
}

/// The OpenRouter key. Debug never prints it.
#[derive(Clone)]
pub struct ApiKey(String);

impl ApiKey {
    pub fn parse(raw: &str) -> Option<Self> {
        let key = raw.trim();
        (!key.is_empty() && !key.contains(char::is_whitespace)).then(|| Self(key.to_owned()))
    }
}

impl fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ApiKey(..)")
    }
}

pub struct OpenRouter {
    client: reqwest::Client,
    key: ApiKey,
}

impl OpenRouter {
    pub fn new(key: ApiKey) -> Result<Self, LlmError> {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            .map_err(|e| LlmError::Transport(e.to_string()))?;
        Ok(Self { client, key })
    }

    async fn attempt(&self, body: &Value) -> Result<Value, (LlmError, bool)> {
        let response = self
            .client
            .post(OPENROUTER_URL)
            .bearer_auth(&self.key.0)
            .json(body)
            .send()
            .await
            .map_err(|e| (LlmError::Transport(e.without_url().to_string()), true))?;
        let status = response.status();
        let text = response
            .text()
            .await
            .map_err(|e| (LlmError::Transport(e.without_url().to_string()), true))?;
        if !status.is_success() {
            let retry = status.as_u16() == 429 || status.is_server_error();
            let body = text.chars().take(300).collect();
            return Err((
                LlmError::Status {
                    status: status.as_u16(),
                    body,
                },
                retry,
            ));
        }
        let value: Value = serde_json::from_str(&text)
            .map_err(|e| (LlmError::Malformed(format!("not JSON: {e}")), false))?;
        // OpenRouter reports upstream failures inside a 200 as `{"error": ...}`.
        match value.get("error") {
            Some(error) => Err((
                LlmError::Status {
                    status: error.get("code").and_then(Value::as_u64).unwrap_or(0) as u16,
                    body: error.to_string().chars().take(300).collect(),
                },
                true,
            )),
            None => Ok(value),
        }
    }
}

impl Llm for OpenRouter {
    async fn chat(&self, _stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let body = openai_body(&request);
        let mut attempt = 0;
        loop {
            attempt += 1;
            match self.attempt(&body).await {
                Ok(value) => return parse_reply(&value),
                Err((error, true)) if attempt < ATTEMPTS => {
                    eprintln!("\nretrying a model call after: {error}");
                    tokio::time::sleep(Duration::from_secs(2u64.pow(attempt))).await;
                }
                Err((error, _)) => return Err(error),
            }
        }
    }
}

fn openai_body(request: &ChatRequest) -> Value {
    let messages: Vec<Value> = request.messages.iter().map(openai_message).collect();
    let mut body = json!({
        "model": request.model,
        "messages": messages,
        "usage": {"include": true},
    });
    if !request.tools.is_empty() {
        body["tools"] = request
            .tools
            .iter()
            .map(|t| {
                json!({"type": "function", "function": {
                    "name": t.name, "description": t.description, "parameters": t.parameters,
                }})
            })
            .collect();
    }
    if let Some(choice) = &request.tool_choice {
        body["tool_choice"] = match choice {
            WireToolChoice::Auto => json!("auto"),
            WireToolChoice::None => json!("none"),
            WireToolChoice::Required => json!("required"),
            WireToolChoice::Tools { names } => match names.as_slice() {
                [one] => json!({"type": "function", "function": {"name": one}}),
                _ => json!("required"),
            },
        };
    }
    body
}

fn openai_message(message: &WireMessage) -> Value {
    match message {
        WireMessage::System { content } => json!({"role": "system", "content": content}),
        WireMessage::User { content } => json!({"role": "user", "content": content}),
        WireMessage::Assistant {
            content,
            tool_calls,
        } => {
            let mut m = json!({"role": "assistant", "content": content});
            if !tool_calls.is_empty() {
                m["tool_calls"] = tool_calls
                    .iter()
                    .map(|c| {
                        json!({"id": c.id, "type": "function", "function": {
                            "name": c.name,
                            "arguments": Value::Object(c.arguments.clone()).to_string(),
                        }})
                    })
                    .collect();
            }
            m
        }
        WireMessage::Tool {
            tool_call_id,
            content,
            ..
        } => json!({"role": "tool", "tool_call_id": tool_call_id, "content": content}),
    }
}

fn parse_reply(value: &Value) -> Result<ChatReply, LlmError> {
    let malformed = |what: &str| LlmError::Malformed(what.to_owned());
    let message = value
        .pointer("/choices/0/message")
        .ok_or_else(|| malformed("no choices[0].message"))?;
    let content = message
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_owned();
    let mut tool_calls = Vec::new();
    for call in message
        .get("tool_calls")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let id = call.get("id").and_then(Value::as_str);
        let name = call.pointer("/function/name").and_then(Value::as_str);
        let (Some(id), Some(name)) = (id, name) else {
            return Err(malformed("a tool call without an id or a name"));
        };
        // The arguments are a JSON string on this wire; some providers send "" for none.
        let raw = call
            .pointer("/function/arguments")
            .and_then(Value::as_str)
            .unwrap_or("{}");
        let arguments: JsonObject = match raw.trim() {
            "" => JsonObject::new(),
            raw => serde_json::from_str(raw).map_err(|_| {
                malformed(&format!(
                    "tool call {name}: arguments are not a JSON object"
                ))
            })?,
        };
        tool_calls.push(WireToolCall {
            id: id.to_owned(),
            name: name.to_owned(),
            arguments,
        });
    }
    let usage = value.get("usage");
    let count = |pointer: &str| {
        usage
            .and_then(|u| u.pointer(pointer))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    let byok = usage
        .and_then(|u| u.get("is_byok"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    // A BYOK call reports `cost` 0: what it cost is the upstream's charge.
    let cost_pointer = match byok {
        true => "/cost_details/upstream_inference_cost",
        false => "/cost",
    };
    let cost_usd = usage
        .and_then(|u| u.pointer(cost_pointer))
        .and_then(Value::as_f64);
    Ok(ChatReply {
        content,
        tool_calls,
        usage: Usage {
            input_tokens: count("/prompt_tokens"),
            output_tokens: count("/completion_tokens"),
            cached_input_tokens: count("/prompt_tokens_details/cached_tokens"),
            cost_usd,
            byok,
        },
    })
}

// ---------------------------------------------------------------------------------------------
// The meter

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct StageStats {
    pub calls: u64,
    pub failed_calls: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    /// The sum of the costs the provider reported, BYOK calls included.
    pub cost_usd: f64,
    /// The part of `cost_usd` billed to the person's own provider key, not to OpenRouter.
    pub byok_cost_usd: f64,
    /// Calls whose reply carried no cost: `cost_usd` undercounts by these.
    pub calls_without_cost: u64,
    /// Summed over calls, so parallel calls add up to more than the wall time.
    pub latency_ms: u64,
}

/// Every model call of the run goes through here, so the report and the progress line see it.
pub struct Metered<L> {
    llm: L,
    stages: Mutex<BTreeMap<Stage, StageStats>>,
    progress: bool,
}

impl<L: Llm> Metered<L> {
    pub fn new(llm: L) -> Self {
        Self {
            llm,
            stages: Mutex::new(BTreeMap::new()),
            progress: std::io::stderr().is_terminal(),
        }
    }

    pub async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let started = Instant::now();
        let result = self.llm.chat(stage, request).await;
        let latency = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let line = {
            let mut stages = self.stages.lock().unwrap_or_else(|p| p.into_inner());
            let s = stages.entry(stage).or_default();
            s.calls += 1;
            s.latency_ms += latency;
            match &result {
                Ok(reply) => {
                    s.input_tokens += reply.usage.input_tokens;
                    s.output_tokens += reply.usage.output_tokens;
                    s.cached_input_tokens += reply.usage.cached_input_tokens;
                    match (reply.usage.cost_usd, reply.usage.byok) {
                        (Some(cost), true) => {
                            s.cost_usd += cost;
                            s.byok_cost_usd += cost;
                        }
                        (Some(cost), false) => s.cost_usd += cost,
                        (None, _) => s.calls_without_cost += 1,
                    }
                }
                Err(_) => s.failed_calls += 1,
            }
            let total: f64 = stages.values().map(|s| s.cost_usd).sum();
            let s = &stages[&stage];
            format!(
                "\r[{stage}] calls {} | in {} out {} tokens | spent ${total:.4}   ",
                s.calls, s.input_tokens, s.output_tokens
            )
        };
        if self.progress {
            let mut err = std::io::stderr().lock();
            let _ = err.write_all(line.as_bytes());
            let _ = err.flush();
        }
        result
    }

    pub fn stats(&self) -> BTreeMap<Stage, StageStats> {
        self.stages
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }
}
