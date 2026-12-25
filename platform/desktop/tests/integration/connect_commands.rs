//! `archestra connect` and `archestra disconnect` as commands: a deployment
//! on this computer, a scratch home folder with a stand-in `claude`, and a
//! scripted person at the terminal. The last test runs the real program.

use std::cell::{Cell, RefCell};
use std::collections::{BTreeMap, VecDeque};
use std::io;
use std::path::{Path, PathBuf};
use std::time::Duration;

use archestra_desktop::agent::autostart::Status;
use archestra_desktop::connect::cancel::CancelRequest;
use archestra_desktop::connect::command::{CommandEnv, Limited};
use archestra_desktop::connect::commands::{self, ConnectArgs, DisconnectArgs, Exit, Host, System};
use archestra_desktop::connect::install::Installed;
use archestra_desktop::connect::manifest::Manifest;
use archestra_desktop::connect::remote::Remote;
use archestra_desktop::connect::terminal::{Choice, Terminal};
use archestra_desktop::connect::{
    Options, Plan, Recorder, Stop, StopAt, SystemRunner, config, pending, receipt,
};
use archestra_desktop::contexts::{self, BridgeControl};
use archestra_desktop::links::register::Registered;
use axum::http::StatusCode;
use serde_json::{Value, json};

use crate::connect::{Computer, FIXTURES};
use crate::mock_deployment::{APPROVAL_PATH, MockDeployment};

const EVERYTHING: &str = "claude-code-all-macos.json";
const FIXTURE_ORIGIN: &str = "https://archestra.example.com";
const FIRST_TOKEN: &str = "archestra_cst_fixture_revoke_token";
const FIRST_SETUP: &str = "00000000-0000-4000-8000-000000000001";
const SECOND_TOKEN: &str = "archestra_cst_second_revoke_token";
const SECOND_SETUP: &str = "00000000-0000-4000-8000-000000000002";

/// A person at the terminal, with the answers a test gives them.
#[derive(Default)]
struct Person {
    /// No person: questions cannot be asked.
    away: bool,
    said: Vec<String>,
    warned: Vec<String>,
    /// For each checklist: the rows to tick or untick, and whether the
    /// person goes on. With none left, the person goes on as it is.
    checklists: VecDeque<(Vec<&'static str>, bool)>,
    /// Each checklist as it was shown.
    shown: Vec<Vec<Choice>>,
    questions: Vec<String>,
    answers: VecDeque<String>,
}

impl Person {
    fn away() -> Self {
        Self {
            away: true,
            ..Self::default()
        }
    }

    /// Everything the terminal showed, in order.
    fn text(&self) -> String {
        self.said.join("\n")
    }

    /// The terminal showed exactly this line.
    fn has_line(&self, line: &str) -> bool {
        self.said.iter().any(|said| said == line)
    }

    fn row(&self, label: &str) -> &Choice {
        self.shown
            .last()
            .and_then(|rows| rows.iter().find(|row| row.label == label))
            .unwrap_or_else(|| panic!("no row {label} in {:?}", self.shown))
    }
}

impl Terminal for Person {
    fn is_interactive(&self) -> bool {
        !self.away
    }

    fn say(&mut self, line: &str) {
        self.said.push(line.to_owned());
    }

    fn warn(&mut self, line: &str) {
        self.warned.push(line.to_owned());
    }

    fn choose(&mut self, choices: &mut [Choice], _action: &str) -> bool {
        assert!(!self.away, "a checklist with no person to answer");
        self.shown.push(choices.to_vec());
        let (toggles, go_on) = self.checklists.pop_front().unwrap_or((Vec::new(), true));
        for label in toggles {
            let row = choices
                .iter_mut()
                .find(|choice| choice.label == label)
                .unwrap_or_else(|| panic!("no row {label}"));
            row.ticked = !row.ticked;
        }
        go_on
    }

    fn ask(&mut self, question: &str) -> Option<String> {
        assert!(
            !self.away,
            "a question with no person to answer: {question}"
        );
        self.questions.push(question.to_owned());
        self.answers.pop_front()
    }
}

/// The MCP bridge of the test computer: what the OS would say of it, and
/// what the commands asked of it. No launchd, systemd or registry.
#[derive(Default)]
struct BridgeRecorder {
    running: Cell<bool>,
    /// `start <config>`, with the config file relative to the home folder.
    calls: RefCell<Vec<String>>,
}

impl BridgeRecorder {
    fn note(&self, call: &str, config: Option<&Path>, home: &Path) {
        let mut text = call.to_owned();
        if let Some(config) = config {
            let relative = config.strip_prefix(home).unwrap_or(config);
            text.push(' ');
            text.push_str(&relative.to_string_lossy().replace('\\', "/"));
        }
        self.calls.borrow_mut().push(text);
    }

    fn calls(&self) -> Vec<String> {
        self.calls.borrow().clone()
    }
}

impl BridgeControl for BridgeRecorder {
    fn status(&self, _home: &Path) -> Result<Status, String> {
        Ok(Status {
            running: self.running.get(),
        })
    }

    fn start(&self, home: &Path, config: &Path) -> Result<(), String> {
        self.note("start", Some(config), home);
        self.running.set(true);
        Ok(())
    }
}

/// The computer around the home folder: no browser, no program to install,
/// and a sign-in that only notes its command.
#[derive(Default)]
struct Machine {
    /// The folder of the program's file. `None`: no download is beside it.
    folder: Option<PathBuf>,
    bridge: BridgeRecorder,
    opened: RefCell<Vec<String>>,
    /// The person cancels the run when its approval page opens.
    cancels_at_the_approval: Option<CancelRequest>,
    installs: Cell<u32>,
    /// For each install: a person opened the program from the desktop.
    installs_by_double_click: RefCell<Vec<bool>>,
    updates: Cell<u32>,
    sign_ins: RefCell<Vec<Vec<String>>>,
    /// The sign-ins that ran with no terminal, and how the next ones end
    /// (none left: they end well).
    captured: RefCell<Vec<Vec<String>>>,
    /// For each of them: it ran in a pseudo-terminal.
    captured_in_terminal: RefCell<Vec<bool>>,
    captured_ends: RefCell<VecDeque<Limited>>,
    /// For each sign-in, in the terminal or not: the calls of the stand-in
    /// `claude` before it, and whether the stand-in held a sign-in then.
    before_sign_in: RefCell<Vec<(Vec<String>, bool)>>,
    /// The sign-in in the terminal fails.
    terminal_sign_in_fails: bool,
    /// What registering the `archestra://` links gives (`None`: this system
    /// gets no entry), and how often a run asked for it. No registry and no
    /// desktop entry.
    link_type: Option<Registered>,
    link_registrations: Cell<u32>,
    /// A tray icon runs: it takes the links handed to it. No tray icon, no
    /// pipe.
    tray_runs: bool,
    /// The tray icon can start, for a setup or a link.
    tray_starts: bool,
    /// A tray icon that a run started takes links from then on.
    tray_takes_once_started: bool,
    /// The links handed to the tray icon, how often a start was asked, and
    /// for each start whether it was after a setup.
    handed: RefCell<Vec<String>>,
    tray_starts_asked: Cell<u32>,
    tray_starts_after_setup: RefCell<Vec<bool>>,
    /// The desktop follows a link that no tray icon took, with its own
    /// dialogs (Linux with no tray), and the links it was given.
    follows_without_terminal: bool,
    followed_without_terminal: RefCell<Vec<String>>,
    /// The addresses of the record of the program's download: no stream,
    /// no attribute.
    download: Vec<String>,
    /// What a run asked of the download, in its order: `record` for its
    /// record, `trash` for the downloaded app to go to the Trash. No app,
    /// no Trash.
    download_steps: RefCell<Vec<&'static str>>,
}

impl System for Machine {
    fn device_name(&self) -> String {
        "test-device".to_owned()
    }

    fn program_folder(&self) -> Option<PathBuf> {
        self.folder.clone()
    }

    fn bridge(&self) -> &dyn BridgeControl {
        &self.bridge
    }

    fn open_url(&self, url: &str) -> bool {
        self.opened.borrow_mut().push(url.to_owned());
        if let Some(cancel) = &self.cancels_at_the_approval {
            cancel.request();
        }
        true
    }

    fn install_program(&self, _home: &Path, by_double_click: bool) -> io::Result<Installed> {
        self.installs.set(self.installs.get() + 1);
        self.installs_by_double_click
            .borrow_mut()
            .push(by_double_click);
        Ok(Installed::InPlace)
    }

    fn update_program(
        &self,
        _remote: &Remote,
        _manifest: &Manifest,
        _home: &Path,
        cancel: &CancelRequest,
    ) -> Result<Option<u8>, String> {
        self.updates.set(self.updates.get() + 1);
        Ok((!cancel.is_requested()).then_some(0))
    }

    fn run_in_terminal(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
    ) -> io::Result<bool> {
        self.before_sign_in
            .borrow_mut()
            .push(stand_in_now(args, env));
        self.sign_ins.borrow_mut().push(words_of(program, args));
        if self.terminal_sign_in_fails {
            return Ok(false);
        }
        stub_signs_in(args, env);
        Ok(true)
    }

    fn run_captured(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
        _limit: Duration,
        terminal: bool,
        _cancel: &CancelRequest,
        line: &mut dyn FnMut(&str),
    ) -> io::Result<Limited> {
        self.before_sign_in
            .borrow_mut()
            .push(stand_in_now(args, env));
        self.captured.borrow_mut().push(words_of(program, args));
        self.captured_in_terminal.borrow_mut().push(terminal);
        line("Starting authentication...");
        let end = self
            .captured_ends
            .borrow_mut()
            .pop_front()
            .unwrap_or(Limited::Ended(true));
        if end == Limited::Ended(true) {
            stub_signs_in(args, env);
            line("Authenticated.");
        }
        Ok(end)
    }

    fn register_links(&self, _home: &Path) -> Result<Registered, String> {
        self.link_registrations
            .set(self.link_registrations.get() + 1);
        Ok(self.link_type.unwrap_or(Registered::NotOnThisSystem))
    }

    fn hand_to_tray(&self, _home: &Path, link: &str) -> bool {
        let takes = self.tray_runs
            || (self.tray_takes_once_started
                && self.tray_starts
                && self.tray_starts_asked.get() > 0);
        if takes {
            self.handed.borrow_mut().push(link.to_owned());
        }
        takes
    }

    fn start_tray(&self, _home: &Path, after_setup: bool) -> bool {
        self.tray_starts_asked.set(self.tray_starts_asked.get() + 1);
        self.tray_starts_after_setup.borrow_mut().push(after_setup);
        self.tray_starts
    }

    fn follow_without_terminal(&self, _home: &Path, link: &str) -> bool {
        self.followed_without_terminal
            .borrow_mut()
            .push(link.to_owned());
        self.follows_without_terminal
    }

    fn download_record(&self, _home: &Path) -> Vec<String> {
        self.download_steps.borrow_mut().push("record");
        self.download.clone()
    }

