//! What the tray icon on Linux shows besides its menu, and what a link
//! shows on a desktop with no tray: the dialogs of the desktop's own helper
//! (`zenity` or `kdialog`). No window is this program's: the desktop draws
//! all of it, in its own theme and at its own scale.
//!
//! The tray icon shows no notifications: a notice goes to the log
//! ([`actions::log_notice`]). The menu of an app lists every step of its
//! run, with the step that a person must act on (the approval in the
//! browser with its code, the sign-in to the MCP gateway). A link on a
//! desktop with no tray has no menu: that step and the end of the run show
//! in dialogs of the helper.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, PoisonError};

use tracing::{info, warn};

use super::super::actions::sessions::{Confirmed, UploadDialog};
use super::super::actions::{
    self, AtLogin, Desktop, FileQuestion, ListQuestion, Notice, Runs, Seams, TextQuestion,
};
use super::super::brand;
use super::super::child::ChildProgram;
use super::super::freedesktop::{self, Helper, Pixmap};
use super::super::product;
use super::super::status::Tracked;
use super::{PIXMAPS, in_a_desktop, upload_dialogs};
use crate::connect::SystemRunner;
use crate::connect::paths::Environment;

/// What the desktop shows for the tray icon, or for a run with no tray
/// icon: the dialogs of its helper. Each worker of the tray icon uses it as
/// its [`Desktop`].
pub(super) struct Screen {
    home: PathBuf,
    helper: Option<Helper>,
    /// The state of a run changed: the tray icon draws its menu again.
    /// `None`: a run with no tray icon, which has no menu.
    on_change: Option<Box<dyn Fn() + Send + Sync>>,
    /// With no tray icon: what a dialog of the helper last showed for each
    /// run, by its key, so each text shows once.
    shown: Mutex<HashMap<String, String>>,
    /// With no tray icon: the open dialog of the step that waits for the
    /// person, for each run. It closes when the run goes on, so an old code
    /// never stays beside the next step.
    prompts: Mutex<HashMap<String, std::process::Child>>,
}

impl Screen {
    /// The screen of the tray icon.
    pub(super) fn of_tray(home: &Path, on_change: Box<dyn Fn() + Send + Sync>) -> Self {
        Self {
            home: home.to_owned(),
            helper: find_helper(),
            on_change: Some(on_change),
            shown: Mutex::default(),
            prompts: Mutex::default(),
        }
    }

    /// The screen of a run with no tray icon.
    fn of_run(home: &Path) -> Self {
        Self {
            home: home.to_owned(),
            helper: find_helper(),
            on_change: None,
            shown: Mutex::default(),
            prompts: Mutex::default(),
        }
    }

    /// The desktop has a helper for dialogs: "Upload sessions" needs it.
    pub(super) fn has_helper(&self) -> bool {
        self.helper.is_some()
    }

    /// Something can show the run: the helper.
    fn can_show(&self) -> bool {
        self.helper.is_some()
    }

    /// The answer of a dialog of the helper. `asked` is `None` where no
    /// helper showed it: a notice in the log then says `otherwise`.
    fn answer_or(&self, asked: Option<Option<String>>, otherwise: &str) -> Option<String> {
        asked.unwrap_or_else(|| {
            self.notify(Notice::plain(otherwise.to_owned()));
            None
        })
    }
}

impl Screen {
    /// A run with no tray icon has no menu to show its steps: the step that
    /// waits for the person (the code to compare, the address to open, the
    /// sign-in) and the end of the run show in a dialog of the helper, once
    /// for each text. The dialog does not hold the run up. These are dialogs,
    /// not notifications.
    fn show_with_no_tray(&self, tracked: &Tracked) {
        let Some(helper) = self.helper else {
            return;
        };
        let status = tracked.status();
        let waits = status.prompt().is_some();
        let text = match status.prompt() {
            Some(prompt) => format!("{}\n{}", prompt.title, prompt.body),
            None => {
                let view = status.view();
                if view.running {
                    // Nothing waits for the person now: the dialog of the
                    // step that did closes.
                    self.close_prompt(tracked.key());
                    return;
                }
                match view.plain_body.or(view.body) {
                    Some(body) => format!("{}\n{body}", view.title),
                    None => view.title,
                }
            }
        };
        {
            let mut shown = self.shown.lock().unwrap_or_else(PoisonError::into_inner);
            if shown.get(tracked.key()) == Some(&text) {
                return;
            }
            shown.insert(tracked.key().to_owned(), text.clone());
        }
        let title = status.product().to_owned();
        // The key of a run of one app is its id. A run of no app of its own
        // has an empty key ([`NO_APP`]), others start with "(".
        let app = Some(tracked.key()).filter(|key| !key.is_empty() && !key.starts_with('('));
        let text = without_tray(&text, &title, app);
        // The step it showed is over: its dialog closes.
        self.close_prompt(tracked.key());
        let mut prompts = self.prompts.lock().unwrap_or_else(PoisonError::into_inner);
        // Started now, not on a thread: the run of a link ends the process
        // right after its last step, and the dialog must open before that.
        // Nothing waits for the person: the dialog of the end lives on
        // alone, the one of a waiting step until the run goes on.
        let started = helper_command(helper)
            .args(helper.message(&title, &text))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
        match started {
            Ok(child) if waits => {
                prompts.insert(tracked.key().to_owned(), child);
            }
            Ok(_) => {}
            Err(error) => warn!(%error, helper = helper.program(), "the dialog did not open"),
        }
    }
}

