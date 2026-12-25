//! A deployment connects and disconnects as a whole: the clients that are
//! connected to it come off together and are remembered, they connect
//! again with no approval, and a run over several clients that fails takes
//! itself back. Two clients here: Claude Code, with the plan of the
//! fixtures, and Cursor, with a small plan of this file.

use archestra_desktop::connect::cancel::CancelRequest;
use archestra_desktop::connect::remembered;
use archestra_desktop::contexts::Loaded;
use archestra_desktop::contexts::commands::{self as context_commands, ContextCommand};

use super::*;

const CURSOR_SETUP: &str = "00000000-0000-4000-8000-0000000000c1";
const CURSOR_TOKEN: &str = "archestra_cst_cursor_revoke_token";
/// The steps of Cursor's plan: more than the plan of Claude Code has, so
/// that a fault at one of the last ones stops Cursor only.
const CURSOR_STEPS: usize = 30;
/// A step that only the plan of Cursor has.
const ONLY_CURSOR: Stop = Stop {
    step: CURSOR_STEPS - 2,
    at: StopAt::AfterChange,
};

/// The plan of Cursor: its gateway entry, then keys of its own.
fn cursor_plan(base_url: &str) -> Value {
    let file = json!({ "base": "home", "rel": ".cursor/mcp.json" });
    let mut steps = vec![json!({
        "id": "cursor.mcp", "say": "Adding Archestra tools as \"prod_gateway\"",
        "part": "tools", "type": "jsonSet", "file": file,
        "at": ["mcpServers", "prod_gateway"],
        "value": { "url": format!("{base_url}/v1/mcp/prod-gateway") },
    })];
    steps.extend((1..CURSOR_STEPS).map(|index| {
        json!({
            "id": format!("cursor.note.{index}"), "part": "tools", "type": "jsonSet",
            "file": file, "at": ["archestra", format!("key{index}")], "value": index,
        })
    }));
    json!({
        "format": 1, "clientId": "cursor", "setupId": CURSOR_SETUP, "revision": 1,
        "baseUrl": base_url, "deploymentId": "deployment-1", "needsGit": false,
        "steps": steps,
        "ending": {
            "parts": [{ "name": "Tools", "detail": "Added as \"prod_gateway\"" }],
            "signIn": { "argv": null, "howTo": "Open the MCP settings of Cursor and sign in to \"prod_gateway\"." },
            "launch": null, "notes": [],
        },
        "revokeToken": CURSOR_TOKEN,
    })
}

/// A manifest that sets Cursor up from the terminal too. `keeps`: the
/// deployment keeps the setup of a client that is disconnected.
fn manifest_with_cursor(keeps: bool) -> Value {
    let mut manifest = manifest();
    for app in manifest["apps"].as_array_mut().expect("apps") {
        if app["id"] == json!("cursor") {
            app["hasPlan"] = json!(true);
        }
    }
    if keeps {
        manifest["setupRefresh"] = json!(true);
    }
    manifest
}

fn all() -> ConnectArgs {
    ConnectArgs {
        all: true,
        yes: true,
        ..ConnectArgs::default()
    }
}

fn again() -> ConnectArgs {
    ConnectArgs {
        again: true,
        yes: true,
        ..ConnectArgs::default()
    }
}

fn fault(stop: Stop) -> Options {
    let mut options = Options::default();
    options.hooks.fault = Some(stop);
    options
}

impl World {
    /// A deployment that keeps setups and sets up both clients.
    fn keeping() -> Self {
        let world = Self::new();
        world.mock.set_manifest(manifest_with_cursor(true));
        world
            .mock
            .set_plan("cursor", cursor_plan(&world.mock.base_url));
        world
    }

    /// Both clients connected, with one approval.
    fn both_connected(self) -> Self {
        let (mut person, machine) = (Person::away(), Machine::default());
        let exit = self.connect(self.args(all()), &mut person, &machine);
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        assert!(self.receipt().is_some() && self.cursor().is_some());
        self
    }

    fn cursor(&self) -> Option<receipt::Receipt> {
        receipt::load(&self.computer.home(), "cursor").expect("a readable receipt")
    }

    fn in_context(
        &self,
        command: ContextCommand,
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
        context_commands::run(&command, &mut host)
    }

    /// `archestra context <command>`, which must go well.
    fn context_done(&self, command: ContextCommand) -> Person {
        let mut person = Person::away();
        let exit = self.in_context(
            command,
            &mut person,
            &Machine::default(),
            Options::default(),
        );
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        person
    }

    fn stored(&self) -> contexts::Contexts {
        match contexts::load(&self.computer.home()) {
            Loaded::Ready(contexts) => contexts,
            other => panic!("contexts: {other:?}"),
        }
    }

    /// The name of the connected deployment.
    fn connected_deployment(&self) -> Option<String> {
        self.stored()
            .connected()
            .map(|context| context.name.clone())
    }

    /// The clients that the context of the mock remembers, with the token
    /// of each.
    fn remembered(&self) -> Vec<(String, String)> {
        let stored = self.stored();
        let context = stored
            .by_address(&self.mock.base_url)
            .expect("the context of the deployment");
        remembered::of_context(&self.computer.home(), context)
            .into_iter()
            .map(|(app, kept)| (app.id.to_owned(), kept.token))
            .collect()
    }

    /// The files of the client apps: everything but `.archestra`.
    fn client_files(&self) -> BTreeMap<String, Option<Vec<u8>>> {
        self.computer
            .tree()
            .into_iter()
            .filter(|(name, _)| !name.starts_with(".archestra"))
            .collect()
    }

    fn outcomes(&self) -> Vec<String> {
        self.mock
            .results()
            .into_iter()
            .map(|(_, outcome)| outcome)
            .collect()
    }

    /// `archestra disconnect`, with the options of a test.
    fn disconnect_with(&self, args: DisconnectArgs, person: &mut Person, options: Options) -> Exit {
        let env = self.computer.env(false);
        let progress = Recorder::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: person,
            system: &Machine::default(),
            options,
        };
        commands::disconnect(&args, &mut host)
    }

    /// The clients that the context of the deployment at `base_url`
    /// remembers.
    fn remembered_at(&self, base_url: &str) -> Vec<String> {
        let stored = self.stored();
        let context = stored
            .by_address(base_url)
            .expect("the context of the deployment");
        remembered::of_context(&self.computer.home(), context)
            .into_iter()
            .map(|(app, _)| app.id.to_owned())
            .collect()
    }

    /// The setup of each client that is connected: Claude Code, then
    /// Cursor.
    fn setups(&self) -> (Option<String>, Option<String>) {
        (
            self.receipt().map(|receipt| receipt.setup_id),
            self.cursor().map(|receipt| receipt.setup_id),
        )
    }
}

/// A second deployment that keeps setups and sets up both clients, as a
/// context of the computer of `world`. The stand-in `claude` names its
/// marketplace as the repository does: as the one of the first.
fn second_keeping(world: &World) -> MockDeployment {
    let other = super::contexts_of_the_computer::second_deployment();
    let mut manifest = manifest_with_cursor(true);
    manifest["deploymentId"] = json!("deployment-2");
    other.set_manifest(manifest);
    let plan = plan_json(EVERYTHING, &other.base_url);
    for step in plan["steps"].as_array().expect("steps") {
        if step["type"] == json!("claudeCodeMarketplace") {
            world.computer.name_marketplace(
                step["cloneUrl"].as_str().expect("its address"),
                step["name"].as_str().expect("its name"),
            );
        }
    }
    world.context_done(ContextCommand::Add {
        target: other.base_url.clone(),
        name: None,
        use_it: false,
    });
    other
}

/// Options whose cancel the person asks for while the files of a client
/// change: after a step of a connect. The run hears it after that client.
fn cancelled_in_a_connect() -> Options {
    let cancel = CancelRequest::default();
    let mut options = Options {
        cancel: cancel.clone(),
        ..Options::default()
    };
    options.hooks.after_step = Some(std::sync::Arc::new(move |_| cancel.request()));
    options
}

/// Options whose cancel the person asks for while a disconnect takes a
/// setup out of the files of a client. The run hears it after that client.
fn cancelled_in_a_disconnect() -> Options {
    let cancel = CancelRequest::default();
    let mut options = Options {
        cancel: cancel.clone(),
        ..Options::default()
    };
    options.hooks.before_journal_removal = Some(std::sync::Arc::new(move |_| cancel.request()));
    options
}

