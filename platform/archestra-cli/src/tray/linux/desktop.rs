//! What the tray icon on Linux shows besides its menu, and what a link
//! shows on a desktop with no tray: the notifications of the desktop
//! (`org.freedesktop.Notifications`), with buttons for a question and for
//! the details of a run, and the dialogs of the desktop's own helper
//! (`zenity` or `kdialog`). No window is this program's: the desktop draws
//! all of it, in its own theme and at its own scale.
//!
//! - A question is a dialog of the helper; with no helper, a notification
//!   with its two buttons.
//! - The end of a run is a notification; one that failed has Details,
//!   which shows the lines of the run in a text box of the helper.
//! - The steps that a person must act on (the approval in the browser with
//!   its code, the sign-in to the MCP gateway) are a notification that
//!   stays until the step is done. The menu of the app lists every step.

use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::{Command, Stdio};
use std::sync::{Arc, Condvar, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tracing::{info, warn};
use zbus::export::futures_core::Stream;
use zbus::{Connection, MatchRule, MessageStream, OwnedVariant, Structure};

use super::super::actions::sessions::{Confirmed, ReviewWindow};
use super::super::actions::{
    self, AtLogin, Desktop, FileQuestion, ListQuestion, Notice, Question, Runs, Seams, TextQuestion,
};
use super::super::brand;
use super::super::child::ChildProgram;
use super::super::freedesktop::{self, Helper, Pixmap};
use super::super::status::Tracked;
use super::super::{instance, product};
use super::{PIXMAPS, in_a_desktop, review_dialogs};
use crate::connect::SystemRunner;
use crate::connect::paths::Environment;
use crate::layout;

const NOTIFICATIONS: &str = "org.freedesktop.Notifications";
const NOTIFICATIONS_PATH: &str = "/org/freedesktop/Notifications";
/// How long a call on the session bus may take.
const CALL_WAIT: Duration = Duration::from_secs(5);
/// How long a question in a notification waits for its answer.
const QUESTION_WAIT: Duration = Duration::from_secs(10 * 60);
/// How long a run with no tray icon stays for the Details of its end.
const DETAILS_WAIT: Duration = Duration::from_secs(10 * 60);
/// The urgency of a notification: it goes after a while.
const NORMAL: u8 = 1;
/// It stays until it is answered or closed: a question, and a step that
/// waits for the person.
const CRITICAL: u8 = 2;
/// The file of the details that the helper shows, in the tray folder.
const DETAILS_FILE: &str = "details.txt";
/// The answers kept for notifications that nobody waits for yet.
const KEPT_ANSWERS: usize = 64;
/// The notifications whose details are kept for their button.
const KEPT_DETAILS: usize = 16;
/// How long the tray icon waits before it asks again for a notification
/// server that did not answer: at login it can come after the icon.
const ASK_AGAIN: Duration = Duration::from_secs(10);

/// What a person did with a notification.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Answer {
    /// A button, by its key.
    Action(String),
    /// Closed, by the person, by its time, or by the program.
    Closed,
}

/// The text of a notification and the lines of its run, for Details.
type Details = (String, Vec<String>);

/// The answers to the notifications, from the signals of the server.
#[derive(Default)]
struct Answers {
    seen: Mutex<VecDeque<(u32, Answer)>>,
    came: Condvar,
    /// The details of each notification with Details, by its id.
    details: Mutex<VecDeque<(u32, Details)>>,
}

/// What a click on Details does, in the tray icon.
type OnDetails = Arc<dyn Fn(String, Vec<String>) + Send + Sync>;

/// One notification.
struct Note<'a> {
    /// The name of the program, which the desktop shows with it.
    app: &'a str,
    summary: &'a str,
    body: &'a str,
    /// The name of an icon of the theme. Empty: none.
    icon: &'a str,
    image: Option<&'a Pixmap>,
    /// The buttons: their key and their text.
    actions: &'a [(&'a str, &'a str)],
    urgency: u8,
    /// The notification that this one takes the place of. 0: none.
    replaces: u32,
}

