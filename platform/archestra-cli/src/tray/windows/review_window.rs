//! The review wizard of the Claude Code sessions, in four steps:
//!
//! 1. The projects, each with a check box, and how many sessions to
//!    propose. The text says that single sessions come in the next step.
//! 2. The sessions of the selected projects, each with a check box.
//! 3. The rule files and skills that go with those sessions, each with a
//!    check box.
//! 4. The upload: a bar, how far it is, and what it printed, such as the
//!    sign-in of this computer.
//!
//! On the first two steps a search field finds the sessions with words the
//! person names, in their messages and Claude's answers; on the third it
//! finds the files with the words. "Leave out found" unchecks them.
//! The totals of what goes show under the list. Nothing goes before the
//! person confirms the second step; [`crate::sessions::Review`] keeps what
//! they choose.
//!
//! The first step says what the sessions are now: how many went, wait or
//! were left out, and how the last upload ended.
//!
//! The window runs on a thread of its own: the tray action that opened it
//! waits for the second step ([`open`]), then runs the upload and shows it
//! here through [`UploadView`]. The person can close the window while the
//! upload goes on. Opened again while an upload runs, from this window or
//! from a terminal, it shows that upload in its last step. There is one
//! window at most: opened again, it comes to the front. It looks as a
//! dialog does, through the dialog state of its thread ([`DIALOG`]), and
//! the person can make it larger.

use std::cell::RefCell;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, PoisonError};

use tracing::warn;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    DT_SINGLELINE, DeleteObject, FW_SEMIBOLD, HFONT, RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE,
    RedrawWindow, SetTextColor,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::Win32::UI::Controls::{
    CDDS_ITEMPREPAINT, CDDS_PREPAINT, CDRF_DODEFAULT, CDRF_NOTIFYITEMDRAW, EM_SETCUEBANNER,
    EM_SETMARGINS, ICC_LISTVIEW_CLASSES, ICC_PROGRESS_CLASS, INITCOMMONCONTROLSEX, LVCF_FMT,
    LVCF_TEXT, LVCF_WIDTH, LVCFMT_RIGHT, LVCOLUMNW, LVIF_STATE, LVIF_TEXT, LVIS_FOCUSED,
    LVIS_SELECTED, LVIS_STATEIMAGEMASK, LVITEMW, LVM_DELETEALLITEMS, LVM_GETHEADER,
    LVM_GETNEXTITEM, LVM_INSERTCOLUMNW, LVM_INSERTITEMW, LVM_SETBKCOLOR, LVM_SETCOLUMNWIDTH,
    LVM_SETEXTENDEDLISTVIEWSTYLE, LVM_SETITEMSTATE, LVM_SETITEMTEXTW, LVM_SETTEXTBKCOLOR,
    LVM_SETTEXTCOLOR, LVN_ITEMCHANGED, LVNI_SELECTED, LVS_EX_CHECKBOXES, LVS_EX_DOUBLEBUFFER,
    LVS_EX_FULLROWSELECT, LVS_EX_LABELTIP, LVS_NOSORTHEADER, LVS_REPORT, LVS_SHOWSELALWAYS,
    LVS_SINGLESEL, LVSCW_AUTOSIZE_USEHEADER, NM_CUSTOMDRAW, NMCUSTOMDRAW, NMHDR, NMLISTVIEW,
    PBM_SETBARCOLOR, PBM_SETBKCOLOR, PBM_SETPOS, PBM_SETRANGE32, PROGRESS_CLASSW, WC_LISTVIEWW,
};
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, GetFocus, SetFocus};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CB_ADDSTRING, CB_GETCURSEL, CB_SETCURSEL, CBN_SELCHANGE,
    CBS_DROPDOWNLIST, CallWindowProcW, CreateWindowExW, DestroyWindow, DispatchMessageW,
    EC_LEFTMARGIN, EC_RIGHTMARGIN, EN_CHANGE, ES_AUTOHSCROLL, ES_AUTOVSCROLL, ES_MULTILINE,
    ES_READONLY, GWLP_WNDPROC, GetClientRect, GetDlgItem, GetMessageW, GetWindowTextLengthW,
    GetWindowTextW, HMENU, IDC_ARROW, IDCANCEL, IDOK, IsDialogMessageW, KillTimer, LoadCursorW,
    MINMAXINFO, MSG, MoveWindow, PostMessageW, PostQuitMessage, RegisterClassExW, SW_HIDE,
    SW_RESTORE, SW_SHOW, SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW, SetForegroundWindow, SetTimer,
    SetWindowLongPtrW, SetWindowPos, SetWindowTextW, ShowWindow, TranslateMessage, WM_APP,
    WM_CLOSE, WM_COMMAND, WM_CTLCOLOREDIT, WM_CTLCOLORLISTBOX, WM_DESTROY, WM_DPICHANGED,
    WM_GETMINMAXINFO, WM_NOTIFY, WM_SETFONT, WM_SETTINGCHANGE, WM_SIZE, WM_SYSCOLORCHANGE,
    WM_THEMECHANGED, WM_TIMER, WNDCLASSEXW, WNDPROC, WS_BORDER, WS_CHILD, WS_MAXIMIZEBOX,
    WS_TABSTOP, WS_THICKFRAME, WS_VISIBLE, WS_VSCROLL,
};

use super::{
    DETAILS_ID, DIALOG, DIALOG_EX_STYLE, DIALOG_STYLE, DialogState, FIELD_ID, FIRST_BUTTON,
    SS_NOPREFIX, apply_look, class_icons, dialog_procedure, font_at, measure, measure_with,
    rich_text, set_window_icons, text_width, theme, window_dpi, work_area_at_pointer,
};
use crate::bridge::win32::wide;
use crate::sessions::{
    LIMITS, Limit, Look as PreviewLook, Preview, Progress, Review, ReviewRow, SearchResult, Totals,
    shown_size,
};
use crate::tray::actions::Cancel;
use crate::tray::actions::sessions::{
    Confirmed, ReviewWindow, UploadView, state_line, watched_end,
};
use crate::tray::look::{self, Area, ReviewPiece, ReviewRows, scaled};
use crate::tray::model::DREAMER_UPLOAD;
use crate::tray::status::End;

const CLASS_NAME: &str = "ArchestraTraySessions";
/// The read of the sessions ended: the lists show them.
const LOADED_MESSAGE: u32 = WM_APP + 20;
/// A search ended; `wparam` is its number.
const SEARCHED_MESSAGE: u32 = WM_APP + 21;
/// The upload printed a line, or ended.
const UPLOAD_MESSAGE: u32 = WM_APP + 22;
/// The preview of the selected session is read: its number is the wparam.
const PREVIEWED_MESSAGE: u32 = WM_APP + 23;
/// The search starts when the person stops typing for this long.
const SEARCH_TIMER: usize = 1;
const SEARCH_DELAY_MS: u32 = 400;
/// The bar of the upload reads its progress this often.
const PROGRESS_TIMER: usize = 2;
const PROGRESS_POLL_MS: u32 = 500;
/// The preview waits this long after the selection moves, so that the
/// arrow keys do not read every session they pass.
const PREVIEW_TIMER: usize = 3;
const PREVIEW_DELAY_MS: u32 = 150;
/// The bar counts to this.
const PROGRESS_RANGE: isize = 1000;
/// It can be larger, not smaller than its texts need.
const STYLE: u32 = DIALOG_STYLE | WS_THICKFRAME | WS_MAXIMIZEBOX;
/// The ids of the controls. The search field and the box of the lines of
/// the upload have the ids of the dialogs' field and details, so that the
/// look draws them as it draws those. The buttons have the ids from
/// `FIRST_BUTTON` up, as a dialog's do.
const HEADING_ID: usize = 31;
const TEXT_ID: usize = 32;
const PROJECTS_ID: usize = 33;
const SESSIONS_ID: usize = 34;
const SEARCH_STATE_ID: usize = 36;
const LIMIT_LABEL_ID: usize = 37;
const LIMIT_ID: usize = 38;
const PROGRESS_ID: usize = 39;
const STATUS_ID: usize = 40;
const PREVIEW_ID: usize = 42;
const TOTALS_ID: usize = 43;
const SETUP_ID: usize = 44;
const SEARCH_ID: usize = FIELD_ID;
const LOG_ID: usize = DETAILS_ID;
/// The buttons: three on the left, three on the right. Next is the default.
const SELECT_ALL: usize = 0;
const SELECT_NONE: usize = 1;
const LEAVE_OUT: usize = 2;
const BACK: usize = 3;
const NEXT: usize = 4;
const CANCEL: usize = 5;
const BUTTONS: usize = 6;
const LEFT: [usize; 3] = [SELECT_ALL, SELECT_NONE, LEAVE_OUT];
const RIGHT: [usize; 3] = [BACK, NEXT, CANCEL];
/// The columns of each list: the share of its width that each takes, in
/// hundredths, and whether its text is on the right.
const PROJECT_COLUMNS: [(&str, i32, bool); 5] = [
    ("Project or folder", 44, false),
    ("Sessions", 12, true),
    ("Size", 12, true),
    ("Last activity", 18, false),
    ("Found", 14, true),
];
const SESSION_COLUMNS: [(&str, i32, bool); 6] = [
    ("Session", 38, false),
    ("Project", 18, false),
    ("Last activity", 16, false),
    ("Size", 9, true),
    ("State", 10, false),
    ("Found", 9, true),
];
const SETUP_COLUMNS: [(&str, i32, bool); 5] = [
    ("Rule file or skill", 34, false),
    ("Kind", 10, false),
    ("Path", 38, false),
    ("Size", 9, true),
    ("Found", 9, true),
];
const SESSION_STATE_COLUMN: usize = 4;
const LIMIT_LABEL: &str = "Propose";
const SEARCH_CUE: &str = "Search your messages and Claude's replies";
const SETUP_SEARCH_CUE: &str = "Search the rule files and skills";
const READING: &str = "Reading your Claude Code sessions. The first time takes a while.";
const NO_SESSIONS: &str = "This computer has no Claude Code sessions.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Projects,
    Sessions,
    Setup,
    Upload,
}

