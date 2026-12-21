//! Thin NAPI adapter over `nocturne_core`. JSON strings in and out keep the TS↔Rust contract on
//! the core's serde types; the host keeps the Grouper's state and the Curator's sink ledger
//! between calls.
//! Errors and panics cross the boundary as a `{ code, message }` JSON body.

use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::bindgen_prelude::{Buffer, Float32Array};
use napi_derive::napi;
use nocturne_core::corpus::{Corpus, CorpusError};
use nocturne_core::decisions::{self, ReviewKey, ScoreSettle, TriageRequest, TriageSettle};
use nocturne_core::eligibility::TeamFloor;
use nocturne_core::evidence::EvidenceInput;
use nocturne_core::grouper::{ConsolidateInsight, GrouperLaneOutput};
use nocturne_core::host::{self, SinkReceipt};
use nocturne_core::lanes::{LaneError, LanePlan};
use nocturne_core::later_edit::{self, BlameCheck};
use nocturne_core::partition::PartitionError;
use nocturne_core::person::PersonAlias;
use nocturne_core::sink::{ContentHash, Grounding, PersonalPath, RepoPath, SinkLedger};
use nocturne_core::weight::{WeightConfig, WeightError, WeightInputs};
use nocturne_core::{
    AgentScope, CanonicalRepo, EntryOrigin, GrouperLaneInput, GrouperState, MinerCheckpoint,
    NextIds, NocturneError, Part, PromptLabels, Record, Session, Thresholds, TriagePolicy,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

mod wire;

use wire::{
    AnswersOutcome, AnswersRequest, ApplyEditsOutcome, ApplyEditsRequest, CanonicalRepoRequest,
    CheckoutBasePathRequest, CheckoutIndexRequest, CorpusAnswer, CorpusRequest, EligibilityRequest,
    ErrorCode, LanesRequest, ScoreAskRequest, SinkResolveOutcome, SinkResolveRequest,
    SinkSubmitAnswer, SinkSubmitOutcome, SinkSubmitRequest, WeighAnswer, WireError,
};

impl WireError {
    fn internal(message: String) -> Self {
        Self {
            code: ErrorCode::Internal,
            message,
        }
    }

    fn invalid_input(message: String) -> Self {
        Self {
            code: ErrorCode::InvalidInput,
            message,
        }
    }
}

impl From<NocturneError> for WireError {
    fn from(error: NocturneError) -> Self {
        let code = match &error {
            NocturneError::NoJson(_) => ErrorCode::NoJson,
            NocturneError::UnknownCall(_) => ErrorCode::UnknownCall,
            NocturneError::NotFinished => ErrorCode::NotFinished,
        };
        Self {
            code,
            message: error.to_string(),
        }
    }
}

impl From<LaneError> for WireError {
    fn from(error: LaneError) -> Self {
        let code = match &error {
            LaneError::Partition {
                source: PartitionError::Oversized(_),
                ..
            } => ErrorCode::LaneTooLarge,
            LaneError::DuplicateEntry(_)
            | LaneError::DuplicateInsight(_)
            | LaneError::Partition { .. }
            | LaneError::UnknownLane(_)
            | LaneError::MissingLane(_)
            | LaneError::Reconcile(_) => ErrorCode::Lanes,
        };
        Self {
            code,
            message: error.to_string(),
        }
    }
}

impl From<CorpusError> for WireError {
    fn from(error: CorpusError) -> Self {
        Self::invalid_input(error.to_string())
    }
}

impl From<WeightError> for WireError {
    fn from(error: WeightError) -> Self {
        Self::invalid_input(error.to_string())
    }
}

impl From<WireError> for napi::Error {
    fn from(error: WireError) -> Self {
        let body = serde_json::to_string(&error).unwrap_or_else(|e| e.to_string());
        napi::Error::new(napi::Status::GenericFailure, body)
    }
}

fn parse<T: DeserializeOwned>(json: &str, what: &str) -> Result<T, WireError> {
    serde_json::from_str(json)
        .map_err(|e| WireError::invalid_input(format!("invalid {what} JSON: {e}")))
}

fn parse_optional<T: DeserializeOwned>(
    json: Option<&str>,
    what: &str,
) -> Result<Option<T>, WireError> {
    json.map(|j| parse(j, what)).transpose()
}

fn to_json(value: &impl Serialize) -> Result<String, WireError> {
    serde_json::to_string(value).map_err(|e| WireError::internal(e.to_string()))
}

/// Maximum uncompressed transcript bytes streamed by `read_claude_code_gzip_pieces`
/// when the caller omits a limit (matches `SESSION_FILE_SIZE_MAX` in the backend).
const DEFAULT_MAX_UNCOMPRESSED_BYTES: u64 = 900 * 1024 * 1024;
/// Maximum serialized `Session[]` JSON bytes returned across NAPI so a single
/// dense transcript cannot exhaust a 2 GiB Node worker heap.
const MAX_EXTRACTED_PIECES_JSON_BYTES: usize = 128 * 1024 * 1024;

/// The `Session` JSON of a Claude Code session file (`<id>.jsonl`). Lines that cannot be read
/// are left out.
#[napi]
pub fn read_claude_code_session(id: String, file: Buffer) -> napi::Result<String> {
    guarded(|| to_json(&Session::read_claude_code(&id, &file)))
}

/// The `Session[]` JSON of a gzipped Claude Code session file (`<id>.jsonl.gz`), streamed
/// line-by-line and cut at its compactions without materializing the uncompressed JSONL.
#[napi]
pub fn read_claude_code_gzip_pieces(
    id: String,
    gzip: Buffer,
    max_uncompressed_bytes: Option<f64>,
) -> napi::Result<String> {
    guarded(|| {
        let limit = match max_uncompressed_bytes {
            Some(v) if v.is_finite() && v >= 1.0 && v <= DEFAULT_MAX_UNCOMPRESSED_BYTES as f64 => {
                v as u64
            }
            Some(_) => {
                return Err(WireError::invalid_input(format!(
                    "max_uncompressed_bytes must be between 1 and {DEFAULT_MAX_UNCOMPRESSED_BYTES}"
                )));
            }
            None => DEFAULT_MAX_UNCOMPRESSED_BYTES,
        };
        let session = Session::read_claude_code_gzip(&id, &gzip, limit)
            .map_err(|e| WireError::invalid_input(e.to_string()))?;
        let json = to_json(&session.pieces())?;
        if json.len() > MAX_EXTRACTED_PIECES_JSON_BYTES {
            return Err(WireError::invalid_input(format!(
                "extracted session pieces exceeded {MAX_EXTRACTED_PIECES_JSON_BYTES} bytes"
            )));
        }
        Ok(json)
    })
}

/// The `Session[]` JSON of a `Session` JSON cut at its compactions: each piece is a session of
/// its own, the first with the session's id, piece `n` after it with `<id>-c<n>`.
#[napi]
pub fn session_pieces(session_json: String) -> napi::Result<String> {
    guarded(|| {
        let session: Session = parse(&session_json, "session")?;
        to_json(&session.pieces())
    })
}

/// The `MinerPlan` JSON of a `Session` JSON (one piece) from its last `MinerCheckpoint` JSON:
/// `up_to_date`, `too_short`, or `continue`/`fresh` with the `part` to review and the
/// `checkpoint` to store with the record. `thresholds_json` is a `Thresholds` JSON; a field
/// left out keeps its default. `triage` is a `TriagePolicy`, `"off"` or `"active"`; left out, off.
#[napi]
pub fn miner_plan(
    session_json: String,
    thresholds_json: Option<String>,
    checkpoint_json: Option<String>,
    triage: Option<String>,
) -> napi::Result<String> {
    guarded(|| {
        let session: Session = parse(&session_json, "session")?;
        let thresholds: Option<Thresholds> =
            parse_optional(thresholds_json.as_deref(), "thresholds")?;
        let last: Option<MinerCheckpoint> =
            parse_optional(checkpoint_json.as_deref(), "miner checkpoint")?;
        let triage: TriagePolicy = match triage {
            None => TriagePolicy::Off,
            Some(policy) => serde_json::from_value(serde_json::Value::String(policy))
                .map_err(|e| WireError::invalid_input(format!("invalid triage policy: {e}")))?,
        };
        to_json(&nocturne_core::plan_review(
            &session,
            &thresholds.unwrap_or_default(),
            last.as_ref(),
            triage,
        ))
    })
}

/// The `Thresholds` JSON of the pipeline's own numbers.
#[napi]
pub fn default_thresholds() -> napi::Result<String> {
    guarded(|| to_json(&Thresholds::default()))
}

/// The Miner's `Prompt` JSON (`{ "system", "user" }`) for one `Part` of a `Session`;
/// `prev_record_json` is the `Record` of the last accepted review, if any.
#[napi]
pub fn miner_prompt(
    session_json: String,
    part_json: String,
    prev_record_json: Option<String>,
) -> napi::Result<String> {
    guarded(|| {
        let session: Session = parse(&session_json, "session")?;
        let part: Part = parse(&part_json, "part")?;
        let prev: Option<Record> = parse_optional(prev_record_json.as_deref(), "record")?;
        to_json(&nocturne_core::miner_prompt(&session, part, prev.as_ref()))
    })
}

/// The Miner's answer to the prompt of `part_json` of `session_json` as `{ "record": Record }`
/// or `{ "skip": reason }` JSON. A fresh review of a piece that had a record passes that
/// record's `next_ids` as `id_floor_json` (`{ "task", "problem" }`), so no id is given twice.
#[napi]
pub fn parse_miner_answer(
    answer: String,
    session_json: String,
    part_json: String,
    prev_record_json: Option<String>,
    id_floor_json: Option<String>,
) -> napi::Result<String> {
    guarded(|| {
        let session: Session = parse(&session_json, "session")?;
        let part: Part = parse(&part_json, "part")?;
        let prev: Option<Record> = parse_optional(prev_record_json.as_deref(), "record")?;
        let floor: Option<NextIds> = parse_optional(id_floor_json.as_deref(), "id floor")?;
        to_json(&nocturne_core::parse_miner_answer(
            &answer,
            prev.as_ref(),
            floor.unwrap_or_default(),
            PromptLabels::of(&session, part),
        )?)
    })
}

/// The `Entry[]` JSON of a `Record`, with an `EntryOrigin` JSON.
#[napi]
pub fn record_entries(record_json: String, origin_json: String) -> napi::Result<String> {
    guarded(|| {
        let record: Record = parse(&record_json, "record")?;
        let origin: EntryOrigin = parse(&origin_json, "entry origin")?;
        to_json(&record.entries(&origin))
    })
}

/// `LanesRequest` JSON to `LanesOutcome` JSON: the run's `LanePlan`, or, on the first pass only,
/// the texts to embed when a repository's pool does not fit one call. On the final pass,
/// `vectors` holds the values of the request's packed vectors, end to end.
#[napi]
pub fn lanes_plan(input_json: String, vectors: Option<Float32Array>) -> napi::Result<String> {
    guarded(|| {
        let LanesRequest {
            mut input,
            embeddings,
        } = parse(&input_json, "lanes input")?;
        input.embeddings = embeddings.unpack(vectors.as_deref().unwrap_or_default())?;
        to_json(&nocturne_core::lanes::plan_lanes(input)?)
    })
}

/// The run's `GroupedInsight[]` JSON from the `LanePlan` JSON and every lane's
/// `GrouperLaneOutput` (from `grouperFinish`): a problem stays in the first lane's insight by
/// lane id. Insights of no lane are left out: they are unchanged.
#[napi]
pub fn lanes_reconcile(
    plan_json: String,
    outputs_json: String,
    thresholds_json: Option<String>,
) -> napi::Result<String> {
    guarded(|| {
        let plan: LanePlan = parse(&plan_json, "lane plan")?;
        let outputs: Vec<GrouperLaneOutput> = parse(&outputs_json, "grouper lane outputs")?;
        let thresholds: Option<Thresholds> =
            parse_optional(thresholds_json.as_deref(), "thresholds")?;
        to_json(&nocturne_core::grouper::merge(
            &plan,
            outputs,
            &thresholds.unwrap_or_default(),
        )?)
    })
}

/// A `GrouperState` JSON for one lane from a `GrouperLaneInput` JSON.
#[napi]
pub fn grouper_start(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: GrouperLaneInput = parse(&input_json, "grouper lane input")?;
        to_json(&GrouperState::new(input))
    })
}

