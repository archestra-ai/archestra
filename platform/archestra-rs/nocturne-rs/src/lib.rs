//! Thin NAPI adapter over `nocturne_core`. JSON strings in and out keep the TS↔Rust contract on
//! the core's serde types; the host keeps the run's state and the Curator's receipts
//! between calls.
//! Errors and panics cross the boundary as a `{ code, message }` JSON body.

use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

use napi::bindgen_prelude::{Buffer, Float32Array};
use napi_derive::napi;
use nocturne_core::decisions::{self, ReviewKey, ScoreSettle, TriageRequest, TriageSettle};
use nocturne_core::eligibility::TeamFloor;
use nocturne_core::feedback::{self, Label};
use nocturne_core::guidance::{self, GuidanceRequest, LoadRequest};
use nocturne_core::history::{self, HistoryRequest};
use nocturne_core::host_tools::{self, ToolRequest};
use nocturne_core::lanes::LaneError;
use nocturne_core::outcome;
use nocturne_core::pending::{self, PendingRequest};
use nocturne_core::person::PersonAlias;
use nocturne_core::plan::{PlanRequest, plan};
use nocturne_core::policy::PolicyDraft;
use nocturne_core::run::{self, RunError};
use nocturne_core::sink::{ContentHash, PersonalPath, RepoPath};
use nocturne_core::{
    AgentScope, CanonicalRepo, MinerCheckpoint, NextIds, NocturneError, Part, PromptLabels, Record,
    Session, Thresholds, TriagePolicy,
};
use serde::Serialize;
use serde::de::DeserializeOwned;

mod wire;

use wire::{
    AnswersOutcome, AnswersRequest, ApplyEditsOutcome, ApplyEditsRequest, CanonicalRepoRequest,
    CheckoutIndexRequest, DecisionsRequest, ErrorCode, RunProposalsRequest, ScopeEvidenceRequest,
    ScoreAskRequest, SeenRequest, SessionPiece, WireError,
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
        Self {
            code: ErrorCode::Lanes,
            message: error.to_string(),
        }
    }
}

impl From<RunError> for WireError {
    fn from(error: RunError) -> Self {
        match error {
            RunError::Lanes(error) => error.into(),
            RunError::Core(error) => error.into(),
            RunError::Invalid(message) => Self::invalid_input(message),
        }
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
/// Maximum serialized `SessionPiece[]` JSON bytes returned across NAPI so a single
/// dense transcript cannot exhaust a 2 GiB Node worker heap.
const MAX_EXTRACTED_PIECES_JSON_BYTES: usize = 128 * 1024 * 1024;

/// The `SessionPiece[]` JSON of a gzipped Claude Code session file (`<id>.jsonl.gz`), streamed
/// line-by-line without materializing the uncompressed JSONL and cut at its compactions: each
/// piece is a session of its own, the first with the session's id, piece `n` after it with
/// `<id>-c<n>`.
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
        let json = to_json(&SessionPiece::all(&session))?;
        if json.len() > MAX_EXTRACTED_PIECES_JSON_BYTES {
            return Err(WireError::invalid_input(format!(
                "extracted session pieces exceeded {MAX_EXTRACTED_PIECES_JSON_BYTES} bytes"
            )));
        }
        Ok(json)
    })
}

/// The `EntryNames` JSON of an `EntryNaming` JSON: the ids of a re-mined record's entries.
#[napi]
pub fn name_entries(naming_json: String) -> napi::Result<String> {
    guarded(|| {
        to_json(&nocturne_core::name_entries(&parse(
            &naming_json,
            "naming",
        )?))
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

/// The Miner's `asked`th answer to the prompt of `part_json` of `session_json` as `MinerAnswer`
/// JSON: `"ask_again"`, or settled as `{ "record": Record }` or `{ "skip": reason }`. A fresh review of a piece that had a record passes that
/// record's `next_ids` as `id_floor_json` (`{ "task", "problem" }`), so no id is given twice.
#[napi]
pub fn miner_answer(
    asked: u32,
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
        to_json(&nocturne_core::miner_answer(
            asked,
            &answer,
            prev.as_ref(),
            floor.unwrap_or_default(),
            PromptLabels::of(&session, part),
        )?)
    })
}

/// A run after one step, each part as JSON: the `Run` to save at a checkpoint (none before the
/// first), the attempt's memo to pass to the next step, and the `Command[]` to carry out.
#[napi(object)]
pub struct RunStep {
    pub run: Option<String>,
    pub memo: String,
    pub commands: String,
}

/// One step of a run: what the host did (`Event` JSON), on the `Run` JSON it holds and the
/// memo of the step before, both left out at the attempt's start. With an `embedded` event,
/// `vectors` holds the values of its items, end to end.
#[napi]
pub fn run_advance(
    event_json: String,
    run_json: Option<String>,
    memo_json: Option<String>,
    vectors: Option<Float32Array>,
) -> napi::Result<RunStep> {
    guarded(|| {
        let mut event: run::Event = parse(&event_json, "run event")?;
        if let run::Event::Embedded { values, .. } = &mut event {
            *values = vectors.as_deref().unwrap_or_default().to_vec();
        }
        let step = run::advance(
            parse_optional(run_json.as_deref(), "run")?,
            parse_optional(memo_json.as_deref(), "run memo")?.unwrap_or_default(),
            event,
        )?;
        Ok(RunStep {
            run: step.run.as_ref().map(to_json).transpose()?,
            memo: to_json(&step.memo)?,
            commands: to_json(&step.commands)?,
        })
    })
}

/// The `Plan` JSON of a `PlanRequest` JSON: the scopes the Curator goes through, pinned.
/// `team_people` is `Thresholds::team_people`: the hosted team floor.
#[napi]
pub fn curator_plan(request_json: String, team_people: u32) -> napi::Result<String> {
    guarded(|| {
        let request: PlanRequest = parse(&request_json, "plan request")?;
        let plan = plan(request, TeamFloor::hosted(team_people))
            .map_err(|e| WireError::invalid_input(e.to_string()))?;
        to_json(&plan)
    })
}

/// What still stands of a restored scope's `ScopeFeedback` JSON, given every `Label` JSON.
#[napi]
pub fn standing_feedback(labels_json: String, held_json: String) -> napi::Result<String> {
    guarded(|| {
        let labels: Vec<Label> = parse(&labels_json, "labels")?;
        to_json(&feedback::standing(
            &labels,
            parse(&held_json, "scope feedback")?,
        ))
    })
}

/// The `ScopeEvidence` JSON of a `ScopeEvidenceRequest` JSON: the files the scope's agent reads.
#[napi]
pub fn scope_evidence(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: ScopeEvidenceRequest = parse(&request_json, "evidence request")?;
        to_json(&request.run.scope_evidence(request.since, request.insights))
    })
}

