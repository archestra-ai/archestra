//! Model calls: one chat turn, the OpenRouter client, and the per-stage meter every call goes
//! through.

use std::collections::BTreeMap;
use std::fmt;
use std::future::Future;
use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use nitpicker_agent::llm::{
    CacheBreakpoints, Completion, CompletionResponse, LLMClient, LLMClientDyn, LLMProvider,
    WithRetryExt,
};
use nocturne_core::Prompt;
use nocturne_curator_agent::ipc::{WireMessage, WireTool, WireToolCall, WireToolChoice};
use rig_core::completion::message::{
    AssistantContent, AssistantMessage, CallId, ToolCall, ToolChoice, ToolFunction, ToolName,
    ToolResult, ToolResultContent, UserContent,
};
use rig_core::completion::{Message, ToolDefinition};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::decision::DecisionSpend;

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
    /// Where the provider's prompt-cache breakpoints go. Markers go only to the upstream that
    /// caches behind them; the others cache prefixes on their own.
    pub cache: CacheBreakpoints,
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
            // A one-shot call's data is new each time: a marker after it would be written at the
            // cache-write price and never read.
            cache: CacheBreakpoints::System,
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
    pub truncated: bool,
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
    name: String,
    #[serde(default)]
    pricing: BTreeMap<String, Value>,
    /// Kept loose: one odd entry must not fail the whole listing.
    #[serde(default)]
    context_length: Value,
}

/// A model a step can run on, for the model selects of the local app's settings.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ListedModel {
    pub id: String,
    /// Its name as OpenRouter shows it; the id where it has none.
    pub name: String,
}

/// Every model OpenRouter lists, by id. The listing needs no key.
async fn listed_models() -> Result<Vec<ListedModel>, String> {
    #[derive(Deserialize)]
    struct Listing {
        data: Vec<Listed>,
    }
    let listing: Listing = reqwest::Client::new()
        .get(MODELS_URL)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("cannot list OpenRouter's models: {}", e.without_url()))?
        .json()
        .await
        .map_err(|e| format!("cannot read OpenRouter's model list: {}", e.without_url()))?;
    let mut models: Vec<ListedModel> = listing
        .data
        .into_iter()
        .map(|listed| ListedModel {
            name: if listed.name.trim().is_empty() {
                listed.id.clone()
            } else {
                listed.name
            },
            id: listed.id,
        })
        .collect();
    models.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(models)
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

    /// Connects with `key` in a program that is already running threads, such as a server:
    /// nitpicker reads a key only from the environment, so the key stays there for the moment of
    /// the read, under a name of its own, and is removed at once: a child process started later
    /// does not inherit it.
    pub fn with_key(key: &ApiKey) -> Result<Self, LlmError> {
        static ENV: Mutex<()> = Mutex::new(());
        let _held = ENV.lock().unwrap_or_else(|p| p.into_inner());
        let name = format!("NOCTURNE_LOCAL_OPENROUTER_KEY_{}", std::process::id());
        // SAFETY: Rust's own environment reads and writes, process spawns included, take the
        // standard library's environment lock, so none of them sees this write half done. Code
        // outside Rust that reads the environment on another thread at this moment is the
        // remaining risk; this program calls none on purpose.
        unsafe { std::env::set_var(&name, key.expose()) };
        let client = Self::connect(&name);
        // SAFETY: as above.
        unsafe { std::env::remove_var(&name) };
        client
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
        true => request.cache,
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
        truncated: matches!(
            response.finish_reason,
            nitpicker_agent::llm::FinishReason::MaxTokens
        ),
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
// How the local app reaches its models

/// The file, in the local app's folder, that holds the OpenRouter key: never in the database.
pub const KEY_FILE: &str = "openrouter.key";

/// How a local run reaches its models: OpenRouter with the key in a file of its own, the
/// person's own subscription through a program on this computer, or (for tests of the programs
/// that embed a run) a scripted model with no network and no spend.
#[derive(Clone, Debug)]
pub enum ModelAccess {
    OpenRouter {
        key_file: std::path::PathBuf,
    },
    /// `claude` or `codex`, signed in as the person: no key.
    Subscription {
        program: crate::subscription::Program,
        /// The empty folder the program runs in.
        workdir: std::path::PathBuf,
    },
    /// The scripted model. With a key file, the key is saved and read there as for OpenRouter
    /// (the scripted model itself never reads it); with none, a key is always there.
    #[cfg(feature = "fake-model")]
    Fake {
        options: crate::fake::FakeOptions,
        key_file: Option<std::path::PathBuf>,
    },
}

/// Where a local run's model calls go (`NocturneLocalModelSourceSchema`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSource {
    #[serde(rename = "openrouter")]
    OpenRouter,
    ClaudeSubscription,
    CodexSubscription,
}

