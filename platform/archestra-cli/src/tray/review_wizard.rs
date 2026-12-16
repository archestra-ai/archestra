//! The review wizard of the Claude Code sessions, as every desktop shows
//! it, in four steps:
//!
//! 1. The projects, each with a check box, and how many sessions to
//!    propose. The text says that single sessions come in the next step.
//! 2. The sessions of the selected projects, each with a check box.
//! 3. The rule files and skills that go with those sessions, each with a
//!    check box.
//! 4. The upload: a bar and how far it is. Before the sessions go, the
//!    line under the bar is the last one that the upload printed, such as
//!    the sign-in of this computer.
//!
//! On the first two steps a search finds the sessions with words the person
//! names, in their messages and Claude's answers; on the third it finds the
//! files with the words. "Leave out found" unchecks them. The totals of what
//! goes show under the list. Nothing goes before the person confirms the
//! third step; [`crate::sessions::Review`] keeps what they choose.
//!
//! This module has what the windows of the systems share: the texts and the
//! buttons of each step ([`step_view`]), the cells of the lists, the upload
//! that the tray action shows in the last step ([`UploadShared`],
//! [`WindowView`]), and the steps themselves ([`Wizard`]), which the window
//! of macOS and the dialogs of Linux follow. Each system draws them its own
//! way; the words are the same everywhere.

use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use crate::sessions::{
    Limit, Look as PreviewLook, PreviewJob, Progress, Review, ReviewRow, Totals, shown_size,
};
use crate::tray::actions::Cancel;
use crate::tray::actions::sessions::{UploadView, state_line};
use crate::tray::model::DREAMER_UPLOAD;
use crate::tray::status::End;

// The steps as a state that a window follows: the window of macOS and the
// dialogs of Linux. The window of Windows keeps its own, in its controls.
#[cfg(any(target_os = "macos", target_os = "linux"))]
mod steps;
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub use self::steps::*;

/// The buttons: three on the left, three on the right. Next is the default.
pub const SELECT_ALL: usize = 0;
pub const SELECT_NONE: usize = 1;
pub const LEAVE_OUT: usize = 2;
pub const BACK: usize = 3;
pub const NEXT: usize = 4;
pub const CANCEL: usize = 5;
pub const BUTTONS: usize = 6;
// The dialogs of Linux have their buttons in their own order.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const LEFT: [usize; 3] = [SELECT_ALL, SELECT_NONE, LEAVE_OUT];
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const RIGHT: [usize; 3] = [BACK, NEXT, CANCEL];

/// A column of a list: its title, the share of the width of the list that
/// it takes, in hundredths, and whether its text is on the right.
pub type Column = (&'static str, i32, bool);

pub const PROJECT_COLUMNS: [Column; 5] = [
    ("Project or folder", 44, false),
    ("Sessions", 12, true),
    ("Size", 12, true),
    ("Last activity", 18, false),
    ("Found", 14, true),
];
pub const SESSION_COLUMNS: [Column; 6] = [
    ("Session", 38, false),
    ("Project", 18, false),
    ("Last activity", 16, false),
    ("Size", 9, true),
    ("State", 10, false),
    ("Found", 9, true),
];
pub const SETUP_COLUMNS: [Column; 5] = [
    ("Rule file or skill", 34, false),
    ("Kind", 10, false),
    ("Path", 38, false),
    ("Size", 9, true),
    ("Found", 9, true),
];
/// The column of the list of sessions with the state of the session. The
/// dialogs of Linux show the list again after a change instead.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const SESSION_STATE_COLUMN: usize = 4;
pub const LIMIT_LABEL: &str = "Propose";
pub const SEARCH_CUE: &str = "Search your messages and Claude's replies";
pub const SETUP_SEARCH_CUE: &str = "Search the rule files and skills";
pub const READING: &str = "Reading your Claude Code sessions. The first time takes a while.";
pub const NO_SESSIONS: &str = "This computer has no Claude Code sessions.";
/// What the preview says before it has a session or a file to show.
pub const READING_SESSION: &str = "Reading the session…";
pub const SELECT_SESSION: &str = "Select a session to read what it holds.";
pub const SELECT_FILE: &str = "Select a file to read what it says.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    Projects,
    Sessions,
    Setup,
    Upload,
}

/// Wakes the window that shows the upload, on its own thread: the upload
/// printed a line, or ended.
pub type Wake = Arc<dyn Fn() + Send + Sync>;

