//! After the app exits, at most once a day: bring the skills marketplace and
//! its plugins up to date through the app's own commands
//! (`claude plugin marketplace update`, `claude plugin update -y`), or the
//! commands the descriptor lists (Codex).
//!
//! The time taken before the commands goes into a stamp file, and only when
//! every command succeeded, so a failure is tried again at the next exit.

use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use super::descriptor::Refresh;

/// How long a refresh waits before it tries again.
pub const REFRESH_INTERVAL_SECONDS: u64 = 86_400;
/// All commands together; then the one that runs is stopped.
pub const REFRESH_TIMEOUT: Duration = Duration::from_secs(60);

/// The seconds in the stamp file; a missing or broken stamp counts as 0.
pub fn stamp_value(stamp: &Path) -> u64 {
    std::fs::read_to_string(stamp)
        .ok()
        .and_then(|text| text.trim().parse().ok())
        .unwrap_or(0)
}

pub fn is_due(stamp: &Path, now: u64) -> bool {
    now.saturating_sub(stamp_value(stamp)) >= REFRESH_INTERVAL_SECONDS
}

pub fn now_seconds() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

/// The commands, in order: the descriptor's own, or else the marketplace
/// first, then each plugin.
pub fn commands(refresh: &Refresh) -> Vec<Vec<String>> {
    if let Some(commands) = &refresh.commands {
        return commands
            .iter()
            .filter(|arguments| !arguments.is_empty())
            .cloned()
            .collect();
    }
    let mut out = vec![vec![
        "plugin".to_owned(),
        "marketplace".to_owned(),
        "update".to_owned(),
        refresh.marketplace.clone(),
    ]];
    for plugin in refresh.plugins.iter().filter(|plugin| !plugin.is_empty()) {
        out.push(vec![
            "plugin".to_owned(),
            "update".to_owned(),
            "-y".to_owned(),
            format!("{plugin}@{}", refresh.marketplace),
        ]);
    }
    out
}

/// Runs the commands with `program`, stdin closed and output discarded,
/// within `limit` in all. Writes the stamp when every command succeeded.
///
/// The commands make the app fetch the marketplace, whose URL carries a
/// credential: git keeps the credential of each of `addresses` out of the
/// credential helpers of the user, as in a connect
/// ([`crate::connect::git_credentials`]).
pub fn run(
    program: &Path,
    refresh: &Refresh,
    addresses: &[String],
    stamp: &Path,
    limit: Duration,
) -> bool {
    let started = now_seconds();
    let deadline = Instant::now() + limit;
    for arguments in commands(refresh) {
        let mut command = Command::new(program);
        command
            .args(&arguments)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        crate::connect::git_credentials::keep_from_credential_store(&mut command, addresses);
        crate::bridge::process_tree::share_console(&mut command);
        let child = command.spawn();
        let Ok(child) = child else {
            return false;
        };
        if !wait_until(child, deadline) {
            return false;
        }
    }
    write_stamp(stamp, started).is_ok()
}