/// The notifications of the desktop, on the session bus.
pub(super) struct Notifier {
    conn: Connection,
    handle: tokio::runtime::Handle,
    /// A runtime of its own, for a run with no tray icon.
    _runtime: Option<tokio::runtime::Runtime>,
    /// The server shows buttons.
    actions: bool,
    /// The server reads markup in the body: `<`, `>` and `&` are escaped.
    markup: bool,
    answers: Arc<Answers>,
}

impl Notifier {
    /// The notifications of the server that answers on `conn`, which runs
    /// on the runtime of this task. `on_details`: what a click on Details
    /// does while this one is there. `None`: the server does not answer.
    async fn connect(conn: &Connection, on_details: Option<OnDetails>) -> Option<Self> {
        let capabilities: Vec<String> = timed(async {
            conn.call_method(
                Some(NOTIFICATIONS),
                NOTIFICATIONS_PATH,
                Some(NOTIFICATIONS),
                "GetCapabilities",
                &(),
            )
            .await?
            .body()
            .deserialize()
        })
        .await
        .inspect_err(|error| info!(%error, "the desktop shows no notifications"))
        .ok()?;
        let rule = MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface(NOTIFICATIONS)
            .path(NOTIFICATIONS_PATH)
            .build()
            .ok()?;
        let stream = MessageStream::for_match_rule(rule, conn, None)
            .await
            .inspect_err(|error| warn!(%error, "the answers to notifications cannot be read"))
            .ok()?;
        let answers = Arc::new(Answers::default());
        tokio::spawn(listen(stream, Arc::clone(&answers), on_details));
        Some(Self {
            conn: conn.clone(),
            handle: tokio::runtime::Handle::current(),
            _runtime: None,
            actions: capabilities.iter().any(|name| name == "actions"),
            markup: capabilities.iter().any(|name| name == "body-markup"),
            answers,
        })
    }

    /// The notifications of a run with no tray icon: a connection and a
    /// runtime of their own.
    fn of_run() -> Option<Self> {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()
            .ok()?;
        let notifier = runtime.block_on(async {
            let conn = timed(Connection::session())
                .await
                .inspect_err(|error| info!(%error, "no session bus"))
                .ok()?;
            Self::connect(&conn, None).await
        })?;
        Some(Self {
            _runtime: Some(runtime),
            ..notifier
        })
    }

    /// Shows a notification. `None`: it did not show. It blocks: never on a
    /// thread of the runtime.
    fn send(&self, note: &Note<'_>) -> Option<u32> {
        let body = if self.markup {
            escape(note.body)
        } else {
            note.body.to_owned()
        };
        let actions: Vec<&str> = if self.actions {
            note.actions
                .iter()
                .flat_map(|(key, text)| [*key, *text])
                .collect()
        } else {
            Vec::new()
        };
        let mut hints: HashMap<&str, OwnedVariant> = HashMap::new();
        hints.insert("urgency", OwnedVariant::from(note.urgency));
        if let Some(image) = note.image {
            let data = (
                image.size,
                image.size,
                image.size * 4,
                true,
                8,
                4,
                image.rgba(),
            );
            if let Ok(data) = OwnedVariant::try_from(Structure::from(data)) {
                hints.insert("image-data", data);
            }
        }
        let body = (
            note.app,
            note.replaces,
            note.icon,
            note.summary,
            body.as_str(),
            actions,
            hints,
            -1i32,
        );
        self.call(async {
            self.conn
                .call_method(
                    Some(NOTIFICATIONS),
                    NOTIFICATIONS_PATH,
                    Some(NOTIFICATIONS),
                    "Notify",
                    &body,
                )
                .await?
                .body()
                .deserialize::<u32>()
        })
    }

    fn close(&self, id: u32) {
        self.call(async {
            self.conn
                .call_method(
                    Some(NOTIFICATIONS),
                    NOTIFICATIONS_PATH,
                    Some(NOTIFICATIONS),
                    "CloseNotification",
                    &(id,),
                )
                .await
                .map(drop)
        });
    }

