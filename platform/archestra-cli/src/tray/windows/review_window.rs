//! The review window of the Claude Code sessions: a list with a check box
//! on each session, "Select all" and "Select none", and the button that
//! uploads the checked ones. Nothing goes before the person confirms it
//! here; [`crate::sessions::Review`] keeps what they choose.
//!
//! It opens at once, with a line that says that it reads the sessions, and
//! fills its list when the read ends: the first read hashes every file. It
//! looks as a dialog does, through the dialog state of its thread
//! ([`DIALOG`]), and the person can make it larger.

use std::cell::RefCell;
use std::io;
use std::sync::{Arc, Mutex, PoisonError};

use tracing::warn;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    DeleteObject, FW_SEMIBOLD, HFONT, RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE, RedrawWindow,
    SetTextColor,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, GetProcAddress, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::Win32::UI::Controls::{
    CDDS_ITEMPREPAINT, CDDS_PREPAINT, CDRF_DODEFAULT, CDRF_NOTIFYITEMDRAW, ICC_LISTVIEW_CLASSES,
    INITCOMMONCONTROLSEX, LVCF_FMT, LVCF_TEXT, LVCF_WIDTH, LVCFMT_RIGHT, LVCOLUMNW, LVIF_STATE,
    LVIF_TEXT, LVIS_STATEIMAGEMASK, LVITEMW, LVM_DELETEALLITEMS, LVM_GETHEADER, LVM_INSERTCOLUMNW,
    LVM_INSERTITEMW, LVM_SETBKCOLOR, LVM_SETCOLUMNWIDTH, LVM_SETEXTENDEDLISTVIEWSTYLE,
    LVM_SETITEMSTATE, LVM_SETITEMTEXTW, LVM_SETTEXTBKCOLOR, LVM_SETTEXTCOLOR, LVN_ITEMCHANGED,
    LVS_EX_CHECKBOXES, LVS_EX_DOUBLEBUFFER, LVS_EX_FULLROWSELECT, LVS_EX_LABELTIP,
    LVS_NOSORTHEADER, LVS_REPORT, LVS_SHOWSELALWAYS, LVS_SINGLESEL, LVSCW_AUTOSIZE_USEHEADER,
    NM_CUSTOMDRAW, NMCUSTOMDRAW, NMHDR, NMLISTVIEW, WC_LISTVIEWW,
};
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CallWindowProcW, CreateWindowExW, DestroyWindow,
    DispatchMessageW, GWLP_WNDPROC, GetClientRect, GetDlgItem, GetMessageW, HMENU, IDC_ARROW,
    IDCANCEL, IDOK, IsDialogMessageW, LoadCursorW, MINMAXINFO, MSG, MoveWindow, PostMessageW,
    PostQuitMessage, RegisterClassExW, SW_HIDE, SW_SHOW, SWP_NOACTIVATE, SWP_NOZORDER,
    SendMessageW, SetForegroundWindow, SetWindowLongPtrW, SetWindowPos, SetWindowTextW, ShowWindow,
    TranslateMessage, WM_APP, WM_CLOSE, WM_COMMAND, WM_DESTROY, WM_DPICHANGED, WM_GETMINMAXINFO,
    WM_NOTIFY, WM_SETFONT, WM_SETTINGCHANGE, WM_SIZE, WM_SYSCOLORCHANGE, WM_THEMECHANGED,
    WNDCLASSEXW, WNDPROC, WS_BORDER, WS_CHILD, WS_MAXIMIZEBOX, WS_TABSTOP, WS_THICKFRAME,
    WS_VISIBLE,
};

use super::{
    DIALOG, DIALOG_EX_STYLE, DIALOG_STYLE, DialogState, FIRST_BUTTON, SS_NOPREFIX, apply_look,
    class_icons, dialog_procedure, font_at, measure, set_window_icons, text_width, theme,
    window_dpi, work_area_at_pointer,
};
use crate::bridge::win32::wide;
use crate::sessions::{Review, ReviewRow, shown_size};
use crate::tray::actions::sessions::ReviewWindow;
use crate::tray::look::{self, Area, ReviewPiece, scaled};