/// What the upload told the window, which the tray action writes from its
/// thread.
#[derive(Default)]
pub struct UploadShared {
    pub lines: Vec<String>,
    pub end: Option<End>,
    pub cancel: Option<Cancel>,
    /// The person has not closed the window.
    pub open: bool,
    /// Wakes the window that shows the upload now: a window opened again
    /// takes the upload over.
    pub wake: Option<Wake>,
    /// An upload from a terminal: the window shows its progress only, and
    /// cannot stop it.
    pub watched: bool,
}

pub type SharedUpload = Arc<Mutex<UploadShared>>;

pub fn lock(upload: &SharedUpload) -> MutexGuard<'_, UploadShared> {
    upload.lock().unwrap_or_else(PoisonError::into_inner)
}

/// The upload that a window of this process started last. A window opened
/// while it runs shows it.
static LAST_UPLOAD: Mutex<Option<SharedUpload>> = Mutex::new(None);

/// The upload that runs as a window opens: one of an earlier window of
/// this process, else one from a terminal, as its progress says.
pub fn running_upload(progress: &dyn Fn() -> Option<Progress>) -> Option<SharedUpload> {
    LAST_UPLOAD
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
        .filter(|upload| lock(upload).end.is_none())
        .or_else(|| {
            progress()
                .is_some_and(|progress| progress.is_running())
                .then(|| {
                    Arc::new(Mutex::new(UploadShared {
                        watched: true,
                        ..UploadShared::default()
                    }))
                })
        })
}

/// The upload of the window that the person just confirmed: a window
/// opened while it runs shows it.
pub fn keep_last_upload(upload: &SharedUpload) {
    *LAST_UPLOAD.lock().unwrap_or_else(PoisonError::into_inner) = Some(Arc::clone(upload));
}

/// The button of the window that adds the MCP server of the sessions to
/// Claude Code ([`crate::sessions::claude_code`]): an agent then helps the
/// person choose from the chat. Its label says where Claude Code stands.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum AgentButton {
    /// Claude Code is not asked yet, or is asked now.
    #[default]
    Checking,
    NotAdded,
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    Adding,
    Added,
    /// `claude` is not on the `PATH`: the button shows the command.
    NoClaude,
}

/// What the button says and does.
pub const AGENT_ADD: &str = "Add to Claude Code";
pub const AGENT_ADDED: &str = "In Claude Code ✓";
pub const AGENT_ADDING: &str = "Adding…";
/// The tip of the button.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const AGENT_TIP: &str = "Lets Claude Code help you choose from the chat: it adds the MCP server archestra-sessions for all your folders. Claude lists, searches and reads your sessions, and you confirm each upload.";

impl AgentButton {
    /// Its label; `None`: no button. The dialogs of Linux have a button
    /// of their own.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub fn label(&self) -> Option<&'static str> {
        match self {
            Self::Checking => None,
            Self::NotAdded | Self::NoClaude => Some(AGENT_ADD),
            Self::Adding => Some(AGENT_ADDING),
            Self::Added => Some(AGENT_ADDED),
        }
    }

    /// A press adds the server.
    #[cfg_attr(target_os = "linux", allow(dead_code))]
    pub fn works(&self) -> bool {
        matches!(self, Self::NotAdded | Self::NoClaude)
    }

    pub fn of(state: &crate::sessions::claude_code::McpState) -> Self {
        use crate::sessions::claude_code::McpState;
        match state {
            McpState::Added => Self::Added,
            McpState::NotAdded => Self::NotAdded,
            McpState::NoClaude => Self::NoClaude,
        }
    }
}

#[cfg_attr(target_os = "linux", allow(dead_code))]
/// Asks Claude Code whether it has the MCP server, off the window's thread:
/// `done` gets the answer there.
pub fn check_agent(done: impl FnOnce(AgentButton) + Send + 'static) {
    std::thread::spawn(move || {
        done(AgentButton::of(&crate::sessions::claude_code::state()));
    });
}

/// Adds the MCP server to Claude Code, off the window's thread: `done` gets
/// the new state of the button and what to tell the person.
pub fn add_agent(
    home: std::path::PathBuf,
    done: impl FnOnce(AgentButton, String, bool) + Send + 'static,
) {
    std::thread::spawn(move || match crate::sessions::claude_code::add(&home) {
        Ok(added) => done(AgentButton::Added, added.text(), false),
        Err(error) => done(
            AgentButton::of(&crate::sessions::claude_code::state()),
            error,
            true,
        ),
    });
}

/// The last step of the window, for the tray action.
pub struct WindowView {
    pub shared: SharedUpload,
}

