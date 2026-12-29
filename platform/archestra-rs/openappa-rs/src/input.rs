use crate::lines::Presenter;
use crate::{
    errors::invalid_input,
    operations::{YellArguments, proposed, required_arguments},
};
use appa_runtime::api::ExecuteRemedyPlanArgs;
use appa_runtime_api::{DeclaredArguments, LabelSpelling, OpenCalls, SpawnKind, SpawnNaming};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, value::RawValue};

/// Route resolved from the proxy-stamped trajectory and the session row, plus
/// the original call's retry text recovered from that call's stored context.
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct OfferOwner {
    pub organization_id: String,
    pub session_id: String,
    pub parent_id: Option<String>,
    pub root: String,
    pub tool: Option<String>,
    pub spelling: Option<String>,
    /// Client spelling of the dispatch tool (`run_tool`) used for this call.
    /// Retries use the same tool.
    pub dispatch: Option<String>,
}

#[derive(Clone, Debug, Hash, PartialEq, Eq, Serialize, Deserialize)]
#[serde(transparent)]
pub struct OfferId(pub String);

/// The current trajectory the proxy stamps on a remedy. Not a client claim.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct TrajectoryStamp {
    pub(crate) v: u8,
    pub(crate) session_id: String,
    #[serde(default)]
    pub(crate) parent_id: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum RulingInput {
    Approve,
    Deny,
}

