//! The events of a run, for `--events`: stdout is then one JSON object per
//! line and nothing else. The tray icon reads them, and so do the tests.
//! The lines a person reads come as `line` events, so a reader loses
//! nothing.
//!
//! The field names and the states are a contract (the tray depends on
//! them): a field may be added, none renamed.
//!
//! ```text
//! {"event":"approval","state":"waiting","url":"…","code":"ABCD-1234"}   waiting, approved, declined, expired
//! {"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"},…],"signIn":true,"disconnect":true}
//! {"event":"part","app":"…","part":"tools","state":"working"}   working, done, needs_step, failed (+ "detail")
//! {"event":"signIn","app":"…","state":"waiting"}       signing_out, signed_out, sign_out_failed, waiting, done, failed, skipped (+ "detail")
//! {"event":"app","app":"…","state":"connected"}        connected, failed (+ "text"), unchanged; disconnected
//! {"event":"line","level":"say|ok|info|warn|output","text":"…"}
//! {"event":"end","code":0}
//! ```
//!
//! - `"signIn": true` on an app that starts: this run touches the app's
//!   sign-in to the MCP gateway (a connect whose plan has a sign-in, a
//!   disconnect whose setup keeps a sign-out command). Left out otherwise.
//! - `"disconnect": true` on an app that starts: the run takes the app's
//!   setup off this computer (it ends `disconnected` or `failed`). Left out
//!   for an app that the run connects. A run that moves the clients of a
//!   deployment has both kinds, and an app can start twice: off one
//!   deployment, then on another.
//! - A connect that leaves the sign-in to the person (a client that
//!   connects again, or one of several first connects of a run) has one
//!   sign-in event after the setup: `done` when the app says that it holds
//!   a sign-in, else `skipped` with how to sign in as its `detail`.
//! - The sign-out of the app comes first where the setup has a command for
//!   it. A connect: `signing_out`, then `signed_out` or `sign_out_failed`
//!   (with `detail`), then the sign-in (`waiting`, then `done`, `failed` or
//!   `skipped`). A disconnect: the app `started`, `signing_out`, `signed_out`
//!   or `sign_out_failed`, then its parts. A setup with no sign-out command
//!   has none of the three.

use std::io::Write;
use std::sync::{Arc, Mutex, PoisonError};

use serde_json::{Value, json};

use super::command::redact;
use super::plain_lines::plain_text;
use super::plan::Part;
use super::progress::{Line, Progress};
use super::terminal::{Choice, Terminal};

/// The approval in the browser.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApprovalState {
    Waiting,
    Approved,
    Declined,
    Expired,
}

/// A part of a setup during a run.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PartState {
    Working,
    Done,
    /// In place, with a step the person does by hand (the detail says it).
    NeedsStep,
    Failed,
}

impl PartState {
    pub fn name(self) -> &'static str {
        match self {
            Self::Working => "working",
            Self::Done => "done",
            Self::NeedsStep => "needs_step",
            Self::Failed => "failed",
        }
    }
}

/// The sign-in of the app to the MCP gateway during a run, and the sign-out
/// that comes before it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignInState {
    /// The app's sign-out starts.
    SigningOut,
    /// The app's sign-in is cleared.
    SignedOut,
    /// The sign-out did not work (the detail says why).
    SignOutFailed,
    Waiting,
    Done,
    Failed,
    Skipped,
}

impl SignInState {
    pub fn name(self) -> &'static str {
        match self {
            Self::SigningOut => "signing_out",
            Self::SignedOut => "signed_out",
            Self::SignOutFailed => "sign_out_failed",
            Self::Waiting => "waiting",
            Self::Done => "done",
            Self::Failed => "failed",
            Self::Skipped => "skipped",
        }
    }
}

/// How an app of the run ended, or that it started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppState {
    Started,
    Connected,
    Failed,
    Unchanged,
    Disconnected,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Event {
    Approval {
        state: ApprovalState,
        url: Option<String>,
        /// With `waiting`: the code the person compares with the one in
        /// the browser.
        code: Option<String>,
    },
    App {
        app: String,
        state: AppState,
        /// With `started`: the name of the app, and the parts of its setup
        /// in the order shown.
        label: Option<String>,
        parts: Vec<Part>,
        /// With `started`: the run touches the app's sign-in to the MCP
        /// gateway.
        sign_in: bool,
        /// With `started`: the run takes the app's setup off this computer.
        disconnect: bool,
        /// With `failed` and `unchanged`: why.
        text: Option<String>,
    },
    Part {
        app: String,
        part: Part,
        state: PartState,
        detail: Option<String>,
    },
    SignIn {
        app: String,
        state: SignInState,
        detail: Option<String>,
    },
    Line(Line),
    End {
        code: u8,
    },
}

impl Event {
    /// An app that starts, with its parts. `sign_in`: the run touches its
    /// sign-in to the MCP gateway.
    pub fn started(app: &str, label: &str, parts: Vec<Part>, sign_in: bool) -> Self {
        Self::App {
            app: app.to_owned(),
            state: AppState::Started,
            label: Some(label.to_owned()),
            parts,
            sign_in,
            disconnect: false,
            text: None,
        }
    }

