//! The MCP server of the sessions, driven over its stdio as an agent's app
//! drives it, on a home folder with sessions in two folders.

use std::cell::Cell;
use std::fs;
use std::io::Cursor;
use std::path::Path;
use std::rc::Rc;

use serde_json::{Value, json};

use super::*;
use crate::contexts::Contexts;
use crate::sessions::scan::tests::transcript;
use crate::sessions::scan::touch;

/// A home folder with a current context and three sessions: two in
/// `~/work`, one in `~/notes`.
fn home() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    let mut contexts = Contexts::empty();
    let id = contexts.add("https://archestra.example.com", Some("test"));
    contexts.current = Some(id);
    crate::contexts::save(dir.path(), &contexts).unwrap();
    fs::create_dir_all(dir.path().join(".claude")).unwrap();
    fs::write(dir.path().join(".claude/CLAUDE.md"), "Be brief.\n").unwrap();
    session(
        dir.path(),
        "s1",
        "work",
        "Fix the parser of the invoices",
        300,
    );
    session(
        dir.path(),
        "s2",
        "work",
        "My salary review with the manager",
        200,
    );
    session(dir.path(), "s3", "notes", "Plan the garden", 100);
    dir
}

fn session(home: &Path, id: &str, folder: &str, prompt: &str, seconds_ago: u64) {
    let cwd = home.join(folder);
    fs::create_dir_all(&cwd).unwrap();
    let projects = home.join(".claude/projects").join(format!("-{folder}"));
    fs::create_dir_all(&projects).unwrap();
    let main = projects.join(format!("{id}.jsonl"));
    fs::write(&main, transcript(&cwd.to_string_lossy(), prompt)).unwrap();
    touch(&main, seconds_ago);
}

struct Run {
    output: Vec<Value>,
    uploads: usize,
}

/// Runs the server over these messages until they end.
fn run(home: &Path, messages: &[Value]) -> Run {
    let input: String = messages
        .iter()
        .map(|message| format!("{message}\n"))
        .collect();
    let mut output = Vec::new();
    let uploads = Rc::new(Cell::new(0));
    {
        let counted = uploads.clone();
        let mut server = Server::new(
            home.to_path_buf(),
            Cursor::new(input),
            &mut output,
            Box::new(move || {
                counted.set(counted.get() + 1);
                Ok(())
            }),
        );
        server.run().unwrap();
    }
    Run {
        output: String::from_utf8(output)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect(),
        uploads: uploads.get(),
    }
}

fn initialize(can_ask: bool) -> Value {
    let capabilities = if can_ask {
        json!({"elicitation": {}})
    } else {
        json!({})
    };
    json!({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
        "protocolVersion": "2025-06-18", "capabilities": capabilities,
        "clientInfo": {"name": "test", "version": "1"}}})
}

fn call(id: u64, name: &str, arguments: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": "tools/call",
        "params": {"name": name, "arguments": arguments}})
}

/// The answer to the request with this id.
fn answer(run: &Run, id: u64) -> &Value {
    run.output
        .iter()
        .find(|message| message["id"] == json!(id) && message.get("method").is_none())
        .unwrap_or_else(|| panic!("no answer to {id}: {:?}", run.output))
}

fn structured(run: &Run, id: u64) -> &Value {
    let result = &answer(run, id)["result"];
    assert_eq!(result["isError"], Value::Null, "{result}");
    &result["structuredContent"]
}

fn text_of(run: &Run, id: u64) -> String {
    answer(run, id)["result"]["content"][0]["text"]
        .as_str()
        .unwrap()
        .to_owned()
}

fn is_error(run: &Run, id: u64) -> bool {
    answer(run, id)["result"]["isError"] == json!(true)
}

fn ids(sessions: &Value) -> Vec<String> {
    sessions
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session["id"].as_str().unwrap().to_owned())
        .collect()
}

fn store(home: &Path) -> Store {
    Store::of(home, &current_context(home).unwrap())
}

