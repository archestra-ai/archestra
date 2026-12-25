//! One coding agent session as the Miner reads it: its typed prompts, the agent's answers, its
//! tool calls with a short summary each, tool errors and interruptions.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::{BufRead, BufReader, Read};

use flate2::read::MultiGzDecoder;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use thiserror::Error;

use crate::corpus::Day;
use crate::hash::sha256_hex;
use crate::rules::{self, LoadedRules, SectionId};
use crate::text::{between, head, strip, truthy};

/// What an event of a session is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Role {
    /// A prompt the person typed.
    User,
    /// Text the agent wrote.
    Assistant,
    /// A tool call; `text` is its summary, `tool` its name.
    Tool,
    /// A tool result marked as an error.
    Error,
    /// The person interrupted the agent.
    Interrupted,
    /// A tool call that failed before, the same tool with the same summary, now succeeded;
    /// `text` is its summary, `tool` its name. Other successful results are not kept.
    Recovered,
}

/// One event of a session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Event {
    pub role: Role,
    pub text: String,
    /// The tool's name, for a tool call and a recovery; "" for the rest.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub tool: String,
}

/// One session, read from the agent's session file.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Session {
    pub id: String,
    /// The folder the session ran in.
    pub cwd: String,
    pub title: String,
    /// The earliest and the latest timestamp of the session's messages, as the file has them.
    pub start: Option<String>,
    pub end: Option<String>,
    /// How many prompts the person typed.
    pub prompts: usize,
    pub events: Vec<Event>,
    /// Where the agent compacted its context, in order.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub compactions: Vec<Compaction>,
    /// The position in the whole session of this piece's first prompt: the prompts of the
    /// pieces before it. A prompt is labeled by its position wherever the session is cut.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub first_prompt: usize,
    /// The skills and /commands that ran in the pieces before this one: the agent goes on
    /// working by them after a compaction, with no new call to show for it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub ran_before: Vec<String>,
    /// The projects' rule files that came into the context, in order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub rules: Vec<LoadedRules>,
    /// The skills the agent could have loaded, as the harness listed them to it.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub skills_listed: Vec<ListedSkill>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ListedSkill {
    pub name: String,
    pub description: String,
}

/// A compaction of the agent's context: the events before `at` were summed up.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Compaction {
    /// The index of the first event after the compaction.
    pub at: usize,
    /// The timestamp of the compaction, as the file has it.
    pub time: Option<String>,
}

/// Maximum reusable line buffer capacity kept across lines in streaming reads.
/// A single oversized line (e.g. an inline base64 image) is released immediately
/// instead of staying pinned for the rest of the transcript.
const MAX_RETAINED_LINE_CAPACITY: usize = 1024 * 1024;
/// Maximum bytes buffered for a single JSONL line. Lines larger than this
/// (e.g. a multi-hundred-MiB base64 blob) are drained and skipped without
/// materializing the line or building a `serde_json::Value` tree.
const MAX_LINE_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Error)]
pub enum SessionReadError {
    #[error("gzip transcript exceeded {limit} uncompressed bytes")]
    TooLarge { limit: u64 },
    #[error("invalid gzip transcript: {0}")]
    Io(#[from] std::io::Error),
}

enum LineRead {
    Eof,
    Line,
    Oversized,
}

/// Read up to the next `\n` (or EOF), buffering at most `max_line_bytes` in `out`
/// and draining any excess bytes of an oversized line while counting every byte
/// against `max_total_bytes`.
fn read_bounded_line(
    reader: &mut impl BufRead,
    out: &mut Vec<u8>,
    max_line_bytes: usize,
    total: &mut u64,
    max_total_bytes: u64,
) -> Result<LineRead, SessionReadError> {
    out.clear();
    let mut oversized = false;
    let mut read_any = false;
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            if !read_any {
                return Ok(LineRead::Eof);
            }
            return Ok(if oversized {
                LineRead::Oversized
            } else {
                LineRead::Line
            });
        }
        read_any = true;
        let (chunk, ended) = match buf.iter().position(|&b| b == b'\n') {
            Some(pos) => (&buf[..=pos], true),
            None => (buf, false),
        };
        let chunk_len = chunk.len();
        *total = total.saturating_add(chunk_len as u64);
        if *total > max_total_bytes {
            return Err(SessionReadError::TooLarge {
                limit: max_total_bytes,
            });
        }
        if !oversized {
            if out.len().saturating_add(chunk_len) <= max_line_bytes {
                out.extend_from_slice(chunk);
            } else {
                out.clear();
                oversized = true;
            }
        }
        reader.consume(chunk_len);
        if ended {
            return Ok(if oversized {
                LineRead::Oversized
            } else {
                LineRead::Line
            });
        }
    }
}

fn feed_line(t: &mut Session, calls: &mut Calls, line: &[u8]) {
    let head = &line[..line.len().min(48)];
    if contains(head, b"\"api-request") || contains(head, b"\"file-history") {
        return;
    }
    if line.iter().all(u8::is_ascii_whitespace) {
        return;
    }
    match serde_json::from_slice::<Value>(line) {
        Ok(Value::Object(rec)) => read_line(t, calls, &rec),
        // The line may have held a result or a failure: what was pending is no longer known.
        _ => calls.cut(),
    }
}

/// The characters of the first prompt that name a session with no title.
const TITLE_CHARS: usize = 120;

/// What a host keeps of a piece beside its record.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PieceMeta {
    /// The day the piece ended; none when it has none that is a date.
    pub day: Option<Day>,
    pub title: String,
    /// `tool_errors + 2 * interruptions` (`PieceFriction`).
    pub friction: u32,
    /// Of each prompt the person typed, in order: the SHA-256 of the session's id, the prompt's
    /// place in the whole session and its text. The same prompt hashes alike in whichever piece
    /// it is cut into, and one typed again hashes apart.
    pub prompt_hashes: Vec<String>,
    pub loads: PieceLoads,
}

/// Which guidance a piece's agent had, as code counts it from the tool calls.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PieceLoads {
    /// The skills and /commands that ran, and the skills whose `SKILL.md` was opened.
    pub skills: Vec<String>,
    /// The folder it ran in and those its calls name: a rule file is read by who works under it.
    pub folders: Vec<String>,
    /// The folders of the projects' rule files whose text is in the session; none when its
    /// harness does not write them down, so nothing is known.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub rules: Vec<String>,
    /// The sections of those files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub sections: Vec<SectionId>,
    /// Those the Miner says the work had use for; none when no Miner was asked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub used: Option<Vec<SectionId>>,
}

