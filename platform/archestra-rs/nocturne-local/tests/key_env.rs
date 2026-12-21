//! The keys a run reads never reach a child process. Its own test binary: changing the
//! environment is safe only while one thread uses it, and this is the binary's one test.

use std::process::Command;

use nocturne_local::decision::{
    DecisionProvider, JEV_KEY_ENV, OPENAI_KEY_ENV, OPENROUTER_KEY_ENV, read_decision_key,
    scrub_key_env,
};

const KEY_ENVS: [&str; 3] = [JEV_KEY_ENV, OPENROUTER_KEY_ENV, OPENAI_KEY_ENV];

/// The names of the variables a child process is started with.
fn child_env() -> Vec<String> {
    let out = Command::new("env").output().unwrap();
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.split_once('=').map(|(name, _)| name.to_owned()))
        .collect()
}

fn set_all() {
    for name in KEY_ENVS {
        // SAFETY: this binary's only test; nothing else reads the environment meanwhile.
        unsafe { std::env::set_var(name, format!("Bearer secret-{name}")) };
    }
    assert!(
        KEY_ENVS
            .iter()
            .all(|k| child_env().contains(&k.to_string()))
    );
}

#[test]
fn every_key_variable_is_taken_out_whether_or_not_it_was_read() {
    // Read from its variable, then scrubbed.
    set_all();
    let key = read_decision_key(DecisionProvider::Jev, None).unwrap();
    assert_eq!(key.expose(), format!("secret-{JEV_KEY_ENV}"));
    // SAFETY: as above.
    unsafe { scrub_key_env() };
    let left = child_env();
    assert!(
        KEY_ENVS.iter().all(|k| !left.contains(&k.to_string())),
        "{left:?}"
    );

    // Read from a file, or no decisions at all: the variables go just the same.
    set_all();
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("key");
    std::fs::write(&file, "from-file\n").unwrap();
    let key = read_decision_key(DecisionProvider::OpenRouter, Some(&file)).unwrap();
    assert_eq!(key.expose(), "from-file");
    // SAFETY: as above.
    unsafe { scrub_key_env() };
    let left = child_env();
    assert!(
        KEY_ENVS.iter().all(|k| !left.contains(&k.to_string())),
        "{left:?}"
    );
}
