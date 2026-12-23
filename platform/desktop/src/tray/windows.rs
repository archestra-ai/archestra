//! The tray icon on Windows: an icon in the notification area of the
//! taskbar (`Shell_NotifyIconW`) whose menu is [`model::menu`], built again
//! each time it opens. A click on the icon, left or right, opens the menu.
//!
//! The icon needs a window for its messages: [`run`] makes a hidden window
//! and runs its message loop on the main thread. As before November, the
//! state of the tray icon is a thread-local of that thread, because the
//! window procedure is a plain function. Each click runs on a thread of its
//! own (a worker), so the menu never waits: the dialogs of a worker are
//! windows of that thread. The tray icon shows no notifications or
//! balloons: a notice goes to the log ([`actions::log_notice`]).
//!
//! A connect, a sign-in and a disconnect show their steps in the submenu
//! of their app, with the step that waits for the person.
//!
//! Two more threads: one takes the messages of other runs
//! ([`super::handover`]), one asks the current Archestra for its manifest
//! ([`snapshot::check`]) and the connected apps for their sign-in
//! ([`snapshot::ask`]).
//!
//! The manifest of the program (`build.rs`) makes it aware of the scale of
//! each screen (per monitor, version 2) and gives the dialogs the controls
//! of the system: each window lays itself out at the scale of its screen,
//! again when it moves to another one, and each icon is made at its size
//! there from an image of that size. The menu and the dialogs follow the
//! person's choice of light or dark for apps, while they run ([`theme`]).

mod hosts_window;
mod menu_icons;
mod menu_tip;
mod open_menu;
mod theme;

use std::cell::RefCell;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tracing::{info, warn};
use windows_sys::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    COLOR_BTNFACE, COLOR_GRAYTEXT, COLOR_HIGHLIGHT, COLOR_WINDOW, COLOR_WINDOWTEXT,
    CreateFontIndirectW, CreatePen, CreateRoundRectRgn, CreateSolidBrush, DT_CALCRECT, DT_NOPREFIX,
    DT_SINGLELINE, DT_WORDBREAK, DeleteObject, DrawTextW, ExtSelectClipRgn, FillRect, GetDC,
    GetMonitorInfoW, GetSysColor, GetSysColorBrush, HBRUSH, HDC, HFONT, LOGFONTW,
    MONITOR_DEFAULTTOPRIMARY, MONITORINFO, MonitorFromPoint, PS_SOLID, RDW_ALLCHILDREN, RDW_ERASE,
    RDW_FRAME, RDW_INVALIDATE, RGN_AND, RedrawWindow, ReleaseDC, RestoreDC, RoundRect, SaveDC,
    SelectObject, SetBkColor, SetTextColor,
};
use windows_sys::Win32::System::Com::{
    COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoInitializeEx, CoTaskMemFree, CoUninitialize,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::Dialogs::{
    CommDlgExtendedError, GetOpenFileNameW, OFN_DONTADDTORECENT, OFN_EXPLORER, OFN_FILEMUSTEXIST,
    OFN_HIDEREADONLY, OFN_NOCHANGEDIR, OFN_PATHMUSTEXIST, OPENFILENAMEW,
};
use windows_sys::Win32::UI::Controls::{EM_SETMARGINS, EM_SETSEL};
use windows_sys::Win32::UI::HiDpi::{
    AdjustWindowRectExForDpi, GetDpiForSystem, GetDpiForWindow, GetSystemMetricsForDpi,
    SystemParametersInfoForDpi,
};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::SetFocus;
use windows_sys::Win32::UI::Shell::{
    FOLDERID_Downloads, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE, NIM_MODIFY,
    NOTIFYICONDATAW, SHGetKnownFolderPath, Shell_NotifyIconW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CreateIconFromResourceEx, CreatePopupMenu,
    CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW, EC_LEFTMARGIN,
    EC_RIGHTMARGIN, EN_KILLFOCUS, EN_SETFOCUS, ES_AUTOHSCROLL, GetClientRect, GetCursorPos,
    GetDlgCtrlID, GetDlgItem, GetMessageW, GetWindowTextLengthW, GetWindowTextW, HICON, HMENU,
    ICON_BIG, ICON_SMALL, IDC_ARROW, IDCANCEL, IDI_APPLICATION, IDOK, IsDialogMessageW,
    LR_DEFAULTCOLOR, LoadCursorW, LoadIconW, MF_CHECKED, MF_GRAYED, MF_POPUP, MF_SEPARATOR,
    MF_STRING, MSG, MoveWindow, NONCLIENTMETRICSW, PostMessageW, PostQuitMessage, RegisterClassExW,
    RegisterWindowMessageW, SM_CXICON, SM_CXSMICON, SPI_GETNONCLIENTMETRICS, SW_SHOW,
    SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW, SetForegroundWindow, SetTimer, SetWindowPos,
    ShowWindow, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu, TranslateMessage, WM_APP, WM_CLOSE,
    WM_COMMAND, WM_CTLCOLORBTN, WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC, WM_DESTROY, WM_DPICHANGED,
    WM_ERASEBKGND, WM_LBUTTONUP, WM_MENUSELECT, WM_NULL, WM_RBUTTONUP, WM_SETFONT, WM_SETICON,
    WM_SETTINGCHANGE, WM_SYSCOLORCHANGE, WM_THEMECHANGED, WM_TIMER, WNDCLASSEXW, WS_CAPTION,
    WS_CHILD, WS_EX_APPWINDOW, WS_EX_DLGMODALFRAME, WS_OVERLAPPED, WS_POPUP, WS_SYSMENU,
    WS_TABSTOP, WS_VISIBLE,
};

use super::actions::{self, After, Desktop, FileQuestion, Notice, Runs, Seams, TextQuestion};
use super::badge;
use super::child::ChildProgram;
use super::handover::{Listener, Message};
use super::look::{self, Look, Paint};
use super::model::{self, Action, Entry, Health, Icon, Mark, PRODUCT};
use super::sessions_watch::Watch;
use super::snapshot::{self, Asked, Check, Face, Sources};
use super::status::Tracked;
use super::{START_WAIT, TrayArgs};
use crate::bridge::win32::wide;
use crate::connect::SystemRunner;
use crate::connect::paths::Environment;
use crate::contexts::{self, OsBridge};

const CLASS_NAME: &str = "ArchestraTray";
const DIALOG_CLASS_NAME: &str = "ArchestraTrayDialog";
/// The message that the icon sends to the window.
const ICON_MESSAGE: u32 = WM_APP + 1;
/// Another run sent a message ([`Message`]).
const INBOX_MESSAGE: u32 = WM_APP + 2;
/// A worker installed a new program: the tray icon starts again from it.
const RESTART_MESSAGE: u32 = WM_APP + 3;
/// A worker asks the tray icon to end.
const QUIT_MESSAGE: u32 = WM_APP + 4;
/// The watch of the sessions asks for the periodic upload.
const PERIODIC_UPLOAD_MESSAGE: u32 = WM_APP + 5;
/// A run changed or ended: the menu that is open shows it.
const MENU_CHANGED_MESSAGE: u32 = WM_APP + 6;
/// A run started or ended: the icon is brought up to date now, not at the
/// next tick of its timer.
const REFRESH_MESSAGE: u32 = WM_APP + 7;
/// The id of the icon of the window, and of its timer.
const ICON_ID: u32 = 1;
const TIMER_ID: usize = 1;
/// The timer of the beat of a pulse ([`super::pulse`]).
const PULSE_TIMER_ID: usize = 2;
/// How often the tooltip is brought up to date, and a switch of the
/// context in a terminal is seen.
const REFRESH_INTERVAL: Duration = Duration::from_secs(3);
/// The text of a static control, as a dialog has it: `&` is not a mnemonic.
const SS_NOPREFIX: u32 = 0x80;
/// A static control of one line: a text that is too long ends with "…".
const SS_ENDELLIPSIS: u32 = 0x4000;
/// The ids of the controls of a dialog: the text, the field of a dialog
/// that asks for a text, the line under that field, and the buttons from
/// `FIRST_BUTTON` up.
const TEXT_ID: usize = 10;
const FIELD_ID: usize = 12;
const NOTE_ID: usize = 13;
const FIRST_BUTTON: usize = 100;

/// A window handle that another thread may hold: the threads only post
/// messages to it.
#[derive(Debug, Clone, Copy)]
struct Window(usize);

impl Window {
    fn of(window: HWND) -> Self {
        Self(window as usize)
    }

    fn handle(self) -> HWND {
        self.0 as HWND
    }

    fn post(self, message: u32) {
        // SAFETY: plain call; a window that is gone makes it fail.
        unsafe { PostMessageW(self.handle(), message, 0, 0) };
    }
}

/// What the main thread and the workers share.
struct Shared {
    home: PathBuf,
    window: Window,
    icons: Mutex<TrayIcons>,
    runs: Runs,
    /// The last check of the current Archestra.
    check: Mutex<Option<Check>>,
    /// The program that the runs start: this one.
    program: PathBuf,
    /// The hosts window that is open ([`hosts_window`]): its handle, 0
    /// with none.
    hosts_window: Mutex<usize>,
    /// What the apps said of their setups the last time they were asked.
    asked: Mutex<Vec<Asked>>,
    /// Wakes the check of the current Archestra.
    wake: Mutex<Sender<()>>,
    /// Counts the Claude Code sessions to upload, and starts the periodic
    /// upload.
    sessions: Arc<Watch>,
    /// What the tray icon connected on its own lately.
    auto: actions::AutoConnect,
}

impl Shared {
    /// The current Archestra is asked again now.
    fn ask_again(&self) {
        let _ = self
            .wake
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .send(());
    }

    fn icons(&self) -> MutexGuard<'_, TrayIcons> {
        self.icons.lock().unwrap_or_else(PoisonError::into_inner)
    }

    fn asked(&self) -> Vec<Asked> {
        self.asked
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .clone()
    }

    /// Asks the connected apps whether they are signed in, off the thread
    /// of the menu: it may take seconds.
    fn ask_apps(&self) {
        let env = Environment::of_this_process(&self.home);
        let asked = snapshot::ask(&env, &SystemRunner);
        *self.asked.lock().unwrap_or_else(PoisonError::into_inner) = asked;
    }
}

