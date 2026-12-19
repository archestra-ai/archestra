//! A JSON editor that keeps the text of a file: an edit changes the bytes of
//! the member it is about and no others. Indentation, line ends, the order of
//! keys, a byte-order mark and the final newline (or its absence) stay.
//!
//! A new member copies the white space of its neighbours. An empty or
//! missing file becomes an object indented by two spaces, with a final
//! newline.
//!
//! Each edit is checked: the new text is parsed with `serde_json` and must
//! equal the same operation applied to the parsed original. An edit that
//! fails this check returns an error and gives no text to write.

mod parse;
mod style;

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::ops::Range;

use serde_json::{Map, Value};
use thiserror::Error;

use parse::{Item, Node};
use style::Style;

/// Why an edit of a JSON file was not made.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum JsonError {
    #[error("it is not valid JSON ({0})")]
    Invalid(String),
    #[error("it does not hold a JSON object at the top level")]
    NotAnObject,
    #[error("`{0}` in it is not a JSON object")]
    ParentNotAnObject(String),
    #[error("`{0}` in it is not a list")]
    NotAList(String),
    #[error("an edit of it did not give the expected result, so it was left as it was")]
    Mismatch,
}

/// The text of a JSON file and its meaning.
#[derive(Debug, Clone)]
pub struct Document {
    text: String,
    /// Where the JSON starts: after a byte-order mark.
    body: usize,
    /// `None`: the file is empty or blank, which counts as `{}`.
    root: Option<Node>,
    value: Value,
    style: Style,
}

impl Document {
    /// Reads the bytes of a file. Empty or blank text is the empty object.
    pub fn parse(bytes: &[u8]) -> Result<Self, JsonError> {
        let text = std::str::from_utf8(bytes)
            .map_err(|_| JsonError::Invalid("it is not UTF-8 text".to_owned()))?
            .to_owned();
        Self::from_text(text)
    }

    /// The document of a missing file.
    pub fn empty() -> Self {
        Self::from_text(String::new()).unwrap_or_else(|_| unreachable!("empty text is `{{}}`"))
    }

