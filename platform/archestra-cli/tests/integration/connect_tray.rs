//! The tray icon with the commands: a click runs the command against a
//! deployment on this computer and ends with a notification, the menu
//! reads what the commands left, `archestra link` hands a link to a tray
//! icon that runs, and a double-click that set the computer up starts one.

use std::collections::VecDeque;
use std::io::Write;
use std::sync::{Arc, Mutex};

use archestra_cli::connect::commands::setup;
use archestra_cli::connect::events::{EventStream, EventTerminal};
use archestra_cli::contexts::Contexts;
use archestra_cli::contexts::commands::ContextCommand;
use archestra_cli::links::commands::{self as link_commands, HANDED_TO_TRAY, PRESS_ENTER};
use archestra_cli::tray::actions::{
    self, AtLogin, Cancel, Desktop, FileQuestion, Line, Notice, Program, Question, Ran, Runs,
    Seams, TextQuestion,
};
use archestra_cli::tray::model::{self, Action, AppStatus, Entry};
use archestra_cli::tray::snapshot::{self, Sources};
use archestra_cli::tray::status::{Button, Tracked, View};

use super::*;

/// The program of the tray icon, run in this process: the command line of
/// each run, with the machine of the test and no person at the terminal,
/// as a run from the tray icon has none.
struct InProcess<'w> {
    world: &'w World,
    machine: &'w Machine,
    runs: RefCell<Vec<String>>,
}

impl<'w> InProcess<'w> {
    fn new(world: &'w World, machine: &'w Machine) -> Self {
        Self {
            world,
            machine,
            runs: RefCell::default(),
        }
    }
}

impl Program for InProcess<'_> {
    fn run(&self, arguments: &[String], _cancel: &Cancel) -> Ran {
        self.runs.borrow_mut().push(arguments.join(" "));
        let mut words: Vec<&str> = arguments.iter().map(String::as_str).collect();
        // What lets the tray icon ask the run to cancel: nothing asks here.
        words.retain(|word| *word != "--cancel-on-stdin");
        // `--events`: stdout is the events, as `main` makes it.
        let events = words.last() == Some(&"--events");
        if events {
            words.pop();
        }
        let env = self.world.computer.env(false);
        let recorder = Recorder::default();
        let printed = Printed::default();
        let stream = EventStream::to(Box::new(printed.clone()));
        let mut event_terminal = EventTerminal(stream.clone());
        let mut person = Person::away();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: if events { &*stream } else { &recorder },
            terminal: if events {
                &mut event_terminal
            } else {
                &mut person
            },
            system: self.machine,
            options: Options::default(),
        };
        let exit = match words.as_slice() {
            [
                "connect",
                all @ ("--all" | "--again"),
                "--yes",
                "--context",
                name,
            ] => commands::connect(
                &ConnectArgs {
                    all: *all == "--all",
                    again: *all == "--again",
                    context: Some((*name).to_owned()),
                    yes: true,
                    events,
                    ..ConnectArgs::default()
                },
                &mut host,
            ),
            ["connect", app, "--yes", "--context", name] => commands::connect(
                &ConnectArgs {
                    app: Some((*app).to_owned()),
                    context: Some((*name).to_owned()),
                    yes: true,
                    events,
                    ..ConnectArgs::default()
                },
                &mut host,
            ),
            ["connect", "--yes", "--context", name, "--run", run] => commands::connect(
                &ConnectArgs {
                    context: Some((*name).to_owned()),
                    yes: true,
                    run: Some((*run).to_owned()),
                    events,
                    ..ConnectArgs::default()
                },
                &mut host,
            ),
            ["connect", app, "--sign-in", "--yes"] => commands::connect(
                &ConnectArgs {
                    app: Some((*app).to_owned()),
                    sign_in: true,
                    yes: true,
                    events,
                    ..ConnectArgs::default()
                },
                &mut host,
            ),
            ["disconnect", "--all", "--yes"] => commands::disconnect(
                &DisconnectArgs {
                    all: true,
                    yes: true,
                    events,
                    ..DisconnectArgs::default()
                },
                &mut host,
            ),
            ["disconnect", app, "--yes"] | ["disconnect", app, "--forget", "--yes"] => {
                commands::disconnect(
                    &DisconnectArgs {
                        app: Some((*app).to_owned()),
                        forget: words.contains(&"--forget"),
                        yes: true,
                        events,
                        ..DisconnectArgs::default()
                    },
                    &mut host,
                )
            }
            ["context", "use", name] => contexts::commands::run(
                &ContextCommand::Use {
                    name: (*name).to_owned(),
                },
                &mut host,
            ),
            ["context", "disconnect", name] => contexts::commands::run(
                &ContextCommand::Disconnect {
                    name: Some((*name).to_owned()),
                },
                &mut host,
            ),
            ["context", "add", target] => contexts::commands::run(
                &ContextCommand::Add {
                    target: (*target).to_owned(),
                    name: None,
                    use_it: false,
                },
                &mut host,
            ),
            ["context", "remove", name] => contexts::commands::run(
                &ContextCommand::Remove {
                    name: (*name).to_owned(),
                },
                &mut host,
            ),
            other => panic!("the tray icon ran {other:?}"),
        };
        let line = |error: bool| {
            move |text: &String| Line {
                text: text.clone(),
                error,
            }
        };
        let lines = if events {
            printed.lines().iter().map(line(false)).collect()
        } else {
            person
                .said
                .iter()
                .map(line(false))
                .chain(person.warned.iter().map(line(true)))
                .collect()
        };
        Ran {
            code: Some(i32::from(exit.code())),
            lines,
            cancelled: false,
        }
    }
}

/// The stdout of a run with `--events`.
#[derive(Clone, Default)]
struct Printed(Arc<Mutex<Vec<u8>>>);

impl Write for Printed {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().expect("the output").extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Printed {
    fn lines(&self) -> Vec<String> {
        String::from_utf8_lossy(&self.0.lock().expect("the output"))
            .lines()
            .map(str::to_owned)
            .collect()
    }
}

/// The desktop: the answers to the dialogs, and what it showed.
#[derive(Default)]
struct Screen {
    answers: RefCell<VecDeque<bool>>,
    asked: RefCell<Vec<String>>,
    /// The file that the person chooses in the dialog of the system.
    chosen: RefCell<Option<PathBuf>>,
    /// The messages, where a test expects one.
    told: Option<RefCell<Vec<String>>>,
    notices: RefCell<Vec<Notice>>,
    /// The status windows stay open, and what each showed.
    keeps_windows: bool,
    drawn: RefCell<Vec<View>>,
}

impl Screen {
    fn answering(answers: &[bool]) -> Self {
        Self {
            answers: RefCell::new(answers.iter().copied().collect()),
            ..Self::default()
        }
    }