/// Options of a run that the person cancelled before it began.
fn cancelled_at_once() -> Options {
    let options = Options::default();
    options.cancel.request();
    options
}

const PUT_BACK_LINE: &str =
    "archestra put back what this run changed: every client is as it was before.";

fn before_without_archestra(world: &World) -> BTreeMap<String, Option<Vec<u8>>> {
    world
        .before
        .iter()
        .filter(|(name, _)| !name.starts_with(".archestra"))
        .map(|(name, bytes)| (name.clone(), bytes.clone()))
        .collect()
}

fn disconnect_context() -> ContextCommand {
    ContextCommand::Disconnect { name: None }
}

fn connect_context() -> ContextCommand {
    ContextCommand::Connect { name: None }
}

/// The first connect of several clients: one request, one approval, one
/// code; no client is signed in by the run, and none is signed out.
#[test]
fn several_first_clients_connect_with_one_approval_and_no_sign_in() {
    let world = World::keeping();
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(world.args(all()), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);

    let starts = world.mock.starts();
    assert_eq!(starts.len(), 1, "one request for both");
    assert_eq!(
        starts[0]["clients"],
        json!([
            { "clientId": "claude-code", "mode": "new" },
            { "clientId": "cursor", "mode": "new" },
        ])
    );
    assert!(starts[0].get("run").is_none());
    assert_eq!(machine.opened.borrow().len(), 1, "one approval page");
    assert_eq!(world.mock.exchanges().len(), 1, "one exchange: {text}");
    assert!(!text.contains("code"), "no code to compare: {text}");
    assert!(world.mock.refreshes().is_empty());

    // No sign-in ran, in a terminal or without one, and no sign-out.
    assert!(machine.sign_ins.borrow().is_empty());
    assert!(machine.captured.borrow().is_empty());
    assert!(
        world
            .computer
            .calls()
            .iter()
            .all(|call| !call.0.starts_with("mcp log")),
        "{:?}",
        world.computer.calls()
    );
    let receipt = world.receipt().expect("Claude Code");
    let sign_in = receipt.sign_in.expect("its sign-in");
    assert!(!sign_in.is_done(), "the sign-in is needed");
    assert!(world.cursor().is_some());
    assert_eq!(world.outcomes(), ["applied", "applied"]);
    assert_eq!(
        world.connected_deployment(),
        Some(context_name(&world.mock.base_url))
    );

    // The summary names the client that the run left out, and why.
    assert!(
        text.contains("Connect Pi on the Connect page.") || !text.contains("on the Connect page."),
        "{text}"
    );
}

/// A deployment is disconnected with its clients: each client app is as it
/// was before its first connect, nothing is revoked, and the deployment
/// remembers the clients. A connect brings them back with no approval.
#[test]
fn a_deployment_disconnects_with_its_clients_and_connects_again_with_no_approval() {
    let world = World::keeping().both_connected();
    let name = context_name(&world.mock.base_url);
    let machine = Machine::default();
    machine.bridge.running.set(true);

    let mut person = Person::away();
    let exit = world.in_context(
        disconnect_context(),
        &mut person,
        &machine,
        Options::default(),
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(
        person.has_line(&format!(
            "Disconnected from `{name}`. `archestra context connect` connects it again, with the clients that were connected."
        )),
        "{}",
        person.text()
    );
    // The client apps are as they were before any connect.
    assert_eq!(world.client_files(), before_without_archestra(&world));
    assert!(world.receipt().is_none() && world.cursor().is_none());
    // The deployment stays the current one, disconnected, and remembers
    // both with the token of each setup.
    let stored = world.stored();
    assert_eq!(
        stored.current().map(|c| c.name.as_str()),
        Some(name.as_str())
    );
    assert!(stored.disconnected && stored.connected().is_none());
    assert_eq!(
        world.remembered(),
        [
            ("claude-code".to_owned(), FIRST_TOKEN.to_owned()),
            ("cursor".to_owned(), CURSOR_TOKEN.to_owned()),
        ]
    );
    // Nothing is revoked, and no app was signed out; the deployment knows
    // that the setups are disconnected on this computer.
    assert!(world.mock.revokes().is_empty());
    assert!(
        world
            .computer
            .calls()
            .iter()
            .all(|call| call.0 != "mcp logout prod_gateway")
    );
    assert_eq!(
        world.outcomes(),
        ["applied", "applied", "disconnected", "disconnected"]
    );
    // The MCP bridge is not asked to stop: `archestra` in the background
    // runs it only for a connected deployment.
    assert!(machine.bridge.calls().is_empty());

    // The lists say it.
    let listed = world.context_done(ContextCommand::List { json: true });
    let listed: Value = serde_json::from_str(&listed.text()).expect("JSON");
    assert_eq!(listed["contexts"][0]["connected"], json!(false));
    assert_eq!(listed["contexts"][0]["apps"], json!([]));
    assert_eq!(
        listed["contexts"][0]["remembered"],
        json!(["claude-code", "cursor"])
    );
    let lines = world.context_done(ContextCommand::List { json: false });
    assert!(
        lines.text().contains("disconnected") && lines.text().contains("Claude Code (remembered)"),
        "{}",
        lines.text()
    );
    let mut person = Person::away();
    let list = ConnectArgs {
        list: true,
        json: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(list, &mut person, &machine), Exit::Done);
    let apps: Value = serde_json::from_str(&person.text()).expect("JSON");
    let status_of = |id: &str| {
        apps["apps"]
            .as_array()
            .expect("apps")
            .iter()
            .find(|app| app["id"] == json!(id))
            .map(|app| app["status"].clone())
    };
    assert_eq!(status_of("claude-code"), Some(json!("remembered")));
    assert_eq!(status_of("cursor"), Some(json!("remembered")));
    assert_eq!(apps["connected"], json!(false));
    let mut person = Person::away();
    let list = ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(list, &mut person, &machine), Exit::Done);
    assert!(
        person
            .text()
            .contains(" is disconnected. A connect of an app connects it too."),
        "{}",
        person.text()
    );

    // A second disconnect has nothing to do.
    let again = world.context_done(disconnect_context());
    assert!(again.has_line(&format!("`{name}` is disconnected already.")));

    // The connect: both clients are back, with no approval and no browser.
    let starts = world.mock.starts().len();
    let mut person = Person::away();
    let exit = world.in_context(connect_context(), &mut person, &machine, Options::default());
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.starts().len(), starts, "no approval");
    assert!(machine.opened.borrow().is_empty(), "no browser tab");
    let mut listed = Person::away();
    let list = ConnectArgs {
        list: true,
        json: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(list, &mut listed, &machine), Exit::Done);
    let listed: Value = serde_json::from_str(&listed.text()).expect("JSON");
    assert_eq!(listed["connected"], json!(true));
    assert!(machine.sign_ins.borrow().is_empty() && machine.captured.borrow().is_empty());
    let refreshes = world.mock.refreshes();
    assert_eq!(
        refreshes
            .iter()
            .map(|body| body["token"].clone())
            .collect::<Vec<_>>(),
        [json!(FIRST_TOKEN), json!(CURSOR_TOKEN)]
    );
    assert!(refreshes.iter().all(|body| body.get("run").is_none()));
    // The same setups, each with its new token; nothing is remembered any
    // more, and the deployment is the connected one.
    let claude = world.receipt().expect("Claude Code");
    assert_eq!(claude.setup_id, FIRST_SETUP);
    assert_eq!(claude.revoke_token, "archestra_cst_fresh_claude-code_1");
    let cursor = world.cursor().expect("Cursor");
    assert_eq!(cursor.setup_id, CURSOR_SETUP);
    assert_eq!(cursor.revoke_token, "archestra_cst_fresh_cursor_2");
    assert!(world.remembered().is_empty());
    assert_eq!(world.connected_deployment(), Some(name.clone()));
    assert_eq!(world.outcomes()[4..], ["applied", "applied"]);
    assert!(world.mock.revokes().is_empty());
    assert!(
        person.has_line(&format!(
            "Connected to `{name}` (`{}`). Commands use it from now on.",
            world.mock.base_url
        )),
        "{}",
        person.text()
    );
    let already = world.context_done(connect_context());
    assert!(
        already.has_line(&format!(
            "`{name}` (`{}`) is connected already.",
            world.mock.base_url
        )),
        "{}",
        already.text()
    );
}