/// The read of the sessions, which its thread hands over.
type Loaded = Arc<Mutex<Option<Result<Review, String>>>>;
/// The last search that ended: its number, and what it found.
type Searched = Arc<Mutex<Option<(usize, SearchResult)>>>;
/// The last preview that was read: its number, and what it shows.
type Previewed = Arc<Mutex<Option<(usize, Preview)>>>;

/// What the upload told the window, which the tray action writes from its
/// thread.
#[derive(Default)]
struct UploadShared {
    lines: Vec<String>,
    end: Option<End>,
    cancel: Option<Cancel>,
    /// The person has not closed the window.
    open: bool,
    /// The window that shows the upload now, as a number: a window opened
    /// again takes the upload over.
    window: usize,
    /// An upload from a terminal: the window shows its progress only, and
    /// cannot stop it.
    watched: bool,
}

/// The window that is open, as a number. 0: none; [`OPENING`]: one is
/// made.
static OPEN: AtomicUsize = AtomicUsize::new(0);
const OPENING: usize = 1;

/// The upload that a window of this process started last. A window opened
/// while it runs shows it.
static LAST_UPLOAD: Mutex<Option<Arc<Mutex<UploadShared>>>> = Mutex::new(None);

/// What the window of this thread shows. The handles are numbers.
struct State {
    target: String,
    step: Step,
    /// The text of the step: what it waits for, or why it is empty, until
    /// the sessions are read.
    text: String,
    /// `None` while the sessions are read, and after a read that failed.
    review: Option<Review>,
    loaded: Loaded,
    /// The rows of the review that the list of sessions shows, in order.
    shown: Vec<usize>,
    /// The rule files and skills that the list of the third step shows, in
    /// order.
    setup_shown: Vec<usize>,
    /// The search of the sessions, while the third step has the field.
    sessions_query: String,
    /// The tray action waits for the review here; `None` once it has it.
    confirm: Option<Sender<Option<Confirmed>>>,
    /// A list is filled or changed by the window: its changes of the check
    /// boxes are not the person's.
    filling: bool,
    heading_font: usize,
    /// The search that runs, by number, and how to stop it.
    search_number: usize,
    search_stop: Option<Arc<AtomicBool>>,
    searched: Searched,
    /// The preview that is read, by number, and how to stop it.
    preview_number: usize,
    preview_stop: Option<Arc<AtomicBool>>,
    previewed: Previewed,
    /// What the preview shows, and the scale of its font: a font sent to
    /// RichEdit takes the colours of its text away, so it gets one only
    /// when the scale changes, and its text again then.
    preview_parts: Vec<(String, PreviewLook)>,
    preview_dpi: u32,
    progress: Box<dyn Fn() -> Option<Progress> + Send>,
    upload: Arc<Mutex<UploadShared>>,
    /// The lines of the upload that the window shows.
    shown_lines: usize,
    /// The window opened on an upload that ran: it has no wizard.
    attached: bool,
}

thread_local! {
    static WIZARD: RefCell<Option<State>> = const { RefCell::new(None) };
}

/// Opens the window on a thread of its own and waits for the second step.
/// The review as the person confirmed it, with the window for the upload;
/// `None` when they closed it, or it could not be shown.
/// A window that is open already comes to the front, and the tray action
/// has nothing to wait for.
pub(super) fn open(window_of: ReviewWindow) -> Option<Confirmed> {
    if let Err(open) = OPEN.compare_exchange(0, OPENING, Ordering::AcqRel, Ordering::Acquire) {
        if open != OPENING {
            // SAFETY: plain calls; a window that is gone makes them fail.
            unsafe {
                ShowWindow(open as HWND, SW_RESTORE);
                SetForegroundWindow(open as HWND);
            }
        }
        return None;
    }
    let (send, receive) = mpsc::channel();
    let thread = std::thread::Builder::new().name("sessions-review".to_owned());
    let spawned = thread.spawn(move || {
        if let Err(error) = show(window_of, send.clone()) {
            warn!(%error, "the review window of the sessions could not be shown");
            let _ = send.send(None);
        }
        OPEN.store(0, Ordering::Release);
    });
    if let Err(error) = spawned {
        warn!(%error, "the review window of the sessions could not start");
        OPEN.store(0, Ordering::Release);
        return None;
    }
    receive.recv().ok().flatten()
}

/// The last step of the window, for the tray action.
struct WindowView {
    shared: Arc<Mutex<UploadShared>>,
}

impl WindowView {
    fn change(&self, change: impl FnOnce(&mut UploadShared)) {
        let window = {
            let mut shared = self.shared.lock().unwrap_or_else(PoisonError::into_inner);
            change(&mut shared);
            shared.window
        };
        // SAFETY: plain call; a window that is gone makes it fail.
        unsafe { PostMessageW(window as HWND, UPLOAD_MESSAGE, 0, 0) };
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
        self.shared
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .open
    }
}

