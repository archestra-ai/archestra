//! "Upload sessions" on Linux: the dialog of every system
//! ([`crate::tray::upload_dialog`]) as dialogs of the desktop's helper
//! (`zenity` or `kdialog`), one after the other. No window is this
//! program's.
//!
//! 1. While the sessions are read, a dialog that pulses says so.
//! 2. How many sessions go, with Upload, "Leave some sessions out…" and
//!    Cancel.
//! 3. "Leave some sessions out…": the prompt for an agent, in a box to
//!    copy it from, then the skip list in a box to edit. Then the count
//!    again, with the skip list as the agent or the person left it.
//! 4. Upload: a progress dialog with Stop. Its close box closes it and the
//!    upload goes on; "Upload sessions" shows it again. The end shows in a
//!    dialog, with the lines of the upload in Details.
//!
//! `kdialog` has no progress dialog that this program can drive: the upload
//! goes on in the menu of the app, with a notification at its end.

use std::io::{Read, Write};
use std::process::{Child, ChildStdin, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::Duration;

use tracing::warn;

use super::desktop::{helper_command, tell_with};
use crate::sessions::Pending;
use crate::sessions::skip::SHOWN_PATH;
use crate::tray::actions::sessions::{Confirmed, UploadDialog};
use crate::tray::freedesktop::Helper;
use crate::tray::upload_dialog::{
    ASK_AGENT, CANCEL, CLOSE, Dialog, LEAVE_OUT, LOOKING, Opened, Phase, SKIP_LIST, STOP, Wake,
    kept_note, lock,
};

/// The width of a dialog, and the size of a box of text, in pixels.
const WIDTH: u32 = 560;
const TEXT_SIZE: (u32, u32) = (720, 480);
/// How often the dialog of the upload reads its progress.
const TICK: Duration = Duration::from_millis(500);
/// A read that takes longer than this shows a dialog that it runs.
const QUICK: Duration = Duration::from_millis(300);
/// What `kdialog` says as the upload starts: it has no dialog of its own.
const UPLOAD_ELSEWHERE: &str =
    "The menu shows how far it is, and a notification tells when it ends.";
/// How long a popup of `kdialog` stays.
const POPUP_SECONDS: &str = "6";

/// One dialog at a time: "Upload sessions" while it is open does nothing.
static OPEN: AtomicBool = AtomicBool::new(false);

type Load = Box<dyn FnOnce() -> Result<Pending, String> + Send>;

/// Opens the dialogs, and waits until the person presses Upload (the
/// dialog of the upload goes to the tray action) or closes them. `None`
/// also when they are open already, and when an upload runs: they show
/// it.
pub(super) fn open(helper: Helper, upload: UploadDialog) -> Option<Confirmed> {
    if OPEN.swap(true, Ordering::SeqCst) {
        return None;
    }
    let (send, receive) = mpsc::channel();
    std::thread::spawn(move || {
        let _open = Opening;
        let (wake, woken) = mpsc::channel();
        let wake: Wake = Arc::new(move || {
            let _ = wake.send(());
        });
        let dialogs = Dialogs {
            helper,
            title: upload.title.clone(),
        };
        let Opened { mut dialog, load } = Dialog::open(upload, Arc::clone(&wake));
        let confirmed = dialogs.choose(&mut dialog, load, &wake);
        let shows_upload = dialog.phase == Phase::Uploading;
        let _ = send.send(confirmed);
        if shows_upload {
            dialogs.upload(&mut dialog, &woken);
        } else {
            dialog.closed();
        }
    });
    receive.recv().ok().flatten()
}

/// The dialogs are open while it lives.
struct Opening;

impl Drop for Opening {
    fn drop(&mut self) {
        OPEN.store(false, Ordering::SeqCst);
    }
}

/// The button that the person pressed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Pressed {
    First,
    Second,
    /// The last button, or the close box.
    Dismissed,
}

struct Dialogs {
    helper: Helper,
    title: String,
}

