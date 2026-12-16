//! The tray icon on Windows: an icon in the notification area of the
//! taskbar (`Shell_NotifyIconW`) whose menu is [`model::menu`], built again
//! each time it opens. A click on the icon, left or right, opens the menu.
//!
//! The icon needs a window for its messages: [`run`] makes a hidden window
//! and runs its message loop on the main thread. As before November, the
//! state of the tray icon is a thread-local of that thread, because the
//! window procedure is a plain function. Each click runs on a thread of its
//! own (a worker), so the menu never waits: the dialogs of a worker are
//! windows of that thread, and its notifications are balloons of the icon.
//! A click on a balloon opens the details of its run.
//!
//! A connect, a sign-in and a disconnect show their steps in the submenu
//! of their app; the step that waits for the person is a balloon.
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
mod review_window;
mod rich_text;
mod theme;

use std::cell::RefCell;
use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tracing::{info, warn};
use windows_sys::Win32::Foundation::{
    COLORREF, GlobalFree, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM,
};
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
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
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
    FOLDERID_Downloads, NIF_ICON, NIF_INFO, NIF_MESSAGE, NIF_TIP, NIIF_INFO, NIIF_LARGE_ICON,
    NIIF_USER, NIIF_WARNING, NIM_ADD, NIM_DELETE, NIM_MODIFY, NIN_BALLOONUSERCLICK,
    NOTIFYICONDATAW, SHGetKnownFolderPath, Shell_NotifyIconW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    AppendMenuW, BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CreateIconFromResourceEx, CreatePopupMenu,
    CreateWindowExW, DefWindowProcW, DestroyIcon, DestroyWindow, DispatchMessageW, EC_LEFTMARGIN,
    EC_RIGHTMARGIN, EN_KILLFOCUS, EN_SETFOCUS, ES_AUTOHSCROLL, ES_AUTOVSCROLL, ES_MULTILINE,
    ES_READONLY, GetClientRect, GetCursorPos, GetDlgCtrlID, GetDlgItem, GetMessageW,
    GetWindowTextLengthW, GetWindowTextW, HICON, HMENU, ICON_BIG, ICON_SMALL, IDC_ARROW, IDCANCEL,
    IDI_APPLICATION, IDI_WARNING, IDOK, IMAGE_ICON, IsDialogMessageW, LR_DEFAULTCOLOR, LoadCursorW,
    LoadIconW, LoadImageW, MF_CHECKED, MF_GRAYED, MF_POPUP, MF_SEPARATOR, MF_STRING, MSG,
    MoveWindow, NONCLIENTMETRICSW, PostMessageW, PostQuitMessage, RegisterClassExW,
    RegisterWindowMessageW, SM_CXICON, SM_CXSMICON, SPI_GETNONCLIENTMETRICS, SW_SHOW,
    SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW, SetForegroundWindow, SetTimer, SetWindowPos,
    ShowWindow, TPM_RETURNCMD, TPM_RIGHTBUTTON, TrackPopupMenu, TranslateMessage, WM_APP, WM_CLOSE,
    WM_COMMAND, WM_CTLCOLORBTN, WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC, WM_DESTROY, WM_DPICHANGED,
    WM_ERASEBKGND, WM_LBUTTONUP, WM_MENUSELECT, WM_NULL, WM_RBUTTONUP, WM_SETFONT, WM_SETICON,
    WM_SETTINGCHANGE, WM_SYSCOLORCHANGE, WM_THEMECHANGED, WM_TIMER, WNDCLASSEXW, WS_CAPTION,
    WS_CHILD, WS_EX_APPWINDOW, WS_EX_CLIENTEDGE, WS_EX_DLGMODALFRAME, WS_OVERLAPPED, WS_POPUP,
    WS_SYSMENU, WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
};

