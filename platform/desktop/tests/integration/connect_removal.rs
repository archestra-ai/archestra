//! One app's disconnect as a whole (`connect::removal`): the app's sign-out
//! from the MCP gateway, the engine's undo, the startup check's own files,
//! and the revoke at a deployment on this computer. The startup check's
//! connection goes the same way.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use archestra_desktop::connect::events::{Event, SignInState};
use archestra_desktop::connect::removal::{self, Revoke, RevokeWait};
use archestra_desktop::connect::sign_out::SignedOut;
use archestra_desktop::connect::{Line, Plan, pending, receipt};
use archestra_desktop::startup_check::Connection;
use archestra_desktop::startup_check::connection::ReceiptConnection;
use archestra_desktop::startup_check::descriptor;
use axum::http::StatusCode;

use crate::connect::{Computer, FIXTURES, Run, app};
use crate::mock_deployment::MockDeployment;

const EVERYTHING: &str = "claude-code-all-macos.json";
const FIXTURE_ORIGIN: &str = "https://archestra.example.com";

/// A plan of `tests/fixtures/plans`, as the deployment at `base_url` would
/// send it.
pub(crate) fn plan_of(name: &str, base_url: &str) -> Plan {
    plan_in("plans", name, base_url)
}

/// A plan of revision 1 (`tests/fixtures/plans-revision-1`), with the
/// launch check that today's plans no longer have: the setup of a computer
/// connected before, which the program still runs and takes off.
pub(crate) fn plan_of_revision_1(name: &str, base_url: &str) -> Plan {
    plan_in("plans-revision-1", name, base_url)
}

fn plan_in(folder: &str, name: &str, base_url: &str) -> Plan {
    let text = std::fs::read_to_string(Path::new(FIXTURES).join(folder).join(name))
        .expect("plan file")
        .replace(FIXTURE_ORIGIN, base_url);
    Plan::from_json(&text).unwrap_or_else(|error| panic!("{name}: {error}"))
}

/// A computer with the plan connected, and the tree it had before.
pub(crate) struct Connected {
    pub(crate) computer: Computer,
    pub(crate) plan: Plan,
    pub(crate) before: std::collections::BTreeMap<String, Option<Vec<u8>>>,
}

/// A computer connected before today's plans: with the launch check.
pub(crate) fn connected(mock: &MockDeployment) -> Connected {
    let plan = plan_of_revision_1(EVERYTHING, &mock.base_url);
    let computer = Computer::for_plan(&plan, false);
    let before = computer.tree();
    let run = Run::new(&computer, false);
    run.connect(&plan)
        .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
    Connected {
        computer,
        plan,
        before,
    }
}

/// The files the startup check keeps for the app, as a start of the app
/// leaves them.
fn startup_files(home: &Path) -> (PathBuf, PathBuf) {
    let archestra_dir = home.join(".archestra");
    let prompt = descriptor::prompt_path(&archestra_dir, "claude-code");
    let stamp = descriptor::refresh_stamp_path(&archestra_dir, "claude-code");
    std::fs::write(&prompt, "Managed instructions.\n").expect("prompt");
    std::fs::write(&stamp, "1765324800\n").expect("stamp");
    (prompt, stamp)
}

fn parts(names: &[&str]) -> Option<BTreeSet<String>> {
    Some(names.iter().map(|name| (*name).to_owned()).collect())
}

/// The calls of the stand-in `claude` from the `from`th on.
fn calls_from(computer: &Computer, from: usize) -> Vec<String> {
    computer.calls()[from..]
        .iter()
        .map(|call| call.0.clone())
        .collect()
}

