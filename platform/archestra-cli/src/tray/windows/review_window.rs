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
//!
//! The person drags the grip between the list and the preview to give the
//! preview more or less room; a double-click gives it its height back.
//! Over the preview, Full view, or a double-click on a row, opens the whole
//! session, rule file or skill in a large window ([`full_view`]).

use std::cell::RefCell;
use std::io;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, PoisonError};

use tracing::warn;
use windows_sys::Win32::Foundation::POINT;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    CreateSolidBrush, DT_SINGLELINE, DeleteObject, FW_SEMIBOLD, GetStockObject, HBRUSH, HDC, HFONT,
    NULL_PEN, RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE, RedrawWindow, RestoreDC, RoundRect,
    SaveDC, ScreenToClient, SelectObject, SetBkColor, SetTextColor,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::Win32::UI::Controls::{
    CDDS_ITEMPREPAINT, CDDS_PREPAINT, CDRF_DODEFAULT, CDRF_NOTIFYITEMDRAW, EM_SETCUEBANNER,
    EM_SETMARGINS, ICC_BAR_CLASSES, ICC_LISTVIEW_CLASSES, ICC_PROGRESS_CLASS, INITCOMMONCONTROLSEX,
    LVCF_FMT, LVCF_TEXT, LVCF_WIDTH, LVCFMT_RIGHT, LVCOLUMNW, LVHITTESTINFO, LVHT_ONITEMSTATEICON,
    LVIF_STATE, LVIF_TEXT, LVIS_FOCUSED, LVIS_SELECTED, LVIS_STATEIMAGEMASK, LVITEMW,
    LVM_DELETEALLITEMS, LVM_GETHEADER, LVM_GETNEXTITEM, LVM_HITTEST, LVM_INSERTCOLUMNW,
    LVM_INSERTITEMW, LVM_SETBKCOLOR, LVM_SETCOLUMNWIDTH, LVM_SETEXTENDEDLISTVIEWSTYLE,
    LVM_SETITEMSTATE, LVM_SETITEMTEXTW, LVM_SETTEXTBKCOLOR, LVM_SETTEXTCOLOR, LVN_ITEMCHANGED,
    LVNI_SELECTED, LVS_EX_CHECKBOXES, LVS_EX_DOUBLEBUFFER, LVS_EX_FULLROWSELECT, LVS_EX_LABELTIP,
    LVS_NOSORTHEADER, LVS_REPORT, LVS_SHOWSELALWAYS, LVS_SINGLESEL, LVSCW_AUTOSIZE_USEHEADER,
    NM_CUSTOMDRAW, NM_DBLCLK, NMCUSTOMDRAW, NMHDR, NMITEMACTIVATE, NMLISTVIEW, PBM_SETBARCOLOR,
    PBM_SETBKCOLOR, PBM_SETPOS, PBM_SETRANGE32, PROGRESS_CLASSW, TOOLTIPS_CLASSW, TTF_IDISHWND,
    TTF_SUBCLASS, TTM_ADDTOOLW, TTS_ALWAYSTIP, TTS_NOPREFIX, TTTOOLINFOW, WC_LISTVIEWW,
};
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    EnableWindow, GetFocus, ReleaseCapture, SetCapture, SetFocus,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BN_CLICKED, BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CB_ADDSTRING, CB_GETCURSEL, CB_SETCURSEL,
    CBN_SELCHANGE, CBS_DROPDOWNLIST, CS_DBLCLKS, CW_USEDEFAULT, CallWindowProcW, CreateWindowExW,
    DestroyWindow, DispatchMessageW, EC_LEFTMARGIN, EC_RIGHTMARGIN, EN_CHANGE, ES_AUTOHSCROLL,
    ES_AUTOVSCROLL, ES_MULTILINE, ES_READONLY, GWLP_WNDPROC, GetClientRect, GetCursorPos,
    GetDlgItem, GetMessageW, GetWindowTextLengthW, GetWindowTextW, HMENU, HTCLIENT, IDC_ARROW,
    IDC_SIZENS, IDCANCEL, IDOK, IsDialogMessageW, KillTimer, LoadCursorW, MB_ICONINFORMATION,
    MB_ICONWARNING, MB_OK, MINMAXINFO, MSG, MessageBoxW, MoveWindow, PostMessageW, PostQuitMessage,
    RegisterClassExW, SW_HIDE, SW_RESTORE, SW_SHOW, SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW,
    SetCursor, SetForegroundWindow, SetTimer, SetWindowLongPtrW, SetWindowPos, SetWindowTextW,
    ShowWindow, TranslateMessage, WM_APP, WM_CAPTURECHANGED, WM_CLOSE, WM_COMMAND, WM_CTLCOLORBTN,
    WM_CTLCOLOREDIT, WM_CTLCOLORLISTBOX, WM_DESTROY, WM_DPICHANGED, WM_ERASEBKGND,
    WM_GETMINMAXINFO, WM_LBUTTONDBLCLK, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MOUSEMOVE, WM_NOTIFY,
    WM_SETCURSOR, WM_SETFONT, WM_SETTINGCHANGE, WM_SIZE, WM_SYSCOLORCHANGE, WM_THEMECHANGED,
    WM_TIMER, WNDCLASSEXW, WNDPROC, WS_BORDER, WS_CHILD, WS_EX_TOPMOST, WS_MAXIMIZEBOX, WS_POPUP,
    WS_TABSTOP, WS_THICKFRAME, WS_VISIBLE, WS_VSCROLL,
};

