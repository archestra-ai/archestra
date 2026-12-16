//! Contexts with the commands: the first connect makes one, later runs
//! need no address, `context use` switches what the commands ask and moves
//! the MCP bridge, and a download brings its Archestra in a context file
//! beside the program.

use archestra_cli::bridge::config::Config;
use archestra_cli::contexts::commands::{self as context_commands, ContextCommand};
use archestra_cli::contexts::{ContextError, Contexts, Loaded};
use archestra_cli::layout;

use super::*;
use crate::mock_control_plane::MockControlPlane;

/// A second deployment, with its own id, that sets up Claude Code.
pub(super) fn second_deployment() -> MockDeployment {
    let other = MockDeployment::start();
    let mut other_manifest = manifest();
    other_manifest["deploymentId"] = json!("deployment-2");
    other.set_manifest(other_manifest);
    let mut plan = plan_json(EVERYTHING, &other.base_url);
    plan["deploymentId"] = json!("deployment-2");
    plan["setupId"] = json!(SECOND_SETUP);
    plan["revokeToken"] = json!(SECOND_TOKEN);
    other.set_plan("claude-code", plan);
    other
}

impl World {
    fn home(&self) -> PathBuf {
        self.computer.home()
    }

    /// Runs `archestra context …` as the command line does.
    fn context(&self, command: ContextCommand, person: &mut Person, machine: &Machine) -> Exit {
        let env = self.computer.env(false);
        let progress = Recorder::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: person,
            system: machine,
            options: Options::default(),
        };
        context_commands::run(&command, &mut host)
    }

    /// The deployment that `connect --list` asks, with no address given.
    fn listed_deployment(&self, more: ConnectArgs, machine: &Machine) -> Option<String> {
        let mut person = Person::away();
        let args = ConnectArgs {
            list: true,
            json: true,
            ..more
        };
        let exit = self.connect(args, &mut person, machine);
        if exit != Exit::Done {
            return None;
        }
        let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
        listed["deployment"].as_str().map(str::to_owned)
    }

    fn contexts(&self) -> Contexts {
        match contexts::load(&self.home()) {
            Loaded::Ready(contexts) => contexts,
            other => panic!("contexts: {other:?}"),
        }
    }

    /// `(name, address, current)` of each context.
    fn summary(&self) -> Vec<(String, String, bool)> {
        let contexts = self.contexts();
        contexts
            .contexts
            .iter()
            .map(|context| {
                (
                    context.name.clone(),
                    context.base_url.clone(),
                    contexts.current.as_deref() == Some(context.id.as_str()),
                )
            })
            .collect()
    }
}

fn use_context(name: &str) -> ContextCommand {
    ContextCommand::Use {
        name: name.to_owned(),
    }
}

#[test]
fn a_first_connect_makes_the_current_context_and_later_runs_need_no_address() {
    let world = World::new();
    let name = context_name(&world.mock.base_url);
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(ConnectArgs {
        yes: true,
        ..named("claude-code")
    });
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    // The first context is the current one: no line about saving it.
    assert!(!person.text().contains("is saved as a context"));
    assert_eq!(
        world.summary(),
        [(name.clone(), world.mock.base_url.clone(), true)]
    );
    let context = world.contexts().current().cloned().expect("current");
    assert_eq!(context.deployment_id.as_deref(), Some("deployment-1"));
    assert_eq!(context.app_name.as_deref(), Some("Archestra"));
    assert_eq!(context.bridge_config, None);
    // Written as receipts are, and the file of before is still written for
    // an older program.
    let file: Value = serde_json::from_str(
        &std::fs::read_to_string(layout::contexts_path(&world.home())).expect("contexts.json"),
    )
    .expect("JSON");
    assert_eq!(file["format"], json!(1));
    assert_eq!(file["current"], json!(context.id));
    assert_eq!(
        config::base_url(&world.home()),
        Some(world.mock.base_url.clone())
    );

    // The list shows it with what uses it.
    let mut person = Person::away();
    let list = ContextCommand::List { json: false };
    assert_eq!(world.context(list, &mut person, &machine), Exit::Done);
    let address = &world.mock.base_url;
    assert_eq!(
        person.said,
        [format!(
            "  * {name}   {address}   connected      Claude Code"
        )]
    );
    let mut person = Person::away();
    let list = ContextCommand::List { json: true };
    assert_eq!(world.context(list, &mut person, &machine), Exit::Done);
    let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
    assert_eq!(
        listed,
        json!({
            "current": name,
            "contexts": [{
                "name": name, "baseUrl": address, "appName": "Archestra",
                "current": true, "connected": true, "apps": ["claude-code"],
                "remembered": [], "bridge": false,
            }],
        })
    );

    // A later run needs no address, also after every app is disconnected.
    assert_eq!(
        world.listed_deployment(ConnectArgs::default(), &machine),
        Some(address.clone())
    );
    let mut person = Person::away();
    let yes = DisconnectArgs {
        yes: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(yes, &mut person), Exit::Done);
    assert!(world.receipt().is_none());
    let mut person = Person::away();
    let again = ConnectArgs {
        yes: true,
        ..named("claude-code")
    };
    assert_eq!(
        world.connect(again, &mut person, &machine),
        Exit::Done,
        "{}\n{:?}",
        person.text(),
        person.warned
    );
    assert_eq!(world.mock.starts().len(), 2);
    assert!(world.receipt().is_some());
}