/// Request payload to execute a remedy by offer ID.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct OfferInput {
    pub(crate) organization_id: String,
    /// Authenticated spender, recorded on a caller-bound receipt. Absent for an
    /// anonymous organization token; never compared to an offer owner.
    #[serde(default)]
    pub(crate) caller_id: Option<String>,
    pub(crate) trajectory: TrajectoryStamp,
    /// Who presents the remedy, as the host authenticated the request.
    pub(crate) presenter: Presenter,
    /// Client tool call ID for binding durable remedy receipts.
    #[serde(default)]
    pub(crate) tool_call_id: Option<String>,
    pub(crate) arguments: Box<RawValue>,
    pub(crate) execution_mode: ExecutionMode,
    /// Original argument JSON string before execution metadata stripping.
    pub(crate) original_arguments: String,
    pub(crate) presentation: PresentationInput,
    #[serde(default)]
    pub(crate) ruling: Option<RulingInput>,
    /// Explains why the host did not prompt for human review.
    /// Used when the target call would fail even if approved.
    /// Recorded as the remedy result.
    #[serde(default)]
    pub(crate) precheck_refusal: Option<String>,
    /// As on [`Input`]: a remedy's consults are recorded like any dispatch's.
    #[serde(default)]
    pub(crate) withhold_consult_content: bool,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ExecutionMode {
    Tracked,
    Untracked,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct YellReceiver {
    port: u16,
    token: String,
}

impl YellReceiver {
    /// The host's capture listener as a DSN: the capability token is the key the
    /// reporter sends in its header, and the project number is a fixed placeholder.
    pub(crate) fn dsn(&self) -> napi::Result<String> {
        if self.port == 0
            || self.token.len() != 64
            || !self.token.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return Err(invalid_input("invalid host yell receiver"));
        }
        Ok(format!("http://{}@127.0.0.1:{}/1", self.token, self.port))
    }
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Input {
    /// Host-only loopback capture endpoint; never part of model tool arguments.
    #[serde(default)]
    pub(crate) yell_receiver: Option<YellReceiver>,
    /// Host-only: the session, as `openappa_sessions` names it, that a yell's `session_id`
    /// resolved to after the host checked the caller may read it.
    #[serde(default)]
    pub(crate) yell_subject: Option<String>,
    pub(crate) organization_id: String,
    #[serde(default)]
    pub(crate) caller_id: Option<String>,
    /// The host's agent the request came through. Only names who a dispatch's
    /// consult rows are filed under; no decision reads it.
    #[serde(default)]
    pub(crate) agent_id: Option<String>,
    pub(crate) session_id: String,
    #[serde(default)]
    pub(crate) parent_id: Option<String>,
    /// The email of the user the session acts for, on every event: whichever event
    /// opens the session names it as the session principal. A session opened
    /// without one never gains one.
    #[serde(default)]
    pub(crate) principal: Option<String>,
    /// The session this one forks. Set on a new session whose history traces
    /// to an earlier session by the same caller. Its first event opens a root
    /// initialized from that session's state. Mutually exclusive with `parent_id`.
    #[serde(default)]
    pub(crate) fork_of: Option<String>,
    /// Sessions of the same caller whose context the history carries outside this
    /// session's own fork line. Their current labels join this session before any event.
    #[serde(default)]
    pub(crate) imports: Vec<String>,
    /// Who presents the event, as the host authenticated the request.
    pub(crate) presenter: Presenter,
    pub(crate) event: HookEventKind,
    #[serde(default)]
    pub(crate) operation_id: Option<String>,
    #[serde(default)]
    pub(crate) tool_call_id: Option<String>,
    #[serde(default)]
    pub(crate) tool: Option<String>,
    #[serde(default)]
    pub(crate) arguments: Option<Box<RawValue>>,
    /// The semantic input before a gateway strips transport-only execution
    /// metadata. Durable remedy receipts fingerprint this whole value.
    #[serde(default)]
    pub(crate) original_arguments: Option<Box<RawValue>>,
    #[serde(default)]
    pub(crate) spawn: bool,
    #[serde(default)]
    pub(crate) fan_out_spawn: bool,
    #[serde(default)]
    pub(crate) fan_out_keyed: bool,
    #[serde(default)]
    pub(crate) fan_out_child: bool,
    #[serde(default)]
    pub(crate) settle_fan_out: bool,
    #[serde(default)]
    pub(crate) output: Option<String>,
    /// Fully scoped child trajectory on a parent-side SpawnResult.
    #[serde(default)]
    pub(crate) spawned_id: Option<String>,
    /// Raw spawn-call id, not `call:<id>`. A ChildEnd retains it so the parent
    /// can bind a returned value without a carrier. A child's first event uses
    /// it to load the sealed binding on the parent's `call:<id>` receipt.
    #[serde(default)]
    pub(crate) spawn_call_id: Option<String>,
    /// Client-native child identity a ChildEnd answers, retained likewise.
    #[serde(default)]
    pub(crate) child_native_id: Option<String>,
    /// Verified background task identity on `settle_call`, matched against the
    /// parent's durable `async_launched` processed-result receipt when a
    /// completed Workflow started zero subagent sessions.
    #[serde(default)]
    pub(crate) verified_task_id: Option<String>,
    #[serde(default)]
    pub(crate) outcome: Option<ExecutionOutcome>,
    #[serde(skip_deserializing, default)]
    pub(crate) owner_root: Option<String>,
    #[serde(default)]
    pub(crate) spelling: Option<String>,
    #[serde(default)]
    pub(crate) dispatch: Option<String>,
    #[serde(default)]
    pub(crate) presentation: Option<PresentationInput>,
    #[serde(default)]
    pub(crate) ruling: Option<RulingInput>,
    #[serde(default)]
    pub(crate) precheck_refusal: Option<String>,
    /// The host's Log Content mode is Metadata only: this dispatch's consult
    /// rows keep no content.
    #[serde(default)]
    pub(crate) withhold_consult_content: bool,
    /// On a stop: the raw tool-call ids whose results the stopping request
    /// carried. Present, the stop is held while a call it would close is not
    /// answered; absent, it closes every such call as unreported.
    #[serde(default)]
    pub(crate) answered_call_ids: Option<Vec<String>>,
    /// On a spawn's tool call: the return the host declares for its subagent, applied by
    /// the runtime within this one hook when the spawn is held for it.
    #[serde(default)]
    pub(crate) declares: Option<DeclaredReturn>,
    /// On a declaring spawn's tool call: true when the model explicitly specified an inline
    /// return contract on this spawn call itself, clearing any unspent ahead declaration so
    /// the inline contract wins over an earlier prospective declaration.
    #[serde(default)]
    pub(crate) clears_ahead: bool,
    /// On a spawn's tool call: `named` when the host hands the child a signed marker carrying
    /// this call's id, so the child presents the spawn's binding and the spawn may wait for its
    /// child beside other named spawns. Absent is `unnamed`.
    #[serde(default)]
    pub(crate) spawn_naming: SpawnNaming,
}

/// The children a call starts, as the runtime reads them: a fan-out group, one subagent
/// named as the host says its child names it, or none.
pub(crate) fn spawn_kind(
    spawn: bool,
    naming: SpawnNaming,
    fan_out_spawn: bool,
) -> Option<SpawnKind> {
    match (spawn, fan_out_spawn) {
        (false, _) => None,
        (true, true) => Some(SpawnKind::FanOut),
        (true, false) => Some(SpawnKind::Single(naming)),
    }
}

/// The return a spawn declares for its subagent: the lowest label the parent accepts from
/// it, in the policy's `delta` spelling, and for an attested return the schema it matches;
/// no return at all; or a return the parent decides on once the subagent has stopped.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
#[serde(try_from = "DeclaredReturnRecord", into = "DeclaredReturnRecord")]
pub(crate) enum DeclaredReturn {
    Floor {
        label: LabelSpelling,
        return_schema: Option<Map<String, Value>>,
    },
    NoReturn,
    Deferred,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct DeclaredReturnRecord {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    label: Option<LabelSpelling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    return_schema: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    no_return: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    deferred: bool,
}

impl TryFrom<DeclaredReturnRecord> for DeclaredReturn {
    type Error = &'static str;

    fn try_from(record: DeclaredReturnRecord) -> Result<Self, Self::Error> {
        match record {
            DeclaredReturnRecord {
                label: None,
                return_schema: None,
                no_return: false,
                deferred: true,
            } => Ok(DeclaredReturn::Deferred),
            DeclaredReturnRecord { deferred: true, .. } => {
                Err("a deferred return takes no `label`, `return_schema`, or `no_return`")
            }
            DeclaredReturnRecord {
                label: None,
                return_schema: None,
                no_return: true,
                deferred: false,
            } => Ok(DeclaredReturn::NoReturn),
            DeclaredReturnRecord {
                no_return: true, ..
            } => Err("a no-return declaration takes no `label` and no `return_schema`"),
            DeclaredReturnRecord {
                label: Some(label),
                return_schema,
                no_return: false,
                deferred: false,
            } => Ok(DeclaredReturn::Floor {
                label,
                return_schema,
            }),
            DeclaredReturnRecord { label: None, .. } => {
                Err("a declared return names its `label`, is `no_return`, or is `deferred`")
            }
        }
    }
}

impl From<DeclaredReturn> for DeclaredReturnRecord {
    fn from(declared: DeclaredReturn) -> Self {
        match declared {
            DeclaredReturn::Floor {
                label,
                return_schema,
            } => DeclaredReturnRecord {
                label: Some(label),
                return_schema,
                no_return: false,
                deferred: false,
            },
            DeclaredReturn::NoReturn => DeclaredReturnRecord {
                label: None,
                return_schema: None,
                no_return: true,
                deferred: false,
            },
            DeclaredReturn::Deferred => DeclaredReturnRecord {
                label: None,
                return_schema: None,
                no_return: false,
                deferred: true,
            },
        }
    }
}

/// Maximum recursion depth when translating JSON Schema closed-object markers
/// before `appa_engine::shape::ReturnShape::compile` enforces its own depth cap (8).
const MAX_RETURN_SCHEMA_CANONICALIZE_DEPTH: usize = 16;

/// Translates JSON Schema's explicit closed-object marker (`additionalProperties: false`
/// on `type: "object"` nodes) into `appa_engine::shape::ReturnShape`'s canonical dialect.
///
/// Every object node in `ReturnShape` is unconditionally closed (`validate_object` rejects
/// any undeclared property), and `ReturnShape::compile` rejects the `additionalProperties`
/// keyword altogether (`OBJECT_KEYWORDS = ["type", "description", "properties", "required"]`).
/// Stripping `additionalProperties: false` on object nodes honors closed JSON Schema objects,
/// while leaving `additionalProperties: true` or schema-valued `additionalProperties` intact
/// so open-object schemas are refused by `ReturnShape::compile`.
pub(crate) fn canonicalize_closed_return_schema(value: &Value) -> Value {
    canonicalize_closed_return_schema_at(value, 0)
}

fn canonicalize_closed_return_schema_at(value: &Value, depth: usize) -> Value {
    if depth > MAX_RETURN_SCHEMA_CANONICALIZE_DEPTH {
        return value.clone();
    }
    let Some(record) = value.as_object() else {
        return value.clone();
    };
    let is_object_node = record.get("type").and_then(Value::as_str) == Some("object");
    let mut out = Map::with_capacity(record.len());
    for (key, entry) in record {
        if key == "additionalProperties" && is_object_node && entry == &Value::Bool(false) {
            continue;
        }
        if key == "properties"
            && let Some(props) = entry.as_object()
        {
            let mut next_props = Map::with_capacity(props.len());
            for (prop_key, prop_schema) in props {
                next_props.insert(
                    prop_key.clone(),
                    canonicalize_closed_return_schema_at(prop_schema, depth + 1),
                );
            }
            out.insert(key.clone(), Value::Object(next_props));
            continue;
        }
        if key == "items" {
            out.insert(
                key.clone(),
                canonicalize_closed_return_schema_at(entry, depth + 1),
            );
            continue;
        }
        out.insert(key.clone(), entry.clone());
    }
    Value::Object(out)
}

impl From<DeclaredReturn> for appa_runtime_api::DeclaredReturn {
    fn from(declared: DeclaredReturn) -> Self {
        match declared {
            DeclaredReturn::Floor {
                label,
                return_schema,
            } => Self::Arguments(DeclaredArguments {
                label: Some(label),
                return_schema: return_schema
                    .map(|schema| canonicalize_closed_return_schema(&Value::Object(schema))),
                no_return: false,
            }),
            DeclaredReturn::NoReturn => Self::Arguments(DeclaredArguments {
                label: None,
                return_schema: None,
                no_return: true,
            }),
            DeclaredReturn::Deferred => Self::Deferred,
        }
    }
}

/// Maximum byte length for precheck refusal text.
/// Refusal text is recorded and replayed verbatim as the remedy result.
const MAX_PRECHECK_REFUSAL_BYTES: usize = 64 * 1024;

/// Maximum number of answered tool-call ids one stop carries.
const MAX_ANSWERED_CALL_IDS: usize = 10_000;

/// What a stop does with the calls still open at it. A tool call is
/// recorded under `call:<tool-call-id>`, so an answered id is named the same.
pub(crate) fn open_calls(input: &Input) -> OpenCalls {
    match &input.answered_call_ids {
        None => OpenCalls::Abandon,
        Some(answered) => OpenCalls::Hold {
            answered: answered.iter().map(|id| format!("call:{id}")).collect(),
        },
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HookEventKind {
    SessionStart,
    ToolCall,
    ToolResult,
    CancelCall,
    Remedy,
    Yell,
    Prompt,
    TurnEnd,
    ChildTurnEnd,
    ChildEnd,
    /// A return that does not end the child. The value crosses as a stop's
    /// would. Open tool calls stay open; the runtime refuses the return until
    /// they report.
    ChildReturn,
    /// A parent addresses a child it already started, as when a lead sends
    /// its teammate a message: the parent's current label flows into the
    /// child. `spawned_id` names the child session and `output` the message,
    /// which the operation retains so the child's side can verify it.
    ChildAddress,
    /// Settle an open fan-out spawn call once its host completion notification arrives.
    SettleCall,
}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ExecutionOutcome {
    Success,
    Failure,
    Unknown,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct PresentationInput {
    pub(crate) control_tool: String,
    pub(crate) supports_delegation: bool,
    /// The reporting tool a block names, spelled the way the model calls it. Absent when
    /// reporting is off, and then a block does not mention it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) yell_tool: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct RecordedCall {
    pub(crate) tool: String,
    pub(crate) arguments: Box<RawValue>,
    #[serde(default)]
    pub(crate) spawn: bool,
    /// Absent on an unnamed spawn and on rows written before it was stored.
    #[serde(default)]
    pub(crate) spawn_naming: SpawnNaming,
    #[serde(default)]
    pub(crate) fan_out_spawn: bool,
    #[serde(default)]
    pub(crate) fan_out_keyed: bool,
    #[serde(default)]
    pub(crate) presentation: Option<PresentationInput>,
    /// Host retry text. Absent on rows written before it was stored. Not part
    /// of the call the runtime judges, so a result does not read them; they
    /// are accepted so a stored context still decodes.
    #[serde(default)]
    #[allow(dead_code)]
    spelling: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    dispatch: Option<String>,
}

pub(crate) fn required<'a>(value: &'a Option<String>, name: &str) -> napi::Result<&'a str> {
    value
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| invalid_input(format!("missing {name}")))
}
/// Validates input fields and event requirements before processing.
pub(crate) fn validate(input: &Input) -> napi::Result<()> {
    // A session id may carry the proxy's principal scope in front of the id
    // the client named, so it gets the same room as the other identities.
    for (name, value, limit) in [
        ("organization", &input.organization_id, 512),
        ("session", &input.session_id, 1024),
    ] {
        if value.is_empty() || value.len() > limit || value.chars().any(char::is_control) {
            return Err(invalid_input(format!("invalid {name} identity")));
        }
    }
    let identities = [
        ("caller", &input.caller_id),
        ("parent", &input.parent_id),
        ("fork", &input.fork_of),
        ("operation", &input.operation_id),
        ("tool call", &input.tool_call_id),
        ("spawn call", &input.spawn_call_id),
        ("verified task", &input.verified_task_id),
    ]
    .into_iter()
    .filter_map(|(name, value)| value.as_deref().map(|value| (name, value)))
    .chain(input.imports.iter().map(|value| ("import", value.as_str())));
    for (name, value) in identities {
        if value.is_empty() || value.len() > 1024 || value.chars().any(char::is_control) {
            return Err(invalid_input(format!("invalid {name} identity")));
        }
    }
    if let Some(presentation) = &input.presentation
        && (presentation.control_tool.is_empty()
            || presentation.control_tool.len() > 1024
            || presentation.control_tool.chars().any(char::is_control))
    {
        return Err(invalid_input("invalid control tool presentation"));
    }
    if let Some(yell) = input
        .presentation
        .as_ref()
        .and_then(|presentation| presentation.yell_tool.as_ref())
        && (yell.is_empty() || yell.len() > 1024 || yell.chars().any(char::is_control))
    {
        return Err(invalid_input("invalid yell tool presentation"));
    }
    if let Some(answered) = &input.answered_call_ids {
        if !matches!(
            input.event,
            HookEventKind::TurnEnd | HookEventKind::ChildTurnEnd | HookEventKind::ChildEnd
        ) {
            return Err(invalid_input("only a stop carries answered_call_ids"));
        }
        if answered.len() > MAX_ANSWERED_CALL_IDS
            || answered
                .iter()
                .any(|id| id.is_empty() || id.len() > 1024 || id.chars().any(char::is_control))
        {
            return Err(invalid_input("invalid answered_call_ids"));
        }
    }
    match (input.spawn_naming, input.event, input.spawn) {
        (SpawnNaming::Unnamed, _, _) | (SpawnNaming::Named, HookEventKind::ToolCall, true) => {}
        (SpawnNaming::Named, _, _) => {
            return Err(invalid_input("only a spawn's tool call names its child"));
        }
    }
    match (&input.declares, input.event, input.spawn) {
        (None, _, _) | (Some(_), HookEventKind::ToolCall, true) => {}
        (Some(_), _, _) => {
            return Err(invalid_input(
                "only a spawn's tool call declares its subagent's return",
            ));
        }
    }
    if input.clears_ahead
        && (input.event != HookEventKind::ToolCall || !input.spawn || input.declares.is_none())
    {
        return Err(invalid_input(
            "only a spawn's tool call that declares a return clears an ahead declaration",
        ));
    }
    if input.fan_out_spawn
        && (input.event != HookEventKind::ToolCall
            || !input.spawn
            || !input.spawn_naming.is_unnamed())
    {
        return Err(invalid_input(
            "fan_out_spawn requires an unnamed spawn tool call",
        ));
    }
    if input.fan_out_keyed && !input.fan_out_spawn {
        return Err(invalid_input("fan_out_keyed requires fan_out_spawn"));
    }
    if input.fan_out_child && (input.parent_id.is_none() || input.spawn_call_id.is_none()) {
        return Err(invalid_input(
            "fan_out_child requires parent_id and spawn_call_id",
        ));
    }
    if input.settle_fan_out && input.event != HookEventKind::ToolResult {
        return Err(invalid_input("settle_fan_out is only valid on tool_result"));
    }
    if input.verified_task_id.is_some() && input.event != HookEventKind::SettleCall {
        return Err(invalid_input(
            "verified_task_id is only valid on settle_call",
        ));
    }
    for (name, value) in [
        ("tool spelling", &input.spelling),
        ("dispatch tool", &input.dispatch),
    ] {
        if let Some(value) = value
            && (value.is_empty() || value.len() > 1024 || value.chars().any(char::is_control))
        {
            return Err(invalid_input(format!("invalid {name}")));
        }
    }
    if let Some(refusal) = &input.precheck_refusal {
        // A refusal answers a remedy no human ruled on, so a ruling beside
        // it would be silently dropped.
        if input.event != HookEventKind::Remedy || input.ruling.is_some() {
            return Err(invalid_input(
                "a precheck refusal only answers an unruled remedy",
            ));
        }
        if refusal.trim().is_empty() || refusal.len() > MAX_PRECHECK_REFUSAL_BYTES {
            return Err(invalid_input("invalid precheck refusal"));
        }
    }
    // Reject malformed host requests before writing an interrupted-operation
    // receipt. A typo is not evidence that an external consult may have run.
    match input.event {
        HookEventKind::SessionStart => {}
        HookEventKind::ToolResult => {
            required(&input.tool_call_id, "tool_call_id")?;
            if input.output.is_none() {
                return Err(invalid_input("missing output"));
            }
        }
        HookEventKind::CancelCall => {
            required(&input.tool_call_id, "tool_call_id")?;
        }
        HookEventKind::ToolCall => {
            let operation = required(&input.operation_id, "operation_id")?;
            if !operation.starts_with("call:") || operation == "call:" {
                return Err(invalid_input(
                    "tool call operation_id must be call:<tool-call-id>",
                ));
            }
            proposed(input)?;
        }
        HookEventKind::Yell => {
            required(&input.operation_id, "operation_id")?;
            let _: YellArguments =
                serde_json::from_str(required_arguments(input)?).map_err(invalid_input)?;
        }
        HookEventKind::Remedy => {
            let _: ExecuteRemedyPlanArgs =
                serde_json::from_str(required_arguments(input)?).map_err(invalid_input)?;
        }
        HookEventKind::Prompt | HookEventKind::TurnEnd | HookEventKind::ChildEnd => {
            required(&input.operation_id, "operation_id")?;
        }
        HookEventKind::ChildTurnEnd => {
            required(&input.operation_id, "operation_id")?;
            required(&input.parent_id, "parent_id")?;
            if input.output.is_some() {
                return Err(invalid_input("an empty child turn cannot carry output"));
            }
        }
        HookEventKind::ChildReturn => {
            required(&input.operation_id, "operation_id")?;
            required(&input.parent_id, "parent_id")?;
            if input.output.is_none() {
                return Err(invalid_input("missing output"));
            }
        }
        HookEventKind::ChildAddress => {
            required(&input.operation_id, "operation_id")?;
            let child = required(&input.spawned_id, "spawned_id")?;
            if child.len() > 1024 || child.chars().any(char::is_control) {
                return Err(invalid_input("invalid child identity"));
            }
            if input.output.is_none() {
                return Err(invalid_input("missing output"));
            }
        }
        HookEventKind::SettleCall => {
            required(&input.tool_call_id, "tool_call_id")?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{HookEventKind, Input, MAX_PRECHECK_REFUSAL_BYTES, validate};
    use serde_json::{Value, json};

    const QUOTED: &str = "0123456789abcdef";

    #[test]
    fn a_remedy_takes_a_stamped_trajectory_and_rejects_owner_claims() {
        let accepted = serde_json::from_str::<crate::input::OfferInput>(
            r#"{
                "presenter": "attended", "organization_id": "organization",
                "caller_id": "user:spender",
                "trajectory": {"v": 1, "session_id": "session"},
                "arguments": {"offer_id": "0123456789abcdef"},
                "execution_mode": "untracked",
                "original_arguments": "{}",
                "presentation": {"control_tool": "archestra__execute_remedy_plan", "supports_delegation": false}
            }"#,
        );
        assert!(accepted.is_ok());
        assert_eq!(accepted.unwrap().caller_id.as_deref(), Some("user:spender"));

        for claimed in [
            r#""owner_caller_id": "user:owner""#,
            r#""session_id": "session""#,
            r#""tool": "read_untrusted""#,
            r#""spelling": "client_tool""#,
            r#""dispatch": "run_tool""#,
            r#""protected": "header""#,
        ] {
            let payload = format!(
                r#"{{
                    "presenter": "attended", "organization_id": "organization",
                    {claimed},
                    "trajectory": {{"v": 1, "session_id": "session"}},
                    "arguments": {{"offer_id": "0123456789abcdef"}},
                    "execution_mode": "untracked",
                    "original_arguments": "{{}}",
                    "presentation": {{"control_tool": "archestra__execute_remedy_plan", "supports_delegation": false}}
                }}"#
            );
            assert!(
                serde_json::from_str::<crate::input::OfferInput>(&payload).is_err(),
                "{claimed} must not select a route"
            );
        }
    }

    #[test]
    fn empty_child_completion_requires_a_child_and_cannot_carry_output() {
        let mut value = serde_json::json!({
            "presenter": "attended", "organization_id": "organization", "session_id": "child",
            "event": "child_turn_end", "operation_id": "empty-end",
        });
        let input = serde_json::from_value(value.clone()).unwrap();
        assert!(super::validate(&input).is_err());
        value["parent_id"] = serde_json::json!("parent");
        let input = serde_json::from_value(value.clone()).unwrap();
        assert!(super::validate(&input).is_ok());
        value["output"] = serde_json::json!("");
        let input = serde_json::from_value(value).unwrap();
        assert!(super::validate(&input).is_err());
    }

    #[test]
    fn invalid_client_tool_names_identify_the_rejected_field() {
        for (field, reason) in [
            ("spelling", "invalid tool spelling"),
            ("dispatch", "invalid dispatch tool"),
        ] {
            for value in [String::new(), "tool\nname".to_owned(), "x".repeat(1025)] {
                let mut json = serde_json::json!({
                    "presenter": "attended", "organization_id": "organization",
                    "session_id": "session",
                    "event": "session_start",
                });
                json[field] = Value::String(value);
                let input = serde_json::from_value(json).unwrap();
                assert_eq!(
                    crate::errors::rejected_input(crate::input::validate(&input).unwrap_err()),
                    reason
                );
            }
        }
    }

    fn remedy_input(extra: Value) -> Input {
        let mut input = json!({
            "presenter": "attended", "organization_id": "organization",
            "session_id": "session",
            "caller_id": "user:caller",
            "event": "remedy",
            "tool_call_id": "provider-call",
            "arguments": { "offer_id": QUOTED },
        });
        input
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        serde_json::from_value(input).unwrap()
    }

    #[test]
    fn a_precheck_refusal_is_accepted_only_on_an_unruled_remedy() {
        assert!(
            validate(&remedy_input(
                json!({ "precheck_refusal": "[appa] Not submitted" })
            ))
            .is_ok()
        );
        assert!(
            validate(&remedy_input(
                json!({ "precheck_refusal": "[appa] Not submitted", "ruling": "approve" })
            ))
            .is_err()
        );
        let mut result = remedy_input(json!({ "precheck_refusal": "[appa] Not submitted" }));
        result.event = HookEventKind::ToolResult;
        result.output = Some("output".to_owned());
        assert!(validate(&result).is_err());
    }

    #[test]
    fn a_precheck_refusal_must_carry_bounded_text() {
        assert!(validate(&remedy_input(json!({ "precheck_refusal": " \n " }))).is_err());
        let oversized = "x".repeat(MAX_PRECHECK_REFUSAL_BYTES + 1);
        assert!(validate(&remedy_input(json!({ "precheck_refusal": oversized }))).is_err());
        let largest = "x".repeat(MAX_PRECHECK_REFUSAL_BYTES);
        assert!(validate(&remedy_input(json!({ "precheck_refusal": largest }))).is_ok());
    }

    fn tool_call_input(spawn: bool, declares: Value) -> serde_json::Result<Input> {
        serde_json::from_value(json!({
            "presenter": "attended", "organization_id": "organization",
            "session_id": "session",
            "event": "tool_call",
            "operation_id": "call:spawn",
            "tool": "subagent",
            "arguments": { "prompt": "go" },
            "spawn": spawn,
            "declares": declares,
        }))
    }

    #[test]
    fn only_a_spawns_tool_call_declares_a_return() {
        let spoken = json!({ "label": {} });
        let attested = json!({ "label": {}, "return_schema": { "type": "object" } });
        let deferred = json!({ "deferred": true });
        let void = json!({ "no_return": true });
        for declares in [&spoken, &attested, &deferred, &void] {
            assert!(validate(&tool_call_input(true, declares.clone()).unwrap()).is_ok());
            let plain = tool_call_input(false, declares.clone()).unwrap();
            assert_eq!(
                crate::errors::rejected_input(validate(&plain).unwrap_err()),
                "only a spawn's tool call declares its subagent's return"
            );
        }
        let mut stop = remedy_input(json!({}));
        stop.event = HookEventKind::TurnEnd;
        stop.operation_id = Some("turn-end".to_owned());
        assert!(validate(&stop).is_ok());
        stop.declares = tool_call_input(true, spoken).unwrap().declares;
        assert_eq!(
            crate::errors::rejected_input(validate(&stop).unwrap_err()),
            "only a spawn's tool call declares its subagent's return"
        );

        let mut clearing = tool_call_input(true, deferred.clone()).unwrap();
        clearing.clears_ahead = true;
        assert!(validate(&clearing).is_ok());

        let mut clearing_without_declares = clearing.clone();
        clearing_without_declares.declares = None;
        assert_eq!(
            crate::errors::rejected_input(validate(&clearing_without_declares).unwrap_err()),
            "only a spawn's tool call that declares a return clears an ahead declaration"
        );

        let mut clearing_non_spawn = tool_call_input(false, deferred).unwrap();
        clearing_non_spawn.declares = None;
        clearing_non_spawn.clears_ahead = true;
        assert_eq!(
            crate::errors::rejected_input(validate(&clearing_non_spawn).unwrap_err()),
            "only a spawn's tool call that declares a return clears an ahead declaration"
        );
    }

    #[test]
    fn a_declared_return_is_typed_at_the_entry() {
        for malformed in [
            json!({}),
            json!({ "label": {}, "floor": {} }),
            json!({ "label": { "rank": "trusted" } }),
            json!({ "label": {}, "return_schema": "object" }),
            json!({ "label": {}, "return_schema": [] }),
            json!({ "deferred": false }),
            json!({ "deferred": true, "label": {} }),
            json!({ "deferred": true, "return_schema": { "type": "object" } }),
            json!({ "deferred": true, "no_return": true }),
            json!({ "no_return": false }),
            json!({ "no_return": true, "label": {} }),
            json!({ "no_return": true, "return_schema": { "type": "object" } }),
        ] {
            assert!(tool_call_input(true, malformed).is_err());
        }
        let declared = tool_call_input(
            true,
            json!({ "label": { "trust": "trusted" }, "return_schema": { "type": "object" } }),
        )
        .unwrap()
        .declares
        .map(appa_runtime_api::DeclaredReturn::from);
        assert_eq!(
            declared,
            Some(appa_runtime_api::DeclaredReturn::Arguments(
                appa_runtime_api::DeclaredArguments {
                    label: Some(appa_runtime_api::LabelSpelling {
                        trust: Some("trusted".to_owned()),
                        audience: None,
                    }),
                    return_schema: Some(json!({ "type": "object" })),
                    no_return: false,
                }
            ))
        );
        let void = tool_call_input(true, json!({ "no_return": true }))
            .unwrap()
            .declares
            .map(appa_runtime_api::DeclaredReturn::from);
        assert_eq!(
            void,
            Some(appa_runtime_api::DeclaredReturn::Arguments(
                appa_runtime_api::DeclaredArguments {
                    label: None,
                    return_schema: None,
                    no_return: true,
                }
            ))
        );
        let deferred = tool_call_input(true, json!({ "deferred": true }))
            .unwrap()
            .declares
            .map(appa_runtime_api::DeclaredReturn::from);
        assert_eq!(deferred, Some(appa_runtime_api::DeclaredReturn::Deferred));
    }

    #[test]
    fn a_remedy_accepts_an_anonymous_spender() {
        assert!(validate(&remedy_input(json!({ "caller_id": null }))).is_ok());
        assert!(validate(&remedy_input(json!({}))).is_ok());
        assert!(validate(&remedy_input(json!({ "caller_id": "" }))).is_err());
    }

    #[test]
    fn fan_out_spawn_child_and_settle_call_inputs_validate_strictly() {
        let base_spawn = json!({
            "presenter": "attended",
            "organization_id": "org",
            "session_id": "s1",
            "event": "tool_call",
            "operation_id": "call:wf-1",
            "tool": "Workflow",
            "arguments": { "script": "run" },
            "spawn": true,
            "fan_out_spawn": true,
            "fan_out_keyed": true,
        });
        let valid_spawn: Input = serde_json::from_value(base_spawn.clone()).unwrap();
        assert!(validate(&valid_spawn).is_ok());
        let semantic = crate::operations::operation_semantic(&valid_spawn);
        assert_eq!(semantic["fan_out_spawn"], Value::Bool(true));
        assert_eq!(semantic["fan_out_keyed"], Value::Bool(true));
        let ctx = crate::operations::tool_call_context(&valid_spawn);
        let recovered = crate::remedy::recorded_call(Some(ctx), json!({})).unwrap();
        assert!(recovered.fan_out_spawn);
        assert!(recovered.fan_out_keyed);

        let mut conflicting = base_spawn;
        conflicting["spawn_naming"] = json!("named");
        let conflicting: Input = serde_json::from_value(conflicting).unwrap();
        assert!(validate(&conflicting).is_err());

        let fan_out_child: Input = serde_json::from_value(json!({
            "presenter": "attended",
            "organization_id": "org",
            "session_id": "s1:c1",
            "parent_id": "s1",
            "spawn_call_id": "swarm-1",
            "fan_out_child": true,
            "event": "session_start",
        }))
        .unwrap();
        assert!(validate(&fan_out_child).is_ok());

        let missing_parent_child: Input = serde_json::from_value(json!({
            "presenter": "attended",
            "organization_id": "org",
            "session_id": "s1:c1",
            "fan_out_child": true,
            "event": "session_start",
        }))
        .unwrap();
        assert!(validate(&missing_parent_child).is_err());

        let settle: Input = serde_json::from_value(json!({
            "presenter": "attended",
            "organization_id": "org",
            "session_id": "s1",
            "event": "settle_call",
            "tool_call_id": "wf-1",
        }))
        .unwrap();
        assert!(validate(&settle).is_ok());
    }

    #[test]
    fn canonicalize_closed_return_schema_translates_closed_objects_and_preserves_open_markers() {
        let closed = json!({
            "type": "object",
            "additionalProperties": false,
            "required": ["days", "items"],
            "properties": {
                "days": { "type": "integer", "minimum": 0, "maximum": 365 },
                "items": {
                    "type": "array",
                    "maxItems": 4,
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "required": ["ok"],
                        "properties": { "ok": { "type": "boolean" } },
                    },
                },
            },
        });
        assert_eq!(
            super::canonicalize_closed_return_schema(&closed),
            json!({
                "type": "object",
                "required": ["days", "items"],
                "properties": {
                    "days": { "type": "integer", "minimum": 0, "maximum": 365 },
                    "items": {
                        "type": "array",
                        "maxItems": 4,
                        "items": {
                            "type": "object",
                            "required": ["ok"],
                            "properties": { "ok": { "type": "boolean" } },
                        },
                    },
                },
            })
        );

        let open_bool = json!({
            "type": "object",
            "additionalProperties": true,
            "required": ["days"],
            "properties": { "days": { "type": "integer", "minimum": 0, "maximum": 10 } },
        });
        assert_eq!(
            super::canonicalize_closed_return_schema(&open_bool),
            open_bool
        );

        let open_schema = json!({
            "type": "object",
            "additionalProperties": { "type": "string" },
            "required": ["days"],
            "properties": { "days": { "type": "integer", "minimum": 0, "maximum": 10 } },
        });
        assert_eq!(
            super::canonicalize_closed_return_schema(&open_schema),
            open_schema
        );
    }

    #[test]
    fn verified_task_id_is_accepted_only_on_settle_call_and_validated() {
        let valid: Input = serde_json::from_value(json!({
            "presenter": "attended",
            "organization_id": "organization",
            "session_id": "session",
            "event": "settle_call",
            "tool_call_id": "wf-1",
            "verified_task_id": "w-task-1",
        }))
        .unwrap();
        assert!(validate(&valid).is_ok());

        let wrong_event: Input = serde_json::from_value(json!({
            "presenter": "attended",
            "organization_id": "organization",
            "session_id": "session",
            "event": "session_start",
            "verified_task_id": "w-task-1",
        }))
        .unwrap();
        assert_eq!(
            crate::errors::rejected_input(validate(&wrong_event).unwrap_err()),
            "verified_task_id is only valid on settle_call"
        );

        for invalid in [String::new(), "task\nid".to_owned(), "t".repeat(1025)] {
            let bad: Input = serde_json::from_value(json!({
                "presenter": "attended",
                "organization_id": "organization",
                "session_id": "session",
                "event": "settle_call",
                "tool_call_id": "wf-1",
                "verified_task_id": invalid,
            }))
            .unwrap();
            assert_eq!(
                crate::errors::rejected_input(validate(&bad).unwrap_err()),
                "invalid verified task identity"
            );
        }
    }
}
