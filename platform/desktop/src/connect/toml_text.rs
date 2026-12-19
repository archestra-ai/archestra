//! A TOML editor that keeps the text of a file (Codex's `config.toml`): an
//! edit changes the key it is about, and the comments, the order and the
//! layout of everything else stay.
//!
//! A plan names TOML keys the way it names JSON keys: a key path, and a
//! value as JSON. A JSON object is a table, written as `[a.b]`; an object
//! whose members are all objects is a table with no header of its own, so
//! that `{"tools": {"x": {...}}}` gives `[a.b.tools.x]` and no empty
//! `[a.b.tools]`. A missing parent table is made with no header either.
//!
//! Each edit is checked: the new text is parsed again and must hold the
//! value at the key. An edit that fails this check gives no text to write.

use serde_json::{Map, Number, Value as Json};
use thiserror::Error;
use toml_edit::{Array, DocumentMut, InlineTable, Item, Table, TableLike, Value};

/// Why an edit of a TOML file was not made.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum TomlError {
    #[error("it is not valid TOML ({0})")]
    Invalid(String),
    #[error("`{0}` in it is not a table")]
    ParentNotATable(String),
    #[error("the value for `{0}` cannot be written as TOML")]
    NotToml(String),
    #[error("an edit of it did not give the expected result, so it was left as it was")]
    Mismatch,
}

/// The text of a TOML file and its meaning.
#[derive(Debug, Clone)]
pub struct TomlDoc {
    doc: DocumentMut,
    /// The text read: an edit that changes nothing writes nothing.
    text: String,
}

impl TomlDoc {
    /// Reads the bytes of a file. Empty or blank text is an empty document.
    pub fn parse(bytes: &[u8]) -> Result<Self, TomlError> {
        let text = std::str::from_utf8(bytes)
            .map_err(|_| TomlError::Invalid("it is not UTF-8 text".to_owned()))?;
        let body = text.strip_prefix('\u{feff}').unwrap_or(text);
        let doc = body
            .parse::<DocumentMut>()
            .map_err(|error| TomlError::Invalid(error.message().to_owned()))?;
        Ok(Self {
            doc,
            text: text.to_owned(),
        })
    }

    /// The document of a missing file.
    pub fn empty() -> Self {
        Self {
            doc: DocumentMut::new(),
            text: String::new(),
        }
    }

    /// The text as it would be written now.
    pub fn text(&self) -> String {
        self.doc.to_string()
    }

    /// `true` when an edit changed the text.
    pub fn changed(&self) -> bool {
        self.text() != self.text
    }

    /// `true` when the document holds no key.
    pub fn is_empty(&self) -> bool {
        self.doc.as_table().is_empty()
    }

    /// The whole document as JSON: for the `anyKey` removals.
    pub fn value(&self) -> Json {
        table_json(self.doc.as_table())
    }

    /// The value at a key path, as JSON.
    pub fn get(&self, at: &[String]) -> Option<Json> {
        lookup(self.doc.as_item(), at).and_then(item_json)
    }

    /// The number of parents of `at` that are missing: the ones a set makes.
    pub fn missing_parents(&self, at: &[String]) -> usize {
        let parents = at.len().saturating_sub(1);
        (0..parents)
            .find(|&depth| lookup(self.doc.as_item(), &at[..=depth]).is_none())
            .map_or(0, |depth| parents - depth)
    }

    /// Sets the value at a key path. Missing parent tables are made; a
    /// parent that is not a table is an error.
    pub fn set(&self, at: &[String], value: &Json) -> Result<Self, TomlError> {
        let (last, parents) = at
            .split_last()
            .ok_or_else(|| TomlError::NotToml(String::new()))?;
        let mut next = self.clone();
        let table = parent_mut(next.doc.as_table_mut(), parents, true)?
            .ok_or_else(|| TomlError::ParentNotATable(parents.join(".")))?;
        let mut item = to_item(value).ok_or_else(|| TomlError::NotToml(at.join(".")))?;
        // A value keeps the comments around the one it replaces; a table
        // keeps its place in the file.
        match (table.get(last), &mut item) {
            (Some(Item::Value(old)), Item::Value(new)) => {
                *new.decor_mut() = old.decor().clone();
            }
            (Some(Item::Table(old)), Item::Table(new)) => {
                *new.decor_mut() = old.decor().clone();
                // The marker of an earlier installer's block goes; the
                // user's lines above it stay.
                if let Some(prefix) = old.decor().prefix().and_then(|raw| raw.as_str())
                    && let Some(kept) = above_marker(prefix)
                {
                    new.decor_mut().set_prefix(kept);
                }
                if let Some(position) = old.position() {
                    new.set_position(Some(position));
                }
            }
            _ => {}
        }
        table.insert(last, item);
        next.without_orphan_markers()?.checked(at, Some(value))
    }

