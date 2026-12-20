//! One call to a decision model, as the backend's `decisions/` makes it: a model that answers
//! typed questions about a state with probabilities instead of text. Two wire formats:
//!
//! - System One (Jev at TypeSafe, any decision model at OpenRouter's `/api/v1/decisions`):
//!   `{model, state, questions}` in, `{answers: {<name>: ...}}` out.
//! - OpenAI: questions and answers are arrays of named items, yes/no questions are `predicate`s
//!   and score levels `{label, description}` objects.
//!
//! Questions stay in the System One shape; requests and answers are translated at this edge, so a
//! reading means the same on every provider. Failures come back typed, never as a panic; the
//! request's state and the key are never logged.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use crate::llm::ApiKey;

/// The providers whose decision models the Dreamer asks, as the cloud's
/// `DREAMER_DECISION_PROVIDERS`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
pub enum DecisionProvider {
    #[serde(rename = "jev")]
    #[value(name = "jev")]
    Jev,
    #[serde(rename = "openrouter")]
    #[value(name = "openrouter")]
    OpenRouter,
    #[serde(rename = "openai")]
    #[value(name = "openai")]
    OpenAi,
}

impl DecisionProvider {
    /// Its name, as the cloud's `DreamerDecisionProviderSchema` spells it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jev => "jev",
            Self::OpenRouter => "openrouter",
            Self::OpenAi => "openai",
        }
    }

    /// The variable a key for this provider is read from without `--decision-key-file`.
    pub fn key_env(self) -> &'static str {
        match self {
            Self::Jev => JEV_KEY_ENV,
            Self::OpenRouter => OPENROUTER_KEY_ENV,
            Self::OpenAi => OPENAI_KEY_ENV,
        }
    }

    /// The model asked when none is named; only Jev has one.
    pub fn name(self) -> &'static str {
        match self {
            Self::Jev => "jev",
            Self::OpenRouter => "openrouter",
            Self::OpenAi => "openai",
        }
    }

    pub fn default_model(self) -> Option<&'static str> {
        match self {
            Self::Jev => Some(crate::dreamer_decisions::DEFAULT_JEV_DECISION_MODEL),
            Self::OpenRouter | Self::OpenAi => None,
        }
    }
}

pub const JEV_KEY_ENV: &str = "JEV_API_KEY";
pub const OPENROUTER_KEY_ENV: &str = "OPENROUTER_API_KEY";
pub const OPENAI_KEY_ENV: &str = "OPENAI_API_KEY";

/// Every variable a run may read a key from; `scrub_key_env` takes them all out.
const KEY_ENVS: [&str; 3] = [JEV_KEY_ENV, OPENROUTER_KEY_ENV, OPENAI_KEY_ENV];

/// The decision key for `provider`: the file's, else its variable's (`key_env`). A leading
/// `Bearer ` is dropped, as a pasted header would have it.
pub fn read_decision_key(
    provider: DecisionProvider,
    file: Option<&Path>,
) -> Result<ApiKey, String> {
    let raw = match file {
        Some(path) => std::fs::read_to_string(path)
            .map_err(|e| format!("cannot read --decision-key-file {}: {e}", path.display()))?,
        None => std::env::var(provider.key_env()).map_err(|_| {
            format!(
                "no decision key: set {} or pass --decision-key-file",
                provider.key_env()
            )
        })?,
    };
    parse_decision_key(&raw).ok_or_else(|| "the decision key is empty or malformed".to_owned())
}

/// A decision key as pasted: a leading `Bearer ` is dropped, as a header would have it.
fn parse_decision_key(raw: &str) -> Option<ApiKey> {
    let trimmed = raw.trim();
    let bare = match trimmed.get(..7) {
        Some(prefix) if prefix.eq_ignore_ascii_case("bearer ") => &trimmed[7..],
        _ => trimmed,
    };
    ApiKey::parse(bare)
}

/// The file the local app keeps its decision key in, next to the model key: mode 0600, never
/// in the database, never read from the environment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecisionKeyFile(pub std::path::PathBuf);

impl DecisionKeyFile {
    pub fn read(&self) -> Option<ApiKey> {
        std::fs::read_to_string(&self.0)
            .ok()
            .and_then(|raw| parse_decision_key(&raw))
    }

    /// Saves `raw` as the key, readable by its owner alone; a malformed key is refused.
    pub fn save(&self, raw: &str) -> Result<(), String> {
        let key = parse_decision_key(raw).ok_or("the decision key is empty or malformed")?;
        // A temp file is created with mode 0600, and the rename keeps it.
        crate::artifacts::write_atomic(&self.0, key.expose().as_bytes())
            .map_err(|e| format!("cannot save the decision key: {e}"))
    }

