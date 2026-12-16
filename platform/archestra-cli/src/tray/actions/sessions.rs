//! The Claude Code sessions in the tray icon: "Dreamer upload" in the menu
//! opens their window. Its wizard chooses the sessions, its last step runs
//! the upload as `archestra sessions upload` and shows how it goes, and the
//! window shows an upload that runs when it opens. What goes and what stays
//! is the work of [`crate::sessions`]; the tray icon only shows it.

use super::{
    Cancel, Job, Notice, Question, Ran, Seams, current, end, no_current, plain, product, product_of,
};
use crate::sessions::{self, Outcome, Progress, Review, SessionState, UPLOAD_ARGS};
use crate::tray::model::DREAMER_UPLOAD;
use crate::tray::status::{End, RunStatus};

/// The key of the status window of the upload among the windows of the
/// runs.
pub const SESSIONS_KEY: &str = "claude-code-sessions";

/// The line that an upload prints before each session
/// (`archestra sessions upload`): its window shows the last one.
const UPLOADING: &str = "Uploading ";

/// What the review window of the sessions needs: a wizard in three steps,
/// the projects, the sessions of those selected, and the upload.
pub struct ReviewWindow {
    /// The title of the window: the product.
    pub title: String,
    /// The Archestra the sessions go to: the product.
    pub target: String,
    /// Reads the sessions. The window calls it off its own thread, once:
    /// the first read hashes every file of the sessions. `Err`: why it
    /// could not, for a person.
    pub load: Box<dyn FnOnce() -> Result<Review, String> + Send>,
    /// How far the upload is now ([`sessions::current_progress`]), for its
    /// step.
    pub progress: Box<dyn Fn() -> Option<Progress> + Send>,
}

/// The review as the person confirmed it, and the window, whose last step
/// shows the upload.
pub struct Confirmed {
    pub review: Review,
    pub view: Box<dyn UploadView>,
}

/// The last step of the review window: the upload, as it goes.
pub trait UploadView: Send {
    /// The Stop button of the window stops the upload with this.
    fn watch(&self, cancel: &Cancel);
    /// A line that the upload printed.
    fn line(&self, text: &str);
    /// The upload ended, or did not start.
    fn ended(&self, end: &End);
    /// The person has not closed the window.
    fn is_open(&self) -> bool;
}

/// "Dreamer upload": the window of the sessions. What the person confirms in its
/// wizard is kept, and the sessions that it approved go at once, in its
/// last step. The window itself shows an upload that runs when it opens,
/// and comes to the front when it is open already.
pub fn review(seams: &Seams<'_>) {
    let home = seams.env.home();
    let Some(context) = current(home) else {
        return seams.desktop.notify(no_current(home));
    };
    let product = product_of(&context);
    let read_home = home.to_owned();
    let window = ReviewWindow {
        title: product.clone(),
        target: product.clone(),
        load: Box::new(move || {
            sessions::load_review(&read_home).map_err(|error| plain(&error.to_string()))
        }),
        progress: {
            let home = home.to_owned();
            Box::new(move || sessions::current_progress(&home))
        },
    };
    let Some(Confirmed { review, view }) = seams.desktop.review_sessions(window) else {
        return;
    };
    let view = view.as_ref();
    if let Err(error) = sessions::apply_review(home, &review) {
        let end = End::operation_failed(
            "Your choice was not kept".to_owned(),
            Some(plain(&error.to_string())),
        );
        return show_end(seams, view, &end);
    }
    if review.to_upload() == 0 {
        let title = "Your choice is kept".to_owned();
        let body = "No session waits for the upload.".to_owned();
        let end = End {
            text: format!("{title}. {body}"),
            failed: false,
            title,
            body: Some(body),
        };
        return show_end(seams, view, &end);
    }
    upload_in(seams, view);
}