    fn trash_download(&self, _home: &Path) {
        self.download_steps.borrow_mut().push("trash");
    }
}

/// A command as words, the program without `.cmd` or `.exe` (on Windows it
/// is either).
fn words_of(program: &Path, args: &[String]) -> Vec<String> {
    let name = program.file_stem().expect("a program file");
    let mut words = vec![name.to_string_lossy().into_owned()];
    words.extend(args.iter().cloned());
    words
}

/// A sign-in that the test computer did: the stand-in `claude` says
/// "Connected" for the server from then on, as Claude Code does. It keeps
/// that beside its log file, next to the home folder.
fn stub_signs_in(args: &[String], env: &CommandEnv) {
    let [mcp, login, name] = args else {
        return;
    };
    assert_eq!((mcp.as_str(), login.as_str()), ("mcp", "login"));
    std::fs::write(signed_in_marker(env, name), "signed in\n")
        .expect("the sign-in of the stand-in");
}

/// The log file of the stand-in `claude` of a command's environment.
fn stand_in_log(env: &CommandEnv) -> PathBuf {
    let home = if cfg!(windows) { "USERPROFILE" } else { "HOME" };
    let home = env
        .set
        .iter()
        .find(|(variable, _)| variable == home)
        .map(|(_, value)| PathBuf::from(value))
        .expect("the home folder of the command");
    home.parent().expect("the test folder").join("claude.log")
}

/// Where the stand-in keeps its sign-in to the server `name`.
fn signed_in_marker(env: &CommandEnv, name: &str) -> PathBuf {
    PathBuf::from(format!("{}.signed-in-{name}", stand_in_log(env).display()))
}

/// The calls of the stand-in so far, and whether it holds the sign-in of
/// the server of a sign-in's arguments.
fn stand_in_now(args: &[String], env: &CommandEnv) -> (Vec<String>, bool) {
    let calls = std::fs::read_to_string(stand_in_log(env))
        .unwrap_or_default()
        .lines()
        .map(|line| {
            let record: Value = serde_json::from_str(line).expect("log line");
            record["argv"]
                .as_array()
                .expect("argv")
                .iter()
                .map(|arg| arg.as_str().expect("arg"))
                .collect::<Vec<_>>()
                .join(" ")
        })
        .collect();
    let signed_in = args
        .last()
        .is_some_and(|name| signed_in_marker(env, name).exists());
    (calls, signed_in)
}

/// The sign-out, then the sign-in: the stand-in's last call before the
/// sign-in is its sign-out, after the steps (the plugins), and it holds no
/// sign-in when the sign-in starts.
fn signed_out_then_in(machine: &Machine, sign_in: usize) {
    let before = machine.before_sign_in.borrow();
    let (calls, signed_in) = &before[sign_in];
    assert_eq!(
        calls.last().map(String::as_str),
        Some("mcp logout prod_gateway"),
        "{calls:?}"
    );
    let logout = calls.len() - 1;
    assert!(
        calls[..logout]
            .iter()
            .any(|call| call.starts_with("plugin install")),
        "the steps come first: {calls:?}"
    );
    assert!(!signed_in, "the sign-in starts with the app signed out");
}

/// A plan of `tests/fixtures/plans` as JSON, as the deployment at
/// `base_url` would send it.
fn plan_json(name: &str, base_url: &str) -> Value {
    let text = std::fs::read_to_string(Path::new(FIXTURES).join("plans").join(name))
        .expect("plan file")
        .replace(FIXTURE_ORIGIN, base_url);
    serde_json::from_str(&text).expect("plan JSON")
}

fn app(id: &str, label: &str, enabled: bool, has_plan: bool, detect: Value) -> Value {
    json!({
        "id": id, "label": label, "enabled": enabled, "hasPlan": has_plan,
        "revision": 1, "minProgramVersion": "0.1.0", "command": Value::Null,
        "detect": detect, "footprint": [], "quitsApp": false,
    })
}

/// What a deployment offers: Claude Code from the terminal, Cursor on the
/// Connect page only, Pi (which is not on the test computer), and Codex
/// turned off by the admin.
fn manifest() -> Value {
    json!({
        "format": 1,
        "deploymentId": "deployment-1",
        "appName": "Archestra",
        "programVersion": Value::Null,
        "programSha256": Value::Null,
        "minProgramVersion": "0.1.0",
        "mcpToolPrefix": "archestra__",
        "apps": [
            app("claude-code", "Claude Code", true, true, json!([
                { "kind": "command", "name": "claude" },
                { "kind": "path", "path": { "base": "home", "rel": ".local/bin/claude" } },
            ])),
            app("cursor", "Cursor", true, false, json!([
                { "kind": "path", "path": { "base": "home", "rel": ".cursor" } },
            ])),
            app("pi", "Pi", true, true, json!([{ "kind": "command", "name": "pi" }])),
            app("codex", "Codex", false, true, json!([{ "kind": "command", "name": "codex" }])),
        ],
    })
}

/// A deployment, and a computer with Claude Code and Cursor on it.
struct World {
    mock: MockDeployment,
    computer: Computer,
    /// The home folder before any run.
    before: BTreeMap<String, Option<Vec<u8>>>,
}

impl World {
    fn new() -> Self {
        let mock = MockDeployment::start();
        mock.set_manifest(manifest());
        let plan = plan_json(EVERYTHING, &mock.base_url);
        let computer = Computer::for_plan(
            &Plan::from_value(plan.clone()).expect("the fixture plan"),
            false,
        );
        mock.set_plan("claude-code", plan);
        std::fs::create_dir_all(computer.home().join(".cursor")).expect("cursor");
        let before = computer.tree();
        Self {
            mock,
            computer,
            before,
        }
    }

    fn connect_with(
        &self,
        args: ConnectArgs,
        person: &mut Person,
        machine: &Machine,
        options: Options,
    ) -> Exit {
        let env = self.computer.env(false);
        let progress = Recorder::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: person,
            system: machine,
            options,
        };
        commands::connect(&args, &mut host)
    }

    fn connect(&self, args: ConnectArgs, person: &mut Person, machine: &Machine) -> Exit {
        self.connect_with(args, person, machine, Options::default())
    }

    fn disconnect(&self, args: DisconnectArgs, person: &mut Person) -> Exit {
        let env = self.computer.env(false);
        let progress = Recorder::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: person,
            system: &Machine::default(),
            options: Options::default(),
        };
        commands::disconnect(&args, &mut host)
    }

    /// `archestra connect --url <the mock>`, with more arguments.
    fn args(&self, more: ConnectArgs) -> ConnectArgs {
        ConnectArgs {
            url: Some(self.mock.base_url.clone()),
            ..more
        }
    }

    /// A first connect of Claude Code, with no question.
    fn connected(self) -> Self {
        let args = self.args(ConnectArgs {
            app: Some("claude-code".to_owned()),
            yes: true,
            ..ConnectArgs::default()
        });
        let mut person = Person::away();
        let exit = self.connect(args, &mut person, &Machine::default());
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        self
    }

    /// The deployment gives a new setup at the next approval.
    fn next_setup(&self) {
        let mut plan = plan_json(EVERYTHING, &self.mock.base_url);
        plan["setupId"] = json!(SECOND_SETUP);
        plan["revokeToken"] = json!(SECOND_TOKEN);
        self.mock.set_plan("claude-code", plan);
    }

    fn receipt(&self) -> Option<receipt::Receipt> {
        receipt::load(&self.computer.home(), "claude-code").expect("a readable receipt")
    }

    /// The home folder after the apps are disconnected: the context that a
    /// connect saved stays, and so does `.archestra` with it. Both must be
    /// there; they are taken out so that the rest compares as it is.
    fn tree_with_the_context_kept(&self) -> BTreeMap<String, Option<Vec<u8>>> {
        let mut tree = self.computer.tree();
        assert!(
            tree.remove(".archestra/contexts.json").is_some(),
            "the context of the connect stays"
        );
        remove_kept_offers(&mut tree);
        if !self.before.contains_key(".archestra/") {
            assert_eq!(tree.remove(".archestra/"), Some(None));
        }
        tree
    }
}

/// Takes out what the deployment of each context last said that it offers,
/// with its folders: a part of the context, which stays with it. Any other
/// file there stays in the tree, and so do the folders then.
fn remove_kept_offers(tree: &mut BTreeMap<String, Option<Vec<u8>>>) {
    const CONTEXTS: &str = ".archestra/contexts/";
    tree.retain(|path, _| !(path.starts_with(CONTEXTS) && path.ends_with("/offer.json")));
    let files = tree
        .iter()
        .any(|(path, file)| path.starts_with(CONTEXTS) && file.is_some());
    if !files {
        tree.retain(|path, _| !path.starts_with(CONTEXTS));
    }
}

/// The name of the context of a test deployment: its host and port.
fn context_name(base_url: &str) -> String {
    base_url.trim_start_matches("http://").replace(':', "-")
}

fn named(app: &str) -> ConnectArgs {
    ConnectArgs {
        app: Some(app.to_owned()),
        ..ConnectArgs::default()
    }
}

