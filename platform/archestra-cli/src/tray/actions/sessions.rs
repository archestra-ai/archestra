//! The Claude Code sessions in the tray icon, under "Upload sessions" in
//! the menu: Upload all runs `archestra sessions upload --now` and says how
//! it went; Filter out… opens a terminal with `archestra sessions filter`,
//! where Claude Code leaves the private sessions out and asks before it
//! uploads the rest; Edit privacy prompt… opens the list of what is
//! private; and the periodic upload, every 12 hours when it is on, has
//! Claude check them with no one watching ([`sessions::review`]), then
//! asks before the checked sessions go, or sends them. What goes and what
//! stays is the work of [`crate::sessions`]; the tray icon only shows it.

use std::ffi::OsStr;
use std::path::Path;

use super::{Cancel, Job, Notice, Ran, Seams, current, end, no_current, plain, product};
use crate::sessions::{self, Outcome, Progress, UPLOAD_ARGS, UPLOAD_REVIEWED_ARGS};
use crate::tray::status::{End, RunStatus};

/// The key of the status of the upload among the statuses of the runs.
pub const SESSIONS_KEY: &str = "claude-code-sessions";

/// The line that an upload prints before each session
/// (`archestra sessions upload`): its status shows the last one.
const UPLOADING: &str = "Uploading ";

/// "Upload all": every session that waits goes at once. The menu shows how
/// far it is, with Stop; a notification tells the end.
pub fn upload(seams: &Seams<'_>) {
    upload_with(seams, &UPLOAD_ARGS);
}

fn upload_with(seams: &Seams<'_>, arguments: &[&str]) {
    let home = seams.env.home();
    if current(home).is_none() {
        return seams.desktop.notify(no_current(home));
    }
    let cancel = Cancel::default();
    let Some(_running) = seams.runs.begin(Job::Sessions, cancel.clone()) else {
        return seams.desktop.notify(Notice::plain(
            "An upload of the sessions runs already: the menu shows how far it is.".to_owned(),
        ));
    };
    let product = product(home);
    let tracked = seams.runs.statuses().put(
        SESSIONS_KEY,
        RunStatus::operation(
            &format!("Uploading your Claude Code sessions to {product}"),
            &product,
        ),
    );
    seams.desktop.run_started(&tracked);
    let arguments: Vec<String> = arguments.iter().map(|word| (*word).to_owned()).collect();
    let ran = seams.program.run_watched(&arguments, &cancel, &mut |line| {
        tracked.update(|status| {
            status.apply(&line.text);
            if line.text.starts_with(UPLOADING) {
                status.set_progress(line.text.trim());
            }
        });
        seams.desktop.status_changed(&tracked);
    });
    let progress = sessions::current_progress(home);
    let outcome = upload_end(&ran, progress.as_ref(), &tracked.status(), &product);
    if !outcome.failed {
        seams.desktop.notify(Notice::plain(outcome.text.clone()));
    }
    end(seams, &tracked, outcome, ran.cancelled);
}

/// "Upload N checked sessions": the sessions the periodic check kept.
pub fn upload_checked(seams: &Seams<'_>) {
    upload_with(seams, &UPLOAD_REVIEWED_ARGS);
}

/// "Edit privacy prompt…": `~/.archestra/privacy.md` in the text editor,
/// written with the default list the first time.
pub fn edit_prompt(seams: &Seams<'_>) {
    let home = seams.env.home();
    match sessions::privacy::file_to_edit(home) {
        Ok(path) => open_text(seams, home, &path),
        Err(error) => seams.desktop.notify(Notice::warning(format!(
            "archestra could not write {}: {error}",
            crate::agent_files::tilde(home, &sessions::privacy::file(home))
        ))),
    }
}

/// "Last check failed · Open log": what Claude said in the last check.
pub fn open_log(seams: &Seams<'_>) {
    let home = seams.env.home();
    if let Some(path) = sessions::periodic_log(home) {
        open_text(seams, home, &path);
    }
}