/// Waits for the child until the deadline; then stops it.
fn wait_until(mut child: Child, deadline: Instant) -> bool {
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

fn write_stamp(stamp: &Path, seconds: u64) -> std::io::Result<()> {
    let folder = stamp.parent().ok_or(std::io::ErrorKind::NotFound)?;
    std::fs::create_dir_all(folder)?;
    let temporary = stamp.with_extension(format!("refresh.{}.tmp", std::process::id()));
    std::fs::write(&temporary, format!("{seconds}\n"))?;
    std::fs::rename(&temporary, stamp).inspect_err(|_| {
        let _ = std::fs::remove_file(&temporary);
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn refresh() -> Refresh {
        Refresh {
            marketplace: "acme".into(),
            plugins: vec!["acme".into(), "tools".into()],
            commands: None,
        }
    }

    fn codex_refresh() -> Refresh {
        let list = |words: &[&str]| words.iter().map(|word| (*word).to_owned()).collect();
        Refresh {
            marketplace: "acme".into(),
            plugins: vec!["tools".into()],
            commands: Some(vec![
                list(&["plugin", "marketplace", "upgrade", "acme"]),
                list(&["plugin", "remove", "tools@acme"]),
                Vec::new(),
                list(&["plugin", "add", "tools@acme"]),
            ]),
        }
    }

    #[test]
    fn the_descriptor_can_list_the_commands() {
        assert_eq!(
            commands(&codex_refresh()),
            [
                vec!["plugin", "marketplace", "upgrade", "acme"],
                vec!["plugin", "remove", "tools@acme"],
                vec!["plugin", "add", "tools@acme"],
            ]
        );
    }

    #[test]
    fn lists_the_marketplace_then_each_plugin() {
        assert_eq!(
            commands(&refresh()),
            [
                vec!["plugin", "marketplace", "update", "acme"],
                vec!["plugin", "update", "-y", "acme@acme"],
                vec!["plugin", "update", "-y", "tools@acme"],
            ]
        );
    }

    #[test]
    fn runs_once_a_day() {
        let dir = tempfile::tempdir().unwrap();
        let stamp = dir.path().join("claude-code.refresh");
        let now = 1_000_000_000;
        assert!(is_due(&stamp, now));
        std::fs::write(&stamp, "garbage").unwrap();
        assert!(is_due(&stamp, now));
        std::fs::write(&stamp, "1000\n").unwrap();
        assert!(!is_due(&stamp, 1000 + REFRESH_INTERVAL_SECONDS - 1));
        assert!(is_due(&stamp, 1000 + REFRESH_INTERVAL_SECONDS));
    }

    #[cfg(unix)]
    fn stand_in(dir: &Path, body: &str) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join("claude");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[test]
    fn stamps_only_after_every_command_succeeded() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let stamp = dir.path().join("state").join("claude-code.refresh");
        let ok = stand_in(dir.path(), &format!("echo \"$*\" >> {}", log.display()));
        assert!(run(&ok, &refresh(), &[], &stamp, REFRESH_TIMEOUT));
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            "plugin marketplace update acme\nplugin update -y acme@acme\nplugin update -y tools@acme\n"
        );
        assert!(stamp_value(&stamp) > 0);

        std::fs::remove_file(&log).unwrap();
        let codex_stamp = dir.path().join("state").join("codex.refresh");
        assert!(run(
            &ok,
            &codex_refresh(),
            &[],
            &codex_stamp,
            REFRESH_TIMEOUT
        ));
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            "plugin marketplace upgrade acme\nplugin remove tools@acme\nplugin add tools@acme\n"
        );
        assert!(stamp_value(&codex_stamp) > 0);

        let failing = dir.path().join("failing");
        std::fs::create_dir(&failing).unwrap();
        let bad = stand_in(&failing, "exit 1");
        let stamp_two = dir.path().join("state").join("other.refresh");
        assert!(!run(&bad, &refresh(), &[], &stamp_two, REFRESH_TIMEOUT));
        assert!(!stamp_two.exists());
    }

    /// Each command gets the empty helper of the marketplace's address as
    /// the last setting that git reads from its environment, and no
    /// setting when no address is known.
    #[cfg(unix)]
    #[test]
    fn each_command_keeps_git_from_the_credential_helpers() {
        let dir = tempfile::tempdir().unwrap();
        let log = dir.path().join("log");
        let stamp = dir.path().join("claude-code.refresh");
        let body = format!(
            r#"last=$((${{GIT_CONFIG_COUNT:-0}} - 1))
eval "key=\${{GIT_CONFIG_KEY_$last:-none}} value=\${{GIT_CONFIG_VALUE_$last:-}}"
echo "$1 $2 $key=[$value]" >> {}"#,
            log.display()
        );
        let program = stand_in(dir.path(), &body);
        let address = "https://archestra.example/skills/marketplace.git".to_owned();
        assert!(run(
            &program,
            &refresh(),
            std::slice::from_ref(&address),
            &stamp,
            REFRESH_TIMEOUT
        ));
        let setting = format!("credential.{address}.helper=[]");
        assert_eq!(
            std::fs::read_to_string(&log).unwrap(),
            format!(
                "plugin marketplace {setting}\nplugin update {setting}\nplugin update {setting}\n"
            )
        );
    }

    #[cfg(unix)]
    #[test]
    fn stops_a_command_that_hangs() {
        let dir = tempfile::tempdir().unwrap();
        let slow = stand_in(dir.path(), "exec sleep 30");
        let stamp = dir.path().join("claude-code.refresh");
        let started = Instant::now();
        assert!(!run(
            &slow,
            &refresh(),
            &[],
            &stamp,
            Duration::from_millis(300)
        ));
        assert!(started.elapsed() < Duration::from_secs(5));
        assert!(!stamp.exists());
    }
}
