//! The content of a line of a session, for the search and the preview of
//! the review: what the person typed and what Claude answered, each text
//! with who wrote it.
//!
//! Nothing else is content:
//!
//! - The record of each line: the folder (`cwd`), the branch, ids, the
//!   version, the model, the usage. They are the same on every line, so a
//!   search in them finds every session (the name of the person is in the
//!   folder).
//! - What Claude Code writes into a turn of the person: system reminders,
//!   notices of the IDE, the output of commands and hooks, the summary of a
//!   compacted conversation.
//! - Tool calls and their results, attachments, the thinking of Claude,
//!   titles and summaries, and the lines of subagents.

use serde_json::Value;

/// A prompt of the person.
pub(crate) const YOU: &str = "You";
/// An answer of Claude.
pub(crate) const CLAUDE: &str = "Claude";

/// The tags of what Claude Code writes into a turn of the person: the
/// block of each tag, with its text, is no content.
const INSERTED_TAGS: [&str; 16] = [
    "system-reminder",
    "ide_opened_file",
    "ide_selection",
    "ide_diagnostics",
    "command-name",
    "command-message",
    "command-args",
    "command-contents",
    "local-command-stdout",
    "local-command-stderr",
    "local-command-caveat",
    "bash-stdout",
    "bash-stderr",
    "user-prompt-submit-hook",
    "task-notification",
    "pasted_content_meta",
];

/// The texts of a line with who wrote each: none for a line that is not
/// a message of the person or an answer of Claude.
pub(crate) fn texts(line: &str) -> Vec<(String, String)> {
    let Ok(Value::Object(fields)) = serde_json::from_str::<Value>(line.trim()) else {
        return Vec::new();
    };
    let flag = |name: &str| fields.get(name).and_then(Value::as_bool) == Some(true);
    if flag("isSidechain") || flag("isMeta") || flag("isCompactSummary") {
        return Vec::new();
    }
    let Some(message) = fields.get("message") else {
        return Vec::new();
    };
    let (who, own): (&str, fn(&str) -> String) = match fields.get("type").and_then(Value::as_str) {
        Some("user") => (YOU, without_inserted),
        // An answer that Claude Code made up, such as an error of the
        // API, is not Claude's.
        Some("assistant")
            if message.get("model").and_then(Value::as_str) != Some("<synthetic>") =>
        {
            (CLAUDE, |text: &str| text.to_owned())
        }
        _ => return Vec::new(),
    };
    let parts: Vec<&str> = match message.get("content") {
        Some(Value::String(text)) => vec![text],
        // The text parts only: no tool call, tool result, image or thinking.
        Some(Value::Array(parts)) => parts
            .iter()
            .filter(|part| part.get("type").and_then(Value::as_str) == Some("text"))
            .filter_map(|part| part.get("text").and_then(Value::as_str))
            .collect(),
        _ => Vec::new(),
    };
    parts
        .into_iter()
        .map(own)
        .filter(|text| !text.trim().is_empty())
        .map(|text| (who.to_owned(), text))
        .collect()
}

/// The text of the person without the blocks that Claude Code wrote into
/// it.
fn without_inserted(text: &str) -> String {
    let mut text = text.to_owned();
    for tag in INSERTED_TAGS {
        let (open, close) = (format!("<{tag}"), format!("</{tag}>"));
        while let Some(start) = text.find(&open) {
            let end = text[start..]
                .find(&close)
                .map_or(text.len(), |at| start + at + close.len());
            text.replace_range(start..end, "");
        }
    }
    text.trim().to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds_and_texts(line: Value) -> Vec<(String, String)> {
        texts(&line.to_string())
    }

    fn pairs(expected: &[(&str, &str)]) -> Vec<(String, String)> {
        expected
            .iter()
            .map(|(kind, text)| ((*kind).to_owned(), (*text).to_owned()))
            .collect()
    }

    #[test]
    fn the_record_of_a_line_is_not_content() {
        let line = serde_json::json!({
            "type": "user", "cwd": "C:\\Users\\mark\\work", "sessionId": "s1", "uuid": "u1",
            "gitBranch": "mark/feature", "version": "2.1.0", "slug": "mark-s-work",
            "message": {"role": "user", "content": "Fix the build"},
        });
        assert_eq!(kinds_and_texts(line), pairs(&[("You", "Fix the build")]));
    }

    #[test]
    fn an_answer_is_its_text_without_thinking_or_tool_calls() {
        let line = serde_json::json!({
            "type": "assistant",
            "message": {"id": "msg_1", "model": "m", "role": "assistant", "usage": {"input_tokens": 1},
                "content": [
                    {"type": "thinking", "thinking": "Plan", "signature": "c2ln"},
                    {"type": "text", "text": "Done"},
                    {"type": "tool_use", "id": "toolu_1", "name": "Bash", "input": {"command": "ls"}},
                ]},
        });
        assert_eq!(kinds_and_texts(line), pairs(&[("Claude", "Done")]));
    }

    #[test]
    fn what_claude_code_writes_into_a_turn_is_not_content() {
        let typed = serde_json::json!({
            "type": "user",
            "message": {"role": "user", "content": [
                {"type": "text", "text": "<ide_opened_file>The user opened C:\\Users\\mark\\a.rs</ide_opened_file>"},
                {"type": "text", "text": "Fix the login\n<system-reminder>The user's email is mark@example.com</system-reminder>"},
            ]},
        });
        assert_eq!(kinds_and_texts(typed), pairs(&[("You", "Fix the login")]));
        let not_content = [
            // A tool result, with what the tool gave.
            serde_json::json!({"type": "user", "toolUseResult": {"stdout": "mark"},
                "message": {"role": "user", "content": [
                    {"type": "tool_result", "tool_use_id": "toolu_1", "content": "mark"}]}}),
            serde_json::json!({"type": "attachment", "attachment": {"type": "skill_listing", "content": "mark"}}),
            serde_json::json!({"type": "user", "isMeta": true,
                "message": {"role": "user", "content": "Caveat: mark"}}),
            serde_json::json!({"type": "user", "isCompactSummary": true,
                "message": {"role": "user", "content": "Summary: mark"}}),
            serde_json::json!({"type": "user",
                "message": {"role": "user", "content": "<command-name>/mark</command-name><command-args></command-args>"}}),
            serde_json::json!({"type": "assistant", "isSidechain": true,
                "message": {"role": "assistant", "content": [{"type": "text", "text": "mark"}]}}),
            serde_json::json!({"type": "assistant",
                "message": {"model": "<synthetic>", "role": "assistant", "content": [{"type": "text", "text": "API Error: mark"}]}}),
            serde_json::json!({"type": "summary", "summary": "mark", "leafUuid": "u1"}),
            serde_json::json!({"type": "ai-title", "aiTitle": "mark"}),
            serde_json::json!({"type": "last-prompt", "lastPrompt": "mark"}),
        ];
        for line in not_content {
            assert_eq!(kinds_and_texts(line.clone()), [], "{line}");
        }
    }

    #[test]
    fn a_line_that_is_not_json_has_no_content() {
        assert!(texts("plain text of a tool result").is_empty());
    }
}
