//! The dialog of "Upload sessions" on Windows, which draws [`Dialog`]:
//! how many new sessions go, and "Leave some sessions out". Checked, the window grows: the prompt to copy into
//! Claude, and the skip list, which the person can edit. Upload shows the
//! upload in the same window, with a bar.
//!
//! The window runs on a thread of its own: the tray action that opened it
//! waits for Upload ([`open`]), then runs the upload and shows it here.
//! The person can close the window while the upload goes on. There is one
//! window at most: opened again, it comes to the front. It looks as a
//! dialog does, through the dialog state of its thread ([`DIALOG`]).

use std::cell::RefCell;
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, Instant};

use tracing::warn;
use windows_sys::Win32::Foundation::{GlobalFree, HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    DT_SINGLELINE, DeleteObject, FF_MODERN, FIXED_PITCH, GetMonitorInfoW, HDC, HFONT,
    MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow, RDW_ALLCHILDREN, RDW_ERASE,
    RDW_INVALIDATE, RedrawWindow, SetBkColor, SetTextColor,
};
use windows_sys::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, OpenClipboard, SetClipboardData,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::Win32::System::Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock};
use windows_sys::Win32::UI::Controls::{
    BST_CHECKED, CLR_DEFAULT, EM_SETMARGINS, ICC_PROGRESS_CLASS, INITCOMMONCONTROLSEX,
    PBM_SETBARCOLOR, PBM_SETBKCOLOR, PBM_SETMARQUEE, PBM_SETPOS, PBM_SETRANGE32, PBS_MARQUEE,
};
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BM_GETCHECK, BM_SETCHECK, BN_CLICKED, BS_AUTOCHECKBOX, BS_DEFPUSHBUTTON, BS_PUSHBUTTON,
    CreateWindowExW, DestroyWindow, DispatchMessageW, EC_LEFTMARGIN, EC_RIGHTMARGIN,
    ES_AUTOHSCROLL, ES_AUTOVSCROLL, ES_MULTILINE, ES_READONLY, ES_WANTRETURN, GWL_STYLE,
    GetDlgCtrlID, GetDlgItem, GetMessageW, GetWindowLongPtrW, GetWindowRect, HMENU, IDC_ARROW,
    IDCANCEL, IDOK, IsDialogMessageW, LoadCursorW, MSG, MoveWindow, PostMessageW, PostQuitMessage,
    RegisterClassExW, SW_HIDE, SW_RESTORE, SW_SHOW, SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW,
    SetForegroundWindow, SetTimer, SetWindowLongPtrW, SetWindowPos, SetWindowTextW, ShowWindow,
    TranslateMessage, WM_APP, WM_CLOSE, WM_COMMAND, WM_CTLCOLORBTN, WM_CTLCOLORSTATIC, WM_DESTROY,
    WM_DPICHANGED, WM_SETFONT, WM_SETTINGCHANGE, WM_SYSCOLORCHANGE, WM_THEMECHANGED, WM_TIMER,
    WNDCLASSEXW, WS_CHILD, WS_EX_CLIENTEDGE, WS_TABSTOP, WS_VISIBLE, WS_VSCROLL,
};

use super::{
    DIALOG, DIALOG_EX_STYLE, DIALOG_STYLE, DialogState, FIELD_ID, FIRST_BUTTON, NOTE_ID,
    SS_NOPREFIX, apply_look, class_icons, control_text, copy_text, dialog_procedure, font_at,
    measure, measure_with, message_font, set_window_icons, text_width, theme, window_dpi,
    work_area_at_pointer,
};
use crate::bridge::win32::wide;
use crate::sessions::Pending;
use crate::tray::actions::sessions::{Confirmed, UploadDialog};
use crate::tray::look::{self, Area, UploadParts, UploadPiece, scaled};
use crate::tray::upload_dialog::{
    ASK_AGENT, Buttons, CANCEL, COPIED, COPY, Dialog, LEAVE_OUT, Opened, PASTE, Phase, UPLOAD,
    Wake, kept_note, lock,
};

