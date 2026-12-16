//! The status window of a run of the tray icon, as plain data with no OS
//! types, so that every system tests it.
//!
//! A connect, a disconnect or a sign-in from the tray icon runs the program
//! with `--events` (`connect::events` has the names and the states): each
//! line that the run prints goes to [`RunStatus::apply`], and the window of
//! each OS draws [`RunStatus::view`]. The rows come only from the events and
//! the receipts: the tray icon has no connect logic of its own.
//!
//! The words follow one rule: each fact once. The title says what the
//! person does now, or what happened. The body is there only when it adds
//! a reason or a next step. The code of the approval stands alone under the
//! body. A row has a note only when its step needs the person or failed,
//! and the body does not say it already. A state word says what happened
//! to that step.
//!
//! One window for each app ([`Board`]): a second connect of the app shows
//! the window of the first, and the sign-in after a connect shows in the
//! window of that connect.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde_json::Value;

use super::model::{SIGN_IN_ITEM, Sign, Step as MenuStep, branded};
use crate::connect::receipt::{PART_DONE, PART_NEEDS_STEP, SIGN_IN_FAILED};
use crate::connect::status::{AppStatus as Setup, SIGN_IN_LABEL};
use crate::contexts::sentence;

/// The row of the approval in the browser.
pub const APPROVAL_LABEL: &str = "Approval in the browser";
/// The title while the approval waits for the person.
const APPROVE_TITLE: &str = "Approve in your browser";
/// The title while the sign-in waits for the person in the browser.
const SIGN_IN_TITLE: &str = "Sign in to the MCP gateway";
/// The title of a run that takes itself back after Cancel.
const CANCELLING: &str = "Putting back what was changed";
/// The end of a cancelled run that put everything back.
const NOTHING_CHANGED: &str = "Nothing was changed.";
/// The title of a cancelled run that could not put everything back.
const NOT_EVERYTHING_PUT_BACK: &str = "Not everything was put back";
/// What the program says when it could not open the browser
/// (`connect::commands::connecting`): the person then opens the approval
/// address by hand, and the window shows it.
const NO_BROWSER: &str = "archestra could not open the browser";

/// What a run does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Connect,
    Disconnect,
    /// `archestra connect <app> --sign-in`.
    SignIn,
    /// No run: the setup of an app as `connect::status` says it.
    Setup,
    /// A run over the clients of a deployment: the deployment connects or
    /// disconnects, or all of its clients do. Each client says which way
    /// it goes when it starts.
    Operation,
    /// `archestra update`, or its check alone.
    Update,
}

/// Which step a row is: the word of a step that went well depends on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Step {
    /// The approval in the browser.
    Approval,
    /// A part of the setup: Tools, LLM proxy, Skills, Plugins, Launch check.
    Part,
    /// The sign-in to the MCP gateway.
    SignIn,
    /// A step of an update.
    Update(UpdateStep),
}

/// A step of an update: the three of `archestra update --events`, then the
/// start of the tray icon from the new program.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateStep {
    Check,
    Download,
    Install,
    Restart,
}

impl UpdateStep {
    fn label(self) -> &'static str {
        match self {
            Self::Check => "Check for updates",
            Self::Download => "Download",
            Self::Install => "Installation",
            Self::Restart => "Restart",
        }
    }
}

/// The state of one step of a run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StepState {
    /// Not started yet.
    Waiting,
    /// In work: by the program, or by the person in the browser.
    Working,
    /// It went well: approved, connected, disconnected or signed in.
    Done,
    /// In place, with a step for the person: what to do. Empty: the body
    /// says it.
    NeedsStep(String),
    /// Why it failed. Empty: no reason is known.
    Failed(String),
    /// In work when the person cancelled the run.
    Cancelled,
    /// The sign-in: the earlier sign-in of the app is being cleared.
    SigningOut,
    /// The sign-in: the earlier sign-in of the app is cleared.
    SignedOut,
}

impl StepState {
    /// The state in the words of the window and of the menu. A step that
    /// waits when the run is over did not start. "Done" is no word: each
    /// step says what happened to it.
    pub fn words(&self, step: Step, kind: Kind, running: bool) -> &'static str {
        match self {
            Self::Waiting if running => "Waiting",
            Self::Waiting => "Not started",
            // These two steps are the person's: nothing works meanwhile.
            Self::Working if matches!(step, Step::Approval | Step::SignIn) => "Waiting for you",
            Self::Working | Self::SigningOut => "Working…",
            Self::Cancelled => "Cancelled",
            Self::Failed(_) => "Failed",
            Self::NeedsStep(_) if step == Step::SignIn => "Needed",
            Self::NeedsStep(_) => "Needs a step",
            Self::SignedOut => "Signed out",
            Self::Done => match (step, kind) {
                (Step::Approval, _) => "Approved",
                (Step::Part, Kind::Disconnect) => "Disconnected",
                (Step::Part, _) => "Connected",
                (Step::SignIn, _) => "Signed in",
                (Step::Update(UpdateStep::Check), _) => "Checked",
                (Step::Update(UpdateStep::Download), _) => "Downloaded",
                (Step::Update(UpdateStep::Install), _) => "Installed",
                (Step::Update(UpdateStep::Restart), _) => "Restarted",
            },
        }
    }

    /// The state needs the eyes of the person: in work, a step left, or a
    /// failure. Its word has the colour of the text; the others are
    /// secondary.
    pub fn wants_attention(&self) -> bool {
        matches!(
            self,
            Self::Working | Self::SigningOut | Self::NeedsStep(_) | Self::Failed(_)
        )
    }

    /// The state as the picture of a line of the menu.
    pub fn sign(&self) -> Sign {
        match self {
            Self::Waiting | Self::Cancelled => Sign::Off,
            Self::Working | Self::SigningOut => Sign::Working,
            Self::Done | Self::SignedOut => Sign::On,
            Self::NeedsStep(_) => Sign::Needs,
            Self::Failed(_) => Sign::Failed,
        }
    }

    /// What to do, or why it failed.
    fn reason(&self) -> Option<&str> {
        match self {
            Self::NeedsStep(text) | Self::Failed(text) if !text.trim().is_empty() => {
                Some(text.trim())
            }
            _ => None,
        }
    }
}

/// The approval in the browser.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Approval {
    state: StepState,
    /// The code that the person compares with the browser.
    code: Option<String>,
    url: Option<String>,
    /// The browser did not open: the person opens the address by hand.
    by_hand: bool,
}

impl Approval {
    /// The note of the approval in a menu, which has no body: the code to
    /// compare. The address, when the browser did not open, is in the
    /// notification and in "Show status…": a menu line that long would be
    /// as wide as the screen. Only a program that sends no code gets it.
    fn menu_note(&self) -> Option<String> {
        match (&self.code, self.url.as_ref().filter(|_| self.by_hand)) {
            (Some(code), _) => Some(format!("Check that the page shows the code {code}.")),
            (None, Some(url)) => Some(format!("Open {url} in the browser.")),
            (None, None) => None,
        }
    }
}

/// The steps of an update.
#[derive(Debug, Clone, PartialEq, Eq)]
struct UpdateSteps {
    check: StepState,
    /// What the check found. `None`: it did not end.
    found: Option<Found>,
    download: StepState,
    install: StepState,
    /// The tray icon starts again from the new program.
    restart: StepState,
}

/// What the check of an update found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Found {
    /// This computer has the program that Archestra serves.
    Nothing,
    /// Archestra serves another program: its version, when it names one.
    Newer(Option<String>),
}

/// The steps of one app.
#[derive(Debug, Clone, PartialEq, Eq)]
struct AppSteps {
    id: String,
    label: String,
    parts: Vec<PartStep>,
    /// The sign-in to the MCP gateway. `None`: the setup has none.
    sign_in: Option<StepState>,
    /// The program said that the setup has a sign-in (`"signIn":true` on
    /// `app started`): a sign-in that never started is a step that did not
    /// start, not a step that the setup does not have.
    sign_in_announced: bool,
    /// The run takes the setup of the app off this computer: its parts end
    /// "Disconnected".
    leaving: bool,
    /// How the run ended for the app. `None`: it did not end yet.
    end: Option<AppEnd>,
}

/// How a run ended for one app.
#[derive(Debug, Clone, PartialEq, Eq)]
enum AppEnd {
    Connected,
    Disconnected,
    /// Why, as the run said it.
    Failed(String),
    /// The run left the app as it was: why.
    Unchanged(String),
}

impl AppSteps {
    /// The run works on the app now: it started, and did not end. A run
    /// works on one client at a time.
    fn in_work(&self) -> bool {
        self.end.is_none()
    }

    /// The row of the app in an operation: how the run went for it, or
    /// where it is. `said`: a note, or `None` when the body says it.
    fn row(&self, running: bool, said: &dyn Fn(Option<&str>) -> Option<String>) -> Row {
        let any = |state: fn(&StepState) -> bool| {
            self.parts.iter().any(|part| state(&part.state))
                || self.sign_in.as_ref().is_some_and(state)
        };
        let (state, sign, reason) = match &self.end {
            // How to sign in, as the app says it, once the run ended: the
            // body of the end names the clients, not the steps of each one.
            Some(AppEnd::Connected) => (
                "Connected",
                Sign::On,
                self.sign_in
                    .as_ref()
                    .filter(|_| !running)
                    .and_then(StepState::reason),
            ),
            Some(AppEnd::Disconnected) => ("Disconnected", Sign::Off, None),
            Some(AppEnd::Failed(reason)) => ("Failed", Sign::Failed, Some(reason.as_str())),
            Some(AppEnd::Unchanged(reason)) => ("Not changed", Sign::Off, Some(reason.as_str())),
            // The sign-in is the person's step, in the browser.
            None if running && self.sign_in == Some(StepState::Working) => {
                ("Waiting for you", Sign::Working, None)
            }
            None if running => ("Working…", Sign::Working, None),
            // The run ended before the app did.
            None if any(|state| matches!(state, StepState::Failed(_))) => {
                ("Failed", Sign::Failed, None)
            }
            None if any(|state| *state == StepState::Cancelled) => ("Cancelled", Sign::Off, None),
            None if any(|state| *state != StepState::Waiting) => ("Stopped", Sign::Off, None),
            None => ("Not started", Sign::Off, None),
        };
        Row {
            label: self.label.clone(),
            state: state.to_owned(),
            sign,
            // How to sign in later is no news: a client that connected keeps
            // its state in the secondary colour.
            attention: matches!(sign, Sign::Working | Sign::Failed)
                || (reason.is_some() && self.end != Some(AppEnd::Connected)),
            note: said(reason),
            indent: false,
        }
    }