impl WindowView {
    fn change(&self, change: impl FnOnce(&mut UploadShared)) {
        let wake = {
            let mut shared = lock(&self.shared);
            change(&mut shared);
            shared.wake.clone()
        };
        if let Some(wake) = wake {
            wake();
        }
    }
}

impl UploadView for WindowView {
    fn watch(&self, cancel: &Cancel) {
        self.change(|shared| shared.cancel = Some(cancel.clone()));
    }

    fn line(&self, text: &str) {
        self.change(|shared| shared.lines.push(text.to_owned()));
    }

    fn ended(&self, end: &End) {
        self.change(|shared| shared.end = Some(end.clone()));
    }

    fn is_open(&self) -> bool {
        lock(&self.shared).open
    }
}

/// What a step shows: its texts and which controls and buttons it has.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StepView {
    pub step: Step,
    pub heading: String,
    pub text: String,
    pub search_state: String,
    pub status: String,
    /// The preview of the selected session or file under the list.
    pub preview: bool,
    pub totals: String,
    /// The label of each button; `None`: the step has not that button.
    pub buttons: [Option<String>; BUTTONS],
    pub has_rows: bool,
}

/// The label of the last button while the upload stops.
const STOPPING: &str = "Stopping…";

/// What [`step_view`] reads of a window.
pub struct StepInputs<'a> {
    pub step: Step,
    pub target: &'a str,
    /// What the first step waits for, or why it is empty, until the
    /// sessions are read.
    pub text: &'a str,
    /// `None` while the sessions are read, and after a read that failed.
    pub review: Option<&'a Review>,
    /// A search of the sessions runs.
    pub searching: bool,
    /// How far the upload is now; read only by the steps that show it.
    pub progress: &'a dyn Fn() -> Option<Progress>,
    pub upload: &'a UploadShared,
    /// The window opened on an upload that ran: it has no wizard.
    pub attached: bool,
}

/// The texts and the buttons of the step that a window shows.
pub fn step_view(inputs: &StepInputs<'_>) -> StepView {
    let StepInputs {
        step,
        target,
        review,
        upload,
        ..
    } = *inputs;
    let has_rows = review.is_some();
    let search_state = match review.and_then(Review::search) {
        _ if inputs.searching => "Searching…".to_owned(),
        Some(result) => match result.hits.len() {
            0 => "No session has the words.".to_owned(),
            1 => "1 session has the words.".to_owned(),
            hits => format!("{hits} sessions have the words."),
        },
        None => String::new(),
    };
    let leave_out = review
        .and_then(Review::search)
        .is_some_and(|result| !result.hits.is_empty())
        .then(|| "Leave out found".to_owned());
    let totals = review.map_or_else(String::new, |review| totals_line(review.totals(), review));
    match step {
        Step::Projects => StepView {
            step,
            heading: format!("Step 1 of 4: Choose the projects to upload to {target}"),
            text: match review {
                Some(review) => format!(
                    "{}\n\nLeave out whole projects and folders here. In the next step you can leave out single sessions. The search finds words in your messages and Claude's replies.",
                    state_line(review, (inputs.progress)().as_ref())
                ),
                None => inputs.text.to_owned(),
            },
            search_state,
            status: String::new(),
            preview: false,
            totals,
            buttons: [
                has_rows.then(|| "Select all".to_owned()),
                has_rows.then(|| "Select none".to_owned()),
                leave_out,
                None,
                Some("Next".to_owned()),
                Some("Cancel".to_owned()),
            ],
            has_rows,
        },
        Step::Sessions => StepView {
            step,
            heading: format!("Step 2 of 4: Choose the sessions to upload to {target}"),
            text: format!(
                "Nothing goes before you confirm. Leave out what {target} must not have. The next step shows the rule files and skills that go with the sessions."
            ),
            search_state,
            status: String::new(),
            preview: has_rows,
            totals,
            buttons: [
                Some("Select all".to_owned()),
                Some("Select none".to_owned()),
                leave_out,
                Some("Back".to_owned()),
                Some("Next".to_owned()),
                Some("Cancel".to_owned()),
            ],
            has_rows,
        },
        Step::Setup => {
            let search = review.and_then(Review::setup_search);
            let search_state = match search.map(|search| search.hits.len()) {
                None => String::new(),
                Some(0) => "No file has the words.".to_owned(),
                Some(1) => "1 file has the words.".to_owned(),
                Some(hits) => format!("{hits} files have the words."),
            };
            let leave_out = search
                .is_some_and(|search| !search.hits.is_empty())
                .then(|| "Leave out found".to_owned());
            let has_files = review.is_some_and(|review| !review.setup_shown().is_empty());
            StepView {
                step,
                heading: format!(
                    "Step 3 of 4: Choose the rule files and skills to upload to {target}"
                ),
                text: format!(
                    "They go with the sessions you chose: your personal ones, and those of their repos and folders. Leave out what {target} must not have. A file you leave out also goes away from {target} if an earlier upload sent it."
                ),
                search_state,
                status: String::new(),
                preview: has_files || search.is_some(),
                totals,
                buttons: [
                    Some("Select all".to_owned()),
                    Some("Select none".to_owned()),
                    leave_out,
                    Some("Back".to_owned()),
                    Some(review.map_or_else(|| "Upload".to_owned(), Review::confirm_label)),
                    Some("Cancel".to_owned()),
                ],
                has_rows,
            }
        }
        Step::Upload => {
            let (heading, status, close) = match &upload.end {
                Some(end) => (
                    end.title.clone(),
                    end.body.clone().unwrap_or_default(),
                    "Close",
                ),
                None => (
                    if inputs.attached {
                        format!("Uploading to {target}")
                    } else {
                        format!("Step 4 of 4: Upload to {target}")
                    },
                    upload_status((inputs.progress)().as_ref(), upload),
                    if upload.watched {
                        "Close"
                    } else if upload.cancel.as_ref().is_some_and(Cancel::is_cancelled) {
                        STOPPING
                    } else {
                        "Stop"
                    },
                ),
            };
            let text = match () {
                _ if upload.end.is_some() => String::new(),
                _ if upload.watched => {
                    "This upload started in a terminal. You can close this window: the upload goes on.".to_owned()
                }
                _ => format!(
                    "You can close this window: the upload goes on. {DREAMER_UPLOAD} in the menu opens it again."
                ),
            };
            StepView {
                step,
                heading,
                text,
                search_state: String::new(),
                status,
                preview: false,
                totals: String::new(),
                buttons: [None, None, None, None, None, Some(close.to_owned())],
                has_rows,
            }
        }
    }
}