/// The Grouper's next `Call` JSON, or `null` when it is done.
#[napi]
pub fn grouper_next_call(state_json: String) -> napi::Result<String> {
    guarded(|| {
        let state: GrouperState = parse(&state_json, "grouper state")?;
        to_json(&state.next_call())
    })
}

/// The `GrouperState` JSON after the answer to one call.
#[napi]
pub fn grouper_apply(state_json: String, call_id: String, answer: String) -> napi::Result<String> {
    guarded(|| {
        let mut state: GrouperState = parse(&state_json, "grouper state")?;
        state.apply(&call_id, &answer)?;
        to_json(&state)
    })
}

/// The `GrouperLaneOutput` JSON of a lane that is done.
#[napi]
pub fn grouper_finish(state_json: String) -> napi::Result<String> {
    guarded(|| {
        let state: GrouperState = parse(&state_json, "grouper state")?;
        to_json(&state.finish()?)
    })
}

#[napi]
pub fn prepare_lanes(
    plan: String,
    entries: String,
    insights: String,
    thresholds: String,
) -> napi::Result<String> {
    guarded(|| {
        let entries: Vec<nocturne_core::Entry> = parse(&entries, "entries")?;
        let active: Vec<nocturne_core::grouper::LaneInsight> = parse(&insights, "active insights")?;
        let inputs = nocturne_core::pipeline::prepare_lanes(
            &parse(&plan, "lane plan")?,
            entries.iter(),
            &active,
            parse(&thresholds, "thresholds")?,
        );
        let mut lanes = std::collections::BTreeMap::new();
        for input in inputs {
            lanes.insert(input.lane.0.clone(), to_json(&GrouperState::new(input))?);
        }
        to_json(&lanes)
    })
}

