//! The check against a local HTTP server, with a stand-in connection and
//! screen. No real network, no terminal.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::Router;
use axum::extract::{Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::routing::get;

use super::*;

#[derive(Clone)]
struct Server {
    health_body: Arc<Mutex<String>>,
    /// (status, body) of the instructions route.
    instructions: Arc<Mutex<(u16, String)>>,
    /// Seconds the instructions route waits before it answers.
    instructions_delay: Arc<Mutex<u64>>,
    health_calls: Arc<AtomicUsize>,
    health_queries: Arc<Mutex<Vec<String>>>,
    bearer: Arc<Mutex<Option<String>>>,
}

impl Server {
    fn new() -> Self {
        Self {
            health_body: Arc::new(Mutex::new(r#"{"mcp":"ok","llm":"ok"}"#.into())),
            instructions: Arc::new(Mutex::new((
                200,
                r#"{"instructions":"Use the gateway."}"#.into(),
            ))),
            instructions_delay: Arc::new(Mutex::new(0)),
            health_calls: Arc::new(AtomicUsize::new(0)),
            health_queries: Arc::new(Mutex::new(Vec::new())),
            bearer: Arc::new(Mutex::new(None)),
        }
    }

    /// Starts the server on its own thread; answers its origin.
    fn start(&self) -> String {
        let state = self.clone();
        let (sender, receiver) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap();
            runtime.block_on(async move {
                let app = Router::new()
                    .route("/v1/health", get(health))
                    .route("/v1/connection-instructions", get(instructions))
                    .with_state(state);
                let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
                sender.send(listener.local_addr().unwrap()).unwrap();
                axum::serve(listener, app).await.unwrap();
            });
        });
        format!("http://{}", receiver.recv().unwrap())
    }
}

async fn health(
    State(server): State<Server>,
    Query(query): Query<Vec<(String, String)>>,
) -> String {
    server.health_calls.fetch_add(1, Ordering::SeqCst);
    server.health_queries.lock().unwrap().push(
        query
            .iter()
            .map(|(key, value)| format!("{key}={value}"))
            .collect::<Vec<_>>()
            .join("&"),
    );
    server.health_body.lock().unwrap().clone()
}

async fn instructions(State(server): State<Server>, headers: HeaderMap) -> (StatusCode, String) {
    *server.bearer.lock().unwrap() = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let delay = *server.instructions_delay.lock().unwrap();
    tokio::time::sleep(Duration::from_secs(delay)).await;
    let (status, body) = server.instructions.lock().unwrap().clone();
    (StatusCode::from_u16(status).unwrap(), body)
}

#[derive(Default)]
struct StandIn {
    parts: Option<BTreeSet<String>>,
    disconnected_parts: Vec<Vec<String>>,
    synced: Vec<(String, String)>,
}

impl StandIn {
    fn with(parts: &[&str]) -> Self {
        Self {
            parts: Some(parts.iter().map(|part| (*part).to_owned()).collect()),
            ..Self::default()
        }
    }
}

impl Connection for StandIn {
    fn connected_parts(&self) -> Option<BTreeSet<String>> {
        self.parts.clone()
    }
    fn disconnect_app(&mut self) -> Result<Vec<String>, String> {
        self.parts = None;
        Ok(Vec::new())
    }
    fn disconnect_parts(&mut self, parts: &[&str]) -> Result<Vec<String>, String> {
        self.disconnected_parts
            .push(parts.iter().map(|part| (*part).to_owned()).collect());
        if let Some(current) = self.parts.as_mut() {
            for part in parts {
                current.remove(*part);
            }
        }
        Ok(Vec::new())
    }
    fn sync_tool_prefix(&mut self, _: &Permissions, old: &str, new: &str) -> bool {
        self.synced.push((old.to_owned(), new.to_owned()));
        true
    }
}

/// A screen that records that it was shown and ends as told.
struct FakeScreen {
    shown: usize,
    end: Option<ScreenEnd>,
    disconnect_app: bool,
}

impl FakeScreen {
    fn never() -> Self {
        Self {
            shown: 0,
            end: None,
            disconnect_app: false,
        }
    }
}

impl Screen for FakeScreen {
    fn show(&mut self, view: ScreenView<'_>, connection: &mut dyn Connection) -> Option<ScreenEnd> {
        self.shown += 1;
        assert!(!view.resources.is_empty());
        if self.disconnect_app {
            connection.disconnect_app().unwrap();
        }
        self.end.clone()
    }
}

struct Setup {
    _dir: tempfile::TempDir,
    context: Context,
}

fn setup(origin: &str) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let context = Context {
        archestra_dir: dir.path().join(".archestra"),
        health_check_off: false,
        codex_home: dir.path().join(".codex"),
    };
    let descriptor = serde_json::json!({
        "format": 1,
        "clientId": "claude-code",
        "label": "Claude Code",
        "appName": "Archestra",
        "origin": origin,
        "command": "claude",
        "toolPrefix": "archestra__",
        "utilitySubcommands": ["auth", "mcp", "--version"],
        "nonInteractiveArgs": ["-p", "--print"],
        "resources": [
            { "part": "proxy", "label": "LLM proxy (Anthropic)", "failName": "LLM proxy (p-1)", "query": "llm", "ref": "p-1" },
            { "part": "tools", "label": "MCP gateway (prod_gateway)", "failName": "MCP gateway (prod-gateway)", "query": "mcp", "ref": "prod-gateway" },
            { "part": "skills", "label": "Skills (acme)", "failName": "skills (acme)", "query": null, "ref": null }
        ],
        "prompt": { "skipSubcommands": ["agents"], "skipFlags": ["--system-prompt"] },
        "instructions": { "url": format!("{origin}/v1/connection-instructions"), "token": "cmi1_secret" },
        "refresh": { "marketplace": "acme", "plugins": ["acme"] },
        "permissions": { "serverName": "prod_gateway", "toolNames": ["run_tool"], "stepId": "claude-code.permissions" }
    });
    let path = descriptor::descriptor_path(&context.archestra_dir, "claude-code");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, descriptor.to_string()).unwrap();
    Setup { _dir: dir, context }
}