#[test]
fn a_connect_for_a_second_deployment_switches_to_it_and_context_use_switches_back() {
    let world = World::new().connected();
    let other = second_deployment();
    let (first, second) = (
        context_name(&world.mock.base_url),
        context_name(&other.base_url),
    );
    let machine = Machine::default();

    // A connect with `--url` of another Archestra makes it the connected
    // one: Claude Code comes off the first, and connects to the second.
    let mut person = Person::away();
    let args = ConnectArgs {
        url: Some(other.base_url.clone()),
        yes: true,
        ..named("claude-code")
    };
    assert_eq!(
        world.connect(args, &mut person, &machine),
        Exit::Done,
        "{}",
        person.text()
    );
    assert!(
        person.has_line(&format!(
            "  Claude Code   connected (it was disconnected from `{first}`)"
        )),
        "{}",
        person.text()
    );
    assert!(!person.text().contains("is saved as a context"));
    assert_eq!(
        world.summary(),
        [
            (first.clone(), world.mock.base_url.clone(), false),
            (second.clone(), other.base_url.clone(), true),
        ]
    );
    assert_eq!(
        world.listed_deployment(ConnectArgs::default(), &machine),
        Some(other.base_url.clone())
    );
    assert_eq!(world.receipt().expect("a receipt").base_url, other.base_url);

    // `context use` switches back: Claude Code comes off the second. The
    // first is a deployment that keeps no setup, so it remembers no
    // client, and none connects again.
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context(&first), &mut person, &machine),
        Exit::Done
    );
    assert!(
        person.has_line(&format!("  Claude Code   disconnected from `{second}`")),
        "{}",
        person.text()
    );
    assert_eq!(
        person.said.last().map(String::as_str),
        Some(
            format!(
                "Connected to `{first}` (`{}`). Commands use it from now on.",
                world.mock.base_url
            )
            .as_str()
        )
    );
    assert!(world.receipt().is_none());
    assert_eq!(
        world.listed_deployment(ConnectArgs::default(), &machine),
        Some(world.mock.base_url.clone())
    );
    // The connected one again: it says so.
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context(&first), &mut person, &machine),
        Exit::Done
    );
    assert_eq!(
        person.said,
        [format!(
            "`{first}` (`{}`) is connected already.",
            world.mock.base_url
        )]
    );
    // An unknown name is a usage error that says how a deployment comes to
    // this computer, and lists the names. It names no address.
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context("nope"), &mut person, &machine),
        Exit::Usage
    );
    assert_eq!(
        person.warned,
        [format!(
            "The deployment `nope` is not on this computer yet. Download its profile on its Connect page (\"Download profile\"), then run `archestra context add <the file>`.\nThe contexts are: {first}, {second}."
        )]
    );
    // No MCP bridge was linked: nothing was asked of it but its state.
    assert!(machine.bridge.calls().is_empty());
}

#[test]
fn connect_context_uses_that_context_for_the_run() {
    let world = World::new().connected();
    let other = second_deployment();
    let second = context_name(&other.base_url);
    let machine = Machine::default();
    let mut person = Person::away();
    let add = ContextCommand::Add {
        target: other.base_url.clone(),
        name: Some("staging".to_owned()),
        use_it: false,
    };
    assert_eq!(world.context(add, &mut person, &machine), Exit::Done);
    assert_eq!(person.said, ["Added the context `staging`."]);
    assert!(!world.summary().iter().any(|(name, _, _)| *name == second));

    let staging = ConnectArgs {
        context: Some("staging".to_owned()),
        ..ConnectArgs::default()
    };
    assert_eq!(
        world.listed_deployment(staging, &machine),
        Some(other.base_url.clone())
    );
    // The current one is still the first.
    assert_eq!(
        world.listed_deployment(ConnectArgs::default(), &machine),
        Some(world.mock.base_url.clone())
    );
    let mut person = Person::away();
    let unknown = ConnectArgs {
        context: Some("nope".to_owned()),
        list: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(unknown, &mut person, &machine), Exit::Usage);
    assert!(
        person.warned[0].starts_with("The deployment `nope` is not on this computer yet.")
            && person.warned[0].contains("\nThe contexts are: ")
            && !person.warned[0].contains("http"),
        "{:?}",
        person.warned
    );

    // The same address again: it says which context it is.
    let mut person = Person::away();
    let again = ContextCommand::Add {
        target: format!("{}/connection", other.base_url),
        name: None,
        use_it: false,
    };
    assert_eq!(world.context(again, &mut person, &machine), Exit::Done);
    assert_eq!(
        person.said,
        [format!(
            "`{}` is the context `staging` already.",
            other.base_url
        )]
    );
    // A name that is not valid, or in use, is refused.
    for (name, reason) in [
        (
            "-staging",
            "`-staging` cannot be the name of a context. A name has 1 to 63 characters, no space at its start or its end, and does not begin with `-`.",
        ),
        (" staging", "cannot be the name of a context"),
        ("staging", "The name `staging` is in use."),
        // Names are unique without regard to case.
        ("STAGING", "The name `STAGING` is in use."),
    ] {
        let third = MockDeployment::start();
        third.set_manifest(manifest());
        let mut person = Person::away();
        let add = ContextCommand::Add {
            target: third.base_url.clone(),
            name: Some(name.to_owned()),
            use_it: false,
        };
        assert_eq!(world.context(add, &mut person, &machine), Exit::Usage);
        assert!(person.warned[0].contains(reason), "{:?}", person.warned);
    }
    // An address with no Archestra is refused: nothing is added.
    let mut person = Person::away();
    let nothing_there = MockDeployment::start();
    let add = ContextCommand::Add {
        target: nothing_there.base_url.clone(),
        name: None,
        use_it: false,
    };
    assert_eq!(world.context(add, &mut person, &machine), Exit::Failed);
    assert_eq!(world.contexts().contexts.len(), 2);

    // A rename changes only the name.
    let mut person = Person::away();
    let rename = ContextCommand::Rename {
        name: "staging".to_owned(),
        new_name: "stage".to_owned(),
    };
    assert_eq!(world.context(rename, &mut person, &machine), Exit::Done);
    assert_eq!(person.said, ["Renamed the context `staging` to `stage`."]);
    assert_eq!(
        world.summary()[1],
        ("stage".to_owned(), other.base_url.clone(), false)
    );

    // A name may have capitals and spaces, and a rename may change only the
    // case. Another context's name in another case is refused.
    for (name, new_name) in [("stage", "My company"), ("my company", "My Company")] {
        let mut person = Person::away();
        let rename = ContextCommand::Rename {
            name: name.to_owned(),
            new_name: new_name.to_owned(),
        };
        assert_eq!(world.context(rename, &mut person, &machine), Exit::Done);
        assert_eq!(world.summary()[1].0, new_name);
    }
    let first = world.summary()[0].0.clone();
    let mut person = Person::away();
    let rename = ContextCommand::Rename {
        name: first,
        new_name: "MY COMPANY".to_owned(),
    };
    assert_eq!(world.context(rename, &mut person, &machine), Exit::Usage);
    assert_eq!(
        person.warned,
        ["The name `MY COMPANY` is in use. Choose another one."]
    );

    // `--context` still finds the renamed context under what it was before:
    // its host with the port, its default name, and its name in any case.
    let host = other.base_url.trim_start_matches("http://").to_owned();
    for value in [host.clone(), second.clone(), "my company".to_owned()] {
        let named = ConnectArgs {
            context: Some(value.clone()),
            ..ConnectArgs::default()
        };
        assert_eq!(
            world.listed_deployment(named, &machine),
            Some(other.base_url.clone()),
            "{value}"
        );
    }
    // `--host`, the option of the Connect page's command, finds it by its
    // host under the name that the person gave it; a name is no host.
    let by_host = ConnectArgs {
        host: Some(host.clone()),
        ..ConnectArgs::default()
    };
    assert_eq!(
        world.listed_deployment(by_host, &machine),
        Some(other.base_url.clone())
    );
    let by_name = ConnectArgs {
        host: Some("my company".to_owned()),
        ..ConnectArgs::default()
    };
    assert_eq!(world.listed_deployment(by_name, &machine), None);
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context(&host), &mut person, &machine),
        Exit::Done
    );
    assert_eq!(
        person.said.last().map(String::as_str),
        Some(
            format!(
                "Connected to `My Company` (`{}`). Commands use it from now on.",
                other.base_url
            )
            .as_str()
        )
    );
}