const CLASS_NAME: &str = "ArchestraTrayUpload";
/// The read of the sessions ended.
const LOADED_MESSAGE: u32 = WM_APP + 20;
/// The upload printed a line, or ended.
const UPLOAD_MESSAGE: u32 = WM_APP + 21;
/// The window reads the skip list in its box, its file and the progress
/// of the upload this often.
const TICK_TIMER: usize = 1;
const TICK_MS: u32 = 500;
/// Copy says Copied this long.
const COPIED_FOR: Duration = Duration::from_secs(2);
/// The bar counts to this; a bar with no share goes back and forth this
/// often, in milliseconds.
const BAR_RANGE: f64 = 1000.0;
const MARQUEE_MS: LPARAM = 30;
/// The ids of the controls. The skip list and the note have the ids of
/// the dialogs' field and note, so that the look draws them as it draws
/// those. The buttons of the strip have the ids from
/// `FIRST_BUTTON` up, as a dialog's do.
const HEADING_ID: usize = 31;
const LEAVE_OUT_ID: usize = 32;
const ASK_ID: usize = 33;
const COPY_ID: usize = 34;
const SKIP_LABEL_ID: usize = 35;
const ERROR_ID: usize = 36;
const BAR_ID: usize = 37;
const STATUS_ID: usize = 38;
const PROMPT_ID: usize = 39;
const SKIP_LIST_ID: usize = FIELD_ID;
const DISMISS_ID: usize = FIRST_BUTTON;
const UPLOAD_ID: usize = FIRST_BUTTON + 1;

/// The window that is open, as a number. 0: none; [`OPENING`]: one is
/// made.
static OPEN: AtomicUsize = AtomicUsize::new(0);
const OPENING: usize = 1;

/// The read of the sessions, which its thread hands over.
type Loaded = Arc<Mutex<Option<Result<Pending, String>>>>;

/// What the window of this thread shows. The handles are numbers.
struct State {
    dialog: Dialog,
    /// The tray action waits for Upload here; `None` once it has it, or
    /// when it has nothing to wait for.
    confirm: Option<Sender<Option<Confirmed>>>,
    wake: Wake,
    loaded: Loaded,
    /// The skip list as the window put it in its box last: a text that
    /// differs is the person's.
    skip_shown: String,
    /// What the controls show, and where they are.
    view: Option<View>,
    placed: Vec<(usize, Option<Area>)>,
    /// The scale of the fonts, and the font of the skip list at it.
    dpi: u32,
    mono: usize,
    /// The bar goes back and forth: no share of the upload is known.
    marquee: bool,
    copied_until: Option<Instant>,
}

/// The texts of the dialog, and what it shows.
#[derive(Clone, PartialEq)]
struct View {
    heading: String,
    parts: UploadParts,
    error: String,
    status: String,
    buttons: Buttons,
}

thread_local! {
    static WINDOW: RefCell<Option<State>> = const { RefCell::new(None) };
}

fn with_state<T>(work: impl FnOnce(&mut State) -> T) -> Option<T> {
    WINDOW.with_borrow_mut(|state| state.as_mut().map(work))
}

/// Opens the window on a thread of its own and waits for Upload: the view
/// of the upload. `None` when the person closed the window, it could not
/// be shown, or it shows an upload that runs. A window that is open
/// already comes to the front, and the tray action has nothing to wait
/// for.
pub(super) fn open(dialog: UploadDialog) -> Option<Confirmed> {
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
    let thread = std::thread::Builder::new().name("sessions-upload".to_owned());
    // The sender goes with the window: the tray action stops waiting when
    // the window is gone.
    let spawned = thread.spawn(move || {
        if let Err(error) = show(dialog, send) {
            warn!(%error, "the upload window of the sessions could not be shown");
        }
        OPEN.store(0, Ordering::Release);
        // The window is gone: a pending update may start the tray again.
        crate::tray::actions::UPLOAD_WINDOW_OPEN.store(false, Ordering::SeqCst);
    });
    if let Err(error) = spawned {
        warn!(%error, "the upload window of the sessions could not start");
        OPEN.store(0, Ordering::Release);
        return None;
    }
    receive.recv().ok().flatten()
}