impl ModelSource {
    /// A subscription is not billed per call.
    pub fn is_subscription(self) -> bool {
        matches!(self, Self::ClaudeSubscription | Self::CodexSubscription)
    }
}

/// The model of a local run, as `ModelAccess::open` makes it.
pub enum Model {
    OpenRouter(OpenRouter),
    Subscription(crate::subscription::Subscription),
    #[cfg(feature = "fake-model")]
    Fake(crate::fake::FakeModel),
}

impl Llm for Model {
    async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        match self {
            Self::OpenRouter(m) => m.chat(stage, request).await,
            Self::Subscription(m) => m.chat(request).await,
            #[cfg(feature = "fake-model")]
            Self::Fake(m) => m.chat(stage, request).await,
        }
    }
}

/// An opened model and the Curator model's context window, when known.
pub struct Opened {
    pub model: Model,
    pub curator_context_window: Option<std::num::NonZeroU64>,
    /// Claude Code, when the subscription is reached through it: it runs the Curator itself.
    pub curator_agent: Option<crate::pipeline::CuratorAgent>,
}

impl ModelAccess {
    /// The scripted model with no key file: a key is always there.
    #[cfg(feature = "fake-model")]
    pub fn fake(options: crate::fake::FakeOptions) -> Self {
        Self::Fake {
            options,
            key_file: None,
        }
    }

    /// Where the key is kept; none for a scripted model that needs no key.
    fn key_file(&self) -> Option<&std::path::Path> {
        match self {
            Self::OpenRouter { key_file } => Some(key_file),
            Self::Subscription { .. } => None,
            #[cfg(feature = "fake-model")]
            Self::Fake { key_file, .. } => key_file.as_deref(),
        }
    }

    /// Where the calls go, as the settings page shows it.
    pub fn source(&self) -> ModelSource {
        match self {
            Self::Subscription { program, .. } => match program.cli {
                crate::subscription::Cli::Claude => ModelSource::ClaudeSubscription,
                crate::subscription::Cli::Codex => ModelSource::CodexSubscription,
            },
            Self::OpenRouter { .. } => ModelSource::OpenRouter,
            #[cfg(feature = "fake-model")]
            Self::Fake { .. } => ModelSource::OpenRouter,
        }
    }

    /// The Miner's, Grouper's and Curator's models when Settings name none: a subscription's
    /// program has its own; OpenRouter has no default.
    pub fn default_models(&self) -> Option<[&'static str; 3]> {
        match self {
            Self::Subscription { program, .. } => Some(program.cli.default_models()),
            _ => None,
        }
    }

    /// Model calls in flight at once, per stage: a subscription's limits are the person's own,
    /// and each call is a program of its own.
    pub fn parallel_calls(&self) -> std::num::NonZeroUsize {
        let n = match self {
            Self::Subscription { .. } => 4,
            _ => 8,
        };
        std::num::NonZeroUsize::new(n).unwrap_or(std::num::NonZeroUsize::MIN)
    }

    /// The models a step can run on: OpenRouter's list, or the scripted model's ids.
    pub async fn models(&self) -> Result<Vec<ListedModel>, String> {
        match self {
            Self::OpenRouter { .. } => listed_models().await,
            Self::Subscription { program, .. } => Ok(program.cli.models()),
            #[cfg(feature = "fake-model")]
            Self::Fake { .. } => Ok(crate::fake::MODELS
                .iter()
                .map(|id| ListedModel {
                    id: (*id).to_owned(),
                    name: (*id).to_owned(),
                })
                .collect()),
        }
    }