/// The icons of the tray icon, made for the scale of the notification
/// area. The handles are numbers, so the icons can move between threads.
struct TrayIcons {
    dpi: u32,
    /// The one in the notification area, with the badge of each state of
    /// the connection, in the order of [`FACES`].
    tray: [usize; FACES.len()],
}

impl TrayIcons {
    /// The icons at `dpi`, from the logo of the program.
    fn at(dpi: u32) -> Self {
        // SAFETY: plain call.
        let small = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, dpi) };
        Self {
            dpi,
            tray: FACES
                .map(|(health, faded)| badged_icon(super::ICON, small, health, faded) as usize),
        }
    }

    /// The icon that shows `health`.
    /// The icon that shows `health`, in the faded frame of its pulse or
    /// not. Only connecting pulses.
    fn tray(&self, health: Health, faded: bool) -> usize {
        let face = (health, faded && health == Health::Connecting);
        let index = FACES.iter().position(|of| *of == face);
        self.tray[index.unwrap_or_default()]
    }

    fn destroy(&self) {
        for icon in self.tray {
            if icon != 0 {
                // SAFETY: an icon that this made, not a shared one.
                unsafe { DestroyIcon(icon as HICON) };
            }
        }
    }
}

/// The states of the connection that the icon shows.
/// The faces of the icon: each state of the connection, and the faded
/// frame of the pulse of connecting ([`super::pulse`]).
const FACES: [(Health, bool); 5] = [
    (Health::NotConnected, false),
    (Health::Connecting, false),
    (Health::Connected, false),
    (Health::Failed, false),
    (Health::Connecting, true),
];

/// The scale of the notification area: that of the screen of the hidden
/// window, the main one, where the taskbar with it is.
fn tray_dpi(window: HWND) -> u32 {
    // SAFETY: plain call; 0 for a window that is gone.
    let dpi = unsafe { GetDpiForWindow(window) };
    if dpi == 0 { look::BASE_DPI } else { dpi }
}

/// The state of the main thread.
struct Tray {
    shared: Arc<Shared>,
    inbox: Receiver<Message>,
    /// The address of the current context, the last time the timer looked.
    base_url: Option<String>,
    /// The tooltip and the badge that the taskbar has.
    face: Face,
    /// The icon is in the taskbar.
    shown: bool,
    /// Explorer sends it when it starts again: the icon must be added again.
    taskbar_created: u32,
}

thread_local! {
    static TRAY: RefCell<Option<Tray>> = const { RefCell::new(None) };
}

/// Runs `archestra tray --foreground`: the tray icon in this process, until
/// Quit.
pub fn run(home: &Path, args: TrayArgs) -> ExitCode {
    // Started with no terminal (a link, a double-click, the Run key of an
    // older program), the program got a console window of its own: close
    // it. A console that it shares (a terminal) stays.
    crate::bridge::win32::close_own_console();

    let wait = if args.after_update {
        START_WAIT
    } else {
        Duration::ZERO
    };
    let lock = match super::prepare(home, wait, || super::leave_the_start_at_login(home)) {
        Ok(Some(lock)) => lock,
        Ok(None) => {
            info!("a tray icon runs already");
            super::tell_the_one_that_runs(home, args);
            return ExitCode::SUCCESS;
        }
        Err(error) => {
            warn!(%error, "the tray icon cannot take its lock");
            return ExitCode::FAILURE;
        }
    };
    super::list_among_the_apps(home);
    super::start_the_bridge(home);
    match show(home) {
        Ok(()) => {
            drop(lock);
            ExitCode::SUCCESS
        }
        Err(error) => {
            warn!(%error, "the tray icon cannot run");
            ExitCode::FAILURE
        }
    }
}

/// Shows the icon and runs the message loop until Quit.
fn show(home: &Path) -> io::Result<()> {
    let listener = Listener::bind(home)?;
    let window = make_window(CLASS_NAME, Some(window_procedure))?;
    // Before the first menu: menus take the theme when they are made.
    theme::follow_in_menus(window);
    let name = wide("TaskbarCreated");
    // SAFETY: the name is a NUL-terminated UTF-16 string.
    let taskbar_created = unsafe { RegisterWindowMessageW(name.as_ptr()) };
    let (wake, woken) = mpsc::channel();
    let shared = Arc::new(Shared {
        home: home.to_owned(),
        window: Window::of(window),
        icons: Mutex::new(TrayIcons::at(tray_dpi(window))),
        runs: Runs::default(),
        check: Mutex::new(None),
        program: std::env::current_exe()?,
        hosts_window: Mutex::new(0),
        asked: Mutex::default(),
        wake: Mutex::new(wake),
        sessions: Watch::start(home, {
            let window = Window::of(window);
            move || window.post(PERIODIC_UPLOAD_MESSAGE)
        }),

        auto: actions::AutoConnect::default(),
    });
    let (inbox_sender, inbox) = mpsc::channel();
    let face = face_now(&shared);
    // The taskbar may not be there yet: the timer tries again.
    let shown = notify_icon(&shared, NIM_ADD, &face)
        .inspect_err(|error| warn!(%error, "the tray icon is not in the taskbar yet"))
        .is_ok();
    TRAY.with_borrow_mut(|tray| {
        *tray = Some(Tray {
            shared: Arc::clone(&shared),
            inbox,
            base_url: current_base_url(home),
            face,
            shown,
            taskbar_created,
        });
    });
    listen(listener, inbox_sender, shared.window);
    check_now_and_then(Arc::clone(&shared), woken);
    // A click on Apply on a proposal's page: applied at once, then shown.
    let proposals = Arc::clone(&shared);
    super::nocturne_watch::start(home, move || proposals.ask_again());
    // SAFETY: the window is ours; no timer procedure: WM_TIMER comes to it.
    unsafe { SetTimer(window, TIMER_ID, REFRESH_INTERVAL.as_millis() as u32, None) };
    // SAFETY: as above, with the beat of a pulse.
    unsafe {
        SetTimer(
            window,
            PULSE_TIMER_ID,
            super::pulse::BEAT.as_millis() as u32,
            None,
        )
    };
    info!("the tray icon runs");

    let mut message = MSG::default();
    // SAFETY: `message` is a valid MSG for each call. GetMessageW returns 0
    // at WM_QUIT and -1 on an error.
    while unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } > 0 {
        unsafe {
            TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
    TRAY.with_borrow_mut(|tray| *tray = None);
    Ok(())
}

/// Takes the messages of other runs on a thread of its own, and hands each
/// to the main thread.
fn listen(mut listener: Listener, inbox: Sender<Message>, window: Window) {
    std::thread::spawn(move || {
        loop {
            match listener.next() {
                Ok(message) => {
                    if inbox.send(message).is_err() {
                        return;
                    }
                    window.post(INBOX_MESSAGE);
                }
                Err(error) => {
                    warn!(%error, "the tray icon takes no more links");
                    return;
                }
            }
        }
    });
}

/// Asks the current Archestra for its manifest at the start, after a
/// switch of the context, and then about every minute, or sooner after no
/// answer, each wait with its jitter ([`snapshot::check_wait`]): what the
/// agent found, else its own ask ([`super::look`]), and
/// after each check keeps `archestra` in the background, the updater,
/// running and starts again from a program that an update installed
/// meanwhile ([`super::follow_updates`]). The badge
/// of the icon follows the network.
/// The connected apps are asked whether they are signed in at the start,
/// after a switch, and every ten minutes: that runs their commands.
fn check_now_and_then(shared: Arc<Shared>, woken: Receiver<()>) {
    std::thread::spawn(move || {
        let mut asked_apps: Option<Instant> = None;
        // The check after a wake asks Archestra itself.
        let mut woke = false;
        loop {
            let base_url = current_base_url(&shared.home);
            let looked = super::look(&shared.home, base_url.as_deref(), woke);
            let check = looked.check.clone();
            shared.runs.note_check(check.as_ref());
            // A computer connected and signed in before a connect linked
            // the MCP bridge: it links itself with the sign-in. First, so
            // that an app that waits for its connect does not hold it back;
            // it waits between its tries, and the connect comes then.
            if let Some(due) = super::auto_link_due(
                &shared.home,
                check.as_ref(),
                shared.runs.quiet(),
                &shared.auto,
            ) {
                let worker = Arc::clone(&shared);
                work(Arc::clone(&shared), move |seams| {
                    actions::auto_link_bridge(
                        &due,
                        &worker.auto,
                        seams,
                        &crate::contexts::OsBridge,
                    );
                    After::Nothing
                });
            } else if let Some(due) =
                super::auto_connect_due(&shared.home, check.as_ref(), &shared.runs, &shared.auto)
            {
                // A new app on this computer, signed in: it connects on its
                // own.
                let worker = Arc::clone(&shared);
                work(Arc::clone(&shared), move |seams| {
                    actions::auto_connect(&due, &worker.auto, seams);
                    After::Nothing
                });
            }
            // What an earlier version left of an old setup, and that keeps
            // an app from starting, goes.
            super::sweep_leftovers(&shared.home, shared.runs.quiet());
            let restarting = super::follow_updates(&shared.home, shared.runs.quiet());
            *shared.check.lock().unwrap_or_else(PoisonError::into_inner) = check;
            if restarting {
                shared.window.post(RESTART_MESSAGE);
            }
            if asked_apps.is_none_or(|at| at.elapsed() >= snapshot::ASK_APPS_INTERVAL) {
                shared.ask_apps();
                asked_apps = Some(Instant::now());
            }
            // Until the next check the menu follows what the agent finds.
            match super::wait_for_the_next_check(&shared.home, &woken, &looked, base_url.as_deref())
            {
                super::Waited::Woken => {
                    asked_apps = None;
                    woke = true;
                }
                // An app that came or went changes nothing of what the
                // agent found: the next check reads the agent as before.
                super::Waited::Due | super::Waited::AppsChanged => woke = false,
                super::Waited::Ended => return,
            }
        }
    });
}

fn current_base_url(home: &Path) -> Option<String> {
    let contexts = contexts::load(home).ready().ok()?;
    Some(contexts.current()?.base_url.clone())
}

/// A hidden top-level window: it gets the messages of the icon, of the
/// timer, and the "TaskbarCreated" broadcast (a message-only window does
/// not get broadcasts).
fn make_window(
    class_name: &str,
    procedure: Option<unsafe extern "system" fn(HWND, u32, WPARAM, LPARAM) -> LRESULT>,
) -> io::Result<HWND> {
    let class_name = wide(class_name);
    // SAFETY: null: the module of this program.
    let instance = unsafe { GetModuleHandleW(std::ptr::null()) };
    let (large, small) = class_icons();
    let class = WNDCLASSEXW {
        cbSize: size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: procedure,
        hInstance: instance,
        hIcon: large,
        hIconSm: small,
        lpszClassName: class_name.as_ptr(),
        ..WNDCLASSEXW::default()
    };
    // SAFETY: the class is filled in, and its strings live for the call.
    if unsafe { RegisterClassExW(&class) } == 0 {
        return Err(io::Error::last_os_error());
    }
    let title = wide(PRODUCT);
    // SAFETY: the class is registered; the strings live for the call. The
    // window is never shown.
    let window = unsafe {
        CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_OVERLAPPED,
            0,
            0,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        )
    };
    if window.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(window)
}