fn show(upload: UploadDialog, confirm: Sender<Option<Confirmed>>) -> io::Result<()> {
    load_common_controls();
    register_class();
    // In the middle of the screen with the pointer, as a dialog. Made there
    // hidden and empty, it has the scale of that screen.
    let area = work_area_at_pointer();
    let middle = ((area.left + area.right) / 2, (area.top + area.bottom) / 2);
    let (class_name, title) = (wide(CLASS_NAME), wide(&upload.title));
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
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if window.is_null() {
        return Err(io::Error::last_os_error());
    }
    OPEN.store(window as usize, Ordering::Release);
    // Until it is gone, it holds the start again of the tray for an update.
    crate::tray::actions::UPLOAD_WINDOW_OPEN.store(true, Ordering::SeqCst);
    let target = window as usize;
    // SAFETY: plain call; a window that is gone makes it fail.
    let wake: Wake = Arc::new(move || unsafe {
        PostMessageW(target as HWND, UPLOAD_MESSAGE, 0, 0);
    });
    let Opened { dialog, load } = Dialog::open(upload, Arc::clone(&wake));
    let loaded = Loaded::default();
    let confirm = match load {
        // The read, off this thread: the window answers meanwhile.
        Some(load) => {
            let loaded = Arc::clone(&loaded);
            std::thread::spawn(move || {
                let read = load();
                *loaded.lock().unwrap_or_else(PoisonError::into_inner) = Some(read);
                // SAFETY: plain call; a window that is gone makes it fail.
                unsafe { PostMessageW(target as HWND, LOADED_MESSAGE, 0, 0) };
            });
            Some(confirm)
        }
        // It shows an upload that runs: the tray action has nothing to
        // wait for.
        None => {
            let _ = confirm.send(None);
            None
        }
    };

    let push = BS_PUSHBUTTON as u32 | WS_TABSTOP;
    let edit = (ES_MULTILINE | ES_AUTOVSCROLL) as u32 | WS_VSCROLL | WS_TABSTOP;
    child(window, "STATIC", "", SS_NOPREFIX, 0, HEADING_ID);
    let check = BS_AUTOCHECKBOX as u32 | WS_TABSTOP;
    child(window, "BUTTON", LEAVE_OUT, check, 0, LEAVE_OUT_ID);
    child(window, "STATIC", ASK_AGENT, SS_NOPREFIX, 0, ASK_ID);
    child(window, "BUTTON", COPY, push, 0, COPY_ID);
    let read_only = edit | ES_READONLY as u32;
    let prompt = crlf(&dialog.shown_prompt);
    child(
        window,
        "EDIT",
        &prompt,
        read_only,
        WS_EX_CLIENTEDGE,
        PROMPT_ID,
    );
    child(window, "STATIC", PASTE, SS_NOPREFIX, 0, SKIP_LABEL_ID);
    // No edge of its own: the dialog draws its frame, as a field's. Its
    // lines are not broken: YAML.
    let skip = edit | (ES_WANTRETURN | ES_AUTOHSCROLL) as u32;
    child(
        window,
        "EDIT",
        &crlf(&dialog.skip_text),
        skip,
        0,
        SKIP_LIST_ID,
    );
    child(window, "STATIC", &kept_note(), SS_NOPREFIX, 0, NOTE_ID);
    child(window, "STATIC", "", SS_NOPREFIX, 0, ERROR_ID);
    let bar = child(window, "msctls_progress32", "", 0, 0, BAR_ID);
    // SAFETY: a bar of ours.
    unsafe { SendMessageW(bar, PBM_SETRANGE32, 0, BAR_RANGE as LPARAM) };
    child(window, "STATIC", "", SS_NOPREFIX, 0, STATUS_ID);
    child(window, "BUTTON", CANCEL, push, 0, DISMISS_ID);
    let default = BS_DEFPUSHBUTTON as u32 | WS_TABSTOP;
    child(window, "BUTTON", UPLOAD, default, 0, UPLOAD_ID);
    DIALOG.with_borrow_mut(|state| {
        *state = DialogState::default();
        state.buttons = 2;
    });
    WINDOW.with_borrow_mut(|state| {
        *state = Some(State {
            skip_shown: lf(&dialog.skip_text),
            dialog,
            confirm,
            wake,
            loaded,
            view: None,
            placed: Vec::new(),
            dpi: 0,
            mono: 0,
            marquee: false,
            copied_until: None,
        });
    });

    show_view(window);
    let (width, height) = lay_out(window, window_dpi(window));
    let x = (middle.0 - width / 2).max(area.left);
    let y = (middle.1 - height / 2).max(area.top);
    apply_look(window);
    style_controls(window);
    update_bar(window);
    // SAFETY: a window of ours, and a control of it; no timer procedure:
    // WM_TIMER comes to the window.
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
        SetFocus(control(window, DISMISS_ID));
        SetTimer(window, TICK_TIMER, TICK_MS, None);
    }

    let mut message = MSG::default();
    // SAFETY: `message` is a valid MSG. 0 is WM_QUIT (the window is gone),
    // -1 an error.
    while unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } > 0 {
        // SAFETY: as above; Tab, Enter and Esc go to the window.
        unsafe {
            if IsDialogMessageW(window, &message) == 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
    WINDOW.with_borrow_mut(Option::take);
    Ok(())
}

/// Loads the common controls, which have the bar: at run time, so that a
/// command in a terminal never loads them.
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
        dwICC: ICC_PROGRESS_CLASS,
    };
    // SAFETY: the structure is filled in and lives for the call.
    unsafe { init(&classes) };
}