impl PieceLoads {
    /// A piece's distinct folders kept: past this it worked everywhere.
    const MAX_FOLDERS: usize = 200;

    fn of(session: &Session) -> Self {
        let mut skills = BTreeSet::new();
        let cwd = resolved(&[], &session.cwd);
        let mut folders = BTreeSet::from([shown(&cwd)]);
        for e in &session.events {
            if let Some(name) = e.skill() {
                skills.insert(name.to_owned());
            }
            if e.role != Role::Tool {
                continue;
            }
            for path in paths_in(e) {
                if let Some(folder) = path.strip_suffix("/SKILL.md") {
                    skills.extend(folder.rsplit('/').next().map(str::to_owned));
                }
                if folders.len() < Self::MAX_FOLDERS {
                    folders.extend(folder_of(&cwd, &path));
                }
            }
        }
        let rules: BTreeSet<String> = (session.rules.iter())
            .filter_map(|file| folder_of(&cwd, &file.path))
            .collect();
        let sections: BTreeSet<SectionId> = (session.rules.iter())
            .flat_map(|file| file.sections.iter().map(|s| s.id.clone()))
            .collect();
        Self {
            skills: skills.into_iter().collect(),
            folders: folders.into_iter().collect(),
            rules: rules.into_iter().collect(),
            sections: sections.into_iter().collect(),
            used: None,
        }
    }
}

/// Adds the skills and /commands `events` run to `ran`, each once, in the order they first ran.
pub(crate) fn add_skills<'a>(ran: &mut Vec<String>, events: impl IntoIterator<Item = &'a Event>) {
    for name in events.into_iter().filter_map(Event::skill) {
        if !ran.iter().any(|r| r == name) {
            ran.push(name.to_owned());
        }
    }
}

impl Event {
    /// The skill or /command the event runs.
    pub(crate) fn skill(&self) -> Option<&str> {
        let name = match self.role {
            Role::Tool if self.tool == "Skill" => strip(&self.text),
            Role::User => {
                let typed = self.text.strip_prefix('/')?;
                typed.split(crate::text::is_space).next()?
            }
            _ => return None,
        };
        // `/Users/ann/notes.md` opens a prompt too; a skill of a folder is `folder:name`.
        let is_path = name.contains('/') && !name.contains(':');
        (!name.is_empty() && !is_path).then_some(name)
    }
}

/// The files a tool call names, and `<folder>/` for one it goes to: its file, or the words of a
/// command that read as a path.
fn paths_in(call: &Event) -> Vec<String> {
    match call.tool.as_str() {
        "Read" | "Edit" | "Write" | "MultiEdit" | "NotebookEdit" => vec![call.text.clone()],
        "Bash" => {
            let mut before = "";
            // Where a `cd` of the command went: its later paths are taken from there.
            let mut base = String::new();
            let mut paths = Vec::new();
            for word in (call.text)
                .split(|c: char| c.is_whitespace() || "'\"`;|&()<>=".contains(c))
                .filter(|w| !w.is_empty())
            {
                let is_path = !word.starts_with('-')
                    && !word.contains("://")
                    && !word.contains(['$', '*', '{', '~']);
                match before {
                    "cd" if is_path => {
                        base = format!("{}/", from(&base, word));
                        paths.push(base.clone());
                    }
                    _ if is_path && word.contains('/') => paths.push(from(&base, word)),
                    _ => {}
                }
                before = word;
            }
            paths
        }
        _ => Vec::new(),
    }
}

/// `path` as a command that went to `base` names it.
fn from(base: &str, path: &str) -> String {
    match path.starts_with('/') {
        true => path.to_owned(),
        false => format!("{base}{path}"),
    }
}

/// The folder of the file `path`, named from `cwd`; `None` for a system path, no work of a
/// project: not even the disk's first folder is the one `cwd` is in.
fn folder_of(cwd: &[&str], path: &str) -> Option<String> {
    let (folder, _) = path.rsplit_once('/')?;
    let from = match path.starts_with('/') {
        true => &[],
        false => cwd,
    };
    let folder = resolved(from, folder);
    let outside = path.starts_with('/') && folder.first() != cwd.first();
    (!outside).then(|| shown(&folder))
}