    /// The end of a run, or a warning: the logo, or the warning icon of the
    /// theme for one that failed. Its lines go behind a click on it, and
    /// behind a Details button when it failed.
    fn notice(&self, product: &str, notice: &Notice, logo: Option<&Pixmap>) -> Option<u32> {
        let details = self.actions && !notice.details.is_empty();
        let mut actions = Vec::new();
        if details {
            actions.push(("default", "Details"));
            if notice.failed {
                actions.push(("details", "Details"));
            }
        }
        let id = self.send(&Note {
            app: product,
            summary: product,
            body: &notice.text,
            icon: if notice.failed { "dialog-warning" } else { "" },
            image: if notice.failed { None } else { logo },
            actions: &actions,
            urgency: NORMAL,
            replaces: 0,
        })?;
        if details {
            let mut kept = lock(&self.answers.details);
            kept.push_back((id, (notice.text.clone(), notice.details.clone())));
            while kept.len() > KEPT_DETAILS {
                kept.pop_front();
            }
        }
        Some(id)
    }

    /// A question with two buttons. `None`: the server shows no buttons,
    /// or the notification did not show. No answer in time, or a close, is
    /// a no.
    fn ask(&self, product: &str, question: &Question) -> Option<bool> {
        if !self.actions {
            return None;
        }
        let id = self.send(&Note {
            app: product,
            summary: product,
            body: &question.text,
            icon: "dialog-question",
            image: None,
            actions: &[("yes", &question.yes), ("no", &question.no)],
            urgency: CRITICAL,
            replaces: 0,
        })?;
        let answer = self.wait(id, QUESTION_WAIT);
        if answer.is_none() {
            self.close(id);
        }
        Some(answer == Some(Answer::Action("yes".to_owned())))
    }

    /// The answer to the notification `id`. `None`: none came in time.
    fn wait(&self, id: u32, limit: Duration) -> Option<Answer> {
        let until = Instant::now() + limit;
        let mut seen = lock(&self.answers.seen);
        loop {
            if let Some(at) = seen.iter().position(|(of, _)| *of == id) {
                return seen.remove(at).map(|(_, answer)| answer);
            }
            let left = until.checked_duration_since(Instant::now())?;
            seen = self
                .answers
                .came
                .wait_timeout(seen, left)
                .unwrap_or_else(PoisonError::into_inner)
                .0;
        }
    }

    /// The notifications with Details that are still there.
    fn with_details(&self) -> Vec<(u32, Details)> {
        lock(&self.answers.details).iter().cloned().collect()
    }

    /// Runs a call on the runtime of the connection, from a thread that is
    /// not one of its own. `None`: it failed, or did not end in time.
    fn call<T>(&self, call: impl Future<Output = zbus::Result<T>>) -> Option<T> {
        self.handle
            .block_on(timed(call))
            .inspect_err(|error| warn!(%error, "a call to the notifications failed"))
            .ok()
    }
}

/// Reads the signals of the notification server: the button that a person
/// pressed, and the notifications that closed.
async fn listen(mut stream: MessageStream, answers: Arc<Answers>, on_details: Option<OnDetails>) {
    while let Some(message) = std::future::poll_fn(|cx| Pin::new(&mut stream).poll_next(cx)).await {
        let Ok(message) = message else {
            continue;
        };
        let header = message.header();
        let answer = match header.member().map(|member| member.as_str()) {
            Some("ActionInvoked") => message
                .body()
                .deserialize::<(u32, String)>()
                .ok()
                .map(|(id, key)| (id, Answer::Action(key))),
            Some("NotificationClosed") => message
                .body()
                .deserialize::<(u32, u32)>()
                .ok()
                .map(|(id, _reason)| (id, Answer::Closed)),
            _ => None,
        };
        let Some((id, answer)) = answer else {
            continue;
        };
        let wants_details =
            matches!(&answer, Answer::Action(key) if key == "details" || key == "default");
        let details = {
            let mut kept = lock(&answers.details);
            let at = kept.iter().position(|(of, _)| *of == id);
            match (&answer, at) {
                (Answer::Closed, Some(at)) => {
                    kept.remove(at);
                    None
                }
                (_, Some(at)) if wants_details => kept.get(at).map(|(_, details)| details.clone()),
                _ => None,
            }
        };
        if let (Some(on_details), Some((text, lines))) = (&on_details, details) {
            on_details(text, lines);
        }
        let mut seen = lock(&answers.seen);
        seen.push_back((id, answer));
        while seen.len() > KEPT_ANSWERS {
            seen.pop_front();
        }
        answers.came.notify_all();
    }
}