/// A control of the window. `lay_out` places it.
fn child(window: HWND, class: &str, text: &str, style: u32, ex_style: u32, id: usize) -> HWND {
    let (class, text) = (wide(class), wide(text));
    // SAFETY: the parent is ours; the strings live for the call; the id of a
    // child takes the place of a menu.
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
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    }
}

fn control(window: HWND, id: usize) -> HWND {
    // SAFETY: a window of ours; null when it has no such control.
    unsafe { GetDlgItem(window, id as i32) }
}

/// Sets the text of a control when it changed: a text set again would
/// draw it again.
fn set_text(window: HWND, id: usize, text: &str) {
    let control = control(window, id);
    if !control.is_null() && control_text(control) != text {
        let text = wide(text);
        // SAFETY: a control of ours; the text lives for the call.
        unsafe { SetWindowTextW(control, text.as_ptr()) };
    }
}

/// A text with the line ends of an edit box of Windows.
fn crlf(text: &str) -> String {
    lf(text).replace('\n', "\r\n")
}

/// The text of an edit box with the line ends of a file.
fn lf(text: &str) -> String {
    text.replace("\r\n", "\n")
}

/// The texts of the dialog as it is now, in the controls. `true`: they
/// changed, and `resize` places them.
fn show_view(window: HWND) -> bool {
    let view = with_state(|state| {
        let dialog = &state.dialog;
        let uploading = dialog.phase == Phase::Uploading;
        let view = View {
            heading: dialog.heading(),
            parts: UploadParts {
                choice: dialog.shows_choice(),
                skip_list: dialog.shows_skip_list(),
                progress: uploading,
            },
            error: dialog.skip_error.clone().unwrap_or_default(),
            status: if uploading {
                dialog.upload_line()
            } else {
                String::new()
            },
            buttons: dialog.buttons(),
        };
        (state.view.as_ref() != Some(&view)).then(|| {
            state.view = Some(view.clone());
            view
        })
    });
    let Some(view) = view.flatten() else {
        return false;
    };
    set_text(window, HEADING_ID, &view.heading);
    set_text(window, ERROR_ID, &view.error);
    set_text(window, STATUS_ID, &view.status);
    set_text(window, DISMISS_ID, view.buttons.dismiss);
    // SAFETY: a control of ours.
    unsafe {
        EnableWindow(
            control(window, UPLOAD_ID),
            view.buttons.upload_enabled.into(),
        )
    };
    true
}

