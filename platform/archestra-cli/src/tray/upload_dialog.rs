//! The dialog of "Upload sessions", as every desktop shows it:
//!
//! 1. How many new Claude Code sessions go, and a check box "Leave some
//!    sessions out".
//! 2. With the box checked, the dialog grows: a prompt to copy into an
//!    agent, which writes the skip list, and the skip list itself, which
//!    the person can edit too. It is kept in `~/.archestra/config.yaml` for
//!    later uploads.
//! 3. Upload: the same dialog shows how the upload goes, with Stop.
//!
//! This module has what the dialogs of the systems share: the words, the
//! state of the dialog ([`Dialog`]) and the upload that the tray action
//! shows in it ([`WindowView`]). Each system draws it its own way.

use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::sessions::skip::{self, SkipList};
use crate::sessions::{Count, Pending, Progress, count_line};
use crate::tray::actions::Cancel;
use crate::tray::actions::sessions::{UploadDialog, UploadView, watched_end};
use crate::tray::status::End;

pub const LOOKING: &str = "Looking for new Claude Code sessions…";
pub const LEAVE_OUT: &str = "Leave some sessions out";
pub const ASK_AGENT: &str = "Ask Claude in any session";
// Linux has no Copy: the person copies the prompt from its text box.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const COPY: &str = "Copy";
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const COPIED: &str = "Copied";
/// The tip of Copy: it copies more than the dialog shows.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const COPY_TIP: &str =
    "Copies the request with the projects, folders and files that the upload sends.";
pub const PASTE: &str = "Paste what Claude wrote";
pub const CANCEL: &str = "Cancel";
pub const UPLOAD: &str = "Upload";
pub const STOP: &str = "Stop";
pub const CLOSE: &str = "Close";

/// Under the skip list: where it is kept.
pub fn kept_note() -> String {
    format!("Kept in {} for later uploads.", skip::SHOWN_PATH)
}

/// Wakes the dialog that shows the upload, on its own thread: the upload
/// printed a line, or ended.
pub type Wake = Arc<dyn Fn() + Send + Sync>;

/// What the upload told the dialog, which the tray action writes from its
/// thread.
#[derive(Default)]
pub struct UploadShared {
    pub lines: Vec<String>,
    pub end: Option<End>,
    pub cancel: Option<Cancel>,
    /// The person has not closed the dialog.
    pub open: bool,
    /// Wakes the dialog that shows the upload now: a dialog opened again
    /// takes the upload over.
    pub wake: Option<Wake>,
    /// An upload from a terminal: the dialog shows its progress only, and
    /// cannot stop it.
    pub watched: bool,
}

pub type SharedUpload = Arc<Mutex<UploadShared>>;

pub fn lock(upload: &SharedUpload) -> MutexGuard<'_, UploadShared> {
    upload.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The upload that a dialog of this process started last. A dialog opened
/// while it runs shows it.
static LAST_UPLOAD: Mutex<Option<SharedUpload>> = Mutex::new(None);

/// The upload that runs as a dialog opens: one of an earlier dialog of
/// this process, else one from a terminal, as its progress says.
fn running_upload(progress: Option<&Progress>) -> Option<SharedUpload> {
    let last = LAST_UPLOAD
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    if let Some(upload) = last.filter(|upload| lock(upload).end.is_none()) {
        return Some(upload);
    }
    progress.filter(|progress| progress.is_running()).map(|_| {
        Arc::new(Mutex::new(UploadShared {
            watched: true,
            ..UploadShared::default()
        }))
    })
}

/// The view of the upload that the tray action gets: it writes to the
/// shared state and wakes the dialog.
pub struct WindowView {
    pub upload: SharedUpload,
}

impl WindowView {
    fn wake(&self) {
        let wake = lock(&self.upload).wake.clone();
        if let Some(wake) = wake {
            wake();
        }
    }
}

impl UploadView for WindowView {
    fn watch(&self, cancel: &Cancel) {
        lock(&self.upload).cancel = Some(cancel.clone());
        self.wake();
    }
    fn line(&self, text: &str) {
        lock(&self.upload).lines.push(text.to_owned());
        self.wake();
    }
    fn ended(&self, end: &End) {
        lock(&self.upload).end = Some(end.clone());
        self.wake();
    }
    fn is_open(&self) -> bool {
        lock(&self.upload).open
    }
}