/// The upload, in the last step of the window: Stop ends it where it is,
/// what went stays, and the next upload sends the rest. With the window
/// closed, a notification tells the end.
fn upload_in(seams: &Seams<'_>, view: &dyn UploadView) {
    let home = seams.env.home();
    let cancel = Cancel::default();
    view.watch(&cancel);
    let Some(_running) = seams.runs.begin(Job::Sessions, cancel.clone()) else {
        return view.ended(&End::operation_failed(
            "Another upload runs".to_owned(),
            Some(format!(
                "Close this window and choose {DREAMER_UPLOAD} again to see how far it is."
            )),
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
    let arguments: Vec<String> = UPLOAD_ARGS.iter().map(|word| (*word).to_owned()).collect();
    let ran = seams.program.run_watched(&arguments, &cancel, &mut |line| {
        tracked.update(|status| {
            status.apply(&line.text);
            if line.text.starts_with(UPLOADING) {
                status.set_progress(line.text.trim());
            }
        });
        view.line(&line.text);
        seams.desktop.status_changed(&tracked);
    });
    let progress = sessions::current_progress(home);
    let outcome = upload_end(&ran, progress.as_ref(), &tracked.status(), &product);
    view.ended(&outcome);
    if view.is_open() {
        tracked.update(|status| status.finish(outcome, ran.cancelled));
        seams.desktop.status_changed(&tracked);
    } else {
        end(seams, &tracked, outcome, ran.cancelled);
    }
}

/// The end in the review window. With the window closed, an end that
/// failed is a notification; one that went well the menu shows.
fn show_end(seams: &Seams<'_>, view: &dyn UploadView, end: &End) {
    view.ended(end);
    if !view.is_open() && end.failed {
        seams.desktop.notify(Notice {
            text: end.text.clone(),
            details: Vec::new(),
            failed: end.failed,
        });
    }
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

/// How an upload ended that the window watched without running it: one
/// from a terminal, as its progress says.
pub fn watched_end(progress: Option<&Progress>, product: &str) -> End {
    let sent = progress.map_or(0, |progress| progress.sessions_done);
    let outcome = progress.and_then(|progress| progress.outcome);
    if outcome == Some(Outcome::SomeFailed) {
        return End::operation_failed(
            "Not every session was uploaded".to_owned(),
            Some(format!("{} went to {product}.", sessions_word(sent))),
        );
    }
    let (title, body) = match (outcome, sent) {
        (Some(Outcome::Done), 0) => ("Nothing waited for the upload".to_owned(), None),
        (Some(Outcome::Done), sent) => (
            format!("{} uploaded to {product}", sessions_word(sent)),
            None,
        ),
        _ => (
            "The upload stopped".to_owned(),
            Some(format!(
                "{} went to {product}. The next upload sends the rest.",
                sessions_word(sent)
            )),
        ),
    };
    End::operation(title, body, &RunStatus::operation("", product))
}

/// What the sessions of the review are now, and how the last upload
/// ended: the first lines of the window.
pub fn state_line(review: &Review, progress: Option<&Progress>) -> String {
    let (mut uploaded, mut waiting, mut to_review, mut left_out) = (0, 0, 0, 0);
    for row in &review.rows {
        match row.state {
            SessionState::New | SessionState::Changed => to_review += 1,
            SessionState::Waiting | SessionState::Uploading => waiting += 1,
            SessionState::Uploaded => uploaded += 1,
            SessionState::Excluded => left_out += 1,
            SessionState::Later => {}
        }
    }
    let mut text = format!(
        "Now: {uploaded} uploaded, {waiting} waiting for the upload, {to_review} to review, {left_out} left out."
    );
    if let Some(progress) = progress.filter(|progress| !progress.is_running()) {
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

/// At the first start of the tray icon with a context, and once for each
/// context: the question whether to choose
/// the sessions to upload now ([`sessions::take_offer`] says when).
pub fn offer(seams: &Seams<'_>) {
    if seams
        .desktop
        .ask(&offer_question(&product(seams.env.home())))
    {
        review(seams);
    }
}

/// The question of [`offer`].
pub fn offer_question(product: &str) -> Question {
    Question {
        text: format!(
            "{product} can learn from your Claude Code sessions. Choose the ones to upload?"
        ),
        yes: "Choose sessions".to_owned(),
        no: "Later".to_owned(),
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
    fn the_window_says_what_the_sessions_are_and_how_the_last_upload_ended() {
        let review = crate::sessions::sample_review();
        assert_eq!(
            state_line(&review, None),
            "Now: 1 uploaded, 0 waiting for the upload, 3 to review, 1 left out."
        );
        let text = state_line(&review, Some(&progress(1, Some(Outcome::Done))));
        assert!(
            text.ends_with("left out. The last upload sent 1 session at 2026-12-15 10:00."),
            "{text}"
        );
    }

    #[test]
    fn an_upload_from_a_terminal_ends_in_the_window_as_its_progress_says() {
        let done = watched_end(Some(&progress(2, Some(Outcome::Done))), "Archestra");
        assert_eq!(done.title, "2 sessions uploaded to Archestra");
        assert!(!done.failed);
        let some = watched_end(Some(&progress(1, Some(Outcome::SomeFailed))), "Archestra");
        assert_eq!(some.title, "Not every session was uploaded");
        assert!(some.failed);
        let stopped = watched_end(Some(&progress(1, Some(Outcome::Stopped))), "Archestra");
        assert_eq!(stopped.title, "The upload stopped");
        assert_eq!(
            stopped.body.as_deref(),
            Some("1 session went to Archestra. The next upload sends the rest.")
        );
        assert!(!stopped.failed);
    }
}