/// Places the controls of the view at `dpi`, with the fonts of that scale:
/// only those that moved, so that the window does not flicker. Gives the
/// size of the window.
fn lay_out(window: HWND, dpi: u32) -> (i32, i32) {
    let Some((view, rescaled)) =
        with_state(|state| Some((state.view.clone()?, state.dpi != dpi))).flatten()
    else {
        return (0, 0);
    };
    let mut before = [0, 0];
    if rescaled {
        let font = message_font(dpi);
        let mono = font_at(dpi, |font| {
            font.lfPitchAndFamily = FIXED_PITCH | FF_MODERN;
            font.lfFaceName = [0; 32];
            copy_text(&mut font.lfFaceName, "Consolas");
        });
        before[0] =
            DIALOG.with_borrow_mut(|state| std::mem::replace(&mut state.font, font as usize));
        before[1] = with_state(|state| {
            state.dpi = dpi;
            std::mem::replace(&mut state.mono, mono as usize)
        })
        .unwrap_or_default();
        set_window_icons(window, dpi);
    }
    let font = DIALOG.with_borrow(|state| state.font) as HFONT;
    let mono = with_state(|state| state.mono).unwrap_or_default() as HFONT;
    let px = |value: i32| scaled(value, dpi);
    let line = measure_with(&wide("Ag"), 0, font, DT_SINGLELINE).1;
    let width_of = |text: &str| text_width(&wide(text), font);
    let buttons: Vec<i32> = std::iter::once(view.buttons.dismiss)
        .chain(view.buttons.upload)
        .map(width_of)
        .collect();
    let note = kept_note();
    let layout = look::upload_layout(
        dpi,
        view.parts,
        line,
        (width_of(COPY).max(width_of(COPIED)), &buttons),
        |piece, width| {
            let text = match piece {
                UploadPiece::Heading => &view.heading,
                UploadPiece::Note => &note,
                UploadPiece::Error => &view.error,
                UploadPiece::Status => &view.status,
            };
            if text.is_empty() {
                0
            } else {
                measure(&wide(text), width, font)
            }
        },
    );
    // The skip list inside the frame that the dialog draws, clear of its
    // round corners.
    let skip_list = layout.skip_list.map(|frame| Area {
        left: frame.left + px(4),
        top: frame.top + px(4),
        right: frame.right - px(4),
        bottom: frame.bottom - px(4),
    });
    let placed = vec![
        (HEADING_ID, Some(layout.heading)),
        (LEAVE_OUT_ID, layout.leave_out),
        (ASK_ID, layout.ask),
        (COPY_ID, layout.copy),
        (PROMPT_ID, layout.prompt),
        (SKIP_LABEL_ID, layout.skip_label),
        (SKIP_LIST_ID, skip_list),
        (NOTE_ID, layout.note),
        (ERROR_ID, layout.error),
        (BAR_ID, layout.bar),
        (STATUS_ID, layout.status),
        (DISMISS_ID, layout.buttons.first().copied()),
        (UPLOAD_ID, layout.buttons.get(1).copied()),
    ];
    let unchanged = with_state(|state| std::mem::replace(&mut state.placed, placed.clone()))
        .unwrap_or_default();
    // No borrow while a control is moved: Windows sends messages then.
    for (id, area) in placed {
        if !rescaled && unchanged.contains(&(id, area)) {
            continue;
        }
        let control = control(window, id);
        let Some(area) = area else {
            // SAFETY: a control of this window, or null.
            unsafe { ShowWindow(control, SW_HIDE) };
            continue;
        };
        let font = if id == SKIP_LIST_ID { mono } else { font };
        // SAFETY: a control of this window, or null; a font that lives as
        // long. A font sets the margins of an edit box again: they follow.
        unsafe {
            SendMessageW(control, WM_SETFONT, font as usize, 0);
            if matches!(id, PROMPT_ID | SKIP_LIST_ID) {
                let margin = px(6) as usize;
                SendMessageW(
                    control,
                    EM_SETMARGINS,
                    (EC_LEFTMARGIN | EC_RIGHTMARGIN) as usize,
                    (margin | margin << 16) as LPARAM,
                );
            }
            MoveWindow(
                control,
                area.left,
                area.top,
                area.right - area.left,
                area.bottom - area.top,
                1,
            );
            ShowWindow(control, SW_SHOW);
        }
    }
    DIALOG.with_borrow_mut(|state| {
        state.footer_top = layout.footer_top;
        state.field_frame = layout.skip_list;
    });
    for font in before.into_iter().filter(|font| *font != 0) {
        // SAFETY: a font of the scale before; no control uses it now.
        unsafe { DeleteObject(font as _) };
    }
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

/// Lays the window out, and makes it as large as that needs. Its top left
/// corner stays, unless the bottom would leave its screen: then it goes
/// up.
fn resize(window: HWND) {
    let (width, height) = lay_out(window, window_dpi(window));
    let mut now = RECT::default();
    let mut screen = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..MONITORINFO::default()
    };
    // SAFETY: a window of ours; `now` and `screen` are valid, `screen`
    // with its size.
    unsafe {
        GetWindowRect(window, &mut now);
        GetMonitorInfoW(
            MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST),
            &mut screen,
        );
    }
    if (now.right - now.left, now.bottom - now.top) == (width, height) {
        return;
    }
    let work = screen.rcWork;
    let top = now.top.min(work.bottom - height).max(work.top);
    // SAFETY: a window of ours: all of it is drawn again, the strip moved.
    unsafe {
        SetWindowPos(
            window,
            std::ptr::null_mut(),
            now.left,
            top,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        );
        RedrawWindow(
            window,
            std::ptr::null(),
            std::ptr::null_mut(),
            RDW_ERASE | RDW_INVALIDATE | RDW_ALLCHILDREN,
        );
    }
}