    /// Removes the key at a key path. A missing key or parent is no change.
    pub fn remove(&self, at: &[String]) -> Result<Self, TomlError> {
        self.remove_all(std::slice::from_ref(&at.to_vec()))
    }

    /// Removes the keys at all these key paths.
    pub fn remove_all(&self, paths: &[Vec<String>]) -> Result<Self, TomlError> {
        let mut next = self.clone();
        for at in paths {
            let Some((last, parents)) = at.split_last() else {
                continue;
            };
            let before = next.text();
            if let Ok(Some(table)) = parent_mut(next.doc.as_table_mut(), parents, false) {
                table.remove(last);
            }
            // A key that an earlier installer wrote under its start marker
            // took the user's lines above the marker with it: they come
            // back where the key was.
            if before.contains(START_MARKER)
                && let Some(text) = keep_lines_above_marker(&before, &next.text())
            {
                let read = std::mem::take(&mut next.text);
                next = Self::parse(text.as_bytes()).map_err(|_| TomlError::Mismatch)?;
                next.text = read;
            }
        }
        let next = next.without_orphan_markers()?;
        for at in paths {
            if next.reparsed()?.get(at).is_some() {
                return Err(TomlError::Mismatch);
            }
        }
        Ok(next)
    }

    /// Removes the tables at these key paths when they are empty, the
    /// deepest first.
    pub fn remove_empty_tables(&self, paths: &[Vec<String>]) -> Result<Self, TomlError> {
        let mut sorted: Vec<&Vec<String>> = paths.iter().collect();
        sorted.sort_by_key(|at| std::cmp::Reverse(at.len()));
        let mut next = self.clone();
        for at in sorted {
            if next
                .get(at)
                .is_some_and(|value| value.as_object().is_some_and(Map::is_empty))
            {
                next = next.remove(at)?;
            }
        }
        Ok(next)
    }

    /// The bytes to write.
    pub fn into_bytes(self) -> Vec<u8> {
        self.text().into_bytes()
    }

    /// The document with no end marker of an earlier installer's block
    /// whose start marker is gone.
    fn without_orphan_markers(self) -> Result<Self, TomlError> {
        let text = self.text();
        if !text.contains(END_MARKER) {
            return Ok(self);
        }
        let starts: Vec<&str> = text
            .lines()
            .filter_map(|line| marker_name(line, START_MARKER, " >>>"))
            .collect();
        let kept: String = text
            .split_inclusive('\n')
            .filter(|line| {
                marker_name(line, END_MARKER, " <<<").is_none_or(|name| starts.contains(&name))
            })
            .collect();
        if kept == text {
            return Ok(self);
        }
        // An end marker that closed the file leaves no blank lines behind.
        let last_was_marker = text
            .lines()
            .rev()
            .find(|line| !line.trim().is_empty())
            .is_some_and(|line| marker_name(line, END_MARKER, " <<<").is_some());
        let kept = if last_was_marker && !kept.trim().is_empty() {
            format!("{}\n", kept.trim_end())
        } else {
            kept
        };
        let mut next = Self::parse(kept.as_bytes()).map_err(|_| TomlError::Mismatch)?;
        next.text = self.text;
        Ok(next)
    }

    fn reparsed(&self) -> Result<Self, TomlError> {
        Self::parse(self.text().as_bytes()).map_err(|_| TomlError::Mismatch)
    }

    /// The document, when its text parses again and holds `value` at `at`.
    fn checked(self, at: &[String], value: Option<&Json>) -> Result<Self, TomlError> {
        let again = self.reparsed()?;
        if again.get(at).as_ref() != value {
            return Err(TomlError::Mismatch);
        }
        Ok(self)
    }
}

