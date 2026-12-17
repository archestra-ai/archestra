//! Model calls: one chat turn, the OpenRouter client, and the per-stage meter every call goes
//! through.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dreamer_core::Prompt;
use dreamer_curator_agent::ipc::{WireMessage, WireTool, WireToolCall, WireToolChoice};
use nitpicker_agent::llm::{
    CacheBreakpoints, Completion, CompletionResponse, LLMClient, LLMClientDyn, LLMProvider,
    WithRetryExt,
};
use rig_core::completion::message::{
    AssistantContent, AssistantMessage, CallId, ToolCall, ToolChoice, ToolFunction, ToolName,
    ToolResult, ToolResultContent, UserContent,
};
use rig_core::completion::{Message, ToolDefinition};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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
    pub cache: PromptCache,
}

/// What of a request the provider's prompt cache should keep. Markers go only to the upstream
/// that caches behind them; the others cache prefixes on their own.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PromptCache {
    /// The system message and the last one: the next turn of the conversation reads it all back.
    Conversation,
    /// Only the system message: a one-shot call's data is new each time, and a marker after it
    /// would write it at the cache-write price and never be read.
    System,
    /// Nothing: a compaction summary is asked once and its prefix is never sent again.
    None,
}

impl ChatRequest {
    /// A one-shot prompt: the step's instructions as the system message, its data as the user one.
    pub fn prompt(model: &str, prompt: Prompt) -> Self {
        Self {
            model: model.to_owned(),
            messages: vec![
                WireMessage::System {
                    content: prompt.system,
                },
                WireMessage::User {
                    content: prompt.user,
                },
            ],
            tools: Vec::new(),
            tool_choice: None,
            cache: PromptCache::System,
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
    /// A key goes into a header and a child's environment: no whitespace, NUL or other control
    /// character, which would break either.
    pub fn parse(raw: &str) -> Option<Self> {
        let key = raw.trim();
        let clean = !key.contains(|c: char| c.is_whitespace() || c.is_control());
        (!key.is_empty() && clean).then(|| Self(key.to_owned()))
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

/// What OpenRouter lists for one model.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ModelInfo {
    pub price: Price,
    /// Tokens of context, when listed.
    pub context_length: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct Listed {
    id: String,
    #[serde(default)]
    pricing: BTreeMap<String, Value>,
    /// Kept loose: one odd entry must not fail the whole listing.
    #[serde(default)]
    context_length: Value,
}

/// What OpenRouter lists for each of `models`, by id. Fetched before any paid call: an id it does
/// not list, or one without a fixed price (`openrouter/auto` lists `-1`), would fail the run or
/// leave its spend unknown.
pub async fn models(models: &[&str]) -> Result<BTreeMap<String, ModelInfo>, String> {
    #[derive(Deserialize)]
    struct Listing {
        data: Vec<Listed>,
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
    models
        .iter()
        .map(|model| {
            let listed = listing
                .data
                .iter()
                .find(|m| m.id == *model)
                .ok_or_else(|| format!("OpenRouter lists no model {model:?}"))?;
            Ok(((*model).to_owned(), model_info(listed)?))
        })
        .collect()
}

fn model_info(listed: &Listed) -> Result<ModelInfo, String> {
    // A rate is USD per token: a finite number, at least 0. OpenRouter sends it as a string.
    let rate = |field: &str| -> Option<f64> {
        let rate = match listed.pricing.get(field)? {
            Value::String(s) => s.trim().parse::<f64>().ok()?,
            Value::Number(n) => n.as_f64()?,
            _ => return None,
        };
        (rate.is_finite() && rate >= 0.0).then_some(rate)
    };
    let required = |field: &str| {
        rate(field).ok_or_else(|| {
            format!(
                "OpenRouter lists no fixed {field} price for {:?} (got {}); pick a model with a list price",
                listed.id,
                listed
                    .pricing
                    .get(field)
                    .map_or_else(|| "none".to_owned(), Value::to_string)
            )
        })
    };
    let prompt = required("prompt")?;
    Ok(ModelInfo {
        price: Price {
            prompt,
            completion: required("completion")?,
            // An unlisted cache price is billed as an ordinary prompt token; a listed 0 is free.
            cache_read: rate("input_cache_read").unwrap_or(prompt),
            cache_write: rate("input_cache_write").unwrap_or(prompt),
        },
        context_length: listed.context_length.as_u64(),
    })
}

/// OpenRouter through nitpicker-agent's client: its retries and its rig wire, and its
/// per-message cache markers (`completion` picks which).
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
    let cache_breakpoints = match request.model.starts_with(CACHE_MARKED_UPSTREAM) {
        false => CacheBreakpoints::None,
        true => match request.cache {
            PromptCache::Conversation => CacheBreakpoints::SystemAndLast,
            PromptCache::System => CacheBreakpoints::System,
            PromptCache::None => CacheBreakpoints::None,
        },
    };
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
        additional_params: None,
        reasoning: None,
        cache_breakpoints,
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

/// The run's spend so far. Folded from `0.0`: an empty `f64` sum is `-0.0`, which prints as `$-0.0000`.
pub fn total_cost(stages: &BTreeMap<Stage, StageStats>) -> f64 {
    stages.values().fold(0.0, |sum, s| sum + s.cost_usd)
}

/// Every model call of the run goes through here, so the report and the progress line see it.
pub struct Metered<L> {
    llm: L,
    meter: Mutex<Meter>,
    progress: Progress,
}

struct Meter {
    stages: BTreeMap<Stage, StageStats>,
    step: Option<Step>,
    painted: Option<Instant>,
}

/// The stage under way, as the progress line counts it.
struct Step {
    stage: Stage,
    unit: &'static str,
    done: usize,
    total: usize,
    /// Model calls since the last unit was done: a Curator scope's turns so far.
    calls: u64,
}

/// How the progress line reaches stderr: redrawn in place on a terminal, otherwise a plain line
/// now and then and at each stage's end, so a log stays readable.
struct Progress {
    redraw: bool,
    started: Instant,
}

const REDRAW_EVERY: Duration = Duration::from_millis(100);
const LINE_EVERY: Duration = Duration::from_secs(30);

impl<L: Llm> Metered<L> {
    pub fn new(llm: L) -> Self {
        let dumb = std::env::var_os("TERM").is_some_and(|t| t == "dumb");
        Self {
            llm,
            meter: Mutex::new(Meter {
                stages: BTreeMap::new(),
                step: None,
                painted: None,
            }),
            progress: Progress {
                redraw: std::io::stderr().is_terminal() && !dumb,
                started: Instant::now(),
            },
        }
    }

    /// A stage starts: `total` units of `unit` to do.
    pub fn begin(&self, stage: Stage, unit: &'static str, total: usize) {
        let mut meter = self.lock();
        meter.step = Some(Step {
            stage,
            unit,
            done: 0,
            total,
            calls: 0,
        });
        self.paint(&mut meter, true);
    }

    /// One unit of the stage is done.
    pub fn advance(&self) {
        let mut meter = self.lock();
        let Some(step) = meter.step.as_mut() else {
            return;
        };
        step.done += 1;
        step.calls = 0;
        let last = step.done >= step.total;
        self.paint(&mut meter, last);
    }

    /// A line of its own on stderr, kept clear of the progress line.
    pub fn note(&self, message: &str) {
        let _meter = self.lock();
        let clear = match self.progress.redraw {
            true => "\r\x1b[2K",
            false => "",
        };
        let mut err = std::io::stderr().lock();
        let _ = writeln!(err, "{clear}{message}");
        let _ = err.flush();
    }

    pub async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let started = Instant::now();
        let result = self.llm.chat(stage, request).await;
        let latency = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        let mut meter = self.lock();
        let s = meter.stages.entry(stage).or_default();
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
        if let Some(step) = meter.step.as_mut().filter(|step| step.stage == stage) {
            step.calls += 1;
        }
        self.paint(&mut meter, false);
        result
    }

    pub fn stats(&self) -> BTreeMap<Stage, StageStats> {
        self.lock().stages.clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Meter> {
        self.meter.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Called under the meter's lock, so lines from parallel calls never interleave. `last` ends
    /// a stage: always shown, and left on screen.
    fn paint(&self, meter: &mut Meter, last: bool) {
        let Some(step) = &meter.step else {
            return;
        };
        let every = match self.progress.redraw {
            true => REDRAW_EVERY,
            false => LINE_EVERY,
        };
        let due = meter.painted.is_none_or(|at| at.elapsed() >= every);
        if !(last || due) {
            return;
        }
        let spent = total_cost(&meter.stages);
        let turn = match step.stage {
            Stage::Curator if step.done < step.total => format!(", turn {}", step.calls),
            _ => String::new(),
        };
        let elapsed = self.progress.started.elapsed().as_secs();
        let line = format!(
            "[{}] {}/{} {}{turn} | {}m{:02}s | spent ${spent:.4}",
            step.stage,
            step.done,
            step.total,
            step.unit,
            elapsed / 60,
            elapsed % 60
        );
        let (start, end) = match (self.progress.redraw, last) {
            (true, false) => ("\r\x1b[2K", ""),
            (true, true) => ("\r\x1b[2K", "\n"),
            (false, _) => ("", "\n"),
        };
        let mut err = std::io::stderr().lock();
        let _ = write!(err, "{start}{line}{end}");
        let _ = err.flush();
        meter.painted = Some(Instant::now());
    }
}

#[cfg(test)]
mod tests {
    use dreamer_curator_agent::ipc::JsonObject;
    use serde_json::json;

    use super::*;

    #[test]
    fn a_key_with_a_control_character_is_refused() {
        assert!(ApiKey::parse("  sk-or-v1-abc\n").is_some());
        for raw in ["sk-or\0v1", "sk-or\u{1b}v1", "sk or", ""] {
            assert!(ApiKey::parse(raw).is_none(), "{raw:?}");
        }
    }

    fn one_shot(model: &str) -> ChatRequest {
        ChatRequest::prompt(
            model,
            Prompt {
                system: "instructions".into(),
                user: "data".into(),
            },
        )
    }

    fn turn(model: &str) -> ChatRequest {
        let mut request = one_shot(model);
        request.cache = PromptCache::Conversation;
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
    fn anthropic_turns_mark_the_system_and_the_last_message_and_others_nothing() {
        let marked = completion(turn("anthropic/claude-sonnet-4.5")).unwrap();
        assert_eq!(marked.cache_breakpoints, CacheBreakpoints::SystemAndLast);
        assert_eq!(marked.additional_params, None);
        let unmarked = completion(turn("openai/gpt-5-mini")).unwrap();
        assert_eq!(unmarked.cache_breakpoints, CacheBreakpoints::None);
        let mut summary = turn("anthropic/claude-sonnet-4.5");
        summary.cache = PromptCache::None;
        assert_eq!(
            completion(summary).unwrap().cache_breakpoints,
            CacheBreakpoints::None
        );
    }

    #[test]
    fn a_one_shot_call_marks_only_its_instructions_on_anthropic() {
        let c = completion(one_shot("anthropic/claude-sonnet-4.5")).unwrap();
        assert_eq!(c.preamble.as_deref(), Some("instructions"));
        assert!(c.history.is_empty());
        assert_eq!(c.prompt, Message::user("data"));
        assert_eq!(c.cache_breakpoints, CacheBreakpoints::System);
        assert_eq!(c.additional_params, None);
        let other = completion(one_shot("openai/gpt-6-luna")).unwrap();
        assert_eq!(other.cache_breakpoints, CacheBreakpoints::None);
    }

    #[test]
    fn a_turn_keeps_its_system_prompt_and_answers_every_call_in_one_message() {
        let c = completion(turn("m")).unwrap();
        assert_eq!(c.preamble.as_deref(), Some("instructions"));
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

    fn listed(pricing: Value) -> Listed {
        serde_json::from_value(json!({"id": "m", "pricing": pricing, "context_length": 200000}))
            .unwrap()
    }

    #[test]
    fn a_model_without_a_fixed_base_price_is_refused() {
        for pricing in [
            json!({"prompt": "-1", "completion": "-1"}),
            json!({"prompt": "0.000003"}),
            json!({"prompt": "NaN", "completion": "0.000015"}),
            json!({"prompt": "0.000003", "completion": "-0.5"}),
            json!({}),
        ] {
            assert!(model_info(&listed(pricing.clone())).is_err(), "{pricing}");
        }
    }

    #[test]
    fn listed_rates_are_kept_and_a_free_cache_stays_free() {
        let info = model_info(&listed(json!({
            "prompt": "0.000003",
            "completion": "0.000015",
            "input_cache_read": "0",
        })))
        .unwrap();
        assert_eq!(
            info.price,
            Price {
                prompt: 3e-6,
                completion: 15e-6,
                cache_read: 0.0,
                // Unlisted: billed as an ordinary prompt token.
                cache_write: 3e-6,
            }
        );
        assert_eq!(info.context_length, Some(200_000));
        let free = model_info(&listed(json!({"prompt": "0", "completion": "0"}))).unwrap();
        assert_eq!(free.price, Price::default());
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