/// The window procedure. It never holds the borrow of [`TRAY`] while it
/// calls a function that dispatches messages (the menu, `DestroyWindow`):
/// that would call it again.
unsafe extern "system" fn window_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        // The timer of the tooltip of a line of the menu, else the one
        // that brings the icon up to date.
        WM_TIMER => {
            // The beat of a pulse: the next frame of the badge, while a run
            // that the menu shows is in work. Nothing pulses otherwise.
            if wparam == PULSE_TIMER_ID {
                if with_shared(|shared| shared.runs.busy()) == Some(true) {
                    refresh();
                }
            } else if !menu_tip::timer(wparam) {
                refresh();
                menu_changed(window);
            }
        }
        // The selection of the open menu moved: the tooltip follows it.
        WM_MENUSELECT => {
            open_menu::selected(wparam, lparam);
            menu_tip::selected(wparam, lparam);
        }
        ICON_MESSAGE => {
            // The low word of `lparam` is the mouse message on the icon.
            let event = (lparam & 0xffff) as u32;
            if event == WM_LBUTTONUP || event == WM_RBUTTONUP {
                show_menu(window);
            }
        }
        INBOX_MESSAGE => take_messages(),
        MENU_CHANGED_MESSAGE => menu_changed(window),
        PERIODIC_UPLOAD_MESSAGE => {
            if let Some(shared) = with_shared(Arc::clone) {
                work(shared, |seams| {
                    actions::sessions::periodic(seams);
                    After::Nothing
                });
            }
        }
        RESTART_MESSAGE => restart(),
        QUIT_MESSAGE => quit(),
        REFRESH_MESSAGE => refresh(),
        // The scale of the screen changed: the icon is made again for it.
        WM_DPICHANGED => refresh(),
        WM_SETTINGCHANGE => {
            if theme::is_look_change(wparam, lparam) {
                theme::refresh_menus();
            }
        }
        WM_DESTROY => {
            // SAFETY: plain call: it ends the message loop of `show`.
            unsafe { PostQuitMessage(0) };
        }
        _ if message != 0 && message == taskbar_created() => {
            TRAY.with_borrow_mut(|tray| {
                if let Some(tray) = tray {
                    tray.shown = false;
                }
            });
            refresh();
        }
        // SAFETY: the arguments are those that Windows gave.
        _ => return unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
    0
}

fn taskbar_created() -> u32 {
    TRAY.with_borrow(|tray| tray.as_ref().map_or(0, |tray| tray.taskbar_created))
}

fn with_shared<T>(work: impl FnOnce(&Arc<Shared>) -> T) -> Option<T> {
    let shared = TRAY.with_borrow(|tray| tray.as_ref().map(|tray| Arc::clone(&tray.shared)))?;
    Some(work(&shared))
}

/// Brings the tooltip and the badge up to date, adds the icon when the
/// taskbar did not have it, and wakes the check when the current context
/// changed (a switch in a terminal, or from the menu).
fn refresh() {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    // The hosts window, while it is open, follows the hosts.
    hosts_window::changed(&shared);
    let face = face_now(&shared);
    let base_url = current_base_url(&shared.home);
    // The scale of the screen changed: the icons of the old one go once
    // the taskbar has the new one.
    let dpi = tray_dpi(shared.window.handle());
    let rescaled = shared.icons().dpi != dpi;
    let before = rescaled.then(|| std::mem::replace(&mut *shared.icons(), TrayIcons::at(dpi)));
    let change = TRAY.with_borrow_mut(|tray| {
        let tray = tray.as_mut()?;
        if tray.base_url != base_url {
            tray.base_url = base_url;
            shared.ask_again();
        }
        if !tray.shown {
            return Some(NIM_ADD);
        }
        (tray.face != face || before.is_some()).then_some(NIM_MODIFY)
    });
    let Some(change) = change else {
        return;
    };
    let done = notify_icon(&shared, change, &face);
    if let Some(before) = before {
        before.destroy();
    }
    if let Err(error) = &done {
        warn!(%error, "cannot show the tray icon");
    }
    TRAY.with_borrow_mut(|tray| {
        if let Some(tray) = tray {
            tray.face = face;
            tray.shown = done.is_ok();
        }
    });
}

fn face_now(shared: &Shared) -> Face {
    let check = shared
        .check
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    let host_run = shared.runs.host();
    snapshot::face(
        &shared.home,
        check.as_ref(),
        host_run
            .as_ref()
            .map(|(base_url, run)| (base_url.as_str(), *run)),
    )
}

/// The messages that other runs sent.
fn take_messages() {
    loop {
        let message =
            TRAY.with_borrow(|tray| tray.as_ref().and_then(|tray| tray.inbox.try_recv().ok()));
        let Some(message) = message else {
            return;
        };
        let Some(shared) = with_shared(Arc::clone) else {
            return;
        };
        match message {
            Message::Link(link) => work(shared, move |seams| {
                actions::follow_link(&link, seams);
                After::Nothing
            }),
            // Programs of other versions still ask the tray icon to show
            // itself: it runs, in the taskbar, and shows no notification.
            Message::SetUp | Message::Show => info!("asked to show itself: the tray icon runs"),
            Message::Quit => return quit(),
        }
    }
}

/// Builds the menu from the state, shows it at the pointer, and does what
/// the person picked. A menu whose lines changed while it was open opens
/// again at the same point, and so does one whose switch turned with a
/// click that [`open_menu`] did not take ([`Action::turns_mark`]).
fn show_menu(window: HWND) {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    // The open menu holds the start again after an update, until it closes.
    shared.runs.menu_opened(true);
    let mut at = None;
    let picked = loop {
        let entries = menu_entries(&shared);
        match popup(window, entries, at) {
            open_menu::Closed::Picked(action, point) if action.turns_mark() => {
                // The open menu shows the end of the run.
                work(Arc::clone(&shared), move |seams| {
                    actions::perform(&action, seams)
                });
                at = Some(point);
            }
            open_menu::Closed::Picked(action, _) => break Some(action),
            open_menu::Closed::Reopen(point) => at = Some(point),
            open_menu::Closed::Nothing => break None,
        }
    };
    shared.runs.menu_opened(false);
    let Some(action) = picked else {
        return;
    };
    match action {
        // On this thread: the menu is the GUI.
        Action::Quit => quit(),
        Action::ManageHosts => hosts_window::show(&shared),
        action => work(shared, move |seams| actions::perform(&action, seams)),
    }
}

/// A switch of the open menu turned, or a host got its click
/// ([`open_menu`]): its run starts, and the menu stays open.
fn turned(action: Action) {
    if let Some(shared) = with_shared(Arc::clone) {
        work(shared, move |seams| actions::perform(&action, seams));
    }
}

/// The state may have changed: the menu that is open shows it now.
fn menu_changed(window: HWND) {
    let Some(point) = open_menu::point() else {
        return;
    };
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let entries = menu_entries(&shared);
    let mut stated = Vec::new();
    let changed = open_menu::change(entries, tray_dpi(window), |entries| {
        let mut actions = Vec::new();
        let mut icons = menu_icons::MenuIcons::at(point, tray_dpi(window));
        let measure = open_menu::Measure::at(tray_dpi(window));
        let menu = build_menu(
            entries,
            &mut actions,
            &mut icons,
            &mut stated,
            measure.as_ref(),
        )?;
        Some((menu, actions, icons))
    });
    if let Some(actions) = changed {
        menu_tip::begin(window, &tips_of(&actions, stated), tray_dpi(window));
    }
}

/// The lines of the menu, from the state.
fn menu_entries(shared: &Shared) -> Vec<Entry> {
    let env = Environment::of_this_process(&shared.home);
    let check = shared
        .check
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    let asked = shared.asked();
    let state = snapshot::read(&Sources {
        env: &env,
        runner: &SystemRunner,
        bridge: &OsBridge,
        runs: &shared.runs,
        check: check.as_ref(),
        asked: &asked,
        // A menu of Windows draws a bitmap before any line.
        signs: true,
    });
    model::menu(&state)
}