#[test]
fn a_run_connects_the_ticked_apps_with_one_approval() {
    let world = World::new();
    world.mock.decide("approved", 2);
    let (mut person, machine) = (Person::default(), Machine::default());

    let exit = world.connect(world.args(ConnectArgs::default()), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);

    // The checklist: what is found and not connected is ticked.
    assert_eq!(person.shown.len(), 1);
    let row = person.row("Claude Code");
    assert_eq!((row.detail.as_str(), row.ticked), ("Not connected", true));
    assert_eq!(person.shown[0].len(), 1, "{:?}", person.shown);
    assert!(text.contains("  On the Connect page only, not from the terminal yet: Cursor"));
    assert!(text.contains("  Not found: Pi"));
    assert!(
        !text.contains("Codex"),
        "an app the admin turned off: {text}"
    );

    // One approval, in the browser, for the ticked app.
    assert_eq!(
        world.mock.starts(),
        [json!({
            "clients": [{ "clientId": "claude-code", "mode": "new" }],
            "platform": if cfg!(target_os = "macos") { "macos" } else if cfg!(windows) { "windows" } else { "linux" },
            "programVersion": env!("CARGO_PKG_VERSION"),
            "deviceName": "test-device",
        })]
    );
    let approval_url = format!("{}{APPROVAL_PATH}", world.mock.base_url);
    assert_eq!(
        *machine.opened.borrow(),
        std::slice::from_ref(&approval_url)
    );
    assert!(text.contains(&approval_url));
    assert!(!text.contains("code"), "no code to compare: {text}");
    // The request names this computer's loopback address and a challenge,
    // and the code the browser brought back goes with the verifier.
    let (redirect, challenge, _) = world.mock.loopbacks()[0].clone();
    assert!(redirect.starts_with("http://127.0.0.1:"), "{redirect}");
    let exchange = &world.mock.exchanges()[0];
    assert_eq!(
        archestra_desktop::loopback::challenge_of(
            exchange["codeVerifier"].as_str().expect("the verifier")
        ),
        challenge
    );
    assert_eq!(machine.installs.get(), 1);

    // The app is set up, and Archestra knows it.
    assert_eq!(world.mock.redeemed(), ["claude-code"]);
    assert_eq!(
        world.mock.results(),
        [(FIRST_TOKEN.to_owned(), "applied".to_owned())]
    );
    let receipt = world.receipt().expect("a receipt");
    assert_eq!(receipt.setup_id, FIRST_SETUP);
    assert_eq!(receipt.base_url, world.mock.base_url);
    assert_eq!(
        config::base_url(&world.computer.home()),
        Some(world.mock.base_url.clone())
    );

    // The summary, the sign-in (it runs with no question), and the
    // command that starts the app. The program starts no app.
    assert!(text.contains("  Claude Code   connected"), "{text}");
    assert!(
        text.contains("  Tools: Added as \"prod_gateway\""),
        "{text}"
    );
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(
        *machine.sign_ins.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    assert!(!text.contains("To sign in:"), "{text}");
    assert!(
        text.contains("  Start it with: claude 'What can you do"),
        "{text}"
    );
    // The calls of the app's own command: the plugins, and the sign-out
    // of an earlier sign-in before the sign-in. No session of the app.
    assert!(
        world
            .computer
            .calls()
            .iter()
            .all(|call| call.0.starts_with("plugin ")
                || call.0 == "mcp get prod_gateway"
                || call.0 == "mcp logout prod_gateway"),
        "{:?}",
        world.computer.calls()
    );
    signed_out_then_in(&machine, 0);
    assert!(
        text.contains("  Signing Claude Code out of its earlier sign-in to the MCP gateway."),
        "{text}"
    );

    // A later run finds it connected: nothing is ticked, and `--yes` has
    // nothing to do. It needs no `--url` any more.
    let mut person = Person::away();
    let again = ConnectArgs {
        yes: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(again, &mut person, &machine), Exit::Done);
    assert!(
        person.has_line("  Claude Code   Connected"),
        "{}",
        person.text()
    );
    assert!(person.has_line("Every app found on this computer is connected already."));
    assert_eq!(world.mock.starts().len(), 1);
}

/// A plugin that does not install is a warning, and the run goes on: the
/// summary then says that the part needs a manual step, never that it is
/// installed.
/// `archestra login` on a computer with no app it can connect: the computer
/// signs in alone, and the run ends as any login that went well. The
/// program is installed, the deployment is kept as the connected context,
/// and the MCP bridge links with the sign-in, with no approval of its own.
#[test]
fn a_login_with_no_app_to_connect_signs_in_installs_and_links_the_bridge() {
    let world = World::new();
    let mut no_app = manifest();
    for app in no_app["apps"].as_array_mut().expect("the apps") {
        app["enabled"] = json!(false);
    }
    no_app["cliGrant"] = json!(true);
    no_app["grantDevice"] = json!(true);
    world.mock.set_manifest(no_app);
    world.mock.decide("approved", 2);
    let (mut person, machine) = (Person::default(), Machine::default());

    let exit = world.connect(
        world.args(ConnectArgs {
            login: true,
            yes: true,
            ..ConnectArgs::default()
        }),
        &mut person,
        &machine,
    );
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);

    // One sign-in with no app, then the grant.
    assert_eq!(world.mock.starts()[0]["clients"], json!([]));
    assert_eq!(world.mock.grant_redeems(), 1);
    assert!(text.contains("Signed in as ada@example.com"), "{text}");
    // Installed, as any login.
    assert_eq!(machine.installs.get(), 1);
    // The deployment is the connected context: commands use it from now on.
    let contexts = contexts::load(&world.computer.home())
        .ready()
        .expect("contexts");
    assert_eq!(
        contexts
            .connected()
            .map(|context| context.base_url.as_str()),
        Some(world.mock.base_url.as_str())
    );
    // The bridge links with the sign-in: one device, no key, started.
    let links = world.mock.device_links();
    assert_eq!(links.len(), 1, "{links:?}");
    assert_eq!(links[0]["withoutKey"], json!(true));
    assert_eq!(
        machine
            .bridge
            .calls()
            .iter()
            .filter(|call| call.starts_with("start"))
            .count(),
        1,
        "{:?}",
        machine.bridge.calls()
    );
}

/// The same login on a computer whose connected context is another
/// deployment: this one becomes the connected context, so commands use it,
/// and its MCP bridge links. The other context stays, disconnected.
#[test]
fn a_login_with_no_app_to_connect_makes_its_deployment_the_connected_one() {
    let world = World::new();
    let home = world.computer.home();
    let mut contexts = contexts::Contexts::empty();
    let other = contexts.add("https://other.example.com", Some("other"));
    contexts.current = Some(other.clone());
    contexts::save(&home, &contexts).expect("save");
    let mut no_app = manifest();
    for app in no_app["apps"].as_array_mut().expect("the apps") {
        app["enabled"] = json!(false);
    }
    no_app["cliGrant"] = json!(true);
    no_app["grantDevice"] = json!(true);
    world.mock.set_manifest(no_app);
    world.mock.decide("approved", 2);
    let (mut person, machine) = (Person::default(), Machine::default());

    let exit = world.connect(
        world.args(ConnectArgs {
            login: true,
            yes: true,
            ..ConnectArgs::default()
        }),
        &mut person,
        &machine,
    );
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);

    let contexts = contexts::load(&home).ready().expect("contexts");
    let connected = contexts.connected().expect("a connected context");
    assert_eq!(connected.base_url, world.mock.base_url);
    assert_ne!(connected.id, other);
    assert!(contexts.by_id(&other).is_some(), "the other context stays");
    assert_eq!(world.mock.device_links().len(), 1);
}

#[test]
fn a_plugin_that_does_not_install_needs_a_manual_step_in_the_summary() {
    let world = World::new();
    world
        .computer
        .fail_calls(&["plugin install acme-tools@acme-skills"]);
    let (mut person, machine) = (Person::away(), Machine::default());

    let exit = world.connect(
        world.args(ConnectArgs {
            yes: true,
            ..named("claude-code")
        }),
        &mut person,
        &machine,
    );

    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    assert!(text.contains("  Claude Code   connected"), "{text}");
    assert!(
        person.has_line(
            "  Plugins: Needs a manual step. Could not install plugin — run 'claude plugin install acme-tools@acme-skills'."
        ),
        "{text}"
    );
    // The skills did install: their own line says so.
    assert!(
        person.has_line("  Skills: Installed from \"acme-skills\""),
        "{text}"
    );
    assert!(!text.contains("plugins are installed"), "{text}");
    // The receipt keeps the same states.
    let states: Vec<(String, String)> = world
        .receipt()
        .expect("a receipt")
        .parts
        .into_iter()
        .map(|part| (part.part, part.state))
        .collect();
    assert_eq!(
        states,
        [
            ("tools", "done"),
            ("proxy", "done"),
            ("skills", "done"),
            ("plugins", "needs_step"),
        ]
        .map(|(part, state)| (part.to_owned(), state.to_owned()))
    );
    // The other parts say what the plan says.
    assert!(
        person.has_line("  Tools: Added as \"prod_gateway\""),
        "{text}"
    );
    assert!(
        !person.has_line("  Launch check: Runs each time you start claude"),
        "{text}"
    );
    // The setup is in place: the other plugin is installed.
    assert!(
        world
            .computer
            .calls()
            .iter()
            .any(|call| call.0 == "plugin install Acme Review@acme-skills"),
        "{:?}",
        world.computer.calls()
    );
    assert!(world.receipt().is_some());
}

#[test]
fn a_list_shows_the_statuses_and_changes_nothing() {
    let world = World::new();
    let (mut person, machine) = (Person::away(), Machine::default());
    let list = world.args(ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    });
    assert_eq!(
        world.connect(list.clone(), &mut person, &machine),
        Exit::Done
    );
    assert!(person.text().contains("  Claude Code   Not connected"));
    assert!(person.text().contains("  Not found: Pi"));

    let mut person = Person::away();
    let json_list = ConnectArgs { json: true, ..list };
    assert_eq!(world.connect(json_list, &mut person, &machine), Exit::Done);
    // Nothing but the JSON goes to the terminal.
    let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
    assert_eq!(listed["deployment"], json!(world.mock.base_url));
    let statuses: Vec<(&str, &str)> = listed["apps"]
        .as_array()
        .expect("apps")
        .iter()
        .map(|app| {
            (
                app["id"].as_str().expect("id"),
                app["status"].as_str().expect("status"),
            )
        })
        .collect();
    assert_eq!(
        statuses,
        [
            ("claude-code", "not_connected"),
            ("cursor", "connect_page_only"),
            ("pi", "not_found"),
        ]
    );

    assert!(world.mock.starts().is_empty());
    assert_eq!(machine.installs.get(), 0);
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn with_no_person_at_the_terminal_a_run_needs_its_answer_on_the_command_line() {
    let world = World::new();
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(world.args(ConnectArgs::default()), &mut person, &machine);
    assert_eq!(exit, Exit::Usage);
    assert!(person.text().contains("  Claude Code   Not connected"));
    assert!(person.warned.join("\n").contains("Add --yes"));

    // With no context at all, it says where to get one, and asks nothing.
    let mut person = Person::away();
    assert_eq!(
        world.connect(ConnectArgs::default(), &mut person, &machine),
        Exit::Usage
    );
    assert_eq!(person.warned, [contexts::NO_CONTEXT]);
    let mut person = Person::default();
    assert_eq!(
        world.connect(ConnectArgs::default(), &mut person, &machine),
        Exit::Usage
    );
    assert!(person.questions.is_empty());
    assert_eq!(person.warned, [contexts::NO_CONTEXT]);
    // An address that is not safe to use is refused before any request.
    let mut person = Person::away();
    let unsafe_url = ConnectArgs {
        url: Some("http://archestra.example.com".to_owned()),
        ..ConnectArgs::default()
    };
    assert_eq!(
        world.connect(unsafe_url, &mut person, &machine),
        Exit::Usage
    );
    assert!(
        person
            .warned
            .join("\n")
            .contains("must start with https://")
    );

    assert!(world.mock.starts().is_empty());
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn a_computer_from_before_contexts_uses_the_archestra_of_its_bridge() {
    use archestra_desktop::bridge::config::{Config, ControlPlaneConfig};
    use archestra_desktop::layout;

    let world = World::new();
    // The MCP bridge of this computer is linked to the deployment, by the
    // config file of before contexts.
    Config::new(ControlPlaneConfig {
        base_url: world.mock.base_url.clone(),
        tunnel_id: "tunnel_abc".to_owned(),
        api_key: "archestra_dev_key".to_owned(),
        grant: false,
    })
    .save(&layout::bridge_config_path(&world.computer.home()))
    .expect("bridge config");
    let before = world.computer.tree();
    let list = ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    };
    let mut person = Person::default();
    assert_eq!(
        world.connect(list, &mut person, &Machine::default()),
        Exit::Done
    );
    assert!(person.text().contains("  Claude Code   Not connected"));
    assert!(person.questions.is_empty());
    // A list writes nothing: no `contexts.json` yet.
    assert_eq!(world.computer.tree(), before);
}