    fn texts(&self) -> Vec<String> {
        self.notices
            .borrow()
            .iter()
            .map(|notice| notice.text.clone())
            .collect()
    }
}

impl Desktop for Screen {
    fn ask(&self, question: &Question) -> bool {
        self.asked.borrow_mut().push(question.text.clone());
        self.answers
            .borrow_mut()
            .pop_front()
            .expect("an answer to the dialog")
    }

    fn tell(&self, text: &str) {
        match &self.told {
            Some(told) => told.borrow_mut().push(text.to_owned()),
            None => panic!("a dialog that no test expects: {text}"),
        }
    }

    fn ask_text(&self, question: &TextQuestion) -> Option<String> {
        panic!("a window that no test expects: {}", question.title);
    }

    fn choose_file(&self, _: &FileQuestion) -> Option<PathBuf> {
        Some(self.chosen.borrow_mut().take().expect("a file to choose"))
    }

    fn notify(&self, notice: Notice) {
        self.notices.borrow_mut().push(notice);
    }

    fn open(&self, url: &str) -> bool {
        panic!("a browser that no test expects: {url}");
    }

    fn show_status(&self, tracked: &Arc<Tracked>) {
        if self.keeps_windows {
            tracked.set_shown(true);
        }
    }

    fn status_changed(&self, tracked: &Arc<Tracked>) {
        self.drawn.borrow_mut().push(tracked.status().view());
    }
}

/// The start at login of the tray icon, in memory.
#[derive(Default)]
struct Login(Cell<bool>);

impl AtLogin for Login {
    fn is_on(&self) -> bool {
        self.0.get()
    }

    fn set(&self, on: bool) -> Result<(), String> {
        self.0.set(on);
        Ok(())
    }
}

impl World {
    /// The contexts of the tray tests: `(name, address)`, the first one
    /// current.
    fn with_tray_contexts(&self, contexts: &[(&str, &str)]) {
        let mut stored = Contexts::empty();
        for (name, address) in contexts {
            stored.add(address, Some(name));
        }
        stored.current = stored.contexts.first().map(|context| context.id.clone());
        contexts::save(&self.computer.home(), &stored).expect("save");
    }

    /// Clicks a line of the menu, as the tray icon does.
    fn click(&self, action: &Action, machine: &Machine, screen: &Screen) -> Vec<String> {
        let env = self.computer.env(false);
        let program = InProcess::new(self, machine);
        let runs = Runs::default();
        let login = Login::default();
        let seams = Seams {
            env: &env,
            runner: &SystemRunner,
            program: &program,
            desktop: screen,
            at_login: &login,
            runs: &runs,
        };
        assert_eq!(actions::perform(action, &seams), actions::After::Nothing);
        assert!(runs.idle());
        program.runs.into_inner()
    }

    /// The lines in the menu now of the apps that this computer has: the
    /// menu lists the others too, as not installed.
    fn app_lines(&self, machine: &Machine) -> Vec<(&'static str, AppStatus)> {
        let env = self.computer.env(false);
        let state = snapshot::read(&Sources {
            env: &env,
            runner: &SystemRunner,
            bridge: machine.bridge(),
            runs: &Runs::default(),
            check: None,
            asked: &[],
            at_login: false,
            signs: false,
        });
        assert_eq!(
            state.apps.iter().map(|app| app.id).collect::<Vec<_>>(),
            archestra_cli::connect::apps::listed_ids().collect::<Vec<_>>()
        );
        state
            .apps
            .into_iter()
            .map(|app| (app.id, app.status))
            .filter(|(_, status)| !matches!(status, AppStatus::NotInstalled))
            .collect()
    }

