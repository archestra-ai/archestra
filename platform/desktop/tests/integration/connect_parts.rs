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
    set_part(world, part, false)
}

fn set_part(world: &World, part: Part, on: bool) -> (Exit, Person) {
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
            set: Some((part, on)),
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

/// ChatGPT, with the shared skills in the plugin of its tools, at a
/// deployment that this computer is signed in to: no approval.
#[cfg(target_os = "macos")]
struct SignedInChatGpt(World);

#[cfg(target_os = "macos")]
impl SignedInChatGpt {
    fn not_connected() -> Self {
        let mock = MockDeployment::start();
        let mut offered = manifest();
        offered["cliGrant"] = json!(true);
        offered["setupRefresh"] = json!(true);
        offered["startFields"] = json!(["exclude"]);
        let codex = json!([{ "kind": "command", "name": "codex" }]);
        offered["apps"] = json!([app("chatgpt", "ChatGPT", true, true, codex)]);
        mock.set_manifest(offered);
        let plan = plan_json("chatgpt-grant-macos.json", &mock.base_url);
        let computer = Computer::for_plan(
            &Plan::from_value(plan.clone()).expect("the fixture plan"),
            false,
        );
        mock.set_plan("chatgpt", plan);
        with_chatgpt_app(&computer);
        archestra_desktop::grant::sign_in_for_tests(
            &computer.home(),
            &mock.base_url,
            "ada@example.com",
        );
        let before = computer.tree();
        Self(World {
            mock,
            computer,
            before,
        })
    }

    fn connected() -> Self {
        let this = Self::not_connected();
        this.connect(Vec::new());
        assert_eq!(this.0.mock.prepares().len(), 1);
        assert_eq!(asked_of(&this.0.mock).get("exclude"), None);
        this
    }

    fn connect(&self, parts: Vec<Part>) {
        let (exit, person) = self.try_connect(parts);
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    }

    fn receipt(&self) -> receipt::Receipt {
        receipt::load(&self.0.computer.home(), "chatgpt")
            .expect("a readable receipt")
            .expect("ChatGPT is set up")
    }

    fn context(
        &self,
        command: &archestra_desktop::contexts::commands::ContextCommand,
        options: Options,
    ) -> (Exit, Person) {
        let env = self.0.computer.env(false);
        let progress = Recorder::default();
        let mut person = Person::away();
        let machine = Machine::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: &mut person,
            system: &machine,
            options,
        };
        let exit = archestra_desktop::contexts::commands::run(command, &mut host);
        (exit, person)
    }

    fn context_done(&self, command: &archestra_desktop::contexts::commands::ContextCommand) {
        let (exit, person) = self.context(command, Options::default());
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    }

    fn try_connect(&self, parts: Vec<Part>) -> (Exit, Person) {
        let mut person = Person::away();
        let args = ConnectArgs {
            app: Some("chatgpt".to_owned()),
            url: Some(self.0.mock.base_url.clone()),
            parts,
            yes: true,
            grant_only: true,
            ..ConnectArgs::default()
        };
        let exit = self.0.connect(args, &mut person, &Machine::default());
        (exit, person)
    }

    fn is_connected(&self) -> bool {
        receipt::load(&self.0.computer.home(), "chatgpt")
            .expect("a readable receipt")
            .is_some()
    }

    /// What the deployment remembers of ChatGPT is as an earlier program
    /// wrote it.
    fn forget_which_parts_it_had(&self) {
        use archestra_desktop::connect::remembered;

        let home = self.0.computer.home();
        let contexts = contexts::load(&home).ready().expect("contexts");
        let context = contexts
            .by_address(&self.0.mock.base_url)
            .expect("the context");
        let mut kept = remembered::load(&home, context, "chatgpt").expect("remembered");
        assert!(kept.parts.take().is_some());
        remembered::save(&home, context, &kept).expect("saved");
    }

    /// The name of the context of the deployment.
    fn context_name(&self) -> String {
        contexts::load(&self.0.computer.home())
            .ready()
            .expect("contexts")
            .by_address(&self.0.mock.base_url)
            .expect("the context")
            .name
            .clone()
    }
}