fn show(window_of: ReviewWindow, confirm: Sender<Option<Confirmed>>) -> io::Result<()> {
    load_common_controls();
    register_class();
    let area = work_area_at_pointer();
    let middle = ((area.left + area.right) / 2, (area.top + area.bottom) / 2);
    let class_name = wide(CLASS_NAME);
    let title = wide(&window_of.title);
    // SAFETY: null: the module of this program.
    let instance = unsafe { GetModuleHandleW(std::ptr::null()) };
    // SAFETY: the class is registered; the strings live for the call.
    let window = unsafe {
        CreateWindowExW(
            DIALOG_EX_STYLE,
            class_name.as_ptr(),
            title.as_ptr(),
            STYLE,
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
    OPEN.store(window as usize, Ordering::Release);
    // An upload that runs: the window shows it, and has no wizard. One of
    // an earlier window of this process, else one from a terminal.
    let running = LAST_UPLOAD
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone()
        .filter(|upload| {
            upload
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .end
                .is_none()
        })
        .or_else(|| {
            (window_of.progress)()
                .is_some_and(|progress| progress.is_running())
                .then(|| {
                    Arc::new(Mutex::new(UploadShared {
                        watched: true,
                        ..UploadShared::default()
                    }))
                })
        });
    let attached = running.is_some();
    let upload = running.unwrap_or_default();
    {
        let mut upload = upload.lock().unwrap_or_else(PoisonError::into_inner);
        upload.open = true;
        upload.window = window as usize;
    }
    let loaded: Loaded = Arc::default();
    DIALOG.with_borrow_mut(|state| {
        *state = DialogState::default();
        state.buttons = BUTTONS;
    });
    WIZARD.with_borrow_mut(|state| {
        *state = Some(State {
            target: window_of.target.clone(),
            step: if attached {
                Step::Upload
            } else {
                Step::Projects
            },
            text: READING.to_owned(),
            review: None,
            loaded: Arc::clone(&loaded),
            shown: Vec::new(),
            setup_shown: Vec::new(),
            sessions_query: String::new(),
            confirm: if attached {
                // The tray action has nothing to wait for.
                let _ = confirm.send(None);
                None
            } else {
                Some(confirm)
            },
            filling: false,
            heading_font: 0,
            search_number: 0,
            search_stop: None,
            searched: Arc::default(),
            preview_number: 0,
            preview_stop: None,
            previewed: Arc::default(),
            preview_parts: Vec::new(),
            preview_dpi: 0,
            progress: window_of.progress,
            upload,
            shown_lines: 0,
            attached,
        });
    });
    child(window, "STATIC", "", SS_NOPREFIX, HEADING_ID);
    child(window, "STATIC", READING, SS_NOPREFIX, TEXT_ID);
    // The field has no edge of its own: the dialog draws its frame.
    let search = child(
        window,
        "EDIT",
        "",
        ES_AUTOHSCROLL as u32 | WS_TABSTOP,
        SEARCH_ID,
    );
    let cue = wide(SEARCH_CUE);
    // SAFETY: a field of ours; the text lives for the call, which copies it.
    unsafe { SendMessageW(search, EM_SETCUEBANNER, 1, cue.as_ptr() as isize) };
    child(window, "STATIC", "", SS_NOPREFIX, SEARCH_STATE_ID);
    child(window, "STATIC", LIMIT_LABEL, SS_NOPREFIX, LIMIT_LABEL_ID);
    let limit = child(
        window,
        "COMBOBOX",
        "",
        CBS_DROPDOWNLIST as u32 | WS_VSCROLL | WS_TABSTOP,
        LIMIT_ID,
    );
    for limit_of in LIMITS {
        let text = wide(limit_text(limit_of));
        // SAFETY: a box of ours; the text lives for the call.
        unsafe { SendMessageW(limit, CB_ADDSTRING, 0, text.as_ptr() as isize) };
    }
    make_list(window, PROJECTS_ID, &PROJECT_COLUMNS);
    make_list(window, SESSIONS_ID, &SESSION_COLUMNS);
    make_list(window, SETUP_ID, &SETUP_COLUMNS);
    let progress = create(window, PROGRESS_CLASSW, "", 0, PROGRESS_ID);
    // SAFETY: a bar of ours.
    unsafe { SendMessageW(progress, PBM_SETRANGE32, 0, PROGRESS_RANGE) };
    child(window, "STATIC", "", SS_NOPREFIX, STATUS_ID);
    child(
        window,
        "EDIT",
        "",
        (ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL) as u32 | WS_VSCROLL | WS_TABSTOP,
        LOG_ID,
    );
    // What the selected session holds, with the words of the search marked:
    // RichEdit has colours; a plain field is the fallback.
    let preview_class = if rich_text::load() {
        rich_text::CLASS
    } else {
        "EDIT"
    };
    child(
        window,
        preview_class,
        "",
        (ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL) as u32 | WS_VSCROLL | WS_TABSTOP,
        PREVIEW_ID,
    );
    child(window, "STATIC", "", SS_NOPREFIX, TOTALS_ID);
    for index in 0..BUTTONS {
        let kind = if index == NEXT {
            BS_DEFPUSHBUTTON
        } else {
            BS_PUSHBUTTON
        };
        child(
            window,
            "BUTTON",
            "",
            kind as u32 | WS_TABSTOP,
            FIRST_BUTTON + index,
        );
    }
    show_step(window);

    if attached {
        // The lines of the upload so far, and its bar from now on.
        upload_changed(window);
        // SAFETY: a window of ours.
        unsafe { SetTimer(window, PROGRESS_TIMER, PROGRESS_POLL_MS, None) };
        progress_tick(window);
    } else {
        // The read, off this thread: the window answers meanwhile.
        let target = window as usize;
        let load = window_of.load;
        std::thread::spawn(move || {
            let read = load();
            *loaded.lock().unwrap_or_else(PoisonError::into_inner) = Some(read);
            // SAFETY: plain call; a window that is gone makes it fail.
            unsafe { PostMessageW(target as HWND, LOADED_MESSAGE, 0, 0) };
        });
    }

    let dpi = window_dpi(window);
    let size = outer_size(
        (
            scaled(look::REVIEW_SIZE.0, dpi),
            scaled(look::REVIEW_SIZE.1, dpi),
        ),
        dpi,
    );
    let size = (
        size.0.min(area.right - area.left),
        size.1.min(area.bottom - area.top),
    );
    let x = (middle.0 - size.0 / 2).max(area.left);
    let y = (middle.1 - size.1 / 2).max(area.top);
    apply_look(window);
    style_controls(window);
    // SAFETY: a window of ours.
    unsafe {
        SetWindowPos(
            window,
            std::ptr::null_mut(),
            x,
            y,
            size.0,
            size.1,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
    }
    lay_out(window);
    // SAFETY: a window of ours.
    unsafe {
        ShowWindow(window, SW_SHOW);
        SetForegroundWindow(window);
    }

    let mut message = MSG::default();
    // SAFETY: `message` is a valid MSG. 0 is WM_QUIT (the window is gone),
    // -1 an error.
    while unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } > 0 {
        // SAFETY: as above; Tab, Enter, Esc and the arrows go to the window.
        unsafe {
            if IsDialogMessageW(window, &message) == 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
    WIZARD.with_borrow_mut(Option::take);
    Ok(())
}

/// Loads the common controls, which have the lists and the bar: at run
/// time, so that a command in a terminal never loads them.
fn load_common_controls() {
    type Init = unsafe extern "system" fn(*const INITCOMMONCONTROLSEX) -> i32;
    let library = wide("comctl32.dll");
    // SAFETY: the name is NUL-terminated; the library stays loaded.
    let module = unsafe {
        LoadLibraryExW(
            library.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };
    if module.is_null() {
        return;
    }
    // SAFETY: a module of ours; the name is NUL-terminated.
    let Some(found) = (unsafe { GetProcAddress(module, c"InitCommonControlsEx".as_ptr().cast()) })
    else {
        return;
    };
    // SAFETY: InitCommonControlsEx has this signature.
    let init: Init = unsafe { std::mem::transmute(found) };
    let classes = INITCOMMONCONTROLSEX {
        dwSize: size_of::<INITCOMMONCONTROLSEX>() as u32,
        dwICC: ICC_LISTVIEW_CLASSES | ICC_PROGRESS_CLASS,
    };
    // SAFETY: the structure is filled in and lives for the call.
    unsafe { init(&classes) };
}

/// A control of the window. `lay_out` places it.
fn child(window: HWND, class: &str, text: &str, style: u32, id: usize) -> HWND {
    create(window, wide(class).as_ptr(), text, style, id)
}

fn create(window: HWND, class: *const u16, text: &str, style: u32, id: usize) -> HWND {
    let text = wide(text);
    // SAFETY: the parent is ours; the class name is NUL-terminated and the
    // text lives for the call; the id of a child takes the place of a menu.
    unsafe {
        CreateWindowExW(
            0,
            class,
            text.as_ptr(),
            WS_CHILD | WS_VISIBLE | style,
            0,
            0,
            0,
            0,
            window,
            id as HMENU,
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    }
}

fn control(window: HWND, id: usize) -> HWND {
    // SAFETY: a window of ours; null when it has no such control.
    unsafe { GetDlgItem(window, id as i32) }
}

fn set_text(window: HWND, id: usize, text: &str) {
    let control = control(window, id);
    if !control.is_null() {
        let text = wide(text);
        // SAFETY: a control of ours; the text lives for the call.
        unsafe { SetWindowTextW(control, text.as_ptr()) };
    }
}

fn set_shown(window: HWND, id: usize, shown: bool) {
    // SAFETY: a control of this window, or null.
    unsafe { ShowWindow(control(window, id), if shown { SW_SHOW } else { SW_HIDE }) };
}

fn set_enabled(window: HWND, id: usize, on: bool) {
    // SAFETY: a control of this window, or null.
    unsafe { EnableWindow(control(window, id), i32::from(on)) };
}

/// The text of a control, such as the search field.
fn text_of(window: HWND, id: usize) -> String {
    let control = control(window, id);
    // SAFETY: a control of ours; the buffer has room for the text and its
    // NUL.
    unsafe {
        let length = GetWindowTextLengthW(control).max(0) as usize;
        let mut buffer = vec![0u16; length + 1];
        let copied = GetWindowTextW(control, buffer.as_mut_ptr(), buffer.len() as i32);
        String::from_utf16_lossy(&buffer[..copied.max(0) as usize])
    }
}

fn limit_text(limit: Limit) -> String {
    match limit {
        Limit::Last(count) => format!("the last {count} sessions"),
        Limit::All => "all sessions".to_owned(),
    }
}

/// A list with a check box on each row and its columns.
fn make_list(window: HWND, id: usize, columns: &[(&str, i32, bool)]) {
    let style = LVS_REPORT | LVS_SHOWSELALWAYS | LVS_SINGLESEL | LVS_NOSORTHEADER;
    // SAFETY: the parent is ours; the class is the list's of the common
    // controls.
    let list = unsafe {
        CreateWindowExW(
            0,
            WC_LISTVIEWW,
            std::ptr::null(),
            WS_CHILD | WS_TABSTOP | WS_BORDER | style,
            0,
            0,
            0,
            0,
            window,
            id as HMENU,
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if list.is_null() {
        warn!(error = %io::Error::last_os_error(), "a list of the review");
        return;
    }
    subclass_list(list);
    let extended = LVS_EX_CHECKBOXES | LVS_EX_FULLROWSELECT | LVS_EX_DOUBLEBUFFER | LVS_EX_LABELTIP;
    // SAFETY: a list of ours.
    unsafe {
        SendMessageW(
            list,
            LVM_SETEXTENDEDLISTVIEWSTYLE,
            extended as usize,
            extended as isize,
        )
    };
    for (index, (name, _, right)) in columns.iter().enumerate() {
        let mut text = wide(name);
        let column = LVCOLUMNW {
            mask: LVCF_TEXT | LVCF_WIDTH | LVCF_FMT,
            fmt: if *right { LVCFMT_RIGHT } else { 0 },
            cx: 100,
            pszText: text.as_mut_ptr(),
            ..LVCOLUMNW::default()
        };
        // SAFETY: a list of ours; the column and its text live for the
        // call, which copies them.
        unsafe { SendMessageW(list, LVM_INSERTCOLUMNW, index, &column as *const _ as isize) };
    }
}

thread_local! {
    /// The procedure of the lists before [`list_procedure`] took its place:
    /// the one of their class.
    static LIST_PROCEDURE: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
}

/// A list gets [`list_procedure`] in front of its own: its header tells
/// it, not the window, how it draws.
fn subclass_list(list: HWND) {
    // SAFETY: a list of this thread; the procedure has the signature of a
    // window procedure and lives as long as the program.
    let before =
        unsafe { SetWindowLongPtrW(list, GWLP_WNDPROC, list_procedure as *const () as isize) };
    LIST_PROCEDURE.set(before);
}

/// The text of the header in the colour of the text of the look: in the
/// dark look its theme draws it nearly as dark as its background.
unsafe extern "system" fn list_procedure(
    list: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    if message == WM_NOTIFY {
        // SAFETY: a notification comes with its header.
        let header = unsafe { &*(lparam as *const NMHDR) };
        let dark_text = DIALOG.with_borrow(|state| {
            let dark = state.look.is_some_and(|look| look.is_dark());
            dark.then(|| state.colours.as_ref().map(|colours| colours.text))
                .flatten()
        });
        if header.code == NM_CUSTOMDRAW
            && let Some(text) = dark_text
        {
            // SAFETY: a custom draw comes with all of NMCUSTOMDRAW.
            let draw = unsafe { &*(lparam as *const NMCUSTOMDRAW) };
            match draw.dwDrawStage {
                CDDS_PREPAINT => return CDRF_NOTIFYITEMDRAW as LRESULT,
                CDDS_ITEMPREPAINT => {
                    // SAFETY: the device context that the header gave.
                    unsafe { SetTextColor(draw.hdc, text) };
                    return CDRF_DODEFAULT as LRESULT;
                }
                _ => {}
            }
        }
    }
    // SAFETY: the procedure of the list before ours, as Windows gave it.
    unsafe {
        let before: WNDPROC = std::mem::transmute(LIST_PROCEDURE.get());
        CallWindowProcW(before, list, message, wparam, lparam)
    }
}

/// The colours of the lists, the theme of their headers and of the box of
/// the limit, in the look of the dialog state.
fn style_controls(window: HWND) {
    let picked = DIALOG.with_borrow(|state| {
        let colours = state.colours.as_ref()?;
        Some((
            colours.content.colour,
            colours.text,
            colours.details.colour,
            colours.accent,
            state.look?.is_dark(),
        ))
    });
    let Some((background, text, track, accent, dark)) = picked else {
        return;
    };
    theme::combo_box(control(window, LIMIT_ID), dark);
    // The bar of the preview follows the look.
    theme::control(control(window, PREVIEW_ID), dark);
    let bar = control(window, PROGRESS_ID);
    theme::progress_bar(bar, dark);
    if dark {
        // SAFETY: a bar of ours.
        unsafe {
            SendMessageW(bar, PBM_SETBKCOLOR, 0, track as isize);
            SendMessageW(bar, PBM_SETBARCOLOR, 0, accent as isize);
        }
    }
    for id in [PROJECTS_ID, SESSIONS_ID, SETUP_ID] {
        let list = control(window, id);
        if list.is_null() {
            continue;
        }
        theme::items_view(list, dark);
        // SAFETY: a list of ours; its header is its child, or null.
        unsafe {
            theme::items_view(SendMessageW(list, LVM_GETHEADER, 0, 0) as HWND, dark);
            SendMessageW(list, LVM_SETBKCOLOR, 0, background as isize);
            SendMessageW(list, LVM_SETTEXTBKCOLOR, 0, background as isize);
            SendMessageW(list, LVM_SETTEXTCOLOR, 0, text as isize);
            RedrawWindow(
                list,
                std::ptr::null(),
                std::ptr::null_mut(),
                RDW_ERASE | RDW_INVALIDATE | RDW_ALLCHILDREN,
            );
        }
    }
}

/// The size of the window with a client area of `size` at `dpi`.
fn outer_size(size: (i32, i32), dpi: u32) -> (i32, i32) {
    let mut outer = RECT {
        left: 0,
        top: 0,
        right: size.0,
        bottom: size.1,
    };
    // SAFETY: `outer` is a valid RECT.
    unsafe { AdjustWindowRectExForDpi(&mut outer, STYLE, 0, DIALOG_EX_STYLE, dpi) };
    (outer.right - outer.left, outer.bottom - outer.top)
}

/// What a step shows: its texts and which controls and buttons it has.
struct StepView {
    step: Step,
    heading: String,
    text: String,
    search_state: String,
    status: String,
    /// The preview of the selected session under the list.
    preview: bool,
    totals: String,
    /// The label of each button; `None`: the step has not that button.
    buttons: [Option<String>; BUTTONS],
    has_rows: bool,
    log: bool,
}

fn step_view() -> Option<StepView> {
    WIZARD.with_borrow(|state| {
        let state = state.as_ref()?;
        let review = state.review.as_ref();
        let target = &state.target;
        let has_rows = review.is_some();
        let search_state = match review.and_then(Review::search) {
            _ if state.search_stop.is_some() => "Searching…".to_owned(),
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
        let upload = state.upload.lock().unwrap_or_else(PoisonError::into_inner);
        let view = match state.step {
            Step::Projects => StepView {
                step: state.step,
                heading: format!("Step 1 of 4: Choose the projects to upload to {target}"),
                text: match review {
                    Some(review) => format!(
                        "{}\n\nLeave out whole projects and folders here. In the next step you can leave out single sessions. The search finds words in your messages and Claude's replies.",
                        state_line(review, (state.progress)().as_ref())
                    ),
                    None => state.text.clone(),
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
                log: false,
            },
            Step::Sessions => StepView {
                step: state.step,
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
                log: false,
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
                    step: state.step,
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
                    log: false,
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
                        if state.attached {
                            format!("Uploading to {target}")
                        } else {
                            format!("Step 4 of 4: Upload to {target}")
                        },
                        upload_status((state.progress)().as_ref(), &upload),
                        if upload.watched {
                            "Close"
                        } else if upload.cancel.as_ref().is_some_and(Cancel::is_cancelled) {
                            "Stopping…"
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
                    step: state.step,
                    heading,
                    text,
                    search_state: String::new(),
                    status,
                    preview: false,
                    totals: String::new(),
                    buttons: [None, None, None, None, None, Some(close.to_owned())],
                    has_rows,
                    log: !upload.lines.is_empty(),
                }
            }
        };
        Some(view)
    })
}

/// `To upload: 12 sessions, 34.5 MB.`, then the rule files and skills.
fn totals_line(totals: Totals, review: &Review) -> String {
    format!("To upload: {}. {}", totals.line(), review.setup_line())
}

thread_local! {
    /// The item of the list of sessions that is selected, as the list said
    /// last.
    static SELECTED: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
}

/// How far the upload is, under its bar.
fn upload_status(progress: Option<&Progress>, upload: &UploadShared) -> String {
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
        _ => "Starting the upload…".to_owned(),
    }
}

/// Shows the controls of the step, with its texts, and lays them out.
fn show_step(window: HWND) {
    let Some(view) = step_view() else {
        return;
    };
    let choosing = view.step != Step::Upload;
    set_shown(window, SEARCH_ID, choosing);
    set_shown(window, SEARCH_STATE_ID, choosing);
    set_enabled(window, SEARCH_ID, view.has_rows);
    let projects = view.step == Step::Projects;
    for id in [LIMIT_LABEL_ID, LIMIT_ID] {
        set_shown(window, id, projects);
        set_enabled(window, id, view.has_rows);
    }
    set_shown(window, PROJECTS_ID, projects && view.has_rows);
    set_shown(window, SESSIONS_ID, view.step == Step::Sessions);
    set_shown(window, SETUP_ID, view.step == Step::Setup);
    set_shown(window, PREVIEW_ID, view.preview);
    set_shown(window, TOTALS_ID, choosing);
    set_shown(window, PROGRESS_ID, !choosing);
    set_shown(window, STATUS_ID, !choosing);
    set_shown(window, LOG_ID, view.log);
    for (index, label) in view.buttons.iter().enumerate() {
        set_shown(window, FIRST_BUTTON + index, label.is_some());
    }
    let next_works = match view.step {
        Step::Projects => view.has_rows,
        Step::Sessions | Step::Setup | Step::Upload => true,
    };
    set_enabled(window, FIRST_BUTTON + NEXT, next_works);
    set_enabled(
        window,
        FIRST_BUTTON + CANCEL,
        view.buttons[CANCEL].as_deref() != Some("Stopping…"),
    );
    DIALOG.with_borrow_mut(|state| state.field_frame = None);
    lay_out(window);
}

/// Places every control of the step in the client area as it is now, with
/// the fonts of the scale of the window.
fn lay_out(window: HWND) {
    let Some(view) = step_view() else {
        return;
    };
    let dpi = window_dpi(window);
    let mut client = RECT::default();
    // SAFETY: a window of ours; `client` is a valid RECT.
    unsafe { GetClientRect(window, &mut client) };
    let font = font_at(dpi, |_| {});
    let spec = look::TextStyle::Title.font();
    let heading_font = font_at(dpi, |font| {
        font.lfHeight = font.lfHeight * spec.numerator / spec.denominator;
        font.lfWeight = FW_SEMIBOLD as i32;
    });
    let heading = wide(&view.heading);
    let text = wide(&view.text);
    let status = wide(&view.status);
    let totals = wide(&view.totals);
    let width_of =
        |label: &Option<String>| label.as_ref().map(|label| text_width(&wide(label), font));
    let left: Vec<(usize, i32)> = LEFT
        .iter()
        .filter_map(|index| Some((*index, width_of(&view.buttons[*index])?)))
        .collect();
    let right: Vec<(usize, i32)> = RIGHT
        .iter()
        .filter_map(|index| Some((*index, width_of(&view.buttons[*index])?)))
        .collect();
    let choosing = view.step != Step::Upload;
    let rows = ReviewRows {
        search: choosing,
        limit: (view.step == Step::Projects).then(|| text_width(&wide(LIMIT_LABEL), font)),
        progress: !choosing,
        preview: view.preview,
    };
    let layout = look::review_layout(
        dpi,
        (client.right - client.left, client.bottom - client.top),
        rows,
        &left.iter().map(|(_, width)| *width).collect::<Vec<_>>(),
        &right.iter().map(|(_, width)| *width).collect::<Vec<_>>(),
        |piece, width| match piece {
            ReviewPiece::Heading => measure(&heading, width, heading_font),
            ReviewPiece::Text => measure(&text, width, font),
            ReviewPiece::Status if !view.status.is_empty() => measure(&status, width, font),
            ReviewPiece::Totals if !view.totals.is_empty() => measure(&totals, width, font),
            _ => 0,
        },
    );
    set_text(window, HEADING_ID, &view.heading);
    set_text(window, TEXT_ID, &view.text);
    set_text(window, SEARCH_STATE_ID, &view.search_state);
    set_text(window, STATUS_ID, &view.status);
    set_text(window, TOTALS_ID, &view.totals);
    for (index, label) in view.buttons.iter().enumerate() {
        if let Some(label) = label {
            set_text(window, FIRST_BUTTON + index, label);
        }
    }
    let place = |id: usize, area: Area, font: HFONT| {
        let control = control(window, id);
        if control.is_null() {
            return;
        }
        // SAFETY: a control of this window, a font that lives as long.
        unsafe {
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
    place(HEADING_ID, layout.heading, heading_font);
    place(TEXT_ID, layout.text, font);
    // The text of the search inside the frame that the dialog draws.
    let inset = scaled(look::FIELD_TEXT_INSET, dpi);
    let line = measure_with(&wide("Ag"), 0, font, DT_SINGLELINE).1.max(1);
    let field_top = layout.search.top + (layout.search.bottom - layout.search.top - line) / 2;
    place(
        SEARCH_ID,
        Area {
            left: layout.search.left + inset,
            top: field_top,
            right: layout.search.right - inset,
            bottom: field_top + line,
        },
        font,
    );
    place(SEARCH_STATE_ID, layout.search_state, font);
    place(LIMIT_LABEL_ID, layout.limit_label, font);
    // A box with a list that drops down: its height is with the list.
    place(
        LIMIT_ID,
        Area {
            bottom: layout.limit.top + scaled(200, dpi),
            ..layout.limit
        },
        font,
    );
    place(PROJECTS_ID, layout.list, font);
    place(SESSIONS_ID, layout.list, font);
    place(SETUP_ID, layout.list, font);
    place(LOG_ID, layout.list, font);
    place(PROGRESS_ID, layout.progress, font);
    place(STATUS_ID, layout.status, font);
    place_preview(window, layout.preview, font, dpi);
    let margin = scaled(8, dpi) as usize;
    // SAFETY: a control of ours: the room between its edge and its text.
    unsafe {
        SendMessageW(
            control(window, PREVIEW_ID),
            EM_SETMARGINS,
            (EC_LEFTMARGIN | EC_RIGHTMARGIN) as usize,
            (margin | margin << 16) as isize,
        )
    };
    place(TOTALS_ID, layout.totals, font);
    let mut visible = left.iter().chain(&right).map(|(index, _)| *index);
    for area in &layout.buttons {
        if let Some(index) = visible.next() {
            place(FIRST_BUTTON + index, *area, font);
        }
    }
    let list_width = layout.list.right - layout.list.left - scaled(24, dpi);
    size_columns(window, PROJECTS_ID, &PROJECT_COLUMNS, list_width);
    size_columns(window, SESSIONS_ID, &SESSION_COLUMNS, list_width);
    size_columns(window, SETUP_ID, &SETUP_COLUMNS, list_width);
    let font_before = DIALOG.with_borrow_mut(|state| {
        state.footer_top = layout.footer_top;
        state.field_frame = choosing.then_some(layout.search);
        std::mem::replace(&mut state.font, font as usize)
    });
    let heading_before = WIZARD.with_borrow_mut(|state| {
        state.as_mut().map_or(0, |state| {
            std::mem::replace(&mut state.heading_font, heading_font as usize)
        })
    });
    for before in [font_before, heading_before] {
        if before != 0 {
            // SAFETY: a font of the layout before; no control uses it now.
            unsafe { DeleteObject(before as _) };
        }
    }
    set_window_icons(window, dpi);
    // SAFETY: a window of ours: the strip of the buttons moved.
    unsafe {
        RedrawWindow(
            window,
            std::ptr::null(),
            std::ptr::null_mut(),
            RDW_ERASE | RDW_INVALIDATE | RDW_ALLCHILDREN,
        )
    };
}

/// Each column takes its share of `width`.
fn size_columns(window: HWND, id: usize, columns: &[(&str, i32, bool)], width: i32) {
    let list = control(window, id);
    if list.is_null() {
        return;
    }
    let last = columns.len() - 1;
    for (index, (_, share, _)) in columns.iter().enumerate() {
        // The last one takes the rest, to the edge of the list.
        let width = if index == last {
            LVSCW_AUTOSIZE_USEHEADER as isize
        } else {
            (width.max(0) * share / 100) as isize
        };
        // SAFETY: a list of ours.
        unsafe { SendMessageW(list, LVM_SETCOLUMNWIDTH, index, width) };
    }
}

/// The read ended: the lists show the sessions, or the text says why they
/// cannot.
fn loaded(window: HWND) {
    let Some(loaded) =
        WIZARD.with_borrow(|state| state.as_ref().map(|state| Arc::clone(&state.loaded)))
    else {
        return;
    };
    let read = loaded.lock().unwrap_or_else(PoisonError::into_inner).take();
    let Some(read) = read else {
        return;
    };
    let (text, review) = match read {
        Ok(review) if review.rows.is_empty() => (NO_SESSIONS.to_owned(), None),
        Ok(review) => (String::new(), Some(review)),
        Err(error) => (error, None),
    };
    let limit = review.as_ref().map(Review::limit);
    let has_rows = review.is_some();
    WIZARD.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.text = text;
            state.review = review;
        }
    });
    if let Some(limit) = limit {
        let at = LIMITS.iter().position(|known| *known == limit).unwrap_or(0);
        // SAFETY: a box of ours.
        unsafe { SendMessageW(control(window, LIMIT_ID), CB_SETCURSEL, at, 0) };
    }
    fill_projects(window);
    fill_sessions(window);
    show_step(window);
    let focus = if has_rows {
        control(window, PROJECTS_ID)
    } else {
        control(window, FIRST_BUTTON + CANCEL)
    };
    // SAFETY: a control of this thread's window.
    unsafe { SetFocus(focus) };
}

/// Puts every project of the review in its list.
fn fill_projects(window: HWND) {
    let list = control(window, PROJECTS_ID);
    let Some(rows) = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        state.filling = true;
        let review = state.review.as_ref()?;
        let searching = review.search().is_some();
        Some(
            review
                .projects
                .iter()
                .enumerate()
                .map(|(index, project)| {
                    let found = if searching {
                        review.project_hits(index).to_string()
                    } else {
                        String::new()
                    };
                    (
                        [
                            project.name.clone(),
                            project.open.sessions.to_string(),
                            shown_size(project.open.bytes),
                            project.shown_activity(),
                            found,
                        ],
                        project.selected,
                    )
                })
                .collect::<Vec<_>>(),
        )
    }) else {
        set_filling(false);
        return;
    };
    // SAFETY: a list of ours.
    unsafe { SendMessageW(list, LVM_DELETEALLITEMS, 0, 0) };
    for (index, (cells, selected)) in rows.iter().enumerate() {
        insert_row(list, index, cells);
        set_check(list, index, *selected);
    }
    set_filling(false);
}

/// Puts the sessions the review shows in their list.
fn fill_sessions(window: HWND) {
    let list = control(window, SESSIONS_ID);
    let Some(rows) = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        state.filling = true;
        let review = state.review.as_ref()?;
        let shown = review.shown();
        let rows: Vec<([String; 6], bool)> = shown
            .iter()
            .map(|index| {
                let row = &review.rows[*index];
                (
                    session_cells(row, review.hit(*index).map(|hit| hit.lines)),
                    row.checked,
                )
            })
            .collect();
        state.shown = shown;
        Some(rows)
    }) else {
        set_filling(false);
        return;
    };
    SELECTED.set(None);
    // SAFETY: a list of ours.
    unsafe { SendMessageW(list, LVM_DELETEALLITEMS, 0, 0) };
    for (index, (cells, checked)) in rows.iter().enumerate() {
        insert_row(list, index, cells);
        set_check(list, index, *checked);
    }
    set_filling(false);
    // The first session is selected, so the preview shows something: its
    // change of selection starts the preview.
    if rows.is_empty() {
        start_preview(window);
    } else {
        select(list, 0);
    }
}

/// Selects one row of a list, with the focus.
fn select(list: HWND, index: usize) {
    let item = LVITEMW {
        mask: LVIF_STATE,
        stateMask: LVIS_SELECTED | LVIS_FOCUSED,
        state: LVIS_SELECTED | LVIS_FOCUSED,
        ..LVITEMW::default()
    };
    // SAFETY: a list of ours; the item lives for the call.
    unsafe { SendMessageW(list, LVM_SETITEMSTATE, index, &item as *const _ as isize) };
}

fn session_cells(row: &ReviewRow, found_lines: Option<usize>) -> [String; 6] {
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

fn insert_row(list: HWND, index: usize, cells: &[String]) {
    let mut first = wide(&cells[0]);
    let item = LVITEMW {
        mask: LVIF_TEXT,
        iItem: index as i32,
        pszText: first.as_mut_ptr(),
        ..LVITEMW::default()
    };
    // SAFETY: a list of ours; the item and its text live for the call,
    // which copies them.
    unsafe { SendMessageW(list, LVM_INSERTITEMW, 0, &item as *const _ as isize) };
    for (column, text) in cells.iter().enumerate().skip(1) {
        set_cell(list, index, column, text);
    }
}

fn set_cell(list: HWND, index: usize, column: usize, text: &str) {
    let mut text = wide(text);
    let item = LVITEMW {
        iSubItem: column as i32,
        pszText: text.as_mut_ptr(),
        ..LVITEMW::default()
    };
    // SAFETY: a list of ours; the item and its text live for the call.
    unsafe { SendMessageW(list, LVM_SETITEMTEXTW, index, &item as *const _ as isize) };
}

/// The check box of a row: the second image of the state is "checked".
fn set_check(list: HWND, index: usize, checked: bool) {
    let image: u32 = if checked { 2 } else { 1 };
    let item = LVITEMW {
        mask: LVIF_STATE,
        stateMask: LVIS_STATEIMAGEMASK,
        state: image << 12,
        ..LVITEMW::default()
    };
    // SAFETY: a list of ours; the item lives for the call.
    unsafe { SendMessageW(list, LVM_SETITEMSTATE, index, &item as *const _ as isize) };
}

fn set_filling(on: bool) {
    WIZARD.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.filling = on;
        }
    });
}

/// A row of a list changed: its check box, by the person, and the review
/// follows; or the row that is selected.
fn item_changed(window: HWND, id: usize, change: &NMLISTVIEW) {
    if change.uChanged & LVIF_STATE == 0 || change.iItem < 0 {
        return;
    }
    let item = change.iItem as usize;
    let changed = change.uNewState ^ change.uOldState;
    if matches!(id, SESSIONS_ID | SETUP_ID) && changed & LVIS_SELECTED != 0 {
        SELECTED.set(selected_in(control(window, id)));
        // SAFETY: a timer of this window; it replaces one that waits.
        unsafe { SetTimer(window, PREVIEW_TIMER, PREVIEW_DELAY_MS, None) };
    }
    if changed & LVIS_STATEIMAGEMASK == 0 {
        return;
    }
    let checked = (change.uNewState & LVIS_STATEIMAGEMASK) >> 12 == 2;
    // What the row is after the change, when the person made it.
    let after = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut().filter(|state| !state.filling)?;
        let review = state.review.as_mut()?;
        if id == PROJECTS_ID {
            let project = review.projects.get(item)?;
            if project.selected != checked {
                review.toggle_project(item);
            }
            return Some((review.projects.get(item)?.selected, None));
        }
        if id == SETUP_ID {
            let index = *state.setup_shown.get(item)?;
            if review.setup.get(index)?.checked != checked {
                review.toggle_setup(index);
            }
            return Some((review.setup.get(index)?.checked, None));
        }
        let index = *state.shown.get(item)?;
        if review.rows.get(index)?.checked != checked {
            review.toggle(index);
        }
        let row = review.rows.get(index)?;
        Some((row.checked, Some(row.state_label())))
    });
    let Some((now, label)) = after else {
        return;
    };
    let list = control(window, id);
    if now != checked {
        // A session that uploads now keeps its box.
        set_filling(true);
        set_check(list, item, now);
        set_filling(false);
    }
    if let Some(label) = label {
        set_cell(list, item, SESSION_STATE_COLUMN, label);
    }
    if id == PROJECTS_ID {
        // The sessions of the next step follow the projects.
        fill_sessions(window);
    }
    lay_out(window);
}