    fn from_text(text: String) -> Result<Self, JsonError> {
        let body = if text.starts_with('\u{feff}') { 3 } else { 0 };
        if text[body..].trim().is_empty() {
            let style = Style::detect(&text, None);
            return Ok(Self {
                text,
                body,
                root: None,
                value: Value::Object(Map::new()),
                style,
            });
        }
        let value: Value = serde_json::from_str(&text[body..])
            .map_err(|error| JsonError::Invalid(error.to_string()))?;
        if !value.is_object() {
            return Err(JsonError::NotAnObject);
        }
        let root = parse::parse_value(&text, body)?;
        let style = Style::detect(&text, Some(&root));
        Ok(Self {
            text,
            body,
            root: Some(root),
            value,
            style,
        })
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn into_bytes(self) -> Vec<u8> {
        self.text.into_bytes()
    }

    /// The parsed top-level object.
    pub fn value(&self) -> &Value {
        &self.value
    }

    /// The value at a key path. A key that appears twice is the last one.
    pub fn get(&self, at: &[String]) -> Option<&Value> {
        lookup(&self.value, at)
    }

    /// `true` when the file holds `{}` (or nothing).
    pub fn is_empty_object(&self) -> bool {
        self.value.as_object().is_some_and(Map::is_empty)
    }

    /// `true` when the text is empty or white space only (it counts as
    /// `{}`).
    pub fn is_blank(&self) -> bool {
        self.root.is_none()
    }

    /// The exact text of the value at a key path, as the file has it: an
    /// undo puts it back byte for byte, with its key order and its number
    /// text.
    pub fn text_at(&self, at: &[String]) -> Option<&str> {
        let node = self.node_at(at)?;
        Some(&self.text[node.start..node.end])
    }

    /// The place of the member at `at` among its siblings, so that a removed
    /// member can be put back where it was.
    pub fn position(&self, at: &[String]) -> Option<usize> {
        let (last, parents) = at.split_last()?;
        let parent = self.node_at(parents)?;
        let items = parent.items()?;
        items
            .iter()
            .rposition(|item| item.key.as_ref().is_some_and(|key| &key.text == last))
    }

    /// Sets the value at a key path. Missing parent objects are created; a
    /// parent that is not an object is an error. A new member goes after the
    /// last member of its object.
    pub fn set(&self, at: &[String], value: &Value) -> Result<Self, JsonError> {
        self.put(at, value, None, None)
    }

    /// As [`Self::set`], but a new member goes in at `index` among its
    /// siblings (or last, when there are fewer).
    pub fn set_at(&self, at: &[String], value: &Value, index: usize) -> Result<Self, JsonError> {
        self.put(at, value, None, Some(index))
    }

    /// As [`Self::set`], with `text` as the text of the value when it is
    /// given: the exact text the value had in the file before, so that it
    /// goes back byte for byte. A new member goes in at `index` when one is
    /// given. Where a parent object is missing too, the value is written in
    /// the file's style.
    pub fn put(
        &self,
        at: &[String],
        value: &Value,
        text: Option<&str>,
        index: Option<usize>,
    ) -> Result<Self, JsonError> {
        let mut expected = self.value.clone();
        reference_set(&mut expected, at, value)?;
        let Some((last, parents)) = at.split_last() else {
            return Err(JsonError::NotAnObject);
        };
        let text = match &self.root {
            None => {
                let mut text = self.text[..self.body].to_owned();
                text.push_str(&self.style.write(&nest(at, value), "", true));
                text.push_str(self.style.newline);
                text
            }
            Some(root) => {
                let mut node = root;
                let mut depth = 0;
                let splice = loop {
                    if depth == parents.len() {
                        break match node.member(last) {
                            Some(item) => {
                                let written = match text {
                                    Some(text) => text.to_owned(),
                                    None => {
                                        let indent =
                                            self.style.line_indent(&self.text, item.start());
                                        let multiline =
                                            self.text[node.start..node.end].contains('\n');
                                        self.style.write(value, &indent, multiline)
                                    }
                                };
                                (item.value.start..item.value.end, written)
                            }
                            None => self.insert(node, Some(last), value, index, text),
                        };
                    }
                    match node.member(&parents[depth]) {
                        Some(item) if item.value.is_object() => node = &item.value,
                        Some(_) => {
                            return Err(JsonError::ParentNotAnObject(parents[..=depth].join(".")));
                        }
                        None => {
                            break self.insert(
                                node,
                                Some(&parents[depth]),
                                &nest(&at[depth + 1..], value),
                                None,
                                None,
                            );
                        }
                    }
                    depth += 1;
                };
                splice_text(&self.text, splice)
            }
        };
        self.checked(text, &expected)
    }

    /// Removes the key at a key path, every time it appears. A missing key
    /// or parent is no change.
    pub fn remove(&self, at: &[String]) -> Result<Self, JsonError> {
        self.remove_all(std::slice::from_ref(&at.to_vec()))
    }

    /// Removes the keys at all these key paths in one edit: one parse of
    /// the text, the cuts made from the end, and one check. A file with many
    /// matches (`.claude.json` has one object per project) costs about as
    /// much as one removal.
    pub fn remove_all(&self, paths: &[Vec<String>]) -> Result<Self, JsonError> {
        let Some(root) = &self.root else {
            return Ok(self.clone());
        };
        // A path inside another path that goes is removed with it.
        let mut sorted: Vec<&Vec<String>> = paths.iter().filter(|at| !at.is_empty()).collect();
        sorted.sort();
        sorted.dedup();
        let mut chosen: HashSet<&[String]> = HashSet::new();
        for at in sorted {
            if !(1..at.len()).any(|depth| chosen.contains(&at[..depth])) {
                chosen.insert(at.as_slice());
            }
        }
        // The members to cut, by the object they are in.
        let mut cuts: BTreeMap<usize, (&Node, BTreeSet<usize>)> = BTreeMap::new();
        for at in &chosen {
            let Some((last, parents)) = at.split_last() else {
                continue;
            };
            let mut node = root;
            let mut found = true;
            for key in parents {
                match node.member(key) {
                    Some(item) => node = &item.value,
                    None => {
                        found = false;
                        break;
                    }
                }
            }
            if !found || !node.is_object() {
                continue;
            }
            let items = node.items().unwrap_or_default();
            let indices: Vec<usize> = items
                .iter()
                .enumerate()
                .filter(|(_, item)| item.key.as_ref().is_some_and(|key| &key.text == last))
                .map(|(index, _)| index)
                .collect();
            if !indices.is_empty() {
                cuts.entry(node.start)
                    .or_insert_with(|| (node, BTreeSet::new()))
                    .1
                    .extend(indices);
            }
        }
        if cuts.is_empty() {
            return Ok(self.clone());
        }
        let mut expected = self.value.clone();
        for at in &chosen {
            reference_remove(&mut expected, at);
        }
        let mut ranges: Vec<Range<usize>> = Vec::new();
        for (container, removed) in cuts.values() {
            ranges.extend(removals(container, removed));
        }
        ranges.sort_by_key(|range| range.start);
        let mut text = String::with_capacity(self.text.len());
        let mut from = 0;
        for range in ranges {
            text.push_str(&self.text[from..range.start]);
            from = range.end;
        }
        text.push_str(&self.text[from..]);
        self.checked(text, &expected)
    }

    /// Appends `value` to the list at `at`, which must exist.
    pub fn push(&self, at: &[String], value: &Value) -> Result<Self, JsonError> {
        self.insert_element(at, value, usize::MAX)
    }

    /// Puts `value` into the list at `at`, which must exist, at `index` (or
    /// last, when the list is shorter).
    pub fn insert_element(
        &self,
        at: &[String],
        value: &Value,
        index: usize,
    ) -> Result<Self, JsonError> {
        let mut expected = self.value.clone();
        match lookup_mut(&mut expected, at) {
            Some(Value::Array(items)) => items.insert(index.min(items.len()), value.clone()),
            _ => return Err(JsonError::NotAList(at.join("."))),
        }
        let node = self
            .node_at(at)
            .filter(|node| node.is_array())
            .ok_or_else(|| JsonError::NotAList(at.join(".")))?;
        let splice = self.insert(node, None, value, Some(index), None);
        self.checked(splice_text(&self.text, splice), &expected)
    }

    /// Removes every element of the list at `at` that equals `value`.
    pub fn remove_equal(&self, at: &[String], value: &Value) -> Result<Self, JsonError> {
        let mut expected = self.value.clone();
        match lookup_mut(&mut expected, at) {
            Some(Value::Array(items)) => items.retain(|item| item != value),
            _ => return Err(JsonError::NotAList(at.join("."))),
        }
        let mut current = self.clone();
        loop {
            let Some(node) = current.node_at(at).filter(|node| node.is_array()) else {
                return Err(JsonError::NotAList(at.join(".")));
            };
            let items = node.items().unwrap_or_default();
            let found = items.iter().rposition(|item| {
                serde_json::from_str::<Value>(&current.text[item.value.start..item.value.end])
                    .is_ok_and(|element| &element == value)
            });
            let Some(index) = found else { break };
            let splice = removal(node, index);
            current = Self::from_text(splice_text(&current.text, splice))?;
        }
        self.checked(current.text, &expected)
    }

    /// The new document, when its text means `expected`.
    fn checked(&self, text: String, expected: &Value) -> Result<Self, JsonError> {
        let document = Self::from_text(text).map_err(|_| JsonError::Mismatch)?;
        if &document.value != expected {
            return Err(JsonError::Mismatch);
        }
        Ok(document)
    }

    fn node_at(&self, at: &[String]) -> Option<&Node> {
        let mut node = self.root.as_ref()?;
        for key in at {
            node = &node.member(key)?.value;
        }
        Some(node)
    }

    /// The splice that adds a member (with `key`) or an element to a
    /// container, at `index` or last. `text`: the exact text of the value,
    /// else it is written in the file's style.
    fn insert(
        &self,
        container: &Node,
        key: Option<&str>,
        value: &Value,
        index: Option<usize>,
        text: Option<&str>,
    ) -> (Range<usize>, String) {
        let items = container.items().unwrap_or_default();
        let key_text = key.map(|key| serde_json::to_string(key).unwrap_or_default());
        let colon = items
            .iter()
            .find_map(|item| {
                let key = item.key.as_ref()?;
                Some(self.text[key.end..item.value.start].to_owned())
            })
            .unwrap_or_else(|| self.style.colon.clone());
        let entry = |indent: &str, multiline: bool| {
            let mut entry = String::new();
            if let Some(key_text) = &key_text {
                entry.push_str(key_text);
                entry.push_str(&colon);
            }
            match text {
                Some(text) => entry.push_str(text),
                None => entry.push_str(&self.style.write(value, indent, multiline)),
            }
            entry
        };
        if items.is_empty() {
            let inner = if self.style.multiline {
                let line_indent = self.style.line_indent(&self.text, container.start);
                let child = format!("{line_indent}{}", self.style.unit);
                format!(
                    "{nl}{child}{entry}{nl}{line_indent}",
                    nl = self.style.newline,
                    entry = entry(&child, true)
                )
            } else {
                entry("", false)
            };
            return (container.start + 1..container.end - 1, inner);
        }
        let count = items.len();
        // The white space that follows a comma between two items.
        let after_comma = if count >= 2 {
            self.gap(container, items, 1).to_owned()
        } else {
            let first = self.gap(container, items, 0);
            if first.contains('\n') {
                first.to_owned()
            } else {
                self.style.comma_space.clone()
            }
        };
        let place = index.unwrap_or(count).min(count);
        if place == count {
            let gap = if count >= 2 {
                self.gap(container, items, count - 1).to_owned()
            } else {
                after_comma
            };
            let indent = style::after_last_newline(&gap).to_owned();
            let text = format!(",{gap}{}", entry(&indent, gap.contains('\n')));
            let at = items[count - 1].value.end;
            (at..at, text)
        } else {
            let gap = self.gap(container, items, place);
            let indent = style::after_last_newline(gap).to_owned();
            let multiline = gap.contains('\n') || after_comma.contains('\n');
            let text = format!("{},{after_comma}", entry(&indent, multiline));
            let at = items[place].start();
            (at..at, text)
        }
    }

    /// The white space before item `index`: after the opening bracket or
    /// after the comma before it.
    fn gap<'a>(&'a self, container: &Node, items: &[Item], index: usize) -> &'a str {
        let from = if index == 0 {
            container.start + 1
        } else {
            items[index - 1]
                .comma
                .map_or(container.start + 1, |comma| comma + 1)
        };
        &self.text[from..items[index].start()]
    }
}

