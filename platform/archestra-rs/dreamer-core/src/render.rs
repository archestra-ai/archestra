//! A session's events as the Miner reads them: what the person and the agent said, kept, and
//! what only fills room (pasted logs, code, tool output, repeated calls) cut to its shape.

use crate::session::{Event, Role};
use crate::text::{clip, strip};

/// The version of the rendering. Bump it whenever the rendered text of a session changes: the
/// Miner's records of the old rendering are then out of date.
pub const RENDERER_VERSION: usize = 3;

/// A block of a prompt (a paste, a log, a code block) longer than this many lines is cut,
const DUMP_LINES: usize = 40;
/// to this many lines at its head
const DUMP_HEAD: usize = 15;
/// and this many at its tail.
const DUMP_TAIL: usize = 10;
/// A code block of the agent longer than this many lines shows as its size only.
const CODE_LINES: usize = 3;
/// A tool error longer than this many lines keeps its head and its tail of this many lines each.
const ERROR_EDGE: usize = 10;
/// A tool call's summary keeps its first line, cut to this many characters for a shell command
const COMMAND_CHARS: usize = 200;
/// and to this many for the input of another tool.
const INPUT_CHARS: usize = 160;
/// A line of a tool error keeps this many characters.
const LINE_CHARS: usize = 400;

/// The events as lines for the model, in order. Each prompt is labeled `[U<k>]`, `k` its
/// position in the whole session; `first` is the position of the first prompt of `events`.
pub(crate) fn render_events(events: &[&Event], first: usize) -> String {
    let mut s = String::new();
    let mut i = 0;
    let mut prompt = first;
    while i < events.len() {
        let e = events[i];
        // Consecutive identical tool calls show once, with their count.
        let mut n = 1;
        if e.role == Role::Tool {
            while events
                .get(i + n)
                .is_some_and(|x| x.role == Role::Tool && x.tool == e.tool && x.text == e.text)
            {
                n += 1;
            }
        }
        s += &match e.role {
            Role::User => {
                prompt += 1;
                format!("[U{}]: {}\n", prompt - 1, user_text(&e.text))
            }
            Role::Interrupted => "(the user interrupted the agent)\n".to_owned(),
            Role::Assistant => format!("[Assistant]: {}\n", assistant_text(&e.text)),
            Role::Tool => match n {
                1 => format!("[Tool: {}] {}\n", e.tool, tool_text(&e.tool, &e.text)),
                n => format!(
                    "[Tool: {}] {} (×{n})\n",
                    e.tool,
                    tool_text(&e.tool, &e.text)
                ),
            },
            Role::Error => format!("[Tool error]: {}\n", error_text(strip(&e.text))),
            Role::Recovered => format!(
                "[Tool recovered: {}] {}\n",
                e.tool,
                tool_text(&e.tool, &e.text)
            ),
        };
        i += n;
    }
    s
}

/// A block of lines of a text: a fenced code block, a `<pasted_content>` element, or a
/// paragraph, a run of non-blank lines.
#[derive(Debug, PartialEq)]
enum Block<'a> {
    /// The lines between two fences; `lang` is the word after the opening fence.
    Code {
        open: &'a str,
        lang: &'a str,
        body: Vec<&'a str>,
        close: Option<&'a str>,
    },
    Pasted {
        open: &'a str,
        body: Vec<&'a str>,
        close: Option<&'a str>,
    },
    Lines(Vec<&'a str>),
    Blank(&'a str),
}

fn blocks(text: &str) -> Vec<Block<'_>> {
    let mut out = Vec::new();
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.next() {
        let t = line.trim_start();
        if let Some(ticks) = fence(t) {
            let mut body = Vec::new();
            let mut close = None;
            for l in lines.by_ref() {
                if fence(l.trim_start()).is_some_and(|c| c >= ticks && strip(l).len() == c) {
                    close = Some(l);
                    break;
                }
                body.push(l);
            }
            let lang = t[ticks..].split_whitespace().next().unwrap_or_default();
            out.push(Block::Code {
                open: line,
                lang,
                body,
                close,
            });
        } else if t.starts_with("<pasted_content") && !t.contains("</pasted_content>") {
            let mut body = Vec::new();
            let mut close = None;
            for l in lines.by_ref() {
                if l.contains("</pasted_content>") {
                    close = Some(l);
                    break;
                }
                body.push(l);
            }
            out.push(Block::Pasted {
                open: line,
                body,
                close,
            });
        } else if strip(line).is_empty() {
            out.push(Block::Blank(line));
        } else {
            let mut run = vec![line];
            while let Some(&l) = lines.peek() {
                let lt = l.trim_start();
                if strip(l).is_empty() || fence(lt).is_some() || lt.starts_with("<pasted_content") {
                    break;
                }
                run.push(l);
                lines.next();
            }
            out.push(Block::Lines(run));
        }
    }
    out
}

/// The length of the backtick fence a line starts with, three or more.
fn fence(line: &str) -> Option<usize> {
    let n = line.bytes().take_while(|&b| b == b'`').count();
    (n >= 3).then_some(n)
}