/// What the desktop shows for the tray icon, or for a run with no tray
/// icon: the dialogs of its helper and its notifications. Each worker of
/// the tray icon uses it as its [`Desktop`].
pub(super) struct Screen {
    home: PathBuf,
    helper: Option<Helper>,
    /// The notifications, once the server answered.
    notifier: Mutex<Option<Arc<Notifier>>>,
    /// Where the tray icon asks for them again. None: a run with no tray
    /// icon, which asks once.
    source: Option<Source>,
    /// The notification of the step that each run waits for, by the key of
    /// the run: its text and its id.
    prompts: Mutex<HashMap<String, (String, u32)>>,
    /// The state of a run changed: the tray icon draws its menu again.
    on_change: Option<Box<dyn Fn() + Send + Sync>>,
}

/// The connection and the runtime of the tray icon, on which it asks for
/// the notifications again.
struct Source {
    conn: Connection,
    handle: tokio::runtime::Handle,
    on_details: OnDetails,
    /// When it asked last.
    asked: Mutex<Instant>,
}

impl Screen {
    /// The icon of the current deployment at its largest size, for the
    /// image of a notification of a run that went well.
    fn logo(&self) -> Option<Pixmap> {
        icon_pixmaps(&self.home)
            .into_iter()
            .max_by_key(|image| image.size)
    }

    /// The screen of the tray icon, on its connection and its runtime.
    pub(super) async fn of_tray(
        home: &Path,
        conn: &Connection,
        on_change: Box<dyn Fn() + Send + Sync>,
    ) -> Self {
        let helper = find_helper();
        let details_home = home.to_owned();
        let on_details: OnDetails = Arc::new(move |text, lines| {
            let home = details_home.clone();
            std::thread::spawn(move || show_details(helper, &home, &text, &lines));
        });
        let notifier = Notifier::connect(conn, Some(Arc::clone(&on_details))).await;
        Self {
            home: home.to_owned(),
            helper,
            notifier: Mutex::new(notifier.map(Arc::new)),
            source: Some(Source {
                conn: conn.clone(),
                handle: tokio::runtime::Handle::current(),
                on_details,
                asked: Mutex::new(Instant::now()),
            }),
            prompts: Mutex::default(),
            on_change: Some(on_change),
        }
    }

    /// The screen of a run with no tray icon.
    fn of_run(home: &Path) -> Self {
        Self {
            home: home.to_owned(),
            helper: find_helper(),
            notifier: Mutex::new(
                in_a_desktop()
                    .then(Notifier::of_run)
                    .flatten()
                    .map(Arc::new),
            ),
            source: None,
            prompts: Mutex::default(),
            on_change: None,
        }
    }

    /// The notifications of the desktop. Until the server answers, the
    /// tray icon asks for it again now and then. It blocks: never on a
    /// thread of the runtime.
    fn notifier(&self) -> Option<Arc<Notifier>> {
        let mut notifier = lock(&self.notifier);
        if notifier.is_none()
            && let Some(source) = &self.source
        {
            let mut asked = lock(&source.asked);
            if asked.elapsed() >= ASK_AGAIN {
                *asked = Instant::now();
                let on_details = Some(Arc::clone(&source.on_details));
                *notifier = source
                    .handle
                    .block_on(Notifier::connect(&source.conn, on_details))
                    .map(Arc::new);
            }
        }
        notifier.clone()
    }