    fn new(id: &str, label: &str, leaving: bool) -> Self {
        Self {
            id: id.to_owned(),
            label: label.to_owned(),
            parts: Vec::new(),
            sign_in: None,
            sign_in_announced: false,
            leaving,
            end: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct PartStep {
    part: String,
    label: String,
    state: StepState,
}

/// How a run ended: the text of its notification, and the title and the
/// body of its window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct End {
    /// The text of the notification at the end: whole sentences.
    pub text: String,
    /// The notification has the warning icon.
    pub failed: bool,
    /// The title of the window: what happened, with no period.
    pub title: String,
    /// The body of the window: a reason or a next step. `None`: the title
    /// says it all.
    pub body: Option<String>,
}

impl End {
    /// The end of a connect, from the receipts after it: the apps that are
    /// connected, and those that are set up and wait for their sign-in. One
    /// of them has an app.
    pub fn connect(product: &str, connected: &[&str], sign_in_needed: &[&str]) -> Self {
        let (title, body) = match (connected, sign_in_needed) {
            (apps, []) => (
                format!("{} {} connected to {product}", sentence(apps), is(apps)),
                None,
            ),
            ([], needing) => (
                format!("{} {} a sign-in", sentence(needing), needs(needing)),
                Some(set_up_and_sign_in(product, needing)),
            ),
            (apps, needing) => (
                format!("{} {} a sign-in", sentence(needing), needs(needing)),
                Some(format!(
                    "{} {} connected to {product}. {} {} set up. To sign {} in, use {SIGN_IN_ITEM} in the menu of the {product} icon.",
                    sentence(apps),
                    is(apps),
                    sentence(needing),
                    is(needing),
                    it(needing),
                )),
            ),
        };
        Self {
            text: connect_end(product, connected, sign_in_needed),
            failed: !sign_in_needed.is_empty(),
            title,
            body,
        }
    }

    /// A connect that set nothing up. `apps`: the app of the run, else the
    /// apps it started; `again`: the app had a setup before the run, which
    /// it keeps; `reason`: what the run said, whole sentences.
    pub fn not_connected(apps: &[&str], again: bool, reason: Option<String>) -> Self {
        let title = not_connected_title(apps, again);
        let fallback = match apps {
            [] => "No app is connected.".to_owned(),
            [app] => format!("{app} is not connected."),
            apps => format!("{} are not connected.", sentence(apps)),
        };
        Self {
            body: reason.as_deref().and_then(|reason| without(reason, &title)),
            text: reason.unwrap_or(fallback),
            failed: true,
            title,
        }
    }

    /// A connect that the person cancelled: the run took back what it did.
    /// `left`: what it could not put back, as it said it. `None`: every
    /// client is as it was before.
    pub fn connect_cancelled(apps: &[&str], again: bool, left: Option<String>) -> Self {
        let failed = left.is_some();
        let body = left.unwrap_or_else(|| NOTHING_CHANGED.to_owned());
        Self {
            text: format!("Cancelled. {body}"),
            failed,
            title: not_connected_title(apps, again),
            body: Some(body),
        }
    }

    /// The sign-in of an app that is set up went well: its connect is
    /// finished.
    pub fn signed_in(app: &str, product: &str) -> Self {
        Self {
            text: format!("{app} is signed in to the MCP gateway."),
            failed: false,
            title: format!("{app} is connected to {product}"),
            body: None,
        }
    }

    /// The sign-in of an app that is set up did not finish: `reason`, else
    /// the person cancelled it.
    pub fn sign_in_not_finished(app: &str, product: &str, reason: Option<&str>) -> Self {
        let again = format!("{app} stays set up: try again with {SIGN_IN_ITEM} in the menu.");
        let next = set_up_and_sign_in(product, &[app]);
        let (text, body) = match reason {
            Some(reason) => (format!("{reason} {again}"), format!("{reason} {next}")),
            None => (format!("Cancelled. {again}"), next),
        };
        Self {
            text,
            failed: reason.is_some(),
            title: format!("{app} needs a sign-in"),
            body: Some(body),
        }
    }

    pub fn disconnected(app: &str, product: &str) -> Self {
        Self {
            text: format!("{app} is disconnected from {product}."),
            failed: false,
            title: format!("{app} is disconnected from {product}"),
            body: None,
        }
    }

    /// A disconnect that the person cancelled: the run took back what it
    /// did. `left`: what it could not put back, as it said it. `None`: the
    /// app is connected as before.
    pub fn disconnect_cancelled(app: &str, left: Option<String>) -> Self {
        match left {
            None => Self {
                text: format!("Cancelled. {app} stays connected."),
                failed: false,
                title: format!("{app} is still connected"),
                body: Some(NOTHING_CHANGED.to_owned()),
            },
            Some(left) => Self {
                text: format!("Cancelled. {left}"),
                failed: true,
                title: NOT_EVERYTHING_PUT_BACK.to_owned(),
                body: Some(left),
            },
        }
    }

    /// A disconnect that failed: `reason`, as the run said it.
    pub fn still_connected(app: &str, reason: Option<String>) -> Self {
        let title = format!("{app} is still connected");
        Self {
            body: reason.as_deref().and_then(|reason| without(reason, &title)),
            text: reason.unwrap_or_else(|| format!("{title}.")),
            failed: true,
            title,
        }
    }

    /// A run over several clients that went well: `title` says what
    /// happened, and `said` what the person reads before the rest. The
    /// body names the clients that need the person: one that needs its
    /// approval again, one that needs its sign-in.
    pub fn operation(title: String, said: Option<String>, status: &RunStatus) -> Self {
        let mut body: Vec<String> = said.into_iter().collect();
        body.extend(status.left_as_they_were());
        let needing = status.sign_ins_needed();
        if !needing.is_empty() {
            let needing: Vec<&str> = needing.iter().map(String::as_str).collect();
            body.push(format!(
                "{} {} you to sign in when you first use {}.",
                clients(&needing),
                if needing.len() == 1 { "asks" } else { "ask" },
                it(&needing),
            ));
        }
        let body = (!body.is_empty()).then(|| body.join(" "));
        Self {
            text: match &body {
                Some(body) => format!("{title}. {body}"),
                None => format!("{title}."),
            },
            failed: false,
            title,
            body,
        }
    }

    /// A run over several clients that the person cancelled, and that took
    /// itself back. `left`: what it could not put back, as it said it;
    /// `None`: every client is as it was before.
    pub fn operation_cancelled(title: String, left: Option<String>) -> Self {
        let failed = left.is_some();
        let body = left.unwrap_or_else(|| "Every client is as it was before.".to_owned());
        Self {
            text: format!("Cancelled. {body}"),
            failed,
            title,
            body: Some(body),
        }
    }

    /// A run over several clients that failed: `reason`, as the run said
    /// it, with what it put back.
    pub fn operation_failed(title: String, reason: Option<String>) -> Self {
        Self {
            body: reason.as_deref().and_then(|reason| without(reason, &title)),
            text: reason.unwrap_or_else(|| format!("{title}.")),
            failed: true,
            title,
        }
    }

    /// The check of an update found nothing newer. `version`: the version
    /// of the program on this computer.
    pub fn up_to_date(product: &str, version: &str) -> Self {
        let title = format!("{product} is up to date");
        let body = format!("This is version {version}.");
        Self {
            text: format!("{title}. {body}"),
            failed: false,
            title,
            body: Some(body),
        }
    }

    /// An update that installed its program, with no start of the tray
    /// icon from it: this tray icon runs it already.
    pub fn updated(product: &str, version: Option<&str>) -> Self {
        let title = match version {
            Some(version) => format!("{product} is updated to version {version}"),
            None => format!("{product} is updated"),
        };
        Self {
            text: format!("{title}."),
            failed: false,
            title,
            body: None,
        }
    }

    /// An update that did not finish: `reason`, as the run said it.
    pub fn update_failed(reason: Option<String>) -> Self {
        let title = "The update did not finish".to_owned();
        Self {
            text: match &reason {
                Some(reason) => format!("{title}. {reason}"),
                None => format!("{title}."),
            },
            failed: true,
            body: reason,
            title,
        }
    }
}

/// The clients of a sentence of an operation: their names, up to three;
/// "4 clients" from four. The rows of the window name each one.
pub fn clients(labels: &[&str]) -> String {
    if labels.len() > MOST_NAMED {
        format!("{} clients", labels.len())
    } else {
        sentence(labels)
    }
}

/// The most clients that a sentence names one by one.
const MOST_NAMED: usize = 3;

/// "is" or "are", for the apps of a sentence.
fn is(apps: &[&str]) -> &'static str {
    if apps.len() == 1 { "is" } else { "are" }
}

fn needs(apps: &[&str]) -> &'static str {
    if apps.len() == 1 { "needs" } else { "need" }
}

fn it(apps: &[&str]) -> &'static str {
    if apps.len() == 1 { "it" } else { "them" }
}

/// The body of an app that is set up and waits for its sign-in: what the
/// person does next, and where.
fn set_up_and_sign_in(product: &str, apps: &[&str]) -> String {
    let set_up = if apps.len() == 1 {
        "It is set up."
    } else {
        "They are set up."
    };
    format!(
        "{set_up} To sign {} in, use {SIGN_IN_ITEM} in the menu of the {product} icon.",
        it(apps)
    )
}

/// The title of a connect that set nothing up. With no app known yet:
/// "your apps".
fn not_connected_title(apps: &[&str], again: bool) -> String {
    let name = match apps {
        [] => "Your apps".to_owned(),
        apps => sentence(apps),
    };
    let one = apps.len() == 1;
    match (again, one) {
        (true, true) => format!("{name} was not connected again"),
        (true, false) => format!("{name} were not connected again"),
        (false, true) => format!("{name} is not connected"),
        (false, false) => format!("{name} are not connected"),
    }
}

/// `reason` without the sentence that the title says. `None`: nothing is
/// left.
fn without(reason: &str, title: &str) -> Option<String> {
    let left = reason.replace(&format!("{title}."), "");
    let left = left.split_whitespace().collect::<Vec<_>>().join(" ");
    (!left.is_empty()).then_some(left)
}

/// What the window of a run shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunStatus {
    kind: Kind,
    /// The product name of the Archestra of the run.
    product: String,
    /// The app of the run: its id and its name. `None`: the run picks the
    /// apps (a link that names none).
    app: Option<(String, String)>,
    approval: Option<Approval>,
    apps: Vec<AppSteps>,
    /// The lines that the run printed, for Details.
    lines: Vec<String>,
    /// The text of an app that failed or did not change, as the run said it.
    app_failure: Option<String>,
    /// The first warning of the run.
    warning: Option<String>,
    end: Option<End>,
    /// The person cancelled the run.
    cancelled: bool,
    /// What an operation does, the title of its window while it runs.
    doing: Option<String>,
    /// How far an operation is, the body of its window while it runs.
    progress: Option<String>,
    /// The person pressed Cancel, and the run takes back what it did.
    cancelling: bool,
    /// The last paragraph that the run printed: its lines since the last
    /// empty one, and since the last step of a client.
    closing: Vec<String>,
    /// The steps of an update. `None`: the run is no update.
    update: Option<UpdateSteps>,
    /// The Connect page of the deployment, when the run left out a client
    /// that is set up there: the end of the window opens it.
    page: Option<String>,
}

/// One row of the window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub label: String,
    /// The state in words. Empty: the line of an app among several.
    pub state: String,
    /// The state as the picture of a line of the menu.
    pub sign: Sign,
    /// The state needs the person: in the colour of the text, not in the
    /// secondary one.
    pub attention: bool,
    /// Under the row: what to do, or why it failed.
    pub note: Option<String>,
    /// A step of one app among several.
    pub indent: bool,
}

/// The window, ready to draw.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct View {
    /// What the person does now, or what happened.
    pub title: String,
    /// A reason or a next step. `None`: the title says it all.
    pub body: Option<String>,
    /// The code that the person compares with the browser, alone on its
    /// line under the body.
    pub code: Option<String>,
    /// The address of the approval, when the browser did not open: on its
    /// line under the code, with a button that copies it.
    pub address: Option<String>,
    /// The body in one style of text, for a notification and a dialog of
    /// the desktop: the code in its sentence, the address on a line of its
    /// own.
    pub plain_body: Option<String>,
    pub rows: Vec<Row>,
    pub running: bool,
    /// Cancel stops the run: a connect or a sign-in.
    pub can_cancel: bool,
    /// The run printed lines: Details shows them.
    pub has_details: bool,
    /// The Connect page, once the run ended: a button opens it.
    pub page: Option<String>,
}

/// What a desktop with no window of the run shows in a notification: the
/// step that waits for the person.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Prompt {
    /// The summary of the notification: the title of the window.
    pub title: String,
    /// Its text: the body of the window, with the code in its sentence.
    pub body: String,
}

/// A button of the status window.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Button {
    /// Copies the address of the approval, when the browser did not open.
    CopyAddress,
    /// Stops the run.
    Cancel,
    /// The lines of the run, with Copy.
    Details,
    /// Opens the Connect page, where the clients that the run left out are
    /// set up.
    OpenPage,
    /// Closes the window. The run goes on.
    Close,
}

impl Button {
    pub fn label(self) -> &'static str {
        match self {
            Self::CopyAddress => "Copy address",
            Self::Cancel => "Cancel",
            Self::Details => "Details",
            Self::OpenPage => "Open Connect page",
            Self::Close => "Close",
        }
    }
}

impl View {
    /// The buttons, in their order: Cancel while a run that can stop is in
    /// work (a disconnect cannot: Close), with "Copy address" on its left
    /// while the address shows; then Details, "Open Connect page" and Close
    /// at the end. The last one is the default at the end.
    pub fn buttons(&self) -> Vec<Button> {
        if self.running {
            return match (self.can_cancel, self.address.is_some()) {
                (true, true) => vec![Button::CopyAddress, Button::Cancel],
                (true, false) => vec![Button::Cancel],
                (false, _) => vec![Button::Close],
            };
        }
        let mut buttons = Vec::new();
        if self.has_details {
            buttons.push(Button::Details);
        }
        if self.page.is_some() {
            buttons.push(Button::OpenPage);
        }
        buttons.push(Button::Close);
        buttons
    }
}

/// The title and the body of the window while a run goes on.
struct Words {
    title: String,
    body: Option<String>,
    plain_body: Option<String>,
    code: Option<String>,
    address: Option<String>,
}

impl Words {
    fn title(title: String) -> Self {
        Self {
            title,
            body: None,
            plain_body: None,
            code: None,
            address: None,
        }
    }

    fn with_body(title: &str, body: String) -> Self {
        Self {
            plain_body: Some(body.clone()),
            body: Some(body),
            ..Self::title(title.to_owned())
        }
    }
}

impl RunStatus {
    /// A connect. Before the plan is known the window shows the approval
    /// only.
    pub fn connect(app: Option<(&str, &str)>, product: &str) -> Self {
        Self {
            approval: Some(Approval {
                state: StepState::Waiting,
                code: None,
                url: None,
                by_hand: false,
            }),
            ..Self::new(Kind::Connect, app, product)
        }
    }

    /// A connect of a client that the deployment keeps the setup of: no
    /// approval is expected. One that the deployment asks for after all
    /// shows when it comes.
    pub fn connect_again(app: (&str, &str), product: &str) -> Self {
        Self::new(Kind::Connect, Some(app), product)
    }

    /// A disconnect of `app` (its id and its name).
    pub fn disconnect(app: (&str, &str), product: &str) -> Self {
        Self::new(Kind::Disconnect, Some(app), product)
    }

    /// A run over the clients of a deployment. `doing`: what it does, the
    /// title of its window while it runs. The approval shows only when the
    /// run asks for one.
    pub fn operation(doing: &str, product: &str) -> Self {
        Self {
            doing: Some(doing.to_owned()),
            ..Self::new(Kind::Operation, None, product)
        }
    }

    /// An update. The window shows the check first, and the other steps
    /// once the check found a program to install. "Check for updates" has
    /// no window, and reads what its run found from this status.
    pub fn update(product: &str) -> Self {
        Self {
            update: Some(UpdateSteps {
                check: StepState::Waiting,
                found: None,
                download: StepState::Waiting,
                install: StepState::Waiting,
                restart: StepState::Waiting,
            }),
            ..Self::new(Kind::Update, None, product)
        }
    }

    /// The setup of `app` as `connect::status` says it, with no run: what
    /// the window shows when the person asks for it.
    pub fn setup(app: (&str, &str), product: &str, setup: &Setup) -> Self {
        let parts = setup
            .parts
            .iter()
            .map(|part| PartStep {
                part: part.part.clone(),
                label: part.label.clone(),
                state: match part.state.as_str() {
                    PART_DONE => StepState::Done,
                    PART_NEEDS_STEP => {
                        StepState::NeedsStep(part.detail.clone().unwrap_or_default())
                    }
                    other => StepState::Failed(part.detail.clone().unwrap_or(other.to_owned())),
                },
            })
            .collect();
        let sign_in = setup.sign_in.as_ref().map(|sign_in| {
            if sign_in.status.is_done() {
                StepState::Done
            } else if sign_in.status.state == SIGN_IN_FAILED {
                StepState::Failed("The sign-in did not finish.".to_owned())
            } else {
                // The body says what to do.
                StepState::NeedsStep(String::new())
            }
        });
        let end = if setup.signed_in() {
            End::connect(product, &[app.1], &[])
        } else {
            End::connect(product, &[], &[app.1])
        };
        Self {
            apps: vec![AppSteps {
                parts,
                sign_in,
                ..AppSteps::new(app.0, app.1, false)
            }],
            end: Some(end),
            ..Self::new(Kind::Setup, Some(app), product)
        }
    }

    fn new(kind: Kind, app: Option<(&str, &str)>, product: &str) -> Self {
        Self {
            kind,
            product: product.to_owned(),
            app: app.map(|(id, label)| (id.to_owned(), label.to_owned())),
            approval: None,
            apps: Vec::new(),
            lines: Vec::new(),
            app_failure: None,
            warning: None,
            end: None,
            cancelled: false,
            doing: None,
            progress: None,
            cancelling: false,
            closing: Vec::new(),
            update: None,
            page: None,
        }
    }

    /// The run left out a client that the Connect page at `url` sets up.
    pub fn offer_page(&mut self, url: String) {
        self.page = Some(url);
    }

    /// What the check of an update found. `None`: the check did not end,
    /// or the run is no update.
    pub fn found(&self) -> Option<Found> {
        self.update.as_ref()?.found.clone()
    }

    /// Why a step of the update failed, as the run said it.
    pub fn update_failure(&self) -> Option<String> {
        let update = self.update.as_ref()?;
        [&update.check, &update.download, &update.install]
            .into_iter()
            .find_map(|state| match state {
                StepState::Failed(reason) if !reason.trim().is_empty() => Some(reason.clone()),
                _ => None,
            })
    }

