//! The status of a connection: the events of a run (`--events`), the parts
//! of a setup and its sign-in to the MCP gateway in the receipt and in
//! `archestra connect --list`, and the report of both to the deployment.
//! The sign-in is the test machine's, or the stand-in `claude`'s: no test
//! starts a real sign-in or a browser.

use std::io::Write;
use std::sync::{Arc, Mutex};

use archestra_desktop::connect::events::{EventStream, EventTerminal};

use super::*;

/// What `--events` printed, for the test to read.
#[derive(Clone, Default)]
struct Printed(Arc<Mutex<Vec<u8>>>);

impl Write for Printed {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().expect("the output").extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

impl Printed {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().expect("the output").clone()).expect("UTF-8")
    }

    /// Each line is one JSON object, and nothing else is printed.
    fn events(&self) -> Vec<Value> {
        self.text()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap_or_else(|_| panic!("not JSON: {line}")))
            .collect()
    }
}

/// The events without the lines, with the address of the mock replaced.
fn shape(events: &[Value], base_url: &str) -> Vec<Value> {
    events
        .iter()
        .filter(|event| event["event"] != "line")
        .map(|event| {
            let text = event.to_string().replace(base_url, "<deployment>");
            serde_json::from_str(&text).expect("JSON")
        })
        .collect()
}

fn part(part: &str, state: &str, detail: Option<&str>) -> Value {
    let mut event = json!({ "event": "part", "app": "claude-code", "part": part, "state": state });
    if let Some(detail) = detail {
        event["detail"] = json!(detail);
    }
    event
}

const STARTED: &str = r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"},{"part":"proxy","label":"LLM proxy"},{"part":"skills","label":"Skills"},{"part":"plugins","label":"Plugins"}],"signIn":true}"#;

/// The app as a disconnect starts it: the run takes its setup off.
fn started_to_leave() -> Value {
    let mut started: Value = serde_json::from_str(STARTED).expect("JSON");
    started["disconnect"] = json!(true);
    started
}

/// The parts of the fixture plan, each working and then done.
fn parts_done() -> Vec<Value> {
    [
        ("tools", "Added as \"prod_gateway\""),
        (
            "proxy",
            "Claude Code now uses the Archestra LLM proxy with a virtual key made for you",
        ),
        ("skills", "Installed from \"acme-skills\""),
        ("plugins", "Installed from \"acme-skills\""),
    ]
    .into_iter()
    .flat_map(|(name, detail)| {
        [
            part(name, "working", None),
            part(name, "done", Some(detail)),
        ]
    })
    .collect()
}

fn approval() -> Vec<Value> {
    vec![
        json!({ "event": "approval", "state": "waiting", "url": format!("<deployment>{APPROVAL_PATH}") }),
        json!({ "event": "approval", "state": "approved" }),
    ]
}

fn sign_in(states: &[(&str, Option<&str>)]) -> Vec<Value> {
    states
        .iter()
        .map(|(state, detail)| {
            let mut event = json!({ "event": "signIn", "app": "claude-code", "state": state });
            if let Some(detail) = detail {
                event["detail"] = json!(detail);
            }
            event
        })
        .collect()
}

impl World {
    /// A run with `--events`: no person, and stdout is the events.
    fn connect_events(&self, args: ConnectArgs, machine: &Machine) -> (Exit, Vec<Value>) {
        let env = self.computer.env(false);
        let printed = Printed::default();
        let stream = EventStream::to(Box::new(printed.clone()));
        let mut terminal = EventTerminal(stream.clone());
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &*stream,
            terminal: &mut terminal,
            system: machine,
            options: Options::default(),
        };
        let args = ConnectArgs {
            events: true,
            ..args
        };
        let exit = commands::connect(&args, &mut host);
        if std::env::var_os("ARCHESTRA_TEST_SHOW_OUTPUT").is_some() {
            println!(
                "{}",
                printed
                    .text()
                    .replace(&self.mock.base_url, "http://127.0.0.1:PORT")
            );
        }
        (exit, printed.events())
    }

    fn disconnect_events(&self, args: DisconnectArgs) -> (Exit, Vec<Value>) {
        let env = self.computer.env(false);
        let printed = Printed::default();
        let stream = EventStream::to(Box::new(printed.clone()));
        let mut terminal = EventTerminal(stream.clone());
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &*stream,
            terminal: &mut terminal,
            system: &Machine::default(),
            options: Options::default(),
        };
        let args = DisconnectArgs {
            events: true,
            ..args
        };
        let exit = commands::disconnect(&args, &mut host);
        (exit, printed.events())
    }

    /// The deployment says that its result route takes the parts and the
    /// sign-in.
    fn takes_result_details(&self) {
        let mut manifest = manifest();
        manifest["resultFields"] = json!(["parts", "signIn"]);
        self.mock.set_manifest(manifest);
    }

    fn sign_in_state(&self) -> Option<String> {
        self.receipt()
            .and_then(|receipt| receipt.sign_in)
            .map(|sign_in| sign_in.state)
    }
}

fn yes_to(app: &str) -> ConnectArgs {
    ConnectArgs {
        yes: true,
        ..named(app)
    }
}