impl Dialogs {
    /// The read of the sessions, then the count until the person presses
    /// Upload (`Some`) or closes it. An upload that runs as the dialog
    /// opens: `None`, and the dialog shows it after.
    fn choose(&self, dialog: &mut Dialog, load: Option<Load>, wake: &Wake) -> Option<Confirmed> {
        if let Some(load) = load {
            let read = self.while_it_runs(LOOKING, load)?;
            dialog.loaded(read);
        }
        loop {
            if let Phase::Failed(error) = &dialog.phase {
                self.message(error, true);
                return None;
            }
            if dialog.phase != Phase::Ready {
                return None;
            }
            // The person may come back from the agent that wrote it.
            dialog.reread_skip_list();
            let heading = dialog.heading();
            let buttons = dialog.buttons();
            let leave_out = format!("{LEAVE_OUT}…");
            let edit = format!("{SKIP_LIST}…");
            let pressed = match buttons.upload {
                Some(upload) => self.ask(&heading, upload, Some(&leave_out), buttons.dismiss),
                // Nothing goes, but the skip list leaves some out: it can
                // change.
                None if dialog.shows_choice() => self.ask(&heading, &edit, None, buttons.dismiss),
                None => {
                    self.message(&heading, false);
                    return None;
                }
            };
            match (pressed, buttons.upload) {
                (Pressed::Dismissed, _) => return None,
                (Pressed::First, Some(_)) => {
                    if let Some(error) = dialog.skip_error.clone() {
                        self.message(&error, true);
                        self.edit_skip_list(dialog);
                    } else if let Err(error) = dialog.confirm() {
                        self.message(&error, true);
                    } else {
                        let view = dialog.start_upload(Arc::clone(wake));
                        return Some(Confirmed {
                            view: Box::new(view),
                        });
                    }
                }
                _ => {
                    // The box "Leave some sessions out" is checked.
                    dialog.leave_out = true;
                    if dialog.shows_skip_list() && self.show_prompt(dialog) {
                        dialog.reread_skip_list();
                        self.edit_skip_list(dialog);
                    }
                }
            }
        }
    }

    /// The prompt for the agent, in a box that the person copies it from.
    /// `true`: on to the skip list; `false`: back to the count.
    fn show_prompt(&self, dialog: &Dialog) -> bool {
        let next = format!("{SKIP_LIST}…");
        let (arguments, input) = match self.helper {
            Helper::Zenity => (
                text_box(&self.title, &next, false),
                Some(format!(
                    "{ASK_AGENT}:\n\n{}\n\n{}\n",
                    dialog.prompt,
                    kept_note()
                )),
            ),
            Helper::Kdialog => (
                kdialog_text_box(&self.title, &next, &format!("{ASK_AGENT}:"), &dialog.prompt),
                None,
            ),
        };
        matches!(self.dialog(&arguments, input.as_deref()), Some((0, _)))
    }

    /// The skip list in a box to edit, until it is valid. Cancel leaves it
    /// as it was.
    fn edit_skip_list(&self, dialog: &mut Dialog) {
        let before = dialog.skip_text.clone();
        loop {
            let arguments = match self.helper {
                Helper::Zenity => text_box(&format!("{SKIP_LIST} ({SHOWN_PATH})"), "OK", true),
                Helper::Kdialog => kdialog_text_box(
                    &self.title,
                    "OK",
                    &format!("{SKIP_LIST}\n\n{}", kept_note()),
                    &dialog.skip_text,
                ),
            };
            let input = (self.helper == Helper::Zenity).then(|| dialog.skip_text.clone());
            let Some((0, printed)) = self.dialog(&arguments, input.as_deref()) else {
                return dialog.set_skip_text(&before);
            };
            if let Some(text) = edited(&dialog.skip_text, &printed) {
                dialog.set_skip_text(&text);
            }
            match dialog.skip_error.clone() {
                Some(error) => self.message(&error, true),
                None => return,
            }
        }
    }