    /// Whether a key is saved: a run needs one.
    pub fn has_key(&self) -> bool {
        match self.key_file() {
            Some(key_file) => std::fs::read_to_string(key_file)
                .ok()
                .and_then(|k| ApiKey::parse(&k))
                .is_some(),
            None => true,
        }
    }

    /// Saves `raw` as the key, readable by its owner alone (mode 0600). A key with whitespace
    /// inside, a control character, or none at all is refused.
    pub fn save_key(&self, raw: &str) -> Result<(), String> {
        let key = ApiKey::parse(raw).ok_or("the key is empty or malformed")?;
        if let Self::Subscription { program, .. } = self {
            return Err(format!(
                "runs use your subscription through `{}`: no key is saved",
                program.cli.program_name()
            ));
        }
        match self.key_file() {
            // A temp file is created with mode 0600, and the rename keeps it.
            Some(key_file) => crate::artifacts::write_atomic(key_file, key.expose().as_bytes())
                .map_err(|e| format!("cannot save the key: {e}")),
            None => Ok(()),
        }
    }

    /// Removes the saved key, if any.
    pub fn forget_key(&self) -> Result<(), String> {
        match self.key_file().map(std::fs::remove_file) {
            None | Some(Ok(())) => Ok(()),
            Some(Err(e)) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Some(Err(e)) => Err(format!("cannot remove the key: {e}")),
        }
    }