/// The start and end markers of a block that Archestra's earlier Codex
/// installer wrote (`# >>> archestra:<name> >>>`, `# <<< archestra:<name> <<<`).
const START_MARKER: &str = "# >>> archestra:";
const END_MARKER: &str = "# <<< archestra:";

/// The name of a marker line of this kind.
fn marker_name<'l>(line: &'l str, kind: &str, end: &str) -> Option<&'l str> {
    line.trim()
        .strip_prefix(kind)?
        .strip_suffix(end)
        .filter(|name| !name.is_empty())
}

/// The lines of a key's leading text above the first start marker, when it
/// has one.
fn above_marker(prefix: &str) -> Option<String> {
    let mut kept = String::new();
    for line in prefix.split_inclusive('\n') {
        if line.trim_start().starts_with(START_MARKER) {
            return Some(kept);
        }
        kept.push_str(line);
    }
    None
}

/// `after` is `before` with one piece of text taken out. When that piece
/// starts with lines above a start marker that hold a comment, those lines
/// go back where the piece was. `None`: nothing to put back.
fn keep_lines_above_marker(before: &str, after: &str) -> Option<String> {
    let gone = before.len().checked_sub(after.len())?;
    let same = before
        .bytes()
        .zip(after.bytes())
        .take_while(|(a, b)| a == b)
        .count();
    // The piece starts at the start of a line.
    let start = after.get(..same)?.rfind('\n').map_or(0, |index| index + 1);
    if before.get(start + gone..)? != after.get(start..)? {
        return None;
    }
    let kept = above_marker(before.get(start..start + gone)?)?;
    kept.lines()
        .any(|line| line.trim_start().starts_with('#'))
        .then(|| format!("{}{kept}{}", &after[..start], &after[start..]))
}

/// The item at a key path.
fn lookup<'a>(item: &'a Item, at: &[String]) -> Option<&'a Item> {
    at.iter().try_fold(item, |item, key| {
        let item = item.as_table_like()?.get(key)?;
        (!item.is_none()).then_some(item)
    })
}

/// The table that holds the last key of a key path. `make`: missing parents
/// are made as tables with no header. `Ok(None)`: a parent is missing.
fn parent_mut<'a>(
    table: &'a mut dyn TableLike,
    parents: &[String],
    make: bool,
) -> Result<Option<&'a mut dyn TableLike>, TomlError> {
    let Some((first, rest)) = parents.split_first() else {
        return Ok(Some(table));
    };
    if !table.contains_key(first) {
        if !make {
            return Ok(None);
        }
        let mut new = Table::new();
        new.set_implicit(true);
        table.insert(first, Item::Table(new));
    }
    let item = table
        .get_mut(first)
        .ok_or_else(|| TomlError::ParentNotATable(first.clone()))?;
    let inner = item
        .as_table_like_mut()
        .ok_or_else(|| TomlError::ParentNotATable(first.clone()))?;
    parent_mut(inner, rest, make).map_err(|error| match error {
        TomlError::ParentNotATable(inner) => TomlError::ParentNotATable(format!("{first}.{inner}")),
        other => other,
    })
}

/// The JSON of an item: a table is an object, a date is its text.
fn item_json(item: &Item) -> Option<Json> {
    match item {
        Item::None => None,
        Item::Value(value) => Some(value_json(value)),
        Item::Table(table) => Some(table_json(table)),
        Item::ArrayOfTables(tables) => Some(Json::Array(
            tables.iter().map(|table| table_json(table)).collect(),
        )),
    }
}

fn table_json(table: &dyn TableLike) -> Json {
    let mut object = Map::new();
    for (key, item) in table.iter() {
        if let Some(value) = item_json(item) {
            object.insert(key.to_owned(), value);
        }
    }
    Json::Object(object)
}

fn value_json(value: &Value) -> Json {
    match value {
        Value::String(text) => Json::String(text.value().clone()),
        Value::Integer(number) => Json::Number(Number::from(*number.value())),
        Value::Float(number) => Number::from_f64(*number.value()).map_or(Json::Null, Json::Number),
        Value::Boolean(flag) => Json::Bool(*flag.value()),
        Value::Datetime(date) => Json::String(date.value().to_string()),
        Value::Array(items) => Json::Array(items.iter().map(value_json).collect()),
        Value::InlineTable(table) => table_json(table),
    }
}

