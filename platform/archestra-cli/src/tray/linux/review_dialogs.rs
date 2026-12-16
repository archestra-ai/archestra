//! The review wizard of the Claude Code sessions on Linux: the dialogs of
//! the desktop's helper (`zenity` or `kdialog`) go through the steps of
//! [`Wizard`], as the window of macOS does. No window is this program's.
//!
//! A dialog of the helper gives either the boxes of a list or the button
//! that was pressed, never both. So each step that chooses has two
//! dialogs, and no change of a box is lost:
//!
//! - The list of the step, as it is: a ✓ on what goes, the cells of the
//!   step (with Found after a search), the texts of the step, its search
//!   and its totals. Its buttons do the rest: Choose… opens the boxes,
//!   Search… asks for the words, Propose… (the projects) how many sessions
//!   to propose, Leave out found, Back, and Next (Upload on the third
//!   step). On the sessions and the files, Full view, or a double-click on
//!   a row, shows the whole session, rule file or skill in a large text
//!   box, with the words of the search marked as `[word]`.
//! - Choose…: the same rows with check boxes; Done keeps them, Cancel keeps
//!   them as they were. Select all and Select none are its buttons.
//!
//! The upload shows in a progress dialog with Stop; its close box closes it
//! and the upload goes on, as with the window of the other systems, and
//! "Dreamer upload" shows it again. The end shows in a dialog, with the
//! lines of the upload in Details.
//!
//! `kdialog` has no buttons of its own in a list: the list of a step is a
//! menu whose first entries are the actions, and the upload goes on in the
//! menu of the app, with a notification at its end.

use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use tracing::warn;

use super::desktop::helper_command;
use crate::layout;
use crate::sessions::{LIMITS, Look as PreviewLook};
use crate::tray::actions::sessions::{Confirmed, ReviewWindow};
use crate::tray::freedesktop::Helper;
use crate::tray::instance;
use crate::tray::review_wizard::{
    AGENT_ADD, AGENT_ADDING, BACK, Column, FULL_VIEW, FullView, LEAVE_OUT, LIMIT_LABEL, ListRow,
    NEXT, Opened, PROJECT_COLUMNS, Pressed, SEARCH_CUE, SELECT_ALL, SELECT_NONE, SESSION_COLUMNS,
    SETUP_COLUMNS, SETUP_SEARCH_CUE, SearchStart, Step, StepView, Wake, Wizard, add_agent,
    limit_text, lock, marked_line,
};

/// The size of the list of a step, and of the full view, in pixels.
const LIST_SIZE: (u32, u32) = (1000, 640);
const FULL_VIEW_SIZE: (u32, u32) = (1100, 800);
/// The size of the dialog of the upload.
const UPLOAD_SIZE: u32 = 560;
/// How often the dialog of the upload reads its progress.
const TICK: Duration = Duration::from_millis(500);
/// A read that takes longer than this shows a dialog that it runs.
const QUICK: Duration = Duration::from_millis(300);
/// The files of the full view and of the lines of the upload, in the tray
/// folder.
const FULL_VIEW_FILE: &str = "full-view.txt";
const LINES_FILE: &str = "upload-lines.txt";
/// The buttons of the dialogs.
const CHOOSE: &str = "Choose…";
const SEARCH: &str = "Search…";
const PROPOSE: &str = "Propose…";
const DONE: &str = "Done";
const SELECT_ALL_LABEL: &str = "Select all";
const SELECT_NONE_LABEL: &str = "Select none";
const STOP: &str = "Stop";
const CLOSE: &str = "Close";
const CANCEL_LABEL: &str = "Cancel";
const DETAILS: &str = "Details";
/// The column of the list that says what goes, and its mark.
const UPLOAD_COLUMN: &str = "Upload";
const CHECKED: &str = "✓";
/// The upload lines that its dialog shows: the last ones, such as the
/// address of the sign-in.
const SHOWN_LINES: usize = 3;

/// What `kdialog` says as the upload starts: it has no dialog of its own.
const UPLOAD_ELSEWHERE: &str =
    "The menu shows how far it is, and a notification tells when it ends.";
/// How long a popup of `kdialog` stays.
const POPUP_SECONDS: &str = "6";

/// One wizard at a time: "Dreamer upload" while it is open does nothing.
static OPEN: AtomicBool = AtomicBool::new(false);

/// What a button of the list of a step does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Choice {
    FullView,
    Choose,
    Search,
    Propose,
    SelectAll,
    SelectNone,
    LeaveOut,
    Back,
    Next,
    /// Add to Claude Code: the MCP server of the sessions.
    Agent,
}

/// The buttons of the list of a step: the one of OK (and of a double-click
/// on a row), and the others, each with its label.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Buttons {
    ok: (String, Choice),
    extras: Vec<(String, Choice)>,
}

/// What a dialog of a list answered.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Answer {
    /// OK, or a double-click, on this row; `None`: on no row.
    Ok(Option<usize>),
    /// A button other than OK and Cancel, by its label.
    Button(String),
    /// Cancel, or the close box.
    Closed,
}

/// Opens the wizard, and waits until the person confirms the review (it
/// goes to the tray action with the dialog of the upload) or closes it.
/// `None` also when a wizard is open already.
pub(super) fn open(helper: Helper, home: &Path, window: ReviewWindow) -> Option<Confirmed> {
    if OPEN.swap(true, Ordering::SeqCst) {
        return None;
    }
    let (send, receive) = mpsc::channel();
    let home = home.to_owned();
    std::thread::spawn(move || {
        let _open = Opening;
        let (wake, woken) = mpsc::channel::<()>();
        let wake = Mutex::new(wake);
        let wake: Wake = Arc::new(move || {
            let _ = wake.lock().unwrap_or_else(PoisonError::into_inner).send(());
        });
        let dialogs = Dialogs {
            helper,
            home,
            title: window.title.clone(),
        };
        let Opened { wizard, load } = Wizard::open(window, send, wake);
        dialogs.run(wizard, load, &woken);
    });
    receive.recv().ok().flatten()
}