/// Where the dialog is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Phase {
    /// Reading the sessions: the first time takes a while.
    Looking,
    /// The count, and the skip list when the box is checked.
    Ready,
    /// The read did not work: why, for a person.
    Failed(String),
    /// The upload runs, or ended: [`Dialog::upload`] says how.
    Uploading,
}

/// The buttons at the bottom, from the left: their words, and which is the
/// default one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Buttons {
    /// Cancel, Stop or Close.
    pub dismiss: &'static str,
    /// Upload, while there is one to start.
    pub upload: Option<&'static str>,
    /// Upload can be pressed now.
    pub upload_enabled: bool,
    /// The dismiss button stops a running upload.
    pub stops: bool,
}

/// The state of one dialog. The system's dialog keeps it on its own
/// thread, calls its methods as the person acts, and draws what they
/// return.
pub struct Dialog {
    pub home: PathBuf,
    /// The Archestra the sessions go to: the product.
    pub target: String,
    pub phase: Phase,
    pending: Option<Pending>,
    /// "Leave some sessions out" is checked.
    pub leave_out: bool,
    /// The prompt for the agent, as Copy gives it: the request, and what
    /// the scan found once the sessions are read.
    pub prompt: String,
    /// The request alone, as the dialog shows it. Linux shows the whole
    /// prompt, to be copied from its text box.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub shown_prompt: String,
    /// The skip list as the file had it when the dialog read it last.
    on_disk: String,
    /// The text of the skip list in the dialog.
    pub skip_text: String,
    /// Why the skip list in the dialog is not valid, when it is not.
    pub skip_error: Option<String>,
    /// The upload, once it started, or the one that ran as the dialog
    /// opened.
    pub upload: Option<SharedUpload>,
    progress: Box<dyn Fn() -> Option<Progress> + Send>,
}

/// A dialog that opens, and the read of the sessions that it starts off
/// its own thread when it is not attached to a running upload. The result
/// goes to [`Dialog::loaded`].
pub struct Opened {
    pub dialog: Dialog,
    pub load: Option<Box<dyn FnOnce() -> Result<Pending, String> + Send>>,
}

impl Dialog {
    /// The dialog for `upload`. An upload that runs as it opens is shown at
    /// once, and `wake` wakes the dialog when it changes.
    pub fn open(upload: UploadDialog, wake: Wake) -> Opened {
        let UploadDialog {
            home,
            target,
            load,
            progress,
            ..
        } = upload;
        let on_disk = skip::read_text(&home).unwrap_or_default();
        let running = running_upload(progress().as_ref());
        let mut dialog = Self {
            prompt: skip::agent_prompt(&home, &target),
            shown_prompt: skip::agent_prompt(&home, &target),
            home,
            target,
            phase: Phase::Looking,
            pending: None,
            leave_out: false,
            skip_text: on_disk.clone(),
            on_disk,
            skip_error: None,
            upload: None,
            progress,
        };
        dialog.check_skip_text();
        if let Some(running) = running {
            {
                let mut shared = lock(&running);
                shared.open = true;
                shared.wake = Some(wake);
            }
            dialog.upload = Some(running);
            dialog.phase = Phase::Uploading;
            return Opened { dialog, load: None };
        }
        Opened {
            dialog,
            load: Some(load),
        }
    }

    /// The read of the sessions ended.
    pub fn loaded(&mut self, read: Result<Pending, String>) {
        if self.phase != Phase::Looking {
            return;
        }
        match read {
            Ok(pending) => {
                self.prompt = crate::sessions::agent_prompt(&self.home, &self.target, &pending);
                self.pending = Some(pending);
                self.phase = Phase::Ready;
            }
            Err(error) => self.phase = Phase::Failed(error),
        }
    }

    /// What the upload sends with the skip list of the dialog, once the
    /// sessions are read. A skip list that is not valid counts as none.
    pub fn count(&self) -> Option<Count> {
        let skip = SkipList::parse(&self.skip_text).unwrap_or_default();
        self.pending
            .as_ref()
            .map(|pending| pending.count(&self.home, &skip))
    }

    /// The first line of the dialog.
    pub fn heading(&self) -> String {
        match &self.phase {
            Phase::Looking => LOOKING.to_owned(),
            Phase::Failed(error) => error.clone(),
            Phase::Ready => self
                .count()
                .map(|count| count_line(&count, &self.target))
                .unwrap_or_default(),
            Phase::Uploading => self.upload_heading(),
        }
    }