/// What the deployment was asked for last, with no approval.
#[cfg(target_os = "macos")]
fn asked_of(mock: &MockDeployment) -> Value {
    mock.prepares().last().expect("a setup")["clients"][0].clone()
}

#[cfg(target_os = "macos")]
fn left_out(mock: &MockDeployment, part: Part) -> bool {
    asked_of(mock)["exclude"]
        .as_array()
        .is_some_and(|parts| parts.contains(&json!(part.name())))
}

/// The setup that this computer has is a new one with no skills, from the
/// choices of `earlier`, which the deployment has no more.
#[cfg(target_os = "macos")]
fn assert_made_without_skills(chatgpt: &SignedInChatGpt, earlier: &str, case: &str) {
    let mock = &chatgpt.0.mock;
    let asked = asked_of(mock);
    assert!(left_out(mock, Part::Skills), "{case}: {asked}");
    for stays in [Part::Tools, Part::Proxy] {
        assert!(!left_out(mock, stays), "{case}: {asked}");
    }
    assert_eq!(asked["mode"], json!("update"), "{case}");
    assert_eq!(asked["previousSetupId"], json!(earlier), "{case}");
    let receipt = chatgpt.receipt();
    assert_ne!(receipt.setup_id, earlier, "{case}");
    assert!(receipt.off.contains(&Part::Skills), "{case}");
    assert!(mock.keeps_setup(&receipt.setup_id), "{case}");
    assert!(!mock.keeps_setup(earlier), "{case}");
}

/// The shared skills of ChatGPT are in the plugin of its tools, which no
/// run on this computer can take apart. Turned off, they go with a new setup
/// that has none, and turned on again they come with another. A setup that
/// is as it was asked for is not made anew.
#[cfg(target_os = "macos")]
#[test]
fn the_skills_in_the_plugin_of_chatgpt_go_and_come_with_a_new_setup() {
    let chatgpt = SignedInChatGpt::connected();
    let mock = &chatgpt.0.mock;
    let off = || {
        let (exit, person) = parts_off(&chatgpt.0, Part::Skills);
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    };
    let first = chatgpt.receipt().setup_id;
    off();
    assert_eq!(mock.prepares().len(), 2);
    assert_made_without_skills(&chatgpt, &first, "turned off");
    off();
    chatgpt.connect(Vec::new());
    assert_eq!(mock.prepares().len(), 2, "it has none to take out");

    let home = chatgpt.0.computer.home();
    archestra_desktop::connect::choice::set(&home, Part::Skills, true).expect("chosen");
    chatgpt.connect(vec![Part::Skills]);
    assert_eq!(mock.prepares().len(), 3);
    assert!(!left_out(mock, Part::Skills) && !left_out(mock, Part::Tools));
    assert!(!chatgpt.receipt().off.contains(&Part::Skills));
    chatgpt.connect(vec![Part::Skills]);
    assert_eq!(mock.prepares().len(), 3, "it has them");
    assert!(mock.starts().is_empty(), "no approval");
}