/// The wizard is open while it lives.
struct Opening;

impl Drop for Opening {
    fn drop(&mut self) {
        OPEN.store(false, Ordering::SeqCst);
    }
}

type Load = Box<dyn FnOnce() -> Result<crate::sessions::Review, String> + Send>;

struct Dialogs {
    helper: Helper,
    home: PathBuf,
    title: String,
}

impl Dialogs {
    fn run(&self, mut wizard: Wizard, load: Option<Load>, woken: &Receiver<()>) {
        if let Some(load) = load {
            let text = wizard.view().text;
            match self.while_it_runs(&text, None, load) {
                Some(read) => wizard.loaded(read),
                None => return wizard.closed(),
            }
        }
        loop {
            if !wizard.view().choosing() {
                return self.upload(&mut wizard, woken);
            }
            if !self.step(&mut wizard) {
                return wizard.closed();
            }
        }
    }

    /// The list of the step, and what its answer does. `false`: the person
    /// closed the wizard.
    fn step(&self, wizard: &mut Wizard) -> bool {
        let view = wizard.view();
        if wizard.review.is_none() {
            // Nothing to choose: why, and Close.
            self.message(&format!("{}\n\n{}", view.heading, view.text), false);
            return false;
        }
        let rows = wizard.rows();
        let buttons = buttons(&view, self.helper);
        let answer = self.list(&view, &rows, &buttons);
        let choice = match answer {
            Answer::Closed => return false,
            Answer::Ok(None) => buttons.ok.1,
            Answer::Ok(Some(row)) => {
                if buttons.ok.1 == Choice::FullView {
                    self.full_view(wizard, row);
                    return true;
                }
                buttons.ok.1
            }
            Answer::Button(label) => match buttons
                .extras
                .iter()
                .chain([&buttons.ok])
                .find(|(known, _)| *known == label)
            {
                Some((_, choice)) => *choice,
                // A row of the menu of kdialog, or an answer it does not
                // know: the list shows again.
                None => return true,
            },
        };
        match choice {
            // Full view with no row selected: the list shows again.
            Choice::FullView => {}
            Choice::Choose => self.choose(wizard),
            Choice::Search => self.search(wizard),
            Choice::Propose => self.propose(wizard),
            Choice::SelectAll => wizard.change_all(SELECT_ALL),
            Choice::SelectNone => wizard.change_all(SELECT_NONE),
            Choice::LeaveOut => wizard.change_all(LEAVE_OUT),
            Choice::Back => {
                wizard.back();
            }
            Choice::Next => {
                let query = wizard.query();
                wizard.next(&query);
            }
            Choice::Agent => self.add_to_claude_code(),
        }
        true
    }

    /// The list of the step with its buttons.
    fn list(&self, view: &StepView, rows: &[ListRow], buttons: &Buttons) -> Answer {
        let columns = columns_of(view.step);
        match self.helper {
            Helper::Zenity => {
                let (arguments, input) =
                    zenity_list(&self.title, &list_text(view), columns, rows, buttons);
                match self.dialog(&arguments, Some(&input)) {
                    Some((code, printed)) => zenity_answer(code, &printed),
                    None => Answer::Closed,
                }
            }
            Helper::Kdialog => {
                let arguments =
                    kdialog_menu(&self.title, &plain_text(view), columns, rows, buttons);
                match self.dialog(&arguments, None) {
                    Some((0, printed)) => kdialog_answer(&printed, buttons),
                    _ => Answer::Closed,
                }
            }
        }
    }

    /// Choose…: the boxes of the rows of the step. Select all and Select
    /// none show the boxes again; Cancel keeps them as they were.
    fn choose(&self, wizard: &mut Wizard) {
        loop {
            let view = wizard.view();
            let rows = wizard.rows();
            let columns = columns_of(view.step);
            let text = format!("{}\n\n{}", view.heading, view.totals);
            let (arguments, input) = match self.helper {
                Helper::Zenity => {
                    let (arguments, input) = zenity_checklist(&self.title, &text, columns, &rows);
                    (arguments, Some(input))
                }
                Helper::Kdialog => (kdialog_checklist(&self.title, &text, &rows), None),
            };
            match self.dialog(&arguments, input.as_deref()) {
                Some((0, printed)) => {
                    wizard.set_all_checked(&checked_rows(&printed, rows.len()));
                    return;
                }
                Some((_, printed)) => match printed.trim() {
                    SELECT_ALL_LABEL => wizard.change_all(SELECT_ALL),
                    SELECT_NONE_LABEL => wizard.change_all(SELECT_NONE),
                    _ => return,
                },
                None => return,
            }
        }
    }

    /// Search…: the words, then the search, while a dialog says that it
    /// runs. With no words the lists show all.
    fn search(&self, wizard: &mut Wizard) {
        let cue = if wizard.step == Step::Setup {
            SETUP_SEARCH_CUE
        } else {
            SEARCH_CUE
        };
        let arguments =
            self.helper
                .entry(&self.title, cue, &wizard.query(), "Search", CANCEL_LABEL);
        let Some((0, printed)) = self.dialog(&arguments, None) else {
            return;
        };
        let query = printed.lines().next().unwrap_or_default().to_owned();
        let SearchStart::Started(run) = wizard.search(&query) else {
            return;
        };
        let stop = Arc::clone(&run.stop);
        let job = run.job;
        let found = self.while_it_runs("Searching…", Some(Arc::clone(&stop)), move || {
            job.run(&stop)
        });
        match found.flatten() {
            Some(result) => {
                wizard.searched(run.number, result);
            }
            // Stopped: the lists show all again.
            None => {
                wizard.search("");
            }
        }
    }

