//! Connect runs: the click on the Connect page that a link or a download
//! carries. The program takes the run from Archestra at once, names it at
//! the start of the approval, and goes on without it when Archestra does
//! not give it. A download with a run connects its app after the setup.

use archestra_cli::connect::Timings;
use archestra_cli::connect::commands::{
    RUN_NOT_TAKEN, SET_UP, SET_UP_IN_TRAY, SET_UP_PRESS_CONNECT, setup,
};
use archestra_cli::contexts::{Contexts, Loaded};
use archestra_cli::links::commands as link_commands;
use archestra_cli::links::{self, Link};

use super::contexts_of_the_computer::{host, second_deployment};
use super::*;

const RUN: &str = "0123456789abcdef0123456789abcdef";

/// What the deployment does to a run before the link comes.
type Refusal = fn(&MockDeployment);

/// The link of the Connect page's button.
fn link_of(base_url: &str, app: Option<&str>) -> String {
    let encoded = base_url.replace(':', "%3A").replace('/', "%2F");
    match app {
        Some(app) => format!("archestra://connect?url={encoded}&app={app}&run={RUN}"),
        None => format!("archestra://connect?url={encoded}&run={RUN}"),
    }
}

/// The address the page downloads the program from.
fn download_of(base_url: &str) -> String {
    format!("{base_url}/api/archestra-cli/windows-x86_64?run={RUN}")
}

impl World {
    /// `archestra link <link>`, typed in a terminal.
    fn follow(&self, link: &str, person: &mut Person, machine: &Machine) -> Exit {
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
        link_commands::run(link, false, &mut host)
    }

    /// `archestra setup`, with a short wait for a tray icon that takes no
    /// link.
    fn set_up_from_download(
        &self,
        by_double_click: bool,
        person: &mut Person,
        machine: &Machine,
    ) -> Exit {
        let env = self.computer.env(false);
        let progress = Recorder::default();
        let mut host = Host {
            env: &env,
            runner: &SystemRunner,
            progress: &progress,
            terminal: person,
            system: machine,
            options: Options {
                timings: Timings {
                    tray_link_wait: Duration::from_millis(300),
                    ..Timings::default()
                },
                ..Options::default()
            },
        };
        setup(by_double_click, &mut host)
    }

    /// The contexts, `(name, address)`; the first is the current one.
    fn knows(&self, contexts: &[(&str, &str)]) {
        let mut stored = Contexts::empty();
        for (name, address) in contexts {
            stored.add(address, Some(name));
        }
        stored.current = stored.contexts.first().map(|context| context.id.clone());
        contexts::save(&self.computer.home(), &stored).expect("save");
    }

    /// `(name, address)` of each context, and the current one.
    fn contexts_now(&self) -> (Vec<(String, String)>, Option<String>) {
        match contexts::load(&self.computer.home()) {
            Loaded::Ready(contexts) => (
                contexts
                    .contexts
                    .iter()
                    .map(|context| (context.name.clone(), context.base_url.clone()))
                    .collect(),
                contexts.current().map(|context| context.name.clone()),
            ),
            other => panic!("contexts: {other:?}"),
        }
    }

    /// The run the last start of an approval named.
    fn started_with(&self) -> Option<String> {
        let starts = self.mock.starts();
        let start = starts.last().expect("an approval");
        start
            .get("run")
            .map(|run| run.as_str().expect("a run").to_owned())
    }
}