/// `To upload: 12 sessions, 34.5 MB.`, then the rule files and skills.
pub fn totals_line(totals: Totals, review: &Review) -> String {
    format!("To upload: {}. {}", totals.line(), review.setup_line())
}

/// How far the upload is, under its bar. Before the sessions go: the last
/// lines that the upload printed ([`last_said`]), such as the address and
/// the code to approve for the sign-in of this computer.
pub fn upload_status(progress: Option<&Progress>, upload: &UploadShared) -> String {
    match progress.filter(|progress| progress.is_running()) {
        Some(progress) if progress.sessions_total > 0 => {
            let at = (progress.sessions_done + progress.sessions_failed + 1)
                .min(progress.sessions_total);
            let mut status = format!(
                "Uploading {at} of {}: {} of {}.",
                progress.sessions_total,
                shown_size(progress.bytes_done),
                shown_size(progress.bytes_total)
            );
            if let Some(title) = &progress.current {
                status.push_str(&format!(" Now: {title}."));
            }
            status
        }
        _ if upload.cancel.as_ref().is_some_and(Cancel::is_cancelled) => {
            "Stopping the upload…".to_owned()
        }
        _ => last_said(&upload.lines).unwrap_or_else(|| "Starting the upload…".to_owned()),
    }
}

/// The most lines of the upload that its status shows.
const SAID_LINES: usize = 4;

/// The last block of lines that the upload printed: the lines after the
/// last empty one, at most [`SAID_LINES`]. A sign-in prints the address
/// to approve and the code on lines of their own, and the person needs
/// both. `None`: it printed nothing.
fn last_said(lines: &[String]) -> Option<String> {
    let said: Vec<&str> = lines
        .iter()
        .rev()
        .skip_while(|line| line.trim().is_empty())
        .take_while(|line| !line.trim().is_empty())
        .take(SAID_LINES)
        .map(String::as_str)
        .collect();
    (!said.is_empty()).then(|| said.into_iter().rev().collect::<Vec<_>>().join("\n"))
}

/// The cells of a project in the list of the first step.
pub fn project_cells(review: &Review, index: usize) -> [String; 5] {
    let project = &review.projects[index];
    let found = if review.search().is_some() {
        review.project_hits(index).to_string()
    } else {
        String::new()
    };
    [
        project.name.clone(),
        project.open.sessions.to_string(),
        shown_size(project.open.bytes),
        project.shown_activity(),
        found,
    ]
}