    /// The program of the update is installed: the tray icon starts again
    /// from it, and the window says so until then.
    pub fn restarting(&mut self) {
        if let Some(update) = &mut self.update {
            update.restart = StepState::Working;
        }
    }

    /// The sign-in of the app, in the window of its last run or of its
    /// setup: the sign-in waits, and the other rows stay as they were.
    pub fn signing_in(mut self) -> Self {
        self.kind = Kind::SignIn;
        self.lines.clear();
        self.app_failure = None;
        self.warning = None;
        self.end = None;
        self.cancelled = false;
        self.closing.clear();
        if let Some((id, label)) = self.app.clone() {
            match self.apps.iter_mut().find(|app| app.id == id) {
                Some(app) => app.sign_in = Some(StepState::Waiting),
                None => self.apps.push(AppSteps {
                    sign_in: Some(StepState::Waiting),
                    ..AppSteps::new(&id, &label, false)
                }),
            }
        }
        self
    }

    /// The lines of the last run, for Details.
    pub fn with_lines(mut self, lines: Vec<String>) -> Self {
        self.lines = lines;
        self
    }

    /// How far an operation is: its window says it under its title while
    /// it runs.
    pub fn set_progress(&mut self, text: &str) {
        self.progress = Some(branded(text, &self.product));
    }

    pub fn kind(&self) -> Kind {
        self.kind
    }

    pub fn is_running(&self) -> bool {
        self.end.is_none()
    }

    /// The person pressed Cancel on a run that takes itself back first.
    pub fn cancel_requested(&mut self) {
        self.cancelling = true;
    }

    /// The person pressed Cancel, and the run takes back what it did: no
    /// second Cancel.
    pub fn cancelling(&self) -> bool {
        self.cancelling && self.is_running()
    }

    /// The names of the apps that the run started, in their order.
    pub fn app_labels(&self) -> Vec<String> {
        self.apps.iter().map(|app| app.label.clone()).collect()
    }

    /// The lines that the run printed, for Details.
    pub fn lines(&self) -> &[String] {
        &self.lines
    }

    /// The product name of the Archestra of the run.
    pub fn product(&self) -> &str {
        &self.product
    }

    /// The text of the notification of the end: whole sentences. `None`:
    /// the run goes on.
    pub fn end_text(&self) -> Option<&str> {
        self.end.as_ref().map(|end| end.text.as_str())
    }

    /// Why the run failed, as it said it: the text of an app that failed,
    /// else the first warning, else the last line.
    /// The run ended, and failed.
    pub fn failed(&self) -> bool {
        self.end.as_ref().is_some_and(|end| end.failed)
    }

    pub fn failure(&self) -> Option<String> {
        self.app_failure
            .clone()
            .or_else(|| self.warning.clone())
            .or_else(|| self.lines.last().cloned())
    }

    /// The names of the clients that an operation connected, in their
    /// order.
    pub fn connected(&self) -> Vec<String> {
        self.ended(|end| *end == AppEnd::Connected)
    }

    /// The run named no client: it moved none.
    pub fn names_no_client(&self) -> bool {
        self.apps.is_empty()
    }

    /// The names of the clients that an operation disconnected.
    pub fn disconnected(&self) -> Vec<String> {
        self.ended(|end| *end == AppEnd::Disconnected)
    }

    fn ended(&self, how: impl Fn(&AppEnd) -> bool) -> Vec<String> {
        self.apps
            .iter()
            .filter(|app| app.end.as_ref().is_some_and(&how))
            .map(|app| app.label.clone())
            .collect()
    }

    /// The clients that the run connected and that are not signed in to
    /// the MCP gateway.
    fn sign_ins_needed(&self) -> Vec<String> {
        self.apps
            .iter()
            .filter(|app| {
                app.end == Some(AppEnd::Connected)
                    && matches!(
                        app.sign_in,
                        Some(StepState::NeedsStep(_) | StepState::Failed(_))
                    )
            })
            .map(|app| app.label.clone())
            .collect()
    }

    /// What the run said of each client that it left as it was.
    fn left_as_they_were(&self) -> Vec<String> {
        self.apps
            .iter()
            .filter_map(|app| match &app.end {
                Some(AppEnd::Unchanged(text)) if !text.trim().is_empty() => {
                    Some(text.trim().to_owned())
                }
                _ => None,
            })
            .collect()
    }

    /// The client `app` in an operation that is in work: `None` while the
    /// run does nothing to it; else whether the run takes its setup off.
    pub fn in_work_of(&self, app: &str) -> Option<bool> {
        if !self.is_running() || self.kind != Kind::Operation {
            return None;
        }
        let steps = self.apps.iter().find(|steps| steps.id == app)?;
        steps.end.is_none().then_some(steps.leaving)
    }

    /// Why an operation failed, as it said it: the first client that
    /// failed, then its last paragraph, which says what it put back.
    pub fn operation_failure(&self) -> Option<String> {
        let mut said: Vec<String> = self
            .apps
            .iter()
            .find_map(|app| match &app.end {
                Some(AppEnd::Failed(text)) if !text.trim().is_empty() => {
                    Some(text.trim().to_owned())
                }
                _ => None,
            })
            .into_iter()
            .collect();
        for line in &self.closing {
            let line = line.trim();
            if !said.iter().any(|text| text.contains(line)) {
                said.push(line.to_owned());
            }
        }
        if said.is_empty() {
            said.extend(self.warning.clone());
        }
        (!said.is_empty()).then(|| said.join(" "))
    }

    /// The last paragraph that the run printed, as one text.
    pub fn closing(&self) -> Option<String> {
        (!self.closing.is_empty()).then(|| self.closing.join(" "))
    }

    /// Why the sign-in of `app` did not finish.
    pub fn sign_in_failure(&self, app: &str) -> Option<String> {
        let steps = self.apps.iter().find(|steps| steps.id == app)?;
        steps.sign_in.as_ref()?.reason().map(str::to_owned)
    }

    /// Reads one line that the run printed: an event of `--events`, or a
    /// line of its own (what the program wrote on its error stream).
    pub fn apply(&mut self, text: &str) {
        let event = serde_json::from_str::<Value>(text)
            .ok()
            .filter(|event| event["event"].is_string());
        let Some(mut event) = event else {
            let text = branded(text, &self.product);
            self.close_with(&text);
            self.add_lines(&text);
            return;
        };
        // The texts of the event name the product of this run.
        brand_texts(&mut event, &self.product);
        let field = |name: &str| event[name].as_str().map(str::to_owned);
        let state = event["state"].as_str().unwrap_or_default();
        if !matches!(event["event"].as_str(), Some("line" | "end")) {
            self.closing.clear();
        }
        match event["event"].as_str().unwrap_or_default() {
            "approval" => self.on_approval(state, field("url"), field("code")),
            "app" => self.on_app(&event, state),
            "part" => {
                let detail = field("detail");
                let state = match state {
                    "working" => StepState::Working,
                    "done" => StepState::Done,
                    "needs_step" => StepState::NeedsStep(detail.unwrap_or_default()),
                    _ => StepState::Failed(detail.unwrap_or_default()),
                };
                let (app, part) = (field("app").unwrap_or_default(), field("part"));
                let steps = self.steps_of(&app, None);
                match steps
                    .parts
                    .iter_mut()
                    .find(|step| Some(&step.part) == part.as_ref())
                {
                    Some(step) => step.state = state,
                    // A part that the start did not name: it shows too.
                    None => {
                        let part = part.unwrap_or_default();
                        steps.parts.push(PartStep {
                            label: part.clone(),
                            part,
                            state,
                        });
                    }
                }
            }
            "signIn" => {
                let detail = field("detail");
                let state = match state {
                    "waiting" => StepState::Working,
                    "done" => StepState::Done,
                    "skipped" => StepState::NeedsStep(detail.unwrap_or_default()),
                    "signing_out" => StepState::SigningOut,
                    "signed_out" => StepState::SignedOut,
                    "sign_out_failed" => StepState::Failed(detail.unwrap_or_default()),
                    // `failed`, and the states of a later program.
                    _ => StepState::Failed(
                        detail.unwrap_or("The sign-in did not finish.".to_owned()),
                    ),
                };
                let app = field("app").unwrap_or_default();
                self.steps_of(&app, None).sign_in = Some(state);
            }
            "step" => {
                let detail = field("detail");
                let state = match state {
                    "working" => StepState::Working,
                    "done" => StepState::Done,
                    _ => StepState::Failed(detail.unwrap_or_default()),
                };
                if let Some(update) = &mut self.update {
                    match event["step"].as_str().and_then(crate::update::Step::of) {
                        Some(crate::update::Step::Check) => update.check = state,
                        Some(crate::update::Step::Download) => update.download = state,
                        Some(crate::update::Step::Install) => update.install = state,
                        // A step of a later program.
                        None => {}
                    }
                }
            }
            "update" => {
                if let Some(update) = &mut self.update {
                    update.found = Some(match state {
                        "available" => Found::Newer(field("version")),
                        _ => Found::Nothing,
                    });
                }
            }
            "line" => {
                let text = event["text"].as_str().unwrap_or_default();
                if event["level"] == "warn" && self.warning.is_none() && !text.trim().is_empty() {
                    self.warning = Some(text.trim().to_owned());
                }
                if text.starts_with(NO_BROWSER)
                    && let Some(approval) = &mut self.approval
                {
                    approval.by_hand = true;
                }
                if event["level"] != "output" {
                    self.close_with(text);
                }
                self.add_lines(text);
            }
            // `end`, and the events of a later program.
            _ => {}
        }
    }

    fn on_approval(&mut self, state: &str, url: Option<String>, code: Option<String>) {
        let approval = self.approval.get_or_insert(Approval {
            state: StepState::Waiting,
            code: None,
            url: None,
            by_hand: false,
        });
        approval.state = match state {
            "waiting" => StepState::Working,
            "approved" => StepState::Done,
            "declined" => StepState::Failed("Not approved in the browser.".to_owned()),
            _ => StepState::Failed("The approval did not come in time.".to_owned()),
        };
        if url.is_some() {
            approval.url = url;
        }
        if code.is_some() {
            approval.code = code;
        }
    }

    /// A line of the run: an empty one begins its last paragraph anew.
    fn close_with(&mut self, text: &str) {
        if text.trim().is_empty() {
            self.closing.clear();
        } else {
            self.closing
                .extend(text.lines().map(|line| line.trim().to_owned()));
        }
    }