#[napi]
pub fn after_lanes(
    previous: String,
    changes: String,
    new_ids: Vec<String>,
) -> napi::Result<String> {
    guarded(|| {
        let ids = new_ids.into_iter().map(nocturne_core::partition::InsightId);
        let active = nocturne_core::pipeline::after_lanes(
            parse(&previous, "active insights")?,
            parse(&changes, "group changes")?,
            ids,
        )
        .map_err(|e| WireError::invalid_input(e.to_string()))?;
        to_json(&active)
    })
}

#[napi]
pub fn grouper_concurrency() -> u32 {
    nocturne_core::pipeline::GROUPER_CONCURRENCY as u32
}

/// One transition, with opaque executor payloads kept out of the wire format.
#[napi]
pub fn advance_run(command_json: String, event_json: String) -> napi::Result<String> {
    guarded(|| {
        let command: nocturne_core::run::RunCommand = parse(&command_json, "run command")?;
        let event = parse(&event_json, "run event")?;
        to_json(
            &command
                .advance(event)
                .map_err(|e| WireError::invalid_input(e.to_owned()))?,
        )
    })
}

#[napi]
pub fn finish_curation(scopes_json: String) -> napi::Result<String> {
    guarded(|| {
        let scopes: Vec<nocturne_core::pipeline::ScopeStatus> =
            parse(&scopes_json, "curator scope outcomes")?;
        to_json(&nocturne_core::pipeline::finish_curation(&scopes))
    })
}