/// Runs `job` on a worker thread, with the seams of this computer.
fn work(shared: Arc<Shared>, job: impl FnOnce(&Seams<'_>) -> After + Send + 'static) {
    // Counted before the thread starts: the check that dispatched it sees
    // it at once, and no restart or update comes in between.
    shared.runs.reserve();
    std::thread::spawn(move || {
        // The restart after an update waits for it ([`Runs::quiet`]).
        let _working = shared.runs.adopt();
        let env = Environment::of_this_process(&shared.home);
        let program = ChildProgram::new(shared.program.clone());
        let desktop = WinDesktop {
            shared: Arc::clone(&shared),
        };
        let seams = Seams {
            env: &env,
            runner: &SystemRunner,
            program: &program,
            desktop: &desktop,
            runs: &shared.runs,
        };
        let after = job(&seams);
        // The icon shows what the run left at once, and the menu that is
        // open shows its end.
        shared.window.post(REFRESH_MESSAGE);
        shared.window.post(MENU_CHANGED_MESSAGE);
        // A run may have changed a setup or the context: the menu shows
        // them as they are now, and the sessions as an upload left them.
        shared.ask_apps();
        shared.window.post(MENU_CHANGED_MESSAGE);
        shared.sessions.wake();
        match after {
            After::Nothing => {}
            After::Quit => shared.window.post(QUIT_MESSAGE),
            After::Restart => shared.window.post(RESTART_MESSAGE),
            After::AskAgain => shared.ask_again(),
        }
    });
}

/// Shows the menu of `entries` at `at`, else at the pointer, and says how
/// it closed.
fn popup(window: HWND, entries: Vec<Entry>, at: Option<POINT>) -> open_menu::Closed {
    let mut actions = Vec::new();
    let point = at.unwrap_or_else(|| {
        let mut point = POINT::default();
        // SAFETY: `point` is valid for the call.
        unsafe { GetCursorPos(&mut point) };
        point
    });
    // The logos of the apps, at the scale of the screen where the menu
    // opens. They outlive the menu, which does not delete them.
    let mut icons = menu_icons::MenuIcons::at(point, tray_dpi(window));
    let mut stated = Vec::new();
    let menu = {
        let measure = open_menu::Measure::at(tray_dpi(window));
        build_menu(
            &entries,
            &mut actions,
            &mut icons,
            &mut stated,
            measure.as_ref(),
        )
    };
    let Some(menu) = menu else {
        return open_menu::Closed::Nothing;
    };
    menu_tip::begin(window, &tips_of(&actions, stated), tray_dpi(window));
    open_menu::opened(menu, window, point, entries, actions, icons);
    // SAFETY: the menu and the window are valid. The window must be in the
    // foreground, or the menu does not close when the person clicks
    // elsewhere; the WM_NULL after it is the documented companion of that.
    let picked = unsafe {
        SetForegroundWindow(window);
        let picked = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTBUTTON,
            point.x,
            point.y,
            0,
            window,
            std::ptr::null(),
        );
        PostMessageW(window, WM_NULL, 0, 0);
        picked
    };
    menu_tip::end();
    // The ids start at 1: 0 is "no item".
    open_menu::closed(picked)
}

/// The lines with a help text, by their ids: the menu tells the window its
/// selection, and the tooltip of such a line shows when the selection rests
/// on it. `stated`: the lines of a state, as [`build_menu`] lists them.
fn tips_of(actions: &[Action], stated: Vec<(u32, String)>) -> Vec<(u32, String)> {
    actions
        .iter()
        .zip(1u32..)
        .filter_map(|(action, id)| Some((id, model::help(action)?)))
        .chain(stated)
        .collect()
}

/// The first id of a line of a state with a help text. Such an id is no
/// action's: the ids of the actions count up from 1 and never come near
/// it, so a click on the line picks nothing.
const STATED_IDS: usize = 0x4000;

/// A menu of the entries, its submenus included. The id of an item is its
/// place in `actions`, plus 1. The line of an app has its logo before its
/// label, from `icons`. `stated` gets the help text of each line of a
/// state that has one, with the id of the line. `measure`: the font of
/// the menu, for the room of a detail and of a line in the place of
/// another; with none, a line shows no detail and keeps no room.
fn build_menu(
    entries: &[Entry],
    actions: &mut Vec<Action>,
    icons: &mut menu_icons::MenuIcons,
    stated: &mut Vec<(u32, String)>,
    measure: Option<&open_menu::Measure>,
) -> Option<HMENU> {
    // SAFETY: plain call; null is the failure.
    let menu = unsafe { CreatePopupMenu() };
    if menu.is_null() {
        return None;
    }
    // The lines that must not make the menu wider: their place, their
    // label, and the detail of a line that has one.
    let mut cut: Vec<(i32, &str, Option<&str>)> = Vec::new();
    for entry in entries {
        let append = |flags: u32, id: usize, text: Option<&str>| {
            let text = text.map(wide);
            let pointer = text.as_ref().map_or(std::ptr::null(), |text| text.as_ptr());
            // SAFETY: the menu is valid; the text lives for the call (the
            // menu copies it).
            unsafe { AppendMenuW(menu, flags, id, pointer) };
        };
        match entry {
            Entry::Note(text) => append(MF_STRING | MF_GRAYED, 0, Some(&menu_text(text))),
            Entry::Counts { text, room } => {
                // Spaces after a text in the place of the counts keep
                // their room: the menu is as wide with either, and an open
                // menu, which cannot change its size, takes both.
                let text =
                    measure.map_or_else(|| text.clone(), |measure| measure.padded(text, room));
                append(MF_STRING | MF_GRAYED, 0, Some(&menu_text(&text)));
            }
            Entry::Separator => append(MF_SEPARATOR, 0, None),
            Entry::Item {
                label,
                subtitle,
                action,
                mark,
                icon,
                help,
            } => {
                let id = match action {
                    Some(action) => {
                        actions.push(action.clone());
                        actions.len()
                    }
                    // A line with no action and a help text: an id that is
                    // no action's, by which the menu says that the
                    // selection rests on the line.
                    None if help.is_some() => STATED_IDS + stated.len(),
                    None => 0,
                };
                if let Some(help) = help {
                    stated.push((id as u32, help.replace('\n', "\r\n")));
                }
                let checked = if *mark == Mark::Check(true) {
                    MF_CHECKED
                } else {
                    0
                };
                // A line with no action is greyed ("Log out" during a
                // run), but not one with a sign (a host during a run):
                // Windows 11 draws the bitmap of a greyed line in grey, and
                // the sign is its colour. A click on a line with no action
                // closes the menu and does nothing, but for a line that
                // leaves the menu open.
                let greyed = if model::draws_disabled(action.as_ref(), *icon) {
                    MF_GRAYED
                } else {
                    0
                };
                // A line that comes and goes with a count gets its label
                // once the menu has all its lines, cut to the room that
                // they leave.
                if measure.is_some() && model::comes_and_goes(entry) {
                    append(MF_STRING | checked | greyed, id, Some(""));
                    cut.push((open_menu::last(menu), label, None));
                } else {
                    append(MF_STRING | checked | greyed, id, Some(&menu_text(label)));
                }
                if let Some(icon) = icon {
                    icons.set_on_last(menu, *icon);
                }
                // A switch, or a host: the open menu takes the click on
                // it, and stays open ([`open_menu`]).
                if model::stays_open(entry) {
                    open_menu::keep_last(menu);
                }
                // A Windows menu draws no second line under an item: it is
                // a greyed line of its own.
                if let Some(subtitle) = subtitle {
                    append(MF_STRING | MF_GRAYED, 0, Some(&menu_text(subtitle)));
                }
            }
            Entry::Submenu {
                label,
                detail,
                icon,
                entries,
            } => {
                let Some(submenu) = build_menu(entries, actions, icons, stated, measure) else {
                    continue;
                };
                // The label alone: its detail comes once the menu has all
                // its lines, in the room that they leave.
                append(
                    MF_STRING | MF_POPUP,
                    submenu as usize,
                    Some(&menu_text(label)),
                );
                if let Some(icon) = icon {
                    icons.set_on_last(menu, *icon);
                }
                if let Some(detail) = detail.as_ref().filter(|detail| !detail.is_empty()) {
                    cut.push((open_menu::last(menu), label, Some(detail)));
                }
            }
            Entry::Switch {
                label,
                sign,
                on,
                action,
                enabled,
            } => {
                // The sign stands in the check-mark column of Windows: the
                // state says on or off at the right edge. With no action, or
                // while a run works on the app, a line with no id: a click
                // closes the menu and does nothing. A line that waits is
                // greyed.
                let id = match action {
                    Some(action) if *enabled => {
                        actions.push(action.clone());
                        actions.len()
                    }
                    _ => 0,
                };
                let greyed = if *enabled { 0 } else { MF_GRAYED };
                let state = if *on { "On" } else { "Off" };
                let text = format!("{}\t{state}", menu_text(label));
                append(MF_STRING | greyed, id, Some(&text));
                icons.set_on_last(menu, Icon::sign(*sign));
            }
            Entry::Act {
                label,
                sign,
                action,
            } => {
                // A step that a click does: its sign in the check-mark
                // column.
                actions.push(action.clone());
                append(MF_STRING, actions.len(), Some(&menu_text(label)));
                icons.set_on_last(menu, Icon::sign(*sign));
            }
            Entry::Stated { label, icon, help } => {
                // Not greyed and not disabled: Windows 11 draws the
                // bitmap and the text of both in grey, and the sign is its
                // colour. A line with no id, or with one that is no
                // action's, by which the menu says that the selection rests
                // on it: a click on it closes the menu and does nothing.
                let id = match help {
                    Some(help) => {
                        let id = STATED_IDS + stated.len();
                        // A tooltip of Windows starts a line at "\r\n".
                        stated.push((id as u32, help.replace('\n', "\r\n")));
                        id
                    }
                    None => 0,
                };
                append(MF_STRING, id, Some(&menu_text(label)));
                icons.set_on_last(menu, *icon);
            }
        }
    }
    // A detail shows after its label, at the right end of the room that
    // the labels of the menu have: the menu is as wide as with no detail.
    // A text after a tab, the place of Windows for it, has a column of
    // its own, which makes the menu wider. A line that comes and goes
    // with a count has as much of its label as that room takes.
    if let Some(measure) = measure.filter(|_| !cut.is_empty()) {
        let room = measure.labels(menu);
        for (place, label, detail) in cut {
            let text = match detail {
                Some(detail) => measure.spaced(label, detail, room),
                None => measure.cut(label, room),
            };
            open_menu::set_text(menu, place, &menu_text(&text));
        }
    }
    Some(menu)
}