impl Screen {
    /// Closes the dialog of the waiting step of the run `key`, if one is
    /// open.
    fn close_prompt(&self, key: &str) {
        let before = self
            .prompts
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(key);
        if let Some(mut before) = before {
            let _ = before.kill();
            let _ = before.wait();
        }
    }
}

/// A text of the tray icon for a desktop with no tray: where it points to
/// the menu of the icon for a sign-in, it names the command instead.
fn without_tray(text: &str, product: &str, app: Option<&str>) -> String {
    use super::super::model::SIGN_IN_ITEM;
    let command = format!(
        "archestra connect {} --sign-in in a terminal",
        app.unwrap_or("<app>")
    );
    text.replace(
        &format!("use {SIGN_IN_ITEM} in the menu of the {product} icon"),
        &format!("run {command}"),
    )
    .replace(
        &format!(" with {SIGN_IN_ITEM} in the menu"),
        &format!(" by running {command}"),
    )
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
    /// label. With no helper, a notice in the log names the command that
    /// does the same.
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
    /// Downloads folder. With no helper, a notice in the log names the
    /// command that does the same.
    fn choose_file(&self, question: &FileQuestion) -> Option<PathBuf> {
        let asked = self.helper.and_then(|helper| {
            let folder = downloads_folder(&self.home);
            let arguments = helper.file(&question.title, &folder, &question.filters);
            read_helper(helper, &arguments)
        });
        self.answer_or(asked, &question.otherwise)
            .map(PathBuf::from)
    }

    /// A list of the helper. With no helper, a notice in the log names the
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
        actions::log_notice(&notice);
    }

    fn open(&self, url: &str) -> bool {
        crate::bridge::open_url::open_url(url)
    }

    fn status_changed(&self, tracked: &Arc<Tracked>) {
        match &self.on_change {
            Some(on_change) => on_change(),
            None => self.show_with_no_tray(tracked),
        }
    }

    /// No window opens: the menu of the app shows the steps, with the one
    /// that waits for the person.
    fn run_started(&self, tracked: &Arc<Tracked>) {
        self.status_changed(tracked);
    }

    /// "Upload sessions" in the dialogs of the helper; this worker waits
    /// until the person presses Upload or closes them. With no helper there
    /// are none: the menu has no "Upload sessions" then.
    fn upload_sessions(&self, dialog: UploadDialog) -> Option<Confirmed> {
        upload_dialogs::open(self.helper?, dialog)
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
/// would, with its choices, the step that waits for the person and its end
/// in dialogs of the helper. `false`: no helper on this desktop can show the
/// run.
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
/// helper, else a line in the log.
pub(in crate::tray) fn tell(home: &Path, product: &str, text: &str) {
    let screen = Screen::of_run(home);
    if let Some(helper) = screen.helper
        && run_helper(helper, &helper.message(product, text)).is_some()
    {
        return;
    }
    warn!(text, "nothing on this desktop can show the end of the run");
}

#[cfg(test)]
mod tests {
    use super::without_tray;

    /// A desktop with no tray has no menu: its dialogs name the command.
    #[test]
    fn a_dialog_with_no_tray_names_the_command_not_the_menu() {
        assert_eq!(
            without_tray(
                "It is set up. To sign it in, use Sign in to the MCP gateway in the menu of the Acme AI icon.",
                "Acme AI",
                Some("claude-code"),
            ),
            "It is set up. To sign it in, run archestra connect claude-code --sign-in in a terminal."
        );
        assert_eq!(
            without_tray(
                "Cancelled. Claude Code stays set up: try again with Sign in to the MCP gateway in the menu.",
                "Acme AI",
                None,
            ),
            "Cancelled. Claude Code stays set up: try again by running archestra connect <app> --sign-in in a terminal."
        );
    }
}