#[napi]
pub fn check_submission(state_json: String) -> napi::Result<String> {
    guarded(|| {
        let state: nocturne_core::pipeline::Submission = parse(&state_json, "submission")?;
        to_json(&state.advance())
    })
}

#[napi]
pub fn review_piece(session_json: String, state_json: String) -> napi::Result<String> {
    guarded(|| {
        let session: Session = parse(&session_json, "session")?;
        let state: nocturne_core::pipeline::ReviewState = parse(&state_json, "review state")?;
        to_json(&state.advance(&session))
    })
}

#[napi]
pub fn miner_concurrency() -> u32 {
    nocturne_core::pipeline::MINER_CONCURRENCY as u32
}

#[napi]
pub fn after_triage(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: nocturne_core::pipeline::TriagedReview = parse(&input_json, "triaged review")?;
        to_json(&request.advance())
    })
}

#[napi]
pub fn miner_rejected(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let attempt: nocturne_core::pipeline::MinerAttempt = parse(&input_json, "miner attempt")?;
        to_json(&attempt.advance())
    })
}

#[napi]
pub fn bind_target(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: host::TargetBinding = parse(&input_json, "scope target")?;
        match input.bind() {
            Ok(target) => to_json(&target),
            Err(reason) => to_json(&reason.reason()),
        }
    })
}

