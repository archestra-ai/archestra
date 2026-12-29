//! The agent's tools: nitpicker's read_file/grep/glob, read-only git over a fixed argv, the two
//! host tools relayed over the socket, and the terminal `finish_curation`.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::ffi::OsString;
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nitpicker_agent::tools::Tool;
use rig_core::completion::ToolDefinition;
use rig_core::completion::message::ToolName;
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;
use tokio::process::Command;

use crate::ipc::{
    CuratorOutput, EVIDENCE_ROOT, HostToolName, InsightId, JsonObject, PendingProposal,
    ResolveTargetArgs, ResolveTargetResult, SkipReason, Skipped, SubmitProposalArgs,
    SubmitProposalResult,
};
use crate::model_args::{ModelResolveTargetArgs, ModelSubmitProposalArgs};
use crate::relay::{HostLink, lock};

pub const FINISH_TOOL: &str = "finish_curation";
/// The tools the host answers over the socket, keyed by the id of the model's call.
#[cfg_attr(not(feature = "claude"), allow(dead_code))]
pub(crate) const HOST_TOOLS: [&str; 2] = ["resolve_target", "submit_proposal"];
pub const SKIP_TOOL: &str = "skip_insights";
pub const STATUS_TOOL: &str = "curation_status";
const STATUS_DEFAULT_LIMIT: usize = 50;
const STATUS_MAX_LIMIT: usize = 100;
const STATUS_WHAT_MAX_CHARS: usize = 140;
/// Cap `curation_status` output well below the agent's 50 kB tool-result limit.
const STATUS_MAX_BYTES: usize = 40 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(30);
const GIT_LOG_DEFAULT_COUNT: u64 = 20;
const GIT_LOG_MAX_COUNT: u64 = 50;
/// Past this, git's output is cut and git stopped, so a huge patch is never held whole. Under
/// the agent's 50 kB tool-result cap, so the model reads this cut and its note, not the agent's.
const GIT_OUTPUT_MAX_BYTES: usize = 48 * 1024;
const GIT_STDERR_MAX_BYTES: u64 = 4 * 1024;
const GIT_OUTPUT_CUT: &str =
    "\n[Output cut at 48 KiB: git was stopped. Name a path to see a smaller part.]\n";
const GLOB_MAX_RESULTS: usize = 200;
/// The most `read_file` reads of a file, and the largest file `grep` searches: a file is never
/// held whole past this. Far over the agent's 50 kB tool-result cap.
const READ_MAX_BYTES: u64 = 1024 * 1024;
const GREP_MAX_MATCHES: usize = 100;
/// `read_file`'s note when it stopped at `READ_MAX_BYTES`.
const READ_CUT: &str = "[File cut at 1 MiB: later lines are not shown. Use grep to find them.]\n";
const SHALLOW_NOTE: &str = "Note: the checkout is a shallow clone; history before its oldest commit is unknown, not absent.";

type ToolFuture = Pin<Box<dyn std::future::Future<Output = eyre::Result<String>> + Send>>;
pub type ToolMap = HashMap<String, Arc<dyn Tool>>;

/// A commit id: lowercase hex only, so it can never be read as a git option or revision syntax.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CommitSha(String);

impl CommitSha {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let valid = (7..=64).contains(&raw.len())
            && raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        match valid {
            true => Ok(Self(raw.to_owned())),
            false => Err(format!("{raw:?} is not a commit id (7-64 lowercase hex)")),
        }
    }
}

/// The checkout the repo tools read, canonicalized so path checks compare like with like.
#[derive(Clone, Debug)]
pub struct Checkout {
    pub root: PathBuf,
    pub commit: CommitSha,
}

/// Which tree a file tool reads.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Area {
    Repo,
    /// The host's evidence dir, which the model sees as [`EVIDENCE_ROOT`].
    Evidence,
}

/// One tree the file tools read, canonical so path checks compare like with like.
#[derive(Clone, Debug)]
struct Root {
    area: Area,
    path: PathBuf,
}

impl Root {
    fn name(&self) -> &'static str {
        match self.area {
            Area::Repo => "the repository",
            Area::Evidence => EVIDENCE_ROOT,
        }
    }

    /// A path inside this root as the model sees it: repo-relative, or under `/evidence`, never
    /// the host's own location of the evidence dir.
    fn show(&self, full: &Path) -> String {
        let relative = full.strip_prefix(&self.path).unwrap_or(full);
        match self.area {
            Area::Repo => relative.display().to_string(),
            Area::Evidence if relative.as_os_str().is_empty() => EVIDENCE_ROOT.to_owned(),
            Area::Evidence => format!("{EVIDENCE_ROOT}/{}", relative.display()),
        }
    }

    /// `relative` resolved (links followed) inside this root, and outside any `.git` of the
    /// checkout, which holds no text worth reading and pack files of any size. `raw` is what the
    /// model wrote, for the errors.
    fn resolve(&self, relative: &str, raw: &str) -> eyre::Result<PathBuf> {
        let name = self.name();
        let full = self.path.join(relative).canonicalize().map_err(|err| {
            eyre::eyre!("cannot resolve path {raw:?}: {err}. Only files in {name} are accessible.")
        })?;
        let Ok(inside) = full.strip_prefix(&self.path) else {
            eyre::bail!("access denied: {raw:?} is outside {name}");
        };
        if self.area == Area::Repo && inside.components().any(|c| c.as_os_str() == ".git") {
            eyre::bail!(
                "access denied: {raw:?} is inside .git; use git_log or git_show for history"
            );
        }
        Ok(full)
    }
}

/// The trees the file tools read: there is at least one.
#[derive(Clone, Debug)]
enum FileRoots {
    Repo(Root),
    /// A personal scope: no checkout, only the evidence.
    Evidence(Root),
    Both {
        repo: Root,
        evidence: Root,
    },
}

impl FileRoots {
    fn new(repo: Option<&Path>, evidence: Option<&Path>) -> Option<Self> {
        let root = |area, path: &Path| Root {
            area,
            path: path.to_path_buf(),
        };
        match (repo, evidence) {
            (None, None) => None,
            (Some(repo), None) => Some(Self::Repo(root(Area::Repo, repo))),
            (None, Some(evidence)) => Some(Self::Evidence(root(Area::Evidence, evidence))),
            (Some(repo), Some(evidence)) => Some(Self::Both {
                repo: root(Area::Repo, repo),
                evidence: root(Area::Evidence, evidence),
            }),
        }
    }

    /// Where a search with no path looks: the repo when there is one.
    fn default_root(&self) -> &Root {
        match self {
            Self::Repo(repo) | Self::Both { repo, .. } => repo,
            Self::Evidence(evidence) => evidence,
        }
    }

    /// The root a model-written path names, and the path relative to it. `/evidence` and
    /// `/evidence/...` name the evidence dir; anything else (a relative `evidence/...` too) is
    /// the repo's.
    fn route<'a>(&self, raw: &'a str) -> eyre::Result<(&Root, &'a str)> {
        let in_evidence = match raw.strip_prefix(EVIDENCE_ROOT) {
            Some("") => Some(""),
            Some(rest) => rest
                .strip_prefix('/')
                .map(|rest| rest.trim_start_matches('/')),
            None => None,
        };
        match (self, in_evidence) {
            (Self::Evidence(evidence) | Self::Both { evidence, .. }, Some(rest)) => {
                Ok((evidence, rest))
            }
            (Self::Repo(_), Some(_)) => {
                eyre::bail!("{raw:?}: there is no {EVIDENCE_ROOT} in this scope")
            }
            (Self::Repo(repo) | Self::Both { repo, .. }, None) => Ok((repo, raw)),
            (Self::Evidence(_), None) => eyre::bail!(
                "access denied: {raw:?}: this scope has no repository checkout; only paths under \
                 {EVIDENCE_ROOT}/ are readable"
            ),
        }
    }

    /// What the file tools' descriptions add about `/evidence`; nothing without it, so a scope
    /// without evidence keeps the tool definitions it always had.
    fn note(&self) -> Option<&'static str> {
        match self {
            Self::Repo(_) => None,
            Self::Both { .. } => Some(
                " Paths starting with /evidence/ read the insights' evidence files; any other \
                 path, a relative 'evidence/...' too, is repository-relative.",
            ),
            Self::Evidence(_) => Some(
                " This scope has no repository: only paths under /evidence/ (the insights' \
                 evidence files) are readable.",
            ),
        }
    }

    /// `definition` with [`Self::note`] added, and its `path` parameter described to match.
    fn describe(&self, mut definition: ToolDefinition) -> ToolDefinition {
        let Some(note) = self.note() else {
            return definition;
        };
        definition.description.push_str(note);
        let path = match self {
            Self::Evidence(_) => "A path under /evidence/.",
            Self::Repo(_) | Self::Both { .. } => {
                "A repository-relative path, or a path under /evidence/."
            }
        };
        if let Some(described) = definition
            .parameters
            .pointer_mut("/properties/path/description")
        {
            *described = json!(path);
        }
        definition
    }
}

/// Compact summary of one insight in the scope's brief order, for `curation_status`.
#[derive(Clone, Debug)]
pub struct InsightSummary {
    pub insight_id: InsightId,
    pub weight: Option<f64>,
    pub what: String,
    pub evidence_file: Option<String>,
}

/// The insights of the scope, and the open proposals of earlier runs that answer some of them.
struct ScopeInsights {
    all: BTreeSet<InsightId>,
    pending: Vec<PendingProposal>,
}

impl ScopeInsights {
    /// A skip says what becomes of the open proposal, or it would stay in front of people with
    /// nobody having decided so. All that the batch leaves open are told of at once.
    fn check(&self, batch: &BTreeMap<InsightId, Skipped>) -> Result<(), FinishRefusal> {
        let mut left_open = BTreeSet::new();
        for (id, skipped) in batch {
            let of_pending = matches!(
                skipped.category,
                SkipReason::PendingStands | SkipReason::WithdrawPending
            );
            let has_pending =
                (self.pending.iter()).any(|p| p.is_open() && p.insight_ids.contains(id));
            match (has_pending, of_pending) {
                (true, false) => {
                    left_open.insert(id);
                }
                (false, true) => return Err(FinishRefusal::NothingPending(id.clone())),
                (true, true) | (false, false) => {}
            }
        }
        if left_open.is_empty() {
            return Ok(());
        }
        let told = self.pending.iter().filter(|p| p.is_open()).filter_map(|p| {
            let ids = p.insight_ids.iter().filter(|id| left_open.contains(id));
            let insight_ids: Vec<InsightId> = ids.cloned().collect();
            (!insight_ids.is_empty()).then(|| PendingProposal {
                insight_ids,
                ..p.clone()
            })
        });
        Err(FinishRefusal::PendingLeftOpen(told.collect()))
    }

    /// The open proposals `submitted` would replace with one of the same kind: often the same
    /// again in other words, which people would have to read twice. One that adds policy rules
    /// does more by itself.
    fn restated(&self, submitted: &SubmitProposalArgs) -> Vec<&PendingProposal> {
        let brings_policy = (submitted.handoff.as_ref()).is_some_and(|h| h.policy.is_some());
        let same = |p: &&PendingProposal| {
            p.is_open()
                && p.change == submitted.change
                && (p.has_policy || !brings_policy)
                && (p.insight_ids.iter()).any(|id| submitted.insight_ids.contains(id))
        };
        self.pending.iter().filter(same).collect()
    }