    /// The upload: a progress dialog with Stop, until it ends or the person
    /// closes it (the upload goes on). `kdialog` has no such dialog: the
    /// menu of the app shows the upload, and a notification its end.
    fn upload(&self, dialog: &mut Dialog, woken: &Receiver<()>) {
        if self.helper == Helper::Kdialog {
            self.popup(&format!("{}\n{UPLOAD_ELSEWHERE}", dialog.heading()));
            return dialog.closed();
        }
        // The tray action gives the upload its Stop at once.
        let _ = woken.recv_timeout(QUICK);
        let mut stopping = false;
        loop {
            dialog.check_watched();
            if dialog.upload_ended() {
                return self.end(dialog);
            }
            let stop = dialog.buttons().stops && !stopping;
            let arguments = zenity_progress(&self.title, &upload_text(dialog), stop);
            let Some(mut running) = Running::start(self.helper, &arguments) else {
                return dialog.closed();
            };
            loop {
                if woken.recv_timeout(TICK).is_ok() {
                    // Many lines at once: one look for all of them.
                    while woken.try_recv().is_ok() {}
                }
                dialog.check_watched();
                if dialog.upload_ended() {
                    running.close();
                    return self.end(dialog);
                }
                if !stop && !stopping && dialog.buttons().stops {
                    // It can be stopped now: the dialog again, with Stop.
                    running.close();
                    break;
                }
                let percent = dialog
                    .bar()
                    .map_or(0, |share| (share * 100.0).clamp(0.0, 99.0) as u32);
                running.send(&percent.to_string());
                running.send(&format!("#{}", one_line(&upload_text(dialog))));
                if let Some((_, printed)) = running.exited() {
                    if printed.trim() == STOP {
                        dialog.stop();
                        // The dialog again, until it stopped.
                        stopping = true;
                        break;
                    }
                    // Closed: the upload goes on, and the tray action tells
                    // its end in a notification.
                    return dialog.closed();
                }
            }
        }
    }

    /// The end of the upload, and its lines in Details. The dialog closes
    /// after it: while it is open, the tray action shows the end here and
    /// not in a notification.
    fn end(&self, dialog: &mut Dialog) {
        let text = upload_text(dialog);
        let (failed, lines) = dialog
            .upload
            .as_ref()
            .map_or((false, Vec::new()), |upload| {
                let shared = lock(upload);
                let failed = shared.end.as_ref().is_some_and(|end| end.failed);
                (failed, shared.lines.clone())
            });
        if lines.is_empty() {
            self.message(&text, failed);
        } else {
            tell_with(self.helper, &dialog.home, &self.title, &text, &lines);
        }
        dialog.closed();
    }

    /// A question with two buttons, or three with `second`.
    fn ask(&self, text: &str, first: &str, second: Option<&str>, dismiss: &str) -> Pressed {
        let arguments = ask_arguments(self.helper, &self.title, text, first, second, dismiss);
        match self.dialog(&arguments, None) {
            Some((code, printed)) => answer(self.helper, code, &printed, second),
            None => Pressed::Dismissed,
        }
    }

    /// A text with OK; an error has its icon.
    fn message(&self, text: &str, failed: bool) {
        let arguments = match self.helper {
            Helper::Zenity => vec![
                if failed { "--error" } else { "--info" }.to_owned(),
                format!("--title={}", self.title),
                format!("--text={text}"),
                "--no-markup".to_owned(),
                format!("--width={WIDTH}"),
            ],
            Helper::Kdialog => vec![
                "--title".to_owned(),
                self.title.clone(),
                if failed { "--error" } else { "--msgbox" }.to_owned(),
                text.to_owned(),
            ],
        };
        self.dialog(&arguments, None);
    }