#[test]
fn the_events_of_a_connect_follow_the_approval_the_parts_and_the_sign_in() {
    let world = World::new();
    let machine = Machine::default();
    let (exit, events) = world.connect_events(world.args(yes_to("claude-code")), &machine);
    assert_eq!(exit, Exit::Done, "{events:#?}");

    let mut expected = approval();
    expected.push(serde_json::from_str(STARTED).expect("JSON"));
    expected.extend(parts_done());
    // The app is signed out of an earlier sign-in after the steps, and then
    // in again.
    expected.extend(sign_in(&[
        ("signing_out", None),
        ("signed_out", None),
        ("waiting", None),
        ("done", None),
    ]));
    expected.push(json!({ "event": "app", "app": "claude-code", "state": "connected" }));
    expected.push(json!({ "event": "end", "code": 0 }));
    assert_eq!(shape(&events, &world.mock.base_url), expected);

    // The lines a person reads come as events too: the steps, what the
    // sign-in printed, and the end. What the sign-out printed stays out. No line names a
    // terminal command.
    let lines: Vec<&str> = events
        .iter()
        .filter(|event| event["event"] == "line")
        .map(|event| event["text"].as_str().expect("a text"))
        .collect();
    assert!(lines.contains(&"Approved."), "{lines:#?}");
    assert!(lines.contains(&"Authenticated."), "{lines:#?}");
    assert!(
        lines.contains(&"  Signing Claude Code out of its earlier sign-in to the MCP gateway."),
        "{lines:#?}"
    );
    assert!(
        !lines.iter().any(|line| line.contains("Signed out of")),
        "{lines:#?}"
    );
    assert!(
        lines.contains(&"  Connection to the MCP gateway: Connected"),
        "{lines:#?}"
    );
    // No line a person reads says "Done" for a sign-in.
    assert!(
        !lines
            .iter()
            .any(|line| line.contains("Connection to the MCP gateway: Done")),
        "{lines:#?}"
    );
    assert!(lines.contains(&"  Claude Code   connected"), "{lines:#?}");
    assert!(
        !lines.iter().any(|line| line.contains("--sign-in")),
        "{lines:#?}"
    );
    // A run with no terminal says nothing of one.
    assert!(
        !lines
            .iter()
            .any(|line| line.to_lowercase().contains("terminal")),
        "{lines:#?}"
    );
    // The secret of the skills marketplace never leaves.
    assert!(
        !events
            .iter()
            .any(|event| event.to_string().contains("token123"))
    );
    assert_eq!(
        *machine.captured.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    // The plan says that `claude mcp login` runs only in a terminal.
    assert_eq!(*machine.captured_in_terminal.borrow(), [true]);
    assert_eq!(world.sign_in_state().as_deref(), Some("done"));
}

#[test]
fn a_declined_approval_ends_the_events_with_nothing_changed() {
    for (decision, state) in [("denied", "declined"), ("expired", "expired")] {
        let world = World::new();
        world.mock.decide(decision, 1);
        let (exit, events) =
            world.connect_events(world.args(yes_to("claude-code")), &Machine::default());
        assert_eq!(exit, Exit::Failed);
        assert_eq!(
            shape(&events, &world.mock.base_url),
            [
                json!({ "event": "approval", "state": "waiting", "url": format!("<deployment>{APPROVAL_PATH}") }),
                json!({ "event": "approval", "state": state }),
                json!({ "event": "end", "code": 1 }),
            ]
        );
        let warned = events.iter().any(|event| {
            event["level"] == "warn"
                && event["text"]
                    .as_str()
                    .is_some_and(|text| text.contains("Nothing was changed."))
        });
        assert!(warned, "{events:#?}");
        assert_eq!(world.computer.tree(), world.before);
    }
}

#[test]
fn a_part_that_fails_fails_every_part_and_the_app() {
    let world = World::new();
    // Claude Code's settings cannot be written: a folder is there.
    let settings = world.computer.home().join(".claude/settings.json");
    let _ = std::fs::remove_file(&settings);
    std::fs::create_dir_all(&settings).expect("a folder");
    let machine = Machine::default();
    let (exit, events) = world.connect_events(world.args(yes_to("claude-code")), &machine);
    assert_eq!(exit, Exit::Failed);
    let shaped = shape(&events, &world.mock.base_url);
    let states: Vec<(String, String)> = shaped
        .iter()
        .filter(|event| event["event"] == "part")
        .map(|event| {
            (
                event["part"].as_str().unwrap_or_default().to_owned(),
                event["state"].as_str().unwrap_or_default().to_owned(),
            )
        })
        .collect();
    let expected: Vec<(String, String)> = [
        ("tools", "working"),
        ("tools", "failed"),
        ("proxy", "failed"),
        ("skills", "failed"),
        ("plugins", "failed"),
    ]
    .iter()
    .map(|(part, state)| ((*part).to_owned(), (*state).to_owned()))
    .collect();
    assert_eq!(states, expected);
    let detail_of = |name: &str| {
        shaped
            .iter()
            .rfind(|event| event["event"] == "part" && event["part"] == name)
            .and_then(|event| event["detail"].as_str())
            .unwrap_or_default()
            .to_owned()
    };
    assert_eq!(detail_of("proxy"), "Not set up: Tools did not work.");
    assert_eq!(detail_of("plugins"), "Not set up: Tools did not work.");
    assert!(
        !detail_of("tools").is_empty() && !detail_of("tools").starts_with("Not set up"),
        "{}",
        detail_of("tools")
    );
    let app = shaped
        .iter()
        .rfind(|event| event["event"] == "app")
        .expect("the end of the app");
    assert_eq!(app["state"], "failed");
    assert!(
        app["text"]
            .as_str()
            .is_some_and(|text| text.contains("was put back")),
        "{app}"
    );
    assert_eq!(shaped.last(), Some(&json!({ "event": "end", "code": 1 })));
    // No sign-in for a setup that is not there.
    assert!(!shaped.iter().any(|event| event["event"] == "signIn"));
    assert!(machine.captured.borrow().is_empty());
    assert!(world.receipt().is_none());
}

#[test]
fn a_sign_in_that_fails_or_runs_out_of_time_leaves_the_app_set_up() {
    for (end, detail) in [
        (Limited::Ended(false), "The sign-in did not finish."),
        (
            Limited::TimedOut,
            "The sign-in did not finish in 5 minutes.",
        ),
    ] {
        let world = World::new();
        let machine = Machine::default();
        machine.captured_ends.borrow_mut().push_back(end);
        let (exit, events) = world.connect_events(world.args(yes_to("claude-code")), &machine);
        assert_eq!(exit, Exit::Done, "{events:#?}");
        let shaped = shape(&events, &world.mock.base_url);
        let tail: Vec<Value> = shaped[shaped.len() - 4..].to_vec();
        let mut expected = sign_in(&[("waiting", None), ("failed", Some(detail))]);
        expected.push(json!({ "event": "app", "app": "claude-code", "state": "connected" }));
        expected.push(json!({ "event": "end", "code": 0 }));
        assert_eq!(tail, expected);
        let says = |wanted: &str| {
            events.iter().any(|event| {
                event["text"]
                    .as_str()
                    .is_some_and(|text| text.contains(wanted))
            })
        };
        assert!(
            says("  Claude Code   connected, sign-in needed"),
            "{events:#?}"
        );
        assert!(
            says(
                "  Connection to the MCP gateway: Did not finish. To connect: Start claude, run /mcp"
            ),
            "{events:#?}"
        );
        assert!(world.receipt().is_some());
        assert_eq!(world.sign_in_state().as_deref(), Some("failed"));
    }
}

#[test]
fn no_sign_in_skips_it_and_the_end_says_how() {
    let world = World::new().connected();
    world.next_setup();
    let machine = Machine::default();
    let args = world.args(ConnectArgs {
        no_sign_in: true,
        ..yes_to("claude-code")
    });
    let calls_before = world.computer.calls().len();
    let (exit, events) = world.connect_events(args, &machine);
    assert_eq!(exit, Exit::Done);
    let shaped = shape(&events, &world.mock.base_url);
    // The sign-out runs all the same: the app keeps no sign-in of the
    // setup it replaced.
    assert_eq!(
        shaped[shaped.len() - 5..],
        [
            json!({ "event": "signIn", "app": "claude-code", "state": "signing_out" }),
            json!({ "event": "signIn", "app": "claude-code", "state": "signed_out" }),
            json!({ "event": "signIn", "app": "claude-code", "state": "skipped" }),
            json!({ "event": "app", "app": "claude-code", "state": "connected" }),
            json!({ "event": "end", "code": 0 }),
        ]
    );
    assert!(machine.captured.borrow().is_empty());
    assert!(machine.sign_ins.borrow().is_empty());
    assert_eq!(world.sign_in_state().as_deref(), Some("needed"));
    // The stand-in was signed out, and not even asked to sign in.
    let calls: Vec<String> = world.computer.calls()[calls_before..]
        .iter()
        .map(|call| call.0.clone())
        .collect();
    assert!(
        calls.contains(&"mcp logout prod_gateway".to_owned()),
        "{calls:?}"
    );
    assert!(
        !calls.iter().any(|call| call.starts_with("mcp login")),
        "{calls:?}"
    );
    let home = world.computer.home();
    let log = home.parent().expect("the test folder").join("claude.log");
    assert!(!Path::new(&format!("{}.signed-in-prod_gateway", log.display())).exists());
}

#[test]
fn yes_runs_the_sign_in_in_the_terminal_and_no_sign_in_does_not() {
    // A person at the terminal and --yes: no question, the sign-in runs.
    let world = World::new();
    let (mut person, machine) = (Person::default(), Machine::default());
    let exit = world.connect(world.args(yes_to("claude-code")), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}", person.text());
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(
        *machine.sign_ins.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    assert!(machine.captured.borrow().is_empty());
    assert!(
        person.has_line("  Connection to the MCP gateway: Connected"),
        "{}",
        person.text()
    );

    // --no-sign-in: no question and no sign-in; the end says how, and the
    // person at a terminal gets the command too.
    let world = World::new();
    let (mut person, machine) = (Person::default(), Machine::default());
    let args = world.args(ConnectArgs {
        no_sign_in: true,
        ..yes_to("claude-code")
    });
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    assert!(person.questions.is_empty());
    assert!(machine.sign_ins.borrow().is_empty());
    assert!(
        person.has_line("  Claude Code   connected, sign-in needed"),
        "{}",
        person.text()
    );
    assert!(
        person.has_line("  Or sign in later with: archestra connect claude-code --sign-in"),
        "{}",
        person.text()
    );
}

#[test]
fn a_sign_in_later_records_and_reports_it() {
    let world = World::new();
    world.takes_result_details();
    let machine = Machine::default();
    let args = world.args(ConnectArgs {
        no_sign_in: true,
        ..yes_to("claude-code")
    });
    assert_eq!(world.connect_events(args, &machine).0, Exit::Done);
    assert_eq!(world.sign_in_state().as_deref(), Some("needed"));

    // `archestra connect claude-code --sign-in`: no deployment to name, no
    // approval, only the sign-in.
    let args = ConnectArgs {
        sign_in: true,
        ..named("claude-code")
    };
    let (exit, events) = world.connect_events(args, &machine);
    assert_eq!(exit, Exit::Done, "{events:#?}");
    let mut expected = vec![
        json!({ "event": "app", "app": "claude-code", "label": "Claude Code", "state": "started", "parts": [], "signIn": true }),
    ];
    expected.extend(sign_in(&[
        ("signing_out", None),
        ("signed_out", None),
        ("waiting", None),
        ("done", None),
    ]));
    expected.push(json!({ "event": "app", "app": "claude-code", "state": "connected" }));
    expected.push(json!({ "event": "end", "code": 0 }));
    assert_eq!(shape(&events, &world.mock.base_url), expected);
    assert_eq!(world.mock.starts().len(), 1);
    assert_eq!(world.sign_in_state().as_deref(), Some("done"));

    // Two reports: the setup (sign-in needed), then the sign-in.
    let bodies = world.mock.result_bodies();
    assert_eq!(bodies.len(), 2, "{bodies:#?}");
    assert_eq!(bodies[0]["signIn"]["state"], "needed");
    assert_eq!(bodies[1]["signIn"]["state"], "done");
    assert!(bodies[1]["signIn"]["at"].is_string());
    assert_eq!(bodies[1]["parts"].as_array().map(Vec::len), Some(4));

    // Signed in already: the app is signed out and in again all the same.
    let (exit, events) = world.connect_events(
        ConnectArgs {
            sign_in: true,
            ..named("claude-code")
        },
        &machine,
    );
    assert_eq!(exit, Exit::Done);
    assert_eq!(machine.captured.borrow().len(), 2);
    assert!(
        !events
            .iter()
            .any(|event| event["detail"] == "Signed in already."),
        "{events:#?}"
    );
    let states: Vec<&Value> = events
        .iter()
        .filter(|event| event["event"] == "signIn")
        .map(|event| &event["state"])
        .collect();
    assert_eq!(states, ["signing_out", "signed_out", "waiting", "done"]);
}

#[test]
fn a_sign_in_of_an_app_that_is_not_connected_is_refused() {
    let world = World::new();
    let (exit, events) = world.connect_events(
        ConnectArgs {
            sign_in: true,
            ..named("claude-code")
        },
        &Machine::default(),
    );
    assert_eq!(exit, Exit::Failed);
    assert!(
        events.iter().any(|event| event["text"]
            == "Claude Code is not connected on this computer. Connect it first."),
        "{events:#?}"
    );
    assert_eq!(events.last(), Some(&json!({ "event": "end", "code": 1 })));
}

#[test]
fn the_report_has_the_parts_and_sign_in_only_for_a_deployment_that_takes_them() {
    // A deployment of before: the result has its two fields, once.
    let world = World::new();
    assert_eq!(
        world
            .connect_events(world.args(yes_to("claude-code")), &Machine::default())
            .0,
        Exit::Done
    );
    let bodies = world.mock.result_bodies();
    assert_eq!(
        bodies,
        [json!({ "token": FIRST_TOKEN, "outcome": "applied" })]
    );

    // A deployment that takes them: the parts and the sign-in, then the
    // sign-in again when it ended.
    let world = World::new();
    world.takes_result_details();
    assert_eq!(
        world
            .connect_events(world.args(yes_to("claude-code")), &Machine::default())
            .0,
        Exit::Done
    );
    let bodies = world.mock.result_bodies();
    assert_eq!(bodies.len(), 2, "{bodies:#?}");
    assert_eq!(bodies[0]["token"], FIRST_TOKEN);
    assert_eq!(bodies[0]["outcome"], "applied");
    assert_eq!(
        bodies[0]["parts"][0],
        json!({ "part": "tools", "label": "Tools", "state": "done", "detail": "Added as \"prod_gateway\"" })
    );
    assert_eq!(bodies[0]["signIn"], json!({ "state": "needed" }));
    assert_eq!(bodies[1]["signIn"]["state"], "done");

    // A deployment that says it takes them and refuses them anyway: the
    // result goes without them, once, and the setup stays.
    let world = World::new();
    world.takes_result_details();
    world.mock.refuse_result_details();
    assert_eq!(
        world
            .connect_events(world.args(yes_to("claude-code")), &Machine::default())
            .0,
        Exit::Done
    );
    assert_eq!(
        world.mock.result_bodies(),
        [json!({ "token": FIRST_TOKEN, "outcome": "applied" })]
    );
    assert_eq!(world.sign_in_state().as_deref(), Some("done"));
}

#[test]
fn a_list_shows_the_parts_and_asks_the_app_about_its_sign_in() {
    let world = World::new();
    let args = world.args(ConnectArgs {
        no_sign_in: true,
        ..yes_to("claude-code")
    });
    assert_eq!(
        world.connect_events(args, &Machine::default()).0,
        Exit::Done
    );

    let list = ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    };
    let mut person = Person::away();
    assert_eq!(
        world.connect(list.clone(), &mut person, &Machine::default()),
        Exit::Done
    );
    let text = person.text();
    let at = person
        .said
        .iter()
        .position(|line| line == "  Claude Code   Sign-in needed")
        .unwrap_or_else(|| panic!("{text}"));
    assert_eq!(
        person.said[at + 1..at + 6],
        [
            "      Tools: Added as \"prod_gateway\"",
            "      LLM proxy: Claude Code now uses the Archestra LLM proxy with a virtual key made for you",
            "      Skills: Installed from \"acme-skills\"",
            "      Plugins: Installed from \"acme-skills\"",
            "      Connection to the MCP gateway: Needed. To connect: Start claude, run /mcp, pick \"prod_gateway\" and sign in.",
        ]
    );
    assert!(
        world
            .computer
            .calls()
            .iter()
            .any(|call| call.0 == "mcp get prod_gateway"),
        "the list asks the app"
    );

    // The app signs in on its own (in Claude Code's /mcp): the list asks
    // it, and says so, while the receipt still says what it recorded.
    let home = world.computer.home();
    let log = home.parent().expect("the test folder").join("claude.log");
    std::fs::write(
        format!("{}.signed-in-prod_gateway", log.display()),
        "signed in\n",
    )
    .expect("signed in");
    let mut person = Person::away();
    let json_list = ConnectArgs { json: true, ..list };
    assert_eq!(
        world.connect(json_list, &mut person, &Machine::default()),
        Exit::Done
    );
    let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
    let app = &listed["apps"][0];
    assert_eq!(app["status"], "connected");
    assert_eq!(app["detail"], "Connected");
    assert_eq!(app["parts"].as_array().map(Vec::len), Some(4));
    assert_eq!(
        app["parts"][3],
        json!({ "part": "plugins", "label": "Plugins", "state": "done", "detail": "Installed from \"acme-skills\"" })
    );
    assert_eq!(app["signIn"]["state"], "done");
    assert_eq!(app["signIn"]["asked"], true);
    assert_eq!(world.sign_in_state().as_deref(), Some("needed"));
}

#[test]
fn a_setup_of_before_lists_as_connected_with_no_parts() {
    let world = World::new().connected();
    // The receipt as the program before this one wrote it: no parts, no
    // sign-in.
    let mut receipt = world.receipt().expect("a receipt");
    receipt.parts.clear();
    receipt.sign_in = None;
    let path = receipt::receipt_path(&world.computer.home(), "claude-code");
    let mut value = serde_json::to_value(&receipt).expect("JSON");
    assert!(value.get("parts").is_none() && value.get("signIn").is_none());
    value["format"] = json!(1);
    std::fs::write(&path, serde_json::to_string_pretty(&value).expect("text")).expect("write");

    let mut person = Person::away();
    let list = ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    };
    assert_eq!(
        world.connect(list, &mut person, &Machine::default()),
        Exit::Done
    );
    let at = person
        .said
        .iter()
        .position(|line| line == "  Claude Code   Connected")
        .unwrap_or_else(|| panic!("{}", person.text()));
    assert!(
        person
            .said
            .get(at + 1)
            .is_none_or(|line| !line.starts_with("      ")),
        "{}",
        person.text()
    );
    // A sign-in of such a setup: it keeps no command.
    let (exit, events) = world.connect_events(
        ConnectArgs {
            sign_in: true,
            ..named("claude-code")
        },
        &Machine::default(),
    );
    assert_eq!(exit, Exit::Failed);
    assert!(
        events.iter().any(|event| event["text"]
            .as_str()
            .is_some_and(|text| text.contains("keeps no sign-in"))),
        "{events:#?}"
    );
}