/// The splice that removes item `index` of a container, with its comma and
/// the white space before the next item.
fn removal(container: &Node, index: usize) -> (Range<usize>, String) {
    let items = container.items().unwrap_or_default();
    let range = if items.len() == 1 {
        container.start + 1..container.end - 1
    } else if index + 1 < items.len() {
        items[index].start()..items[index + 1].start()
    } else {
        items[index - 1].value.end..items[index].value.end
    };
    (range, String::new())
}

/// The ranges that remove the items `removed` (by index) of a container in
/// one go, with their commas: each run of neighbours goes as one range, so
/// that the ranges never overlap. The result is the same as removing the
/// items one by one.
fn removals(container: &Node, removed: &BTreeSet<usize>) -> Vec<Range<usize>> {
    let items = container.items().unwrap_or_default();
    if removed.len() >= items.len() {
        // Everything inside the brackets goes.
        let inside = container.start + 1..container.end - 1;
        return vec![inside];
    }
    let mut ranges = Vec::new();
    let mut index = 0;
    while index < items.len() {
        if !removed.contains(&index) {
            index += 1;
            continue;
        }
        let first = index;
        while index + 1 < items.len() && removed.contains(&(index + 1)) {
            index += 1;
        }
        let last = index;
        ranges.push(if last + 1 < items.len() {
            // Up to the next item that stays.
            items[first].start()..items[last + 1].start()
        } else {
            // The run ends the container: from the end of the item before.
            items[first - 1].value.end..items[last].value.end
        });
        index += 1;
    }
    ranges
}

