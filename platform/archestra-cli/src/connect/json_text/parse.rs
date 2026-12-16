//! The tokenizer of the JSON editor: it reads JSON text into a tree that
//! knows where each part starts and ends, so that an edit can change the
//! bytes of one member and keep all the others.
//!
//! Only keys are decoded. A value is kept as its span; the editor asks
//! `serde_json` for its meaning when it needs it.

use super::JsonError;

/// Deeper nesting is refused. `serde_json` refuses it as well, so a file
/// that this tokenizer reads is a file that `serde_json` reads.
const MAX_DEPTH: usize = 128;

/// A value and its span: `text[start..end]`.
#[derive(Debug, Clone)]
pub(super) struct Node {
    pub start: usize,
    pub end: usize,
    pub kind: Kind,
}

#[derive(Debug, Clone)]
pub(super) enum Kind {
    /// The members, in the order of the text. A key can appear twice.
    Object(Vec<Item>),
    Array(Vec<Item>),
    String,
    /// A number, `true`, `false` or `null`.
    Other,
}

/// A member of an object (with its key) or an element of an array.
#[derive(Debug, Clone)]
pub(super) struct Item {
    pub key: Option<Key>,
    pub value: Node,
    /// Where the comma after the item is, when one follows.
    pub comma: Option<usize>,
}

impl Item {
    /// The first byte of the item: its key, or the value of an element.
    pub fn start(&self) -> usize {
        self.key.as_ref().map_or(self.value.start, |key| key.start)
    }
}

/// A key, decoded, and the span of its quoted text.
#[derive(Debug, Clone)]
pub(super) struct Key {
    pub text: String,
    pub start: usize,
    pub end: usize,
}

impl Node {
    pub fn items(&self) -> Option<&[Item]> {
        match &self.kind {
            Kind::Object(items) | Kind::Array(items) => Some(items),
            Kind::String | Kind::Other => None,
        }
    }

    pub fn is_object(&self) -> bool {
        matches!(self.kind, Kind::Object(_))
    }

    pub fn is_array(&self) -> bool {
        matches!(self.kind, Kind::Array(_))
    }

    /// The member `key` of an object. A key that appears twice is the last
    /// one, as in JSON parsers.
    pub fn member(&self, key: &str) -> Option<&Item> {
        match &self.kind {
            Kind::Object(items) => items
                .iter()
                .rev()
                .find(|item| item.key.as_ref().is_some_and(|k| k.text == key)),
            _ => None,
        }
    }
}

/// Reads the value that starts after any white space at `from`, and checks
/// that only white space follows it up to `end`.
pub(super) fn parse_value(text: &str, from: usize) -> Result<Node, JsonError> {
    let mut parser = Parser {
        bytes: text.as_bytes(),
        text,
        pos: from,
    };
    parser.skip_whitespace();
    let node = parser.value(0)?;
    parser.skip_whitespace();
    if parser.pos != parser.bytes.len() {
        return Err(parser.error("text after the end of the value"));
    }
    Ok(node)
}

struct Parser<'a> {
    bytes: &'a [u8],
    text: &'a str,
    pos: usize,
}

