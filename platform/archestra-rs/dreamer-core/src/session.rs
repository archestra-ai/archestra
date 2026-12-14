//! One coding agent session as the Miner reads it: its typed prompts, the agent's answers, its
//! tool calls with a short summary each, tool errors and interruptions.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::text::{between, clip, strip, truthy};

/// What an event of a session is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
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
}

/// One event of a session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub role: Role,
    pub text: String,
    /// The tool's name, for a tool call; "" for the rest.
    #[serde(default)]
    pub tool: String,
}

/// One session, read from the agent's session file.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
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
}

impl Session {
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
}

/// A format of session files. The host reads the file and passes its bytes.
pub trait SessionSource {
    /// The session in `bytes`; `id` is the session's id, such as the file name without extension.
    /// Lines that cannot be read are left out.
    fn read(&self, id: &str, bytes: &[u8]) -> Session;
}

/// Claude Code's session files: `~/.claude/projects/*/<session id>.jsonl`.
#[derive(Clone, Copy, Debug, Default)]
pub struct ClaudeCode;

impl SessionSource for ClaudeCode {
    fn read(&self, id: &str, bytes: &[u8]) -> Session {
        let mut t = Session {
            id: id.to_owned(),
            ..Session::default()
        };
        for line in bytes.split_inclusive(|&b| b == b'\n') {
            let head = &line[..line.len().min(48)];
            if contains(head, b"\"api-request") || contains(head, b"\"file-history") {
                continue;
            }
            if let Ok(Value::Object(rec)) = serde_json::from_slice::<Value>(line) {
                read_line(&mut t, &rec);
            }
        }
        t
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

fn read_line(t: &mut Session, rec: &Map<String, Value>) {
    let kind = rec.get("type").and_then(Value::as_str).unwrap_or_default();
    if kind == "ai-title" {
        if let Some(title) = rec.get("aiTitle").and_then(Value::as_str)
            && !title.is_empty()
        {
            t.title = title.to_owned();
        }
        return;
    }
    let Some(msg) = rec.get("message").and_then(Value::as_object) else {
        return;
    };
    if truthy(rec.get("isSidechain")) {
        return;
    }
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
        "user" => read_user(t, rec, &blocks),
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
                        t.events
                            .push(event(Role::Tool, &tool_summary(b.get("input")), name));
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn read_user(t: &mut Session, rec: &Map<String, Value>, blocks: &[&Map<String, Value>]) {
    let origin = rec
        .get("origin")
        .and_then(Value::as_object)
        .and_then(|o| o.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or_default();
    for b in blocks {
        let kind = b.get("type").and_then(Value::as_str);
        if kind == Some("tool_result") {
            if truthy(b.get("is_error")) {
                t.events
                    .push(event(Role::Error, &block_text(b.get("content")), ""));
            }
            continue;
        }
        if kind != Some("text") || truthy(rec.get("isMeta")) || truthy(rec.get("isCompactSummary"))
        {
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
        .map(|v| clip(v, 200))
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
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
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

        let s = ClaudeCode.read("abc", file.as_bytes());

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
}