#[napi]
pub fn assign_names(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let names: nocturne_core::history::EntryNames = parse(&input_json, "entry names")?;
        to_json(&names.assign())
    })
}
#[napi]
pub fn partition_sample(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: nocturne_core::history::History = parse(&input_json, "entry history")?;
        to_json(&input.partition())
    })
}
#[napi]
pub fn remember_entries(previous: String, standing: String) -> napi::Result<String> {
    guarded(|| {
        to_json(&nocturne_core::history::remember(
            parse(&previous, "seen entries")?,
            parse(&standing, "live entries")?,
        ))
    })
}

#[napi]
pub fn run_limits() -> napi::Result<String> {
    guarded(|| to_json(&nocturne_core::run::RunLimits::default()))
}
#[napi]
pub fn landed_excerpt(text: String) -> String {
    nocturne_core::feedback::excerpt(&text)
}
#[napi]
pub fn plan_feedback(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let source: nocturne_core::feedback::FeedbackSource = parse(&input_json, "scope feedback")?;
        to_json(&source.plan())
    })
}
#[napi]
pub fn scope_ledger(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: nocturne_core::sink::LedgerRequest = parse(&input_json, "scope ledger")?;
        to_json(&request.apply())
    })
}

#[napi]
pub fn window_insights(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: nocturne_core::curation::EvidenceWindow = parse(&input_json, "evidence window")?;
        to_json(&input.select())
    })
}

#[napi]
pub fn plan_scopes(input_json: String, team_people: u32) -> napi::Result<String> {
    guarded(|| {
        let input: nocturne_core::curation::ScopeRequest = parse(&input_json, "scope inputs")?;
        let corpus = Corpus::build(input.pieces, input.now, input.window)?;
        to_json(&nocturne_core::curation::plan_scopes(
            &corpus,
            input.now,
            &input.insights,
            TeamFloor::hosted(team_people),
            |_| true,
        )?)
    })
}

#[napi]
pub fn plan_candidate(input_json: String, team_people: u32) -> napi::Result<String> {
    guarded(|| {
        let candidate: nocturne_core::pipeline::Candidate =
            parse(&input_json, "curator candidate")?;
        to_json(&candidate.plan(TeamFloor::hosted(team_people), &WeightConfig::default())?)
    })
}

#[napi]
pub fn same_intent(left: String, right: String) -> napi::Result<bool> {
    guarded(|| {
        Ok(nocturne_core::pipeline::same_intent(
            &parse(&left, "left intent")?,
            &parse(&right, "right intent")?,
        ))
    })
}

#[napi]
pub fn group_rejected(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let attempt: nocturne_core::pipeline::GroupAttempt = parse(&input_json, "group attempt")?;
        to_json(&attempt.advance())
    })
}

/// Preserve ids only for entries that still have their original content.
#[napi]
pub fn assign_entries(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: nocturne_core::identity::AssignEntries = parse(&input_json, "entry identities")?;
        to_json(
            &input
                .assign()
                .map_err(|e| WireError::invalid_input(e.to_string()))?,
        )
    })
}

/// Plan model calls across split lanes, in deterministic repository order.
#[napi]
pub fn plan_consolidation(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let plan: nocturne_core::pipeline::Consolidation = parse(&input_json, "consolidation")?;
        to_json(&plan.calls())
    })
}

#[napi]
pub fn finish_consolidation(insights_json: String, merges_json: String) -> napi::Result<String> {
    guarded(|| {
        to_json(&nocturne_core::pipeline::consolidate(
            parse(&insights_json, "insights")?,
            parse(&merges_json, "merges")?,
        ))
    })
}

#[napi]
pub fn order_brief(json: String) -> napi::Result<String> {
    guarded(|| {
        let mut items: Vec<nocturne_core::evidence::WeightedInsight> = parse(&json, "brief")?;
        nocturne_core::evidence::order_brief(&mut items);
        to_json(&items)
    })
}

#[napi]
pub fn render_evidence_index(json: String) -> napi::Result<String> {
    guarded(|| {
        let items: Vec<nocturne_core::evidence::WeightedInsight> = parse(&json, "brief")?;
        Ok(nocturne_core::evidence::render_index(&items))
    })
}