/// A removal changes nothing but the context that it removes. One that
/// is not connected goes, and the connected one stays as it is. The
/// connected one goes with its apps, and no other context takes its
/// place: none is the current one until the person names one.
#[test]
fn a_removal_changes_no_other_context_and_connects_none() {
    let world = World::new().connected();
    let first = context_name(&world.mock.base_url);
    let other = second_deployment();
    let machine = Machine::default();
    let add = || ContextCommand::Add {
        target: other.base_url.clone(),
        name: Some("staging".to_owned()),
        use_it: false,
    };
    let remove = |name: &str| ContextCommand::Remove {
        name: name.to_owned(),
    };
    let connected = || {
        archestra_cli::connect::receipt::load(&world.home(), "claude-code")
            .expect("receipts")
            .is_some()
    };
    let mut person = Person::away();
    assert_eq!(world.context(add(), &mut person, &machine), Exit::Done);

    // One that is not connected: it goes, and the connected one is the
    // current one as before, with its app.
    let mut person = Person::away();
    assert_eq!(
        world.context(remove("staging"), &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.said, ["Removed the context `staging`."]);
    assert_eq!(
        world.summary(),
        [(first.clone(), world.mock.base_url.clone(), true)]
    );
    assert!(connected());
    assert!(world.mock.revokes().is_empty());

    // The connected one of several: its app is disconnected for good, it
    // goes with the stored icons of its deployment, and the other one is
    // not switched to.
    let mut person = Person::away();
    assert_eq!(world.context(add(), &mut person, &machine), Exit::Done);
    let folder = world
        .contexts()
        .by_name(&first)
        .expect("the first context")
        .folder(&world.home());
    std::fs::create_dir_all(&folder).expect("the folder of the context");
    for file in ["icon.ico", "icon-dark.ico", "icon.png"] {
        std::fs::write(folder.join(file), b"an icon").expect("an icon");
    }
    let mut person = Person::away();
    assert_eq!(
        world.context(remove(&first), &mut person, &machine),
        Exit::Done
    );
    assert!(!folder.exists(), "the folder of the context with its icons");
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert!(
        person.said.contains(&"Claude Code".to_owned()),
        "{:?}",
        person.said
    );
    assert_eq!(
        person.said.last().map(String::as_str),
        Some(format!("Removed the context `{first}`.").as_str())
    );
    assert_eq!(world.mock.revokes().len(), 1);
    assert!(!connected());
    assert_eq!(
        world.summary(),
        [("staging".to_owned(), other.base_url.clone(), false)]
    );
    assert!(other.starts().is_empty(), "nothing asked the other one");

    // No context is the current one: a command that needs it says so, and
    // names the contexts.
    let mut person = Person::away();
    let disconnect = ContextCommand::Disconnect { name: None };
    assert_eq!(
        world.context(disconnect, &mut person, &machine),
        Exit::Usage
    );
    assert_eq!(
        person.warned,
        [
            "No context is the one that commands use. Run `archestra context use` with the name of one.\nThe contexts are: staging."
        ]
    );
    // The person names it.
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context("staging"), &mut person, &machine),
        Exit::Done
    );
    assert_eq!(
        world.summary(),
        [("staging".to_owned(), other.base_url.clone(), true)]
    );
    // The last one goes too, and with it the file.
    let mut person = Person::away();
    assert_eq!(
        world.context(remove("staging"), &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.said, ["Removed the context `staging`."]);
    assert!(!layout::contexts_path(&world.home()).exists());
    assert!(!layout::contexts_dir(&world.home()).exists());
    // No context: the list says how to get one.
    let mut person = Person::away();
    let list = ContextCommand::List { json: false };
    assert_eq!(world.context(list, &mut person, &machine), Exit::Done);
    assert_eq!(person.text(), contexts::NO_CONTEXT);
}

/// A context of the mock control plane, linked: its MCP bridge config file
/// has the device key.
fn linked_context(home: &Path, mock: &MockControlPlane, name: &str) -> String {
    let mut contexts = match contexts::load(home) {
        Loaded::Ready(contexts) => contexts,
        other => panic!("{other:?}"),
    };
    let id = contexts.add(&mock.base_url, Some(name));
    let context = contexts.by_id_mut(&id).expect("context");
    context.bridge_config = Some(context.new_bridge_config());
    let config = context.bridge_config_path(home).expect("config path");
    std::fs::create_dir_all(config.parent().expect("folder")).expect("folder");
    Config::new(mock.control_plane_config())
        .save(&config)
        .expect("config");
    if contexts.current.is_none() {
        contexts.current = Some(id.clone());
    }
    contexts::save(home, &contexts).expect("save");
    id
}