    /// Propose…: how many sessions the review proposes.
    fn propose(&self, wizard: &mut Wizard) {
        let now = wizard.limit_index().unwrap_or(0);
        let arguments = match self.helper {
            Helper::Zenity => zenity_radiolist(&self.title, now),
            Helper::Kdialog => kdialog_radiolist(&self.title, now),
        };
        if let Some((0, printed)) = self.dialog(&arguments, None)
            && let Ok(index) = printed.trim().parse::<usize>()
        {
            wizard.set_limit(index);
        }
    }

    /// The whole session, rule file or skill of row `row`, in a large text
    /// box. A session is read first, while a dialog says that it runs.
    fn full_view(&self, wizard: &Wizard, row: usize) {
        let Some(FullView {
            title,
            detail,
            parts,
            job,
        }) = wizard.full_view(row)
        else {
            return;
        };
        let parts = match job {
            Some(job) => {
                let stop = Arc::new(AtomicBool::new(false));
                let read = self.while_it_runs(&parts_text(&parts), Some(Arc::clone(&stop)), {
                    let stop = Arc::clone(&stop);
                    move || job.run(&stop)
                });
                match read.flatten() {
                    Some(preview) => preview.parts(),
                    None => return,
                }
            }
            None => parts,
        };
        let Some(file) = self.write(FULL_VIEW_FILE, &full_text(&detail, &parts)) else {
            return;
        };
        let arguments = match self.helper {
            Helper::Zenity => vec![
                "--text-info".to_owned(),
                format!("--title={title}"),
                format!("--filename={}", file.display()),
                format!("--width={}", FULL_VIEW_SIZE.0),
                format!("--height={}", FULL_VIEW_SIZE.1),
            ],
            Helper::Kdialog => vec![
                "--title".to_owned(),
                title,
                "--textbox".to_owned(),
                file.display().to_string(),
                FULL_VIEW_SIZE.0.to_string(),
                FULL_VIEW_SIZE.1.to_string(),
            ],
        };
        self.dialog(&arguments, None);
    }

    /// The last step: the progress of the upload with Stop, until it ends
    /// or the person closes it (the upload goes on). `kdialog` has no such
    /// dialog: the menu of the app shows the upload, and a notification its
    /// end.
    fn upload(&self, wizard: &mut Wizard, woken: &Receiver<()>) {
        if self.helper == Helper::Kdialog {
            let text = format!("{}\n{UPLOAD_ELSEWHERE}", wizard.view().heading);
            self.popup(&text);
            return wizard.closed();
        }
        loop {
            if wizard.ended().is_some() {
                return self.end(wizard);
            }
            let view = wizard.view();
            // An upload from a terminal cannot be stopped here.
            let stop = !view.stopping() && !lock(&wizard.upload).watched;
            let mut lines = Vec::new();
            let text = upload_text(&view, &mut lines, wizard);
            let arguments = zenity_progress(&self.title, &text, stop);
            let Some(mut dialog) = Running::start(self.helper, &arguments) else {
                return wizard.closed();
            };
            loop {
                match woken.recv_timeout(TICK) {
                    Ok(()) | Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => {}
                }
                let tick = wizard.tick();
                if wizard.ended().is_some() {
                    dialog.close();
                    return self.end(wizard);
                }
                let view = wizard.view();
                let text = upload_text(&view, &mut lines, wizard);
                let percent = tick
                    .fraction
                    .map_or(0, |fraction| (fraction * 100.0).clamp(0.0, 99.0) as u32);
                dialog.send(&percent.to_string());
                dialog.send(&format!("#{}", one_line(&text)));
                if let Some((_, printed)) = dialog.exited() {
                    if printed.trim() == STOP && wizard.cancel() == Pressed::Stopping {
                        // A dialog again, that says it stops.
                        break;
                    }
                    // Closed: the upload goes on, and the tray action tells
                    // its end in a notification.
                    return wizard.closed();
                }
            }
        }
    }

    /// The end of the upload, and its lines in Details. The wizard closes
    /// after it: while it is open, the tray action shows the end here and
    /// not in a notification.
    fn end(&self, wizard: &mut Wizard) {
        let view = wizard.view();
        let text = [view.heading.as_str(), view.status.as_str()]
            .into_iter()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n");
        let lines = lock(&wizard.upload).lines.join("\n");
        if lines.is_empty() {
            self.message(&text, wizard.ended() == Some(false));
        } else {
            let arguments = self.helper.question(&self.title, &text, DETAILS, CLOSE);
            if let Some((0, _)) = self.dialog(&arguments, None)
                && let Some(file) = self.write(LINES_FILE, &format!("{text}\n\n{lines}\n"))
            {
                self.dialog(&self.helper.text_file(&self.title, &file), None);
            }
        }
        wizard.closed();
    }