/// A text for a menu: `&` is a mnemonic there, `&&` is the character.
fn menu_text(text: &str) -> String {
    text.replace('&', "&&")
}

/// Starts the tray icon again from the program in `~/.archestra/bin`, and
/// ends this one. The new one waits for this one's lock.
fn restart() {
    let Some(home) = with_shared(|shared| shared.home.clone()) else {
        return;
    };
    let arguments = ["tray", "--foreground", "--after-update"].map(std::ffi::OsString::from);
    match crate::agent::autostart::spawn_detached(&super::program_to_start(&home), &arguments) {
        Ok(_) => quit(),
        Err(error) => {
            warn!(%error, "the tray icon did not start again: it goes on with the program it runs");
        }
    }
}

/// Removes the icon and ends the message loop. The runs in work go on as
/// their own processes.
fn quit() {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let gone = Face {
        tooltip: String::new(),
        health: Health::NotConnected,
        faded: false,
    };
    let _ = notify_icon(&shared, NIM_DELETE, &gone);
    info!("the tray icon ends");
    // SAFETY: the window is ours. WM_DESTROY then ends the message loop.
    unsafe { DestroyWindow(shared.window.handle()) };
}

/// Adds, changes or removes the icon, with the tooltip and the badge of
/// `face`.
fn notify_icon(shared: &Shared, action: u32, face: &Face) -> io::Result<()> {
    let icons = shared.icons();
    let mut data = icon_data(shared, &icons, face.health, face.faded);
    data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    copy_text(&mut data.szTip, &face.tooltip);
    // SAFETY: `data` is filled in and lives for the call; the taskbar
    // copies the icon, which the lock keeps until then.
    if unsafe { Shell_NotifyIconW(action, &data) } == 0 {
        return Err(io::Error::other("Shell_NotifyIconW failed"));
    }
    Ok(())
}

fn icon_data(shared: &Shared, icons: &TrayIcons, health: Health, faded: bool) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: shared.window.handle(),
        uID: ICON_ID,
        uCallbackMessage: ICON_MESSAGE,
        hIcon: or_stock_icon(icons.tray(health, faded) as HICON),
        ..NOTIFYICONDATAW::default()
    }
}

/// Copies `text` into a field of a fixed size, with the NUL at its end.
fn copy_text(field: &mut [u16], text: &str) {
    let room = field.len().saturating_sub(1);
    for (slot, unit) in field.iter_mut().zip(text.encode_utf16().take(room)) {
        *slot = unit;
    }
}

/// The desktop of a worker: its dialogs are windows of its thread.
struct WinDesktop {
    shared: Arc<Shared>,
}

impl Desktop for WinDesktop {
    fn tell(&self, text: &str) {
        dialog(&Dialog {
            title: PRODUCT.to_owned(),
            text: text.to_owned(),
            field: None,
            note: None,
            buttons: vec!["OK".to_owned()],
        });
    }

    /// The window of a dialog with one field. Its text names the field,
    /// and its note is a line under the field.
    fn ask_text(&self, question: &TextQuestion) -> Option<String> {
        let pressed = dialog(&Dialog {
            title: question.title.clone(),
            text: question.label.clone(),
            field: Some(question.text.clone()),
            note: question.note.clone(),
            buttons: vec![question.yes.clone(), question.no.clone()],
        });
        match pressed {
            Some(0) => DIALOG.with_borrow_mut(|state| state.answer.take()),
            Some(_) => None,
            None => {
                self.notify(Notice::plain(question.otherwise.clone()));
                None
            }
        }
    }

    /// The file dialog of Windows, owned by the window of the tray icon.
    fn choose_file(&self, question: &FileQuestion) -> Option<PathBuf> {
        match choose_file(self.shared.window, question) {
            Ok(chosen) => chosen,
            Err(error) => {
                warn!(%error, "the file dialog could not be shown");
                self.notify(Notice::plain(question.otherwise.clone()));
                None
            }
        }
    }

    fn notify(&self, notice: Notice) {
        actions::log_notice(&notice);
    }

    fn open(&self, url: &str) -> bool {
        crate::bridge::open_url::open_url(url)
    }

    /// The menu shows the steps, also while it is open, with the step that
    /// waits for the person.
    fn status_changed(&self, tracked: &Arc<Tracked>) {
        let _ = tracked;
        self.shared.window.post(MENU_CHANGED_MESSAGE);
    }

    /// The icon shows the run at once: a disconnect is not connected from
    /// its start.
    fn run_started(&self, tracked: &Arc<Tracked>) {
        self.status_changed(tracked);
        self.shared.window.post(REFRESH_MESSAGE);
    }
}

/// A dialog of a run that has no tray icon: its end, with OK.
pub(super) fn tell(text: &str) {
    dialog(&Dialog {
        title: PRODUCT.to_owned(),
        text: text.to_owned(),
        field: None,
        note: None,
        buttons: vec!["OK".to_owned()],
    });
}

/// A dialog: a text and buttons. The first button is the default one
/// (Enter); Esc and the close box are the last.
struct Dialog {
    title: String,
    text: String,
    /// A field of one line under the text, with this text in it, selected.
    /// The first button takes what the person typed.
    field: Option<String>,
    /// A line under the field, which the person reads and cannot change.
    note: Option<String>,
    buttons: Vec<String>,
}

/// The style of the window of a dialog.
const DIALOG_STYLE: u32 = WS_POPUP | WS_CAPTION | WS_SYSMENU;
/// Its own button in the taskbar: a dialog of the tray icon has no owner.
const DIALOG_EX_STYLE: u32 = WS_EX_DLGMODALFRAME | WS_EX_APPWINDOW;

/// What the dialog of this thread needs while it is open. The handles are
/// numbers, and it gives them back when they change and at its end.
#[derive(Default)]
struct DialogState {
    /// The button pressed: the end of the dialog.
    pressed: Option<usize>,
    buttons: usize,
    /// The text: laid out again at another scale.
    text: Vec<u16>,
    /// It asks for a text, and what its field held at its end.
    field: bool,
    answer: Option<String>,
    /// It has a line under its field.
    note: bool,
    /// The frame of its field, which the dialog draws, and whether the
    /// person types in the field now.
    field_frame: Option<look::Area>,
    field_focused: bool,
    /// The font of its controls, at its scale.
    font: usize,
    /// The top of the strip with the buttons.
    footer_top: i32,
    look: Option<Look>,
    colours: Option<Colours>,
    /// The large and the small icon of its window.
    icons: [usize; 2],
}

thread_local! {
    static DIALOG: RefCell<DialogState> = RefCell::new(DialogState::default());
}

/// The colours of a dialog as Windows takes them.
struct Colours {
    content: Fill,
    text: COLORREF,
    /// The second text of a dialog: the notes, and the texts that need
    /// nothing of the person.
    secondary: COLORREF,
    footer: Fill,
    /// The field of a dialog that asks for a text, and the same while the
    /// person types in it.
    field: Fill,
    field_active: Fill,
    /// The line around the field, the one under it, and the one under it
    /// while the person types: the accent colour of the person.
    field_border: COLORREF,
    field_line: COLORREF,
    accent: COLORREF,
}

/// A background: its colour, and the brush that paints it.
struct Fill {
    colour: COLORREF,
    brush: usize,
    /// A brush of ours, not one of the system.
    own: bool,
}

impl Colours {
    fn of(look: Look) -> Self {
        let palette = look.palette();
        Self {
            content: Fill::of(palette.content),
            text: colour(palette.text),
            secondary: colour(palette.secondary),
            footer: Fill::of(palette.footer),
            field: Fill::of(palette.field),
            field_active: Fill::of(palette.field_active),
            field_border: colour(palette.field_border),
            field_line: colour(palette.field_line),
            accent: colour(theme::accent(look)),
        }
    }

    fn release(&self) {
        for fill in [&self.content, &self.footer, &self.field, &self.field_active] {
            if fill.own {
                // SAFETY: a brush that `Fill::of` made; nothing uses it now.
                unsafe { DeleteObject(fill.brush as _) };
            }
        }
    }
}

impl Colours {
    /// The background of the field: another one while the person types.
    fn field_fill(&self, focused: bool) -> &Fill {
        if focused {
            &self.field_active
        } else {
            &self.field
        }
    }
}

impl Fill {
    fn of(paint: Paint) -> Self {
        match system_colour(paint) {
            Some(index) => Self {
                // SAFETY: plain calls; the brush of a system colour follows
                // the colour and is never deleted.
                colour: unsafe { GetSysColor(index) },
                brush: unsafe { GetSysColorBrush(index) } as usize,
                own: false,
            },
            None => {
                let colour = colour(paint);
                Self {
                    colour,
                    // SAFETY: plain call; `Colours::release` deletes it.
                    brush: unsafe { CreateSolidBrush(colour) } as usize,
                    own: true,
                }
            }
        }
    }
}

fn system_colour(paint: Paint) -> Option<i32> {
    match paint {
        Paint::Window => Some(COLOR_WINDOW),
        Paint::WindowText => Some(COLOR_WINDOWTEXT),
        Paint::GrayText => Some(COLOR_GRAYTEXT),
        Paint::ButtonFace => Some(COLOR_BTNFACE),
        Paint::Highlight => Some(COLOR_HIGHLIGHT),
        Paint::Rgb(..) => None,
    }
}