    /// An app whose setup starts to come off this computer, with its
    /// parts. `sign_in`: the run signs the app out of the MCP gateway.
    pub fn leaving(app: &str, label: &str, parts: Vec<Part>, sign_in: bool) -> Self {
        Self::App {
            app: app.to_owned(),
            state: AppState::Started,
            label: Some(label.to_owned()),
            parts,
            sign_in,
            disconnect: true,
            text: None,
        }
    }

    /// How an app ended.
    pub fn ended(app: &str, state: AppState, text: Option<String>) -> Self {
        Self::App {
            app: app.to_owned(),
            state,
            label: None,
            parts: Vec::new(),
            sign_in: false,
            disconnect: false,
            text,
        }
    }

    /// A state of the app's sign-in, or of the sign-out before it.
    pub fn sign_in(app: &str, state: SignInState, detail: Option<String>) -> Self {
        Self::SignIn {
            app: app.to_owned(),
            state,
            detail,
        }
    }

    /// The JSON object of the event. Each text is free of secrets.
    pub fn to_json(&self) -> Value {
        serde_json::from_str(&self.to_line()).unwrap_or(Value::Null)
    }

    /// The line `--events` prints: the JSON object with `event` first and
    /// the fields in the order of the contract.
    pub fn to_line(&self) -> String {
        object(&self.fields())
    }

    /// Each field with its value as JSON text.
    fn fields(&self) -> Vec<(&'static str, String)> {
        // No secret and no terminal control sequence leaves.
        let clean = |text: &str| redact(&plain_text(text), &[]);
        let mut fields = Vec::new();
        let mut put = |name: &'static str, value: Value| {
            fields.push((name, value.to_string()));
        };
        match self {
            Self::Approval { state, url, code } => {
                put("event", json!("approval"));
                put(
                    "state",
                    json!(match state {
                        ApprovalState::Waiting => "waiting",
                        ApprovalState::Approved => "approved",
                        ApprovalState::Declined => "declined",
                        ApprovalState::Expired => "expired",
                    }),
                );
                if let Some(url) = url {
                    put("url", json!(clean(url)));
                }
                if let Some(code) = code {
                    put("code", json!(clean(code)));
                }
            }
            Self::App {
                app,
                state,
                label,
                parts,
                sign_in,
                disconnect,
                text,
            } => {
                put("event", json!("app"));
                put("app", json!(app));
                if let Some(label) = label {
                    put("label", json!(label));
                }
                put(
                    "state",
                    json!(match state {
                        AppState::Started => "started",
                        AppState::Connected => "connected",
                        AppState::Failed => "failed",
                        AppState::Unchanged => "unchanged",
                        AppState::Disconnected => "disconnected",
                    }),
                );
                if let Some(text) = text {
                    put("text", json!(clean(text)));
                }
                if *state == AppState::Started {
                    let parts: Vec<String> = parts
                        .iter()
                        .map(|part| {
                            object(&[
                                ("part", json!(part.name()).to_string()),
                                ("label", json!(part.label()).to_string()),
                            ])
                        })
                        .collect();
                    fields.push(("parts", format!("[{}]", parts.join(","))));
                    if *sign_in {
                        fields.push(("signIn", json!(true).to_string()));
                    }
                    if *disconnect {
                        fields.push(("disconnect", json!(true).to_string()));
                    }
                }
            }
            Self::Part {
                app,
                part,
                state,
                detail,
            } => {
                put("event", json!("part"));
                put("app", json!(app));
                put("part", json!(part.name()));
                put("state", json!(state.name()));
                if let Some(detail) = detail {
                    put("detail", json!(clean(detail)));
                }
            }
            Self::SignIn { app, state, detail } => {
                put("event", json!("signIn"));
                put("app", json!(app));
                put("state", json!(state.name()));
                if let Some(detail) = detail {
                    put("detail", json!(clean(detail)));
                }
            }
            Self::Line(line) => {
                put("event", json!("line"));
                put(
                    "level",
                    json!(match line {
                        Line::Say(_) => "say",
                        Line::Ok(_) => "ok",
                        Line::Info(_) => "info",
                        Line::Warn(_) => "warn",
                        Line::Output(_) => "output",
                    }),
                );
                put("text", json!(clean(line.text())));
            }
            Self::End { code } => {
                put("event", json!("end"));
                put("code", json!(code));
            }
        }
        fields
    }
}

/// A JSON object of fields whose values are JSON text, in their order.
fn object(fields: &[(&str, String)]) -> String {
    let fields: Vec<String> = fields
        .iter()
        .map(|(name, value)| format!("{}:{value}", Value::from(*name)))
        .collect();
    format!("{{{}}}", fields.join(","))
}

/// Where the events of `--events` go: one JSON object per line.
pub struct EventStream {
    out: Mutex<Box<dyn Write + Send>>,
}

impl EventStream {
    /// The stdout of this process.
    pub fn stdout() -> Arc<Self> {
        Arc::new(Self {
            out: Mutex::new(Box::new(std::io::stdout())),
        })
    }