    /// The desktop has a helper for dialogs: the review of the sessions
    /// needs it.
    pub(super) fn has_helper(&self) -> bool {
        self.helper.is_some()
    }

    /// Something can ask a question: the helper, or notifications with
    /// buttons.
    fn can_ask(&self) -> bool {
        self.helper.is_some() || self.notifier().is_some_and(|notifier| notifier.actions)
    }

    /// Shows the notification of the step that `tracked` waits for, in the
    /// place of the one before; takes it away once nothing waits.
    fn prompt(&self, tracked: &Tracked) {
        let Some(notifier) = self.notifier() else {
            return;
        };
        let status = tracked.status();
        // Its summary is the title of the window, its text the body with
        // the code in its sentence.
        let wanted = status
            .prompt()
            .map(|prompt| (format!("{}\n{}", prompt.title, prompt.body), prompt));
        let mut prompts = lock(&self.prompts);
        let shown = prompts.get(tracked.key()).cloned();
        match (wanted, shown) {
            (Some((text, _)), Some((was, _))) if text == was => {}
            (Some((text, prompt)), shown) => {
                let sent = notifier.send(&Note {
                    app: status.product(),
                    summary: &prompt.title,
                    body: &prompt.body,
                    icon: "",
                    image: self.logo().as_ref(),
                    actions: &[],
                    urgency: CRITICAL,
                    replaces: shown.map_or(0, |(_, id)| id),
                });
                match sent {
                    Some(id) => {
                        prompts.insert(tracked.key().to_owned(), (text, id));
                    }
                    None => {
                        prompts.remove(tracked.key());
                    }
                }
            }
            (None, Some((_, id))) => {
                prompts.remove(tracked.key());
                notifier.close(id);
            }
            (None, None) => {}
        }
    }

    /// The answer of a dialog of the helper. `asked` is `None` where no
    /// helper showed it: a notification then says `otherwise`.
    fn answer_or(&self, asked: Option<Option<String>>, otherwise: &str) -> Option<String> {
        asked.unwrap_or_else(|| {
            self.notify(Notice::plain(otherwise.to_owned()));
            None
        })
    }

    /// A run with no tray icon stays for the Details of its end, until the
    /// person used or closed it, or for a while.
    fn linger(&self) {
        let Some(notifier) = self.notifier() else {
            return;
        };
        let until = Instant::now() + DETAILS_WAIT;
        for (id, (text, lines)) in notifier.with_details() {
            let left = until.saturating_duration_since(Instant::now());
            if let Some(Answer::Action(key)) = notifier.wait(id, left)
                && (key == "details" || key == "default")
            {
                show_details(self.helper, &self.home, &text, &lines);
            }
        }
    }
}

impl Desktop for Screen {
    fn ask(&self, question: &Question) -> bool {
        let title = product(&self.home);
        if let Some(helper) = self.helper
            && let Some(yes) = run_helper(
                helper,
                &helper.question(&title, &question.text, &question.yes, &question.no),
            )
        {
            return yes;
        }
        if let Some(notifier) = self.notifier()
            && let Some(yes) = notifier.ask(&title, question)
        {
            return yes;
        }
        warn!(text = %question.text, "nothing can show the question: the answer is no");
        false
    }

    fn tell(&self, text: &str) {
        let title = product(&self.home);
        if let Some(helper) = self.helper
            && run_helper(helper, &helper.message(&title, text)).is_some()
        {
            return;
        }
        self.notify(Notice {
            text: text.to_owned(),
            details: Vec::new(),
            failed: false,
        });
    }

    /// A dialog of the helper with one field, under its note and its
    /// label. With no helper, a
    /// notification names the command that does the same.
    fn ask_text(&self, question: &TextQuestion) -> Option<String> {
        let asked = self.helper.and_then(|helper| {
            let arguments = helper.entry(
                &question.title,
                &question.text_over_field(),
                &question.text,
                &question.yes,
                &question.no,
            );
            read_helper(helper, &arguments)
        });
        self.answer_or(asked, &question.otherwise)
    }