/// A disconnect of a deployment that fails in the middle takes itself
/// back: the client that came off is connected again from what was kept,
/// and the deployment stays connected.
#[test]
fn a_disconnect_of_a_deployment_that_fails_puts_the_first_client_back() {
    let world = World::keeping().both_connected();
    let name = context_name(&world.mock.base_url);
    // Cursor's file is no JSON any more: its setup cannot be taken out.
    let file = world.computer.home().join(".cursor/mcp.json");
    let good = std::fs::read(&file).expect("the file of Cursor");
    std::fs::write(&file, "{ not JSON").expect("a broken file");
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.in_context(
        disconnect_context(),
        &mut person,
        &machine,
        Options::default(),
    );
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        person
            .warned
            .iter()
            .any(|line| line.starts_with("Cursor could not be disconnected: ")),
        "{:?}",
        person.warned
    );
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{}",
        person.text()
    );
    // Claude Code is connected again with its setup, by the token that was
    // kept; the deployment is still the connected one.
    let claude = world.receipt().expect("Claude Code is connected again");
    assert_eq!(claude.setup_id, FIRST_SETUP);
    assert_eq!(claude.revoke_token, "archestra_cst_fresh_claude-code_1");
    assert!(world.cursor().is_some());
    assert!(world.remembered().is_empty());
    assert_eq!(world.connected_deployment(), Some(name));
    assert!(!world.stored().disconnected);
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert!(world.mock.revokes().is_empty());
    // The deployment never heard `failed`, which would end the setup.
    assert_eq!(
        world.outcomes(),
        ["applied", "applied", "disconnected", "applied"]
    );

    // With the file repaired the disconnect goes through.
    std::fs::write(&file, good).expect("the file again");
    world.context_done(disconnect_context());
    assert_eq!(world.remembered().len(), 2);
}

/// A connect of a deployment that fails in the middle takes itself back:
/// the client that it connected is disconnected again and stays
/// remembered, and the deployment stays disconnected.
#[test]
fn a_connect_of_a_deployment_that_fails_leaves_it_disconnected() {
    let world = World::keeping().both_connected();
    world.context_done(disconnect_context());
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.in_context(connect_context(), &mut person, &machine, fault(ONLY_CURSOR));
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        person
            .warned
            .iter()
            .any(|line| line.starts_with("Cursor could not be connected: ")),
        "{:?}",
        person.warned
    );
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{}",
        person.text()
    );
    assert!(world.receipt().is_none() && world.cursor().is_none());
    assert_eq!(world.client_files(), before_without_archestra(&world));
    let stored = world.stored();
    assert!(stored.disconnected && stored.connected().is_none());
    // Each setup is kept with the newest token: the old ones are dead.
    let remembered = world.remembered();
    assert_eq!(
        remembered
            .iter()
            .map(|(id, _)| id.as_str())
            .collect::<Vec<_>>(),
        ["claude-code", "cursor"]
    );
    let mut kept = world.mock.kept_tokens();
    kept.sort();
    let mut held: Vec<String> = remembered.into_iter().map(|(_, token)| token).collect();
    held.sort();
    assert_eq!(held, kept, "the program holds the tokens that work");
    // No `failed` for a setup that is kept, and nothing revoked.
    assert!(!world.outcomes().contains(&"failed".to_owned()));
    assert!(world.mock.revokes().is_empty());
    assert_eq!(world.mock.starts().len(), 1, "no approval");

    // The next connect works with the tokens that were kept.
    world.context_done(connect_context());
    assert!(world.receipt().is_some() && world.cursor().is_some());
}

/// A run that died while it connected a client again: the next run puts
/// the files back, and never reports the setup as failed, which would end
/// the setup that is kept.
#[test]
fn a_reconnect_that_died_does_not_end_the_setup_that_is_kept() {
    const PUT_BACK: &str =
        "An earlier run on Claude Code did not finish. archestra put back what that run changed.";
    let died = || {
        let mut options = Options::default();
        options.hooks.crash = Some(Stop {
            step: 5,
            at: StopAt::AfterChange,
        });
        options
    };

    // A client that the deployment remembers.
    let world = World::keeping().both_connected();
    world.context_done(disconnect_context());
    let reported = world.outcomes().len();
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.in_context(connect_context(), &mut person, &machine, died());
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    // As after a power loss: changes are there, and nothing is reported.
    assert_ne!(world.client_files(), before_without_archestra(&world));
    assert_eq!(world.outcomes().len(), reported);

    let person = world.context_done(connect_context());
    assert!(person.text().contains(PUT_BACK), "{}", person.text());
    // The deployment hears that the client is off this computer, with the
    // token of the fresh plan, and then that it is connected again.
    let results = world.mock.results();
    assert_eq!(
        results[reported],
        (
            "archestra_cst_fresh_claude-code_1".to_owned(),
            "disconnected".to_owned()
        ),
        "{results:?}"
    );
    assert!(!world.outcomes().contains(&"failed".to_owned()));
    assert!(world.mock.revokes().is_empty());
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(FIRST_SETUP.to_owned())
    );
    assert!(world.cursor().is_some() && world.remembered().is_empty());

    // A client that is connected, and connected again: it stays connected
    // with the setup it has, and nothing is said of it.
    let before = world.client_files();
    let reported = world.outcomes().len();
    let claude = || ConnectArgs {
        app: Some("claude-code".to_owned()),
        yes: true,
        ..ConnectArgs::default()
    };
    let (mut person, machine) = (Person::away(), Machine::default());
    world.connect_with(world.args(claude()), &mut person, &machine, died());
    assert_eq!(world.outcomes().len(), reported);

    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(world.args(claude()), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.text().contains(PUT_BACK), "{}", person.text());
    assert_eq!(world.outcomes()[reported..], ["applied".to_owned()]);
    assert!(world.mock.revokes().is_empty());
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert_eq!(world.client_files(), before);
    let mut kept = world.mock.kept_tokens();
    kept.sort();
    let mut held = vec![
        world.receipt().expect("Claude Code").revoke_token,
        world.cursor().expect("Cursor").revoke_token,
    ];
    held.sort();
    assert_eq!(held, kept, "the program holds the tokens that work");
}

/// A deployment that does not answer connects nothing, and nothing changes.
#[test]
fn a_deployment_that_does_not_answer_is_not_connected() {
    let world = World::keeping().both_connected();
    world.context_done(disconnect_context());
    let before = world.computer.tree();
    world.mock.set_no_manifest(false);
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.in_context(connect_context(), &mut person, &machine, Options::default());
    assert_eq!(exit, Exit::Failed);
    assert!(
        person
            .warned
            .iter()
            .any(|line| line.ends_with("Nothing was changed.")),
        "{:?}",
        person.warned
    );
    assert_eq!(world.computer.tree(), before);
}

