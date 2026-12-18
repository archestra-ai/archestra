//! Direct tool calls for an app whose model calls go through the LLM proxy
//! (Codex). Archestra must see each MCP tool call, so the app calls the
//! tools itself: no code mode (its JS host would make the calls), no web
//! search of its own, and a model catalog that says so for every model.
//!
//! The catalog is Codex's own (`codex debug models`, or the one it ships
//! with), with every model's `tool_mode` set to `"direct"` and
//! `supports_search_tool` to false, kept in
//! `{archestraDir}/connect/startup/<clientId>.models.json` and built again
//! when it is a day old. A catalog that cannot be built only leaves out its
//! argument: the launch never waits long and never fails for it.

use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime};

use super::instructions::write_private;
use super::prompt::toml_basic_string;

/// How long a catalog serves before it is built again.
pub const MAX_AGE: Duration = Duration::from_secs(86_400);
/// The catalog from OpenAI, through the app's own sign-in.
pub const ONLINE_ARGUMENTS: [&str; 4] = ["debug", "models", "-c", "model_provider=\"openai\""];
pub const ONLINE_TIMEOUT: Duration = Duration::from_secs(5);
/// The catalog the app ships with, when the online one cannot be had.
pub const BUNDLED_ARGUMENTS: [&str; 3] = ["debug", "models", "--bundled"];
pub const BUNDLED_TIMEOUT: Duration = Duration::from_secs(3);
/// More output than a catalog can be.
const MAX_OUTPUT: u64 = 16 * 1024 * 1024;

/// Starts `program` with `arguments`: its stdout when it ends well within
/// `limit`. Tests put a stand-in here.
pub type Runner = dyn Fn(&str, &[&str], Duration) -> Option<Vec<u8>> + Send + Sync;
/// A [`Runner`] for a while: a test's can borrow what it records into.
pub type Run<'a> = dyn Fn(&str, &[&str], Duration) -> Option<Vec<u8>> + 'a;

/// The arguments for direct tool calls, before the user's. `catalog`: the
/// model catalog file, when there is one.
pub fn direct_tool_arguments(catalog: Option<&Path>) -> Vec<String> {
    let mut arguments = vec![
        "-c".to_owned(),
        "features.code_mode_host=false".to_owned(),
        "-c".to_owned(),
        "web_search=\"disabled\"".to_owned(),
    ];
    if let Some(file) = catalog {
        arguments.push("-c".to_owned());
        arguments.push(format!(
            "model_catalog_json={}",
            toml_basic_string(&file.to_string_lossy())
        ));
    }
    arguments
}

/// The catalog file, built with `command` when it is missing or a day old.
/// None: no catalog could be built.
pub fn ensure(run: &Run<'_>, command: &str, file: &Path, now: SystemTime) -> Option<PathBuf> {
    if is_fresh(file, now) {
        return Some(file.to_owned());
    }
    let catalog = run(command, &ONLINE_ARGUMENTS, ONLINE_TIMEOUT)
        .and_then(|output| direct_catalog(&output))
        .or_else(|| {
            run(command, &BUNDLED_ARGUMENTS, BUNDLED_TIMEOUT)
                .and_then(|output| direct_catalog(&output))
        })?;
    write_private(file, &catalog).ok()?;
    Some(file.to_owned())
}

/// A catalog file with content, changed less than a day before `now`.
pub fn is_fresh(file: &Path, now: SystemTime) -> bool {
    std::fs::metadata(file)
        .ok()
        .filter(|meta| meta.is_file() && meta.len() > 0)
        .and_then(|meta| meta.modified().ok())
        .and_then(|changed| now.duration_since(changed).ok())
        .is_some_and(|age| age < MAX_AGE)
}

/// The app's catalog (`{"models": [...]}`) with direct tool calls for each
/// model. None: not a catalog, or one without models.
pub fn direct_catalog(output: &[u8]) -> Option<Vec<u8>> {
    let mut catalog: serde_json::Value = serde_json::from_slice(output).ok()?;
    let models = catalog.get_mut("models")?.as_array_mut()?;
    if models.is_empty() {
        return None;
    }
    for model in models.iter_mut() {
        let model = model.as_object_mut()?;
        let named = model
            .get("slug")
            .and_then(serde_json::Value::as_str)
            .is_some_and(|slug| !slug.is_empty());
        if !named {
            return None;
        }
        model.insert("tool_mode".to_owned(), "direct".into());
        model.insert("supports_search_tool".to_owned(), false.into());
    }
    serde_json::to_vec(&catalog).ok()
}

