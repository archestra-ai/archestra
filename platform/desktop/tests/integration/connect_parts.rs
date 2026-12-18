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