    /// The line of an app in the menu now, and its submenu, as text.
    fn app_menu(&self, machine: &Machine, label: &str) -> Vec<String> {
        let env = self.computer.env(false);
        let state = snapshot::read(&Sources {
            env: &env,
            runner: &SystemRunner,
            bridge: machine.bridge(),
            runs: &Runs::default(),
            check: None,
            asked: &[],
            at_login: false,
            signs: false,
        });
        // The apps are behind the line of the clients.
        let clients = model::menu(&state)
            .into_iter()
            .find_map(|entry| match entry {
                Entry::Submenu { label, entries, .. } if label.starts_with("Clients · ") => {
                    Some(entries)
                }
                _ => None,
            })
            .unwrap_or_default();
        clients
            .into_iter()
            .find_map(|entry| match entry {
                Entry::Submenu {
                    label: line,
                    detail,
                    entries,
                    ..
                } if line == label => {
                    let mut lines = vec![format!("{line} | {}", detail.unwrap_or_default())];
                    lines.extend(entries.into_iter().map(|entry| match entry {
                        Entry::Note(text) => text,
                        Entry::Separator => "---".to_owned(),
                        Entry::Item { label, .. } => format!("[{label}]"),
                        Entry::Submenu { label, .. } => format!("{label} >"),
                        Entry::Stated { label, .. } => label,
                    }));
                    Some(lines)
                }
                _ => None,
            })
            .unwrap_or_default()
    }
}

#[test]
fn the_menu_connects_and_disconnects_an_app_with_the_deployment() {
    let world = World::new();
    world.with_tray_contexts(&[("lab", &world.mock.base_url)]);
    let machine = Machine::default();
    assert_eq!(
        world.app_lines(&machine),
        [
            ("claude-code", AppStatus::NotConnected),
            ("cursor", AppStatus::NotConnected)
        ]
    );

    let screen = Screen::default();
    let runs = world.click(&Action::Connect { app: "claude-code" }, &machine, &screen);
    assert_eq!(
        runs,
        ["connect claude-code --yes --context lab --events --cancel-on-stdin"]
    );
    assert!(screen.asked.borrow().is_empty(), "a connect asks nothing");
    assert_eq!(screen.texts(), ["Claude Code is connected to Archestra."]);
    let notice = &screen.notices.borrow()[0];
    assert!(!notice.failed);
    assert!(
        notice
            .details
            .iter()
            .any(|line| line.starts_with("Looking for apps on this computer")),
        "{:?}",
        notice.details
    );
    // The approval in the browser, as the command does it.
    assert_eq!(machine.opened.borrow().len(), 1);
    assert!(world.receipt().is_some());
    assert_eq!(
        world.app_lines(&machine)[0],
        ("claude-code", AppStatus::Connected)
    );

    // A no in the dialog: nothing runs.
    let screen = Screen::answering(&[false]);
    let runs = world.click(
        &Action::Disconnect { app: "claude-code" },
        &machine,
        &screen,
    );
    assert!(runs.is_empty());
    assert_eq!(
        *screen.asked.borrow(),
        ["Disconnect Claude Code from Archestra?"]
    );
    assert!(world.receipt().is_some());

    let screen = Screen::answering(&[true]);
    let runs = world.click(
        &Action::Disconnect { app: "claude-code" },
        &machine,
        &screen,
    );
    assert_eq!(
        runs,
        ["disconnect claude-code --yes --events --cancel-on-stdin"]
    );
    assert_eq!(
        screen.texts(),
        ["Claude Code is disconnected from Archestra."]
    );
    assert!(world.receipt().is_none());
    assert_eq!(
        world.app_lines(&machine)[0],
        ("claude-code", AppStatus::NotConnected)
    );
}

/// The window of a connect: its rows come from the events of the real
/// command, from the approval to the sign-in, and it shows the end in place
/// of a notification.
#[test]
fn the_window_of_a_connect_follows_the_command_to_the_sign_in() {
    let world = World::new();
    world.with_tray_contexts(&[("lab", &world.mock.base_url)]);
    let machine = Machine::default();
    let screen = Screen {
        keeps_windows: true,
        ..Screen::default()
    };
    world.click(&Action::Connect { app: "claude-code" }, &machine, &screen);
    assert!(
        screen.notices.borrow().is_empty(),
        "the window shows the end"
    );
    let drawn = screen.drawn.borrow();
    let row_states = |view: &View| -> Vec<String> {
        view.rows
            .iter()
            .map(|row| format!("{} | {}", row.label, row.state))
            .collect()
    };
    // The code to compare while the approval waits.
    let waiting = drawn
        .iter()
        .find(|view| {
            view.rows
                .first()
                .is_some_and(|row| row.state == "Waiting for you")
        })
        .expect("the approval waits");
    assert_eq!(waiting.title, "Approve in your browser");
    assert_eq!(
        waiting.body.as_deref(),
        Some("To connect Claude Code, check that the page shows this code, then approve there.")
    );
    assert!(
        waiting.code.as_deref().is_some_and(|code| !code.is_empty()),
        "{waiting:?}"
    );
    assert_eq!(waiting.rows[0].note, None, "the code is under the body");
    assert!(drawn.iter().any(|view| {
        view.title == "Sign in to the MCP gateway"
            && view.body.as_deref()
                == Some("Finish the sign-in of Claude Code in the browser tab that opened.")
            && view
                .rows
                .last()
                .is_some_and(|row| row.state == "Waiting for you" && row.note.is_none())
    }));
    let end = drawn.last().expect("the end");
    assert!(!end.running);
    assert_eq!(
        (end.title.as_str(), end.body.as_deref()),
        ("Claude Code is connected to Archestra", None)
    );
    let rows = row_states(end);
    assert_eq!(rows[0], "Approval in the browser | Approved");
    assert_eq!(
        rows.last().map(String::as_str),
        Some("Sign-in to the MCP gateway | Signed in")
    );
    assert!(
        rows[1..rows.len() - 1]
            .iter()
            .all(|row| row.ends_with("| Connected")),
        "{rows:#?}"
    );
    assert!(!rows.iter().any(|row| row.contains("Done")), "{rows:#?}");
    // The menu lists the same steps.
    let menu = world.app_menu(&machine, "Claude Code");
    assert_eq!(menu[0], "Claude Code | Connected");
    assert!(
        menu.contains(&"Sign-in to the MCP gateway\tSigned in".to_owned()),
        "{menu:#?}"
    );
    assert!(!menu.contains(&"[Sign in to the MCP gateway]".to_owned()));
}

/// A sign-in that did not finish leaves the app set up: the end says that
/// a sign-in is needed, the menu offers it, and the sign-in from the menu
/// runs the command's sign-in alone.
#[test]
fn a_sign_in_that_did_not_finish_is_needed_and_the_menu_runs_it() {
    let world = World::new();
    world.with_tray_contexts(&[("lab", &world.mock.base_url)]);
    let machine = Machine::default();
    machine
        .captured_ends
        .borrow_mut()
        .push_back(Limited::Ended(false));
    let screen = Screen::default();
    world.click(&Action::Connect { app: "claude-code" }, &machine, &screen);
    assert_eq!(
        screen.texts(),
        ["Claude Code is set up. Sign-in needed: use Sign in to the MCP gateway in the menu."]
    );
    assert!(screen.notices.borrow()[0].failed);
    let menu = world.app_menu(&machine, "Claude Code");
    assert_eq!(menu[0], "Claude Code | Sign-in needed");
    assert!(
        menu.contains(&"Sign-in to the MCP gateway\tFailed".to_owned()),
        "{menu:#?}"
    );
    assert!(
        menu.contains(&"[Sign in to the MCP gateway]".to_owned()),
        "{menu:#?}"
    );

    let screen = Screen::default();
    let runs = world.click(&Action::SignIn { app: "claude-code" }, &machine, &screen);
    assert_eq!(runs, ["connect claude-code --sign-in --yes --events"]);
    assert_eq!(
        screen.texts(),
        ["Claude Code is signed in to the MCP gateway."]
    );
    assert_eq!(
        world.app_menu(&machine, "Claude Code")[0],
        "Claude Code | Connected"
    );
}

#[test]
fn an_approval_that_is_not_given_is_a_notification_with_the_details() {
    let world = World::new();
    world.with_tray_contexts(&[("lab", &world.mock.base_url)]);
    world.mock.decide("denied", 0);
    let (machine, screen) = (Machine::default(), Screen::default());
    world.click(&Action::Connect { app: "claude-code" }, &machine, &screen);
    let notice = &screen.notices.borrow()[0];
    assert!(notice.failed);
    assert!(!notice.details.is_empty());
    assert!(world.receipt().is_none());
}

#[test]
fn the_menu_switches_the_context_as_the_command_does() {
    let world = World::new();
    world.with_tray_contexts(&[
        ("lab", &world.mock.base_url),
        ("main", "https://main.example.com"),
    ]);
    let use_main = Action::UseContext {
        name: "main".to_owned(),
    };
    // A no in the dialog: nothing runs.
    let (machine, screen) = (Machine::default(), Screen::answering(&[false]));
    assert!(world.click(&use_main, &machine, &screen).is_empty());
    assert_eq!(*screen.asked.borrow(), ["Connect to main?"]);

    let screen = Screen::answering(&[true]);
    let runs = world.click(&use_main, &machine, &screen);
    assert_eq!(runs, ["context use main --events --cancel-on-stdin"]);
    assert_eq!(screen.texts(), ["Connected to main."]);
    let current = match contexts::load(&world.computer.home()) {
        contexts::Loaded::Ready(contexts) => contexts.current().map(|context| context.name.clone()),
        other => panic!("contexts: {other:?}"),
    };
    assert_eq!(current.as_deref(), Some("main"));
}

/// "Load new profile…" takes the profile that the Connect page of another
/// deployment downloaded: its deployment is added and used, and the file
/// goes. "Remove…" then disconnects the app that is connected to the
/// deployment, switches away from it and removes it.
#[test]
fn the_menu_adds_a_deployment_from_its_profile_and_removes_one_with_its_apps() {
    let world = World::new().connected();
    let first = context_name(&world.mock.base_url);
    let other = super::contexts_of_the_computer::second_deployment();
    let second = context_name(&other.base_url);
    let machine = Machine::default();
    let downloads = tempfile::tempdir().expect("downloads");
    let profile = downloads.path().join("archestra-context.json");
    std::fs::write(
        &profile,
        json!({
            "format": 1,
            "kind": "archestra-context",
            "baseUrl": other.base_url,
            "deploymentId": "deployment-2",
        })
        .to_string(),
    )
    .expect("a profile");
    let summary = || match contexts::load(&world.computer.home()) {
        contexts::Loaded::Ready(contexts) => contexts
            .contexts
            .iter()
            .map(|context| {
                (
                    context.name.clone(),
                    contexts.current.as_deref() == Some(context.id.as_str()),
                )
            })
            .collect::<Vec<_>>(),
        other => panic!("contexts: {other:?}"),
    };
    let shown = |base_url: &str| base_url.trim_start_matches("http://").to_owned();

    let screen = Screen {
        chosen: RefCell::new(Some(profile.clone())),
        ..Screen::default()
    };
    let runs = world.click(&Action::AddContext, &machine, &screen);
    assert_eq!(
        runs,
        [
            format!("context add {}", profile.display()),
            format!("context use {second} --events --cancel-on-stdin"),
        ]
    );
    assert_eq!(
        screen.texts(),
        [format!(
            "Added {}. Archestra now uses it.",
            shown(&other.base_url)
        )]
    );
    assert_eq!(summary(), [(first.clone(), false), (second.clone(), true)]);
    assert!(!profile.exists(), "the profile did its work");
    // The clients move with the deployment: Claude Code came off the first
    // one, which keeps no setup, so its setup ended there.
    assert!(world.receipt().is_none());
    assert_eq!(world.mock.revokes().len(), 1, "the setup was revoked");

    // A file that is no profile: a message, and nothing changes.
    std::fs::write(&profile, "{}").expect("a file");
    let screen = Screen {
        chosen: RefCell::new(Some(profile.clone())),
        told: Some(RefCell::default()),
        ..Screen::default()
    };
    assert!(
        world
            .click(&Action::AddContext, &machine, &screen)
            .is_empty()
    );
    assert_eq!(
        *screen.told.as_ref().expect("told").borrow(),
        [archestra_cli::tray::actions::NO_PROFILE]
    );

    // The first deployment is not the current one, and no app is connected
    // to it any more: a yes removes it.
    let screen = Screen::answering(&[true]);
    let runs = world.click(
        &Action::RemoveContext {
            name: first.clone(),
        },
        &machine,
        &screen,
    );
    assert_eq!(
        *screen.asked.borrow(),
        [format!(
            "Remove {} from this computer?",
            shown(&world.mock.base_url)
        )]
    );
    assert_eq!(runs, [format!("context remove {first}")]);
    assert_eq!(
        screen.texts(),
        [format!("Removed {}.", shown(&world.mock.base_url))]
    );
    assert_eq!(summary(), [(second.clone(), true)]);

    // The last one goes too: the menu is the one of a new computer.
    let screen = Screen::answering(&[true]);
    world.click(&Action::RemoveContext { name: second }, &machine, &screen);
    assert!(summary().is_empty());
    let env = world.computer.env(false);
    let state = snapshot::read(&Sources {
        env: &env,
        runner: &SystemRunner,
        bridge: machine.bridge(),
        runs: &Runs::default(),
        check: None,
        asked: &[],
        at_login: false,
        signs: false,
    });
    assert!(matches!(
        &model::menu(&state)[0],
        Entry::Submenu { label, .. } if label == "Connection"
    ));
}

/// The link that a Connect page shows to a person who has the program:
/// its deployment is added after a yes, and used.
#[test]
fn a_context_link_adds_the_deployment_of_the_page_and_uses_it() {
    let world = World::new();
    world.with_tray_contexts(&[("main", "https://main.example.com")]);
    let machine = Machine::default();
    let env = world.computer.env(false);
    let program = InProcess::new(&world, &machine);
    let (runs, login) = (Runs::default(), Login::default());
    let encoded = world.mock.base_url.replace(':', "%3A").replace('/', "%2F");
    let link = format!("archestra://context?url={encoded}");
    let host = world.mock.base_url.trim_start_matches("http://").to_owned();
    let follow = |screen: &Screen| {
        actions::follow_link(
            &link,
            &Seams {
                env: &env,
                runner: &SystemRunner,
                program: &program,
                desktop: screen,
                at_login: &login,
                runs: &runs,
            },
        );
    };

    let screen = Screen::answering(&[true]);
    follow(&screen);
    assert_eq!(
        *screen.asked.borrow(),
        [format!("Add the Archestra deployment {host}?")]
    );
    assert_eq!(
        *program.runs.borrow(),
        [
            format!("context add {}", world.mock.base_url),
            format!(
                "context use {} --events --cancel-on-stdin",
                context_name(&world.mock.base_url)
            ),
        ]
    );
    assert_eq!(
        screen.texts(),
        [format!("Added {host}. Archestra now uses it.")]
    );

    // The same link again: it is the deployment in use.
    let screen = Screen::default();
    follow(&screen);
    assert_eq!(
        screen.texts(),
        [format!("{host} is the deployment in use.")]
    );
    assert_eq!(program.runs.borrow().len(), 2);
}

/// A deployment that keeps setups, with Claude Code connected: "Disconnect
/// all" takes it off with its client after a yes, the menu says so, the
/// deployment's "Connect" connects it again with no approval, and
/// "Remove…" ends the setup for good and connects no other deployment.
#[test]
fn the_disconnect_of_a_deployment_takes_its_clients_off_and_its_connect_brings_them_back() {
    let world = World::new();
    let mut keeping = manifest();
    keeping["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeping);
    let world = world.connected();
    let name = context_name(&world.mock.base_url);
    let shown = world.mock.base_url.trim_start_matches("http://").to_owned();
    let machine = Machine::default();
    // The line of the connection, the "Connect" of the deployment (`None`:
    // it has none), the action of "Disconnect all" (`None`: greyed), and
    // the state.
    let lines = || {
        let env = world.computer.env(false);
        let state = snapshot::read(&Sources {
            env: &env,
            runner: &SystemRunner,
            bridge: machine.bridge(),
            runs: &Runs::default(),
            check: None,
            asked: &[],
            at_login: false,
            signs: false,
        });
        let menu = model::menu(&state);
        let Some(Entry::Submenu { label, entries, .. }) = menu.first() else {
            panic!("the line of the connection");
        };
        // The deployment opens its lines: its address, then the line that
        // connects it, if it is not connected.
        let Some(Entry::Submenu {
            detail,
            entries: lines,
            ..
        }) = entries.first()
        else {
            panic!("the line of the deployment");
        };
        assert_eq!(
            lines[..2],
            [Entry::Note(world.mock.base_url.clone()), Entry::Separator]
        );
        let connect = lines.iter().find_map(|line| match line {
            Entry::Item { label, action, .. } if label == "Connect" => {
                Some(action.clone().expect("a click"))
            }
            _ => None,
        });
        let disconnect_all = menu
            .iter()
            .find_map(|line| match line {
                Entry::Item { label, action, .. } if label == "Disconnect all" => {
                    Some(action.clone())
                }
                Entry::Note(label) if label == "Disconnect all" => Some(None),
                _ => None,
            })
            .expect("the line \"Disconnect all\"");
        (
            label.clone(),
            connect,
            disconnect_all,
            detail.as_deref() == Some("Connected"),
            model::health(&state),
        )
    };
    let (label, connect, disconnect_all, connected, _) = lines();
    assert_eq!(label, format!("Connecting to {shown}…"));
    assert!(connected);
    assert_eq!(connect, None, "a connected deployment has no Connect");
    let disconnect = Action::DisconnectContext { name: name.clone() };
    assert_eq!(disconnect_all, Some(disconnect.clone()));

    // A no in the dialog: nothing runs.
    let screen = Screen::answering(&[false]);
    assert!(world.click(&disconnect, &machine, &screen).is_empty());
    assert_eq!(
        *screen.asked.borrow(),
        ["Disconnect all your clients from Archestra?"]
    );
    assert!(world.receipt().is_some());

    // A yes: one run, and the client is remembered.
    let screen = Screen::answering(&[true]);
    let runs = world.click(&disconnect, &machine, &screen);
    assert_eq!(
        runs,
        [format!(
            "context disconnect {name} --events --cancel-on-stdin"
        )]
    );
    assert_eq!(screen.texts(), [format!("Disconnected from {shown}.")]);
    assert!(world.receipt().is_none());
    assert!(world.mock.revokes().is_empty());
    let (label, connect, disconnect_all, connected, health) = lines();
    assert_eq!(label, format!("Disconnected from {shown}"));
    assert!(!connected);
    assert_eq!(health, model::Health::NotConnected);
    let connect = connect.expect("the Connect of the deployment");
    assert_eq!(connect, Action::ConnectContext { name: name.clone() });
    assert_eq!(disconnect_all, None, "greyed: nothing is connected");
    assert_eq!(
        world.app_lines(&machine)[0],
        ("claude-code", AppStatus::Remembered)
    );
    assert_eq!(
        world.app_menu(&machine, "Claude Code"),
        ["Claude Code | Disconnected", "[Connect]"]
    );

    // The deployment's "Connect": connected again after a yes, with no
    // approval, in one window.
    let screen = Screen {
        keeps_windows: true,
        ..Screen::answering(&[true])
    };
    let runs = world.click(&connect, &machine, &screen);
    assert_eq!(*screen.asked.borrow(), [format!("Connect to {shown}?")]);
    assert_eq!(
        runs,
        [format!("context use {name} --events --cancel-on-stdin")]
    );
    assert!(screen.notices.borrow().is_empty(), "the window says it");
    let last = screen.drawn.borrow().last().cloned().expect("the end");
    assert_eq!(last.title, format!("Connected to {shown}"));
    assert_eq!(last.body, None);
    let rows: Vec<String> = last
        .rows
        .iter()
        .map(|row| format!("{} | {}", row.label, row.state))
        .collect();
    // One row for the client, and no approval. The app kept its sign-in:
    // the body would ask for one otherwise.
    assert_eq!(rows, ["Claude Code | Connected"]);
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert!(machine.opened.borrow().is_empty());
    assert!(machine.sign_ins.borrow().is_empty() && machine.captured.borrow().is_empty());
    assert_eq!(
        world.app_lines(&machine)[0],
        ("claude-code", AppStatus::Connected)
    );

    // "Disconnect all" again, then "Connect all" and "Reconnect all": the
    // same client, after a yes, in one window each, with no approval.
    let screen = Screen::answering(&[true]);
    let runs = world.click(&disconnect, &machine, &screen);
    assert_eq!(
        runs,
        [format!(
            "context disconnect {name} --events --cancel-on-stdin"
        )]
    );
    assert_eq!(
        world.app_lines(&machine)[0],
        ("claude-code", AppStatus::Remembered)
    );
    let screen = Screen::answering(&[true]);
    let runs = world.click(&Action::ConnectAll, &machine, &screen);
    assert_eq!(
        *screen.asked.borrow(),
        ["Connect all your clients to Archestra?"]
    );
    assert_eq!(
        runs,
        [format!(
            "connect --all --yes --context {name} --events --cancel-on-stdin"
        )]
    );
    assert_eq!(
        screen.texts(),
        ["Claude Code is connected to Archestra. Connect Cursor on the Connect page."]
    );

    // "Connect all" again: nothing is left to connect. The title says what
    // is connected, the body only what is left (and not the search before
    // it), and the window opens the Connect page.
    let screen = Screen {
        keeps_windows: true,
        ..Screen::answering(&[true])
    };
    world.click(&Action::ConnectAll, &machine, &screen);
    let last = screen.drawn.borrow().last().cloned().expect("the end");
    assert_eq!(
        (last.title.as_str(), last.body.as_deref()),
        (
            "Claude Code is already connected to Archestra",
            Some("Connect Cursor on the Connect page.")
        )
    );
    assert_eq!(
        last.page,
        Some(format!("{}/connection", world.mock.base_url))
    );
    assert_eq!(
        last.buttons(),
        [Button::Details, Button::OpenPage, Button::Close]
    );
    let screen = Screen::answering(&[true]);
    let runs = world.click(&Action::ReconnectAll, &machine, &screen);
    assert_eq!(
        *screen.asked.borrow(),
        ["Reconnect all your clients to Archestra?"]
    );
    assert_eq!(
        runs,
        [format!(
            "connect --again --yes --context {name} --events --cancel-on-stdin"
        )]
    );
    assert_eq!(screen.texts(), ["Claude Code is connected to Archestra."]);
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert!(world.mock.revokes().is_empty());

    // "Remove…" of the connected deployment, with another one in the
    // list: the client is disconnected for good, and the other one is not
    // connected in its place.
    let other = super::contexts_of_the_computer::second_deployment();
    let mut stored = match contexts::load(&world.computer.home()) {
        contexts::Loaded::Ready(contexts) => contexts,
        other => panic!("contexts: {other:?}"),
    };
    stored.add(&other.base_url, Some("staging"));
    contexts::save(&world.computer.home(), &stored).expect("save");
    let screen = Screen::answering(&[true]);
    let runs = world.click(
        &Action::RemoveContext { name: name.clone() },
        &machine,
        &screen,
    );
    assert_eq!(
        *screen.asked.borrow(),
        [format!(
            "Remove {shown} from this computer? Claude Code is disconnected from it."
        )]
    );
    assert_eq!(
        runs,
        [
            "disconnect claude-code --forget --yes --events --cancel-on-stdin".to_owned(),
            format!("context remove {name}"),
        ]
    );
    assert!(world.receipt().is_none());
    assert_eq!(world.mock.revokes().len(), 1, "the setup was revoked");
    // Nothing is connected now: the deployment that is left is not the
    // current one, nothing asked it anything, and the menu says so.
    let left = match contexts::load(&world.computer.home()) {
        contexts::Loaded::Ready(contexts) => contexts,
        other => panic!("contexts: {other:?}"),
    };
    assert_eq!(left.names(), ["staging"]);
    assert!(left.current.is_none());
    assert!(other.starts().is_empty());
    let env = world.computer.env(false);
    let state = snapshot::read(&Sources {
        env: &env,
        runner: &SystemRunner,
        bridge: machine.bridge(),
        runs: &Runs::default(),
        check: None,
        asked: &[],
        at_login: false,
        signs: false,
    });
    let menu = model::menu(&state);
    assert!(matches!(
        &menu[0],
        Entry::Submenu { label, .. } if label == "Not connected"
    ));
    assert_eq!(model::health(&state), model::Health::NotConnected);
    assert!(
        !menu.iter().any(|entry| matches!(
            entry,
            Entry::Submenu { label, .. } if label.starts_with("Clients")
        )),
        "no client has a line with no deployment"
    );
}

#[test]
fn a_link_handed_over_runs_the_connect_of_its_context() {
    let world = World::new();
    world.with_tray_contexts(&[
        ("main", "https://main.example.com"),
        ("lab", &world.mock.base_url),
    ]);
    let machine = Machine::default();
    let env = world.computer.env(false);
    let program = InProcess::new(&world, &machine);
    let (screen, runs, login) = (Screen::default(), Runs::default(), Login::default());
    let encoded = world.mock.base_url.replace(':', "%3A").replace('/', "%2F");
    actions::follow_link(
        &format!("archestra://connect?url={encoded}&app=claude-code"),
        &Seams {
            env: &env,
            runner: &SystemRunner,
            program: &program,
            desktop: &screen,
            at_login: &login,
            runs: &runs,
        },
    );
    assert_eq!(
        *program.runs.borrow(),
        ["connect claude-code --yes --context lab --events --cancel-on-stdin"]
    );
    assert_eq!(screen.texts(), ["Claude Code is connected to Archestra."]);
    assert!(screen.asked.borrow().is_empty());
}

/// The link of a download's run, as the setup hands it over: the connect
/// that the tray icon runs takes the run and connects its app.
#[test]
fn a_link_with_a_run_runs_the_connect_with_the_run() {
    const RUN: &str = "0123456789abcdef0123456789abcdef";
    let world = World::new();
    world.with_tray_contexts(&[("lab", &world.mock.base_url)]);
    world.mock.offer_run(RUN, "claude-code");
    let machine = Machine::default();
    let env = world.computer.env(false);
    let program = InProcess::new(&world, &machine);
    let (screen, runs, login) = (Screen::default(), Runs::default(), Login::default());
    let encoded = world.mock.base_url.replace(':', "%3A").replace('/', "%2F");
    actions::follow_link(
        &format!("archestra://connect?url={encoded}&run={RUN}"),
        &Seams {
            env: &env,
            runner: &SystemRunner,
            program: &program,
            desktop: &screen,
            at_login: &login,
            runs: &runs,
        },
    );
    assert_eq!(
        *program.runs.borrow(),
        [format!(
            "connect --yes --context lab --run {RUN} --events --cancel-on-stdin"
        )]
    );
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(
        world.mock.starts()[0]["run"].as_str(),
        Some(RUN),
        "{:?}",
        world.mock.starts()
    );
    assert_eq!(screen.texts(), ["Claude Code is connected to Archestra."]);
}

#[test]
fn the_check_asks_the_deployment_what_it_offers_and_serves() {
    let world = World::new();
    let home = world.computer.home();
    let check = snapshot::check(&home, &world.mock.base_url);
    assert!(check.reachable);
    assert_eq!(check.update, None);
    assert_eq!(
        check.offered.as_deref(),
        Some(&["claude-code".to_owned(), "pi".to_owned()][..])
    );

    // Another program than the one installed: the update that waits.
    let program = archestra_cli::layout::program_path(&home);
    std::fs::create_dir_all(program.parent().expect("bin")).expect("bin");
    std::fs::write(&program, b"the installed program").expect("program");
    let mut served = manifest();
    served["programVersion"] = json!("9.9.9");
    served["programSha256"] = json!("a".repeat(64));
    world.mock.set_manifest(served);
    assert_eq!(
        snapshot::check(&home, &world.mock.base_url).update,
        Some(Some("9.9.9".to_owned()))
    );

    // An Archestra from before the command answers: it is there, and its
    // Connect page sets up each app.
    for before_the_program in [false, true] {
        world.mock.set_no_manifest(before_the_program);
        let check = snapshot::check(&home, &world.mock.base_url);
        assert!(check.reachable);
        assert_eq!(check.update, None);
        assert_eq!(check.offered.as_deref(), Some(&[][..]));
        assert_eq!(
            check.page_only.len(),
            archestra_cli::connect::apps::APPS.len()
        );
    }

    // An address that closes each connection: no Archestra answers there.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let address = listener.local_addr().expect("address");
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            drop(stream);
        }
    });
    let check = snapshot::check(&home, &format!("http://{address}"));
    assert!(!check.reachable);
    assert_eq!(check.offered, None);
}