/// `archestra bridge start` with no address: the current context, linked
/// at its first start with the sign-in that `--url` of its address does.
#[tokio::test]
async fn bridge_start_with_no_address_links_the_current_context() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("home");
    let home = home.path();
    let bridge = BridgeRecorder::default();

    // No context: nothing to link to.
    let none = context_commands::bridge_target(home, None).expect_err("no context");
    assert!(matches!(none, ContextError::NoContext));

    let mut contexts = Contexts::empty();
    let id = contexts.add(&mock.base_url, Some("lab"));
    contexts.current = Some(id.clone());
    contexts::save(home, &contexts).expect("save");

    // The first link of a computer: the config file of before contexts.
    let target = context_commands::bridge_target(home, None).expect("target");
    let config = layout::bridge_config_path(home);
    assert_eq!(target.config_path, config);
    assert_eq!(target.url.as_deref(), Some(mock.base_url.as_str()));
    let prepared = archestra_cli::bridge::prepare(&archestra_cli::bridge::StartOptions {
        url: target.url.clone(),
        config_path: target.config_path.clone(),
        open_browser: false,
        setup_code: None,
    })
    .await
    .expect("signed in");
    assert_eq!(prepared.config.control_plane.base_url, mock.base_url);
    assert!(
        context_commands::bridge_started(home, target, &bridge, true)
            .expect("saved")
            .is_none()
    );
    assert_eq!(contexts::current_bridge_config(home), Some(config.clone()));
    assert!(bridge.calls().is_empty());

    // The next start uses the link: no sign-in.
    let target = context_commands::bridge_target(home, None).expect("target");
    assert_eq!(target.config_path, config);
    assert_eq!(target.url, None);
}

#[tokio::test]
async fn removing_a_linked_context_unlinks_this_device() {
    let mock = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("home");
    let id = linked_context(home.path(), &mock, "lab");
    let folder = layout::contexts_dir(home.path()).join(&id);
    std::fs::write(folder.join("state.json"), "{}").expect("state");

    let removed = contexts::remove(home.path(), "lab").await.expect("removed");
    assert_eq!(
        removed.device,
        Some(archestra_cli::bridge::remove::DeviceRemoval::Removed)
    );
    assert_eq!(mock.device_removals(), 1);
    // Its config file is gone: `archestra` in the background stops its MCP
    // bridge, and stays in the start at login.
    assert!(!folder.exists());
    assert!(!layout::contexts_path(home.path()).exists());
}

#[tokio::test]
async fn uninstall_unlinks_every_linked_context() {
    let first = MockControlPlane::start().await;
    let second = MockControlPlane::start().await;
    let home = tempfile::tempdir().expect("home");
    let id = linked_context(home.path(), &first, "first");
    linked_context(home.path(), &second, "second");
    second.fail_device_removal(axum::http::StatusCode::SERVICE_UNAVAILABLE);
    // The stored icon of a deployment goes with the folder of its context.
    let icon = layout::contexts_dir(home.path()).join(&id).join("icon.ico");
    std::fs::write(&icon, b"an icon").expect("an icon");

    let unlinked = contexts::unlink_all(home.path()).await.expect("unlinked");
    let shown: Vec<(&str, bool)> = unlinked
        .iter()
        .map(|unlinked| {
            (
                unlinked.shown.as_str(),
                unlinked.removal == archestra_cli::bridge::remove::DeviceRemoval::Removed,
            )
        })
        .collect();
    assert_eq!(shown, [("first", true), ("second", false)]);
    assert_eq!(first.device_removals(), 1);
    assert!(!layout::contexts_path(home.path()).exists());
    assert!(!icon.exists());
    assert!(!layout::contexts_dir(home.path()).exists());
    assert!(!layout::bridge_dir(home.path()).exists());
}

#[test]
fn bridge_start_with_the_address_of_another_archestra_switches_to_it() {
    let world = World::new().connected();
    let home = world.home();
    let other = second_deployment();
    let bridge = BridgeRecorder::default();
    bridge.running.set(true);

    // With no address and a current context that is not linked: it is
    // linked now, as with its address.
    let target = context_commands::bridge_target(&home, None).expect("target");
    // The first link of a computer: the config file of before contexts.
    assert_eq!(target.config_path, layout::bridge_config_path(&home));
    assert_eq!(target.url.as_deref(), Some(world.mock.base_url.as_str()));

    // The address of the current context: its link, and no switch.
    let target =
        context_commands::bridge_target(&home, Some(&world.mock.base_url)).expect("target");
    let config = target.config_path.clone();
    Config::new(archestra_cli::bridge::config::ControlPlaneConfig {
        base_url: world.mock.base_url.clone(),
        tunnel_id: "tunnel_abc".to_owned(),
        api_key: "archestra_dev_key".to_owned(),
    })
    .save(&config)
    .expect("signed in");
    assert!(
        context_commands::bridge_started(&home, target, &bridge, true)
            .expect("saved")
            .is_none()
    );
    assert_eq!(contexts::current_bridge_config(&home), Some(config.clone()));

    // Another address: a new context, linked, and the current one once
    // the sign-in is done.
    let target = context_commands::bridge_target(&home, Some(&other.base_url)).expect("target");
    let other_config = target.config_path.clone();
    assert_ne!(other_config, config);
    // Nothing is saved before the sign-in.
    assert_eq!(world.contexts().contexts.len(), 1);
    Config::new(archestra_cli::bridge::config::ControlPlaneConfig {
        base_url: other.base_url.clone(),
        tunnel_id: "tunnel_def".to_owned(),
        api_key: "archestra_dev_key".to_owned(),
    })
    .save(&other_config)
    .expect("signed in");
    let switched = context_commands::bridge_started(&home, target, &bridge, true)
        .expect("saved")
        .expect("switched");
    let second = context_name(&other.base_url);
    assert_eq!(
        context_commands::bridge_switched_line(&switched),
        format!("Switched to the context `{second}`.")
    );
    assert_eq!(
        contexts::current_bridge_config(&home),
        Some(other_config.clone())
    );
    // The first one keeps that its MCP bridge ran; the start then starts
    // the new one itself, and `archestra` in the background stops the old.
    assert!(bridge.calls().is_empty());
    let first = world.contexts().contexts[0].clone();
    assert!(first.bridge_was_running);

    // An address archestra cannot use is refused before anything.
    let refused = context_commands::bridge_target(&home, Some("http://archestra.example.com"));
    assert!(matches!(refused, Err(ContextError::Address(_))));
}