fn splice_text(text: &str, (range, replacement): (Range<usize>, String)) -> String {
    let mut out = String::with_capacity(text.len() + replacement.len());
    out.push_str(&text[..range.start]);
    out.push_str(&replacement);
    out.push_str(&text[range.end..]);
    out
}

/// `value` inside objects named by `keys`: `nest(["a", "b"], 1)` is
/// `{"a": {"b": 1}}`. No keys: `value` itself.
fn nest(keys: &[String], value: &Value) -> Value {
    keys.iter().rev().fold(value.clone(), |inner, key| {
        let mut object = Map::new();
        object.insert(key.clone(), inner);
        Value::Object(object)
    })
}

/// The value at a key path of a parsed value.
pub fn lookup<'a>(value: &'a Value, at: &[String]) -> Option<&'a Value> {
    at.iter()
        .try_fold(value, |node, key| node.as_object()?.get(key))
}

fn lookup_mut<'a>(value: &'a mut Value, at: &[String]) -> Option<&'a mut Value> {
    at.iter()
        .try_fold(value, |node, key| node.as_object_mut()?.get_mut(key))
}

/// The number of parents of `at` that are missing: the ones a set creates.
pub fn missing_parents(value: &Value, at: &[String]) -> usize {
    let parents = at.len().saturating_sub(1);
    (0..parents)
        .find(|&depth| lookup(value, &at[..=depth]).is_none())
        .map_or(0, |depth| parents - depth)
}