#[test]
fn an_app_that_cannot_be_connected_is_refused_by_name() {
    let world = World::new();
    let machine = Machine::default();
    for (app, exit, reason) in [
        (
            "pi",
            Exit::Failed,
            "archestra did not find Pi on this computer. It looked for: the `pi` command.",
        ),
        ("codex", Exit::Failed, "Codex is turned off for"),
        (
            "cursor",
            Exit::Failed,
            "archestra cannot set up Cursor from the terminal yet. Use the Connect page for it:",
        ),
        ("grok-build", Exit::Failed, "does not offer Grok Build."),
        (
            "emacs",
            Exit::Usage,
            "archestra does not know the app \"emacs\".",
        ),
    ] {
        let mut person = Person::default();
        let ended = world.connect(world.args(named(app)), &mut person, &machine);
        assert_eq!(ended, exit, "{app}");
        let warned = person.warned.join("\n");
        assert!(warned.contains(reason), "{app}: {warned}");
    }
    assert!(world.mock.starts().is_empty());
    assert_eq!(machine.installs.get(), 0);
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn a_named_app_that_is_connected_runs_as_an_update_and_revokes_what_it_replaced() {
    let world = World::new().connected();
    world.next_setup();
    // The person signed out in Claude Code since: the app says so.
    let log = world
        .computer
        .home()
        .parent()
        .expect("the test folder")
        .join("claude.log");
    std::fs::remove_file(format!("{}.signed-in-prod_gateway", log.display())).expect("signed in");
    let (mut person, machine) = (Person::default(), Machine::default());
    let args = world.args(ConnectArgs {
        no_sign_in: true,
        ..named("claude-code")
    });

    let exit = world.connect(args, &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    // No checklist and no question: naming the app is the choice.
    assert!(person.shown.is_empty());
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(
        world.mock.starts()[1]["clients"],
        json!([{ "clientId": "claude-code", "mode": "update", "previousSetupId": FIRST_SETUP }])
    );
    assert!(text.contains("  Claude Code   updated"), "{text}");
    assert_eq!(world.receipt().expect("a receipt").setup_id, SECOND_SETUP);
    assert_eq!(
        world.mock.results(),
        [
            (FIRST_TOKEN.to_owned(), "applied".to_owned()),
            (SECOND_TOKEN.to_owned(), "applied".to_owned()),
        ]
    );
    // The setup that the new one replaced is revoked.
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);
    // The run left the sign-in out: the terminal says how to do it, and
    // the summary never says "updated" alone.
    assert!(machine.sign_ins.borrow().is_empty());
    assert!(
        text.contains("  Claude Code   updated, sign-in needed"),
        "{text}"
    );
    assert!(
        person.has_line(
            "  Connection to the MCP gateway: Needed. To connect: Start claude, run /mcp, pick \"prod_gateway\" and sign in."
        ),
        "{text}"
    );
    assert!(
        person.has_line("  Or sign in later with: archestra connect claude-code --sign-in"),
        "{text}"
    );
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("needed")
    );
}

#[test]
fn a_run_with_no_person_opens_the_approval_page_and_signs_in_with_no_terminal() {
    let world = World::new();
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(named("claude-code"));
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    // The request names no code of a page: the browser tab approves it.
    assert!(world.mock.starts()[0].get("setupCode").is_none());
    let approval_url = format!("{}{APPROVAL_PATH}", world.mock.base_url);
    assert_eq!(*machine.opened.borrow(), [approval_url]);
    let text = person.text();
    assert!(!text.contains("Make sure the code"), "{text}");
    // With no person to ask, the sign-in runs with no terminal: no
    // question, and no command for a terminal in what it says.
    assert!(machine.sign_ins.borrow().is_empty());
    assert_eq!(
        *machine.captured.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    assert!(person.questions.is_empty());
    // A first connect signs the app out after the steps, then in.
    signed_out_then_in(&machine, 0);
    assert!(
        person.has_line("  Signing Claude Code out of its earlier sign-in to the MCP gateway."),
        "{text}"
    );
    // A sign-out that went well says nothing more.
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert!(
        person.has_line("  Connection to the MCP gateway: Connected"),
        "{text}"
    );
    assert!(!text.contains("--sign-in"), "{text}");
    assert!(text.contains("  Claude Code   connected"), "{text}");
    assert!(!text.contains("sign-in needed"), "{text}");
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("done")
    );
}