/// A typed prompt: verbatim, but a paste, a log or a code block of more than `DUMP_LINES`
/// lines keeps its head and its tail.
fn user_text(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for b in blocks(text) {
        match b {
            Block::Code {
                open, body, close, ..
            }
            | Block::Pasted { open, body, close } => {
                out.push(open.to_owned());
                out.extend(dump(&body));
                out.extend(close.map(str::to_owned));
            }
            Block::Lines(lines) => out.extend(dump(&lines)),
            Block::Blank(l) => out.push(l.to_owned()),
        }
    }
    out.join("\n")
}

/// The lines, or their head and tail with a note of what was left out when they are many.
fn dump(lines: &[&str]) -> Vec<String> {
    edges(lines, DUMP_LINES, DUMP_HEAD, DUMP_TAIL, |l| l.to_owned())
}

fn edges(
    lines: &[&str],
    most: usize,
    head: usize,
    tail: usize,
    line: impl Fn(&str) -> String,
) -> Vec<String> {
    if lines.len() <= most {
        return lines.iter().map(|l| line(l)).collect();
    }
    let cut = lines.len() - head - tail;
    let mut out: Vec<String> = lines[..head].iter().map(|l| line(l)).collect();
    out.push(format!(
        "[... {cut} lines left out, {} lines in all ...]",
        lines.len()
    ));
    out.extend(lines[lines.len() - tail..].iter().map(|l| line(l)));
    out
}

/// What the agent wrote: its prose, with a code block of more than `CODE_LINES` lines as its size.
fn assistant_text(text: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    for b in blocks(text) {
        match b {
            Block::Code {
                open,
                lang,
                body,
                close,
            } => {
                if body.len() > CODE_LINES {
                    out.push(match lang {
                        "" => format!("[code: {} lines]", body.len()),
                        lang => format!("[code: {} lines, {lang}]", body.len()),
                    });
                } else {
                    out.push(open.to_owned());
                    out.extend(body.iter().map(|l| (*l).to_owned()));
                    out.extend(close.map(str::to_owned));
                }
            }
            Block::Pasted { open, body, close } => {
                out.push(open.to_owned());
                out.extend(body.iter().map(|l| (*l).to_owned()));
                out.extend(close.map(str::to_owned));
            }
            Block::Lines(lines) => out.extend(lines.iter().map(|l| (*l).to_owned())),
            Block::Blank(l) => out.push(l.to_owned()),
        }
    }
    out.join("\n")
}

/// A tool call's summary, such as a command: its first line, cut, with the count of the rest.
fn tool_text(tool: &str, text: &str) -> String {
    let most = match tool {
        "Bash" => COMMAND_CHARS,
        _ => INPUT_CHARS,
    };
    let mut lines = text.lines();
    let first = clip(lines.next().unwrap_or_default(), most);
    match lines.count() {
        0 => first,
        more => format!("{first} [+{more} lines]"),
    }
}

/// A tool error: its head and its tail, and its error line when that falls between them.
fn error_text(text: &str) -> String {
    let lines: Vec<&str> = text.lines().collect();
    let kept = edges(&lines, 2 * ERROR_EDGE, ERROR_EDGE, ERROR_EDGE, |l| {
        clip(l, LINE_CHARS)
    });
    let hidden = ERROR_EDGE..lines.len().saturating_sub(ERROR_EDGE);
    match lines.iter().position(|l| is_error_line(l)) {
        Some(at) if lines.len() > 2 * ERROR_EDGE && hidden.contains(&at) => {
            format!(
                "{}\n{}",
                clip(strip(lines[at]), LINE_CHARS),
                kept.join("\n")
            )
        }
        _ => kept.join("\n"),
    }
}