#[test]
fn a_disconnect_takes_the_setup_out_and_revokes_it() {
    let mock = MockDeployment::start();
    let Connected {
        computer,
        plan,
        before,
    } = connected(&mock);
    startup_files(&computer.home());
    let (claude_json, _) = computer.claude_files();
    let calls_before = computer.calls().len();

    let run = Run::new(&computer, false);
    // What the run did when the setup started to come off.
    let mut at_take_off = None;
    let removed =
        removal::disconnect_app(&run.engine(), app(), None, RevokeWait::COMMAND, &mut || {
            let server_there = computer.json(&claude_json)["mcpServers"]
                .get("prod_gateway")
                .is_some();
            at_take_off = Some((run.progress.events(), server_there));
        })
        .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));

    // The app was signed out first, while its settings had the server.
    assert_eq!(removed.signed_out, Some(SignedOut::Done));
    assert_eq!(removed.sign_out_note("Claude Code"), None);
    assert_eq!(
        calls_from(&computer, calls_before)
            .first()
            .map(String::as_str),
        Some("mcp logout prod_gateway")
    );
    let (events, server_there) = at_take_off.expect("the setup came off");
    assert!(server_there);
    assert_eq!(
        events,
        [
            Event::sign_in("claude-code", SignInState::SigningOut, None),
            Event::sign_in("claude-code", SignInState::SignedOut, None),
        ]
    );
    assert_eq!(
        run.progress.lines().first(),
        Some(&Line::Say(
            "Signing Claude Code out of the MCP gateway.".to_owned()
        ))
    );
    // What the app printed for a sign-out that went well stays out: it
    // says how to sign in again.
    assert!(
        !run.progress.text().contains("Signed out of"),
        "{}",
        run.progress.text()
    );
    assert_eq!(removed.revoke, Revoke::Revoked);
    assert_eq!(removed.base_url, mock.base_url);
    assert!(removed.outcome.left_alone.is_empty());
    assert!(removed.outcome.left_behind.is_empty());
    assert_eq!(mock.revokes(), vec![plan.revoke_token.clone()]);
    assert_eq!(computer.tree(), before, "the disconnect left a change");
}

#[test]
fn a_revoke_that_gets_no_answer_waits_for_the_next_run() {
    let mock = MockDeployment::start();
    let Connected {
        computer,
        plan,
        before,
    } = connected(&mock);
    mock.answer_revokes_with(Some(StatusCode::SERVICE_UNAVAILABLE));

    let run = Run::new(&computer, false);
    let removed =
        removal::disconnect_app(&run.engine(), app(), None, RevokeWait::COMMAND, &mut || {})
            .expect("disconnect");

    // The computer is clean all the same; only the revoke waits.
    assert_eq!(removed.revoke, Revoke::Waiting);
    let waiting = pending::load(&computer.home());
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].token, plan.revoke_token);
    assert_eq!(waiting[0].base_url, mock.base_url);
    assert_eq!(waiting[0].client_id, "claude-code");
    let mut now = computer.tree();
    assert!(
        now.remove(".archestra/connect/pending-revokes.json")
            .is_some()
    );
    assert!(now.remove(".archestra/connect/").is_some());
    assert_eq!(now, before, "the disconnect left a change");

    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    // Still no answer: it keeps waiting.
    let sent = runtime.block_on(pending::send_all(&computer.home()));
    assert_eq!((sent.sent, sent.waiting), (0, 1));
    // A deployment that no longer knows the token has nothing to revoke.
    mock.answer_revokes_with(Some(StatusCode::NOT_FOUND));
    let sent = runtime.block_on(pending::send_all(&computer.home()));
    assert_eq!((sent.sent, sent.waiting), (1, 0));
    assert_eq!(mock.revokes().len(), 3);
    assert_eq!(computer.tree(), before, "the revoke left a file");
}

#[test]
fn the_startup_check_disconnects_part_by_part() {
    let mock = MockDeployment::start();
    let Connected {
        computer,
        plan,
        before,
    } = connected(&mock);
    let (prompt, stamp) = startup_files(&computer.home());
    let (_, settings) = computer.claude_files();
    let mut connection = ReceiptConnection::new(computer.env(false), app());
    assert_eq!(
        connection.connected_parts(),
        parts(&["launch", "plugins", "proxy", "skills", "tools"])
    );

    // The LLM proxy: the user's own address is back, the rest stays.
    connection.disconnect_parts(&["proxy"]).expect("proxy");
    assert_eq!(
        connection.connected_parts(),
        parts(&["launch", "plugins", "skills", "tools"])
    );
    assert_eq!(
        computer.json(&settings)["env"]["ANTHROPIC_BASE_URL"],
        "https://llm.internal.example"
    );
    assert!(prompt.exists() && stamp.exists());

    // The skills and plugins: nothing is left to bring up to date.
    connection
        .disconnect_parts(&["skills", "plugins"])
        .expect("skills");
    assert_eq!(connection.connected_parts(), parts(&["launch", "tools"]));
    assert!(prompt.exists() && !stamp.exists());
    assert!(mock.revokes().is_empty(), "the setup is still in use");

    // None of them signed the app out: the Tools part stays.
    assert!(
        !computer
            .calls()
            .iter()
            .any(|call| call.0.starts_with("mcp logout")),
        "{:?}",
        computer.calls()
    );

    // The last one: a startup check with nothing to check goes too. The
    // Tools part goes, so the app is signed out first.
    let calls_before = computer.calls().len();
    let notes = connection.disconnect_parts(&["tools"]).expect("tools");
    assert!(notes.is_empty(), "{notes:?}");
    assert_eq!(
        calls_from(&computer, calls_before)
            .first()
            .map(String::as_str),
        Some("mcp logout prod_gateway")
    );
    assert_eq!(connection.connected_parts(), None);
    assert!(
        receipt::load(&computer.home(), "claude-code")
            .expect("receipt")
            .is_none()
    );
    assert_eq!(mock.revokes(), vec![plan.revoke_token.clone()]);
    assert_eq!(computer.tree(), before, "the disconnects left a change");
}

