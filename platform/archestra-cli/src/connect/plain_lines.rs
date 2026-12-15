//! Plain lines from what a command prints. A command that runs in a
//! pseudo-terminal writes for a screen: colours, a cursor that moves back
//! over a line to redraw it, links in escape sequences, and on Windows a
//! console that repaints with cursor moves. A line event or a detail gets
//! the text a person would read there, with none of the control sequences.
//!
//! [`LineCutter`] takes the bytes as they come, in pieces of any size: a
//! sequence or a character may be cut between two pieces.

/// Cuts bytes into plain lines.
#[derive(Debug, Default)]
pub struct LineCutter {
    /// The text of the line so far.
    line: Vec<u8>,
    state: State,
    /// The parameters of the control sequence that is being read.
    params: Vec<u8>,
    /// A carriage return came: text after it writes over the line.
    back_to_start: bool,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
enum State {
    #[default]
    Text,
    /// After ESC.
    Escape,
    /// ESC [: a control sequence, up to its final byte.
    Control,
    /// ESC ]: an operating system command (a title, a link), up to BEL or
    /// ESC \.
    Command,
    /// ESC P, X, ^ or _: a string, up to ESC \.
    String,
    /// ESC inside a command or a string: `\` ends it, anything else starts
    /// a new sequence.
    StringEscape,
    /// ESC ( and the like: one byte more.
    Charset,
}

impl LineCutter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Takes the next bytes; returns the lines they finish.
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        for &byte in bytes {
            self.byte(byte, &mut lines);
        }
        lines
    }

    /// The end of the output: the last line, when it has text.
    pub fn finish(&mut self) -> Option<String> {
        let line = self.take();
        self.state = State::Text;
        (!line.is_empty()).then_some(line)
    }

    fn byte(&mut self, byte: u8, lines: &mut Vec<String>) {
        const ESC: u8 = 0x1b;
        const BEL: u8 = 0x07;
        match self.state {
            State::Text => match byte {
                ESC => self.state = State::Escape,
                b'\n' => lines.push(self.take()),
                b'\r' => self.back_to_start = true,
                // Backspace: the character before goes.
                0x08 => {
                    while let Some(last) = self.line.pop() {
                        // Not the middle of a UTF-8 character.
                        if last & 0xc0 != 0x80 {
                            break;
                        }
                    }
                }
                b'\t' => self.put(b'\t'),
                0x00..=0x1f | 0x7f => {}
                _ => self.put(byte),
            },
            State::Escape => {
                self.state = match byte {
                    ESC => State::Escape,
                    b'[' => {
                        self.params.clear();
                        State::Control
                    }
                    b']' => State::Command,
                    b'P' | b'X' | b'^' | b'_' => State::String,
                    b'(' | b')' | b'*' | b'+' | b'-' | b'.' | b'/' => State::Charset,
                    _ => State::Text,
                }
            }
            State::Control => match byte {
                // Parameters and intermediate bytes.
                0x20..=0x3f => self.params.push(byte),
                // The final byte.
                0x40..=0x7e => {
                    self.state = State::Text;
                    self.control(byte, lines);
                }
                // A control character ends the sequence and acts as itself.
                _ => {
                    self.state = State::Text;
                    self.byte(byte, lines);
                }
            },
            State::Command | State::String => match byte {
                BEL if self.state == State::Command => self.state = State::Text,
                ESC => self.state = State::StringEscape,
                // A line end, or CAN or SUB: the command or the string has
                // lost its end (a console that drops the BEL), and the text
                // goes on.
                b'\n' | 0x18 | 0x1a => {
                    self.state = State::Text;
                    self.byte(byte, lines);
                }
                _ => {}
            },
            State::StringEscape => {
                if byte == b'\\' {
                    self.state = State::Text;
                } else {
                    // A new sequence: the one before had no end.
                    self.state = State::Escape;
                    self.byte(byte, lines);
                }
            }
            State::Charset => self.state = State::Text,
        }
    }

    /// A control sequence that changes what the line holds. The others (a
    /// colour, the cursor shown or hidden) change nothing of the text.
    fn control(&mut self, last: u8, lines: &mut Vec<String>) {
        let first = self.params.first().copied();
        match last {
            // The cursor to another row, or the screen cleared: what was
            // written is a line of its own (a console that repaints).
            b'H' | b'f' | b'd' | b'E' | b'F' | b'J' => {
                if !self.line.is_empty() {
                    lines.push(self.take());
                }
            }
            // The cursor to a column: as a carriage return when it is the
            // first one.
            b'G' if matches!(first, None | Some(b'1')) && self.params.len() <= 1 => {
                self.back_to_start = true;
            }
            // The whole line erased (1 or 2): a redraw follows.
            b'K' if matches!(first, Some(b'1' | b'2')) => {
                self.line.clear();
                self.back_to_start = false;
            }
            _ => {}
        }
    }

    fn put(&mut self, byte: u8) {
        if std::mem::take(&mut self.back_to_start) {
            self.line.clear();
        }
        self.line.push(byte);
    }

    fn take(&mut self) -> String {
        self.back_to_start = false;
        let line = String::from_utf8_lossy(&std::mem::take(&mut self.line)).into_owned();
        line.trim_end().to_owned()
    }
}

