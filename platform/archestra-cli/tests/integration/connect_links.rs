//! `archestra://` links with the commands: a link of a context connects
//! with it and leaves the current one as it is, a new address is added only
//! after a yes, a disconnect asks first, and a run with no person names the
//! command to run by hand.

use archestra_cli::connect::commands::PRESS_CONNECT;
use archestra_cli::contexts::{Contexts, Loaded};
use archestra_cli::layout;
use archestra_cli::links::commands::{self as link_commands, PRESS_ENTER};
use archestra_cli::links::register::Registered;

use super::contexts_of_the_computer::second_deployment;
use super::*;

impl World {
    /// Runs `archestra link [--from-os] <link>` as the command line does.
    fn link(&self, link: &str, from_os: bool, person: &mut Person, machine: &Machine) -> Exit {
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
        link_commands::run(link, from_os, &mut host)
    }

    /// The contexts, with `(name, address)` of each and the current one.
    fn known(&self) -> (Vec<(String, String)>, Option<String>) {
        let contexts = match contexts::load(&self.computer.home()) {
            Loaded::Ready(contexts) => contexts,
            other => panic!("contexts: {other:?}"),
        };
        let current = contexts.current().map(|context| context.name.clone());
        let known = contexts
            .contexts
            .iter()
            .map(|context| (context.name.clone(), context.base_url.clone()))
            .collect();
        (known, current)
    }

    /// Contexts as a test names them: `(name, address)`, the first current.
    fn with_contexts(&self, contexts: &[(&str, &str)]) {
        let mut stored = Contexts::empty();
        for (name, address) in contexts {
            stored.add(address, Some(name));
        }
        stored.current = stored.contexts.first().map(|context| context.id.clone());
        contexts::save(&self.computer.home(), &stored).expect("save");
    }
}

/// The link of the Connect page for an address, encoded as the page does.
fn connect_link(base_url: &str, app: Option<&str>) -> String {
    let encoded = base_url.replace(':', "%3A").replace('/', "%2F");
    match app {
        Some(app) => format!("archestra://connect?url={encoded}&app={app}"),
        None => format!("archestra://connect?url={encoded}"),
    }
}

const DISCONNECT_LINK: &str = "archestra://disconnect?app=claude-code";