/// The [`Runner`] of a launch: the app's program from `PATH`, stdin closed,
/// stderr discarded, stopped at the limit.
pub fn run_program(command: &str, arguments: &[&str], limit: Duration) -> Option<Vec<u8>> {
    let deadline = Instant::now() + limit;
    let mut command = Command::new(crate::bridge::command_line::program(command));
    command
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::bridge::process_tree::share_console(&mut command);
    let mut child = command.spawn().ok()?;
    let stdout = child.stdout.take()?;
    // The output is read while the program runs: a full pipe would stop it.
    let (sender, receiver) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut output = Vec::new();
        let read = stdout.take(MAX_OUTPUT + 1).read_to_end(&mut output);
        let _ = sender.send(read.map(|_| output));
    });
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return None,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    // A program it started can keep the pipe open: wait no longer than the
    // limit for the end of the output.
    let rest = deadline
        .saturating_duration_since(Instant::now())
        .max(Duration::from_millis(200));
    let output = receiver.recv_timeout(rest).ok()?.ok()?;
    (output.len() as u64 <= MAX_OUTPUT).then_some(output)
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    const CATALOG: &str = r#"{"models":[
        {"slug":"gpt-5","tool_mode":"code_mode_only","supports_search_tool":true,"priority":1},
        {"slug":"gpt-5-mini"}
    ],"etag":"x"}"#;

    /// A runner that answers each call from `answers` in turn and records
    /// the calls.
    struct Script {
        answers: Mutex<Vec<Option<&'static str>>>,
        calls: Mutex<Vec<String>>,
    }

    impl Script {
        fn new(answers: &[Option<&'static str>]) -> Self {
            Self {
                answers: Mutex::new(answers.iter().rev().copied().collect()),
                calls: Mutex::new(Vec::new()),
            }
        }

        fn run(&self, command: &str, arguments: &[&str], _: Duration) -> Option<Vec<u8>> {
            self.calls
                .lock()
                .unwrap()
                .push(format!("{command} {}", arguments.join(" ")));
            self.answers
                .lock()
                .unwrap()
                .pop()
                .flatten()
                .map(|text| text.as_bytes().to_vec())
        }

        fn calls(&self) -> Vec<String> {
            self.calls.lock().unwrap().clone()
        }
    }

    fn ensure_with(script: &Script, file: &Path, now: SystemTime) -> Option<PathBuf> {
        ensure(
            &|command: &str, arguments: &[&str], limit| script.run(command, arguments, limit),
            "codex",
            file,
            now,
        )
    }

    fn models(file: &Path) -> Vec<serde_json::Value> {
        let catalog: serde_json::Value =
            serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        catalog["models"].as_array().unwrap().clone()
    }

    #[test]
    fn every_model_calls_tools_directly() {
        let output = direct_catalog(CATALOG.as_bytes()).unwrap();
        let catalog: serde_json::Value = serde_json::from_slice(&output).unwrap();
        assert_eq!(catalog["etag"], "x");
        for model in catalog["models"].as_array().unwrap() {
            assert_eq!(model["tool_mode"], "direct");
            assert_eq!(model["supports_search_tool"], false);
        }
        assert_eq!(catalog["models"][0]["priority"], 1);
        for bad in [
            "",
            "not json",
            "[]",
            r#"{"models":[]}"#,
            r#"{"models":{}}"#,
            r#"{"models":[1]}"#,
            r#"{"models":[{"slug":""}]}"#,
            r#"{"models":[{"slug":"a"},{"name":"b"}]}"#,
        ] {
            assert_eq!(direct_catalog(bad.as_bytes()), None, "{bad}");
        }
    }

    #[test]
    fn builds_the_catalog_once_a_day() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("startup").join("codex.models.json");
        let now = SystemTime::now();
        let script = Script::new(&[Some(CATALOG)]);
        assert_eq!(ensure_with(&script, &file, now), Some(file.clone()));
        assert_eq!(
            script.calls(),
            ["codex debug models -c model_provider=\"openai\""]
        );
        assert_eq!(models(&file)[1]["tool_mode"], "direct");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // Within the day: the same file, nothing runs.
        let script = Script::new(&[]);
        let later = now + MAX_AGE - Duration::from_secs(60);
        assert_eq!(ensure_with(&script, &file, later), Some(file.clone()));
        assert!(script.calls().is_empty());

        // A day later: built again.
        let script = Script::new(&[Some(r#"{"models":[{"slug":"gpt-6"}]}"#)]);
        let next_day = now + MAX_AGE + Duration::from_secs(60);
        assert_eq!(ensure_with(&script, &file, next_day), Some(file.clone()));
        assert_eq!(models(&file)[0]["slug"], "gpt-6");
        assert_eq!(
            std::fs::read_dir(file.parent().unwrap()).unwrap().count(),
            1
        );
    }

    #[test]
    fn falls_back_to_the_bundled_catalog_then_to_none() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("codex.models.json");
        let now = SystemTime::now();

        for online in [None, Some("{\"models\":[]}")] {
            let script = Script::new(&[online, Some(CATALOG)]);
            assert_eq!(ensure_with(&script, &file, now), Some(file.clone()));
            assert_eq!(
                script.calls(),
                [
                    "codex debug models -c model_provider=\"openai\"",
                    "codex debug models --bundled"
                ]
            );
            std::fs::remove_file(&file).unwrap();
        }

        let script = Script::new(&[None, Some("garbage")]);
        assert_eq!(ensure_with(&script, &file, now), None);
        assert!(!file.exists());

        // An old catalog that cannot be built again is not used.
        std::fs::write(&file, CATALOG).unwrap();
        let script = Script::new(&[None, None]);
        assert_eq!(ensure_with(&script, &file, now + MAX_AGE * 2), None);
        // Nor an empty file.
        std::fs::write(&file, "").unwrap();
        assert!(!is_fresh(&file, now));
    }

    #[test]
    fn the_direct_tool_arguments() {
        assert_eq!(
            direct_tool_arguments(None),
            [
                "-c",
                "features.code_mode_host=false",
                "-c",
                "web_search=\"disabled\""
            ]
        );
        let with = direct_tool_arguments(Some(Path::new("C:\\Users\\a b\\codex.models.json")));
        assert_eq!(
            with[4..],
            [
                "-c",
                "model_catalog_json=\"C:\\\\Users\\\\a b\\\\codex.models.json\""
            ]
        );
    }

    #[cfg(unix)]
    fn stand_in(dir: &Path, body: &str) -> String {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("codex");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path.to_string_lossy().into_owned()
    }

    #[cfg(unix)]
    #[test]
    fn runs_the_program_within_its_limit() {
        let dir = tempfile::tempdir().unwrap();
        let echo = stand_in(dir.path(), "printf '%s|' \"$@\"");
        assert_eq!(
            run_program(&echo, &BUNDLED_ARGUMENTS, BUNDLED_TIMEOUT).as_deref(),
            Some(&b"debug|models|--bundled|"[..])
        );

        let failing = tempfile::tempdir().unwrap();
        let fails = stand_in(failing.path(), "echo '{}'; exit 3");
        assert_eq!(run_program(&fails, &[], BUNDLED_TIMEOUT), None);

        // A large output does not stop the program.
        let large = tempfile::tempdir().unwrap();
        let big = stand_in(large.path(), "head -c 300000 /dev/zero");
        assert_eq!(
            run_program(&big, &[], BUNDLED_TIMEOUT).map(|output| output.len()),
            Some(300_000)
        );

        let slow = tempfile::tempdir().unwrap();
        let hangs = stand_in(slow.path(), "exec sleep 30");
        let started = Instant::now();
        assert_eq!(run_program(&hangs, &[], Duration::from_millis(300)), None);
        assert!(started.elapsed() < Duration::from_secs(5));

        assert_eq!(
            run_program(
                &dir.path().join("missing").to_string_lossy(),
                &[],
                BUNDLED_TIMEOUT
            ),
            None
        );
    }
}
