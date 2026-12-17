//! Model calls: one chat turn, the OpenRouter client, and the per-stage meter every call goes
//! through.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dreamer_curator_agent::ipc::{WireMessage, WireTool, WireToolCall, WireToolChoice};
use nitpicker_agent::llm::{
    Completion, CompletionResponse, LLMClient, LLMClientDyn, LLMProvider, WithRetryExt,
};
use rig_core::completion::message::{
    AssistantContent, AssistantMessage, CallId, ToolCall, ToolChoice, ToolFunction, ToolName,
    ToolResult, ToolResultContent, UserContent,
};
use rig_core::completion::{Message, ToolDefinition};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const MODELS_URL: &str = "https://openrouter.ai/api/v1/models";
/// One call with nitpicker's retries; a hung connection would otherwise hold its stage forever.
const CALL_TIMEOUT: Duration = Duration::from_secs(600);
/// The OpenRouter upstream that caches only behind an explicit marker.
const CACHE_MARKED_UPSTREAM: &str = "anthropic/";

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
    /// Every prompt token, cache reads and writes included.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_tokens: u64,
    /// What the call cost at the model's list prices, when they are known.
    pub cost_usd: Option<f64>,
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
    #[error("the model call ran past {0:?}")]
    TimedOut(Duration),
    #[error("malformed provider reply: {0}")]
    Malformed(String),
    #[error("cannot send the conversation: {0}")]
    Unsupported(String),
}

/// One model turn. OpenRouter in production; a scripted model in tests.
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

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("ApiKey(..)")
    }
}

/// USD per token of one model, from OpenRouter's model list.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Price {
    pub prompt: f64,
    pub completion: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

impl Price {
    /// Cache reads and writes are part of `input_tokens` and priced on their own.
    pub fn cost(&self, usage: &Usage) -> f64 {
        let uncached = usage
            .input_tokens
            .saturating_sub(usage.cached_input_tokens)
            .saturating_sub(usage.cache_write_tokens);
        uncached as f64 * self.prompt
            + usage.cached_input_tokens as f64 * self.cache_read
            + usage.cache_write_tokens as f64 * self.cache_write
            + usage.output_tokens as f64 * self.completion
    }
}

/// The list prices of `models`, by id. An id OpenRouter does not list is an error: every call to
/// it would fail.
pub async fn prices(models: &[&str]) -> Result<BTreeMap<String, Price>, String> {
    #[derive(Deserialize)]
    struct Listing {
        data: Vec<Listed>,
    }
    #[derive(Deserialize)]
    struct Listed {
        id: String,
        pricing: BTreeMap<String, Value>,
    }
    let listing: Listing = reqwest::Client::new()
        .get(MODELS_URL)
        .timeout(Duration::from_secs(60))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("cannot list OpenRouter's models: {}", e.without_url()))?
        .json()
        .await
        .map_err(|e| format!("cannot read OpenRouter's model list: {}", e.without_url()))?;
    let per_token = |pricing: &BTreeMap<String, Value>, field: &str| {
        pricing
            .get(field)
            .and_then(Value::as_str)
            .and_then(|v| v.parse::<f64>().ok())
            .unwrap_or(0.0)
    };
    let mut prices = BTreeMap::new();
    for model in models {
        let listed = listing
            .data
            .iter()
            .find(|m| m.id == *model)
            .ok_or_else(|| format!("OpenRouter lists no model {model:?}"))?;
        let prompt = per_token(&listed.pricing, "prompt");
        prices.insert(
            (*model).to_owned(),
            Price {
                prompt,
                completion: per_token(&listed.pricing, "completion"),
                // An unlisted cache price is billed as an ordinary prompt token.
                cache_read: match per_token(&listed.pricing, "input_cache_read") {
                    0.0 => prompt,
                    read => read,
                },
                cache_write: match per_token(&listed.pricing, "input_cache_write") {
                    0.0 => prompt,
                    write => write,
                },
            },
        );
    }
    Ok(prices)
}

/// OpenRouter through nitpicker-agent's client: its retries and its rig wire. nitpicker sets no
/// cache marker on this route, so an Anthropic model gets OpenRouter's top-level one here; the
/// other upstreams OpenRouter serves cache on their own.
pub struct OpenRouter {
    client: Arc<dyn LLMClientDyn>,
    prices: BTreeMap<String, Price>,
}

