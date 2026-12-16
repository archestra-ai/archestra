//! The steps of the review wizard as a state: what the person does in a
//! window goes to [`Wizard`], and the window shows what it says. The window
//! of macOS and the dialogs of Linux follow it.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;

use super::*;
use crate::sessions::{
    LIMITS, Look as PreviewLook, Preview, PreviewJob, Progress, Review, SearchJob, SearchResult,
};
use crate::tray::actions::sessions::{Confirmed, ReviewWindow, watched_end};

impl StepView {
    /// The steps that choose: they have the search, the list and the
    /// totals. The upload has the bar and its lines.
    pub fn choosing(&self) -> bool {
        self.step != Step::Upload
    }

    /// Next does something: on the first step only once the sessions are
    /// read.
    pub fn next_works(&self) -> bool {
        self.step != Step::Projects || self.has_rows
    }

    /// Stop was pressed: the upload ends where it is.
    pub fn stopping(&self) -> bool {
        self.buttons[CANCEL].as_deref() == Some(STOPPING)
    }
}

/// How much of the upload went, from 0 to 1, while it runs.
pub fn upload_fraction(progress: &Progress) -> f64 {
    let total = progress.bytes_total.max(1);
    progress.bytes_done.min(total) as f64 / total as f64
}

/// A row of the list of a step.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListRow {
    pub cells: Vec<String>,
    pub checked: bool,
}

/// The search field of a step changed: its text, and the cue it shows when
/// it is empty.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Field {
    pub text: String,
    pub cue: &'static str,
}

/// A search that [`Wizard::search`] started, to run off the thread of the
/// window. Its result goes to [`Wizard::searched`] with its number.
pub struct SearchRun {
    pub number: usize,
    pub job: SearchJob,
    pub stop: Arc<AtomicBool>,
}

/// What a search did.
pub enum SearchStart {
    /// The lists show what it found now: the files of the third step are
    /// read already, and a search with no words shows all.
    Done,
    /// The search runs: the lists show what it finds when it ends.
    Started(SearchRun),
    /// The field has the words of the search that the lists show.
    Same,
}

/// A preview that [`Wizard::preview`] started, to read off the thread of
/// the window. What it reads goes to [`Wizard::previewed`] with its number.
/// The dialogs of Linux have no preview under the list: only the full
/// view.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub struct PreviewRun {
    pub number: usize,
    pub job: PreviewJob,
    pub stop: Arc<AtomicBool>,
}

/// What the preview of a step shows: its parts now, and the read that
/// replaces them.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub struct PreviewStart {
    pub parts: Vec<(String, PreviewLook)>,
    pub run: Option<PreviewRun>,
}

/// The change of a check box by the person: what the box shows after it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Checked {
    /// A session that uploads now keeps its box.
    pub checked: bool,
    /// The state of a session, which changes with its box.
    pub state: Option<&'static str>,
}

/// What Cancel, Stop or Close does on the step.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Pressed {
    /// Stop: the upload ends where it is; the window stays.
    Stopping,
    /// The window closes. An upload goes on.
    Close,
}

/// The steps of the window of a system that draws them from this state:
/// the window of macOS and the dialogs of Linux.
pub struct Wizard {
    pub target: String,
    pub step: Step,
    /// What the first step waits for, or why it is empty, until the sessions
    /// are read.
    text: String,
    /// `None` while the sessions are read, and after a read that failed.
    pub review: Option<Review>,
    /// The rows of the review that the list of sessions shows, in order.
    shown: Vec<usize>,
    /// The rule files and skills that the list of the third step shows, in
    /// order.
    setup_shown: Vec<usize>,
    /// The search of the sessions, while the third step has the field.
    sessions_query: String,
    /// The tray action waits for the review here; `None` once it has it.
    confirm: Option<Sender<Option<Confirmed>>>,
    progress: Box<dyn Fn() -> Option<Progress> + Send>,
    pub upload: SharedUpload,
    /// The window opened on an upload that ran: it has no wizard.
    pub attached: bool,
    /// The search that runs, by number, and how to stop it.
    search_number: usize,
    search_stop: Option<Arc<AtomicBool>>,
    /// The preview that is read, by number, and how to stop it.
    preview_number: usize,
    preview_stop: Option<Arc<AtomicBool>>,
}

