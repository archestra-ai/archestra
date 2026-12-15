//! The screen's flow against a fake terminal (it interprets what the screen
//! writes, so the tests read the screen as a person would), a fake clock
//! and scripted health answers.

use std::cell::Cell;
use std::collections::{BTreeSet, VecDeque};
use std::io;
use std::rc::Rc;
use std::time::Duration;

use super::flow::{BEDROCK_NOTE, Clock, Flow, Key, Probe, Terminal, closing_lines};
use super::render::{MARK, Palette};
use crate::startup_check::descriptor::{Descriptor, Permissions};
use crate::startup_check::health::Health;
use crate::startup_check::{Connection, ScreenEnd};

type Time = Rc<Cell<Duration>>;

fn ms(milliseconds: u64) -> Duration {
    Duration::from_millis(milliseconds)
}

fn secs(seconds: u64) -> Duration {
    Duration::from_secs(seconds)
}

/// A terminal of fixed size that applies the screen's writes to a grid of
/// characters, and hands out keys at scripted times.
struct FakeTerminal {
    time: Time,
    keys: VecDeque<(Duration, Key)>,
    height: usize,
    width: usize,
    grid: Vec<Vec<char>>,
    cursor: (usize, usize),
    /// Every distinct screen, in order.
    screens: Vec<String>,
    bytes: Vec<u8>,
}

impl FakeTerminal {
    fn new(time: &Time, height: usize, keys: &[(Duration, Key)]) -> Self {
        Self {
            time: time.clone(),
            keys: keys.iter().copied().collect(),
            height,
            width: 100,
            grid: vec![vec![' '; 100]; height],
            cursor: (0, 0),
            screens: Vec::new(),
            bytes: Vec::new(),
        }
    }

    fn screen(&self) -> String {
        self.grid
            .iter()
            .map(|row| row.iter().collect::<String>().trim_end().to_owned())
            .collect::<Vec<_>>()
            .join("\n")
            .trim_end()
            .to_owned()
    }

    fn saw(&self, text: &str) -> bool {
        self.screens.iter().any(|screen| screen.contains(text))
    }

    fn last(&self) -> &str {
        self.screens.last().map_or("", String::as_str)
    }

    fn apply(&mut self, text: &str) {
        let mut chars = text.chars().peekable();
        while let Some(character) = chars.next() {
            match character {
                '\x1b' => {
                    if chars.next() != Some('[') {
                        continue;
                    }
                    let mut params = String::new();
                    let mut last = ' ';
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            last = next;
                            break;
                        }
                        params.push(next);
                    }
                    let numbers: Vec<usize> = params
                        .split(';')
                        .map(|part| part.trim_start_matches('?').parse().unwrap_or(1))
                        .collect();
                    match last {
                        'H' => {
                            let row = numbers.first().copied().unwrap_or(1).max(1) - 1;
                            let column = numbers.get(1).copied().unwrap_or(1).max(1) - 1;
                            self.cursor = (row.min(self.height - 1), column);
                        }
                        'K' => self.grid[self.cursor.0] = vec![' '; self.width],
                        'J' => self.grid = vec![vec![' '; self.width]; self.height],
                        _ => {}
                    }
                }
                '\n' => self.cursor = ((self.cursor.0 + 1).min(self.height - 1), 0),
                '\r' => self.cursor.1 = 0,
                _ => {
                    let (row, column) = self.cursor;
                    if column < self.width {
                        self.grid[row][column] = character;
                    }
                    self.cursor.1 += 1;
                }
            }
        }
    }
}

impl Terminal for FakeTerminal {
    fn read_key(&mut self, timeout: Option<Duration>) -> io::Result<Option<Key>> {
        let now = self.time.get();
        match (self.keys.front().copied(), timeout) {
            (Some((at, key)), None) => {
                self.keys.pop_front();
                self.time.set(now.max(at));
                Ok(Some(key))
            }
            (Some((at, key)), Some(timeout)) if at <= now + timeout => {
                self.keys.pop_front();
                self.time.set(now.max(at));
                Ok(Some(key))
            }
            (_, Some(timeout)) => {
                self.time.set(now + timeout);
                Ok(None)
            }
            // No key will ever come: as when the terminal goes away.
            (None, None) => Err(io::ErrorKind::UnexpectedEof.into()),
        }
    }