impl OpenRouter {
    /// `key_env` names the variable that holds the key: nitpicker reads it only here. Unpriced
    /// until `priced`.
    pub fn connect(key_env: &str) -> Result<Self, LlmError> {
        let client = LLMProvider::OpenRouter {
            api_key_env: key_env.to_owned(),
        }
        .client_from_env()
        .map_err(|e| LlmError::Transport(format!("{e:#}")))?
        .with_retry()
        .into_arc();
        Ok(Self {
            client,
            prices: BTreeMap::new(),
        })
    }

    pub fn priced(self, prices: BTreeMap<String, Price>) -> Self {
        Self { prices, ..self }
    }
}

impl Llm for OpenRouter {
    async fn chat(&self, _stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let price = self.prices.get(&request.model).copied();
        let completion = completion(request)?;
        let response = tokio::time::timeout(CALL_TIMEOUT, self.client.completion(completion))
            .await
            .map_err(|_| LlmError::TimedOut(CALL_TIMEOUT))?
            .map_err(|e| LlmError::Transport(format!("{e:#}")))?;
        let mut reply = reply(response)?;
        reply.usage.cost_usd = price.map(|p| p.cost(&reply.usage));
        Ok(reply)
    }
}

/// The wire conversation as nitpicker's `Completion`: the leading system message is the preamble,
/// the last message the prompt.
pub fn completion(request: ChatRequest) -> Result<Completion, LlmError> {
    let cache_marker = request.model.starts_with(CACHE_MARKED_UPSTREAM);
    let mut messages = request.messages.into_iter().peekable();
    let preamble = match messages.next_if(|m| matches!(m, WireMessage::System { .. })) {
        Some(WireMessage::System { content }) => Some(content),
        _ => None,
    };
    let mut history: Vec<Message> = Vec::new();
    for message in messages {
        match message {
            WireMessage::System { content } => history.push(Message::System { content }),
            WireMessage::User { content } => history.push(Message::user(content)),
            WireMessage::Assistant {
                content,
                tool_calls,
            } => {
                let mut blocks = Vec::with_capacity(tool_calls.len() + 1);
                if !content.is_empty() {
                    blocks.push(AssistantContent::text(content));
                }
                for call in tool_calls {
                    blocks.push(AssistantContent::ToolCall(ToolCall::from_wire(
                        call.id,
                        ToolFunction::new(tool_name(call.name)?, Value::Object(call.arguments)),
                    )));
                }
                history.push(Message::Assistant(AssistantMessage::new(blocks)));
            }
            WireMessage::Tool {
                tool_call_id,
                name,
                content,
                is_error,
            } => {
                let result = ToolResult {
                    call: CallId::from_wire(tool_call_id),
                    name: tool_name(name)?,
                    content: vec![ToolResultContent::text(content)],
                    is_error,
                };
                // Results of one turn travel in one user message, as the agent sent them.
                match history.last_mut() {
                    Some(Message::User { content })
                        if content
                            .iter()
                            .all(|c| matches!(c, UserContent::ToolResult(_))) =>
                    {
                        content.push(UserContent::ToolResult(result));
                    }
                    _ => history.push(Message::tool_results(vec![result])),
                }
            }
        }
    }
    let prompt = history
        .pop()
        .ok_or_else(|| LlmError::Unsupported("a conversation without a message".into()))?;
    Ok(Completion {
        model: request.model,
        prompt,
        preamble,
        history,
        tools: request
            .tools
            .into_iter()
            .map(|t| {
                Ok(ToolDefinition {
                    name: tool_name(t.name)?,
                    annotations: Default::default(),
                    description: t.description,
                    parameters: t.parameters,
                })
            })
            .collect::<Result<_, LlmError>>()?,
        tool_choice: request
            .tool_choice
            .map(|choice| {
                Ok(match choice {
                    WireToolChoice::Auto => ToolChoice::Auto,
                    WireToolChoice::None => ToolChoice::None,
                    WireToolChoice::Required => ToolChoice::Required,
                    WireToolChoice::Tools { names } => ToolChoice::Specific {
                        function_names: names
                            .into_iter()
                            .map(tool_name)
                            .collect::<Result<_, _>>()?,
                    },
                })
            })
            .transpose()?,
        max_tokens: None,
        additional_params: cache_marker.then(|| json!({"cache_control": {"type": "ephemeral"}})),
        reasoning: None,
    })
}