fn reference_set(root: &mut Value, at: &[String], value: &Value) -> Result<(), JsonError> {
    let Some((last, parents)) = at.split_last() else {
        return Err(JsonError::NotAnObject);
    };
    let mut node = root;
    for (depth, key) in parents.iter().enumerate() {
        let object = node
            .as_object_mut()
            .ok_or_else(|| JsonError::ParentNotAnObject(parents[..depth].join(".")))?;
        node = object
            .entry(key.clone())
            .or_insert_with(|| Value::Object(Map::new()));
        if !node.is_object() {
            return Err(JsonError::ParentNotAnObject(parents[..=depth].join(".")));
        }
    }
    let object = node.as_object_mut().ok_or(JsonError::NotAnObject)?;
    object.insert(last.clone(), value.clone());
    Ok(())
}

fn reference_remove(root: &mut Value, at: &[String]) {
    if let Some((last, parents)) = at.split_last()
        && let Some(Value::Object(object)) = lookup_mut(root, parents)
    {
        object.remove(last);
    }
}

/// The canonical text of a value: keys sorted at every depth, no white
/// space, the string escapes of `serde_json`.
pub fn canonical(value: &Value) -> String {
    let mut out = String::new();
    write_canonical(value, &mut out);
    out
}

fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Object(object) => {
            let mut keys: Vec<&String> = object.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.into_iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push(':');
                write_canonical(&object[key], out);
            }
            out.push('}');
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        scalar => out.push_str(&scalar.to_string()),
    }
}

/// The SHA-256 of the canonical text of a value, in lower-case hex.
pub fn value_hash(value: &Value) -> String {
    crate::program::sha256_hex(canonical(value).as_bytes())
}

#[cfg(test)]
mod tests;