#[test]
fn a_connect_of_an_app_that_is_signed_in_already_signs_it_out_and_in_again() {
    let world = World::new().connected();
    world.next_setup();
    let (mut person, machine) = (Person::away(), Machine::default());
    // The app says it is signed in: the first connect signed it in.
    let log = world
        .computer
        .home()
        .parent()
        .expect("the test folder")
        .join("claude.log");
    assert!(Path::new(&format!("{}.signed-in-prod_gateway", log.display())).exists());

    let exit = world.connect(world.args(named("claude-code")), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    assert!(
        !text.contains("signed in to the MCP gateway already"),
        "{text}"
    );
    assert_eq!(
        *machine.captured.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    signed_out_then_in(&machine, 0);
    assert_eq!(world.receipt().expect("a receipt").setup_id, SECOND_SETUP);
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("done")
    );
}

#[test]
fn a_plan_with_no_sign_out_keeps_the_shortcut_of_before() {
    let world = World::new();
    // A plan of an earlier server: its sign-in names no sign-out.
    let mut plan = plan_json(EVERYTHING, &world.mock.base_url);
    plan["ending"]["signIn"]
        .as_object_mut()
        .expect("a sign-in")
        .remove("signOut")
        .expect("the fixture names the sign-out");
    world.mock.set_plan("claude-code", plan);
    // The app holds a sign-in of the gateway from before.
    let log = world
        .computer
        .home()
        .parent()
        .expect("the test folder")
        .join("claude.log");
    std::fs::write(
        format!("{}.signed-in-prod_gateway", log.display()),
        "signed in\n",
    )
    .expect("signed in");
    let (mut person, machine) = (Person::away(), Machine::default());

    let exit = world.connect(world.args(named("claude-code")), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    assert!(
        person.has_line("  Claude Code is signed in to the MCP gateway already."),
        "{text}"
    );
    assert!(machine.captured.borrow().is_empty());
    assert!(machine.sign_ins.borrow().is_empty());
    assert!(
        !world
            .computer
            .calls()
            .iter()
            .any(|call| call.0.starts_with("mcp logout")),
        "{:?}",
        world.computer.calls()
    );
    assert!(!text.contains("Signing Claude Code out"), "{text}");
    let sign_in = world
        .receipt()
        .and_then(|receipt| receipt.sign_in)
        .expect("a sign-in");
    assert_eq!(sign_in.state, "done");
    assert_eq!(sign_in.sign_out, None);
}

#[test]
fn a_sign_out_that_fails_in_a_connect_is_one_warning_and_the_sign_in_goes_on() {
    let world = World::new();
    // The app holds a sign-in from before, and its sign-out fails.
    let log = world
        .computer
        .home()
        .parent()
        .expect("the test folder")
        .join("claude.log");
    std::fs::write(
        format!("{}.signed-in-prod_gateway", log.display()),
        "signed in\n",
    )
    .expect("signed in");
    world.computer.fail_calls(&["mcp logout"]);
    let (mut person, machine) = (Person::away(), Machine::default());

    let exit = world.connect(world.args(named("claude-code")), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    assert_eq!(
        person.warned,
        [
            "  Claude Code was not signed out of its earlier sign-in to the MCP gateway. claude_stub.py was told to fail: mcp logout prod_gateway."
        ]
    );
    assert_eq!(
        *machine.captured.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("done")
    );
}

#[test]
fn after_a_failed_sign_out_a_failed_sign_in_stays_failed() {
    // The app still holds its earlier sign-in, so its word that it is
    // signed in does not count for a sign-in that failed.
    let world = World::new();
    let log = world
        .computer
        .home()
        .parent()
        .expect("the test folder")
        .join("claude.log");
    std::fs::write(
        format!("{}.signed-in-prod_gateway", log.display()),
        "signed in\n",
    )
    .expect("signed in");
    world.computer.fail_calls(&["mcp logout"]);
    let (mut person, machine) = (Person::away(), Machine::default());
    machine
        .captured_ends
        .borrow_mut()
        .push_back(Limited::Ended(false));
    let exit = world.connect(world.args(named("claude-code")), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("failed")
    );
}

#[test]
fn a_sign_out_whose_command_fails_is_done_when_the_app_says_it_is_signed_out() {
    // The command fails, and the app holds no sign-in: nothing to warn of.
    let world = World::new();
    world.computer.fail_calls(&["mcp logout"]);
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(world.args(named("claude-code")), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    let calls: Vec<String> = world
        .computer
        .calls()
        .into_iter()
        .map(|call| call.0)
        .collect();
    let logout = calls
        .iter()
        .position(|call| call == "mcp logout prod_gateway")
        .unwrap_or_else(|| panic!("{calls:?}"));
    assert_eq!(
        calls.get(logout + 1).map(String::as_str),
        Some("mcp get prod_gateway")
    );
}

#[test]
fn a_connect_with_no_sign_in_still_signs_out_and_the_sign_in_alone_asks_nothing() {
    // A connect with --no-sign-in still signs the app out of its earlier
    // sign-in. It asks nothing, also with a person at the terminal.
    let world = World::new().connected();
    world.next_setup();
    let (mut person, machine) = (Person::default(), Machine::default());
    let calls_before = world.computer.calls().len();
    let args = world.args(ConnectArgs {
        no_sign_in: true,
        ..named("claude-code")
    });
    let exit = world.connect(args, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}", person.text());
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert!(machine.sign_ins.borrow().is_empty());
    let calls: Vec<String> = world.computer.calls()[calls_before..]
        .iter()
        .map(|call| call.0.clone())
        .collect();
    assert!(
        calls.contains(&"mcp logout prod_gateway".to_owned()),
        "{calls:?}"
    );
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("needed")
    );

    // `--sign-in` alone: the sign-in runs, with no question before it.
    let (mut person, machine) = (Person::default(), Machine::default());
    let args = ConnectArgs {
        sign_in: true,
        ..named("claude-code")
    };
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(
        *machine.sign_ins.borrow(),
        [["claude", "mcp", "login", "prod_gateway"]]
    );
    let sign_in = world.receipt().and_then(|receipt| receipt.sign_in);
    assert_eq!(
        sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("done")
    );
}

#[test]
fn an_exchange_that_fails_changes_nothing() {
    let world = World::new();
    world.mock.refuse_exchange(StatusCode::SERVICE_UNAVAILABLE);
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(named("claude-code"));
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Failed);
    let warned = person.warned.join("\n");
    assert!(warned.contains("(503)"), "{warned}");
    assert!(warned.contains("Nothing was changed."), "{warned}");
    assert!(world.mock.redeemed().is_empty());
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn an_approval_that_is_not_given_changes_nothing() {
    for (decision, reason) in [
        (
            "denied",
            "The connection was denied in Archestra. Nothing was changed.",
        ),
        (
            "expired",
            "The approval did not come in time. Nothing was changed.",
        ),
    ] {
        let world = World::new();
        world.mock.decide(decision, 1);
        let (mut person, machine) = (Person::away(), Machine::default());
        let args = world.args(ConnectArgs {
            yes: true,
            no_open: true,
            ..ConnectArgs::default()
        });
        assert_eq!(world.connect(args, &mut person, &machine), Exit::Failed);
        assert!(
            person.warned.join("\n").contains(reason),
            "{:?}",
            person.warned
        );
        // `--no-open`: the address is printed, and no browser opens.
        assert!(machine.opened.borrow().is_empty());
        assert!(person.text().contains(APPROVAL_PATH));
        assert!(world.mock.redeemed().is_empty());
        assert_eq!(world.computer.tree(), world.before, "{decision}");
    }
}

#[test]
fn an_app_the_person_took_off_the_approval_is_left_alone() {
    let world = World::new();
    world.mock.bind_only(&[]);
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(ConnectArgs {
        yes: true,
        ..ConnectArgs::default()
    });
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    assert!(
        person
            .text()
            .contains("  Claude Code   not approved in Archestra, and not changed")
    );
    assert!(world.mock.redeemed().is_empty());
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn a_step_that_fails_puts_the_app_back_and_tells_archestra() {
    let world = World::new();
    let (mut person, machine) = (Person::away(), Machine::default());
    let mut options = Options::default();
    options.hooks.fault = Some(Stop {
        step: 5,
        at: StopAt::AfterChange,
    });
    let args = world.args(ConnectArgs {
        yes: true,
        ..ConnectArgs::default()
    });
    assert_eq!(
        world.connect_with(args, &mut person, &machine, options),
        Exit::Failed
    );
    let text = person.text();
    assert!(text.contains("  Claude Code   failed: Step \""), "{text}");
    assert!(
        text.contains("Everything archestra changed for Claude Code was put back."),
        "{text}"
    );
    // The setup that was made for the run is revoked in Archestra.
    assert_eq!(
        world.mock.results(),
        [(FIRST_TOKEN.to_owned(), "failed".to_owned())]
    );
    assert!(world.receipt().is_none());
    assert_eq!(config::base_url(&world.computer.home()), None);
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn a_run_that_died_is_put_back_and_reported_by_the_next_run() {
    let world = World::new();
    let machine = Machine::default();
    let mut options = Options::default();
    options.hooks.crash = Some(Stop {
        step: 5,
        at: StopAt::AfterChange,
    });
    let args = world.args(ConnectArgs {
        yes: true,
        ..ConnectArgs::default()
    });
    let mut person = Person::away();
    world.connect_with(args.clone(), &mut person, &machine, options);
    // As after a power loss: the changes are there, and nothing is reported.
    assert!(world.mock.results().is_empty());
    assert_ne!(world.computer.tree(), world.before);

    // The next run puts them back first, and tells Archestra.
    world.mock.decide("denied", 0);
    let mut person = Person::away();
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Failed);
    assert!(
        person.text().contains(
            "An earlier run on Claude Code did not finish. archestra put back what that run changed."
        ),
        "{}",
        person.text()
    );
    assert_eq!(
        world.mock.results(),
        [(FIRST_TOKEN.to_owned(), "failed".to_owned())]
    );
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn a_ticket_that_ran_out_gets_more_time_once() {
    let world = World::new();
    world.mock.expire_ticket("claude-code");
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(ConnectArgs {
        yes: true,
        ..named("claude-code")
    });
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    assert_eq!(world.mock.reissues(), ["claude-code"]);
    assert!(world.receipt().is_some());
}

#[test]
fn a_setup_of_another_deployment_is_replaced_by_naming_the_app() {
    // Claude Code is connected to one deployment; the run is for another.
    let world = World::new().connected();
    let other = MockDeployment::start();
    let mut other_manifest = manifest();
    other_manifest["deploymentId"] = json!("deployment-2");
    other.set_manifest(other_manifest);
    let mut plan = plan_json(EVERYTHING, &other.base_url);
    plan["deploymentId"] = json!("deployment-2");
    plan["setupId"] = json!(SECOND_SETUP);
    plan["revokeToken"] = json!(SECOND_TOKEN);
    other.set_plan("claude-code", plan);
    let to_other = |more: ConnectArgs| ConnectArgs {
        url: Some(other.base_url.clone()),
        ..more
    };
    let machine = Machine::default();
    // The first deployment is a context: the statuses name it.
    let first_host = context_name(&world.mock.base_url);
    let connected_elsewhere =
        format!("Connected to {first_host} (connecting disconnects it there)");

    // The checklist warns, and does not tick the row.
    let mut person = Person::default();
    person.checklists.push_back((Vec::new(), false));
    let exit = world.connect(to_other(ConnectArgs::default()), &mut person, &machine);
    assert_eq!(exit, Exit::Done);
    let row = person.row("Claude Code");
    assert_eq!(
        (row.detail.as_str(), row.ticked),
        (connected_elsewhere.as_str(), false)
    );

    assert!(other.starts().is_empty());
    assert_eq!(world.receipt().expect("a receipt").setup_id, FIRST_SETUP);

    // By name it moves, with no question: it is disconnected from the
    // first deployment, and gets a new setup, not an update of the other
    // one. The deployment of the run is the connected one from then on.
    let mut person = Person::default();
    let exit = world.connect(to_other(named("claude-code")), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(
        other.starts()[0]["clients"],
        json!([{ "clientId": "claude-code", "mode": "new" }])
    );
    assert!(
        person.text().contains(&format!(
            "  Claude Code   connected (it was disconnected from `{first_host}`)"
        )),
        "{}",
        person.text()
    );
    let contexts = contexts::load(&world.computer.home())
        .ready()
        .expect("contexts");
    assert_eq!(
        contexts
            .connected()
            .map(|context| context.base_url.as_str()),
        Some(other.base_url.as_str())
    );
    let receipt = world.receipt().expect("a receipt");
    assert_eq!(
        (receipt.setup_id.as_str(), receipt.base_url.as_str()),
        (SECOND_SETUP, other.base_url.as_str())
    );
    // The first deployment keeps no setup of a disconnected client: it is
    // told that its setup is gone.
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);
    assert!(world.mock.refreshes().is_empty());
    assert!(other.revokes().is_empty());
}

#[test]
fn another_address_of_the_same_deployment_is_not_another_deployment() {
    // The receipt has an address and no deployment id, as the deployment
    // could not name itself then.
    let world = World::new();
    let mut plan = plan_json(EVERYTHING, &world.mock.base_url);
    plan["deploymentId"] = Value::Null;
    world.mock.set_plan("claude-code", plan);
    let world = world.connected();

    let other_address = MockDeployment::start();
    other_address.set_manifest(manifest());
    let list = ConnectArgs {
        url: Some(other_address.base_url.clone()),
        list: true,
        ..ConnectArgs::default()
    };
    let machine = Machine::default();
    let mut person = Person::away();
    world.connect(list.clone(), &mut person, &machine);
    assert!(
        person.text().contains("  Claude Code   Connected to "),
        "{}",
        person.text()
    );

    // The deployment says that it serves the address of the receipt too.
    other_address.serve_also(&[&world.mock.base_url]);
    let mut person = Person::away();
    world.connect(list, &mut person, &machine);
    assert!(
        person.has_line("  Claude Code   Connected"),
        "{}",
        person.text()
    );
}

#[test]
fn a_deployment_that_needs_a_newer_program_gets_it_first() {
    let world = World::new();
    let mut newer = manifest();
    newer["minProgramVersion"] = json!("99.0.0");
    world.mock.set_manifest(newer);
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(ConnectArgs {
        yes: true,
        ..ConnectArgs::default()
    });
    // The newer program runs the command: this one does nothing more.
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    assert_eq!(machine.updates.get(), 1);
    assert!(person.text().contains("needs archestra 99.0.0 or newer"));
    assert!(world.mock.starts().is_empty());
    assert_eq!(world.computer.tree(), world.before);

    // A list changes nothing, so it does not update: it says what to do.
    let mut person = Person::away();
    let list = world.args(ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    });
    assert_eq!(world.connect(list, &mut person, &machine), Exit::Failed);
    assert_eq!(machine.updates.get(), 1);
    assert!(person.warned.join("\n").contains("Run `archestra update`"));
}

/// A cancel that comes while the newer program is downloaded: this program
/// read it, so the newer one is not started, and the run ends as a
/// cancelled one that changed no client.
#[test]
fn a_cancel_before_the_newer_program_starts_ends_the_run() {
    let world = World::new();
    let mut newer = manifest();
    newer["minProgramVersion"] = json!("99.0.0");
    world.mock.set_manifest(newer);
    let (mut person, machine) = (Person::away(), Machine::default());
    let options = Options::default();
    options.cancel.request();
    let args = world.args(ConnectArgs {
        all: true,
        yes: true,
        ..ConnectArgs::default()
    });
    let exit = world.connect_with(args, &mut person, &machine, options);
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert_eq!(machine.updates.get(), 1);
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{text}"
    );
    assert!(world.mock.starts().is_empty());
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn a_deployment_from_before_the_command_says_to_use_its_connect_page() {
    let mock = MockDeployment::start();
    let world = World::new();
    // One that serves the program already refuses the manifest's path as
    // the name of a computer; an earlier one has no such route.
    for before_the_program in [false, true] {
        mock.set_no_manifest(before_the_program);
        let (mut person, machine) = (Person::away(), Machine::default());
        let args = ConnectArgs {
            url: Some(mock.base_url.clone()),
            yes: true,
            ..ConnectArgs::default()
        };
        assert_eq!(world.connect(args, &mut person, &machine), Exit::Failed);
        let warned = person.warned.join("\n");
        assert!(
            warned.contains("does not offer `archestra connect` yet. Use its Connect page"),
            "{warned}"
        );
        assert!(!warned.contains("params/target"), "{warned}");
    }
}

#[test]
fn a_disconnect_removes_the_ticked_apps_and_leaves_nothing() {
    let world = World::new().connected();
    assert_ne!(world.computer.tree(), world.before);

    // The list first: it changes nothing.
    let mut person = Person::away();
    let list = DisconnectArgs {
        list: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(list.clone(), &mut person), Exit::Done);
    // The name of the context of the deployment.
    let name = context_name(&world.mock.base_url);
    let host = name.as_str();
    assert!(person.text().contains(&format!("  Claude Code   {host}")));
    assert!(world.receipt().is_some());
    // With no person and no answer on the command line, nothing is removed.
    let mut person = Person::away();
    assert_eq!(
        world.disconnect(DisconnectArgs::default(), &mut person),
        Exit::Usage
    );
    assert!(world.receipt().is_some());
    // A person who unticks the app keeps it.
    let mut person = Person::default();
    person.checklists.push_back((vec!["Claude Code"], true));
    assert_eq!(
        world.disconnect(DisconnectArgs::default(), &mut person),
        Exit::Done
    );
    assert!(
        person
            .text()
            .contains("No app is ticked. Nothing was changed.")
    );
    assert!(world.receipt().is_some());

    // Every connected app is ticked: Enter removes them.
    let mut person = Person::default();
    assert_eq!(
        world.disconnect(DisconnectArgs::default(), &mut person),
        Exit::Done,
        "{}\n{:?}",
        person.text(),
        person.warned
    );
    let row = person.row("Claude Code");
    assert_eq!((row.detail.as_str(), row.ticked), (host, true));
    assert!(person.text().contains("  Claude Code   disconnected"));
    // The setup's provider is not Bedrock: no note about a Bedrock key.
    assert!(!person.text().contains("AWS_BEARER_TOKEN_BEDROCK"));
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);
    // Nothing of the setup, of the receipt or of the saved address stays.
    // The context stays: a later connect needs no address.
    assert_eq!(world.tree_with_the_context_kept(), world.before);

    // There is nothing more to remove, and that is no failure.
    let mut person = Person::away();
    let named = DisconnectArgs {
        app: Some("claude-code".to_owned()),
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(named, &mut person), Exit::Done);
    assert!(
        person
            .text()
            .contains("Claude Code has no Archestra setup on this computer.")
    );
    let mut person = Person::away();
    assert_eq!(world.disconnect(list, &mut person), Exit::Done);
    assert!(
        person
            .text()
            .contains("archestra connected no app on this computer.")
    );
    let mut person = Person::away();
    let unknown = DisconnectArgs {
        app: Some("emacs".to_owned()),
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(unknown, &mut person), Exit::Usage);
}

/// A Bedrock setup takes its own keys out of Claude Code's settings. A key
/// the person exported in their shell is theirs: the disconnect says so.
#[test]
fn a_disconnect_of_a_bedrock_setup_says_what_stays_in_the_shell() {
    let world = World::new();
    world.mock.set_plan(
        "claude-code",
        plan_json("claude-code-bedrock-macos.json", &world.mock.base_url),
    );
    let world = world.connected();

    let mut person = Person::away();
    let yes = DisconnectArgs {
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(yes, &mut person), Exit::Done);
    let text = person.text();
    assert!(text.contains("  Claude Code   disconnected"), "{text}");
    #[cfg(not(windows))]
    assert!(
        person.has_line(
            "Claude Code: If you exported AWS_BEARER_TOKEN_BEDROCK in your shell profile, remove it there too."
        ),
        "{text}"
    );
    #[cfg(windows)]
    assert!(
        person.has_line(
            "Claude Code: If you set AWS_BEARER_TOKEN_BEDROCK in your environment, remove it there too."
        ),
        "{text}"
    );
    assert_eq!(world.tree_with_the_context_kept(), world.before);
}

/// The app went away, and its setup stayed: both commands say so, and a
/// disconnect removes the setup without the app's own command.
#[test]
fn an_app_that_was_removed_shows_its_setup_left_behind_and_a_disconnect_removes_it() {
    let world = World::new().connected();
    world.computer.remove_claude();
    let name = context_name(&world.mock.base_url);
    let host = name.as_str();
    let machine = Machine::default();

    // `archestra connect` cannot connect it, and says what to do.
    let mut person = Person::away();
    let list = world.args(ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    });
    assert_eq!(
        world.connect(list.clone(), &mut person, &machine),
        Exit::Done
    );
    assert!(
        person.has_line(
            "  App removed, setup left behind (`archestra disconnect` removes it): Claude Code"
        ),
        "{}",
        person.text()
    );
    let mut person = Person::away();
    let json_list = ConnectArgs { json: true, ..list };
    assert_eq!(world.connect(json_list, &mut person, &machine), Exit::Done);
    let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
    assert_eq!(listed["apps"][0]["id"], json!("claude-code"));
    assert_eq!(listed["apps"][0]["status"], json!("app_removed"));
    assert_eq!(
        listed["apps"][0]["detail"],
        json!("App removed, setup left behind")
    );
    let mut person = Person::away();
    let exit = world.connect(
        world.args(ConnectArgs {
            yes: true,
            ..named("claude-code")
        }),
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Failed);
    assert!(
        person
            .warned
            .join("\n")
            .contains("Run `archestra disconnect claude-code` to remove the setup"),
        "{:?}",
        person.warned
    );
    assert!(world.mock.starts().len() == 1, "no approval is asked");

    // `archestra disconnect` lists it, ticked.
    let mut person = Person::away();
    let list = DisconnectArgs {
        list: true,
        json: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(list, &mut person), Exit::Done);
    let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
    assert_eq!(
        listed["apps"],
        json!([{
            "id": "claude-code",
            "label": "Claude Code",
            "status": "app_removed",
            "detail": "App removed, setup left behind",
            "deployment": world.mock.base_url,
        }])
    );
    let mut person = Person::default();
    assert_eq!(
        world.disconnect(DisconnectArgs::default(), &mut person),
        Exit::Done,
        "{}\n{:?}",
        person.text(),
        person.warned
    );
    let row = person.row("Claude Code");
    assert_eq!(
        (row.detail.as_str(), row.ticked),
        (
            format!("App removed, setup left behind ({host})").as_str(),
            true
        )
    );
    assert!(person.text().contains("  Claude Code   disconnected"));
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);
    assert!(world.receipt().is_none());
    // With no `claude` to run, the program takes the setup's entries out of
    // Claude Code's files itself: the marketplace, its clone and the
    // enabled plugins. What only Claude Code's own commands remove stays:
    // its record of the installed plugins, and the empty objects and folder
    // that held the entries (Claude Code leaves those too).
    let after = world.tree_with_the_context_kept();
    let differs: Vec<&str> = after
        .keys()
        .chain(world.before.keys())
        .filter(|name| after.get(*name) != world.before.get(*name))
        .map(String::as_str)
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect();
    assert_eq!(
        differs,
        [
            ".claude/plugins/",
            ".claude/plugins/installed_plugins.json",
            ".claude/plugins/known_marketplaces.json",
            ".claude/plugins/marketplaces/",
            ".claude/settings.json",
        ]
    );
    let (_, settings) = world.computer.claude_files();
    let settings = world.computer.json(&settings);
    assert_eq!(settings["extraKnownMarketplaces"], json!({}));
    assert_eq!(settings["enabledPlugins"], json!({}));
    let plugins = world.computer.home().join(".claude/plugins");
    assert_eq!(
        world
            .computer
            .json(&plugins.join("known_marketplaces.json")),
        json!({})
    );
    let installed = world.computer.json(&plugins.join("installed_plugins.json"));
    // By name: on Unix serde_json keeps the order of the file (a crate of the
    // local app turns on its `preserve_order`), elsewhere it sorts.
    let mut names: Vec<&String> = installed["plugins"]
        .as_object()
        .expect("plugins")
        .keys()
        .collect();
    names.sort();
    assert_eq!(
        names,
        [
            "Acme Review@acme-skills",
            "acme-skills@acme-skills",
            "acme-tools@acme-skills"
        ]
    );
}

#[test]
fn a_disconnect_needs_no_deployment_and_sends_the_revoke_later() {
    let world = World::new().connected();
    world
        .mock
        .answer_revokes_with(Some(StatusCode::SERVICE_UNAVAILABLE));
    let mut person = Person::away();
    let yes = DisconnectArgs {
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(yes.clone(), &mut person), Exit::Done);
    let text = person.text();
    assert!(text.contains("  Claude Code   disconnected"), "{text}");
    assert!(
        text.contains("sends the revoke again at its next connect or disconnect"),
        "{text}"
    );
    // The computer is clean but for the revoke that waits.
    let home = world.computer.home();
    assert!(world.receipt().is_none());
    assert_eq!(pending::load(&home).len(), 1);

    // The next run sends it, and then nothing is left.
    world.mock.answer_revokes_with(None);
    let mut person = Person::away();
    assert_eq!(world.disconnect(yes, &mut person), Exit::Done);
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN, FIRST_TOKEN]);
    assert!(pending::load(&home).is_empty());
    assert_eq!(world.tree_with_the_context_kept(), world.before);
}