    /// Add to Claude Code: adds the MCP server while a dialog says so, then
    /// says how it went.
    fn add_to_claude_code(&self) {
        let home = self.home_of_user();
        let (send, done) = mpsc::channel();
        add_agent(home, move |_, text, failed| {
            let _ = send.send((text, failed));
        });
        let Some((text, failed)) = self.while_it_runs(AGENT_ADDING, None, move || {
            done.recv().unwrap_or_else(|_| (String::new(), true))
        }) else {
            return;
        };
        let title = if failed {
            "Claude Code did not get the MCP server."
        } else {
            "Claude Code can help you choose."
        };
        self.message(&format!("{title}\n\n{text}"), failed);
    }

    /// The home folder of the user, for the program that Claude Code runs.
    fn home_of_user(&self) -> PathBuf {
        std::env::home_dir().unwrap_or_else(|| self.home.clone())
    }

    /// A text with OK; an error has its icon.
    fn message(&self, text: &str, failed: bool) {
        let mut arguments = self.helper.message(&self.title, text);
        if failed && self.helper == Helper::Zenity {
            arguments[0] = "--error".to_owned();
        }
        self.dialog(&arguments, None);
    }

    /// Runs `work` off this thread; when it takes a while, a dialog says
    /// `text` until it ends. `None`: the person stopped it with the dialog
    /// (it sets `stop`), or closed it.
    fn while_it_runs<T: Send + 'static>(
        &self,
        text: &str,
        stop: Option<Arc<AtomicBool>>,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        let (send, done) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(work());
        });
        if let Ok(value) = done.recv_timeout(QUICK) {
            return Some(value);
        }
        let arguments = match self.helper {
            Helper::Zenity => zenity_pulse(&self.title, text),
            // A popup of a few seconds; the read goes on.
            Helper::Kdialog => {
                self.popup(text);
                return done.recv().ok();
            }
        };
        let Some(mut dialog) = Running::start(self.helper, &arguments) else {
            return done.recv().ok();
        };
        loop {
            match done.recv_timeout(Duration::from_millis(200)) {
                Ok(value) => {
                    dialog.close();
                    return Some(value);
                }
                Err(RecvTimeoutError::Disconnected) => {
                    dialog.close();
                    return None;
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
            if dialog.exited().is_some() {
                if let Some(stop) = &stop {
                    stop.store(true, Ordering::Relaxed);
                }
                return None;
            }
        }
    }

    /// A popup of `kdialog` for a few seconds, which holds nothing up.
    fn popup(&self, text: &str) {
        let spawned = helper_command(self.helper)
            .args([
                "--title",
                &self.title,
                "--passivepopup",
                text,
                POPUP_SECONDS,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match spawned {
            // Waited for off this thread: no process is left behind.
            Ok(mut child) => {
                std::thread::spawn(move || child.wait());
            }
            Err(error) => warn!(%error, "the popup did not open"),
        }
    }

    /// Writes `text` to file `name` of the tray folder, for a text box.
    fn write(&self, name: &str, text: &str) -> Option<PathBuf> {
        let folder = layout::tray_dir(&self.home);
        let file = folder.join(name);
        instance::make_folder(&folder)
            .and_then(|()| std::fs::write(&file, text))
            .inspect_err(|error| warn!(%error, "the text of the dialog cannot be written"))
            .ok()?;
        Some(file)
    }

    /// Runs a dialog and waits for it, with `input` on its standard input.
    /// Its exit code and what it printed; `None`: it did not run.
    fn dialog(&self, arguments: &[String], input: Option<&str>) -> Option<(i32, String)> {
        let mut child = helper_command(self.helper)
            .args(arguments)
            .stdin(if input.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .inspect_err(|error| {
                warn!(%error, helper = self.helper.program(), "the dialog did not open");
            })
            .ok()?;
        if let (Some(input), Some(mut stdin)) = (input, child.stdin.take()) {
            // A dialog that ends before it read all is no error here.
            let _ = stdin.write_all(input.as_bytes());
        }
        let output = child.wait_with_output().ok()?;
        let printed = String::from_utf8_lossy(&output.stdout).into_owned();
        match output.status.code() {
            Some(code @ (0 | 1)) => Some((code, printed)),
            code => {
                warn!(
                    ?code,
                    helper = self.helper.program(),
                    "the dialog did not open"
                );
                None
            }
        }
    }
}

/// A dialog that runs while this thread goes on: its standard input takes
/// the progress.
struct Running {
    child: Child,
    stdin: Option<ChildStdin>,
}

impl Running {
    fn start(helper: Helper, arguments: &[String]) -> Option<Self> {
        let mut child = helper_command(helper)
            .args(arguments)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .inspect_err(
                |error| warn!(%error, helper = helper.program(), "the dialog did not open"),
            )
            .ok()?;
        let stdin = child.stdin.take();
        Some(Self { child, stdin })
    }

    fn send(&mut self, line: &str) {
        if let Some(stdin) = self.stdin.as_mut()
            && writeln!(stdin, "{line}")
                .and_then(|()| stdin.flush())
                .is_err()
        {
            self.stdin = None;
        }
    }

    /// The dialog ended: its exit code and what it printed.
    fn exited(&mut self) -> Option<(i32, String)> {
        let status = self.child.try_wait().ok()??;
        let mut printed = String::new();
        if let Some(mut stdout) = self.child.stdout.take() {
            let _ = stdout.read_to_string(&mut printed);
        }
        Some((status.code().unwrap_or(-1), printed))
    }

    fn close(mut self) {
        self.stdin = None;
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// The columns of the list of a step.
fn columns_of(step: Step) -> &'static [Column] {
    match step {
        Step::Projects => &PROJECT_COLUMNS,
        Step::Sessions => &SESSION_COLUMNS,
        Step::Setup | Step::Upload => &SETUP_COLUMNS,
    }
}

/// The buttons of the list of a step, from its view. The projects open the
/// boxes on OK; the sessions and the files their full view. `kdialog`
/// lists Select all and Select none too: its boxes have no buttons.
fn buttons(view: &StepView, helper: Helper) -> Buttons {
    let label = |index: usize| view.buttons[index].clone();
    let projects = view.step == Step::Projects;
    let ok = if projects || !view.preview {
        (CHOOSE.to_owned(), Choice::Choose)
    } else {
        (FULL_VIEW.to_owned(), Choice::FullView)
    };
    let mut extras = Vec::new();
    if ok.1 != Choice::Choose {
        extras.push((CHOOSE.to_owned(), Choice::Choose));
    }
    extras.push((SEARCH.to_owned(), Choice::Search));
    if projects {
        extras.push((PROPOSE.to_owned(), Choice::Propose));
    }
    if helper == Helper::Kdialog {
        extras.push((SELECT_ALL_LABEL.to_owned(), Choice::SelectAll));
        extras.push((SELECT_NONE_LABEL.to_owned(), Choice::SelectNone));
    }
    if let Some(leave_out) = label(LEAVE_OUT) {
        extras.push((leave_out, Choice::LeaveOut));
    }
    if let Some(back) = label(BACK) {
        extras.push((back, Choice::Back));
    }
    if let Some(next) = label(NEXT).filter(|_| view.next_works()) {
        extras.push((next, Choice::Next));
    }
    // On the first step: an agent then helps from the chat.
    if projects {
        extras.push((AGENT_ADD.to_owned(), Choice::Agent));
    }
    Buttons { ok, extras }
}

/// What the list of a step says over its rows: the heading in bold, the
/// text, the state of the search, the totals, and what the buttons do.
fn list_text(view: &StepView) -> String {
    let mut text = format!("<b>{}</b>", markup(&view.heading));
    for part in plain_parts(view) {
        text.push_str("\n\n");
        text.push_str(&markup(&part));
    }
    text
}

/// The same as plain text, for `kdialog`.
fn plain_text(view: &StepView) -> String {
    let mut text = view.heading.clone();
    for part in plain_parts(view) {
        text.push_str("\n\n");
        text.push_str(&part);
    }
    text
}

fn plain_parts(view: &StepView) -> Vec<String> {
    let hint = match view.step {
        Step::Projects => format!("{CHOOSE} checks and unchecks the projects."),
        Step::Sessions => format!(
            "{FULL_VIEW}, or a double-click on a session, shows all of it. {CHOOSE} checks and unchecks the sessions."
        ),
        Step::Setup => format!(
            "{FULL_VIEW}, or a double-click on a file, shows all of it. {CHOOSE} checks and unchecks the files."
        ),
        Step::Upload => String::new(),
    };
    [
        view.text.clone(),
        view.search_state.clone(),
        view.totals.clone(),
        hint,
    ]
    .into_iter()
    .filter(|part| !part.is_empty())
    .collect()
}

/// A text for a label of GTK that reads markup.
fn markup(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// A cell on one line: the helper reads the rows a line each.
fn cell(text: &str) -> String {
    text.replace(['\n', '\r'], " ")
}

/// `zenity --list` of a step: a hidden column with the number of the row,
/// which it prints, the ✓ of what goes, and the cells. The rows go on its
/// standard input, a cell on each line.
fn zenity_list(
    title: &str,
    text: &str,
    columns: &[Column],
    rows: &[ListRow],
    buttons: &Buttons,
) -> (Vec<String>, String) {
    let mut arguments = vec![
        "--list".to_owned(),
        format!("--title={title}"),
        format!("--text={text}"),
        format!("--width={}", LIST_SIZE.0),
        format!("--height={}", LIST_SIZE.1),
        "--column=#".to_owned(),
        format!("--column={UPLOAD_COLUMN}"),
    ];
    arguments.extend(
        columns
            .iter()
            .map(|(title, _, _)| format!("--column={title}")),
    );
    arguments.extend([
        "--hide-column=1".to_owned(),
        "--print-column=1".to_owned(),
        format!("--ok-label={}", buttons.ok.0),
        format!("--cancel-label={CANCEL_LABEL}"),
    ]);
    arguments.extend(
        buttons
            .extras
            .iter()
            .map(|(label, _)| format!("--extra-button={label}")),
    );
    let mut input = String::new();
    for (index, row) in rows.iter().enumerate() {
        input.push_str(&format!("{index}\n"));
        input.push_str(if row.checked { CHECKED } else { "" });
        input.push('\n');
        for value in &row.cells {
            input.push_str(&cell(value));
            input.push('\n');
        }
    }
    (arguments, input)
}

/// What `zenity --list` answered: OK with the number of the row it
/// printed, a button by the label it printed, or Cancel.
fn zenity_answer(code: i32, printed: &str) -> Answer {
    let first = printed.lines().next().unwrap_or_default().trim();
    match code {
        0 => Answer::Ok(first.parse().ok()),
        _ if first.is_empty() => Answer::Closed,
        _ => Answer::Button(first.to_owned()),
    }
}

/// `zenity --list --checklist` of the rows, the boxes as they are; it
/// prints the numbers of the checked rows, one on each line.
fn zenity_checklist(
    title: &str,
    text: &str,
    columns: &[Column],
    rows: &[ListRow],
) -> (Vec<String>, String) {
    let mut arguments = vec![
        "--list".to_owned(),
        "--checklist".to_owned(),
        format!("--title={title}"),
        format!("--text={}", markup(text)),
        format!("--width={}", LIST_SIZE.0),
        format!("--height={}", LIST_SIZE.1),
        format!("--column={UPLOAD_COLUMN}"),
        "--column=#".to_owned(),
    ];
    arguments.extend(
        columns
            .iter()
            .map(|(title, _, _)| format!("--column={title}")),
    );
    arguments.extend([
        "--hide-column=2".to_owned(),
        "--print-column=2".to_owned(),
        "--separator=\n".to_owned(),
        format!("--ok-label={DONE}"),
        format!("--cancel-label={CANCEL_LABEL}"),
        format!("--extra-button={SELECT_ALL_LABEL}"),
        format!("--extra-button={SELECT_NONE_LABEL}"),
    ]);
    let mut input = String::new();
    for (index, row) in rows.iter().enumerate() {
        input.push_str(if row.checked { "TRUE\n" } else { "FALSE\n" });
        input.push_str(&format!("{index}\n"));
        for value in &row.cells {
            input.push_str(&cell(value));
            input.push('\n');
        }
    }
    (arguments, input)
}

/// The rows that a checklist printed as checked, as a box for each of the
/// `count` rows. `zenity` prints a number on each line, `kdialog` each tag
/// on its own line too (`--separate-output`), in quotes in older versions.
fn checked_rows(printed: &str, count: usize) -> Vec<bool> {
    let mut checked = vec![false; count];
    for line in printed.lines() {
        let tag = line.trim().trim_matches('"');
        if let Some(index) = tag.parse::<usize>().ok().filter(|index| *index < count) {
            checked[index] = true;
        }
    }
    checked
}

/// `zenity --list --radiolist` of how many sessions to propose; it prints
/// the place of the choice in [`LIMITS`].
fn zenity_radiolist(title: &str, now: usize) -> Vec<String> {
    let mut arguments = vec![
        "--list".to_owned(),
        "--radiolist".to_owned(),
        format!("--title={title}"),
        format!("--text={LIMIT_LABEL}:"),
        "--column= ".to_owned(),
        "--column=#".to_owned(),
        format!("--column={LIMIT_LABEL}"),
        "--hide-column=2".to_owned(),
        "--print-column=2".to_owned(),
        "--hide-header".to_owned(),
        "--height=320".to_owned(),
    ];
    for (index, limit) in LIMITS.iter().enumerate() {
        arguments.push(if index == now { "TRUE" } else { "FALSE" }.to_owned());
        arguments.push(index.to_string());
        arguments.push(limit_text(*limit));
    }
    arguments
}

/// A dialog that pulses while something runs; Cancel stops it.
fn zenity_pulse(title: &str, text: &str) -> Vec<String> {
    vec![
        "--progress".to_owned(),
        "--pulsate".to_owned(),
        "--auto-close".to_owned(),
        format!("--title={title}"),
        format!("--text={}", markup(text)),
        format!("--width={UPLOAD_SIZE}"),
    ]
}

/// The dialog of the upload: its bar and its text, which its standard
/// input changes; Stop, when it can stop it, prints its label. Its close
/// box closes it, and the upload goes on.
fn zenity_progress(title: &str, text: &str, stop: bool) -> Vec<String> {
    let mut arguments = vec![
        "--progress".to_owned(),
        format!("--title={title}"),
        format!("--text={}", markup(text)),
        "--percentage=0".to_owned(),
        format!("--width={UPLOAD_SIZE}"),
        format!("--cancel-label={CLOSE}"),
    ];
    if stop {
        arguments.push(format!("--extra-button={STOP}"));
    }
    arguments
}

/// What the dialog of the upload says: the heading, the status, the text
/// of the step, and the last lines that the upload printed (such as the
/// address of the sign-in). `lines` keeps them between the calls.
fn upload_text(view: &StepView, lines: &mut Vec<String>, wizard: &mut Wizard) -> String {
    if let Some(all) = wizard.new_lines() {
        *lines = all.lines().map(str::to_owned).collect();
    }
    let last: Vec<&str> = lines
        .iter()
        .rev()
        .take(SHOWN_LINES)
        .rev()
        .map(String::as_str)
        .collect();
    let mut text = view.heading.clone();
    for part in [view.status.as_str(), view.text.as_str()] {
        if !part.is_empty() {
            text.push('\n');
            text.push_str(part);
        }
    }
    if view.log && !last.is_empty() {
        text.push_str("\n\n");
        text.push_str(&last.join("\n"));
    }
    text
}

/// The text of a progress dialog goes in one line of its input, after
/// `#`: plain text, not markup, where `zenity` reads `\n` as the line
/// break of the label and `\\` as a backslash.
fn one_line(text: &str) -> String {
    text.replace('\\', "\\\\").replace('\n', "\\n")
}

/// The menu of `kdialog` for a step: the actions first, then the rows, each
/// with its ✓ and its cells. The tag of an action is its label; that of a
/// row its number. A row opens its full view, or on the projects the
/// boxes.
fn kdialog_menu(
    title: &str,
    text: &str,
    columns: &[Column],
    rows: &[ListRow],
    buttons: &Buttons,
) -> Vec<String> {
    let mut arguments = vec![
        "--title".to_owned(),
        title.to_owned(),
        "--geometry".to_owned(),
        format!("{}x{}", LIST_SIZE.0, LIST_SIZE.1),
        "--menu".to_owned(),
        text.to_owned(),
    ];
    // A row opens its full view: that action needs no entry of its own.
    let ok = Some(&buttons.ok).filter(|(_, choice)| *choice != Choice::FullView);
    for (label, _) in buttons.extras.iter().chain(ok) {
        arguments.push(format!("action:{label}"));
        arguments.push(format!("→ {label}"));
    }
    for (index, row) in rows.iter().enumerate() {
        arguments.push(index.to_string());
        arguments.push(row_line(columns, row));
    }
    arguments
}

/// A row on one line, for `kdialog`: its ✓, then its cells with the titles
/// of the columns that need them.
fn row_line(columns: &[Column], row: &ListRow) -> String {
    let mut line = format!("{} ", if row.checked { CHECKED } else { "  " });
    let cells: Vec<String> = row
        .cells
        .iter()
        .zip(columns)
        .enumerate()
        .filter(|(_, (value, _))| !value.is_empty())
        .map(|(index, (value, (title, _, _)))| {
            if index == 0 {
                cell(value)
            } else {
                format!("{title}: {}", cell(value))
            }
        })
        .collect();
    line.push_str(&cells.join(" · "));
    line
}

/// What the menu of `kdialog` answered: an action by its label, or a row.
fn kdialog_answer(printed: &str, buttons: &Buttons) -> Answer {
    let tag = printed.lines().next().unwrap_or_default().trim();
    if let Some(label) = tag.strip_prefix("action:") {
        if *label == buttons.ok.0 {
            return Answer::Ok(None);
        }
        return Answer::Button(label.to_owned());
    }
    match tag.parse() {
        Ok(row) => Answer::Ok(Some(row)),
        Err(_) => Answer::Closed,
    }
}

fn kdialog_checklist(title: &str, text: &str, rows: &[ListRow]) -> Vec<String> {
    let mut arguments = vec![
        "--title".to_owned(),
        title.to_owned(),
        "--geometry".to_owned(),
        format!("{}x{}", LIST_SIZE.0, LIST_SIZE.1),
        "--separate-output".to_owned(),
        "--checklist".to_owned(),
        text.to_owned(),
    ];
    for (index, row) in rows.iter().enumerate() {
        arguments.push(index.to_string());
        arguments.push(
            row.cells
                .first()
                .map(|value| cell(value))
                .unwrap_or_default(),
        );
        arguments.push(if row.checked { "on" } else { "off" }.to_owned());
    }
    arguments
}

fn kdialog_radiolist(title: &str, now: usize) -> Vec<String> {
    let mut arguments = vec![
        "--title".to_owned(),
        title.to_owned(),
        "--radiolist".to_owned(),
        format!("{LIMIT_LABEL}:"),
    ];
    for (index, limit) in LIMITS.iter().enumerate() {
        arguments.push(index.to_string());
        arguments.push(limit_text(*limit));
        arguments.push(if index == now { "on" } else { "off" }.to_owned());
    }
    arguments
}

/// The parts of a preview as plain text, the words of the search marked as
/// `[word]`.
fn parts_text(parts: &[(String, PreviewLook)]) -> String {
    parts
        .iter()
        .map(|(text, look)| match look {
            PreviewLook::Mark => format!("[{text}]"),
            _ => text.clone(),
        })
        .collect()
}

/// The text of the full view: where it is from, how many words of the
/// search it marks, then the whole of it.
fn full_text(detail: &str, parts: &[(String, PreviewLook)]) -> String {
    let marks = parts
        .iter()
        .filter(|(_, look)| *look == PreviewLook::Mark)
        .count();
    let mut text = detail.to_owned();
    let marked = marked_line(marks, None);
    if !marked.is_empty() {
        text.push('\n');
        text.push_str(&marked);
        text.push_str(" as [word].");
    }
    text.push_str("\n\n");
    text.push_str(&parts_text(parts));
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tray::review_wizard::BUTTONS;

    fn view(step: Step, buttons: [Option<&str>; BUTTONS]) -> StepView {
        StepView {
            step,
            heading: "Step 2 of 4: Choose the sessions to upload to Acme".to_owned(),
            text: "Nothing goes before you confirm.".to_owned(),
            search_state: "2 sessions have the words.".to_owned(),
            status: String::new(),
            preview: step != Step::Projects,
            totals: "To upload: 2 sessions, 1.0 MB.".to_owned(),
            buttons: buttons.map(|label| label.map(str::to_owned)),
            has_rows: true,
            log: false,
        }
    }

    fn row(cells: &[&str], checked: bool) -> ListRow {
        ListRow {
            cells: cells.iter().map(|cell| (*cell).to_owned()).collect(),
            checked,
        }
    }

    #[test]
    fn the_sessions_open_their_full_view_and_the_projects_their_boxes() {
        let all = [
            Some("Select all"),
            Some("Select none"),
            Some("Leave out found"),
            Some("Back"),
            Some("Next"),
            Some("Cancel"),
        ];
        let sessions = buttons(&view(Step::Sessions, all), Helper::Zenity);
        assert_eq!(sessions.ok, (FULL_VIEW.to_owned(), Choice::FullView));
        let labels: Vec<&str> = sessions.extras.iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(labels, [CHOOSE, SEARCH, "Leave out found", "Back", "Next"]);
        let first = [
            Some("Select all"),
            Some("Select none"),
            None,
            None,
            Some("Next"),
            Some("Cancel"),
        ];
        let projects = buttons(&view(Step::Projects, first), Helper::Kdialog);
        assert_eq!(projects.ok, (CHOOSE.to_owned(), Choice::Choose));
        let labels: Vec<&str> = projects.extras.iter().map(|(l, _)| l.as_str()).collect();
        assert_eq!(
            labels,
            [
                SEARCH,
                PROPOSE,
                SELECT_ALL_LABEL,
                SELECT_NONE_LABEL,
                "Next",
                AGENT_ADD
            ]
        );
    }

    #[test]
    fn the_list_of_zenity_reads_its_rows_from_its_input_and_prints_their_number() {
        let buttons = Buttons {
            ok: (FULL_VIEW.to_owned(), Choice::FullView),
            extras: vec![(CHOOSE.to_owned(), Choice::Choose)],
        };
        let rows = [
            row(&["--odd title", "repo", "today", "1 MB", "New", ""], true),
            row(
                &["two\nlines", "repo", "today", "2 MB", "Left out", "3"],
                false,
            ),
        ];
        let (arguments, input) = zenity_list(
            "Acme",
            "<b>A &amp; B</b>",
            &SESSION_COLUMNS,
            &rows,
            &buttons,
        );
        assert!(arguments.contains(&"--hide-column=1".to_owned()));
        assert!(arguments.contains(&"--print-column=1".to_owned()));
        assert!(arguments.contains(&"--ok-label=Full view".to_owned()));
        assert!(arguments.contains(&"--extra-button=Choose…".to_owned()));
        assert!(arguments.contains(&"--column=Session".to_owned()));
        // No value of a row is an argument: one that starts with `--` is
        // no option.
        assert!(!arguments.iter().any(|argument| argument == "--odd title"));
        let lines: Vec<&str> = input.lines().collect();
        assert_eq!(lines.len(), 2 * 8);
        assert_eq!(&lines[..3], ["0", CHECKED, "--odd title"]);
        assert_eq!(&lines[8..11], ["1", "", "two lines"]);

        assert_eq!(zenity_answer(0, "1\n"), Answer::Ok(Some(1)));
        assert_eq!(zenity_answer(0, "\n"), Answer::Ok(None));
        assert_eq!(
            zenity_answer(1, "Choose…\n"),
            Answer::Button(CHOOSE.to_owned())
        );
        assert_eq!(zenity_answer(1, ""), Answer::Closed);
    }

    #[test]
    fn a_checklist_gives_a_box_for_each_row() {
        let rows = [row(&["a"], true), row(&["b"], false), row(&["c"], false)];
        let (arguments, input) = zenity_checklist("Acme", "Choose", &PROJECT_COLUMNS, &rows);
        assert!(arguments.contains(&"--checklist".to_owned()));
        assert!(arguments.contains(&"--print-column=2".to_owned()));
        assert!(input.starts_with("TRUE\n0\na\nFALSE\n1\nb\n"));
        assert_eq!(checked_rows("0\n2\n", 3), [true, false, true]);
        assert_eq!(checked_rows("\"1\"\n", 3), [false, true, false]);
        assert_eq!(checked_rows("7\n", 3), [false, false, false]);
        assert_eq!(checked_rows("", 2), [false, false]);
        let kdialog = kdialog_checklist("Acme", "Choose", &rows);
        assert_eq!(&kdialog[kdialog.len() - 3..], ["2", "c", "off"]);
    }

    #[test]
    fn the_menu_of_kdialog_has_the_actions_first_then_the_rows() {
        let buttons = Buttons {
            ok: (FULL_VIEW.to_owned(), Choice::FullView),
            extras: vec![(SEARCH.to_owned(), Choice::Search)],
        };
        let rows = [row(
            &["Fix the badge", "archestra", "today", "1 MB", "New", "2"],
            true,
        )];
        let arguments = kdialog_menu("Acme", "Step", &SESSION_COLUMNS, &rows, &buttons);
        let tail = &arguments[6..];
        assert_eq!(
            tail,
            [
                "action:Search…",
                "→ Search…",
                "0",
                "✓ Fix the badge · Project: archestra · Last activity: today · Size: 1 MB · State: New · Found: 2",
            ]
        );
        assert_eq!(kdialog_answer("0\n", &buttons), Answer::Ok(Some(0)));
        assert_eq!(
            kdialog_answer("action:Search…\n", &buttons),
            Answer::Button(SEARCH.to_owned())
        );
        assert_eq!(
            kdialog_answer("action:Full view\n", &buttons),
            Answer::Ok(None)
        );
    }

    #[test]
    fn the_full_view_is_plain_text_with_the_words_marked() {
        let parts = vec![
            (
                "The whole session: 1 message.\n".to_owned(),
                PreviewLook::Note,
            ),
            ("\n".to_owned(), PreviewLook::Text),
            ("You · today\n".to_owned(), PreviewLook::Label),
            ("keep the ".to_owned(), PreviewLook::Text),
            ("token".to_owned(), PreviewLook::Mark),
            (" here\n".to_owned(), PreviewLook::Text),
        ];
        assert_eq!(
            full_text("archestra · today · 1 MB", &parts),
            "archestra · today · 1 MB\n1 word marked as [word].\n\nThe whole session: 1 message.\n\nYou · today\nkeep the [token] here\n"
        );
    }

    #[test]
    fn the_text_of_a_dialog_is_markup_and_a_progress_line_has_no_line_break() {
        let text = list_text(&view(Step::Sessions, Default::default()));
        assert!(text.starts_with("<b>Step 2 of 4:"), "{text}");
        assert_eq!(markup("a < b & c"), "a &lt; b &amp; c");
        assert_eq!(
            one_line("Uploading\nNow: <x> C:\\w"),
            "Uploading\\nNow: <x> C:\\\\w"
        );
        let progress = zenity_progress("Acme", "Uploading", true);
        assert!(progress.contains(&"--extra-button=Stop".to_owned()));
        assert!(
            !zenity_progress("Acme", "Uploading", false)
                .contains(&"--extra-button=Stop".to_owned())
        );
        let propose = zenity_radiolist("Acme", 1);
        assert_eq!(propose.iter().filter(|value| *value == "TRUE").count(), 1);
    }
}