#[test]
fn context_use_moves_the_mcp_bridge() {
    let world = World::new();
    let home = world.home();
    let other = second_deployment();
    // Two linked contexts and one with no link.
    let mut contexts = Contexts::empty();
    let mut link = |base_url: &str, name: &str| {
        let id = contexts.add(base_url, Some(name));
        let context = contexts.by_id_mut(&id).expect("context");
        context.bridge_config = Some(context.new_bridge_config());
        let config = context.bridge_config_path(&home).expect("path");
        std::fs::create_dir_all(config.parent().expect("folder")).expect("folder");
        std::fs::write(&config, "controlPlane: {}\n").expect("config");
        id
    };
    let a = link(&world.mock.base_url, "a");
    let b = link(&other.base_url, "b");
    contexts.add("https://unlinked.example.com", Some("c"));
    contexts.current = Some(a.clone());
    contexts::save(&home, &contexts).expect("save");
    let machine = Machine::default();
    machine.bridge.running.set(true);
    machine.bridge.at_login.set(true);

    // To b: a keeps that its MCP bridge ran; b is linked, so its MCP bridge
    // starts with the connect. The start at login is not the matter of a
    // switch: `archestra` in the background stays there.
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context("b"), &mut person, &machine),
        Exit::Done
    );
    let b_config = format!(".archestra/contexts/{b}/mcp-bridge.yaml");
    assert_eq!(machine.bridge.calls(), [format!("start {b_config}")]);
    let saved = world.contexts();
    let left = saved.by_id(&a).expect("a");
    assert!(left.bridge_was_running);
    assert_eq!(saved.current.as_deref(), Some(b.as_str()));

    // Back to a: the MCP bridge of a starts.
    machine.bridge.calls.borrow_mut().clear();
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context("a"), &mut person, &machine),
        Exit::Done
    );
    let a_config = format!(".archestra/contexts/{a}/mcp-bridge.yaml");
    assert_eq!(machine.bridge.calls(), [format!("start {a_config}")]);

    // A disconnect of a: it keeps that its MCP bridge ran, and the connect
    // starts it again.
    machine.bridge.calls.borrow_mut().clear();
    let mut person = Person::away();
    let disconnect = ContextCommand::Disconnect { name: None };
    assert_eq!(world.context(disconnect, &mut person, &machine), Exit::Done);
    assert!(machine.bridge.calls().is_empty());
    let saved = world.contexts();
    let left = saved.by_id(&a).expect("a");
    assert!(left.bridge_was_running);
    assert!(saved.disconnected && saved.current.as_deref() == Some(a.as_str()));
    machine.bridge.calls.borrow_mut().clear();
    let mut person = Person::away();
    let connect = ContextCommand::Connect { name: None };
    assert_eq!(world.context(connect, &mut person, &machine), Exit::Done);
    assert_eq!(machine.bridge.calls(), [format!("start {a_config}")]);
    assert!(!world.contexts().disconnected);

    // To c, which is not linked: `archestra` in the background stops the
    // MCP bridge, and the line says how to link it.
    machine.bridge.calls.borrow_mut().clear();
    let mut person = Person::away();
    assert_eq!(
        world.context(use_context("c"), &mut person, &machine),
        Exit::Done
    );
    assert!(machine.bridge.calls().is_empty());
    assert_eq!(
        person.said.last().map(String::as_str),
        Some(
            "The MCP bridge is not linked to `c`, so it is stopped. `archestra bridge start` links it."
        )
    );
}

#[test]
fn a_bridge_start_by_the_person_connects_its_deployment() {
    let world = World::new();
    let home = world.home();
    let mut contexts = Contexts::empty();
    let id = contexts.add(&world.mock.base_url, Some("a"));
    let context = contexts.by_id_mut(&id).expect("context");
    context.bridge_config = Some(context.new_bridge_config());
    let config = context.bridge_config_path(&home).expect("path");
    std::fs::create_dir_all(config.parent().expect("folder")).expect("folder");
    std::fs::write(&config, "controlPlane: {}\n").expect("config");
    contexts.current = Some(id);
    contexts.disconnected = true;
    contexts::save(&home, &contexts).expect("save");
    let bridge = BridgeRecorder::default();
    assert_eq!(contexts::disconnected_current(&home).as_deref(), Some("a"));

    // The OS starts a bridge that was left in the start at login: the
    // deployment stays disconnected.
    let target = context_commands::bridge_target(&home, None).expect("target");
    assert!(
        context_commands::bridge_started(&home, target, &bridge, false)
            .expect("saved")
            .is_none()
    );
    assert!(world.contexts().disconnected);

    // The person starts it: the MCP bridge runs only with the connected
    // deployment, so the start connects it.
    let target = context_commands::bridge_target(&home, None).expect("target");
    assert!(
        context_commands::bridge_started(&home, target, &bridge, true)
            .expect("saved")
            .is_none()
    );
    assert!(!world.contexts().disconnected);
    assert_eq!(contexts::disconnected_current(&home), None);

    // The same with the address of the deployment.
    let mut contexts = world.contexts();
    contexts.disconnected = true;
    contexts::save(&home, &contexts).expect("save");
    let target =
        context_commands::bridge_target(&home, Some(&world.mock.base_url)).expect("target");
    assert!(
        context_commands::bridge_started(&home, target, &bridge, true)
            .expect("saved")
            .is_none()
    );
    assert!(!world.contexts().disconnected);
    // This start starts the bridge itself: nothing else moved.
    assert!(bridge.calls().is_empty());
}

#[test]
fn a_file_of_a_newer_program_is_left_alone_and_url_still_works() {
    let world = World::new();
    let path = layout::contexts_path(&world.home());
    let newer = r#"{"format": 2, "contexts": "of a newer program"}"#;
    std::fs::write(&path, newer).expect("write");
    let machine = Machine::default();

    let mut person = Person::away();
    let list = ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(list, &mut person, &machine), Exit::Failed);
    assert_eq!(person.warned, [contexts::NEWER_FILE]);
    // `--url` works for the run, and saves nothing.
    let mut person = Person::away();
    let args = world.args(ConnectArgs {
        yes: true,
        ..named("claude-code")
    });
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    assert_eq!(std::fs::read_to_string(&path).expect("read"), newer);
    let mut person = Person::away();
    let add = ContextCommand::Add {
        target: world.mock.base_url.clone(),
        name: None,
        use_it: false,
    };
    assert_eq!(world.context(add, &mut person, &machine), Exit::Failed);
    assert_eq!(person.warned, [contexts::NEWER_FILE]);
    assert_eq!(std::fs::read_to_string(&path).expect("read"), newer);
}