    fn on_app(&mut self, event: &Value, state: &str) {
        let id = event["app"].as_str().unwrap_or_default().to_owned();
        let text = event["text"].as_str().map(str::to_owned);
        match state {
            "started" => {
                let label = event["label"].as_str().map(str::to_owned);
                // A program of before does not say that a disconnect takes
                // the setup off: the run of a disconnect does nothing else.
                let leaving =
                    event["disconnect"].as_bool() == Some(true) || self.kind == Kind::Disconnect;
                // A program of before does not say whether the setup has a
                // sign-in.
                let announced = event["signIn"].as_bool();
                let parts: Vec<PartStep> = event["parts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|part| {
                        let name = part["part"].as_str().unwrap_or_default().to_owned();
                        PartStep {
                            label: part["label"].as_str().unwrap_or(&name).to_owned(),
                            part: name,
                            state: StepState::Waiting,
                        }
                    })
                    .collect();
                // An app starts once the approval is given. An approval
                // that the run did not ask for is no step of it: the
                // deployment keeps the setup of the app, or the run takes
                // the setup off.
                match self.approval.as_mut().map(|approval| &mut approval.state) {
                    Some(StepState::Waiting) => self.approval = None,
                    Some(state) if !leaving && *state == StepState::Working => {
                        *state = StepState::Done;
                    }
                    _ => {}
                }
                let kind = self.kind;
                let steps = self.steps_of(&id, label.as_deref());
                // An app of an operation can start twice: off one
                // deployment, then on another.
                if steps.end.take().is_some() || steps.leaving != leaving {
                    steps.sign_in = None;
                    steps.sign_in_announced = false;
                }
                steps.leaving = leaving;
                let not_started = matches!(steps.sign_in, None | Some(StepState::Waiting));
                match kind {
                    // The sign-in alone names no parts: those of the setup
                    // stay.
                    Kind::SignIn => {
                        if not_started {
                            steps.sign_in = Some(StepState::Waiting);
                        }
                    }
                    Kind::Connect | Kind::Operation if !leaving => {
                        // The sign-in is to the MCP gateway, which only the
                        // tools have, when the program does not say. Its row
                        // goes when the app ends with none.
                        let has = announced
                            .unwrap_or_else(|| parts.iter().any(|part| part.part == "tools"));
                        if not_started {
                            steps.sign_in = has.then_some(StepState::Waiting);
                        }
                        steps.sign_in_announced = announced == Some(true);
                        steps.parts = parts;
                    }
                    Kind::Connect
                    | Kind::Operation
                    | Kind::Disconnect
                    | Kind::Setup
                    | Kind::Update => {
                        if announced == Some(true) {
                            steps.sign_in_announced = true;
                            if steps.sign_in.is_none() {
                                steps.sign_in = Some(StepState::Waiting);
                            }
                        }
                        steps.parts = parts;
                    }
                }
            }
            "connected" => {
                let steps = self.steps_of(&id, None);
                if steps.sign_in == Some(StepState::Waiting) && !steps.sign_in_announced {
                    steps.sign_in = None;
                }
                steps.end = Some(AppEnd::Connected);
            }
            "disconnected" => self.app_ended(&id, AppEnd::Disconnected),
            "failed" | "unchanged" => {
                let said = text.clone().unwrap_or_default();
                self.app_ended(
                    &id,
                    if state == "failed" {
                        AppEnd::Failed(said)
                    } else {
                        AppEnd::Unchanged(said)
                    },
                );
                // The first one says why.
                if self.app_failure.is_none() {
                    self.app_failure = text;
                }
            }
            // The states of a later program.
            _ => {}
        }
    }

    /// The run ended for an app. An operation shows every client that it
    /// names; another run only those that started.
    fn app_ended(&mut self, id: &str, end: AppEnd) {
        if self.kind == Kind::Operation {
            self.steps_of(id, None).end = Some(end);
        } else if let Some(steps) = self.apps.iter_mut().find(|steps| steps.id == id) {
            steps.end = Some(end);
        }
    }

    /// The steps of an app, added when the run did not name it yet.
    fn steps_of(&mut self, id: &str, label: Option<&str>) -> &mut AppSteps {
        let at = match self.apps.iter().position(|steps| steps.id == id) {
            Some(at) => at,
            None => {
                let label = label
                    .map(str::to_owned)
                    .or_else(|| {
                        self.app
                            .as_ref()
                            .filter(|(app, _)| app == id)
                            .map(|(_, label)| label.clone())
                    })
                    .or_else(|| crate::connect::apps::find(id).map(|app| app.label.to_owned()))
                    .unwrap_or_else(|| id.to_owned());
                self.apps
                    .push(AppSteps::new(id, &label, self.kind == Kind::Disconnect));
                self.apps.len() - 1
            }
        };
        let steps = &mut self.apps[at];
        if let Some(label) = label {
            steps.label = label.to_owned();
        }
        steps
    }

    fn add_lines(&mut self, text: &str) {
        self.lines.extend(
            text.lines()
                .filter(|line| !line.trim().is_empty())
                .map(str::to_owned),
        );
    }

    /// The end of the run, with the words of its notification and its
    /// window. A step that was in work did not finish; an approval or a
    /// sign-in that never started was not a step of this run, unless the
    /// program said that the setup has it.
    pub fn finish(&mut self, end: End, cancelled: bool) {
        let stopped = || {
            if cancelled {
                StepState::Cancelled
            } else {
                StepState::Failed("Not finished.".to_owned())
            }
        };
        if let Some(approval) = &mut self.approval {
            match approval.state {
                StepState::Waiting => self.approval = None,
                StepState::Working => approval.state = stopped(),
                _ => {}
            }
        }
        for steps in &mut self.apps {
            for part in &mut steps.parts {
                if part.state == StepState::Working {
                    part.state = stopped();
                }
            }
            // The sign-in of a sign-in run is a step of it, started or not.
            let announced = steps.sign_in_announced || self.kind == Kind::SignIn;
            match steps.sign_in {
                Some(StepState::Waiting) if !announced => steps.sign_in = None,
                Some(StepState::Working | StepState::SigningOut) => steps.sign_in = Some(stopped()),
                _ => {}
            }
        }
        if let Some(update) = &mut self.update {
            for state in [
                &mut update.check,
                &mut update.download,
                &mut update.install,
                &mut update.restart,
            ] {
                if *state == StepState::Working {
                    *state = stopped();
                }
            }
        }
        self.cancelled = cancelled;
        self.end = Some(end);
    }

    /// The window as it is now.
    pub fn view(&self) -> View {
        let running = self.is_running();
        let words = match &self.end {
            None if self.cancelling => Words::title(CANCELLING.to_owned()),
            None => self.in_work(),
            Some(end) => {
                // A run that went well and warned: the warning.
                let body = end.body.clone().or_else(|| {
                    (!end.failed)
                        .then(|| {
                            self.warning
                                .as_ref()
                                .map(|warning| warning.replace('`', ""))
                        })
                        .flatten()
                });
                Words {
                    title: end.title.clone(),
                    plain_body: body.clone(),
                    body,
                    code: None,
                    address: None,
                }
            }
        };
        let rows = self.rows(None, words.body.as_deref());
        let mut body = words.body;
        let mut plain_body = words.plain_body;
        // A cancel that no row shows: the body says it.
        if self.cancelled && !rows.iter().any(|row| row.state == "Cancelled") {
            for text in [&mut body, &mut plain_body].into_iter().flatten() {
                *text = format!("Cancelled. {text}");
            }
        }
        View {
            title: words.title,
            body,
            code: words.code,
            address: words.address,
            plain_body,
            rows,
            running,
            can_cancel: !self.cancelling
                && matches!(
                    self.kind,
                    Kind::Connect | Kind::SignIn | Kind::Disconnect | Kind::Operation
                ),
            has_details: !self.lines.is_empty(),
            page: self.page.clone().filter(|_| !running),
        }
    }

    /// The rows of one app, for the lines of its menu while the run goes
    /// on: the approval, then the parts and the sign-in of that app. A menu
    /// has no body: the approval in work has the code as its note.
    pub fn rows_of(&self, app: &str) -> Vec<Row> {
        let mut rows = self.rows(Some(app), None);
        if let (Some(approval), Some(first)) = (&self.approval, rows.first_mut())
            && approval.state == StepState::Working
        {
            first.note = approval.menu_note();
        }
        rows
    }

    /// The rows of the window, or those of one app (`only`). `body`: what
    /// the body of the window says; a note that it says already goes, and
    /// a failed approval has its reason there.
    fn rows(&self, only: Option<&str>, body: Option<&str>) -> Vec<Row> {
        let running = self.is_running();
        // An operation has a row for each client, also for one alone.
        let whole = self.kind == Kind::Operation;
        let several = only.is_none() && self.app.is_none() && (self.apps.len() > 1 || whole);
        let said = |note: Option<&str>| -> Option<String> {
            let note = note?.trim();
            let in_body =
                body.is_some_and(|body| body.to_lowercase().contains(&note.to_lowercase()));
            (!note.is_empty() && !in_body).then(|| note.to_owned())
        };
        let row = |step: Step, label: &str, state: &StepState, kind: Kind, indent: bool| Row {
            label: label.to_owned(),
            state: state.words(step, kind, running).to_owned(),
            sign: state.sign(),
            attention: state.wants_attention(),
            note: match step {
                // The body names the reason of the run.
                Step::Approval if body.is_some() => None,
                _ => said(state.reason()),
            },
            indent,
        };
        let mut rows = Vec::new();
        if let Some(update) = &self.update {
            let step = |step: UpdateStep, state: &StepState| {
                row(Step::Update(step), step.label(), state, self.kind, false)
            };
            // The check says what it found, in the place of "Checked".
            let mut check = step(UpdateStep::Check, &update.check);
            if update.check == StepState::Done {
                check.state = match &update.found {
                    Some(Found::Newer(Some(version))) => format!("Version {version} found"),
                    Some(Found::Newer(None)) => "Newer version found".to_owned(),
                    _ => "Up to date".to_owned(),
                };
            }
            rows.push(check);
            // The other steps are there once there is a program to install.
            if matches!(update.found, Some(Found::Newer(_))) {
                rows.push(step(UpdateStep::Download, &update.download));
                rows.push(step(UpdateStep::Install, &update.install));
                rows.push(step(UpdateStep::Restart, &update.restart));
            }
        }
        if let Some(approval) = &self.approval {
            // Once an operation ended, its approval is no news.
            let past = whole && !running && approval.state == StepState::Done;
            if !past {
                rows.push(row(
                    Step::Approval,
                    APPROVAL_LABEL,
                    &approval.state,
                    self.kind,
                    false,
                ));
            }
        }
        // The clients whose sign-in the body of the end names.
        let signing_later = if running {
            Vec::new()
        } else {
            self.sign_ins_needed()
        };
        for steps in self
            .apps
            .iter()
            .filter(|steps| only.is_none_or(|app| steps.id == app))
        {
            if whole && several {
                // An operation has one row for each client, and the steps
                // of one only while it is in work, or of the steps that
                // the person must see: one that failed, or that needs a
                // step the body does not say.
                rows.push(steps.row(running, &said));
                let kind = if steps.leaving {
                    Kind::Disconnect
                } else {
                    Kind::Connect
                };
                let in_work = running && steps.in_work();
                let shown = |step: Step, state: &StepState| {
                    in_work
                        || match state {
                            StepState::Failed(_) => {
                                !(step == Step::SignIn && signing_later.contains(&steps.label))
                            }
                            StepState::NeedsStep(_) => {
                                step != Step::SignIn && said(state.reason()).is_some()
                            }
                            _ => false,
                        }
                };
                let sign_in = steps
                    .sign_in
                    .as_ref()
                    .filter(|state| shown(Step::SignIn, state))
                    .map(|state| row(Step::SignIn, SIGN_IN_LABEL, state, kind, true));
                let parts = steps
                    .parts
                    .iter()
                    .filter(|part| shown(Step::Part, &part.state))
                    .map(|part| {
                        let mut line = row(Step::Part, &part.label, &part.state, kind, true);
                        // The reason of the client says it already.
                        if let (Some(AppEnd::Failed(reason)), Some(note)) = (&steps.end, &line.note)
                            && reason.to_lowercase().contains(&note.to_lowercase())
                        {
                            line.note = None;
                        }
                        line
                    });
                if kind == Kind::Disconnect {
                    rows.extend(sign_in);
                    rows.extend(parts);
                } else {
                    rows.extend(parts);
                    rows.extend(sign_in);
                }
                continue;
            }
            if several {
                // The line of an app among several.
                rows.push(Row {
                    label: steps.label.clone(),
                    state: String::new(),
                    sign: if running { Sign::Working } else { Sign::Off },
                    attention: false,
                    note: None,
                    indent: false,
                });
            }
            // The words of a part say which way its client goes.
            let kind = match self.kind {
                _ if steps.leaving => Kind::Disconnect,
                Kind::Operation => Kind::Connect,
                kind => kind,
            };
            let sign_in = steps
                .sign_in
                .as_ref()
                .map(|state| row(Step::SignIn, SIGN_IN_LABEL, state, kind, several));
            let parts = steps
                .parts
                .iter()
                .map(|part| row(Step::Part, &part.label, &part.state, kind, several));
            // The rows in the order of the run: a disconnect clears the
            // sign-in first.
            if kind == Kind::Disconnect {
                rows.extend(sign_in.clone());
                rows.extend(parts);
            } else {
                rows.extend(parts);
                rows.extend(sign_in);
            }
        }
        rows
    }

    /// What the person must do now for the run, for a notification where
    /// the desktop has no window of the run: the approval in the browser,
    /// with the code to compare, or the sign-in to the MCP gateway. `None`:
    /// nothing waits for the person.
    pub fn prompt(&self) -> Option<Prompt> {
        if !self.is_running() {
            return None;
        }
        let approving = self
            .approval
            .as_ref()
            .is_some_and(|approval| approval.state == StepState::Working);
        if !approving && self.in_browser().is_none() {
            return None;
        }
        let words = self.in_work();
        Some(Prompt {
            title: words.title,
            body: words.plain_body.unwrap_or_default(),
        })
    }

    /// The app, or the apps of the run: "your apps" before they are known.
    fn name(&self) -> String {
        if let Some((_, label)) = &self.app {
            return label.clone();
        }
        // The clients of an operation that started are not those that
        // wait for the approval.
        if self.kind == Kind::Operation {
            return "your clients".to_owned();
        }
        let labels: Vec<&str> = self.apps.iter().map(|app| app.label.as_str()).collect();
        if labels.is_empty() {
            "your apps".to_owned()
        } else {
            sentence(&labels)
        }
    }

    /// The app whose sign-in waits for the person in the browser.
    fn in_browser(&self) -> Option<&str> {
        self.apps
            .iter()
            .find(|app| app.sign_in == Some(StepState::Working))
            .map(|app| app.label.as_str())
    }

    /// The title and the body while the run goes on.
    fn in_work(&self) -> Words {
        let name = self.name();
        let approving = self
            .approval
            .as_ref()
            .filter(|approval| matches!(approval.state, StepState::Waiting | StepState::Working));
        match (self.kind, approving, self.in_browser()) {
            (Kind::Connect | Kind::Operation, Some(approval), _) => self.approve(approval, &name),
            (Kind::Connect | Kind::SignIn | Kind::Operation, _, Some(app)) => Words::with_body(
                SIGN_IN_TITLE,
                format!("Finish the sign-in of {app} in the browser tab that opened."),
            ),
            (Kind::Operation, ..) => {
                let title = self.doing.clone().unwrap_or(name);
                match &self.progress {
                    Some(progress) => Words::with_body(&title, progress.clone()),
                    None => Words::title(title),
                }
            }
            (Kind::Connect, ..) => Words::title(format!("Connecting {name}")),
            (Kind::SignIn, ..) => Words::title(format!("Signing in {name}")),
            (Kind::Disconnect, ..) => Words::title(format!("Disconnecting {name}")),
            (Kind::Setup, ..) => Words::title(name),
            (Kind::Update, ..) => {
                let checking = self
                    .update
                    .as_ref()
                    .is_none_or(|update| !matches!(update.found, Some(Found::Newer(_))));
                Words::title(if checking {
                    "Checking for updates".to_owned()
                } else {
                    format!("Updating {}", self.product)
                })
            }
        }
    }

    /// The words of the approval in the browser: the code to compare under
    /// them, and the address when the person opens it by hand.
    fn approve(&self, approval: &Approval, name: &str) -> Words {
        let address = approval.url.clone().filter(|_| approval.by_hand);
        let code = approval.code.clone();
        let (body, plain_body) = match (&address, &code) {
            (Some(url), Some(code)) => (
                "The browser did not open. Open the address below in it, check that the page shows this code, then approve there.".to_owned(),
                format!(
                    "The browser did not open. Open the address below in it, check that the page shows the code {code}, then approve there.\n{url}"
                ),
            ),
            (Some(url), None) => (
                "The browser did not open. Open the address below in it, then approve there."
                    .to_owned(),
                format!(
                    "The browser did not open. Open the address below in it, then approve there.\n{url}"
                ),
            ),
            (None, Some(code)) => (
                format!("To connect {name}, check that the page shows this code, then approve there."),
                format!(
                    "To connect {name}, check that the page shows the code {code}, then approve there."
                ),
            ),
            (None, None) => {
                let text = format!("{} opens your browser to connect {name}.", self.product);
                (text.clone(), text)
            }
        };
        Words {
            title: APPROVE_TITLE.to_owned(),
            body: Some(body),
            plain_body: Some(plain_body),
            code,
            address,
        }
    }
}

/// The steps of a setup and their states, in the words of its window: the
/// lines of the app's menu.
pub fn setup_steps(setup: &Setup) -> Vec<MenuStep> {
    RunStatus::setup(("", ""), "", setup)
        .view()
        .rows
        .into_iter()
        .map(|row| MenuStep {
            label: row.label,
            state: row.state,
            sign: row.sign,
            note: None,
        })
        .collect()
}

/// A step of the setup needs the person, or failed: its window says what
/// to do under the step.
pub fn setup_needs_person(setup: &Setup) -> bool {
    RunStatus::setup(("", ""), "", setup)
        .view()
        .rows
        .iter()
        .any(|row| row.attention)
}

/// The keys of an event whose values are no text for a person: what kind
/// of event it is, its state, ids, an address, the code of an approval.
const EVENT_IDS: [&str; 7] = ["event", "state", "level", "app", "part", "url", "code"];

/// Names `product` in every text of an event ([`branded`]).
fn brand_texts(event: &mut Value, product: &str) {
    match event {
        Value::String(text) => *text = branded(text, product),
        Value::Array(values) => {
            for value in values {
                brand_texts(value, product);
            }
        }
        Value::Object(fields) => {
            for (name, value) in fields {
                if !EVENT_IDS.contains(&name.as_str()) {
                    brand_texts(value, product);
                }
            }
        }
        _ => {}
    }
}