const CLASS_NAME: &str = "ArchestraTraySessions";
/// The read of the sessions ended: the list shows them.
const LOADED_MESSAGE: u32 = WM_APP + 20;
/// It can be larger, not smaller than its texts need.
const STYLE: u32 = DIALOG_STYLE | WS_THICKFRAME | WS_MAXIMIZEBOX;
/// The ids of the controls. The buttons have the ids from `FIRST_BUTTON`
/// up, as a dialog's do, so that the look themes them.
const HEADING_ID: usize = 31;
const TEXT_ID: usize = 32;
const LIST_ID: usize = 33;
const SETUP_ID: usize = 34;
/// The buttons, in their order: two on the left, two on the right. The
/// confirm one is the default.
const SELECT_ALL: usize = 0;
const SELECT_NONE: usize = 1;
const CONFIRM: usize = 2;
const CANCEL: usize = 3;
const BUTTONS: usize = 4;
/// The columns of the list: the share of its width that each takes, in
/// hundredths, and whether its text is on the right.
const COLUMNS: [(&str, i32, bool); 5] = [
    ("Session", 42, false),
    ("Project", 18, false),
    ("Last activity", 16, false),
    ("Size", 10, true),
    ("State", 14, false),
];
/// The text over the list.
const ABOUT: &str = "Nothing goes before you choose. A checked session goes to the upload with its rule files and skills; an unchecked one stays on this computer.";
const READING: &str = "Reading your Claude Code sessions. The first time takes a while.";
const NO_SESSIONS: &str = "This computer has no Claude Code sessions.";

/// The read of the sessions, which its thread hands over.
type Loaded = Arc<Mutex<Option<Result<Review, String>>>>;

/// What the window of this thread shows. The handles are numbers.
struct State {
    heading: String,
    /// The text over the list: what it waits for, or why it is empty.
    text: String,
    /// `None` while the sessions are read, and after a read that failed.
    review: Option<Review>,
    loaded: Loaded,
    /// The person pressed the confirm button.
    confirmed: bool,
    /// The list is filled or changed by the window: its changes of the
    /// check boxes are not the person's.
    filling: bool,
    heading_font: usize,
}

thread_local! {
    static REVIEW: RefCell<Option<State>> = const { RefCell::new(None) };
}

/// Shows the window and waits until the person closes it. The review as
/// they confirmed it; `None` when they closed it, or it could not be
/// shown.
pub(super) fn run(window_of: ReviewWindow) -> Option<Review> {
    match show(window_of) {
        Ok(review) => review,
        Err(error) => {
            warn!(%error, "the review window of the sessions could not be shown");
            None
        }
    }
}

fn show(window_of: ReviewWindow) -> io::Result<Option<Review>> {
    load_list_control();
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
    let loaded: Loaded = Arc::default();
    DIALOG.with_borrow_mut(|state| {
        *state = DialogState::default();
        state.buttons = BUTTONS;
    });
    REVIEW.with_borrow_mut(|state| {
        *state = Some(State {
            heading: window_of.heading.clone(),
            text: READING.to_owned(),
            review: None,
            loaded: Arc::clone(&loaded),
            confirmed: false,
            filling: false,
            heading_font: 0,
        });
    });
    child(
        window,
        "STATIC",
        &window_of.heading,
        SS_NOPREFIX,
        HEADING_ID,
    );
    child(window, "STATIC", READING, SS_NOPREFIX, TEXT_ID);
    make_list(window);
    child(window, "STATIC", "", SS_NOPREFIX, SETUP_ID);
    for (index, label) in ["Select all", "Select none", "Upload", "Cancel"]
        .into_iter()
        .enumerate()
    {
        let kind = if index == CONFIRM {
            BS_DEFPUSHBUTTON
        } else {
            BS_PUSHBUTTON
        };
        child(
            window,
            "BUTTON",
            label,
            kind as u32 | WS_TABSTOP,
            FIRST_BUTTON + index,
        );
    }
    enable_choices(window, false);

    // The read, off this thread: the window answers meanwhile.
    let target = window as usize;
    let load = window_of.load;
    std::thread::spawn(move || {
        let read = load();
        *loaded.lock().unwrap_or_else(PoisonError::into_inner) = Some(read);
        // SAFETY: plain call; a window that is gone makes it fail.
        unsafe { PostMessageW(target as HWND, LOADED_MESSAGE, 0, 0) };
    });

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
    style_list(window);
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
    let state = REVIEW.with_borrow_mut(Option::take);
    Ok(state.and_then(|state| state.confirmed.then_some(state.review).flatten()))
}