/// A switch from one deployment to another: the clients of the first come
/// off and are remembered there, the clients that the second remembers
/// connect again, and a client that the second never had ends
/// disconnected. The way back is the same.
#[test]
fn a_switch_moves_the_clients_from_one_deployment_to_the_other() {
    let world = World::keeping().both_connected();
    let first = context_name(&world.mock.base_url);
    let other = super::contexts_of_the_computer::second_deployment();
    let mut manifest = manifest_with_cursor(true);
    manifest["deploymentId"] = json!("deployment-2");
    other.set_manifest(manifest);
    let second = context_name(&other.base_url);
    world.context_done(ContextCommand::Add {
        target: other.base_url.clone(),
        name: None,
        use_it: false,
    });

    // To the second one, which remembers nothing: both clients come off.
    let switched = world.context_done(ContextCommand::Use {
        name: second.clone(),
    });
    assert!(
        switched.has_line(&format!(
            "Connected to `{second}` (`{}`). Commands use it from now on.",
            other.base_url
        )),
        "{}",
        switched.text()
    );
    assert!(world.receipt().is_none() && world.cursor().is_none());
    assert_eq!(world.client_files(), before_without_archestra(&world));
    assert_eq!(world.connected_deployment(), Some(second.clone()));
    assert_eq!(world.remembered().len(), 2);
    assert!(world.mock.revokes().is_empty());

    // Claude Code connects to the second one: its first time there.
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(
        ConnectArgs {
            app: Some("claude-code".to_owned()),
            yes: true,
            ..ConnectArgs::default()
        },
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Done, "{}", person.text());
    assert_eq!(other.starts().len(), 1);
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(SECOND_SETUP.to_owned())
    );

    // Back to the first: Claude Code comes off the second and is
    // remembered there; both clients connect again to the first.
    world.context_done(ContextCommand::Use {
        name: first.clone(),
    });
    assert_eq!(world.connected_deployment(), Some(first.clone()));
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(FIRST_SETUP.to_owned())
    );
    assert!(world.cursor().is_some());
    assert!(world.remembered().is_empty());
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert_eq!(
        other.results().last().map(|(_, o)| o.as_str()),
        Some("disconnected")
    );
    assert!(other.revokes().is_empty() && world.mock.revokes().is_empty());

    // To the second again: Claude Code is back there with no approval,
    // and Cursor, which the second never had, ends disconnected.
    world.context_done(ContextCommand::Use {
        name: second.clone(),
    });
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(SECOND_SETUP.to_owned())
    );
    assert!(world.cursor().is_none());
    assert_eq!(other.starts().len(), 1, "no approval");
    assert_eq!(other.refreshes().len(), 1);

    // A switch that fails in the middle takes itself back: the client of
    // the second one is connected there again, and the second one stays
    // the connected deployment.
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.in_context(
        ContextCommand::Use {
            name: first.clone(),
        },
        &mut person,
        &machine,
        fault(ONLY_CURSOR),
    );
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert_eq!(world.connected_deployment(), Some(second));
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(SECOND_SETUP.to_owned())
    );
    assert!(world.cursor().is_none());
    assert_eq!(world.remembered().len(), 2, "the first one remembers both");
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{}\n{:?}",
        person.text(),
        person.warned
    );
    assert!(!world.outcomes().contains(&"failed".to_owned()));
    assert!(
        !other
            .results()
            .iter()
            .any(|(_, outcome)| outcome == "failed")
    );
}

/// "Connect all": the clients that the deployment remembers connect again
/// with no approval, and the others with one approval.
/// The program is of the release line of the deployment that serves it,
/// and switches to that line and to older ones: a deployment of a newer
/// line is refused before anything changes, by `context use` and by a
/// connect that names it. A newer deployment that serves this very
/// program is of the program's line by that.
#[test]
fn a_switch_to_a_deployment_of_a_newer_release_line_is_refused() {
    const PROGRAM: &str = env!("CARGO_PKG_VERSION");
    let world = World::keeping();
    let mut own = manifest_with_cursor(true);
    own["platformVersion"] = json!("1.5.2");
    own["programVersion"] = json!(PROGRAM);
    world.mock.set_manifest(own);
    let world = world.both_connected();
    let first = context_name(&world.mock.base_url);
    let line = |world: &World| {
        world
            .stored()
            .served_by
            .map(|served| (served.program_version, served.platform_version))
    };
    assert_eq!(line(&world), Some((PROGRAM.to_owned(), "1.5.2".to_owned())));

    let other = super::contexts_of_the_computer::second_deployment();
    let second = context_name(&other.base_url);
    let runs = |platform: &str, program: &str| {
        let mut manifest = manifest_with_cursor(true);
        manifest["deploymentId"] = json!("deployment-2");
        manifest["platformVersion"] = json!(platform);
        manifest["programVersion"] = json!(program);
        other.set_manifest(manifest);
    };
    // A deployment of the next line, with a program of its own. It is
    // added as any other: only the switch is refused.
    runs("1.6.0-rc.1", "99.0.0");
    world.context_done(ContextCommand::Add {
        target: other.base_url.clone(),
        name: None,
        use_it: false,
    });
    let before = world.computer.tree();
    let refusal = format!(
        "`{second}` runs version 1.6.0-rc.1. This archestra is of version 1.5: it switches to deployments of version 1.5 and older. Run `archestra update --context {second}` to get the program of `{second}`, then try again. Nothing was changed."
    );
    let use_second = || ContextCommand::Use {
        name: second.clone(),
    };
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.in_context(use_second(), &mut person, &machine, Options::default());
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert_eq!(person.warned, vec![refusal.clone()]);
    // A connect that names it switches too.
    let mut person = Person::away();
    let exit = world.connect(
        ConnectArgs {
            app: Some("claude-code".to_owned()),
            yes: true,
            context: Some(second.clone()),
            ..ConnectArgs::default()
        },
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert_eq!(person.warned, vec![refusal.clone()]);
    // The link of the Connect page of that deployment: its run is not
    // taken, and the program does not install itself.
    let mut person = Person::away();
    let exit = world.connect(
        ConnectArgs {
            app: Some("claude-code".to_owned()),
            run: Some("0123456789abcdef0123456789abcdef".to_owned()),
            yes: true,
            context: Some(second.clone()),
            ..ConnectArgs::default()
        },
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert_eq!(person.warned, vec![refusal.clone()]);
    assert!(other.takes().is_empty());
    assert_eq!(machine.installs.get(), 0);
    assert_eq!(world.computer.tree(), before);
    assert_eq!(world.connected_deployment(), Some(first.clone()));
    assert!(other.starts().is_empty());

    // The own line, in any of its versions, and the older lines.
    for older in ["1.5.999-rc55", "1.5.0", "1.4.0", "1.3.0"] {
        runs(older, "0.0.1");
        world.context_done(use_second());
        assert_eq!(
            world.connected_deployment(),
            Some(second.clone()),
            "{older}"
        );
        world.context_done(ContextCommand::Use {
            name: first.clone(),
        });
    }
    assert_eq!(line(&world), Some((PROGRAM.to_owned(), "1.5.2".to_owned())));

    // A deployment of the next line that serves this very program.
    runs("1.6.0", PROGRAM);
    world.context_done(use_second());
    assert_eq!(world.connected_deployment(), Some(second));
    assert_eq!(line(&world), Some((PROGRAM.to_owned(), "1.6.0".to_owned())));
}

/// A run for another deployment takes the clients of the connected one
/// off, and with the last of them the record of the last connect goes. A
/// run that fails after that puts the record back with the clients.
#[test]
fn a_run_that_takes_itself_back_keeps_the_deployment_of_the_last_connect() {
    let world = World::keeping().both_connected();
    let first = context_name(&world.mock.base_url);
    let last_connect = || archestra_desktop::connect::config::base_url(&world.computer.home());
    assert_eq!(last_connect(), Some(world.mock.base_url.clone()));

    let other = super::contexts_of_the_computer::second_deployment();
    // The person cancels at the approval of the other deployment.
    let cancel = CancelRequest::default();
    let machine = Machine {
        cancels_at_the_approval: Some(cancel.clone()),
        ..Machine::default()
    };
    let options = Options {
        cancel,
        ..Options::default()
    };
    let mut person = Person::away();
    let exit = world.connect_with(
        ConnectArgs {
            url: Some(other.base_url.clone()),
            ..all()
        },
        &mut person,
        &machine,
        options,
    );
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{text}\n{:?}",
        person.warned
    );
    assert!(world.receipt().is_some() && world.cursor().is_some());
    assert_eq!(world.connected_deployment(), Some(first));
    assert_eq!(last_connect(), Some(world.mock.base_url.clone()));
}

/// With no current context, a new one is the current one at once, as a
/// switch makes it. So a deployment of a newer release line is added, and
/// is not the current one; a start of the MCP bridge for it is refused too.
#[test]
fn with_no_current_context_a_deployment_of_a_newer_line_is_added_and_not_switched_to() {
    const PROGRAM: &str = env!("CARGO_PKG_VERSION");
    let world = World::keeping();
    let mut own = manifest_with_cursor(true);
    own["platformVersion"] = json!("1.5.2");
    own["programVersion"] = json!(PROGRAM);
    world.mock.set_manifest(own);
    let world = world.both_connected();
    let first = context_name(&world.mock.base_url);
    let other = super::contexts_of_the_computer::second_deployment();
    let runs = |platform: &str, id: &str| {
        let mut manifest = manifest_with_cursor(true);
        manifest["deploymentId"] = json!(id);
        manifest["platformVersion"] = json!(platform);
        manifest["programVersion"] = json!("99.0.0");
        manifest
    };
    other.set_manifest(runs("1.4.0", "deployment-2"));
    world.context_done(ContextCommand::Add {
        target: other.base_url.clone(),
        name: Some("older".to_owned()),
        use_it: false,
    });
    // The removal of the connected one leaves no current context.
    world.context_done(ContextCommand::Remove {
        name: first.clone(),
    });
    assert!(world.stored().current().is_none());

    let newer = MockDeployment::start();
    newer.set_manifest(runs("1.6.0", "deployment-3"));
    let runtime = tokio::runtime::Runtime::new().expect("a runtime");
    let refused =
        context_commands::admit_bridge_switch(&world.computer.home(), &newer.base_url, &runtime)
            .expect_err("a switch to a newer line");
    assert!(
        refused.to_string().contains("runs version 1.6.0"),
        "{refused}"
    );
    let person = world.context_done(ContextCommand::Add {
        target: newer.base_url.clone(),
        name: Some("newer".to_owned()),
        use_it: false,
    });
    assert_eq!(person.said, ["Added the context `newer`."]);
    let stored = world.stored();
    assert!(stored.by_name("newer").is_some());
    assert!(stored.current().is_none());

    // One of an older line is the current one at once.
    world.context_done(ContextCommand::Remove {
        name: "older".to_owned(),
    });
    other.set_manifest(runs("1.5.0", "deployment-2"));
    world.context_done(ContextCommand::Add {
        target: other.base_url.clone(),
        name: Some("older".to_owned()),
        use_it: false,
    });
    assert_eq!(
        world.stored().current().map(|context| context.name.clone()),
        Some("older".to_owned())
    );
}

#[test]
fn connect_all_connects_again_and_asks_one_approval_for_the_first_time_clients() {
    let world = World::keeping().connected();
    // Claude Code alone is disconnected: the deployment remembers it.
    let mut person = Person::away();
    let exit = world.disconnect(
        DisconnectArgs {
            app: Some("claude-code".to_owned()),
            yes: true,
            ..DisconnectArgs::default()
        },
        &mut person,
    );
    assert_eq!(exit, Exit::Done, "{}", person.text());
    assert!(
        person.text().contains("archestra keeps each setup"),
        "{}",
        person.text()
    );
    assert_eq!(world.remembered().len(), 1);
    assert_eq!(
        world.connected_deployment(),
        Some(context_name(&world.mock.base_url)),
        "the deployment stays connected, with none"
    );

    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(all(), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    // Claude Code: its fresh setup, no approval. Cursor: the approval.
    assert_eq!(world.mock.refreshes().len(), 1);
    let starts = world.mock.starts();
    assert_eq!(starts.len(), 2);
    assert_eq!(
        starts[1]["clients"],
        json!([{ "clientId": "cursor", "mode": "new" }])
    );
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(FIRST_SETUP.to_owned())
    );
    assert!(world.cursor().is_some());
    assert!(world.remembered().is_empty());
    assert!(text.contains("  Claude Code   connected again"), "{text}");

    // Nothing is left to connect.
    let mut person = Person::away();
    assert_eq!(world.connect(all(), &mut person, &machine), Exit::Done);
    assert!(
        person
            .text()
            .contains("Claude Code and Cursor are already connected to"),
        "{}",
        person.text()
    );
    assert_eq!(world.mock.starts().len(), 2);
}

/// "Connect all" that fails in the middle takes itself back.
#[test]
fn connect_all_that_fails_puts_every_client_back() {
    let world = World::keeping().both_connected();
    let mut person = Person::away();
    let everything = DisconnectArgs {
        all: true,
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(everything, &mut person), Exit::Done);
    assert!(world.receipt().is_none() && world.cursor().is_none());
    assert_eq!(
        world.connected_deployment(),
        Some(context_name(&world.mock.base_url)),
        "the deployment stays connected, with none"
    );
    assert_eq!(world.remembered().len(), 2);

    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect_with(all(), &mut person, &machine, fault(ONLY_CURSOR));
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{text}"
    );
    assert!(world.receipt().is_none() && world.cursor().is_none());
    assert_eq!(world.remembered().len(), 2);
    assert_eq!(world.client_files(), before_without_archestra(&world));
    assert!(!world.outcomes().contains(&"failed".to_owned()));
    assert!(world.mock.revokes().is_empty());
    assert_eq!(world.mock.starts().len(), 1, "no approval");
}