    /// The file dialog of the desktop, through the helper, opened in the
    /// Downloads folder. With no helper, a notification names the command
    /// that does the same.
    fn choose_file(&self, question: &FileQuestion) -> Option<PathBuf> {
        let asked = self.helper.and_then(|helper| {
            let folder = downloads_folder(&self.home);
            let arguments = helper.file(&question.title, &folder, &question.filters);
            read_helper(helper, &arguments)
        });
        self.answer_or(asked, &question.otherwise)
            .map(PathBuf::from)
    }

    /// A list of the helper. With no helper, a notification names the
    /// command that does the same.
    fn choose(&self, question: &ListQuestion) -> Option<usize> {
        let asked = self.helper.and_then(|helper| {
            let arguments = helper.list(
                &question.title,
                &question.text,
                &question.rows,
                &question.yes,
                &question.no,
            );
            read_helper(helper, &arguments)
        });
        self.answer_or(asked, &question.otherwise)
            .and_then(|place| place.trim().parse().ok())
            .filter(|place| *place < question.rows.len())
    }

    fn notify(&self, notice: Notice) {
        // In the log too: a notification that was missed can be read there.
        info!(text = %notice.text, failed = notice.failed, "a notification");
        let title = product(&self.home);
        if let Some(notifier) = self.notifier()
            && notifier
                .notice(&title, &notice, self.logo().as_ref())
                .is_some()
        {
            return;
        }
        // No notifications on this desktop: a dialog of the helper, which
        // does not hold the run up.
        if let Some(helper) = self.helper {
            let home = self.home.clone();
            std::thread::spawn(move || {
                tell_with(helper, &home, &title, &notice.text, &notice.details);
            });
        }
    }

    fn open(&self, url: &str) -> bool {
        crate::bridge::open_url::open_url(url)
    }

    /// "Show status…": the steps of the run as they are now, in a dialog of
    /// the helper, with Details at the end of a run; with no helper, in a
    /// notification. The menu of the app shows them while the run goes on.
    fn show_status(&self, tracked: &Arc<Tracked>) {
        let status = tracked.status();
        let view = status.view();
        let text = freedesktop::status_text(&view);
        let title = product(&self.home);
        match self.helper {
            Some(helper) => {
                let lines = if !view.running && view.has_details {
                    status.lines().to_vec()
                } else {
                    Vec::new()
                };
                let home = self.home.clone();
                std::thread::spawn(move || tell_with(helper, &home, &title, &text, &lines));
            }
            None => {
                if let Some(notifier) = self.notifier() {
                    notifier.send(&Note {
                        app: &title,
                        // The title is the summary: the text goes on from
                        // the line after it.
                        summary: &view.title,
                        body: text
                            .split_once('\n')
                            .map_or("", |(_, rest)| rest.trim_start()),
                        icon: "",
                        image: self.logo().as_ref(),
                        actions: &[],
                        urgency: NORMAL,
                        replaces: 0,
                    });
                }
            }
        }
    }

    fn status_changed(&self, tracked: &Arc<Tracked>) {
        self.prompt(tracked);
        if let Some(on_change) = &self.on_change {
            on_change();
        }
    }

    /// No window opens: the menu of the app shows the steps, and a
    /// notification the one that waits for the person.
    fn run_started(&self, tracked: &Arc<Tracked>) {
        self.status_changed(tracked);
    }

    /// The review of the sessions in the dialogs of the helper; this worker
    /// waits for the person to confirm it. With no helper there is none:
    /// the menu has no "Dreamer upload" then.
    fn review_sessions(&self, window: ReviewWindow) -> Option<Confirmed> {
        review_dialogs::open(self.helper?, &self.home, window)
    }
}