fn open_text(seams: &Seams<'_>, home: &Path, path: &Path) {
    if !seams.desktop.open_text(path) {
        seams.desktop.notify(Notice::plain(format!(
            "Open {} in a text editor.",
            crate::agent_files::tilde(home, path)
        )));
    }
}

/// "Stop" of the upload that runs: what went stays, and the next upload
/// sends the rest.
pub fn stop(seams: &Seams<'_>) {
    seams.runs.cancel(SESSIONS_KEY);
}

/// "Filter out…": a terminal with `archestra sessions filter`, where Claude
/// Code reads the sessions, leaves the private ones out and, after a yes,
/// uploads the rest while the person watches.
pub fn filter(seams: &Seams<'_>) {
    let home = seams.env.home();
    if current(home).is_none() {
        return seams.desktop.notify(no_current(home));
    }
    // The person's shell runs it by its name, as they would type it. On
    // Windows the terminal takes the name of a program only, with no words.
    let opened = !cfg!(windows)
        && seams
            .desktop
            .run_in_terminal(OsStr::new("archestra sessions filter"), home)
            .inspect_err(|error| tracing::warn!(%error, "the terminal of the filter did not open"))
            .is_ok();
    if !opened {
        seams.desktop.notify(Notice::plain(
            "Run `archestra sessions filter` in a terminal: Claude Code leaves the private sessions out and asks before it uploads the rest.".to_owned(),
        ));
    }
}

/// "Periodic upload" and "Ask before each upload": `on` with `ask`.
pub fn set_periodic(seams: &Seams<'_>, on: bool, ask: bool) {
    if let Err(error) = sessions::set_periodic(seams.env.home(), on, ask) {
        seams
            .desktop
            .notify(Notice::warning(plain(&error.to_string())));
    }
}

/// The periodic upload, every 12 hours when it is on: Claude leaves the
/// private sessions out and checks the rest, then the checked ones go.
/// With "Ask before each upload" a notification says what is ready
/// instead, and "Upload N checked sessions" at the top of the menu sends
/// it. A check that did not finish sends nothing.
pub fn periodic(seams: &Seams<'_>) {
    let home = seams.env.home();
    let product = product(home);
    match sessions::review(home) {
        Ok(None) => {}
        Ok(Some(reviewed)) if reviewed.ready == 0 => {}
        Ok(Some(reviewed)) if reviewed.ask => {
            if reviewed.read > 0 {
                seams
                    .desktop
                    .notify(Notice::plain(ready_text(&reviewed, &product)));
            }
        }
        Ok(Some(_)) => upload_with(seams, &UPLOAD_REVIEWED_ARGS),
        Err(error) => seams.desktop.notify(Notice::warning(format!(
            "The periodic check did not finish: {}",
            plain(&error.to_string())
        ))),
    }
}

/// What a periodic check that asks first says.
fn ready_text(reviewed: &sessions::Reviewed, product: &str) -> String {
    format!(
        "Claude checked {}: {} can go to {product}, {} left out. Upload them from the menu: {}.",
        sessions_word(reviewed.read),
        reviewed.ready,
        reviewed.left_out,
        match reviewed.ready {
            1 => "Upload 1 checked session".to_owned(),
            n => format!("Upload {n} checked sessions"),
        }
    )
}

/// What the window of an upload says at its end.
fn upload_end(ran: &Ran, progress: Option<&Progress>, status: &RunStatus, product: &str) -> End {
    let sent = progress.map_or(0, |progress| progress.sessions_done);
    if ran.cancelled {
        return End::operation(
            "The upload stopped".to_owned(),
            Some(format!(
                "{} went to {product}. The next upload sends the rest.",
                sessions_word(sent)
            )),
            status,
        );
    }
    if ran.succeeded() {
        let title = match sent {
            0 => "Nothing waited for the upload".to_owned(),
            sent => format!("{} uploaded to {product}", sessions_word(sent)),
        };
        return End::operation(title, None, status);
    }
    let title = match progress.and_then(|progress| progress.outcome) {
        Some(Outcome::SomeFailed) => "Not every session was uploaded",
        Some(Outcome::Stopped) => "The upload stopped",
        // It did not start: the sign-in did not work, or another upload
        // runs.
        _ => "The upload did not start",
    };
    End::operation_failed(
        title.to_owned(),
        status
            .operation_failure()
            .map(|text| without_program(&text)),
    )
}

