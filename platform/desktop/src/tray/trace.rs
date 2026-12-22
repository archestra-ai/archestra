//! A record of the menu over time, for the tests that run the tray icon
//! against an Archestra that runs (`--features dev-commands` only: a
//! release has no such code).
//!
//! With `ARCHESTRA_TRAY_MENU_TRACE` set to a file, the tray icon reads the
//! menu every few milliseconds, as an open menu follows the state, and
//! writes a line of JSON to the file each time the menu differs from the
//! last one: `{"at": <milliseconds since 1970>, "lines": [...]}`. A test
//! then finds each line that showed and went away again.
//! `ARCHESTRA_TRAY_CHECK_EVERY_MS` sets the wait between two checks of the
//! Archestra, so that such a test sees many of them.

use std::io::Write;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use super::model::{Entry, Mark};

/// The variable that names the file of the record.
const TRACE_FILE: &str = "ARCHESTRA_TRAY_MENU_TRACE";

/// The variable that sets the wait between two checks of the Archestra, in
/// milliseconds: a test does not wait a minute for each.
const CHECK_EVERY: &str = "ARCHESTRA_TRAY_CHECK_EVERY_MS";

/// The wait between two checks that the variable asks for.
pub fn check_every() -> Option<Duration> {
    let wait = std::env::var(CHECK_EVERY).ok()?.parse().ok()?;
    Some(Duration::from_millis(wait))
}

/// How often the menu is read.
const EVERY: Duration = Duration::from_millis(20);

/// Starts the record on a thread of its own, when the variable asks for
/// it. `menu` reads the menu as the tray icon builds it.
pub fn start(menu: impl Fn() -> Vec<Entry> + Send + 'static) {
    let Some(path) = std::env::var_os(TRACE_FILE).filter(|path| !path.is_empty()) else {
        return;
    };
    let spawned = std::thread::Builder::new()
        .name("menu-trace".to_owned())
        .spawn(move || {
            let mut file = match std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(&path)
            {
                Ok(file) => file,
                Err(error) => {
                    tracing::warn!(%error, "the record of the menu was not opened");
                    return;
                }
            };
            let mut last: Option<Vec<String>> = None;
            loop {
                let lines = drawn(&menu());
                if last.as_ref() != Some(&lines) {
                    let at = SystemTime::now()
                        .duration_since(UNIX_EPOCH)
                        .map_or(0, |since| since.as_millis());
                    let record = serde_json::json!({ "at": at as u64, "lines": lines });
                    if writeln!(file, "{record}").is_err() {
                        return;
                    }
                    last = Some(lines);
                }
                std::thread::sleep(EVERY);
            }
        });
    if let Err(error) = spawned {
        tracing::warn!(%error, "the record of the menu was not started");
    }
}

/// The menu as text: one line for each entry, the lines of a submenu
/// indented under it. A picture is `[app sign]` before the label; a line
/// that a click does nothing on ends with ` (no action)`.
fn drawn(entries: &[Entry]) -> Vec<String> {
    let mut lines = Vec::new();
    draw(entries, "", &mut lines);
    lines
}

fn draw(entries: &[Entry], indent: &str, lines: &mut Vec<String>) {
    let picture = |app: Option<&str>, sign: Option<String>| {
        let parts: Vec<&str> = app.into_iter().chain(sign.as_deref()).collect();
        if parts.is_empty() {
            String::new()
        } else {
            format!("[{}] ", parts.join(" "))
        }
    };
    for entry in entries {
        match entry {
            Entry::Note(text) | Entry::Counts { text, .. } => {
                lines.push(format!("{indent}{text} (no action)"));
            }
            Entry::Separator => lines.push(format!("{indent}---")),
            Entry::Item {
                label,
                subtitle,
                action,
                mark,
                icon,
                ..
            } => {
                let picture = icon.map_or_else(String::new, |icon| {
                    picture(icon.app, icon.sign.map(|sign| format!("{sign:?}")))
                });
                let mark = match mark {
                    Mark::None => "",
                    Mark::Check(true) => " [x]",
                    Mark::Check(false) => " [ ]",
                };
                let action = if action.is_some() { "" } else { " (no action)" };
                lines.push(format!("{indent}{picture}{label}{mark}{action}"));
                lines.extend(subtitle.as_ref().map(|line| format!("{indent}  {line}")));
            }
            Entry::Submenu {
                label,
                detail,
                icon,
                entries,
            } => {
                let picture = icon.map_or_else(String::new, |icon| {
                    picture(icon.app, icon.sign.map(|sign| format!("{sign:?}")))
                });
                let detail = detail
                    .as_ref()
                    .filter(|detail| !detail.is_empty())
                    .map(|detail| format!(" | {detail}"))
                    .unwrap_or_default();
                lines.push(format!("{indent}{picture}{label}{detail} >"));
                draw(entries, &format!("{indent}    "), lines);
            }
            Entry::Stated { label, icon, .. } => {
                let picture = picture(icon.app, icon.sign.map(|sign| format!("{sign:?}")));
                lines.push(format!("{indent}{picture}{label} (no action)"));
            }
            Entry::Switch {
                label, sign, on, ..
            } => {
                let mark = if *on { "[x]" } else { "[ ]" };
                lines.push(format!("{indent}[{sign:?}] {label} {mark}"));
            }
            Entry::Act { label, sign, .. } => lines.push(format!("{indent}[{sign:?}] {label}")),
        }
    }
}