/// "Connect all" that the person cancels while its approval waits takes
/// itself back: the client that it connected again is remembered again,
/// and the one that waited for the approval was never touched.
#[test]
fn connect_all_that_is_cancelled_at_the_approval_puts_every_client_back() {
    let world = World::keeping().connected();
    let mut person = Person::away();
    let claude = DisconnectArgs {
        app: Some("claude-code".to_owned()),
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(claude, &mut person), Exit::Done);
    assert_eq!(world.remembered().len(), 1);

    let cancel = CancelRequest::default();
    let machine = Machine {
        cancels_at_the_approval: Some(cancel.clone()),
        ..Machine::default()
    };
    let options = Options {
        cancel,
        ..Options::default()
    };
    let mut person = Person::away();
    let exit = world.connect_with(all(), &mut person, &machine, options);
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    // Claude Code was connected again, with no approval; then the approval
    // of Cursor waited, and the person cancelled.
    assert_eq!(world.mock.refreshes().len(), 1);
    assert_eq!(world.mock.starts().len(), 2);
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{text}"
    );
    assert!(!text.contains("connected again"), "{text}");
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert!(world.receipt().is_none() && world.cursor().is_none());
    assert_eq!(world.remembered().len(), 1);
    assert_eq!(world.client_files(), before_without_archestra(&world));
    assert!(world.mock.revokes().is_empty());
    // The deployment hears that the client is disconnected again.
    assert_eq!(
        world.outcomes().last().map(String::as_str),
        Some("disconnected")
    );

    // The same run with no cancel connects both.
    let (mut person, machine) = (Person::away(), Machine::default());
    assert_eq!(world.connect(all(), &mut person, &machine), Exit::Done);
    assert!(world.receipt().is_some() && world.cursor().is_some());
}

/// A cancel between two clients that connect for the first time: the one
/// that is set up comes off for good, as before the run, and its setup
/// ends in the deployment. The other one is not started.
#[test]
fn connect_all_that_is_cancelled_between_two_first_clients_ends_the_new_setup() {
    let world = World::keeping();
    let cancel = CancelRequest::default();
    let mut options = Options {
        cancel: cancel.clone(),
        ..Options::default()
    };
    // The person cancels while the first client is set up.
    options.hooks.after_step = Some(std::sync::Arc::new(move |_| cancel.request()));
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect_with(world.args(all()), &mut person, &machine, options);
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{text}"
    );
    assert!(world.receipt().is_none() && world.cursor().is_none());
    // Nothing is kept of a first setup, and no context was there before.
    assert!(world.stored().contexts.is_empty());
    assert!(!world.computer.home().join(".archestra/contexts").exists());
    assert_eq!(world.client_files(), before_without_archestra(&world));
    assert_eq!(
        world.mock.revokes().len(),
        1,
        "the setup of the first client ends"
    );
    assert_eq!(
        world.mock.redeemed().len(),
        1,
        "the second client is not started"
    );
}

