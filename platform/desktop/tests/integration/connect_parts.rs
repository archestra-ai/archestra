//! One part of an app: `disconnect --part` turns it off and keeps the rest,
//! `connect --part` turns it on again, and a part that is off here stays off
//! through a fresh approval.

use archestra_desktop::connect::commands::PartsArgs;
use archestra_desktop::connect::plan::Part;
use archestra_desktop::connect::receipt::{PART_DONE, PartStatus, receipt_path};

use super::*;

/// Claude Code connected to a deployment that keeps its setups.
fn kept() -> World {
    let world = World::new();
    let mut keeps = manifest();
    keeps["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeps);
    world.connected()
}

fn turn(world: &World, part: Part, on: bool) -> (Exit, Person) {
    let mut person = Person::away();
    let exit = if on {
        let args = world.args(ConnectArgs {
            app: Some("claude-code".to_owned()),
            parts: vec![part],
            yes: true,
            ..ConnectArgs::default()
        });
        world.connect(args, &mut person, &Machine::default())
    } else {
        world.disconnect(
            DisconnectArgs {
                app: Some("claude-code".to_owned()),
                parts: vec![part],
                yes: true,
                ..DisconnectArgs::default()
            },
            &mut person,
        )
    };
    (exit, person)
}

fn shown(world: &World, part: Part) -> bool {
    world
        .receipt()
        .expect("the receipt")
        .parts
        .iter()
        .any(|status| status.part == part.name())
}

#[test]
fn a_part_turns_off_and_on_and_the_rest_stays() {
    let world = kept();
    let starts = world.mock.starts().len();
    let (exit, person) = turn(&world, Part::Proxy, false);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let receipt = world.receipt().expect("still connected");
    assert_eq!(receipt.off, [Part::Proxy]);
    assert!(!shown(&world, Part::Proxy) && shown(&world, Part::Tools));

    // The setup gives the proxy still: on again with no approval.
    let (exit, person) = turn(&world, Part::Proxy, true);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let receipt = world.receipt().expect("connected");
    assert!(receipt.off.is_empty(), "{:?}", receipt.off);
    assert!(shown(&world, Part::Proxy));
    assert_eq!(world.mock.starts().len(), starts, "no approval");
}

/// The deployment no longer gives the setup: the new approval keeps the
/// part that the person turned off here.
#[test]
fn a_fresh_approval_keeps_a_part_that_is_off_here() {
    let world = kept();
    let (exit, _) = turn(&world, Part::Proxy, false);
    assert_eq!(exit, Exit::Done);
    let before = world.receipt().expect("connected").setup_id;
    world
        .mock
        .answer_refresh_with(StatusCode::GONE, "This setup was revoked");
    world.next_setup();
    let starts = world.mock.starts().len();

    let args = world.args(ConnectArgs {
        app: Some("claude-code".to_owned()),
        yes: true,
        ..ConnectArgs::default()
    });
    let mut person = Person::away();
    let exit = world.connect(args, &mut person, &Machine::default());
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.starts().len(), starts + 1, "an approval");
    let receipt = world.receipt().expect("connected");
    assert_ne!(receipt.setup_id, before, "a new setup");
    assert_eq!(receipt.off, [Part::Proxy]);
    assert!(!shown(&world, Part::Proxy) && shown(&world, Part::Tools));
}

/// A part that the setup shows with nothing written for it here turns off
/// too: the receipt notes it, as the menu shows it from the same list.
#[test]
fn a_part_with_nothing_written_here_is_noted_off() {
    let world = kept();
    let mut receipt = world.receipt().expect("connected");
    receipt
        .undo
        .retain(|entry| entry.part != Some(Part::Plugins));
    if !receipt.parts.iter().any(|status| status.part == "plugins") {
        receipt.parts.push(PartStatus {
            part: "plugins".to_owned(),
            label: "Plugins".to_owned(),
            state: PART_DONE.to_owned(),
            detail: None,
        });
    }
    std::fs::write(
        receipt_path(&world.computer.home(), "claude-code"),
        serde_json::to_string(&receipt).expect("the receipt as JSON"),
    )
    .expect("the receipt is written");

    let (exit, person) = turn(&world, Part::Plugins, false);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(!person.text().contains("is not on"), "{}", person.text());
    let receipt = world.receipt().expect("still connected");
    assert_eq!(receipt.off, [Part::Plugins]);
    assert!(shown(&world, Part::Tools));
}