    /// Any writer, for tests.
    pub fn to(out: Box<dyn Write + Send>) -> Arc<Self> {
        Arc::new(Self {
            out: Mutex::new(out),
        })
    }

    pub fn emit(&self, event: &Event) {
        // A line with nothing on it is only the layout of a terminal.
        if let Event::Line(line) = event
            && line.text().trim().is_empty()
        {
            return;
        }
        let mut out = self.out.lock().unwrap_or_else(PoisonError::into_inner);
        // A reader that went away loses the rest; the run goes on.
        let _ = writeln!(out, "{}", event.to_line());
        let _ = out.flush();
    }
}

impl Progress for EventStream {
    fn line(&self, line: Line) {
        self.emit(&Event::Line(line));
    }

    fn event(&self, event: &Event) {
        self.emit(event);
    }
}

/// The terminal of a run with `--events`: no person to ask, and every line
/// an event.
pub struct EventTerminal(pub Arc<EventStream>);

impl Terminal for EventTerminal {
    fn is_interactive(&self) -> bool {
        false
    }

    fn say(&mut self, line: &str) {
        self.0.emit(&Event::Line(Line::Say(line.to_owned())));
    }

    fn warn(&mut self, line: &str) {
        self.0.emit(&Event::Line(Line::Warn(line.to_owned())));
    }

    fn choose(&mut self, _choices: &mut [Choice], _action: &str) -> bool {
        false
    }

    fn confirm(&mut self, _question: &str, _default_yes: bool) -> bool {
        false
    }

    fn ask(&mut self, _question: &str) -> Option<String> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A writer whose bytes a test reads afterwards.
    #[derive(Clone, Default)]
    struct Shared(Arc<Mutex<Vec<u8>>>);

    impl Write for Shared {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("the buffer").extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn each_event_is_one_line_of_json_with_the_names_of_the_contract() {
        let shared = Shared::default();
        let stream = EventStream::to(Box::new(shared.clone()));
        let mut terminal = EventTerminal(stream.clone());
        stream.emit(&Event::Approval {
            state: ApprovalState::Waiting,
            url: Some("https://archestra.example.com/connection/approve?request=r1".to_owned()),
            code: Some("ABCD-1234".to_owned()),
        });
        stream.emit(&Event::started(
            "claude-code",
            "Claude Code",
            vec![Part::Tools, Part::Proxy],
            true,
        ));
        stream.emit(&Event::started("pi", "Pi", vec![Part::Proxy], false));
        stream.emit(&Event::Part {
            app: "claude-code".to_owned(),
            part: Part::Plugins,
            state: PartState::NeedsStep,
            detail: Some("Run 'claude plugin install x'.".to_owned()),
        });
        stream.emit(&Event::sign_in(
            "claude-code",
            SignInState::SigningOut,
            None,
        ));
        stream.emit(&Event::sign_in("claude-code", SignInState::SignedOut, None));
        stream.emit(&Event::sign_in(
            "claude-code",
            SignInState::SignOutFailed,
            Some("archestra did not find claude.".to_owned()),
        ));
        stream.emit(&Event::SignIn {
            app: "claude-code".to_owned(),
            state: SignInState::Skipped,
            detail: None,
        });
        stream.emit(&Event::ended(
            "claude-code",
            AppState::Failed,
            Some("Step \"x\" did not work.".to_owned()),
        ));
        terminal.say("");
        terminal.say("Approved.");
        stream.line(Line::Output(
            "cloning https://user:secret@git.example.com/archestra_skl_abc/repo".to_owned(),
        ));
        // What a command wrote for a screen: only its text.
        stream.line(Line::Output(
            "\u{1b}]0;claude\u{7}\u{1b}[1mSigned in\u{1b}[0m.".to_owned(),
        ));
        stream.emit(&Event::End { code: 0 });

        let text = String::from_utf8(shared.0.lock().expect("the buffer").clone()).expect("UTF-8");
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(
            lines,
            [
                r#"{"event":"approval","state":"waiting","url":"https://archestra.example.com/connection/approve?request=r1","code":"ABCD-1234"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"},{"part":"proxy","label":"LLM proxy"}],"signIn":true}"#,
                r#"{"event":"app","app":"pi","label":"Pi","state":"started","parts":[{"part":"proxy","label":"LLM proxy"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"plugins","state":"needs_step","detail":"Run 'claude plugin install x'."}"#,
                r#"{"event":"signIn","app":"claude-code","state":"signing_out"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"signed_out"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"sign_out_failed","detail":"archestra did not find claude."}"#,
                r#"{"event":"signIn","app":"claude-code","state":"skipped"}"#,
                r#"{"event":"app","app":"claude-code","state":"failed","text":"Step \"x\" did not work."}"#,
                r#"{"event":"line","level":"say","text":"Approved."}"#,
                r#"{"event":"line","level":"output","text":"cloning https://***@git.example.com/***/repo"}"#,
                r#"{"event":"line","level":"output","text":"Signed in."}"#,
                r#"{"event":"end","code":0}"#,
            ]
        );
    }
}