#[test]
fn the_events_of_a_disconnect_are_the_app_its_sign_out_and_its_parts() {
    let world = World::new().connected();
    let calls_before = world.computer.calls().len();
    let (exit, events) = world.disconnect_events(DisconnectArgs {
        yes: true,
        ..DisconnectArgs::default()
    });
    assert_eq!(exit, Exit::Done, "{events:#?}");
    let mut expected = vec![started_to_leave()];
    expected.extend(sign_in(&[("signing_out", None), ("signed_out", None)]));
    let parts = ["tools", "proxy", "skills", "plugins"];
    expected.extend(parts.iter().map(|name| part(name, "working", None)));
    expected.extend(parts.iter().map(|name| part(name, "done", None)));
    expected.push(json!({ "event": "app", "app": "claude-code", "state": "disconnected" }));
    expected.push(json!({ "event": "end", "code": 0 }));
    assert_eq!(shape(&events, &world.mock.base_url), expected);
    // The stand-in signs out only a server in its settings, as Claude Code
    // does: the sign-out ran before the setup came off, and it is the
    // first call of the app's command in the disconnect.
    let calls: Vec<String> = world.computer.calls()[calls_before..]
        .iter()
        .map(|call| call.0.clone())
        .collect();
    assert_eq!(
        calls.first().map(String::as_str),
        Some("mcp logout prod_gateway"),
        "{calls:?}"
    );
    let lines: Vec<&str> = events
        .iter()
        .filter(|event| event["event"] == "line")
        .map(|event| event["text"].as_str().expect("a text"))
        .collect();
    assert!(
        lines.contains(&"Signing Claude Code out of the MCP gateway."),
        "{lines:#?}"
    );
    let home = world.computer.home();
    let log = home.parent().expect("the test folder").join("claude.log");
    assert!(!Path::new(&format!("{}.signed-in-prod_gateway", log.display())).exists());
    assert_eq!(world.tree_with_the_context_kept(), world.before);
}

