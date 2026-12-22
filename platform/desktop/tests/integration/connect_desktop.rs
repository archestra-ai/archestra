//! Claude Desktop from the commands: the person signs in to their Claude
//! subscription once. A disconnect keeps that sign-in for the next connect,
//! and only the end of the setup for good (`--forget`) drops it.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use archestra_desktop::connect::desktop::{
    Check, Checked, Desktop, Location, Services, SignInAsk, has_credential,
};
use archestra_desktop::connect::plan::Part;

use super::*;

const SUBSCRIPTION: &str = "sk-ant-oat01-of-the-person";

/// Claude, the LLM proxy and the app: the proxy takes the one subscription,
/// and each sign-in in the browser is counted.
#[derive(Default)]
struct Claude {
    sign_ins: AtomicUsize,
}

impl Services for Claude {
    fn check(&self, check: &Check<'_>) -> Checked {
        if check.token == SUBSCRIPTION {
            Checked::Accepted
        } else {
            Checked::Refused
        }
    }

    fn identity(&self, _: &Path, _: &str) -> Result<BTreeMap<String, String>, String> {
        Ok(BTreeMap::new())
    }

    fn head_revision(&self, _: &str) -> Result<String, String> {
        Ok("0123456789abcdef0123456789abcdef01234567".to_owned())
    }

    fn subscription(&self, _: &SignInAsk<'_>) -> Result<String, String> {
        self.sign_ins.fetch_add(1, Ordering::SeqCst);
        Ok(SUBSCRIPTION.to_owned())
    }

    fn is_running(&self, _: &Location<'_>) -> bool {
        false
    }

    fn quit(&self, _: &Location<'_>) -> Result<(), String> {
        Ok(())
    }

    fn open(&self, _: &Location<'_>) -> Result<(), String> {
        Ok(())
    }
}

/// A deployment that keeps its setups and offers Claude Desktop, and a
/// computer with Claude Desktop on it.
fn world() -> (World, Arc<Claude>) {
    let world = World::new();
    let mut offers = manifest();
    offers["setupRefresh"] = json!(true);
    offers["apps"].as_array_mut().expect("the apps").push(app(
        "claude-desktop",
        "Claude Desktop",
        true,
        true,
        json!([{ "kind": "path", "path": { "base": "home", "rel": "claude-desktop-is-here" } }]),
    ));
    world.mock.set_manifest(offers);
    let plan = std::fs::read_to_string(
        Path::new(FIXTURES).join("desktop-plans/claude-desktop-all-macos.json"),
    )
    .expect("the plan of the backend")
    .replace(FIXTURE_ORIGIN, &world.mock.base_url);
    world.mock.set_plan(
        "claude-desktop",
        serde_json::from_str(&plan).expect("plan JSON"),
    );
    std::fs::create_dir_all(world.computer.home().join("claude-desktop-is-here")).expect("the app");
    // The program counts the app itself, as for every app of the desktop.
    std::fs::create_dir_all(
        world
            .computer
            .home()
            .join("Applications/Claude.app/Contents/MacOS"),
    )
    .expect("the Claude app");
    // The sign-in of the program to the deployment is in a file here, so
    // Claude Desktop's credential is too: no test writes the system store.
    archestra_desktop::grant::sign_in_for_tests(
        &world.computer.home(),
        &world.mock.base_url,
        "ada@example.com",
    );
    (world, Arc::new(Claude::default()))
}

fn options(claude: &Arc<Claude>) -> Options {
    Options {
        desktop: Desktop::new(claude.clone()),
        ..Options::default()
    }
}

fn connect(world: &World, claude: &Arc<Claude>) {
    let args = world.args(ConnectArgs {
        app: Some("claude-desktop".to_owned()),
        yes: true,
        ..ConnectArgs::default()
    });
    let mut person = Person::away();
    let exit = world.connect_with(args, &mut person, &Machine::default(), options(claude));
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(
        receipt::load(&world.computer.home(), "claude-desktop")
            .expect("a readable receipt")
            .is_some()
    );
}

fn disconnect(world: &World, claude: &Arc<Claude>, forget: bool) {
    let env = world.computer.env(false);
    let progress = Recorder::default();
    let mut person = Person::away();
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress: &progress,
        terminal: &mut person,
        system: &Machine::default(),
        options: options(claude),
    };
    let exit = commands::disconnect(
        &DisconnectArgs {
            app: Some("claude-desktop".to_owned()),
            yes: true,
            forget,
            ..DisconnectArgs::default()
        },
        &mut host,
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(
        receipt::load(&world.computer.home(), "claude-desktop")
            .expect("a readable receipt")
            .is_none()
    );
}