/// Whether a line of tool output names the error: the signature to keep from a long output.
fn is_error_line(line: &str) -> bool {
    const MARKS: &[&str] = &[
        "error",
        "failed",
        "fatal",
        "panic",
        "exception",
        "traceback",
        "denied",
        "not found",
        "exit code",
    ];
    let l = line.to_lowercase();
    MARKS.iter().any(|m| l.contains(m))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(role: Role, text: &str, tool: &str) -> Event {
        Event {
            role,
            text: text.to_owned(),
            tool: tool.to_owned(),
        }
    }

    fn render(events: &[Event]) -> String {
        render_events(&events.iter().collect::<Vec<_>>(), 0)
    }

    fn numbered(prefix: &str, n: usize) -> Vec<String> {
        (0..n).map(|i| format!("{prefix} {i}")).collect()
    }

    #[test]
    fn a_long_paste_keeps_its_head_and_tail_and_its_line_count() {
        let log = numbered("log line", 100);
        let text = format!(
            "why does this fail?\n\n<pasted_content>\n{}\n</pasted_content>\n\nthanks",
            log.join("\n")
        );
        let out = user_text(&text);
        let lines: Vec<&str> = out.lines().collect();

        assert!(lines.contains(&"[... 75 lines left out, 100 lines in all ...]"));
        let kept: Vec<&&str> = lines.iter().filter(|l| l.starts_with("log line")).collect();
        assert_eq!(kept.len(), DUMP_HEAD + DUMP_TAIL);
        assert_eq!(*kept[0], "log line 0");
        assert_eq!(*kept[DUMP_HEAD - 1], "log line 14");
        assert_eq!(*kept[DUMP_HEAD], "log line 90");
        assert_eq!(**kept.last().unwrap(), "log line 99");
        // The typed words around the paste stay.
        assert_eq!(lines[0], "why does this fail?");
        assert_eq!(*lines.last().unwrap(), "thanks");
    }

    #[test]
    fn a_bare_log_dump_is_cut_and_short_prompts_stay_verbatim() {
        let dump = numbered("at frame", 41).join("\n");
        let out = user_text(&format!("see:\n\n{dump}"));
        assert!(out.contains("[... 16 lines left out, 41 lines in all ...]"));
        assert_eq!(
            out.lines().filter(|l| l.starts_with("at frame")).count(),
            25
        );

        let short = format!("fix it\n\n{}", numbered("step", 40).join("\n"));
        assert_eq!(user_text(&short), short);
    }

    #[test]
    fn a_code_block_of_the_agent_shows_as_its_size_and_language() {
        let code = numbered("let x =", 12).join("\n");
        let text = format!("Here is the fix:\n\n```rust\n{code}\n```\n\nThen run the tests.");
        let out = assistant_text(&text);

        assert!(out.lines().any(|l| l == "[code: 12 lines, rust]"));
        assert!(!out.contains("let x ="));
        assert!(out.starts_with("Here is the fix:"));
        assert!(out.ends_with("Then run the tests."));

        let unlabeled = assistant_text(&format!("```\n{code}\n```"));
        assert_eq!(unlabeled, "[code: 12 lines]");
        let small = "```sh\npnpm test\n```";
        assert_eq!(assistant_text(small), small);
    }

    #[test]
    fn consecutive_identical_tool_calls_show_once_with_their_count() {
        let mut events: Vec<Event> = (0..5)
            .map(|_| ev(Role::Tool, "pnpm test", "Bash"))
            .collect();
        events.push(ev(Role::Tool, "pnpm lint", "Bash"));
        events.push(ev(Role::Tool, "pnpm test", "Bash"));
        events.push(ev(Role::Tool, "pnpm test", "Read"));

        let out = render(&events);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(
            lines,
            [
                "[Tool: Bash] pnpm test (×5)",
                "[Tool: Bash] pnpm lint",
                "[Tool: Bash] pnpm test",
                "[Tool: Read] pnpm test",
            ]
        );
    }

    #[test]
    fn a_long_tool_command_keeps_its_first_lines() {
        let cmd = format!(
            "cat > a.py <<'EOF'\n{}\nEOF",
            numbered("print", 50).join("\n")
        );
        let out = tool_text("Bash", &cmd);
        assert_eq!(out, "cat > a.py <<'EOF' [+51 lines]");
        let long = "x".repeat(1000);
        assert_eq!(tool_text("Bash", &long).chars().count(), COMMAND_CHARS + 1);
        assert_eq!(tool_text("Read", &long).chars().count(), INPUT_CHARS + 1);
    }

    #[test]
    fn a_long_tool_error_keeps_its_signature_head_and_tail() {
        let mut out = numbered("compiling crate", 30);
        out.push("error[E0308]: mismatched types".to_owned());
        out.extend(numbered("note", 30));
        let rendered = error_text(&out.join("\n"));
        let lines: Vec<&str> = rendered.lines().collect();

        assert_eq!(lines[0], "error[E0308]: mismatched types");
        assert_eq!(
            lines.iter().filter(|l| l.starts_with("compiling")).count(),
            ERROR_EDGE
        );
        assert_eq!(
            lines.iter().filter(|l| l.starts_with("note")).count(),
            ERROR_EDGE
        );
        assert!(lines.contains(&"[... 41 lines left out, 61 lines in all ...]"));

        let short = "Exit code 1\nboom";
        assert_eq!(error_text(short), short);
    }

    #[test]
    fn prompts_are_labeled_by_position_and_an_interruption_is_not_a_prompt() {
        let events = [
            ev(Role::User, "fix the build", ""),
            ev(Role::Interrupted, "[interrupted the agent]", ""),
            ev(Role::Assistant, "ok", ""),
            ev(Role::User, "now the tests", ""),
        ];
        let out = render_events(&events.iter().collect::<Vec<_>>(), 7);
        assert_eq!(
            out.lines().collect::<Vec<_>>(),
            [
                "[U7]: fix the build",
                "(the user interrupted the agent)",
                "[Assistant]: ok",
                "[U8]: now the tests",
            ]
        );
    }

    #[test]
    fn a_recovery_is_shown() {
        let out = render(&[ev(Role::Recovered, "cargo test", "Bash")]);
        assert_eq!(out, "[Tool recovered: Bash] cargo test\n");
    }
}