/// A wizard that opened, and the read of the sessions that it waits for:
/// `None` when it opened on an upload that runs.
pub struct Opened {
    pub wizard: Wizard,
    pub load: Option<Box<dyn FnOnce() -> Result<Review, String> + Send>>,
}

impl Wizard {
    /// The wizard of `window`. `confirm` gets the review as the person
    /// confirms it, or `None`; `wake` wakes the window when the upload
    /// changes. A window that opens while an upload runs shows it, and the
    /// tray action has nothing to wait for.
    pub fn open(window: ReviewWindow, confirm: Sender<Option<Confirmed>>, wake: Wake) -> Opened {
        let running = running_upload(&*window.progress);
        let attached = running.is_some();
        let upload = running.unwrap_or_default();
        {
            let mut upload = lock(&upload);
            upload.open = true;
            upload.wake = Some(wake);
        }
        let confirm = if attached {
            let _ = confirm.send(None);
            None
        } else {
            Some(confirm)
        };
        Opened {
            wizard: Self {
                target: window.target,
                step: if attached {
                    Step::Upload
                } else {
                    Step::Projects
                },
                text: READING.to_owned(),
                review: None,
                shown: Vec::new(),
                setup_shown: Vec::new(),
                sessions_query: String::new(),
                confirm,
                progress: window.progress,
                upload,
                attached,
                search_number: 0,
                search_stop: None,
                preview_number: 0,
                preview_stop: None,
            },
            load: (!attached).then_some(window.load),
        }
    }

    /// The read of the sessions ended.
    pub fn loaded(&mut self, read: Result<Review, String>) {
        let (text, review) = match read {
            Ok(review) if review.rows.is_empty() => (NO_SESSIONS.to_owned(), None),
            Ok(review) => (String::new(), Some(review)),
            Err(error) => (error, None),
        };
        self.text = text;
        self.review = review;
    }

    pub fn view(&self) -> StepView {
        let upload = lock(&self.upload);
        step_view(&StepInputs {
            step: self.step,
            target: &self.target,
            text: &self.text,
            review: self.review.as_ref(),
            searching: self.search_stop.is_some(),
            progress: &*self.progress,
            upload: &upload,
            attached: self.attached,
        })
    }

    pub fn progress(&self) -> Option<Progress> {
        (self.progress)()
    }

    /// The place of the limit of the review in [`LIMITS`].
    pub fn limit_index(&self) -> Option<usize> {
        let limit = self.review.as_ref()?.limit();
        Some(LIMITS.iter().position(|known| *known == limit).unwrap_or(0))
    }

    pub fn set_limit(&mut self, index: usize) {
        if let (Some(review), Some(limit)) = (self.review.as_mut(), LIMITS.get(index)) {
            review.set_limit(*limit);
        }
    }

    /// The rows of the list of the step, in order; the check box of row `n`
    /// is the one [`Wizard::set_checked`] takes as `n`.
    pub fn rows(&mut self) -> Vec<ListRow> {
        let Some(review) = self.review.as_ref() else {
            return Vec::new();
        };
        match self.step {
            Step::Projects => (0..review.projects.len())
                .map(|index| ListRow {
                    cells: project_cells(review, index).to_vec(),
                    checked: review.projects[index].selected,
                })
                .collect(),
            Step::Sessions => {
                self.shown = review.shown();
                self.shown
                    .iter()
                    .map(|index| {
                        let row = &review.rows[*index];
                        ListRow {
                            cells: session_cells(row, review.hit(*index).map(|hit| hit.lines))
                                .to_vec(),
                            checked: row.checked,
                        }
                    })
                    .collect()
            }
            Step::Setup => {
                self.setup_shown = review.setup_shown();
                self.setup_shown
                    .iter()
                    .map(|index| ListRow {
                        cells: setup_cells(review, *index).to_vec(),
                        checked: review.setup[*index].checked,
                    })
                    .collect()
            }
            Step::Upload => Vec::new(),
        }
    }

