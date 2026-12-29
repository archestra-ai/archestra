//! The answer of `startup-check run` to the shell function: which arguments
//! to add, which messages to print, and whether to start the app with them.
//!
//! - `--shell sh`: records that end with a NUL byte. `P<arg>` goes before the
//!   user's arguments, `S<arg>` after them, `W<line>` is printed on stderr,
//!   and `R` (always the last record) starts the app with the additions.
//!   Without `R` the function starts the app with the user's arguments only.
//! - `--shell powershell`: one line of JSON, ASCII only, so that the code
//!   page of the console cannot change it:
//!   `{"run":true,"prepend":[…],"append":[…],"messages":[…]}`.

use serde::Serialize;

/// What the shell function does next.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct Answer {
    /// Start the app with the additions. `false` starts it plainly.
    pub run: bool,
    /// Arguments before the user's arguments, in order.
    pub prepend: Vec<String>,
    /// Arguments after the user's arguments, in order.
    pub append: Vec<String>,
    /// Lines for stderr, printed before the app starts.
    pub messages: Vec<String>,
}

impl Answer {
    /// Start the app with the user's arguments and nothing else.
    pub fn start_plainly() -> Self {
        Self {
            run: true,
            ..Self::default()
        }
    }

    /// The records for a bash or zsh function.
    pub fn sh_records(&self) -> Vec<u8> {
        let mut out = Vec::new();
        let mut record = |kind: u8, text: &str| {
            out.push(kind);
            // An argument from the OS has no NUL; a message is our own text.
            out.extend(text.bytes().filter(|&byte| byte != 0));
            out.push(0);
        };
        for argument in &self.prepend {
            record(b'P', argument);
        }
        for argument in &self.append {
            record(b'S', argument);
        }
        for message in &self.messages {
            record(b'W', message);
        }
        if self.run {
            out.extend_from_slice(b"R\0");
        }
        out
    }

    /// The JSON line for a PowerShell function, with a line end.
    pub fn powershell_line(&self) -> String {
        let json = serde_json::to_string(self).unwrap_or_else(|_| "{}".to_owned());
        let mut line = ascii_only(&json);
        line.push('\n');
        line
    }
}

/// Writes every character above U+007F as a `\u` escape (two for a
/// character outside the basic plane). serde_json leaves such characters
/// as they are, and they only occur inside strings, where the escape means
/// the same character.
fn ascii_only(json: &str) -> String {
    let mut out = String::with_capacity(json.len());
    for character in json.chars() {
        if character.is_ascii() {
            out.push(character);
        } else {
            let mut units = [0u16; 2];
            for unit in character.encode_utf16(&mut units) {
                out.push_str(&format!("\\u{unit:04x}"));
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sh_records_come_in_order_and_end_with_run() {
        let answer = Answer {
            run: true,
            prepend: vec!["--append-system-prompt-file".into(), "/h/p.md".into()],
            append: vec!["two words".into()],
            messages: vec!["warning".into()],
        };
        assert_eq!(
            answer.sh_records(),
            b"P--append-system-prompt-file\0P/h/p.md\0Stwo words\0Wwarning\0R\0".to_vec()
        );
    }

    #[test]
    fn an_answer_without_run_has_no_run_record() {
        let answer = Answer {
            run: false,
            messages: vec!["x".into()],
            ..Answer::default()
        };
        assert_eq!(answer.sh_records(), b"Wx\0".to_vec());
        assert_eq!(Answer::start_plainly().sh_records(), b"R\0".to_vec());
    }

    #[test]
    fn an_empty_argument_is_kept() {
        let answer = Answer {
            run: true,
            prepend: vec![String::new()],
            ..Answer::default()
        };
        assert_eq!(answer.sh_records(), b"P\0R\0".to_vec());
    }

    #[test]
    fn powershell_line_is_ascii_json() {
        let answer = Answer {
            run: true,
            prepend: vec!["C:\\Users\\Zoë\\p.md".into()],
            append: vec![],
            messages: vec!["Archestra — down 🙃".into()],
        };
        let line = answer.powershell_line();
        assert!(line.is_ascii());
        assert!(line.ends_with('\n'));
        assert_eq!(line.matches('\n').count(), 1);
        let parsed: serde_json::Value = serde_json::from_str(line.trim_end()).unwrap();
        assert_eq!(parsed["run"], true);
        assert_eq!(parsed["prepend"][0], "C:\\Users\\Zoë\\p.md");
        assert_eq!(parsed["messages"][0], "Archestra — down 🙃");
        assert_eq!(parsed["append"], serde_json::json!([]));
    }
}