/// The text of the notification at the end of a connect, from the receipts
/// after it: the apps that are connected, and those that are set up and
/// wait for their sign-in.
pub fn connect_end(product: &str, connected: &[&str], sign_in_needed: &[&str]) -> String {
    let mut parts = Vec::new();
    if !connected.is_empty() {
        parts.push(format!(
            "{} {} connected to {product}.",
            sentence(connected),
            is(connected)
        ));
    }
    if !sign_in_needed.is_empty() {
        parts.push(format!(
            "{} {} set up. Sign-in needed: use {SIGN_IN_ITEM} in the menu.",
            sentence(sign_in_needed),
            is(sign_in_needed)
        ));
    }
    parts.join(" ")
}

/// The window of a run that picks its apps, and of no app.
pub const NO_APP: &str = "";

/// The status of the last run of an app, which its window shows.
#[derive(Debug)]
pub struct Tracked {
    key: String,
    status: Mutex<RunStatus>,
    /// Its window is open.
    shown: AtomicBool,
}

impl Tracked {
    /// The app: its id, or [`NO_APP`].
    pub fn key(&self) -> &str {
        &self.key
    }

    pub fn status(&self) -> RunStatus {
        self.lock().clone()
    }

    pub fn update(&self, change: impl FnOnce(&mut RunStatus)) {
        change(&mut self.lock());
    }

    pub fn is_running(&self) -> bool {
        self.lock().is_running()
    }

    /// The window shows it. Set by the window: open when it is asked to
    /// show, closed when the person closes it.
    pub fn set_shown(&self, shown: bool) {
        self.shown.store(shown, Ordering::SeqCst);
    }

    pub fn is_shown(&self) -> bool {
        self.shown.load(Ordering::SeqCst)
    }

    fn lock(&self) -> MutexGuard<'_, RunStatus> {
        // A worker that panicked left the status whole.
        self.status.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The last status of each app, shared by the runs and the windows.
#[derive(Debug, Default)]
pub struct Board {
    tracked: Mutex<Vec<Arc<Tracked>>>,
}

impl Board {
    pub fn get(&self, key: &str) -> Option<Arc<Tracked>> {
        self.lock()
            .iter()
            .find(|tracked| tracked.key == key)
            .cloned()
    }

    /// Puts `status` in the place of the app's last one: its window, when
    /// open, shows it from now on.
    pub fn put(&self, key: &str, status: RunStatus) -> Arc<Tracked> {
        let mut tracked = self.lock();
        if let Some(found) = tracked.iter().find(|tracked| tracked.key == key) {
            *found.lock() = status;
            return Arc::clone(found);
        }
        let new = Arc::new(Tracked {
            key: key.to_owned(),
            status: Mutex::new(status),
            shown: AtomicBool::new(false),
        });
        tracked.push(Arc::clone(&new));
        new
    }

    /// The status of `key` while its run is in work.
    pub fn running(&self, key: &str) -> Option<Arc<Tracked>> {
        self.get(key).filter(|tracked| tracked.is_running())
    }

    fn lock(&self) -> MutexGuard<'_, Vec<Arc<Tracked>>> {
        self.tracked.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::receipt::{PartStatus, SIGN_IN_NEEDED, SIGNED_IN, SignInStatus};
    use crate::connect::status::SignInNow;

    const CLAUDE: (&str, &str) = ("claude-code", "Claude Code");

    fn applied(mut status: RunStatus, lines: &[&str]) -> RunStatus {
        for line in lines {
            status.apply(line);
        }
        status
    }

    /// The rows as text: `label | state | note`.
    fn rows(view: &View) -> Vec<String> {
        view.rows
            .iter()
            .map(|row| {
                let indent = if row.indent { "  " } else { "" };
                match &row.note {
                    Some(note) => format!("{indent}{} | {} | {note}", row.label, row.state),
                    None => format!("{indent}{} | {}", row.label, row.state),
                }
            })
            .collect()
    }

    /// The title, the body and the code, as the window shows them.
    /// The title, the body and the code of a window.
    type Shown = (String, Option<String>, Option<String>);
    type Wanted<'a> = (&'a str, Option<&'a str>, Option<&'a str>);

    fn words(view: &View) -> Shown {
        (view.title.clone(), view.body.clone(), view.code.clone())
    }

    fn owned(title: &str, body: Option<&str>, code: Option<&str>) -> Shown {
        (
            title.to_owned(),
            body.map(str::to_owned),
            code.map(str::to_owned),
        )
    }

    const STARTED: &str = r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"},{"part":"proxy","label":"LLM proxy"},{"part":"skills","label":"Skills"},{"part":"plugins","label":"Plugins"},{"part":"launch","label":"Launch check"}]}"#;
    const WAITING: &str = r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/connection/approve?request=r1","code":"ABCD-1234"}"#;

    /// The table of the state words: each step says what happened to it,
    /// and no word is "Done".
    #[test]
    fn the_words_of_the_states() {
        use Kind as K;
        use Step as S;
        let failed = StepState::Failed("why".to_owned());
        let needs = StepState::NeedsStep("what".to_owned());
        let table: &[(Step, Kind, &StepState, bool, &str)] = &[
            (S::Part, K::Connect, &StepState::Waiting, true, "Waiting"),
            (
                S::Approval,
                K::Connect,
                &StepState::Waiting,
                false,
                "Not started",
            ),
            (
                S::SignIn,
                K::Disconnect,
                &StepState::Waiting,
                false,
                "Not started",
            ),
            (S::Part, K::Connect, &StepState::Working, true, "Working…"),
            // The approval and the sign-in in work wait for the person.
            (
                S::Approval,
                K::Connect,
                &StepState::Working,
                true,
                "Waiting for you",
            ),
            (
                S::SignIn,
                K::Connect,
                &StepState::Working,
                true,
                "Waiting for you",
            ),
            (
                S::SignIn,
                K::Disconnect,
                &StepState::SigningOut,
                true,
                "Working…",
            ),
            (
                S::Part,
                K::Connect,
                &StepState::Cancelled,
                false,
                "Cancelled",
            ),
            (S::Approval, K::Connect, &failed, false, "Failed"),
            (S::SignIn, K::Disconnect, &failed, false, "Failed"),
            (S::Approval, K::Connect, &StepState::Done, true, "Approved"),
            (S::Part, K::Connect, &StepState::Done, false, "Connected"),
            (S::Part, K::SignIn, &StepState::Done, false, "Connected"),
            (S::Part, K::Setup, &StepState::Done, false, "Connected"),
            (
                S::Part,
                K::Disconnect,
                &StepState::Done,
                false,
                "Disconnected",
            ),
            (S::Part, K::Connect, &needs, false, "Needs a step"),
            (S::Part, K::Setup, &needs, false, "Needs a step"),
            (S::SignIn, K::Connect, &StepState::Done, false, "Signed in"),
            (S::SignIn, K::Setup, &StepState::Done, false, "Signed in"),
            (
                S::SignIn,
                K::Disconnect,
                &StepState::SignedOut,
                false,
                "Signed out",
            ),
            (S::SignIn, K::Connect, &needs, false, "Needed"),
            (
                S::SignIn,
                K::Setup,
                &StepState::NeedsStep(String::new()),
                false,
                "Needed",
            ),
        ];
        for (step, kind, state, running, word) in table {
            assert_eq!(
                state.words(*step, *kind, *running),
                *word,
                "{step:?} {kind:?} {state:?}"
            );
        }
        // Colour: the words that need the person are in the colour of the
        // text, the others are secondary.
        let attention: Vec<&str> = table
            .iter()
            .filter(|(.., state, _, _)| state.wants_attention())
            .map(|(.., word)| *word)
            .collect();
        assert_eq!(
            attention,
            [
                "Working…",
                "Waiting for you",
                "Waiting for you",
                "Working…",
                "Failed",
                "Failed",
                "Needs a step",
                "Needs a step",
                "Needed",
                "Needed"
            ]
        );
        // No step of any kind says "Done".
        for state in [StepState::Done, StepState::Working, StepState::SignedOut] {
            for step in [S::Approval, S::Part, S::SignIn] {
                for kind in [K::Connect, K::Disconnect, K::SignIn, K::Setup] {
                    assert_ne!(state.words(step, kind, false), "Done");
                }
            }
        }
    }