fn selected_in(list: HWND) -> Option<usize> {
    // SAFETY: a list of ours; -1 starts the search from the first item.
    let item = unsafe { SendMessageW(list, LVM_GETNEXTITEM, usize::MAX, LVNI_SELECTED as isize) };
    (item >= 0).then_some(item as usize)
}

/// "Select all" and "Select none" of the step, and "Leave out found".
fn change_all(window: HWND, button: usize) {
    let step = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        let step = state.step;
        let review = state.review.as_mut()?;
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
        Some(step)
    });
    match step {
        Some(Step::Setup) => fill_setup(window),
        Some(Step::Projects) => {
            fill_projects(window);
            fill_sessions(window);
        }
        _ => fill_sessions(window),
    }
    lay_out(window);
}

/// The limit of the sessions to propose changed.
fn limit_changed(window: HWND) {
    // SAFETY: a box of ours.
    let at = unsafe { SendMessageW(control(window, LIMIT_ID), CB_GETCURSEL, 0, 0) };
    let Some(limit) = usize::try_from(at).ok().and_then(|at| LIMITS.get(at)) else {
        return;
    };
    WIZARD.with_borrow_mut(|state| {
        if let Some(review) = state.as_mut().and_then(|state| state.review.as_mut()) {
            review.set_limit(*limit);
        }
    });
    fill_sessions(window);
    lay_out(window);
}