fn colour(paint: Paint) -> COLORREF {
    match paint {
        Paint::Rgb(red, green, blue) => {
            u32::from(red) | u32::from(green) << 8 | u32::from(blue) << 16
        }
        // SAFETY: plain call.
        _ => system_colour(paint).map_or(0, |index| unsafe { GetSysColor(index) }),
    }
}

/// Shows a dialog and waits for a button. `None`: it could not be shown.
fn dialog(dialog: &Dialog) -> Option<usize> {
    match show_dialog(dialog) {
        Ok(pressed) => Some(pressed),
        Err(error) => {
            warn!(%error, text = %dialog.text, "a dialog could not be shown");
            None
        }
    }
}

fn show_dialog(dialog: &Dialog) -> io::Result<usize> {
    register_dialog_class();
    // In the middle of the screen with the pointer, where the person just
    // clicked. Made there hidden and empty, the window has the scale of
    // that screen, and is laid out for it.
    let area = work_area_at_pointer();
    let middle = ((area.left + area.right) / 2, (area.top + area.bottom) / 2);
    let class_name = wide(DIALOG_CLASS_NAME);
    let title = wide(&dialog.title);
    // SAFETY: null: the module of this program.
    let instance = unsafe { GetModuleHandleW(std::ptr::null()) };
    // SAFETY: the class is registered; the strings live for the call.
    let window = unsafe {
        CreateWindowExW(
            DIALOG_EX_STYLE,
            class_name.as_ptr(),
            title.as_ptr(),
            DIALOG_STYLE,
            middle.0,
            middle.1,
            0,
            0,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            instance,
            std::ptr::null(),
        )
    };
    if window.is_null() {
        return Err(io::Error::last_os_error());
    }
    let child = |class: &str, text: &[u16], style: u32, ex_style: u32, id: usize| {
        let class = wide(class);
        // SAFETY: the parent is ours; the strings live for the call; the id
        // of a child takes the place of a menu. `lay_out` places it.
        unsafe {
            CreateWindowExW(
                ex_style,
                class.as_ptr(),
                text.as_ptr(),
                WS_CHILD | WS_VISIBLE | style,
                0,
                0,
                0,
                0,
                window,
                id as HMENU,
                instance,
                std::ptr::null(),
            )
        }
    };
    let text = wide(&dialog.text);
    child("STATIC", &text, SS_NOPREFIX, 0, TEXT_ID);
    // Before the buttons: Tab goes from the field to them. The field has
    // no edge of its own: the dialog draws its frame (`paint_field`), as a
    // text field of Windows 11 has it.
    let field = dialog.field.as_ref().map(|text| {
        child(
            "EDIT",
            &wide(text),
            ES_AUTOHSCROLL as u32 | WS_TABSTOP,
            0,
            FIELD_ID,
        )
    });
    if let Some(note) = &dialog.note {
        child(
            "STATIC",
            &wide(note),
            SS_NOPREFIX | SS_ENDELLIPSIS,
            0,
            NOTE_ID,
        );
    }
    let mut first = std::ptr::null_mut();
    for (index, label) in dialog.buttons.iter().enumerate() {
        let kind = if index == 0 {
            BS_DEFPUSHBUTTON
        } else {
            BS_PUSHBUTTON
        };
        let control = child(
            "BUTTON",
            &wide(label),
            kind as u32 | WS_TABSTOP,
            0,
            FIRST_BUTTON + index,
        );
        if index == 0 {
            first = control;
        }
    }
    DIALOG.with_borrow_mut(|state| {
        *state = DialogState {
            buttons: dialog.buttons.len(),
            text,
            field: field.is_some(),
            note: dialog.note.is_some(),
            ..DialogState::default()
        };
    });
    let (width, height) = lay_out(window, window_dpi(window));
    let x = (middle.0 - width / 2).max(area.left);
    let y = (middle.1 - height / 2).max(area.top);
    apply_look(window);
    // SAFETY: the window and its first button are ours.
    unsafe {
        SetWindowPos(
            window,
            std::ptr::null_mut(),
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
        ShowWindow(window, SW_SHOW);
        SetForegroundWindow(window);
        match field {
            // The person types at once, over the text that is there: all of
            // it is selected (from 0 to -1).
            Some(field) => {
                SendMessageW(field, EM_SETSEL, 0, -1);
                SetFocus(field);
            }
            None => {
                SetFocus(first);
            }
        }
    }

    let mut message = MSG::default();
    loop {
        if let Some(pressed) = DIALOG.with_borrow(|state| state.pressed) {
            return Ok(pressed);
        }
        // SAFETY: `message` is a valid MSG. 0 is WM_QUIT, -1 an error.
        if unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } <= 0 {
            return Ok(dialog.buttons.len().saturating_sub(1));
        }
        // SAFETY: as above; Tab, Enter and Esc go to the dialog.
        unsafe {
            if IsDialogMessageW(window, &message) == 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
}

/// The work area of the screen with the pointer: the screen without the
/// taskbar.
fn work_area_at_pointer() -> RECT {
    let mut point = POINT::default();
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..MONITORINFO::default()
    };
    // SAFETY: `point` and `info` are valid, `info` with its size. A failure
    // leaves zeros: the dialog goes to the top left.
    unsafe {
        GetCursorPos(&mut point);
        GetMonitorInfoW(MonitorFromPoint(point, MONITOR_DEFAULTTOPRIMARY), &mut info);
    }
    info.rcWork
}

/// The scale of the screen of `window`.
fn window_dpi(window: HWND) -> u32 {
    // SAFETY: plain call; 0 for a window that is gone.
    match unsafe { GetDpiForWindow(window) } {
        0 => look::BASE_DPI,
        dpi => dpi,
    }
}

/// Lays the dialog out at `dpi`: the font of that scale, the place of each
/// control, the icons of its window. Gives the size of the window.
fn lay_out(window: HWND, dpi: u32) -> (i32, i32) {
    let (text, field, note, buttons) =
        DIALOG.with_borrow(|state| (state.text.clone(), state.field, state.note, state.buttons));
    let font = message_font(dpi);
    let text_height = |width| measure(&text, width, font);
    // The width of each label: a long one makes its button wider.
    let labels: Vec<i32> = (0..buttons)
        .map(|index| {
            // SAFETY: plain call; null for a control that is not there.
            let control = unsafe { GetDlgItem(window, (FIRST_BUTTON + index) as i32) };
            text_width(&wide(control_text(control)), font)
        })
        .collect();
    let layout = if field {
        // The height of a line of the font: of the text in the field.
        let line = measure_with(&wide("Ag"), 0, font, DT_SINGLELINE).1;
        look::field_layout(dpi, &labels, note, line, text_height)
    } else {
        look::dialog_layout(dpi, &labels, text_height)
    };
    // No borrow while a control is moved: Windows sends messages then.
    let before = DIALOG.with_borrow_mut(|state| {
        state.footer_top = layout.footer_top;
        state.field_frame = layout.field;
        std::mem::replace(&mut state.font, font as usize)
    });
    let place = |id: usize, area: look::Area| {
        // SAFETY: a control of this dialog, a font that lives as long.
        unsafe {
            let control = GetDlgItem(window, id as i32);
            if control.is_null() {
                return;
            }
            SendMessageW(control, WM_SETFONT, font as usize, 0);
            MoveWindow(
                control,
                area.left,
                area.top,
                area.right - area.left,
                area.bottom - area.top,
                1,
            );
        }
    };
    place(TEXT_ID, layout.text);
    if let Some(field) = layout.field_text {
        place(FIELD_ID, field);
        // The frame gives the room beside the text. After the font: a font
        // sets the margins of a field again.
        // SAFETY: the field of this dialog, or null.
        unsafe {
            SendMessageW(
                GetDlgItem(window, FIELD_ID as i32),
                EM_SETMARGINS,
                (EC_LEFTMARGIN | EC_RIGHTMARGIN) as usize,
                0,
            );
        }
    }
    if let Some(note) = layout.note {
        place(NOTE_ID, note);
    }
    for (index, area) in layout.buttons.iter().enumerate() {
        place(FIRST_BUTTON + index, *area);
    }
    if before != 0 {
        // SAFETY: the font of the scale before; no control uses it now.
        unsafe { DeleteObject(before as _) };
    }
    set_window_icons(window, dpi);
    let mut outer = RECT {
        left: 0,
        top: 0,
        right: layout.width,
        bottom: layout.height,
    };
    // SAFETY: `outer` is a valid RECT.
    unsafe { AdjustWindowRectExForDpi(&mut outer, DIALOG_STYLE, 0, DIALOG_EX_STYLE, dpi) };
    (outer.right - outer.left, outer.bottom - outer.top)
}

/// The large and the small icon of the window, made at their size at `dpi`
/// from the image of that size: the taskbar and the title bar show them.
fn set_window_icons(window: HWND, dpi: u32) {
    // SAFETY: plain calls.
    let (large, small) = unsafe {
        (
            logo_icon(GetSystemMetricsForDpi(SM_CXICON, dpi)),
            logo_icon(GetSystemMetricsForDpi(SM_CXSMICON, dpi)),
        )
    };
    // SAFETY: a window of ours; it shows the icons until they change.
    unsafe {
        SendMessageW(window, WM_SETICON, ICON_BIG as usize, large as isize);
        SendMessageW(window, WM_SETICON, ICON_SMALL as usize, small as isize);
    }
    let before = DIALOG.with_borrow_mut(|state| {
        std::mem::replace(&mut state.icons, [large, small].map(|icon| icon as usize))
    });
    destroy_icons(before);
}

fn destroy_icons(icons: [usize; 2]) {
    for icon in icons {
        if icon != 0 {
            // SAFETY: an icon that `logo_icon` made, which no window shows.
            unsafe { DestroyIcon(icon as HICON) };
        }
    }
}

/// Takes the look that the person chose: the colours, the title bar and
/// the theme of the controls, then draws the dialog again.
fn apply_look(window: HWND) {
    let look = theme::current();
    let (before, changed, buttons) = DIALOG.with_borrow_mut(|state| {
        (
            state.colours.replace(Colours::of(look)),
            state.look.replace(look) != Some(look),
            state.buttons,
        )
    });
    // Also with the same look: the person may have changed the accent
    // colour, or where Windows shows it.
    theme::title_bar(window, look);
    if changed {
        let dark = look.is_dark();
        let controls =
            std::iter::once(FIELD_ID).chain((0..buttons).map(|index| FIRST_BUTTON + index));
        for id in controls {
            // SAFETY: a control of this dialog, or null.
            let control = unsafe { GetDlgItem(window, id as i32) };
            if !control.is_null() {
                theme::control(control, dark);
            }
        }
    }
    // SAFETY: a window of ours.
    unsafe {
        RedrawWindow(
            window,
            std::ptr::null(),
            std::ptr::null_mut(),
            RDW_ERASE | RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN,
        )
    };
    if let Some(before) = before {
        before.release();
    }
}

/// The window class of the dialogs, registered once. It paints its own
/// background (`WM_ERASEBKGND`), in the colours of the look.
fn register_dialog_class() {
    static REGISTERED: std::sync::Once = std::sync::Once::new();
    REGISTERED.call_once(|| {
        let class_name = wide(DIALOG_CLASS_NAME);
        // SAFETY: null: the module of this program; a stock cursor.
        let (instance, cursor) = unsafe {
            (
                GetModuleHandleW(std::ptr::null()),
                LoadCursorW(std::ptr::null_mut(), IDC_ARROW),
            )
        };
        let (large, small) = class_icons();
        let class = WNDCLASSEXW {
            cbSize: size_of::<WNDCLASSEXW>() as u32,
            lpfnWndProc: Some(dialog_procedure),
            hInstance: instance,
            hCursor: cursor,
            hIcon: large,
            hIconSm: small,
            lpszClassName: class_name.as_ptr(),
            ..WNDCLASSEXW::default()
        };
        // SAFETY: the class is filled in, and its strings live for the call.
        if unsafe { RegisterClassExW(&class) } == 0 {
            warn!(error = %io::Error::last_os_error(), "the class of the dialogs");
        }
    });
}

/// The window procedure of a dialog.
unsafe extern "system" fn dialog_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_COMMAND => {
            let id = wparam & 0xffff;
            if id == FIELD_ID {
                // The person went into the field or left it: its frame
                // shows it.
                match ((wparam >> 16) & 0xffff) as u32 {
                    EN_SETFOCUS => field_focus(window, true),
                    EN_KILLFOCUS => field_focus(window, false),
                    _ => {}
                }
                return 0;
            }
            let buttons = DIALOG.with_borrow(|state| state.buttons);
            let last = buttons.saturating_sub(1);
            let pressed = match id {
                _ if id == IDOK as usize => Some(0),
                _ if id == IDCANCEL as usize => Some(last),
                _ => id
                    .checked_sub(FIRST_BUTTON)
                    .filter(|index| *index < buttons),
            };
            if let Some(index) = pressed {
                finish(window, index);
            }
            0
        }
        WM_CLOSE => {
            let last = DIALOG.with_borrow(|state| state.buttons.saturating_sub(1));
            finish(window, last);
            0
        }
        // The background of the text and of the strip with the buttons.
        WM_ERASEBKGND => {
            let fills = DIALOG.with_borrow(|state| {
                let colours = state.colours.as_ref()?;
                Some((
                    colours.content.brush,
                    colours.footer.brush,
                    state.footer_top,
                ))
            });
            let Some((content, footer, footer_top)) = fills else {
                // SAFETY: the arguments are those that Windows gave.
                return unsafe { DefWindowProcW(window, message, wparam, lparam) };
            };
            let mut client = RECT::default();
            // SAFETY: the device context that Windows gave; brushes of the
            // look that live while it is the look.
            unsafe {
                GetClientRect(window, &mut client);
                let top = RECT {
                    bottom: footer_top,
                    ..client
                };
                let bottom = RECT {
                    top: footer_top,
                    ..client
                };
                FillRect(wparam as HDC, &top, content as HBRUSH);
                FillRect(wparam as HDC, &bottom, footer as HBRUSH);
            }
            paint_field(window, wparam as HDC);
            1
        }
        // The colours of the text, of the field, of the line under it and
        // around the buttons.
        WM_CTLCOLORSTATIC | WM_CTLCOLOREDIT | WM_CTLCOLORBTN => {
            // SAFETY: the control that asks.
            let id = unsafe { GetDlgCtrlID(lparam as HWND) } as usize;
            let picked = DIALOG.with_borrow(|state| {
                let colours = state.colours.as_ref()?;
                let (fill, text) = if message == WM_CTLCOLORBTN {
                    (&colours.footer, colours.text)
                } else if id == FIELD_ID {
                    (colours.field_fill(state.field_focused), colours.text)
                } else if id == NOTE_ID {
                    (&colours.content, colours.secondary)
                } else {
                    (&colours.content, colours.text)
                };
                Some((fill.colour, fill.brush, text))
            });
            let Some((background, brush, text)) = picked else {
                // SAFETY: the arguments are those that Windows gave.
                return unsafe { DefWindowProcW(window, message, wparam, lparam) };
            };
            // SAFETY: the device context that Windows gave for the control.
            unsafe {
                SetTextColor(wparam as HDC, text);
                SetBkColor(wparam as HDC, background);
            }
            brush as LRESULT
        }
        // The person changed light or dark, high contrast, or the theme.
        WM_SETTINGCHANGE => {
            if theme::is_look_change(wparam, lparam) {
                apply_look(window);
            }
            0
        }
        WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            apply_look(window);
            0
        }
        // The dialog moved to a screen of another scale: laid out for it,
        // where Windows suggests.
        WM_DPICHANGED => {
            let dpi = ((wparam >> 16) & 0xffff) as u32;
            // SAFETY: Windows gives the suggested rectangle with the message.
            let suggested = unsafe { *(lparam as *const RECT) };
            let (width, height) = lay_out(window, dpi);
            // SAFETY: a window of ours.
            unsafe {
                SetWindowPos(
                    window,
                    std::ptr::null_mut(),
                    suggested.left,
                    suggested.top,
                    width,
                    height,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                )
            };
            0
        }
        WM_DESTROY => {
            let (font, colours, icons) = DIALOG.with_borrow_mut(|state| {
                (
                    std::mem::take(&mut state.font),
                    state.colours.take(),
                    std::mem::take(&mut state.icons),
                )
            });
            if font != 0 {
                // SAFETY: the font of the dialog, whose controls are gone.
                unsafe { DeleteObject(font as _) };
            }
            if let Some(colours) = colours {
                colours.release();
            }
            destroy_icons(icons);
            0
        }
        // SAFETY: the arguments are those that Windows gave.
        _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
}