    /// The rows of a connect follow its events, from the approval to the
    /// sign-in, and the title and the body say each fact once.
    #[test]
    fn the_rows_of_a_connect_follow_its_events() {
        let status = RunStatus::connect(Some(CLAUDE), "Acme AI");
        let view = status.view();
        assert_eq!(
            words(&view),
            owned(
                "Approve in your browser",
                Some("Acme AI opens your browser to connect Claude Code."),
                None
            )
        );
        assert_eq!(rows(&view), ["Approval in the browser | Waiting"]);
        assert!(view.running && view.can_cancel && !view.has_details);

        let status = applied(
            status,
            &[
                r#"{"event":"line","level":"say","text":"Looking for apps on this computer that connect to acme.example.com..."}"#,
                r#"{"event":"line","level":"say","text":"Approve the connection in the browser:\nhttps://acme.example.com/connection/approve?request=r1\nMake sure the code ABCD-1234 matches the code in the browser.\n\nWaiting for approval..."}"#,
                WAITING,
            ],
        );
        let view = status.view();
        assert_eq!(
            words(&view),
            owned(
                "Approve in your browser",
                Some(
                    "To connect Claude Code, check that the page shows this code, then approve there."
                ),
                Some("ABCD-1234")
            )
        );
        // The code is under the body, not in a note.
        assert_eq!(rows(&view), ["Approval in the browser | Waiting for you"]);
        assert!(view.rows[0].attention);
        // No address in the window: the browser opened it.
        assert_eq!(view.address, None);
        assert_eq!(view.buttons(), [Button::Cancel]);

        let status = applied(
            status,
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"line","level":"say","text":"Approved."}"#,
                STARTED,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"working"}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done","detail":"Added as \"prod_gateway\""}"#,
                r#"{"event":"part","app":"claude-code","part":"proxy","state":"working"}"#,
            ],
        );
        let view = status.view();
        assert_eq!(words(&view), owned("Connecting Claude Code", None, None));
        assert_eq!(
            rows(&view),
            [
                "Approval in the browser | Approved",
                "Tools | Connected",
                "LLM proxy | Working…",
                "Skills | Waiting",
                "Plugins | Waiting",
                "Launch check | Waiting",
                "Sign-in to the MCP gateway | Waiting",
            ]
        );
        assert_eq!(
            view.rows
                .iter()
                .map(|row| row.attention)
                .collect::<Vec<_>>(),
            [false, false, true, false, false, false, false]
        );

        let status = applied(
            status,
            &[
                r#"{"event":"part","app":"claude-code","part":"proxy","state":"done"}"#,
                r#"{"event":"part","app":"claude-code","part":"skills","state":"done"}"#,
                r#"{"event":"part","app":"claude-code","part":"plugins","state":"needs_step","detail":"Could not install plugin — run 'claude plugin install acme-tools@acme-skills'."}"#,
                r#"{"event":"part","app":"claude-code","part":"launch","state":"done"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#,
            ],
        );
        let view = status.view();
        assert_eq!(
            words(&view),
            owned(
                "Sign in to the MCP gateway",
                Some("Finish the sign-in of Claude Code in the browser tab that opened."),
                None
            )
        );
        assert_eq!(
            rows(&view)[4..],
            [
                "Plugins | Needs a step | Could not install plugin — run 'claude plugin install acme-tools@acme-skills'.",
                "Launch check | Connected",
                "Sign-in to the MCP gateway | Waiting for you",
            ]
        );

        let mut status = applied(
            status,
            &[
                r#"{"event":"line","level":"output","text":"Authenticated."}"#,
                r#"{"event":"signIn","app":"claude-code","state":"done"}"#,
                r#"{"event":"app","app":"claude-code","state":"connected"}"#,
                r#"{"event":"end","code":0}"#,
            ],
        );
        status.finish(End::connect("Acme AI", &["Claude Code"], &[]), false);
        let view = status.view();
        assert_eq!(
            words(&view),
            owned("Claude Code is connected to Acme AI", None, None)
        );
        assert_eq!(rows(&view)[6], "Sign-in to the MCP gateway | Signed in");
        assert!(!view.running && view.has_details);
        assert_eq!(
            status.end_text(),
            Some("Claude Code is connected to Acme AI.")
        );
        // Details: the lines of the run, as a terminal shows them.
        assert_eq!(
            status.lines(),
            [
                "Looking for apps on this computer that connect to acme.example.com...",
                "Approve the connection in the browser:",
                "https://acme.example.com/connection/approve?request=r1",
                "Make sure the code ABCD-1234 matches the code in the browser.",
                "Waiting for approval...",
                "Approved.",
                "Authenticated.",
            ]
        );
    }

    /// The table of the titles and the bodies, one line for each case of
    /// the contract.
    #[test]
    fn the_titles_and_the_bodies() {
        let connect = || RunStatus::connect(Some(CLAUDE), "Acme AI");
        let finished = |mut status: RunStatus, end: End, cancelled: bool| {
            status.finish(end, cancelled);
            words(&status.view())
        };
        let approved = || {
            applied(
                connect(),
                &[
                    WAITING,
                    r#"{"event":"approval","state":"approved"}"#,
                    STARTED,
                ],
            )
        };
        let by_hand = applied(
            connect(),
            &[
                WAITING,
                r#"{"event":"line","level":"say","text":"archestra could not open the browser. Open the address by hand."}"#,
            ],
        );
        let sign_in_run =
            RunStatus::setup(CLAUDE, "Acme AI", &setup(Some(SIGN_IN_NEEDED))).signing_in();
        let disconnect = || RunStatus::disconnect(CLAUDE, "Acme AI");
        let setup_body = "It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Acme AI icon.";
        let table: Vec<(Shown, Wanted)> = vec![
            // Connect, approval waits, code known.
            (
                words(&applied(connect(), &[WAITING]).view()),
                (
                    "Approve in your browser",
                    Some(
                        "To connect Claude Code, check that the page shows this code, then approve there.",
                    ),
                    Some("ABCD-1234"),
                ),
            ),
            // Connect, approval waits, no code yet.
            (
                words(&connect().view()),
                (
                    "Approve in your browser",
                    Some("Acme AI opens your browser to connect Claude Code."),
                    None,
                ),
            ),
            // Connect, the browser did not open.
            (
                words(&by_hand.view()),
                (
                    "Approve in your browser",
                    Some(
                        "The browser did not open. Open the address below in it, check that the page shows this code, then approve there.",
                    ),
                    Some("ABCD-1234"),
                ),
            ),
            // Connect, after the approval.
            (
                words(&approved().view()),
                ("Connecting Claude Code", None, None),
            ),
            // The sign-in waits for the browser: in a connect, and in a sign-in run.
            (
                words(
                    &applied(
                        approved(),
                        &[r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#],
                    )
                    .view(),
                ),
                (
                    "Sign in to the MCP gateway",
                    Some("Finish the sign-in of Claude Code in the browser tab that opened."),
                    None,
                ),
            ),
            (
                words(
                    &applied(
                        sign_in_run.clone(),
                        &[r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#],
                    )
                    .view(),
                ),
                (
                    "Sign in to the MCP gateway",
                    Some("Finish the sign-in of Claude Code in the browser tab that opened."),
                    None,
                ),
            ),
            // Sign-in run, before the browser.
            (
                words(&sign_in_run.view()),
                ("Signing in Claude Code", None, None),
            ),
            // Disconnect in work.
            (
                words(&disconnect().view()),
                ("Disconnecting Claude Code", None, None),
            ),
            // Connect ended well; the setup window, signed in.
            (
                finished(
                    approved(),
                    End::connect("Acme AI", &["Claude Code"], &[]),
                    false,
                ),
                ("Claude Code is connected to Acme AI", None, None),
            ),
            (
                words(&RunStatus::setup(CLAUDE, "Acme AI", &setup(Some(SIGNED_IN))).view()),
                ("Claude Code is connected to Acme AI", None, None),
            ),
            // Set up, the sign-in needed: the end of a connect, the setup window.
            (
                finished(
                    approved(),
                    End::connect("Acme AI", &[], &["Claude Code"]),
                    false,
                ),
                ("Claude Code needs a sign-in", Some(setup_body), None),
            ),
            (
                words(&RunStatus::setup(CLAUDE, "Acme AI", &setup(Some(SIGN_IN_NEEDED))).view()),
                ("Claude Code needs a sign-in", Some(setup_body), None),
            ),
            // Connect failed, not approved, expired, cancelled: the reason
            // without what the title says.
            (
                finished(
                    approved(),
                    End::not_connected(
                        &["Claude Code"],
                        false,
                        Some(
                            "Launch check did not work. Claude Code was put back as it was."
                                .to_owned(),
                        ),
                    ),
                    false,
                ),
                (
                    "Claude Code is not connected",
                    Some("Launch check did not work. Claude Code was put back as it was."),
                    None,
                ),
            ),
            (
                finished(
                    applied(
                        connect(),
                        &[WAITING, r#"{"event":"approval","state":"declined"}"#],
                    ),
                    End::not_connected(
                        &["Claude Code"],
                        false,
                        Some(
                            "The connection was denied in Acme AI. Nothing was changed.".to_owned(),
                        ),
                    ),
                    false,
                ),
                (
                    "Claude Code is not connected",
                    Some("The connection was denied in Acme AI. Nothing was changed."),
                    None,
                ),
            ),
            (
                finished(
                    applied(
                        connect(),
                        &[WAITING, r#"{"event":"approval","state":"expired"}"#],
                    ),
                    End::not_connected(
                        &["Claude Code"],
                        false,
                        Some("Claude Code is not connected.".to_owned()),
                    ),
                    false,
                ),
                ("Claude Code is not connected", None, None),
            ),
            (
                finished(
                    applied(connect(), &[WAITING]),
                    End::connect_cancelled(&["Claude Code"], false, None),
                    true,
                ),
                (
                    "Claude Code is not connected",
                    Some("Nothing was changed."),
                    None,
                ),
            ),
            // Disconnect ended well, and failed.
            (
                finished(
                    disconnect(),
                    End::disconnected("Claude Code", "Acme AI"),
                    false,
                ),
                ("Claude Code is disconnected from Acme AI", None, None),
            ),
            (
                finished(
                    disconnect(),
                    End::still_connected(
                        "Claude Code",
                        Some("The file ~/.claude.json cannot be written.".to_owned()),
                    ),
                    false,
                ),
                (
                    "Claude Code is still connected",
                    Some("The file ~/.claude.json cannot be written."),
                    None,
                ),
            ),
            // A warning of the run, with a good end.
            (
                finished(
                    applied(
                        approved(),
                        &[
                            r#"{"event":"line","level":"warn","text":"Restart `claude` to load the new setup."}"#,
                        ],
                    ),
                    End::connect("Acme AI", &["Claude Code"], &[]),
                    false,
                ),
                (
                    "Claude Code is connected to Acme AI",
                    Some("Restart claude to load the new setup."),
                    None,
                ),
            ),
        ];
        for (got, (title, body, code)) in table {
            assert_eq!(got, owned(title, body, code));
            assert!(
                !got.0.ends_with('.'),
                "no title ends with a period: {}",
                got.0
            );
        }
    }

    /// The cases that the table of the contract does not name.
    #[test]
    fn the_titles_and_the_bodies_of_the_other_cases() {
        // A run that picks its apps: "your apps" before they are known.
        let several = RunStatus::connect(None, "Acme AI");
        assert_eq!(
            words(&applied(several.clone(), &[WAITING]).view())
                .1
                .as_deref(),
            Some("To connect your apps, check that the page shows this code, then approve there.")
        );
        let started = applied(
            several,
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"codex","label":"Codex","state":"started","parts":[{"part":"proxy","label":"LLM proxy"}]}"#,
                r#"{"event":"app","app":"cursor","label":"Cursor","state":"started","parts":[{"part":"skills","label":"Skills"}]}"#,
            ],
        );
        assert_eq!(started.view().title, "Connecting Codex and Cursor");
        let end = End::connect("Acme AI", &["Codex"], &["Claude Code", "Cursor"]);
        assert_eq!(
            (end.title.as_str(), end.body.as_deref()),
            (
                "Claude Code and Cursor need a sign-in",
                Some(
                    "Codex is connected to Acme AI. Claude Code and Cursor are set up. To sign them in, use Sign in to the MCP gateway in the menu of the Acme AI icon."
                )
            )
        );
        assert_eq!(
            End::connect("Acme AI", &["Codex", "Cursor"], &[]).title,
            "Codex and Cursor are connected to Acme AI"
        );
        assert_eq!(
            End::not_connected(&[], false, None).title,
            "Your apps are not connected"
        );
        assert_eq!(
            End::not_connected(&[], false, None).text,
            "No app is connected."
        );
        // An app that was connected before keeps its setup.
        let again = End::not_connected(
            &["Claude Code"],
            true,
            Some("Tools did not work.".to_owned()),
        );
        assert_eq!(
            (
                again.title.as_str(),
                again.body.as_deref(),
                again.text.as_str()
            ),
            (
                "Claude Code was not connected again",
                Some("Tools did not work."),
                "Tools did not work."
            )
        );
        // A cancelled run took back what it did: every client is as before,
        // or the end says what is not.
        let of = |end: End| (end.title, end.body, end.text, end.failed);
        let owned = |text: &str| text.to_owned();
        assert_eq!(
            of(End::connect_cancelled(&["Claude Code"], false, None)),
            (
                owned("Claude Code is not connected"),
                Some(owned("Nothing was changed.")),
                owned("Cancelled. Nothing was changed."),
                false
            )
        );
        let left = "archestra could not put everything back. Codex is connected to Acme AI: its setup could not be ended.";
        assert_eq!(
            of(End::connect_cancelled(&["Codex"], false, Some(owned(left)))),
            (
                owned("Codex is not connected"),
                Some(owned(left)),
                format!("Cancelled. {left}"),
                true
            )
        );
        assert_eq!(
            of(End::disconnect_cancelled("Claude Code", None)),
            (
                owned("Claude Code is still connected"),
                Some(owned("Nothing was changed.")),
                owned("Cancelled. Claude Code stays connected."),
                false
            )
        );
        let left = "archestra could not put everything back. Claude Code is disconnected: its setup was ended, so it needs a new approval.";
        assert_eq!(
            of(End::disconnect_cancelled("Claude Code", Some(owned(left)))),
            (
                owned("Not everything was put back"),
                Some(owned(left)),
                format!("Cancelled. {left}"),
                true
            )
        );
        // The end of a sign-in run.
        let signed_in = End::signed_in("Claude Code", "Acme AI");
        assert_eq!(
            (
                signed_in.title.as_str(),
                signed_in.body,
                signed_in.text.as_str()
            ),
            (
                "Claude Code is connected to Acme AI",
                None,
                "Claude Code is signed in to the MCP gateway."
            )
        );
        let not = End::sign_in_not_finished(
            "Claude Code",
            "Acme AI",
            Some("The sign-in did not finish."),
        );
        assert_eq!(
            (not.title.as_str(), not.body.as_deref(), not.failed),
            (
                "Claude Code needs a sign-in",
                Some(
                    "The sign-in did not finish. It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Acme AI icon."
                ),
                true
            )
        );
        assert_eq!(
            not.text,
            "The sign-in did not finish. Claude Code stays set up: try again with Sign in to the MCP gateway in the menu."
        );
        let cancelled = End::sign_in_not_finished("Claude Code", "Acme AI", None);
        assert_eq!(
            (
                cancelled.body.as_deref(),
                cancelled.failed,
                cancelled.text.as_str()
            ),
            (
                Some(
                    "It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Acme AI icon."
                ),
                false,
                "Cancelled. Claude Code stays set up: try again with Sign in to the MCP gateway in the menu."
            )
        );
        // The browser did not open, and the program sent no code.
        let by_hand = applied(
            RunStatus::connect(Some(CLAUDE), "Acme AI"),
            &[
                r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/connection/approve?request=r1"}"#,
                r#"{"event":"line","level":"say","text":"archestra could not open the browser. Open the address by hand."}"#,
            ],
        );
        let view = by_hand.view();
        assert_eq!(
            (
                view.body.as_deref(),
                view.code.as_deref(),
                view.address.as_deref()
            ),
            (
                Some("The browser did not open. Open the address below in it, then approve there."),
                None,
                Some("https://acme.example.com/connection/approve?request=r1")
            )
        );
        // With no code, the menu has the address.
        assert_eq!(
            by_hand.rows_of("claude-code")[0].note.as_deref(),
            Some("Open https://acme.example.com/connection/approve?request=r1 in the browser.")
        );
        // A disconnect that failed and said only what the title says.
        let still = End::still_connected("Codex", Some("Codex is still connected.".to_owned()));
        assert_eq!(
            (still.body, still.text.as_str()),
            (None, "Codex is still connected.")
        );
        assert_eq!(
            End::still_connected("Codex", None).text,
            "Codex is still connected."
        );
    }

    /// The browser did not open: the address under the code, with a button
    /// that copies it; the plain body of a notification has the code in its
    /// sentence and the address on its own line.
    #[test]
    fn a_browser_that_did_not_open_shows_the_address_and_a_copy_button() {
        let status = applied(
            RunStatus::connect(Some(CLAUDE), "Acme AI"),
            &[
                WAITING,
                r#"{"event":"line","level":"say","text":"archestra could not open the browser. Open the address by hand."}"#,
            ],
        );
        let view = status.view();
        assert_eq!(view.code.as_deref(), Some("ABCD-1234"));
        assert_eq!(
            view.address.as_deref(),
            Some("https://acme.example.com/connection/approve?request=r1")
        );
        assert_eq!(rows(&view), ["Approval in the browser | Waiting for you"]);
        assert_eq!(view.buttons(), [Button::CopyAddress, Button::Cancel]);
        // The menu has the code; the address is in the notification.
        assert_eq!(
            status.rows_of("claude-code")[0].note.as_deref(),
            Some("Check that the page shows the code ABCD-1234.")
        );
        assert_eq!(
            view.plain_body.as_deref(),
            Some(
                "The browser did not open. Open the address below in it, check that the page shows the code ABCD-1234, then approve there.\nhttps://acme.example.com/connection/approve?request=r1"
            )
        );
        // After the approval the address goes, and its button.
        let view = applied(status, &[r#"{"event":"approval","state":"approved"}"#]).view();
        assert_eq!((&view.code, &view.address), (&None, &None));
        assert_eq!(view.buttons(), [Button::Cancel]);
    }

    /// Where the desktop has no window of the run (Linux), a notification
    /// asks for the steps of the person: its summary is the title, its text
    /// the body with the code in the sentence.
    #[test]
    fn the_prompt_names_what_the_person_must_do_now() {
        let status = RunStatus::connect(Some(CLAUDE), "Acme AI");
        assert_eq!(status.prompt(), None, "the browser is not asked yet");
        let status = applied(
            status,
            &[
                r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/connection/approve?request=r1"}"#,
            ],
        );
        assert_eq!(
            status.prompt(),
            Some(Prompt {
                title: "Approve in your browser".to_owned(),
                body: "Acme AI opens your browser to connect Claude Code.".to_owned(),
            })
        );
        let status = applied(status, &[WAITING]);
        // The menu has no body: the approval has the code as its note.
        assert_eq!(
            status.rows_of("claude-code")[0].note.as_deref(),
            Some("Check that the page shows the code ABCD-1234.")
        );
        assert_eq!(
            status.view().rows[0].note,
            None,
            "the window has the code under its body"
        );
        assert_eq!(
            status.prompt(),
            Some(Prompt {
                title: "Approve in your browser".to_owned(),
                body: "To connect Claude Code, check that the page shows the code ABCD-1234, then approve there.".to_owned(),
            })
        );
        let status = applied(
            status,
            &[
                r#"{"event":"approval","state":"approved"}"#,
                STARTED,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"working"}"#,
            ],
        );
        assert_eq!(status.prompt(), None);
        assert_eq!(
            status
                .rows_of("claude-code")
                .iter()
                .map(|row| format!("{} | {}", row.label, row.state))
                .collect::<Vec<_>>()[..3],
            [
                "Approval in the browser | Approved",
                "Tools | Working…",
                "LLM proxy | Waiting"
            ]
        );
        assert_eq!(status.rows_of("codex").len(), 1, "the approval only");
        let mut status = applied(
            status,
            &[r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#],
        );
        assert_eq!(
            status.prompt(),
            Some(Prompt {
                title: "Sign in to the MCP gateway".to_owned(),
                body: "Finish the sign-in of Claude Code in the browser tab that opened."
                    .to_owned(),
            })
        );
        status.finish(End::connect_cancelled(&["Claude Code"], false, None), true);
        assert_eq!(status.prompt(), None);
    }

    #[test]
    fn a_failed_approval_has_its_reason_once() {
        let mut status = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/connection/approve?request=r1"}"#,
                r#"{"event":"approval","state":"declined"}"#,
                r#"{"event":"line","level":"warn","text":"The connection was denied in Archestra. Nothing was changed."}"#,
                r#"{"event":"end","code":1}"#,
            ],
        );
        assert_eq!(
            status.failure().as_deref(),
            Some("The connection was denied in Archestra. Nothing was changed.")
        );
        // Before the end, the row says why.
        assert_eq!(
            rows(&status.view()),
            ["Approval in the browser | Failed | Not approved in the browser."]
        );
        status.finish(
            End::not_connected(&["Claude Code"], false, status.failure()),
            false,
        );
        let view = status.view();
        // The body has the reason: the row has no note.
        assert_eq!(rows(&view), ["Approval in the browser | Failed"]);
        assert!(view.rows[0].attention);
        // With no reason in the body, the row says its own.
        let mut expired = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[r#"{"event":"approval","state":"expired"}"#],
        );
        expired.finish(End::not_connected(&["Claude Code"], false, None), false);
        let view = expired.view();
        assert_eq!(view.body, None);
        assert_eq!(
            rows(&view),
            ["Approval in the browser | Failed | The approval did not come in time."]
        );
    }

    #[test]
    fn a_part_that_fails_and_a_cancel_say_why() {
        let mut status = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"approval","state":"waiting","url":"https://a.example.com/x"}"#,
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"},{"part":"launch","label":"Launch check"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
                r#"{"event":"part","app":"claude-code","part":"launch","state":"working"}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"failed","detail":"Not set up: Launch check did not work."}"#,
                r#"{"event":"part","app":"claude-code","part":"launch","state":"failed","detail":"The file ~/.archestra/connect/startup/claude-code.json cannot be written."}"#,
                r#"{"event":"app","app":"claude-code","state":"failed","text":"Launch check did not work. Claude Code was put back as it was."}"#,
                r#"{"event":"end","code":1}"#,
            ],
        );
        assert_eq!(
            status.failure().as_deref(),
            Some("Launch check did not work. Claude Code was put back as it was.")
        );
        status.finish(
            End::not_connected(&["Claude Code"], false, status.failure()),
            false,
        );
        let view = status.view();
        assert_eq!(
            rows(&view),
            [
                "Approval in the browser | Approved",
                "Tools | Failed | Not set up: Launch check did not work.",
                "Launch check | Failed | The file ~/.archestra/connect/startup/claude-code.json cannot be written.",
            ],
            "no sign-in row: it never started"
        );
        assert_eq!(
            words(&view),
            owned(
                "Claude Code is not connected",
                Some("Launch check did not work. Claude Code was put back as it was."),
                None
            )
        );

        // A cancel in the middle: the step in work did not finish, the ones
        // after it did not start.
        let mut status = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"},{"part":"proxy","label":"LLM proxy"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"working"}"#,
            ],
        );
        status.finish(End::connect_cancelled(&["Claude Code"], false, None), true);
        let view = status.view();
        assert_eq!(
            rows(&view),
            [
                "Approval in the browser | Approved",
                "Tools | Cancelled",
                "LLM proxy | Not started"
            ]
        );
        assert_eq!(view.body.as_deref(), Some("Nothing was changed."));
        // A cancel that no row shows: the body says it.
        let mut idle = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
            ],
        );
        idle.finish(End::connect_cancelled(&["Claude Code"], false, None), true);
        assert_eq!(
            idle.view().body.as_deref(),
            Some("Cancelled. Nothing was changed.")
        );
        // A run that ended before the approval has no approval row.
        let mut early = RunStatus::connect(Some(CLAUDE), "Archestra");
        early.finish(
            End::not_connected(
                &["Claude Code"],
                false,
                Some("acme.example.com did not answer.".to_owned()),
            ),
            false,
        );
        assert!(early.view().rows.is_empty());
    }

    #[test]
    fn a_sign_in_that_does_not_finish_and_one_run_again_in_the_same_window() {
        let mut status = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"failed","detail":"The browser was closed."}"#,
                r#"{"event":"app","app":"claude-code","state":"connected"}"#,
            ],
        );
        assert_eq!(
            status.sign_in_failure("claude-code").as_deref(),
            Some("The browser was closed.")
        );
        status.finish(End::connect("Archestra", &[], &["Claude Code"]), false);
        let view = status.view();
        assert_eq!(view.title, "Claude Code needs a sign-in");
        assert_eq!(
            rows(&view)[2],
            "Sign-in to the MCP gateway | Failed | The browser was closed."
        );

        // The sign-in from the menu: the same rows, the sign-in again.
        let status = applied(
            status.signing_in(),
            &[
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[]}"#,
                r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#,
            ],
        );
        let view = status.view();
        assert_eq!(status.kind(), Kind::SignIn);
        assert_eq!(view.title, "Sign in to the MCP gateway");
        assert_eq!(
            rows(&view),
            [
                "Approval in the browser | Approved",
                "Tools | Connected",
                "Sign-in to the MCP gateway | Waiting for you",
            ]
        );
        assert!(
            view.can_cancel && !view.has_details,
            "the lines are the new run's"
        );
        // It fails again: the body has the reason, the row no note.
        let mut failed = applied(
            status,
            &[
                r#"{"event":"signIn","app":"claude-code","state":"failed","detail":"The sign-in did not finish."}"#,
            ],
        );
        let reason = failed.sign_in_failure("claude-code");
        failed.finish(
            End::sign_in_not_finished("Claude Code", "Archestra", reason.as_deref()),
            false,
        );
        assert_eq!(
            rows(&failed.view())[2],
            "Sign-in to the MCP gateway | Failed"
        );
    }

    /// The sign-out of the new program: in a connect, and first in a
    /// disconnect.
    #[test]
    fn the_sign_out_of_a_connect_and_of_a_disconnect() {
        let status = applied(
            RunStatus::connect(Some(CLAUDE), "Acme AI"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","signIn":true,"parts":[{"part":"skills","label":"Skills"}]}"#,
            ],
        );
        // The program said that the setup has a sign-in: its row is there,
        // though the setup has no tools.
        assert_eq!(
            rows(&status.view()),
            [
                "Approval in the browser | Approved",
                "Skills | Waiting",
                "Sign-in to the MCP gateway | Waiting"
            ]
        );
        let status = applied(
            status,
            &[r#"{"event":"signIn","app":"claude-code","state":"signing_out"}"#],
        );
        let view = status.view();
        assert_eq!(
            view.title, "Connecting Claude Code",
            "the browser is not asked yet"
        );
        assert_eq!(rows(&view)[2], "Sign-in to the MCP gateway | Working…");
        assert_eq!(status.prompt(), None);
        let status = applied(
            status,
            &[r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#],
        );
        assert_eq!(status.view().title, "Sign in to the MCP gateway");
        let status = applied(
            status,
            &[r#"{"event":"signIn","app":"claude-code","state":"done"}"#],
        );
        assert_eq!(
            rows(&status.view())[2],
            "Sign-in to the MCP gateway | Signed in"
        );

        // A disconnect clears the sign-in first: its row comes first.
        let mut status = applied(
            RunStatus::disconnect(("codex", "Codex"), "Acme AI"),
            &[
                r#"{"event":"signIn","app":"codex","state":"signing_out"}"#,
                r#"{"event":"app","app":"codex","label":"Codex","state":"started","signIn":true,"parts":[{"part":"tools","label":"Tools"},{"part":"proxy","label":"LLM proxy"}]}"#,
            ],
        );
        let view = status.view();
        assert_eq!(words(&view), owned("Disconnecting Codex", None, None));
        assert_eq!(
            rows(&view),
            [
                "Sign-in to the MCP gateway | Working…",
                "Tools | Waiting",
                "LLM proxy | Waiting"
            ]
        );
        // Cancel stops a disconnect too: the run puts the app back.
        assert!(view.can_cancel);
        assert_eq!(view.buttons(), [Button::Cancel]);
        status = applied(
            status,
            &[
                r#"{"event":"signIn","app":"codex","state":"signed_out"}"#,
                r#"{"event":"part","app":"codex","part":"tools","state":"working"}"#,
                r#"{"event":"part","app":"codex","part":"tools","state":"done"}"#,
                r#"{"event":"part","app":"codex","part":"proxy","state":"done"}"#,
                r#"{"event":"app","app":"codex","state":"disconnected"}"#,
            ],
        );
        status.finish(End::disconnected("Codex", "Acme AI"), false);
        let view = status.view();
        assert_eq!(
            words(&view),
            owned("Codex is disconnected from Acme AI", None, None)
        );
        assert_eq!(
            rows(&view),
            [
                "Sign-in to the MCP gateway | Signed out",
                "Tools | Disconnected",
                "LLM proxy | Disconnected"
            ]
        );
        assert!(view.rows.iter().all(|row| !row.attention));

        // A sign-out that failed says why; one with no reason has no note.
        let failed = applied(
            RunStatus::disconnect(("codex", "Codex"), "Acme AI"),
            &[
                r#"{"event":"signIn","app":"codex","state":"sign_out_failed","detail":"The sign-in of Codex could not be cleared."}"#,
            ],
        );
        assert_eq!(
            rows(&failed.view()),
            ["Sign-in to the MCP gateway | Failed | The sign-in of Codex could not be cleared."]
        );
        let bare = applied(
            RunStatus::disconnect(("codex", "Codex"), "Acme AI"),
            &[r#"{"event":"signIn","app":"codex","state":"sign_out_failed"}"#],
        );
        assert_eq!(rows(&bare.view()), ["Sign-in to the MCP gateway | Failed"]);
        // In the order of the program: the app, then its sign-out. The note
        // at the end of the disconnect is no warning: the row says why.
        let mut real = applied(
            RunStatus::disconnect(CLAUDE, "Acme AI"),
            &[
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","signIn":true,"parts":[{"part":"tools","label":"Tools"}]}"#,
                r#"{"event":"signIn","app":"claude-code","state":"signing_out"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"sign_out_failed","detail":"archestra did not find claude."}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
                r#"{"event":"app","app":"claude-code","state":"disconnected"}"#,
                r#"{"event":"line","level":"say","text":"Claude Code may still hold its sign-in to the MCP gateway. archestra did not find claude."}"#,
            ],
        );
        real.finish(End::disconnected("Claude Code", "Acme AI"), false);
        let view = real.view();
        assert_eq!(
            words(&view),
            owned("Claude Code is disconnected from Acme AI", None, None)
        );
        assert_eq!(
            rows(&view),
            [
                "Sign-in to the MCP gateway | Failed | archestra did not find claude.",
                "Tools | Disconnected"
            ]
        );
        // A connect whose sign-out failed warns, and signs in all the same:
        // the warning is the body of its good end.
        let mut warned = applied(
            RunStatus::connect(Some(CLAUDE), "Acme AI"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","signIn":true,"parts":[{"part":"tools","label":"Tools"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"signing_out"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"sign_out_failed","detail":"No MCP server found with name: gw."}"#,
                r#"{"event":"line","level":"warn","text":"Claude Code was not signed out of its earlier sign-in to the MCP gateway. No MCP server found with name: gw."}"#,
                r#"{"event":"signIn","app":"claude-code","state":"waiting"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"done"}"#,
                r#"{"event":"app","app":"claude-code","state":"connected"}"#,
            ],
        );
        warned.finish(End::connect("Acme AI", &["Claude Code"], &[]), false);
        let view = warned.view();
        assert_eq!(
            words(&view),
            owned(
                "Claude Code is connected to Acme AI",
                Some(
                    "Claude Code was not signed out of its earlier sign-in to the MCP gateway. No MCP server found with name: gw."
                ),
                None
            )
        );
        assert_eq!(
            rows(&view),
            [
                "Approval in the browser | Approved",
                "Tools | Connected",
                "Sign-in to the MCP gateway | Signed in"
            ]
        );
        // A state of a later program is a failure.
        let later = applied(
            RunStatus::disconnect(("codex", "Codex"), "Acme AI"),
            &[r#"{"event":"signIn","app":"codex","state":"teleported"}"#],
        );
        assert_eq!(
            rows(&later.view()),
            ["Sign-in to the MCP gateway | Failed | The sign-in did not finish."]
        );
        // An announced sign-in that never started did not start.
        let mut stopped = applied(
            RunStatus::connect(Some(CLAUDE), "Acme AI"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","signIn":true,"parts":[{"part":"tools","label":"Tools"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"working"}"#,
            ],
        );
        stopped.finish(End::connect_cancelled(&["Claude Code"], false, None), true);
        assert_eq!(
            rows(&stopped.view())[2],
            "Sign-in to the MCP gateway | Not started"
        );
    }

    #[test]
    fn a_connect_with_no_sign_in_has_no_sign_in_row_at_its_end() {
        let status = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
            ],
        );
        assert_eq!(
            rows(&status.view())[2],
            "Sign-in to the MCP gateway | Waiting"
        );
        let status = applied(
            status,
            &[r#"{"event":"app","app":"claude-code","state":"connected"}"#],
        );
        assert_eq!(status.view().rows.len(), 2);
        // A setup with no tools has no sign-in, unless the program says so.
        let skills = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"skills","label":"Skills"}]}"#,
            ],
        );
        // No approval was asked for: the deployment keeps the setup of the
        // app, and the window has no row for one.
        assert_eq!(rows(&skills.view()), ["Skills | Waiting"]);
        let said = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","signIn":false,"parts":[{"part":"tools","label":"Tools"}]}"#,
            ],
        );
        assert_eq!(rows(&said.view()), ["Tools | Waiting"]);
    }

    /// A run over the clients of a deployment: a row for each client, then
    /// its parts. A client that the run takes off says "Disconnected", one
    /// that it connects "Connected", in the same window. The approval is a
    /// row only when the run asks for one.
    #[test]
    fn an_operation_has_a_row_for_each_client_and_an_approval_only_when_asked() {
        let start = RunStatus::operation("Connecting to staging", "Acme AI");
        let view = start.view();
        assert_eq!(words(&view), owned("Connecting to staging", None, None));
        // Every operation stops by Cancel, once.
        assert!(view.rows.is_empty() && view.can_cancel);
        assert_eq!(view.buttons(), [Button::Cancel]);
        let mut cancelling = start.clone();
        cancelling.cancel_requested();
        assert!(cancelling.cancelling() && !cancelling.view().can_cancel);
        assert_eq!(cancelling.view().title, "Putting back what was changed");
        // Claude Code comes off one deployment, then connects to the
        // other: one row for it, with what the run does to it now.
        let off = applied(
            start,
            &[
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}],"signIn":true,"disconnect":true}"#,
                r#"{"event":"signIn","app":"claude-code","state":"signed_out"}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
            ],
        );
        assert_eq!(off.in_work_of("claude-code"), Some(true));
        assert_eq!(off.in_work_of("codex"), None);
        assert_eq!(
            rows(&off.view()),
            [
                "Claude Code | Working…",
                "  Sign-in to the MCP gateway | Signed out",
                "  Tools | Disconnected",
            ]
        );
        let on = applied(
            off,
            &[
                r#"{"event":"app","app":"claude-code","state":"disconnected"}"#,
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
                r#"{"event":"part","app":"claude-code","part":"tools","state":"done"}"#,
                r#"{"event":"signIn","app":"claude-code","state":"done"}"#,
            ],
        );
        assert_eq!(on.in_work_of("claude-code"), Some(false));
        assert_eq!(
            rows(&on.view()),
            [
                "Claude Code | Working…",
                "  Tools | Connected",
                "  Sign-in to the MCP gateway | Signed in",
            ]
        );
        // Codex needs an approval: its row comes with the request, the
        // title asks for it, and the client that started is not named as
        // the one that waits.
        let asked = applied(
            on,
            &[
                r#"{"event":"app","app":"claude-code","state":"connected"}"#,
                r#"{"event":"approval","state":"waiting","url":"https://acme.example.com/a","code":"ABCD-1234"}"#,
            ],
        );
        assert_eq!(
            words(&asked.view()),
            owned(
                "Approve in your browser",
                Some(
                    "To connect your clients, check that the page shows this code, then approve there."
                ),
                Some("ABCD-1234")
            )
        );
        assert_eq!(
            asked.prompt().map(|prompt| prompt.body),
            Some("To connect your clients, check that the page shows the code ABCD-1234, then approve there.".to_owned())
        );
        assert_eq!(
            rows(&asked.view())[..2],
            [
                "Approval in the browser | Waiting for you",
                "Claude Code | Connected"
            ]
        );
        let mut ended = applied(
            asked,
            &[
                r#"{"event":"approval","state":"declined"}"#,
                r#"{"event":"app","app":"codex","state":"unchanged","text":"Codex was not connected."}"#,
                r#"{"event":"app","app":"cursor","state":"failed","text":"Cursor was not connected: its file is locked."}"#,
                r#"{"event":"line","level":"say","text":"Claude Code   connected"}"#,
                r#"{"event":"line","level":"say","text":""}"#,
                r#"{"event":"line","level":"say","text":"archestra put back what this run changed: every client is as it was before."}"#,
                r#"{"event":"end","code":1}"#,
            ],
        );
        assert_eq!(ended.connected(), ["Claude Code"]);
        assert!(ended.disconnected().is_empty());
        assert_eq!(ended.in_work_of("claude-code"), None);
        assert_eq!(
            ended.closing().as_deref(),
            Some("archestra put back what this run changed: every client is as it was before.")
        );
        // Why it failed: the client that failed, then what was put back.
        let reason = ended.operation_failure();
        assert_eq!(
            reason.as_deref(),
            Some(
                "Cursor was not connected: its file is locked. archestra put back what this run changed: every client is as it was before."
            )
        );
        ended.finish(
            End::operation_failed("staging is not connected".to_owned(), reason),
            false,
        );
        // A client that the run only names has its row too, with why; a
        // client that ended well is one row.
        assert_eq!(
            rows(&ended.view()),
            [
                "Approval in the browser | Failed",
                "Claude Code | Connected",
                "Codex | Not changed | Codex was not connected.",
                "Cursor | Failed",
            ]
        );
    }

    /// The end of an operation that went well names the clients that need
    /// the person, after what the person asked for.
    #[test]
    fn the_end_of_an_operation_names_the_clients_that_need_the_person() {
        let status = applied(
            RunStatus::operation("Connecting your clients to Acme AI", "Acme AI"),
            &[
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[]}"#,
                r#"{"event":"signIn","app":"claude-code","state":"skipped","detail":"Sign in when you first use it."}"#,
                r#"{"event":"app","app":"claude-code","state":"connected"}"#,
                r#"{"event":"app","app":"cursor","state":"unchanged","text":"Cursor needs your approval again: connect it from Clients."}"#,
            ],
        );
        assert!(status.view().can_cancel);
        let end = End::operation(
            "Added staging".to_owned(),
            Some("Acme AI now uses it.".to_owned()),
            &status,
        );
        assert!(!end.failed);
        assert_eq!(
            end.body.as_deref(),
            Some(
                "Acme AI now uses it. Cursor needs your approval again: connect it from Clients. Claude Code asks you to sign in when you first use it."
            )
        );
        assert!(end.text.starts_with("Added staging. Acme AI now uses it. "));
        let plain = End::operation(
            "Connected to staging".to_owned(),
            None,
            &RunStatus::operation("", "Acme AI"),
        );
        assert_eq!(
            (plain.text.as_str(), plain.body),
            ("Connected to staging.", None)
        );
    }

    /// An operation over many clients stays short: a client that ended is
    /// one row, only the one in work shows its steps, and the end counts
    /// the clients that it would otherwise name one by one.
    #[test]
    fn an_operation_over_many_clients_shows_the_steps_of_the_one_in_work() {
        let started = [
            ("claude-code", "Claude Code"),
            ("codex", "Codex"),
            ("cursor", "Cursor"),
            ("opencode", "OpenCode"),
            ("copilot-cli", "Copilot CLI"),
        ];
        let mut lines = vec![r#"{"event":"approval","state":"approved"}"#.to_owned()];
        for (id, label) in started {
            lines.push(format!(
                r#"{{"event":"app","app":"{id}","label":"{label}","state":"started","parts":[{{"part":"tools","label":"Tools"}}],"signIn":true}}"#
            ));
            lines.push(format!(
                r#"{{"event":"part","app":"{id}","part":"tools","state":"done"}}"#
            ));
            lines.push(format!(
                r#"{{"event":"signIn","app":"{id}","state":"skipped","detail":"Start {label} and run /mcp."}}"#
            ));
            lines.push(format!(
                r#"{{"event":"app","app":"{id}","state":"connected"}}"#
            ));
        }
        lines.push(
            r#"{"event":"app","app":"goose","label":"Goose","state":"started","parts":[{"part":"tools","label":"Tools"},{"part":"skills","label":"Skills"}],"signIn":true}"#
                .to_owned(),
        );
        lines.push(r#"{"event":"part","app":"goose","part":"tools","state":"done"}"#.to_owned());
        lines.push(
            r#"{"event":"part","app":"goose","part":"skills","state":"failed","detail":"Its file is locked."}"#
                .to_owned(),
        );
        let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
        let mut status = applied(
            RunStatus::operation("Connecting your clients to Acme AI", "Acme AI"),
            &lines,
        );
        assert_eq!(
            rows(&status.view()),
            [
                "Approval in the browser | Approved",
                "Claude Code | Connected",
                "Codex | Connected",
                "Cursor | Connected",
                "OpenCode | Connected",
                "Copilot CLI | Connected",
                "Goose | Working…",
                "  Tools | Connected",
                "  Skills | Failed | Its file is locked.",
                "  Sign-in to the MCP gateway | Waiting",
            ]
        );
        status.apply(
            r#"{"event":"app","app":"goose","state":"failed","text":"Goose was not connected: its file is locked."}"#,
        );
        status.apply(r#"{"event":"end","code":0}"#);
        let end = End::operation(
            format!(
                "{} are connected to Acme AI",
                clients(
                    &status
                        .connected()
                        .iter()
                        .map(String::as_str)
                        .collect::<Vec<_>>()
                )
            ),
            None,
            &status,
        );
        assert_eq!(end.title, "5 clients are connected to Acme AI");
        assert_eq!(
            end.body.as_deref(),
            Some("5 clients ask you to sign in when you first use them.")
        );
        status.finish(end, false);
        assert_eq!(
            rows(&status.view()),
            [
                // How to sign in, as each app says it, once the run ended.
                "Claude Code | Connected | Start Claude Code and run /mcp.",
                "Codex | Connected | Start Codex and run /mcp.",
                "Cursor | Connected | Start Cursor and run /mcp.",
                "OpenCode | Connected | Start OpenCode and run /mcp.",
                "Copilot CLI | Connected | Start Copilot CLI and run /mcp.",
                "Goose | Failed | Goose was not connected: its file is locked.",
                // The step that failed, with no second copy of the reason.
                "  Skills | Failed",
            ]
        );
        // Up to three clients, a sentence names each one.
        assert_eq!(
            clients(&["Codex", "Cursor", "Goose"]),
            "Codex, Cursor and Goose"
        );
    }

    #[test]
    fn a_run_of_several_apps_has_a_line_for_each_app() {
        let status = applied(
            RunStatus::connect(None, "Archestra"),
            &[
                r#"{"event":"approval","state":"approved"}"#,
                r#"{"event":"app","app":"codex","label":"Codex","state":"started","parts":[{"part":"proxy","label":"LLM proxy"}]}"#,
                r#"{"event":"app","app":"cursor","label":"Cursor","state":"started","parts":[{"part":"skills","label":"Skills"}]}"#,
            ],
        );
        let view = status.view();
        assert_eq!(
            words(&view),
            owned("Connecting Codex and Cursor", None, None)
        );
        assert_eq!(
            rows(&view),
            [
                "Approval in the browser | Approved",
                "Codex | ",
                "  LLM proxy | Waiting",
                "Cursor | ",
                "  Skills | Waiting",
            ]
        );
        assert_eq!(status.app_labels(), ["Codex", "Cursor"]);
        assert_eq!(
            RunStatus::connect(None, "Acme AI").view().title,
            "Approve in your browser"
        );
    }

    #[test]
    fn lines_that_are_not_events_and_events_of_a_later_program() {
        let status = applied(
            RunStatus::connect(Some(CLAUDE), "Archestra"),
            &[
                "WARN the address of the deployment could not be saved",
                r#"{"event":"room","state":"open"}"#,
                r#"{"event":"approval","state":"waiting","url":"https://a.example.com/x","code":"ABCD-1234","newField":1}"#,
                "",
            ],
        );
        assert_eq!(
            status.lines(),
            ["WARN the address of the deployment could not be saved"]
        );
        assert_eq!(status.view().rows[0].state, "Waiting for you");
    }

    fn setup(sign_in: Option<&str>) -> Setup {
        Setup {
            parts: vec![
                PartStatus {
                    part: "tools".to_owned(),
                    label: "Tools".to_owned(),
                    state: PART_DONE.to_owned(),
                    detail: Some("Added as \"gw\"".to_owned()),
                },
                PartStatus {
                    part: "plugins".to_owned(),
                    label: "Plugins".to_owned(),
                    state: PART_NEEDS_STEP.to_owned(),
                    detail: Some("Run 'claude plugin install x'.".to_owned()),
                },
            ],
            sign_in: sign_in.map(|state| SignInNow {
                status: SignInStatus {
                    state: state.to_owned(),
                    at: None,
                    argv: None,
                    how_to: "Start claude, run /mcp, pick \"gw\" and sign in.".to_owned(),
                    check: None,
                    terminal: false,
                    sign_out: None,
                },
                asked: true,
            }),
        }
    }

    #[test]
    fn the_setup_of_an_app_as_the_status_function_says_it() {
        let view = RunStatus::setup(CLAUDE, "Acme AI", &setup(Some(SIGN_IN_NEEDED))).view();
        assert_eq!(
            words(&view),
            owned(
                "Claude Code needs a sign-in",
                Some(
                    "It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Acme AI icon."
                ),
                None
            )
        );
        // The body says what to do: the sign-in row has no note.
        assert_eq!(
            rows(&view),
            [
                "Tools | Connected",
                "Plugins | Needs a step | Run 'claude plugin install x'.",
                "Sign-in to the MCP gateway | Needed",
            ]
        );
        assert!(!view.running && !view.has_details);
        // The menu of the app lists the same steps in the same words.
        assert_eq!(
            setup_steps(&setup(Some(SIGN_IN_NEEDED))),
            [
                MenuStep::of("Tools", "Connected", Sign::On),
                MenuStep::of("Plugins", "Needs a step", Sign::Needs),
                MenuStep::of("Sign-in to the MCP gateway", "Needed", Sign::Needs),
            ]
        );

        let done = RunStatus::setup(CLAUDE, "Acme AI", &setup(Some(SIGNED_IN)))
            .with_lines(vec!["Approved.".to_owned()]);
        let view = done.view();
        assert_eq!(
            words(&view),
            owned("Claude Code is connected to Acme AI", None, None)
        );
        assert_eq!(rows(&view)[2], "Sign-in to the MCP gateway | Signed in");
        assert!(view.has_details);
        let failed = RunStatus::setup(CLAUDE, "Acme AI", &setup(Some(SIGN_IN_FAILED)));
        assert_eq!(
            rows(&failed.view())[2],
            "Sign-in to the MCP gateway | Failed | The sign-in did not finish."
        );
        // No sign-in: connected.
        let none = RunStatus::setup(CLAUDE, "Acme AI", &setup(None)).view();
        assert_eq!(none.rows.len(), 2);
        assert_eq!(none.title, "Claude Code is connected to Acme AI");
    }

    #[test]
    fn the_end_names_the_apps_that_are_connected_and_those_that_wait_for_a_sign_in() {
        assert_eq!(
            connect_end("Acme AI", &["Codex", "Cursor"], &["Claude Code"]),
            "Codex and Cursor are connected to Acme AI. Claude Code is set up. Sign-in needed: use Sign in to the MCP gateway in the menu."
        );
        let end = End::connect("Acme AI", &["Codex", "Cursor"], &["Claude Code"]);
        assert!(end.failed);
        assert_eq!(
            end.text,
            connect_end("Acme AI", &["Codex", "Cursor"], &["Claude Code"])
        );
    }

    #[test]
    fn cancel_while_it_runs_details_and_close_at_the_end() {
        let mut status = RunStatus::connect(Some(CLAUDE), "Archestra");
        assert_eq!(status.view().buttons(), [Button::Cancel]);
        let mut disconnect = RunStatus::disconnect(CLAUDE, "Archestra");
        assert_eq!(disconnect.view().buttons(), [Button::Cancel]);
        // After Cancel the run puts back what it did: no second Cancel.
        disconnect.cancel_requested();
        assert_eq!(disconnect.view().buttons(), [Button::Close]);
        status.apply("a line");
        status.finish(End::connect("Archestra", &["Claude Code"], &[]), false);
        assert_eq!(status.view().buttons(), [Button::Details, Button::Close]);
        let setup = RunStatus::setup(CLAUDE, "Archestra", &setup(None));
        assert_eq!(setup.view().buttons(), [Button::Close]);
        assert_eq!(
            [
                Button::CopyAddress,
                Button::Cancel,
                Button::Details,
                Button::Close
            ]
            .map(Button::label),
            ["Copy address", "Cancel", "Details", "Close"]
        );
    }

    #[test]
    fn one_status_for_each_app_and_its_window() {
        let board = Board::default();
        assert!(board.get("claude-code").is_none());
        let first = board.put("claude-code", RunStatus::connect(Some(CLAUDE), "Archestra"));
        first.set_shown(true);
        assert!(board.running("claude-code").is_some());
        first.update(|status| {
            status.finish(End::connect("Archestra", &["Claude Code"], &[]), false);
        });
        assert!(board.running("claude-code").is_none());
        // The next run of the app shows in the same window.
        let second = board.put("claude-code", RunStatus::disconnect(CLAUDE, "Archestra"));
        assert!(Arc::ptr_eq(&first, &second));
        assert!(second.is_shown());
        assert_eq!(second.status().kind(), Kind::Disconnect);
        assert!(board.get(NO_APP).is_none());
    }
}