/// Starts the search of the text of the field now: the one that runs stops.
/// With no words, the search ends and the lists show all.
fn start_search(window: HWND) {
    // SAFETY: a timer of this window, or none.
    unsafe { KillTimer(window, SEARCH_TIMER) };
    let query = text_of(window, SEARCH_ID);
    // On the third step the files are read already: the search is at once.
    let setup = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        if state.step != Step::Setup {
            return Some(false);
        }
        state.review.as_mut()?.search_setup(&query);
        Some(true)
    });
    if setup == Some(true) {
        fill_setup(window);
        show_step(window);
        return;
    }
    let started = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        // The field shows the search of the sessions again: no new one.
        let now = state
            .review
            .as_ref()?
            .search()
            .map(|search| search.query.clone());
        if state.search_stop.is_none() && now.as_deref().unwrap_or("") == query.trim() {
            return None;
        }
        if let Some(stop) = state.search_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        state.search_number += 1;
        let review = state.review.as_mut()?;
        let Some(job) = review.search_job(&query) else {
            review.set_search(None);
            return Some(false);
        };
        let stop = Arc::new(AtomicBool::new(false));
        state.search_stop = Some(Arc::clone(&stop));
        let (number, searched) = (state.search_number, Arc::clone(&state.searched));
        let target = window as usize;
        std::thread::spawn(move || {
            if let Some(result) = job.run(&stop) {
                *searched.lock().unwrap_or_else(PoisonError::into_inner) = Some((number, result));
                // SAFETY: plain call; a window that is gone makes it fail.
                unsafe { PostMessageW(target as HWND, SEARCHED_MESSAGE, number, 0) };
            }
        });
        Some(true)
    });
    if started == Some(false) {
        fill_projects(window);
        fill_sessions(window);
        show_step(window);
    } else {
        lay_out(window);
    }
}