#[test]
fn it_initializes_and_lists_its_tools() {
    let home = home();
    let run = run(
        home.path(),
        &[
            initialize(true),
            json!({"jsonrpc": "2.0", "method": "notifications/initialized"}),
            json!({"jsonrpc": "2.0", "id": 1, "method": "tools/list"}),
            json!({"jsonrpc": "2.0", "id": 2, "method": "resources/list"}),
        ],
    );
    let init = &answer(&run, 0)["result"];
    assert_eq!(init["protocolVersion"], "2025-06-18");
    assert_eq!(init["serverInfo"]["name"], SERVER_NAME);
    let names: Vec<&str> = answer(&run, 1)["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"search_sessions") && names.contains(&"upload"));
    assert_eq!(answer(&run, 2)["error"]["code"], METHOD_NOT_FOUND);
    // Only JSON-RPC goes to stdout: one line per answer.
    assert_eq!(run.output.len(), 3);
}

#[test]
fn it_lists_filters_and_searches_the_sessions() {
    let home = home();
    let work = format!("~{}work", std::path::MAIN_SEPARATOR);
    let run = run(
        home.path(),
        &[
            initialize(false),
            call(1, "list_projects", json!({})),
            call(2, "list_sessions", json!({"projects": [work]})),
            call(3, "list_sessions", json!({"title": "garden"})),
            call(4, "search_sessions", json!({"query": "salery"})),
            call(
                5,
                "read_session",
                json!({"session_id": "s2", "query": "salary"}),
            ),
            call(6, "list_sessions", json!({"states": ["sent"]})),
            call(7, "read_session", json!({"session_id": "nope"})),
        ],
    );
    let projects = structured(&run, 1)["projects"].as_array().unwrap().clone();
    // The newest first: the session of ~/notes changed last.
    assert_eq!(projects.len(), 2);
    assert_eq!(projects[1]["name"], json!(work));
    assert_eq!(projects[1]["notUploaded"], 2);
    assert_eq!(ids(&structured(&run, 2)["sessions"]), ["s2", "s1"]);
    assert_eq!(ids(&structured(&run, 3)["sessions"]), ["s3"]);
    let search = structured(&run, 4);
    assert_eq!(ids(&search["sessions"]), ["s2"]);
    assert_eq!(search["sessions"][0]["match"], "typo");
    assert!(text_of(&run, 5).contains("My **salary** review"));
    assert!(is_error(&run, 6));
    assert!(is_error(&run, 7));
}

#[test]
fn a_staged_selection_goes_only_after_the_person_confirms() {
    let home = home();
    let notes = format!("~{}notes", std::path::MAIN_SEPARATOR);
    let staging = [
        initialize(true),
        call(
            1,
            "stage",
            json!({"action": "include", "session_ids": ["s1"]}),
        ),
        call(
            2,
            "stage",
            json!({"action": "exclude", "session_ids": ["s2"], "projects": [notes]}),
        ),
        call(3, "preview_upload", json!({})),
        call(4, "upload", json!({})),
    ];
    let mut declined = staging.to_vec();
    declined.push(json!({"jsonrpc": "2.0", "id": "archestra-sessions-1",
        "result": {"action": "decline"}}));
    let run_declined = run(home.path(), &declined);

    let plan = structured(&run_declined, 3);
    assert_eq!(ids_of(&plan["sessions"], "sessionId"), ["s1"]);
    let mut excluded: Vec<String> = serde_json::from_value(plan["excluded"].clone()).unwrap();
    excluded.sort();
    assert_eq!(excluded, ["s2", "s3"]);
    let summary = plan["summary"].as_str().unwrap();
    assert!(summary.starts_with("Upload 1 session"), "{summary}");
    let asked = run_declined
        .output
        .iter()
        .find(|message| message["method"] == "elicitation/create")
        .expect("the person is asked");
    assert!(
        asked["params"]["message"]
            .as_str()
            .unwrap()
            .contains("Fix the parser")
    );
    assert!(text_of(&run_declined, 4).contains("did not confirm"));
    assert_eq!(run_declined.uploads, 0);
    let store = store(home.path());
    assert_eq!(store.entry("s1").unwrap().state(), SessionState::New);
    assert!(!Staged::read(&store).is_empty(), "the selection stays");

    // Confirmed, with a request that comes while the person is asked.
    let run_confirmed = run(
        home.path(),
        &[
            initialize(true),
            call(4, "upload", json!({})),
            json!({"jsonrpc": "2.0", "id": 5, "method": "ping"}),
            json!({"jsonrpc": "2.0", "id": "archestra-sessions-1",
                "result": {"action": "accept", "content": {"confirm": true}}}),
        ],
    );
    assert!(text_of(&run_confirmed, 4).contains("started"));
    assert_eq!(answer(&run_confirmed, 5)["result"], json!({}));
    assert_eq!(run_confirmed.uploads, 1);
    assert_eq!(store.entry("s1").unwrap().state(), SessionState::Waiting);
    assert_eq!(store.entry("s2").unwrap().state(), SessionState::Excluded);
    assert_eq!(store.entry("s3").unwrap().state(), SessionState::Excluded);
    assert!(store.state().excluded_projects.contains(&notes));
    assert!(Staged::read(&store).is_empty(), "the selection is used up");
}

fn ids_of(sessions: &Value, key: &str) -> Vec<String> {
    sessions
        .as_array()
        .unwrap()
        .iter()
        .map(|session| session[key].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn an_app_that_cannot_ask_gets_the_command_for_the_terminal() {
    let home = home();
    let run = run(
        home.path(),
        &[
            initialize(false),
            call(
                1,
                "stage",
                json!({"action": "include", "session_ids": ["s1"]}),
            ),
            call(2, "upload", json!({})),
        ],
    );
    assert!(is_error(&run, 2));
    assert!(text_of(&run, 2).contains("archestra sessions confirm"));
    assert_eq!(run.uploads, 0);
    assert_eq!(
        store(home.path()).entry("s1").unwrap().state(),
        SessionState::New
    );
}

#[test]
fn the_rule_files_and_skills_follow_the_selection() {
    let home = home();
    let personal = "~/.claude/CLAUDE.md".replace('/', std::path::MAIN_SEPARATOR_STR);
    let run = run(
        home.path(),
        &[
            initialize(true),
            call(1, "list_setup_files", json!({})),
            call(
                2,
                "stage",
                json!({"action": "include", "session_ids": ["s1"]}),
            ),
            call(3, "list_setup_files", json!({"query": "brief"})),
            call(
                4,
                "read_setup_file",
                json!({"path": personal, "query": "brief"}),
            ),
            call(
                5,
                "stage",
                json!({"action": "exclude", "setup_paths": [personal]}),
            ),
            call(6, "preview_upload", json!({})),
            call(
                7,
                "stage",
                json!({"action": "unstage", "session_ids": ["s1"]}),
            ),
            call(8, "status", json!({})),
        ],
    );
    // The selection starts as the review proposes it: the personal rule
    // file goes along with the sessions.
    assert_eq!(structured(&run, 1)["files"][0]["path"], json!(personal));
    let files = &structured(&run, 3)["files"];
    assert_eq!(files[0]["path"], json!(personal));
    assert_eq!(files[0]["goesWithNextUpload"], true);
    assert!(text_of(&run, 4).contains("Be **brief**."));
    let plan = structured(&run, 6);
    assert_eq!(plan["setup"][0]["goes"], false);
    assert!(
        plan["summary"]
            .as_str()
            .unwrap()
            .contains("Without 1 rule file or skill left out.")
    );
    let status = structured(&run, 8);
    assert_eq!(status["selection"]["include"], 0);
    assert_eq!(status["selection"]["excludeSetup"], 1);
    assert_eq!(status["sessions"]["new"], 3);
}

#[test]
fn a_long_session_is_read_in_parts() {
    let home = home();
    let long = "word ".repeat(2000);
    session(home.path(), "s4", "work", &long, 50);
    let run = run(
        home.path(),
        &[
            initialize(true),
            call(
                1,
                "read_session",
                json!({"session_id": "s4", "whole": true, "max_chars": 500}),
            ),
            call(
                2,
                "read_session",
                json!({"session_id": "s4", "whole": true, "offset": 500, "max_chars": 500}),
            ),
        ],
    );
    let first = text_of(&run, 1);
    assert!(first.contains("Read on with offset 500."), "{first}");
    assert!(text_of(&run, 2).contains("Read on with offset 1000."));
}

#[test]
fn the_selection_starts_as_the_review_proposes_and_each_change_shows_it_again() {
    let home = home();
    let notes = format!("~{}notes", std::path::MAIN_SEPARATOR);
    let run = run(
        home.path(),
        &[
            initialize(true),
            call(1, "preview_upload", json!({})),
            call(
                2,
                "stage",
                json!({"action": "exclude", "projects": [notes]}),
            ),
            call(
                3,
                "stage",
                json!({"action": "exclude", "session_ids": ["s2"]}),
            ),
        ],
    );
    // Every session not on Archestra goes before any change.
    let start = structured(&run, 1);
    let mut all = ids_of(&start["sessions"], "sessionId");
    all.sort();
    assert_eq!(all, ["s1", "s2", "s3"]);
    // A change returns the whole selection, filtered by every change so
    // far, and says to wait for the person.
    let after_project = structured(&run, 2);
    let mut left = ids_of(&after_project["sessions"], "sessionId");
    left.sort();
    assert_eq!(left, ["s1", "s2"]);
    assert!(after_project["next"].as_str().unwrap().contains("wait"));
    let after_session = structured(&run, 3);
    assert_eq!(ids_of(&after_session["sessions"], "sessionId"), ["s1"]);
    let summary = after_session["summary"].as_str().unwrap();
    assert!(summary.contains("work: 1 session"), "{summary}");
    // Nothing was asked and nothing uploaded.
    assert!(
        !run.output
            .iter()
            .any(|m| m["method"] == "elicitation/create")
    );
    assert_eq!(run.uploads, 0);
    assert_eq!(
        store(home.path()).entry("s1").unwrap().state(),
        SessionState::New
    );
}

#[test]
fn the_agent_sets_the_whole_list_by_id_or_by_path_and_the_rest_waits() {
    let home = home();
    let listed = run(
        home.path(),
        &[initialize(true), call(1, "list_sessions", json!({}))],
    );
    let sessions = structured(&listed, 1)["sessions"]
        .as_array()
        .unwrap()
        .clone();
    let path_of = |id: &str| {
        sessions.iter().find(|session| session["id"] == id).unwrap()["path"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    // The path of a transcript is a file the agent can read itself.
    assert!(
        fs::read_to_string(path_of("s3"))
            .unwrap()
            .contains("garden")
    );

    let run = run(
        home.path(),
        &[
            initialize(true),
            call(
                1,
                "set_selection",
                json!({"session_ids": ["s1"], "paths": [path_of("s3")]}),
            ),
            call(2, "set_selection", json!({"paths": ["/nowhere/x.jsonl"]})),
            call(3, "upload", json!({})),
            json!({"jsonrpc": "2.0", "id": "archestra-sessions-1",
                "result": {"action": "accept", "content": {"confirm": true}}}),
        ],
    );
    let selection = structured(&run, 1);
    let mut going = ids_of(&selection["sessions"], "sessionId");
    going.sort();
    assert_eq!(going, ["s1", "s3"]);
    assert_eq!(selection["later"], json!(["s2"]));
    assert!(selection["next"].as_str().unwrap().contains("wait"));
    assert!(is_error(&run, 2), "an unknown path changes nothing");
    assert_eq!(run.uploads, 1);
    let store = store(home.path());
    assert_eq!(store.entry("s1").unwrap().state(), SessionState::Waiting);
    assert_eq!(store.entry("s3").unwrap().state(), SessionState::Waiting);
    // Not in the list and kept for later: neither sent nor left out.
    assert_eq!(store.entry("s2").unwrap().state(), SessionState::New);
}

#[test]
fn others_exclude_leaves_out_every_session_not_in_the_list() {
    let home = home();
    let run = run(
        home.path(),
        &[
            initialize(true),
            call(
                1,
                "set_selection",
                json!({"session_ids": ["s1"], "others": "exclude"}),
            ),
        ],
    );
    let selection = structured(&run, 1);
    let mut excluded: Vec<String> = serde_json::from_value(selection["excluded"].clone()).unwrap();
    excluded.sort();
    assert_eq!(excluded, ["s2", "s3"]);
    assert!(
        selection["summary"]
            .as_str()
            .unwrap()
            .contains("Leave out 2 sessions")
    );
}