/// The post-lane consolidation `Call` JSON for a `ConsolidateInsight[]` JSON, or `null` when
/// nothing can be consolidated.
#[napi]
pub fn grouper_consolidate_call(insights_json: String) -> napi::Result<String> {
    guarded(|| {
        let insights: Vec<ConsolidateInsight> = parse(&insights_json, "consolidate insights")?;
        to_json(&nocturne_core::grouper::consolidate_call(&insights))
    })
}

/// The validated `ConsolidateMerge[]` JSON parsed from the model's answer to
/// `grouper_consolidate_call`.
#[napi]
pub fn grouper_consolidate_apply(insights_json: String, answer: String) -> napi::Result<String> {
    guarded(|| {
        let insights: Vec<ConsolidateInsight> = parse(&insights_json, "consolidate insights")?;
        to_json(&nocturne_core::grouper::parse_consolidate_answer(
            &insights, &answer,
        )?)
    })
}

/// `CorpusRequest` JSON to `CorpusAnswer[]` JSON: the corpus of the window, one answer per
/// query, in order.
#[napi]
pub fn corpus_evaluate(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: CorpusRequest = parse(&input_json, "corpus input")?;
        let corpus = Corpus::build(input.pieces, input.now, input.window)?;
        let answers: Vec<CorpusAnswer> = input
            .queries
            .into_iter()
            .map(|q| CorpusAnswer {
                stats: corpus.stats(&q.scope),
                support: corpus.support(&q.scope, &q.citations),
                frictions: corpus.frictions(&q.scope, &q.citations),
            })
            .collect();
        to_json(&answers)
    })
}

/// `WeighAnswer` JSON of a `WeightInputs` JSON: `w(I)` and its token budget `B`.
#[napi]
pub fn weigh(inputs_json: String, config_json: Option<String>) -> napi::Result<String> {
    guarded(|| {
        let inputs: WeightInputs = parse(&inputs_json, "weight inputs")?;
        let config = weight_config(config_json.as_deref())?;
        let weight = nocturne_core::weight::weight(&inputs, &config)?;
        to_json(&WeighAnswer {
            weight,
            budget_tokens: config.budget(weight),
        })
    })
}

/// The `Eligibility` JSON of an `EligibilityRequest` JSON.
#[napi]
pub fn eligibility(input_json: String, config_json: Option<String>) -> napi::Result<String> {
    guarded(|| {
        let input: EligibilityRequest = parse(&input_json, "eligibility input")?;
        let config = weight_config(config_json.as_deref())?;
        to_json(&nocturne_core::eligibility::eligibility(
            &input.into(),
            &config,
        ))
    })
}

/// A `WeightConfig` JSON, checked; left out: the pipeline's own.
fn weight_config(json: Option<&str>) -> Result<WeightConfig, WireError> {
    let config: WeightConfig = parse_optional(json, "weight config")?.unwrap_or_default();
    config.validate()?;
    Ok(config)
}

/// The `DecisionSpec` JSON: the numbers of the Nocturne's decisions a host reads.
#[napi]
pub fn decision_spec() -> napi::Result<String> {
    guarded(|| to_json(&decisions::DECISION_SPEC))
}

/// `AnswersRequest` JSON to `AnswersOutcome` JSON: a decision model's answers, read against
/// the questions asked into typed answers, or why they are malformed.
#[napi]
pub fn parse_decision_answers(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: AnswersRequest = parse(&request_json, "decision answers")?;
        to_json(
            &match decisions::parse_answers(&request.questions, &request.answers) {
                Ok(answers) => AnswersOutcome::Answers(answers),
                Err(e) => AnswersOutcome::Malformed(e.to_string()),
            },
        )
    })
}

/// `TriageRequest` JSON to `TriagePlan` JSON: the piece's triage when it needs no call, else
/// the call to make.
#[napi]
pub fn triage_plan(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: TriageRequest = parse(&request_json, "triage request")?;
        to_json(&decisions::plan_triage(request))
    })
}

/// `TriageSettle` JSON to `PieceTriage` JSON: what a planned triage call decides.
#[napi]
pub fn triage_settle(settle_json: String) -> napi::Result<String> {
    guarded(|| {
        let settle: TriageSettle = parse(&settle_json, "triage settle")?;
        to_json(&decisions::settle_triage(settle))
    })
}