/// A connect of one client that the person cancels takes itself back as
/// "Connect all" does. Here it moved the clients off the connected
/// deployment first: the first setup of the client at the other deployment
/// ends for good, both clients are connected again where they were, and
/// that deployment is the connected one again.
#[test]
fn a_cancelled_connect_of_one_client_puts_every_client_back() {
    let world = World::keeping().both_connected();
    let first = context_name(&world.mock.base_url);
    let other = second_keeping(&world);
    let files = world.client_files();
    let contexts = world.stored();

    let (mut person, machine) = (Person::away(), Machine::default());
    let claude = ConnectArgs {
        app: Some("claude-code".to_owned()),
        url: Some(other.base_url.clone()),
        yes: true,
        ..ConnectArgs::default()
    };
    let exit = world.connect_with(claude, &mut person, &machine, cancelled_in_a_connect());
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(person.has_line(PUT_BACK_LINE), "{text}");
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    // Claude Code was set up at the other deployment, with its approval.
    assert_eq!(other.starts().len(), 1);
    assert_eq!(other.redeemed(), ["claude-code"]);
    // No sign-in for a setup that is taken back.
    assert!(machine.captured.borrow().is_empty() && machine.sign_ins.borrow().is_empty());

    // Every client is as it was before the run.
    assert_eq!(world.client_files(), files);
    assert_eq!(
        world.setups(),
        (Some(FIRST_SETUP.to_owned()), Some(CURSOR_SETUP.to_owned()))
    );
    assert_eq!(world.connected_deployment(), Some(first));
    assert_eq!(world.stored().current, contexts.current);
    assert_eq!(world.stored().contexts.len(), contexts.contexts.len());
    assert!(world.remembered().is_empty());
    assert!(world.remembered_at(&other.base_url).is_empty());
    assert_eq!(
        archestra_desktop::connect::config::base_url(&world.computer.home()),
        Some(world.mock.base_url.clone())
    );
    // The first setup at the other deployment ends; the ones that are kept
    // are never ended.
    assert_eq!(other.revokes(), [SECOND_TOKEN]);
    assert!(world.mock.revokes().is_empty());
    assert!(!world.outcomes().contains(&"failed".to_owned()));

    // The same connect, cancelled while its approval waits: nothing was set
    // up at the other deployment, and the clients are back where they were.
    let cancel = CancelRequest::default();
    let machine = Machine {
        cancels_at_the_approval: Some(cancel.clone()),
        ..Machine::default()
    };
    let options = Options {
        cancel,
        ..Options::default()
    };
    let mut person = Person::away();
    let claude = ConnectArgs {
        app: Some("claude-code".to_owned()),
        url: Some(other.base_url.clone()),
        yes: true,
        ..ConnectArgs::default()
    };
    let exit = world.connect_with(claude, &mut person, &machine, options);
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(person.has_line(PUT_BACK_LINE), "{text}");
    assert_eq!(other.starts().len(), 2);
    assert_eq!(other.redeemed(), ["claude-code"], "nothing set up");
    assert_eq!(other.revokes(), [SECOND_TOKEN]);
    assert_eq!(world.client_files(), files);
    assert_eq!(
        world.setups(),
        (Some(FIRST_SETUP.to_owned()), Some(CURSOR_SETUP.to_owned()))
    );
    assert_eq!(
        world.connected_deployment(),
        Some(context_name(&world.mock.base_url))
    );
    assert!(world.remembered().is_empty());
}

/// A switch that the person cancels after its last client takes itself
/// back: the client that the other deployment connected again is
/// remembered there again, the clients that came off are connected again,
/// and the deployment of before is the connected one.
#[test]
fn a_cancelled_switch_puts_the_clients_back_where_they_were() {
    let world = World::keeping().both_connected();
    let first = context_name(&world.mock.base_url);
    let other = second_keeping(&world);
    let second = context_name(&other.base_url);
    // The other deployment remembers Claude Code: it was connected there,
    // and came off with the switch back.
    world.context_done(ContextCommand::Use {
        name: second.clone(),
    });
    let (mut person, machine) = (Person::away(), Machine::default());
    let claude = ConnectArgs {
        app: Some("claude-code".to_owned()),
        yes: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(claude, &mut person, &machine), Exit::Done);
    world.context_done(ContextCommand::Use {
        name: first.clone(),
    });
    assert_eq!(world.remembered_at(&other.base_url), ["claude-code"]);
    let files = world.client_files();
    let refreshes = other.refreshes().len();

    let mut person = Person::away();
    let exit = world.in_context(
        ContextCommand::Use {
            name: second.clone(),
        },
        &mut person,
        &Machine::default(),
        cancelled_in_a_connect(),
    );
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(person.has_line(PUT_BACK_LINE), "{text}");
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    // The other deployment connected Claude Code again before the cancel.
    assert_eq!(other.refreshes().len(), refreshes + 1);

    assert_eq!(world.client_files(), files);
    assert_eq!(
        world.setups(),
        (Some(FIRST_SETUP.to_owned()), Some(CURSOR_SETUP.to_owned()))
    );
    assert_eq!(world.connected_deployment(), Some(first));
    assert!(!world.stored().disconnected);
    assert!(world.remembered().is_empty());
    assert_eq!(world.remembered_at(&other.base_url), ["claude-code"]);
    // No setup ends: each is kept where it was.
    assert!(world.mock.revokes().is_empty() && other.revokes().is_empty());
    assert!(!world.outcomes().contains(&"failed".to_owned()));
    assert!(
        !other
            .results()
            .iter()
            .any(|(_, outcome)| outcome == "failed")
    );
}

/// A disconnect of a deployment that the person cancels after its first
/// client connects that client again, and the deployment stays connected.
/// One cancelled before it began changes nothing.
#[test]
fn a_cancelled_disconnect_of_a_deployment_puts_its_clients_back() {
    let world = World::keeping().both_connected();
    let name = context_name(&world.mock.base_url);
    let files = world.client_files();

    let mut person = Person::away();
    let exit = world.in_context(
        disconnect_context(),
        &mut person,
        &Machine::default(),
        cancelled_in_a_disconnect(),
    );
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(person.has_line(PUT_BACK_LINE), "{text}");
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert!(!text.contains("Disconnected from"), "{text}");
    // Claude Code came off, and is connected again from what was kept;
    // Cursor was never touched.
    assert_eq!(
        world.outcomes(),
        ["applied", "applied", "disconnected", "applied"]
    );

    assert_eq!(world.client_files(), files);
    assert_eq!(
        world.setups(),
        (Some(FIRST_SETUP.to_owned()), Some(CURSOR_SETUP.to_owned()))
    );
    assert_eq!(world.connected_deployment(), Some(name.clone()));
    assert!(!world.stored().disconnected);
    assert!(world.remembered().is_empty());
    assert!(world.mock.revokes().is_empty());

    // Cancelled before the first client: nothing changes.
    let (tree, outcomes) = (world.computer.tree(), world.outcomes());
    let mut person = Person::away();
    let exit = world.in_context(
        disconnect_context(),
        &mut person,
        &Machine::default(),
        cancelled_at_once(),
    );
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(person.has_line("Cancelled."), "{}", person.text());
    assert!(person.has_line(PUT_BACK_LINE), "{}", person.text());
    assert_eq!(world.computer.tree(), tree);
    assert_eq!(world.outcomes(), outcomes);
    assert_eq!(world.connected_deployment(), Some(name));
}

/// A disconnect of one client that the person cancels: one that keeps its
/// setup is connected again from it; one that ended its setup for good
/// cannot be, and the run says so; one cancelled before it began changes
/// nothing.
#[test]
fn a_cancelled_disconnect_of_a_client_puts_it_back_when_its_setup_is_kept() {
    let world = World::keeping().both_connected();
    let name = context_name(&world.mock.base_url);
    let files = world.client_files();
    let one = |app: &str, forget: bool| DisconnectArgs {
        app: Some(app.to_owned()),
        yes: true,
        forget,
        ..DisconnectArgs::default()
    };

    // Kept: the client is connected again, with the setup it had.
    let mut person = Person::away();
    let exit = world.disconnect_with(
        one("claude-code", false),
        &mut person,
        cancelled_in_a_disconnect(),
    );
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(person.has_line(PUT_BACK_LINE), "{text}");
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert!(!text.contains("archestra keeps each setup"), "{text}");
    assert_eq!(world.client_files(), files);
    assert_eq!(
        world.setups(),
        (Some(FIRST_SETUP.to_owned()), Some(CURSOR_SETUP.to_owned()))
    );
    assert!(world.remembered().is_empty());
    assert_eq!(world.connected_deployment(), Some(name.clone()));
    assert!(world.mock.revokes().is_empty());
    assert_eq!(
        world.outcomes(),
        ["applied", "applied", "disconnected", "applied"]
    );

    // Cancelled before it began: nothing changes.
    let tree = world.computer.tree();
    let mut person = Person::away();
    let exit = world.disconnect_with(one("cursor", false), &mut person, cancelled_at_once());
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(person.has_line("Cancelled."), "{}", person.text());
    assert!(person.has_line(PUT_BACK_LINE), "{}", person.text());
    assert_eq!(world.computer.tree(), tree);
    assert_eq!(world.outcomes().len(), 4);

    // For good: the setup ended, and the run cannot put it back.
    let token = world.receipt().expect("Claude Code").revoke_token;
    let mut person = Person::away();
    let exit = world.disconnect_with(
        one("claude-code", true),
        &mut person,
        cancelled_in_a_disconnect(),
    );
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(
        person.has_line(
            "archestra could not put everything back. Claude Code is disconnected: its setup was ended, so it needs a new approval."
        ),
        "{text}"
    );
    assert!(!person.has_line(PUT_BACK_LINE), "{text}");
    assert!(world.receipt().is_none() && world.cursor().is_some());
    assert_eq!(world.mock.revokes(), [token]);
    assert!(world.remembered().is_empty());
}