/// The new setup cannot be put in place: ChatGPT keeps the one it had, and
/// the deployment hears that the new one is not used.
#[cfg(target_os = "macos")]
#[test]
fn a_new_setup_without_the_skills_that_fails_leaves_the_kept_one() {
    let chatgpt = SignedInChatGpt::connected();
    let mock = &chatgpt.0.mock;
    let first = chatgpt.receipt().setup_id;
    let mut broken = mock.plan("chatgpt").expect("a plan is served");
    let plugin = broken["steps"]
        .as_array_mut()
        .expect("the steps")
        .iter_mut()
        .find(|step| step["id"] == json!("chatgpt.plugin"))
        .expect("the plugin");
    let missing = plugin
        .to_string()
        .replace("acme-extensions@acme-extensions", "missing@missing");
    *plugin = serde_json::from_str(&missing).expect("JSON");
    mock.set_plan("chatgpt", broken);

    let (exit, person) = parts_off(&chatgpt.0, Part::Skills);
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        !person.text().contains("is off for every app"),
        "{}",
        person.text()
    );
    assert_eq!(mock.prepares().len(), 2);
    assert_eq!(chatgpt.receipt().setup_id, first);
    assert!(mock.keeps_setup(&first));
    let failed: Vec<Value> = mock
        .result_bodies()
        .into_iter()
        .filter(|body| body["outcome"] == json!("failed"))
        .map(|body| body["setupId"].clone())
        .collect();
    assert_eq!(failed, [json!("00000002-0000-4000-8000-000000000000")]);
}

/// A ChatGPT that a deployment remembers comes back without the skills that
/// were turned off meanwhile, by its name and with a switch of the
/// deployment, and with the other choices of its setup.
#[cfg(target_os = "macos")]
#[test]
fn a_remembered_chatgpt_connects_without_the_skills_that_are_off() {
    use archestra_desktop::contexts::commands::ContextCommand;

    for switch in [false, true] {
        let case = if switch { "a switch" } else { "by its name" };
        let chatgpt = SignedInChatGpt::connected();
        let first = chatgpt.receipt().setup_id;
        let home = chatgpt.0.computer.home();
        let name = chatgpt.context_name();
        let other = super::contexts_of_the_computer::second_deployment();
        if switch {
            chatgpt.context_done(&ContextCommand::Add {
                target: other.base_url.clone(),
                name: Some("other".to_owned()),
                use_it: true,
            });
        } else {
            let mut person = Person::away();
            let exit = chatgpt.0.disconnect(
                DisconnectArgs {
                    app: Some("chatgpt".to_owned()),
                    yes: true,
                    ..DisconnectArgs::default()
                },
                &mut person,
            );
            assert_eq!(exit, Exit::Done, "{}", person.text());
        }
        assert!(!chatgpt.is_connected(), "{case}");
        archestra_desktop::connect::choice::set(&home, Part::Skills, false).expect("chosen");
        if switch {
            chatgpt.context_done(&ContextCommand::Use { name });
        } else {
            chatgpt.connect(Vec::new());
        }
        assert_eq!(chatgpt.0.mock.prepares().len(), 2, "{case}");
        assert_made_without_skills(&chatgpt, &first, case);
        let contexts = contexts::load(&home).ready().expect("contexts");
        let context = contexts.connected().expect("the connected deployment");
        assert!(
            archestra_desktop::connect::remembered::load(&home, context, "chatgpt").is_none(),
            "{case}"
        );
    }
}

