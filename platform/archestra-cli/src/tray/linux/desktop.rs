//! What the tray icon on Linux shows besides its menu, and what a link
//! shows on a desktop with no tray: the notifications of the desktop
//! (`org.freedesktop.Notifications`), and the dialogs of the desktop's own
//! helper (`zenity` or `kdialog`). No window is this program's: the desktop
//! draws all of it, in its own theme and at its own scale.
//!
//! - The end of a run is a notification.
//! - The steps that a person must act on (the approval in the browser with
//!   its code, the sign-in to the MCP gateway) are a notification that
//!   stays until the step is done. The menu of the app lists every step.

use std::collections::HashMap;
use std::ffi::OsString;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tracing::{info, warn};
use zbus::{Connection, OwnedVariant, Structure};

use super::super::actions::sessions::{Confirmed, ReviewWindow};
use super::super::actions::{
    self, AtLogin, Desktop, FileQuestion, ListQuestion, Notice, Runs, Seams, TextQuestion,
};
use super::super::brand;
use super::super::child::ChildProgram;
use super::super::freedesktop::{self, Helper, Pixmap};
use super::super::product;
use super::super::status::Tracked;
use super::{PIXMAPS, in_a_desktop, review_dialogs};
use crate::connect::SystemRunner;
use crate::connect::paths::Environment;

const NOTIFICATIONS: &str = "org.freedesktop.Notifications";
const NOTIFICATIONS_PATH: &str = "/org/freedesktop/Notifications";
/// How long a call on the session bus may take.
const CALL_WAIT: Duration = Duration::from_secs(5);
/// The urgency of a notification: it goes after a while.
const NORMAL: u8 = 1;
/// It stays until it is closed: a step that waits for the person.
const CRITICAL: u8 = 2;
/// How long the tray icon waits before it asks again for a notification
/// server that did not answer: at login it can come after the icon.
const ASK_AGAIN: Duration = Duration::from_secs(10);

/// One notification.
struct Note<'a> {
    /// The name of the program, which the desktop shows with it.
    app: &'a str,
    summary: &'a str,
    body: &'a str,
    /// The name of an icon of the theme. Empty: none.
    icon: &'a str,
    image: Option<&'a Pixmap>,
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
    /// The server reads markup in the body: `<`, `>` and `&` are escaped.
    markup: bool,
}

impl Notifier {
    /// The notifications of the server that answers on `conn`, which runs
    /// on the runtime of this task. `None`: the server does not answer.
    async fn connect(conn: &Connection) -> Option<Self> {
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
        Some(Self {
            conn: conn.clone(),
            handle: tokio::runtime::Handle::current(),
            _runtime: None,
            markup: capabilities.iter().any(|name| name == "body-markup"),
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
            Self::connect(&conn).await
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
        let actions: Vec<&str> = Vec::new();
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
    /// theme for one that failed.
    fn notice(&self, product: &str, notice: &Notice, logo: Option<&Pixmap>) -> Option<u32> {
        self.send(&Note {
            app: product,
            summary: product,
            body: &notice.text,
            icon: if notice.failed { "dialog-warning" } else { "" },
            image: if notice.failed { None } else { logo },
            urgency: NORMAL,
            replaces: 0,
        })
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
        let notifier = Notifier::connect(conn).await;
        Self {
            home: home.to_owned(),
            helper,
            notifier: Mutex::new(notifier.map(Arc::new)),
            source: Some(Source {
                conn: conn.clone(),
                handle: tokio::runtime::Handle::current(),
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
                *notifier = source
                    .handle
                    .block_on(Notifier::connect(&source.conn))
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

    /// Something can show the run: the helper, or notifications.
    fn can_show(&self) -> bool {
        self.helper.is_some() || self.notifier().is_some()
    }

    /// Shows the notification of the step that `tracked` waits for, in the
    /// place of the one before; takes it away once nothing waits.
    fn prompt(&self, tracked: &Tracked) {
        let Some(notifier) = self.notifier() else {
            return;
        };
        let status = tracked.status();
        // Its summary is the title of the step, its text the body with the
        // code in its sentence.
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
}

impl Desktop for Screen {
    fn tell(&self, text: &str) {
        let title = product(&self.home);
        if let Some(helper) = self.helper
            && run_helper(helper, &helper.message(&title, text)).is_some()
        {
            return;
        }
        self.notify(Notice::plain(text.to_owned()));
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
            std::thread::spawn(move || {
                run_helper(helper, &helper.message(&title, &notice.text));
            });
        }
    }

    fn open(&self, url: &str) -> bool {
        crate::bridge::open_url::open_url(url)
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
/// would, with its choices in dialogs of the helper, and the steps and the
/// end in notifications. `false`: nothing on this desktop can show the run.
pub(in crate::tray) fn follow_here(home: &Path, link: &str) -> bool {
    let screen = Screen::of_run(home);
    if !screen.can_show() {
        info!("nothing on this desktop can show the run");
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
    true
}

/// A terminal window with `archestra link --from-os <link>`: where nothing
/// else can show the run, it runs there. `false`: no terminal was found.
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
/// helper, else a notification.
pub(in crate::tray) fn tell(home: &Path, product: &str, text: &str) {
    let screen = Screen::of_run(home);
    if let Some(helper) = screen.helper
        && run_helper(helper, &helper.message(product, text)).is_some()
    {
        return;
    }
    let shown = screen.notifier().and_then(|notifier| {
        notifier.notice(
            product,
            &Notice::plain(text.to_owned()),
            screen.logo().as_ref(),
        )
    });
    if shown.is_none() {
        warn!(text, "nothing on this desktop can show the end of the run");
    }
}