    /// The check box and the skip list are shown.
    pub fn shows_choice(&self) -> bool {
        self.phase == Phase::Ready
            && self
                .count()
                .is_some_and(|count| count.to_upload + count.skipped > 0)
    }

    /// The prompt and the skip list are shown: the box is checked, or the
    /// skip list is not valid, so that the person sees why Upload is off
    /// and can fix it.
    pub fn shows_skip_list(&self) -> bool {
        self.shows_choice() && (self.leave_out || self.skip_error.is_some())
    }

    pub fn buttons(&self) -> Buttons {
        match &self.phase {
            Phase::Looking | Phase::Failed(_) => Buttons {
                dismiss: if matches!(self.phase, Phase::Failed(_)) {
                    CLOSE
                } else {
                    CANCEL
                },
                upload: matches!(self.phase, Phase::Looking).then_some(UPLOAD),
                upload_enabled: false,
                stops: false,
            },
            Phase::Ready => {
                let to_upload = self.count().is_some_and(|count| count.to_upload > 0);
                Buttons {
                    dismiss: if to_upload { CANCEL } else { CLOSE },
                    upload: to_upload.then_some(UPLOAD),
                    upload_enabled: to_upload && self.skip_error.is_none(),
                    stops: false,
                }
            }
            Phase::Uploading => {
                let shared = self.upload.as_ref().map(lock);
                let running = shared.as_ref().is_some_and(|shared| shared.end.is_none());
                let can_stop = shared
                    .as_ref()
                    .is_some_and(|shared| shared.cancel.is_some() && !shared.watched);
                Buttons {
                    dismiss: if running && can_stop { STOP } else { CLOSE },
                    upload: None,
                    upload_enabled: false,
                    stops: running && can_stop,
                }
            }
        }
    }

    /// The person changed the skip list in the dialog.
    pub fn set_skip_text(&mut self, text: &str) {
        if self.skip_text != text {
            self.skip_text = text.to_owned();
            self.check_skip_text();
        }
    }

    fn check_skip_text(&mut self) {
        self.skip_error = SkipList::parse(&self.skip_text).err();
    }

    /// Reads the file of the skip list again: an agent may have written it.
    /// The dialog takes the new text unless the person changed the text in
    /// the dialog since. `true`: the text of the dialog changed.
    pub fn reread_skip_list(&mut self) -> bool {
        let Ok(text) = skip::read_text(&self.home) else {
            return false;
        };
        if text == self.on_disk {
            return false;
        }
        let edited = self.skip_text != self.on_disk;
        self.on_disk = text.clone();
        if edited {
            return false;
        }
        self.skip_text = text;
        self.check_skip_text();
        true
    }

    /// Upload: keeps the skip list of the dialog in its file when the
    /// person changed it, then the upload starts. `Err`: why it cannot,
    /// shown under the skip list.
    pub fn confirm(&mut self) -> Result<(), String> {
        if self.skip_text != self.on_disk {
            skip::write_text(&self.home, &self.skip_text).inspect_err(|error| {
                self.skip_error = Some(error.clone());
            })?;
            // The file has the list as YAML, which may read otherwise than
            // what was pasted.
            self.on_disk = skip::read_text(&self.home).unwrap_or_default();
            self.skip_text = self.on_disk.clone();
        }
        Ok(())
    }