/// An icon of a deployment: the one that the deployment's own tests write
/// for this program, else the icon of the program with other pixels.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn brand_icon() -> Vec<u8> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR"));
    if let Ok(icon) = std::fs::read(folder.join("tests/fixtures/brand-icon.ico")) {
        return icon;
    }
    another_icon(0x40)
}

/// The icon of the program with the first row of its first image in
/// another colour: another file with the same images.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
fn another_icon(blue: u8) -> Vec<u8> {
    let folder = Path::new(env!("CARGO_MANIFEST_DIR"));
    let mut icon = std::fs::read(folder.join("assets/archestra.ico")).expect("the icon");
    let offset = u32::from_le_bytes(icon[18..22].try_into().expect("offset")) as usize;
    icon[offset + 40] = blue;
    icon
}

// The deployment's name and icon are shown where there is a tray icon.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
#[test]
fn the_check_takes_the_name_and_the_icon_of_the_deployment() {
    use archestra_cli::program::sha256_hex;
    use archestra_cli::tray::brand::{self, Brand};

    let world = World::new().connected();
    let home = world.computer.home();
    let current = || {
        contexts::load(&home)
            .ready()
            .expect("contexts")
            .current()
            .cloned()
            .expect("the current context")
    };
    let context = current();
    let path = brand::icon_path(&home, &context, false);
    let dark_path = brand::icon_path(&home, &context, true);
    assert!(path.ends_with(format!("contexts/{}/icon.ico", context.id)));
    assert!(dark_path.ends_with(format!("contexts/{}/icon-dark.ico", context.id)));
    let check = || assert!(snapshot::check(&home, &world.mock.base_url).reachable);
    let serve = |name: &str, icon: Value| {
        let mut served = manifest();
        served["appName"] = json!(name);
        served["icon"] = icon;
        world.mock.set_manifest(served);
    };

    // A deployment that names no icon: nothing is asked for or stored.
    check();
    assert!(world.mock.icon_requests().is_empty());
    assert_eq!(Brand::read(&home).icon, None);

    // What the deployment's own tests write as its icon is one that the
    // tray icon can show.
    let icon = brand_icon();
    assert!(brand::usable(&icon), "the icon of the deployment");
    let dark = another_icon(0x80);
    world.mock.serve_icons(Some(&icon), Some(&dark));
    serve(
        "Acme AI",
        json!({ "sha256": sha256_hex(&icon), "darkSha256": sha256_hex(&dark) }),
    );
    check();
    assert_eq!(world.mock.icon_requests(), ["", "theme=dark"]);
    assert_eq!(std::fs::read(&path).expect("the icon"), icon);
    assert_eq!(std::fs::read(&dark_path).expect("the dark icon"), dark);
    // The name of the product follows the manifest too.
    assert_eq!(current().app_name.as_deref(), Some("Acme AI"));
    let shown = Brand::read(&home);
    assert_eq!(shown.name, "Acme AI");
    assert_eq!(*shown.ico(false), icon);
    assert_eq!(*shown.ico(true), dark);
    // The stored files are the ones that the manifest names: no request.
    check();
    assert_eq!(world.mock.icon_requests().len(), 2);

    // Another file than the manifest names, a file that is no icon, one
    // that is too large, no file, and a deployment that does not answer:
    // what is stored stays.
    let newer = another_icon(0xc0);
    let not_an_icon = b"not an icon".to_vec();
    let large = vec![0u8; brand::MAX_ICON_LEN + 1];
    for (served, named) in [
        (Some(&dark), &newer),
        (Some(&not_an_icon), &not_an_icon),
        (Some(&large), &large),
        (None, &newer),
    ] {
        world
            .mock
            .serve_icons(served.map(Vec::as_slice), Some(&dark));
        serve(
            "Acme AI",
            json!({ "sha256": sha256_hex(named), "darkSha256": sha256_hex(&dark) }),
        );
        check();
        assert_eq!(std::fs::read(&path).expect("the icon"), icon);
    }
    assert_eq!(world.mock.icon_requests().len(), 6);
    world.mock.set_no_manifest(true);
    check();
    assert_eq!(std::fs::read(&path).expect("the icon"), icon);
    assert_eq!(std::fs::read(&dark_path).expect("the dark icon"), dark);

    // A new icon, and none for dark surfaces any more.
    world.mock.serve_icons(Some(&newer), None);
    serve(
        "Acme AI",
        json!({ "sha256": sha256_hex(&newer), "darkSha256": null }),
    );
    check();
    assert_eq!(std::fs::read(&path).expect("the icon"), newer);
    assert!(!dark_path.exists());
    assert_eq!(*Brand::read(&home).ico(true), newer);

    // No icon any more: the stored file goes, and the tray icon shows the
    // one of the program. The name went back too.
    serve("Archestra", Value::Null);
    check();
    assert!(!path.exists());
    let shown = Brand::read(&home);
    assert_eq!((shown.name.as_str(), shown.icon), ("Archestra", None));
}

