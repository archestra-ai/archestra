//! Claude Code as the installer script of an earlier version left it, with
//! no receipt: `tests/fixtures/legacy` holds the home folder before and
//! after that script, as the backend's test ran it with the same stand-in
//! for `claude` (`claude-code-legacy-fixtures.unit.test.ts`). The program
//! finds such a setup by its own list, removes it, and takes it over in a
//! connect.

use std::collections::BTreeMap;

use serde_json::{Value, json};

use super::*;

/// The fixtures, by name.
const SETUPS: [&str; 4] = [
    "all-linux",
    "bedrock-plugins-linux",
    "passthrough-skills-linux",
    "mcp-only-linux",
];

/// What the startup check of the earlier setup is made of.
const GUARD: &str = ".archestra/claude-startup-guard.sh";
const LEDGER: &str = ".archestra/claude-appa-permissions.json";

/// The marketplace link of the earlier setups, after their origin.
const EARLIER_LINK: &str = "/skill-marketplace/archestra_skl_test_value/repo.git";

type Tree = BTreeMap<String, Option<Vec<u8>>>;

/// A fixture of `tests/fixtures/legacy`.
struct Earlier {
    origin: String,
    before: BTreeMap<String, String>,
    after: BTreeMap<String, String>,
}

impl Earlier {
    fn read(name: &str) -> Self {
        let path = Path::new(FIXTURES)
            .join("legacy")
            .join(format!("claude-code-{name}.json"));
        let fixture: Value =
            serde_json::from_str(&std::fs::read_to_string(&path).expect("legacy fixture"))
                .expect("fixture JSON");
        let files = |key: &str| -> BTreeMap<String, String> {
            serde_json::from_value(fixture[key].clone()).expect("files")
        };
        Self {
            origin: fixture["origin"].as_str().expect("origin").to_owned(),
            before: files("before"),
            after: files("after"),
        }
    }
}

/// What a world with an earlier setup started from.
struct Start {
    /// The home folder before the installer of the earlier version.
    before: Tree,
    /// The home folder as that installer left it.
    earlier: Tree,
}

/// The deployment an earlier setup is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum For {
    /// The one of the fixture, which is not the deployment of the test.
    Another,
    /// The deployment of the test.
    This,
}

impl World {
    /// A world whose Claude Code an earlier version's installer set up.
    fn with_earlier(name: &str, deployment: For) -> (Self, Start) {
        let world = Self::new();
        let fixture = Earlier::read(name);
        let origin = (deployment == For::This).then(|| world.mock.base_url.clone());
        let home = world.computer.home();
        let write = |rel: &str, text: &str| {
            let text = text.replace("{{HOME}}", &home.to_string_lossy());
            let text = match &origin {
                Some(origin) => text.replace(&fixture.origin, origin),
                None => text,
            };
            let path = home.join(rel);
            std::fs::create_dir_all(path.parent().expect("parent")).expect("folder");
            std::fs::write(path, text).expect("write");
        };
        // The person's own files of the fixture, in place of the harness's.
        let (claude_json, settings) = world.computer.claude_files();
        std::fs::remove_file(claude_json).expect("remove");
        std::fs::remove_file(settings).expect("remove");
        for (rel, text) in &fixture.before {
            write(rel, text);
        }
        let before = world.computer.tree();
        for (rel, text) in &fixture.after {
            write(rel, text);
        }
        let earlier = world.computer.tree();
        // The name that repository gives its marketplace.
        let origin = origin.unwrap_or(fixture.origin);
        world
            .computer
            .name_marketplace(&format!("{origin}{EARLIER_LINK}"), "acme-skills");
        (world, Start { before, earlier })
    }

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.computer.home().join(rel)).unwrap_or_default()
    }

    fn json_of(&self, rel: &str) -> Value {
        serde_json::from_str(&self.read(rel)).expect("JSON")
    }
}