/// The item for a JSON value: an object is a table, objects inside a list
/// are inline tables. `None`: a `null`, which TOML cannot hold.
fn to_item(value: &Json) -> Option<Item> {
    match value {
        Json::Object(object) => {
            let mut table = Table::new();
            // A table of tables only: no header of its own.
            table.set_implicit(!object.is_empty() && object.values().all(Json::is_object));
            for (key, member) in by_key(object) {
                table.insert(key, to_item(member)?);
            }
            Some(Item::Table(table))
        }
        other => to_value(other).map(Item::Value),
    }
}

fn to_value(value: &Json) -> Option<Value> {
    Some(match value {
        Json::Null => return None,
        Json::Bool(flag) => Value::from(*flag),
        Json::Number(number) => match number.as_i64() {
            Some(integer) => Value::from(integer),
            None => Value::from(number.as_f64()?),
        },
        Json::String(text) => Value::from(text.as_str()),
        Json::Array(items) => {
            let mut array = Array::new();
            for item in items {
                array.push(to_value(item)?);
            }
            Value::Array(array)
        }
        Json::Object(object) => {
            let mut table = InlineTable::new();
            for (key, member) in by_key(object) {
                table.insert(key, to_value(member)?);
            }
            Value::InlineTable(table)
        }
    })
}

/// The members of a JSON object in the order of their keys. A crate of the
/// local app turns on serde_json's `preserve_order` on Unix, which keeps the
/// order they came in: the TOML that the program writes stays the same on
/// every system and as before.
fn by_key(object: &Map<String, Json>) -> Vec<(&String, &Json)> {
    let mut members: Vec<_> = object.iter().collect();
    members.sort_by(|(a, _), (b, _)| a.cmp(b));
    members
}

/// `true` when a file is edited as TOML: its name ends in `.toml`.
pub fn is_toml(file: &std::path::Path) -> bool {
    file.extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("toml"))
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn keys(at: &[&str]) -> Vec<String> {
        at.iter().map(|key| (*key).to_owned()).collect()
    }

    const CONFIG: &str = r#"# My Codex settings.
model = "gpt-5" # the default

[mcp_servers.notes]
command = "notes-server"