/// The dialog changed: its texts, its size, its bar.
fn refresh(window: HWND) {
    if show_view(window) {
        resize(window);
    }
    update_bar(window);
}

/// The bar of the upload: its share, or back and forth while no share is
/// known; full when the upload went well.
fn update_bar(window: HWND) {
    let Some((share, failed, marquee)) = with_state(|state| {
        let dialog = &state.dialog;
        let upload = dialog
            .upload
            .as_ref()
            .filter(|_| dialog.phase == Phase::Uploading)?;
        let failed = lock(upload).end.as_ref().map(|end| end.failed);
        Some((dialog.bar(), failed, state.marquee))
    })
    .flatten() else {
        return;
    };
    let bar = control(window, BAR_ID);
    let moving = share.is_none() && failed.is_none();
    if moving != marquee {
        // SAFETY: a bar of ours: the style that goes back and forth, then
        // the start or the end of it.
        unsafe {
            let style = GetWindowLongPtrW(bar, GWL_STYLE);
            let marquee = PBS_MARQUEE as isize;
            let style = if moving {
                style | marquee
            } else {
                style & !marquee
            };
            SetWindowLongPtrW(bar, GWL_STYLE, style);
            SendMessageW(bar, PBM_SETMARQUEE, usize::from(moving), MARQUEE_MS);
        }
        with_state(|state| state.marquee = moving);
    }
    let at = match (share, failed) {
        (Some(share), _) => share,
        (None, Some(false)) => 1.0,
        _ => return,
    };
    // SAFETY: a bar of ours.
    unsafe { SendMessageW(bar, PBM_SETPOS, (at * BAR_RANGE).round() as usize, 0) };
}

/// The person may have changed the skip list in its box: the dialog takes
/// it.
fn take_skip_list(window: HWND) {
    let shown = with_state(|state| state.dialog.shows_skip_list()).unwrap_or_default();
    if !shown {
        return;
    }
    let text = lf(&control_text(control(window, SKIP_LIST_ID)));
    with_state(|state| {
        if state.skip_shown != text {
            state.dialog.set_skip_text(&text);
            state.skip_shown = text;
        }
    });
}

/// Every [`TICK_MS`]: the skip list that the person edits, and the one an
/// agent wrote, the end of an upload from a terminal, and Copy again after
/// Copied.
fn tick(window: HWND) {
    take_skip_list(window);
    let (written, copied) = with_state(|state| {
        let written = (state.dialog.shows_skip_list() && state.dialog.reread_skip_list())
            .then(|| state.dialog.skip_text.clone());
        if let Some(text) = &written {
            state.skip_shown = lf(text);
        }
        state.dialog.check_watched();
        let copied = state
            .copied_until
            .take_if(|until| *until <= Instant::now())
            .is_some();
        (written, copied)
    })
    .unwrap_or_default();
    if let Some(text) = written {
        set_text(window, SKIP_LIST_ID, &crlf(&text));
    }
    if copied {
        set_text(window, COPY_ID, COPY);
    }
    refresh(window);
}

