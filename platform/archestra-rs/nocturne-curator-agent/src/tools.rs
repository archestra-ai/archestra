//! The agent's tools: nitpicker's read_file/grep/glob, read-only git over a fixed argv, the two
//! host tools relayed over the socket, and the terminal `finish_curation`.

use std::collections::{BTreeSet, HashMap};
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
    CuratorOutput, EVIDENCE_ROOT, HostToolName, InsightId, JsonObject, ResolveTargetArgs,
    ResolveTargetResult, SkipReason, SubmitProposalArgs, SubmitProposalResult,
};
use crate::model_args::{ModelResolveTargetArgs, ModelSubmitProposalArgs};
use crate::relay::{HostLink, lock};

pub const FINISH_TOOL: &str = "finish_curation";
/// The tools the host answers over the socket, keyed by the id of the model's call.
#[cfg_attr(not(feature = "claude"), allow(dead_code))]
pub(crate) const HOST_TOOLS: [&str; 2] = ["resolve_target", "submit_proposal"];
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

pub fn build_tools(
    checkout: Option<&Checkout>,
    evidence_dir: Option<&Path>,
    link: &Arc<HostLink>,
    known_insights: BTreeSet<InsightId>,
    max_turns: usize,
    result: Arc<Mutex<Option<CuratorOutput>>>,
) -> ToolMap {
    let covered = Arc::new(Mutex::new(BTreeSet::new()));
    let mut tools: Vec<Arc<dyn Tool>> = vec![
        Arc::new(ResolveTargetTool {
            link: Arc::clone(link),
        }),
        Arc::new(SubmitProposalTool {
            link: Arc::clone(link),
            covered: Arc::clone(&covered),
        }),
        Arc::new(FinishTool {
            link: Arc::clone(link),
            max_turns,
            known_insights,
            covered,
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
            if found.len() >= GLOB_MAX_RESULTS {
                break;
            }
        }
    }
    Ok(match found.is_empty() {
        true => format!("No files matched pattern: {raw}"),
        false => found.join("\n"),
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
            "Resolve where a change for the cited evidence would land. For a file: the destination, its current text and hash, base_tokens (T), context_cap_tokens (E, null for scripts and configs), remaining_budget_tokens (estimated tokens, about 4 characters each, you may insert or rewrite; deletions cost 0) and remaining_growth_tokens (how many tokens the file may grow by, net; deleting stale lines on the same topic in the same change frees room, never deleting unrelated guidance). For repo_handoff or personal_handoff: the scope. Or an abstain reason. Call it before submit_proposal for every target, each additional file included.",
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
    /// The insights of accepted submissions: each has its outcome, so finish must not skip it.
    covered: Arc<Mutex<BTreeSet<InsightId>>>,
}

impl Tool for SubmitProposalTool {
    fn name(&self) -> String {
        "submit_proposal".to_owned()
    }

    fn definition(&self) -> ToolDefinition {
        definition(
            "submit_proposal",
            "Submit one proposal for a resolved target: one coherent topic per call, its other files in additional_files, and a handoff once per distinct problem and owner. The host validates it and answers accepted or rejected with a reason. A handoff has no edits and a handoff brief; a repository setup may change several files at once with additional_files, all within one remaining_budget_tokens.",
            json!({
                "type": "object",
                "properties": {
                    "insight_ids": {"type": "array", "items": {"type": "string"}, "description": "The insights this proposal acts on; citations are pieces of their evidence, at least one of each."},
                    "change": {"type": "string", "enum": ["rule", "skill_edit", "new_skill", "setup", "handoff"]},
                    "target": target_schema(),
                    "edits": edits_schema(),
                    "references": {
                        "type": ["array", "null"],
                        "description": "Only for new_skill: files of references/ for deep or branching detail, so SKILL.md stays a short router. Each file has the same token budget.",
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
                        "description": "Only for a repository setup: more repo_file targets of the same repository, each resolved first, changed in the same pull request.",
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
                    "handoff": {
                        "type": ["object", "null"],
                        "description": "Required for change handoff, absent otherwise. One owner, one problem, one done_condition; hand off unrelated failures separately. owner coding_agent: a product or multi-module bug that needs code and tests. owner human: a process, review, permission, ownership or external infrastructure decision. personal_handoff takes owner human only, for the person's own broken tool or environment.",
                        "properties": {
                            "title": {"type": "string"},
                            "owner": {"type": "string", "enum": ["coding_agent", "human"]},
                            "problem": {"type": "string", "description": "The observed symptoms and their impact."},
                            "recommended_action": {"type": "string", "description": "The concrete next step; for a coding agent, the brief it starts from."},
                            "done_condition": {"type": "string", "description": "What anyone can observe once the problem is gone: a check that passes, a review time, a permission granted."}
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
                    "rationale": {"type": "string", "description": "In plain words: what broke, in which situation, and what this change does about it."}
                },
                "required": ["insight_ids", "change", "target", "edits", "citations", "grounding", "rationale"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let link = Arc::clone(&self.link);
        let covered = Arc::clone(&self.covered);
        Box::pin(async move {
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
            if let SubmitProposalResult::Accepted { .. } = result {
                lock(&covered).extend(submitted.insight_ids);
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

struct FinishTool {
    link: Arc<HostLink>,
    /// The agent's last turn: a list it gives then has no turn left to be completed in.
    max_turns: usize,
    known_insights: BTreeSet<InsightId>,
    covered: Arc<Mutex<BTreeSet<InsightId>>>,
    result: Arc<Mutex<Option<CuratorOutput>>>,
}

/// Why a finish list cannot stand; the model gets it back as the tool's error and fixes the list.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
enum FinishRefusal {
    #[error("unknown insight id {:?}", .0.0)]
    Unknown(InsightId),
    #[error("insight {:?} has an accepted proposal; do not list it", .0.0)]
    Covered(InsightId),
    #[error("insight id {:?} is listed twice", .0.0)]
    Twice(InsightId),
    /// In id order, so a model that lost track after a compaction gets a stable list to finish.
    #[error(
        "these insights have no accepted proposal and are not listed in skipped: {}",
        ids(.0)
    )]
    Missing(Vec<InsightId>),
}

fn ids(ids: &[InsightId]) -> String {
    ids.iter()
        .map(|id| id.0.as_str())
        .collect::<Vec<_>>()
        .join(", ")
}

impl FinishTool {
    /// Every insight ends with exactly one outcome: an accepted proposal, or one skip entry. The
    /// last turn has no turn left to fix the list in, so it is taken as it can stand: entries that
    /// cannot are dropped, and the host records an insight left without an outcome with no category.
    fn settle(&self, output: CuratorOutput) -> Result<CuratorOutput, FinishRefusal> {
        let last_turn = self.link.agent_turns() >= self.max_turns;
        let covered = lock(&self.covered);
        let mut seen = BTreeSet::new();
        let mut kept = Vec::with_capacity(output.skipped.len());
        for skipped in output.skipped {
            let id = &skipped.insight_id;
            let refusal = match (
                self.known_insights.contains(id),
                covered.contains(id),
                seen.contains(id),
            ) {
                (false, _, _) => FinishRefusal::Unknown(id.clone()),
                (true, true, _) => FinishRefusal::Covered(id.clone()),
                (true, false, true) => FinishRefusal::Twice(id.clone()),
                (true, false, false) => {
                    seen.insert(id.clone());
                    kept.push(skipped);
                    continue;
                }
            };
            if !last_turn {
                return Err(refusal);
            }
        }
        let missing: Vec<InsightId> = self
            .known_insights
            .iter()
            .filter(|id| !covered.contains(*id) && !seen.contains(*id))
            .cloned()
            .collect();
        match (missing.is_empty(), last_turn) {
            (false, false) => Err(FinishRefusal::Missing(missing)),
            (true, _) | (false, true) => Ok(CuratorOutput { skipped: kept }),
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
            "End the curation. List every insight you made no accepted proposal for, with why: a category and a short detail.",
            json!({
                "type": "object",
                "properties": {
                    "skipped": {
                        "type": "array",
                        "items": {
                            "type": "object",
                            "properties": {
                                "insight_id": {"type": "string"},
                                "category": {
                                    "type": "string",
                                    "enum": SkipReason::ALL,
                                    "description": "already_covered: the setup already states it and no failure came after it landed; failures after it mean it did not work, so fix that instead. no_matching_sink: a real pattern no kind can carry, such as a recurring chore awaiting a scheduled task; actionable friction is a handoff, not this. not_actionable: no concrete, grounded action at all. insufficient_audience: too few people back it for the target it needs. dismissed: a dismissed insight."
                                },
                                "detail": {"type": "string"}
                            },
                            "required": ["insight_id", "category", "detail"],
                            "additionalProperties": false
                        }
                    }
                },
                "required": ["skipped"],
                "additionalProperties": false
            }),
        )
    }

    fn call(&self, args: Value, _work_dir: PathBuf) -> ToolFuture {
        let parsed = parse_args::<CuratorOutput>(args)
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
            BTreeSet::new(),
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

    /// A finish tool for `known` insights, `covered` of them with an accepted proposal, on the
    /// last turn or not. Settling reads only the turn count, never the socket.
    fn finish(known: &[&str], covered: &[&str], last_turn: bool) -> FinishTool {
        FinishTool {
            link: Arc::new(HostLink::new(
                PathBuf::from("/nonexistent/relay.sock"),
                BearerToken::new("t".into()),
            )),
            max_turns: if last_turn { 0 } else { 10 },
            known_insights: known.iter().map(|id| insight(id)).collect(),
            covered: Arc::new(Mutex::new(covered.iter().map(|id| insight(id)).collect())),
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

    fn output(ids: &[&str]) -> CuratorOutput {
        CuratorOutput {
            skipped: ids.iter().map(|id| skip(id)).collect(),
        }
    }

    #[test]
    fn a_finish_after_a_compaction_lost_track_gets_the_missing_ids_in_order() {
        // Accepted before the history was summarized: I-7 and I-2. The model lists only I-4.
        let tool = finish(
            &["I-9", "I-2", "I-4", "I-10", "I-7"],
            &["I-7", "I-2"],
            false,
        );
        assert_eq!(
            tool.settle(output(&["I-4"])),
            Err(FinishRefusal::Missing(vec![
                insight("I-10"),
                insight("I-9")
            ]))
        );
        assert_eq!(
            tool.settle(output(&["I-10", "I-4", "I-9"])),
            Ok(output(&["I-10", "I-4", "I-9"]))
        );
    }

    #[test]
    fn a_finish_list_names_each_open_insight_once() {
        let tool = finish(&["I-1", "I-2"], &["I-2"], false);
        assert_eq!(
            tool.settle(output(&["I-1", "I-1"])),
            Err(FinishRefusal::Twice(insight("I-1")))
        );
        assert_eq!(
            tool.settle(output(&["I-1", "I-3"])),
            Err(FinishRefusal::Unknown(insight("I-3")))
        );
        assert_eq!(
            tool.settle(output(&["I-2", "I-1"])),
            Err(FinishRefusal::Covered(insight("I-2")))
        );
    }

    #[test]
    fn the_last_turns_finish_keeps_what_can_stand() {
        let tool = finish(&["I-1", "I-2", "I-3"], &["I-2"], true);
        // Unknown, covered and repeated entries drop out; I-3, left out, stays without one.
        assert_eq!(
            tool.settle(output(&["I-9", "I-1", "I-2", "I-1"])),
            Ok(output(&["I-1"]))
        );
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
            BTreeSet::new(),
            5,
            Arc::new(Mutex::new(None)),
        );
        let names: BTreeSet<&str> = tools.keys().map(String::as_str).collect();
        assert_eq!(
            names,
            BTreeSet::from([FINISH_TOOL, "resolve_target", "submit_proposal"])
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
            BTreeSet::new(),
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
