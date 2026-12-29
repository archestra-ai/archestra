//! `archestra dev`: only a build with the Cargo feature `dev-commands` has
//! it. Run these with and without the feature: `cargo test --features
//! dev-commands` carries each plan of `tests/fixtures/plans` out with the
//! real program and takes it off again; a build without the feature does
//! not know the command.

use std::path::Path;
use std::process::{Command, Stdio};

/// The program of this build, on a scratch home folder, with `path` as
/// its `PATH`.
fn run(home: &Path, path: &std::ffi::OsStr, args: &[&str]) -> (Option<i32>, String, String) {
    let output = Command::new(env!("CARGO_BIN_EXE_archestra"))
        .args(args)
        .env_clear()
        .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
        .env("HOME", home)
        .env("USERPROFILE", home)
        .env("PATH", path)
        .stdin(Stdio::null())
        .output()
        .expect("the program runs");
    (
        output.status.code(),
        String::from_utf8_lossy(&output.stdout).into_owned(),
        String::from_utf8_lossy(&output.stderr).into_owned(),
    )
}

#[cfg(not(feature = "dev-commands"))]
#[test]
fn a_build_without_the_feature_has_no_dev_command() {
    let home = tempfile::tempdir().expect("temp home");
    for args in [
        &["dev", "apply-plan", "plan.json"][..],
        &["dev", "undo", "claude-code"],
    ] {
        let (code, out, err) = run(home.path(), std::ffi::OsStr::new(""), args);
        assert_eq!(code, Some(2), "{args:?}\n{out}\n{err}");
        assert!(err.starts_with("unknown command: dev\n"), "{err}");
    }
    let (_, help, _) = run(home.path(), std::ffi::OsStr::new(""), &["--help"]);
    assert!(!help.contains("  dev "), "{help}");
    // Nothing was written to the home folder.
    assert_eq!(
        std::fs::read_dir(home.path()).expect("home").count(),
        0,
        "the home folder stays empty"
    );
}

#[cfg(feature = "dev-commands")]
#[test]
fn apply_plan_and_undo_carry_out_each_plan_and_take_it_off_again() {
    use archestra_desktop::connect::receipt;

    use crate::connect::{Computer, plans};

    for (name, plan) in plans() {
        let computer = Computer::for_plan(&plan, false);
        let home = computer.home();
        let path = computer.env(false).var("PATH").expect("PATH").to_owned();
        let before = computer.tree();
        let files = tempfile::tempdir().expect("temp folder");
        let plan_file = files.path().join(&name);
        std::fs::copy(
            Path::new(crate::connect::FIXTURES)
                .join("plans")
                .join(&name),
            &plan_file,
        )
        .expect("copy the plan");

        let plan_arg = plan_file.to_string_lossy().into_owned();
        let (code, out, err) = run(&home, &path, &["dev", "apply-plan", &plan_arg]);
        assert_eq!(code, Some(0), "{name}\n{out}\n{err}");
        let (label, id) = match plan.client_id.as_str() {
            "codex" => ("Codex", "codex"),
            "chatgpt" => ("ChatGPT", "chatgpt"),
            _ => ("Claude Code", "claude-code"),
        };
        assert!(
            out.contains(&format!("  {label}   connected")),
            "{name}\n{out}"
        );
        let receipt = receipt::load(&home, id)
            .expect("a readable receipt")
            .unwrap_or_else(|| panic!("{name}: no receipt"));
        assert_eq!(receipt.setup_id, plan.setup_id, "{name}");
        assert_ne!(computer.tree(), before, "{name}");
        // Nothing was installed: the program of the scratch home is the
        // stand-in it had.
        assert_eq!(
            std::fs::read(home.join(".archestra/bin/archestra")).expect("program"),
            b"program"
        );

        let (code, out, err) = run(&home, &path, &["dev", "undo", id]);
        assert_eq!(code, Some(0), "{name}\n{out}\n{err}");
        assert!(
            out.contains(&format!("  {label}   disconnected")),
            "{name}\n{out}"
        );
        let now = computer.tree();
        assert!(
            now == before,
            "{name}\n{}",
            crate::connect::differences(&before, &now)
        );
    }
}

#[cfg(feature = "dev-commands")]
#[test]
fn apply_plan_refuses_a_file_that_is_no_plan() {
    let home = tempfile::tempdir().expect("temp home");
    let files = tempfile::tempdir().expect("temp folder");
    let plan_file = files.path().join("plan.json");
    std::fs::write(&plan_file, "{\"format\": 1}").expect("write");
    let plan_arg = plan_file.to_string_lossy().into_owned();
    let (code, out, err) = run(
        home.path(),
        std::ffi::OsStr::new(""),
        &["dev", "apply-plan", &plan_arg],
    );
    assert_eq!(code, Some(2), "{out}\n{err}");
    assert_eq!(
        std::fs::read_dir(home.path()).expect("home").count(),
        0,
        "the home folder stays empty"
    );
}