    /// Runs `work` off this thread; when it takes a while, a dialog says
    /// `text` until it ends. `None`: the person closed that dialog.
    fn while_it_runs<T: Send + 'static>(
        &self,
        text: &str,
        work: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        let (send, done) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(work());
        });
        if let Ok(value) = done.recv_timeout(QUICK) {
            return Some(value);
        }
        if self.helper == Helper::Kdialog {
            // A popup of a few seconds; the read goes on.
            self.popup(text);
            return done.recv().ok();
        }
        let arguments = vec![
            "--progress".to_owned(),
            "--pulsate".to_owned(),
            "--auto-close".to_owned(),
            format!("--title={}", self.title),
            format!("--text={}", markup(text)),
            format!("--width={WIDTH}"),
        ];
        let Some(mut running) = Running::start(self.helper, &arguments) else {
            return done.recv().ok();
        };
        loop {
            match done.recv_timeout(Duration::from_millis(200)) {
                Ok(value) => {
                    running.close();
                    return Some(value);
                }
                Err(RecvTimeoutError::Disconnected) => {
                    running.close();
                    return None;
                }
                Err(RecvTimeoutError::Timeout) => {}
            }
            if running.exited().is_some() {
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
            // 2: Cancel of a question of `kdialog` with three buttons.
            Some(code @ 0..=2) => Some((code, printed)),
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

/// A question with the buttons `first`, `second` when there is one, and
/// `dismiss`. `first` is the default one.
fn ask_arguments(
    helper: Helper,
    title: &str,
    text: &str,
    first: &str,
    second: Option<&str>,
    dismiss: &str,
) -> Vec<String> {
    match helper {
        Helper::Zenity => {
            let mut arguments = vec![
                "--question".to_owned(),
                format!("--title={title}"),
                format!("--text={text}"),
                "--no-markup".to_owned(),
                format!("--width={WIDTH}"),
                format!("--ok-label={first}"),
                format!("--cancel-label={dismiss}"),
            ];
            arguments.extend(second.map(|second| format!("--extra-button={second}")));
            arguments
        }
        Helper::Kdialog => {
            let mut arguments = vec![
                "--title".to_owned(),
                title.to_owned(),
                "--yes-label".to_owned(),
                first.to_owned(),
            ];
            match second {
                Some(second) => arguments.extend([
                    "--no-label".to_owned(),
                    second.to_owned(),
                    "--cancel-label".to_owned(),
                    dismiss.to_owned(),
                    "--yesnocancel".to_owned(),
                ]),
                None => arguments.extend([
                    "--no-label".to_owned(),
                    dismiss.to_owned(),
                    "--yesno".to_owned(),
                ]),
            }
            arguments.push(text.to_owned());
            arguments
        }
    }
}

/// What a question of [`ask_arguments`] answered. `zenity` prints the
/// label of an extra button; `kdialog` exits with 1 for its second button
/// of three.
fn answer(helper: Helper, code: i32, printed: &str, second: Option<&str>) -> Pressed {
    match (helper, code) {
        (_, 0) => Pressed::First,
        (Helper::Zenity, 1) if second.is_some_and(|second| printed.trim() == second) => {
            Pressed::Second
        }
        (Helper::Kdialog, 1) if second.is_some() => Pressed::Second,
        _ => Pressed::Dismissed,
    }
}

/// `zenity --text-info` of its standard input, to select and copy from,
/// or to edit. OK prints the text when it can be edited.
fn text_box(title: &str, ok: &str, editable: bool) -> Vec<String> {
    let mut arguments = vec![
        "--text-info".to_owned(),
        format!("--title={title}"),
        format!("--width={}", TEXT_SIZE.0),
        format!("--height={}", TEXT_SIZE.1),
        format!("--ok-label={ok}"),
        format!("--cancel-label={CANCEL}"),
    ];
    if editable {
        arguments.push("--editable".to_owned());
    }
    arguments
}

/// `kdialog --textinputbox`: `text` in a box under `label`, to select and
/// copy from, or to edit. OK prints the text.
fn kdialog_text_box(title: &str, ok: &str, label: &str, text: &str) -> Vec<String> {
    vec![
        "--title".to_owned(),
        title.to_owned(),
        "--ok-label".to_owned(),
        ok.to_owned(),
        "--cancel-label".to_owned(),
        CANCEL.to_owned(),
        "--textinputbox".to_owned(),
        label.to_owned(),
        text.to_owned(),
    ]
}

/// The skip list that a box printed, when the person changed it. A line
/// break at its end is no change: the helpers add or drop it.
fn edited(before: &str, printed: &str) -> Option<String> {
    let text = printed.trim_end();
    if text == before.trim_end() {
        return None;
    }
    Some(if text.is_empty() {
        String::new()
    } else {
        format!("{text}\n")
    })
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
        format!("--width={WIDTH}"),
        format!("--cancel-label={CLOSE}"),
    ];
    if stop {
        arguments.push(format!("--extra-button={STOP}"));
    }
    arguments
}

/// What the dialog of the upload says: its heading, and the line under
/// the bar.
fn upload_text(dialog: &Dialog) -> String {
    let line = dialog.upload_line();
    let heading = dialog.heading();
    if line.is_empty() {
        heading
    } else {
        format!("{heading}\n{line}")
    }
}

/// A text for a label of GTK that reads markup.
fn markup(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// The text of a progress dialog goes in one line of its input, after
/// `#`: plain text, not markup, where `zenity` reads `\n` as the line
/// break of the label and `\\` as a backslash.
fn one_line(text: &str) -> String {
    text.replace('\\', "\\\\").replace('\n', "\\n")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_first_dialog_answers_with_the_button_that_was_pressed() {
        let leave_out = "Leave some sessions out…";
        let zenity = ask_arguments(
            Helper::Zenity,
            "Archestra",
            "Upload 2 new Claude Code sessions",
            "Upload",
            Some(leave_out),
            "Cancel",
        );
        assert!(zenity.contains(&"--ok-label=Upload".to_owned()));
        assert!(zenity.contains(&format!("--extra-button={leave_out}")));
        assert_eq!(
            answer(Helper::Zenity, 0, "", Some(leave_out)),
            Pressed::First
        );
        assert_eq!(
            answer(
                Helper::Zenity,
                1,
                &format!("{leave_out}\n"),
                Some(leave_out)
            ),
            Pressed::Second
        );
        assert_eq!(
            answer(Helper::Zenity, 1, "", Some(leave_out)),
            Pressed::Dismissed
        );

        let kdialog = ask_arguments(
            Helper::Kdialog,
            "Archestra",
            "Upload 2 new Claude Code sessions",
            "Upload",
            Some(leave_out),
            "Cancel",
        );
        assert_eq!(
            &kdialog[kdialog.len() - 2..],
            ["--yesnocancel", "Upload 2 new Claude Code sessions"]
        );
        assert_eq!(
            answer(Helper::Kdialog, 1, "", Some(leave_out)),
            Pressed::Second
        );
        assert_eq!(
            answer(Helper::Kdialog, 2, "", Some(leave_out)),
            Pressed::Dismissed
        );
        // With two buttons, the second is Close.
        let two = ask_arguments(
            Helper::Kdialog,
            "Archestra",
            "None",
            "Skip list…",
            None,
            "Close",
        );
        assert!(two.contains(&"--yesno".to_owned()));
        assert_eq!(answer(Helper::Kdialog, 1, "", None), Pressed::Dismissed);
    }

    #[test]
    fn a_skip_list_changes_only_when_the_person_changed_it() {
        let list = "skip:\n  - project: sales\n";
        assert_eq!(edited(list, "skip:\n  - project: sales"), None);
        assert_eq!(edited(list, "skip:\n  - project: sales\n\n"), None);
        assert_eq!(
            edited(list, "skip:\n  - folder: ~\n"),
            Some("skip:\n  - folder: ~\n".to_owned())
        );
        assert_eq!(edited(list, "\n"), Some(String::new()));
        assert_eq!(edited("", "\n"), None);
    }

    #[test]
    fn the_progress_of_the_upload_has_stop_only_when_it_can_stop_it() {
        let progress = zenity_progress("Archestra", "Uploading <2>", true);
        assert!(progress.contains(&"--text=Uploading &lt;2&gt;".to_owned()));
        assert!(progress.contains(&"--extra-button=Stop".to_owned()));
        assert!(
            !zenity_progress("Archestra", "Uploading", false)
                .iter()
                .any(|argument| argument.starts_with("--extra-button"))
        );
        assert_eq!(one_line("a\\b\nc"), "a\\\\b\\nc");
    }
}