/// The `string[]` JSON of a `SeenRequest` JSON: what a finished run keeps of the entries seen.
#[napi]
pub fn run_seen(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: SeenRequest = parse(&request_json, "seen request")?;
        to_json(&run::seen_after(request.prior, &request.own))
    })
}

/// The `CuratorRunProposal[]` JSON by person of a `RunProposalsRequest` JSON: what each person's
/// own scope is told the run already proposed.
#[napi]
pub fn run_proposals(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: RunProposalsRequest = parse(&request_json, "run proposals request")?;
        let told = request.people.iter().map(|(owner, repos)| {
            let told = outcome::run_proposals(&request.stored, owner, repos);
            (owner, told)
        });
        to_json(&told.collect::<BTreeMap<_, _>>())
    })
}

/// The `PendingSettled` JSON of a `PendingRequest` JSON: which of a scope's insights their open
/// proposals still answer, and which of those the scope's agent is told of.
#[napi]
pub fn settle_pending(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: PendingRequest = parse(&request_json, "pending request")?;
        to_json(&pending::settle(&request))
    })
}

/// The `History` JSON of a `HistoryRequest` JSON: the scope's earlier proposals people decided
/// on, as files its agent reads.
#[napi]
pub fn history(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: HistoryRequest = parse(&request_json, "history request")?;
        to_json(&history::history(request))
    })
}

/// The `Guidance` JSON of a `GuidanceRequest` JSON: how often the repository's sessions loaded
/// each of its rule files and skills.
#[napi]
pub fn guidance(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: GuidanceRequest = parse(&request_json, "guidance request")?;
        to_json(&guidance::guidance(&request))
    })
}

/// The `RunInsight[]` JSON of a `LoadRequest` JSON: the rule sections sessions had no use for.
#[napi]
pub fn load_insights(request_json: String, team_people: u32) -> napi::Result<String> {
    guarded(|| {
        let request: LoadRequest = parse(&request_json, "load request")?;
        to_json(&guidance::load_insights(
            &request,
            TeamFloor::hosted(team_people),
        ))
    })
}

/// A policy's text with the rules of a `PolicyDraft` JSON before its own.
#[napi]
pub fn policy_with_rules(policy: String, draft_json: String) -> napi::Result<String> {
    guarded(|| {
        let draft: PolicyDraft = parse(&draft_json, "policy draft")?;
        Ok(draft.applied_to(&policy))
    })
}

/// A rationale as a brief quotes it: one line, cut short.
#[napi]
pub fn excerpt(text: String) -> napi::Result<String> {
    guarded(|| Ok(outcome::excerpt(&text)))
}

/// The `Decision[]` JSON of a `DecisionsRequest` JSON: what an ended scope publishes.
#[napi]
pub fn curator_decisions(request_json: String) -> napi::Result<String> {
    guarded(|| {
        let request: DecisionsRequest = parse(&request_json, "decisions request")?;
        to_json(&outcome::decisions(
            &request.run,
            &request.scope,
            &request.scores,
        ))
    })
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

/// `ScopeEnd[]` JSON to `CuratorEnd` JSON: how a run ends once its Curator's scopes have.
#[napi]
pub fn curator_end(scopes_json: String) -> napi::Result<String> {
    guarded(|| {
        let scopes: Vec<outcome::ScopeEnd> = parse(&scopes_json, "scopes")?;
        to_json(&outcome::curator_end(&scopes))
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

/// One step of a Curator tool call: `ToolRequest` JSON to `ToolStep` JSON, the answer with the
/// receipt to keep, or the facts to find and ask again with. `team_people` is
/// `Thresholds::team_people`: the hosted team floor.
#[napi]
pub fn curator_tool(request_json: String, team_people: u32) -> napi::Result<String> {
    guarded(|| {
        let request: ToolRequest = parse(&request_json, "curator tool request")?;
        to_json(&host_tools::step(&request, TeamFloor::hosted(team_people)))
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