    /// The model for a run of `models`. Before any paid call: a model OpenRouter does not list,
    /// or lists without a fixed price, fails here for free.
    pub async fn open(&self, models: [&str; 3]) -> Result<Opened, String> {
        match self {
            Self::OpenRouter { key_file } => {
                let raw = std::fs::read_to_string(key_file)
                    .map_err(|_| "no key is saved: save one in Settings".to_owned())?;
                let key = ApiKey::parse(&raw).ok_or("the saved key is empty or malformed")?;
                let listed = self::models(&models).await?;
                let curator_context_window = listed
                    .get(models[2])
                    .and_then(|m| m.context_length)
                    .and_then(std::num::NonZeroU64::new);
                let prices = listed.into_iter().map(|(id, m)| (id, m.price)).collect();
                let client = OpenRouter::with_key(&key).map_err(|e| e.to_string())?;
                Ok(Opened {
                    model: Model::OpenRouter(client.priced(prices)),
                    curator_context_window,
                    curator_agent: None,
                })
            }
            Self::Subscription { program, workdir } => Ok(Opened {
                model: Model::Subscription(crate::subscription::Subscription::new(
                    program.clone(),
                    workdir.clone(),
                )),
                // Unknown: the agent compacts at its own threshold.
                curator_context_window: None,
                curator_agent: (program.cli == crate::subscription::Cli::Claude).then(|| {
                    crate::pipeline::CuratorAgent {
                        program: program.path.clone(),
                        workdir: workdir.clone(),
                    }
                }),
            }),
            #[cfg(feature = "fake-model")]
            Self::Fake { options, .. } => Ok(Opened {
                model: Model::Fake(crate::fake::FakeModel::new(options.clone())),
                curator_context_window: None,
                curator_agent: None,
            }),
        }
    }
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

/// The run's whole spend: its stages' at list prices and its decision calls' known cost; none
/// when no call had a known price.
pub fn run_cost(
    stages: &BTreeMap<Stage, StageStats>,
    decisions: Option<&DecisionSpend>,
) -> Option<f64> {
    let stages_priced = stages
        .values()
        .any(|s| s.calls > s.failed_calls + s.calls_without_cost);
    let decisions_cost = decisions.map_or(0.0, |d| d.cost_usd);
    (stages_priced || decisions_cost > 0.0).then(|| total_cost(stages) + decisions_cost)
}

/// Where a run is, as the meter counts it: told to a `ProgressSink` at every step.
#[derive(Clone, Debug, PartialEq)]
pub struct StageProgress {
    pub stage: Stage,
    /// Units of the stage done, of `total`: sessions reviewed, Grouper calls, Curator scopes.
    pub done: usize,
    pub total: usize,
    /// Model calls of the whole run so far.
    pub calls: u64,
    /// The run's spend so far; none while no call had a known price.
    pub cost_usd: Option<f64>,
}

/// Hears where a run is, under the meter's lock: keep it short.
pub trait ProgressSink: Send + Sync {
    fn progress(&self, progress: &StageProgress);
}

/// Every model call of the run goes through here, so the report and the progress line see it.
pub struct Metered<L> {
    llm: L,
    meter: Mutex<Meter>,
    progress: Progress,
    /// A trait object: the observer is the embedding program's (a store writer, a test), and
    /// a type parameter for it would spread into every function that takes the meter.
    sink: Option<Arc<dyn ProgressSink>>,
}

#[derive(Default)]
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
            meter: Mutex::default(),
            progress: Progress {
                redraw: std::io::stderr().is_terminal() && !dumb,
                started: Instant::now(),
            },
            sink: None,
        }
    }

    /// The same meter, telling `sink` where the run is at each step.
    pub fn reporting(self, sink: Arc<dyn ProgressSink>) -> Self {
        Self {
            sink: Some(sink),
            ..self
        }
    }

    fn tell(&self, meter: &Meter) {
        let (Some(sink), Some(step)) = (&self.sink, &meter.step) else {
            return;
        };
        let priced = meter
            .stages
            .values()
            .any(|s| s.calls > s.failed_calls + s.calls_without_cost);
        sink.progress(&StageProgress {
            stage: step.stage,
            done: step.done,
            total: step.total,
            calls: meter.stages.values().map(|s| s.calls).sum(),
            cost_usd: priced.then(|| total_cost(&meter.stages)),
        });
    }

    /// A stage starts: `total` units of `unit` to do.
    pub fn begin(&self, stage: Stage, unit: &'static str, total: usize) {
        self.begin_at(stage, unit, total, 0);
    }

    /// Report work settled from checkpoints without writing progress once per cached session.
    pub(crate) fn begin_at(&self, stage: Stage, unit: &'static str, total: usize, done: usize) {
        let mut meter = self.lock();
        meter.step = Some(Step {
            stage,
            unit,
            done,
            total,
            calls: 0,
        });
        self.tell(&meter);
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
        self.tell(&meter);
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
        if let Some(step) = self.lock().step.as_mut().filter(|step| step.stage == stage) {
            step.calls += 1;
        }
        self.record(stage, 1, latency, result.as_ref().ok().map(|r| &r.usage));
        result
    }

    /// Calls a program made on its own, such as Claude Code running the Curator: `calls` of
    /// them in `latency_ms`, and what they used together; none when they failed.
    pub fn record(&self, stage: Stage, calls: u64, latency_ms: u64, usage: Option<&Usage>) {
        let mut meter = self.lock();
        let s = meter.stages.entry(stage).or_default();
        s.calls += calls;
        s.latency_ms += latency_ms;
        match usage {
            Some(usage) => {
                s.input_tokens += usage.input_tokens;
                s.output_tokens += usage.output_tokens;
                s.cached_input_tokens += usage.cached_input_tokens;
                s.cache_write_tokens += usage.cache_write_tokens;
                match usage.cost_usd {
                    Some(cost) => s.cost_usd += cost,
                    None => s.calls_without_cost += calls,
                }
            }
            None => s.failed_calls += calls,
        }
        self.tell(&meter);
        self.paint(&mut meter, false);
    }

    /// One more turn of the stage's unit under way, for the progress line: a program's turn
    /// that is metered only at its end.
    pub fn tick(&self, stage: Stage) {
        let mut meter = self.lock();
        if let Some(step) = meter.step.as_mut().filter(|step| step.stage == stage) {
            step.calls += 1;
        }
        self.tell(&meter);
        self.paint(&mut meter, false);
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
    use nocturne_curator_agent::ipc::JsonObject;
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
        request.cache = CacheBreakpoints::SystemAndLast;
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
        summary.cache = CacheBreakpoints::None;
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