impl Parser<'_> {
    fn error(&self, what: &str) -> JsonError {
        JsonError::Invalid(format!("{what} at byte {}", self.pos))
    }

    fn peek(&self) -> Option<u8> {
        self.bytes.get(self.pos).copied()
    }

    fn skip_whitespace(&mut self) {
        while matches!(self.peek(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
            self.pos += 1;
        }
    }

    fn value(&mut self, depth: usize) -> Result<Node, JsonError> {
        if depth > MAX_DEPTH {
            return Err(self.error("nesting too deep"));
        }
        let start = self.pos;
        match self.peek() {
            Some(b'{') => self.container(depth, b'}', true),
            Some(b'[') => self.container(depth, b']', false),
            Some(b'"') => {
                self.string()?;
                Ok(Node {
                    start,
                    end: self.pos,
                    kind: Kind::String,
                })
            }
            Some(b't') => self.literal(b"true"),
            Some(b'f') => self.literal(b"false"),
            Some(b'n') => self.literal(b"null"),
            Some(b'-' | b'0'..=b'9') => self.number(),
            _ => Err(self.error("a value was expected")),
        }
    }

    fn container(&mut self, depth: usize, close: u8, object: bool) -> Result<Node, JsonError> {
        let start = self.pos;
        self.pos += 1;
        let mut items: Vec<Item> = Vec::new();
        self.skip_whitespace();
        if self.peek() == Some(close) {
            self.pos += 1;
            return Ok(Node {
                start,
                end: self.pos,
                kind: if object {
                    Kind::Object(items)
                } else {
                    Kind::Array(items)
                },
            });
        }
        loop {
            self.skip_whitespace();
            let key = if object {
                if self.peek() != Some(b'"') {
                    return Err(self.error("a key was expected"));
                }
                let key_start = self.pos;
                let text = self.string()?;
                let key = Key {
                    text,
                    start: key_start,
                    end: self.pos,
                };
                self.skip_whitespace();
                if self.peek() != Some(b':') {
                    return Err(self.error("a colon was expected"));
                }
                self.pos += 1;
                self.skip_whitespace();
                Some(key)
            } else {
                None
            };
            let value = self.value(depth + 1)?;
            self.skip_whitespace();
            match self.peek() {
                Some(b',') => {
                    items.push(Item {
                        key,
                        value,
                        comma: Some(self.pos),
                    });
                    self.pos += 1;
                }
                Some(byte) if byte == close => {
                    items.push(Item {
                        key,
                        value,
                        comma: None,
                    });
                    self.pos += 1;
                    return Ok(Node {
                        start,
                        end: self.pos,
                        kind: if object {
                            Kind::Object(items)
                        } else {
                            Kind::Array(items)
                        },
                    });
                }
                _ => return Err(self.error("a comma or the end of the container was expected")),
            }
        }
    }

    fn literal(&mut self, word: &[u8]) -> Result<Node, JsonError> {
        let start = self.pos;
        if !self.bytes[self.pos..].starts_with(word) {
            return Err(self.error("a value was expected"));
        }
        self.pos += word.len();
        Ok(Node {
            start,
            end: self.pos,
            kind: Kind::Other,
        })
    }

    fn number(&mut self) -> Result<Node, JsonError> {
        let start = self.pos;
        while matches!(
            self.peek(),
            Some(b'-' | b'+' | b'.' | b'e' | b'E' | b'0'..=b'9')
        ) {
            self.pos += 1;
        }
        // The grammar of the number is checked by serde_json.
        serde_json::from_str::<serde_json::Number>(&self.text[start..self.pos])
            .map_err(|_| self.error("a number is not valid"))?;
        Ok(Node {
            start,
            end: self.pos,
            kind: Kind::Other,
        })
    }

    /// Reads a string and returns its decoded text.
    fn string(&mut self) -> Result<String, JsonError> {
        self.pos += 1;
        let mut out = String::new();
        loop {
            let run_start = self.pos;
            while let Some(byte) = self.peek() {
                if byte == b'"' || byte == b'\\' || byte < 0x20 {
                    break;
                }
                self.pos += 1;
            }
            out.push_str(&self.text[run_start..self.pos]);
            match self.peek() {
                Some(b'"') => {
                    self.pos += 1;
                    return Ok(out);
                }
                Some(b'\\') => {
                    self.pos += 1;
                    let escape = self
                        .peek()
                        .ok_or_else(|| self.error("an escape ends early"))?;
                    self.pos += 1;
                    match escape {
                        b'"' => out.push('"'),
                        b'\\' => out.push('\\'),
                        b'/' => out.push('/'),
                        b'b' => out.push('\u{8}'),
                        b'f' => out.push('\u{c}'),
                        b'n' => out.push('\n'),
                        b'r' => out.push('\r'),
                        b't' => out.push('\t'),
                        b'u' => {
                            let first = self.hex4()?;
                            let code = if (0xD800..0xDC00).contains(&first) {
                                if !self.bytes[self.pos..].starts_with(b"\\u") {
                                    return Err(self.error("a lone surrogate"));
                                }
                                self.pos += 2;
                                let second = self.hex4()?;
                                if !(0xDC00..0xE000).contains(&second) {
                                    return Err(self.error("a lone surrogate"));
                                }
                                0x10000 + ((first - 0xD800) << 10) + (second - 0xDC00)
                            } else {
                                first
                            };
                            out.push(
                                char::from_u32(code)
                                    .ok_or_else(|| self.error("a lone surrogate"))?,
                            );
                        }
                        _ => return Err(self.error("an escape is not valid")),
                    }
                }
                _ => return Err(self.error("a string is not closed")),
            }
        }
    }

    fn hex4(&mut self) -> Result<u32, JsonError> {
        let digits = self
            .text
            .get(self.pos..self.pos + 4)
            .ok_or_else(|| self.error("an escape ends early"))?;
        let code =
            u32::from_str_radix(digits, 16).map_err(|_| self.error("an escape is not valid"))?;
        self.pos += 4;
        Ok(code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spans_cover_keys_values_and_commas() {
        let text = r#" { "a" : 1, "b": [true, "x"], "c\u00e9": {} } "#;
        let root = parse_value(text, 0).expect("parse");
        assert_eq!(&text[root.start..root.end], text.trim());
        let items = root.items().expect("object");
        assert_eq!(items.len(), 3);
        assert_eq!(items[0].key.as_ref().expect("key").text, "a");
        assert_eq!(&text[items[0].value.start..items[0].value.end], "1");
        assert_eq!(items[0].comma.map(|at| &text[at..=at]), Some(","));
        assert_eq!(
            &text[items[1].value.start..items[1].value.end],
            r#"[true, "x"]"#
        );
        assert_eq!(items[2].key.as_ref().expect("key").text, "cé");
        assert_eq!(items[2].comma, None);
    }

    #[test]
    fn the_last_of_two_equal_keys_wins() {
        let text = r#"{"a": 1, "a": 2}"#;
        let root = parse_value(text, 0).expect("parse");
        let member = root.member("a").expect("member");
        assert_eq!(&text[member.value.start..member.value.end], "2");
    }

    #[test]
    fn escapes_and_surrogate_pairs_are_decoded_in_keys() {
        let text = r#"{"\"q\"\\\n\ud83d\ude00": 0}"#;
        let root = parse_value(text, 0).expect("parse");
        assert!(root.member("\"q\"\\\n😀").is_some());
    }

    #[test]
    fn text_that_is_not_json_is_refused() {
        for text in [
            "{",
            "{\"a\" 1}",
            "{\"a\": 1,}",
            "[1 2]",
            "{\"a\": tru}",
            "{} x",
            "\"\\ud800\"",
            "{\"a\": 01}",
        ] {
            assert!(parse_value(text, 0).is_err(), "{text:?}");
        }
    }
}