/// The line of an error as the program printed it, without its name.
fn without_program(text: &str) -> String {
    plain(text.strip_prefix("archestra: ").unwrap_or(text))
}

/// "1 session", "3 sessions".
fn sessions_word(count: usize) -> String {
    match count {
        1 => "1 session".to_owned(),
        count => format!("{count} sessions"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tray::status::RunStatus;

    fn ran(code: Option<i32>, cancelled: bool) -> Ran {
        Ran {
            code,
            lines: Vec::new(),
            cancelled,
        }
    }

    fn progress(done: usize, outcome: Option<Outcome>) -> Progress {
        Progress {
            sessions_done: done,
            outcome,
            finished_at: Some("2026-12-15T10:00:00Z".to_owned()),
            ..Progress::default()
        }
    }

    fn status() -> RunStatus {
        RunStatus::operation(
            "Uploading your Claude Code sessions to Archestra",
            "Archestra",
        )
    }

    #[test]
    fn the_end_of_an_upload_names_what_went_and_why_the_rest_did_not() {
        let done = upload_end(
            &ran(Some(0), false),
            Some(&progress(3, Some(Outcome::Done))),
            &status(),
            "Archestra",
        );
        assert_eq!(done.title, "3 sessions uploaded to Archestra");
        assert!(!done.failed);

        let nothing = upload_end(
            &ran(Some(0), false),
            Some(&progress(0, Some(Outcome::Done))),
            &status(),
            "Archestra",
        );
        assert_eq!(nothing.title, "Nothing waited for the upload");

        let some = upload_end(
            &ran(Some(1), false),
            Some(&progress(2, Some(Outcome::SomeFailed))),
            &status(),
            "Archestra",
        );
        assert_eq!(some.title, "Not every session was uploaded");
        assert!(some.failed);

        let mut said = status();
        said.apply("archestra: No app is connected to prod. Connect one: `archestra connect`.");
        let not_started = upload_end(&ran(Some(1), false), None, &said, "Archestra");
        assert_eq!(not_started.title, "The upload did not start");
        assert_eq!(
            not_started.body.as_deref(),
            Some("No app is connected to prod. Connect one: archestra connect.")
        );

        let stopped = upload_end(
            &ran(None, true),
            Some(&progress(1, None)),
            &status(),
            "Archestra",
        );
        assert_eq!(stopped.title, "The upload stopped");
        assert_eq!(
            stopped.body.as_deref(),
            Some("1 session went to Archestra. The next upload sends the rest.")
        );
        assert!(!stopped.failed);
    }

    #[test]
    fn the_window_of_an_upload_shows_the_session_it_sends() {
        let mut status = status();
        status.set_progress("Uploading 2 of 5: Fix the login");
        let view = status.view();
        assert_eq!(
            view.title,
            "Uploading your Claude Code sessions to Archestra"
        );
        assert_eq!(
            view.body.as_deref(),
            Some("Uploading 2 of 5: Fix the login")
        );
    }

    #[test]
    fn a_periodic_upload_that_asks_says_what_is_ready_and_what_claude_left_out() {
        let reviewed = sessions::Reviewed {
            read: 4,
            left_out: 1,
            ready: 3,
            ask: true,
        };
        assert_eq!(
            ready_text(&reviewed, "Archestra"),
            "Claude checked 4 sessions: 3 can go to Archestra, 1 left out. Upload them from the menu: Upload 3 checked sessions."
        );
    }
}