/// "Reconnect all": every client that is connected gets its setup anew,
/// and every client that the deployment remembers is connected again. None
/// needs an approval.
#[test]
fn reconnect_all_gives_each_client_its_fresh_setup() {
    let world = World::keeping().both_connected();
    let mut person = Person::away();
    let cursor = DisconnectArgs {
        app: Some("cursor".to_owned()),
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(cursor, &mut person), Exit::Done);

    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(again(), &mut person, &machine);
    let text = person.text();
    assert_eq!(exit, Exit::Done, "{text}\n{:?}", person.warned);
    assert_eq!(world.mock.refreshes().len(), 2);
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert!(machine.opened.borrow().is_empty());
    assert!(machine.sign_ins.borrow().is_empty() && machine.captured.borrow().is_empty());
    let claude = world.receipt().expect("Claude Code");
    assert_eq!(
        (claude.setup_id.as_str(), claude.revoke_token.as_str()),
        (FIRST_SETUP, "archestra_cst_fresh_claude-code_1")
    );
    assert_eq!(
        world.cursor().map(|receipt| receipt.setup_id),
        Some(CURSOR_SETUP.to_owned())
    );

    // A failure in the middle: Claude Code keeps the setup it had, Cursor
    // is connected as before, and no setup is ended.
    let before = world.client_files();
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect_with(again(), &mut person, &machine, fault(ONLY_CURSOR));
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert_eq!(world.client_files(), before);
    assert!(world.receipt().is_some() && world.cursor().is_some());
    assert!(!world.outcomes().contains(&"failed".to_owned()));
    assert!(world.mock.revokes().is_empty());
    // The tokens that the program holds are the ones that work.
    let mut held = vec![
        world.receipt().expect("Claude Code").revoke_token,
        world.cursor().expect("Cursor").revoke_token,
    ];
    held.sort();
    let mut kept = world.mock.kept_tokens();
    kept.sort();
    assert_eq!(held, kept);
}

/// A setup that the deployment no longer accepts (404, and each 410):
/// the client is first time again. Alone, its connect asks for the
/// approval. In "Reconnect all" it is left as it is, and the run says so.
#[test]
fn a_refused_reconnect_is_a_first_time() {
    for status in [StatusCode::NOT_FOUND, StatusCode::GONE] {
        let world = World::keeping().both_connected();
        world.context_done(disconnect_context());

        // In a run for all: Claude Code is refused and left disconnected,
        // Cursor connects again.
        world
            .mock
            .answer_refresh_with(status, "This setup is not known");
        let (mut person, machine) = (Person::away(), Machine::default());
        let exit = world.connect(again(), &mut person, &machine);
        let text = person.text();
        assert_eq!(exit, Exit::Done, "{status}: {text}\n{:?}", person.warned);
        assert!(world.receipt().is_none(), "{status}");
        assert!(world.cursor().is_some(), "{status}");
        assert!(
            text.contains("Claude Code needs your approval again: connect it on the Connect page.")
                || text.contains("needs your approval again"),
            "{status}: {text}"
        );
        assert_eq!(world.mock.starts().len(), 1, "no approval in this run");
        assert!(machine.opened.borrow().is_empty());

        // Alone: the connect of the client asks for the approval, and its
        // new setup replaces the one that was kept, which is revoked.
        world.next_setup();
        world
            .mock
            .answer_refresh_with(status, "This setup is not known");
        let (mut person, machine) = (Person::away(), Machine::default());
        let exit = world.connect(
            ConnectArgs {
                app: Some("claude-code".to_owned()),
                yes: true,
                ..ConnectArgs::default()
            },
            &mut person,
            &machine,
        );
        assert_eq!(exit, Exit::Done, "{status}: {}", person.text());
        assert_eq!(world.mock.starts().len(), 2, "{status}: one approval");
        assert_eq!(machine.opened.borrow().len(), 1);
        assert_eq!(
            world.receipt().map(|receipt| receipt.setup_id),
            Some(SECOND_SETUP.to_owned())
        );
        assert!(world.remembered().is_empty(), "{status}");
        assert!(
            world.mock.revokes().contains(&FIRST_TOKEN.to_owned()),
            "{status}: the setup that was kept is revoked: {:?}",
            world.mock.revokes()
        );
    }
}

/// Claude Code on a signed-in computer, connected with no approval, and
/// its setup ended in Archestra: an admin deleted the provider key it used.
/// Its id comes with it.
fn signed_in_with_an_ended_setup() -> (World, String) {
    let world = World::new();
    let mut offered = manifest();
    offered["cliGrant"] = json!(true);
    offered["setupRefresh"] = json!(true);
    world.mock.set_manifest(offered);
    archestra_desktop::grant::sign_in_for_tests(
        &world.computer.home(),
        &world.mock.base_url,
        "ada@example.com",
    );
    let world = world.connected();
    let ended = world.receipt().expect("connected").setup_id;
    world.mock.answer_refresh_with(
        StatusCode::GONE,
        "This setup link is no longer valid. Generate a new command from the connection page.",
    );
    (world, ended)
}

fn claude_code_again(world: &World) -> (Exit, Person) {
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(ConnectArgs {
        app: Some("claude-code".to_owned()),
        yes: true,
        ..ConnectArgs::default()
    });
    let exit = world.connect(args, &mut person, &machine);
    assert!(machine.opened.borrow().is_empty(), "no browser");
    assert!(world.mock.starts().is_empty(), "no approval");
    (exit, person)
}

/// Signed in, a setup that ended is made again from its choices, with no
/// approval: while the app is connected, and after a disconnect too.
#[test]
fn a_signed_in_connect_makes_a_setup_that_ended_again() {
    for disconnected in [false, true] {
        let (world, ended) = signed_in_with_an_ended_setup();
        if disconnected {
            let args = DisconnectArgs {
                app: Some("claude-code".to_owned()),
                yes: true,
                ..DisconnectArgs::default()
            };
            assert_eq!(world.disconnect(args, &mut Person::away()), Exit::Done);
        }
        let (exit, person) = claude_code_again(&world);
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        let asked = world.mock.prepares().last().expect("asked")["clients"][0].clone();
        assert_eq!(
            asked,
            json!({ "clientId": "claude-code", "mode": "current", "previousSetupId": ended })
        );
        let receipt = world.receipt().expect("connected");
        assert_ne!(receipt.setup_id, ended, "a new setup");
        assert!(world.remembered().is_empty());
    }
}

/// Where Archestra makes no new setup, the run fails and says why. It never
/// says that an approval was not given: it asked for none.
#[test]
fn a_setup_that_ended_and_is_not_made_again_says_why() {
    const NO_KEY: &str = "No anthropic API key is configured for your account.";
    for (deployment, said) in [
        ("now", NO_KEY),
        (
            "of before",
            "Run `archestra disconnect claude-code --forget`, then `archestra connect claude-code`",
        ),
    ] {
        let (world, ended) = signed_in_with_an_ended_setup();
        if deployment == "now" {
            world.mock.refuse_prepares(NO_KEY);
        } else {
            world.mock.leave_out_ended();
        }
        let (exit, person) = claude_code_again(&world);
        let text = person.text();
        assert_eq!(exit, Exit::Failed, "{deployment}: {text}");
        assert!(text.contains(said), "{deployment}: {text}");
        assert!(!text.contains("not approved"), "{deployment}: {text}");
        // The app keeps what it has here.
        assert_eq!(world.receipt().map(|receipt| receipt.setup_id), Some(ended));
    }
}

/// A refused setup inside a run of several first-time clients joins the
/// one approval of that run.
#[test]
fn a_refused_reconnect_joins_the_one_approval_of_connect_all() {
    let world = World::keeping().connected();
    let mut person = Person::away();
    let claude = DisconnectArgs {
        app: Some("claude-code".to_owned()),
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(claude, &mut person), Exit::Done);
    world.next_setup();
    world
        .mock
        .answer_refresh_with(StatusCode::GONE, "This setup was revoked");
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(all(), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let starts = world.mock.starts();
    assert_eq!(starts.len(), 2, "one approval for both");
    let asked: Vec<&str> = starts[1]["clients"]
        .as_array()
        .expect("clients")
        .iter()
        .filter_map(|client| client["clientId"].as_str())
        .collect();
    assert_eq!(asked, ["claude-code", "cursor"]);
    assert_eq!(machine.opened.borrow().len(), 1);
    // Two first-time clients: no sign-in.
    assert!(machine.sign_ins.borrow().is_empty() && machine.captured.borrow().is_empty());
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(SECOND_SETUP.to_owned())
    );
    assert!(world.cursor().is_some());
    assert!(world.remembered().is_empty());
}