    /// The proposals an earlier run hid for the insights `submitted` acts on, whatever their
    /// kind: what was found settled then is not proposed again unawares.
    fn hidden(&self, submitted: &SubmitProposalArgs) -> Vec<&PendingProposal> {
        let of_same = |p: &&PendingProposal| {
            !p.is_open() && (p.insight_ids.iter()).any(|id| submitted.insight_ids.contains(id))
        };
        self.pending.iter().filter(of_same).collect()
    }
}

/// A skip as the model sends it: `Skipped`, and for one that goes back on an earlier skip, why.
#[derive(Clone, Debug, PartialEq, serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ModelSkip {
    insight_id: InsightId,
    category: SkipReason,
    detail: String,
    #[serde(default)]
    first_reason_missed: Option<String>,
}

impl ModelSkip {
    fn says_what_was_missed(&self) -> bool {
        (self.first_reason_missed.as_deref()).is_some_and(|m| !m.trim().is_empty())
    }
}

impl From<ModelSkip> for Skipped {
    fn from(skip: ModelSkip) -> Self {
        Self {
            insight_id: skip.insight_id,
            category: skip.category,
            detail: skip.detail,
        }
    }
}

/// Deterministic progress ledger reconstructed from replayed tool calls.
#[derive(Default)]
struct CuratorLedger {
    /// Insights covered by an accepted proposal.
    covered: BTreeSet<InsightId>,
    /// Insights skipped via `skip_insights` or partial `finish_curation`.
    skipped: BTreeMap<InsightId, Skipped>,
    /// The first skip of each insight that was refused for its open proposal: what the agent
    /// found before it saw that proposal.
    unprompted: BTreeMap<InsightId, Skipped>,
}

impl CuratorLedger {
    /// The first skip that `skip` goes back on without a word: it found nothing left to fix, and
    /// the open proposal alone is no evidence that something is.
    fn gone_back_on(&self, skip: &ModelSkip) -> Option<&Skipped> {
        let first = self.unprompted.get(&skip.insight_id)?;
        let nothing_to_fix = matches!(
            first.category,
            SkipReason::AlreadyCovered | SkipReason::NotActionable
        );
        (nothing_to_fix
            && skip.category == SkipReason::PendingStands
            && !skip.says_what_was_missed())
        .then_some(first)
    }

    fn record_accepted(&mut self, ids: impl IntoIterator<Item = InsightId>) -> usize {
        let mut newly_covered = 0usize;
        for id in ids {
            let was_accounted = self.is_accounted(&id);
            self.skipped.remove(&id);
            self.covered.insert(id);
            if !was_accounted {
                newly_covered += 1;
            }
        }
        newly_covered
    }

    fn is_accounted(&self, id: &InsightId) -> bool {
        self.covered.contains(id) || self.skipped.contains_key(id)
    }

    /// Atomically validates `entries` against `known` and `self.covered`, then commits
    /// them into `self.skipped`. Returns `(accepted_count, newly_added_count)`.
    /// When `drop_invalid` is true (last-turn salvage), invalid entries are dropped instead of
    /// failing the batch.
    fn record_skips(
        &mut self,
        entries: Vec<ModelSkip>,
        known: &ScopeInsights,
        drop_invalid: bool,
    ) -> Result<(usize, usize), FinishRefusal> {
        let mut staged: BTreeMap<InsightId, Skipped> = BTreeMap::new();
        let mut gone_back_on = Vec::new();
        for skipped in entries {
            let id = &skipped.insight_id;
            if !known.all.contains(id) {
                if drop_invalid {
                    continue;
                }
                return Err(FinishRefusal::Unknown(id.clone()));
            }
            if self.covered.contains(id) {
                if drop_invalid {
                    continue;
                }
                return Err(FinishRefusal::Covered(id.clone()));
            }
            let first = self.gone_back_on(&skipped).cloned();
            let skipped = Skipped::from(skipped);
            let id = &skipped.insight_id;
            if let Some(prev) = staged.get(id) {
                if prev == &skipped {
                    continue;
                }
                if drop_invalid {
                    continue;
                }
                return Err(FinishRefusal::Twice(id.clone()));
            }
            gone_back_on.extend(first);
            staged.insert(id.clone(), skipped);
        }
        // With no turn left to correct it, the reason given is worth more than none.
        if !drop_invalid {
            if let Err(refusal) = known.check(&staged) {
                if let FinishRefusal::PendingLeftOpen(open) = &refusal {
                    for id in open.iter().flat_map(|p| &p.insight_ids) {
                        let Some(first) = staged.get(id) else {
                            continue;
                        };
                        (self.unprompted.entry(id.clone())).or_insert_with(|| first.clone());
                    }
                }
                return Err(refusal);
            }
            if !gone_back_on.is_empty() {
                return Err(FinishRefusal::GoneBackOn(gone_back_on));
            }
        }
        let accepted = staged.len();
        let before = self.skipped.len();
        self.skipped.extend(staged);
        let newly_added = self.skipped.len().saturating_sub(before);
        Ok((accepted, newly_added))
    }
}

pub fn build_tools(
    checkout: Option<&Checkout>,
    evidence_dir: Option<&Path>,
    link: &Arc<HostLink>,
    insights: Vec<InsightSummary>,
    pending: &[PendingProposal],
    max_turns: usize,
    result: Arc<Mutex<Option<CuratorOutput>>>,
) -> ToolMap {
    let known_insights = Arc::new(ScopeInsights {
        all: insights.iter().map(|i| i.insight_id.clone()).collect(),
        pending: pending.to_vec(),
    });
    let insights = Arc::new(insights);
    let ledger = Arc::new(Mutex::new(CuratorLedger::default()));
    let has_evidence = evidence_dir.is_some();
    let mut tools: Vec<Arc<dyn Tool>> = vec![
        Arc::new(ResolveTargetTool {
            link: Arc::clone(link),
        }),
        Arc::new(SubmitProposalTool {
            link: Arc::clone(link),
            known_insights: Arc::clone(&known_insights),
            ledger: Arc::clone(&ledger),
        }),
        Arc::new(SkipInsightsTool {
            link: Arc::clone(link),
            known_insights: Arc::clone(&known_insights),
            ledger: Arc::clone(&ledger),
        }),
        Arc::new(CurationStatusTool {
            insights,
            ledger: Arc::clone(&ledger),
            has_evidence,
        }),
        Arc::new(FinishTool {
            link: Arc::clone(link),
            max_turns,
            known_insights,
            ledger,
            has_evidence,
            result,
        }),
    ];
    if let Some(roots) = FileRoots::new(checkout.map(|c| c.root.as_path()), evidence_dir) {
        let roots = Arc::new(roots);
        tools.extend([
            Arc::new(ReadFileTool {
                roots: Arc::clone(&roots),
            }) as Arc<dyn Tool>,
            Arc::new(GrepTool {
                roots: Arc::clone(&roots),
            }),
            Arc::new(GlobTool { roots }),
        ]);
    }
    if let Some(checkout) = checkout {
        tools.extend([
            Arc::new(GitLogTool {
                checkout: checkout.clone(),
            }) as Arc<dyn Tool>,
            Arc::new(GitShowTool {
                checkout: checkout.clone(),
            }),
        ]);
    }
    tools.into_iter().map(|tool| (tool.name(), tool)).collect()
}

pub(crate) fn definition(name: &str, description: &str, parameters: Value) -> ToolDefinition {
    ToolDefinition {
        name: ToolName::new(name).expect("tool names are non-empty literals"),
        annotations: Default::default(),
        description: description.to_owned(),
        parameters,
    }
}

fn parse_args<T: DeserializeOwned>(args: Value) -> eyre::Result<T> {
    serde_json::from_value(args).map_err(|err| eyre::eyre!("invalid arguments: {err}"))
}

/// A path relative to `inside` (a name for the errors): no absolute path, no `..`, so it cannot
/// leave its root even when it names nothing that exists (git history, a glob pattern).
fn confined_path(raw: &str, inside: &str) -> eyre::Result<String> {
    let path = Path::new(raw);
    let escapes = raw.is_empty()
        || path.is_absolute()
        || raw.starts_with('\\')
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_) | Component::CurDir));
    match escapes {
        true => eyre::bail!("access denied: {raw:?} must be a path inside {inside}"),
        false => Ok(raw.to_owned()),
    }
}

/// What a git invocation printed: all of it, or its first `GIT_OUTPUT_MAX_BYTES`.
#[derive(Debug, PartialEq, Eq)]
enum GitOutput {
    Complete(String),
    Cut(String),
}

impl GitOutput {
    fn into_text(self) -> String {
        match self {
            Self::Complete(text) => text,
            Self::Cut(mut text) => {
                text.push_str(GIT_OUTPUT_CUT);
                text
            }
        }
    }
}

/// One read-only git invocation in the checkout. The argv is built by the tools, never taken
/// from the model; config, credentials, lazy fetches and lock writes are all off.
async fn run_git(checkout: &Checkout, args: Vec<OsString>) -> eyre::Result<GitOutput> {
    let root = checkout.root.as_os_str();
    let mut safe_directory = OsString::from("safe.directory=");
    safe_directory.push(root);
    let mut command = Command::new("git");
    command
        .env_clear()
        .envs(std::env::var_os("PATH").map(|path| ("PATH", path)))
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_OPTIONAL_LOCKS", "0")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_ATTR_NOSYSTEM", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_ALL", "C")
        .arg("-C")
        .arg(root)
        .args(["--no-pager", "--literal-pathspecs"])
        .args(["-c", "core.fsmonitor=false"])
        .args(["-c", "protocol.allow=never"])
        .args(["-c", "credential.helper="])
        .arg("-c")
        .arg(safe_directory)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    tokio::time::timeout(GIT_TIMEOUT, capped_output(command))
        .await
        .map_err(|_| eyre::eyre!("git took longer than {}s", GIT_TIMEOUT.as_secs()))?
}

/// Read the child's stdout up to the cap, killing it as soon as it prints more.
async fn capped_output(mut command: Command) -> eyre::Result<GitOutput> {
    let mut child = command.spawn()?;
    let (Some(stdout), Some(mut stderr)) = (child.stdout.take(), child.stderr.take()) else {
        eyre::bail!("git started without its output pipes");
    };
    // Drained alongside: a child blocked on a full stderr pipe would never finish stdout.
    let errors = tokio::spawn(async move {
        let mut kept = Vec::new();
        let _ = (&mut stderr)
            .take(GIT_STDERR_MAX_BYTES)
            .read_to_end(&mut kept)
            .await;
        let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
        kept
    });
    let cap = u64::try_from(GIT_OUTPUT_MAX_BYTES).unwrap_or(u64::MAX);
    let mut out = Vec::new();
    stdout
        .take(cap.saturating_add(1))
        .read_to_end(&mut out)
        .await?;
    if out.len() > GIT_OUTPUT_MAX_BYTES {
        // Its exit status is the kill's: the output so far is the answer.
        let _ = child.start_kill();
        child.wait().await?;
        errors.abort();
        // Cut after decoding: replacement characters may make the text longer than its bytes.
        let mut text = String::from_utf8_lossy(&out).into_owned();
        let mut end = GIT_OUTPUT_MAX_BYTES.min(text.len());
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
        return Ok(GitOutput::Cut(text));
    }
    let status = child.wait().await?;
    let stderr = errors.await.unwrap_or_default();
    if !status.success() {
        eyre::bail!(
            "git failed: {}\n(on a shallow clone a missing commit means its history is unknown)",
            String::from_utf8_lossy(&stderr).trim()
        );
    }
    Ok(GitOutput::Complete(
        String::from_utf8_lossy(&out).into_owned(),
    ))
}

