//! Thin NAPI adapter over `dreamer_core`. JSON strings in and out keep the TS↔Rust contract on
//! the core's serde types; the host keeps the Grouper's and the Curator's states between calls.
//! Errors and panics cross the boundary as a `{ code, message }` JSON body.

use std::any::Any;
use std::panic::{AssertUnwindSafe, catch_unwind};

use dreamer_core::{
    ClaudeCode, CuratorInput, CuratorState, DreamerError, EntryOrigin, GrouperInput, GrouperState,
    Part, Record, Session, SessionSource, Thresholds,
};
use napi::bindgen_prelude::Buffer;
use napi_derive::napi;
use serde::Serialize;
use serde::de::DeserializeOwned;

struct BoundaryError {
    code: &'static str,
    message: String,
}

impl BoundaryError {
    fn internal(message: String) -> Self {
        Self {
            code: "ARCHESTRA_INTERNAL",
            message,
        }
    }
}

impl From<DreamerError> for BoundaryError {
    fn from(error: DreamerError) -> Self {
        let code = match &error {
            DreamerError::NoJson(_) => "ARCHESTRA_DREAMER_NO_JSON",
            DreamerError::UnknownCall(_) => "ARCHESTRA_DREAMER_UNKNOWN_CALL",
            DreamerError::NotFinished => "ARCHESTRA_DREAMER_NOT_FINISHED",
        };
        Self {
            code,
            message: error.to_string(),
        }
    }
}

impl From<BoundaryError> for napi::Error {
    fn from(error: BoundaryError) -> Self {
        let body = serde_json::json!({ "code": error.code, "message": error.message });
        napi::Error::new(napi::Status::GenericFailure, body.to_string())
    }
}

fn parse<T: DeserializeOwned>(json: &str, what: &str) -> Result<T, BoundaryError> {
    serde_json::from_str(json).map_err(|e| BoundaryError {
        code: "ARCHESTRA_DREAMER_INVALID_INPUT",
        message: format!("invalid {what} JSON: {e}"),
    })
}

fn parse_optional<T: DeserializeOwned>(
    json: Option<&str>,
    what: &str,
) -> Result<Option<T>, BoundaryError> {
    json.map(|j| parse(j, what)).transpose()
}

fn to_json(value: &impl Serialize) -> Result<String, BoundaryError> {
    serde_json::to_string(value).map_err(|e| BoundaryError::internal(e.to_string()))
}

/// The `Session` JSON of a Claude Code session file (`<id>.jsonl`). Lines that cannot be read
/// are left out.
#[napi]
pub fn read_claude_code_session(id: String, file: Buffer) -> napi::Result<String> {
    guarded(|| to_json(&ClaudeCode.read(&id, &file)))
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

/// The `Part[]` JSON to review a `Session` JSON in; `[]` when the session is too short.
/// `thresholds_json` is a `Thresholds` JSON; a field left out keeps its default.
#[napi]
pub fn miner_parts(session_json: String, thresholds_json: Option<String>) -> napi::Result<String> {
    guarded(|| {
        let session: Session = parse(&session_json, "session")?;
        let thresholds: Option<Thresholds> =
            parse_optional(thresholds_json.as_deref(), "thresholds")?;
        to_json(&dreamer_core::parts_with(
            &session,
            &thresholds.unwrap_or_default(),
        ))
    })
}

/// The `Thresholds` JSON of the pipeline's own numbers.
#[napi]
pub fn default_thresholds() -> napi::Result<String> {
    guarded(|| to_json(&Thresholds::default()))
}

/// The Miner's prompt for one `Part` of a `Session`; `prev_record_json` is the `Record` of the
/// last accepted review, if any.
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
        Ok(dreamer_core::miner_prompt(&session, part, prev.as_ref()))
    })
}

/// The Miner's answer as `{ "record": Record }` or `{ "skip": reason }` JSON.
#[napi]
pub fn parse_miner_answer(
    answer: String,
    prev_record_json: Option<String>,
) -> napi::Result<String> {
    guarded(|| {
        let prev: Option<Record> = parse_optional(prev_record_json.as_deref(), "record")?;
        to_json(&dreamer_core::parse_miner_answer(&answer, prev.as_ref())?)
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

/// A `GrouperState` JSON from a `GrouperInput` JSON.
#[napi]
pub fn grouper_start(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: GrouperInput = parse(&input_json, "grouper input")?;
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

/// The `Insight[]` JSON of a Grouper that is done.
#[napi]
pub fn grouper_finish(state_json: String) -> napi::Result<String> {
    guarded(|| {
        let state: GrouperState = parse(&state_json, "grouper state")?;
        to_json(&state.finish()?)
    })
}

/// A `CuratorState` JSON from a `CuratorInput` JSON.
#[napi]
pub fn curator_start(input_json: String) -> napi::Result<String> {
    guarded(|| {
        let input: CuratorInput = parse(&input_json, "curator input")?;
        to_json(&CuratorState::new(input))
    })
}

/// The `Call[]` JSON the Curator waits for; they can run at the same time. `[]` when it is done.
#[napi]
pub fn curator_next_calls(state_json: String) -> napi::Result<String> {
    guarded(|| {
        let state: CuratorState = parse(&state_json, "curator state")?;
        to_json(&state.next_calls())
    })
}

/// The `CuratorState` JSON after the answer to one call.
#[napi]
pub fn curator_apply(state_json: String, call_id: String, answer: String) -> napi::Result<String> {
    guarded(|| {
        let mut state: CuratorState = parse(&state_json, "curator state")?;
        state.apply(&call_id, &answer)?;
        to_json(&state)
    })
}

/// The `{ proposals, no_change }` JSON of a Curator that is done.
#[napi]
pub fn curator_finish(state_json: String) -> napi::Result<String> {
    guarded(|| {
        let state: CuratorState = parse(&state_json, "curator state")?;
        to_json(&state.finish()?)
    })
}

/// The system prompt of every model call.
#[napi]
pub fn system_prompt() -> String {
    dreamer_core::SYSTEM.to_owned()
}

/// A short hash of the prompts and the numbers of the pipeline.
#[napi]
pub fn pipeline_version() -> String {
    dreamer_core::PIPELINE_VERSION.to_owned()
}

fn guarded(f: impl FnOnce() -> Result<String, BoundaryError>) -> napi::Result<String> {
    match catch_unwind(AssertUnwindSafe(f)) {
        Ok(result) => result.map_err(napi::Error::from),
        Err(payload) => Err(BoundaryError::internal(format!(
            "rust panic: {}",
            panic_payload_message(payload.as_ref())
        ))
        .into()),
    }
}

fn panic_payload_message(payload: &(dyn Any + Send)) -> &str {
    if let Some(s) = payload.downcast_ref::<&'static str>() {
        return s;
    }
    if let Some(s) = payload.downcast_ref::<String>() {
        return s.as_str();
    }
    "unknown panic payload"
}
