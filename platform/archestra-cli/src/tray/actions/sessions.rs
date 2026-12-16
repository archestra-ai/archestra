//! The Claude Code sessions in the tray icon: "Upload sessions" in the menu
//! opens their dialog ([`crate::tray::upload_dialog`]). It counts the new
//! sessions, lets the person leave some out with the skip list, runs the
//! upload as `archestra sessions upload --now` and shows how it goes. The
//! dialog shows an upload that runs when it opens. What goes and what stays
//! is the work of [`crate::sessions`]; the tray icon only shows it.

use std::path::PathBuf;

use super::{
    Cancel, Job, Question, Ran, Seams, current, end, no_current, plain, product, product_of,
};
use crate::sessions::{self, Outcome, Pending, Progress, UPLOAD_ARGS};
use crate::tray::model::UPLOAD_SESSIONS;
use crate::tray::status::{End, RunStatus};

/// The key of the status window of the upload among the windows of the
/// runs.
pub const SESSIONS_KEY: &str = "claude-code-sessions";

/// The line that an upload prints before each session
/// (`archestra sessions upload`): its window shows the last one.
const UPLOADING: &str = "Uploading ";

/// What the dialog of the upload needs.
pub struct UploadDialog {
    /// The title of the dialog: the product.
    pub title: String,
    /// The Archestra the sessions go to: the product.
    pub target: String,
    /// The home folder, where the skip list is.
    pub home: PathBuf,
    /// Reads the sessions that would go. The dialog calls it off its own
    /// thread, once: the first read hashes every file of the sessions.
    /// `Err`: why it could not, for a person.
    pub load: Box<dyn FnOnce() -> Result<Pending, String> + Send>,
    /// How far the upload is now ([`sessions::current_progress`]).
    pub progress: Box<dyn Fn() -> Option<Progress> + Send>,
}

/// Upload was pressed: the dialog, which shows the upload from now on.
pub struct Confirmed {
    pub view: Box<dyn UploadView>,
}

/// The dialog as it shows the upload.
pub trait UploadView: Send {
    /// The Stop button of the dialog stops the upload with this.
    fn watch(&self, cancel: &Cancel);
    /// A line that the upload printed.
    fn line(&self, text: &str);
    /// The upload ended, or did not start.
    fn ended(&self, end: &End);
    /// The person has not closed the dialog.
    fn is_open(&self) -> bool;
}

/// "Upload sessions": the dialog. When the person presses Upload, the
/// sessions go at once and the dialog shows how. The dialog itself shows
/// an upload that runs when it opens, and comes to the front when it is
/// open already.
pub fn upload(seams: &Seams<'_>) {
    let home = seams.env.home();
    let Some(context) = current(home) else {
        return seams.desktop.notify(no_current(home));
    };
    let product = product_of(&context);
    let read_home = home.to_owned();
    let dialog = UploadDialog {
        title: product.clone(),
        target: product.clone(),
        home: home.to_owned(),
        load: Box::new(move || {
            sessions::pending(&read_home).map_err(|error| plain(&error.to_string()))
        }),
        progress: {
            let home = home.to_owned();
            Box::new(move || sessions::current_progress(&home))
        },
    };
    let Some(Confirmed { view }) = seams.desktop.upload_sessions(dialog) else {
        return;
    };
    upload_in(seams, view.as_ref());
}

/// The upload, in the dialog: Stop ends it where it is, what went stays,
/// and the next upload sends the rest. With the dialog closed, a
/// notification tells the end.
fn upload_in(seams: &Seams<'_>, view: &dyn UploadView) {
    let home = seams.env.home();
    let cancel = Cancel::default();
    view.watch(&cancel);
    let Some(_running) = seams.runs.begin(Job::Sessions, cancel.clone()) else {
        return view.ended(&End::operation_failed(
            "Another upload runs".to_owned(),
            Some(format!(
                "Close this dialog and choose {UPLOAD_SESSIONS} again to see how far it is."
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

/// "1 session", "3 sessions".
fn sessions_word(count: usize) -> String {
    match count {
        1 => "1 session".to_owned(),
        count => format!("{count} sessions"),
    }
}

/// At the first start of the tray icon with a context, and once for each
/// context: the question whether to upload the sessions now
/// ([`sessions::take_offer`] says when).
pub fn offer(seams: &Seams<'_>) {
    if seams
        .desktop
        .ask(&offer_question(&product(seams.env.home())))
    {
        upload(seams);
    }
}

/// The question of [`offer`].
pub fn offer_question(product: &str) -> Question {
    Question {
        text: format!(
            "{product} can learn from your Claude Code sessions. Upload them? You can leave some out first."
        ),
        yes: "Upload sessions".to_owned(),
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