#[test]
fn a_sign_out_that_fails_in_a_disconnect_still_takes_the_setup_off_and_says_why() {
    let world = World::new().connected();
    world.computer.fail_calls(&["mcp logout"]);
    let (exit, events) = world.disconnect_events(DisconnectArgs {
        yes: true,
        ..named_disconnect("claude-code")
    });
    assert_eq!(exit, Exit::Done, "{events:#?}");
    let reason = "claude_stub.py was told to fail: mcp logout prod_gateway";
    let mut expected = vec![started_to_leave()];
    expected.extend(sign_in(&[
        ("signing_out", None),
        ("sign_out_failed", Some(reason)),
    ]));
    let parts = ["tools", "proxy", "skills", "plugins"];
    expected.extend(parts.iter().map(|name| part(name, "working", None)));
    expected.extend(parts.iter().map(|name| part(name, "done", None)));
    expected.push(json!({ "event": "app", "app": "claude-code", "state": "disconnected" }));
    expected.push(json!({ "event": "end", "code": 0 }));
    assert_eq!(shape(&events, &world.mock.base_url), expected);
    // The setup is off all the same, and the note says why the app may
    // still hold its sign-in.
    let note = format!("Claude Code may still hold its sign-in to the MCP gateway. {reason}.");
    assert!(
        events.iter().any(|event| event["text"] == note.as_str()),
        "{events:#?}"
    );
    assert!(world.receipt().is_none());
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);
    assert_eq!(world.tree_with_the_context_kept(), world.before);
}