/// The cells of a session in the list of the second step.
pub fn session_cells(row: &ReviewRow, found_lines: Option<usize>) -> [String; 6] {
    let title = if row.title.trim().is_empty() {
        row.session_id.clone()
    } else {
        row.title.clone()
    };
    [
        title,
        row.project.clone(),
        row.shown_activity(),
        shown_size(row.size),
        row.state_label().to_owned(),
        found_lines
            .map(|lines| lines.to_string())
            .unwrap_or_default(),
    ]
}

/// The cells of a rule file or a skill in the list of the third step.
pub fn setup_cells(review: &Review, index: usize) -> [String; 5] {
    let row = &review.setup[index];
    let found = review
        .setup_search()
        .and_then(|search| search.hits.get(&index))
        .map(ToString::to_string)
        .unwrap_or_default();
    [
        row.label.clone(),
        row.kind_label().to_owned(),
        row.path.clone(),
        shown_size(row.size),
        found,
    ]
}

/// The text of a limit in its choice, after [`LIMIT_LABEL`].
pub fn limit_text(limit: Limit) -> String {
    match limit {
        Limit::Last(count) => format!("the last {count} sessions"),
        Limit::All => "all sessions".to_owned(),
    }
}

/// What the full view of a row shows: what it is, and its whole text now
/// (a rule file or a skill) or once `job` read the whole session. It is a
/// large window of its own, beside the wizard.
pub struct FullView {
    pub title: String,
    /// Where it is from: the project of a session, the path of a file.
    pub detail: String,
    pub parts: Vec<(String, PreviewLook)>,
    pub job: Option<PreviewJob>,
}

/// The button over the preview that opens the full view of the selected
/// row, and its tip; a double-click on a row opens it too. The dialogs of
/// Linux have no preview and no window of their own: their full view is a
/// text box of the helper, with the words marked as `[word]`, and they use
/// only `FULL_VIEW` of these.
pub const FULL_VIEW: &str = "Full view";
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const FULL_VIEW_TIP: &str =
    "Open the whole text in a large window. A double-click on a row opens it too.";
/// The name of the preview, over it.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const PREVIEW_LABEL: &str = "Preview";
/// The buttons of the full view: Previous and Next go through the marked
/// words of the search.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const FULL_VIEW_FIND: &str = "Find…";
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const FULL_VIEW_PREVIOUS: &str = "Previous";
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const FULL_VIEW_NEXT: &str = "Next";
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub const FULL_VIEW_CLOSE: &str = "Close";

/// The full view of session or rule file `index` of the review on `step`:
/// the whole of it, with the words of the search marked. `None` on the
/// other steps, or when the row is not there.
pub fn full_view(review: &Review, step: Step, index: usize) -> Option<FullView> {
    match step {
        Step::Sessions => {
            let cells = session_cells(review.rows.get(index)?, None);
            Some(FullView {
                title: cells[0].clone(),
                detail: format!("{} · {} · {}", cells[1], cells[2], cells[3]),
                parts: vec![(READING_SESSION.to_owned(), PreviewLook::Note)],
                job: review.whole_job(index),
            })
        }
        Step::Setup => {
            review.setup.get(index)?;
            let cells = setup_cells(review, index);
            Some(FullView {
                title: cells[0].clone(),
                detail: format!("{} · {}", cells[1], cells[2]),
                parts: review.setup_whole(index)?.parts(),
                job: None,
            })
        }
        Step::Projects | Step::Upload => None,
    }
}

/// Which marked word of a full view shows: "3 of 12 marked".
pub fn marked_line(count: usize, at: Option<usize>) -> String {
    match (count, at) {
        (0, _) => String::new(),
        (count, Some(at)) => format!("{} of {count} marked", at + 1),
        (1, None) => "1 word marked".to_owned(),
        (count, None) => format!("{count} words marked"),
    }
}

/// The marked word that Previous (`forward` false) or Next goes to, of
/// `count`, from `at`.
#[cfg_attr(target_os = "linux", allow(dead_code))]
pub fn next_mark(count: usize, at: Option<usize>, forward: bool) -> Option<usize> {
    if count == 0 {
        return None;
    }
    Some(match (forward, at) {
        (true, None) => 0,
        (true, Some(at)) => (at + 1) % count,
        (false, None) => count - 1,
        (false, Some(at)) => (at + count - 1) % count,
    })
}