[profiles.fast]
model = "gpt-5-mini"
"#;

    #[test]
    fn a_set_keeps_the_rest_of_the_text() {
        let doc = TomlDoc::parse(CONFIG.as_bytes()).expect("parse");
        let doc = doc
            .set(
                &keys(&["mcp_servers", "gateway"]),
                &json!({
                    "url": "https://a.example/v1/mcp/x",
                    "required": true,
                    "tools": {"archestra__ask_user": {"approval_mode": "approve"}}
                }),
            )
            .expect("set");
        let doc = doc
            .set(&keys(&["model_provider"]), &json!("archestra"))
            .expect("set");
        assert_eq!(
            doc.text(),
            r#"# My Codex settings.
model = "gpt-5" # the default
model_provider = "archestra"

[mcp_servers.notes]
command = "notes-server"

[mcp_servers.gateway]
required = true
url = "https://a.example/v1/mcp/x"

[mcp_servers.gateway.tools.archestra__ask_user]
approval_mode = "approve"

[profiles.fast]
model = "gpt-5-mini"
"#
        );
        assert_eq!(
            doc.get(&keys(&["mcp_servers", "gateway", "required"])),
            Some(json!(true))
        );
        assert_eq!(doc.missing_parents(&keys(&["a", "b", "c"])), 2);
        assert_eq!(doc.missing_parents(&keys(&["mcp_servers", "x", "url"])), 1);
    }

    #[test]
    fn a_replaced_value_keeps_its_comment_and_a_table_its_place() {
        let doc = TomlDoc::parse(CONFIG.as_bytes()).expect("parse");
        let doc = doc.set(&keys(&["model"]), &json!("o3")).expect("set");
        assert!(doc.text().contains("model = \"o3\" # the default\n"));
        let doc = doc
            .set(
                &keys(&["mcp_servers", "notes"]),
                &json!({"command": "notes-2"}),
            )
            .expect("set");
        let text = doc.text();
        assert!(
            text.find("notes-2").expect("there") < text.find("[profiles.fast]").expect("there")
        );
    }

    #[test]
    fn a_removal_takes_a_table_with_its_sub_tables() {
        let doc = TomlDoc::parse(CONFIG.as_bytes()).expect("parse");
        let doc = doc
            .set(
                &keys(&["mcp_servers", "gateway"]),
                &json!({"url": "u", "tools": {"t": {"approval_mode": "approve"}}}),
            )
            .expect("set");
        let doc = doc
            .remove(&keys(&["mcp_servers", "gateway"]))
            .expect("remove");
        assert_eq!(doc.text(), CONFIG);
        assert!(!doc.changed());
        // A missing key is no change.
        assert_eq!(
            doc.remove(&keys(&["nothing", "here"]))
                .expect("remove")
                .text(),
            CONFIG
        );
    }

    #[test]
    fn empty_tables_go_and_a_missing_file_is_empty() {
        let doc = TomlDoc::empty()
            .set(&keys(&["a", "b", "c"]), &json!(1))
            .expect("set");
        assert_eq!(doc.text(), "[a.b]\nc = 1\n");
        let doc = doc.remove(&keys(&["a", "b", "c"])).expect("remove");
        let doc = doc
            .remove_empty_tables(&[keys(&["a"]), keys(&["a", "b"])])
            .expect("tidy");
        assert!(doc.is_empty());
        assert_eq!(doc.text(), "");
    }

    #[test]
    fn a_parent_that_is_no_table_and_bad_text_are_errors() {
        let doc = TomlDoc::parse(CONFIG.as_bytes()).expect("parse");
        assert_eq!(
            doc.set(&keys(&["model", "x"]), &json!(1)).err(),
            Some(TomlError::ParentNotATable("model".to_owned()))
        );
        assert!(doc.set(&keys(&["x"]), &Json::Null).is_err());
        assert!(TomlDoc::parse(b"[a\n").is_err());
        assert!(TomlDoc::parse(b"").expect("blank").is_empty());
    }

    #[test]
    fn an_earlier_installers_markers_go_and_the_users_lines_stay() {
        let text = r#"model = "gpt-5"

# Servers I use every day
# >>> archestra:codex-direct:root >>>
# original: web_search = "live"
web_search = "disabled"
# <<< archestra:codex-direct:root <<<
[mcp_servers.docs]
command = "docs-mcp"

# >>> archestra:proxy >>>
[model_providers.proxy]
name = "proxy"
# <<< archestra:proxy <<<
"#;
        let doc = TomlDoc::parse(text.as_bytes())
            .expect("parse")
            .remove_all(&[keys(&["web_search"]), keys(&["model_providers", "proxy"])])
            .expect("remove");
        assert_eq!(
            doc.text(),
            r#"model = "gpt-5"

# Servers I use every day
[mcp_servers.docs]
command = "docs-mcp"
"#
        );
        // A table set again keeps the user's lines and loses the marker.
        let doc = TomlDoc::parse(text.as_bytes())
            .expect("parse")
            .set(
                &keys(&["model_providers", "proxy"]),
                &json!({"name": "new"}),
            )
            .expect("set");
        assert!(!doc.text().contains("archestra:proxy"), "{}", doc.text());
        assert!(doc.text().contains("archestra:codex-direct:root <<<"));
    }

    #[test]
    fn values_read_back_as_json() {
        let doc = TomlDoc::parse(
            b"a = 1\nb = 1.5\nc = [\"x\", 2]\nd = { e = true }\nf = 1979-05-27\n[[g]]\nh = 1\n",
        )
        .expect("parse");
        assert_eq!(
            doc.value(),
            json!({
                "a": 1, "b": 1.5, "c": ["x", 2], "d": {"e": true},
                "f": "1979-05-27", "g": [{"h": 1}]
            })
        );
        assert!(is_toml(std::path::Path::new("/x/config.TOML")));
        assert!(!is_toml(std::path::Path::new("/x/settings.json")));
    }
}