#[test]
fn the_claude_sign_in_is_asked_once_and_kept_until_the_setup_is_forgotten() {
    let (world, claude) = world();
    connect(&world, &claude);
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 1);

    // A disconnect that keeps the setup, and the connect after it: Claude
    // is not asked again.
    disconnect(&world, &claude, false);
    connect(&world, &claude);
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 1);
    // A connect of a connected app neither.
    connect(&world, &claude);
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 1);

    // The deployment no longer gives the setup it kept (the person signed
    // the program out and in again): the connect makes a new setup and
    // forgets the remembered one. The sign-in is the new setup's now, so
    // it stays, and Claude Desktop's helper still finds it.
    disconnect(&world, &claude, false);
    world
        .mock
        .answer_refresh_with(StatusCode::GONE, "This setup has ended.");
    let mut next = world.mock.plan("claude-desktop").expect("a plan is served");
    next["setupId"] = json!(SECOND_SETUP);
    next["revokeToken"] = json!(SECOND_TOKEN);
    world.mock.set_plan("claude-desktop", next);
    connect(&world, &claude);
    assert_eq!(
        receipt::load(&world.computer.home(), "claude-desktop")
            .expect("a readable receipt")
            .map(|receipt| receipt.setup_id)
            .as_deref(),
        Some(SECOND_SETUP)
    );
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 1);
    assert!(has_credential(&world.computer.home(), &world.mock.base_url));

    // The setup ends for good: its Claude sign-in goes with it, and the
    // next connect asks again.
    disconnect(&world, &claude, true);
    assert!(!has_credential(
        &world.computer.home(),
        &world.mock.base_url
    ));
    connect(&world, &claude);
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 2);
    assert!(has_credential(&world.computer.home(), &world.mock.base_url));
}

/// The person turns the LLM proxy off for Claude Desktop alone, and on
/// again. Desktop reads its profile only with the LLM proxy, so the rest
/// of the setup follows: off, the profile goes and the gateway is Desktop's
/// local server; on, it is the profile's connector again.
#[test]
fn the_llm_proxy_off_for_claude_desktop_alone_moves_its_gateway_to_the_local_server() {
    const PROFILE: &str = "Library/Application Support/Claude-3p/configLibrary/aa157426-f6a9-5ac5-8471-3b30b42bbe8f.json";
    const OWN: &str = "Library/Application Support/Claude/claude_desktop_config.json";
    let (world, claude) = world();
    connect(&world, &claude);
    let home = world.computer.home();
    assert!(home.join(PROFILE).exists());
    assert!(!home.join(OWN).exists());

    let env = world.computer.env(false);
    let progress = Recorder::default();
    let mut person = Person::away();
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress: &progress,
        terminal: &mut person,
        system: &Machine::default(),
        options: options(&claude),
    };
    let exit = commands::disconnect(
        &DisconnectArgs {
            app: Some("claude-desktop".to_owned()),
            yes: true,
            parts: vec![Part::Proxy],
            ..DisconnectArgs::default()
        },
        &mut host,
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);

    assert!(
        !home.join(PROFILE).exists(),
        "no profile that Desktop does not read"
    );
    let own: serde_json::Value =
        serde_json::from_slice(&std::fs::read(home.join(OWN)).expect("Desktop's own file"))
            .expect("JSON");
    assert_eq!(own["mcpServers"]["prod_gateway"]["args"][0], "mcp-gateway");
    let kept = receipt::load(&home, "claude-desktop")
        .expect("a readable receipt")
        .expect("still connected");
    assert_eq!(kept.off, [Part::Proxy]);
    let states: Vec<(&str, &str)> = kept
        .parts
        .iter()
        .map(|part| (part.part.as_str(), part.state.as_str()))
        .collect();
    assert_eq!(
        states,
        [
            ("tools", "done"),
            ("skills", "needs_step"),
            ("plugins", "needs_step")
        ]
    );
    // No sign-in to Claude was asked for a part that went off.
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 1);

    // On again: the profile is back with its connector, and the local
    // server is gone.
    let args = world.args(ConnectArgs {
        app: Some("claude-desktop".to_owned()),
        yes: true,
        parts: vec![Part::Proxy],
        ..ConnectArgs::default()
    });
    let mut person = Person::away();
    let exit = world.connect_with(args, &mut person, &Machine::default(), options(&claude));
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let profile: serde_json::Value =
        serde_json::from_slice(&std::fs::read(home.join(PROFILE)).expect("the profile"))
            .expect("JSON");
    assert_eq!(profile["managedMcpServers"][0]["name"], "prod_gateway");
    assert!(!home.join(OWN).exists());
    assert_eq!(claude.sign_ins.load(Ordering::SeqCst), 1);
}