/// The setup of ChatGPT ended in Archestra: the one that takes its place has
/// none of the shared skills that are off, and no part that ChatGPT did not
/// have. ChatGPT is connected, or the deployment remembers it, also from a
/// program that did not keep which parts it had. A part that was off then
/// and is on again since comes back.
#[cfg(target_os = "macos")]
#[test]
fn an_ended_setup_of_chatgpt_is_made_again_without_the_skills_that_are_off() {
    for case in [
        "connected",
        "disconnected",
        "disconnected before",
        "turned on again",
    ] {
        let disconnected = case != "connected";
        let chatgpt = SignedInChatGpt::connected();
        let mock = &chatgpt.0.mock;
        let ended = chatgpt.receipt().setup_id;
        let set = |part: Part, on: bool| {
            let (exit, person) = set_part(&chatgpt.0, part, on);
            assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        };
        if case == "turned on again" {
            set(Part::Proxy, false);
            assert!(chatgpt.receipt().off.contains(&Part::Proxy));
        }
        mock.answer_refresh_with(StatusCode::GONE, "This setup link is no longer valid.");
        if disconnected {
            let args = DisconnectArgs {
                app: Some("chatgpt".to_owned()),
                yes: true,
                ..DisconnectArgs::default()
            };
            assert_eq!(chatgpt.0.disconnect(args, &mut Person::away()), Exit::Done);
            if case == "disconnected before" {
                chatgpt.forget_which_parts_it_had();
            }
            if case == "turned on again" {
                set(Part::Proxy, true);
            }
            archestra_desktop::connect::choice::set(
                &chatgpt.0.computer.home(),
                Part::Skills,
                false,
            )
            .expect("chosen");
            chatgpt.connect(Vec::new());
        } else {
            set(Part::Skills, false);
        }
        let asked = asked_of(mock);
        assert_eq!(asked["mode"], json!("current"), "{case}: {asked}");
        assert_eq!(asked["previousSetupId"], json!(ended), "{asked}");
        assert!(left_out(mock, Part::Skills), "{asked}");
        for stays in [Part::Tools, Part::Proxy] {
            assert!(!left_out(mock, stays), "{case}: {asked}");
        }
        // It had no plugins.
        let known = case != "disconnected before";
        assert_eq!(left_out(mock, Part::Plugins), known, "{case}: {asked}");
        let receipt = chatgpt.receipt();
        assert_ne!(receipt.setup_id, ended);
        assert!(receipt.off.contains(&Part::Skills));
    }
}

/// A deployment that makes no setup without the skills keeps ChatGPT off,
/// and says why. A connect of ChatGPT fails for it, and a switch to the
/// deployment does not. The setup that ChatGPT had is kept.
#[cfg(target_os = "macos")]
#[test]
fn a_refused_setup_without_the_skills_does_not_hold_a_switch() {
    use archestra_desktop::contexts::commands::ContextCommand;

    let chatgpt = SignedInChatGpt::connected();
    let first = chatgpt.receipt().setup_id;
    let home = chatgpt.0.computer.home();
    let name = chatgpt.context_name();
    let other = super::contexts_of_the_computer::second_deployment();
    chatgpt.context_done(&ContextCommand::Add {
        target: other.base_url.clone(),
        name: Some("other".to_owned()),
        use_it: true,
    });
    archestra_desktop::connect::choice::set(&home, Part::Skills, false).expect("chosen");
    let why = "You may not make virtual keys.";
    chatgpt.0.mock.refuse_prepares(why);

    let (exit, person) = chatgpt.context(
        &ContextCommand::Use { name: name.clone() },
        Options::default(),
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.text().contains(why), "{}", person.text());
    let contexts = contexts::load(&home).ready().expect("contexts");
    let connected = contexts.connected().expect("the connected deployment");
    assert_eq!(connected.name, name);

    let (exit, person) = chatgpt.try_connect(Vec::new());
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(person.text().contains(why), "{}", person.text());

    assert!(!chatgpt.is_connected());
    let kept = archestra_desktop::connect::remembered::load(&home, connected, "chatgpt")
        .expect("it is remembered");
    assert_eq!(kept.setup_id, first);
    assert!(chatgpt.0.mock.keeps_setup(&first));
}