/// "Disconnect all" that fails in the middle takes itself back.
#[test]
fn disconnect_all_that_fails_puts_the_first_client_back() {
    let world = World::keeping().both_connected();
    let file = world.computer.home().join(".cursor/mcp.json");
    std::fs::write(&file, "{ not JSON").expect("a broken file");
    let mut person = Person::away();
    let everything = DisconnectArgs {
        all: true,
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(everything, &mut person), Exit::Failed);
    assert!(
        person.has_line(
            "archestra put back what this run changed: every client is as it was before."
        ),
        "{}",
        person.text()
    );
    assert_eq!(
        world.receipt().map(|receipt| receipt.setup_id),
        Some(FIRST_SETUP.to_owned())
    );
    assert!(world.cursor().is_some());
    assert!(world.remembered().is_empty());
    assert!(world.mock.revokes().is_empty());
    assert!(!world.outcomes().contains(&"failed".to_owned()));
}

/// A deployment of before keeps no setup: it is never asked for a fresh
/// plan and never told `disconnected`, and a disconnect ends the setup as
/// it always did.
#[test]
fn a_deployment_that_keeps_no_setup_is_disconnected_for_good() {
    let world = World::new();
    world.mock.set_manifest(manifest_with_cursor(false));
    world
        .mock
        .set_plan("cursor", cursor_plan(&world.mock.base_url));
    let world = world.both_connected();
    let person = world.context_done(disconnect_context());
    assert!(world.receipt().is_none() && world.cursor().is_none());
    assert!(world.remembered().is_empty(), "nothing is kept");
    assert!(world.stored().disconnected);
    let mut revoked = world.mock.revokes();
    revoked.sort();
    assert_eq!(revoked, [CURSOR_TOKEN, FIRST_TOKEN]);
    assert_eq!(world.outcomes(), ["applied", "applied"]);
    assert!(world.mock.refreshes().is_empty());
    assert!(
        !person.text().contains("archestra keeps each setup"),
        "{}",
        person.text()
    );
    // The connect brings no client back: there is nothing to bring.
    world.context_done(connect_context());
    assert!(world.receipt().is_none());
    assert!(world.mock.refreshes().is_empty());
    assert!(!world.stored().disconnected);

    // "Reconnect all" says why it cannot.
    let (mut person, machine) = (Person::away(), Machine::default());
    assert_eq!(world.connect(again(), &mut person, &machine), Exit::Failed);
    assert!(
        person
            .warned
            .iter()
            .any(|line| line.contains("cannot connect a client again without an approval")),
        "{:?}",
        person.warned
    );
    assert!(world.mock.refreshes().is_empty());
}

/// What ends a remembered setup for good: `disconnect <app> --forget`, and
/// the removal of the context. Each revokes the setup and deletes what was
/// kept.
#[test]
fn forget_and_the_removal_of_the_context_end_the_setups_for_good() {
    let world = World::keeping().both_connected();
    world.context_done(disconnect_context());
    assert_eq!(world.remembered().len(), 2);

    // A client that is only remembered.
    let mut person = Person::away();
    let forget = DisconnectArgs {
        app: Some("cursor".to_owned()),
        forget: true,
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(forget, &mut person), Exit::Done);
    assert!(
        person.has_line(
            "Cursor is not connected on this computer. archestra ended the setup that it kept for a later connect."
        ),
        "{}",
        person.text()
    );
    assert_eq!(world.mock.revokes(), [CURSOR_TOKEN]);
    assert_eq!(
        world.remembered(),
        [("claude-code".to_owned(), FIRST_TOKEN.to_owned())]
    );

    // A client that is connected: signed out, revoked, nothing kept.
    world.context_done(connect_context());
    let token = world.receipt().expect("Claude Code").revoke_token;
    let mut person = Person::away();
    let forget = DisconnectArgs {
        app: Some("claude-code".to_owned()),
        forget: true,
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(forget, &mut person), Exit::Done);
    assert!(world.receipt().is_none() && world.remembered().is_empty());
    assert!(world.mock.revokes().contains(&token));
    assert!(
        world
            .computer
            .calls()
            .iter()
            .any(|call| call.0 == "mcp logout prod_gateway"),
        "the app is signed out: {:?}",
        world.computer.calls()
    );

    // The removal of the context ends what it remembers.
    let world = World::keeping().both_connected();
    let name = context_name(&world.mock.base_url);
    world.context_done(disconnect_context());
    world.context_done(ContextCommand::Remove { name });
    let mut revoked = world.mock.revokes();
    revoked.sort();
    assert_eq!(revoked, [CURSOR_TOKEN, FIRST_TOKEN]);
    assert!(world.stored().contexts.is_empty());
    assert!(
        !world
            .computer
            .home()
            .join(".archestra/contexts")
            .read_dir()
            .is_ok_and(|mut entries| entries.next().is_some()),
        "nothing of the context is left"
    );
}

/// `archestra uninstall` ends every setup, also the ones that a
/// disconnected deployment remembers.
#[test]
fn an_uninstall_ends_the_setups_that_a_deployment_remembers() {
    let world = World::keeping().both_connected();
    let mut person = Person::away();
    let cursor = DisconnectArgs {
        app: Some("cursor".to_owned()),
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(cursor, &mut person), Exit::Done);
    assert_eq!(world.remembered().len(), 1);
    let env = world.computer.env(false);
    let progress = Recorder::default();
    let mut person = Person::away();
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress: &progress,
        terminal: &mut person,
        system: &Machine::default(),
        options: Options::default(),
    };
    assert!(commands::disconnect_all(&mut host));
    assert!(world.receipt().is_none() && world.remembered().is_empty());
    let mut revoked = world.mock.revokes();
    revoked.sort();
    assert_eq!(revoked, [CURSOR_TOKEN, FIRST_TOKEN]);
}

/// The files of a program of before still read: a `contexts.json` with no
/// word of a connection is a connected deployment, a receipt with no new
/// field is a connected client, and its token gets the fresh setup.
#[test]
fn the_files_of_before_read_as_connected_and_their_token_connects_again() {
    let world = World::new().connected();
    // The files as a program of before left them: the manifest said nothing
    // of fresh setups then.
    let stored: Value = serde_json::from_str(
        &std::fs::read_to_string(world.computer.home().join(".archestra/contexts.json"))
            .expect("contexts.json"),
    )
    .expect("JSON");
    assert!(stored.get("disconnected").is_none(), "{stored}");
    assert!(
        stored["contexts"][0].get("setupRefresh").is_none(),
        "{stored}"
    );
    let name = context_name(&world.mock.base_url);
    assert_eq!(world.connected_deployment(), Some(name));
    let receipt = world.receipt().expect("Claude Code is connected");
    assert_eq!(receipt.revoke_token, FIRST_TOKEN);

    // The deployment was updated since: it keeps setups now.
    world.mock.set_manifest(manifest_with_cursor(true));
    let listed = world.context_done(ContextCommand::List { json: true });
    let listed: Value = serde_json::from_str(&listed.text()).expect("JSON");
    assert_eq!(listed["contexts"][0]["connected"], json!(true));
    assert_eq!(listed["contexts"][0]["apps"], json!(["claude-code"]));

    // "Connect again" of the client: its receipt's token gets the fresh
    // setup, with no approval.
    let (mut person, machine) = (Person::away(), Machine::default());
    let exit = world.connect(
        ConnectArgs {
            app: Some("claude-code".to_owned()),
            yes: true,
            ..ConnectArgs::default()
        },
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.refreshes().len(), 1);
    assert_eq!(world.mock.refreshes()[0]["token"], json!(FIRST_TOKEN));
    assert_eq!(world.mock.starts().len(), 1, "no approval");
    assert!(machine.opened.borrow().is_empty());
    let receipt = world.receipt().expect("Claude Code");
    assert_eq!(receipt.setup_id, FIRST_SETUP);
    assert_eq!(receipt.revoke_token, "archestra_cst_fresh_claude-code_1");

    // And the disconnect of the deployment keeps it.
    world.context_done(disconnect_context());
    assert_eq!(world.remembered().len(), 1);
    assert!(world.mock.revokes().is_empty());
}