    /// The person checked or unchecked row `item` of the list of the step.
    /// `None`: the row is not there.
    pub fn set_checked(&mut self, item: usize, checked: bool) -> Option<Checked> {
        let review = self.review.as_mut()?;
        match self.step {
            Step::Projects => {
                if review.projects.get(item)?.selected != checked {
                    review.toggle_project(item);
                }
                Some(Checked {
                    checked: review.projects.get(item)?.selected,
                    state: None,
                })
            }
            Step::Sessions => {
                let index = *self.shown.get(item)?;
                if review.rows.get(index)?.checked != checked {
                    review.toggle(index);
                }
                let row = review.rows.get(index)?;
                Some(Checked {
                    checked: row.checked,
                    state: Some(row.state_label()),
                })
            }
            Step::Setup => {
                let index = *self.setup_shown.get(item)?;
                if review.setup.get(index)?.checked != checked {
                    review.toggle_setup(index);
                }
                Some(Checked {
                    checked: review.setup.get(index)?.checked,
                    state: None,
                })
            }
            Step::Upload => None,
        }
    }

    /// Makes the boxes of the list of the step what `checked` says, one for
    /// each row as [`Wizard::rows`] gave them: the answer of a dialog that
    /// gives all the boxes at once, as on Linux.
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    pub fn set_all_checked(&mut self, checked: &[bool]) {
        for (item, checked) in checked.iter().enumerate() {
            self.set_checked(item, *checked);
        }
    }

    /// "Select all" and "Select none" of the step, and "Leave out found".
    pub fn change_all(&mut self, button: usize) {
        let step = self.step;
        let Some(review) = self.review.as_mut() else {
            return;
        };
        match (button, step) {
            (LEAVE_OUT, Step::Setup) => {
                review.exclude_setup_hits();
            }
            (SELECT_ALL, Step::Setup) => review.select_setup_shown(true),
            (SELECT_NONE, Step::Setup) => review.select_setup_shown(false),
            (LEAVE_OUT, _) => {
                review.exclude_hits();
            }
            (SELECT_ALL, Step::Projects) => review.select_projects(true),
            (SELECT_NONE, Step::Projects) => review.select_projects(false),
            (SELECT_ALL, _) => review.select_shown(true),
            _ => review.select_shown(false),
        }
    }

    /// The words of the search that the lists of the step show, as the
    /// field has them.
    pub fn query(&self) -> String {
        let review = self.review.as_ref();
        match self.step {
            Step::Setup => review
                .and_then(Review::setup_search)
                .map(|search| search.query.clone()),
            _ => review
                .and_then(Review::search)
                .map(|search| search.query.clone()),
        }
        .unwrap_or_default()
    }

    /// Searches for `query` on the step: the search that runs stops. With
    /// no words, the search ends and the lists show all.
    pub fn search(&mut self, query: &str) -> SearchStart {
        if self.step == Step::Setup {
            if let Some(review) = self.review.as_mut() {
                review.search_setup(query);
            }
            return SearchStart::Done;
        }
        let Some(review) = self.review.as_mut() else {
            return SearchStart::Same;
        };
        let now = review.search().map(|search| search.query.clone());
        if self.search_stop.is_none() && now.as_deref().unwrap_or("") == query.trim() {
            return SearchStart::Same;
        }
        if let Some(stop) = self.search_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        self.search_number += 1;
        let Some(job) = review.search_job(query) else {
            review.set_search(None);
            return SearchStart::Done;
        };
        let stop = Arc::new(AtomicBool::new(false));
        self.search_stop = Some(Arc::clone(&stop));
        SearchStart::Started(SearchRun {
            number: self.search_number,
            job,
            stop,
        })
    }