/// A search ended: the lists show what it found, when it is the last one.
fn searched(window: HWND, number: usize) {
    let shown = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        if number != state.search_number {
            return None;
        }
        let (found, result) = state
            .searched
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()?;
        state.search_stop = None;
        (found == number).then(|| {
            state
                .review
                .as_mut()
                .map(|review| review.set_search(Some(result)))
        })?
    });
    if shown.is_some() {
        fill_projects(window);
        fill_sessions(window);
        show_step(window);
    }
}

/// Reads what the selected session holds, off this thread; with no
/// session selected the preview says so.
fn start_preview(window: HWND) {
    // SAFETY: a timer of this window, or none.
    unsafe { KillTimer(window, PREVIEW_TIMER) };
    // A rule file or a skill is read already: its preview is at once.
    let setup = WIZARD.with_borrow(|state| {
        let state = state.as_ref()?;
        if state.step != Step::Setup {
            return None;
        }
        let index = SELECTED
            .get()
            .and_then(|item| state.setup_shown.get(item).copied());
        Some(index.and_then(|index| state.review.as_ref()?.setup_preview(index)))
    });
    if let Some(preview) = setup {
        let parts = match preview {
            Some(preview) => preview.parts(),
            None => vec![(
                "Select a file to read what it says.".to_owned(),
                PreviewLook::Note,
            )],
        };
        return show_preview(window, &parts);
    }
    let started = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        if let Some(stop) = state.preview_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        state.preview_number += 1;
        let index = SELECTED
            .get()
            .and_then(|item| state.shown.get(item).copied());
        let Some(job) = index.and_then(|index| state.review.as_ref()?.preview_job(index)) else {
            return Some(false);
        };
        let stop = Arc::new(AtomicBool::new(false));
        state.preview_stop = Some(Arc::clone(&stop));
        let (number, previewed) = (state.preview_number, Arc::clone(&state.previewed));
        let target = window as usize;
        std::thread::spawn(move || {
            if let Some(preview) = job.run(&stop) {
                *previewed.lock().unwrap_or_else(PoisonError::into_inner) = Some((number, preview));
                // SAFETY: plain call; a window that is gone makes it fail.
                unsafe { PostMessageW(target as HWND, PREVIEWED_MESSAGE, number, 0) };
            }
        });
        Some(true)
    });
    let note = match started {
        Some(true) => "Reading the session…",
        _ => "Select a session to read what it holds.",
    };
    show_preview(window, &[(note.to_owned(), PreviewLook::Note)]);
}

/// A preview was read: the pane shows it, when it is the last one.
fn previewed(window: HWND, number: usize) {
    let preview = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        if number != state.preview_number {
            return None;
        }
        let (read, preview) = state
            .previewed
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()?;
        state.preview_stop = None;
        (read == number).then_some(preview)
    });
    if let Some(preview) = preview {
        show_preview(window, &preview.parts());
    }
}

/// Places the preview. Its font only when the scale changed: then its
/// text again, with its colours.
fn place_preview(window: HWND, area: Area, font: HFONT, dpi: u32) {
    let preview = control(window, PREVIEW_ID);
    if preview.is_null() {
        return;
    }
    // SAFETY: a control of this window.
    unsafe {
        MoveWindow(
            preview,
            area.left,
            area.top,
            area.right - area.left,
            area.bottom - area.top,
            1,
        )
    };
    let parts = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        (state.preview_dpi != dpi).then(|| {
            state.preview_dpi = dpi;
            state.preview_parts.clone()
        })
    });
    if let Some(parts) = parts {
        // SAFETY: a control of ours; RichEdit copies what it needs of the
        // font.
        unsafe { SendMessageW(preview, WM_SETFONT, font as usize, 0) };
        show_preview(window, &parts);
    }
}

fn show_preview(window: HWND, parts: &[(String, PreviewLook)]) {
    WIZARD.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.preview_parts = parts.to_vec();
        }
    });
    let colours = DIALOG.with_borrow(|state| {
        let colours = state.colours.as_ref()?;
        // The panel of the details, as the log of the upload has it.
        Some(rich_text::Colours {
            background: colours.details.colour,
            text: colours.details_text,
            secondary: colours.secondary,
        })
    });
    let Some(colours) = colours else {
        return;
    };
    rich_text::show(control(window, PREVIEW_ID), parts, &colours);
}