/// The read of the sessions ended: the count, and Upload.
fn loaded(window: HWND) {
    let read = with_state(|state| {
        state
            .loaded
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()
    });
    let Some(read) = read.flatten() else {
        return;
    };
    let upload = with_state(|state| {
        state.dialog.loaded(read);
        state.dialog.buttons().upload_enabled
    });
    refresh(window);
    let focus = if upload == Some(true) {
        UPLOAD_ID
    } else {
        DISMISS_ID
    };
    // SAFETY: a control of this thread's window.
    unsafe { SetFocus(control(window, focus)) };
}

/// Upload: the skip list goes to its file, and the tray action gets the
/// view of the upload. A skip list that could not be written says why, and
/// the window stays as it is.
fn upload(window: HWND) {
    take_skip_list(window);
    let started = with_state(|state| {
        let dialog = &mut state.dialog;
        if dialog.phase != Phase::Ready || !dialog.buttons().upload_enabled {
            return Some(false);
        }
        if dialog.confirm().is_err() {
            // The error shows under the skip list.
            dialog.leave_out = true;
            return None;
        }
        let view = dialog.start_upload(Arc::clone(&state.wake));
        if let Some(confirm) = state.confirm.take() {
            let _ = confirm.send(Some(Confirmed {
                view: Box::new(view),
            }));
        }
        Some(true)
    })
    .unwrap_or(Some(false));
    match started {
        Some(false) => return,
        // SAFETY: a check box of ours.
        None => unsafe {
            SendMessageW(
                control(window, LEAVE_OUT_ID),
                BM_SETCHECK,
                BST_CHECKED as usize,
                0,
            );
        },
        Some(true) => {}
    }
    refresh(window);
    // SAFETY: a control of this thread's window.
    unsafe { SetFocus(control(window, DISMISS_ID)) };
}

/// Cancel or Close closes the window; Stop stops the upload.
fn dismiss(window: HWND) {
    let stopped = with_state(|state| {
        let stops = state.dialog.buttons().stops;
        if stops {
            state.dialog.stop();
        }
        stops
    });
    if stopped == Some(true) {
        refresh(window);
    } else {
        // SAFETY: the window of this thread.
        unsafe { DestroyWindow(window) };
    }
}

/// A click on a control, Enter or Esc.
fn command(window: HWND, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let id = wparam & 0xffff;
    let clicked = ((wparam >> 16) & 0xffff) as u32 == BN_CLICKED;
    match id {
        // Its focus: the dialog draws the frame.
        // SAFETY: the arguments are those that Windows gave.
        SKIP_LIST_ID => return unsafe { dialog_procedure(window, WM_COMMAND, wparam, lparam) },
        LEAVE_OUT_ID if clicked => {
            // SAFETY: a check box of ours.
            let checked = unsafe { SendMessageW(lparam as HWND, BM_GETCHECK, 0, 0) };
            with_state(|state| state.dialog.leave_out = checked == BST_CHECKED as LRESULT);
            refresh(window);
        }
        COPY_ID if clicked => {
            let prompt = with_state(|state| crlf(&state.dialog.prompt)).unwrap_or_default();
            match copy_to_clipboard(window, &prompt) {
                Ok(()) => {
                    set_text(window, COPY_ID, COPIED);
                    with_state(|state| state.copied_until = Some(Instant::now() + COPIED_FOR));
                }
                Err(error) => warn!(%error, "the prompt was not copied"),
            }
        }
        UPLOAD_ID if clicked => upload(window),
        DISMISS_ID if clicked => dismiss(window),
        // Enter: Upload while there is one, else Close, never Stop.
        _ if id == IDOK as usize => {
            let buttons = with_state(|state| state.dialog.buttons());
            match buttons {
                Some(buttons) if buttons.upload.is_some() => upload(window),
                Some(buttons) if !buttons.stops => dismiss(window),
                _ => {}
            }
        }
        // Esc closes the window; an upload goes on.
        // SAFETY: the window of this thread.
        _ if id == IDCANCEL as usize => unsafe {
            DestroyWindow(window);
        },
        _ => {}
    }
    0
}

