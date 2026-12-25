//! `archestra setup`: a first connect with no app. The download's
//! Archestra, the program and the links are in place; a second run changes
//! nothing, and `archestra uninstall` takes it all away again.

use archestra_desktop::connect::commands::{SET_UP_PRESS_CONNECT, SET_UP_RUN_CONNECT, setup};
use archestra_desktop::contexts::Loaded;
use archestra_desktop::links::commands::PRESS_ENTER;
use archestra_desktop::links::register::Registered;

use super::contexts_of_the_computer::{Download, host};
use super::*;

impl World {
    /// Runs `archestra setup` as the command line does.
    fn setup(&self, by_double_click: bool, person: &mut Person, machine: &Machine) -> Exit {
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
        setup(by_double_click, &mut host)
    }

    /// The address of the current context.
    fn current_address(&self) -> Option<String> {
        match contexts::load(&self.computer.home()) {
            Loaded::Ready(contexts) => contexts.current().map(|context| context.base_url.clone()),
            other => panic!("contexts: {other:?}"),
        }
    }
}

#[test]
fn setup_takes_the_download_installs_and_says_to_press_connect() {
    let world = World::new();
    let download = Download::new();
    let file = download.naming(&world.mock.base_url, "deployment-1");
    let machine = Machine {
        link_type: Some(Registered::Written),
        ..download.machine()
    };

    let mut person = Person::away();
    assert_eq!(world.setup(false, &mut person, &machine), Exit::Done);
    assert_eq!(
        person.said,
        [
            format!("Using the Archestra at `{}`.", host(&world.mock.base_url)),
            SET_UP_PRESS_CONNECT.to_owned(),
        ]
    );
    assert!(person.warned.is_empty(), "{:?}", person.warned);
    assert!(!file.exists());
    assert_eq!(
        world.current_address().as_deref(),
        Some(world.mock.base_url.as_str())
    );
    assert_eq!(machine.installs.get(), 1);
    assert_eq!(machine.link_registrations.get(), 1);
    // No app is connected, and Archestra was not asked to.
    assert!(world.receipt().is_none());
    assert!(world.mock.starts().is_empty());
    assert!(machine.opened.borrow().is_empty());

    // Again: nothing to take, the same last line.
    let tree = world.computer.tree();
    let mut person = Person::away();
    assert_eq!(world.setup(false, &mut person, &machine), Exit::Done);
    assert_eq!(person.said, [SET_UP_PRESS_CONNECT]);
    assert_eq!(world.computer.tree(), tree);
}

#[test]
fn where_links_do_not_open_the_program_setup_names_the_command() {
    let world = World::new();
    let machine = Machine::default();
    let mut person = Person::away();
    assert_eq!(world.setup(false, &mut person, &machine), Exit::Done);
    assert_eq!(person.said, [SET_UP_RUN_CONNECT]);
    assert_eq!(world.computer.tree(), world.before);
}

#[test]
fn only_a_double_click_waits_for_enter() {
    let world = World::new();
    let machine = Machine::default();

    let mut person = Person::default();
    world.setup(true, &mut person, &machine);
    assert_eq!(person.questions, [PRESS_ENTER]);

    let mut person = Person::default();
    world.setup(false, &mut person, &machine);
    assert!(person.questions.is_empty());

    // No window to keep open.
    let mut person = Person::away();
    world.setup(true, &mut person, &machine);
    assert!(person.questions.is_empty());
}