/// `ScoreAskRequest` JSON to `ScoreAsk` JSON: the call that scores a routed proposal.
#[napi]
pub fn score_ask(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: ScoreAskRequest = parse(&request_json, "score request")?;
        to_json(&decisions::score_ask(&request.routed, &request.insights))
    })
}

/// `ScoreSettle` JSON to the `DecisionScore` JSON a proposal's body keeps.
#[napi]
pub fn score_settle(settle_json: String) -> napi::Result<String> {
    guarded(|| {
        let settle: ScoreSettle = parse(&settle_json, "score settle")?;
        let score =
            decisions::settle_score(settle).map_err(|e| WireError::invalid_input(e.to_string()))?;
        to_json(&score)
    })
}

/// The positions of a `ReviewKey[]` JSON in the review order the proposals are listed in.
#[napi]
pub fn review_order(keys_json: String) -> napi::Result<Vec<u32>> {
    guarded(|| {
        let keys: Vec<ReviewKey<String>> = parse(&keys_json, "review keys")?;
        let mut order: Vec<usize> = (0..keys.len()).collect();
        order.sort_by(|&a, &b| decisions::review_order(&keys[a], &keys[b]));
        order
            .into_iter()
            .map(|i| u32::try_from(i).map_err(|e| WireError::invalid_input(e.to_string())))
            .collect()
    })
}

/// `raw` trimmed as the sink takes a path: a `~/` path in a person's home when `personal`, else a
/// repo-relative path; `null` when it is not one.
#[napi]
pub fn sink_path(raw: String, personal: bool) -> Option<String> {
    match personal {
        true => PersonalPath::parse(&raw).map(String::from),
        false => RepoPath::parse(&raw).map(String::from),
    }
}

/// An empty `SinkLedger` JSON, for the first draft of a batch.
#[napi]
pub fn sink_ledger_new() -> napi::Result<String> {
    guarded(|| to_json(&SinkLedger::default()))
}

/// `resolve_target`: `SinkResolveRequest` JSON to `SinkResolveOutcome` JSON: a file target's
/// `resolved`, a handoff target's `resolved_scope`, or the abstention.
#[napi]
pub fn sink_resolve(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: SinkResolveRequest = parse(&input_json, "sink resolve input")?;
        let floor = TeamFloor::hosted(input.team_people);
        let outcome = match host::resolve(
            &input.target,
            &input.citations,
            &input.ledger,
            &input.context,
            floor,
        ) {
            Ok(SinkReceipt::File { resolved, .. }) => SinkResolveOutcome::Resolved(resolved),
            Ok(SinkReceipt::Scope(scope)) => SinkResolveOutcome::ResolvedScope(scope),
            Err(reason) => SinkResolveOutcome::Abstain(reason),
        };
        to_json(&outcome)
    })
}

/// `submit_proposal`: `SinkSubmitRequest` JSON to `SinkSubmitAnswer` JSON, the routed draft
/// with the ledger that now holds its edits, or the rejection with the ledger unchanged.
/// Fingerprints are SHA-256.
#[napi]
pub fn sink_submit(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let mut input: SinkSubmitRequest = parse(&input_json, "sink submit input")?;
        let floor = TeamFloor::hosted(input.team_people);
        let (outcome, later_edit) = match host::submit(
            &input.draft,
            &input.receipt,
            &mut input.ledger,
            &input.context,
            floor,
        ) {
            Ok((routed, plan)) => (SinkSubmitOutcome::Routed(Box::new(routed)), plan),
            Err(rejected) => (SinkSubmitOutcome::Rejected(rejected), None),
        };
        to_json(&SinkSubmitAnswer {
            outcome,
            ledger: input.ledger,
            later_edit,
        })
    })
}

/// `BlameCheck` JSON to `null`, or the `Rejected` JSON of a line edited after the evidence: what
/// blame said of a routed draft's `later_edit` lines.
#[napi]
pub fn later_edit_check(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: BlameCheck = parse(&input_json, "later edit check input")?;
        to_json(&later_edit::check(&input).err())
    })
}

/// `CheckoutIndexRequest` JSON to `CheckoutIndex` JSON: the scope's checkout index from its
/// tracked files.
#[napi]
pub fn checkout_index(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: CheckoutIndexRequest = parse(&input_json, "checkout index input")?;
        to_json(&nocturne_core::checkout::index(input.repo, &input.files))
    })
}