/// No text a person sees names a command with an address: a connect, one
/// that is refused for want of a context, and the list with none.
#[test]
fn no_shown_text_carries_an_address_option() {
    let world = World::new();
    let machine = Machine::default();
    let mut texts = Vec::new();
    let mut keep = |person: &Person| {
        texts.extend(person.said.iter().cloned());
        texts.extend(person.warned.iter().cloned());
        texts.extend(person.questions.iter().cloned());
    };

    let mut person = Person::default();
    assert_eq!(
        world.connect(ConnectArgs::default(), &mut person, &machine),
        Exit::Usage
    );
    keep(&person);
    let mut person = Person::away();
    let list = ContextCommand::List { json: false };
    assert_eq!(world.context(list, &mut person, &machine), Exit::Done);
    keep(&person);
    let mut person = Person::default();
    assert_eq!(
        world.connect(world.args(named("claude-code")), &mut person, &machine),
        Exit::Done
    );
    keep(&person);
    let second = second_deployment();
    let mut person = Person::away();
    let args = ConnectArgs {
        url: Some(second.base_url.clone()),
        yes: true,
        ..named("claude-code")
    };
    assert_eq!(world.connect(args, &mut person, &machine), Exit::Done);
    keep(&person);
    let mut person = Person::away();
    assert_eq!(
        world.context(ContextCommand::Show, &mut person, &machine),
        Exit::Done
    );
    keep(&person);

    assert!(texts.len() > 10, "{texts:?}");
    for text in &texts {
        assert!(!text.contains("--url"), "{text}");
    }
}

// ---- The context file of a download ---------------------------------------

/// A folder with the program of a download and its context file.
pub(super) struct Download {
    pub(super) folder: tempfile::TempDir,
}

impl Download {
    pub(super) fn new() -> Self {
        Self {
            folder: tempfile::tempdir().expect("download folder"),
        }
    }

    /// Writes a context file, `seconds_ago` old.
    fn file(&self, name: &str, text: &str, seconds_ago: u64) -> PathBuf {
        let path = self.folder.path().join(name);
        std::fs::write(&path, text).expect("write");
        let file = std::fs::File::options()
            .write(true)
            .open(&path)
            .expect("open");
        file.set_modified(
            std::time::SystemTime::now() - std::time::Duration::from_secs(seconds_ago),
        )
        .expect("time");
        path
    }

    pub(super) fn naming(&self, base_url: &str, deployment_id: &str) -> PathBuf {
        self.file(
            "archestra-context.json",
            &context_file(base_url, deployment_id),
            0,
        )
    }

    pub(super) fn machine(&self) -> Machine {
        Machine {
            folder: Some(self.folder.path().to_owned()),
            ..Machine::default()
        }
    }
}

fn context_file(base_url: &str, deployment_id: &str) -> String {
    json!({
        "format": 1, "kind": "archestra-context", "baseUrl": base_url,
        "appName": "Archestra", "deploymentId": deployment_id,
    })
    .to_string()
}

pub(super) fn host(base_url: &str) -> &str {
    base_url.trim_start_matches("http://")
}

#[test]
fn a_download_brings_the_first_context() {
    let world = World::new();
    let download = Download::new();
    let file = download.naming(&world.mock.base_url, "deployment-1");
    let machine = download.machine();

    // A list does not take it.
    let mut person = Person::away();
    let list = ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    };
    assert_eq!(world.connect(list, &mut person, &machine), Exit::Usage);
    assert!(file.exists());

    let mut person = Person::away();
    let exit = world.connect(
        ConnectArgs {
            yes: true,
            ..named("claude-code")
        },
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(
        person.said[0],
        format!("Using the Archestra at `{}`.", host(&world.mock.base_url))
    );
    assert!(person.questions.is_empty());
    assert!(!file.exists(), "the file did its work");
    assert_eq!(
        world.summary(),
        [(
            context_name(&world.mock.base_url),
            world.mock.base_url.clone(),
            true
        )]
    );
    assert!(world.receipt().is_some());
}

#[test]
fn a_download_of_the_current_archestra_says_nothing() {
    let world = World::new().connected();
    let download = Download::new();
    let file = download.naming(&world.mock.base_url, "deployment-1");
    let mut person = Person::away();
    let exit = world.context(ContextCommand::Show, &mut person, &download.machine());
    assert_eq!(exit, Exit::Done);
    assert_eq!(person.said.len(), 1, "only the list: {:?}", person.said);
    assert!(person.warned.is_empty());
    assert!(!file.exists());
}

/// A path as the program writes it in a command to paste: in single quotes
/// when the shell needs them, as a Windows path does for its backslashes
/// (PowerShell doubles a quote inside them).
fn pasted(path: &str) -> String {
    let plain = path
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || "-_./:=@%+,".contains(c));
    if plain {
        path.to_owned()
    } else if cfg!(windows) {
        format!("'{}'", path.replace('\'', "''"))
    } else {
        format!("'{}'", path.replace('\'', "'\\''"))
    }
}

