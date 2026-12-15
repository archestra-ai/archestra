//! The Claude Code sessions in the tray icon: the review window, the upload
//! as a run of `archestra sessions upload` in a status window, and the
//! state of the upload on request. What goes and what stays is the work of
//! [`crate::sessions`]; the tray icon only shows it.

use super::{
    Cancel, Job, Notice, Question, Ran, Seams, busy, current, end, no_current, plain, product,
    product_of,
};
use crate::sessions::{self, Outcome, Overview, Progress, Review, UPLOAD_ARGS};
use crate::tray::model::SESSIONS;
use crate::tray::status::{End, RunStatus};

/// The key of the status window of the upload among the windows of the
/// runs.
pub const SESSIONS_KEY: &str = "claude-code-sessions";

/// The line that an upload prints before each session
/// (`archestra sessions upload`): its window shows the last one.
const UPLOADING: &str = "Uploading ";

/// What the review window of the sessions needs.
pub struct ReviewWindow {
    /// The title of the window: the product.
    pub title: String,
    /// What the person does in it.
    pub heading: String,
    /// Reads the sessions. The window calls it off its own thread, once:
    /// the first read hashes every file of the sessions. `Err`: why it
    /// could not, for a person.
    pub load: Box<dyn FnOnce() -> Result<Review, String> + Send>,
}

/// "Review…": the window of the sessions; what the person confirms there
/// is kept, and the sessions that it approved go at once.
pub fn review(seams: &Seams<'_>) {
    let home = seams.env.home();
    let Some(context) = current(home) else {
        return seams.desktop.notify(no_current(home));
    };
    let product = product_of(&context);
    let read_home = home.to_owned();
    let window = ReviewWindow {
        title: product.clone(),
        heading: format!("Choose the Claude Code sessions to upload to {product}"),
        load: Box::new(move || {
            sessions::load_review(&read_home).map_err(|error| plain(&error.to_string()))
        }),
    };
    let Some(review) = seams.desktop.review_sessions(window) else {
        return;
    };
    if let Err(error) = sessions::apply_review(home, &review) {
        return seams
            .desktop
            .notify(Notice::warning(plain(&error.to_string())));
    }
    if review.to_upload() > 0 {
        upload(seams);
    }
}

/// "Upload now", and the end of a review that approved sessions: the
/// upload runs as `archestra sessions upload` and its status window shows
/// how far it is. Cancel ends it where it is: what went stays, and the
/// next upload sends the rest.
pub fn upload(seams: &Seams<'_>) {
    let home = seams.env.home();
    let cancel = Cancel::default();
    let Some(_running) = seams.runs.begin(Job::Sessions, cancel.clone()) else {
        return busy(SESSIONS_KEY, seams);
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
    let arguments: Vec<String> = UPLOAD_ARGS.iter().map(|word| (*word).to_owned()).collect();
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
    end(seams, &tracked, outcome, ran.cancelled);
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

/// "Upload status": the window of the upload of the tray icon while it
/// runs or since it ended; with none, what the sessions and the last
/// upload, from a terminal maybe, are now.
pub fn show_status(seams: &Seams<'_>) {
    if let Some(tracked) = seams.runs.statuses().get(SESSIONS_KEY) {
        return seams.desktop.show_status(&tracked);
    }
    let home = seams.env.home();
    let text = match sessions::overview(home) {
        Ok(overview) => status_text(&overview, sessions::current_progress(home).as_ref()),
        Err(error) => plain(&error.to_string()),
    };
    seams.desktop.tell(&text);
}

/// The sessions by state, and the last upload.
fn status_text(overview: &Overview, progress: Option<&Progress>) -> String {
    let mut text = format!(
        "{} uploaded, {} waiting for the upload, {} to review, {} left out.",
        sessions_word(overview.uploaded),
        overview.waiting,
        overview.new + overview.changed,
        overview.excluded,
    );
    if let Some(progress) = progress {
        text.push(' ');
        text.push_str(&progress.line());
    }
    text
}

/// "1 session", "3 sessions".
fn sessions_word(count: usize) -> String {
    match count {
        1 => "1 session".to_owned(),
        count => format!("{count} sessions"),
    }
}

/// At the first start of the tray icon with a context whose client is
/// connected, and once for each context: the question whether to choose
/// the sessions to upload now ([`sessions::take_offer`] says when).
pub fn offer(seams: &Seams<'_>) {
    let product = product(seams.env.home());
    let question = Question {
        text: format!(
            "{product} can keep your Claude Code sessions, so that it learns from them. Nothing goes before you choose. Choose the sessions to upload now? Later, use {SESSIONS} in the menu."
        ),
        yes: "Choose sessions".to_owned(),
        no: "Later".to_owned(),
    };
    if seams.desktop.ask(&question) {
        review(seams);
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
    fn the_status_names_each_state_and_the_last_upload() {
        let overview = Overview {
            new: 2,
            changed: 1,
            waiting: 4,
            uploaded: 1,
            excluded: 3,
            later: 0,
            reviewed: true,
            signed_in: true,
        };
        assert_eq!(
            status_text(&overview, None),
            "1 session uploaded, 4 waiting for the upload, 3 to review, 3 left out."
        );
        let text = status_text(&overview, Some(&progress(1, Some(Outcome::Done))));
        assert!(
            text.ends_with("The last upload sent 1 session at 2026-12-15 10:00."),
            "{text}"
        );
    }
}