    pub fn forget(&self) -> Result<(), String> {
        match std::fs::remove_file(&self.0) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("cannot remove the decision key: {e}")),
        }
    }
}

/// Takes every key variable out of this process's environment, so no child (git, here or in the
/// Curator agent) inherits one, whether or not this run read it.
///
/// # Safety
///
/// Only while no other thread runs: changing the environment races any thread reading it.
pub unsafe fn scrub_key_env() {
    for name in KEY_ENVS {
        // SAFETY: the caller guarantees this is the only thread.
        unsafe { std::env::remove_var(name) };
    }
}

/// A typed question, named; the order of a list is the order the OpenAI wire sends.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Question {
    pub name: &'static str,
    pub spec: QuestionSpec,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum QuestionSpec {
    /// A yes/no judgment: the model answers the probability of yes.
    Noul { instructions: &'static str },
    /// A graded judgment: the model answers a distribution over the ordered `criteria`.
    Score {
        instructions: &'static str,
        criteria: &'static [&'static str],
    },
}

/// One question's answer, read and checked.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    /// Probability of yes, in [0, 1].
    Noul(f64),
    /// Probability of each level, index-aligned with the question's criteria; sums to 1.
    Score(Vec<f64>),
}

/// Every question's answer, by name.
#[derive(Clone, Debug, PartialEq)]
pub struct Answers(BTreeMap<&'static str, Answer>);

impl Answers {
    /// The probability of yes to `name`; `None` when it is not a yes/no question asked.
    pub fn noul(&self, name: &str) -> Option<f64> {
        match self.0.get(name) {
            Some(Answer::Noul(p)) => Some(*p),
            _ => None,
        }
    }

    /// The level distribution answered to `name`; `None` when it is not a score question asked.
    pub fn score(&self, name: &str) -> Option<&[f64]> {
        match self.0.get(name) {
            Some(Answer::Score(levels)) => Some(levels),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct DecisionUsage {
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
}

/// An answered call.
#[derive(Clone, Debug, PartialEq)]
pub struct Answered {
    pub answers: Answers,
    pub usage: DecisionUsage,
    /// Reported cost, else token-priced on a first-party endpoint; `None` if unknown.
    pub cost_usd: Option<f64>,
    pub latency: Duration,
}

/// Why a call has no answer.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum DecisionFailure {
    /// A status other than 2xx, or no response at all (`status` `None`). `detail` is the
    /// provider's own error message, sanitized (`sanitized_detail`): it names what an endpoint
    /// or schema mismatch is, without the request's state or the key.
    #[error("{}", http_failure_text(*status, detail.as_deref()))]
    Http {
        status: Option<u16>,
        detail: Option<String>,
    },
    #[error("the decision model did not answer in time")]
    Timeout,
    #[error("the decision model's answer is malformed: {0}")]
    InvalidResponse(String),
    /// Several calls in a row failed for the endpoint's sake: the rest of the run goes without.
    #[error("the decision model failed too often in a row")]
    CircuitOpen,
}

impl DecisionFailure {
    /// The HTTP status a failed call answered, if it got that far.
    pub fn status(&self) -> Option<u16> {
        match self {
            Self::Http { status, .. } => *status,
            Self::Timeout | Self::InvalidResponse(_) | Self::CircuitOpen => None,
        }
    }

    /// The provider's sanitized error message, when it gave one.
    pub fn detail(&self) -> Option<&str> {
        match self {
            Self::Http { detail, .. } => detail.as_deref(),
            Self::Timeout | Self::InvalidResponse(_) | Self::CircuitOpen => None,
        }
    }

    /// The cloud's `DecisionFailure.reason`, as a triage keeps it.
    pub fn reason(&self) -> &'static str {
        match self {
            Self::Http { .. } => "http",
            Self::Timeout => "timeout",
            Self::InvalidResponse(_) => "invalid_response",
            Self::CircuitOpen => "circuit_open",
        }
    }

    /// A failure that says the endpoint is down, not that one answer was bad.
    fn is_transient(&self) -> bool {
        match self {
            Self::Timeout => true,
            Self::Http { status, .. } => status.is_none_or(|s| s == 429 || s >= 500),
            Self::InvalidResponse(_) | Self::CircuitOpen => false,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum DecisionSetupError {
    /// Carries no URL: one with credentials in it would print them.
    #[error("the decision endpoint is not an http(s) URL without credentials")]
    InvalidUrl,
    #[error("cannot build the HTTP client: {0}")]
    Client(String),
}

/// What a client is built from.
#[derive(Clone, Debug)]
pub struct DecisionSettings {
    pub provider: DecisionProvider,
    pub model: String,
    pub key: ApiKey,
    /// The provider's endpoint in place of its public one, as a stored key's base URL.
    pub base_url: Option<String>,
}

/// A decision model a run asks. Debug never prints the key.
#[derive(Debug)]
pub struct DecisionClient {
    provider: DecisionProvider,
    model: String,
    key: ApiKey,
    endpoint: Endpoint,
    http: reqwest::Client,
    breaker: Breaker,
    spend: Mutex<DecisionSpend>,
    /// Whether this run's first failure was told on stderr; the rest are in the artifacts.
    warned: AtomicBool,
}

/// What a run's decision calls cost so far.
#[derive(Clone, Copy, Debug, Default, PartialEq, Serialize)]
pub struct DecisionSpend {
    /// Calls sent, answered or not.
    pub calls: u64,
    pub answered: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    /// Of the answers with a known cost.
    pub cost_usd: f64,
}

impl DecisionClient {
    pub fn new(settings: DecisionSettings) -> Result<Self, DecisionSetupError> {
        let endpoint = endpoint(
            settings.provider,
            settings.base_url.as_deref(),
            &settings.model,
        );
        if !is_http_url(&endpoint.url) {
            return Err(DecisionSetupError::InvalidUrl);
        }
        let http = reqwest::Client::builder()
            .timeout(DECISION_TIMEOUT)
            .build()
            .map_err(|e| DecisionSetupError::Client(e.to_string()))?;
        Ok(Self {
            provider: settings.provider,
            model: settings.model,
            key: settings.key,
            endpoint,
            http,
            breaker: Breaker::default(),
            spend: Mutex::new(DecisionSpend::default()),
            warned: AtomicBool::new(false),
        })
    }

    pub fn provider(&self) -> DecisionProvider {
        self.provider
    }

    pub fn model(&self) -> &str {
        &self.model
    }

    pub fn spend(&self) -> DecisionSpend {
        *self.spend.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// One call: `questions` about `state`, answered with checked probabilities.
    pub async fn ask(
        &self,
        questions: &[Question],
        state: &impl Serialize,
    ) -> Result<Answered, DecisionFailure> {
        if self.breaker.is_open() {
            return Err(DecisionFailure::CircuitOpen);
        }
        let started = Instant::now();
        let state = serde_json::to_value(state)
            .map_err(|e| DecisionFailure::InvalidResponse(format!("unserializable state: {e}")))?;
        let body = request_body(self.endpoint.wire, &self.model, state, questions);
        let result = self.exchange(&body, questions).await;
        match &result {
            Ok(_) => self.breaker.succeeded(),
            Err(failure) if failure.is_transient() => self.breaker.failed(),
            Err(_) => {}
        }
        if let Err(failure) = &result {
            self.warn_once(failure);
        }
        let answered = result.map(|(answers, envelope)| Answered {
            answers,
            usage: DecisionUsage {
                input_tokens: envelope.usage.and_then(|u| u.input_tokens),
                output_tokens: envelope.usage.and_then(|u| u.output_tokens),
            },
            cost_usd: cost_usd(envelope.usage, self.endpoint.input_price_per_million),
            latency: started.elapsed(),
        });
        let mut spend = self.spend.lock().unwrap_or_else(|p| p.into_inner());
        spend.calls += 1;
        if let Ok(a) = &answered {
            spend.answered += 1;
            spend.input_tokens += a.usage.input_tokens.unwrap_or(0);
            spend.output_tokens += a.usage.output_tokens.unwrap_or(0);
            spend.cost_usd += a.cost_usd.unwrap_or(0.0);
        }
        answered
    }

    /// A run whose every call fails looks like one that asked nothing, so the first failure is
    /// told as it happens; every other one is in `triage.json` and `decision_scores.json`.
    fn warn_once(&self, failure: &DecisionFailure) {
        if self.warned.swap(true, Ordering::Relaxed) {
            return;
        }
        eprintln!(
            "\ndecision model {} {}: {failure}; later failures are recorded in triage.json and decision_scores.json",
            self.provider.name(),
            self.model,
        );
    }

    async fn exchange(
        &self,
        body: &Value,
        questions: &[Question],
    ) -> Result<(Answers, Envelope), DecisionFailure> {
        let response = self
            .http
            .post(&self.endpoint.url)
            .bearer_auth(self.key.expose())
            .json(body)
            .send()
            .await
            .map_err(|e| transport_failure(&e))?;
        let status = response.status();
        if !status.is_success() {
            // An unreadable error body still fails as HTTP: only its detail is lost.
            let body = response.bytes().await.unwrap_or_default();
            return Err(DecisionFailure::Http {
                status: Some(status.as_u16()),
                detail: error_message(&body).and_then(|m| sanitized_detail(m, &self.key)),
            });
        }
        let raw: Value = response.json().await.map_err(|e| match e.is_timeout() {
            true => DecisionFailure::Timeout,
            false => DecisionFailure::InvalidResponse("not JSON".into()),
        })?;
        let envelope: Envelope = serde_json::from_value(normalize(self.endpoint.wire, raw)?)
            .map_err(|e| DecisionFailure::InvalidResponse(e.to_string()))?;
        if envelope.usage.and_then(|u| u.cost).is_some_and(|c| c < 0.0) {
            return Err(DecisionFailure::InvalidResponse("negative cost".into()));
        }
        let answers = parse_answers(questions, &envelope.answers)?;
        Ok((answers, envelope))
    }
}

/// Transient failures in a row; at `BREAKER_TRIPS` every later call fails fast for the rest of
/// the run.
#[derive(Debug, Default)]
struct Breaker {
    failures_in_a_row: AtomicU32,
}

impl Breaker {
    fn is_open(&self) -> bool {
        self.failures_in_a_row.load(Ordering::Relaxed) >= BREAKER_TRIPS
    }

    fn failed(&self) {
        self.failures_in_a_row.fetch_add(1, Ordering::Relaxed);
    }

    /// Resets the count only while the breaker is closed: a call already in flight when it
    /// tripped must not reopen the endpoint for the rest of the run.
    fn succeeded(&self) {
        // An `Err` here is the tripped breaker staying tripped.
        let _ = self
            .failures_in_a_row
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| {
                (n < BREAKER_TRIPS).then_some(0)
            });
    }
}

/// One short call: a slow answer is worth less than going on without it.
const DECISION_TIMEOUT: Duration = Duration::from_secs(30);

/// Transient failures in a row after which a run stops asking: a dead endpoint would otherwise
/// cost every remaining piece a full timeout.
const BREAKER_TRIPS: u32 = 5;

/// Answers' probabilities are rounded; anything further from 1 is a broken answer.
const PROBABILITY_SUM_TOLERANCE: f64 = 0.01;

const TYPESAFE_ENDPOINT: &str = "https://api.typesafe.ai/v1/systemone";
const OPENROUTER_API: &str = "https://openrouter.ai/api";
const OPENAI_API: &str = "https://api.openai.com/v1";

/// Jev models TypeSafe bills at its standard input rate.
const LIST_PRICED_JEV_MODELS: [&str; 2] = ["jev-1.13.0", "jev-1.16.0"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Wire {
    SystemOne,
    OpenAi,
}

#[derive(Clone, Debug, PartialEq)]
struct Endpoint {
    url: String,
    wire: Wire,
    /// Published USD per million input tokens, when the answer reports no cost.
    input_price_per_million: Option<f64>,
}

/// Where and how `provider` is asked: `base_url` in place of its public endpoint.
fn endpoint(provider: DecisionProvider, base_url: Option<&str>, model: &str) -> Endpoint {
    match provider {
        // A Jev base is the whole decisions URL: TypeSafe and OpenRouter serve the format at
        // different paths.
        DecisionProvider::Jev => {
            let url = base_url.unwrap_or(TYPESAFE_ENDPOINT).to_owned();
            let listed = url == TYPESAFE_ENDPOINT && LIST_PRICED_JEV_MODELS.contains(&model);
            Endpoint {
                url,
                wire: Wire::SystemOne,
                input_price_per_million: listed.then_some(0.042),
            }
        }
        // https://openrouter.ai/api and https://openrouter.ai/api/v1 (a stored key's base) both
        // -> https://openrouter.ai/api/v1/decisions
        DecisionProvider::OpenRouter => {
            let base = trim_slash(base_url.unwrap_or(OPENROUTER_API));
            let root = base.strip_suffix("/v1").unwrap_or(base);
            Endpoint {
                url: format!("{root}/v1/decisions"),
                wire: Wire::SystemOne,
                // OpenRouter reports the cost of each answer.
                input_price_per_million: None,
            }
        }
        DecisionProvider::OpenAi => {
            let url = format!("{}/decisions", trim_slash(base_url.unwrap_or(OPENAI_API)));
            let listed = url == format!("{OPENAI_API}/decisions");
            Endpoint {
                url,
                wire: Wire::OpenAi,
                input_price_per_million: listed.then_some(0.1),
            }
        }
    }
}

fn trim_slash(url: &str) -> &str {
    url.trim_end_matches('/')
}

/// An http(s) URL with no credentials in it.
pub fn is_http_url(url: &str) -> bool {
    match reqwest::Url::parse(url) {
        Ok(u) => {
            matches!(u.scheme(), "http" | "https")
                && u.username().is_empty()
                && u.password().is_none()
        }
        Err(_) => false,
    }
}

fn system_one_question(spec: &QuestionSpec) -> Value {
    match spec {
        QuestionSpec::Noul { instructions } => {
            json!({"type": "noul", "instructions": instructions})
        }
        QuestionSpec::Score {
            instructions,
            criteria,
        } => json!({"type": "score", "instructions": instructions, "criteria": criteria}),
    }
}

/// The request body a wire takes for `questions` about `state`.
fn request_body(wire: Wire, model: &str, state: Value, questions: &[Question]) -> Value {
    match wire {
        Wire::SystemOne => {
            let questions: Map<String, Value> = questions
                .iter()
                .map(|q| (q.name.to_owned(), system_one_question(&q.spec)))
                .collect();
            json!({"model": model, "state": state, "questions": questions})
        }
        Wire::OpenAi => {
            let questions: Vec<Value> = questions
                .iter()
                .map(|q| match q.spec {
                    QuestionSpec::Score {
                        instructions,
                        criteria,
                    } => json!({
                        "type": "score",
                        "name": q.name,
                        "instructions": instructions,
                        "levels": criteria.iter().enumerate().map(|(level, description)| json!({
                            "label": level.to_string(),
                            "description": description,
                        })).collect::<Vec<_>>(),
                    }),
                    QuestionSpec::Noul { instructions } => json!({
                        "type": "predicate",
                        "name": q.name,
                        "instructions": instructions,
                    }),
                })
                .collect();
            json!({
                "model": model,
                "input": [{"role": "user", "content": [{"type": "input_json", "data": state}]}],
                "questions": questions,
            })
        }
    }
}

/// An answer in the System One shape: answers keyed by name, yes/no as `noul`, score levels
/// keyed by index. Anything unrecognised is passed through for the parse to reject; a name or
/// a level label given twice is rejected here, before keying would keep only the last.
fn normalize(wire: Wire, body: Value) -> Result<Value, DecisionFailure> {
    let Wire::OpenAi = wire else {
        return Ok(body);
    };
    let Value::Object(mut body) = body else {
        return Ok(body);
    };
    let Some(Value::Array(list)) = body.get("answers") else {
        return Ok(Value::Object(body));
    };
    let mut answers = Map::new();
    for answer in list {
        let (Value::Object(answer), Some(name)) =
            (answer, answer.get("name").and_then(Value::as_str))
        else {
            continue;
        };
        if answers.contains_key(name) {
            return Err(DecisionFailure::InvalidResponse(format!(
                "answer to {name:?} given twice"
            )));
        }
        let answer = openai_answer(answer.clone()).ok_or_else(|| {
            DecisionFailure::InvalidResponse(format!("answer to {name:?} repeats a level"))
        })?;
        answers.insert(name.to_owned(), answer);
    }
    body.insert("answers".into(), Value::Object(answers));
    Ok(Value::Object(body))
}

/// `None` when a score names a level twice.
fn openai_answer(mut answer: Map<String, Value>) -> Option<Value> {
    match answer.get("type").and_then(Value::as_str) {
        Some("predicate") => {
            let probability = answer.get("probability").cloned().unwrap_or(Value::Null);
            answer.insert("type".into(), "noul".into());
            answer.insert("noul".into(), probability);
        }
        Some("score") => {
            if let Some(Value::Array(levels)) = answer.get("probabilities") {
                let mut by_label = Map::new();
                for level in levels {
                    let Some(label) = level.get("label").and_then(Value::as_str) else {
                        continue;
                    };
                    let probability = level.get("probability").cloned().unwrap_or(Value::Null);
                    if by_label.insert(label.to_owned(), probability).is_some() {
                        return None;
                    }
                }
                answer.insert("probabilities".into(), Value::Object(by_label));
            }
        }
        _ => {}
    }
    Some(Value::Object(answer))
}

/// The response envelope, as the backend's `DecisionsResponseSchema`.
#[derive(Deserialize)]
struct Envelope {
    answers: Map<String, Value>,
    #[serde(default)]
    usage: Option<WireUsage>,
}

#[derive(Clone, Copy, Deserialize)]
struct WireUsage {
    #[serde(default)]
    input_tokens: Option<u64>,
    #[serde(default)]
    output_tokens: Option<u64>,
    #[serde(default)]
    cost: Option<f64>,
}

/// USD for one answer: the provider's reported cost wins, even 0; else input tokens at the
/// endpoint's published rate.
fn cost_usd(usage: Option<WireUsage>, input_price_per_million: Option<f64>) -> Option<f64> {
    let usage = usage?;
    usage.cost.or_else(|| {
        let tokens = usage.input_tokens?;
        Some(tokens as f64 * input_price_per_million? / 1_000_000.0)
    })
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum WireAnswer {
    Noul {
        noul: f64,
    },
    Score {
        probabilities: BTreeMap<String, f64>,
    },
}

fn parse_answers(
    questions: &[Question],
    answers: &Map<String, Value>,
) -> Result<Answers, DecisionFailure> {
    let mut parsed = BTreeMap::new();
    for q in questions {
        let answer = parse_answer(&q.spec, answers.get(q.name)).map_err(|problem| {
            DecisionFailure::InvalidResponse(format!("answer to {:?} {problem}", q.name))
        })?;
        parsed.insert(q.name, answer);
    }
    Ok(Answers(parsed))
}

fn parse_answer(spec: &QuestionSpec, raw: Option<&Value>) -> Result<Answer, String> {
    let wire = raw
        .and_then(|raw| WireAnswer::deserialize(raw).ok())
        .ok_or_else(|| "is missing or of no known type".to_owned())?;
    match (spec, wire) {
        (QuestionSpec::Noul { .. }, WireAnswer::Noul { noul }) if (0.0..=1.0).contains(&noul) => {
            Ok(Answer::Noul(noul))
        }
        (QuestionSpec::Noul { .. }, _) => Err("is not a yes/no probability".into()),
        (QuestionSpec::Score { criteria, .. }, WireAnswer::Score { probabilities }) => {
            if probabilities.values().any(|p| *p < 0.0) {
                return Err("is not a score".into());
            }
            let not_a_distribution =
                || format!("is not a distribution over {} levels", criteria.len());
            // An extra level would shift every level's meaning: refused, not dropped.
            if probabilities.len() != criteria.len() {
                return Err(not_a_distribution());
            }
            let levels: Vec<f64> = (0..criteria.len())
                .map(|level| {
                    probabilities
                        .get(&level.to_string())
                        .copied()
                        .unwrap_or(f64::NAN)
                })
                .collect();
            let sum: f64 = levels.iter().sum();
            // A missing level makes the sum NaN, which no range contains.
            let near_one = 1.0 - PROBABILITY_SUM_TOLERANCE..=1.0 + PROBABILITY_SUM_TOLERANCE;
            if !near_one.contains(&sum) {
                return Err(not_a_distribution());
            }
            Ok(Answer::Score(levels.into_iter().map(|p| p / sum).collect()))
        }
        (QuestionSpec::Score { .. }, _) => Err("is not a score".into()),
    }
}

fn transport_failure(e: &reqwest::Error) -> DecisionFailure {
    match e.is_timeout() {
        true => DecisionFailure::Timeout,
        // No body to read: what kind of transport error it was is the detail, without the URL.
        false => DecisionFailure::Http {
            status: None,
            detail: Some(transport_kind(e).to_owned()),
        },
    }
}

fn transport_kind(e: &reqwest::Error) -> &'static str {
    match () {
        _ if e.is_connect() => "connection failed",
        _ if e.is_request() => "request failed",
        _ if e.is_body() || e.is_decode() => "response body failed",
        _ => "transport failed",
    }
}

fn http_failure_text(status: Option<u16>, detail: Option<&str>) -> String {
    let status = status.map_or_else(|| "no response".to_owned(), |s| format!("HTTP {s}"));
    match detail {
        Some(detail) => format!("the decision model answered {status}: {detail}"),
        None => format!("the decision model answered {status}"),
    }
}

/// The provider's `{"error": {"message": ...}}`; nothing else of an error body is kept, since
/// some echo the request back.
fn error_message(body: &[u8]) -> Option<String> {
    #[derive(Deserialize)]
    struct ErrorBody {
        error: ErrorObject,
    }
    #[derive(Deserialize)]
    struct ErrorObject {
        message: String,
    }
    serde_json::from_slice::<ErrorBody>(body)
        .ok()
        .map(|b| b.error.message)
}

/// The longest detail kept, in characters.
const DETAIL_MAX_CHARS: usize = 200;

/// A key shorter than this is not searched for verbatim: it would redact ordinary words.
const LITERAL_KEY_MIN_CHARS: usize = 8;

const REDACTED: &str = "[redacted]";

/// An error message safe to print and keep: the key and anything shaped like a credential
/// redacted, whitespace collapsed, then cut to `DETAIL_MAX_CHARS` (redacting first, so a cut
/// never leaves part of a secret). The backend's `sanitizedDetail` does the same, on the same
/// fixture vectors.
fn sanitized_detail(message: String, key: &ApiKey) -> Option<String> {
    let key = key.expose();
    let message = match key.chars().count() >= LITERAL_KEY_MIN_CHARS {
        true => message.replace(key, REDACTED),
        false => message,
    };
    let redacted = redact_credentials(&message);
    let collapsed = redacted
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if collapsed.is_empty() {
        return None;
    }
    match collapsed.char_indices().nth(DETAIL_MAX_CHARS) {
        Some((cut, _)) => Some(format!("{}…", &collapsed[..cut])),
        None => Some(collapsed),
    }
}

/// Each word (a run of ASCII letters, digits, `-` and `_`) that reads as a credential, as
/// `[redacted]`: the word after `Bearer`, one starting `sk-`, or one with a long run mixing
/// letters and digits between its `-` and `_` (a token; a dated model id has only short ones).
fn redact_credentials(message: &str) -> String {
    let is_word = |c: char| c.is_ascii_alphanumeric() || c == '-' || c == '_';
    let mut out = String::with_capacity(message.len());
    let mut after_bearer = false;
    let mut rest = message;
    while let Some(start) = rest.find(is_word) {
        let gap = &rest[..start];
        let word_len = rest[start..]
            .find(|c| !is_word(c))
            .unwrap_or(rest.len() - start);
        let word = &rest[start..start + word_len];
        let bearer_token = after_bearer && !gap.is_empty() && gap.chars().all(char::is_whitespace);
        out.push_str(gap);
        match bearer_token || looks_like_a_credential(word) {
            true => out.push_str(REDACTED),
            false => out.push_str(word),
        }
        after_bearer = word.eq_ignore_ascii_case("bearer");
        rest = &rest[start + word_len..];
    }
    out.push_str(rest);
    out
}

fn looks_like_a_credential(word: &str) -> bool {
    let token = |part: &str| {
        part.len() >= 24
            && part.chars().any(|c| c.is_ascii_digit())
            && part.chars().any(|c| c.is_ascii_alphabetic())
    };
    (word.starts_with("sk-") && word.len() >= 12) || word.split(['-', '_']).any(token)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_provider_is_asked_at_its_endpoint_and_priced_only_on_a_first_party_one() {
        let cases = [
            (
                DecisionProvider::Jev,
                None,
                "jev-1.13.0",
                TYPESAFE_ENDPOINT,
                Some(0.042),
            ),
            (
                DecisionProvider::Jev,
                None,
                "jev-9",
                TYPESAFE_ENDPOINT,
                None,
            ),
            (
                DecisionProvider::OpenRouter,
                None,
                "typesafe/jev-1.14",
                "https://openrouter.ai/api/v1/decisions",
                None,
            ),
            (
                DecisionProvider::OpenRouter,
                Some("https://openrouter.ai/api/v1/"),
                "openai/gpt-6-luna-decisions",
                "https://openrouter.ai/api/v1/decisions",
                None,
            ),
            (
                DecisionProvider::OpenRouter,
                Some("https://eu.openrouter.ai/api/v1"),
                "openai/gpt-6-luna-decisions",
                "https://eu.openrouter.ai/api/v1/decisions",
                None,
            ),
            (
                DecisionProvider::OpenAi,
                None,
                "gpt-6-luna",
                "https://api.openai.com/v1/decisions",
                Some(0.1),
            ),
            (
                DecisionProvider::OpenAi,
                Some("https://proxy.example.com/v1/"),
                "gpt-6-luna",
                "https://proxy.example.com/v1/decisions",
                None,
            ),
        ];
        for (provider, base, model, url, price) in cases {
            let e = endpoint(provider, base, model);
            assert_eq!(
                (e.url.as_str(), e.input_price_per_million),
                (url, price),
                "{provider:?}"
            );
        }
    }

    #[test]
    fn the_reported_cost_wins_even_at_zero() {
        let usage = |cost| WireUsage {
            input_tokens: Some(1_000_000),
            output_tokens: None,
            cost,
        };
        assert_eq!(cost_usd(Some(usage(Some(0.0))), Some(0.1)), Some(0.0));
        assert_eq!(cost_usd(Some(usage(None)), Some(0.1)), Some(0.1));
        assert_eq!(cost_usd(Some(usage(None)), None), None);
        assert_eq!(cost_usd(None, Some(0.1)), None);
    }

    #[test]
    fn a_score_missing_a_level_or_off_one_is_malformed_and_one_close_to_one_is_renormalised() {
        let spec = QuestionSpec::Score {
            instructions: "",
            criteria: &["a", "b"],
        };
        let score = |p: Value| json!({"type": "score", "probabilities": p});
        assert!(parse_answer(&spec, Some(&score(json!({"0": 1.0})))).is_err());
        assert!(parse_answer(&spec, Some(&score(json!({"0": 0.5, "1": 0.6})))).is_err());
        let Ok(Answer::Score(levels)) =
            parse_answer(&spec, Some(&score(json!({"0": 0.5, "1": 0.505}))))
        else {
            panic!("a distribution within the tolerance is read");
        };
        assert!((levels.iter().sum::<f64>() - 1.0).abs() < 1e-12);
        let noul = QuestionSpec::Noul { instructions: "" };
        assert!(parse_answer(&noul, Some(&json!({"type": "noul", "noul": 1.2}))).is_err());
        assert!(parse_answer(&noul, Some(&score(json!({"0": 1.0})))).is_err());
    }

    #[test]
    fn a_score_needs_exactly_its_levels_and_a_sum_within_the_tolerance_inclusive() {
        let spec = QuestionSpec::Score {
            instructions: "",
            criteria: &["a", "b", "c", "d", "e"],
        };
        let score = |p: Value| json!({"type": "score", "probabilities": p});
        let at_the_bound = json!({"0": 0.33, "1": 0.33, "2": 0.33, "3": 0.0, "4": 0.0});
        assert!(parse_answer(&spec, Some(&score(at_the_bound))).is_ok());
        let extra = json!({"0": 1.0, "1": 0.0, "2": 0.0, "3": 0.0, "4": 0.0, "5": 0.0});
        assert!(parse_answer(&spec, Some(&score(extra))).is_err());
    }

    #[test]
    fn an_openai_answer_naming_a_question_or_a_level_twice_is_malformed() {
        let predicate =
            |p: f64| json!({"type": "predicate", "name": "sensitive", "probability": p});
        let twice = json!({"answers": [predicate(0.0), predicate(0.9)]});
        assert!(matches!(
            normalize(Wire::OpenAi, twice),
            Err(DecisionFailure::InvalidResponse(_))
        ));
        let level = |label: &str, p: f64| json!({"label": label, "probability": p});
        let repeated_level = json!({"answers": [{
            "type": "score",
            "name": "quality",
            "probabilities": [level("0", 0.5), level("0", 0.0), level("1", 0.5)],
        }]});
        assert!(matches!(
            normalize(Wire::OpenAi, repeated_level),
            Err(DecisionFailure::InvalidResponse(_))
        ));
        let once = json!({"answers": [predicate(0.2)]});
        assert_eq!(
            normalize(Wire::OpenAi, once).unwrap()["answers"]["sensitive"]["noul"],
            json!(0.2)
        );
    }

    #[test]
    fn a_detail_is_cut_by_characters_not_bytes() {
        let key = ApiKey::parse("k").unwrap();
        let detail = sanitized_detail("ł".repeat(DETAIL_MAX_CHARS + 1), &key).unwrap();
        assert_eq!(detail, format!("{}…", "ł".repeat(DETAIL_MAX_CHARS)));
        assert_eq!(sanitized_detail(" \n\t ".into(), &key), None);
    }

    #[test]
    fn a_success_resets_the_breaker_only_while_it_is_closed() {
        let breaker = Breaker::default();
        for _ in 0..BREAKER_TRIPS - 1 {
            breaker.failed();
        }
        breaker.succeeded();
        assert!(!breaker.is_open());
        for _ in 0..BREAKER_TRIPS {
            breaker.failed();
        }
        assert!(breaker.is_open());
        // A call that was in flight when the breaker tripped answers late.
        breaker.succeeded();
        assert!(breaker.is_open());
    }
}