/// The deployment no longer gives the setup, and the person turns a part
/// on: the new approval includes it, and nothing stays off.
#[test]
fn a_part_turned_on_through_a_fresh_approval_is_on() {
    let world = kept();
    let (exit, _) = turn(&world, Part::Proxy, false);
    assert_eq!(exit, Exit::Done);
    world
        .mock
        .answer_refresh_with(StatusCode::GONE, "This setup was revoked");
    world.next_setup();
    let starts = world.mock.starts().len();

    let (exit, person) = turn(&world, Part::Proxy, true);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.starts().len(), starts + 1, "an approval");
    let receipt = world.receipt().expect("connected");
    assert!(receipt.off.is_empty(), "{:?}", receipt.off);
    assert!(shown(&world, Part::Proxy) && shown(&world, Part::Tools));
}

/// The launch check comes with the parts that connect the app, and an
/// approval cannot add it: a setup without one says so, and asks for no
/// approval.
#[test]
fn a_launch_check_the_setup_has_not_is_refused_without_an_approval() {
    let world = World::new();
    let mut keeps = manifest();
    keeps["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeps);
    let mut plan = plan_json(EVERYTHING, &world.mock.base_url);
    plan["steps"]
        .as_array_mut()
        .expect("the steps")
        .retain(|step| step["part"] != "launch");
    world.mock.set_plan("claude-code", plan);
    let world = world.connected();
    assert!(!shown(&world, Part::Launch));
    let starts = world.mock.starts().len();
    let (exit, person) = turn(&world, Part::Launch, true);
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        person
            .text()
            .contains("its setup has no Launch check, so archestra cannot turn it on"),
        "{}",
        person.text()
    );
    assert_eq!(world.mock.starts().len(), starts, "no approval");
    assert!(world.receipt().is_some(), "still connected");
}