#[test]
fn a_link_with_a_run_takes_it_and_names_it_at_the_start_of_the_approval() {
    let world = World::new();
    world.knows(&[("lab", &world.mock.base_url)]);
    world.mock.offer_run(RUN, "claude-code");
    let (mut person, machine) = (Person::default(), Machine::default());

    let link = link_of(&world.mock.base_url, Some("claude-code"));
    let exit = world.follow(&link, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    // Taken once; the mock gives a start a run only after its take.
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(world.started_with().as_deref(), Some(RUN));
    assert!(world.receipt().is_some());
    assert!(person.warned.is_empty(), "{:?}", person.warned);
}

#[test]
fn a_run_with_no_app_connects_the_app_it_names() {
    let world = World::new();
    world.knows(&[("lab", &world.mock.base_url)]);
    world.mock.offer_run(RUN, "claude-code");
    // Links open the program: a link came.
    let machine = Machine {
        link_type: Some(Registered::Written),
        ..Machine::default()
    };
    let mut person = Person::away();

    let exit = world.follow(&link_of(&world.mock.base_url, None), &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(world.started_with().as_deref(), Some(RUN));
    let starts = world.mock.starts();
    assert_eq!(starts[0]["clients"][0]["clientId"], json!("claude-code"));
    assert!(world.receipt().is_some());

    // Taken already: with no app to go on with, back to the page.
    let mut person = Person::away();
    let exit = world.follow(&link_of(&world.mock.base_url, None), &mut person, &machine);
    assert_eq!(exit, Exit::Done);
    assert_eq!(person.said.last().map(String::as_str), Some(RUN_NOT_TAKEN));
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert_eq!(world.mock.starts().len(), 1);
}

/// Taken by another run, expired, unknown, refused, or a deployment of
/// before: the connect of the link's app goes on without the run, and says
/// nothing of it.
#[test]
fn a_run_that_archestra_does_not_give_never_stops_the_connect() {
    let cases: [(&str, Refusal); 6] = [
        ("taken", |mock| {
            mock.offer_run(RUN, "claude-code");
            mock.give_run_away(RUN);
        }),
        ("expired", |mock| {
            mock.refuse_run(
                RUN,
                StatusCode::GONE,
                "This connect run expired. Press Connect on the page again.",
            );
        }),
        ("unknown", |_| {}),
        ("too many", |mock| {
            mock.refuse_run(RUN, StatusCode::TOO_MANY_REQUESTS, "Too many requests");
        }),
        ("refused", |mock| {
            mock.refuse_run(RUN, StatusCode::BAD_REQUEST, "Invalid request body");
        }),
        ("of before", MockDeployment::without_runs),
    ];
    for (case, refuse) in cases {
        let world = World::new();
        world.knows(&[("lab", &world.mock.base_url)]);
        refuse(&world.mock);
        let (mut person, machine) = (Person::default(), Machine::default());
        let link = link_of(&world.mock.base_url, Some("claude-code"));
        let exit = world.follow(&link, &mut person, &machine);
        assert_eq!(
            exit,
            Exit::Done,
            "{case}: {}\n{:?}",
            person.text(),
            person.warned
        );
        assert!(person.warned.is_empty(), "{case}: {:?}", person.warned);
        assert!(
            !person.text().contains("connect run"),
            "{case}: {}",
            person.text()
        );
        // The strict start of the mock refuses a run it did not give.
        assert_eq!(world.started_with(), None, "{case}");
        assert!(world.receipt().is_some(), "{case}");
    }
}

#[test]
fn a_run_for_another_app_than_the_link_names_is_refused() {
    let world = World::new();
    world.knows(&[("lab", &world.mock.base_url)]);
    world.mock.offer_run(RUN, "cursor");
    let (mut person, machine) = (Person::default(), Machine::default());

    let link = link_of(&world.mock.base_url, Some("claude-code"));
    assert_eq!(world.follow(&link, &mut person, &machine), Exit::Usage);
    assert_eq!(
        person.warned,
        [
            "The Connect page asked to connect Cursor, and the link names Claude Code. Nothing was changed. Press Connect on the Connect page again."
        ]
    );
    assert!(world.mock.starts().is_empty());
    assert!(world.receipt().is_none());
}

#[test]
fn a_connect_with_no_run_names_none() {
    let world = World::new().connected();
    assert_eq!(world.started_with(), None);
    assert!(world.mock.takes().is_empty());
}

/// A click on the page for an app that the deployment keeps a setup of: the
/// connect needs no approval, and the ask for the fresh plan names the run,
/// after its take. A run that Archestra does not give is not named.
#[test]
fn a_reconnect_names_the_run_that_it_took_in_its_ask_for_the_fresh_plan() {
    let world = World::new();
    let mut keeps = manifest();
    keeps["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeps);
    let world = world.connected();
    let starts = world.mock.starts().len();
    world.mock.offer_run(RUN, "claude-code");
    let (mut person, machine) = (Person::default(), Machine::default());

    let link = link_of(&world.mock.base_url, Some("claude-code"));
    let exit = world.follow(&link, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(world.mock.starts().len(), starts, "no approval");
    assert!(machine.opened.borrow().is_empty(), "no browser tab");
    let refreshes = world.mock.refreshes();
    assert_eq!(refreshes.len(), 1);
    assert_eq!(refreshes[0]["run"], json!(RUN));

    // The run is taken already: the connect goes on, and names none.
    let exit = world.follow(&link, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let refreshes = world.mock.refreshes();
    assert_eq!(refreshes.len(), 2);
    assert!(refreshes[1].get("run").is_none(), "{:?}", refreshes[1]);
    assert!(world.receipt().is_some());
}

/// A part turned off on this computer comes on again when the page's click
/// asks for it: the page chose the parts, and the plan gives them.
#[test]
fn a_click_on_the_page_turns_on_a_part_that_is_off_here() {
    use archestra_cli::connect::plan::Part;
    let world = World::new();
    let mut keeps = manifest();
    keeps["setupRefresh"] = json!(true);
    world.mock.set_manifest(keeps);
    let world = world.connected();
    let mut person = Person::away();
    let exit = world.disconnect(
        DisconnectArgs {
            app: Some("claude-code".to_owned()),
            parts: vec![Part::Proxy],
            yes: true,
            ..DisconnectArgs::default()
        },
        &mut person,
    );
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.receipt().expect("connected").off, [Part::Proxy]);

    world.mock.offer_run(RUN, "claude-code");
    let (mut person, machine) = (Person::default(), Machine::default());
    let link = link_of(&world.mock.base_url, Some("claude-code"));
    let exit = world.follow(&link, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let receipt = world.receipt().expect("connected");
    assert!(receipt.off.is_empty(), "{:?}", receipt.off);
    assert!(receipt.parts.iter().any(|status| status.part == "proxy"));
}

/// A new address: the run is taken only after the yes, never before.
#[test]
fn the_run_of_a_new_address_is_taken_only_after_the_yes() {
    let world = World::new();
    let other = second_deployment();
    world.knows(&[("main", &other.base_url)]);
    world.mock.offer_run(RUN, "claude-code");
    let machine = Machine::default();
    let link = link_of(&world.mock.base_url, Some("claude-code"));

    let mut person = Person::default();
    person.confirms.push_back(false);
    assert_eq!(world.follow(&link, &mut person, &machine), Exit::Done);
    assert!(world.mock.takes().is_empty());

    let mut person = Person::default();
    person.confirms.push_back(true);
    let exit = world.follow(&link, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(world.started_with().as_deref(), Some(RUN));
}

#[test]
fn a_download_with_a_run_connects_its_app_after_the_setup() {
    let world = World::new();
    world.mock.offer_run(RUN, "claude-code");
    let machine = Machine {
        link_type: Some(Registered::Written),
        download: vec![
            // The page that the download started on comes too, on macOS.
            format!("{}/connection?clientId=claude-code", world.mock.base_url),
            download_of(&world.mock.base_url),
        ],
        ..Machine::default()
    };
    let mut person = Person::default();

    let exit = world.set_up_from_download(false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    // The first Archestra of this computer: no question, and the connect
    // asks none either.
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(
        person.said[..2],
        [
            format!("Using the Archestra at `{}`.", host(&world.mock.base_url)),
            SET_UP.to_owned(),
        ]
    );
    let name = context_name(&world.mock.base_url);
    assert_eq!(
        world.contexts_now(),
        (
            vec![(name.clone(), world.mock.base_url.clone())],
            Some(name)
        )
    );
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(world.started_with().as_deref(), Some(RUN));
    assert!(world.receipt().is_some());
    assert!(!person.has_line(SET_UP_PRESS_CONNECT));
}

/// A download whose run Archestra does not give: the setup ends as before,
/// with no warning. Where links do not open the program, with the command.
#[test]
fn a_download_whose_run_is_not_given_ends_as_the_setup_of_before() {
    for links_open in [true, false] {
        let world = World::new();
        world.mock.refuse_run(
            RUN,
            StatusCode::GONE,
            "This connect run expired. Press Connect on the page again.",
        );
        let machine = Machine {
            link_type: links_open.then_some(Registered::Written),
            download: vec![download_of(&world.mock.base_url)],
            ..Machine::default()
        };
        let mut person = Person::default();
        let exit = world.set_up_from_download(false, &mut person, &machine);
        assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
        assert!(person.warned.is_empty(), "{:?}", person.warned);
        let name = context_name(&world.mock.base_url);
        let end = if links_open {
            RUN_NOT_TAKEN.to_owned()
        } else {
            format!("Run `archestra connect --context {name}` in a terminal.")
        };
        assert_eq!(person.said.last(), Some(&end), "{}", person.text());
        assert!(person.has_line(SET_UP));
        assert!(world.mock.starts().is_empty());
        assert!(world.receipt().is_none());
    }
}

/// No record, a record with no run, of another shape, or of an address a
/// link would not take: the setup of before, with no word of it.
#[test]
fn a_download_with_no_run_sets_up_as_before() {
    for download in [
        Vec::new(),
        vec!["{base}/api/archestra-cli/windows-x86_64".to_owned()],
        vec!["{base}/connection?clientId=claude-code".to_owned()],
        vec![format!(
            "{{base}}/api/archestra-cli/windows-x86_64?run={RUN}&app=cursor"
        )],
        vec![format!("{{base}}/download?run={RUN}")],
        vec![format!(
            "http://archestra.example.com/api/archestra-cli/windows-x86_64?run={RUN}"
        )],
    ] {
        let world = World::new();
        world.mock.offer_run(RUN, "claude-code");
        let machine = Machine {
            link_type: Some(Registered::Written),
            download: download
                .iter()
                .map(|address| address.replace("{base}", &world.mock.base_url))
                .collect(),
            ..Machine::default()
        };
        let mut person = Person::default();
        assert_eq!(
            world.set_up_from_download(false, &mut person, &machine),
            Exit::Done
        );
        assert_eq!(person.said, [SET_UP_PRESS_CONNECT], "{download:?}");
        assert!(
            person.warned.is_empty(),
            "{download:?}: {:?}",
            person.warned
        );
        assert!(person.questions.is_empty(), "{download:?}");
        assert!(world.mock.takes().is_empty(), "{download:?}");
        assert!(world.mock.starts().is_empty(), "{download:?}");
        assert!(!layout_contexts(&world).exists(), "{download:?}");
    }
}

fn layout_contexts(world: &World) -> PathBuf {
    archestra_cli::layout::contexts_path(&world.computer.home())
}

/// With a context already, the download's Archestra is added only after a
/// yes, as a link's; a context needs no question; with no person, the
/// setup of before.
#[test]
fn the_archestra_of_a_download_is_added_under_the_rule_of_a_link() {
    let world = World::new();
    let other = second_deployment();
    world.knows(&[("main", &other.base_url)]);
    world.mock.offer_run(RUN, "claude-code");
    let machine = Machine {
        link_type: Some(Registered::Written),
        download: vec![download_of(&world.mock.base_url)],
        ..Machine::default()
    };
    let question = format!(
        "This download is from the Archestra at `{}`. Add it?",
        host(&world.mock.base_url)
    );

    // No: the setup of before, and nothing taken.
    let mut person = Person::default();
    person.confirms.push_back(false);
    assert_eq!(
        world.set_up_from_download(false, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.questions, [question]);
    assert_eq!(person.said, [SET_UP_PRESS_CONNECT]);
    assert!(world.mock.takes().is_empty());
    assert_eq!(world.contexts_now().0.len(), 1);

    // No person to ask: the same.
    let mut person = Person::away();
    assert_eq!(
        world.set_up_from_download(false, &mut person, &machine),
        Exit::Done
    );
    assert_eq!(person.said, [SET_UP_PRESS_CONNECT]);
    assert!(world.mock.takes().is_empty());

    // Yes: added, and the run connects with it: it is the connected one.
    let mut person = Person::default();
    person.confirms.push_back(true);
    let exit = world.set_up_from_download(false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    let name = context_name(&world.mock.base_url);
    assert!(person.has_line(&format!("Added the context `{name}`.")));
    assert_eq!(world.contexts_now().1.as_deref(), Some(name.as_str()));
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(world.started_with().as_deref(), Some(RUN));

    // A context now: no question. The run was taken, so the setup ends
    // with the line of before.
    let mut person = Person::default();
    let exit = world.set_up_from_download(false, &mut person, &machine);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    assert_eq!(world.mock.takes(), [RUN, RUN]);
    assert_eq!(person.said.first().map(String::as_str), Some(SET_UP));
    assert_eq!(person.said.last().map(String::as_str), Some(RUN_NOT_TAKEN));
    assert_eq!(world.mock.starts().len(), 1);
}

#[test]
fn a_double_click_hands_the_run_of_its_download_to_the_tray_icon() {
    let world = World::new();
    world.mock.offer_run(RUN, "claude-code");
    let tray = Machine {
        link_type: Some(Registered::Written),
        tray_starts: true,
        tray_runs: true,
        download: vec![download_of(&world.mock.base_url)],
        ..Machine::default()
    };
    let mut person = Person::default();

    assert_eq!(
        world.set_up_from_download(true, &mut person, &tray),
        Exit::Done
    );
    assert_eq!(person.said.last().map(String::as_str), Some(SET_UP_IN_TRAY));
    // The window closes by itself.
    assert!(person.questions.is_empty(), "{:?}", person.questions);
    // The tray icon takes the run: not the setup.
    assert!(world.mock.takes().is_empty());
    let handed = tray.handed.borrow().clone();
    assert_eq!(handed.len(), 1);
    assert_eq!(
        links::parse(&handed[0]),
        Ok(Link::Connect {
            base_url: world.mock.base_url.clone(),
            app: None,
            run: Some(RUN.to_owned()),
        })
    );

    // A tray icon that starts and takes no link: the connect runs in the
    // window, which then waits for Enter.
    let world = World::new();
    world.mock.offer_run(RUN, "claude-code");
    let deaf = Machine {
        tray_starts: true,
        download: vec![download_of(&world.mock.base_url)],
        ..Machine::default()
    };
    let mut person = Person::default();
    let exit = world.set_up_from_download(true, &mut person, &deaf);
    assert_eq!(exit, Exit::Done, "{}\n{:?}", person.text(), person.warned);
    assert!(person.has_line(SET_UP));
    assert_eq!(world.mock.takes(), [RUN]);
    assert_eq!(
        person.questions.last().map(String::as_str),
        Some(archestra_cli::links::commands::PRESS_ENTER)
    );
}
