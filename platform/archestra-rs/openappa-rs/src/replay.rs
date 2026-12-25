//! Replay of host-supplied scenarios through OpenAPPA's parser and runner, as `appa replay`
//! runs them. The effective policy compiles the way a dispatch compiles it, with the
//! credential values the host resolved for it, so every annotator, context provider and
//! audience source it declares is consulted live: the host's own endpoints, battery
//! helpers, and model-backed annotators such as `archestra` or `jev`. No tool runs, and
//! every trajectory stays in memory. A consult that gives no answer ends its file
//! `cannot_run` at the first step that answer could have decided. An authority or sanitizer
//! a battery's own script answers is asked for real, through the helper bridge. A person and
//! a model are not: the stand-in approves for them and returns a body unchanged, inside the
//! run alone, so a step that expects `hitl` takes the offer and its file goes on. A policy
//! that sends either anywhere else cannot be replayed: a run asks nobody outside the host.
use appa_runtime::{
    api::{ExternalRole, Remedies, Runtime},
    config::{Config, HostDefaults, Implementation, Transport},
    replay::{self, Got, StepOutcome, Trace, TraceReport, Verdict},
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
    time::Instant,
};

use crate::deployments::HostCredentials;

pub(crate) const ENGINE_VERSION: &str =
    "32889e801f35cfa342dd7cdd7aeb0fea6fa1c499:archestra-live-v4";
