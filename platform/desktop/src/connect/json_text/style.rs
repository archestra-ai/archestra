//! The style of a JSON file, as its text shows it: the line end, the unit of
//! indentation, whether objects spread over lines, and the separators. New
//! text that the editor writes follows it.

use serde_json::Value;

use super::parse::Node;

#[derive(Debug, Clone)]
pub(super) struct Style {
    /// `"\n"` or `"\r\n"`: the first line end of the file.
    pub newline: &'static str,
    /// One level of indentation: the white space of the first indented line.
    pub unit: String,
    /// Objects and lists that the editor fills spread over lines.
    pub multiline: bool,
    /// What is between a key and its value, for example `": "`.
    pub colon: String,
    /// What follows a comma on one line, for example `" "`.
    pub comma_space: String,
}

impl Style {
    /// The style of `text`. With no example in the file, the style is the
    /// one of `JSON.stringify(value, null, 2)`.
    pub fn detect(text: &str, root: Option<&Node>) -> Self {
        let newline = match text.find('\n') {
            Some(at) if at > 0 && text.as_bytes()[at - 1] == b'\r' => "\r\n",
            _ => "\n",
        };
        let unit = text
            .split('\n')
            .skip(1)
            .find_map(|line| {
                let rest = line.trim_start_matches([' ', '\t']);
                let indent = &line[..line.len() - rest.len()];
                (!indent.is_empty() && !rest.trim().is_empty()).then(|| indent.to_owned())
            })
            .unwrap_or_else(|| "  ".to_owned());
        let multiline = root.is_none_or(|root| {
            text[root.start..root.end].contains('\n')
                || root.items().is_none_or(<[super::parse::Item]>::is_empty)
        });
        let colon = root
            .and_then(|root| first_colon(text, root))
            .unwrap_or_else(|| ": ".to_owned());
        let comma_space = root
            .and_then(|root| first_comma_space(text, root))
            .unwrap_or_else(|| {
                if colon.ends_with(' ') {
                    " ".to_owned()
                } else {
                    String::new()
                }
            });
        Self {
            newline,
            unit,
            multiline,
            colon,
            comma_space,
        }
    }

    /// The indentation of the line that `position` is on.
    pub fn line_indent(&self, text: &str, position: usize) -> String {
        let line_start = text[..position].rfind('\n').map_or(0, |at| at + 1);
        let line = text[line_start..].trim_start_matches('\u{feff}');
        let rest = line.trim_start_matches([' ', '\t']);
        line[..line.len() - rest.len()].to_owned()
    }

    /// The text of a new value whose first line is indented by `indent`.
    /// Keys of objects are sorted.
    pub fn write(&self, value: &Value, indent: &str, multiline: bool) -> String {
        let mut out = String::new();
        self.write_into(value, indent, multiline, &mut out);
        out
    }

    fn write_into(&self, value: &Value, indent: &str, multiline: bool, out: &mut String) {
        let (open, close, entries): (char, char, Vec<(Option<&String>, &Value)>) = match value {
            Value::Object(object) => {
                let mut entries: Vec<(Option<&String>, &Value)> = object
                    .iter()
                    .map(|(key, value)| (Some(key), value))
                    .collect();
                entries.sort_by(|a, b| a.0.cmp(&b.0));
                ('{', '}', entries)
            }
            Value::Array(items) => ('[', ']', items.iter().map(|item| (None, item)).collect()),
            scalar => {
                out.push_str(&scalar.to_string());
                return;
            }
        };
        out.push(open);
        if entries.is_empty() {
            out.push(close);
            return;
        }
        let child = format!("{indent}{}", self.unit);
        for (index, (key, item)) in entries.into_iter().enumerate() {
            if index > 0 {
                out.push(',');
                if !multiline {
                    out.push_str(&self.comma_space);
                }
            }
            if multiline {
                out.push_str(self.newline);
                out.push_str(&child);
            }
            if let Some(key) = key {
                out.push_str(&serde_json::to_string(key).unwrap_or_default());
                out.push_str(&self.colon);
            }
            self.write_into(item, &child, multiline, out);
        }
        if multiline {
            out.push_str(self.newline);
            out.push_str(indent);
        }
        out.push(close);
    }
}

/// The text after the last line end of `gap`: the indentation it gives.
pub(super) fn after_last_newline(gap: &str) -> &str {
    gap.rfind('\n').map_or(gap, |at| &gap[at + 1..])
}

fn first_colon(text: &str, node: &Node) -> Option<String> {
    let items = node.items()?;
    for item in items {
        if let Some(key) = &item.key {
            return Some(text[key.end..item.value.start].to_owned());
        }
        if let Some(found) = first_colon(text, &item.value) {
            return Some(found);
        }
    }
    None
}

fn first_comma_space(text: &str, node: &Node) -> Option<String> {
    let items = node.items()?;
    for pair in items.windows(2) {
        if let Some(comma) = pair[0].comma {
            let gap = &text[comma + 1..pair[1].start()];
            if !gap.contains('\n') {
                return Some(gap.to_owned());
            }
        }
    }
    items
        .iter()
        .find_map(|item| first_comma_space(text, &item.value))
}
