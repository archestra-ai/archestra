//! Small string and JSON helpers that behave as their Python counterparts in the prototype:
//! lengths and cuts count characters, whitespace is Python's.

use serde::Serialize;
use serde_json::{Map, Value};

/// `s` cut to `n` characters, with "…" when it was cut.
pub(crate) fn clip(s: &str, n: usize) -> String {
    match s.char_indices().nth(n) {
        None => s.to_owned(),
        Some((at, _)) => format!("{}…", &s[..at]),
    }
}

/// The first `n` characters of `s`.
pub(crate) fn head(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        None => s,
        Some((at, _)) => &s[..at],
    }
}

/// Python's `str.isspace` for one character.
pub(crate) fn is_space(c: char) -> bool {
    c.is_whitespace() || ('\u{1c}'..='\u{1f}').contains(&c)
}

/// Python's `str.strip()`.
pub(crate) fn strip(s: &str) -> &str {
    s.trim_matches(is_space)
}

/// The words of `s` joined by one space: Python's `" ".join(s.split())`.
pub(crate) fn flat(s: &str) -> String {
    s.split(is_space)
        .filter(|w| !w.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The text between the first `a` and the next `b`; the rest when there is no `b`, "" when no `a`.
pub(crate) fn between<'a>(s: &'a str, a: &str, b: &str) -> &'a str {
    let Some(i) = s.find(a) else {
        return "";
    };
    let s = &s[i + a.len()..];
    match s.find(b) {
        None => s,
        Some(j) => &s[..j],
    }
}

/// A field of a model's answer as text: lines of a list joined, stripped; "" for anything else.
pub(crate) fn text_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => strip(s).to_owned(),
        Some(Value::Array(items)) => {
            strip(&items.iter().map(python_str).collect::<Vec<_>>().join("\n")).to_owned()
        }
        _ => String::new(),
    }
}

/// Python's truth of a JSON value.
pub(crate) fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|x| x != 0.0),
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Array(a)) => !a.is_empty(),
        Some(Value::Object(o)) => !o.is_empty(),
    }
}

/// A string field of an answer as it is, or "".
pub(crate) fn raw_str(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or_default().to_owned()
}

/// The strings of a list field of an answer, each once, in order.
pub(crate) fn str_list(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in v.and_then(Value::as_array).into_iter().flatten() {
        if let Some(s) = item.as_str()
            && !out.iter().any(|x| x == s)
        {
            out.push(s.to_owned());
        }
    }
    out
}

/// The objects of a list field of an answer.
pub(crate) fn objects(v: Option<&Value>) -> impl Iterator<Item = &Map<String, Value>> {
    v.and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_object)
}

/// The JSON object of a model's answer: from its first `{` to its last `}`. A `\u0000` escape
/// is dropped: it carries no text, and no store the answer reaches (`jsonb`) takes a NUL.
pub(crate) fn json_object(answer: &str) -> Option<Map<String, Value>> {
    let a = answer.find('{')?;
    let b = answer.rfind('}')?;
    if a >= b {
        return None;
    }
    match serde_json::from_str(&answer[a..=b]) {
        Ok(Value::Object(map)) => match without_nul(Value::Object(map)) {
            Value::Object(map) => Some(map),
            _ => None,
        },
        _ => None,
    }
}

fn without_nul(value: Value) -> Value {
    match value {
        Value::String(s) if s.contains('\0') => Value::String(s.replace('\0', "")),
        Value::Array(items) => Value::Array(items.into_iter().map(without_nul).collect()),
        Value::Object(map) => Value::Object(
            map.into_iter()
                .map(|(k, v)| (k.replace('\0', ""), without_nul(v)))
                .collect(),
        ),
        other => other,
    }
}

/// `listing`, or `none` in its place when it is empty.
pub(crate) fn or_none(listing: String, none: &str) -> String {
    match listing.is_empty() {
        true => none.to_owned(),
        false => listing,
    }
}

/// The bare name serde gives a unit variant, such as `skill_edit`: hashes and rendered text spell
/// a kind as the wire does. A unit variant always serializes to a string, so this is never "".
pub(crate) fn variant_name(value: &impl Serialize) -> String {
    match serde_json::to_value(value) {
        Ok(Value::String(name)) => name,
        _ => String::new(),
    }
}

/// `value` as Python's `json.dumps(value, ensure_ascii=False)` writes it.
pub(crate) fn python_json(value: &impl Serialize) -> String {
    let mut out = Vec::new();
    let mut serializer = serde_json::Serializer::with_formatter(&mut out, PythonFormatter);
    if value.serialize(&mut serializer).is_err() {
        return String::new();
    }
    String::from_utf8(out).unwrap_or_default()
}

/// Python's `str()` of a JSON value.
fn python_str(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Bool(true) => "True".to_owned(),
        Value::Bool(false) => "False".to_owned(),
        Value::Null => "None".to_owned(),
        other => other.to_string(),
    }
}

/// The separators of Python's `json.dumps`: ", " and ": ".
struct PythonFormatter;

impl serde_json::ser::Formatter for PythonFormatter {
    fn begin_array_value<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> std::io::Result<()> {
        if first {
            Ok(())
        } else {
            writer.write_all(b", ")
        }
    }

    fn begin_object_key<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
        first: bool,
    ) -> std::io::Result<()> {
        if first {
            Ok(())
        } else {
            writer.write_all(b", ")
        }
    }

    fn begin_object_value<W: ?Sized + std::io::Write>(
        &mut self,
        writer: &mut W,
    ) -> std::io::Result<()> {
        writer.write_all(b": ")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_answer_object_keeps_no_nul_and_no_lone_surrogate() {
        let answer = r#"Sure: {"te\u0000xt": ["a\u0000b", {"c": "\u0000"}]} done"#;
        let parsed = json_object(answer).map(Value::Object);
        assert_eq!(parsed, Some(serde_json::json!({"text": ["ab", {"c": ""}]})));
        // No UTF-8 text holds half a surrogate pair: such an answer is asked again.
        assert_eq!(json_object(r#"{"text": "\ud800"}"#), None);
    }
}