    /// The upload starts in the dialog: the view for the tray action.
    pub fn start_upload(&mut self, wake: Wake) -> WindowView {
        let upload: SharedUpload = Arc::new(Mutex::new(UploadShared {
            open: true,
            wake: Some(wake),
            ..UploadShared::default()
        }));
        *LAST_UPLOAD.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::clone(&upload));
        self.upload = Some(Arc::clone(&upload));
        self.phase = Phase::Uploading;
        WindowView { upload }
    }

    /// The person closed the dialog: an upload goes on, and tells its end
    /// in a notification.
    pub fn closed(&mut self) {
        if let Some(upload) = &self.upload {
            let mut shared = lock(upload);
            shared.open = false;
            shared.wake = None;
        }
    }

    /// Stop: the upload ends where it is.
    pub fn stop(&self) {
        if let Some(upload) = &self.upload
            && let Some(cancel) = lock(upload).cancel.clone()
        {
            cancel.cancel();
        }
    }

    /// The progress of the upload now, for the bar.
    pub fn progress(&self) -> Option<Progress> {
        (self.progress)()
    }

    /// An upload from a terminal ended: its end, from its progress. `true`:
    /// it changed.
    pub fn check_watched(&mut self) -> bool {
        let Some(upload) = &self.upload else {
            return false;
        };
        let mut shared = lock(upload);
        if !shared.watched || shared.end.is_some() {
            return false;
        }
        let progress = (self.progress)();
        if progress.as_ref().is_some_and(Progress::is_running) {
            return false;
        }
        shared.end = Some(watched_end(progress.as_ref(), &self.target));
        true
    }

    /// The upload that the dialog shows ended, or did not start.
    pub fn upload_ended(&self) -> bool {
        self.upload
            .as_ref()
            .is_none_or(|upload| lock(upload).end.is_some())
    }

    /// The share of the upload that is done, from 0 to 1, while it runs
    /// and has something to send.
    pub fn bar(&self) -> Option<f64> {
        if self.upload_ended() {
            return None;
        }
        let progress = self.progress()?;
        (progress.bytes_total > 0)
            .then(|| (progress.bytes_done as f64 / progress.bytes_total as f64).clamp(0.0, 1.0))
    }

    /// The line under the bar: how far the upload is, the last thing it
    /// printed (such as the sign-in of this computer), or how it ended.
    pub fn upload_line(&self) -> String {
        let Some(upload) = &self.upload else {
            return String::new();
        };
        let shared = lock(upload);
        if let Some(end) = &shared.end {
            return end.body.clone().unwrap_or_default();
        }
        let progress = self.progress().filter(Progress::is_running);
        let last = shared.lines.last().map(|line| line.trim().to_owned());
        match (progress, last) {
            // The sign-in waits for the person: its line says what to do.
            (_, Some(line)) if !line.starts_with("Uploading ") => line,
            (Some(progress), _) => progress.line(),
            (None, Some(line)) => line,
            (None, None) => "Starting the upload…".to_owned(),
        }
    }

    fn upload_heading(&self) -> String {
        let Some(upload) = &self.upload else {
            return String::new();
        };
        if let Some(end) = &lock(upload).end {
            return end.title.clone();
        }
        format!("Uploading your Claude Code sessions to {}", self.target)
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::sessions::PendingSession;

    fn pending(home: &Path) -> Pending {
        let session = |id: &str, project: &str, cwd: &str| PendingSession {
            id: id.to_owned(),
            project: project.to_owned(),
            cwd: home.join(cwd).to_string_lossy().into_owned(),
            size: 1000,
            transcripts: "~/.claude/projects/-code".to_owned(),
        };
        Pending {
            sessions: vec![
                session("s1", "archestra", "code/archestra"),
                session("s2", "archestra", "code/archestra"),
                session("s3", "sales", "code/sales"),
                session("s4", "no repo", ""),
            ],
            setup: Vec::new(),
            uploading: false,
        }
    }

    fn dialog(home: &Path) -> Dialog {
        let upload = UploadDialog {
            title: "Archestra".to_owned(),
            target: "Archestra".to_owned(),
            home: home.to_owned(),
            load: Box::new(|| Ok(Pending::default())),
            progress: Box::new(|| None),
        };
        let Opened { mut dialog, load } = Dialog::open(upload, Arc::new(|| {}));
        assert!(load.is_some());
        dialog.loaded(Ok(pending(home)));
        dialog
    }

    #[test]
    fn the_dialog_counts_the_new_sessions_and_offers_the_skip_list() {
        let home = tempfile::tempdir().unwrap();
        let mut dialog = dialog(home.path());
        assert_eq!(
            dialog.heading(),
            "Upload 4 new Claude Code sessions from all projects to Archestra."
        );
        assert!(dialog.shows_choice() && !dialog.shows_skip_list());
        assert_eq!(
            dialog.buttons(),
            Buttons {
                dismiss: CANCEL,
                upload: Some(UPLOAD),
                upload_enabled: true,
                stops: false
            }
        );
        dialog.leave_out = true;
        assert!(dialog.shows_skip_list());
        let sep = std::path::MAIN_SEPARATOR;
        assert!(dialog.prompt.starts_with(&format!(
            "Look through my Claude Code sessions in ~{sep}.claude{sep}projects."
        )));

        // The count follows the skip list as the person writes it.
        dialog.set_skip_text("skip:\n  - project: sales\n  - folder: ~\n");
        assert_eq!(
            dialog.heading(),
            "Upload 2 new Claude Code sessions from 1 project to Archestra. The skip list leaves out 2 more."
        );
        // A skip list that is not valid cannot be uploaded with.
        dialog.set_skip_text("skip:\n  - repo: sales\n");
        assert!(dialog.skip_error.is_some());
        assert!(!dialog.buttons().upload_enabled);
        // Unchecked, the skip list still shows while it is not valid.
        dialog.leave_out = false;
        assert!(dialog.shows_skip_list());
        dialog.leave_out = true;
        dialog.set_skip_text("skip:\n  - project: archestra\n  - project: sales\n  - folder: ~\n");
        assert_eq!(
            dialog.heading(),
            "No new Claude Code sessions to upload to Archestra. The skip list leaves out 4 sessions."
        );
        assert_eq!(dialog.buttons().upload, None);
        assert_eq!(dialog.buttons().dismiss, CLOSE);
    }

    #[test]
    fn the_skip_list_an_agent_writes_shows_unless_the_person_edited_it() {
        let home = tempfile::tempdir().unwrap();
        let mut dialog = dialog(home.path());
        assert!(!dialog.reread_skip_list());
        skip::write_text(home.path(), "skip:\n  - project: sales\n").unwrap();
        assert!(dialog.reread_skip_list());
        assert_eq!(dialog.skip_text, "skip:\n  - project: sales\n");
        assert_eq!(dialog.count().unwrap().skipped, 1);

        // Edited in the dialog: a later write of the file does not replace it,
        // and Upload keeps the dialog's text.
        dialog.set_skip_text("skip:\n  - session: s1\n");
        skip::write_text(home.path(), "skip:\n  - project: archestra\n").unwrap();
        assert!(!dialog.reread_skip_list());
        dialog.set_skip_text("- session: s1 — a token\n");
        dialog.confirm().unwrap();
        assert_eq!(
            skip::read_text(home.path()).unwrap(),
            "skip:\n  - session: s1  # a token\n"
        );
    }

    /// The move of what an older review left out once wrote `project: ''`.
    #[test]
    fn a_skip_list_with_a_line_that_names_nothing_still_uploads() {
        let home = tempfile::tempdir().unwrap();
        let config = skip::path(home.path());
        std::fs::create_dir_all(config.parent().unwrap()).unwrap();
        std::fs::write(
            &config,
            "skip:\n  - session: s1  # left out in an earlier review\n  - project: ''  # left out in an earlier review\n",
        )
        .unwrap();
        let mut dialog = dialog(home.path());
        assert_eq!(dialog.skip_error, None);
        assert!(!dialog.shows_skip_list());
        assert!(dialog.buttons().upload_enabled);
        assert_eq!(
            dialog.heading(),
            "Upload 3 new Claude Code sessions from 3 projects to Archestra. The skip list leaves out 1 more."
        );
        dialog.confirm().unwrap();
    }

    #[test]
    fn the_upload_shows_in_the_dialog_and_stop_ends_it() {
        let home = tempfile::tempdir().unwrap();
        let mut dialog = dialog(home.path());
        dialog.confirm().unwrap();
        let view = dialog.start_upload(Arc::new(|| {}));
        assert_eq!(dialog.phase, Phase::Uploading);
        assert_eq!(dialog.upload_line(), "Starting the upload…");
        let cancel = Cancel::default();
        view.watch(&cancel);
        assert_eq!(dialog.buttons().dismiss, STOP);
        view.line("Sign this computer in to https://a.example to upload the sessions.");
        assert_eq!(
            dialog.upload_line(),
            "Sign this computer in to https://a.example to upload the sessions."
        );
        dialog.stop();
        assert!(cancel.is_cancelled());
        view.ended(&End::operation(
            "The upload stopped".to_owned(),
            Some("1 session went to Archestra.".to_owned()),
            &crate::tray::status::RunStatus::operation("", "Archestra"),
        ));
        assert_eq!(dialog.heading(), "The upload stopped");
        assert_eq!(dialog.upload_line(), "1 session went to Archestra.");
        assert_eq!(dialog.buttons().dismiss, CLOSE);
        assert!(view.is_open());
        dialog.closed();
        assert!(!view.is_open());
    }
}