/// The tree with what stays after a removal taken out: Claude Code's own
/// `.claude.json` keeps its emptied server list (as after
/// `claude mcp remove`), and is compared by its value.
fn without_what_stays(world: &World, mut tree: Tree, before: &Tree) -> Tree {
    let rel = ".claude.json";
    let mut now: Value = serde_json::from_str(&world.read(rel)).unwrap_or(json!({}));
    if now["mcpServers"] == json!({}) {
        now.as_object_mut().expect("object").remove("mcpServers");
    }
    let then: Value = before
        .get(rel)
        .and_then(Option::as_ref)
        .map_or(json!({}), |bytes| {
            serde_json::from_slice(bytes).expect("JSON")
        });
    assert_eq!(now, then, "{rel}");
    tree.remove(rel);
    tree
}

/// The trees are equal; else the paths that differ, with their text.
fn assert_same(now: &Tree, then: &Tree, name: &str) {
    let differ: Vec<String> = now
        .keys()
        .chain(then.keys())
        .filter(|rel| now.get(*rel) != then.get(*rel))
        .map(|rel| {
            let text = |tree: &Tree| {
                tree.get(rel).map(|bytes| {
                    String::from_utf8_lossy(bytes.as_deref().unwrap_or_default()).into_owned()
                })
            };
            format!("{rel}: now {:?}, then {:?}", text(now), text(then))
        })
        .collect();
    assert!(differ.is_empty(), "{name}: {differ:#?}");
}

fn without(tree: &Tree, rel: &str) -> Tree {
    let mut tree = tree.clone();
    tree.remove(rel);
    tree
}

fn disconnect_list(world: &World) -> Value {
    let mut person = Person::away();
    let list = DisconnectArgs {
        list: true,
        json: true,
        ..DisconnectArgs::default()
    };
    assert_eq!(world.disconnect(list, &mut person), Exit::Done);
    serde_json::from_str(&person.text()).expect("JSON")
}

fn connect_list(world: &World) -> (String, Value) {
    let machine = Machine::default();
    let list = world.args(ConnectArgs {
        list: true,
        ..ConnectArgs::default()
    });
    let mut person = Person::away();
    assert_eq!(
        world.connect(list.clone(), &mut person, &machine),
        Exit::Done
    );
    let text = person.text();
    let mut person = Person::away();
    let json_list = ConnectArgs { json: true, ..list };
    assert_eq!(world.connect(json_list, &mut person, &machine), Exit::Done);
    let listed: Value = serde_json::from_str(&person.text()).expect("JSON");
    (text, listed["apps"][0].clone())
}

#[test]
fn an_earlier_setup_is_listed_and_removed_with_no_deployment() {
    for name in SETUPS {
        let (world, start) = World::with_earlier(name, For::Another);
        assert_eq!(
            disconnect_list(&world)["apps"],
            json!([{
                "id": "claude-code",
                "label": "Claude Code",
                "status": "earlier_version",
                "detail": "Set up by an earlier version",
                "deployment": FIXTURE_ORIGIN,
            }]),
            "{name}"
        );
        // A person sees it in the checklist, ticked.
        let mut person = Person::default();
        assert_eq!(
            world.disconnect(DisconnectArgs::default(), &mut person),
            Exit::Done,
            "{name}: {}\n{:?}",
            person.text(),
            person.warned
        );
        let row = person.row("Claude Code");
        assert_eq!(
            (row.detail.as_str(), row.ticked),
            ("Set up by an earlier version", true),
            "{name}"
        );
        let text = person.text();
        assert!(
            text.contains("  Claude Code   disconnected"),
            "{name}: {text}"
        );
        assert!(
            person.has_line(
                "Claude Code: the earlier version left nothing here to revoke its setup with, so Archestra still lists it. Manage on the Connect page of Archestra revokes it, together with Claude Code on your other computers."
            ),
            "{name}: {text}"
        );
        assert!(person.warned.is_empty(), "{name}: {:?}", person.warned);
        // No deployment was asked: there is nothing to revoke.
        assert!(world.mock.starts().is_empty() && world.mock.revokes().is_empty());
        let after = without_what_stays(&world, world.computer.tree(), &start.before);
        assert_eq!(
            after,
            without(&start.before, ".claude.json"),
            "{name}: the home folder before the earlier installer"
        );

        // Nothing is left to find.
        assert_eq!(disconnect_list(&world)["apps"], json!([]), "{name}");
    }
}