/// The folders of `path` taken from `from`, its `.` and `..` followed.
fn resolved<'a>(from: &[&'a str], path: &'a str) -> Vec<&'a str> {
    let mut out = from.to_vec();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

/// A folder as a record keeps it: the person's home, which names them, is `~`.
fn shown(folder: &[&str]) -> String {
    match folder {
        ["Users" | "home", _, rest @ ..] => ["~"].iter().chain(rest).copied().collect::<Vec<_>>(),
        other => other.to_vec(),
    }
    .join("/")
}

impl Session {
    /// `session_id` is that of the whole session the piece is cut from.
    pub fn meta(&self, session_id: &str) -> PieceMeta {
        let prompts = || self.events.iter().filter(|e| e.role == Role::User);
        let day = self.end.as_deref().and_then(|end| end.get(..10));
        PieceMeta {
            day: day.and_then(|day| Day::try_from(day).ok()),
            title: match (self.title.is_empty(), prompts().next()) {
                (true, Some(first)) => first.text.chars().take(TITLE_CHARS).collect(),
                _ => self.title.clone(),
            },
            friction: self.events.iter().fold(0, |sum, e| match e.role {
                Role::Error => sum + 1,
                Role::Interrupted => sum + 2,
                _ => sum,
            }),
            prompt_hashes: prompts()
                .enumerate()
                .map(|(k, e)| {
                    let key = json!([session_id, self.first_prompt + k, e.text]);
                    sha256_hex(key.to_string().as_bytes())
                })
                .collect(),
            loads: PieceLoads::of(self),
        }
    }

    /// The minutes from the first message to the last; 0 when a timestamp is missing or unreadable.
    pub(crate) fn minutes(&self) -> f64 {
        match (
            self.start.as_deref().and_then(epoch_seconds),
            self.end.as_deref().and_then(epoch_seconds),
        ) {
            (Some(a), Some(b)) => (b - a) / 60.0,
            _ => 0.0,
        }
    }

    /// The session cut at its compactions: each piece is a session of its own. The first keeps
    /// the id; piece `n` after it gets `<id>-c<n>`. A session never compacted is one piece.
    pub fn pieces(&self) -> Vec<Session> {
        let mut out = Vec::new();
        let (mut from, mut start, mut first_prompt) = (0, self.start.clone(), 0);
        let mut ran = self.ran_before.clone();
        let ends = self
            .compactions
            .iter()
            .map(|c| (c.at, c.time.clone()))
            .chain([(self.events.len(), self.end.clone())]);
        for (n, (to, end)) in ends.enumerate() {
            let to = to.clamp(from, self.events.len());
            let events = self.events[from..to].to_vec();
            let prompts = events.iter().filter(|e| e.role == Role::User).count();
            let ran_before = ran.clone();
            add_skills(&mut ran, &events);
            out.push(Session {
                id: match n {
                    0 => self.id.clone(),
                    n => format!("{}-c{n}", self.id),
                },
                cwd: self.cwd.clone(),
                title: self.title.clone(),
                start: start.clone(),
                end: end.clone(),
                prompts,
                events,
                compactions: Vec::new(),
                first_prompt,
                ran_before,
                rules: (self.rules.iter())
                    .filter(|file| (from..=to).contains(&file.at))
                    .map(|file| LoadedRules {
                        at: file.at - from,
                        ..file.clone()
                    })
                    .collect(),
                skills_listed: self.skills_listed.clone(),
            });
            (from, start, first_prompt) = (to, end, first_prompt + prompts);
        }
        out
    }

    /// The session in the bytes of a Claude Code session file
    /// (`~/.claude/projects/*/<session id>.jsonl`), which the host reads; `id` is the session's
    /// id, such as the file name without extension. Lines that cannot be read are left out.
    pub fn read_claude_code(id: &str, bytes: &[u8]) -> Session {
        let mut t = Session {
            id: id.to_owned(),
            ..Session::default()
        };
        let mut calls = Calls::default();
        for line in bytes.split_inclusive(|&b| b == b'\n') {
            feed_line(&mut t, &mut calls, line);
        }
        t
    }

    /// Stream a gzipped Claude Code session file (`<id>.jsonl.gz`) line-by-line without
    /// materializing the full uncompressed JSONL in memory. Supports multi-member gzip streams
    /// and rejects transcripts whose uncompressed output exceeds `max_uncompressed_bytes`.
    pub fn read_claude_code_gzip(
        id: &str,
        gzip: &[u8],
        max_uncompressed_bytes: u64,
    ) -> Result<Session, SessionReadError> {
        if gzip.is_empty() {
            return Err(SessionReadError::Io(std::io::Error::new(
                std::io::ErrorKind::UnexpectedEof,
                "empty gzip stream",
            )));
        }
        let decoder = MultiGzDecoder::new(gzip);
        let limited = decoder.take(max_uncompressed_bytes.saturating_add(1));
        let mut reader = BufReader::new(limited);
        let mut t = Session {
            id: id.to_owned(),
            ..Session::default()
        };
        let mut calls = Calls::default();
        let mut line = Vec::new();
        let mut total: u64 = 0;
        loop {
            match read_bounded_line(
                &mut reader,
                &mut line,
                MAX_LINE_BYTES,
                &mut total,
                max_uncompressed_bytes,
            )? {
                LineRead::Eof => break,
                LineRead::Oversized => {
                    calls.cut();
                    if line.capacity() > MAX_RETAINED_LINE_CAPACITY {
                        line = Vec::new();
                    }
                    continue;
                }
                LineRead::Line => {
                    feed_line(&mut t, &mut calls, &line);
                    if line.capacity() > MAX_RETAINED_LINE_CAPACITY {
                        line = Vec::new();
                    }
                }
            }
        }
        Ok(t)
    }
}

// Slash commands of the harness itself: they are not prompts.
const BUILTIN: &[&str] = &[
    "clear",
    "model",
    "compact",
    "resume",
    "exit",
    "config",
    "login",
    "logout",
    "status",
    "cost",
    "help",
    "mcp",
    "plugin",
    "plugins",
    "permissions",
    "hooks",
    "memory",
    "fast",
    "context",
    "usage",
    "agents",
    "ide",
    "rename",
    "export",
    "doctor",
    "add-dir",
    "vim",
    "theme",
    "effort",
    "insights",
    "rewind",
    "upgrade",
    "feedback",
    "bug",
    "statusline",
];
// Text the harness puts in a user message.
const INJECTED: &[&str] = &[
    "<local-command-",
    "<system-reminder>",
    "<task-notification>",
    "Caveat:",
    "This session is being continued",
    "<bash-input>",
    "<bash-stdout>",
    "<user-prompt-submit-hook>",
    "[Image",
    "<command-message>",
];
// The input fields of a tool call that summarize it, the first one present wins.
const SUMMARY_KEYS: &[&str] = &[
    "command",
    "file_path",
    "pattern",
    "skill",
    "description",
    "prompt",
    "url",
    "query",
    "path",
];

/// A `tool_use` id as the file has it; only a non-empty id can match a result to its call.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct ToolUseId(String);

impl ToolUseId {
    fn of(raw: Option<&Value>) -> Option<Self> {
        raw.and_then(Value::as_str)
            .filter(|id| !id.is_empty())
            .map(|id| Self(id.to_owned()))
    }
}

/// What makes two calls "the same call" for a recovery: the tool and its summary.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
struct CallKey {
    tool: String,
    summary: String,
}

/// The position of a `tool_use` or `tool_result` block in the order the file has them. Issues
/// and results share one counter, so "was this call issued after that failure came back" is a
/// comparison of two positions, never of timestamps.
type Seq = u64;

#[derive(Debug)]
struct Pending {
    key: CallKey,
    issued: Seq,
}

/// The tool calls of a session as its file is read, to tell a recovery from a plain success.
///
/// Invariants: a call is matched by a non-empty id, to at most one result; an id issued twice
/// matches nothing (which of the calls a result belongs to is unknowable); a success recovers
/// only failures that came back before it was issued, so a call issued in parallel with a
/// failing one recovers nothing. Everything pending is dropped at a compaction and at any line
/// the reader could not read, so a recovery never spans a cut or a gap.
#[derive(Default)]
struct Calls {
    next: Seq,
    /// Every id issued so far, to tell a reused id from a new one across cuts and gaps too.
    issued: HashSet<ToolUseId>,
    /// The rule files opened by calls whose result has not come back.
    opening: HashMap<ToolUseId, String>,
    pending: HashMap<ToolUseId, Pending>,
    /// The positions of the failures not yet recovered, by call, in increasing order.
    failures: HashMap<CallKey, Vec<Seq>>,
}

impl Calls {
    fn tick(&mut self) -> Seq {
        self.next += 1;
        self.next
    }

    fn issue(&mut self, id: Option<ToolUseId>, key: CallKey) {
        let issued = self.tick();
        let Some(id) = id else {
            return;
        };
        match self.issued.insert(id.clone()) {
            true => {
                self.pending.insert(id, Pending { key, issued });
            }
            // Quarantine: neither the old call nor the new one can be matched any more.
            false => {
                self.pending.remove(&id);
            }
        }
    }

    /// The call this result answers, when it recovers an earlier failure of the same call.
    fn result(&mut self, id: Option<ToolUseId>, is_error: bool) -> Option<CallKey> {
        let at = self.tick();
        let call = self.pending.remove(&id?)?;
        match is_error {
            true => {
                self.failures.entry(call.key).or_default().push(at);
                None
            }
            false => {
                let failed = self.failures.get_mut(&call.key)?;
                let before = failed.partition_point(|&f| f < call.issued);
                if before == 0 {
                    return None;
                }
                failed.drain(..before);
                if failed.is_empty() {
                    self.failures.remove(&call.key);
                }
                Some(call.key)
            }
        }
    }

    /// A compaction or an unreadable line: what was pending or failing before it is unknown.
    fn cut(&mut self) {
        self.pending.clear();
        self.opening.clear();
        self.failures.clear();
    }
}

fn read_line(t: &mut Session, calls: &mut Calls, rec: &Map<String, Value>) {
    let kind = rec.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == "ai-title" {
        if let Some(title) = rec.get("aiTitle").and_then(Value::as_str)
            && !title.is_empty()
        {
            t.title = title.to_owned();
        }
        return;
    }
    if truthy(rec.get("isSidechain")) {
        return;
    }
    if let Some(attachment) = rec.get("attachment").and_then(Value::as_object) {
        return read_attachment(t, attachment);
    }
    let Some(msg) = rec.get("message").and_then(Value::as_object) else {
        return;
    };
    if let Some(cwd) = rec.get("cwd").and_then(Value::as_str)
        && !cwd.is_empty()
        && t.cwd.is_empty()
    {
        t.cwd = cwd.to_owned();
    }
    if let Some(ts) = rec.get("timestamp").and_then(Value::as_str) {
        if t.start.as_deref().is_none_or(|s| ts < s) {
            t.start = Some(ts.to_owned());
        }
        if t.end.as_deref().is_none_or(|e| ts > e) {
            t.end = Some(ts.to_owned());
        }
    }
    let text_block;
    let blocks: Vec<&Map<String, Value>> = match msg.get("content") {
        Some(Value::String(content)) => {
            let mut block = Map::new();
            block.insert("type".into(), Value::from("text"));
            block.insert("text".into(), Value::from(content.as_str()));
            text_block = block;
            vec![&text_block]
        }
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_object).collect(),
        _ => return,
    };
    match kind {
        "user" => read_user(t, calls, rec, &blocks),
        "assistant" => {
            for b in blocks {
                match b.get("type").and_then(Value::as_str) {
                    Some("text") => {
                        let text = b.get("text").and_then(Value::as_str).unwrap_or_default();
                        if !strip(text).is_empty() {
                            t.events.push(event(Role::Assistant, text, ""));
                        }
                    }
                    Some("tool_use") => {
                        let name = b.get("name").and_then(Value::as_str).unwrap_or_default();
                        let summary = tool_summary(b.get("input"));
                        t.events.push(event(Role::Tool, &summary, name));
                        if let (Some(id), Some(path)) =
                            (ToolUseId::of(b.get("id")), rules::opened_by(name, &summary))
                        {
                            calls.opening.insert(id, path);
                        }
                        calls.issue(
                            ToolUseId::of(b.get("id")),
                            CallKey {
                                tool: name.to_owned(),
                                summary,
                            },
                        );
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

/// What the harness put into the context: the rule files and the list of skills.
fn read_attachment(t: &mut Session, attachment: &Map<String, Value>) {
    let text = |x: &Value, key: &str| {
        let text = x.get(key).and_then(Value::as_str);
        text.unwrap_or_default().to_owned()
    };
    let items = |key: &str| {
        attachment
            .get(key)
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
    };
    match attachment.get("type").and_then(Value::as_str) {
        Some("instructions") => {
            for file in items("files") {
                add_rules(t, text(file, "path"), &text(file, "content"));
            }
        }
        // A hook that brings in the rule file of a folder says so as the harness does.
        Some("hook_additional_context") => {
            for context in items("content").filter_map(Value::as_str) {
                let file = context
                    .strip_prefix("Contents of ")
                    .and_then(|rest| rest.split_once(":\n"));
                if let Some((path, content)) = file {
                    add_rules(t, path.to_owned(), content);
                }
            }
        }
        Some("skill_listing") => {
            let content = attachment.get("content").and_then(Value::as_str);
            for line in content.unwrap_or_default().lines() {
                // `- plugin:name: what it is for`
                let Some((name, description)) = line
                    .strip_prefix("- ")
                    .and_then(|line| line.split_once(": "))
                else {
                    continue;
                };
                if !t.skills_listed.iter().any(|s| s.name == name) {
                    t.skills_listed.push(ListedSkill {
                        name: name.to_owned(),
                        description: head(description, LISTED_CHARS).to_owned(),
                    });
                }
            }
        }
        _ => {}
    }
}

/// The characters of a listed skill's description kept: what it is for and when to use it.
const LISTED_CHARS: usize = 400;

fn add_rules(t: &mut Session, path: String, text: &str) {
    let sections = rules::sections(text);
    if rules::is_project_rules(&path) && !sections.is_empty() {
        t.rules.push(LoadedRules {
            at: t.events.len(),
            path,
            sections,
        });
    }
}

fn read_user(
    t: &mut Session,
    calls: &mut Calls,
    rec: &Map<String, Value>,
    blocks: &[&Map<String, Value>],
) {
    let origin = rec
        .get("origin")
        .and_then(Value::as_object)
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    if truthy(rec.get("isCompactSummary")) {
        calls.cut();
        t.compactions.push(Compaction {
            at: t.events.len(),
            time: rec
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::to_owned),
        });
        return;
    }
    for b in blocks {
        let kind = b.get("type").and_then(Value::as_str);
        if kind == Some("tool_result") {
            let is_error = truthy(b.get("is_error"));
            let opened = ToolUseId::of(b.get("tool_use_id"))
                .and_then(|id| calls.opening.remove(&id))
                .filter(|_| !is_error);
            if let Some(path) = opened {
                let text = rules::unnumbered(&block_text(b.get("content")));
                add_rules(t, path, &text);
            }
            if is_error {
                t.events
                    .push(event(Role::Error, &block_text(b.get("content")), ""));
            }
            // The output of a success is dropped; only that it recovered a failure is kept.
            if let Some(call) = calls.result(ToolUseId::of(b.get("tool_use_id")), is_error) {
                t.events
                    .push(event(Role::Recovered, &call.summary, &call.tool));
            }
            continue;
        }
        if kind != Some("text") || truthy(rec.get("isMeta")) {
            continue;
        }
        if !origin.is_empty() && origin != "human" {
            continue;
        }
        let text = b.get("text").and_then(Value::as_str).unwrap_or_default();
        let Some(prompt) = typed(text) else {
            continue;
        };
        if text.contains("[Request interrupted by user") {
            t.events
                .push(event(Role::Interrupted, "[interrupted the agent]", ""));
            continue;
        }
        t.prompts += 1;
        t.events.push(event(Role::User, &prompt, ""));
    }
}

/// The prompt the user typed, or None for text the harness put in.
fn typed(text: &str) -> Option<String> {
    let s = strip(text);
    if s.is_empty() {
        return None;
    }
    if s.starts_with("<command-name>") {
        let name = between(s, "<command-name>", "</command-name>");
        let name = name.strip_prefix('/').unwrap_or(name);
        let args = strip(between(s, "<command-args>", "</command-args>"));
        if BUILTIN.contains(&name) {
            return None;
        }
        return Some(if args.is_empty() {
            format!("/{name}")
        } else {
            format!("/{name} {args}")
        });
    }
    if INJECTED.iter().any(|p| s.starts_with(p)) {
        return None;
    }
    Some(s.to_owned())
}

fn block_text(raw: Option<&Value>) -> String {
    match raw {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_object)
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
            .map(|b| {
                format!(
                    "{}\n",
                    b.get("text").and_then(Value::as_str).unwrap_or_default()
                )
            })
            .collect(),
        _ => String::new(),
    }
}

fn tool_summary(input: Option<&Value>) -> String {
    let Some(input) = input.and_then(Value::as_object) else {
        return String::new();
    };
    SUMMARY_KEYS
        .iter()
        .find_map(|k| {
            input
                .get(*k)
                .and_then(Value::as_str)
                .filter(|v| !v.is_empty())
        })
        .map(str::to_owned)
        .unwrap_or_default()
}

fn event(role: Role, text: &str, tool: &str) -> Event {
    Event {
        role,
        text: text.to_owned(),
        tool: tool.to_owned(),
    }
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

/// Seconds since 1970 of an ISO 8601 timestamp such as `2026-01-02T03:04:05.678Z`. A timestamp
/// with no offset is read as UTC.
fn epoch_seconds(ts: &str) -> Option<f64> {
    let num = |s: &str| -> Option<i64> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        s.parse().ok()
    };
    let (date, time) = match ts.get(10..11) {
        Some("T" | " ") => (ts.get(..10)?, ts.get(11..)?),
        _ => (ts.get(..10)?, ""),
    };
    let (y, m, d) = (
        num(date.get(..4)?)?,
        num(date.get(5..7)?)?,
        num(date.get(8..10)?)?,
    );
    if date.get(4..5)? != "-" || date.get(7..8)? != "-" || !(1..=12).contains(&m) {
        return None;
    }
    let (clock, offset) = match time.find(['Z', 'z', '+', '-']) {
        None => (time, 0),
        Some(at) => (&time[..at], offset_seconds(&time[at..])?),
    };
    let mut seconds = 0.0;
    if !clock.is_empty() {
        let mut parts = clock.splitn(3, ':');
        let h = num(parts.next()?)?;
        let min = num(parts.next()?)?;
        let sec: f64 = match parts.next() {
            None => 0.0,
            Some(s) => s.parse().ok()?,
        };
        seconds = (h * 3600 + min * 60) as f64 + sec;
    }
    Some((days_from_civil(y, m, d) * 86_400 - offset) as f64 + seconds)
}

fn offset_seconds(s: &str) -> Option<i64> {
    if s.eq_ignore_ascii_case("z") {
        return Some(0);
    }
    let sign = if s.starts_with('-') { -1 } else { 1 };
    let digits: String = s[1..].chars().filter(|c| *c != ':').collect();
    if digits.len() != 4 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let h: i64 = digits[..2].parse().ok()?;
    let m: i64 = digits[2..].parse().ok()?;
    Some(sign * (h * 3600 + m * 60))
}

/// Days since 1970-01-01 of a date of the proleptic Gregorian calendar.
pub(crate) fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let doy = (153 * ((m + 9) % 12) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(v: Value) -> String {
        format!("{v}\n")
    }

    fn user(text: &str, ts: &str) -> String {
        line(serde_json::json!({
            "type": "user", "timestamp": ts, "cwd": "/work/demo",
            "message": {"role": "user", "content": text},
        }))
    }

    #[test]
    fn a_piece_has_the_rule_files_and_skills_the_harness_showed_and_the_agent_opened() {
        let rules = |topic: &str| {
            format!("# {topic}\nRun the focused checks of {topic} before you push.\n")
        };
        let attached = |a: Value| json!({"type": "attachment", "attachment": a}).to_string();
        let said = |kind: &str, content: Value| {
            json!({"type": kind, "cwd": "/w/app", "message": {"content": content}}).to_string()
        };
        let read = |id: &str, path: &str| json!([{"type": "tool_use", "id": id, "name": "Read", "input": {"file_path": path}}]);
        let result = |id: &str, error: bool, text: &str| json!([{"type": "tool_result", "tool_use_id": id, "is_error": error, "content": text}]);
        let file = [
            attached(json!({"type": "instructions", "files": [
                {"path": "/w/app/AGENTS.md", "content": rules("app")},
                {"path": "/Users/ann/.claude/CLAUDE.md", "content": rules("ann")},
            ]})),
            attached(json!({"type": "skill_listing", "content": "- ops:release: Cut a release.\n- review: Read a diff.\n"})),
            said("user", json!("fix the page")),
            attached(json!({"type": "hook_additional_context", "content": [
                format!("Contents of /w/app/web/AGENTS.md:\n\n{}", rules("web")), "a reminder",
            ]})),
            said("assistant", read("a", "/w/app/api/AGENTS.md")),
            said("user", result("a", false, &rules("api"))),
            said("assistant", read("b", "/w/app/docs/AGENTS.md")),
            said("user", result("b", true, &rules("docs"))),
        ]
        .join("\n");

        let session = Session::read_claude_code("s", file.as_bytes());

        let loads = session.meta("s").loads;
        assert_eq!(loads.rules, ["w/app", "w/app/api", "w/app/web"]);
        assert_eq!(loads.sections.len(), 3);
        assert_eq!(loads.used, None);
        let names: Vec<&str> = (session.skills_listed.iter())
            .map(|s| s.name.as_str())
            .collect();
        assert_eq!(names, ["ops:release", "review"]);
    }

    #[test]
    fn a_pieces_meta_counts_its_friction_and_hashes_prompts_by_their_place_in_the_session() {
        let event = |role, text: &str| Event {
            role,
            text: text.into(),
            tool: String::new(),
        };
        let piece = Session {
            end: Some("2026-12-16T09:00:00Z".into()),
            events: vec![
                event(Role::User, "fix the build"),
                event(Role::Error, "exit 1"),
                event(Role::Interrupted, ""),
                event(Role::User, "fix the build"),
            ],
            first_prompt: 2,
            ..Session::default()
        };
        let meta = piece.meta("s1");
        assert_eq!(meta.day.unwrap().to_string(), "2026-12-16");
        assert_eq!((meta.title.as_str(), meta.friction), ("fix the build", 3));
        let hash =
            |place: usize| sha256_hex(format!(r#"["s1",{place},"fix the build"]"#).as_bytes());
        assert_eq!(meta.prompt_hashes, [hash(2), hash(3)]);
        let undated = Session {
            end: Some("2026-02-30".into()),
            ..piece
        };
        assert_eq!(undated.meta("s1").day, None);
    }

    #[test]
    fn a_piece_counts_the_skills_and_folders_its_calls_name() {
        let call = |tool: &str, text: &str| event(Role::Tool, text, tool);
        let piece = Session {
            cwd: "/Users/ann/dev/app/platform".into(),
            events: vec![
                event(Role::User, "/release 1.2", ""),
                event(Role::User, "/Users/ann/notes.md says why", ""),
                call("Skill", "ops:deploy"),
                call("Read", "/Users/ann/dev/app/.agents/skills/review/SKILL.md"),
                call("Edit", "/Users/ann/dev/app/platform/web/src/a.ts"),
                call(
                    "Bash",
                    "cd ../docs/pages && cat 'x.md' | tee /tmp/out/x https://a.b/c",
                ),
                call("Bash", "cd web && cat lib/b.ts"),
                call("Read", "/etc/ssl/cert.pem"),
                event(Role::Error, "/Users/ann/dev/app/hidden/x", ""),
            ],
            ..Session::default()
        };
        let loads = piece.meta("s1").loads;
        assert_eq!(loads.skills, ["ops:deploy", "release", "review"]);
        assert_eq!(
            loads.folders,
            [
                "~/dev/app/.agents/skills/review",
                "~/dev/app/docs/pages",
                "~/dev/app/platform",
                "~/dev/app/platform/web",
                "~/dev/app/platform/web/lib",
                "~/dev/app/platform/web/src",
            ]
        );
    }

    #[test]
    fn reads_prompts_tools_errors_and_interruptions() {
        let file = [
            line(serde_json::json!({"type": "ai-title", "aiTitle": "Fix the build"})),
            user("fix the build", "2026-01-02T10:00:00.000Z"),
            user("<command-name>/clear</command-name>", "2026-01-02T10:00:01.000Z"),
            user("<command-name>/release</command-name><command-args> 1.2 </command-args>", "2026-01-02T10:00:02.000Z"),
            line(serde_json::json!({
                "type": "assistant", "timestamp": "2026-01-02T10:01:00.000Z",
                "message": {"content": [
                    {"type": "text", "text": "Looking."},
                    {"type": "tool_use", "name": "Bash", "input": {"description": "d", "command": "make"}},
                ]},
            })),
            line(serde_json::json!({
                "type": "user", "timestamp": "2026-01-02T10:02:00.000Z",
                "message": {"content": [{"type": "tool_result", "is_error": true, "content": [{"type": "text", "text": "boom"}]}]},
            })),
            user("[Request interrupted by user]", "2026-01-02T10:03:00.000Z"),
            line(serde_json::json!({"type": "user", "isSidechain": true, "message": {"content": "hidden"}})),
            "not json\n".to_owned(),
        ]
        .concat();

        let s = Session::read_claude_code("abc", file.as_bytes());

        assert_eq!(s.title, "Fix the build");
        assert_eq!(s.cwd, "/work/demo");
        assert_eq!(s.prompts, 2);
        assert_eq!(s.minutes(), 3.0);
        let got: Vec<(Role, &str, &str)> = s
            .events
            .iter()
            .map(|e| (e.role, e.text.as_str(), e.tool.as_str()))
            .collect();
        assert_eq!(
            got,
            vec![
                (Role::User, "fix the build", ""),
                (Role::User, "/release 1.2", ""),
                (Role::Assistant, "Looking.", ""),
                (Role::Tool, "make", "Bash"),
                (Role::Error, "boom\n", ""),
                (Role::Interrupted, "[interrupted the agent]", ""),
            ]
        );
    }

    fn call(id: &str, command: &str) -> String {
        line(serde_json::json!({
            "type": "assistant", "message": {"content": [
                {"type": "tool_use", "id": id, "name": "Bash", "input": {"command": command}},
            ]},
        }))
    }

    fn result(id: &str, error: bool) -> String {
        line(serde_json::json!({
            "type": "user", "message": {"content": [
                {"type": "tool_result", "tool_use_id": id, "is_error": error, "content": "output"},
            ]},
        }))
    }

    #[test]
    fn a_call_that_failed_then_succeeded_is_a_recovery() {
        let file = [
            call("a", "cargo test"),
            result("a", true),
            call("b", "cargo fmt"),
            result("b", false),
            call("c", "cargo test"),
            result("c", false),
            // Succeeding again recovers nothing more.
            call("d", "cargo test"),
            result("d", false),
        ]
        .concat();

        let s = Session::read_claude_code("abc", file.as_bytes());

        let got: Vec<(Role, &str)> = s
            .events
            .iter()
            .filter(|e| e.role != Role::Tool)
            .map(|e| (e.role, e.text.as_str()))
            .collect();
        assert_eq!(
            got,
            [(Role::Error, "output"), (Role::Recovered, "cargo test")]
        );
        assert!(
            s.events
                .iter()
                .all(|e| !(e.role == Role::Recovered && e.tool != "Bash"))
        );
    }

    fn calls(ids: &[(&str, &str)]) -> String {
        let blocks: Vec<Value> = ids
            .iter()
            .map(|(id, command)| {
                serde_json::json!({"type": "tool_use", "id": id, "name": "Bash", "input": {"command": command}})
            })
            .collect();
        line(serde_json::json!({"type": "assistant", "message": {"content": blocks}}))
    }

    fn results(ids: &[(&str, bool)]) -> String {
        let blocks: Vec<Value> = ids
            .iter()
            .map(|(id, error)| {
                serde_json::json!({"type": "tool_result", "tool_use_id": id, "is_error": error, "content": "output"})
            })
            .collect();
        line(serde_json::json!({"type": "user", "message": {"content": blocks}}))
    }

    fn compaction() -> String {
        line(serde_json::json!({
            "type": "user", "isCompactSummary": true,
            "message": {"role": "user", "content": "This session is being continued..."},
        }))
    }

    /// The errors and recoveries of a file, in order.
    fn outcomes(file: &str) -> Vec<(Role, String)> {
        Session::read_claude_code("abc", file.as_bytes())
            .events
            .into_iter()
            .filter(|e| matches!(e.role, Role::Error | Role::Recovered))
            .map(|e| (e.role, e.text))
            .collect()
    }

    fn err() -> (Role, String) {
        (Role::Error, "output".to_owned())
    }

    fn rec(summary: &str) -> (Role, String) {
        (Role::Recovered, summary.to_owned())
    }

    #[test]
    fn a_call_issued_before_the_failure_came_back_recovers_nothing() {
        // A and B run in parallel; A fails, B succeeds: B is no retry of A.
        let file = [
            calls(&[("a", "cargo test"), ("b", "cargo test")]),
            results(&[("a", true), ("b", false)]),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
        // Either order of the results.
        let file = [
            calls(&[("a", "cargo test"), ("b", "cargo test")]),
            results(&[("b", false), ("a", true)]),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
        // The failure stays outstanding: a real retry after it still recovers it.
        let file = [
            calls(&[("a", "cargo test"), ("b", "cargo test")]),
            results(&[("a", true)]),
            results(&[("b", false)]),
            call("c", "cargo test"),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err(), rec("cargo test")]);
    }

    #[test]
    fn a_success_recovers_only_the_failures_before_it_was_issued() {
        // A+B issue, A fails, C issues, B fails, C succeeds: C recovers A, and B stays failing.
        let file = [
            calls(&[("a", "cargo test"), ("b", "cargo test")]),
            result("a", true),
            call("c", "cargo test"),
            result("b", true),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err(), err(), rec("cargo test")]);
        let then = [file, call("d", "cargo test"), result("d", false)].concat();
        assert_eq!(
            outcomes(&then),
            [err(), err(), rec("cargo test"), rec("cargo test")]
        );
    }

    #[test]
    fn results_whose_call_cannot_be_told_keep_the_error_and_recover_nothing() {
        let no_id = line(serde_json::json!({
            "type": "assistant", "message": {"content": [
                {"type": "tool_use", "name": "Bash", "input": {"command": "cargo test"}},
            ]},
        }));
        // Missing and empty ids never match.
        for issue in [no_id, call("", "cargo test")] {
            let file = [
                call("a", "cargo test"),
                result("a", true),
                issue,
                result("", false),
            ]
            .concat();
            assert_eq!(outcomes(&file), [err()]);
        }
        // An unknown id keeps its error but records no failure.
        let file = [
            result("ghost", true),
            call("c", "cargo test"),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
        // A reused id is quarantined: neither of its calls matches.
        let file = [
            call("a", "cargo test"),
            result("a", true),
            call("b", "cargo test"),
            call("b", "cargo test"),
            result("b", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
        // An id answered twice is consumed by its first result.
        let file = [
            call("a", "cargo test"),
            result("a", true),
            call("c", "cargo test"),
            result("c", false),
            call("d", "cargo test"),
            result("d", true),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err(), rec("cargo test"), err()]);
    }

    #[test]
    fn no_recovery_spans_a_compaction() {
        // A failure before the cut is not recovered after it.
        let file = [
            call("a", "cargo test"),
            result("a", true),
            compaction(),
            call("c", "cargo test"),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
        // A late result of a call issued before the cut seeds no failure after it.
        let file = [
            call("a", "cargo test"),
            compaction(),
            result("a", true),
            call("c", "cargo test"),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
    }

    #[test]
    fn no_recovery_spans_an_unreadable_line() {
        let file = [
            call("a", "cargo test"),
            result("a", true),
            "{\"type\": \"user\", truncated\n".to_owned(),
            call("c", "cargo test"),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err()]);
        // Blank lines are no gap.
        let file = [
            call("a", "cargo test"),
            result("a", true),
            "\n  \n".to_owned(),
            call("c", "cargo test"),
            result("c", false),
        ]
        .concat();
        assert_eq!(outcomes(&file), [err(), rec("cargo test")]);
    }

    #[test]
    fn no_recovery_spans_a_skipped_oversized_gzip_line() {
        let head = [call("a", "cargo test"), result("a", true)].concat();
        let tail = [call("c", "cargo test"), result("c", false)].concat();
        let read = |middle: &str| {
            let raw = format!("{head}{middle}{tail}");
            Session::read_claude_code_gzip("abc", &gzip_bytes(raw.as_bytes()), u64::MAX)
                .unwrap()
                .events
                .into_iter()
                .filter(|e| e.role == Role::Recovered)
                .count()
        };
        assert_eq!(read(""), 1);
        let oversized = format!("{}\n", "x".repeat(MAX_LINE_BYTES + 1));
        assert_eq!(read(&oversized), 0);
    }

    #[test]
    fn a_piece_knows_the_skills_that_ran_before_its_compaction() {
        let skill = |name: &str| Event {
            role: Role::Tool,
            text: name.into(),
            tool: "Skill".into(),
        };
        let cut = |at| Compaction { at, time: None };
        let session = Session {
            events: vec![skill("review"), skill("deploy"), skill("review")],
            compactions: vec![cut(1), cut(2)],
            ..Session::default()
        };
        let known: Vec<Vec<String>> = (session.pieces().into_iter())
            .map(|p| p.ran_before)
            .collect();
        assert_eq!(known, [vec![], vec!["review"], vec!["review", "deploy"]]);
    }

    #[test]
    fn a_session_is_cut_into_pieces_at_its_compactions() {
        let file = [
            user("first", "2026-01-02T10:00:00.000Z"),
            user("second", "2026-01-02T10:10:00.000Z"),
            line(serde_json::json!({
                "type": "user", "timestamp": "2026-01-02T11:00:00.000Z", "isCompactSummary": true,
                "message": {"role": "user", "content": "This session is being continued..."},
            })),
            user("third", "2026-01-03T09:00:00.000Z"),
        ]
        .concat();

        let s = Session::read_claude_code("abc", file.as_bytes());
        let pieces = s.pieces();

        assert_eq!(s.prompts, 3);
        let got: Vec<(&str, usize, Option<&str>, Option<&str>)> = pieces
            .iter()
            .map(|p| {
                (
                    p.id.as_str(),
                    p.prompts,
                    p.start.as_deref(),
                    p.end.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            got,
            vec![
                (
                    "abc",
                    2,
                    Some("2026-01-02T10:00:00.000Z"),
                    Some("2026-01-02T11:00:00.000Z")
                ),
                (
                    "abc-c1",
                    1,
                    Some("2026-01-02T11:00:00.000Z"),
                    Some("2026-01-03T09:00:00.000Z")
                ),
            ]
        );
        assert!(
            !pieces[1]
                .events
                .iter()
                .any(|e| e.text.contains("continued"))
        );
        // The host's prompt positions count across the pieces.
        assert_eq!(
            pieces.iter().map(|p| p.first_prompt).collect::<Vec<_>>(),
            [0, 2]
        );
    }

    fn gzip_bytes(raw: &[u8]) -> Vec<u8> {
        use flate2::{Compression, write::GzEncoder};
        use std::io::Write;
        let mut enc = GzEncoder::new(Vec::new(), Compression::default());
        enc.write_all(raw).unwrap();
        enc.finish().unwrap()
    }

    #[test]
    fn read_claude_code_gzip_matches_plain_and_handles_multi_member() {
        let part1 = format!(
            "{}\n",
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-01-02T10:00:00.000Z",
                "cwd": "/work/demo",
                "message": { "content": "first prompt" }
            })
        );
        let part2 = format!(
            "{}\n",
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-01-02T10:05:00.000Z",
                "message": { "content": "second prompt" }
            })
        );
        let combined = format!("{part1}{part2}");
        let expected = Session::read_claude_code("s1", combined.as_bytes());

        let single_gz = gzip_bytes(combined.as_bytes());
        let got_single = Session::read_claude_code_gzip("s1", &single_gz, 1024 * 1024).unwrap();
        assert_eq!(got_single, expected);

        let mut multi_gz = gzip_bytes(part1.as_bytes());
        multi_gz.extend_from_slice(&gzip_bytes(part2.as_bytes()));
        let got_multi = Session::read_claude_code_gzip("s1", &multi_gz, 1024 * 1024).unwrap();
        assert_eq!(got_multi, expected);
    }

    #[test]
    fn read_claude_code_gzip_rejects_oversized_and_invalid_streams() {
        let raw = format!(
            "{}\n",
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-01-02T10:00:00.000Z",
                "message": { "content": "x".repeat(512) }
            })
        );
        let gz = gzip_bytes(raw.as_bytes());
        let err = Session::read_claude_code_gzip("s1", &gz, 128).unwrap_err();
        assert!(matches!(err, SessionReadError::TooLarge { limit: 128 }));

        let empty_err = Session::read_claude_code_gzip("s1", b"", 1024).unwrap_err();
        assert!(matches!(empty_err, SessionReadError::Io(_)));

        let corrupt_err = Session::read_claude_code_gzip("s1", b"not gzip", 1024).unwrap_err();
        assert!(matches!(corrupt_err, SessionReadError::Io(_)));
    }

    #[test]
    fn read_bounded_line_skips_oversized_record_and_keeps_following_lines() {
        let oversized = format!("{}\n", "a".repeat(256));
        let good = format!(
            "{}\n",
            serde_json::json!({
                "type": "user",
                "timestamp": "2026-01-02T10:00:00.000Z",
                "message": { "content": "kept prompt" }
            })
        );
        let combined = format!("{oversized}{good}");
        let mut reader = BufReader::new(combined.as_bytes());
        let mut buf = Vec::new();
        let mut total = 0;
        let first = read_bounded_line(&mut reader, &mut buf, 128, &mut total, 1024).unwrap();
        assert!(matches!(first, LineRead::Oversized));
        assert!(buf.is_empty());
        assert_eq!(total, oversized.len() as u64);

        let second = read_bounded_line(&mut reader, &mut buf, 256, &mut total, 1024).unwrap();
        assert!(matches!(second, LineRead::Line));
        assert_eq!(buf, good.as_bytes());
        assert_eq!(total, combined.len() as u64);
    }
}