/// The downloaded app of macOS is an installer. A person who opened it
/// has its program installed over whatever is there, and once the tray icon
/// started, the download is asked to go to the Trash, as the last step
/// (the computer decides: only an app among the apps of macOS goes). A
/// setup in a terminal, and one whose tray icon did not start, leave the
/// download where it is.
#[test]
fn only_a_double_click_that_started_the_tray_icon_trashes_the_download() {
    let world = World::new();
    let starts = Machine {
        tray_starts: true,
        ..Machine::default()
    };
    let mut person = Person::default();
    assert_eq!(world.setup(true, &mut person, &starts), Exit::Done);
    assert_eq!(starts.tray_starts_asked.get(), 1);
    assert_eq!(*starts.installs_by_double_click.borrow(), [true]);
    assert_eq!(*starts.download_steps.borrow(), ["record", "trash"]);

    // `archestra setup` in a terminal: the rule of every install, no tray
    // icon, and the download stays.
    let typed = Machine {
        tray_starts: true,
        ..Machine::default()
    };
    let mut person = Person::default();
    assert_eq!(world.setup(false, &mut person, &typed), Exit::Done);
    assert_eq!(typed.tray_starts_asked.get(), 0);
    assert_eq!(*typed.installs_by_double_click.borrow(), [false]);
    assert!(!typed.download_steps.borrow().contains(&"trash"));

    // No tray icon started: the downloaded app is the only Archestra among
    // the apps, and stays.
    let fails = Machine::default();
    let mut person = Person::default();
    assert_eq!(world.setup(true, &mut person, &fails), Exit::Done);
    assert_eq!(fails.tray_starts_asked.get(), 1);
    assert_eq!(*fails.installs_by_double_click.borrow(), [true]);
    assert!(!fails.download_steps.borrow().contains(&"trash"));
}

/// The program of a download, with its context file beside it, run as a
/// person runs it.
#[cfg(unix)]
#[test]
fn the_real_program_sets_the_computer_up_and_uninstall_takes_it_away() {
    use std::process::{Command, Stdio};

    let world = World::new();
    let home = world.computer.home();
    // A computer with no program installed yet.
    std::fs::remove_dir_all(home.join(".archestra")).expect("no program");
    // A desktop has the folder of the desktop entries already.
    #[cfg(target_os = "linux")]
    std::fs::create_dir_all(home.join(".local/share/applications")).expect("applications");
    let before = world.computer.tree();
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
    let run = |program: &Path, args: &[&str]| {
        let output = crate::harness::output_of(
            Command::new(program)
                .args(args)
                .env_clear()
                .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
                .env("HOME", &home)
                .env("PATH", &path)
                .stdin(Stdio::null()),
        );
        (
            output.status.code(),
            String::from_utf8_lossy(&output.stdout).into_owned(),
            String::from_utf8_lossy(&output.stderr).into_owned(),
        )
    };
    // Every system with a desktop opens the links: macOS through the app
    // in `~/Applications`.
    let closing = SET_UP_PRESS_CONNECT;

    // With no arguments, out of a console of its own: the help, as before.
    let (code, out, err) = run(&program, &[]);
    assert_eq!(code, Some(2), "{out}\n{err}");
    assert!(err.starts_with("a command is necessary\n"), "{err}");
    assert_eq!(world.computer.tree(), before);

    let (code, out, err) = run(&program, &["setup"]);
    assert_eq!(code, Some(0), "{out}\n{err}");
    let installed = home.join(".archestra/bin/archestra");
    assert_eq!(
        out.lines().collect::<Vec<_>>(),
        [
            format!("Using the Archestra at `{}`.", host(&world.mock.base_url)).as_str(),
            // No terminal here: no word of a new one.
            &format!("Installed archestra in {}.", installed.display()),
            closing,
        ],
        "{err}"
    );
    assert!(installed.is_file());
    assert!(!file.exists());
    assert_eq!(
        world.current_address().as_deref(),
        Some(world.mock.base_url.as_str())
    );
    #[cfg(target_os = "linux")]
    {
        let entry =
            std::fs::read_to_string(home.join(".local/share/applications/archestra-link.desktop"))
                .expect("the link entry");
        assert!(
            entry.contains(&format!("Exec={} link --from-os %u\n", installed.display())),
            "{entry}"
        );
    }
    assert!(world.receipt().is_none());

    // A second run, of the download or of the installed program, changes
    // nothing.
    let set_up = world.computer.tree();
    for again in [program.as_path(), installed.as_path()] {
        let (code, out, err) = run(again, &["setup"]);
        assert_eq!((code, out.trim_end()), (Some(0), closing), "{err}");
        assert_eq!(world.computer.tree(), set_up);
    }

    // Only on Linux, where a `PATH` with no `systemctl` keeps the uninstall
    // away from the session of the person who runs the test.
    #[cfg(target_os = "linux")]
    {
        let (code, out, err) = run(&installed, &["uninstall"]);
        assert_eq!(code, Some(0), "{out}\n{err}");
        assert!(
            out.contains("- Removed the entry that opens archestra:// links."),
            "{out}"
        );
        assert_eq!(world.computer.tree(), before);
    }
}