/// Runs `archestra link` as the command line does.
fn follow(
    world: &World,
    link: &str,
    from_os: bool,
    person: &mut Person,
    machine: &Machine,
) -> Exit {
    let env = world.computer.env(false);
    let progress = Recorder::default();
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress: &progress,
        terminal: person,
        system: machine,
        options: Options::default(),
    };
    link_commands::run(link, from_os, &mut host)
}

/// A link from the OS, with a short wait for the tray icon that the run
/// started.
fn follow_with(
    world: &World,
    link: &str,
    person: &mut Person,
    machine: &Machine,
    tray_link_wait: Duration,
) -> Exit {
    let env = world.computer.env(false);
    let progress = Recorder::default();
    let mut options = Options::default();
    options.timings.tray_link_wait = tray_link_wait;
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress: &progress,
        terminal: person,
        system: machine,
        options,
    };
    link_commands::run(link, true, &mut host)
}

#[test]
fn a_link_from_the_os_goes_to_the_tray_icon_that_runs() {
    let world = World::new();
    let machine = Machine {
        tray_runs: true,
        ..Machine::default()
    };
    let link = "archestra://disconnect?app=claude-code";

    let mut person = Person::default();
    assert_eq!(
        follow(&world, link, true, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.said, [HANDED_TO_TRAY]);
    // The window of the run closes at once: no Enter, no question.
    assert!(person.questions.is_empty());
    assert_eq!(*machine.handed.borrow(), [link]);

    // A link typed in a terminal stays in the terminal.
    let mut person = Person::default();
    follow(&world, link, false, &mut person, &machine);
    assert_eq!(machine.handed.borrow().len(), 1);
    assert!(!person.said.contains(&HANDED_TO_TRAY.to_owned()));

    // No tray icon on this system: the link runs in the window.
    let machine = Machine::default();
    let mut person = Person::default();
    follow(&world, link, true, &mut person, &machine);
    assert!(machine.handed.borrow().is_empty());
    assert_eq!(
        person.questions.last().map(String::as_str),
        Some(PRESS_ENTER)
    );
}

#[test]
fn a_link_from_the_os_starts_the_tray_icon_when_none_runs() {
    let world = World::new();
    let link = "archestra://disconnect?app=claude-code";

    // The run starts the tray icon and gives it the link: no window, no
    // question, and no notification of a setup.
    let machine = Machine {
        tray_starts: true,
        tray_takes_once_started: true,
        ..Machine::default()
    };
    let mut person = Person::default();
    assert_eq!(
        follow(&world, link, true, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.said, [HANDED_TO_TRAY]);
    assert!(person.questions.is_empty());
    assert_eq!(*machine.handed.borrow(), [link]);
    assert_eq!(*machine.tray_starts_after_setup.borrow(), [false]);

    // A link typed in a terminal starts nothing.
    let mut person = Person::default();
    follow(&world, link, false, &mut person, &machine);
    assert_eq!(machine.tray_starts_asked.get(), 1);
    assert_eq!(machine.handed.borrow().len(), 1);

    // A tray icon that starts and takes no link: the run follows the link
    // itself, and the person reads its end.
    let deaf = Machine {
        tray_starts: true,
        ..Machine::default()
    };
    let mut person = Person::default();
    follow_with(&world, link, &mut person, &deaf, Duration::from_millis(300));
    assert_eq!(deaf.tray_starts_asked.get(), 1);
    assert!(deaf.handed.borrow().is_empty());
    assert_eq!(
        person.questions.last().map(String::as_str),
        Some(PRESS_ENTER)
    );
}

/// A link from the OS with no terminal and no tray (a Linux desktop with
/// no tray host): the desktop's own dialogs take it, after the tray icon
/// could not. Where they cannot (and no terminal opens either), the run
/// follows the link with no window and says why it stopped. A link in a
/// terminal never goes there.
#[test]
fn a_link_with_no_tray_and_no_terminal_goes_to_the_desktop() {
    let world = World::new().connected();
    let link = "archestra://disconnect?app=claude-code";

    let desktop = Machine {
        follows_without_terminal: true,
        ..Machine::default()
    };
    let mut away = Person::away();
    assert_eq!(follow(&world, link, true, &mut away, &desktop), Exit::Done);
    assert_eq!(desktop.tray_starts_asked.get(), 1, "the tray icon first");
    assert_eq!(*desktop.followed_without_terminal.borrow(), [link]);
    assert!(away.said.is_empty() && away.warned.is_empty());
    assert!(away.questions.is_empty());

    // In a terminal: the run asks there.
    let mut person = Person::default();
    follow(&world, link, true, &mut person, &desktop);
    assert_eq!(desktop.followed_without_terminal.borrow().len(), 1);

    // Nothing on the desktop can ask: the run with no window says why it
    // stopped, in its end. The app stays connected.
    let bare = Machine::default();
    let mut away = Person::away();
    let exit = follow(&world, link, true, &mut away, &bare);
    assert_eq!(*bare.followed_without_terminal.borrow(), [link]);
    assert_eq!(exit, Exit::Usage);
    assert_eq!(away.warned.len(), 1);
    assert!(world.receipt().is_some());
}

#[test]
fn a_double_click_that_starts_the_tray_icon_closes_its_window_by_itself() {
    let world = World::new();
    let run = |by_double_click: bool, person: &mut Person, machine: &Machine| {
        let env = world.computer.env(false);
        let progress = Recorder::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: person,
            system: machine,
            options: Options::default(),
        };
        setup(by_double_click, &mut host)
    };

    let starts = Machine {
        tray_starts: true,
        ..Machine::default()
    };
    let mut person = Person::default();
    assert_eq!(run(true, &mut person, &starts), Exit::Done);
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(starts.tray_starts_asked.get(), 1);

    // `archestra setup` in a terminal starts nothing.
    let mut person = Person::default();
    run(false, &mut person, &starts);
    assert_eq!(starts.tray_starts_asked.get(), 1);

    assert_eq!(*starts.tray_starts_after_setup.borrow(), [true]);

    // A tray icon that does not start: the person reads the end.
    let fails = Machine::default();
    let mut person = Person::default();
    run(true, &mut person, &fails);
    assert_eq!(fails.tray_starts_asked.get(), 1);
    assert_eq!(person.questions, [PRESS_ENTER]);
}

/// Where there is no tray (Linux with no desktop session, as here with no
/// variables) the real program says so, ends with 0 and touches nothing:
/// no lock, no log file, no start at login.
#[cfg(target_os = "linux")]
#[test]
fn the_real_program_has_no_tray_icon_on_this_system() {
    use std::process::{Command, Stdio};

    let world = World::new();
    let home = world.computer.home();
    let before = world.computer.tree();
    for args in [&["tray"][..], &["tray", "--foreground"]] {
        let output = Command::new(env!("CARGO_BIN_EXE_archestra"))
            .args(args)
            .env_clear()
            .env("HOME", &home)
            .stdin(Stdio::null())
            .output()
            .expect("the program runs");
        assert_eq!(output.status.code(), Some(0));
        assert_eq!(
            String::from_utf8_lossy(&output.stdout),
            format!("{}\n", archestra_cli::tray::NO_TRAY)
        );
        assert!(output.stderr.is_empty());
    }
    assert_eq!(world.computer.tree(), before);
    // The help does not offer it.
    let output = Command::new(env!("CARGO_BIN_EXE_archestra"))
        .arg("--help")
        .env_clear()
        .env("HOME", &home)
        .output()
        .expect("the program runs");
    assert!(!String::from_utf8_lossy(&output.stdout).contains("  tray "));
}