    /// A search ended. `true`: it is the last one, and the lists show what
    /// it found.
    pub fn searched(&mut self, number: usize, result: SearchResult) -> bool {
        if number != self.search_number {
            return false;
        }
        self.search_stop = None;
        match self.review.as_mut() {
            Some(review) => {
                review.set_search(Some(result));
                true
            }
            None => false,
        }
    }

    /// What the preview shows for row `item` of the list of the step, the
    /// one that is selected: a rule file or a skill at once, a session once
    /// it is read. The read of before stops.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub fn preview(&mut self, item: Option<usize>) -> PreviewStart {
        if let Some(stop) = self.preview_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        self.preview_number += 1;
        let note = |text: &str| vec![(text.to_owned(), PreviewLook::Note)];
        let Some(review) = self.review.as_ref() else {
            return PreviewStart {
                parts: Vec::new(),
                run: None,
            };
        };
        if self.step == Step::Setup {
            let index = item.and_then(|item| self.setup_shown.get(item).copied());
            let parts = index
                .and_then(|index| review.setup_preview(index))
                .map_or_else(|| note(SELECT_FILE), |preview| preview.parts());
            return PreviewStart { parts, run: None };
        }
        let index = item.and_then(|item| self.shown.get(item).copied());
        let Some(job) = index.and_then(|index| review.preview_job(index)) else {
            return PreviewStart {
                parts: note(SELECT_SESSION),
                run: None,
            };
        };
        let stop = Arc::new(AtomicBool::new(false));
        self.preview_stop = Some(Arc::clone(&stop));
        PreviewStart {
            parts: note(READING_SESSION),
            run: Some(PreviewRun {
                number: self.preview_number,
                job,
                stop,
            }),
        }
    }

    /// The full view of row `item` of the list of the step: the whole
    /// session, rule file or skill, with the words of the search marked.
    /// `None`: the row is not there.
    pub fn full_view(&self, item: usize) -> Option<FullView> {
        let review = self.review.as_ref()?;
        let index = match self.step {
            Step::Sessions => *self.shown.get(item)?,
            Step::Setup => *self.setup_shown.get(item)?,
            Step::Projects | Step::Upload => return None,
        };
        full_view(review, self.step, index)
    }

    /// A preview was read: its parts, when it is the last one.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub fn previewed(
        &mut self,
        number: usize,
        preview: &Preview,
    ) -> Option<Vec<(String, PreviewLook)>> {
        if number != self.preview_number {
            return None;
        }
        self.preview_stop = None;
        Some(preview.parts())
    }

    /// "Next": from the projects to the sessions, from the sessions to the
    /// rule files and skills, and from those the review goes to the tray
    /// action and the upload starts. `field`: what the search field has
    /// now. The field to show after it, when it changes.
    pub fn next(&mut self, field: &str) -> Option<Field> {
        match self.step {
            Step::Projects => {
                self.step = Step::Sessions;
                None
            }
            Step::Sessions => {
                // The field has the search of the files on this step; the
                // search of the sessions comes back with Back.
                self.sessions_query = field.to_owned();
                self.step = Step::Setup;
                Some(Field {
                    text: self.query(),
                    cue: SETUP_SEARCH_CUE,
                })
            }
            Step::Setup => {
                self.confirm();
                None
            }
            Step::Upload => None,
        }
    }

    /// The review goes to the tray action, which runs the upload and shows
    /// it in the last step. `false`: it went already, or nothing is read.
    pub fn confirm(&mut self) -> bool {
        let (Some(review), Some(confirm)) = (self.review.clone(), self.confirm.take()) else {
            return false;
        };
        if let Some(stop) = self.search_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        keep_last_upload(&self.upload);
        self.step = Step::Upload;
        confirm
            .send(Some(Confirmed {
                review,
                view: Box::new(WindowView {
                    shared: Arc::clone(&self.upload),
                }),
            }))
            .is_ok()
    }

    /// "Back": from the files to the sessions, with their search; from the
    /// sessions to the projects. The field to show after it, when it
    /// changes.
    pub fn back(&mut self) -> Option<Field> {
        match self.step {
            Step::Setup => {
                self.step = Step::Sessions;
                Some(Field {
                    text: std::mem::take(&mut self.sessions_query),
                    cue: SEARCH_CUE,
                })
            }
            Step::Sessions => {
                self.step = Step::Projects;
                None
            }
            Step::Projects | Step::Upload => None,
        }
    }

    /// Stop while the upload runs; Close after it, and on the other steps.
    pub fn cancel(&self) -> Pressed {
        if self.step != Step::Upload {
            return Pressed::Close;
        }
        let upload = lock(&self.upload);
        match (&upload.end, &upload.cancel) {
            (None, Some(cancel)) => {
                cancel.cancel();
                Pressed::Stopping
            }
            _ => Pressed::Close,
        }
    }

    /// The upload ended: `Some(true)` when it went well.
    pub fn ended(&self) -> Option<bool> {
        lock(&self.upload).end.as_ref().map(|end| !end.failed)
    }

    /// The bar of the upload, from its progress now: how much went, while it
    /// runs. An upload from a terminal ends here, when its progress says it
    /// no longer runs: `ended` is then `true`.
    pub fn tick(&self) -> Tick {
        let progress = self.progress();
        let mut upload = lock(&self.upload);
        let ended = upload.watched
            && upload.end.is_none()
            && !progress.as_ref().is_some_and(Progress::is_running);
        if ended {
            upload.end = Some(watched_end(progress.as_ref(), &self.target));
        }
        Tick {
            fraction: progress
                .as_ref()
                .filter(|progress| progress.is_running())
                .map(upload_fraction),
            ended,
        }
    }

    /// The person closed the window: an upload goes on, and a tray action
    /// that waits for the review stops waiting.
    pub fn closed(&mut self) {
        for stop in [self.search_stop.take(), self.preview_stop.take()]
            .into_iter()
            .flatten()
        {
            stop.store(true, Ordering::Relaxed);
        }
        {
            let mut upload = lock(&self.upload);
            upload.open = false;
            upload.wake = None;
        }
        if let Some(confirm) = self.confirm.take() {
            let _ = confirm.send(None);
        }
    }
}