fn tool_name(name: String) -> Result<ToolName, LlmError> {
    ToolName::new(name).map_err(|_| LlmError::Unsupported("a tool without a valid name".into()))
}

fn reply(response: CompletionResponse) -> Result<ChatReply, LlmError> {
    let mut tool_calls = Vec::new();
    for content in &response.choice {
        if let AssistantContent::ToolCall(call) = content {
            tool_calls.push(WireToolCall {
                id: call.id.wire().into_owned(),
                name: call.function.name.as_str().to_owned(),
                arguments: call.function.arguments.clone(),
            });
        }
    }
    let usage = response.usage;
    Ok(ChatReply {
        content: response.text(),
        tool_calls,
        usage: Usage {
            input_tokens: usage.input_tokens,
            output_tokens: usage.output_tokens,
            cached_input_tokens: usage.cached_input_tokens,
            cache_write_tokens: usage.cache_creation_input_tokens,
            cost_usd: None,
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
    pub cache_write_tokens: u64,
    /// The calls' cost at the models' list prices.
    pub cost_usd: f64,
    /// Calls of a model without a known price: `cost_usd` undercounts by these.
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
                    s.cache_write_tokens += reply.usage.cache_write_tokens;
                    match reply.usage.cost_usd {
                        Some(cost) => s.cost_usd += cost,
                        None => s.calls_without_cost += 1,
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

#[cfg(test)]
mod tests {
    use dreamer_curator_agent::ipc::JsonObject;

    use super::*;

    fn turn(model: &str) -> ChatRequest {
        let mut request = ChatRequest::prompt(model, "system", "brief".into());
        request.messages.extend([
            WireMessage::Assistant {
                content: String::new(),
                tool_calls: vec![
                    WireToolCall {
                        id: "c1".into(),
                        name: "glob".into(),
                        arguments: JsonObject::new(),
                    },
                    WireToolCall {
                        id: "c2".into(),
                        name: "grep".into(),
                        arguments: JsonObject::new(),
                    },
                ],
            },
            WireMessage::Tool {
                tool_call_id: "c1".into(),
                name: "glob".into(),
                content: "a".into(),
                is_error: false,
            },
            WireMessage::Tool {
                tool_call_id: "c2".into(),
                name: "grep".into(),
                content: "b".into(),
                is_error: true,
            },
        ]);
        request
    }

    #[test]
    fn only_anthropic_upstreams_get_the_cache_marker() {
        let marked = completion(turn("anthropic/claude-sonnet-4.5")).unwrap();
        assert_eq!(
            marked.additional_params,
            Some(json!({"cache_control": {"type": "ephemeral"}}))
        );
        let unmarked = completion(turn("openai/gpt-5-mini")).unwrap();
        assert_eq!(unmarked.additional_params, None);
    }

    #[test]
    fn a_turn_keeps_its_system_prompt_and_answers_every_call_in_one_message() {
        let c = completion(turn("m")).unwrap();
        assert_eq!(c.preamble.as_deref(), Some("system"));
        assert_eq!(c.history.len(), 2);
        let Message::User { content } = &c.prompt else {
            panic!("the prompt answers the tool calls: {:?}", c.prompt);
        };
        let answered: Vec<(String, bool)> = content
            .iter()
            .map(|part| match part {
                UserContent::ToolResult(r) => (r.call.wire().into_owned(), r.is_error),
                other => panic!("not a tool result: {other:?}"),
            })
            .collect();
        assert_eq!(answered, [("c1".into(), false), ("c2".into(), true)]);
    }

    #[test]
    fn cache_reads_and_writes_are_priced_apart() {
        let price = Price {
            prompt: 3e-6,
            completion: 15e-6,
            cache_read: 0.3e-6,
            cache_write: 3.75e-6,
        };
        let usage = Usage {
            input_tokens: 1_000,
            output_tokens: 100,
            cached_input_tokens: 600,
            cache_write_tokens: 300,
            cost_usd: None,
        };
        let expected = 100.0 * 3e-6 + 600.0 * 0.3e-6 + 300.0 * 3.75e-6 + 100.0 * 15e-6;
        assert!((price.cost(&usage) - expected).abs() < 1e-12);
    }
}