/// A text in a dialog of the helper; with `details`, Details and Close, and
/// Details shows the lines.
fn tell_with(helper: Helper, home: &Path, title: &str, text: &str, details: &[String]) {
    if details.is_empty() {
        run_helper(helper, &helper.message(title, text));
    } else if run_helper(helper, &helper.question(title, text, "Details", "Close")) == Some(true) {
        show_details(Some(helper), home, text, details);
    }
}

/// The lines of a run in a text box of the helper, where the person selects
/// and copies them; with no helper, the file in the program that opens
/// text files.
fn show_details(helper: Option<Helper>, home: &Path, text: &str, lines: &[String]) {
    let folder = layout::tray_dir(home);
    let file = folder.join(DETAILS_FILE);
    let written = instance::make_folder(&folder)
        .and_then(|()| std::fs::write(&file, format!("{text}\n\n{}\n", lines.join("\n"))));
    if let Err(error) = written {
        warn!(%error, "the details cannot be written");
        return;
    }
    let title = product(home);
    let shown =
        helper.is_some_and(|helper| run_helper(helper, &helper.text_file(&title, &file)).is_some());
    if !shown && !crate::bridge::open_url::open_url(&file.display().to_string()) {
        warn!(file = %file.display(), "the details cannot be shown");
    }
}

/// The command of the helper, in a locale that reads UTF-8.
pub(super) fn helper_command(helper: Helper) -> Command {
    let mut command = Command::new(helper.program());
    let locale = ["LC_ALL", "LC_CTYPE", "LANG"].map(|name| std::env::var(name).ok());
    if let Some(locale) = freedesktop::helper_locale(locale.each_ref().map(Option::as_deref)) {
        command.env("LC_ALL", locale);
    }
    command
}

/// Runs the helper with `arguments` and waits. `Some(true)`: the first
/// button (or OK); `Some(false)`: the second, or the dialog was closed.
/// `None`: it did not run.
fn run_helper(helper: Helper, arguments: &[String]) -> Option<bool> {
    let status = helper_command(helper)
        .args(arguments)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .inspect_err(|error| warn!(%error, helper = helper.program(), "the dialog did not open"))
        .ok()?;
    match status.code() {
        Some(0) => Some(true),
        Some(1) => Some(false),
        code => {
            warn!(?code, helper = helper.program(), "the dialog did not open");
            None
        }
    }
}

/// Runs the helper with `arguments` and waits for the text or the file
/// that the person gives. `Some(Some(answer))`: the first button, with what
/// the helper printed; `Some(None)`: the second, or the dialog was closed.
/// `None`: it did not run.
fn read_helper(helper: Helper, arguments: &[String]) -> Option<Option<String>> {
    let output = helper_command(helper)
        .args(arguments)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .inspect_err(|error| warn!(%error, helper = helper.program(), "the dialog did not open"))
        .ok()?;
    match output.status.code() {
        Some(0) => Some(freedesktop::helper_answer(&String::from_utf8_lossy(
            &output.stdout,
        ))),
        Some(1) => Some(None),
        code => {
            warn!(?code, helper = helper.program(), "the dialog did not open");
            None
        }
    }
}

/// The Downloads folder as the desktop names it (`xdg-user-dir DOWNLOAD`),
/// else `~/Downloads`; the home folder where neither is there.
fn downloads_folder(home: &Path) -> PathBuf {
    let said = Command::new("xdg-user-dir")
        .arg("DOWNLOAD")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .map(|output| String::from_utf8_lossy(&output.stdout).into_owned());
    let folder = freedesktop::downloads_folder(home, said.as_deref());
    if folder.is_dir() {
        folder
    } else {
        home.to_owned()
    }
}

/// The helper of this desktop, when it has one and a screen.
fn find_helper() -> Option<Helper> {
    if !in_a_desktop() {
        return None;
    }
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").ok();
    freedesktop::helpers(desktop.as_deref())
        .into_iter()
        .find(|helper| on_path(helper.program()).is_some())
}

/// A program on `PATH` that this user can run.
fn on_path(program: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path)
        .map(|folder| folder.join(program))
        .find(|file| {
            file.metadata()
                .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
        })
}