#[test]
fn a_link_of_a_context_connects_with_it_and_makes_it_the_connected_one() {
    let world = World::new();
    world.with_contexts(&[
        ("main", "https://main.example.com"),
        ("lab", &world.mock.base_url),
    ]);
    let (mut person, machine) = (Person::default(), Machine::default());
    let link = connect_link(&world.mock.base_url, Some("claude-code"));

    let exit = world.link(&link, false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    // No question, of the link or of the connect: the approval in the
    // browser is the consent.
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(machine.opened.borrow().len(), 1);
    let receipt = world.receipt().expect("connected");
    assert_eq!(receipt.base_url, world.mock.base_url);
    // One deployment is connected at a time: the one of the link.
    assert_eq!(world.known().1.as_deref(), Some("lab"));
}

#[test]
fn a_link_of_a_new_address_asks_only_when_the_computer_knows_another_archestra() {
    let world = World::new();
    let machine = Machine::default();
    let link = connect_link(&world.mock.base_url, Some("claude-code"));

    // The first Archestra of this computer: no question. It is the current
    // context, and the run connects.
    let mut person = Person::default();
    let exit = world.link(&link, false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    let name = context_name(&world.mock.base_url);
    assert!(person.has_line(&format!("Added the context `{name}`.")));
    assert_eq!(
        world.known(),
        (
            vec![(name.clone(), world.mock.base_url.clone())],
            Some(name.clone())
        )
    );
    assert!(world.receipt().is_some());

    // Another Archestra while one is known: the one question. No changes
    // nothing, and tells that Archestra nothing.
    let other = second_deployment();
    let other_host = other.base_url.trim_start_matches("http://").to_owned();
    let link = connect_link(&other.base_url, Some("claude-code"));
    let mut person = Person::default();
    person.confirms.push_back(false);
    assert_eq!(world.link(&link, false, &mut person, &machine), Exit::Done);
    assert_eq!(
        person.questions,
        [format!(
            "A page asks to connect this computer to the Archestra at `{other_host}`. Add it?"
        )]
    );
    assert!(person.has_line("Nothing was changed."));
    assert_eq!(world.known().0.len(), 1);
    assert!(other.starts().is_empty());

    // Yes: the new one is added and is the connected one, and the app
    // moves to it with no further question.
    let mut person = Person::default();
    person.confirms.push_back(true);
    let exit = world.link(&link, false, &mut person, &machine);
    assert_eq!(person.questions.len(), 1, "{:?}", person.questions);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let (known, current) = world.known();
    assert_eq!(known.len(), 2);
    assert_eq!(current, Some(context_name(&other.base_url)));
    assert_eq!(world.receipt().expect("connected").base_url, other.base_url);

    // An address whose manifest does not answer is not added.
    let mut person = Person::default();
    person.confirms.push_back(true);
    let link = connect_link("http://127.0.0.1:9", None);
    assert_eq!(
        world.link(&link, false, &mut person, &machine),
        Exit::Failed
    );
    assert_eq!(world.known().0.len(), 2);
}

#[test]
fn a_link_disconnect_asks_first() {
    let world = World::new().connected();
    let machine = Machine::default();
    let name = context_name(&world.mock.base_url);

    let mut person = Person::default();
    person.confirms.push_back(false);
    assert_eq!(
        world.link(DISCONNECT_LINK, false, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(
        person.questions,
        [format!("Disconnect `Claude Code` from `{name}`?")]
    );
    assert!(world.receipt().is_some());

    let mut person = Person::default();
    person.confirms.push_back(true);
    let exit = world.link(DISCONNECT_LINK, false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(world.receipt().is_none());
    assert_eq!(world.mock.revokes().len(), 1);

    // Nothing to disconnect: nothing to ask.
    let mut person = Person::default();
    assert_eq!(
        world.link(DISCONNECT_LINK, false, &mut person, &machine),
        Exit::Done
    );
    assert!(person.questions.is_empty());
    assert!(person.has_line(
        "Claude Code has no Archestra setup on this computer. There is nothing to remove."
    ));
}

/// `archestra://context?url=<origin>` in a terminal: a deployment that the
/// computer knows becomes the current one with no question, and another
/// one is added and used only after a yes.
#[test]
fn a_context_link_switches_and_adds_only_after_a_yes() {
    let world = World::new().connected();
    let machine = Machine::default();
    let first = context_name(&world.mock.base_url);
    let other = second_deployment();
    let second = context_name(&other.base_url);
    let link_of = |base_url: &str| {
        format!(
            "archestra://context?url={}",
            base_url.replace(':', "%3A").replace('/', "%2F")
        )
    };

    // With no person: refused, with the way that needs none.
    let mut person = Person::away();
    assert_eq!(
        world.link(&link_of(&other.base_url), true, &mut person, &machine),
        Exit::Usage
    );
    let host = other.base_url.trim_start_matches("http://");
    assert_eq!(
        person.warned,
        [format!(
            "archestra asks before it adds the deployment `{host}`, and no person is at this terminal. Download its profile on its Connect page (\"Download profile\"), then run `archestra context add <the file>`."
        )]
    );
    assert_eq!(world.known().0.len(), 1);

    // A no: nothing changes.
    let mut person = Person::default();
    person.confirms.push_back(false);
    assert_eq!(
        world.link(&link_of(&other.base_url), false, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(
        person.questions,
        [format!("Add the Archestra deployment `{host}`?")]
    );
    assert_eq!(
        world.known(),
        (
            vec![(first.clone(), world.mock.base_url.clone())],
            Some(first.clone())
        )
    );

    // A yes: added, and the current one.
    let mut person = Person::default();
    person.confirms.push_back(true);
    let exit = world.link(&link_of(&other.base_url), false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let (known, current) = world.known();
    assert_eq!(known.len(), 2);
    assert_eq!(current.as_deref(), Some(second.as_str()));

    // One that the computer knows: no question, also with no person.
    let mut person = Person::away();
    assert_eq!(
        world.link(&link_of(&world.mock.base_url), true, &mut person, &machine),
        Exit::Done
    );
    assert!(person.questions.is_empty());
    assert_eq!(world.known().1.as_deref(), Some(first.as_str()));
}

#[test]
fn with_no_person_a_link_names_the_command_to_run_by_hand() {
    let world = World::new().connected();
    let machine = Machine::default();
    let other = second_deployment();

    // A new address: asked first, so refused.
    let mut person = Person::away();
    let link = connect_link(&other.base_url, Some("claude-code"));
    assert_eq!(world.link(&link, true, &mut person, &machine), Exit::Usage);
    assert_eq!(person.warned.len(), 1);
    assert!(
        person.warned[0].ends_with("Press Connect on the Connect page of that Archestra again."),
        "{:?}",
        person.warned
    );
    assert_eq!(world.known().0.len(), 1);

    // A disconnect: asked first, so refused.
    let mut person = Person::away();
    assert_eq!(
        world.link(DISCONNECT_LINK, true, &mut person, &machine),
        Exit::Usage
    );
    assert_eq!(
        person.warned,
        [
            "archestra asks before it disconnects Claude Code, and no person is at this terminal. Run `archestra disconnect claude-code` in a terminal."
        ]
    );
    assert!(world.receipt().is_some());

    // The checklist of a context needs a person too.
    let mut person = Person::away();
    let link = connect_link(&world.mock.base_url, None);
    assert_eq!(world.link(&link, true, &mut person, &machine), Exit::Usage);
    assert_eq!(
        person.warned,
        [
            "archestra asks which apps to connect, and no person is at this terminal. Run `archestra connect` in a terminal."
        ]
    );

    // What is no link changes nothing.
    let mut person = Person::away();
    let exit = world.link(
        "archestra://open?app=claude-code",
        true,
        &mut person,
        &machine,
    );
    assert_eq!(exit, Exit::Usage);
    assert_eq!(
        person.warned,
        ["archestra cannot open this link: archestra does not know the action `open`."]
    );
}

#[test]
fn enter_does_not_add_another_archestra() {
    let world = World::new();
    let machine = Machine::default();
    let other = second_deployment();

    // With a context, Enter is a no.
    world.with_contexts(&[("main", &other.base_url)]);
    let mut person = Person::default();
    let link = connect_link(&world.mock.base_url, Some("claude-code"));
    assert_eq!(world.link(&link, false, &mut person, &machine), Exit::Done);
    assert_eq!(person.questions.len(), 1);
    assert!(person.has_line("Nothing was changed."));
    assert_eq!(world.known().0.len(), 1);

    // With none, the person pressed the button of their first Archestra a
    // moment ago: it is added with no question.
    std::fs::remove_file(layout::contexts_path(&world.computer.home())).expect("no context");
    let mut person = Person::default();
    let exit = world.link(&link, false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    let name = context_name(&world.mock.base_url);
    assert!(person.has_line(&format!("Added the context `{name}`.")));
    assert_eq!(world.known().1, Some(name));
    assert!(world.receipt().is_some());
}

#[test]
fn only_a_run_that_the_os_started_waits_for_enter() {
    let world = World::new();
    let machine = Machine::default();
    // Another Archestra is known: the link asks before it adds this one.
    world.with_contexts(&[("main", "https://main.example.com")]);
    let link = connect_link(&world.mock.base_url, None);

    let mut person = Person::default();
    person.confirms.push_back(false);
    world.link(&link, true, &mut person, &machine);
    assert_eq!(
        person.questions.last().map(String::as_str),
        Some(PRESS_ENTER)
    );

    let mut person = Person::default();
    person.confirms.push_back(false);
    world.link(&link, false, &mut person, &machine);
    assert_eq!(person.questions.len(), 1);
}

#[test]
fn a_connect_registers_the_links_and_with_no_context_says_to_press_connect() {
    let world = World::new();
    let registered = Machine {
        link_type: Some(Registered::Written),
        ..Machine::default()
    };

    // No context: the links open this program, so the page's button works.
    let mut person = Person::away();
    assert_eq!(
        world.connect(named("claude-code"), &mut person, &registered),
        Exit::Usage
    );
    assert_eq!(
        person.warned,
        [format!("{}\n{PRESS_CONNECT}", contexts::NO_CONTEXT)]
    );
    assert_eq!(registered.link_registrations.get(), 1);

    // A system with no entry: no such line.
    let mut person = Person::away();
    let machine = Machine::default();
    assert_eq!(
        world.connect(named("claude-code"), &mut person, &machine),
        Exit::Usage
    );
    assert_eq!(person.warned, [contexts::NO_CONTEXT]);

    // A list changes nothing; a run registers once.
    let mut person = Person::away();
    let list = world.args(ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    });
    assert_eq!(world.connect(list, &mut person, &registered), Exit::Done);
    assert_eq!(registered.link_registrations.get(), 1);
    let mut person = Person::away();
    let run = world.args(ConnectArgs {
        yes: true,
        ..named("claude-code")
    });
    assert_eq!(world.connect(run, &mut person, &registered), Exit::Done);
    assert_eq!(registered.link_registrations.get(), 2);
}