#[test]
fn uninstall_removes_an_earlier_setup_too() {
    let (world, start) = World::with_earlier("all-linux", For::Another);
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
    let after = without_what_stays(&world, world.computer.tree(), &start.before);
    assert_eq!(after, without(&start.before, ".claude.json"));
}

/// The checks after a connect over an earlier setup: only the new setup is
/// left, with its receipt.
fn only_the_new_setup(world: &World, name: &str) {
    let receipt = world.receipt().expect("a receipt");
    assert!(
        receipt
            .undo
            .iter()
            .all(|entry| !entry.step_id.starts_with("claude-code.earlier")),
        "{name}: {:?}",
        receipt.undo
    );
    let home = world.computer.home();
    for gone in [GUARD, LEDGER, ".claude/settings.json.archestra-backup"] {
        assert!(!home.join(gone).exists(), "{name}: {gone}");
    }
    for profile in [".bashrc", ".zshrc", ".bash_profile"] {
        let text = world.read(profile);
        assert!(
            !text.contains("archestra claude guard"),
            "{name}: {profile}"
        );
        assert!(
            text.contains("# >>> archestra claude-code-startup-check >>>"),
            "{name}: {profile}"
        );
    }
    let servers = world.json_of(".claude.json")["mcpServers"].clone();
    assert_eq!(servers.get("archestra"), None, "{name}");
    assert!(servers.get("prod_gateway").is_some(), "{name}");
    let settings = world.read(".claude/settings.json");
    for old in ["mcp__archestra__", "arch_test", "default-gateway"] {
        assert!(!settings.contains(old), "{name}: {old} in {settings}");
    }
}

#[test]
fn a_connect_takes_an_earlier_setup_of_this_deployment_over() {
    for name in SETUPS {
        let (world, start) = World::with_earlier(name, For::This);
        let (text, listed) = connect_list(&world);
        assert!(
            text.contains("  Claude Code   Update available"),
            "{name}: {text}"
        );
        assert_eq!(listed["status"], json!("update_available"), "{name}");

        // `--yes` ticks it.
        let mut person = Person::away();
        let args = world.args(ConnectArgs {
            yes: true,
            ..ConnectArgs::default()
        });
        let exit = world.connect(args, &mut person, &Machine::default());
        let text = person.text();
        assert_eq!(exit, Exit::Done, "{name}: {text}\n{:?}", person.warned);
        assert!(text.contains("  Claude Code   updated"), "{name}: {text}");
        assert!(
            !text.contains("earlier setup"),
            "{name}: everything of it went: {text}"
        );
        assert_eq!(
            world.mock.starts()[0]["clients"],
            json!([{ "clientId": "claude-code", "mode": "update" }]),
            "{name}"
        );
        only_the_new_setup(&world, name);
        // The setup from before has no token to revoke.
        assert!(world.mock.revokes().is_empty(), "{name}");

        // The disconnect leaves the home folder of before the earlier
        // installer, and revokes the new setup.
        let mut person = Person::away();
        let yes = DisconnectArgs {
            yes: true,
            ..DisconnectArgs::default()
        };
        assert_eq!(
            world.disconnect(yes, &mut person),
            Exit::Done,
            "{name}: {}\n{:?}",
            person.text(),
            person.warned
        );
        assert_eq!(world.mock.revokes(), [FIRST_TOKEN], "{name}");
        // The context of the connect stays.
        let mut kept = world.computer.tree();
        assert!(kept.remove(".archestra/contexts.json").is_some(), "{name}");
        if !start.before.contains_key(".archestra/") {
            assert_eq!(kept.remove(".archestra/"), Some(None), "{name}");
        }
        let after = without_what_stays(&world, kept, &start.before);
        assert_eq!(after, without(&start.before, ".claude.json"), "{name}");
    }
}