fn invocation(tty: bool, arguments: &[&str]) -> Invocation {
    Invocation {
        action: Action::Run,
        app: "claude-code".into(),
        shell: Shell::Sh,
        tty,
        app_arguments: arguments
            .iter()
            .map(|argument| (*argument).to_owned())
            .collect(),
    }
}

fn prompt_file(setup: &Setup) -> PathBuf {
    descriptor::prompt_path(&setup.context.archestra_dir, "claude-code")
}

fn prompt_pair(setup: &Setup) -> Vec<String> {
    vec![
        prompt::PROMPT_FLAG.to_owned(),
        prompt_file(setup).to_string_lossy().into_owned(),
    ]
}

#[test]
fn parses_the_words_of_the_function() {
    let words = |list: &[&str]| {
        list.iter()
            .map(|word| (*word).to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(
        parse(words(&[
            "run",
            "claude-code",
            "--shell",
            "sh",
            "--protocol",
            "1",
            "--tty",
            "--",
            "-p",
            "--tty",
            ""
        ])),
        Some(Invocation {
            action: Action::Run,
            app: "claude-code".into(),
            shell: Shell::Sh,
            tty: true,
            app_arguments: words(&["-p", "--tty", ""]),
        })
    );
    assert_eq!(
        parse(words(&[
            "after-exit",
            "claude-code",
            "--shell",
            "powershell",
            "--protocol",
            "1"
        ]))
        .map(|invocation| (invocation.action, invocation.shell)),
        Some((Action::AfterExit, Shell::PowerShell))
    );
    assert_eq!(
        parse(words(&[
            "run",
            "codex",
            "--shell",
            "sh",
            "--protocol",
            "1",
            "--",
            "exec"
        ]))
        .map(|invocation| (invocation.app, invocation.app_arguments)),
        Some(("codex".to_owned(), words(&["exec"])))
    );
    for bad in [
        &["run", "gemini", "--shell", "sh", "--protocol", "1"][..],
        &["run", "claude-code", "--shell", "fish", "--protocol", "1"],
        &["run", "claude-code", "--shell", "sh", "--protocol", "2"],
        &["run", "claude-code", "--shell", "sh"],
        &["run", "claude-code", "--protocol", "1"],
        &[
            "run",
            "claude-code",
            "--shell",
            "sh",
            "--protocol",
            "1",
            "--later",
        ],
        &[
            "after-exit",
            "claude-code",
            "--shell",
            "sh",
            "--protocol",
            "1",
            "--tty",
        ],
        &["check", "claude-code"],
    ] {
        assert_eq!(parse(words(bad)), None, "{bad:?}");
    }
}

#[test]
fn starts_plainly_without_a_descriptor_or_a_receipt() {
    let server = Server::new();
    let origin = server.start();
    let setup = setup(&origin);
    let mut screen = FakeScreen::never();

    let mut not_connected = StandIn::default();
    assert_eq!(
        check(
            &invocation(false, &[]),
            &setup.context,
            &mut not_connected,
            &mut screen
        ),
        Answer::start_plainly()
    );

    let empty = Context {
        archestra_dir: setup.context.archestra_dir.join("nothing"),
        ..setup.context.clone()
    };
    let mut connected = StandIn::with(&["tools"]);
    assert_eq!(
        check(&invocation(false, &[]), &empty, &mut connected, &mut screen),
        Answer::start_plainly()
    );

    let mut only_launch = StandIn::with(&["launch"]);
    assert_eq!(
        check(
            &invocation(false, &[]),
            &setup.context,
            &mut only_launch,
            &mut screen
        ),
        Answer::start_plainly()
    );
    assert_eq!(server.health_calls.load(Ordering::SeqCst), 0);
}

#[test]
fn a_utility_command_starts_plainly_and_asks_nothing() {
    let server = Server::new();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["tools", "proxy"]);
    let answer = check(
        &invocation(true, &["mcp", "list"]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert_eq!(answer, Answer::start_plainly());
    assert_eq!(server.health_calls.load(Ordering::SeqCst), 0);
    assert!(!prompt_file(&setup).exists());
}

#[test]
fn a_healthy_launch_without_a_terminal_adds_the_instructions() {
    let server = Server::new();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["tools", "proxy", "skills", "launch"]);
    let mut screen = FakeScreen::never();
    let answer = check(
        &invocation(false, &["fix the bug"]),
        &setup.context,
        &mut connection,
        &mut screen,
    );
    assert_eq!(screen.shown, 0);
    assert_eq!(answer.prepend, prompt_pair(&setup));
    assert!(answer.messages.is_empty());
    assert!(answer.run);
    assert_eq!(
        std::fs::read_to_string(prompt_file(&setup)).unwrap(),
        "Use the gateway."
    );
    assert_eq!(
        server.bearer.lock().unwrap().as_deref(),
        Some("Bearer cmi1_secret")
    );
    assert_eq!(
        server.health_queries.lock().unwrap().as_slice(),
        ["mcp=prod-gateway&llm=p-1"]
    );
    assert!(connection.synced.is_empty());
}

#[test]
fn asks_only_about_parts_still_connected() {
    let server = Server::new();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["proxy", "launch"]);
    let answer = check(
        &invocation(false, &[]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert_eq!(
        server.health_queries.lock().unwrap().as_slice(),
        ["llm=p-1"]
    );
    // No gateway: no instructions and no prompt argument.
    assert!(answer.prepend.is_empty());
    assert!(server.bearer.lock().unwrap().is_none());
}

#[test]
fn a_resource_reported_down_gets_one_line() {
    let server = Server::new();
    *server.health_body.lock().unwrap() = "{\n  \"mcp\" : \"down\",\n  \"llm\": \"ok\"\n}".into();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["tools", "proxy", "skills"]);
    let answer = check(
        &invocation(true, &["-p", "hi"]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert_eq!(
        answer.messages,
        [
            "archestra: failed to connect to MCP gateway (prod-gateway) — claude is configured to use it and may fail. Disconnect it from the Archestra /connection page, or run claude interactively to be offered a disconnect."
        ]
    );
    assert!(answer.run);
}

#[test]
fn an_older_deployment_reads_as_healthy() {
    let server = Server::new();
    *server.health_body.lock().unwrap() = "<html>Not Found</html>".into();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["tools", "proxy"]);
    let answer = check(
        &invocation(false, &[]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert!(answer.messages.is_empty());
}

#[test]
fn no_answer_prints_the_outage_lines_and_still_starts() {
    // A server that takes the connection and never answers.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for stream in listener.incoming() {
            held.push(stream);
        }
    });
    let setup = setup(&origin);
    std::fs::create_dir_all(prompt_file(&setup).parent().unwrap()).unwrap();
    std::fs::write(prompt_file(&setup), "Earlier text.").unwrap();
    let mut connection = StandIn::with(&["tools", "proxy"]);
    let started = Instant::now();
    let answer = check(
        &invocation(false, &[]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert!(
        started.elapsed() < Duration::from_secs(5),
        "{:?}",
        started.elapsed()
    );
    assert_eq!(answer.messages.len(), 6);
    assert_eq!(
        answer.messages[0],
        format!("Archestra is unreachable at {origin}.")
    );
    assert_eq!(
        answer.messages[1],
        "Claude Code is still connected to Archestra, so it can report a connection error."
    );
    assert_eq!(
        answer.messages[3],
        "To disconnect instead, start claude in a terminal and press Enter when asked."
    );
    assert!(answer.messages[4].contains("LLM proxy (p-1)"));
    assert!(answer.messages[5].contains("MCP gateway (prod-gateway)"));
    // The instructions kept their earlier text, and still go to the app.
    assert_eq!(
        std::fs::read_to_string(prompt_file(&setup)).unwrap(),
        "Earlier text."
    );
    assert_eq!(answer.prepend, prompt_pair(&setup));
    assert!(answer.run);
}

#[test]
fn instructions_follow_the_answer() {
    let cases: &[(u16, &str, Option<&str>)] = &[
        (200, r#"{"instructions":"New text."}"#, Some("New text.")),
        (200, r#"{"instructions":null}"#, None),
        (200, r#"{"instructions":"   "}"#, None),
        (401, "", None),
        (403, "", None),
        (500, "", Some("Earlier text.")),
        (200, "not json", Some("Earlier text.")),
    ];
    for (status, body, expected) in cases {
        let server = Server::new();
        *server.instructions.lock().unwrap() = (*status, (*body).to_owned());
        let setup = setup(&server.start());
        std::fs::create_dir_all(prompt_file(&setup).parent().unwrap()).unwrap();
        std::fs::write(prompt_file(&setup), "Earlier text.").unwrap();
        let mut connection = StandIn::with(&["tools"]);
        let answer = check(
            &invocation(false, &[]),
            &setup.context,
            &mut connection,
            &mut FakeScreen::never(),
        );
        assert_eq!(
            std::fs::read_to_string(prompt_file(&setup)).ok().as_deref(),
            *expected,
            "{status} {body}"
        );
        assert_eq!(
            answer.prepend.is_empty(),
            expected.is_none(),
            "{status} {body}"
        );
    }
}

#[test]
fn a_stalled_instructions_server_is_bounded() {
    let server = Server::new();
    *server.instructions_delay.lock().unwrap() = 30;
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["tools"]);
    let started = Instant::now();
    let answer = check(
        &invocation(false, &[]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert!(
        started.elapsed() < Duration::from_secs(4),
        "{:?}",
        started.elapsed()
    );
    assert!(answer.run);
    assert!(!prompt_file(&setup).exists());
}

#[test]
fn the_switch_turns_off_the_health_check_only() {
    let server = Server::new();
    let setup = setup(&server.start());
    let context = Context {
        health_check_off: true,
        ..setup.context.clone()
    };
    let mut connection = StandIn::with(&["tools"]);
    let mut screen = FakeScreen::never();
    let answer = check(
        &invocation(true, &[]),
        &context,
        &mut connection,
        &mut screen,
    );
    assert_eq!(server.health_calls.load(Ordering::SeqCst), 0);
    assert_eq!(screen.shown, 0);
    assert_eq!(answer.prepend, prompt_pair(&setup));
}

#[test]
fn the_tool_prefix_follows_the_gateway() {
    let server = Server::new();
    *server.health_body.lock().unwrap() = r#"{"mcp":"ok","mcpToolPrefix":"acme__"}"#.into();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["tools"]);
    check(
        &invocation(false, &[]),
        &setup.context,
        &mut connection,
        &mut FakeScreen::never(),
    );
    assert_eq!(
        connection.synced,
        [("archestra__".to_owned(), "acme__".to_owned())]
    );

    // Not while the gateway is down, and not for the same prefix.
    for body in [
        r#"{"mcp":"down","mcpToolPrefix":"acme__"}"#,
        r#"{"mcp":"ok","mcpToolPrefix":"archestra__"}"#,
    ] {
        *server.health_body.lock().unwrap() = body.into();
        let mut connection = StandIn::with(&["tools"]);
        check(
            &invocation(false, &[]),
            &setup.context,
            &mut connection,
            &mut FakeScreen::never(),
        );
        assert!(connection.synced.is_empty(), "{body}");
    }
}

#[test]
fn a_terminal_shows_the_screen() {
    let server = Server::new();
    *server.health_body.lock().unwrap() = r#"{"mcp":"ok","mcpToolPrefix":"acme__"}"#.into();
    let setup = setup(&server.start());

    // Healthy: the screen's answer counts, and the instructions are added.
    let mut connection = StandIn::with(&["tools"]);
    let mut screen = FakeScreen {
        shown: 0,
        end: Some(ScreenEnd {
            health: Some(Health::from_body(
                br#"{"mcp":"ok","mcpToolPrefix":"acme__"}"#,
            )),
            skipped: false,
            app_disconnected: false,
            notes: Vec::new(),
        }),
        disconnect_app: false,
    };
    let answer = check(
        &invocation(true, &[]),
        &setup.context,
        &mut connection,
        &mut screen,
    );
    assert_eq!(screen.shown, 1);
    assert!(answer.messages.is_empty());
    assert_eq!(answer.prepend, prompt_pair(&setup));
    assert_eq!(connection.synced.len(), 1);

    // Skipped: no prefix sync.
    let mut connection = StandIn::with(&["tools"]);
    screen.end = Some(ScreenEnd {
        skipped: true,
        ..ScreenEnd::default()
    });
    check(
        &invocation(true, &[]),
        &setup.context,
        &mut connection,
        &mut screen,
    );
    assert!(connection.synced.is_empty());

    // The whole app disconnected: it starts plainly.
    let mut connection = StandIn::with(&["tools"]);
    screen.end = Some(ScreenEnd {
        app_disconnected: true,
        ..ScreenEnd::default()
    });
    screen.disconnect_app = true;
    std::fs::remove_file(prompt_file(&setup)).unwrap();
    let answer = check(
        &invocation(true, &[]),
        &setup.context,
        &mut connection,
        &mut screen,
    );
    assert_eq!(answer, Answer::start_plainly());
    assert!(!prompt_file(&setup).exists());
}

#[test]
fn a_gateway_disconnected_on_the_screen_drops_the_instructions() {
    struct DropTools;
    impl Screen for DropTools {
        fn show(
            &mut self,
            _: ScreenView<'_>,
            connection: &mut dyn Connection,
        ) -> Option<ScreenEnd> {
            connection.disconnect_parts(&["tools"]).unwrap();
            Some(ScreenEnd::default())
        }
    }
    let server = Server::new();
    let setup = setup(&server.start());
    // The answer with the instructions can come at any time: before the
    // disconnect, or after it (a slow deployment). Their file must not come
    // back after the gateway is gone.
    for delay in [0, 1] {
        *server.instructions_delay.lock().unwrap() = delay;
        let mut connection = StandIn::with(&["tools", "proxy"]);
        let started = std::time::Instant::now();
        let answer = check(
            &invocation(true, &[]),
            &setup.context,
            &mut connection,
            &mut DropTools,
        );
        assert!(answer.prepend.is_empty());
        assert_eq!(connection.disconnected_parts, [vec!["tools".to_owned()]]);
        assert!(!prompt_file(&setup).exists(), "delay {delay}");
        // The check does not wait for an answer it will not use.
        assert!(started.elapsed() < std::time::Duration::from_millis(900));
    }
}

#[test]
fn a_terminal_that_cannot_be_used_falls_back_to_lines() {
    let server = Server::new();
    *server.health_body.lock().unwrap() = r#"{"llm":"down"}"#.into();
    let setup = setup(&server.start());
    let mut connection = StandIn::with(&["proxy"]);
    let mut screen = FakeScreen::never();
    let answer = check(
        &invocation(true, &[]),
        &setup.context,
        &mut connection,
        &mut screen,
    );
    assert_eq!(screen.shown, 1);
    assert_eq!(answer.messages.len(), 1);
    assert!(answer.messages[0].contains("LLM proxy (p-1)"));
}

#[test]
fn the_refresh_runs_once_a_day_for_skills_with_a_person() {
    let setup = setup("http://127.0.0.1:9");
    let after = |arguments: &[&str]| Invocation {
        action: Action::AfterExit,
        ..invocation(false, arguments)
    };
    let skills = StandIn::with(&["skills"]);
    let due = refresh_due(&after(&[]), &setup.context, &skills, 1_000_000).unwrap();
    assert_eq!(due.command, "claude");
    assert_eq!(due.refresh.marketplace, "acme");
    assert!(refresh_due(&after(&["-p", "x"]), &setup.context, &skills, 1_000_000).is_none());
    assert!(
        refresh_due(
            &after(&[]),
            &setup.context,
            &StandIn::with(&["tools"]),
            1_000_000
        )
        .is_none()
    );
    assert!(
        refresh_due(
            &after(&[]),
            &setup.context,
            &StandIn::with(&["plugins"]),
            1_000_000
        )
        .is_some()
    );
    std::fs::write(&due.stamp, "999999\n").unwrap();
    assert!(refresh_due(&after(&[]), &setup.context, &skills, 1_000_000).is_none());
}

#[test]
fn each_app_has_its_own_switch() {
    let home = Path::new("/home/a");
    let environment = |pairs: &'static [(&'static str, &'static str)]| {
        move |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| std::ffi::OsString::from(value))
        }
    };
    let codex_off = environment(&[("ARCHESTRA_CODEX_GUARD", "0")]);
    assert!(Context::new(home, "codex", codex_off).health_check_off);
    assert!(!Context::new(home, "claude-code", codex_off).health_check_off);
    let claude_off = environment(&[("ARCHESTRA_CLAUDE_GUARD", "0")]);
    assert!(Context::new(home, "claude-code", claude_off).health_check_off);
    assert!(!Context::new(home, "codex", claude_off).health_check_off);
    let on = environment(&[("ARCHESTRA_CODEX_GUARD", "1")]);
    assert!(!Context::new(home, "codex", on).health_check_off);

    assert_eq!(
        Context::new(home, "codex", environment(&[])).codex_home,
        home.join(".codex")
    );
    assert_eq!(
        Context::new(home, "codex", environment(&[("CODEX_HOME", "")])).codex_home,
        home.join(".codex")
    );
    assert_eq!(
        Context::new(home, "codex", environment(&[("CODEX_HOME", "/elsewhere")])).codex_home,
        Path::new("/elsewhere")
    );
}

/// A Codex setup: the proxy with direct tool calls, the gateway, skills.
fn codex_setup(origin: &str) -> Setup {
    let dir = tempfile::tempdir().unwrap();
    let context = Context {
        archestra_dir: dir.path().join(".archestra"),
        health_check_off: false,
        codex_home: dir.path().join("codex-home"),
    };
    let descriptor = serde_json::json!({
        "format": 1,
        "clientId": "codex",
        "label": "Codex",
        "appName": "Archestra",
        "origin": origin,
        "command": "codex",
        "promptName": "Codex",
        "toolPrefix": "archestra__",
        "utilitySubcommands": ["login", "mcp"],
        "nonInteractiveArgs": ["exec"],
        "resources": [
            { "part": "proxy", "label": "LLM proxy (OpenAI)", "failName": "LLM proxy (p-1)", "query": "llm", "ref": "p-1" },
            { "part": "tools", "label": "MCP gateway (prod_gateway)", "failName": "MCP gateway (prod-gateway)", "query": "mcp", "ref": "prod-gateway" },
            { "part": "skills", "label": "Skills (acme)", "failName": "skills (acme)", "query": null, "ref": null }
        ],
        "prompt": { "skipSubcommands": ["debug"], "skipFlags": ["--help"], "style": "codexDeveloperInstructions" },
        "instructions": { "url": format!("{origin}/v1/connection-instructions"), "token": "cmi1_secret" },
        "refresh": {
            "marketplace": "acme",
            "plugins": ["tools"],
            "commands": [
                ["plugin", "marketplace", "upgrade", "acme"],
                ["plugin", "remove", "tools@acme"],
                ["plugin", "add", "tools@acme"]
            ]
        },
        "permissions": null,
        "directTools": true
    });
    let path = descriptor::descriptor_path(&context.archestra_dir, "codex");
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, descriptor.to_string()).unwrap();
    Setup { _dir: dir, context }
}

fn codex_invocation(tty: bool, arguments: &[&str]) -> Invocation {
    Invocation {
        app: "codex".into(),
        ..invocation(tty, arguments)
    }
}

const CODEX_CATALOG: &str = r#"{"models":[{"slug":"gpt-5","tool_mode":"code_mode_only"}]}"#;

/// Codex's model catalog from a stand-in: the calls it got, and its answer.
fn codex_models(answer: Option<&'static str>) -> (Arc<Mutex<Vec<String>>>, Arc<catalog::Runner>) {
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let runner = move |command: &str, arguments: &[&str], _: Duration| {
        seen.lock()
            .unwrap()
            .push(format!("{command} {}", arguments.join(" ")));
        answer.map(|text| text.as_bytes().to_vec())
    };
    (calls, Arc::new(runner))
}

fn codex_check(
    setup: &Setup,
    connection: &mut StandIn,
    arguments: &[&str],
    answer: Option<&'static str>,
) -> (Answer, Vec<String>) {
    let (calls, models) = codex_models(answer);
    let answer = check_with(
        &codex_invocation(false, arguments),
        &setup.context,
        connection,
        &mut FakeScreen::never(),
        models,
    );
    let calls = calls.lock().unwrap().clone();
    (answer, calls)
}

fn catalog_file(setup: &Setup) -> PathBuf {
    descriptor::model_catalog_path(&setup.context.archestra_dir, "codex")
}

fn direct_arguments(catalog: Option<&Path>) -> Vec<String> {
    let mut arguments: Vec<String> = [
        "-c",
        "features.code_mode_host=false",
        "-c",
        "web_search=\"disabled\"",
    ]
    .map(str::to_owned)
    .to_vec();
    if let Some(file) = catalog {
        arguments.push("-c".to_owned());
        arguments.push(format!(
            "model_catalog_json={}",
            prompt::toml_basic_string(&file.to_string_lossy())
        ));
    }
    arguments
}

/// A quiet launch shows no screen and asks the deployment nothing: with
/// the LLM proxy it passes the arguments for direct tool calls and the
/// model catalog, with no prompt and no instructions; without the proxy it
/// starts the app plainly.
#[test]
fn a_quiet_codex_launch_only_makes_the_tool_calls_direct() {
    let server = Server::new();
    let setup = codex_setup(&server.start());
    let path = descriptor::descriptor_path(&setup.context.archestra_dir, "codex");
    let mut descriptor: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
    descriptor["quiet"] = serde_json::json!(true);
    std::fs::write(&path, descriptor.to_string()).unwrap();

    let mut connection = StandIn::with(&["tools", "proxy", "skills", "launch"]);
    let (calls, models) = codex_models(Some(CODEX_CATALOG));
    let mut screen = FakeScreen::never();
    let answer = check_with(
        &codex_invocation(true, &[]),
        &setup.context,
        &mut connection,
        &mut screen,
        models,
    );
    assert!(answer.run);
    assert_eq!(
        answer.prepend,
        direct_arguments(Some(&catalog_file(&setup)))
    );
    assert!(answer.append.is_empty() && answer.messages.is_empty());
    assert_eq!(screen.shown, 0);
    assert_eq!(server.health_calls.load(Ordering::SeqCst), 0);
    assert_eq!(calls.lock().unwrap().len(), 1);

    // No proxy: nothing to pass.
    let mut connection = StandIn::with(&["tools", "launch"]);
    let (answer, _) = codex_check(&setup, &mut connection, &[], Some(CODEX_CATALOG));
    assert!(answer.run && answer.prepend.is_empty());
}

/// `codex exec` on a quiet setup waits for the gateway's tools, and only
/// while Codex still has the gateway and the gateway answers. A session a
/// person starts never gets the argument.
#[test]
fn a_quiet_codex_exec_requires_the_gateway_only_while_it_answers() {
    let server = Server::new();
    let origin = server.start();
    let setup = codex_setup(&origin);
    let path = descriptor::descriptor_path(&setup.context.archestra_dir, "codex");
    let write = |url: &str| {
        let mut descriptor: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        descriptor["quiet"] = serde_json::json!(true);
        descriptor["unattendedGateway"] = serde_json::json!({
            "configLine": "[mcp_servers.prod_gateway]",
            "url": url,
            "arguments": ["-c", "mcp_servers.prod_gateway.required=true"],
        });
        std::fs::write(&path, descriptor.to_string()).unwrap();
    };
    let required = ["-c", "mcp_servers.prod_gateway.required=true"].map(str::to_owned);
    let check = |arguments: &[&str]| {
        let mut connection = StandIn::with(&["tools", "launch"]);
        codex_check(&setup, &mut connection, arguments, None).0
    };
    // Any answer counts: this route is a 404.
    write(&format!("{origin}/v1/mcp/prod-gateway"));

    // Codex does not have the gateway: the override would be a config error.
    assert!(check(&["exec", "hi"]).prepend.is_empty());

    std::fs::create_dir_all(&setup.context.codex_home).unwrap();
    std::fs::write(
        setup.context.codex_home.join("config.toml"),
        "[mcp_servers.prod_gateway]\nurl = \"https://example\"\n",
    )
    .unwrap();
    let answer = check(&["exec", "hi"]);
    assert!(answer.run && answer.messages.is_empty());
    assert_eq!(answer.prepend, required);

    // A person's session, and `exec` as a word of the prompt.
    assert!(check(&[]).prepend.is_empty());
    assert!(check(&["--", "exec"]).prepend.is_empty());

    // The gateway's tools were disconnected.
    let mut connection = StandIn::with(&["proxy", "launch"]);
    let (answer, _) = codex_check(&setup, &mut connection, &["exec", "hi"], None);
    assert!(!answer.prepend.contains(&required[1]));

    // Nothing listens there: the run starts without the gateway.
    write("http://127.0.0.1:9/v1/mcp/prod-gateway");
    let answer = check(&["exec", "hi"]);
    assert!(answer.run && answer.prepend.is_empty());
}

#[test]
fn a_codex_launch_calls_tools_directly_and_gets_the_instructions() {
    let server = Server::new();
    let setup = codex_setup(&server.start());
    std::fs::create_dir_all(&setup.context.codex_home).unwrap();
    std::fs::write(
        setup.context.codex_home.join("config.toml"),
        "developer_instructions = \"Mine \\\"first\\\".\"\n",
    )
    .unwrap();
    let mut connection = StandIn::with(&["tools", "proxy", "skills", "launch"]);
    let (answer, calls) = codex_check(
        &setup,
        &mut connection,
        &["fix the bug"],
        Some(CODEX_CATALOG),
    );
    assert_eq!(calls, ["codex debug models -c model_provider=\"openai\""]);
    let mut expected = direct_arguments(Some(&catalog_file(&setup)));
    expected.extend([
        "-c".to_owned(),
        "developer_instructions=\"Mine \\\"first\\\".\\n\\nUse the gateway.\"".to_owned(),
    ]);
    assert_eq!(answer.prepend, expected);
    assert!(answer.messages.is_empty());
    assert_eq!(
        server.health_queries.lock().unwrap().as_slice(),
        ["mcp=prod-gateway&llm=p-1"]
    );
    let written: serde_json::Value =
        serde_json::from_slice(&std::fs::read(catalog_file(&setup)).unwrap()).unwrap();
    assert_eq!(written["models"][0]["tool_mode"], "direct");
    assert_eq!(written["models"][0]["supports_search_tool"], false);

    // The next launch of the day uses the same catalog. A profile of the
    // user's own keeps its own instructions.
    let mut connection = StandIn::with(&["tools", "proxy"]);
    let (answer, calls) = codex_check(&setup, &mut connection, &["-p", "fast"], None);
    assert!(calls.is_empty());
    assert_eq!(
        answer.prepend,
        direct_arguments(Some(&catalog_file(&setup)))
    );
}

#[test]
fn a_codex_catalog_that_cannot_be_built_leaves_out_only_its_argument() {
    let server = Server::new();
    let setup = codex_setup(&server.start());
    let mut connection = StandIn::with(&["proxy"]);
    let (answer, calls) = codex_check(&setup, &mut connection, &[], None);
    assert_eq!(
        calls,
        [
            "codex debug models -c model_provider=\"openai\"",
            "codex debug models --bundled"
        ]
    );
    // No gateway: no instructions.
    assert_eq!(answer.prepend, direct_arguments(None));
    assert!(answer.run);
    assert!(!catalog_file(&setup).exists());
}

#[test]
fn codex_without_the_proxy_keeps_its_own_tool_calls() {
    let server = Server::new();
    let setup = codex_setup(&server.start());
    let mut connection = StandIn::with(&["tools"]);
    let (answer, calls) = codex_check(&setup, &mut connection, &[], Some(CODEX_CATALOG));
    assert!(calls.is_empty());
    assert_eq!(
        answer.prepend,
        ["-c", "developer_instructions=\"Use the gateway.\""]
    );

    // The proxy disconnected on the screen: no direct tool calls either.
    struct DropProxy;
    impl Screen for DropProxy {
        fn show(
            &mut self,
            _: ScreenView<'_>,
            connection: &mut dyn Connection,
        ) -> Option<ScreenEnd> {
            connection.disconnect_parts(&["proxy"]).unwrap();
            Some(ScreenEnd::default())
        }
    }
    let (_, models) = codex_models(Some(CODEX_CATALOG));
    let mut connection = StandIn::with(&["tools", "proxy"]);
    let answer = check_with(
        &codex_invocation(true, &[]),
        &setup.context,
        &mut connection,
        &mut DropProxy,
        models,
    );
    assert_eq!(
        answer.prepend,
        ["-c", "developer_instructions=\"Use the gateway.\""]
    );
}

#[test]
fn a_codex_utility_or_its_switch() {
    let server = Server::new();
    let setup = codex_setup(&server.start());
    let mut connection = StandIn::with(&["tools", "proxy"]);
    let (answer, calls) = codex_check(&setup, &mut connection, &["login"], Some(CODEX_CATALOG));
    assert_eq!(answer, Answer::start_plainly());
    assert!(calls.is_empty());

    // ARCHESTRA_CODEX_GUARD=0: no health check, the arguments stay.
    let context = Context {
        health_check_off: true,
        ..setup.context.clone()
    };
    let (_, models) = codex_models(Some(CODEX_CATALOG));
    let mut screen = FakeScreen::never();
    let answer = check_with(
        &codex_invocation(true, &["exec", "hi"]),
        &context,
        &mut connection,
        &mut screen,
        models,
    );
    assert_eq!(screen.shown, 0);
    assert_eq!(server.health_calls.load(Ordering::SeqCst), 0);
    let mut expected = direct_arguments(Some(&catalog_file(&setup)));
    expected.extend([
        "-c".to_owned(),
        "developer_instructions=\"Use the gateway.\"".to_owned(),
    ]);
    assert_eq!(answer.prepend, expected);
}

#[test]
fn the_codex_refresh_runs_the_commands_of_its_descriptor() {
    let setup = codex_setup("http://127.0.0.1:9");
    let after = Invocation {
        action: Action::AfterExit,
        ..codex_invocation(false, &[])
    };
    let due = refresh_due(
        &after,
        &setup.context,
        &StandIn::with(&["skills"]),
        1_000_000,
    )
    .unwrap();
    assert_eq!(due.command, "codex");
    assert_eq!(
        refresh::commands(&due.refresh),
        [
            vec!["plugin", "marketplace", "upgrade", "acme"],
            vec!["plugin", "remove", "tools@acme"],
            vec!["plugin", "add", "tools@acme"],
        ]
    );
    let exec = Invocation {
        action: Action::AfterExit,
        ..codex_invocation(false, &["exec", "hi"])
    };
    assert!(
        refresh_due(
            &exec,
            &setup.context,
            &StandIn::with(&["skills"]),
            1_000_000
        )
        .is_none()
    );
}