    fn drop_typed_ahead(&mut self) {
        let now = self.time.get();
        self.keys.retain(|(at, _)| *at > now);
    }

    fn write(&mut self, bytes: &[u8]) {
        self.bytes.extend_from_slice(bytes);
        self.apply(&String::from_utf8_lossy(bytes));
        let screen = self.screen();
        if self.screens.last() != Some(&screen) {
            self.screens.push(screen);
        }
    }

    fn size(&self) -> (usize, usize) {
        (self.height, self.width)
    }
}

struct FakeClock {
    time: Time,
    jitter: u64,
}

impl Clock for FakeClock {
    fn now(&self) -> Duration {
        self.time.get()
    }

    fn sleep(&mut self, duration: Duration) {
        self.time.set(self.time.get() + duration);
    }

    fn jitter(&mut self) -> u64 {
        self.jitter
    }
}

/// Health answers in order, each after its delay; then the last one again.
struct FakeProbe {
    time: Time,
    script: VecDeque<(Duration, Option<&'static str>)>,
    current: Option<(Duration, Option<&'static str>)>,
    starts: Vec<Duration>,
    failures: Vec<Duration>,
}

impl FakeProbe {
    fn new(time: &Time, script: &[(Duration, Option<&'static str>)]) -> Self {
        Self {
            time: time.clone(),
            script: script.iter().copied().collect(),
            current: None,
            starts: Vec::new(),
            failures: Vec::new(),
        }
    }

    fn never_answers(time: &Time) -> Self {
        Self::new(time, &[(Duration::ZERO, None)])
    }
}

impl Probe for FakeProbe {
    fn start(&mut self) {
        let now = self.time.get();
        self.starts.push(now);
        let (delay, body) = if self.script.len() > 1 {
            self.script.pop_front().unwrap()
        } else {
            self.script[0]
        };
        self.current = Some((now + delay, body));
    }

    fn busy(&self) -> bool {
        self.current.is_some_and(|(done, _)| done > self.time.get())
    }

    fn poll(&mut self) -> Option<Option<Health>> {
        if self.busy() {
            return None;
        }
        let (_, body) = self.current.take()?;
        if body.is_none() {
            self.failures.push(self.time.get());
        }
        Some(body.map(|body| Health::from_body(body.as_bytes())))
    }
}

#[derive(Default)]
struct StandIn {
    disconnected_parts: Vec<Vec<String>>,
    app_disconnects: usize,
    fail: bool,
    bedrock: bool,
    /// The note of a sign-out that did not finish, for a disconnect that
    /// takes the Tools part.
    sign_out_note: Option<String>,
}

impl Connection for StandIn {
    fn connected_parts(&self) -> Option<BTreeSet<String>> {
        None
    }
    fn disconnect_app(&mut self) -> Result<Vec<String>, String> {
        self.app_disconnects += 1;
        if self.fail {
            return Err("The settings file could not be written.".into());
        }
        Ok(self.sign_out_note.iter().cloned().collect())
    }
    fn disconnect_parts(&mut self, parts: &[&str]) -> Result<Vec<String>, String> {
        self.disconnected_parts
            .push(parts.iter().map(|part| (*part).to_owned()).collect());
        let tools = parts.contains(&"tools");
        Ok(self
            .sign_out_note
            .iter()
            .filter(|_| tools)
            .cloned()
            .collect())
    }
    fn sync_tool_prefix(&mut self, _: &Permissions, _: &str, _: &str) -> bool {
        false
    }
    fn proxy_is_bedrock(&self) -> bool {
        self.bedrock
    }
}

const ORIGIN: &str = "https://a.example.com";

fn descriptor(app_name: &str, resources: &str) -> Descriptor {
    let resources = match resources {
        "tools" => {
            r#"[{"part":"tools","label":"Tools","failName":"MCP gateway prod","query":"mcp","ref":"prod"}]"#
        }
        "tools+proxy" => {
            r#"[{"part":"tools","label":"Tools","failName":"MCP gateway prod","query":"mcp","ref":"prod"},
                {"part":"proxy","label":"Models","failName":"LLM proxy default","query":"llm","ref":"default"}]"#
        }
        "tools+skills" => {
            r#"[{"part":"tools","label":"Tools","failName":"MCP gateway prod","query":"mcp","ref":"prod"},
                {"part":"skills","label":"Skills","failName":"Skills marketplace","query":"skills","ref":"m"}]"#
        }
        other => panic!("{other}"),
    };
    serde_json::from_str(&format!(
        r#"{{"format":1,"clientId":"claude-code","label":"Claude Code","appName":"{app_name}",
            "origin":"{ORIGIN}","promptName":"Claude","resources":{resources}}}"#
    ))
    .unwrap()
}