use super::{
    DETAILS_ID, DIALOG, DIALOG_EX_STYLE, DIALOG_STYLE, DialogState, FIELD_ID, FIRST_BUTTON,
    NOTE_ID, SS_NOPREFIX, apply_look, class_icons, dialog_procedure, font_at, measure,
    measure_with, rich_text, set_window_icons, text_width, theme, window_dpi, work_area_at_pointer,
};
use crate::bridge::win32::wide;
use crate::sessions::{LIMITS, Look as PreviewLook, Preview, Progress, Review, SearchResult};
use crate::tray::actions::sessions::{Confirmed, ReviewWindow, watched_end};
use crate::tray::look::{self, Area, ReviewPiece, ReviewRows, scaled};
use crate::tray::review_wizard::{
    self, AGENT_ADD, AGENT_TIP, AgentButton, BACK, BUTTONS, CANCEL, FULL_VIEW, FULL_VIEW_TIP,
    LEAVE_OUT, LEFT, LIMIT_LABEL, NEXT, NO_SESSIONS, PREVIEW_LABEL, PROJECT_COLUMNS, READING,
    READING_SESSION, RIGHT, SEARCH_CUE, SELECT_ALL, SELECT_FILE, SELECT_NONE, SELECT_SESSION,
    SESSION_COLUMNS, SESSION_STATE_COLUMN, SETUP_COLUMNS, SETUP_SEARCH_CUE, Step, StepInputs,
    StepView, UploadShared, WindowView, add_agent, check_agent, keep_last_upload, limit_text,
    project_cells, running_upload, session_cells, setup_cells,
};

mod full_view;

const CLASS_NAME: &str = "ArchestraTraySessions";
/// The read of the sessions ended: the lists show them.
const LOADED_MESSAGE: u32 = WM_APP + 20;
/// A search ended; `wparam` is its number.
const SEARCHED_MESSAGE: u32 = WM_APP + 21;
/// The upload printed a line, or ended.
const UPLOAD_MESSAGE: u32 = WM_APP + 22;
/// The preview of the selected session is read: its number is the wparam.
const PREVIEWED_MESSAGE: u32 = WM_APP + 23;
/// Claude Code answered whether it has the MCP server of the sessions, or
/// the add of it ended.
const AGENT_MESSAGE: u32 = WM_APP + 24;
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
const FULL_VIEW_ID: usize = 45;
/// Add to Claude Code, at the right of the heading.
const AGENT_ID: usize = 46;
const SEARCH_ID: usize = FIELD_ID;
const LOG_ID: usize = DETAILS_ID;
/// The name of the preview is in the second colour, as the note of a
/// dialog is.
const PREVIEW_LABEL_ID: usize = NOTE_ID;
/// The grip between the list and the preview, the row over the preview
/// with its name and Full view, and the least that a drag of the grip
/// leaves to the list and to the preview, in pixels at 100%.
const GRIP: i32 = 10;
const PREVIEW_HEADER: i32 = 30;
const LEAST_PANE: i32 = 60;
/// The bar in the middle of the grip, which says that it can be dragged.
const GRIP_BAR: (i32, i32) = (36, 4);

