//! The content of a line of a session, for the search and the preview of
//! the review: what the person and Claude said and did (prompts, answers,
//! thinking, tool calls and their results, attachments, titles), each text
//! with what it is.
//!
//! Every line of a transcript also carries a record of where and how it was
//! written: the folder (`cwd`), the branch, ids, the version, the model, the
//! usage. They are the same on every line, so a search in them finds every
//! session (the name of the person is in the folder): they are left out.

use serde_json::{Map, Value};

/// A prompt of the person.
pub(crate) const YOU: &str = "You";
/// An answer of Claude.
pub(crate) const CLAUDE: &str = "Claude";

/// The fields of a line with content, and what they are when the field
/// does not say more.
const CONTENT_FIELDS: [(&str, &str); 9] = [
    ("message", ""),
    ("toolUseResult", "Tool result"),
    ("attachment", "Attachment"),
    ("content", "Note"),
    ("summary", "Summary"),
    ("lastPrompt", YOU),
    ("aiTitle", "Title"),
    ("customTitle", "Title"),
    ("wakeupText", "Note"),
];

/// Keys of the record inside the content: ids, types, hashes, signatures.
const RECORD_KEYS: [&str; 11] = [
    "id",
    "type",
    "uuid",
    "signature",
    "hash",
    "cwd",
    "sessionId",
    "session_id",
    "tool_use_id",
    "cache_control",
    "caller",
];

/// The texts of a line with what each is: `None` when the line is not JSON
/// (a file of a tool result is plain text).
pub(crate) fn texts(line: &str) -> Option<Vec<(String, String)>> {
    let value: Value = serde_json::from_str(line.trim()).ok()?;
    let Value::Object(fields) = &value else {
        return Some(Vec::new());
    };
    let role = match fields.get("type").and_then(Value::as_str) {
        Some("user") => YOU,
        Some("assistant") => CLAUDE,
        _ => "",
    };
    let mut out = Vec::new();
    for (field, kind) in CONTENT_FIELDS {
        let Some(value) = fields.get(field) else {
            continue;
        };
        match field {
            "message" => message(value, role, &mut out),
            _ => strings(value, kind, &mut out),
        }
    }
    Some(out)
}

/// The content of a message: its text, or its parts.
fn message(message: &Value, role: &str, out: &mut Vec<(String, String)>) {
    let role = if role.is_empty() { "Message" } else { role };
    match message.get("content") {
        Some(Value::String(text)) => out.push((role.to_owned(), text.clone())),
        Some(Value::Array(parts)) => {
            for part in parts {
                let Value::Object(part) = part else {
                    continue;
                };
                part_texts(part, role, out);
            }
        }
        _ => {}
    }
}

fn part_texts(part: &Map<String, Value>, role: &str, out: &mut Vec<(String, String)>) {
    match part.get("type").and_then(Value::as_str) {
        Some("text") => strings(part.get("text").unwrap_or(&Value::Null), role, out),
        Some("thinking") => strings(
            part.get("thinking").unwrap_or(&Value::Null),
            &format!("{CLAUDE}, thinking"),
            out,
        ),
        Some("tool_use") => {
            let name = part.get("name").and_then(Value::as_str).unwrap_or("tool");
            strings(
                part.get("input").unwrap_or(&Value::Null),
                &format!("Tool call · {name}"),
                out,
            );
        }
        Some("tool_result") => strings(
            part.get("content").unwrap_or(&Value::Null),
            "Tool result",
            out,
        ),
        _ => {
            let value = Value::Object(part.clone());
            strings(&value, role, out);
        }
    }
}

/// Every string of a value, but those of the record.
fn strings(value: &Value, kind: &str, out: &mut Vec<(String, String)>) {
    match value {
        Value::String(text) => out.push((kind.to_owned(), text.clone())),
        Value::Array(items) => {
            for item in items {
                strings(item, kind, out);
            }
        }
        Value::Object(fields) => {
            for (key, item) in fields {
                if !is_record_key(key) {
                    strings(item, kind, out);
                }
            }
        }
        Value::Number(_) | Value::Bool(_) | Value::Null => {}
    }
}

fn is_record_key(key: &str) -> bool {
    RECORD_KEYS.contains(&key)
        || key.ends_with("Uuid")
        || key.ends_with("UUID")
        || key.ends_with("Id")
        || key.ends_with("_id")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds_and_texts(line: Value) -> Vec<(String, String)> {
        texts(&line.to_string()).unwrap()
    }

    #[test]
    fn the_record_of_a_line_is_not_content() {
        let line = serde_json::json!({
            "type": "user", "cwd": "C:\\Users\\mark\\work", "sessionId": "s1", "uuid": "u1",
            "gitBranch": "mark/feature", "version": "2.1.0", "slug": "mark-s-work",
            "message": {"role": "user", "content": "Fix the build"},
        });
        assert_eq!(
            kinds_and_texts(line),
            [("You".to_owned(), "Fix the build".to_owned())]
        );
    }

    #[test]
    fn the_parts_of_a_message_say_what_they_are() {
        let line = serde_json::json!({
            "type": "assistant",
            "message": {"id": "msg_1", "model": "m", "role": "assistant", "usage": {"input_tokens": 1},
                "content": [
                    {"type": "thinking", "thinking": "Plan", "signature": "c2ln"},
                    {"type": "text", "text": "Done"},
                    {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "ls", "description": "List"}},
                ]},
        });
        let got = kinds_and_texts(line);
        let expected = [
            ("Claude, thinking", "Plan"),
            ("Claude", "Done"),
            ("Tool call · Bash", "ls"),
            ("Tool call · Bash", "List"),
        ];
        assert_eq!(
            got,
            expected
                .iter()
                .map(|(kind, text)| ((*kind).to_owned(), (*text).to_owned()))
                .collect::<Vec<_>>()
        );
    }

    #[test]
    fn tool_results_and_attachments_are_content_without_their_ids() {
        let line = serde_json::json!({
            "type": "user", "sourceToolAssistantUUID": "a1",
            "message": {"role": "user", "content": [
                {"type": "tool_result", "tool_use_id": "toolu_1", "content": [{"type": "text", "text": "out"}]},
            ]},
            "toolUseResult": {"stdout": "out", "interrupted": false},
            "attachment": {"type": "mcp", "needsAuthMcpServers": ["archestra_staging"]},
        });
        let got = kinds_and_texts(line);
        let kinds: Vec<&str> = got.iter().map(|(kind, _)| kind.as_str()).collect();
        assert_eq!(kinds, ["Tool result", "Tool result", "Attachment"]);
        assert_eq!(got[2].1, "archestra_staging");
    }

    #[test]
    fn a_line_that_is_not_json_has_no_parsed_content() {
        assert!(texts("plain text of a tool result").is_none());
    }
}