/// "Next": from the projects to the sessions; from the sessions, the review
/// goes to the tray action, and the upload starts.
fn next(window: HWND) {
    let step = WIZARD.with_borrow(|state| state.as_ref().map(|state| state.step));
    match step {
        Some(Step::Projects) => {
            set_step(Step::Sessions);
            fill_sessions(window);
            show_step(window);
            // SAFETY: a control of this thread's window.
            unsafe { SetFocus(control(window, SESSIONS_ID)) };
        }
        Some(Step::Sessions) => {
            // The field has the search of the files on this step; the
            // search of the sessions comes back with Back.
            let sessions_query = text_of(window, SEARCH_ID);
            let setup_query = WIZARD.with_borrow_mut(|state| {
                let state = state.as_mut()?;
                state.sessions_query = sessions_query;
                state.step = Step::Setup;
                let review = state.review.as_ref()?;
                Some(
                    review
                        .setup_search()
                        .map(|search| search.query.clone())
                        .unwrap_or_default(),
                )
            });
            set_search_field(window, &setup_query.unwrap_or_default(), SETUP_SEARCH_CUE);
            fill_setup(window);
            show_step(window);
            // SAFETY: a control of this thread's window.
            unsafe { SetFocus(control(window, SETUP_ID)) };
        }
        Some(Step::Setup) => confirm(window),
        _ => {}
    }
}

/// The search field with a text and a cue, set by the window: its change
/// starts no search.
fn set_search_field(window: HWND, text: &str, cue: &str) {
    set_text(window, SEARCH_ID, text);
    // SAFETY: a timer of this window, or none: the change of the text set
    // it.
    unsafe { KillTimer(window, SEARCH_TIMER) };
    let cue = wide(cue);
    // SAFETY: a field of ours; the text lives for the call, which copies it.
    unsafe {
        SendMessageW(
            control(window, SEARCH_ID),
            EM_SETCUEBANNER,
            1,
            cue.as_ptr() as isize,
        )
    };
}

/// Puts the rule files and skills that go in the list of the third step.
fn fill_setup(window: HWND) {
    let list = control(window, SETUP_ID);
    let Some(rows) = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        state.filling = true;
        let review = state.review.as_ref()?;
        let shown = review.setup_shown();
        let hits = review.setup_search().map(|search| &search.hits);
        let rows: Vec<([String; 5], bool)> = shown
            .iter()
            .map(|index| {
                let row = &review.setup[*index];
                let found = hits
                    .and_then(|hits| hits.get(index))
                    .map(ToString::to_string)
                    .unwrap_or_default();
                (
                    [
                        row.label.clone(),
                        row.kind_label().to_owned(),
                        row.path.clone(),
                        shown_size(row.size),
                        found,
                    ],
                    row.checked,
                )
            })
            .collect();
        state.setup_shown = shown;
        Some(rows)
    }) else {
        set_filling(false);
        return;
    };
    SELECTED.set(None);
    // SAFETY: a list of ours.
    unsafe { SendMessageW(list, LVM_DELETEALLITEMS, 0, 0) };
    for (index, (cells, checked)) in rows.iter().enumerate() {
        insert_row(list, index, cells);
        set_check(list, index, *checked);
    }
    set_filling(false);
    if rows.is_empty() {
        start_preview(window);
    } else {
        select(list, 0);
    }
}

fn set_step(step: Step) {
    WIZARD.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.step = step;
        }
    });
}

fn confirm(window: HWND) {
    let sent = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        let review = state.review.clone()?;
        let confirm = state.confirm.take()?;
        if let Some(stop) = state.search_stop.take() {
            stop.store(true, Ordering::Relaxed);
        }
        let view = WindowView {
            shared: Arc::clone(&state.upload),
        };
        *LAST_UPLOAD.lock().unwrap_or_else(PoisonError::into_inner) =
            Some(Arc::clone(&state.upload));
        state.step = Step::Upload;
        confirm
            .send(Some(Confirmed {
                review,
                view: Box::new(view),
            }))
            .ok()
    });
    if sent.is_none() {
        return;
    }
    // SAFETY: a window of ours.
    unsafe { SetTimer(window, PROGRESS_TIMER, PROGRESS_POLL_MS, None) };
    show_step(window);
    // SAFETY: a control of this thread's window.
    unsafe { SetFocus(control(window, FIRST_BUTTON + CANCEL)) };
}

/// "Back": from the files to the sessions, with their search; from the
/// sessions to the projects.
fn back(window: HWND) {
    let step = WIZARD.with_borrow(|state| state.as_ref().map(|state| state.step));
    if step == Some(Step::Setup) {
        let query = WIZARD.with_borrow_mut(|state| {
            let state = state.as_mut()?;
            state.step = Step::Sessions;
            Some(std::mem::take(&mut state.sessions_query))
        });
        set_search_field(window, &query.unwrap_or_default(), SEARCH_CUE);
        fill_sessions(window);
        show_step(window);
        // SAFETY: a control of this thread's window.
        unsafe { SetFocus(control(window, SESSIONS_ID)) };
        return;
    }
    set_step(Step::Projects);
    fill_projects(window);
    show_step(window);
    // SAFETY: a control of this thread's window.
    unsafe { SetFocus(control(window, PROJECTS_ID)) };
}

/// Stop while the upload runs; Close after it, and on the other steps.
fn cancel(window: HWND) {
    let stop = WIZARD.with_borrow(|state| {
        let state = state.as_ref()?;
        if state.step != Step::Upload {
            return None;
        }
        let upload = state.upload.lock().unwrap_or_else(PoisonError::into_inner);
        if upload.end.is_some() {
            return None;
        }
        upload.cancel.clone()
    });
    match stop {
        Some(cancel) => {
            cancel.cancel();
            show_step(window);
        }
        // SAFETY: the window of this thread.
        None => unsafe {
            DestroyWindow(window);
        },
    }
}

/// The upload printed lines, or ended: the box of its lines and its status
/// follow.
fn upload_changed(window: HWND) {
    let Some((lines, ended)) = WIZARD.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        let upload = state.upload.lock().unwrap_or_else(PoisonError::into_inner);
        let changed = upload.lines.len() != state.shown_lines;
        let lines = changed.then(|| upload.lines.join("\r\n"));
        let ended = upload.end.as_ref().map(|end| !end.failed);
        drop(upload);
        if changed {
            state.shown_lines = state
                .upload
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .lines
                .len();
        }
        Some((lines, ended))
    }) else {
        return;
    };
    if let Some(lines) = lines {
        set_text(window, LOG_ID, &lines);
    }
    if let Some(done) = ended {
        // SAFETY: a timer of this window, or none.
        unsafe { KillTimer(window, PROGRESS_TIMER) };
        if done {
            // SAFETY: a bar of ours.
            unsafe {
                SendMessageW(
                    control(window, PROGRESS_ID),
                    PBM_SETPOS,
                    PROGRESS_RANGE as usize,
                    0,
                )
            };
        }
    }
    show_step(window);
}

/// The bar and the status of the upload, from its progress now. An upload
/// from a terminal ends here: when its progress says it no longer runs.
fn progress_tick(window: HWND) {
    let progress = WIZARD.with_borrow(|state| (state.as_ref()?.progress)());
    let watched_ended = WIZARD.with_borrow(|state| {
        let state = state.as_ref()?;
        let mut upload = state.upload.lock().unwrap_or_else(PoisonError::into_inner);
        let ended = upload.watched
            && upload.end.is_none()
            && !progress.as_ref().is_some_and(Progress::is_running);
        if ended {
            upload.end = Some(watched_end(progress.as_ref(), &state.target));
        }
        Some(ended)
    });
    if watched_ended == Some(true) {
        return upload_changed(window);
    }
    if let Some(progress) = progress.filter(|progress| progress.is_running()) {
        let total = progress.bytes_total.max(1);
        let at = (progress.bytes_done.min(total) as u128 * PROGRESS_RANGE as u128 / total as u128)
            as usize;
        // SAFETY: a bar of ours.
        unsafe { SendMessageW(control(window, PROGRESS_ID), PBM_SETPOS, at, 0) };
    }
    // Only the status: a layout each time would make the window flicker.
    if let Some(view) = step_view() {
        set_text(window, STATUS_ID, &view.status);
    }
}

/// A click on a button, Enter, Esc, or a change of the search or the limit.
fn command(window: HWND, wparam: WPARAM, lparam: LPARAM) -> Option<LRESULT> {
    let id = wparam & 0xffff;
    let code = ((wparam >> 16) & 0xffff) as u32;
    if id == SEARCH_ID {
        if code == EN_CHANGE {
            // SAFETY: a window of ours.
            unsafe { SetTimer(window, SEARCH_TIMER, SEARCH_DELAY_MS, None) };
            return Some(0);
        }
        // Its focus: the dialog draws the frame.
        // SAFETY: the arguments are those that Windows gave.
        return Some(unsafe { dialog_procedure(window, WM_COMMAND, wparam, lparam) });
    }
    if id == LIMIT_ID {
        if code == CBN_SELCHANGE {
            limit_changed(window);
        }
        return Some(0);
    }
    // Enter in the search field searches now.
    // SAFETY: plain call.
    if id == IDOK as usize && unsafe { GetFocus() } == control(window, SEARCH_ID) {
        start_search(window);
        return Some(0);
    }
    let index = if id == IDOK as usize {
        Some(NEXT)
    } else if id == IDCANCEL as usize {
        Some(CANCEL)
    } else {
        id.checked_sub(FIRST_BUTTON)
            .filter(|index| *index < BUTTONS)
    };
    match index {
        Some(SELECT_ALL | SELECT_NONE | LEAVE_OUT) => change_all(window, index.unwrap_or(0)),
        Some(BACK) => back(window),
        Some(NEXT) => next(window),
        Some(_) if id == IDCANCEL as usize => {
            // Esc closes the window; an upload goes on.
            // SAFETY: the window of this thread.
            unsafe { DestroyWindow(window) };
        }
        Some(_) => cancel(window),
        None => {}
    }
    Some(0)
}