/// The text of a file's first bytes: cut back to its last whole line when `cut`, so no line (or
/// character) is shown in part.
fn text_of(mut bytes: Vec<u8>, cut: bool) -> eyre::Result<String> {
    if cut {
        match bytes.iter().rposition(|b| *b == b'\n') {
            Some(end) => bytes.truncate(end + 1),
            None => {
                if let Err(err) = std::str::from_utf8(&bytes)
                    && err.error_len().is_none()
                {
                    bytes.truncate(err.valid_up_to());
                }
            }
        }
    }
    String::from_utf8(bytes)
        .map_err(|_| eyre::eyre!("file is not valid UTF-8; read_file only supports text files"))
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadFileArgs {
    path: String,
    start_line: Option<u64>,
    end_line: Option<u64>,
}

/// nitpicker's `read_file`, reading at most `READ_MAX_BYTES` of a file and never one under `.git`.
struct ReadFileTool {
    roots: Arc<FileRoots>,
}

impl Tool for ReadFileTool {
    fn name(&self) -> String {
        "read_file".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        self.roots
            .describe(nitpicker_agent::tools::ReadFileTool.definition())
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let roots = Arc::clone(&self.roots);
        Box::pin(async move {
            let args: ReadFileArgs = parse_args(args)?;
            let (root, relative) = roots.route(&args.path)?;
            let full = root.resolve(relative, &args.path)?;
            let file = tokio::fs::File::open(&full).await?;
            let mut bytes = Vec::new();
            file.take(READ_MAX_BYTES + 1)
                .read_to_end(&mut bytes)
                .await?;
            let cut = bytes.len() as u64 > READ_MAX_BYTES;
            bytes.truncate(READ_MAX_BYTES as usize);
            let content = text_of(bytes, cut)?;
            let first = args.start_line.unwrap_or(1) as usize;
            let (first, last, swapped) = match args.end_line.map(|end| end as usize) {
                Some(end) if end < first => (end, Some(first), true),
                last => (first, last, false),
            };
            let lines: Vec<&str> = content.lines().collect();
            let total = lines.len();
            let start = first.max(1).min(total.max(1));
            let end = last.unwrap_or(total).max(start).min(total);
            let shown = root.show(&full);
            let of = match cut {
                true => format!("at least {total}"),
                false => total.to_string(),
            };
            let mut output = format!("File: {shown}\nLines: {start}-{end} of {of}\n");
            if swapped {
                output.push_str(
                    "Note: start_line and end_line were given in reverse order and swapped\n",
                );
            }
            output.push('\n');
            for (k, line) in lines.iter().enumerate().take(end).skip(start - 1) {
                output.push_str(&format!("{:>4} {line}\n", k + 1));
            }
            if cut && end == total {
                output.push_str(READ_CUT);
            }
            Ok(output)
        })
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GrepArgs {
    pattern: String,
    path: Option<String>,
    file_glob: Option<String>,
}

/// nitpicker's `grep`, never under `.git` and never reading a file over `READ_MAX_BYTES`.
struct GrepTool {
    roots: Arc<FileRoots>,
}

impl Tool for GrepTool {
    fn name(&self) -> String {
        "grep".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        let mut definition = self
            .roots
            .describe(nitpicker_agent::tools::GrepTool.definition());
        if let FileRoots::Both { .. } = *self.roots {
            definition
                .description
                .push_str(" Without a path it searches the repository, not /evidence.");
        }
        definition
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let roots = Arc::clone(&self.roots);
        Box::pin(async move {
            let args: GrepArgs = parse_args(args)?;
            let regex = regex::Regex::new(&args.pattern)
                .map_err(|err| eyre::eyre!("invalid regex {:?}: {err}", args.pattern))?;
            let file_glob = args
                .file_glob
                .as_deref()
                .map(glob::Pattern::new)
                .transpose()
                .map_err(|err| eyre::eyre!("invalid file_glob: {err}"))?;
            let (root, base) = match &args.path {
                Some(path) => {
                    let (root, relative) = roots.route(path)?;
                    (root.clone(), root.resolve(relative, path)?)
                }
                None => {
                    let root = roots.default_root();
                    (root.clone(), root.path.clone())
                }
            };
            tokio::task::spawn_blocking(move || {
                grep_in(&root, &base, &regex, file_glob.as_ref(), &args.pattern)
            })
            .await?
        })
    }
}

fn grep_in(
    root: &Root,
    base: &Path,
    regex: &regex::Regex,
    file_glob: Option<&glob::Pattern>,
    pattern: &str,
) -> eyre::Result<String> {
    use std::io::Read;

    let mut found = Vec::new();
    let (mut unreadable, mut too_large) = (0usize, 0usize);
    let walk = walkdir::WalkDir::new(base)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            e.depth() == 0
                || !e.file_type().is_dir()
                || !(name.starts_with('.') || name == "target" || name == "node_modules")
        });
    for entry in walk.filter_map(Result::ok) {
        if found.len() >= GREP_MAX_MATCHES {
            break;
        }
        // A link is not followed: what it points to may be outside the checkout.
        if !entry.file_type().is_file() {
            continue;
        }
        let name = entry.file_name().to_string_lossy();
        if file_glob.is_some_and(|glob| !glob.matches(&name)) {
            continue;
        }
        let read = std::fs::File::open(entry.path()).and_then(|file| {
            let mut bytes = Vec::new();
            file.take(READ_MAX_BYTES + 1).read_to_end(&mut bytes)?;
            Ok(bytes)
        });
        let Ok(bytes) = read else {
            unreadable += 1;
            continue;
        };
        if bytes.len() as u64 > READ_MAX_BYTES {
            too_large += 1;
            continue;
        }
        // nitpicker's probe: a NUL in the first 8 KiB marks a binary file.
        if bytes[..bytes.len().min(8192)].contains(&0) {
            continue;
        }
        let shown = root.show(entry.path());
        for (k, line) in String::from_utf8_lossy(&bytes).lines().enumerate() {
            if regex.is_match(line) {
                found.push(format!("{shown}:{}:{line}", k + 1));
                if found.len() >= GREP_MAX_MATCHES {
                    break;
                }
            }
        }
    }
    let mut notes = String::new();
    if unreadable > 0 {
        notes.push_str(&format!("Skipped unreadable files: {unreadable}\n"));
    }
    if too_large > 0 {
        notes.push_str(&format!("Skipped files over 1 MiB: {too_large}\n"));
    }
    Ok(match found.is_empty() {
        true => format!("No matches for regex: {pattern}\n{notes}")
            .trim_end()
            .to_owned(),
        false => format!("Matches: {}\n{notes}\n{}", found.len(), found.join("\n")),
    })
}

/// nitpicker's `glob` checks the pattern only as text and follows symlinks, so a committed link
/// to `..` or `/` would list files outside the checkout. This one walks its root without
/// following links and lists only paths whose real location is inside it.
struct GlobTool {
    roots: Arc<FileRoots>,
}

impl Tool for GlobTool {
    fn name(&self) -> String {
        "glob".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        let (description, pattern) = match *self.roots {
            FileRoots::Repo(_) => (
                "Find repository-relative file paths by glob pattern, such as 'src/**/*.rs' or '**/*.toml'; returns at most 200 matches.",
                "Repository-relative glob.",
            ),
            FileRoots::Both { .. } => (
                "Find repository-relative file paths by glob pattern, such as 'src/**/*.rs' or '**/*.toml'; returns at most 200 matches. A pattern starting with /evidence/, such as '/evidence/*.md', lists the insights' evidence files instead.",
                "Repository-relative glob, or one starting with /evidence/.",
            ),
            FileRoots::Evidence(_) => (
                "Find the insights' evidence files by glob pattern, such as '/evidence/*.md' or '/evidence/**/*.md'; returns at most 200 matches. This scope has no repository: only paths under /evidence/ exist.",
                "A glob starting with /evidence/.",
            ),
        };
        definition(
            "glob",
            description,
            json!({
                "type": "object",
                "properties": {
                    "pattern": {"type": "string", "description": pattern}
                },
                "required": ["pattern"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let roots = Arc::clone(&self.roots);
        Box::pin(async move {
            let args: GlobArgs = parse_args(args)?;
            let (root, relative) = roots.route(&args.pattern)?;
            let root = root.clone();
            let pattern =
                confined_path(relative, root.name()).and_then(|p| Ok(glob::Pattern::new(&p)?))?;
            tokio::task::spawn_blocking(move || glob_in(&root, &pattern, &args.pattern)).await?
        })
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GlobArgs {
    pattern: String,
}

fn glob_in(root: &Root, pattern: &glob::Pattern, raw: &str) -> eyre::Result<String> {
    let options = glob::MatchOptions {
        case_sensitive: true,
        require_literal_separator: true,
        require_literal_leading_dot: false,
    };
    let mut found = Vec::new();
    let walk = walkdir::WalkDir::new(&root.path)
        .follow_links(false)
        .sort_by_file_name()
        .into_iter()
        .filter_entry(|e| e.depth() == 0 || e.file_name() != ".git");
    for entry in walk.filter_map(Result::ok) {
        let Ok(relative) = entry.path().strip_prefix(&root.path) else {
            continue;
        };
        if relative.as_os_str().is_empty() || !pattern.matches_path_with(relative, options) {
            continue;
        }
        // A link is listed only when what it points to is inside the root.
        let inside = entry
            .path()
            .canonicalize()
            .is_ok_and(|real| real.starts_with(&root.path));
        if inside {
            found.push(root.show(entry.path()));
            if found.len() > GLOB_MAX_RESULTS {
                break;
            }
        }
    }
    let truncated = found.len() > GLOB_MAX_RESULTS;
    if truncated {
        found.truncate(GLOB_MAX_RESULTS);
    }
    Ok(match found.is_empty() {
        true => format!("No files matched pattern: {raw}"),
        false => {
            let mut out = found.join("\n");
            if truncated {
                let hint = match root.area {
                    Area::Evidence => format!(
                        "\n[Output truncated at {GLOB_MAX_RESULTS} matches; narrow the pattern or read {EVIDENCE_ROOT}/INDEX.md for the full insight list.]"
                    ),
                    Area::Repo => format!(
                        "\n[Output truncated at {GLOB_MAX_RESULTS} matches; narrow the pattern to see more files.]"
                    ),
                };
                out.push_str(&hint);
            }
            out
        }
    })
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GitLogArgs {
    path: Option<String>,
    max_count: Option<u64>,
}

struct GitLogTool {
    checkout: Checkout,
}

impl Tool for GitLogTool {
    fn name(&self) -> String {
        "git_log".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            "git_log",
            "List commits up to the pinned commit, newest first, optionally only those touching a path.",
            json!({
                "type": "object",
                "properties": {
                    "path": {"type": "string", "description": "Repository-relative file or directory."},
                    "max_count": {"type": "integer", "minimum": 1, "maximum": GIT_LOG_MAX_COUNT}
                },
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let checkout = self.checkout.clone();
        Box::pin(async move {
            let args: GitLogArgs = parse_args(args)?;
            let count = args
                .max_count
                .unwrap_or(GIT_LOG_DEFAULT_COUNT)
                .clamp(1, GIT_LOG_MAX_COUNT);
            let mut argv: Vec<OsString> = [
                "log",
                "--no-color",
                "--date=short",
                "--format=%h %ad %an: %s",
            ]
            .map(OsString::from)
            .to_vec();
            argv.push(format!("--max-count={count}").into());
            argv.push(checkout.commit.0.clone().into());
            argv.push("--".into());
            if let Some(path) = &args.path {
                argv.push(confined_path(path, "the repository")?.into());
            }
            let mut out = run_git(&checkout, argv).await?.into_text();
            if out.trim().is_empty() {
                out = "No commits.\n".to_owned();
            }
            if checkout.root.join(".git").join("shallow").exists() {
                out.push_str(SHALLOW_NOTE);
            }
            Ok(out)
        })
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct GitShowArgs {
    commit: String,
    path: Option<String>,
}

struct GitShowTool {
    checkout: Checkout,
}

impl Tool for GitShowTool {
    fn name(&self) -> String {
        "git_show".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            "git_show",
            "Show one commit's message and diff, optionally limited to a path.",
            json!({
                "type": "object",
                "properties": {
                    "commit": {"type": "string", "description": "Commit id in lowercase hex, as git_log prints it."},
                    "path": {"type": "string", "description": "Repository-relative file or directory."}
                },
                "required": ["commit"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let checkout = self.checkout.clone();
        Box::pin(async move {
            let args: GitShowArgs = parse_args(args)?;
            let commit = CommitSha::parse(&args.commit).map_err(|err| eyre::eyre!(err))?;
            let mut argv: Vec<OsString> = [
                "show",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--format=fuller",
                "--stat",
                "--patch",
            ]
            .map(OsString::from)
            .to_vec();
            argv.push(commit.0.into());
            argv.push("--".into());
            if let Some(path) = &args.path {
                argv.push(confined_path(path, "the repository")?.into());
            }
            Ok(run_git(&checkout, argv).await?.into_text())
        })
    }
}

/// One host-tool call: the arguments the model gave, normalized from its form `M` into the host's
/// strict `A`, and the host's typed answer.
async fn relay_host_call<M, A, R>(
    link: &HostLink,
    host_tool: HostToolName,
    tool_name: &str,
    args: Value,
) -> eyre::Result<(A, R)>
where
    M: DeserializeOwned,
    A: Serialize + TryFrom<M, Error = String> + Clone,
    R: DeserializeOwned,
{
    let raw = match &args {
        Value::Object(raw) => raw.clone(),
        _ => JsonObject::new(),
    };
    // Bad arguments are the model's to fix; a failed exchange is the host's and ends the run.
    let typed = A::try_from(parse_args::<M>(args)?)
        .map_err(|err| eyre::eyre!("invalid arguments: {err}"))?;
    match link
        .call_host_tool::<A, R>(host_tool, tool_name, &raw, typed.clone())
        .await
    {
        Ok(result) => Ok((typed, result)),
        Err(err @ crate::relay::RelayError::Taken(_)) => Err(err.into()),
        Err(err) => {
            link.set_fatal(format!("{tool_name}: {err}"));
            Err(err.into())
        }
    }
}

struct ResolveTargetTool {
    link: Arc<HostLink>,
}

impl Tool for ResolveTargetTool {
    fn name(&self) -> String {
        "resolve_target".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            "resolve_target",
            "Resolve where a change for the cited evidence would land. For a file: the destination, its current text and hash, base_tokens (text and size are null for a personal file whose text is not known, as is growth for a rule file or skill: only appends fit there), remaining_budget_tokens (estimated tokens, about 4 characters each, you may insert or rewrite; deletions cost 0) and remaining_growth_tokens (how many tokens the file may grow by, net; deletions in the same change free room, and so does text taken out of other files, see removals). A null remaining_budget_tokens is no limit, on growth either: a file no agent loads, such as a script or a config. For repo_handoff or personal_handoff: the scope. Or an abstain reason. Call it before submit_proposal for every target, each additional file included.",
            json!({
                "type": "object",
                "properties": {
                    "target": target_schema(),
                    "citations": {"type": "array", "items": {"type": "string"}, "description": "Piece keys of the evidence."}
                },
                "required": ["target", "citations"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let link = Arc::clone(&self.link);
        Box::pin(async move {
            let (_, result) = relay_host_call::<
                ModelResolveTargetArgs,
                ResolveTargetArgs,
                ResolveTargetResult,
            >(
                &link, HostToolName::ResolveTarget, "resolve_target", args
            )
            .await?;
            Ok(serde_json::to_string_pretty(&result)?)
        })
    }
}

struct SubmitProposalTool {
    link: Arc<HostLink>,
    known_insights: Arc<ScopeInsights>,
    /// Shared progress ledger: an accepted submission marks its insights covered and clears any
    /// earlier skip for them.
    ledger: Arc<Mutex<CuratorLedger>>,
}

impl Tool for SubmitProposalTool {
    fn name(&self) -> String {
        "submit_proposal".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            "submit_proposal",
            "Submit one proposal for a resolved target: one coherent topic per call, its other files in additional_files, and a handoff once per distinct problem and owner. The host validates it and answers accepted or rejected with a reason. A handoff has no edits and a handoff brief; a repository setup may change several files at once with additional_files, and a repository rule or skill change may take text out of other rule and skill files to pay for its own.",
            json!({
                "type": "object",
                "properties": {
                    "insight_ids": {"type": "array", "items": {"type": "string"}, "description": "The insights this proposal acts on; citations are pieces of their evidence, at least one of each."},
                    "change": {"type": "string", "enum": ["rule", "skill_edit", "new_skill", "setup", "handoff"]},
                    "target": target_schema(),
                    "edits": edits_schema(),
                    "references": {
                        "type": ["array", "null"],
                        "description": "Only for new_skill: files of references/ for deep or branching detail, so SKILL.md stays a short router. Each file may be up to remaining_budget_tokens long.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "file": {"type": "string", "description": "<name>.md"},
                                "text": {"type": "string"}
                            },
                            "required": ["file", "text"],
                            "additionalProperties": false
                        }
                    },
                    "additional_files": {
                        "type": ["array", "null"],
                        "description": "Only for a repository, each resolved first and changed in the same pull request. For a setup: more repo_file targets. For a rule, skill_edit or new_skill: rule and skill files that only get smaller, their passages in removals.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "target": target_schema(),
                                "edits": edits_schema()
                            },
                            "required": ["target", "edits"],
                            "additionalProperties": false
                        }
                    },
                    "removals": {
                        "type": ["array", "null"],
                        "description": "Why each passage the edits take out may go; it pays for growth elsewhere. because dead: names is the path or command of the passage the repository no longer has. because stated: file has quote, verbatim, once the change is applied (a duplicate, or where the text moves to; never a shorter wording in the same file); the passage pays for no more than the quote is long. Leave the fields of the other reason out, empty or null.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "text": {"type": "string", "description": "The passage, verbatim, from the one edited file that has it."},
                                "because": {"type": "string", "enum": ["dead", "stated"]},
                                "names": {"type": ["string", "null"]},
                                "file": {"type": ["string", "null"]},
                                "quote": {"type": ["string", "null"]}
                            },
                            "required": ["text", "because"],
                            "additionalProperties": false
                        }
                    },
                    "handoff": {
                        "type": ["object", "null"],
                        "description": "Required for change handoff, absent otherwise. One owner, one problem, one done_condition; hand off unrelated failures separately. owner coding_agent: a product or multi-module bug that needs code and tests. owner human: a process, review, permission, ownership or external infrastructure decision. personal_handoff takes owner human only, for the person's own broken tool or environment.",
                        "properties": {
                            "title": {"type": "string"},
                            "owner": {"type": "string", "enum": ["coding_agent", "human"]},
                            "problem": {"type": "string", "description": "The observed symptoms and their impact."},
                            "recommended_action": {"type": "string", "description": "The concrete next step. For a coding agent, the brief it starts from. For a human, the decision you recommend, written so that they can answer yes, then why it and not the next best option, and what it costs."},
                            "done_condition": {"type": "string", "description": "What anyone can observe once the problem is gone: a check that passes, a review time, or a decision recorded by a responsible role or team."},
                            "policy": {
                                "type": ["object", "null"],
                                "description": "Only for a repo_handoff of owner coding_agent that answers a Risk insight, when /evidence/policy is there: rules to add to the APPA policy. The host replays both traces on the policy as it is and with the rules, and rejects the handoff unless the rules stop the risk, which the policy lets through now, and nothing of `allowed`.",
                                "properties": {
                                    "rules": {"type": "string", "description": "TOML: [[policy.tool]] tables only."},
                                    "risk": {"type": "string", "description": "An .appa trace of the risky calls; the last one expects `authority hitl` or `deny`, the ones before it `allow`."},
                                    "allowed": {"type": "string", "description": "An .appa trace of the closest ordinary work, the same tools with their usual arguments, every call expecting `allow`."}
                                },
                                "required": ["rules", "risk", "allowed"],
                                "additionalProperties": false
                            }
                        },
                        "required": ["title", "owner", "problem", "recommended_action", "done_condition"],
                        "additionalProperties": false
                    },
                    "citations": {"type": "array", "items": {"type": "string"}},
                    "grounding": {
                        "type": "array",
                        "description": "Concrete facts of this repo or tool the change rests on, one fact per entry, each value exactly as the source has it. evidence: a fact the cited sessions show, only for a handoff; its value is a short phrase copied verbatim from the evidence file, not a paraphrase.",
                        "items": {
                            "type": "object",
                            "properties": {
                                "kind": {"type": "string", "enum": ["path", "command", "script", "env", "flag", "skill", "table", "route", "evidence"]},
                                "value": {"type": "string"}
                            },
                            "required": ["kind", "value"],
                            "additionalProperties": false
                        }
                    },
                    "rationale": {"type": "string", "description": "In plain words: what broke, in which situation, and what this change does about it."},
                    "beyond_open": {"type": ["string", "null"], "description": "Only after this submission was refused for an open or a hidden proposal of the same insight. For an open one: what a person gets from this one that the open one does not give. For a hidden one: why the reason it was hidden for does not settle this one."}
                },
                "required": ["insight_ids", "change", "target", "edits", "citations", "grounding", "rationale"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let link = Arc::clone(&self.link);
        let ledger = Arc::clone(&self.ledger);
        let known = Arc::clone(&self.known_insights);
        Box::pin(async move {
            let typed = parse_args::<ModelSubmitProposalArgs>(args.clone())?;
            if !typed.says_what_it_adds() {
                let typed = SubmitProposalArgs::try_from(typed)
                    .map_err(|err| eyre::eyre!("invalid arguments: {err}"))?;
                let open = known.restated(&typed);
                eyre::ensure!(
                    open.is_empty(),
                    "not submitted yet: people can already act on these open proposals of the same kind for the same insights, and yours would replace them. Does yours give them something more: a concrete edit, a decision they can say yes to, a cause the open one misses, new evidence that changes what to do? Then submit it again with beyond_open saying what. Other words, another order or a new title are not more: then skip those insights as pending_stands, and submit yours only for what is left.\n```json\n{}\n```",
                    serde_json::to_string_pretty(&open)?
                );
                let hidden = known.hidden(&typed);
                eyre::ensure!(
                    hidden.is_empty(),
                    "not submitted yet: an earlier run hid these proposals for the same insights, each for the reason in hidden_because. Check that reason against the current code, config and policy, not against a comment or the old evidence. If it still holds, do not submit: skip those insights as already_covered or not_actionable. If it no longer holds, was wrong, or yours fixes another problem, submit it again with beyond_open saying which and where you see it.\n```json\n{}\n```",
                    serde_json::to_string_pretty(&hidden)?
                );
            }
            let (submitted, result) = relay_host_call::<
                ModelSubmitProposalArgs,
                SubmitProposalArgs,
                SubmitProposalResult,
            >(
                &link,
                HostToolName::SubmitProposal,
                "submit_proposal",
                args,
            )
            .await?;
            if let SubmitProposalResult::Accepted { .. } = result
                && lock(&ledger).record_accepted(submitted.insight_ids) > 0
            {
                link.record_progress();
            }
            Ok(serde_json::to_string_pretty(&result)?)
        })
    }

    // The host's per-target budget is cumulative, so submissions must reach it one at a time.
    fn exclusive(&self) -> bool {
        true
    }
}

fn edits_schema() -> Value {
    json!({
        "type": "array",
        "items": {
            "type": "object",
            "properties": {
                "old": {"type": "string", "description": "Exact text of the target to replace, unique in it; empty to append. new empty deletes it."},
                "new": {"type": "string"}
            },
            "required": ["old", "new"],
            "additionalProperties": false
        }
    })
}

fn target_schema() -> Value {
    json!({
        "type": "object",
        "description": "kind is one of repo_file {rel_path}, repo_skill {skill_path}, personal_settings {path}, personal_skill {name}, personal_rule {}, repo_handoff {}, personal_handoff {}. Give only the selector of the kind; leave the others out, empty or null.",
        "properties": {
            "kind": {"type": "string", "enum": ["repo_file", "repo_skill", "personal_settings", "personal_skill", "personal_rule", "repo_handoff", "personal_handoff"]},
            "rel_path": {"type": ["string", "null"]},
            "skill_path": {"type": ["string", "null"]},
            "path": {"type": ["string", "null"]},
            "name": {"type": ["string", "null"]}
        },
        "required": ["kind"],
        "additionalProperties": false
    })
}

fn skipped_items_schema() -> Value {
    json!({
        "type": "array",
        "items": {
            "type": "object",
            "properties": {
                "insight_id": {"type": "string"},
                "category": {
                    "type": "string",
                    "enum": SkipReason::ALL,
                    "description": "already_covered: the setup already states it and no failure came after it landed; failures after it mean it did not work, so fix that instead. no_matching_sink: a real pattern no kind can carry, such as a recurring chore awaiting a scheduled task; actionable friction is a handoff, not this. not_actionable: no concrete, grounded action at all. insufficient_audience: too few people back it for the target it needs. dismissed: a dismissed insight. pending_stands: only after a skip was refused for its open proposal: that proposal is worth acting on as it is. withdraw_pending: that proposal no longer helps; it is hidden from people."
                },
                "detail": {"type": "string"},
                "first_reason_missed": {"type": ["string", "null"], "description": "Only for pending_stands on an insight you first skipped as already_covered or not_actionable: what that reason missed, and how the evidence or the checkout shows it."}
            },
            "required": ["insight_id", "category", "detail"],
            "additionalProperties": false
        }
    })
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SkipInsightsArgs {
    skipped: Vec<ModelSkip>,
}

struct SkipInsightsTool {
    link: Arc<HostLink>,
    known_insights: Arc<ScopeInsights>,
    ledger: Arc<Mutex<CuratorLedger>>,
}

impl SkipInsightsTool {
    fn record(&self, args: SkipInsightsArgs) -> Result<String, FinishRefusal> {
        let mut ledger = lock(&self.ledger);
        let (accepted, newly_added) =
            ledger.record_skips(args.skipped, &self.known_insights, false)?;
        if newly_added > 0 {
            self.link.record_progress();
        }
        // Not how far the whole scope is: agents that work at once would each read what the others
        // did by then, and an agent started again would not be told the same.
        Ok(format!(
            "Recorded {accepted} skipped ({newly_added} new). {STATUS_TOOL} lists what remains."
        ))
    }
}

impl Tool for SkipInsightsTool {
    fn name(&self) -> String {
        SKIP_TOOL.to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            SKIP_TOOL,
            "Record skipped insights incrementally as you evaluate them. Validated atomically; safe to call in batches across turns. An accepted submit_proposal later supersedes a prior skip for that insight.",
            json!({
                "type": "object",
                "properties": {
                    "skipped": skipped_items_schema()
                },
                "required": ["skipped"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let outcome = parse_args::<SkipInsightsArgs>(args)
            .and_then(|parsed| self.record(parsed).map_err(eyre::Report::new));
        Box::pin(async move { outcome })
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct CurationStatusArgs {
    #[serde(default)]
    offset: usize,
    #[serde(default)]
    limit: Option<usize>,
}

struct CurationStatusTool {
    insights: Arc<Vec<InsightSummary>>,
    ledger: Arc<Mutex<CuratorLedger>>,
    has_evidence: bool,
}

impl CurationStatusTool {
    fn render(&self, args: CurationStatusArgs) -> String {
        let ledger = lock(&self.ledger);
        let total = self.insights.len();
        let covered = ledger.covered.len();
        let skipped = ledger.skipped.len();
        let accounted = covered + skipped;
        let remaining = self
            .insights
            .iter()
            .filter(|item| !ledger.is_accounted(&item.insight_id))
            .count();
        if remaining == 0 {
            return format!(
                "Progress: {accounted}/{total} accounted ({covered} accepted, {skipped} skipped), 0 remaining. Call {FINISH_TOOL} now."
            );
        }
        let limit = args
            .limit
            .unwrap_or(STATUS_DEFAULT_LIMIT)
            .clamp(1, STATUS_MAX_LIMIT);
        // Treat `offset` as a stable cursor into the immutable brief order so skipping a page
        // and advancing to the returned `next_offset` never skips over or strands past entries.
        let cursor = args.offset.min(total);
        let mut out = String::new();
        let mut shown = 0usize;
        let mut next_cursor = cursor;
        for (idx, item) in self.insights.iter().enumerate().skip(cursor) {
            if ledger.is_accounted(&item.insight_id) {
                next_cursor = idx + 1;
                continue;
            }
            if shown >= limit {
                break;
            }
            let weight = item
                .weight
                .map(|w| format!("weight={w:.2}"))
                .unwrap_or_else(|| "weight=?".to_owned());
            let file = item
                .evidence_file
                .as_deref()
                .unwrap_or("(no evidence file)");
            let what: String = item
                .what
                .replace(['\n', '\r'], " ")
                .chars()
                .take(STATUS_WHAT_MAX_CHARS)
                .collect();
            let line = format!("- {} | {weight} | {file} | {what}\n", item.insight_id.0);
            if out.len() + line.len() > STATUS_MAX_BYTES && shown > 0 {
                break;
            }
            out.push_str(&line);
            shown += 1;
            next_cursor = idx + 1;
        }
        let has_more_after = self
            .insights
            .iter()
            .skip(next_cursor)
            .any(|item| !ledger.is_accounted(&item.insight_id));
        let index_hint = match self.has_evidence {
            true => format!(" Full descriptions: {EVIDENCE_ROOT}/INDEX.md."),
            false => String::new(),
        };
        let next_hint = if has_more_after {
            format!(" Call {STATUS_TOOL} with offset={next_cursor} for the next page.")
        } else if shown < remaining {
            format!(" Call {STATUS_TOOL} with offset=0 to see earlier remaining insights.")
        } else {
            String::new()
        };
        format!(
            "Progress: {accounted}/{total} accounted ({covered} accepted, {skipped} skipped), {remaining} remaining. Showing {shown} remaining from brief index {cursor}.{index_hint}{next_hint}\n{out}"
        )
    }
}

impl Tool for CurationStatusTool {
    fn name(&self) -> String {
        STATUS_TOOL.to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            STATUS_TOOL,
            "Show curation progress (accepted, skipped, remaining counts) and a page of remaining unaccounted insights in priority order.",
            json!({
                "type": "object",
                "properties": {
                    "offset": {"type": "integer", "minimum": 0, "description": "Zero-based offset into the remaining insights list (default 0)."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": STATUS_MAX_LIMIT, "description": "Maximum remaining insights to list per page (default 50, max 100)."}
                },
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let outcome = parse_args::<CurationStatusArgs>(args).map(|parsed| self.render(parsed));
        Box::pin(async move { outcome })
    }
}

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct FinishArgs {
    #[serde(default)]
    skipped: Vec<ModelSkip>,
}

struct FinishTool {
    link: Arc<HostLink>,
    /// The agent's last turn: a list it gives then has no turn left to be completed in.
    max_turns: usize,
    known_insights: Arc<ScopeInsights>,
    ledger: Arc<Mutex<CuratorLedger>>,
    has_evidence: bool,
    result: Arc<Mutex<Option<CuratorOutput>>>,
}

/// Why a finish call cannot stand; the model gets it back as the tool's error and fixes it.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
enum FinishRefusal {
    #[error("unknown insight id {:?}", .0.0)]
    Unknown(InsightId),
    #[error("insight {:?} has an accepted proposal; do not list it", .0.0)]
    Covered(InsightId),
    #[error("insight id {:?} is listed twice with conflicting values", .0.0)]
    Twice(InsightId),
    #[error(
        "nothing was recorded: people can still act on these open proposals of the insights you skip. Your own reason comes first: that a proposal is open is no evidence that it is needed. If you skipped the insight because the setup covers it or nothing is left to fix, that is withdraw_pending; to keep it as pending_stands all the same, say in first_reason_missed what your reason missed. For a handoff to a human that only asks them to decide, submit one that recommends the decision; that it recommends none is no reason to withdraw it. Skip each such insight again as pending_stands or withdraw_pending, or submit a better proposal for it; send the other skips again as they were.\n```json\n{}\n```",
        serde_json::to_string_pretty(.0).unwrap_or_default()
    )]
    PendingLeftOpen(Vec<PendingProposal>),
    #[error(
        "nothing was recorded: before you saw their open proposals, you skipped these insights for the reasons below, and now you keep the proposals. If a reason holds, skip that insight as withdraw_pending. If it was wrong, send pending_stands again with first_reason_missed: what it missed, and how the evidence or the checkout shows it. Send the other skips again as they were.\n```json\n{}\n```",
        serde_json::to_string_pretty(.0).unwrap_or_default()
    )]
    GoneBackOn(Vec<Skipped>),
    #[error("insight {:?} has no open proposal: give another category", .0.0)]
    NothingPending(InsightId),
    #[error("{0}")]
    Incomplete(String),
}

impl FinishTool {
    /// Every insight ends with exactly one outcome: an accepted proposal, or one skip entry. The
    /// last turn has no turn left to fix the list in, so it is taken as it can stand: entries that
    /// cannot are dropped, and the host records an insight left without an outcome with no category.
    fn settle(&self, args: FinishArgs) -> Result<CuratorOutput, FinishRefusal> {
        let last_turn = self.link.agent_turns() >= self.max_turns;
        let mut ledger = lock(&self.ledger);
        let (_, newly_added) =
            ledger.record_skips(args.skipped, &self.known_insights, last_turn)?;
        if newly_added > 0 {
            self.link.record_progress();
        }
        let total = self.known_insights.all.len();
        let covered = ledger.covered.len();
        let skipped = ledger.skipped.len();
        let accounted = covered + skipped;
        let remaining = self
            .known_insights
            .all
            .iter()
            .filter(|id| !ledger.is_accounted(id))
            .count();
        match (remaining == 0, last_turn) {
            (true, _) | (false, true) => Ok(CuratorOutput {
                skipped: ledger.skipped.values().cloned().collect(),
            }),
            (false, false) => {
                let saved_note = match newly_added {
                    0 => String::new(),
                    n => format!("Recorded {n} newly skipped insights from this call. "),
                };
                let evidence_hint = match self.has_evidence {
                    true => format!("{EVIDENCE_ROOT}/INDEX.md and /evidence/<id>.md"),
                    false => "each insight's evidence".to_owned(),
                };
                Err(FinishRefusal::Incomplete(format!(
                    "Cannot finish yet: {accounted}/{total} insights accounted for ({covered} accepted, {skipped} skipped), {remaining} remaining. {saved_note}Call {STATUS_TOOL} to list remaining insights, read {evidence_hint} for details, record skips with {SKIP_TOOL} or propose fixes with submit_proposal, then call {FINISH_TOOL}."
                )))
            }
        }
    }
}

impl Tool for FinishTool {
    fn name(&self) -> String {
        FINISH_TOOL.to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            FINISH_TOOL,
            "End the curation once every insight has an accepted proposal or has been skipped (via skip_insights or in this call's optional skipped list).",
            json!({
                "type": "object",
                "properties": {
                    "skipped": skipped_items_schema()
                },
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let parsed = parse_args::<FinishArgs>(args)
            .and_then(|output| self.settle(output).map_err(eyre::Report::new));
        let result = Arc::clone(&self.result);
        Box::pin(async move {
            let output = parsed?;
            *lock(&result) = Some(output);
            Ok("ok".to_owned())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ipc::{BearerToken, Skipped};

    fn git(root: &Path, args: &[&str]) {
        let status = std::process::Command::new("git")
            .arg("-C")
            .arg(root)
            .args([
                "-c",
                "user.name=t",
                "-c",
                "user.email=t@t",
                "-c",
                "commit.gpgsign=false",
            ])
            .args(args)
            .status()
            .unwrap();
        assert!(status.success(), "git {args:?}");
    }

    fn fixture() -> (tempfile::TempDir, Checkout, ToolMap) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("repo");
        std::fs::create_dir(&root).unwrap();
        std::fs::write(root.join("README.md"), "hello\n").unwrap();
        std::fs::write(dir.path().join("secret.txt"), "outside\n").unwrap();
        git(&root, &["init", "-q"]);
        git(&root, &["add", "."]);
        git(&root, &["commit", "-q", "-m", "init"]);
        let head = std::process::Command::new("git")
            .arg("-C")
            .arg(&root)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap();
        let checkout = Checkout {
            root: root.canonicalize().unwrap(),
            commit: CommitSha::parse(String::from_utf8(head.stdout).unwrap().trim()).unwrap(),
        };
        let link = Arc::new(HostLink::new(
            dir.path().join("none.sock"),
            serde_json::from_value::<BearerToken>(json!("t")).unwrap(),
        ));
        let tools = build_tools(
            Some(&checkout),
            None,
            &link,
            Vec::new(),
            &[],
            5,
            Arc::new(Mutex::new(None)),
        );
        (dir, checkout, tools)
    }

    async fn call(
        tools: &ToolMap,
        checkout: &Checkout,
        name: &str,
        args: Value,
    ) -> eyre::Result<String> {
        tools[name].call(args, checkout.root.clone()).await
    }

    #[tokio::test]
    async fn read_file_cannot_leave_the_checkout() {
        let (_dir, checkout, tools) = fixture();
        assert!(
            call(&tools, &checkout, "read_file", json!({"path": "README.md"}))
                .await
                .is_ok()
        );
        let err = call(
            &tools,
            &checkout,
            "read_file",
            json!({"path": "../secret.txt"}),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("access denied"), "{err}");
    }

    #[tokio::test]
    async fn git_show_rejects_paths_and_revisions_outside_the_repo() {
        let (_dir, checkout, tools) = fixture();
        let commit = checkout.commit.0.clone();
        assert!(
            call(
                &tools,
                &checkout,
                "git_show",
                json!({"commit": commit, "path": "README.md"})
            )
            .await
            .is_ok()
        );
        for path in ["../secret.txt", "/etc/passwd", "a/../../secret.txt"] {
            let err = call(
                &tools,
                &checkout,
                "git_show",
                json!({"commit": commit, "path": path}),
            )
            .await
            .unwrap_err();
            assert!(err.to_string().contains("access denied"), "{path}: {err}");
        }
        for revision in ["--output=/tmp/x", "HEAD", "main:../secret.txt"] {
            assert!(
                call(&tools, &checkout, "git_show", json!({"commit": revision}))
                    .await
                    .is_err(),
                "{revision}"
            );
        }
    }

    #[tokio::test]
    async fn git_show_cuts_a_huge_patch_and_stops_git() {
        let (_dir, checkout, tools) = fixture();
        let line = "a line of a generated file that nobody edits by hand\n";
        std::fs::write(checkout.root.join("big.txt"), line.repeat(10_000)).unwrap();
        git(&checkout.root, &["add", "big.txt"]);
        git(&checkout.root, &["commit", "-q", "-m", "big"]);
        let head = std::process::Command::new("git")
            .arg("-C")
            .arg(&checkout.root)
            .args(["rev-parse", "HEAD"])
            .output()
            .unwrap();
        let commit = String::from_utf8(head.stdout).unwrap().trim().to_owned();
        let argv = ["show", "--patch", commit.as_str()]
            .map(OsString::from)
            .to_vec();
        match run_git(&checkout, argv).await.unwrap() {
            GitOutput::Cut(text) => assert!(text.len() <= GIT_OUTPUT_MAX_BYTES),
            GitOutput::Complete(text) => panic!("not cut: {} bytes", text.len()),
        }
        let shown = call(&tools, &checkout, "git_show", json!({"commit": commit}))
            .await
            .unwrap();
        assert!(shown.ends_with(GIT_OUTPUT_CUT));
        assert!(shown.len() <= GIT_OUTPUT_MAX_BYTES + GIT_OUTPUT_CUT.len());
        // A small patch is whole.
        let small = run_git(
            &checkout,
            ["show", checkout.commit.0.as_str()]
                .map(OsString::from)
                .to_vec(),
        )
        .await
        .unwrap();
        assert!(matches!(small, GitOutput::Complete(_)));
    }

    #[tokio::test]
    async fn git_log_lists_history_and_rejects_escapes() {
        let (_dir, checkout, tools) = fixture();
        let log = call(&tools, &checkout, "git_log", json!({"path": "README.md"}))
            .await
            .unwrap();
        assert_eq!(log.lines().count(), 1, "{log}");
        assert!(
            call(
                &tools,
                &checkout,
                "git_log",
                json!({"path": "../secret.txt"})
            )
            .await
            .is_err()
        );
        assert!(
            call(&tools, &checkout, "git_log", json!({"revision": "HEAD"}))
                .await
                .is_err()
        );
    }

    /// A committed link to `..` or `/` lists nothing outside the checkout, and is not walked.
    #[tokio::test]
    async fn glob_read_and_grep_stay_inside_the_checkout() {
        let (dir, checkout, tools) = fixture();
        let root = &checkout.root;
        std::os::unix::fs::symlink("..", root.join("up")).unwrap();
        std::os::unix::fs::symlink("/", root.join("host")).unwrap();
        std::os::unix::fs::symlink("README.md", root.join("readme-link")).unwrap();
        git(root, &["add", "up", "host", "readme-link"]);
        git(root, &["commit", "-q", "-m", "links"]);
        let glob = |pattern: &str| call(&tools, &checkout, "glob", json!({"pattern": pattern}));
        let all = glob("**").await.unwrap();
        let listed: BTreeSet<&str> = all.lines().collect();
        assert_eq!(
            listed,
            BTreeSet::from(["README.md", "readme-link"]),
            "{all}"
        );
        for pattern in ["up/**", "up/*", "host/etc/*", "**/secret.txt"] {
            let out = glob(pattern).await.unwrap();
            assert!(out.starts_with("No files matched"), "{pattern}: {out}");
        }
        assert!(glob("../*").await.is_err());
        assert!(glob("/etc/*").await.is_err());
        for path in ["up/secret.txt", "host/etc/hosts"] {
            let err = call(&tools, &checkout, "read_file", json!({"path": path}))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("access denied"), "{path}: {err}");
        }
        let grep = call(
            &tools,
            &checkout,
            "grep",
            json!({"pattern": "outside", "path": "up"}),
        )
        .await;
        assert!(
            grep.as_ref().map_or(true, |out| !out.contains("secret")),
            "{grep:?}"
        );
        drop(dir);
    }

    /// `.git` is never read, and no file is read past `READ_MAX_BYTES`: a huge file shows only its
    /// first lines to `read_file`, and `grep` skips it.
    #[tokio::test]
    async fn read_file_and_grep_refuse_git_and_stop_at_the_byte_cap() {
        let (_dir, checkout, tools) = fixture();
        let root = &checkout.root;
        for path in [".git/HEAD", ".git/config", "./.git/../.git/HEAD"] {
            let err = call(&tools, &checkout, "read_file", json!({"path": path}))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("access denied"), "{path}: {err}");
        }
        assert!(
            call(
                &tools,
                &checkout,
                "grep",
                json!({"pattern": "ref", "path": ".git"})
            )
            .await
            .is_err()
        );
        let line = format!("{}\n", "x".repeat(99));
        let filler = READ_MAX_BYTES as usize / line.len() + 10;
        std::fs::write(
            root.join("huge.txt"),
            format!("{}needle\n", line.repeat(filler)),
        )
        .unwrap();
        let read = call(
            &tools,
            &checkout,
            "read_file",
            json!({"path": "huge.txt", "start_line": filler - 20}),
        )
        .await
        .unwrap();
        assert!(!read.contains("needle"), "{read}");
        let shown = read
            .lines()
            .filter(|l| l.ends_with(&"x".repeat(99)))
            .count();
        assert!(shown > 0 && shown <= 21, "{read}");
        let grep =
            |pattern: &'static str| call(&tools, &checkout, "grep", json!({"pattern": pattern}));
        assert!(!grep("needle").await.unwrap().contains("huge.txt"));
        assert!(grep("hello").await.unwrap().contains("README.md:1:hello"));
    }

    fn insight(id: &str) -> InsightId {
        InsightId(id.into())
    }

    fn summary(id: &str, weight: f64, what: &str) -> InsightSummary {
        InsightSummary {
            insight_id: insight(id),
            weight: Some(weight),
            what: what.to_owned(),
            evidence_file: Some(format!("/evidence/{id}.md")),
        }
    }

    /// A finish tool for `known` insights, `covered` of them with an accepted proposal, on the
    /// last turn or not. Settling reads only the turn count, never the socket.
    fn finish(known: &[&str], covered: &[&str], last_turn: bool) -> FinishTool {
        let mut ledger = CuratorLedger::default();
        ledger.record_accepted(covered.iter().map(|id| insight(id)));
        FinishTool {
            link: Arc::new(HostLink::new(
                PathBuf::from("/nonexistent/relay.sock"),
                BearerToken::new("t".into()),
            )),
            max_turns: if last_turn { 0 } else { 10 },
            known_insights: Arc::new(ScopeInsights {
                all: known.iter().map(|id| insight(id)).collect(),
                pending: Vec::new(),
            }),
            ledger: Arc::new(Mutex::new(ledger)),
            has_evidence: true,
            result: Arc::new(Mutex::new(None)),
        }
    }

    fn skip(id: &str) -> Skipped {
        Skipped {
            insight_id: insight(id),
            category: SkipReason::NotActionable,
            detail: "no grounded action".into(),
        }
    }

    fn finish_args(ids: &[&str]) -> FinishArgs {
        FinishArgs {
            skipped: ids.iter().map(|id| sent(skip(id))).collect(),
        }
    }

    fn sent(skip: Skipped) -> ModelSkip {
        ModelSkip {
            insight_id: skip.insight_id,
            category: skip.category,
            detail: skip.detail,
            first_reason_missed: None,
        }
    }

    fn output(ids: &[&str]) -> CuratorOutput {
        let mut skipped: Vec<Skipped> = ids.iter().map(|id| skip(id)).collect();
        skipped.sort_by(|a, b| a.insight_id.cmp(&b.insight_id));
        CuratorOutput { skipped }
    }

    #[test]
    fn finish_refusal_saves_valid_partial_skips_and_points_to_status_and_index() {
        let tool = finish(
            &["I-9", "I-2", "I-4", "I-10", "I-7"],
            &["I-7", "I-2"],
            false,
        );
        // Partial finish with I-4: records I-4 in the ledger and returns compact status pointing
        // to curation_status and /evidence/INDEX.md rather than dumping missing UUIDs.
        let Err(FinishRefusal::Incomplete(msg)) = tool.settle(finish_args(&["I-4"])) else {
            panic!("expected Incomplete refusal");
        };
        assert!(msg.contains("3/5 insights accounted for"), "{msg}");
        assert!(msg.contains("2 remaining"), "{msg}");
        assert!(msg.contains("curation_status"), "{msg}");
        assert!(msg.contains("/evidence/INDEX.md"), "{msg}");
        // Because I-4 was already saved, finishing with just the remaining two succeeds.
        assert_eq!(
            tool.settle(finish_args(&["I-10", "I-9"])),
            Ok(output(&["I-10", "I-4", "I-9"]))
        );
    }

    #[test]
    fn a_finish_list_validates_unknown_covered_and_conflicting_duplicates() {
        let tool = finish(&["I-1", "I-2"], &["I-2"], false);
        let conflict = FinishArgs {
            skipped: vec![
                sent(skip("I-1")),
                sent(Skipped {
                    insight_id: insight("I-1"),
                    category: SkipReason::Dismissed,
                    detail: "other".into(),
                }),
            ],
        };
        assert_eq!(
            tool.settle(conflict),
            Err(FinishRefusal::Twice(insight("I-1")))
        );
        assert_eq!(
            tool.settle(finish_args(&["I-1", "I-3"])),
            Err(FinishRefusal::Unknown(insight("I-3")))
        );
        assert_eq!(
            tool.settle(finish_args(&["I-2", "I-1"])),
            Err(FinishRefusal::Covered(insight("I-2")))
        );
        // Exact duplicate within a batch is idempotent.
        assert_eq!(
            tool.settle(finish_args(&["I-1", "I-1"])),
            Ok(output(&["I-1"]))
        );
    }

    fn open(ids: &[&str]) -> PendingProposal {
        PendingProposal {
            proposal_id: "p1".into(),
            insight_ids: ids.iter().map(|id| insight(id)).collect(),
            change: crate::ipc::Change::Rule,
            target: "AGENTS.md".into(),
            rationale_excerpt: "why".into(),
            text_excerpt: "- a rule".into(),
            has_policy: false,
            hidden_because: None,
        }
    }

    #[test]
    fn a_skip_says_what_becomes_of_the_open_proposal() {
        let as_of = |id: &str, category| FinishArgs {
            skipped: vec![sent(Skipped {
                category,
                ..skip(id)
            })],
        };
        let tool = |last_turn| FinishTool {
            known_insights: Arc::new(ScopeInsights {
                all: [insight("I-1"), insight("I-2")].into(),
                pending: vec![open(&["I-1", "I-3"])],
            }),
            ..finish(&[], &["I-2"], last_turn)
        };
        assert_eq!(
            tool(false).settle(as_of("I-1", SkipReason::AlreadyCovered)),
            // The proposal is shown, by the insights skipped now.
            Err(FinishRefusal::PendingLeftOpen(vec![open(&["I-1"])]))
        );
        for category in [SkipReason::PendingStands, SkipReason::WithdrawPending] {
            assert!(tool(false).settle(as_of("I-1", category)).is_ok());
            assert_eq!(
                finish(&["I-1"], &[], false).settle(as_of("I-1", category)),
                Err(FinishRefusal::NothingPending(insight("I-1")))
            );
        }
        // To keep the proposal after finding nothing left to fix, it says what it had missed.
        for (first, needs_why) in [
            (SkipReason::AlreadyCovered, true),
            (SkipReason::NotActionable, true),
            (SkipReason::NoMatchingSink, false),
        ] {
            let tool = tool(false);
            assert!(tool.settle(as_of("I-1", first)).is_err());
            let kept = tool.settle(as_of("I-1", SkipReason::PendingStands));
            if !needs_why {
                assert!(kept.is_ok());
                continue;
            }
            let said = Skipped {
                category: first,
                ..skip("I-1")
            };
            assert_eq!(kept, Err(FinishRefusal::GoneBackOn(vec![said])));
            let mut why = as_of("I-1", SkipReason::PendingStands);
            why.skipped[0].first_reason_missed = Some("CI still fails".into());
            assert!(tool.settle(why).is_ok());
        }
        // A hidden one asks nothing of a skip.
        let hidden = PendingProposal {
            hidden_because: Some("fixed since".into()),
            ..open(&["I-1"])
        };
        let beside_hidden = FinishTool {
            known_insights: Arc::new(ScopeInsights {
                all: [insight("I-1"), insight("I-2")].into(),
                pending: vec![hidden],
            }),
            ..finish(&[], &["I-2"], false)
        };
        assert_eq!(
            beside_hidden.settle(as_of("I-1", SkipReason::PendingStands)),
            Err(FinishRefusal::NothingPending(insight("I-1")))
        );
        assert!(
            beside_hidden
                .settle(as_of("I-1", SkipReason::AlreadyCovered))
                .is_ok()
        );
        // The last turn keeps the reason it was given.
        let last = tool(true).settle(as_of("I-1", SkipReason::AlreadyCovered));
        assert_eq!(last.unwrap().skipped.len(), 1);
    }

    #[tokio::test]
    async fn a_proposal_like_the_open_one_says_what_it_adds() {
        let link = Arc::new(HostLink::new(
            PathBuf::from("/nonexistent.sock"),
            BearerToken::new("t".into()),
        ));
        let submit = async |open: PendingProposal, change: &str, more: Value| {
            let tools = build_tools(
                None,
                None,
                &link,
                vec![summary("I-1", 1.0, "a"), summary("I-2", 1.0, "b")],
                &[open],
                10,
                Arc::new(Mutex::new(None)),
            );
            let mut args = json!({
                "insight_ids": ["I-1", "I-2"], "change": change,
                "target": {"kind": "repo_handoff"}, "edits": [], "citations": [],
                "grounding": [], "rationale": "why",
            });
            let more = more.as_object().unwrap().clone();
            args.as_object_mut().unwrap().extend(more);
            let refused = call_in(&tools, "submit_proposal", args).await.unwrap_err();
            // Else it went on to the host, which is not there.
            refused.to_string().contains("\"proposal_id\": \"p1\"")
        };
        let handoff = |has_policy| PendingProposal {
            change: crate::ipc::Change::Handoff,
            has_policy,
            ..open(&["I-1"])
        };
        let policy = json!({"handoff": {
            "title": "t", "owner": "coding_agent", "problem": "p", "recommended_action": "a",
            "done_condition": "d", "policy": {"rules": "r", "risk": "x", "allowed": "y"},
        }});
        assert!(submit(handoff(false), "handoff", json!({})).await);
        assert!(submit(handoff(false), "handoff", json!({"beyond_open": " "})).await);
        assert!(submit(handoff(true), "handoff", policy.clone()).await);
        assert!(!submit(handoff(false), "handoff", policy).await);
        assert!(
            !submit(
                handoff(false),
                "handoff",
                json!({"beyond_open": "an option"})
            )
            .await
        );
        assert!(!submit(handoff(false), "setup", json!({})).await);
        assert!(!submit(open(&["I-3"]), "rule", json!({})).await);

        // One an earlier run hid holds a submission of any kind for its insight.
        let hidden = |id: &str| PendingProposal {
            hidden_because: Some("fixed since".into()),
            ..open(&[id])
        };
        assert!(submit(hidden("I-1"), "setup", json!({})).await);
        assert!(
            !submit(
                hidden("I-1"),
                "setup",
                json!({"beyond_open": "it broke again"})
            )
            .await
        );
        assert!(!submit(hidden("I-3"), "setup", json!({})).await);
    }

    #[test]
    fn the_last_turns_finish_keeps_what_can_stand() {
        let tool = finish(&["I-1", "I-2", "I-3"], &["I-2"], true);
        // Unknown, covered and repeated entries drop out; I-3, left out, stays without one.
        assert_eq!(
            tool.settle(finish_args(&["I-9", "I-1", "I-2", "I-1"])),
            Ok(output(&["I-1"]))
        );
    }

    #[tokio::test]
    async fn skip_insights_and_curation_status_work_incrementally_with_paging() {
        let link = Arc::new(HostLink::new(
            PathBuf::from("/nonexistent.sock"),
            BearerToken::new("t".into()),
        ));
        let result = Arc::new(Mutex::new(None));
        let tools = build_tools(
            None,
            None,
            &link,
            vec![
                summary("I-high", 10.0, "high priority"),
                summary("I-mid", 5.0, "mid priority"),
                summary("I-low", 1.0, "low priority"),
            ],
            &[],
            10,
            Arc::clone(&result),
        );
        // Page 1 (limit 2) preserves brief order.
        let page1 = call_in(&tools, STATUS_TOOL, json!({"offset": 0, "limit": 2}))
            .await
            .unwrap();
        assert!(page1.contains("0/3 accounted"), "{page1}");
        assert!(
            page1.contains("I-high") && page1.contains("I-mid"),
            "{page1}"
        );
        assert!(!page1.contains("I-low"), "{page1}");
        assert!(page1.contains("offset=2"), "{page1}");
        // Page 2 shows the remaining item.
        let page2 = call_in(&tools, STATUS_TOOL, json!({"offset": 2, "limit": 2}))
            .await
            .unwrap();
        assert!(page2.contains("I-low"), "{page2}");

        // Atomic validation rejects batch with an unknown id without recording valid ones.
        let err = call_in(
            &tools,
            SKIP_TOOL,
            json!({"skipped": [
                {"insight_id": "I-high", "category": "not_actionable", "detail": "d"},
                {"insight_id": "I-unknown", "category": "not_actionable", "detail": "d"}
            ]}),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("unknown insight id"), "{err}");

        // Record I-high and verify `(1 new)` proves the earlier rejected batch did not partially commit.
        let r1 = call_in(
            &tools,
            SKIP_TOOL,
            json!({"skipped": [
                {"insight_id": "I-high", "category": "not_actionable", "detail": "d1"}
            ]}),
        )
        .await
        .unwrap();
        assert!(r1.contains("1 new"), "{r1}");

        // Cursor pagination stays valid even after skipping earlier entries: offset=2 still shows I-low.
        let page2_after_skip = call_in(&tools, STATUS_TOOL, json!({"offset": 2, "limit": 2}))
            .await
            .unwrap();
        assert!(page2_after_skip.contains("I-low"), "{page2_after_skip}");
        assert!(
            page2_after_skip.contains("offset=0"),
            "should hint wrapping to earlier remaining item I-mid: {page2_after_skip}"
        );

        let r2 = call_in(
            &tools,
            SKIP_TOOL,
            json!({"skipped": [
                {"insight_id": "I-mid", "category": "already_covered", "detail": "d2"},
                {"insight_id": "I-low", "category": "dismissed", "detail": "d3"}
            ]}),
        )
        .await
        .unwrap();
        assert!(r2.contains("2 new"), "{r2}");

        let done_status = call_in(&tools, STATUS_TOOL, json!({})).await.unwrap();
        assert!(done_status.contains("0 remaining"), "{done_status}");

        let ok = call_in(&tools, FINISH_TOOL, json!({})).await.unwrap();
        assert_eq!(ok, "ok");
        let final_out = lock(&result).clone().unwrap();
        assert_eq!(final_out.skipped.len(), 3);
    }

    #[tokio::test]
    async fn glob_warns_only_when_results_exceed_limit() {
        let dir = tempfile::tempdir().unwrap();
        let evidence = dir.path().canonicalize().unwrap();
        for i in 0..GLOB_MAX_RESULTS {
            std::fs::write(evidence.join(format!("f{i:03}.md")), "x").unwrap();
        }
        let link = Arc::new(HostLink::new(
            evidence.join("none.sock"),
            BearerToken::new("t".into()),
        ));
        let tools = build_tools(
            None,
            Some(&evidence),
            &link,
            Vec::new(),
            &[],
            5,
            Arc::new(Mutex::new(None)),
        );
        // Exactly 200 matches: no truncation warning.
        let exact = call_in(&tools, "glob", json!({"pattern": "/evidence/*.md"}))
            .await
            .unwrap();
        assert_eq!(exact.lines().count(), GLOB_MAX_RESULTS);
        assert!(!exact.contains("truncated"), "{exact}");

        // 201st match triggers truncation warning pointing to /evidence/INDEX.md.
        std::fs::write(evidence.join("z_extra.md"), "x").unwrap();
        let over = call_in(&tools, "glob", json!({"pattern": "/evidence/*.md"}))
            .await
            .unwrap();
        assert!(over.contains("Output truncated at 200 matches"), "{over}");
        assert!(over.contains("/evidence/INDEX.md"), "{over}");
    }

    #[test]
    fn personal_scope_has_no_repo_tools() {
        let link = Arc::new(HostLink::new(
            PathBuf::from("/nonexistent.sock"),
            serde_json::from_value::<BearerToken>(json!("t")).unwrap(),
        ));
        let tools = build_tools(
            None,
            None,
            &link,
            Vec::new(),
            &[],
            5,
            Arc::new(Mutex::new(None)),
        );
        let names: BTreeSet<&str> = tools.keys().map(String::as_str).collect();
        assert_eq!(
            names,
            BTreeSet::from([
                FINISH_TOOL,
                SKIP_TOOL,
                STATUS_TOOL,
                "resolve_target",
                "submit_proposal",
            ])
        );
        assert!(tools["submit_proposal"].exclusive());
    }

    /// A temp dir holding `repo/` (a plain dir, git tools are not exercised here), `evidence/`
    /// with `I001.md` and `pieces/p1.md`, and `secret.txt` beside both; the evidence dir also
    /// holds a link to the secret. The tools see the repo only when `with_repo`.
    fn evidence_fixture(with_repo: bool) -> (tempfile::TempDir, ToolMap) {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let repo = base.join("repo");
        let evidence = base.join("evidence");
        std::fs::create_dir_all(repo.join("evidence")).unwrap();
        std::fs::create_dir_all(evidence.join("pieces")).unwrap();
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        std::fs::write(repo.join("evidence").join("x"), "repo's own evidence dir\n").unwrap();
        std::fs::write(evidence.join("x"), "the evidence dir's x\n").unwrap();
        std::fs::write(
            evidence.join("I001.md"),
            "# I001\n## 1 piece=p1 kind=problem day=2026-12-01 skill=-\ntext: flaky deploy step\n",
        )
        .unwrap();
        std::fs::write(evidence.join("pieces").join("p1.md"), "did: deploy\n").unwrap();
        std::fs::write(base.join("secret.txt"), "outside secret\n").unwrap();
        std::os::unix::fs::symlink(base.join("secret.txt"), evidence.join("leak.md")).unwrap();
        std::os::unix::fs::symlink("..", evidence.join("up")).unwrap();
        let checkout = Checkout {
            root: repo,
            commit: CommitSha::parse("0123456").unwrap(),
        };
        let link = Arc::new(HostLink::new(
            base.join("none.sock"),
            serde_json::from_value::<BearerToken>(json!("t")).unwrap(),
        ));
        let tools = build_tools(
            with_repo.then_some(&checkout),
            Some(&evidence),
            &link,
            Vec::new(),
            &[],
            5,
            Arc::new(Mutex::new(None)),
        );
        (dir, tools)
    }

    async fn call_in(tools: &ToolMap, name: &str, args: Value) -> eyre::Result<String> {
        tools[name].call(args, PathBuf::from("/")).await
    }

    #[tokio::test]
    async fn grep_over_evidence_reports_virtual_paths() {
        let (dir, tools) = evidence_fixture(true);
        let found = call_in(
            &tools,
            "grep",
            json!({"pattern": "flaky deploy", "path": "/evidence"}),
        )
        .await
        .unwrap();
        assert!(
            found.contains("/evidence/I001.md:3:text: flaky deploy step"),
            "{found}"
        );
        let host = dir.path().canonicalize().unwrap();
        assert!(!found.contains(host.to_str().unwrap()), "{found}");
        // Without a path the repo is searched, not the evidence.
        let repo_only = call_in(&tools, "grep", json!({"pattern": "flaky"}))
            .await
            .unwrap();
        assert!(repo_only.starts_with("No matches"), "{repo_only}");
        let read = call_in(
            &tools,
            "read_file",
            json!({"path": "/evidence/pieces/p1.md"}),
        )
        .await
        .unwrap();
        assert!(read.starts_with("File: /evidence/pieces/p1.md\n"), "{read}");
    }

    #[tokio::test]
    async fn evidence_paths_cannot_leave_the_evidence_dir() {
        let (_dir, tools) = evidence_fixture(true);
        for path in [
            "/evidence/../secret.txt",
            "/evidence/leak.md",
            "/evidence/up/secret.txt",
        ] {
            let err = call_in(&tools, "read_file", json!({"path": path}))
                .await
                .unwrap_err();
            assert!(err.to_string().contains("access denied"), "{path}: {err}");
        }
        let grep = call_in(
            &tools,
            "grep",
            json!({"pattern": "secret", "path": "/evidence"}),
        )
        .await
        .unwrap();
        assert!(grep.starts_with("No matches"), "{grep}");
        let all = call_in(&tools, "glob", json!({"pattern": "/evidence/**"}))
            .await
            .unwrap();
        let listed: BTreeSet<&str> = all.lines().collect();
        assert_eq!(
            listed,
            BTreeSet::from([
                "/evidence/I001.md",
                "/evidence/pieces",
                "/evidence/pieces/p1.md",
                "/evidence/x",
            ]),
            "{all}"
        );
        assert!(
            call_in(&tools, "glob", json!({"pattern": "/evidence/../*"}))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn glob_lists_evidence_files() {
        let (_dir, tools) = evidence_fixture(true);
        let md = call_in(&tools, "glob", json!({"pattern": "/evidence/*.md"}))
            .await
            .unwrap();
        assert_eq!(md, "/evidence/I001.md");
        let repo = call_in(&tools, "glob", json!({"pattern": "*.md"}))
            .await
            .unwrap();
        assert_eq!(repo, "README.md");
    }

    #[tokio::test]
    async fn a_relative_evidence_path_is_the_repos() {
        let (_dir, tools) = evidence_fixture(true);
        let repo = call_in(&tools, "read_file", json!({"path": "evidence/x"}))
            .await
            .unwrap();
        assert!(repo.contains("repo's own evidence dir"), "{repo}");
        let evidence = call_in(&tools, "read_file", json!({"path": "/evidence/x"}))
            .await
            .unwrap();
        assert!(evidence.contains("the evidence dir's x"), "{evidence}");
    }

    #[tokio::test]
    async fn personal_scope_reads_only_evidence() {
        let (_dir, tools) = evidence_fixture(false);
        let names: BTreeSet<&str> = tools.keys().map(String::as_str).collect();
        assert_eq!(
            names,
            BTreeSet::from([
                FINISH_TOOL,
                SKIP_TOOL,
                STATUS_TOOL,
                "glob",
                "grep",
                "read_file",
                "resolve_target",
                "submit_proposal",
            ])
        );
        let read = call_in(&tools, "read_file", json!({"path": "/evidence/I001.md"}))
            .await
            .unwrap();
        assert!(read.contains("flaky deploy step"), "{read}");
        let err = call_in(&tools, "read_file", json!({"path": "README.md"}))
            .await
            .unwrap_err();
        assert!(
            err.to_string().contains("only paths under /evidence/"),
            "{err}"
        );
        // Without a path grep searches the evidence: there is nothing else.
        let found = call_in(&tools, "grep", json!({"pattern": "flaky"}))
            .await
            .unwrap();
        assert!(found.contains("/evidence/I001.md:3:"), "{found}");
        assert!(
            call_in(&tools, "glob", json!({"pattern": "*.md"}))
                .await
                .is_err()
        );
    }
}