/// The person went into the field of the dialog, or left it: the frame of
/// the field and the field are drawn again.
fn field_focus(window: HWND, focused: bool) {
    // No panic inside a message of Windows: a borrow that is taken leaves
    // the frame as it is.
    let frame = DIALOG.with(|state| {
        let mut state = state.try_borrow_mut().ok()?;
        state.field_focused = focused;
        state.field_frame
    });
    let Some(frame) = frame else {
        return;
    };
    let frame = RECT {
        left: frame.left,
        top: frame.top,
        right: frame.right,
        bottom: frame.bottom,
    };
    // SAFETY: a window of ours, a valid RECT.
    unsafe {
        RedrawWindow(
            window,
            &frame,
            std::ptr::null_mut(),
            RDW_ERASE | RDW_INVALIDATE | RDW_ALLCHILDREN,
        )
    };
}

/// Draws the frame of the field of a dialog, as a text field of Windows 11
/// has it: corners that are round, a thin line around it, and a stronger
/// line under it, which is thicker and has the accent colour while the
/// person types. The field itself is a control with no edge inside it.
fn paint_field(window: HWND, context: HDC) {
    let picked = DIALOG.with_borrow(|state| {
        let colours = state.colours.as_ref()?;
        let frame = state.field_frame?;
        let focused = state.field_focused;
        Some((
            frame,
            focused,
            colours.field_fill(focused).brush,
            colours.field_border,
            if focused {
                colours.accent
            } else {
                colours.field_line
            },
        ))
    });
    let Some((frame, focused, fill, border, line)) = picked else {
        return;
    };
    let (diameter, thickness) = look::field_frame(window_dpi(window), focused);
    let under = RECT {
        left: frame.left,
        top: frame.bottom - thickness,
        right: frame.right,
        bottom: frame.bottom,
    };
    // SAFETY: the device context that Windows gave; the pen, the brush and
    // the region are made here and deleted after the context is as it was.
    unsafe {
        let pen = CreatePen(PS_SOLID, 1, border);
        let line = CreateSolidBrush(line);
        // The shape of the frame: the line under it follows its corners.
        let shape = CreateRoundRectRgn(
            frame.left,
            frame.top,
            frame.right + 1,
            frame.bottom + 1,
            diameter,
            diameter,
        );
        let saved = SaveDC(context);
        SelectObject(context, pen);
        SelectObject(context, fill as _);
        RoundRect(
            context,
            frame.left,
            frame.top,
            frame.right,
            frame.bottom,
            diameter,
            diameter,
        );
        ExtSelectClipRgn(context, shape, RGN_AND);
        FillRect(context, &under, line);
        RestoreDC(context, saved);
        DeleteObject(shape);
        DeleteObject(line);
        DeleteObject(pen);
    }
}