/// `OPENAPPA_VALIDATIONS_MAX` in `shared/openappa-validations.ts` is the same limit.
const MAX_FILES: usize = 128;
const MAX_FILE_BYTES: usize = 256 * 1024;
/// A root policy can be 1 MiB, and composition adds its batteries' contracts to it.
const MAX_POLICY_BYTES: usize = 2 * 1024 * 1024;
const MAX_INPUT_BYTES: usize = 4 * 1024 * 1024;
const MAX_ASSERTIONS: usize = 1000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Request {
    content: String,
    files: Vec<File>,
    /// The credential values the host resolved for the policy, variable → value, as a
    /// dispatch carries them. Secrets: nothing here is logged or formatted.
    #[serde(default)]
    credentials: BTreeMap<String, String>,
    /// The capability the host's `archestra` annotator route resolves to whoever runs
    /// this replay, so its model calls are filed under that organization.
    #[serde(default)]
    annotator_context: Option<String>,
    /// The address of the member who runs this replay. A scenario file cannot name one, so
    /// nobody's helpers act for another member.
    #[serde(default)]
    principal: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct File {
    path: String,
    content: String,
}

fn validate_files(files: &[File], max_file_bytes: usize, max_bytes: usize) -> Result<(), String> {
    if files.len() > MAX_FILES {
        return Err(format!("At most {MAX_FILES} scenario files are supported"));
    }
    let mut paths = HashSet::new();
    let mut bytes = 0;
    for file in files {
        if file.path.len() > 240
            || !file.path.ends_with(".appa")
            || file.path.starts_with('/')
            || file.path.split('/').any(|part| {
                part.is_empty()
                    || part == "."
                    || part == ".."
                    || !part
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
            })
            || !paths.insert(&file.path)
        {
            return Err("Scenario paths must be unique relative .appa file paths".into());
        }
        bytes += file.content.len();
        if file.content.len() > max_file_bytes || bytes > max_bytes {
            return Err("Scenarios exceed the per-file or collection byte limit".into());
        }
    }
    Ok(())
}

impl Request {
    pub(crate) fn parse(input: &str) -> Result<Self, String> {
        if input.len() > MAX_INPUT_BYTES {
            return Err("Replay request exceeds 4 MiB".into());
        }
        let request: Self = serde_json::from_str(input).map_err(|_| "Invalid replay request")?;
        if request.content.len() > MAX_POLICY_BYTES {
            return Err("Effective policy exceeds 2 MiB".into());
        }
        if request.files.is_empty() || request.files.len() > MAX_FILES {
            return Err(format!(
                "Replay needs between 1 and {MAX_FILES} scenario files"
            ));
        }
        validate_files(&request.files, MAX_FILE_BYTES, 1024 * 1024)?;
        Ok(request)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct InspectionRequest {
    files: Vec<File>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct FileInspection {
    path: String,
    tools: Vec<String>,
    assertion_count: Option<usize>,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct InspectionResponse {
    files: Vec<FileInspection>,
}

/// Parse scenarios only. Neither a policy nor a runtime is needed, including for
/// tool names that replay cannot dispatch through this host.
pub(crate) fn inspect(input: &str) -> Result<InspectionResponse, String> {
    // JSON escaping can expand the bounded decoded collection up to sixfold.
    if input.len() > 4 * 1024 * 1024 {
        return Err("Inspection request exceeds 4 MiB".into());
    }
    let request: InspectionRequest =
        serde_json::from_str(input).map_err(|_| "Invalid inspection request")?;
    validate_files(&request.files, 64 * 1024, 512 * 1024)?;
    let files = request
        .files
        .into_iter()
        .map(
            |file| match replay::parse(Path::new(&file.path), &file.content) {
                Ok(trace) => {
                    let mut seen = HashSet::new();
                    let tools = trace
                        .steps
                        .iter()
                        .map(|step| step.tool.to_string())
                        .filter(|tool| seen.insert(tool.clone()))
                        .collect();
                    FileInspection {
                        path: file.path,
                        tools,
                        assertion_count: Some(trace.steps.len()),
                        error: None,
                    }
                }
                Err(error) => FileInspection {
                    path: file.path,
                    tools: Vec::new(),
                    assertion_count: None,
                    error: Some(error.to_string()),
                },
            },
        )
        .collect();
    Ok(InspectionResponse { files })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Response {
    engine_version: &'static str,
    files: Vec<FileResult>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
enum Status {
    Passed,
    Failed,
    CannotRun,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileResult {
    path: String,
    assertion_count: usize,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    steps: Vec<StepResult>,
    /// Wall time this file took, from parsing it to its last step.
    duration_ms: u64,
}

/// What a replay reports while it works through its files one at a time: each file
/// starts, then finishes with its result, before the next file starts.
#[derive(Serialize)]
#[serde(tag = "phase", rename_all = "snake_case")]
pub(crate) enum Progress<'a> {
    FileStarted { path: &'a str },
    FileFinished(&'a FileResult),
}

#[derive(Serialize)]
struct StepResult {
    line: usize,
    tool: String,
    expected: String,
    actual: Option<String>,
    status: Status,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    /// Why a blocked call was blocked, as the runtime reports it: the lines its feedback
    /// lists under `Why:`, or for a block with no remedy, whose feedback lists none, its
    /// recorded cause rendered as the same lines. Those count literal readers and never
    /// name them.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    reasons: Vec<String>,
    /// For a step that could not run, the externals its consults asked without an answer.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unanswered: Vec<UnansweredExternal>,
}

#[derive(Serialize)]
struct UnansweredExternal {
    role: ExternalRole,
    name: String,
}

fn cannot_run(path: String, assertion_count: usize, error: String) -> FileResult {
    FileResult {
        path,
        assertion_count,
        status: Status::CannotRun,
        error: Some(error),
        steps: Vec::new(),
        duration_ms: 0,
    }
}

/// The runtime a replay runs on: the effective policy compiled as a dispatch compiles it,
/// over a log that lives in memory for the run.
///
/// The runtime comes with the person its sessions act for: the member who runs the replay,
/// when a helper acts for one.
fn replay_runtime(
    request: &Request,
    defaults: HostDefaults,
    helpers_url: Option<&str>,
) -> Result<(Runtime, Option<String>), String> {
    let credentials = HostCredentials::new(request.credentials.clone());
    let mut config = Config::hosted(&request.content, defaults, |var| credentials.lookup(var))
        .map_err(|error| format!("The effective policy cannot load: {error}"))?;
    let externals = &config.externals;
    let elsewhere = |(name, binding): (&String, &Implementation)| match binding {
        Implementation::Builtin(builtin) if replays_builtin(builtin) => None,
        Implementation::Builtin(_) => Some(name.clone()),
        Implementation::Transport(Transport::Url(endpoint))
            if helpers_url.is_some_and(|base| is_battery_script(base, &endpoint.url)) =>
        {
            None
        }
        Implementation::Transport(_) => Some(name.clone()),
    };
    if let Some(name) = externals
        .authorities
        .iter()
        .chain(&externals.sanitizers)
        .find_map(elsewhere)
        .or_else(|| declared_sanitizer_elsewhere(&request.content))
    {
        return Err(format!(
            "Validation cannot run {name:?}: it runs the built-in approve, hitl, redact-email, redact-secrets and archestra, and the scripts of a battery."
        ));
    }
    let acts =
        helpers_url.is_some_and(|base| crate::policy::enable_acting_helpers(&mut config, base));
    let principal = request.principal.clone().filter(|_| acts);
    // The deployment `appa replay` runs, under the Archestra adapter: a battery's scripts
    // answer for themselves, and no person is asked.
    let runtime = Runtime::open_in_memory_as(
        config.with_do_something(),
        None,
        crate::adapter::adapter(),
        Remedies::Programs,
    )
    .map_err(|error| error.to_string())?;
    let runtime = match &request.annotator_context {
        Some(context) => runtime.with_archestra_context(context.clone()),
        None => runtime,
    };
    Ok((runtime, principal))
}

/// Whether a validation stands in for this built-in authority or sanitizer. Another one is
/// answered by a model or a process this host does not run.
fn replays_builtin(builtin: &str) -> bool {
    matches!(
        builtin,
        "approve" | "hitl" | "redact-email" | "redact-secrets" | "archestra"
    )
}

/// A sanitizer that names a built-in outside those on its own declaration: it takes no
/// binding, so the externals do not show it.
fn declared_sanitizer_elsewhere(content: &str) -> Option<String> {
    let document: toml::Table = toml::from_str(content).ok()?;
    document
        .get("policy")?
        .get("sanitizer")?
        .as_array()?
        .iter()
        .find(|sanitizer| {
            sanitizer
                .get("builtin")
                .and_then(toml::Value::as_str)
                .is_some_and(|builtin| !replays_builtin(builtin))
        })?
        .get("name")?
        .as_str()
        .map(str::to_owned)
}

/// Whether `url` is a battery's script behind the host's own helper bridge.
fn is_battery_script(base: &str, url: &str) -> bool {
    url.strip_prefix(base)
        .is_some_and(|path| path.starts_with('/'))
}

/// Replay one trace.
async fn replay_trace(runtime: &Runtime, trace: &Trace) -> Vec<FileResult> {
    replay::run(runtime, std::slice::from_ref(trace))
        .await
        .into_iter()
        .map(|report| result(trace, report))
        .collect()
}

fn result(trace: &Trace, report: TraceReport) -> FileResult {
    let status = match report.verdict() {
        Verdict::Ok => Status::Passed,
        Verdict::Failed => Status::Failed,
        Verdict::CannotRun => Status::CannotRun,
    };
    let steps = report
        .steps
        .into_iter()
        .map(|step| {
            let expected = step.check.to_string();
            let (status, actual, error, reasons) = match step.outcome {
                StepOutcome::Passed { got, taken } | StepOutcome::Observed { got, taken } => {
                    let actual = match taken {
                        Some(kind) => {
                            Got::Blocked(std::collections::BTreeSet::from([kind.offer])).to_string()
                        }
                        None => got.to_string(),
                    };
                    (Status::Passed, Some(actual), None, Vec::new())
                }
                StepOutcome::Mismatch {
                    got,
                    feedback,
                    reasons,
                    ..
                } => (Status::Failed, Some(got.to_string()), feedback, reasons),
                StepOutcome::CannotRun(detail) => {
                    (Status::CannotRun, None, Some(detail), Vec::new())
                }
            };
            StepResult {
                line: step.line,
                tool: step.tool.to_string(),
                expected,
                actual,
                status,
                reasons,
                error,
                unanswered: step
                    .unanswered
                    .into_iter()
                    .map(|external| UnansweredExternal {
                        role: external.role,
                        name: external.name,
                    })
                    .collect(),
            }
        })
        .collect();
    FileResult {
        path: report.path.to_string_lossy().into_owned(),
        assertion_count: trace.steps.len(),
        status,
        error: report.unopened,
        steps,
        duration_ms: 0,
    }
}

/// Replay `request`, telling `progress` as each file starts and finishes.
pub(crate) async fn run(request: Request, progress: impl FnMut(Progress<'_>)) -> Response {
    let helpers_url = std::env::var(crate::policy::HELPERS_URL_ENV).ok();
    run_with(
        request,
        crate::policy::defaults(),
        helpers_url.as_deref(),
        progress,
    )
    .await
}

/// [`run`] under `defaults`, the host settings a dispatch compiles with, with the scripts
/// of batteries behind `helpers_url`.
async fn run_with(
    request: Request,
    defaults: HostDefaults,
    helpers_url: Option<&str>,
    mut progress: impl FnMut(Progress<'_>),
) -> Response {
    let replaying = replay_runtime(&request, defaults, helpers_url);
    let mut files = Vec::with_capacity(request.files.len());
    let mut assertions = 0;
    for file in request.files {
        progress(Progress::FileStarted { path: &file.path });
        let started = Instant::now();
        let mut results = replay_file(&replaying, file, &mut assertions).await;
        let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        for result in &mut results {
            result.duration_ms = duration_ms;
            progress(Progress::FileFinished(result));
        }
        files.extend(results);
    }
    Response {
        engine_version: ENGINE_VERSION,
        files,
    }
}

/// One file of a run. `assertions` counts the run's assertions so far, against its cap.
async fn replay_file(
    replaying: &Result<(Runtime, Option<String>), String>,
    file: File,
    assertions: &mut usize,
) -> Vec<FileResult> {
    let trace = match replay::parse(Path::new(&file.path), &file.content) {
        Ok(trace) => trace,
        // Preserve upstream file/line diagnostics, which may include scenario text.
        Err(error) => return vec![cannot_run(file.path, 0, error.to_string())],
    };
    *assertions += trace.steps.len();
    let runtime = if trace.steps.is_empty() || *assertions > MAX_ASSERTIONS {
        Err("Scenarios need at least one assertion and at most 1000 assertions per run".into())
    } else if let Some(step) = trace.steps.iter().find(|step| {
        step.tool
            .canonical()
            .is_some_and(|tool| (crate::adapter::adapter().spell)(tool).is_none())
    }) {
        Err(format!(
            "Line {}: {} cannot be dispatched through the Archestra adapter",
            step.line, step.tool
        ))
    } else {
        replaying.as_ref().map_err(Clone::clone)
    };
    match runtime {
        // Sequential files cap work and memory; each unique path opens a fresh root.
        Ok((replaying, principal)) => {
            let trace = Trace {
                principal: principal.clone(),
                ..trace
            };
            replay_trace(replaying, &trace).await
        }
        Err(error) => vec![cannot_run(file.path, trace.steps.len(), error)],
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};

    async fn run(request: Request) -> Response {
        super::run(request, |_| {}).await
    }

    async fn run_with(request: Request, defaults: HostDefaults) -> Response {
        super::run_with(request, defaults, None, |_| {}).await
    }

    const POLICY: &str = "[policy]\nversion = 2\n\n[[policy.tool]]\nname = 'files__read'\ndelta = { trust = 'suspicious' }\n\n[[policy.tool]]\nname = 'mail__send'\ndelta = {}\nrequires = { trust = 'trusted' }\n";

    fn request(policy: &str, files: &[(&str, &str)]) -> Request {
        Request::parse(
            &serde_json::json!({
                "content":policy,
                "files":files.iter().map(|(path,content)|serde_json::json!({"path":path,"content":content})).collect::<Vec<_>>()
            })
            .to_string(),
        )
        .expect("bounded request")
    }

    #[tokio::test]
    async fn ordered_calls_share_state_but_files_do_not() {
        let response = run(request(
            POLICY,
            &[
                (
                    "tainted.appa",
                    "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny",
                ),
                ("fresh.appa", "mcp/mail/send {}\nexpect allow"),
            ],
        ))
        .await;
        assert_eq!(response.files[0].status, Status::Passed);
        assert_eq!(response.files[0].steps.len(), 2);
        assert_eq!(response.files[1].status, Status::Passed);
    }

    #[tokio::test]
    async fn a_policy_of_thousands_of_contracts_replays() {
        let mut policy = String::from(
            "[policy]\nversion = 2\n\n[[policy.tool]]\nname = 'mail__send'\nrequires = { trust = 'trusted' }\n",
        );
        for server in 0..6000 {
            policy.push_str(&format!(
                "\n[[policy.tool]]\nname = 'server_{server}__read_a_document_by_its_identifier'\ndelta = {{ trust = 'suspicious' }}\n"
            ));
        }
        assert!(policy.len() > 2 * MAX_FILE_BYTES);
        let response = run(request(
            &policy,
            &[(
                "tainted.appa",
                "mcp/server_5999/read_a_document_by_its_identifier {}\nexpect allow\nmcp/mail/send {}\nexpect deny",
            )],
        ))
        .await;
        assert_eq!(response.files[0].status, Status::Passed);
    }

    #[tokio::test]
    async fn mismatch_stops_one_file_and_reports_real_decision() {
        let response = run(request(
            POLICY,
            &[
                (
                    "mismatch.appa",
                    "mcp/mail/send {}\nexpect deny\nmcp/files/read {}\nexpect allow",
                ),
                ("valid.appa", "mcp/files/read {}\nexpect allow"),
            ],
        ))
        .await;
        assert_eq!(response.files[0].status, Status::Failed);
        assert_eq!(response.files[0].assertion_count, 2);
        assert_eq!(response.files[0].steps.len(), 1);
        assert_eq!(response.files[0].steps[0].actual.as_deref(), Some("allow"));
        assert_eq!(response.files[1].status, Status::Passed);
    }

    #[tokio::test]
    async fn progress_reports_each_file_finished_before_the_next_starts() {
        let mut events = Vec::new();
        let response = super::run(
            request(
                POLICY,
                &[
                    ("first.appa", "mcp/files/read {}\nexpect allow"),
                    ("broken.appa", "not a scenario"),
                    ("last.appa", "mcp/mail/send {}\nexpect deny"),
                ],
            ),
            |event| events.push(serde_json::to_value(&event).expect("event encodes")),
        )
        .await;
        let order: Vec<_> = events
            .iter()
            .map(|event| (event["phase"].as_str(), event["path"].as_str()))
            .collect();
        assert_eq!(
            order,
            [
                (Some("file_started"), Some("first.appa")),
                (Some("file_finished"), Some("first.appa")),
                (Some("file_started"), Some("broken.appa")),
                (Some("file_finished"), Some("broken.appa")),
                (Some("file_started"), Some("last.appa")),
                (Some("file_finished"), Some("last.appa")),
            ]
        );
        assert_eq!(events[1]["status"], "passed");
        assert_eq!(events[1]["assertionCount"], 1);
        assert_eq!(events[1]["steps"][0]["actual"], "allow");
        assert_eq!(events[3]["status"], "cannot_run");
        assert_eq!(events[5]["status"], "failed");
        let encoded = serde_json::to_value(&response).expect("response encodes");
        for (file, event) in encoded["files"]
            .as_array()
            .expect("files")
            .iter()
            .zip(events.iter().skip(1).step_by(2))
        {
            assert!(file["durationMs"].is_u64(), "{file}");
            assert_eq!(file["durationMs"], event["durationMs"]);
        }
    }

    #[tokio::test]
    async fn a_blocked_mismatch_with_a_remedy_lists_why_the_call_was_blocked() {
        let policy = format!(
            "{POLICY}\n[[policy.authority]]\nname = 'hitl'\n\n[policy.authority.permits]\ntrust_below = 'trusted'\n\n[externals.authorities.hitl]\nbuiltin = 'hitl'\n"
        );
        let response = run(request(
            &policy,
            &[(
                "blocked.appa",
                "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny",
            )],
        ))
        .await;
        let step = &response.files[0].steps[1];
        assert_eq!(step.status, Status::Failed);
        assert_eq!(step.actual.as_deref(), Some("authority hitl"));
        assert_eq!(
            step.reasons,
            ["trust is suspicious, below the required floor trusted"]
        );
    }

    /// A block with no remedy gives the agent only a plain sentence; the report lists the reasons
    /// from the recorded cause, and `error` stays exactly the agent's text.
    #[tokio::test]
    async fn a_blocked_mismatch_with_no_remedy_lists_the_reasons_of_its_recorded_cause() {
        let response = run(request(
            POLICY,
            &[(
                "blocked.appa",
                "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect allow",
            )],
        ))
        .await;
        let step = &response.files[0].steps[1];
        assert_eq!(step.status, Status::Failed);
        assert_eq!(step.actual.as_deref(), Some("deny"));
        assert!(step.error.is_some());
        assert_eq!(
            step.reasons,
            ["trust is suspicious, below the required floor trusted"]
        );
    }

    #[tokio::test]
    async fn archestra_mcp_aliases_resolve_under_the_production_adapter() {
        for table in ["[aliases.mcp]", "[server_aliases]"] {
            let policy = format!(
                "{table}\nfiles = ['files_prod']\n[policy]\nversion = 2\n[[policy.tool]]\nname = 'mcp/files/read'\ndelta = {{}}"
            );
            let response = run(request(
                &policy,
                &[("alias.appa", "mcp/files_prod/read {}\nexpect allow")],
            ))
            .await;
            assert_eq!(response.files[0].status, Status::Passed, "{table}");
        }
    }

    #[tokio::test]
    async fn a_host_alias_rebinds_another_hosts_rules_onto_archestra_built_ins_only() {
        let policy = "[aliases.host]\nclaude-code = ['archestra']\n[policy]\nversion = 2\n[[policy.tool]]\nname = 'host/claude-code/Bash(command:*rm -rf*)'\ndelta = {}\nrequires = { attention = ['blocked'] }\n[[policy.tool]]\nname = 'mcp/claude-code/Bash'\ndelta = {}";
        let response = run(request(
            policy,
            &[
                (
                    "built-in.appa",
                    "host/archestra/Bash {\n  command: \"rm -rf /\"\n}\nexpect deny",
                ),
                (
                    "mcp.appa",
                    "mcp/claude-code/Bash {\n  command: \"rm -rf /\"\n}\nexpect allow",
                ),
            ],
        ))
        .await;
        assert!(
            response
                .files
                .iter()
                .all(|file| file.status == Status::Passed),
            "{:?}",
            response
                .files
                .iter()
                .map(|file| (&file.path, &file.status, &file.error))
                .collect::<Vec<_>>()
        );
    }

    #[tokio::test]
    async fn unsupported_remedies_are_refused_without_dispatch() {
        let elsewhere = "Validation cannot run \"remote\": it runs the built-in approve, hitl, redact-email, redact-secrets and archestra, and the scripts of a battery.";
        for (extra, error) in [
            (
                "\n[externals.authorities.remote]\nurl = 'https://example.test/authority'\n",
                elsewhere,
            ),
            (
                "\n[externals.authorities.remote]\ncommand = ['touch', '/tmp/forbidden-replay']\n",
                "The effective policy cannot load: the hosted authorities entry \"remote\" runs a local command, which a hosted document cannot declare",
            ),
            (
                "\n[externals.sanitizers.remote]\nbuiltin = 'claude-code'\n",
                elsewhere,
            ),
            (
                "\n[[policy.sanitizer]]\nname = 'remote'\non = ['tool_output']\nbuiltin = 'claude-code'\n\n[policy.sanitizer.permits]\ntrust = { from = 'suspicious', to = 'trusted' }\n",
                elsewhere,
            ),
        ] {
            let response = run(request(
                &format!("{POLICY}{extra}"),
                &[("safe.appa", "mcp/files/read {}\nexpect allow")],
            ))
            .await;
            assert_eq!(response.files[0].status, Status::CannotRun);
            assert_eq!(response.files[0].error.as_deref(), Some(error));
            assert!(response.files[0].steps.is_empty());
        }
    }

    /// A call that lowers trust, then one that needs `trusted`: the block offers `hitl`,
    /// which replay answers in process, so the expectation passes and the file goes on.
    #[tokio::test]
    async fn an_expected_hitl_offer_is_taken_as_approved_and_the_file_goes_on() {
        let policy = format!(
            "{POLICY}\n[[policy.authority]]\nname = 'hitl'\n\n[policy.authority.permits]\ntrust_below = 'trusted'\n\n[externals.authorities.hitl]\nbuiltin = 'hitl'\n"
        );
        let response = run(request(
            &policy,
            &[
                (
                    "review.appa",
                    "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect authority hitl\nmcp/files/read {}\nexpect allow",
                ),
                (
                    "deny.appa",
                    "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny",
                ),
            ],
        ))
        .await;
        let review = &response.files[0];
        assert_eq!(
            review.status,
            Status::Passed,
            "{:?}",
            review
                .steps
                .iter()
                .map(|step| &step.error)
                .collect::<Vec<_>>()
        );
        assert_eq!(review.steps.len(), 3);
        assert_eq!(review.steps[1].actual.as_deref(), Some("authority hitl"));
        // An offered review is not a plain refusal.
        assert_eq!(response.files[1].status, Status::Failed);
        assert_eq!(
            response.files[1].steps[1].actual.as_deref(),
            Some("authority hitl")
        );
    }

    /// A consult endpoint on loopback: the no-op path answers with the host's no-op
    /// annotation, every other path with 503. Each request's head is kept.
    struct Consults {
        base: String,
        heads: Arc<Mutex<Vec<String>>>,
        server: tokio::task::JoinHandle<()>,
    }

    impl Drop for Consults {
        fn drop(&mut self) {
            self.server.abort();
        }
    }

    const NOOP_PATH: &str = "/api/guardrails-policy/annotators/noop";
    /// Where the host serves a battery's scripts, and one that approves refunds up to 100.
    const HELPERS_PATH: &str = "/helpers";
    const REFUND_LIMIT_PATH: &str = "/helpers/install/shop.refund-limit";
    /// A script that acts for a person: without one, the host answers that it knows nobody.
    const READERS_PATH: &str =
        "/helpers/240ece03-3b57-4199-843b-333431a808a5/shop.readers?principal";
    const NOOP_ANSWER: &str = "{\"version\":1,\"answer\":{\"delta\":{},\"requires\":{\"history\":[],\"attention\":[]},\"emits\":[]}}";

    impl Consults {
        async fn start() -> Self {
            // The helper bridge bearer the host publishes; the policy tests set the same.
            unsafe { std::env::set_var("APPA_ARCHESTRA_BRIDGE_TOKEN", "bridge-token") };
            let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
                .await
                .expect("a loopback port");
            let base = format!("http://{}", listener.local_addr().expect("bound"));
            let heads = Arc::new(Mutex::new(Vec::new()));
            let seen = heads.clone();
            let server = tokio::spawn(async move {
                while let Ok((stream, _)) = listener.accept().await {
                    tokio::spawn(answer(stream, seen.clone()));
                }
            });
            Self {
                base,
                heads,
                server,
            }
        }

        fn noop_url(&self) -> String {
            format!("{}{NOOP_PATH}", self.base)
        }

        /// The settings a dispatch compiles with, the `archestra` builtin served here.
        fn defaults(&self) -> HostDefaults {
            HostDefaults {
                archestra: Some(appa_runtime::config::ArchestraEndpoint::new(
                    format!("{}/archestra", self.base),
                    "bridge".into(),
                )),
                ..HostDefaults::new(
                    crate::policy::CONSULT_TIMEOUT,
                    crate::policy::host_max_body_bytes(),
                )
            }
        }

        fn heads(&self) -> Vec<String> {
            self.heads.lock().unwrap().clone()
        }
    }

    #[tokio::test]
    async fn a_policy_with_an_archestra_sanitizer_can_replay() {
        let consults = Consults::start().await;
        let policy = format!(
            "{POLICY}\n[policy.deployment]\ncontext_control = true\n\n[[policy.sanitizer]]\nname = 'scrub'\non = ['tool_output']\n\n[policy.sanitizer.permits]\ntrust = {{ from = 'suspicious', to = 'trusted' }}\n\n[externals.sanitizers.scrub]\nbuiltin = 'archestra'\n"
        );
        let response = run_with(
            request(&policy, &[("read.appa", "mcp/files/read {}\nexpect allow")]),
            consults.defaults(),
        )
        .await;
        assert_eq!(
            response.files[0].status,
            Status::Passed,
            "{:?}",
            response.files[0].error
        );
    }

    /// A refund a battery's script rules on, and an account only a person may close.
    fn shop_policy(consults: &Consults, script: &str) -> String {
        format!(
            "[policy]\nversion = 2\n\n[[policy.tool]]\nname = 'shop__refund'\ndelta = {{}}\nrequires = {{ attention = ['shop.refund'] }}\n\n[[policy.tool]]\nname = 'shop__close'\ndelta = {{}}\nrequires = {{ attention = ['shop.close'] }}\n\n[[policy.authority]]\nname = 'shop.refund-limit'\n[policy.authority.permits]\nattention = ['shop.refund']\n\n[[policy.authority]]\nname = 'hitl'\n[policy.authority.permits]\nattention = ['shop.close']\n\n[externals.authorities.'shop.refund-limit']\nurl = '{}{script}'\ntoken_env = 'APPA_ARCHESTRA_BRIDGE_TOKEN'\n\n[externals.authorities.hitl]\nbuiltin = 'hitl'\n",
            consults.base
        )
    }

    #[tokio::test]
    async fn a_batterys_script_rules_for_itself_and_a_persons_approval_is_stood_in_for() {
        let consults = Consults::start().await;
        let replay = |script: &'static str| {
            let request = request(
                &shop_policy(&consults, script),
                &[
                    (
                        "mixed.appa",
                        "mcp/shop/close {}\nexpect authority hitl\nmcp/shop/refund {\n  amount: 100\n}\nexpect authority shop.refund-limit\nmcp/shop/refund {\n  amount: 101\n}\nexpect authority shop.refund-limit declined",
                    ),
                    (
                        "too-much.appa",
                        "mcp/shop/refund {\n  amount: 101\n}\nexpect authority shop.refund-limit",
                    ),
                ],
            );
            let helpers = format!("{}{HELPERS_PATH}", consults.base);
            let defaults = consults.defaults();
            async move { super::run_with(request, defaults, Some(&helpers), |_| {}).await }
        };

        let response = replay(REFUND_LIMIT_PATH).await;
        let [mixed, too_much] = &response.files[..] else {
            panic!("two files")
        };
        assert_eq!(
            mixed.status,
            Status::Passed,
            "{:?}",
            mixed.steps.last().map(|step| &step.error)
        );
        assert_eq!(
            mixed
                .steps
                .iter()
                .map(|step| step.actual.as_deref())
                .collect::<Vec<_>>(),
            [
                Some("authority hitl"),
                Some("authority shop.refund-limit"),
                Some("authority shop.refund-limit declined")
            ]
        );
        assert_eq!(too_much.status, Status::Failed);
        assert_eq!(
            too_much.steps[0].actual.as_deref(),
            Some("authority shop.refund-limit declined")
        );
        // The person's approval reached nobody: each consult is the script's own.
        assert!(
            consults
                .heads()
                .iter()
                .all(|head| head.contains(REFUND_LIMIT_PATH))
        );

        // A script that does not answer is no approval and no decline.
        let response = replay("/helpers/install/broken").await;
        assert_eq!(response.files[1].status, Status::CannotRun);
        let asked_for = &response.files[1].steps[0].unanswered;
        assert_eq!(asked_for.len(), 1);
        assert_eq!(asked_for[0].name, "shop.refund-limit");

        // An authority behind any other address is not asked at all.
        let asked = consults.heads().len();
        let response = replay("/helpers-elsewhere/ask-a-person").await;
        assert!(
            response
                .files
                .iter()
                .all(|file| file.status == Status::CannotRun && file.steps.is_empty())
        );
        assert_eq!(consults.heads().len(), asked);
    }

    /// A script that acts for a person is told who runs the replay. One that does not is
    /// told nobody.
    #[tokio::test]
    async fn a_batterys_script_acts_for_the_member_who_runs_the_replay() {
        const RUNNER: &str = "runner@example.com";
        let told = async |acts: &str| {
            let consults = Consults::start().await;
            let script = format!(
                "{HELPERS_PATH}/240ece03-3b57-4199-843b-333431a808a5/shop.refund-limit{acts}"
            );
            let request = Request {
                principal: Some(RUNNER.to_owned()),
                ..request(
                    &shop_policy(&consults, &script),
                    &[(
                        "refund.appa",
                        "mcp/shop/refund {\n  amount: 1\n}\nexpect authority shop.refund-limit",
                    )],
                )
            };
            let helpers = format!("{}{HELPERS_PATH}", consults.base);
            super::run_with(request, consults.defaults(), Some(&helpers), |_| {}).await;
            let heads = consults.heads();
            assert!(!heads.is_empty());
            heads.iter().all(|head| {
                head.lines()
                    .any(|line| line.eq_ignore_ascii_case(&format!("x-appa-principal: {RUNNER}")))
            })
        };
        assert!(told("?principal").await);
        assert!(!told("").await);
    }

    /// A validation that starts on its own has no member behind it. What needs one is not a
    /// failure of the policy, whichever ruling the file expects.
    #[tokio::test]
    async fn a_script_that_acts_for_a_person_cannot_run_when_nobody_runs_the_replay() {
        let consults = Consults::start().await;
        let policy = format!(
            "[policy]\nversion = 2\n\n[[policy.annotator]]\nname = 'shop.readers'\nranks = ['suspicious']\naudiences = ['self']\n\n[[policy.tool]]\nname = 'shop__read'\nannotator = 'shop.readers'\n\n[externals.annotators.'shop.readers']\nurl = '{}{READERS_PATH}'\ntoken_env = 'APPA_ARCHESTRA_BRIDGE_TOKEN'\n",
            consults.base
        );
        let files = [
            ("allow.appa", "mcp/shop/read {}\nexpect allow"),
            ("deny.appa", "mcp/shop/read {}\nexpect deny"),
        ];
        let helpers = format!("{}{HELPERS_PATH}", consults.base);
        let replay = async |principal: Option<&str>| {
            let request = Request {
                principal: principal.map(str::to_owned),
                ..request(&policy, &files)
            };
            super::run_with(request, consults.defaults(), Some(&helpers), |_| {})
                .await
                .files
        };
        let nobody = replay(None).await;
        for file in &nobody {
            assert_eq!(file.status, Status::CannotRun, "{}", file.path);
        }
        assert_eq!(nobody[0].steps[0].unanswered[0].name, "shop.readers");
        let [allow, deny] = &replay(Some("runner@example.com")).await[..] else {
            panic!("two files")
        };
        assert_eq!(allow.status, Status::Passed, "{:?}", allow.error);
        assert_eq!(deny.status, Status::Failed);
    }

    async fn answer(mut stream: tokio::net::TcpStream, heads: Arc<Mutex<Vec<String>>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let mut request = Vec::new();
        let mut chunk = [0u8; 8192];
        let head = loop {
            if let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") {
                break end + 4;
            }
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(read) => request.extend_from_slice(&chunk[..read]),
            }
        };
        let head_text = String::from_utf8_lossy(&request[..head]).into_owned();
        let length = head_text
            .lines()
            .filter_map(|line| line.split_once(':'))
            .find(|(name, _)| name.trim().eq_ignore_ascii_case("content-length"))
            .and_then(|(_, value)| value.trim().parse::<usize>().ok())
            .unwrap_or(0);
        while request.len() < head + length {
            match stream.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(read) => request.extend_from_slice(&chunk[..read]),
            }
        }
        let body = serde_json::from_slice::<serde_json::Value>(&request[head..]);
        let path = head_text.split_whitespace().nth(1);
        let response = match path {
            Some(REFUND_LIMIT_PATH) => {
                let amount = body.expect("a consult")["artifact"]["arguments"]["amount"].as_f64();
                let ruling = if amount.is_some_and(|amount| amount <= 100.0) {
                    "approve"
                } else {
                    "deny"
                };
                let answer =
                    serde_json::json!({"version": 1, "answer": {"ruling": ruling}}).to_string();
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
                    answer.len()
                )
            }
            Some(READERS_PATH) => {
                let named = head_text
                    .lines()
                    .any(|line| line.to_ascii_lowercase().starts_with("x-appa-principal:"));
                let answer = if named {
                    NOOP_ANSWER
                } else {
                    "{\"version\":1,\"refusal\":{\"principal\":\"unknown\"}}"
                };
                format!(
                    "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{answer}",
                    answer.len()
                )
            }
            Some(NOOP_PATH) => format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{NOOP_ANSWER}",
                NOOP_ANSWER.len()
            ),
            _ => {
                "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                    .to_string()
            }
        };
        heads.lock().unwrap().push(head_text);
        let _ = stream.write_all(response.as_bytes()).await;
        let _ = stream.shutdown().await;
    }

    /// The default policy's shape: a catch-all routed to the host's no-op endpoint, one
    /// tool labelled by the `archestra` model builtin, and an audience source on the
    /// helper bridge that reads a host token.
    fn annotated_policy(noop_url: &str) -> String {
        format!(
            "[policy]\nversion = 2\n\n[policy.audience]\ninternal = ['org:members']\n\n[[policy.annotator]]\nname = 'noop'\n\n[[policy.annotator]]\nname = 'run-command'\nbuiltin = 'archestra'\nranks = ['suspicious', 'trusted']\nmarks = []\neffects = []\n\n[[policy.tool]]\nname = 'files__read'\ndelta = {{ trust = 'suspicious' }}\n\n[[policy.tool]]\nname = 'mail__send'\ndelta = {{}}\nrequires = {{ trust = 'trusted' }}\n\n[[policy.tool]]\nname = 'shell__run_command'\nannotator = 'run-command'\n\n[[policy.tool]]\nname = 'files__internal'\ndelta = {{ audience = ['internal'] }}\n\n[[policy.tool]]\nname = 'notes__share'\ndelta = {{}}\nrequires = {{ audience = {{ contains = ['@org:user/bob'] }} }}\n\n[[policy.tool]]\nname = '*'\nannotator = 'noop'\n\n[externals.annotators.noop]\nurl = '{noop_url}'\n\n[externals.audience.org]\nurl = 'http://127.0.0.1:9/helpers/org'\ntoken_env = 'APPA_ARCHESTRA_BRIDGE_TOKEN'\nselectors = [{{ template = 'members', feeds = 'internal' }}, {{ template = 'user/<user>' }}]\n"
        )
    }

    fn live_request(policy: &str, files: &[(&str, &str)], extra: serde_json::Value) -> Request {
        let mut input = serde_json::json!({
            "content": policy,
            "files": files.iter().map(|(path, content)| serde_json::json!({"path": path, "content": content})).collect::<Vec<_>>(),
        });
        input
            .as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        Request::parse(&input.to_string()).expect("bounded request")
    }

    #[tokio::test]
    async fn the_host_noop_annotator_is_consulted_and_decisions_are_real() {
        let consults = Consults::start().await;
        let response = run_with(
            live_request(
                &annotated_policy(&consults.noop_url()),
                &[
                    (
                        "pass.appa",
                        "mcp/notes/list {}\nexpect allow\nmcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny",
                    ),
                    ("fail.appa", "mcp/notes/list {}\nexpect deny"),
                ],
                serde_json::json!({}),
            ),
            consults.defaults(),
        )
        .await;
        assert_eq!(
            response.files[0].status,
            Status::Passed,
            "{:?} {:?}",
            response.files[0].error,
            response.files[0]
                .steps
                .iter()
                .map(|step| &step.error)
                .collect::<Vec<_>>()
        );
        assert_eq!(
            response.files[0].steps.len(),
            3,
            "{:?}",
            response.files[0].error
        );
        assert_eq!(response.files[1].status, Status::Failed);
        assert_eq!(response.files[1].steps[0].actual.as_deref(), Some("allow"));
        assert!(
            consults
                .heads()
                .iter()
                .any(|head| head.starts_with(&format!("POST {NOOP_PATH} ")))
        );
    }

    #[tokio::test]
    async fn the_archestra_annotator_is_asked_live_under_the_replay_context() {
        let consults = Consults::start().await;
        let response = run_with(
            live_request(
                &annotated_policy(&consults.noop_url()),
                &[(
                    "model.appa",
                    "mcp/notes/list {}\nexpect allow\nmcp/shell/run_command {}\nexpect allow\nmcp/notes/list {}\nexpect allow",
                )],
                serde_json::json!({"annotatorContext": "replay-token"}),
            ),
            consults.defaults(),
        )
        .await;
        let file = &response.files[0];
        // The endpoint answered 503: the step it decides cannot run and ends the file.
        assert_eq!(file.status, Status::CannotRun);
        assert_eq!(
            file.steps
                .iter()
                .map(|step| (step.line, step.status))
                .collect::<Vec<_>>(),
            [(1, Status::Passed), (3, Status::CannotRun)]
        );
        let asked: Vec<String> = consults
            .heads()
            .into_iter()
            .filter(|head| head.starts_with("POST /archestra "))
            .collect();
        assert!(!asked.is_empty());
        assert!(asked.iter().all(|head| {
            head.to_ascii_lowercase()
                .contains("x-archestra-openappa-context: replay-token")
        }));
    }

    #[tokio::test]
    async fn a_model_annotator_is_consulted_instead_of_refusing_the_run() {
        let consults = Consults::start().await;
        let policy = format!(
            "{}\n[[policy.annotator]]\nname = 'classifier'\nbuiltin = 'jev'\nranks = ['suspicious', 'trusted']\naudiences = ['self', 'internal']\nmarks = []\neffects = []\n\n[externals.jev]\ntoken_env = 'APPA_PROVIDER_JEV_API_KEY'\n",
            annotated_policy(&consults.noop_url()).replace(
                "name = 'shell__run_command'\nannotator = 'run-command'",
                "name = 'shell__run_command'\nannotator = 'classifier'",
            )
        );
        // The classifier asks this endpoint, with the key the host resolved, in place of
        // TypeSafe's; it answers 503, so the step it decides cannot run.
        unsafe {
            std::env::set_var(
                "APPA_PROVIDER_JEV_API_URL",
                format!("{}/jev", consults.base),
            )
        };
        let response = run_with(
            live_request(
                &policy,
                &[
                    ("plain.appa", "mcp/notes/list {}\nexpect allow"),
                    (
                        "classified.appa",
                        "mcp/notes/list {}\nexpect allow\nmcp/shell/run_command {}\nexpect allow",
                    ),
                ],
                serde_json::json!({"credentials": {"APPA_PROVIDER_JEV_API_KEY": "jev-key"}}),
            ),
            consults.defaults(),
        )
        .await;
        assert_eq!(
            response.files[0].status,
            Status::Passed,
            "{:?}",
            response.files[0].error
        );
        assert_eq!(response.files[1].status, Status::CannotRun);
        assert_eq!(response.files[1].error, None);
        assert_eq!(
            response.files[1]
                .steps
                .iter()
                .map(|step| step.status)
                .collect::<Vec<_>>(),
            [Status::Passed, Status::CannotRun]
        );
        let asked: Vec<String> = consults
            .heads()
            .into_iter()
            .filter(|head| head.starts_with("POST /jev "))
            .collect();
        assert!(!asked.is_empty());
        assert!(asked.iter().all(|head| head.contains("jev-key")));
    }

    #[tokio::test]
    async fn a_check_needing_audience_members_cannot_run_without_an_answer() {
        let consults = Consults::start().await;
        let statuses = |response: &Response| {
            response.files[0]
                .steps
                .iter()
                .map(|step| (step.line, step.status))
                .collect::<Vec<_>>()
        };
        let unanswered = |response: &Response| {
            response.files[0]
                .steps
                .iter()
                .map(|step| {
                    step.unanswered
                        .iter()
                        .map(|external| (external.role, external.name.clone()))
                        .collect::<Vec<_>>()
                })
                .collect::<Vec<_>>()
        };
        let org = || vec![(ExternalRole::AudienceSource, "org".to_owned())];
        for expect in ["allow", "deny"] {
            let response = run_with(
                live_request(
                    &annotated_policy(&consults.noop_url()),
                    &[(
                        "audience.appa",
                        &format!("mcp/notes/share {{}}\nexpect allow\nmcp/files/internal {{}}\nexpect allow\nmcp/notes/share {{}}\nexpect {expect}\nmcp/notes/list {{}}\nexpect allow"),
                    )],
                    serde_json::json!({}),
                ),
                consults.defaults(),
            )
            .await;
            assert_eq!(response.files[0].status, Status::CannotRun);
            assert_eq!(
                statuses(&response),
                [
                    (1, Status::Passed),
                    (3, Status::Passed),
                    (5, Status::CannotRun)
                ]
            );
            assert_eq!(unanswered(&response), [vec![], vec![], org()]);
        }
        // A denial earlier in the file on trust alone is decided: replay stops at the call
        // whose audience went unanswered.
        let response = run_with(
            live_request(
                &annotated_policy(&consults.noop_url()),
                &[(
                    "earlier-deny.appa",
                    "mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny\nmcp/files/internal {}\nexpect allow\nmcp/notes/share {}\nexpect deny",
                )],
                serde_json::json!({}),
            ),
            consults.defaults(),
        )
        .await;
        assert_eq!(
            statuses(&response),
            [
                (1, Status::Passed),
                (3, Status::Passed),
                (5, Status::Passed),
                (7, Status::CannotRun)
            ]
        );
        assert_eq!(unanswered(&response), [vec![], vec![], vec![], org()]);
    }

    #[tokio::test]
    async fn empty_and_malformed_files_are_not_passing_tests() {
        let response = run(request(
            POLICY,
            &[
                ("empty.appa", "# no checks"),
                ("broken.appa", "files__read {}\nexpect allow"),
            ],
        ))
        .await;
        assert!(
            response
                .files
                .iter()
                .all(|file| file.status == Status::CannotRun)
        );
        assert!(
            response.files[1]
                .error
                .as_ref()
                .expect("syntax error")
                .contains(":1:")
        );
    }

    #[tokio::test]
    async fn other_hosts_and_agent_names_cannot_bypass_archestra_call_derivation() {
        let policy = "[policy]\nversion = 2\n[[policy.tool]]\nname = '*'\ndelta = {}";
        let response = run(request(
            policy,
            &[
                ("other-host.appa", "host/shell/read {}\nexpect allow"),
                ("agent.appa", "agent/kagent/helper {}\nexpect allow"),
            ],
        ))
        .await;
        assert!(
            response
                .files
                .iter()
                .all(|file| file.status == Status::CannotRun)
        );
        assert!(response.files.iter().all(|file| file.steps.is_empty()));
    }

    #[test]
    fn duplicate_paths_and_unbounded_input_are_rejected() {
        for files in [
            serde_json::json!([{"path":"../unsafe.appa","content":""}]),
            serde_json::json!([{"path":"same.appa","content":""},{"path":"same.appa","content":""}]),
            serde_json::json!([{"path":"large.appa","content":"x".repeat(MAX_FILE_BYTES + 1)}]),
        ] {
            assert!(
                Request::parse(&serde_json::json!({"content":POLICY,"files":files}).to_string())
                    .is_err()
            );
        }
        let files = serde_json::json!([{"path":"scenario.appa","content":""}]);
        let policy = "#".repeat(MAX_POLICY_BYTES + 1);
        assert!(
            Request::parse(&serde_json::json!({"content":policy,"files":files}).to_string())
                .is_err()
        );
    }

    #[test]
    fn inspection_counts_steps_and_preserves_distinct_tool_order_without_a_policy() {
        let input = serde_json::json!({"files":[{"path":"scenario.appa","content":"mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect deny\nmcp/files/read {}\nexpect allow"}]}).to_string();
        let response = inspect(&input).expect("valid scenario");
        assert_eq!(response.files[0].tools, ["mcp/files/read", "mcp/mail/send"]);
        assert_eq!(response.files[0].assertion_count, Some(3));
        assert_eq!(response.files[0].error, None);
    }

    #[test]
    fn inspection_does_not_report_partial_coverage_and_keeps_valid_empty_files() {
        let input = serde_json::json!({"files":[{"path":"broken.appa","content":"mcp/files/read {}\nexpect allow\nmcp/mail/send {}\nexpect maybe"},{"path":"empty.appa","content":"# no steps"},{"path":"other-host.appa","content":"host/shell/run {}\nexpect allow"}]}).to_string();
        let response = inspect(&input).expect("bounded request");
        assert!(response.files[0].tools.is_empty());
        assert_eq!(response.files[0].assertion_count, None);
        assert!(
            response.files[0]
                .error
                .as_ref()
                .expect("parse error")
                .contains(":4:")
        );
        assert_eq!(response.files[1].assertion_count, Some(0));
        assert!(response.files[1].tools.is_empty());
        assert_eq!(response.files[1].error, None);
        assert_eq!(response.files[2].tools, ["host/shell/run"]);
        assert_eq!(response.files[2].assertion_count, Some(1));
        assert!(
            inspect("{\"files\":[]}")
                .expect("empty collection")
                .files
                .is_empty()
        );
    }

    #[test]
    fn inspection_caps_utf8_bytes_and_file_count() {
        for files in [
            serde_json::json!([{"path":"large.appa","content":"é".repeat(32769)}]),
            serde_json::json!((0..=MAX_FILES).map(|index| serde_json::json!({"path":format!("{index}.appa"),"content":""})).collect::<Vec<_>>()),
            serde_json::json!((0..9).map(|index| serde_json::json!({"path":format!("{index}.appa"),"content":"x".repeat(65536)})).collect::<Vec<_>>()),
        ] {
            assert!(inspect(&serde_json::json!({"files":files}).to_string()).is_err());
        }
    }

    #[test]
    fn engine_version_names_the_pinned_openappa_rev() {
        let pinned = include_str!("../Cargo.toml")
            .lines()
            .find(|line| line.contains("github.com/archestra-ai/OpenAPPA.git"))
            .and_then(|line| line.split("rev = \"").nth(1))
            .and_then(|rest| rest.split('"').next())
            .expect("Cargo.toml pins an OpenAPPA rev");
        assert!(
            ENGINE_VERSION.starts_with(&format!("{pinned}:")),
            "{ENGINE_VERSION} does not name the pinned rev {pinned}"
        );
    }
}