/// The height of the preview that the person chose with the grip, at 100%,
/// for the life of the process; 0: the height of the layout.
static CHOSEN_PREVIEW: AtomicI32 = AtomicI32::new(0);

/// The read of the sessions, which its thread hands over.
type Loaded = Arc<Mutex<Option<Result<Review, String>>>>;
/// The last search that ended: its number, and what it found.
type Searched = Arc<Mutex<Option<(usize, SearchResult)>>>;
/// The last preview that was read: its number, and what it shows.
type Previewed = Arc<Mutex<Option<(usize, Preview)>>>;

/// The window that is open, as a number. 0: none; [`OPENING`]: one is
/// made.
static OPEN: AtomicUsize = AtomicUsize::new(0);
const OPENING: usize = 1;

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
    /// The grip between the list and the preview, where the layout placed
    /// it, and the height of the preview there; a drag of the grip: where
    /// the pointer was and the height of the preview then.
    grip: Option<Area>,
    preview_height: i32,
    drag: Option<(i32, i32)>,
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
    let running = running_upload(&*window_of.progress);
    let attached = running.is_some();
    let upload = running.unwrap_or_default();
    {
        let mut upload = upload.lock().unwrap_or_else(PoisonError::into_inner);
        upload.open = true;
        let target = window as usize;
        // SAFETY: plain call; a window that is gone makes it fail.
        upload.wake = Some(Arc::new(move || unsafe {
            PostMessageW(target as HWND, UPLOAD_MESSAGE, 0, 0);
        }));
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
            grip: None,
            preview_height: 0,
            drag: None,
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
    child(
        window,
        "STATIC",
        PREVIEW_LABEL,
        SS_NOPREFIX,
        PREVIEW_LABEL_ID,
    );
    let full = child(
        window,
        "BUTTON",
        FULL_VIEW,
        BS_PUSHBUTTON as u32 | WS_TABSTOP,
        FULL_VIEW_ID,
    );
    add_tip(window, full, FULL_VIEW_TIP);
    let agent = child(
        window,
        "BUTTON",
        AGENT_ADD,
        BS_PUSHBUTTON as u32 | WS_TABSTOP,
        AGENT_ID,
    );
    add_tip(window, agent, AGENT_TIP);
    with_agent(|agent| *agent = Agent::default());
    let target = window as usize;
    check_agent(move |button| {
        with_agent(|agent| agent.button = button);
        // SAFETY: plain call; a window that is gone makes it fail.
        unsafe { PostMessageW(target as HWND, AGENT_MESSAGE, 0, 0) };
    });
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
        // The keys of the full view go to it first.
        if full_view::translate(&message) {
            continue;
        }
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
        // The bar classes have the tooltips.
        dwICC: ICC_LISTVIEW_CLASSES | ICC_PROGRESS_CLASS | ICC_BAR_CLASSES,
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

/// A tooltip with `text` on the control `tool`, in the look of the window.
fn add_tip(window: HWND, tool: HWND, text: &str) {
    // SAFETY: the class is the tooltip control's; the owner is the window,
    // which takes it along when it goes. Null: no tooltip control.
    let tip = unsafe {
        CreateWindowExW(
            WS_EX_TOPMOST,
            TOOLTIPS_CLASSW,
            std::ptr::null(),
            WS_POPUP | TTS_NOPREFIX | TTS_ALWAYSTIP,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            window,
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if tip.is_null() || tool.is_null() {
        return;
    }
    theme::control(tip, theme::current().is_dark());
    let mut text = wide(text);
    let info = TTTOOLINFOW {
        cbSize: size_of::<TTTOOLINFOW>() as u32,
        uFlags: TTF_IDISHWND | TTF_SUBCLASS,
        hwnd: window,
        uId: tool as usize,
        lpszText: text.as_mut_ptr(),
        ..TTTOOLINFOW::default()
    };
    // SAFETY: a tooltip control of ours; it copies the text.
    unsafe { SendMessageW(tip, TTM_ADDTOOLW, 0, &raw const info as LPARAM) };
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
    theme::control(control(window, FULL_VIEW_ID), dark);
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

fn step_view() -> Option<StepView> {
    WIZARD.with_borrow(|state| {
        let state = state.as_ref()?;
        let upload = state.upload.lock().unwrap_or_else(PoisonError::into_inner);
        Some(review_wizard::step_view(&StepInputs {
            step: state.step,
            target: &state.target,
            text: &state.text,
            review: state.review.as_ref(),
            searching: state.search_stop.is_some(),
            progress: &*state.progress,
            upload: &upload,
            attached: state.attached,
        }))
    })
}

/// Where Claude Code stands with the MCP server of the sessions, and what
/// an add that ended says to the person: its text, and whether it failed.
#[derive(Default)]
struct Agent {
    button: AgentButton,
    told: Option<(String, bool)>,
}

static AGENT: Mutex<Option<Agent>> = Mutex::new(None);

fn with_agent<T>(work: impl FnOnce(&mut Agent) -> T) -> T {
    let mut agent = AGENT.lock().unwrap_or_else(PoisonError::into_inner);
    work(agent.get_or_insert_with(Agent::default))
}

/// Add to Claude Code: adds the MCP server off this thread.
fn add_to_claude_code(window: HWND) {
    if !with_agent(|agent| agent.button.works()) {
        return;
    }
    let Some(home) = std::env::home_dir() else {
        return;
    };
    with_agent(|agent| agent.button = AgentButton::Adding);
    show_step(window);
    let target = window as usize;
    add_agent(home, move |button, text, failed| {
        with_agent(|agent| {
            agent.button = button;
            agent.told = Some((text, failed));
        });
        // SAFETY: plain call; a window that is gone makes it fail.
        unsafe { PostMessageW(target as HWND, AGENT_MESSAGE, 0, 0) };
    });
}

/// Claude Code answered: the button shows it, and an add says how it went.
fn agent_changed(window: HWND) {
    show_step(window);
    let Some((text, failed)) = with_agent(|agent| agent.told.take()) else {
        return;
    };
    let title = if failed {
        "Claude Code did not get the MCP server"
    } else {
        "Claude Code can help you choose"
    };
    let (text, title) = (wide(&text), wide(title));
    let icon = if failed {
        MB_ICONWARNING
    } else {
        MB_ICONINFORMATION
    };
    // SAFETY: a window of ours; the texts live for the call.
    unsafe { MessageBoxW(window, text.as_ptr(), title.as_ptr(), MB_OK | icon) };
}

thread_local! {
    /// The item of the list of sessions that is selected, as the list said
    /// last.
    static SELECTED: std::cell::Cell<Option<usize>> = const { std::cell::Cell::new(None) };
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
    set_shown(window, PREVIEW_LABEL_ID, view.preview);
    set_shown(window, FULL_VIEW_ID, view.preview);
    set_shown(window, TOTALS_ID, choosing);
    set_shown(window, PROGRESS_ID, !choosing);
    set_shown(window, STATUS_ID, !choosing);
    set_shown(window, LOG_ID, view.log);
    for (index, label) in view.buttons.iter().enumerate() {
        set_shown(window, FIRST_BUTTON + index, label.is_some());
    }
    let agent = with_agent(|agent| agent.button.clone());
    let agent_label = agent.label().filter(|_| choosing);
    if let Some(label) = agent_label {
        set_text(window, AGENT_ID, label);
    }
    set_shown(window, AGENT_ID, agent_label.is_some());
    set_enabled(window, AGENT_ID, agent.works());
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
    // Add to Claude Code at the right of the heading, which gives it room.
    let agent_label =
        with_agent(|agent| agent.button.label()).filter(|_| view.step != Step::Upload);
    let mut heading = layout.heading;
    if let Some(label) = agent_label {
        let width = (text_width(&wide(label), font) + 2 * scaled(12, dpi)).max(scaled(88, dpi));
        let height = scaled(24, dpi);
        place(
            AGENT_ID,
            Area {
                left: heading.right - width,
                top: heading.top - scaled(2, dpi),
                right: heading.right,
                bottom: heading.top - scaled(2, dpi) + height,
            },
            font,
        );
        heading.right -= width + scaled(12, dpi);
    }
    place(HEADING_ID, heading, heading_font);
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
    // The list and the preview share their room as the person chose with
    // the grip; the row over the preview has its name and Full view.
    let split = view.preview.then(|| {
        split(
            layout.list,
            layout.preview,
            CHOSEN_PREVIEW.load(Ordering::Relaxed),
            dpi,
        )
    });
    let list = split.as_ref().map_or(layout.list, |split| split.list);
    place(PROJECTS_ID, list, font);
    place(SESSIONS_ID, list, font);
    place(SETUP_ID, list, font);
    place(LOG_ID, layout.list, font);
    if let Some(split) = &split {
        let full = text_width(&wide(FULL_VIEW), font) + 2 * scaled(12, dpi);
        let full = full.max(scaled(80, dpi));
        let button_height = scaled(24, dpi);
        let top = split.header.top + (split.header.bottom - split.header.top - button_height) / 2;
        place(
            FULL_VIEW_ID,
            Area {
                left: split.header.right - full,
                top,
                right: split.header.right,
                bottom: top + button_height,
            },
            font,
        );
        let line = measure_with(&wide(PREVIEW_LABEL), 0, font, DT_SINGLELINE).1;
        let label_top = split.header.top + (split.header.bottom - split.header.top - line) / 2;
        place(
            PREVIEW_LABEL_ID,
            Area {
                left: split.header.left,
                top: label_top,
                right: split.header.right - full - scaled(8, dpi),
                bottom: label_top + line,
            },
            font,
        );
    }
    WIZARD.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.grip = split.as_ref().map(|split| split.grip);
            state.preview_height = split
                .as_ref()
                .map_or(0, |split| split.preview.bottom - split.preview.top);
        }
    });
    let preview = split.as_ref().map_or(layout.preview, |split| split.preview);
    place(PROGRESS_ID, layout.progress, font);
    place(STATUS_ID, layout.status, font);
    place_preview(window, preview, font, dpi);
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
    let list_width = list.right - list.left - scaled(24, dpi);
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
        Some(
            (0..review.projects.len())
                .map(|index| {
                    (
                        project_cells(review, index),
                        review.projects[index].selected,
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
            None => vec![(SELECT_FILE.to_owned(), PreviewLook::Note)],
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
        Some(true) => READING_SESSION,
        _ => SELECT_SESSION,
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
        let rows: Vec<([String; 5], bool)> = shown
            .iter()
            .map(|index| (setup_cells(review, *index), review.setup[*index].checked))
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
        keep_last_upload(&state.upload);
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
    if id == AGENT_ID {
        if code == BN_CLICKED {
            add_to_claude_code(window);
        }
        return Some(0);
    }
    if id == FULL_VIEW_ID {
        if code == BN_CLICKED {
            let list = list_of_step();
            if let Some(item) = list.and_then(|list| selected_in(control(window, list))) {
                open_full_view(window, item);
            }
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

/// The list of the step that has a full view: the sessions or the files.
fn list_of_step() -> Option<usize> {
    let step = WIZARD.with_borrow(|state| state.as_ref().map(|state| state.step))?;
    match step {
        Step::Sessions => Some(SESSIONS_ID),
        Step::Setup => Some(SETUP_ID),
        Step::Projects | Step::Upload => None,
    }
}

/// The row of a double-click on a list, unless it is on the check box of
/// the row, which the click changes.
fn double_clicked(list: HWND, activate: &NMITEMACTIVATE) -> Option<usize> {
    let mut hit = LVHITTESTINFO {
        pt: activate.ptAction,
        ..LVHITTESTINFO::default()
    };
    // SAFETY: a list of ours; the record lives for the call, which fills it
    // in.
    let item = unsafe { SendMessageW(list, LVM_HITTEST, 0, (&raw mut hit) as isize) };
    if item < 0 || hit.flags & LVHT_ONITEMSTATEICON != 0 {
        return None;
    }
    usize::try_from(item).ok()
}

/// The row of the review that row `item` of the list of `step` shows.
fn review_index(step: Step, item: usize, shown: &[usize], setup_shown: &[usize]) -> Option<usize> {
    match step {
        Step::Sessions => shown.get(item).copied(),
        Step::Setup => setup_shown.get(item).copied(),
        Step::Projects | Step::Upload => None,
    }
}

/// Opens the full view of row `item` of the list of the step.
fn open_full_view(window: HWND, item: usize) {
    let view = WIZARD.with_borrow(|state| {
        let state = state.as_ref()?;
        let index = review_index(state.step, item, &state.shown, &state.setup_shown)?;
        review_wizard::full_view(state.review.as_ref()?, state.step, index)
    });
    if let Some(view) = view {
        full_view::open(window, view);
    }
}

/// The list, the grip, the row over the preview and the preview, in the
/// room that the layout gives the list and the preview.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Split {
    list: Area,
    grip: Area,
    header: Area,
    preview: Area,
}

/// Shares the room of `list` and `preview` as the layout placed them: the
/// list keeps its height and the preview has the rest, or the preview has
/// the height `chosen` (at 100%; 0: none) that the person dragged it to.
/// Each keeps at least a little room.
fn split(list: Area, preview: Area, chosen: i32, dpi: u32) -> Split {
    let px = |value: i32| scaled(value, dpi);
    let (top, bottom) = (list.top, preview.bottom.max(list.top));
    let (grip, header) = (px(GRIP), px(PREVIEW_HEADER));
    // The room of the list and of the preview, without the grip and the row.
    let room = (bottom - top - grip - header).max(0);
    let least = px(LEAST_PANE).min(room / 2);
    let natural = bottom - (list.bottom + grip + header);
    let wanted = if chosen > 0 { px(chosen) } else { natural };
    let height = wanted.clamp(least, (room - least).max(least));
    let list_bottom = top + (room - height);
    // With no room, each is at the bottom and has no height.
    let line = |top: i32, height: i32| Area {
        left: list.left,
        top: top.min(bottom),
        right: list.right,
        bottom: (top + height).min(bottom),
    };
    Split {
        list: line(top, list_bottom - top),
        grip: line(list_bottom, grip),
        header: line(list_bottom + grip, header),
        preview: line(list_bottom + grip + header, height),
    }
}

/// `value` pixels at `dpi`, at 100%.
fn unscaled(value: i32, dpi: u32) -> i32 {
    let dpi = dpi.max(1) as i32;
    (value * look::BASE_DPI as i32 + dpi / 2) / dpi
}

fn on(area: Area, x: i32, y: i32) -> bool {
    x >= area.left && x < area.right && y >= area.top && y < area.bottom
}

/// Where the pointer is in a message of the mouse, in the client area: the
/// low and the high word, which can be below 0 with the capture.
fn x_of(lparam: LPARAM) -> i32 {
    i32::from((lparam & 0xffff) as u16 as i16)
}

fn y_of(lparam: LPARAM) -> i32 {
    i32::from(((lparam >> 16) & 0xffff) as u16 as i16)
}

/// The pointer is on the grip, or drags it.
fn pointer_on_grip(window: HWND) -> bool {
    let mut point = POINT::default();
    // SAFETY: `point` is a valid POINT; a window of ours.
    unsafe {
        GetCursorPos(&mut point);
        ScreenToClient(window, &mut point);
    }
    WIZARD.with_borrow(|state| {
        state.as_ref().is_some_and(|state| {
            state.drag.is_some() || state.grip.is_some_and(|grip| on(grip, point.x, point.y))
        })
    })
}

/// The bar in the middle of the grip, in the second colour of the text.
fn paint_grip(context: HDC) {
    let picked = WIZARD
        .with_borrow(|state| state.as_ref()?.grip)
        .and_then(|grip| {
            let colour = DIALOG.with_borrow(|state| Some(state.colours.as_ref()?.secondary))?;
            Some((grip, colour))
        });
    let Some((grip, colour)) = picked else {
        return;
    };
    let height = grip.bottom - grip.top;
    // The bar is at the scale of the grip, which is `GRIP` at 100%.
    let width = GRIP_BAR.0 * height / GRIP;
    let thickness = (GRIP_BAR.1 * height / GRIP).max(2);
    let middle = ((grip.left + grip.right) / 2, (grip.top + grip.bottom) / 2);
    // SAFETY: the device context that Windows gave; the brush is made here
    // and deleted after the context is as it was.
    unsafe {
        let brush = CreateSolidBrush(colour);
        let saved = SaveDC(context);
        SelectObject(context, GetStockObject(NULL_PEN));
        SelectObject(context, brush);
        RoundRect(
            context,
            middle.0 - width / 2,
            middle.1 - thickness / 2,
            middle.0 + width / 2 + 1,
            middle.1 + thickness / 2 + 1,
            thickness,
            thickness,
        );
        RestoreDC(context, saved);
        DeleteObject(brush as HBRUSH);
    }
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
            // A double-click on the grip gives the preview its height back.
            style: CS_DBLCLKS,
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
            // A double-click on a row of the sessions or of the files, not
            // on its check box, opens its full view.
            if matches!(header.idFrom, SESSIONS_ID | SETUP_ID)
                && header.code == NM_DBLCLK
                && list_of_step() == Some(header.idFrom)
            {
                // SAFETY: a double-click on a list comes with all of
                // NMITEMACTIVATE.
                let activate = unsafe { &*(lparam as *const NMITEMACTIVATE) };
                if let Some(item) = double_clicked(header.hwndFrom, activate) {
                    open_full_view(window, item);
                }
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
        AGENT_MESSAGE => agent_changed(window),
        // The background, then the bar of the grip on it.
        WM_ERASEBKGND => {
            // SAFETY: the arguments are those that Windows gave.
            let answer = unsafe { dialog_procedure(window, message, wparam, lparam) };
            paint_grip(wparam as HDC);
            return answer;
        }
        WM_SETCURSOR => {
            let on_grip = wparam == window as usize
                && (lparam & 0xffff) as u32 == HTCLIENT
                && pointer_on_grip(window);
            if on_grip {
                // SAFETY: a stock cursor.
                unsafe { SetCursor(LoadCursorW(std::ptr::null_mut(), IDC_SIZENS)) };
                return 1;
            }
            // SAFETY: the arguments are those that Windows gave.
            return unsafe { dialog_procedure(window, message, wparam, lparam) };
        }
        WM_LBUTTONDOWN => {
            let y = y_of(lparam);
            let start = WIZARD.with_borrow_mut(|state| {
                let state = state.as_mut()?;
                let grip = state.grip?;
                if !on(grip, x_of(lparam), y) {
                    return None;
                }
                state.drag = Some((y, state.preview_height));
                Some(())
            });
            if start.is_some() {
                // SAFETY: a window of this thread.
                unsafe { SetCapture(window) };
            }
        }
        // The preview follows the pointer: up makes it taller.
        WM_MOUSEMOVE => {
            let dpi = window_dpi(window);
            let dragged = WIZARD.with_borrow(|state| {
                let (from, height) = state.as_ref()?.drag?;
                Some(height + from - y_of(lparam))
            });
            if let Some(height) = dragged {
                CHOSEN_PREVIEW.store(unscaled(height, dpi).max(1), Ordering::Relaxed);
                lay_out(window);
            }
        }
        WM_LBUTTONUP => {
            if WIZARD.with_borrow(|state| state.as_ref().is_some_and(|state| state.drag.is_some()))
            {
                // SAFETY: plain call; the capture ends, and with it the drag.
                unsafe { ReleaseCapture() };
            }
        }
        WM_CAPTURECHANGED => WIZARD.with_borrow_mut(|state| {
            if let Some(state) = state {
                state.drag = None;
            }
        }),
        // A double-click on the grip gives the preview its height back.
        WM_LBUTTONDBLCLK => {
            let on_grip = WIZARD.with_borrow(|state| {
                state
                    .as_ref()
                    .and_then(|state| state.grip)
                    .is_some_and(|grip| on(grip, x_of(lparam), y_of(lparam)))
            });
            if on_grip {
                CHOSEN_PREVIEW.store(0, Ordering::Relaxed);
                lay_out(window);
            }
        }
        // Full view is in the room of the list, not in the strip of the
        // buttons.
        WM_CTLCOLORBTN if lparam as HWND == control(window, FULL_VIEW_ID) => {
            let picked = DIALOG.with_borrow(|state| {
                state
                    .colours
                    .as_ref()
                    .map(|colours| (colours.content.colour, colours.content.brush))
            });
            if let Some((background, brush)) = picked {
                // SAFETY: the device context that Windows gave for the
                // button.
                unsafe { SetBkColor(wparam as HDC, background) };
                return brush as LRESULT;
            }
            // SAFETY: the arguments are those that Windows gave.
            return unsafe { dialog_procedure(window, message, wparam, lparam) };
        }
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
            full_view::close();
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

    fn line(top: i32, bottom: i32) -> Area {
        Area {
            left: 24,
            top,
            right: 876,
            bottom,
        }
    }

    #[test]
    fn the_grip_and_the_row_of_the_preview_go_between_the_list_and_the_preview() {
        let (list, preview) = (line(100, 300), line(308, 600));
        let split = split(list, preview, 0, 96);
        // As the layout placed them: the list keeps its height.
        assert_eq!(split.list, line(100, 300));
        assert_eq!(split.grip, line(300, 300 + GRIP));
        assert_eq!(split.header.bottom - split.header.top, PREVIEW_HEADER);
        assert_eq!(split.preview.top, split.header.bottom);
        assert_eq!(split.preview.bottom, 600);
    }

    #[test]
    fn a_drag_of_the_grip_keeps_some_room_for_the_list_and_the_preview() {
        let (list, preview) = (line(100, 300), line(308, 600));
        let room = 500 - GRIP - PREVIEW_HEADER;
        let taller = split(list, preview, 2000, 96);
        assert_eq!(taller.list.bottom - taller.list.top, LEAST_PANE);
        assert_eq!(
            taller.preview.bottom - taller.preview.top,
            room - LEAST_PANE
        );
        let shorter = split(list, preview, 5, 96);
        assert_eq!(shorter.preview.bottom - shorter.preview.top, LEAST_PANE);
        let chosen = split(list, preview, 200, 96);
        assert_eq!(chosen.preview.bottom - chosen.preview.top, 200);
        // At 200% the height chosen at 100% is twice as many pixels.
        let (list, preview) = (line(200, 600), line(616, 1200));
        let scaled_up = split(list, preview, 200, 192);
        assert_eq!(scaled_up.preview.bottom - scaled_up.preview.top, 400);
        assert_eq!(unscaled(400, 192), 200);
        // No room: nothing is below 0.
        let none = split(line(100, 100), line(100, 100), 200, 96);
        assert!(none.list.bottom >= none.list.top);
        assert!(none.preview.bottom >= none.preview.top);
    }

    #[test]
    fn a_row_of_a_list_is_the_row_of_the_review_that_it_shows() {
        let (shown, setup_shown) = ([4, 2, 7], [1, 0]);
        assert_eq!(
            review_index(Step::Sessions, 1, &shown, &setup_shown),
            Some(2)
        );
        assert_eq!(review_index(Step::Setup, 0, &shown, &setup_shown), Some(1));
        assert_eq!(review_index(Step::Sessions, 3, &shown, &setup_shown), None);
        assert_eq!(review_index(Step::Projects, 0, &shown, &setup_shown), None);
    }

    #[test]
    fn the_pointer_of_a_message_of_the_mouse_can_be_above_the_window() {
        let lparam = ((-5i16 as u16 as isize) << 16) | 40;
        assert_eq!((x_of(lparam), y_of(lparam)), (40, -5));
    }
    use crate::tray::actions::Cancel;
    use crate::tray::status::End;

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