/// What [`Wizard::tick`] found.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Tick {
    /// How much of the upload went, from 0 to 1, while it runs.
    pub fraction: Option<f64>,
    /// An upload from a terminal ended now.
    pub ended: bool,
}

#[cfg(test)]
mod tests {
    use std::sync::mpsc;

    use super::*;
    use crate::sessions::sample_review;
    use crate::tray::actions::sessions::UploadView;

    fn window(progress: Option<Progress>) -> ReviewWindow {
        ReviewWindow {
            title: "Acme".to_owned(),
            target: "Acme".to_owned(),
            load: Box::new(|| Ok(sample_review())),
            progress: Box::new(move || progress.clone()),
        }
    }

    fn opened() -> (Wizard, mpsc::Receiver<Option<Confirmed>>) {
        let (send, receive) = mpsc::channel();
        let Opened { mut wizard, load } = Wizard::open(window(None), send, Arc::new(|| {}));
        wizard.loaded(load.expect("a read")());
        (wizard, receive)
    }

    #[test]
    fn the_wizard_goes_through_its_steps_and_gives_the_review_at_the_end() {
        let (mut wizard, confirmed) = opened();
        let view = wizard.view();
        assert_eq!(
            view.heading,
            "Step 1 of 4: Choose the projects to upload to Acme"
        );
        assert!(view.text.starts_with("Now: 1 uploaded"), "{}", view.text);
        assert_eq!(view.buttons[BACK], None);
        assert!(view.next_works());

        assert_eq!(wizard.next(""), None);
        assert_eq!(wizard.step, Step::Sessions);
        assert!(!wizard.rows().is_empty());
        assert!(wizard.view().preview);

        let field = wizard.next("login").expect("the field of the files");
        assert_eq!(
            field,
            Field {
                text: String::new(),
                cue: SETUP_SEARCH_CUE
            }
        );
        assert_eq!(wizard.step, Step::Setup);
        // Back gives the search of the sessions to the field again.
        assert_eq!(
            wizard.back(),
            Some(Field {
                text: "login".to_owned(),
                cue: SEARCH_CUE
            })
        );
        wizard.next("");
        assert!(confirmed.try_recv().is_err(), "nothing goes before Upload");

        assert_eq!(wizard.next(""), None);
        assert_eq!(wizard.step, Step::Upload);
        let confirmed = confirmed.try_recv().expect("sent").expect("a review");
        assert_eq!(confirmed.review.to_upload(), sample_review().to_upload());
        // What the upload prints before the sessions go (such as what to
        // approve for a sign-in) is the text under its bar, and no box of
        // lines shows.
        // A sign-in prints the address and the code on lines of their own:
        // the person needs both, also when the browser did not open.
        for line in [
            "Reading your Claude Code sessions…",
            "",
            "Sign this computer in to Archestra to upload the sessions.",
            "This device is not authorized. Approve it in the browser:",
            "https://acme.example.com/device?code=ABCD-1234",
            "Make sure the code ABCD-1234 matches the code in the browser.",
        ] {
            confirmed.view.line(line);
        }
        assert_eq!(
            wizard.view().status,
            "Sign this computer in to Archestra to upload the sessions.\n\
             This device is not authorized. Approve it in the browser:\n\
             https://acme.example.com/device?code=ABCD-1234\n\
             Make sure the code ABCD-1234 matches the code in the browser."
        );
        assert_eq!(wizard.view().buttons[CANCEL].as_deref(), Some("Stop"));
    }