/// The plain lines of a whole text.
pub fn plain_lines(text: &str) -> Vec<String> {
    let mut cutter = LineCutter::new();
    let mut lines = cutter.feed(text.as_bytes());
    lines.extend(cutter.finish());
    lines
}

/// `text` with no terminal control sequence in it, its lines kept. A text
/// with no control character but line ends and tabs is returned as it is.
pub fn plain_text(text: &str) -> std::borrow::Cow<'_, str> {
    let has_control = text
        .bytes()
        .any(|byte| (byte < 0x20 && byte != b'\n' && byte != b'\t') || byte == 0x7f);
    if has_control {
        std::borrow::Cow::Owned(plain_lines(text).join("\n"))
    } else {
        std::borrow::Cow::Borrowed(text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_text_is_cut_at_each_line_end() {
        assert_eq!(
            plain_lines("one\ntwo\r\n\nthree"),
            ["one", "two", "", "three"]
        );
    }

    #[test]
    fn colours_links_titles_and_cursor_moves_leave_the_text() {
        let text = "\x1b]0;claude\x07\x1b[?25l\x1b[1mSigned \x1b[32min\x1b[0m. \
                    \x1b]8;;https://archestra.example/x\x1b\\the link\x1b]8;;\x1b\\\x1b[K\r\n\
                    \x1b(Bdone\x1bP+q\x1b\\";
        assert_eq!(plain_lines(text), ["Signed in. the link", "done"]);
    }

    #[test]
    fn a_command_that_lost_its_end_ends_at_the_next_sequence_or_line() {
        // Wine's console drops the BEL that ends a link.
        let text = "\x1b[1mbold\x1b[0m and \x1b]8;;https://archestra.examplea link\x1b]8;;\r\n\
                    \x1b[?25h\x1b[?25lpid: 7\r\nwaiting\r\n";
        assert_eq!(plain_lines(text), ["bold and", "pid: 7", "waiting"]);
        assert_eq!(plain_lines("\x1b]0;title\x1b[1mtext\n"), ["text"]);
    }

    #[test]
    fn a_line_written_over_keeps_its_last_text() {
        // A spinner: a carriage return, or the cursor to column 1, or the
        // whole line erased, then the text again.
        assert_eq!(
            plain_lines("Waiting.\rWaiting..\rSigned in\n"),
            ["Signed in"]
        );
        assert_eq!(plain_lines("one\x1b[1Gtwo\n"), ["two"]);
        assert_eq!(plain_lines("old text\x1b[2K\x1b[1Gnew\n"), ["new"]);
        assert_eq!(plain_lines("ab\x08c\n"), ["ac"]);
    }

    #[test]
    fn a_console_that_repaints_by_moving_the_cursor_gives_its_lines() {
        // Windows' pseudo-console: rows written with cursor positions and
        // no line ends.
        let text = "\x1b[?9001h\x1b[2J\x1b[H\x1b[mStarting\x1b[2;1HOpen https://x.example/a?b=c\x1b[3;1H\x1b]0;C:\\claude.exe\x07";
        assert_eq!(
            plain_lines(text),
            ["Starting", "Open https://x.example/a?b=c"]
        );
    }

    #[test]
    fn a_plain_text_keeps_its_lines_and_loses_only_the_sequences() {
        let text = "Approve it:\nhttps://x.example/a\n\n  Waiting...";
        assert!(matches!(plain_text(text), std::borrow::Cow::Borrowed(_)));
        assert_eq!(plain_text(text), text);
        assert_eq!(
            plain_text("\x1b[32m\u{2714}\x1b[0m Done\r\nnext\x07"),
            "\u{2714} Done\nnext"
        );
    }

    #[test]
    fn a_sequence_or_a_character_cut_between_pieces_is_read_whole() {
        let text = "\x1b[1mé\x1b[0m ok\n".as_bytes();
        for at in 0..text.len() {
            let mut cutter = LineCutter::new();
            let mut lines = cutter.feed(&text[..at]);
            lines.extend(cutter.feed(&text[at..]));
            lines.extend(cutter.finish());
            assert_eq!(lines, ["é ok"], "cut at {at}");
        }
    }
}