use super::actions::sessions::{Confirmed, ReviewWindow};
use super::actions::{
    self, After, AtLogin, Desktop, FileQuestion, Notice, Prompts, Question, Runs, Seams,
    TextQuestion,
};
use super::badge;
use super::brand;
use super::child::ChildProgram;
use super::handover::{Listener, Message};
use super::login::{self, TrayLogin};
use super::look::{self, Look, Paint};
use super::model::{self, Action, Entry, Health, Icon, Mark, PRODUCT};
use super::sessions_watch::Watch;
use super::snapshot::{self, Asked, Check, Face, Sources};
use super::status::Tracked;
use super::{START_WAIT, TrayArgs};
use crate::bridge::autostart::SystemRunKey;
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
/// The watch of the sessions asks to offer their review.
const OFFER_SESSIONS_MESSAGE: u32 = WM_APP + 5;
/// A run changed or ended: the menu that is open shows it.
const MENU_CHANGED_MESSAGE: u32 = WM_APP + 6;
/// The id of the icon of the window, and of its timer.
const ICON_ID: u32 = 1;
const TIMER_ID: usize = 1;
/// How often the tooltip is brought up to date, and a switch of the
/// context in a terminal is seen.
const REFRESH_INTERVAL: Duration = Duration::from_secs(3);
/// The text of a static control, as a dialog has it: `&` is not a mnemonic.
const SS_NOPREFIX: u32 = 0x80;
/// The format of a text with UTF-16 characters on the clipboard.
const CF_UNICODETEXT: u32 = 13;
/// A static control of one line: a text that is too long ends with "…".
const SS_ENDELLIPSIS: u32 = 0x4000;
/// The ids of the controls of a dialog: the text, the box of the details,
/// the field of a dialog that asks for a text, the line under that field,
/// and the buttons from `FIRST_BUTTON` up.
const TEXT_ID: usize = 10;
const DETAILS_ID: usize = 11;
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
    login: TrayLogin<SystemRunKey>,
    /// The last check of the current Archestra.
    check: Mutex<Option<Check>>,
    /// The details of the last notification, for a click on it.
    details: Mutex<Option<(String, Vec<String>)>>,
    /// The program that the runs start: this one.
    program: PathBuf,
    /// The steps that waited for the person, notified once each.
    prompts: Prompts,
    /// The hosts window that is open ([`hosts_window`]): its handle, 0
    /// with none.
    hosts_window: Mutex<usize>,
    /// What the apps said of their setups the last time they were asked.
    asked: Mutex<Vec<Asked>>,
    /// Wakes the check of the current Archestra.
    wake: Mutex<Sender<()>>,
    /// Offers the review of the Claude Code sessions, once for each
    /// context.
    sessions: Arc<Watch>,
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

    fn product(&self) -> String {
        super::product(&self.home)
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
/// area: the one in it, and the large ones of the notifications. The
/// handles are numbers: the workers show notifications too.
struct TrayIcons {
    dpi: u32,
    /// The brand they are of ([`brand::follow`]), and whether they are the
    /// ones for a dark taskbar.
    revision: u64,
    dark: bool,
    /// The one in the notification area, with the badge of each state of
    /// the connection, in the order of [`HEALTHS`].
    tray: [usize; HEALTHS.len()],
    /// The logo, for a notification of a run that went well.
    logo: usize,
    /// The warning of the system, for one that did not.
    warning: usize,
}

impl TrayIcons {
    /// The icons of the current deployment at `dpi`: from its stored icon
    /// (the one for dark surfaces on a dark taskbar), else from the logo of
    /// the program.
    fn at(dpi: u32, revision: u64, dark: bool) -> Self {
        let ico = brand::current().ico(dark);
        // SAFETY: plain calls.
        let (small, large) = unsafe {
            (
                GetSystemMetricsForDpi(SM_CXSMICON, dpi),
                GetSystemMetricsForDpi(SM_CXICON, dpi),
            )
        };
        let notification = look::notification_icon_size(large);
        Self {
            dpi,
            revision,
            dark,
            tray: HEALTHS.map(|health| badged_icon(&ico, small, health) as usize),
            logo: icon_of(&ico, notification) as usize,
            warning: warning_icon(notification) as usize,
        }
    }

    /// The icon that shows `health`.
    fn tray(&self, health: Health) -> usize {
        let index = HEALTHS.iter().position(|of| *of == health);
        self.tray[index.unwrap_or_default()]
    }

    fn destroy(&self) {
        for icon in self.tray.into_iter().chain([self.logo, self.warning]) {
            if icon != 0 {
                // SAFETY: an icon that this made, not a shared one.
                unsafe { DestroyIcon(icon as HICON) };
            }
        }
    }
}

/// The states of the connection that the icon shows.
const HEALTHS: [Health; 4] = [
    Health::NotConnected,
    Health::Connecting,
    Health::Connected,
    Health::Failed,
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
    // Started by the Run key, the program got a console window of its own:
    // close it. A console that it shares (a terminal) stays.
    crate::bridge::win32::close_own_console();

    let login = login::of_this_user(home);
    let wait = if args.after_update {
        START_WAIT
    } else {
        Duration::ZERO
    };
    let lock = match super::prepare(home, wait, &login) {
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
    match show(home, args, login) {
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
fn show(home: &Path, args: TrayArgs, login: TrayLogin<SystemRunKey>) -> io::Result<()> {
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
        icons: Mutex::new(TrayIcons::at(
            tray_dpi(window),
            brand::follow(home),
            theme::taskbar_is_dark(),
        )),
        runs: Runs::default(),
        login,
        check: Mutex::new(None),
        details: Mutex::new(None),
        program: std::env::current_exe()?,
        prompts: Prompts::default(),
        hosts_window: Mutex::new(0),
        asked: Mutex::default(),
        wake: Mutex::new(wake),
        sessions: Watch::start(home, {
            let window = Window::of(window);
            move || window.post(OFFER_SESSIONS_MESSAGE)
        }),
    });
    let (inbox_sender, inbox) = mpsc::channel();
    let face = face_now(&shared);
    // At login the taskbar may not be there yet: the timer tries again.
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
    if args.after_setup {
        balloon(&shared, actions::set_up_notice(home));
    } else if args.after_update {
        balloon(&shared, actions::updated_notice());
    }
    // SAFETY: the window is ours; no timer procedure: WM_TIMER comes to it.
    unsafe { SetTimer(window, TIMER_ID, REFRESH_INTERVAL.as_millis() as u32, None) };
    // One "Start at login" for everything: a tray icon of before left the
    // MCP bridge with a switch of its own.
    actions::keep_bridge_login(home, shared.login.is_on(), &OsBridge, &shared.runs);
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
/// answer, each wait with its jitter ([`snapshot::check_wait`]), and
/// starts again from a program that an update installed meanwhile
/// ([`super::instance::restart_for_installed`]). The badge
/// of the icon follows the network.
/// The connected apps are asked whether they are signed in at the start,
/// after a switch, and every ten minutes: that runs their commands.
fn check_now_and_then(shared: Arc<Shared>, woken: Receiver<()>) {
    std::thread::spawn(move || {
        let mut asked_apps: Option<Instant> = None;
        loop {
            let check = current_base_url(&shared.home)
                .map(|base_url| snapshot::check(&shared.home, &base_url));
            let wait = snapshot::check_wait(check.as_ref(), fastrand::f64());
            *shared.check.lock().unwrap_or_else(PoisonError::into_inner) = check;
            // An update installed another program while the tray icon ran:
            // it starts again from it, when no run or dialog is open.
            if super::instance::restart_for_installed(
                &shared.home,
                super::instance::at_start(&shared.home),
                shared.runs.quiet(),
            ) {
                shared.window.post(RESTART_MESSAGE);
            }
            if asked_apps.is_none_or(|at| at.elapsed() >= snapshot::ASK_APPS_INTERVAL) {
                shared.ask_apps();
                asked_apps = Some(Instant::now());
            }
            match woken.recv_timeout(wait) {
                Ok(()) => {
                    while woken.try_recv().is_ok() {}
                    asked_apps = None;
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return,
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
            if !menu_tip::timer(wparam) {
                refresh();
                menu_changed(window);
            }
        }
        // The selection of the open menu moved: the tooltip follows it.
        WM_MENUSELECT => menu_tip::selected(wparam, lparam),
        ICON_MESSAGE => {
            // The low word of `lparam` is the mouse message on the icon, or
            // the click on a balloon.
            let event = (lparam & 0xffff) as u32;
            if event == WM_LBUTTONUP || event == WM_RBUTTONUP {
                show_menu(window);
            } else if event == NIN_BALLOONUSERCLICK {
                show_details();
            }
        }
        INBOX_MESSAGE => take_messages(),
        MENU_CHANGED_MESSAGE => menu_changed(window),
        OFFER_SESSIONS_MESSAGE => {
            if let Some(shared) = with_shared(Arc::clone) {
                work(shared, |seams| {
                    actions::sessions::offer(seams);
                    After::Nothing
                });
            }
        }
        RESTART_MESSAGE => restart(),
        QUIT_MESSAGE => quit(),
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
    // Another deployment, another name or icon of this one, or a taskbar
    // that went dark or light: the icons are made again too, and the
    // entries of the desktop app in Windows follow the name and the icon.
    let revision = brand::follow(&shared.home);
    let dark = theme::taskbar_is_dark();
    let (rescaled, rebranded) = {
        let icons = shared.icons();
        (
            icons.dpi != dpi || icons.dark != dark,
            icons.revision != revision,
        )
    };
    let before = (rescaled || rebranded)
        .then(|| std::mem::replace(&mut *shared.icons(), TrayIcons::at(dpi, revision, dark)));
    if rebranded {
        super::list_among_the_apps(&shared.home);
    }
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
    snapshot::face(&shared.home, check.as_ref())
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
            Message::SetUp => balloon(&shared, actions::set_up_notice(&shared.home)),
            Message::Show => balloon(&shared, actions::running_notice(&shared.home)),
            Message::Quit => return quit(),
        }
    }
}

/// Builds the menu from the state, shows it at the pointer, and does what
/// the person picked. A menu whose lines changed while it was open opens
/// again at the same point.
fn show_menu(window: HWND) {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let mut at = None;
    let action = loop {
        let entries = menu_entries(&shared);
        match popup(window, entries, at) {
            open_menu::Closed::Picked(action) => break action,
            open_menu::Closed::Reopen(point) => at = Some(point),
            open_menu::Closed::Nothing => return,
        }
    };
    match action {
        // On this thread: the menu is the GUI.
        Action::Quit => quit(),
        Action::ManageHosts => hosts_window::show(&shared),
        action => work(shared, move |seams| actions::perform(&action, seams)),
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
    let changed = open_menu::change(entries, tray_dpi(window), |entries| {
        let mut actions = Vec::new();
        let mut icons = menu_icons::MenuIcons::at(point, tray_dpi(window));
        let menu = build_menu(entries, &mut actions, &mut icons)?;
        Some((menu, actions, icons))
    });
    if let Some(actions) = changed {
        menu_tip::begin(window, &tips_of(&actions), tray_dpi(window));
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
        at_login: shared.login.is_on(),
        upload: true,
        // A menu of Windows draws a bitmap before any line.
        signs: true,
    });
    model::menu(&state)
}

/// Runs `job` on a worker thread, with the seams of this computer.
fn work(shared: Arc<Shared>, job: impl FnOnce(&Seams<'_>) -> After + Send + 'static) {
    std::thread::spawn(move || {
        // The restart after an update waits for it ([`Runs::quiet`]).
        let _working = shared.runs.work();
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
            at_login: &shared.login,
            runs: &shared.runs,
        };
        let after = job(&seams);
        // The run ended: the menu that is open shows its end.
        shared.window.post(MENU_CHANGED_MESSAGE);
        // One "Start at login" for everything: the MCP bridge follows the
        // tray icon, after a run that put it there and after the switch.
        actions::keep_bridge_login(&shared.home, shared.login.is_on(), &OsBridge, &shared.runs);
        // A run may have changed a setup or the context: the menu shows
        // them as they are now, and a new context may offer the review of
        // the sessions.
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
    let Some(menu) = build_menu(&entries, &mut actions, &mut icons) else {
        return open_menu::Closed::Nothing;
    };
    menu_tip::begin(window, &tips_of(&actions), tray_dpi(window));
    open_menu::opened(menu, point, entries, actions, icons);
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
/// on it.
fn tips_of(actions: &[Action]) -> Vec<(u32, String)> {
    actions
        .iter()
        .zip(1u32..)
        .filter_map(|(action, id)| Some((id, model::help(action)?)))
        .collect()
}

/// A menu of the entries, its submenus included. The id of an item is its
/// place in `actions`, plus 1. The line of an app has its logo before its
/// label, from `icons`.
fn build_menu(
    entries: &[Entry],
    actions: &mut Vec<Action>,
    icons: &mut menu_icons::MenuIcons,
) -> Option<HMENU> {
    // SAFETY: plain call; null is the failure.
    let menu = unsafe { CreatePopupMenu() };
    if menu.is_null() {
        return None;
    }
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
            Entry::Separator => append(MF_SEPARATOR, 0, None),
            Entry::Item {
                label,
                action,
                mark,
                icon,
            } => {
                let id = match action {
                    Some(action) => {
                        actions.push(action.clone());
                        actions.len()
                    }
                    None => 0,
                };
                let checked = if *mark == Mark::Check(true) {
                    MF_CHECKED
                } else {
                    0
                };
                // A line with no action (a host during a run) is greyed.
                let greyed = if action.is_none() { MF_GRAYED } else { 0 };
                append(MF_STRING | checked | greyed, id, Some(&menu_text(label)));
                if let Some(icon) = icon {
                    icons.set_on_last(menu, *icon);
                }
            }
            Entry::Submenu {
                label,
                detail,
                icon,
                entries,
            } => {
                let Some(submenu) = build_menu(entries, actions, icons) else {
                    continue;
                };
                let text = match detail {
                    // A tab puts the detail at the right edge.
                    Some(detail) => format!("{}\t{}", menu_text(label), menu_text(detail)),
                    None => menu_text(label),
                };
                append(MF_STRING | MF_POPUP, submenu as usize, Some(&text));
                if let Some(icon) = icon {
                    icons.set_on_last(menu, *icon);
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
            Entry::Stated { label, sign } => {
                // Not greyed and not disabled: Windows 11 draws the
                // bitmap and the text of both in grey, and the sign is its
                // colour. A line with no id: a click on it closes the menu
                // and does nothing.
                append(MF_STRING, 0, Some(&menu_text(label)));
                icons.set_on_last(menu, Icon::sign(*sign));
            }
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
    match crate::bridge::autostart::spawn_detached(&super::program_to_start(&home), &arguments) {
        Ok(_) => quit(),
        Err(error) => {
            warn!(%error, "the tray icon did not start again");
            if let Some(shared) = with_shared(Arc::clone) {
                let text = actions::restart_to_use(&shared.product());
                balloon(
                    &shared,
                    Notice {
                        text,
                        details: Vec::new(),
                        failed: true,
                    },
                );
            }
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
    let mut data = icon_data(shared, &icons, face.health);
    data.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
    copy_text(&mut data.szTip, &face.tooltip);
    // SAFETY: `data` is filled in and lives for the call; the taskbar
    // copies the icon, which the lock keeps until then.
    if unsafe { Shell_NotifyIconW(action, &data) } == 0 {
        return Err(io::Error::other("Shell_NotifyIconW failed"));
    }
    Ok(())
}

fn icon_data(shared: &Shared, icons: &TrayIcons, health: Health) -> NOTIFYICONDATAW {
    NOTIFYICONDATAW {
        cbSize: size_of::<NOTIFYICONDATAW>() as u32,
        hWnd: shared.window.handle(),
        uID: ICON_ID,
        uCallbackMessage: ICON_MESSAGE,
        hIcon: or_stock_icon(icons.tray(health) as HICON),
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

/// A notification: a balloon of the icon, which Windows 10 and 11 show as a
/// toast. A click on it shows the details of its run.
fn balloon(shared: &Shared, notice: Notice) {
    // In the log too: a notification that was missed can be read there.
    info!(text = %notice.text, failed = notice.failed, "a notification");
    let mut text = notice.text.clone();
    if notice.failed && !notice.details.is_empty() {
        text.push_str("\nClick for the details.");
    }
    *shared
        .details
        .lock()
        .unwrap_or_else(PoisonError::into_inner) =
        (!notice.details.is_empty()).then(|| (notice.text.clone(), notice.details.clone()));
    let icons = shared.icons();
    // A notification leaves the icon as it is: no badge is read here.
    let mut data = icon_data(shared, &icons, Health::NotConnected);
    data.uFlags = NIF_INFO;
    // A large icon of our own, made at the size the notification shows it:
    // the logo, or the warning of the system for a run that failed. Without
    // it, the stock icon of the system, which Windows sizes itself.
    let icon = if notice.failed {
        icons.warning
    } else {
        icons.logo
    };
    data.dwInfoFlags = if icon != 0 {
        data.hBalloonIcon = icon as HICON;
        NIIF_USER | NIIF_LARGE_ICON
    } else if notice.failed {
        NIIF_WARNING | NIIF_LARGE_ICON
    } else {
        NIIF_INFO | NIIF_LARGE_ICON
    };
    copy_text(&mut data.szInfo, &text);
    copy_text(&mut data.szInfoTitle, &shared.product());
    // SAFETY: `data` is filled in and lives for the call; the lock keeps
    // the icons until the taskbar has copied them.
    if unsafe { Shell_NotifyIconW(NIM_MODIFY, &data) } == 0 {
        warn!(text = %notice.text, "the notification could not be shown");
    }
}

/// The details of the last notification, in a dialog of a thread of its
/// own.
fn show_details() {
    let Some(shared) = with_shared(Arc::clone) else {
        return;
    };
    let Some((text, details)) = shared
        .details
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
    else {
        return;
    };
    std::thread::spawn(move || {
        dialog(&Dialog {
            title: shared.product(),
            text,
            details: Some(details),
            field: None,
            note: None,
            buttons: vec!["Copy".to_owned(), "Close".to_owned()],
            copy: Some(0),
        });
    });
}

/// The desktop of a worker: its dialogs are windows of its thread.
struct WinDesktop {
    shared: Arc<Shared>,
}

impl Desktop for WinDesktop {
    fn ask(&self, question: &Question) -> bool {
        dialog(&Dialog {
            title: self.shared.product(),
            text: question.text.clone(),
            details: None,
            field: None,
            note: None,
            buttons: vec![question.yes.clone(), question.no.clone()],
            copy: None,
        }) == Some(0)
    }

    fn tell(&self, text: &str) {
        dialog(&Dialog {
            title: self.shared.product(),
            text: text.to_owned(),
            details: None,
            field: None,
            note: None,
            buttons: vec!["OK".to_owned()],
            copy: None,
        });
    }

    /// The window of a dialog with one field. Its text names the field,
    /// and its note is a line under the field.
    fn ask_text(&self, question: &TextQuestion) -> Option<String> {
        let pressed = dialog(&Dialog {
            title: question.title.clone(),
            text: question.label.clone(),
            details: None,
            field: Some(question.text.clone()),
            note: question.note.clone(),
            buttons: vec![question.yes.clone(), question.no.clone()],
            copy: None,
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
        balloon(&self.shared, notice);
    }

    fn open(&self, url: &str) -> bool {
        crate::bridge::open_url::open_url(url)
    }

    /// The menu shows the steps, also while it is open; the step that
    /// waits for the person is a notification.
    fn status_changed(&self, tracked: &Arc<Tracked>) {
        self.shared.window.post(MENU_CHANGED_MESSAGE);
        if let Some(notice) = self.shared.prompts.notice(tracked) {
            balloon(&self.shared, notice);
        }
    }

    fn review_sessions(&self, window: ReviewWindow) -> Option<Confirmed> {
        review_window::open(window)
    }
}

/// A dialog of a run that has no tray icon: its end, with its lines.
pub(super) fn tell(title: &str, text: &str, details: &[String]) {
    let lines = !details.is_empty();
    dialog(&Dialog {
        title: title.to_owned(),
        text: text.to_owned(),
        details: lines.then(|| details.to_vec()),
        field: None,
        note: None,
        // As the details of a notification.
        buttons: if lines {
            vec!["Copy".to_owned(), "Close".to_owned()]
        } else {
            vec!["OK".to_owned()]
        },
        copy: lines.then_some(0),
    });
}

/// A dialog: a text, the lines of a run under it, and buttons. The first
/// button is the default one (Enter); Esc and the close box are the last.
struct Dialog {
    title: String,
    text: String,
    details: Option<Vec<String>>,
    /// A field of one line under the text, with this text in it, selected.
    /// The first button takes what the person typed.
    field: Option<String>,
    /// A line under the field, which the person reads and cannot change.
    note: Option<String>,
    buttons: Vec<String>,
    /// The button that copies the text and the details, and does not close.
    copy: Option<usize>,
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
    copy: Option<usize>,
    copied: String,
    /// The text and whether there are details: laid out again at another
    /// scale.
    text: Vec<u16>,
    details: bool,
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
    details: Fill,
    details_text: COLORREF,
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
            details: Fill::of(palette.details),
            details_text: colour(palette.details_text),
            footer: Fill::of(palette.footer),
            field: Fill::of(palette.field),
            field_active: Fill::of(palette.field_active),
            field_border: colour(palette.field_border),
            field_line: colour(palette.field_line),
            accent: colour(theme::accent(look)),
        }
    }

    fn release(&self) {
        for fill in [
            &self.content,
            &self.details,
            &self.footer,
            &self.field,
            &self.field_active,
        ] {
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
    let mut copied = dialog.text.clone();
    if let Some(details) = &dialog.details {
        let lines = details.join("\r\n");
        copied.push_str("\r\n\r\n");
        copied.push_str(&lines);
        child(
            "EDIT",
            &wide(&lines),
            (ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL) as u32 | WS_VSCROLL | WS_TABSTOP,
            WS_EX_CLIENTEDGE,
            DETAILS_ID,
        );
    }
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
            copy: dialog.copy,
            copied,
            text,
            details: dialog.details.is_some(),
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
    let (text, details, field, note, buttons) = DIALOG.with_borrow(|state| {
        (
            state.text.clone(),
            state.details,
            state.field,
            state.note,
            state.buttons,
        )
    });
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
        look::dialog_layout(dpi, details, &labels, text_height)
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
    if let Some(details) = layout.details {
        place(DETAILS_ID, details);
    }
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
        let controls = [DETAILS_ID, FIELD_ID]
            .into_iter()
            .chain((0..buttons).map(|index| FIRST_BUTTON + index));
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
            let (buttons, copy) = DIALOG.with_borrow(|state| (state.buttons, state.copy));
            let last = buttons.saturating_sub(1);
            let pressed = match id {
                _ if id == IDOK as usize => Some(0),
                _ if id == IDCANCEL as usize => Some(last),
                _ => id
                    .checked_sub(FIRST_BUTTON)
                    .filter(|index| *index < buttons),
            };
            match pressed {
                Some(index) if Some(index) == copy => {
                    let text = DIALOG.with_borrow(|state| state.copied.clone());
                    if let Err(error) = copy_to_clipboard(window, &text) {
                        warn!(%error, "the details were not copied");
                    }
                }
                Some(index) => finish(window, index),
                None => {}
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
        // The colours of the text, of the box of the details (read only, it
        // asks as a static control does), of the field, of the line under
        // it and around the buttons.
        WM_CTLCOLORSTATIC | WM_CTLCOLOREDIT | WM_CTLCOLORBTN => {
            // SAFETY: the control that asks.
            let id = unsafe { GetDlgCtrlID(lparam as HWND) } as usize;
            let picked = DIALOG.with_borrow(|state| {
                let colours = state.colours.as_ref()?;
                let (fill, text) = if message == WM_CTLCOLORBTN {
                    (&colours.footer, colours.text)
                } else if id == DETAILS_ID {
                    (&colours.details, colours.details_text)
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

fn copy_to_clipboard(window: HWND, text: &str) -> io::Result<()> {
    let units = wide(text);
    let bytes = units.len() * size_of::<u16>();
    // SAFETY: the clipboard is opened for this window and closed below; the
    // memory is written within its size, and the clipboard owns it after
    // SetClipboardData.
    unsafe {
        if OpenClipboard(window) == 0 {
            return Err(io::Error::last_os_error());
        }
        let result = (|| {
            EmptyClipboard();
            let memory = GlobalAlloc(GMEM_MOVEABLE, bytes);
            if memory.is_null() {
                return Err(io::Error::last_os_error());
            }
            let target = GlobalLock(memory).cast::<u16>();
            if target.is_null() {
                GlobalFree(memory);
                return Err(io::Error::last_os_error());
            }
            std::ptr::copy_nonoverlapping(units.as_ptr(), target, units.len());
            GlobalUnlock(memory);
            if SetClipboardData(CF_UNICODETEXT, memory).is_null() {
                GlobalFree(memory);
                return Err(io::Error::last_os_error());
            }
            Ok(())
        })();
        CloseClipboard();
        result
    }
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

/// The icon of the current deployment for a window, at `size` pixels: its
/// stored icon (the one for dark surfaces when the windows of apps are
/// dark), else the logo of the program. Null: it could not be made.
fn logo_icon(size: i32) -> HICON {
    icon_of(&brand::current().ico(theme::current().is_dark()), size)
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
fn badged_icon(ico: &[u8], size: i32, health: Health) -> HICON {
    let size = size.max(1);
    let image =
        super::icon_dib(ico, size as u32).and_then(|(_, image)| badge::badged_dib(image, health));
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

/// The warning icon of the system at `size` pixels. Null: none.
fn warning_icon(size: i32) -> HICON {
    // SAFETY: a stock icon: no module, and an id in place of a name. Not
    // shared, so that it has this size; `TrayIcons::destroy` destroys it.
    unsafe {
        LoadImageW(
            std::ptr::null_mut(),
            IDI_WARNING,
            IMAGE_ICON,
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

#[cfg(test)]
mod tests {
    use super::*;

    /// The offer of the review of the sessions, in its dialog: for a look
    /// (`--ignored`), not for a check.
    #[test]
    #[ignore = "opens a dialog on the desktop"]
    fn offer_dialog_for_a_look() {
        let question = actions::sessions::offer_question("Archestra");
        let pressed = dialog(&Dialog {
            title: "Archestra".to_owned(),
            text: question.text,
            details: None,
            field: None,
            note: None,
            buttons: vec![question.yes, question.no],
            copy: None,
        });
        println!("pressed: {pressed:?}");
    }
}