struct Run {
    end: ScreenEnd,
    terminal: FakeTerminal,
    probe: FakeProbe,
    connection: StandIn,
    time: Duration,
}

struct Case {
    app_name: &'static str,
    resources: &'static str,
    height: usize,
    keys: Vec<(Duration, Key)>,
    answers: Option<Vec<(Duration, Option<&'static str>)>>,
    jitter: u64,
    palette: Palette,
    fail: bool,
    bedrock: bool,
    /// The note of a sign-out that does not finish.
    sign_out_note: Option<&'static str>,
}

impl Case {
    fn new() -> Self {
        Self {
            app_name: "Archestra",
            resources: "tools+proxy",
            height: 30,
            keys: Vec::new(),
            answers: Some(vec![(ms(100), Some(r#"{"status":"ok"}"#))]),
            jitter: 0,
            palette: Palette::PLAIN,
            fail: false,
            bedrock: false,
            sign_out_note: None,
        }
    }

    fn answers(mut self, body: &'static str) -> Self {
        self.answers = Some(vec![(ms(100), Some(body))]);
        self
    }

    fn no_answer(mut self) -> Self {
        self.answers = None;
        self
    }

    fn keys(mut self, keys: &[(Duration, Key)]) -> Self {
        self.keys = keys.to_vec();
        self
    }

    fn run(self) -> Run {
        let time: Time = Rc::new(Cell::new(Duration::ZERO));
        let descriptor = descriptor(self.app_name, self.resources);
        let mut terminal = FakeTerminal::new(&time, self.height, &self.keys);
        let mut clock = FakeClock {
            time: time.clone(),
            jitter: self.jitter,
        };
        let mut probe = match &self.answers {
            Some(script) => FakeProbe::new(&time, script),
            None => FakeProbe::never_answers(&time),
        };
        let mut connection = StandIn {
            fail: self.fail,
            bedrock: self.bedrock,
            sign_out_note: self.sign_out_note.map(str::to_owned),
            ..StandIn::default()
        };
        let end = Flow::new(
            &mut terminal,
            &mut clock,
            &mut probe,
            &mut connection,
            &descriptor,
            descriptor.resources.iter().collect(),
            self.palette,
        )
        .run();
        Run {
            end,
            terminal,
            probe,
            connection,
            time: time.get(),
        }
    }
}

#[test]
fn a_healthy_launch_lands_every_row_and_offers_d_for_a_moment() {
    let run = Case::new().run();
    let screen = run.terminal.last();
    assert!(screen.contains("✓ Tools"), "{screen}");
    assert!(screen.contains("✓ Models"), "{screen}");
    assert!(run.terminal.saw("  [Space]  Skip this check"));
    assert!(
        run.terminal
            .saw("  [D]      Disconnect Claude Code from Archestra")
    );
    // The keys leave once the moment for [D] is over.
    assert!(!screen.contains("[D]"), "{screen}");
    assert_eq!(
        run.end,
        ScreenEnd {
            health: Some(Health::from_body(br#"{"status":"ok"}"#)),
            skipped: false,
            app_disconnected: false,
            notes: Vec::new(),
        }
    );
    // An answer, 3 frames for each of 2 rows, the moment for [D].
    assert_eq!(run.time, ms(250) + ms(250 * 6) + ms(1500));
    assert!(closing_lines(&descriptor("Archestra", "tools"), &run.end).is_empty());
}

#[test]
fn the_mark_shows_the_product_name_and_the_tagline() {
    let run = Case::new().run();
    let first = &run.terminal.screens[0];
    assert!(first.contains(MARK[0].trim_end_matches('⠀')), "{first}");
    assert!(first.contains("Archestra"));
    assert!(first.contains("Secure access to your AI tools"));
}

#[test]
fn a_white_label_name_shows_no_mark() {
    let run = Case {
        app_name: "Acme AI",
        ..Case::new()
    }
    .run();
    let first = &run.terminal.screens[0];
    assert!(first.starts_with("Acme AI\n"), "{first}");
    assert!(
        !run.terminal
            .screens
            .iter()
            .any(|screen| screen.contains('⣿'))
    );
    assert!(run.terminal.saw("Disconnect Claude Code from Acme AI"));
}

#[test]
fn colours_follow_the_palette() {
    let plain = Case::new().run();
    assert!(!String::from_utf8_lossy(&plain.terminal.bytes).contains("\x1b[0m"));
    let colour = Case {
        palette: Palette::COLOR,
        ..Case::new()
    }
    .run();
    let bytes = String::from_utf8_lossy(&colour.terminal.bytes).into_owned();
    assert!(bytes.contains("\x1b[95m✓\x1b[0m Tools"), "{bytes}");
    assert!(bytes.contains("\x1b[1;36mArchestra\x1b[0m"));
}

#[test]
fn a_down_row_asks_and_yes_disconnects_that_part() {
    let run = Case::new()
        .answers(r#"{"mcp":"down","llm":"ok"}"#)
        .keys(&[(secs(10), Key::Y)])
        .run();
    assert!(
        run.terminal
            .saw("Disconnect MCP gateway prod from Claude now? (Y/n)")
    );
    let screen = run.terminal.last();
    assert!(
        screen.contains("✗ Failed to connect to MCP gateway prod"),
        "{screen}"
    );
    assert!(screen.contains("✓ Models"));
    assert!(screen.contains("✓ Disconnected Tools"), "{screen}");
    assert!(!screen.contains("(Y/n)"));
    assert_eq!(run.connection.disconnected_parts, vec![vec!["tools"]]);
    assert!(!run.end.app_disconnected);
    assert!(run.end.health.is_some());
}

#[test]
fn a_down_row_kept_says_so() {
    let run = Case::new()
        .answers(r#"{"mcp":"down"}"#)
        .keys(&[(secs(10), Key::N)])
        .run();
    let screen = run.terminal.last();
    assert!(
        screen.contains("○ Skipped — still configured; Claude may fail to reach it this session"),
        "{screen}"
    );
    assert!(run.connection.disconnected_parts.is_empty());
}

#[test]
fn a_key_typed_during_the_rows_answers_the_prompt() {
    let run = Case::new()
        .answers(r#"{"mcp":"down"}"#)
        .keys(&[(ms(600), Key::Y)])
        .run();
    assert_eq!(run.connection.disconnected_parts, vec![vec!["tools"]]);
    assert!(run.terminal.last().contains("✓ Disconnected Tools"));
}

#[test]
fn several_down_rows_go_with_one_answer_and_skills_take_plugins_along() {
    let run = Case {
        resources: "tools+skills",
        ..Case::new()
    }
    .answers(r#"{"mcp":"down","skills":"down"}"#)
    .keys(&[(secs(10), Key::Enter)])
    .run();
    assert!(
        run.terminal
            .saw("Disconnect all 2 unreachable resources from Claude now? (Y/n)")
    );
    assert_eq!(
        run.connection.disconnected_parts,
        vec![vec!["tools"], vec!["skills", "plugins"]]
    );
    let screen = run.terminal.last();
    assert!(
        screen.contains("✓ Disconnected Tools\n✓ Disconnected Skills"),
        "{screen}"
    );
}

#[test]
fn the_outage_counts_down_and_shows_the_panel() {
    let run = Case::new().no_answer().keys(&[(secs(6), Key::Space)]).run();
    assert!(
        run.terminal
            .saw("  Tools · no answer, trying for 12 more seconds")
    );
    assert!(
        run.terminal
            .saw("  Archestra is unreachable at https://a.example.com")
    );
    assert!(
        run.terminal
            .saw("  Claude Code cannot answer until Archestra is reachable again.")
    );
    assert!(
        run.terminal
            .saw("  [Enter]  Disconnect and start Claude Code")
    );
    assert!(
        run.terminal
            .saw("           To connect again later, use the Connect page.")
    );
    assert_eq!(
        run.end,
        ScreenEnd {
            health: None,
            skipped: true,
            app_disconnected: false,
            notes: Vec::new(),
        }
    );
    assert_eq!(run.connection.app_disconnects, 0);
    // The app starts still connected: the four lines stay on the normal screen.
    let lines = closing_lines(&descriptor("Archestra", "tools"), &run.end);
    assert_eq!(lines.len(), 4);
    assert_eq!(
        lines[0],
        "Archestra is unreachable at https://a.example.com."
    );
}

#[test]
fn the_panel_without_the_proxy_speaks_of_tools() {
    let run = Case {
        resources: "tools",
        ..Case::new()
    }
    .no_answer()
    .keys(&[(secs(6), Key::Space)])
    .run();
    assert!(
        run.terminal
            .saw("  Claude Code cannot use its Archestra tools for now.")
    );
}

#[test]
fn enter_at_the_outage_panel_disconnects_the_whole_app() {
    let run = Case::new().no_answer().keys(&[(secs(5), Key::Enter)]).run();
    assert_eq!(run.connection.app_disconnects, 1);
    let screen = run.terminal.last();
    assert!(
        screen.contains("✓ Claude Code is fully disconnected from Archestra"),
        "{screen}"
    );
    assert!(!screen.contains("Tools"), "{screen}");
    assert!(run.end.app_disconnected);
    assert_eq!(
        closing_lines(&descriptor("Archestra", "tools"), &run.end),
        [
            "Archestra is unreachable at https://a.example.com.",
            "Disconnected Claude Code from Archestra.",
            "To connect again, use the Connect page in Archestra.",
        ]
    );
}

#[test]
fn an_enter_before_the_panel_does_not_count() {
    let run = Case::new()
        .no_answer()
        .keys(&[(secs(1), Key::Enter), (ms(1500), Key::Enter)])
        .run();
    assert_eq!(run.connection.app_disconnects, 0);
    assert!(
        run.terminal
            .last()
            .contains("✗ Failed to connect to Archestra")
    );
    assert!(!run.end.app_disconnected);
}

#[test]
fn after_the_wait_the_panel_stays_until_a_key() {
    let run = Case::new()
        .no_answer()
        .keys(&[(secs(30), Key::Enter)])
        .run();
    assert!(run.terminal.saw("✗ Failed to connect to Archestra\n"));
    assert_eq!(run.connection.app_disconnects, 1);
    assert!(run.end.app_disconnected);

    let kept = Case::new().no_answer().keys(&[(secs(30), Key::N)]).run();
    assert_eq!(kept.connection.app_disconnects, 0);
    assert!(!kept.end.skipped);
    assert!(!kept.terminal.last().contains("[Enter]"));
}

#[test]
fn retries_wait_one_two_then_four_seconds_within_fifteen() {
    for (jitter, gaps) in [(0, [1, 2, 4, 4]), (1, [1, 3, 5, 5])] {
        let run = Case {
            jitter,
            ..Case::new()
        }
        .no_answer()
        .run();
        let probe = &run.probe;
        let waits: Vec<Duration> = probe.starts[1..]
            .iter()
            .zip(&probe.failures)
            .map(|(start, failure)| *start - *failure)
            .collect();
        assert_eq!(
            waits[..4],
            gaps.map(secs),
            "jitter {jitter}: {:?} {:?}",
            probe.starts,
            probe.failures
        );
        // The budget counts from the first failure.
        let last_start = *probe.starts.last().unwrap();
        assert!(last_start < probe.failures[0] + secs(15));
    }
}

#[test]
fn the_countdown_reaches_one_second() {
    let run = Case::new().no_answer().keys(&[(secs(60), Key::N)]).run();
    assert!(run.terminal.saw("· no answer, trying for 1 more second"));
    assert!(!run.terminal.saw("trying for 0 more"));
}

#[test]
fn d_then_esc_goes_back_to_the_wait() {
    let run = Case::new()
        .answers(r#"{"status":"ok"}"#)
        .keys(&[(ms(50), Key::D), (secs(1), Key::Esc)])
        .run();
    assert!(run.terminal.saw("  Disconnect Claude Code from Archestra?"));
    assert!(run.terminal.saw("  [Esc]    Back"));
    assert_eq!(run.connection.app_disconnects, 0);
    assert!(run.terminal.last().contains("✓ Tools"));
    assert!(run.end.health.is_some());
}

#[test]
fn d_then_enter_on_a_healthy_launch_disconnects_the_app() {
    let run = Case::new()
        .keys(&[(secs(2), Key::D), (secs(3), Key::Enter)])
        .run();
    assert_eq!(run.connection.app_disconnects, 1);
    assert!(run.end.app_disconnected);
    assert!(run.end.health.is_some());
    assert_eq!(
        closing_lines(&descriptor("Archestra", "tools"), &run.end),
        [
            "Disconnected Claude Code from Archestra.",
            "To connect again, use the Connect page in Archestra.",
        ]
    );
}

#[test]
fn keys_typed_before_the_confirmation_do_not_confirm() {
    // The Enter typed with the D is dropped; the confirmation then waits.
    let run = Case::new()
        .keys(&[
            (secs(2), Key::D),
            (secs(2), Key::Enter),
            (secs(4), Key::Esc),
        ])
        .run();
    assert_eq!(run.connection.app_disconnects, 0);
    assert!(!run.end.app_disconnected);
}

#[test]
fn n_during_the_wait_skips_with_a_line() {
    let run = Case::new().keys(&[(ms(50), Key::N)]).run();
    assert!(run.terminal.last().contains(
        "○ Skipped — remotes stay configured; Claude may fail to reach them this session"
    ));
    assert!(run.end.skipped);
    assert!(run.end.health.is_none());
}

#[test]
fn a_failed_disconnect_says_so_and_keeps_the_app_connected() {
    let run = Case {
        fail: true,
        ..Case::new()
    }
    .no_answer()
    .keys(&[(secs(5), Key::Enter)])
    .run();
    let screen = run.terminal.last();
    assert!(
        screen.contains("✗ Could not disconnect Claude Code from Archestra"),
        "{screen}"
    );
    assert!(screen.contains("The settings file could not be written."));
    assert!(!run.end.app_disconnected);
    assert_eq!(
        closing_lines(&descriptor("Archestra", "tools"), &run.end).len(),
        4
    );
}

#[test]
fn a_bedrock_proxy_disconnected_leaves_a_note() {
    let run = Case {
        bedrock: true,
        ..Case::new()
    }
    .answers(r#"{"llm":"down"}"#)
    .keys(&[(secs(10), Key::Y)])
    .run();
    assert_eq!(run.connection.disconnected_parts, vec![vec!["proxy"]]);
    let screen = run.terminal.last();
    assert!(screen.contains("✓ Disconnected Models"), "{screen}");
    assert!(screen.contains(&format!("  {BEDROCK_NOTE}")), "{screen}");
    // The screen closes: the note stays on the normal screen.
    assert_eq!(run.end.notes, [BEDROCK_NOTE]);
    assert_eq!(
        closing_lines(&descriptor("Archestra", "tools+proxy"), &run.end),
        [BEDROCK_NOTE]
    );
}

#[test]
fn only_a_bedrock_proxy_disconnected_leaves_the_note() {
    // The gateway goes, the proxy stays.
    let tools = Case {
        bedrock: true,
        ..Case::new()
    }
    .answers(r#"{"mcp":"down"}"#)
    .keys(&[(secs(10), Key::Y)])
    .run();
    assert_eq!(tools.connection.disconnected_parts, vec![vec!["tools"]]);
    assert!(!tools.terminal.saw(BEDROCK_NOTE));
    assert!(tools.end.notes.is_empty());

    // Another provider's proxy.
    let anthropic = Case::new()
        .answers(r#"{"llm":"down"}"#)
        .keys(&[(secs(10), Key::Y)])
        .run();
    assert_eq!(anthropic.connection.disconnected_parts, vec![vec!["proxy"]]);
    assert!(!anthropic.terminal.saw("AWS_BEARER_TOKEN_BEDROCK"));
    assert!(anthropic.end.notes.is_empty());

    // A disconnect that failed changed nothing.
    let failed = Case {
        bedrock: true,
        fail: true,
        ..Case::new()
    }
    .no_answer()
    .keys(&[(secs(5), Key::Enter)])
    .run();
    assert!(!failed.terminal.saw(BEDROCK_NOTE));
    assert!(failed.end.notes.is_empty());
}

#[test]
fn a_whole_bedrock_app_disconnected_leaves_the_note_last() {
    let run = Case {
        bedrock: true,
        ..Case::new()
    }
    .no_answer()
    .keys(&[(secs(5), Key::Enter)])
    .run();
    assert_eq!(run.connection.app_disconnects, 1);
    let screen = run.terminal.last();
    assert!(
        screen.contains(&format!(
            "✓ Claude Code is fully disconnected from Archestra\n  {BEDROCK_NOTE}"
        )),
        "{screen}"
    );
    assert_eq!(
        closing_lines(&descriptor("Archestra", "tools+proxy"), &run.end),
        [
            "Archestra is unreachable at https://a.example.com.",
            "Disconnected Claude Code from Archestra.",
            "To connect again, use the Connect page in Archestra.",
            BEDROCK_NOTE,
        ]
    );
}

/// A note that fits the 100 columns of the test terminal.
const SIGN_OUT_NOTE: &str =
    "Claude Code may still hold its sign-in to the MCP gateway. archestra did not find claude.";

#[test]
fn a_sign_out_that_did_not_finish_is_a_note_under_the_disconnect() {
    // The whole app.
    let run = Case {
        sign_out_note: Some(SIGN_OUT_NOTE),
        ..Case::new()
    }
    .no_answer()
    .keys(&[(secs(5), Key::Enter)])
    .run();
    assert_eq!(run.connection.app_disconnects, 1);
    let screen = run.terminal.last();
    assert!(
        screen.contains(&format!(
            "✓ Claude Code is fully disconnected from Archestra\n  {SIGN_OUT_NOTE}"
        )),
        "{screen}"
    );
    assert_eq!(run.end.notes, [SIGN_OUT_NOTE]);
    assert_eq!(
        closing_lines(&descriptor("Archestra", "tools+proxy"), &run.end).last(),
        Some(&SIGN_OUT_NOTE.to_owned())
    );

    // The gateway alone: its sign-out goes with it.
    let tools = Case {
        sign_out_note: Some(SIGN_OUT_NOTE),
        ..Case::new()
    }
    .answers(r#"{"mcp":"down"}"#)
    .keys(&[(secs(10), Key::Y)])
    .run();
    assert_eq!(tools.connection.disconnected_parts, vec![vec!["tools"]]);
    assert!(
        tools
            .terminal
            .last()
            .contains(&format!("  {SIGN_OUT_NOTE}"))
    );
    assert_eq!(tools.end.notes, [SIGN_OUT_NOTE]);

    // The models alone: no sign-out, no note.
    let proxy = Case {
        sign_out_note: Some(SIGN_OUT_NOTE),
        ..Case::new()
    }
    .answers(r#"{"llm":"down"}"#)
    .keys(&[(secs(10), Key::Y)])
    .run();
    assert_eq!(proxy.connection.disconnected_parts, vec![vec!["proxy"]]);
    assert!(!proxy.terminal.saw(SIGN_OUT_NOTE));
    assert!(proxy.end.notes.is_empty());
}

#[test]
fn a_short_terminal_keeps_the_rows_and_the_enter_line() {
    let run = Case {
        resources: "tools",
        height: 6,
        ..Case::new()
    }
    .no_answer()
    .keys(&[(secs(6), Key::Space)])
    .run();
    let panel = run
        .terminal
        .screens
        .iter()
        .rfind(|screen| screen.contains("[Enter]"))
        .expect("the panel showed");
    assert!(panel.contains("Tools · no answer"), "{panel}");
    assert!(panel.contains("To connect again later"), "{panel}");
    assert!(panel.contains("Archestra is unreachable at"), "{panel}");
    assert!(!panel.contains("cannot use its"), "{panel}");
    assert_eq!(panel.lines().count(), 6, "{panel}");
}

/// The keys of the fake terminal, as they would arrive from a person.
#[test]
fn the_fake_terminal_hands_out_keys_in_time() {
    let time: Time = Rc::new(Cell::new(Duration::ZERO));
    let mut terminal = FakeTerminal::new(&time, 5, &[(secs(1), Key::D)]);
    assert_eq!(terminal.read_key(Some(ms(250))).unwrap(), None);
    assert_eq!(time.get(), ms(250));
    assert_eq!(terminal.read_key(None).unwrap(), Some(Key::D));
    assert_eq!(time.get(), secs(1));
    assert!(terminal.read_key(None).is_err());
}

/// The lines that stay on the screen name no command with an address: the
/// person is never asked to type one.
#[test]
fn the_closing_lines_name_no_command_with_an_address() {
    for app_disconnected in [false, true] {
        let end = ScreenEnd {
            health: None,
            skipped: false,
            app_disconnected,
            notes: vec![BEDROCK_NOTE.to_owned()],
        };
        for resources in ["tools", "tools+proxy", "tools+skills"] {
            let lines = closing_lines(&descriptor("Archestra", resources), &end);
            assert!(!lines.is_empty());
            for line in lines {
                assert!(!line.contains("--url"), "{line}");
            }
        }
    }
}