    #[test]
    fn a_check_box_follows_the_rows_that_the_list_shows() {
        let (mut wizard, _confirmed) = opened();
        wizard.next("");
        let rows = wizard.rows();
        let first = rows
            .iter()
            .position(|row| row.checked)
            .expect("a checked row");
        let before = wizard.review.as_ref().unwrap().to_upload();
        let after = wizard.set_checked(first, false).expect("the row");
        assert!(!after.checked);
        assert_eq!(wizard.review.as_ref().unwrap().to_upload(), before - 1);
        assert_eq!(wizard.set_checked(rows.len(), true), None);

        // A dialog that gives every box at once.
        let all = vec![false; wizard.rows().len()];
        wizard.set_all_checked(&all);
        assert_eq!(wizard.review.as_ref().unwrap().to_upload(), 0);
        // Select all checks the session that was left out too.
        wizard.change_all(SELECT_ALL);
        assert!(wizard.rows().iter().all(|row| row.checked));
        assert!(wizard.review.as_ref().unwrap().to_upload() > before);
    }

    #[test]
    fn closed_before_the_end_the_action_stops_waiting_and_the_upload_goes_on() {
        let (mut wizard, confirmed) = opened();
        wizard.closed();
        assert!(confirmed.try_recv().expect("an answer").is_none());
        assert!(!lock(&wizard.upload).open);
        assert_eq!(wizard.cancel(), Pressed::Close);
    }