/// The same for a ChatGPT that is connected: it stays connected, with the
/// fresh plan of its setup. The address of the marketplace that it had ended
/// with the ask for that plan.
#[cfg(target_os = "macos")]
#[test]
fn a_refused_setup_without_the_skills_renews_the_connected_one() {
    let chatgpt = SignedInChatGpt::connected();
    let mock = &chatgpt.0.mock;
    let first = chatgpt.receipt().setup_id;
    let config = || {
        std::fs::read_to_string(chatgpt.0.computer.home().join(".codex/config.toml"))
            .expect("the settings of Codex")
    };
    assert!(config().contains("archestra_skl_token123"), "{}", config());
    rotate_marketplace_credential(&chatgpt.0, "chatgpt");
    chatgpt.0.computer.name_marketplace(
        &format!(
            "{}/skill-marketplace/archestra_skl_token456/repo.git",
            mock.base_url
        ),
        "acme-extensions",
    );
    let why = "You may not make virtual keys.";
    mock.refuse_prepares(why);

    let (exit, person) = parts_off(&chatgpt.0, Part::Skills);
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        person.text().contains(&format!(
            "its setup still has the shared skills, which are off: {why}"
        )),
        "{}",
        person.text()
    );
    assert!(config().contains("archestra_skl_token456"), "{}", config());
    assert!(!config().contains("archestra_skl_token123"), "{}", config());
    let receipt = chatgpt.receipt();
    assert_eq!(receipt.setup_id, first);
    assert!(!receipt.off.contains(&Part::Skills), "they are still on");
    assert!(mock.keeps_setup(&first));
}

/// A deployment can refuse the first setup of a client. A connect by its
/// name fails with the reason, so that the tray icon waits before the next
/// try and shows why. A connect of every client goes on without it.
#[cfg(target_os = "macos")]
#[test]
fn a_refused_first_setup_fails_the_connect_by_name() {
    let chatgpt = SignedInChatGpt::not_connected();
    let why = "Personal subscriptions are off.";
    chatgpt.0.mock.refuse_prepares(why);

    let (exit, person) = chatgpt.try_connect(Vec::new());
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        person.text().contains(&format!("failed: {why}")),
        "{}",
        person.text()
    );

    let mut person = Person::away();
    let every = ConnectArgs {
        all: true,
        url: Some(chatgpt.0.mock.base_url.clone()),
        yes: true,
        grant_only: true,
        ..ConnectArgs::default()
    };
    let exit = chatgpt.0.connect(every, &mut person, &Machine::default());
    assert_eq!(exit, Exit::Done, "{}", person.text());
    assert!(
        person.text().contains(&format!("not changed: {why}")),
        "{}",
        person.text()
    );
    assert!(!chatgpt.is_connected());
}

/// A switch that the person cancels gives ChatGPT the setup that it had, and
/// makes no new one, also when the skills in it are off since.
#[cfg(target_os = "macos")]
#[test]
fn a_cancelled_switch_gives_chatgpt_the_setup_that_it_had() {
    use archestra_desktop::connect::cancel::CancelRequest;
    use archestra_desktop::contexts::commands::ContextCommand;

    let chatgpt = SignedInChatGpt::connected();
    let first = chatgpt.receipt().setup_id;
    let home = chatgpt.0.computer.home();
    let other = super::contexts_of_the_computer::second_deployment();
    archestra_desktop::connect::choice::set(&home, Part::Skills, false).expect("chosen");
    let cancel = CancelRequest::default();
    let mut options = Options {
        cancel: cancel.clone(),
        ..Options::default()
    };
    options.hooks.before_journal_removal = Some(std::sync::Arc::new(move |_| cancel.request()));
    let (exit, person) = chatgpt.context(
        &ContextCommand::Add {
            target: other.base_url.clone(),
            name: Some("other".to_owned()),
            use_it: true,
        },
        options,
    );
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    assert!(
        person.text().contains("every client is as it was before"),
        "{}",
        person.text()
    );
    assert_eq!(chatgpt.receipt().setup_id, first);
    assert_eq!(chatgpt.0.mock.prepares().len(), 1);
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
fn rotate_marketplace_credential(world: &World, app: &str) {
    let plan = world.mock.plan(app).expect("a plan is served");
    let text = serde_json::to_string(&plan)
        .expect("the plan as JSON")
        .replace("archestra_skl_token123", "archestra_skl_token456");
    world
        .mock
        .set_plan(app, serde_json::from_str(&text).expect("the plan"));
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
    rotate_marketplace_credential(&world, "claude-code");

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