/// The tracked file a repo target's base is, for the host to freeze before `sinkResolve`:
/// `CheckoutBasePathRequest` JSON to its `RepoPath` JSON, or `null`.
#[napi]
pub fn checkout_base_path(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: CheckoutBasePathRequest = parse(&input_json, "checkout base path input")?;
        to_json(&nocturne_core::checkout::base_path(
            &input.checkout,
            &input.target,
        ))
    })
}

/// The grounding values of a draft (`Grounding[]` JSON) the host looks up in the repository,
/// normalized as the sink compares them: `Lookup[]` JSON, `pattern` for `git grep -E`.
#[napi]
pub fn grounding_lookups(grounding_json: String) -> napi::Result<String> {
    guarded(|| {
        let grounding: Vec<Grounding> = parse(&grounding_json, "grounding")?;
        to_json(&nocturne_core::checkout::lookups(&grounding))
    })
}

/// The Curator's evidence files and index: an `EvidenceInput` JSON (`{ insights, pieces }`) to
/// `{ files: [{ path, text, lines }], index: InsightIndexFacts[] }`, `path` relative to the
/// evidence root. Deterministic: the same input renders the same bytes.
#[napi]
pub fn evidence_files(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: EvidenceInput = parse(&input_json, "evidence input")?;
        to_json(&nocturne_core::evidence::evidence(input))
    })
}

/// The system prompt `nocturne-curator-agent` gets for a scope: `"repo"` or `"personal"`.
#[napi]
pub fn curator_agent_system_prompt(scope: String) -> napi::Result<String> {
    guarded(|| {
        let scope: AgentScope = parse(&serde_json::Value::String(scope).to_string(), "scope")?;
        Ok(nocturne_core::curator_agent_system_prompt(scope))
    })
}

/// `CanonicalRepoRequest` JSON to the `CanonicalRepo` JSON it names, or `null`: a raw git
/// remote parsed, or a stored canonical value checked to be one exactly.
#[napi]
pub fn canonical_repo(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: CanonicalRepoRequest = parse(&input_json, "canonical repo input")?;
        let repo = match input {
            CanonicalRepoRequest::Remote(raw) => nocturne_core::canonical_repo(&raw),
            CanonicalRepoRequest::Canonical(value) => CanonicalRepo::try_from(value).ok(),
        };
        to_json(&repo)
    })
}

/// `ApplyEditsRequest` JSON to `ApplyEditsOutcome` JSON: the file with the edits applied as
/// their fit counted them, or why they cannot all be.
#[napi]
pub fn apply_edits(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: ApplyEditsRequest = parse(&input_json, "apply edits input")?;
        let applied = match input.limit {
            Some(limit) => nocturne_core::fit::apply_within(&input.file, &input.edits, limit),
            None => nocturne_core::fit::apply(&input.file, &input.edits),
        };
        to_json(&match applied {
            Ok(applied) => ApplyEditsOutcome::Applied(applied),
            Err(rejection) => ApplyEditsOutcome::Rejected(rejection),
        })
    })
}

/// A frozen target's hash: the SHA-256 of `text`, lowercase hex (not JSON).
#[napi]
pub fn frozen_target_hash(text: String) -> String {
    ContentHash::of_text(&text).0
}

/// The `PersonAlias` JSON of a user id: how others read the person.
#[napi]
pub fn person_alias(user_id: String) -> napi::Result<String> {
    guarded(|| to_json(&PersonAlias::of(&user_id)))
}

/// A short hash of the prompts and the numbers of the pipeline.
#[napi]
pub fn pipeline_version() -> String {
    nocturne_core::PIPELINE_VERSION.to_owned()
}

/// The Miner's part of the pipeline version: records and checkpoints of another one are
/// reviewed again from scratch.
#[napi]
pub fn miner_version() -> String {
    nocturne_core::MINER_VERSION.to_owned()
}

fn guarded<T>(f: impl FnOnce() -> Result<T, WireError>) -> napi::Result<T> {
    catch_unwind(AssertUnwindSafe(f))
        .unwrap_or_else(|payload| {
            let message = payload
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| payload.downcast_ref::<String>().map(String::as_str))
                .unwrap_or("unknown panic payload");
            Err(WireError::internal(format!("rust panic: {message}")))
        })
        .map_err(napi::Error::from)
}