/// The entry that opens `archestra://` links on Linux, in the home folder.
#[cfg(target_os = "linux")]
const LINK_ENTRY: &str = ".local/share/applications/archestra-link.desktop";

/// The program itself, started as a person's shell starts it, with no
/// person to ask.
#[cfg(unix)]
#[test]
fn the_real_program_installs_itself_connects_and_disconnects() {
    use std::process::{Command, Stdio};

    let world = World::new();
    let home = world.computer.home();
    let path = world
        .computer
        .env(false)
        .var("PATH")
        .expect("PATH")
        .to_owned();
    let run = |program: &Path, args: &[&str]| {
        let output = Command::new(program)
            .args(args)
            .env_clear()
            .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
            .env("HOME", &home)
            .env("PATH", &path)
            .stdin(Stdio::null())
            .output()
            .expect("the program runs");
        (
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    };

    // A program that was downloaded: it runs from another folder.
    let downloaded = Path::new(env!("CARGO_BIN_EXE_archestra"));
    let (code, out, err) = run(
        downloaded,
        &[
            "connect",
            "claude-code",
            "--url",
            &world.mock.base_url,
            "--yes",
            "--no-open",
        ],
    );
    if std::env::var_os("ARCHESTRA_TEST_SHOW_OUTPUT").is_some() {
        println!("{out}\n--- stderr\n{err}");
    }
    assert_eq!(code, Some(0), "{out}\n{err}");
    let installed = home.join(".archestra/bin/archestra");
    assert!(
        out.contains(&format!("Installed archestra in {}", installed.display())),
        "{out}"
    );
    assert!(out.contains("  Claude Code   connected"), "{out}");
    assert!(out.contains("  Start it with: claude "), "{out}");
    assert!(
        out.contains("  Signing Claude Code out of its earlier sign-in to the MCP gateway."),
        "{out}"
    );
    assert!(
        out.contains("  Connection to the MCP gateway: Connected"),
        "{out}"
    );
    assert!(world.receipt().is_some());
    assert_eq!(
        world.mock.results(),
        [(FIRST_TOKEN.to_owned(), "applied".to_owned())]
    );
    // Links of Archestra pages open the installed program.
    #[cfg(target_os = "linux")]
    {
        let entry = std::fs::read_to_string(home.join(LINK_ENTRY)).expect("the link entry");
        assert!(
            entry.contains(&format!("Exec={} link --from-os %u\n", installed.display())),
            "{entry}"
        );
    }

    // The shell function of the app runs the installed program from now
    // on, and so can the person: it knows the deployment.
    let (code, out, _) = run(&installed, &["--version"]);
    assert_eq!(
        (code, out.trim()),
        (Some(0), concat!("archestra ", env!("CARGO_PKG_VERSION")))
    );
    let (code, out, err) = run(&installed, &["connect", "--list"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(
        out.lines().any(|line| line == "  Claude Code   Connected"),
        "{out}"
    );
    // With no person and no answer, nothing is removed.
    let (code, _, err) = run(&installed, &["disconnect"]);
    assert_eq!(code, Some(2), "{err}");
    assert!(world.receipt().is_some());

    // `archestra update` asks the deployment of the connect: this computer
    // has no MCP bridge. Nothing changes before the SHA-256 is right.
    let (code, out, err) = run(&installed, &["update"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(out.contains("nothing to update"), "{out}");
    // The new program installs itself, as `archestra install` does: it puts
    // itself in the place of the installed one, which runs, with a rename.
    // The PATH of the run has no `cp`.
    let newer = format!(
        "#!/bin/sh\nif [ \"$1\" = install ]; then /bin/cp \"$0\" '{0}.new' && /bin/mv '{0}.new' '{0}'; exit; fi\necho 'archestra 9.9.9'\n",
        installed.display()
    );
    let newer = newer.as_bytes();
    world.mock.serve_program(newer);
    let mut serves = manifest();
    serves["programVersion"] = json!("9.9.9");
    serves["programSha256"] = json!("00".repeat(32));
    world.mock.set_manifest(serves.clone());
    let (code, _, err) = run(&installed, &["update"]);
    assert_eq!(code, Some(1), "{err}");
    assert_eq!(
        run(&installed, &["--version"]).1.trim(),
        concat!("archestra ", env!("CARGO_PKG_VERSION"))
    );
    serves["programSha256"] = json!(archestra_desktop::program::sha256_hex(newer));
    world.mock.set_manifest(serves.clone());
    // `--check` only asks: it says what Archestra serves, and installs
    // nothing. With `--events` it says the same in lines that a program
    // reads, and the check is its only step.
    let (code, out, err) = run(&installed, &["update", "--check"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(
        out.contains("Archestra serves version 9.9.9. Run `archestra update` to install it."),
        "{out}"
    );
    let (code, out, err) = run(&installed, &["update", "--check", "--events"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    let events: Vec<serde_json::Value> = out
        .lines()
        .map(|line| serde_json::from_str(line).expect("each line is an event"))
        .collect();
    assert_eq!(
        events[..3],
        [
            json!({"event": "step", "step": "check", "state": "working"}),
            json!({"event": "step", "step": "check", "state": "done"}),
            json!({
                "event": "update",
                "state": "available",
                "version": "9.9.9",
                "sha256": archestra_desktop::program::sha256_hex(newer),
            }),
        ],
        "{out}"
    );
    assert_eq!(events.last(), Some(&json!({"event": "end", "code": 0})));
    assert!(
        events.iter().all(|event| event["step"] != "download"),
        "{out}"
    );
    assert_eq!(
        run(&installed, &["--version"]).1.trim(),
        concat!("archestra ", env!("CARGO_PKG_VERSION"))
    );
    // A program that puts itself in place and fails after that, as when
    // `archestra` in the background does not start again: the update says
    // that the program is installed, never that it did not change.
    let half = format!(
        "#!/bin/sh\nif [ \"$1\" = install ]; then /bin/cp \"$0\" '{0}.new' && /bin/mv '{0}.new' '{0}'; echo 'archestra: cannot start archestra in the background' >&2; exit 1; fi\necho 'archestra 9.9.8'\n",
        installed.display()
    );
    let half = half.as_bytes();
    world.mock.serve_program(half);
    let mut half_serves = serves.clone();
    half_serves["programVersion"] = json!("9.9.8");
    half_serves["programSha256"] = json!(archestra_desktop::program::sha256_hex(half));
    world.mock.set_manifest(half_serves);
    let (code, out, err) = run(&installed, &["update", "--events"]);
    assert_eq!(code, Some(1), "{out}\n{err}");
    let failed = out
        .lines()
        .map(|line| serde_json::from_str::<serde_json::Value>(line).expect("an event"))
        .find(|event| event["state"] == "failed")
        .expect("a failed step");
    assert_eq!(failed["step"], "install", "{out}");
    let detail = failed["detail"].as_str().expect("a detail");
    assert!(
        detail.starts_with(
            "the new program is installed, but it did not start archestra in the background again"
        ),
        "{detail}"
    );
    assert!(!detail.contains("did not change"), "{detail}");
    assert_eq!(run(&installed, &["--version"]).1.trim(), "archestra 9.9.8");
    // The installed program is that stand-in now: the program of this build
    // updates it.
    world.mock.serve_program(newer);
    world.mock.set_manifest(serves.clone());
    // An update that no person asked for, the tray icon's, comes only from
    // an Archestra that the person chose: nothing chose this one yet.
    let (code, out, err) = run(downloaded, &["update", "--auto"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(
        out.contains("This computer does not update by itself from this Archestra"),
        "{out}"
    );
    archestra_desktop::update::save_archestra_url(&world.computer.home(), &world.mock.base_url)
        .expect("save the address");
    // This Archestra does not allow automatic updates (`auto_update` is
    // false): the update that no person asked for does nothing, and says
    // why.
    let (code, out, err) = run(downloaded, &["update", "--auto"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(
        out.contains("Archestra does not allow automatic updates"),
        "{out}"
    );
    assert_eq!(run(&installed, &["--version"]).1.trim(), "archestra 9.9.8");
    // A person who asks updates all the same.
    let (code, out, err) = run(downloaded, &["update"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(
        out.contains("Updated the program to version 9.9.9."),
        "{out}"
    );
    assert_eq!(run(&installed, &["--version"]).1.trim(), "archestra 9.9.9");
    // The program of this build again, for the rest of the test.
    world.mock.set_manifest(manifest());
    let installed = downloaded;

    let (code, out, err) = run(installed, &["disconnect", "--yes"]);
    if std::env::var_os("ARCHESTRA_TEST_SHOW_OUTPUT").is_some() {
        println!("{out}\n--- stderr\n{err}");
    }
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(out.contains("  Claude Code   disconnected"), "{out}");
    // The app is signed out first, while its settings still have the
    // server: the stand-in finds no sign-in to clear otherwise.
    assert!(
        out.contains("  Signing Claude Code out of the MCP gateway."),
        "{out}"
    );
    assert!(!out.contains("may still hold its sign-in"), "{out}");
    assert_eq!(
        world
            .computer
            .calls()
            .iter()
            .filter(|call| call.0 == "mcp logout prod_gateway")
            .count(),
        2,
        "one at the connect, one at the disconnect: {:?}",
        world.computer.calls()
    );
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);
    // The app's own files are as before the connect. The program and its
    // place on the PATH stay: `archestra uninstall` removes those.
    let after = world.computer.tree();
    for (name, content) in &world.before {
        let kept = name == ".archestra/bin/archestra"
            || [
                ".bashrc",
                ".profile",
                ".zshrc",
                ".zprofile",
                ".bash_profile",
            ]
            .contains(&name.as_str());
        assert!(kept || after.get(name) == Some(content), "{name} changed");
    }
    assert!(!after.contains_key(".archestra/connect/"));
    assert!(!after.contains_key(".archestra/connections/"));
    // The context of the connect stays for the next one.
    assert!(after.contains_key(".archestra/contexts.json"));

    // `archestra uninstall` disconnects the apps first: with no program
    // left, nothing could take their setups out. Only on Linux, where a
    // `PATH` with no `systemctl` keeps the test away from the session of
    // the person who runs it.
    #[cfg(target_os = "linux")]
    {
        let (code, out, err) = run(
            downloaded,
            &[
                "connect",
                "claude-code",
                "--url",
                &world.mock.base_url,
                "--yes",
                "--no-open",
            ],
        );
        assert_eq!(code, Some(0), "{out}\n{err}");
        assert!(world.receipt().is_some());
        let logouts = || {
            world
                .computer
                .calls()
                .iter()
                .filter(|call| call.0 == "mcp logout prod_gateway")
                .count()
        };
        let before_uninstall = logouts();
        let (code, out, err) = run(downloaded, &["uninstall"]);
        assert_eq!(code, Some(0), "{out}\n{err}");
        assert!(out.contains("  Claude Code   disconnected"), "{out}");
        // The uninstall signs the app out too.
        assert!(
            out.contains("  Signing Claude Code out of the MCP gateway."),
            "{out}"
        );
        assert_eq!(logouts(), before_uninstall + 1);
        assert!(!out.contains("may still hold its sign-in"), "{out}");
        assert!(out.contains("Removed Archestra from this device."), "{out}");
        assert!(
            out.contains("- Removed the entry that opens archestra:// links."),
            "{out}"
        );
        assert_eq!(world.mock.revokes(), [FIRST_TOKEN, FIRST_TOKEN]);
        let after = world.computer.tree();
        assert!(!after.contains_key(LINK_ENTRY), "{after:?}");
        assert!(!after.contains_key(".archestra/bin/archestra"), "{after:?}");
        assert!(!after.contains_key(".archestra/connections/"));
        // No context is left: the next program starts with none.
        assert!(!after.contains_key(".archestra/contexts.json"), "{after:?}");
        assert!(!after.contains_key(".archestra/contexts/"), "{after:?}");
        let (claude_json, settings) = world.computer.claude_files();
        for file in [claude_json, settings] {
            let name = file.strip_prefix(&home).expect("in the home folder");
            let name = name.to_string_lossy().into_owned();
            assert_eq!(after.get(&name), world.before.get(&name), "{name}");
        }
        // The startup files of the shells are as before the first connect:
        // one that the program made for its lines is gone again.
        for name in [
            ".bashrc",
            ".profile",
            ".zshrc",
            ".zprofile",
            ".bash_profile",
        ] {
            assert_eq!(after.get(name), world.before.get(name), "{name}");
        }
    }
}

/// Setups that the installer of an earlier version wrote. Their fixtures are
/// the shapes of bash.
#[cfg(unix)]
#[path = "connect_legacy.rs"]
mod legacy;

/// Contexts: the Archestras the computer knows, and the context file of a
/// download.
#[path = "connect_contexts.rs"]
mod contexts_of_the_computer;

/// `archestra://` links of Archestra pages.
#[path = "connect_links.rs"]
mod links_of_pages;

/// `archestra setup`, and the program opened with a double-click.
#[path = "connect_setup.rs"]
mod setup_of_the_computer;

/// The tray icon: its actions with the commands, and the runs that reach it.
#[path = "connect_tray.rs"]
mod tray_icon;

/// The status of a connection: the events of a run, the parts and the
/// sign-in in the receipt and the list, and their report.
#[path = "connect_status.rs"]
mod status_of_a_connection;

/// Connect runs: the click of the Connect page, from a link or a download.
#[path = "connect_runs.rs"]
mod runs_of_the_page;

/// A deployment connects and disconnects as a whole, with its clients.
#[path = "connect_operations.rs"]
mod operations_of_a_deployment;

/// One part of an app: `--part` turns it off and on, and what keeps it off.
#[path = "connect_parts.rs"]
mod parts_of_an_app;

/// Claude Desktop: its Claude sign-in is kept across disconnects. The
/// program finds the app itself, which is an app of macOS here.
#[cfg(target_os = "macos")]
#[path = "connect_desktop.rs"]
mod claude_desktop;
/// Puts a stand-in for the ChatGPT app on the test computer: the program
/// counts the app itself, not a folder of data that a removed app left.
#[cfg(target_os = "macos")]
fn with_chatgpt_app(computer: &Computer) {
    std::fs::create_dir_all(
        computer
            .home()
            .join("Applications/ChatGPT.app/Contents/MacOS"),
    )
    .expect("the ChatGPT app");
}

/// Codex and the ChatGPT app read one `config.toml`, so one of the two is
/// set up at a time. A run for every client leaves ChatGPT out while Codex
/// is set up; a connect of ChatGPT by its name takes Codex's setup off
/// first, for good; and the disconnect leaves the home folder as it was.
#[cfg(target_os = "macos")]
#[test]
fn a_connect_of_chatgpt_takes_the_place_of_the_setup_of_codex() {
    let mock = MockDeployment::start();
    let codex = json!([{ "kind": "command", "name": "codex" }]);
    let mut offered = manifest();
    offered["apps"] = json!([
        app("codex", "Codex", true, true, codex.clone()),
        app("chatgpt", "ChatGPT", true, true, codex),
    ]);
    mock.set_manifest(offered);
    let mut chatgpt = plan_json("chatgpt-all-macos.json", &mock.base_url);
    chatgpt["setupId"] = json!(SECOND_SETUP);
    chatgpt["revokeToken"] = json!(SECOND_TOKEN);
    let computer = Computer::for_plan(
        &Plan::from_value(chatgpt.clone()).expect("the fixture plan"),
        false,
    );
    mock.set_plan("codex", plan_json("codex-all-macos.json", &mock.base_url));
    mock.set_plan("chatgpt", chatgpt);
    with_chatgpt_app(&computer);
    let before = computer.tree();
    let world = World {
        mock,
        computer,
        before,
    };
    let home = world.computer.home();
    let has = |id: &str| {
        receipt::load(&home, id)
            .expect("a readable receipt")
            .is_some()
    };
    let connect = |args: ConnectArgs| {
        let mut person = Person::away();
        let exit = world.connect(
            world.args(ConnectArgs {
                yes: true,
                no_sign_in: true,
                ..args
            }),
            &mut person,
            &Machine::default(),
        );
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        person.text()
    };

    // Both wait: the run for every client connects the first, Codex.
    connect(ConnectArgs {
        all: true,
        ..ConnectArgs::default()
    });
    assert!(has("codex") && !has("chatgpt"));
    // Codex is set up: the run for every client leaves ChatGPT out.
    connect(ConnectArgs {
        all: true,
        ..ConnectArgs::default()
    });
    assert!(has("codex") && !has("chatgpt"));

    // By its name, ChatGPT takes the place of Codex's setup.
    connect(named("chatgpt"));
    assert!(has("chatgpt") && !has("codex"));
    assert_eq!(world.mock.revokes(), [FIRST_TOKEN]);

    let mut person = Person::away();
    let gone = DisconnectArgs {
        app: Some("chatgpt".to_owned()),
        yes: true,
        forget: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(gone, &mut person), Exit::Done);
    assert_eq!(
        world.tree_with_the_context_kept(),
        world.before,
        "{}",
        person.text()
    );
}

/// The shared skills of ChatGPT are in the plugin of its tools, so a setup
/// with none is asked for: where they are off, and in a run that no person
/// asked for where the setup of Codex, whose place it takes, has none. Such
/// a run opens no page: the sign-in to the gateway is left for the person.
#[cfg(target_os = "macos")]
#[test]
fn a_connect_of_chatgpt_leaves_out_the_skills_that_are_off() {
    use archestra_desktop::connect::plan::Part;

    let codex_apps = || {
        let codex = json!([{ "kind": "command", "name": "codex" }]);
        let mut offered = manifest();
        offered["startFields"] = json!(["exclude"]);
        offered["apps"] = json!([
            app("codex", "Codex", true, true, codex.clone()),
            app("chatgpt", "ChatGPT", true, true, codex),
        ]);
        offered
    };
    // What is off before the connect of ChatGPT, whether a person asks for
    // it, and what the deployment is asked to leave out.
    for (off_in_codex, off_for_all, unattended, exclude) in [
        (false, false, true, None),
        (true, false, true, Some(json!(["skills"]))),
        (true, false, false, None),
        (false, true, false, Some(json!(["skills"]))),
    ] {
        let case = format!("codex: {off_in_codex}, all: {off_for_all}, alone: {unattended}");
        let mock = MockDeployment::start();
        mock.set_manifest(codex_apps());
        let mut chatgpt = plan_json("chatgpt-all-macos.json", &mock.base_url);
        chatgpt["setupId"] = json!(SECOND_SETUP);
        chatgpt["revokeToken"] = json!(SECOND_TOKEN);
        let computer = Computer::for_plan(
            &Plan::from_value(chatgpt.clone()).expect("the fixture plan"),
            false,
        );
        mock.set_plan("codex", plan_json("codex-all-macos.json", &mock.base_url));
        mock.set_plan("chatgpt", chatgpt);
        with_chatgpt_app(&computer);
        let before = computer.tree();
        let world = World {
            mock,
            computer,
            before,
        };
        let home = world.computer.home();
        let connect = |args: ConnectArgs| {
            let mut person = Person::away();
            let args = world.args(ConnectArgs { yes: true, ..args });
            let exit = world.connect(args, &mut person, &Machine::default());
            assert_eq!(exit, Exit::Done, "{case}: {}", person.text());
        };
        connect(ConnectArgs {
            no_sign_in: true,
            ..named("codex")
        });
        if off_in_codex {
            let mut codex = receipt::load(&home, "codex")
                .expect("a readable receipt")
                .expect("a receipt");
            codex.turn_off(&[Part::Skills]);
            std::fs::write(
                receipt::receipt_path(&home, "codex"),
                serde_json::to_vec(&codex).expect("JSON"),
            )
            .expect("saved");
        }
        if off_for_all {
            archestra_desktop::connect::choice::set(&home, Part::Skills, false).expect("chosen");
        }
        let calls_before = world.computer.calls().len();
        connect(ConnectArgs {
            unattended,
            no_sign_in: !unattended,
            ..named("chatgpt")
        });

        let starts = world.mock.starts();
        let asked = &starts.last().expect("a start")["clients"][0];
        assert_eq!(asked["clientId"], json!("chatgpt"), "{case}");
        assert_eq!(asked.get("exclude"), exclude.as_ref(), "{case}");
        let calls = format!("{:?}", &world.computer.calls()[calls_before..]);
        assert!(!calls.contains("login"), "{case}: {calls}");
        let receipt = receipt::load(&home, "chatgpt")
            .expect("a readable receipt")
            .expect("ChatGPT is set up");
        let sign_in = receipt.sign_in.expect("the plan has a sign-in");
        assert_eq!(sign_in.state, receipt::SIGN_IN_NEEDED, "{case}");
    }
}

/// ChatGPT is found by its app, and its setup runs Codex. With no Codex on
/// the computer, a run for every client leaves ChatGPT out, and a connect
/// by its name says what is missing. Nothing changes.
#[cfg(target_os = "macos")]
#[test]
fn chatgpt_with_no_codex_to_run_is_left_out_and_refused_by_name() {
    let mut world = World::new();
    with_chatgpt_app(&world.computer);
    world.before = world.computer.tree();
    let mut offered = manifest();
    offered["apps"] = json!([app(
        "chatgpt",
        "ChatGPT",
        true,
        true,
        // The stand-in for the app: a folder that is on the test computer.
        json!([{ "kind": "path", "path": { "base": "home", "rel": ".cursor" } }]),
    )]);
    world.mock.set_manifest(offered);
    // No Codex of the person's own, and the stand-in carries none.
    let bin = world
        .computer
        .home()
        .parent()
        .expect("the test folder")
        .join("bin");
    std::fs::remove_file(bin.join("codex")).expect("the stand-in for codex");
    let machine = Machine::default();

    let mut person = Person::default();
    let ended = world.connect(world.args(named("chatgpt")), &mut person, &machine);
    assert_eq!(ended, Exit::Failed);
    let warned = person.warned.join("\n");
    assert!(
        warned.contains(
            "The setup of ChatGPT runs Codex, and archestra did not find a Codex on this computer."
        ),
        "{warned}"
    );

    let mut person = Person::away();
    let all = world.args(ConnectArgs {
        all: true,
        yes: true,
        ..ConnectArgs::default()
    });
    assert_eq!(world.connect(all, &mut person, &machine), Exit::Done);
    assert!(
        person
            .text()
            .contains("No client on this computer can connect to"),
        "{}",
        person.text()
    );
    assert!(world.mock.starts().is_empty());
    assert_eq!(world.computer.tree(), world.before);
}

/// What the deployment keeps of a client that the person turned off ends
/// when the client that shares its settings connects: one of Codex and
/// ChatGPT is set up or kept, never both, so a later connect of the first
/// takes the place of the second and leaves one setup.
#[cfg(target_os = "macos")]
#[test]
fn a_kept_setup_of_codex_ends_when_chatgpt_connects() {
    let mock = MockDeployment::start();
    let codex = json!([{ "kind": "command", "name": "codex" }]);
    let mut offered = manifest();
    offered["setupRefresh"] = json!(true);
    offered["apps"] = json!([
        app("codex", "Codex", true, true, codex.clone()),
        app("chatgpt", "ChatGPT", true, true, codex),
    ]);
    mock.set_manifest(offered);
    let mut chatgpt = plan_json("chatgpt-all-macos.json", &mock.base_url);
    chatgpt["setupId"] = json!(SECOND_SETUP);
    chatgpt["revokeToken"] = json!(SECOND_TOKEN);
    let computer = Computer::for_plan(
        &Plan::from_value(chatgpt.clone()).expect("the fixture plan"),
        false,
    );
    mock.set_plan("codex", plan_json("codex-all-macos.json", &mock.base_url));
    mock.set_plan("chatgpt", chatgpt);
    with_chatgpt_app(&computer);
    let before = computer.tree();
    let world = World {
        mock,
        computer,
        before,
    };
    let home = world.computer.home();
    let has = |id: &str| {
        receipt::load(&home, id)
            .expect("a readable receipt")
            .is_some()
    };
    let kept = |id: &str| {
        let contexts = contexts::load(&home).ready().expect("contexts");
        let context = contexts.connected().expect("the connected deployment");
        archestra_desktop::connect::remembered::load(&home, context, id).is_some()
    };
    let connect = |app: &str| {
        let mut person = Person::away();
        let exit = world.connect(
            world.args(ConnectArgs {
                yes: true,
                no_sign_in: true,
                ..named(app)
            }),
            &mut person,
            &Machine::default(),
        );
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    };

    connect("codex");
    let mut person = Person::away();
    let off = DisconnectArgs {
        app: Some("codex".to_owned()),
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(off, &mut person), Exit::Done);
    assert!(!has("codex") && kept("codex"), "{}", person.text());

    // Another run holds the lock of Codex (its first connect, say): a
    // connect of ChatGPT beside it would set both up, so it is refused.
    // What is kept for Codex stays: only a connect that went well ends it.
    let lock = home.join(".archestra/connect/locks/codex.lock");
    std::fs::create_dir_all(&lock).expect("the lock of another run");
    let mut person = Person::away();
    let refused = world.connect(
        world.args(ConnectArgs {
            yes: true,
            no_sign_in: true,
            ..named("chatgpt")
        }),
        &mut person,
        &Machine::default(),
    );
    assert_eq!(refused, Exit::Failed, "{}", person.text());
    let said = format!("{}\n{}", person.text(), person.warned.join("\n"));
    assert!(
        said.contains(
            "Codex uses the same settings as ChatGPT, and another run changes its setup now."
        ),
        "{said}"
    );
    assert!(!has("chatgpt") && kept("codex"));
    std::fs::remove_dir_all(&lock).expect("the other run ended");

    connect("chatgpt");
    assert!(has("chatgpt") && !has("codex"));
    assert!(!kept("codex"), "what was kept for Codex ended");

    connect("codex");
    assert!(has("codex") && !has("chatgpt"));
    assert!(!kept("chatgpt"));

    // The person turns Codex off, and a run for every client comes: the
    // client that the deployment keeps is the one of the two it connects.
    let mut person = Person::away();
    let off = DisconnectArgs {
        app: Some("codex".to_owned()),
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(off, &mut person), Exit::Done);
    assert!(kept("codex"));
    let mut person = Person::away();
    let all = world.args(ConnectArgs {
        all: true,
        yes: true,
        no_sign_in: true,
        ..ConnectArgs::default()
    });
    let exit = world.connect(all, &mut person, &Machine::default());
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(has("codex") && !has("chatgpt"), "{}", person.text());
}