/// The window class of the review window, registered once.
fn register_class() {
    static REGISTERED: std::sync::Once = std::sync::Once::new();
    REGISTERED.call_once(|| {
        let class_name = wide(CLASS_NAME);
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
            lpfnWndProc: Some(review_procedure),
            hInstance: instance,
            hCursor: cursor,
            hIcon: large,
            hIconSm: small,
            lpszClassName: class_name.as_ptr(),
            ..WNDCLASSEXW::default()
        };
        // SAFETY: the class is filled in, and its strings live for the call.
        if unsafe { RegisterClassExW(&class) } == 0 {
            warn!(error = %io::Error::last_os_error(), "the class of the review window");
        }
    });
}

/// The window procedure of the review window. What it does not handle, the
/// procedure of a dialog does: the background, the colours, the frame of
/// the search field, a change of the look.
unsafe extern "system" fn review_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_COMMAND => {
            if let Some(answer) = command(window, wparam, lparam) {
                return answer;
            }
        }
        WM_NOTIFY => {
            // SAFETY: a notification comes with its header, and a change of
            // an item of a list with all of NMLISTVIEW.
            let header = unsafe { &*(lparam as *const NMHDR) };
            if matches!(header.idFrom, PROJECTS_ID | SESSIONS_ID | SETUP_ID)
                && header.code == LVN_ITEMCHANGED
            {
                item_changed(window, header.idFrom, unsafe {
                    &*(lparam as *const NMLISTVIEW)
                });
            }
        }
        WM_TIMER => match wparam {
            SEARCH_TIMER => start_search(window),
            PROGRESS_TIMER => progress_tick(window),
            PREVIEW_TIMER => start_preview(window),
            _ => {}
        },
        LOADED_MESSAGE => loaded(window),
        SEARCHED_MESSAGE => searched(window, wparam),
        PREVIEWED_MESSAGE => previewed(window, wparam),
        UPLOAD_MESSAGE => upload_changed(window),
        WM_CLOSE => {
            // SAFETY: the window of this thread.
            unsafe { DestroyWindow(window) };
        }
        WM_SIZE => lay_out(window),
        WM_GETMINMAXINFO => {
            let dpi = window_dpi(window);
            let smallest = outer_size(
                (
                    scaled(look::REVIEW_MIN_SIZE.0, dpi),
                    scaled(look::REVIEW_MIN_SIZE.1, dpi),
                ),
                dpi,
            );
            // SAFETY: Windows gives the structure with the message.
            let info = unsafe { &mut *(lparam as *mut MINMAXINFO) };
            info.ptMinTrackSize.x = smallest.0;
            info.ptMinTrackSize.y = smallest.1;
        }
        // The window moved to a screen of another scale: where and as large
        // as Windows suggests, laid out for it (`WM_SIZE`).
        WM_DPICHANGED => {
            // SAFETY: Windows gives the suggested rectangle with the message.
            let suggested = unsafe { *(lparam as *const RECT) };
            // SAFETY: a window of ours.
            unsafe {
                SetWindowPos(
                    window,
                    std::ptr::null_mut(),
                    suggested.left,
                    suggested.top,
                    suggested.right - suggested.left,
                    suggested.bottom - suggested.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                )
            };
            lay_out(window);
        }
        // The list of the box of the limit, in the colours of the text.
        WM_CTLCOLORLISTBOX => {
            // SAFETY: the arguments are those that Windows gave.
            return unsafe { dialog_procedure(window, WM_CTLCOLOREDIT, wparam, lparam) };
        }
        // The look changed: the dialog takes it, then the lists.
        WM_SETTINGCHANGE | WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            // SAFETY: the arguments are those that Windows gave.
            let answer = unsafe { dialog_procedure(window, message, wparam, lparam) };
            style_controls(window);
            return answer;
        }
        WM_DESTROY => {
            let font = WIZARD.with_borrow_mut(|state| {
                let state = state.as_mut()?;
                if let Some(stop) = state.search_stop.take() {
                    stop.store(true, Ordering::Relaxed);
                }
                state
                    .upload
                    .lock()
                    .unwrap_or_else(PoisonError::into_inner)
                    .open = false;
                // Closed before the upload: the tray action stops waiting.
                if let Some(confirm) = state.confirm.take() {
                    let _ = confirm.send(None);
                }
                Some(std::mem::take(&mut state.heading_font))
            });
            if let Some(font) = font.filter(|font| *font != 0) {
                // SAFETY: the font of the heading, whose control is gone.
                unsafe { DeleteObject(font as _) };
            }
            // The font, the colours and the icons of the dialog state.
            // SAFETY: the arguments are those that Windows gave.
            unsafe { dialog_procedure(window, message, wparam, lparam) };
            // SAFETY: plain call: it ends the message loop of `show`.
            unsafe { PostQuitMessage(0) };
        }
        // SAFETY: the arguments are those that Windows gave.
        _ => return unsafe { dialog_procedure(window, message, wparam, lparam) },
    }
    0
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::time::Duration;

    use super::*;
    use crate::contexts::{self, Contexts};

    /// Opens the window on sessions of a folder of its own, for a look:
    /// `cargo test -- --ignored review_window_for_a_look`. After the second
    /// step it shows an upload that asks for the sign-in, then ends. It
    /// ends when the window closes.
    #[test]
    #[ignore = "opens a window on the desktop"]
    fn review_window_for_a_look() {
        let home = tempfile::tempdir().unwrap();
        let mut all = Contexts::empty();
        let id = all.add("https://archestra.example.com", Some("acme"));
        all.current = Some(id);
        contexts::save(home.path(), &all).unwrap();
        let folder = home.path().join(".claude/projects/-work");
        fs::create_dir_all(&folder).unwrap();
        let prompts = [
            ("work", "Fix the flaky login test in the backend"),
            ("work", "Add the export of the usage report as CSV"),
            (
                "notes",
                "Why does the build fail on Windows? The password is hunter2",
            ),
            ("work", "Rename the settings page and update the docs"),
            ("notes", "Draft the release notes"),
        ];
        for (index, (cwd, prompt)) in prompts.iter().enumerate() {
            let cwd = home.path().join(cwd).to_string_lossy().into_owned();
            let line = |kind: &str, at: &str, content: serde_json::Value| {
                serde_json::json!({"type": kind, "cwd": cwd, "timestamp": at,
                    "message": {"role": kind, "content": content}})
                .to_string()
            };
            let text = [
                line("user", "2026-12-14T10:00:00Z", serde_json::json!(prompt)),
                line(
                    "assistant",
                    &format!("2026-12-1{index}T11:0{index}:00Z"),
                    serde_json::json!([{"type": "text", "text": "Done."}]),
                ),
            ]
            .join("\n");
            fs::write(folder.join(format!("session-{index}.jsonl")), text).unwrap();
        }
        // ARCHESTRA_LOOK_HOME: the sessions of another home, such as a
        // scratch one, in place of these.
        let path = std::env::var_os("ARCHESTRA_LOOK_HOME")
            .map_or_else(|| home.path().to_owned(), std::path::PathBuf::from);
        let started = std::time::Instant::now();
        // The upload runs once the person confirms. ARCHESTRA_LOOK_RUNNING:
        // one from a terminal runs from the start, and the window shows it.
        let uploading = Arc::new(AtomicBool::new(
            std::env::var_os("ARCHESTRA_LOOK_RUNNING").is_some(),
        ));
        let runs = Arc::clone(&uploading);
        let confirmed = open(ReviewWindow {
            title: "Archestra".to_owned(),
            target: "Archestra".to_owned(),
            load: Box::new(move || {
                std::thread::sleep(Duration::from_secs(2));
                crate::sessions::load_review(&path).map_err(|error| error.to_string())
            }),
            progress: Box::new(move || {
                if !runs.load(Ordering::Relaxed) {
                    return None;
                }
                let seconds = started.elapsed().as_secs();
                Some(Progress {
                    pid: std::process::id(),
                    sessions_total: 4,
                    sessions_done: (seconds % 4) as usize,
                    bytes_total: 4_000_000,
                    bytes_done: (seconds % 4) * 1_000_000,
                    current: Some("Fix the flaky login test in the backend".to_owned()),
                    ..Progress::default()
                })
            }),
        });
        let Some(confirmed) = confirmed else {
            // Shown on an upload from a terminal: until it is closed.
            while OPEN.load(Ordering::Acquire) != 0 {
                std::thread::sleep(Duration::from_millis(200));
            }
            println!("closed before the upload");
            return;
        };
        uploading.store(true, Ordering::Relaxed);
        println!("confirmed: {}", confirmed.review.to_upload());
        let view = confirmed.view;
        view.watch(&Cancel::default());
        view.line("Sign this computer in to https://archestra.example.com to upload the sessions.");
        view.line("This device is not authorized. Approve it in the browser:");
        view.line("https://archestra.example.com/desktop/approve?code=ABCD-EFGH");
        view.line("Make sure the code ABCD-EFGH matches the code in the browser.");
        std::thread::sleep(Duration::from_secs(20));
        view.ended(&End {
            text: "4 sessions uploaded to Archestra.".to_owned(),
            failed: false,
            title: "4 sessions uploaded to Archestra".to_owned(),
            body: None,
        });
        while view.is_open() {
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}