#[test]
fn a_download_of_another_archestra_asks_first() {
    let world = World::new().connected();
    let first = context_name(&world.mock.base_url);
    let other = second_deployment();
    let download = Download::new();
    let machine = download.machine();
    let question = format!(
        "This download is from the Archestra at `{}`. Commands now use `{first}` (`{}`). Use `{}` from now on?",
        host(&other.base_url),
        host(&world.mock.base_url),
        host(&other.base_url),
    );

    // No: the run goes on with the current one, and the file stays.
    let file = download.naming(&other.base_url, "deployment-2");
    let mut person = Person::default();
    person.confirms.push_back(false);
    assert_eq!(
        world.context(ContextCommand::Show, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.questions, std::slice::from_ref(&question));
    assert!(file.exists());
    assert_eq!(world.summary().len(), 1);

    // No person: a line says how to switch.
    let mut person = Person::away();
    let list = world.listed_deployment(ConnectArgs::default(), &machine);
    assert_eq!(list, Some(world.mock.base_url.clone()));
    assert_eq!(
        world.context(ContextCommand::Show, &mut person, &machine),
        Exit::Done
    );
    let path = pasted(&file.to_string_lossy());
    assert_eq!(
        person.said[0],
        format!(
            "`archestra context add {path} --use` switches to the Archestra at `{}`.",
            host(&other.base_url)
        )
    );
    assert!(file.exists());

    // Yes: it becomes a context and the current one, and the file goes.
    let mut person = Person::default();
    person.confirms.push_back(true);
    let exit = world.connect(
        ConnectArgs {
            yes: true,
            ..named("claude-code")
        },
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(person.questions[0], question);
    assert!(!file.exists());
    let second = context_name(&other.base_url);
    assert_eq!(
        world.summary(),
        [
            (first.clone(), world.mock.base_url.clone(), false),
            (second.clone(), other.base_url.clone(), true),
        ]
    );
    // The run used it: Claude Code is connected there now.
    assert_eq!(world.receipt().expect("receipt").base_url, other.base_url);

    // A download of an Archestra that is a context already: commands use
    // it from now on, with no question.
    let file = download.naming(&world.mock.base_url, "deployment-1");
    let mut person = Person::default();
    assert_eq!(
        world.context(ContextCommand::Show, &mut person, &machine),
        Exit::Done
    );
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert!(!file.exists());
    assert_eq!(
        world.summary(),
        [
            (first, world.mock.base_url.clone(), true),
            (second, other.base_url.clone(), false),
        ]
    );
}

#[test]
fn the_newest_context_file_counts() {
    let world = World::new();
    let download = Download::new();
    let older = download.file(
        "archestra-context.json",
        &context_file("https://old.example.com", "deployment-0"),
        120,
    );
    let newest = download.file(
        "archestra-context (1).json",
        &context_file(&world.mock.base_url, "deployment-1"),
        5,
    );
    let mut person = Person::away();
    assert_eq!(
        world.context(ContextCommand::Show, &mut person, &download.machine()),
        Exit::Done
    );
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert!(!newest.exists());
    assert!(older.exists());
    assert_eq!(world.summary()[0].1, world.mock.base_url);
}

#[test]
fn a_context_file_that_cannot_be_used_is_one_warning() {
    let world = World::new();
    let unanswered = MockDeployment::start();
    for (text, reason) in [
        ("{".to_owned(), "it is not a context file"),
        (
            json!({"format": 2, "kind": "archestra-context", "baseUrl": world.mock.base_url})
                .to_string(),
            "it is for a newer archestra. Run `archestra update`",
        ),
        (
            json!({"format": 1, "kind": "something-else", "baseUrl": world.mock.base_url})
                .to_string(),
            "it is not a context file",
        ),
        (
            context_file("http://archestra.example.com", "deployment-1"),
            "http://archestra.example.com is not an address archestra can use",
        ),
        (
            context_file(&world.mock.base_url, "deployment-9"),
            "is not the one that the file names",
        ),
        (
            context_file(&unanswered.base_url, "deployment-1"),
            "does not offer `archestra connect` yet",
        ),
    ] {
        let download = Download::new();
        let file = download.file("archestra-context.json", &text, 0);
        let mut person = Person::default();
        let exit = world.connect(
            ConnectArgs {
                yes: true,
                ..named("claude-code")
            },
            &mut person,
            &download.machine(),
        );
        // The run goes on as if the file were not there: no context.
        assert_eq!(exit, Exit::Usage, "{text}");
        let warning = format!("archestra did not use {}: ", file.display());
        assert_eq!(person.warned.len(), 2, "{text}: {:?}", person.warned);
        assert!(
            person.warned[0].starts_with(&warning) && person.warned[0].contains(reason),
            "{text}: {:?}",
            person.warned
        );
        assert_eq!(person.warned[1], contexts::NO_CONTEXT);
        assert!(person.questions.is_empty());
        assert!(file.exists(), "{text}");
        assert!(!layout::contexts_path(&world.home()).exists(), "{text}");
    }
}

#[test]
fn context_add_takes_a_context_file_by_hand() {
    let world = World::new().connected();
    let other = second_deployment();
    let download = Download::new();
    let file = download.naming(&other.base_url, "deployment-2");
    let mut person = Person::away();
    let add = ContextCommand::Add {
        target: file.to_string_lossy().into_owned(),
        name: None,
        use_it: true,
    };
    // The machine has no folder: the file is found by its path only.
    assert_eq!(
        world.context(add, &mut person, &Machine::default()),
        Exit::Done
    );
    let second = context_name(&other.base_url);
    assert_eq!(person.said[0], format!("Added the context `{second}`."));
    // `--use` switches as `context use` does: the app of the first comes
    // off.
    assert!(
        person
            .said
            .last()
            .is_some_and(|line| line.starts_with(&format!("Connected to `{second}`"))),
        "{:?}",
        person.said
    );
    assert!(world.receipt().is_none());
    assert!(!file.exists());
    assert!(world.summary()[1].2);
}

#[test]
fn a_profile_adds_its_deployment_while_it_does_not_answer() {
    let world = World::new().connected();
    // Nothing listens on port 1.
    let address = "http://127.0.0.1:1";
    let download = Download::new();
    let file = download.naming(address, "deployment-2");
    let mut person = Person::away();
    let add = ContextCommand::Add {
        target: file.to_string_lossy().into_owned(),
        name: None,
        use_it: false,
    };
    assert_eq!(
        world.context(add, &mut person, &Machine::default()),
        Exit::Done,
        "{:?}",
        person.warned
    );
    let name = context_name(address);
    assert_eq!(person.said, [format!("Added the context `{name}`.")]);
    assert_eq!(person.warned.len(), 1, "{:?}", person.warned);
    assert!(
        person.warned[0].starts_with("It did not answer now (")
            && person.warned[0].ends_with("). It is checked when you connect it."),
        "{:?}",
        person.warned
    );
    // What the profile says, and the connected one stays the current one.
    let contexts = world.contexts();
    let added = contexts.by_address(address).expect("the context");
    assert_eq!(added.deployment_id.as_deref(), Some("deployment-2"));
    assert_eq!(added.app_name.as_deref(), Some("Archestra"));
    assert!(added.unanswered);
    assert!(!world.summary()[1].2);
    assert!(!file.exists());

    // On a computer with no context it is not the current one either: its
    // release line is not known, and a switch to it checks it first.
    let world = World::new();
    let download = Download::new();
    let file = download.naming(address, "deployment-2");
    let mut person = Person::away();
    let add = ContextCommand::Add {
        target: file.to_string_lossy().into_owned(),
        name: None,
        use_it: false,
    };
    assert_eq!(
        world.context(add, &mut person, &Machine::default()),
        Exit::Done
    );
    assert_eq!(world.summary(), [(name, address.to_owned(), false)]);
}

#[test]
fn a_profile_of_an_archestra_that_answers_and_cannot_be_used_is_refused() {
    let world = World::new().connected();
    let other = MockDeployment::start();
    other.set_no_manifest(false);
    let download = Download::new();
    let file = download.naming(&other.base_url, "deployment-2");
    let mut person = Person::away();
    let add = ContextCommand::Add {
        target: file.to_string_lossy().into_owned(),
        name: None,
        use_it: false,
    };
    assert_ne!(
        world.context(add, &mut person, &Machine::default()),
        Exit::Done
    );
    assert_eq!(world.summary().len(), 1, "nothing was added");
}

#[test]
fn a_host_added_without_an_answer_connects_only_to_the_deployment_of_its_profile() {
    let world = World::new();
    let name = context_name(&world.mock.base_url);
    // What an add of a profile that names `deployment-9` leaves while its
    // address does not answer. Now `deployment-1` answers there.
    let mut contexts = Contexts::empty();
    let id = contexts.add(&world.mock.base_url, None);
    let context = contexts.by_id_mut(&id).expect("the context");
    context.deployment_id = Some("deployment-9".to_owned());
    context.unanswered = true;
    contexts::save(&world.home(), &contexts).expect("save");
    let use_it = || ContextCommand::Use { name: name.clone() };

    let mut person = Person::away();
    assert_ne!(
        world.context(use_it(), &mut person, &Machine::default()),
        Exit::Done
    );
    assert!(
        person.warned.iter().any(|line| line.contains(&format!(
            "is not the one that the profile of `{name}` names. Nothing was changed."
        ))),
        "{:?}",
        person.warned
    );
    assert_eq!(
        world.summary(),
        [(name.clone(), world.mock.base_url.clone(), false)]
    );

    // The profile of the deployment that answers: connected, and checked.
    let mut contexts = world.contexts();
    contexts.by_id_mut(&id).expect("the context").deployment_id = Some("deployment-1".to_owned());
    contexts::save(&world.home(), &contexts).expect("save");
    let mut person = Person::away();
    assert_eq!(
        world.context(use_it(), &mut person, &Machine::default()),
        Exit::Done,
        "{:?}",
        person.warned
    );
    let contexts = world.contexts();
    assert_eq!(contexts.current.as_deref(), Some(id.as_str()));
    assert!(!contexts.by_id(&id).expect("the context").unanswered);
}

/// The program of a download, with its context file beside it, run as a
/// person runs it: the first run uses that Archestra with no address.
#[cfg(unix)]
#[test]
fn the_real_program_takes_the_context_file_beside_it() {
    use std::process::{Command, Stdio};

    let world = World::new();
    let home = world.home();
    let download = Download::new();
    let program = download.folder.path().join("archestra");
    std::fs::copy(env!("CARGO_BIN_EXE_archestra"), &program).expect("copy the program");
    let file = download.naming(&world.mock.base_url, "deployment-1");
    let path = world
        .computer
        .env(false)
        .var("PATH")
        .expect("PATH")
        .to_owned();
    let run = |args: &[&str]| {
        let output = Command::new(&program)
            .args(args)
            .env_clear()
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

    let (code, out, err) = run(&["connect", "claude-code", "--yes", "--no-open"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    assert!(
        out.starts_with(&format!(
            "Using the Archestra at `{}`.",
            host(&world.mock.base_url)
        )),
        "{out}"
    );
    assert!(out.contains("  Claude Code   connected"), "{out}");
    assert!(!file.exists());
    assert!(!format!("{out}{err}").contains("--url"), "{out}\n{err}");
    let (code, out, err) = run(&["context", "list"]);
    assert_eq!(code, Some(0), "{err}");
    assert_eq!(
        out.trim_end(),
        format!(
            "  * {}   {}   connected      Claude Code",
            context_name(&world.mock.base_url),
            world.mock.base_url
        )
    );
    let (code, _, err) = run(&["disconnect", "--yes"]);
    assert_eq!(code, Some(0), "{err}");
}

/// `archestra install --url`: the install adds that Archestra as a context,
/// so the `archestra connect --host` command of its Connect page finds it.
/// The first context is the current one; a second does not switch.
#[test]
fn install_adds_the_archestra_of_its_url_as_a_context() {
    use archestra_cli::install::{add_context, added_line};

    let home = tempfile::tempdir().expect("home");
    let first = MockDeployment::start();
    first.set_manifest(manifest());
    let added = add_context(home.path(), &first.base_url).expect("added");
    assert!(added.current && !added.already, "{added:?}");
    assert_eq!(added.base_url, first.base_url);
    assert_eq!(
        added_line(&added),
        Some(format!(
            "Added the context `{}`. Commands now use it.",
            added.name
        ))
    );

    // The same install again changes nothing, and says nothing of it.
    let again = add_context(home.path(), &format!("{}/connection", first.base_url)).expect("again");
    assert!(again.already && again.current, "{again:?}");
    assert_eq!(added_line(&again), None);

    // Another Archestra is added, and the current one stays.
    let other = second_deployment();
    let second = add_context(home.path(), &other.base_url).expect("second");
    assert!(!second.current && !second.already, "{second:?}");
    assert_eq!(
        added_line(&second),
        Some(format!("Added the context `{}`.", second.name))
    );
    match contexts::load(home.path()) {
        Loaded::Ready(contexts) => {
            assert_eq!(contexts.contexts.len(), 2);
            assert_eq!(
                contexts.current().map(|context| context.base_url.as_str()),
                Some(first.base_url.as_str())
            );
        }
        other => panic!("contexts: {other:?}"),
    }
}

/// An address with no Archestra is no context: the install says how to add
/// it later, and adds nothing.
#[test]
fn install_says_how_to_add_a_context_that_it_could_not_add() {
    use archestra_cli::install::{add_context, not_added_line};

    let home = tempfile::tempdir().expect("home");
    let gone = MockDeployment::start();
    gone.set_no_manifest(true);
    let error = add_context(home.path(), &gone.base_url).expect_err("no manifest");
    let line = not_added_line(&gone.base_url, &error);
    assert!(
        line.starts_with(&format!(
            "archestra: cannot add the context of {} (",
            gone.base_url
        )),
        "{line}"
    );
    assert!(
        line.ends_with(&format!(
            "To add it, run in a new terminal: archestra context add {}",
            gone.base_url
        )),
        "{line}"
    );
    assert!(!home.path().join(".archestra/contexts.json").exists());

    // A contexts file that stops `context add` too: no command to retry.
    let line = not_added_line(&gone.base_url, &ContextError::Newer);
    assert!(!line.contains("context add"), "{line}");
    assert!(
        line.starts_with(&format!(
            "archestra: cannot add the context of {}. ",
            gone.base_url
        )),
        "{line}"
    );
}