/// Asked for with a part the setup has not, the launch check waits for the
/// approval of that part, which may bring it.
#[test]
fn a_launch_check_asked_for_with_another_part_goes_to_the_approval() {
    let world = World::new();
    let mut keeps = manifest();
    keeps["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeps);
    let mut plan = plan_json(EVERYTHING, &world.mock.base_url);
    plan["steps"]
        .as_array_mut()
        .expect("the steps")
        .retain(|step| step["part"] != "launch" && step["part"] != "proxy");
    world.mock.set_plan("claude-code", plan);
    let world = world.connected();
    assert!(!shown(&world, Part::Launch) && !shown(&world, Part::Proxy));
    let starts = world.mock.starts().len();
    let mut person = Person::away();
    let args = world.args(ConnectArgs {
        app: Some("claude-code".to_owned()),
        parts: vec![Part::Proxy, Part::Launch],
        yes: true,
        ..ConnectArgs::default()
    });
    let exit = world.connect(args, &mut person, &Machine::default());
    assert!(
        !person.text().contains("cannot turn it on")
            && person.text().contains("Turn on LLM proxy there."),
        "{}",
        person.text()
    );
    assert_eq!(world.mock.starts().len(), starts + 1, "an approval");
    // The mock approves the same setup: it still has neither part.
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(
        person
            .text()
            .contains("the approved setup has no LLM proxy, so it stays off"),
        "{}",
        person.text()
    );
}

/// `archestra parts off <part>`, as the tray icon runs it.
fn parts_off(world: &World, part: Part) -> (Exit, Person) {
    let env = world.computer.env(false);
    let progress = Recorder::default();
    let mut person = Person::away();
    let machine = Machine::default();
    let mut host = Host {
        env: &env,
        runner: &SystemRunner,
        progress: &progress,
        terminal: &mut person,
        system: &machine,
        options: Options::default(),
    };
    let exit = commands::parts(
        &PartsArgs {
            set: Some((part, false)),
            url: Some(world.mock.base_url.clone()),
            context: None,
            host: None,
            grant_only: true,
        },
        &mut host,
    );
    (exit, person)
}

/// The receipt no longer keeps what the setup wrote for `part`: it was
/// written by an earlier setup whose receipt is gone.
fn forget_part(world: &World, part: Part) {
    let mut receipt = world.receipt().expect("connected");
    receipt.undo.retain(|entry| entry.part != Some(part));
    std::fs::write(
        receipt_path(&world.computer.home(), "claude-code"),
        serde_json::to_string(&receipt).expect("the receipt as JSON"),
    )
    .expect("the receipt is written");
}

/// A part turned off takes out what an earlier setup wrote for it, though
/// no receipt keeps it: the gateway and its tool rules go.
#[test]
fn a_part_turned_off_takes_out_what_no_receipt_keeps() {
    let world = kept();
    forget_part(&world, Part::Tools);
    let (exit, person) = parts_off(&world, Part::Tools);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let (claude_json, settings) = world.computer.claude_files();
    let servers = &world.computer.json(&claude_json)["mcpServers"];
    assert_eq!(servers.get("prod_gateway"), None, "{servers}");
    let allow = world.computer.json(&settings)["permissions"]["allow"].clone();
    assert!(
        !allow.to_string().contains("mcp__prod_gateway__"),
        "{allow}"
    );
    let receipt = world.receipt().expect("still connected");
    assert!(receipt.off.contains(&Part::Tools), "{:?}", receipt.off);
    assert!(!shown(&world, Part::Tools) && shown(&world, Part::Proxy));
}

/// A deployment that gives no fresh plan: the part comes off as the
/// receipt has it.
#[test]
fn with_no_fresh_plan_a_part_turned_off_comes_off_the_receipt() {
    let world = World::new().connected();
    let (exit, person) = parts_off(&world, Part::Proxy);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let receipt = world.receipt().expect("still connected");
    assert!(
        receipt
            .undo
            .iter()
            .all(|entry| entry.part != Some(Part::Proxy)),
        "{:?}",
        receipt.undo
    );
    let (_, settings) = world.computer.claude_files();
    assert_eq!(
        world.computer.json(&settings)["env"]["ANTHROPIC_BASE_URL"],
        "https://llm.internal.example"
    );
}

/// The shared skills of ChatGPT are in the plugin of its tools, which no
/// run on this computer can take apart. Turned off, they go with a new setup
/// that has none, and turned on again they come with another. A setup that
/// is as it was asked for is not made anew.
#[cfg(target_os = "macos")]
#[test]
fn the_skills_in_the_plugin_of_chatgpt_go_and_come_with_a_new_setup() {
    let mock = MockDeployment::start();
    let codex = json!([{ "kind": "command", "name": "codex" }]);
    let mut offered = manifest();
    offered["cliGrant"] = json!(true);
    offered["setupRefresh"] = json!(true);
    offered["startFields"] = json!(["exclude"]);
    offered["apps"] = json!([app("chatgpt", "ChatGPT", true, true, codex)]);
    mock.set_manifest(offered);
    let plan = plan_json("chatgpt-grant-macos.json", &mock.base_url);
    let computer = Computer::for_plan(
        &Plan::from_value(plan.clone()).expect("the fixture plan"),
        false,
    );
    mock.set_plan("chatgpt", plan);
    with_chatgpt_app(&computer);
    let before = computer.tree();
    let world = World {
        mock,
        computer,
        before,
    };
    let home = world.computer.home();
    archestra_desktop::grant::sign_in_for_tests(&home, &world.mock.base_url, "ada@example.com");
    let receipt = || {
        receipt::load(&home, "chatgpt")
            .expect("a readable receipt")
            .expect("ChatGPT is set up")
    };
    let connect = |parts: Vec<Part>| {
        let mut person = Person::away();
        let args = world.args(ConnectArgs {
            app: Some("chatgpt".to_owned()),
            parts,
            yes: true,
            grant_only: true,
            ..ConnectArgs::default()
        });
        let exit = world.connect(args, &mut person, &Machine::default());
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    };
    let off = || {
        let (exit, person) = parts_off(&world, Part::Skills);
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    };
    let asked = || {
        let bodies = world.mock.prepares();
        bodies.last().expect("a setup")["clients"][0].clone()
    };
    let leaves_out = |part: &str| {
        asked()["exclude"]
            .as_array()
            .is_some_and(|parts| parts.contains(&json!(part)))
    };

    connect(Vec::new());
    assert_eq!(world.mock.prepares().len(), 1);
    assert_eq!(asked().get("exclude"), None);
    let first = receipt().setup_id;

    off();
    assert_eq!(world.mock.prepares().len(), 2);
    assert!(leaves_out("skills"), "{}", asked());
    assert!(!leaves_out("tools") && !leaves_out("proxy"), "{}", asked());
    assert_eq!(asked()["previousSetupId"], json!(first));
    let without = receipt();
    assert_ne!(without.setup_id, first);
    assert!(without.off.contains(&Part::Skills), "{:?}", without.off);
    off();
    connect(Vec::new());
    assert_eq!(world.mock.prepares().len(), 2, "it has none to take out");

    archestra_desktop::connect::choice::set(&home, Part::Skills, true).expect("chosen");
    connect(vec![Part::Skills]);
    assert_eq!(world.mock.prepares().len(), 3);
    assert!(!leaves_out("skills") && !leaves_out("tools"), "{}", asked());
    assert!(!receipt().off.contains(&Part::Skills));
    connect(vec![Part::Skills]);
    assert_eq!(world.mock.prepares().len(), 3, "it has them");
    assert!(world.mock.starts().is_empty(), "no approval");
}

/// Claude Code connected to a deployment that keeps its setups, with the
/// plan changed by `edit` first.
fn kept_with(edit: impl Fn(&mut Value)) -> World {
    let world = World::new();
    let mut plan = plan_json(EVERYTHING, &world.mock.base_url);
    edit(&mut plan);
    world.mock.set_plan("claude-code", plan);
    let mut keeps = manifest();
    keeps["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeps);
    world.connected()
}

/// The deployment's next plans give the marketplace a new credential, as a
/// fresh plan does.
fn rotate_marketplace_credential(world: &World) {
    let plan = world.mock.plan("claude-code").expect("a plan is served");
    let text = serde_json::to_string(&plan)
        .expect("the plan as JSON")
        .replace("archestra_skl_token123", "archestra_skl_token456");
    world.mock.set_plan(
        "claude-code",
        serde_json::from_str(&text).expect("the plan"),
    );
}

fn enabled_plugins(world: &World) -> Value {
    let (_, settings) = world.computer.claude_files();
    world.computer.json(&settings)["enabledPlugins"].clone()
}

fn marketplaces(world: &World) -> Value {
    let (_, settings) = world.computer.claude_files();
    world.computer.json(&settings)["extraKnownMarketplaces"].clone()
}

/// A marketplace that an earlier setup registered with another credential
/// is still the setup's: turning Skills off takes it out.
#[test]
fn an_earlier_marketplace_with_another_credential_goes_with_its_part() {
    let world = kept_with(|plan| {
        let steps = plan["steps"].as_array_mut().expect("steps");
        steps.retain(|step| step["part"] != "plugins");
    });
    forget_part(&world, Part::Skills);
    // Only the registration is left of the earlier setup.
    let (_, settings) = world.computer.claude_files();
    let mut document = world.computer.json(&settings);
    document["enabledPlugins"]
        .as_object_mut()
        .expect("enabled plugins")
        .remove("acme-skills@acme-skills");
    std::fs::write(&settings, document.to_string()).expect("settings are written");
    rotate_marketplace_credential(&world);

    let (exit, person) = parts_off(&world, Part::Skills);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let marketplaces = marketplaces(&world);
    assert!(marketplaces.get("acme-skills").is_none(), "{marketplaces}");
}

/// Plugins that an earlier setup installed, which no receipt keeps, go with
/// their part, though the receipt still keeps the shared marketplace.
#[test]
fn earlier_plugins_go_with_their_part_while_skills_keeps_the_marketplace() {
    let world = kept();
    forget_part(&world, Part::Plugins);
    let (exit, person) = parts_off(&world, Part::Plugins);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let plugins = enabled_plugins(&world);
    assert!(plugins.get("acme-tools@acme-skills").is_none(), "{plugins}");
    assert!(
        plugins.get("Acme Review@acme-skills").is_none(),
        "{plugins}"
    );
    assert!(
        plugins.get("acme-skills@acme-skills").is_some(),
        "{plugins}"
    );
    assert!(marketplaces(&world).get("acme-skills").is_some());
}

/// Skills off with Plugins on keeps the shared marketplace, and the plugins
/// installed from it.
#[test]
fn skills_off_keeps_the_marketplace_that_plugins_installs_from() {
    let world = kept();
    let (exit, person) = parts_off(&world, Part::Skills);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let plugins = enabled_plugins(&world);
    assert!(
        plugins.get("acme-skills@acme-skills").is_none(),
        "{plugins}"
    );
    assert!(plugins.get("acme-tools@acme-skills").is_some(), "{plugins}");
    assert!(marketplaces(&world).get("acme-skills").is_some());
    let receipt = world.receipt().expect("still connected");
    assert!(
        receipt
            .undo
            .iter()
            .any(|entry| entry.part == Some(Part::Plugins)
                && matches!(
                    entry.undo,
                    archestra_desktop::connect::undo::Undo::ClaudeCodeMarketplace(_)
                )),
        "{:?}",
        receipt.undo
    );
}

/// An earlier setup's plugin whose install fails now stays the setup's: it
/// goes with its part.
#[test]
fn an_earlier_plugin_whose_install_fails_still_goes_with_its_part() {
    let world = kept();
    forget_part(&world, Part::Plugins);
    world
        .computer
        .fail_calls(&["plugin install acme-tools@acme-skills"]);
    let (exit, person) = parts_off(&world, Part::Plugins);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let plugins = enabled_plugins(&world);
    assert!(plugins.get("acme-tools@acme-skills").is_none(), "{plugins}");
}

/// A refresh that fails, with nothing of the part in the receipt to fall
/// back on, is a failure: the earlier setup is still in place.
#[test]
fn a_failed_refresh_with_no_fallback_fails() {
    let world = kept();
    forget_part(&world, Part::Tools);
    world
        .mock
        .answer_refresh_with(StatusCode::INTERNAL_SERVER_ERROR, "The deployment failed");
    let (exit, person) = parts_off(&world, Part::Tools);
    assert_ne!(exit, Exit::Done, "{}", person.text());
    assert!(
        !person.text().contains("for every app"),
        "{}",
        person.text()
    );
}