#[test]
fn a_receipt_with_no_sign_out_disconnects_as_before() {
    let world = World::new().connected();
    // The receipt as a program of before wrote it: a sign-in with no
    // sign-out command.
    let path = receipt::receipt_path(&world.computer.home(), "claude-code");
    let mut value: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("read")).expect("JSON");
    assert!(value["signIn"]["signOut"].is_array(), "{value:#}");
    value["signIn"]
        .as_object_mut()
        .expect("signIn")
        .remove("signOut");
    std::fs::write(&path, serde_json::to_string_pretty(&value).expect("text")).expect("write");
    let calls_before = world.computer.calls().len();

    let (exit, events) = world.disconnect_events(DisconnectArgs {
        yes: true,
        ..DisconnectArgs::default()
    });
    assert_eq!(exit, Exit::Done, "{events:#?}");
    let mut started = started_to_leave();
    started.as_object_mut().expect("started").remove("signIn");
    let mut expected = vec![started];
    let parts = ["tools", "proxy", "skills", "plugins"];
    expected.extend(parts.iter().map(|name| part(name, "working", None)));
    expected.extend(parts.iter().map(|name| part(name, "done", None)));
    expected.push(json!({ "event": "app", "app": "claude-code", "state": "disconnected" }));
    expected.push(json!({ "event": "end", "code": 0 }));
    assert_eq!(shape(&events, &world.mock.base_url), expected);
    assert!(
        !world.computer.calls()[calls_before..]
            .iter()
            .any(|call| call.0.starts_with("mcp ")),
        "{:?}",
        world.computer.calls()
    );
    assert_eq!(world.tree_with_the_context_kept(), world.before);
}