    #[test]
    fn stop_stops_the_upload_and_the_window_stays() {
        let (mut wizard, _confirmed) = opened();
        wizard.next("");
        wizard.next("");
        wizard.next("");
        let cancel = Cancel::default();
        WindowView {
            shared: Arc::clone(&wizard.upload),
        }
        .watch(&cancel);
        assert_eq!(wizard.cancel(), Pressed::Stopping);
        assert!(cancel.is_cancelled());
        assert!(wizard.view().stopping());
        WindowView {
            shared: Arc::clone(&wizard.upload),
        }
        .ended(&End::operation_failed(
            "The upload stopped".to_owned(),
            None,
        ));
        assert_eq!(wizard.ended(), Some(false));
        assert_eq!(wizard.cancel(), Pressed::Close);
        assert_eq!(wizard.view().heading, "The upload stopped");
    }

    #[test]
    fn a_window_opened_on_an_upload_from_a_terminal_shows_it_until_it_ends() {
        let running = Progress {
            pid: std::process::id(),
            sessions_total: 2,
            bytes_total: 10,
            bytes_done: 5,
            ..Progress::default()
        };
        assert!(running.is_running());
        let (send, receive) = mpsc::channel();
        let Opened { wizard, load } = Wizard::open(window(Some(running)), send, Arc::new(|| {}));
        assert!(load.is_none());
        assert!(wizard.attached);
        assert_eq!(wizard.step, Step::Upload);
        assert!(receive.try_recv().expect("an answer").is_none());
        let view = wizard.view();
        assert_eq!(view.heading, "Uploading to Acme");
        assert_eq!(view.buttons[CANCEL].as_deref(), Some("Close"));
        assert_eq!(wizard.tick().fraction, Some(0.5));
    }

    #[test]
    fn the_preview_of_a_file_is_at_once_and_of_a_session_after_its_read() {
        let (mut wizard, _confirmed) = opened();
        wizard.next("");
        wizard.rows();
        let none = wizard.preview(None);
        assert!(none.run.is_none());
        assert_eq!(none.parts[0].0, SELECT_SESSION);
        let first = wizard.preview(Some(0));
        if let Some(run) = first.run {
            assert_eq!(first.parts[0].0, READING_SESSION);
            // A second selection: the first read no longer shows.
            let second = wizard.preview(Some(0)).run.expect("a read");
            let preview = second.job.run(&second.stop).expect("the session");
            assert_eq!(wizard.previewed(run.number, &preview), None);
            assert!(wizard.previewed(second.number, &preview).is_some());
        }
        wizard.next("");
        wizard.rows();
        assert!(wizard.preview(None).run.is_none());
    }

    #[test]
    fn the_full_view_is_of_a_session_or_a_file_and_not_of_a_project() {
        let (mut wizard, _confirmed) = opened();
        wizard.rows();
        assert!(wizard.full_view(0).is_none());
        wizard.next("");
        let rows = wizard.rows();
        assert!(wizard.full_view(rows.len()).is_none());
        if let Some(view) = wizard.full_view(0) {
            assert_eq!(view.title, rows[0].cells[0]);
            let preview = view.job.expect("a read").run(&AtomicBool::new(false));
            assert!(preview.expect("the session").whole);
        }
        wizard.next("");
        let rows = wizard.rows();
        if let Some(view) = wizard.full_view(0) {
            assert_eq!(view.title, rows[0].cells[0]);
            assert!(view.job.is_none());
            assert!(view.parts[0].0.starts_with("The whole file"));
        }
    }

    #[test]
    fn a_search_with_no_words_shows_all_and_the_same_words_search_once() {
        let (mut wizard, _confirmed) = opened();
        assert!(matches!(wizard.search("  "), SearchStart::Same));
        let SearchStart::Started(run) = wizard.search("login") else {
            panic!("a search");
        };
        assert_eq!(wizard.view().search_state, "Searching…");
        let result = run.job.run(&run.stop).expect("a result");
        assert!(wizard.searched(run.number, result));
        assert_eq!(wizard.query(), "login");
        assert!(matches!(wizard.search("login"), SearchStart::Same));
        assert!(matches!(wizard.search(""), SearchStart::Done));
        assert_eq!(wizard.query(), "");
    }
}