/// The theme of the controls that the look of a dialog does not theme:
/// Copy, the check box and the bar. In the dark look the check box and the
/// bar have no theme, so that they take the colours of the dialog.
fn style_controls(window: HWND) {
    let Some((dark, track, accent)) = DIALOG.with_borrow(|state| {
        let colours = state.colours.as_ref()?;
        Some((state.look?.is_dark(), colours.panel.colour, colours.accent))
    }) else {
        return;
    };
    theme::control(control(window, COPY_ID), dark);
    theme::plain_in_dark(control(window, LEAVE_OUT_ID), dark);
    let bar = control(window, BAR_ID);
    theme::plain_in_dark(bar, dark);
    let (track, accent) = if dark {
        (track as LPARAM, accent as LPARAM)
    } else {
        (CLR_DEFAULT as LPARAM, CLR_DEFAULT as LPARAM)
    };
    // SAFETY: a bar of ours.
    unsafe {
        SendMessageW(bar, PBM_SETBKCOLOR, 0, track);
        SendMessageW(bar, PBM_SETBARCOLOR, 0, accent);
    }
}

/// The window class of the upload window, registered once.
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
            lpfnWndProc: Some(upload_procedure),
            hInstance: instance,
            hCursor: cursor,
            hIcon: large,
            hIconSm: small,
            lpszClassName: class_name.as_ptr(),
            ..WNDCLASSEXW::default()
        };
        // SAFETY: the class is filled in, and its strings live for the call.
        if unsafe { RegisterClassExW(&class) } == 0 {
            warn!(error = %io::Error::last_os_error(), "the class of the upload window");
        }
    });
}

/// The window procedure of the upload window. What it does not handle, the
/// procedure of a dialog does: the background, the colours, the frame of
/// the skip list, a change of the look.
unsafe extern "system" fn upload_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_COMMAND => return command(window, wparam, lparam),
        WM_TIMER if wparam == TICK_TIMER => tick(window),
        LOADED_MESSAGE => loaded(window),
        UPLOAD_MESSAGE => refresh(window),
        // The prompt on its grey panel, the error in red, and Copy on the
        // background of the text, not of the strip of the buttons.
        WM_CTLCOLORSTATIC | WM_CTLCOLORBTN => {
            // SAFETY: the control that asks.
            let id = unsafe { GetDlgCtrlID(lparam as HWND) } as usize;
            let picked = DIALOG.with_borrow(|state| {
                let colours = state.colours.as_ref()?;
                let (fill, text) = match (message, id) {
                    (WM_CTLCOLORSTATIC, PROMPT_ID) => (&colours.panel, colours.panel_text),
                    (WM_CTLCOLORSTATIC, ERROR_ID) => (&colours.content, colours.error),
                    (WM_CTLCOLORBTN, COPY_ID) => (&colours.content, colours.text),
                    _ => return None,
                };
                Some((fill.colour, fill.brush, text))
            });
            let Some((background, brush, text)) = picked else {
                // SAFETY: the arguments are those that Windows gave.
                return unsafe { dialog_procedure(window, message, wparam, lparam) };
            };
            // SAFETY: the device context that Windows gave for the control.
            unsafe {
                SetTextColor(wparam as HDC, text);
                SetBkColor(wparam as HDC, background);
            }
            return brush as LRESULT;
        }
        // The look changed: the dialog takes it, then the controls of ours.
        WM_SETTINGCHANGE | WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            // SAFETY: the arguments are those that Windows gave.
            let answer = unsafe { dialog_procedure(window, message, wparam, lparam) };
            style_controls(window);
            return answer;
        }
        // The window moved to a screen of another scale: laid out for it,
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
        }
        WM_CLOSE => {
            // SAFETY: the window of this thread.
            unsafe { DestroyWindow(window) };
        }
        WM_DESTROY => {
            // An upload goes on and tells its end in a notification; before
            // Upload, the tray action stops waiting.
            let mono = with_state(|state| {
                state.dialog.closed();
                state.confirm = None;
                std::mem::take(&mut state.mono)
            });
            if let Some(mono) = mono.filter(|mono| *mono != 0) {
                // SAFETY: the font of the skip list, whose control is gone.
                unsafe { DeleteObject(mono as _) };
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

/// Puts `text` on the clipboard of Windows, for `window`.
fn copy_to_clipboard(window: HWND, text: &str) -> io::Result<()> {
    /// Text in UTF-16, as the clipboard of Windows takes it.
    const CF_UNICODETEXT: u32 = 13;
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