#[test]
fn the_startup_check_knows_a_bedrock_proxy_from_the_receipt() {
    let mock = MockDeployment::start();
    let everything = connected(&mock);
    let connection = ReceiptConnection::new(everything.computer.env(false), app());
    assert!(!connection.proxy_is_bedrock());

    let plan = plan_of("claude-code-bedrock-macos.json", &mock.base_url);
    let computer = Computer::for_plan(&plan, false);
    let run = Run::new(&computer, false);
    run.connect(&plan)
        .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
    let mut connection = ReceiptConnection::new(computer.env(false), app());
    assert!(connection.proxy_is_bedrock());

    // Once the proxy is out, nothing is left to remind of.
    connection.disconnect_parts(&["proxy"]).expect("proxy");
    assert!(!connection.proxy_is_bedrock());
}

#[test]
fn the_startup_check_disconnects_the_whole_app() {
    let mock = MockDeployment::start();
    let Connected {
        computer,
        plan,
        before,
    } = connected(&mock);
    startup_files(&computer.home());
    let mut connection = ReceiptConnection::new(computer.env(false), app());
    let calls_before = computer.calls().len();

    let notes = connection.disconnect_app().expect("disconnect");

    // Signed out first, with nothing to note.
    assert!(notes.is_empty(), "{notes:?}");
    assert_eq!(
        calls_from(&computer, calls_before)
            .first()
            .map(String::as_str),
        Some("mcp logout prod_gateway")
    );
    assert_eq!(connection.connected_parts(), None);
    assert_eq!(mock.revokes(), vec![plan.revoke_token.clone()]);
    assert_eq!(computer.tree(), before, "the disconnect left a change");
    // Nothing is connected now: a second disconnect says so.
    let error = connection.disconnect_app().expect_err("not connected");
    assert!(error.contains("not connected"), "{error}");
    assert!(connection.disconnect_parts(&["sound"]).is_err());
}

#[test]
fn a_sign_out_that_fails_at_the_startup_check_leaves_a_note_and_the_setup_goes() {
    let mock = MockDeployment::start();
    let Connected {
        computer,
        plan,
        before,
    } = connected(&mock);
    // The app holds a sign-in, and its sign-out fails.
    let log = computer
        .home()
        .parent()
        .expect("the test folder")
        .join("claude.log");
    let marker = format!("{}.signed-in-prod_gateway", log.display());
    std::fs::write(&marker, "signed in\n").expect("signed in");
    computer.fail_calls(&["mcp logout"]);
    let mut connection = ReceiptConnection::new(computer.env(false), app());

    let notes = connection.disconnect_app().expect("disconnect");

    assert_eq!(
        notes,
        [
            "Claude Code may still hold its sign-in to the MCP gateway. claude_stub.py was told to fail: mcp logout prod_gateway."
        ]
    );
    assert_eq!(connection.connected_parts(), None);
    assert_eq!(mock.revokes(), vec![plan.revoke_token.clone()]);
    assert_eq!(computer.tree(), before, "the disconnect left a change");
}

#[test]
fn a_receipt_with_no_sign_out_command_is_removed_with_no_sign_out() {
    let mock = MockDeployment::start();
    let Connected {
        computer, before, ..
    } = connected(&mock);
    let path = receipt::receipt_path(&computer.home(), "claude-code");
    let mut value: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("read")).expect("JSON");
    value["signIn"]
        .as_object_mut()
        .expect("signIn")
        .remove("signOut")
        .expect("the receipt keeps the sign-out");
    std::fs::write(&path, serde_json::to_string_pretty(&value).expect("text")).expect("write");
    let calls_before = computer.calls().len();

    let run = Run::new(&computer, false);
    let removed =
        removal::disconnect_app(&run.engine(), app(), None, RevokeWait::COMMAND, &mut || {})
            .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));

    assert_eq!(removed.signed_out, None);
    assert!(run.progress.events().is_empty());
    assert!(
        !calls_from(&computer, calls_before)
            .iter()
            .any(|call| call.starts_with("mcp ")),
        "{:?}",
        computer.calls()
    );
    assert_eq!(computer.tree(), before, "the disconnect left a change");
}