/// The index of the plan's step `id`.
fn step_index(world: &World, id: &str) -> usize {
    let plan = plan_json(EVERYTHING, &world.mock.base_url);
    plan["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .position(|step| step["id"] == json!(id))
        .expect("the step")
}

#[test]
fn a_connect_that_fails_late_leaves_the_earlier_setup_as_it_was() {
    for name in SETUPS {
        let (world, start) = World::with_earlier(name, For::This);
        // The deployment gives the marketplace link of the earlier setup:
        // Claude Code's own files then stay as they are too.
        let mut plan = plan_json(EVERYTHING, &world.mock.base_url);
        for step in plan["steps"].as_array_mut().expect("steps") {
            if step["type"] == json!("claudeCodeMarketplace") {
                step["cloneUrl"] = json!(format!("{}{EARLIER_LINK}", world.mock.base_url));
            }
        }
        world.mock.set_plan("claude-code", plan);
        let mut options = Options::default();
        options.hooks.fault = Some(Stop {
            step: step_index(&world, "claude-code.startup.wrapper"),
            at: StopAt::AfterChange,
        });
        let mut person = Person::away();
        let args = world.args(ConnectArgs {
            yes: true,
            ..named("claude-code")
        });
        let exit = world.connect_with(args, &mut person, &Machine::default(), options);
        let text = person.text();
        assert_eq!(exit, Exit::Failed, "{name}: {text}");
        assert!(
            text.contains("Everything archestra changed for Claude Code was put back."),
            "{name}: {text}"
        );
        assert!(world.receipt().is_none(), "{name}");
        assert_eq!(
            world.mock.results(),
            [(FIRST_TOKEN.to_owned(), "failed".to_owned())],
            "{name}"
        );
        // Byte for byte, with the saved address of the deployment that the
        // connect did not keep either.
        assert_same(&world.computer.tree(), &start.earlier, name);
        // The earlier setup is still found, and still removable.
        assert_eq!(
            disconnect_list(&world)["apps"][0]["status"],
            json!("earlier_version"),
            "{name}"
        );
    }
}

#[test]
fn a_connect_with_a_new_marketplace_link_that_fails_late_puts_back_its_values() {
    let (world, start) = World::with_earlier("all-linux", For::This);
    let mut options = Options::default();
    options.hooks.fault = Some(Stop {
        step: step_index(&world, "claude-code.startup.wrapper"),
        at: StopAt::AfterChange,
    });
    let mut person = Person::away();
    let args = world.args(ConnectArgs {
        yes: true,
        ..named("claude-code")
    });
    let exit = world.connect_with(args, &mut person, &Machine::default(), options);
    assert_eq!(exit, Exit::Failed, "{}", person.text());
    // `claude` registered the earlier link again and installed its plugins
    // again (it uninstalls them with the marketplace): the same values, in
    // the order Claude Code writes them.
    let by_claude = [
        ".claude/settings.json",
        ".claude/plugins/installed_plugins.json",
    ];
    let now = world.computer.tree();
    let (mut rest_now, mut rest_then) = (now.clone(), start.earlier.clone());
    for rel in by_claude {
        let value = |tree: &Tree| -> Value {
            serde_json::from_slice(tree[rel].as_ref().expect("file")).expect("JSON")
        };
        assert_eq!(value(&now), value(&start.earlier), "{rel}");
        rest_now = without(&rest_now, rel);
        rest_then = without(&rest_then, rel);
    }
    assert_same(&rest_now, &rest_then, "all-linux");
}

/// "Connect all" takes the place of a setup that an earlier version made
/// for another deployment. Nothing keeps that setup, so a cancel after it
/// cannot put it back, and the run says so.
#[test]
fn a_cancelled_connect_all_says_that_it_cannot_put_an_earlier_setup_back() {
    let (world, _) = World::with_earlier("all-linux", For::Another);
    let cancel = archestra_cli::connect::cancel::CancelRequest::default();
    let mut options = Options {
        cancel: cancel.clone(),
        ..Options::default()
    };
    // The person cancels while the client is set up.
    options.hooks.after_step = Some(std::sync::Arc::new(move |_| cancel.request()));
    let (mut person, machine) = (Person::away(), Machine::default());
    let args = world.args(ConnectArgs {
        all: true,
        yes: true,
        ..ConnectArgs::default()
    });
    let exit = world.connect_with(args, &mut person, &machine, options);
    let text = person.text();
    assert_eq!(exit, Exit::Failed, "{text}");
    assert!(person.has_line("Cancelled."), "{text}");
    assert!(
        person.has_line(
            "archestra could not put everything back. Claude Code is disconnected: the run took the place of a setup that an earlier version of archestra made, and that setup cannot be put back."
        ),
        "{text}"
    );
    assert!(!text.contains("every client is as it was before"), "{text}");
    assert!(world.receipt().is_none());
}

#[test]
fn the_statuses_name_the_deployment_of_an_earlier_setup() {
    // This deployment, by its address or by another address it serves.
    let (world, _) = World::with_earlier("all-linux", For::This);
    let (text, listed) = connect_list(&world);
    assert!(text.contains("  Claude Code   Update available"), "{text}");
    assert_eq!(listed["status"], json!("update_available"));
    let mut person = Person::default();
    person.checklists.push_back((Vec::new(), false));
    world.connect(
        world.args(ConnectArgs::default()),
        &mut person,
        &Machine::default(),
    );
    let row = person.row("Claude Code");
    assert_eq!(
        (row.detail.as_str(), row.ticked),
        ("Update available", true)
    );

    let (world, _) = World::with_earlier("all-linux", For::Another);
    world.mock.serve_also(&[FIXTURE_ORIGIN]);
    let (text, _) = connect_list(&world);
    assert!(text.contains("  Claude Code   Update available"), "{text}");

    // Another deployment: the checklist does not tick it; naming the app
    // replaces it.
    let (world, start) = World::with_earlier("all-linux", For::Another);
    let host = FIXTURE_ORIGIN.trim_start_matches("https://");
    let elsewhere = format!("Connected to {host} (connecting replaces that setup)");
    let (text, listed) = connect_list(&world);
    assert!(
        text.contains(&format!("  Claude Code   {elsewhere}")),
        "{text}"
    );
    assert_eq!(
        (listed["status"].clone(), listed["detail"].clone()),
        (json!("connected_elsewhere"), json!(elsewhere))
    );
    let mut person = Person::default();
    person.checklists.push_back((Vec::new(), false));
    world.connect(
        world.args(ConnectArgs::default()),
        &mut person,
        &Machine::default(),
    );
    let row = person.row("Claude Code");
    assert_eq!(
        (row.detail.as_str(), row.ticked),
        (elsewhere.as_str(), false)
    );
    assert_eq!(world.computer.tree(), start.earlier);
    let mut person = Person::default();
    let by_name = world.args(named("claude-code"));
    assert_eq!(
        world.connect(by_name, &mut person, &Machine::default()),
        Exit::Done,
        "{}",
        person.text()
    );
    assert!(
        person.text().contains(&format!(
            "  Claude Code   connected (it replaced the setup for {host})"
        )),
        "{}",
        person.text()
    );
    assert_eq!(
        world.mock.starts()[0]["clients"],
        json!([{ "clientId": "claude-code", "mode": "new" }])
    );
    only_the_new_setup(&world, "another deployment");

    // Nothing names the deployment any more: only the shell blocks of the
    // startup check are left of it.
    let (world, _) = World::with_earlier("all-linux", For::Another);
    let home = world.computer.home();
    for entry in std::fs::read_dir(home.join(".archestra")).expect("folder") {
        let path = entry.expect("entry").path();
        if path.is_file() {
            std::fs::remove_file(path).expect("remove");
        }
    }
    let unknown = "Connected to an unknown deployment (connecting replaces that setup)";
    let (text, listed) = connect_list(&world);
    assert!(
        text.contains(&format!("  Claude Code   {unknown}")),
        "{text}"
    );
    assert_eq!(listed["status"], json!("connected_unknown"));
    assert_eq!(
        disconnect_list(&world)["apps"][0],
        json!({
            "id": "claude-code",
            "label": "Claude Code",
            "status": "earlier_version",
            "detail": "Set up by an earlier version",
        })
    );
    // Naming the app replaces it, with no question and with no person.
    let mut person = Person::away();
    let by_name = world.args(named("claude-code"));
    assert_eq!(
        world.connect(by_name, &mut person, &Machine::default()),
        Exit::Done,
        "{}",
        person.text()
    );
    assert!(
        person.text().contains(
            "  Claude Code   connected (it replaced the setup for an unknown deployment)"
        ),
        "{}",
        person.text()
    );
    for profile in [".bashrc", ".zshrc", ".bash_profile"] {
        assert!(
            !world.read(profile).contains("archestra claude guard"),
            "{profile}"
        );
    }
}

/// What a shell that reads `profile` (with `HOME` at `home`) has as
/// `claude` at its first command: zsh runs its `preexec` hooks then, in the
/// order they were added.
fn claude_function(shell: &str, home: &Path, profile: &str) -> Option<String> {
    let script = match shell {
        "bash" => format!("source \"$HOME/{profile}\"; declare -f claude"),
        _ => format!(
            "source \"$HOME/{profile}\"; for hook in $preexec_functions; do $hook; done; functions claude"
        ),
    };
    let output = std::process::Command::new(shell)
        .args(if shell == "zsh" {
            vec!["-f", "-c"]
        } else {
            vec!["-c"]
        })
        .arg(script)
        .env_clear()
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .output()
        .ok()?;
    assert!(output.status.success(), "{shell}: {output:?}");
    Some(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[test]
fn while_both_launch_checks_are_there_the_new_one_starts_claude() {
    // Between the commit of a connect and the removal of the earlier setup,
    // a new terminal reads both blocks: the earlier one, then the new one
    // after it. The earlier startup check is still there and runs.
    let (world, _) = World::with_earlier("all-linux", For::This);
    let home = world.computer.home();
    let guard = home.join(GUARD);
    std::fs::set_permissions(&guard, std::os::unix::fs::PermissionsExt::from_mode(0o755))
        .expect("mode");
    let plan = plan_json(EVERYTHING, &world.mock.base_url);
    let wrapper = plan["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .find(|step| step["id"] == json!("claude-code.startup.wrapper"))
        .expect("the wrapper")
        .clone();
    for (shell, profile) in [("bash", ".bashrc"), ("zsh", ".zshrc")] {
        let block = format!(
            "# >>> archestra claude-code-startup-check >>>\n{}# <<< archestra claude-code-startup-check <<<\n",
            wrapper["shells"][shell].as_str().expect("text")
        );
        let earlier = world.read(profile);
        assert!(earlier.contains("# >>> archestra claude guard >>>"));
        std::fs::write(home.join(profile), format!("{earlier}{block}")).expect("profile");
        let Some(function) = claude_function(shell, &home, profile) else {
            eprintln!("{shell} is not installed: not tested");
            continue;
        };
        assert!(
            function.contains("startup-check run claude-code"),
            "{shell}: {function}"
        );
        assert!(
            !function.contains("claude-startup-guard"),
            "{shell}: {function}"
        );
    }
}