/// The images of the icon of the current deployment of `home`, in each
/// size that a panel asks for: those of its stored icon, else the logo of
/// the program.
pub(super) fn icon_pixmaps(home: &Path) -> Vec<Pixmap> {
    brand::follow(home);
    let brand = brand::current();
    let stored = brand
        .icon
        .as_ref()
        .map(|(_, ico)| freedesktop::ico_pixmaps(ico))
        .filter(|images| !images.is_empty());
    stored.unwrap_or_else(|| freedesktop::pixmaps(PIXMAPS).unwrap_or_default())
}

/// The body of a notification for a server that reads markup.
fn escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

async fn timed<T>(call: impl Future<Output = zbus::Result<T>>) -> zbus::Result<T> {
    tokio::time::timeout(CALL_WAIT, call)
        .await
        .unwrap_or_else(|_| {
            Err(zbus::Error::InputOutput(Arc::new(
                std::io::ErrorKind::TimedOut.into(),
            )))
        })
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

/// No start at login: a run with no tray icon has none to change.
struct NoLogin;

impl AtLogin for NoLogin {
    fn is_on(&self) -> bool {
        false
    }

    fn set(&self, _on: bool) -> Result<(), String> {
        Err("there is no tray icon".to_owned())
    }
}

/// A link on a desktop with no tray: this run follows it as the tray icon
/// would, with the questions in dialogs of the helper or in notifications
/// with buttons, and the steps and the end in notifications. `false`:
/// nothing on this desktop can ask a question.
pub(in crate::tray) fn follow_here(home: &Path, link: &str) -> bool {
    let screen = Screen::of_run(home);
    if !screen.can_ask() {
        info!("nothing on this desktop can ask a question");
        return false;
    }
    let program = match std::env::current_exe() {
        Ok(program) => ChildProgram::new(program),
        Err(error) => {
            warn!(%error, "the program cannot find itself");
            return false;
        }
    };
    info!("this desktop has no tray: the run follows the link with the dialogs of the desktop");
    let env = Environment::of_this_process(home);
    let runs = Runs::default();
    let seams = Seams {
        env: &env,
        runner: &SystemRunner,
        program: &program,
        desktop: &screen,
        at_login: &NoLogin,
        runs: &runs,
    };
    actions::follow_link(link, &seams);
    screen.linger();
    true
}

/// A terminal window with `archestra link --from-os <link>`: where nothing
/// else can ask, the run asks there. `false`: no terminal was found.
pub(in crate::tray) fn open_terminal(link: &str) -> bool {
    if !in_a_desktop() {
        return false;
    }
    let Ok(program) = std::env::current_exe() else {
        return false;
    };
    for (terminal, before) in freedesktop::TERMINALS {
        let Some(path) = on_path(terminal) else {
            continue;
        };
        let mut arguments: Vec<OsString> = before.iter().map(OsString::from).collect();
        arguments.extend([
            program.clone().into_os_string(),
            "link".into(),
            "--from-os".into(),
            link.into(),
        ]);
        match crate::bridge::autostart::spawn_detached(&path, &arguments) {
            Ok(_) => {
                info!(terminal, "a terminal window opened for the link");
                return true;
            }
            Err(error) => warn!(%error, terminal, "the terminal did not start"),
        }
    }
    false
}

/// The end of a run that has no terminal and no tray icon: a dialog of the
/// helper (Details shows the lines), else a notification.
pub(in crate::tray) fn tell(home: &Path, product: &str, text: &str, details: &[String]) {
    let screen = Screen::of_run(home);
    if let Some(helper) = screen.helper {
        tell_with(helper, home, product, text, details);
        return;
    }
    let notice = Notice {
        text: text.to_owned(),
        details: details.to_vec(),
        failed: !details.is_empty(),
    };
    match screen.notifier() {
        Some(notifier)
            if notifier
                .notice(product, &notice, screen.logo().as_ref())
                .is_some() =>
        {
            screen.linger();
        }
        _ => warn!(text, "nothing on this desktop can show the end of the run"),
    }
}