fn named_disconnect(app: &str) -> DisconnectArgs {
    DisconnectArgs {
        app: Some(app.to_owned()),
        ..DisconnectArgs::default()
    }
}

/// The cancel of a run (the tray ends the program) ends a sign-in that
/// waits for the browser: the real program, the stand-in `claude` that
/// waits, and the kill of the program.
#[cfg(target_os = "linux")]
#[test]
fn a_cancelled_run_ends_its_sign_in() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    let world = World::new();
    let home = world.computer.home();
    let path = world
        .computer
        .env(false)
        .var("PATH")
        .expect("PATH")
        .to_owned();
    let mut program = Command::new(env!("CARGO_BIN_EXE_archestra"))
        .args([
            "connect",
            "claude-code",
            "--url",
            &world.mock.base_url,
            "--yes",
            "--no-open",
            "--events",
        ])
        .env_clear()
        .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
        .env("HOME", &home)
        .env("PATH", &path)
        .env("CLAUDE_STUB_LOGIN", "wait")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .expect("the program runs");
    let stdout = program.stdout.take().expect("stdout");
    let mut lines = BufReader::new(stdout).lines();
    let waiting = json!({ "event": "signIn", "app": "claude-code", "state": "waiting" });
    let mut seen = Vec::new();
    for line in lines.by_ref() {
        let event: Value = serde_json::from_str(&line.expect("a line")).expect("JSON");
        seen.push(event.clone());
        if event == waiting {
            break;
        }
    }
    assert!(seen.contains(&waiting), "{seen:#?}");
    let pid_file = home
        .parent()
        .expect("the test folder")
        .join("claude.log.login.pid");
    let started = Instant::now();
    let pid = loop {
        if let Ok(text) = std::fs::read_to_string(&pid_file)
            && let Ok(pid) = text.trim().parse::<u32>()
        {
            break pid;
        }
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the sign-in did not start"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    let alive = || {
        Path::new(&format!("/proc/{pid}")).exists()
            && !std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .is_ok_and(|stat| stat.contains(") Z "))
    };
    assert!(alive());
    // The plan's sign-in runs only in a terminal: it got one that no one
    // sees.
    let (sender, events) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in lines.map_while(Result::ok) {
            let _ = sender.send(line);
        }
    });
    let in_terminal = json!({ "event": "line", "level": "output", "text": "In a terminal: yes" });
    let mut later = Vec::new();
    let had_one = loop {
        let Ok(line) = events.recv_timeout(Duration::from_secs(10)) else {
            break false;
        };
        let event: Value = serde_json::from_str(&line).expect("JSON");
        if event == in_terminal {
            break true;
        }
        later.push(event);
    };
    assert!(had_one, "{later:#?}");

    program.kill().expect("the cancel");
    program.wait().expect("the end");
    let ended = Instant::now();
    while alive() {
        assert!(
            ended.elapsed() < Duration::from_secs(10),
            "the sign-in outlived the run"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    // The setup is in place; its sign-in is still needed.
    assert_eq!(world.sign_in_state().as_deref(), Some("needed"));
}

/// Claude Code, connected with the sign-in of this computer, at a
/// deployment that says which setups no longer work (`checks`) or is from
/// before that.
fn connected_with_the_sign_in(checks: bool) -> (World, String) {
    let world = World::new().connected();
    let home = world.computer.home();
    let mut receipt = world.receipt().expect("a receipt");
    receipt.revoke_token = archestra_desktop::grant::marker(&receipt.setup_id);
    std::fs::write(
        receipt::receipt_path(&home, "claude-code"),
        serde_json::to_string_pretty(&receipt).expect("text"),
    )
    .expect("the receipt");
    archestra_desktop::grant::sign_in_for_tests(&home, &world.mock.base_url, "ada@example.com");
    let mut offered = manifest();
    offered["cliGrant"] = json!(true);
    if checks {
        offered["setupCheck"] = json!(true);
    }
    world.mock.set_manifest(offered);
    (world, receipt.setup_id)
}

fn key_deleted() -> Value {
    json!({ "reason": "The key it used for the LLM proxy was deleted.", "remedy": "connect" })
}

impl World {
    /// `archestra connect --list`, and the same with `--json`.
    fn listed(&self) -> (Vec<String>, Value) {
        let list = ConnectArgs {
            list: true,
            ..ConnectArgs::default()
        };
        let mut person = Person::away();
        assert_eq!(
            self.connect(list.clone(), &mut person, &Machine::default()),
            Exit::Done
        );
        let mut as_json = Person::away();
        let json_list = ConnectArgs { json: true, ..list };
        assert_eq!(
            self.connect(json_list, &mut as_json, &Machine::default()),
            Exit::Done
        );
        let listed: Value = serde_json::from_str(&as_json.text()).expect("JSON");
        (person.said, listed["apps"][0].clone())
    }
}

#[test]
fn a_list_says_that_a_setup_no_longer_works_and_what_to_do() {
    let (world, setup) = connected_with_the_sign_in(true);
    let receipt = world.receipt();

    world.mock.check_says(&setup, key_deleted());
    let (lines, app) = world.listed();
    let at = lines
        .iter()
        .position(|line| line == "  Claude Code   No longer works")
        .unwrap_or_else(|| panic!("{lines:?}"));
    assert_eq!(
        lines[at + 1..at + 3],
        [
            "      The key it used for the LLM proxy was deleted.",
            "      Connect it again: `archestra connect claude-code`",
        ]
    );
    assert!(
        !lines.iter().any(|line| line.starts_with("      LLM proxy")),
        "no part of it says that it works: {lines:?}"
    );
    assert_eq!(app["status"], "setup_ended");
    assert_eq!(app["detail"], "No longer works");
    assert_eq!(
        app["ended"],
        json!({
            "reason": "The key it used for the LLM proxy was deleted.",
            "remedy": "connect",
            "howTo": "Connect it again: `archestra connect claude-code`",
        })
    );
    assert_eq!(
        world.mock.checked_setups()[0],
        json!([{ "setupId": setup }])
    );

    // Only an admin can bring it back.
    world.mock.check_says(
        &setup,
        json!({ "reason": "You are no longer a member of the organization.", "remedy": "admin" }),
    );
    let (lines, app) = world.listed();
    assert!(
        lines.contains(&"      Ask an admin of your Archestra to give you access".to_owned()),
        "{lines:?}"
    );
    assert_eq!(app["ended"]["remedy"], "admin");

    // A list changes nothing, here and in Archestra.
    assert_eq!(world.receipt(), receipt);
    assert!(world.mock.refreshes().is_empty());
    assert!(world.mock.revokes().is_empty());
}

#[test]
fn a_list_says_connected_unless_archestra_says_that_the_setup_ended() {
    let connected = |world: &World, why: &str| {
        let (lines, app) = world.listed();
        assert!(
            lines.contains(&"  Claude Code   Connected".to_owned()),
            "{why}: {lines:?}"
        );
        assert_eq!(app["status"], "connected", "{why}");
        assert_eq!(app.get("ended"), None, "{why}");
    };

    let (world, setup) = connected_with_the_sign_in(true);
    connected(&world, "the answer leaves the setup out");
    world.mock.check_says(&setup, Value::Null);
    connected(&world, "it works");
    world.mock.check_says(&setup, key_deleted());
    for status in [
        StatusCode::INTERNAL_SERVER_ERROR,
        StatusCode::TOO_MANY_REQUESTS,
        StatusCode::NOT_FOUND,
        StatusCode::UNAUTHORIZED,
    ] {
        world.mock.refuse_setup_checks(Some(status));
        connected(&world, status.as_str());
    }

    // An Archestra from before the check is not asked.
    let (world, setup) = connected_with_the_sign_in(false);
    world.mock.check_says(&setup, key_deleted());
    connected(&world, "an Archestra of before");
    assert!(world.mock.checked_setups().is_empty());
}

/// What the agent finds: it asks about the setups once, not at each look,
/// also when no answer came, and keeps the last answer when the next one
/// does not come.
#[test]
fn the_agent_finds_the_setups_that_no_longer_work() {
    use archestra_desktop::agent::watch::observe;
    use archestra_desktop::connect::setup_check::LastAnswer;

    let (world, setup) = connected_with_the_sign_in(true);
    let home = world.computer.home();
    let base_url = world.mock.base_url.clone();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .expect("runtime");
    let mut last = LastAnswer::default();
    let look = |last: &mut LastAnswer| {
        let found = runtime.block_on(observe(&home, &base_url, None, last));
        assert!(found.is_whole());
        found
            .ended_setups
            .into_iter()
            .map(|ended| ended.setup_id)
            .collect::<Vec<_>>()
    };

    world
        .mock
        .refuse_setup_checks(Some(StatusCode::BAD_GATEWAY));
    world.mock.check_says(&setup, key_deleted());
    assert!(look(&mut last).is_empty(), "no answer: not known");
    assert!(look(&mut last).is_empty());
    assert_eq!(world.mock.checked_setups().len(), 1, "it waits as long");
    world.mock.refuse_setup_checks(None);
    last.ask_again();
    assert_eq!(look(&mut last), std::slice::from_ref(&setup));
    assert_eq!(look(&mut last), std::slice::from_ref(&setup));
    assert_eq!(
        world.mock.checked_setups().len(),
        2,
        "the last look asked nothing"
    );

    world
        .mock
        .refuse_setup_checks(Some(StatusCode::BAD_GATEWAY));
    last.ask_again();
    assert_eq!(look(&mut last), std::slice::from_ref(&setup));
    assert_eq!(world.mock.checked_setups().len(), 3);

    // It works again.
    world.mock.refuse_setup_checks(None);
    world.mock.check_says(&setup, Value::Null);
    last.ask_again();
    assert!(look(&mut last).is_empty());

    // An Archestra that does not answer: nothing is said of the setups.
    world.mock.check_says(&setup, key_deleted());
    last.ask_again();
    assert_eq!(look(&mut last), [setup]);
    let nowhere = "http://127.0.0.1:9";
    let found = runtime.block_on(observe(&home, nowhere, None, &mut last));
    assert!(!found.reachable && found.ended_setups.is_empty());
}

/// The person turned the LLM proxy off here: Archestra gets to know that the
/// app does without it, as the setup there still has it.
#[test]
fn the_check_names_the_parts_that_the_app_does_not_use_here() {
    let (world, setup) = connected_with_the_sign_in(true);
    let home = world.computer.home();
    let mut receipt = world.receipt().expect("a receipt");
    receipt.turn_off(&[archestra_desktop::connect::plan::Part::Proxy]);
    std::fs::write(
        receipt::receipt_path(&home, "claude-code"),
        serde_json::to_string_pretty(&receipt).expect("text"),
    )
    .expect("the receipt");
    world.listed();
    assert_eq!(
        world.mock.checked_setups()[0],
        json!([{ "setupId": setup, "exclude": ["proxy"] }])
    );
}

/// `archestra ended-setups`, which the tray icon runs: one line of JSON, or
/// nothing and a failure when it is not known.
#[cfg(unix)]
#[test]
fn the_real_program_prints_the_setups_that_no_longer_work() {
    let (world, setup) = connected_with_the_sign_in(true);
    let run = || {
        let output = std::process::Command::new(env!("CARGO_BIN_EXE_archestra"))
            .args(["ended-setups", &world.mock.base_url])
            .env_clear()
            .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
            .env("HOME", world.computer.home())
            .stdin(std::process::Stdio::null())
            .output()
            .expect("the program runs");
        (
            output.status.success(),
            String::from_utf8(output.stdout).expect("UTF-8"),
        )
    };
    world.mock.check_says(&setup, key_deleted());
    let (known, out) = run();
    assert!(known);
    assert_eq!(
        serde_json::from_str::<Value>(&out).expect("JSON"),
        json!([{
            "setupId": setup,
            "reason": "The key it used for the LLM proxy was deleted.",
            "remedy": "connect",
        }])
    );
    world.mock.check_says(&setup, Value::Null);
    assert_eq!(run(), (true, "[]\n".to_owned()));
    world
        .mock
        .refuse_setup_checks(Some(StatusCode::INTERNAL_SERVER_ERROR));
    assert_eq!(run(), (false, String::new()));
}