fn finish(window: HWND, pressed: usize) {
    // What the field holds, read before the window goes, and with no borrow:
    // the field gets a message.
    let answer = DIALOG.with_borrow(|state| state.field).then(|| {
        // SAFETY: the field of this dialog, or null, which has no text.
        control_text(unsafe { GetDlgItem(window, FIELD_ID as i32) })
    });
    DIALOG.with_borrow_mut(|state| {
        state.pressed = Some(pressed);
        state.answer = answer;
    });
    // SAFETY: the window is a dialog of this thread.
    unsafe { DestroyWindow(window) };
}

/// The text of a control.
fn control_text(control: HWND) -> String {
    // SAFETY: plain call; 0 for a window that is gone.
    let length = unsafe { GetWindowTextLengthW(control) }.max(0) as usize;
    let mut text = vec![0u16; length + 1];
    // SAFETY: the buffer has `text.len()` characters, the 0 at the end
    // among them.
    let copied = unsafe { GetWindowTextW(control, text.as_mut_ptr(), text.len() as i32) };
    String::from_utf16_lossy(&text[..(copied.max(0) as usize).min(length)])
}

/// The longest path that the file dialog gives, in UTF-16 characters, with
/// the 0 at its end: the longest path of Windows.
const PATH_LEN: usize = 32768;

/// Asks for a file in the dialog of Windows, which `owner` owns: the
/// dialog is in front of no other window of the tray icon, and has the
/// look and the scale that Windows gives it. It opens in the Downloads
/// folder; after a first file, Windows opens it where the person last
/// chose one. `Ok(None)`: the person closed it.
fn choose_file(owner: Window, question: &FileQuestion) -> io::Result<Option<PathBuf>> {
    use std::os::windows::ffi::OsStringExt;

    let title = wide(&question.title);
    let filter = look::file_filter(&question.filters);
    let folder = downloads_folder();
    let mut file = vec![0u16; PATH_LEN];
    // SAFETY: the reserved pointer is null. The dialog uses the shell's
    // objects; a thread that has them already keeps what it has.
    let ready = unsafe {
        CoInitializeEx(
            std::ptr::null(),
            (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32,
        )
    };
    let mut asked = OPENFILENAMEW {
        lStructSize: size_of::<OPENFILENAMEW>() as u32,
        hwndOwner: owner.handle(),
        lpstrFilter: filter.as_ptr(),
        nFilterIndex: 1,
        lpstrFile: file.as_mut_ptr(),
        nMaxFile: file.len() as u32,
        lpstrInitialDir: folder
            .as_ref()
            .map_or(std::ptr::null(), |folder| folder.as_ptr()),
        lpstrTitle: title.as_ptr(),
        Flags: OFN_EXPLORER
            | OFN_FILEMUSTEXIST
            | OFN_PATHMUSTEXIST
            | OFN_HIDEREADONLY
            | OFN_NOCHANGEDIR
            | OFN_DONTADDTORECENT,
        ..OPENFILENAMEW::default()
    };
    // SAFETY: the structure has its size; its strings end with 0 (the
    // filter with two) and live for the call, and `file` has `nMaxFile`
    // characters, the first of them 0: no name is suggested.
    let chosen = unsafe { GetOpenFileNameW(&mut asked) } != 0;
    // SAFETY: plain call; 0 after a dialog that the person closed.
    let error = if chosen {
        0
    } else {
        unsafe { CommDlgExtendedError() }
    };
    if ready >= 0 {
        // SAFETY: pairs with the call above, which succeeded.
        unsafe { CoUninitialize() };
    }
    if error != 0 {
        return Err(io::Error::other(format!(
            "the file dialog failed (0x{error:04x})"
        )));
    }
    Ok(chosen.then(|| {
        let length = file.iter().position(|unit| *unit == 0).unwrap_or(0);
        PathBuf::from(std::ffi::OsString::from_wide(&file[..length]))
    }))
}

/// The Downloads folder of the person, with a 0 at its end. `None`: Windows
/// did not say; the dialog then opens where it likes.
fn downloads_folder() -> Option<Vec<u16>> {
    let mut text: *mut u16 = std::ptr::null_mut();
    // SAFETY: the id of a known folder, no flags, the token of this user;
    // `text` takes a string that the caller frees.
    let result =
        unsafe { SHGetKnownFolderPath(&FOLDERID_Downloads, 0, std::ptr::null_mut(), &mut text) };
    let folder = (result >= 0 && !text.is_null()).then(|| {
        // SAFETY: a string of Windows that ends with 0, read up to it.
        unsafe {
            let length = (0..).take_while(|at| *text.add(*at) != 0).count();
            let mut folder = std::slice::from_raw_parts(text, length).to_vec();
            folder.push(0);
            folder
        }
    });
    // SAFETY: the string of the call above, or null.
    unsafe { CoTaskMemFree(text.cast()) };
    folder
}

/// The font of message boxes, at the scale `dpi`.
fn message_font(dpi: u32) -> HFONT {
    font_at(dpi, |_| {})
}

/// The font of message boxes at the scale `dpi`, changed by `change`.
fn font_at(dpi: u32, change: impl FnOnce(&mut LOGFONTW)) -> HFONT {
    let mut metrics = NONCLIENTMETRICSW {
        cbSize: size_of::<NONCLIENTMETRICSW>() as u32,
        ..NONCLIENTMETRICSW::default()
    };
    // SAFETY: `metrics` is a valid NONCLIENTMETRICSW of the size given.
    let read = unsafe {
        SystemParametersInfoForDpi(
            SPI_GETNONCLIENTMETRICS,
            metrics.cbSize,
            (&raw mut metrics).cast(),
            0,
            dpi,
        )
    };
    if read == 0 {
        return std::ptr::null_mut();
    }
    let mut font = metrics.lfMessageFont;
    change(&mut font);
    // SAFETY: a font of the metrics. The window deletes it when its scale
    // changes and at its end.
    unsafe { CreateFontIndirectW(&font) }
}

/// The height of `text` in `font`, broken into lines of `width`.
fn measure(text: &[u16], width: i32, font: HFONT) -> i32 {
    measure_with(text, width, font, DT_WORDBREAK).1
}

/// The size of `text` in `font` drawn with `format` in `width`, as a static
/// control of that style draws it: `DT_WORDBREAK` for one that breaks its
/// lines (`DT_EDITCONTROL` too for one that breaks a long word), and
/// `DT_SINGLELINE` for one line.
fn measure_with(text: &[u16], width: i32, font: HFONT, format: u32) -> (i32, i32) {
    let mut rect = RECT {
        left: 0,
        top: 0,
        right: width,
        bottom: 0,
    };
    // SAFETY: the screen's device context, given back below; the text is
    // NUL-terminated (-1).
    unsafe {
        let context = GetDC(std::ptr::null_mut());
        let before = SelectObject(context, font);
        DrawTextW(
            context,
            text.as_ptr(),
            -1,
            &mut rect,
            DT_CALCRECT | DT_NOPREFIX | format,
        );
        SelectObject(context, before);
        ReleaseDC(std::ptr::null_mut(), context);
    }
    (rect.right - rect.left, rect.bottom - rect.top)
}

/// The width of `text` in `font`, on one line.
fn text_width(text: &[u16], font: HFONT) -> i32 {
    measure_with(text, 0, font, DT_SINGLELINE).0
}

/// The logo of the program for a window, at `size` pixels. Null: it could
/// not be made.
fn logo_icon(size: i32) -> HICON {
    icon_of(super::ICON, size)
}

/// The icon of the file `ico` at `size` pixels, from its image of that
/// size, or made smaller from the next larger one. Null: it could not be
/// made.
fn icon_of(ico: &[u8], size: i32) -> HICON {
    let size = size.max(1);
    let Some((_, image)) = super::icon_image(ico, size as u32) else {
        return std::ptr::null_mut();
    };
    // SAFETY: the bytes are an icon image of the resource format (a 32-bit
    // image or a PNG), and live for the call.
    unsafe {
        CreateIconFromResourceEx(
            image.as_ptr(),
            image.len() as u32,
            1,
            0x0003_0000,
            size,
            size,
            LR_DEFAULTCOLOR,
        )
    }
}

/// The icon of the file `ico` at `size` pixels with the badge of `health`:
/// its image of that size with the badge drawn on it. Without such an
/// image, the icon alone.
fn badged_icon(ico: &[u8], size: i32, health: Health, faded: bool) -> HICON {
    let size = size.max(1);
    let image = super::icon_dib(ico, size as u32)
        .and_then(|(_, image)| badge::badged_dib(image, health, faded));
    let Some(image) = image else {
        return icon_of(ico, size);
    };
    // SAFETY: the bytes are an icon image of the resource format (a 32-bit
    // image), and live for the call.
    unsafe {
        CreateIconFromResourceEx(
            image.as_ptr(),
            image.len() as u32,
            1,
            0x0003_0000,
            size,
            size,
            LR_DEFAULTCOLOR,
        )
    }
}

/// `icon`, or the stock icon of a program when the logo could not be made.
fn or_stock_icon(icon: HICON) -> HICON {
    if !icon.is_null() {
        return icon;
    }
    // SAFETY: a stock icon: no module, and an id in place of a name.
    unsafe { LoadIconW(std::ptr::null_mut(), IDI_APPLICATION) }
}

/// The icons of the classes of windows, at the scale of the sign-in. Each
/// dialog has its own at the scale of its screen.
fn class_icons() -> (HICON, HICON) {
    static ICONS: std::sync::OnceLock<(usize, usize)> = std::sync::OnceLock::new();
    let (large, small) = *ICONS.get_or_init(|| {
        // SAFETY: plain calls.
        unsafe {
            let dpi = GetDpiForSystem();
            (
                logo_icon(GetSystemMetricsForDpi(SM_CXICON, dpi)) as usize,
                logo_icon(GetSystemMetricsForDpi(SM_CXSMICON, dpi)) as usize,
            )
        }
    });
    (or_stock_icon(large as HICON), or_stock_icon(small as HICON))
}