/// Loads the common controls, which have the list: at run time, so that a
/// command in a terminal never loads them.
fn load_list_control() {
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
        dwICC: ICC_LISTVIEW_CLASSES,
    };
    // SAFETY: the structure is filled in and lives for the call.
    unsafe { init(&classes) };
}

/// A control of the window. `lay_out` places it.
fn child(window: HWND, class: &str, text: &str, style: u32, id: usize) -> HWND {
    let (class, text) = (wide(class), wide(text));
    // SAFETY: the parent is ours; the strings live for the call; the id of a
    // child takes the place of a menu.
    unsafe {
        CreateWindowExW(
            0,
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

fn set_text(window: HWND, id: usize, text: &str) {
    let control = control(window, id);
    if !control.is_null() {
        let text = wide(text);
        // SAFETY: a control of ours; the text lives for the call.
        unsafe { SetWindowTextW(control, text.as_ptr()) };
    }
}

/// The list, with a check box on each row and its columns.
fn make_list(window: HWND) {
    let style = LVS_REPORT | LVS_SHOWSELALWAYS | LVS_SINGLESEL | LVS_NOSORTHEADER;
    // SAFETY: the parent is ours; the class is the list's of the common
    // controls.
    let list = unsafe {
        CreateWindowExW(
            0,
            WC_LISTVIEWW,
            std::ptr::null(),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | WS_BORDER | style,
            0,
            0,
            0,
            0,
            window,
            LIST_ID as HMENU,
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if list.is_null() {
        warn!(error = %io::Error::last_os_error(), "the list of the sessions");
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
    for (index, (name, _, right)) in COLUMNS.iter().enumerate() {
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
    /// The procedure of the list before [`list_procedure`] took its place.
    static LIST_PROCEDURE: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
}

/// The list gets [`list_procedure`] in front of its own: its header tells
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

/// The colours of the list and the theme of its header, in the look of the
/// dialog state.
fn style_list(window: HWND) {
    let list = control(window, LIST_ID);
    if list.is_null() {
        return;
    }
    let picked = DIALOG.with_borrow(|state| {
        let colours = state.colours.as_ref()?;
        Some((colours.content.colour, colours.text, state.look?.is_dark()))
    });
    let Some((background, text, dark)) = picked else {
        return;
    };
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

/// Places every control in the client area as it is now, with the fonts of
/// the scale of the window.
fn lay_out(window: HWND) {
    let Some((heading, text, setup, confirm)) = REVIEW.with_borrow(|state| {
        let state = state.as_ref()?;
        let review = state.review.as_ref();
        Some((
            state.heading.clone(),
            state.text.clone(),
            review.map(Review::setup_line).unwrap_or_default(),
            review.map_or_else(|| "Upload".to_owned(), Review::confirm_label),
        ))
    }) else {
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
    let (heading_text, body, setup_text) = (wide(&heading), wide(&text), wide(&setup));
    let label = |index: usize| -> String {
        match index {
            SELECT_ALL => "Select all".to_owned(),
            SELECT_NONE => "Select none".to_owned(),
            CONFIRM => confirm.clone(),
            _ => "Cancel".to_owned(),
        }
    };
    let widths: Vec<i32> = (0..BUTTONS)
        .map(|index| text_width(&wide(label(index)), font))
        .collect();
    let layout = look::review_layout(
        dpi,
        (client.right - client.left, client.bottom - client.top),
        &widths[..CONFIRM],
        &widths[CONFIRM..],
        |piece, width| match piece {
            ReviewPiece::Heading => measure(&heading_text, width, heading_font),
            ReviewPiece::Text => measure(&body, width, font),
            ReviewPiece::Setup => measure(&setup_text, width, font),
        },
    );
    set_text(window, FIRST_BUTTON + CONFIRM, &confirm);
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
    place(LIST_ID, layout.list, font);
    place(SETUP_ID, layout.setup, font);
    for (index, area) in layout.buttons.iter().enumerate() {
        place(FIRST_BUTTON + index, *area, font);
    }
    size_columns(
        window,
        layout.list.right - layout.list.left - scaled(24, dpi),
    );
    let font_before = DIALOG.with_borrow_mut(|state| {
        state.footer_top = layout.footer_top;
        std::mem::replace(&mut state.font, font as usize)
    });
    let heading_before = REVIEW.with_borrow_mut(|state| {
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
fn size_columns(window: HWND, width: i32) {
    let list = control(window, LIST_ID);
    if list.is_null() {
        return;
    }
    let last = COLUMNS.len() - 1;
    for (index, (_, share, _)) in COLUMNS.iter().enumerate() {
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

/// The read ended: the list shows the sessions, or the text says why it
/// cannot.
fn loaded(window: HWND) {
    let Some(loaded) =
        REVIEW.with_borrow(|state| state.as_ref().map(|state| Arc::clone(&state.loaded)))
    else {
        return;
    };
    let read = loaded.lock().unwrap_or_else(PoisonError::into_inner).take();
    let Some(read) = read else {
        return;
    };
    let (text, review) = match read {
        Ok(review) if review.rows.is_empty() => (NO_SESSIONS.to_owned(), None),
        Ok(review) => (ABOUT.to_owned(), Some(review)),
        Err(error) => (error, None),
    };
    let has_rows = review.is_some();
    REVIEW.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.text = text.clone();
            state.review = review;
        }
    });
    set_text(window, TEXT_ID, &text);
    fill_list(window);
    if !has_rows {
        // SAFETY: a control of this window.
        unsafe { ShowWindow(control(window, LIST_ID), SW_HIDE) };
    }
    enable_choices(window, has_rows);
    sync_setup(window);
    lay_out(window);
    let focus = if has_rows {
        control(window, LIST_ID)
    } else {
        control(window, FIRST_BUTTON + CANCEL)
    };
    // SAFETY: a control of this thread's window.
    unsafe { SetFocus(focus) };
}

/// The buttons that change the choice, and the confirm one, work only
/// with sessions in the list.
fn enable_choices(window: HWND, on: bool) {
    for index in [SELECT_ALL, SELECT_NONE, CONFIRM] {
        // SAFETY: a control of this window.
        unsafe { EnableWindow(control(window, FIRST_BUTTON + index), i32::from(on)) };
    }
}

/// Puts every row of the review in the list.
fn fill_list(window: HWND) {
    let list = control(window, LIST_ID);
    let Some(rows) = REVIEW.with_borrow_mut(|state| {
        let state = state.as_mut()?;
        state.filling = true;
        Some(state.review.as_ref()?.rows.clone())
    }) else {
        return;
    };
    // SAFETY: a list of ours.
    unsafe { SendMessageW(list, LVM_DELETEALLITEMS, 0, 0) };
    for (index, row) in rows.iter().enumerate() {
        let mut title = wide(shown_title(row));
        let item = LVITEMW {
            mask: LVIF_TEXT,
            iItem: index as i32,
            pszText: title.as_mut_ptr(),
            ..LVITEMW::default()
        };
        // SAFETY: a list of ours; the item and its text live for the call,
        // which copies them.
        unsafe { SendMessageW(list, LVM_INSERTITEMW, 0, &item as *const _ as isize) };
        let cells = [
            row.project.clone(),
            row.shown_activity(),
            shown_size(row.size),
            row.state_label().to_owned(),
        ];
        for (column, text) in cells.iter().enumerate() {
            set_cell(list, index, column + 1, text);
        }
        set_check(list, index, row.checked);
    }
    REVIEW.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.filling = false;
        }
    });
}

/// The title of a session, or its id when it has none.
fn shown_title(row: &ReviewRow) -> String {
    if row.title.trim().is_empty() {
        row.session_id.clone()
    } else {
        row.title.clone()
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

/// The check box of a row changed: by the person, the review follows; a
/// row that cannot change goes back.
fn item_changed(window: HWND, change: &NMLISTVIEW) {
    if change.uChanged & LVIF_STATE == 0
        || (change.uNewState ^ change.uOldState) & LVIS_STATEIMAGEMASK == 0
        || change.iItem < 0
    {
        return;
    }
    let index = change.iItem as usize;
    let checked = (change.uNewState & LVIS_STATEIMAGEMASK) >> 12 == 2;
    // What the row is after the change, when the person made it.
    let Some(row) = REVIEW.with_borrow_mut(|state| {
        let state = state.as_mut().filter(|state| !state.filling)?;
        let review = state.review.as_mut()?;
        let row = review.rows.get(index)?;
        if row.checked != checked {
            review.toggle(index);
        }
        review.rows.get(index).cloned()
    }) else {
        return;
    };
    let list = control(window, LIST_ID);
    if row.checked != checked {
        // A session that uploads now keeps its box.
        set_filling(true);
        set_check(list, index, row.checked);
        set_filling(false);
    }
    set_cell(list, index, 4, row.state_label());
    sync_setup(window);
}

fn set_filling(on: bool) {
    REVIEW.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.filling = on;
        }
    });
}

/// "Select all" and "Select none": the review changes, and the list shows
/// it.
fn select(window: HWND, all: bool) {
    let Some(rows) = REVIEW.with_borrow_mut(|state| {
        let review = state.as_mut()?.review.as_mut()?;
        if all {
            review.select_shown(true);
        } else {
            review.select_shown(false);
        }
        Some(review.rows.clone())
    }) else {
        return;
    };
    let list = control(window, LIST_ID);
    set_filling(true);
    for (index, row) in rows.iter().enumerate() {
        set_check(list, index, row.checked);
        set_cell(list, index, 4, row.state_label());
    }
    set_filling(false);
    sync_setup(window);
}

/// The line of the rule files and skills, and the label of the confirm
/// button, as the choice is now.
fn sync_setup(window: HWND) {
    let Some((setup, confirm)) = REVIEW.with_borrow(|state| {
        let review = state.as_ref()?.review.as_ref()?;
        Some((review.setup_line(), review.confirm_label()))
    }) else {
        return;
    };
    set_text(window, SETUP_ID, &setup);
    set_text(window, FIRST_BUTTON + CONFIRM, &confirm);
    // The label of the button may need more room.
    lay_out(window);
}

/// A click on a button, Enter or Esc.
fn command(window: HWND, id: usize) {
    let index = if id == IDOK as usize {
        Some(CONFIRM)
    } else if id == IDCANCEL as usize {
        Some(CANCEL)
    } else {
        id.checked_sub(FIRST_BUTTON)
            .filter(|index| *index < BUTTONS)
    };
    match index {
        Some(SELECT_ALL) => select(window, true),
        Some(SELECT_NONE) => select(window, false),
        Some(CONFIRM) => {
            let ready = REVIEW.with_borrow_mut(|state| {
                let state = state.as_mut().filter(|state| state.review.is_some())?;
                state.confirmed = true;
                Some(())
            });
            if ready.is_some() {
                // SAFETY: the window of this thread.
                unsafe { DestroyWindow(window) };
            }
        }
        Some(_) => {
            // SAFETY: the window of this thread.
            unsafe { DestroyWindow(window) };
        }
        None => {}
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
/// procedure of a dialog does: the background, the colours, a change of
/// the look.
unsafe extern "system" fn review_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_COMMAND => command(window, wparam & 0xffff),
        WM_NOTIFY => {
            // SAFETY: a notification comes with its header, and a change of
            // an item of the list with all of NMLISTVIEW.
            let header = unsafe { &*(lparam as *const NMHDR) };
            if header.idFrom == LIST_ID && header.code == LVN_ITEMCHANGED {
                item_changed(window, unsafe { &*(lparam as *const NMLISTVIEW) });
            }
        }
        LOADED_MESSAGE => loaded(window),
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
        // The look changed: the dialog takes it, then the list.
        WM_SETTINGCHANGE | WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            // SAFETY: the arguments are those that Windows gave.
            let answer = unsafe { dialog_procedure(window, message, wparam, lparam) };
            style_list(window);
            return answer;
        }
        WM_DESTROY => {
            let font = REVIEW.with_borrow_mut(|state| {
                state
                    .as_mut()
                    .map_or(0, |state| std::mem::take(&mut state.heading_font))
            });
            if font != 0 {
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

    use super::*;
    use crate::contexts::{self, Contexts};

    /// Opens the window on sessions of a folder of its own, for a look:
    /// `cargo test -- --ignored review_window_for_a_look`. It ends when the
    /// window closes.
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
        let cwd = home.path().join("work").to_string_lossy().into_owned();
        let prompts = [
            "Fix the flaky login test in the backend",
            "Add the export of the usage report as CSV",
            "Why does the build fail on Windows?",
            "Rename the settings page and update the docs",
        ];
        for (index, prompt) in prompts.iter().enumerate() {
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
        let path = home.path().to_owned();
        let review = run(ReviewWindow {
            title: "Archestra".to_owned(),
            heading: "Choose the Claude Code sessions to upload to Archestra".to_owned(),
            load: Box::new(move || {
                std::thread::sleep(std::time::Duration::from_secs(2));
                crate::sessions::load_review(&path).map_err(|error| error.to_string())
            }),
        });
        println!("confirmed: {:?}", review.map(|review| review.to_upload()));
    }
}
