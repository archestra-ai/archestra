//! The full view of a session, a rule file or a skill: a large window of
//! its own, as any other, with the whole text, the messages of the person
//! and of Claude in order, with the words of the search marked.
//!
//! - Previous and Next (F8 and Shift+F8) go through the marked words.
//! - Find… (Ctrl+F) shows a field at the top: it finds as the person
//!   types, Enter or F3 finds the next place, Shift+Enter or Shift+F3 the
//!   one before, and Esc hides it.
//! - Close, Esc or the close box closes it. The wizard stays as it was.
//! - A session is read off the thread of the window, as the preview. There
//!   is one full view at most: opened on another row, it shows that row,
//!   and it closes with the wizard.
//!
//! It runs on the thread of the wizard, whose message loop hands its keys
//! to [`translate`]. The text stays in a column that is easy to read, in
//! the middle of the window.

use std::cell::RefCell;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    DT_SINGLELINE, DeleteObject, FW_SEMIBOLD, FillRect, GetMonitorInfoW, HBRUSH, HDC, HFONT,
    InvalidateRect, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow, RDW_ALLCHILDREN,
    RDW_ERASE, RDW_FRAME, RDW_INVALIDATE, RedrawWindow, SetBkColor, SetTextColor,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::Controls::{EM_SETCUEBANNER, EM_SETRECT, EM_SETSEL};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    GetFocus, GetKeyState, SetFocus, VK_CONTROL, VK_ESCAPE, VK_F3, VK_F8, VK_RETURN, VK_SHIFT,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BN_CLICKED, BS_PUSHBUTTON, CreateWindowExW, DefWindowProcW, DestroyWindow, EN_CHANGE,
    ES_AUTOHSCROLL, ES_AUTOVSCROLL, ES_MULTILINE, ES_NOHIDESEL, ES_READONLY, GetClientRect,
    GetDlgCtrlID, GetDlgItem, GetWindowTextLengthW, GetWindowTextW, HMENU, IDC_ARROW, IsChild,
    IsDialogMessageW, IsIconic, LoadCursorW, MINMAXINFO, MSG, MoveWindow, PostMessageW,
    RegisterClassExW, SW_HIDE, SW_RESTORE, SW_SHOW, SWP_NOACTIVATE, SWP_NOZORDER, SendMessageW,
    SetForegroundWindow, SetWindowPos, SetWindowTextW, ShowWindow, WM_APP, WM_CLOSE, WM_COMMAND,
    WM_CTLCOLORBTN, WM_CTLCOLOREDIT, WM_CTLCOLORSTATIC, WM_DESTROY, WM_DPICHANGED, WM_ERASEBKGND,
    WM_GETMINMAXINFO, WM_KEYDOWN, WM_SETFOCUS, WM_SETFONT, WM_SETTINGCHANGE, WM_SIZE,
    WM_SYSCOLORCHANGE, WM_THEMECHANGED, WNDCLASSEXW, WS_BORDER, WS_CHILD, WS_CLIPCHILDREN,
    WS_OVERLAPPEDWINDOW, WS_TABSTOP, WS_VSCROLL,
};

use super::super::{
    DIALOG, SS_NOPREFIX, class_icons, font_at, measure_with, rich_text, text_width, theme,
    window_dpi,
};
use crate::bridge::win32::wide;
use crate::sessions::{Look as PreviewLook, Preview};
use crate::tray::look::{Area, scaled};
use crate::tray::review_wizard::{
    FULL_VIEW_CLOSE, FULL_VIEW_FIND, FULL_VIEW_NEXT, FULL_VIEW_PREVIOUS, FullView, marked_line,
    next_mark,
};

const CLASS_NAME: &str = "ArchestraTraySessionsFullView";
/// A read of the session ended: its number is the wparam.
const READ_MESSAGE: u32 = WM_APP + 30;
/// The look changed: taken once every window had the change.
const LOOK_MESSAGE: u32 = WM_APP + 31;
/// The share of the work area of the screen that it opens with, and the
/// smallest it can be, in pixels at 100%.
const SHARE: i32 = 85;
const MIN_SIZE: (i32, i32) = (520, 360);
/// The widest column of text, and the least room at its sides, at 100%.
const COLUMN: i32 = 820;
const SIDE: i32 = 24;
/// The room around the bar at the top, and its buttons.
const PADDING: i32 = 16;
const GAP: i32 = 8;
const BUTTON_HEIGHT: i32 = 28;
const BUTTON_WIDTH: i32 = 80;
const BUTTON_TEXT_INSET: i32 = 12;
const FIND_WIDTH: i32 = 260;
const FIND_HEIGHT: i32 = 24;
/// The ids of the controls.
const TITLE_ID: usize = 51;
const DETAIL_ID: usize = 52;
const MARKED_ID: usize = 53;
const FIND_FIELD_ID: usize = 54;
const TEXT_ID: usize = 55;
/// The buttons, by their place from the left: their id is this plus it.
const FIRST_BUTTON: usize = 60;
const FIND: usize = 0;
const PREVIOUS: usize = 1;
const NEXT: usize = 2;
const CLOSE: usize = 3;
const BUTTON_LABELS: [&str; 4] = [
    FULL_VIEW_FIND,
    FULL_VIEW_PREVIOUS,
    FULL_VIEW_NEXT,
    FULL_VIEW_CLOSE,
];
/// What the field of Find… says while it is empty, and the line where the
/// words are not.
const FIND_CUE: &str = "Find in the text";
const NOT_FOUND: &str = "Not in the text";
/// A static control that ends a text that does not fit with "…", and one
/// that puts its text at its right edge.
const SS_ENDELLIPSIS: u32 = 0x4000;
const SS_RIGHT: u32 = 0x0002;

/// The full view that is open. The handles are numbers.
struct Full {
    window: HWND,
    parts: Vec<(String, PreviewLook)>,
    /// The ranges of the marked words in the text, and the one it went to
    /// last.
    marks: Vec<(i32, i32)>,
    at: Option<usize>,
    /// The line over the text where the marked words count goes: a find
    /// that found nothing says so there.
    note: Option<&'static str>,
    /// The read of the session that it waits for, by number, and how to
    /// stop it.
    reads: usize,
    reading: Option<Arc<AtomicBool>>,
    read: Arc<Mutex<Option<(usize, Preview)>>>,
    /// The field of Find… shows.
    finding: bool,
    /// The scale of its fonts, and the fonts: the controls, the title and
    /// the text.
    dpi: u32,
    fonts: [usize; 3],
}

thread_local! {
    static FULL: RefCell<Option<Full>> = const { RefCell::new(None) };
}

fn window() -> Option<HWND> {
    FULL.with_borrow(|full| full.as_ref().map(|full| full.window))
}

fn control(window: HWND, id: usize) -> HWND {
    // SAFETY: a window of ours; null when it has no such control.
    unsafe { GetDlgItem(window, id as i32) }
}

fn set_text(window: HWND, id: usize, text: &str) {
    let text = wide(text);
    // SAFETY: a control of ours, or null; the text lives for the call.
    unsafe { SetWindowTextW(control(window, id), text.as_ptr()) };
}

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

fn set_shown(window: HWND, id: usize, shown: bool) {
    // SAFETY: a control of this window, or null.
    unsafe { ShowWindow(control(window, id), if shown { SW_SHOW } else { SW_HIDE }) };
}

/// Opens the full view of `view` near the wizard `near`, or shows it in
/// the one that is open.
pub(super) fn open(near: HWND, view: FullView) {
    let FullView {
        title,
        detail,
        parts,
        job,
    } = view;
    let Some(window) = window().or_else(|| make(near)) else {
        return;
    };
    let title_text = wide(&title);
    // SAFETY: a window of ours; the text lives for the call.
    unsafe { SetWindowTextW(window, title_text.as_ptr()) };
    set_text(window, TITLE_ID, &title);
    set_text(window, DETAIL_ID, &detail);
    show_text(window, parts);
    if let Some(job) = job {
        let started = FULL.with_borrow_mut(|full| {
            let full = full.as_mut()?;
            full.reads += 1;
            let stop = Arc::new(AtomicBool::new(false));
            full.reading = Some(Arc::clone(&stop));
            Some((full.reads, stop, Arc::clone(&full.read)))
        });
        if let Some((number, stop, read)) = started {
            let target = window as usize;
            std::thread::spawn(move || {
                if let Some(preview) = job.run(&stop) {
                    *read.lock().unwrap_or_else(PoisonError::into_inner) = Some((number, preview));
                    // SAFETY: plain call; a window that is gone makes it fail.
                    unsafe { PostMessageW(target as HWND, READ_MESSAGE, number, 0) };
                }
            });
        }
    }
    lay_out(window);
    // SAFETY: a window of ours and its control.
    unsafe {
        ShowWindow(
            window,
            if IsIconic(window) != 0 {
                SW_RESTORE
            } else {
                SW_SHOW
            },
        );
        SetForegroundWindow(window);
        SetFocus(control(window, TEXT_ID));
    }
}

/// The wizard closed: its full view closes too.
pub(super) fn close() {
    if let Some(window) = window() {
        // SAFETY: a window of this thread.
        unsafe { DestroyWindow(window) };
    }
}

/// The keys of the full view, from the message loop of the thread: Esc,
/// Enter in the field of Find…, Ctrl+F, F3 and F8; then Tab and the other
/// keys of a dialog. `true`: the message is taken.
pub(super) fn translate(message: &MSG) -> bool {
    let Some(window) = window() else {
        return false;
    };
    // SAFETY: plain call.
    if message.hwnd != window && unsafe { IsChild(window, message.hwnd) } == 0 {
        return false;
    }
    if message.message == WM_KEYDOWN {
        // SAFETY: plain calls.
        let (shift, ctrl, focus) = unsafe {
            (
                GetKeyState(i32::from(VK_SHIFT)) < 0,
                GetKeyState(i32::from(VK_CONTROL)) < 0,
                GetFocus(),
            )
        };
        let in_field = focus == control(window, FIND_FIELD_ID);
        let key = message.wParam as u16;
        match key {
            VK_ESCAPE if in_field => {
                hide_find(window);
                return true;
            }
            VK_ESCAPE => {
                close();
                return true;
            }
            VK_RETURN if in_field => {
                find(window, !shift, false);
                return true;
            }
            VK_F3 => {
                find(window, !shift, false);
                return true;
            }
            VK_F8 => {
                go_to_mark(window, !shift);
                return true;
            }
            _ if ctrl && key == u16::from(b'F') => {
                show_find(window);
                return true;
            }
            _ => {}
        }
    }
    // SAFETY: `message` is a valid MSG of this thread.
    unsafe { IsDialogMessageW(window, message) != 0 }
}

/// Makes the window and its controls, at most of the screen of the wizard.
fn make(near: HWND) -> Option<HWND> {
    register_class();
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..MONITORINFO::default()
    };
    // SAFETY: `info` is valid, with its size; a failure leaves zeros.
    unsafe { GetMonitorInfoW(MonitorFromWindow(near, MONITOR_DEFAULTTONEAREST), &mut info) };
    let area = info.rcWork;
    let (x, y, width, height) = opened_at(
        Area {
            left: area.left,
            top: area.top,
            right: area.right,
            bottom: area.bottom,
        },
        window_dpi(near),
    );
    let class_name = wide(CLASS_NAME);
    let title = wide("");
    // SAFETY: the class is registered; the strings live for the call.
    let window = unsafe {
        CreateWindowExW(
            0,
            class_name.as_ptr(),
            title.as_ptr(),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
            x,
            y,
            width,
            height,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if window.is_null() {
        return None;
    }
    FULL.set(Some(Full {
        window,
        parts: Vec::new(),
        marks: Vec::new(),
        at: None,
        note: None,
        reads: 0,
        reading: None,
        read: Arc::default(),
        finding: false,
        dpi: 0,
        fonts: [0; 3],
    }));
    child(window, "STATIC", SS_NOPREFIX | SS_ENDELLIPSIS, TITLE_ID);
    child(window, "STATIC", SS_NOPREFIX | SS_ENDELLIPSIS, DETAIL_ID);
    child(window, "STATIC", SS_NOPREFIX | SS_RIGHT, MARKED_ID);
    let field = child(
        window,
        "EDIT",
        ES_AUTOHSCROLL as u32 | WS_BORDER | WS_TABSTOP,
        FIND_FIELD_ID,
    );
    let cue = wide(FIND_CUE);
    // SAFETY: a field of ours; the text lives for the call, which copies it.
    unsafe { SendMessageW(field, EM_SETCUEBANNER, 1, cue.as_ptr() as isize) };
    set_shown(window, FIND_FIELD_ID, false);
    // The whole text, with the words of the search marked: RichEdit has
    // colours; a plain field is the fallback. It keeps its selection shown
    // while the person types in the field of Find….
    let class = if rich_text::load() {
        rich_text::CLASS
    } else {
        "EDIT"
    };
    child(
        window,
        class,
        (ES_MULTILINE | ES_READONLY | ES_AUTOVSCROLL | ES_NOHIDESEL) as u32
            | WS_VSCROLL
            | WS_TABSTOP,
        TEXT_ID,
    );
    for (index, label) in BUTTON_LABELS.iter().enumerate() {
        let button = child(
            window,
            "BUTTON",
            BS_PUSHBUTTON as u32 | WS_TABSTOP,
            FIRST_BUTTON + index,
        );
        let label = wide(label);
        // SAFETY: a button of ours; the text lives for the call.
        unsafe { SetWindowTextW(button, label.as_ptr()) };
    }
    apply_look(window);
    Some(window)
}

/// Where the window opens and how large: its share of the work area of
/// the screen, in the middle, and not smaller than it can be.
fn opened_at(area: Area, dpi: u32) -> (i32, i32, i32, i32) {
    let (room_width, room_height) = (area.right - area.left, area.bottom - area.top);
    let width = (room_width * SHARE / 100)
        .max(scaled(MIN_SIZE.0, dpi))
        .min(room_width.max(1));
    let height = (room_height * SHARE / 100)
        .max(scaled(MIN_SIZE.1, dpi))
        .min(room_height.max(1));
    (
        area.left + (room_width - width) / 2,
        area.top + (room_height - height) / 2,
        width,
        height,
    )
}

fn child(window: HWND, class: &str, style: u32, id: usize) -> HWND {
    let class = wide(class);
    let empty = wide("");
    // SAFETY: the parent is ours; the strings live for the call; the id of a
    // child takes the place of a menu.
    unsafe {
        CreateWindowExW(
            0,
            class.as_ptr(),
            empty.as_ptr(),
            WS_CHILD | windows_sys::Win32::UI::WindowsAndMessaging::WS_VISIBLE | style,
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

/// The colours of the text: the panel of the details, as the preview has
/// it.
fn text_colours() -> Option<rich_text::Colours> {
    DIALOG.with_borrow(|state| {
        let colours = state.colours.as_ref()?;
        Some(rich_text::Colours {
            background: colours.details.colour,
            text: colours.details_text,
            secondary: colours.secondary,
        })
    })
}

/// Puts `parts` in the text, from its start, and keeps where its marked
/// words are.
fn show_text(window: HWND, parts: Vec<(String, PreviewLook)>) {
    let marks = text_colours()
        .map(|colours| rich_text::show(control(window, TEXT_ID), &parts, &colours))
        .unwrap_or_default();
    FULL.with_borrow_mut(|full| {
        if let Some(full) = full {
            full.parts = parts;
            full.marks = marks;
            full.at = None;
            full.note = None;
        }
    });
    show_marked(window);
}

/// The count of the marked words, the one it shows, or that a find found
/// nothing; Previous and Next show with marked words only.
fn show_marked(window: HWND) {
    let Some((count, at, note)) = FULL.with_borrow(|full| {
        full.as_ref()
            .map(|full| (full.marks.len(), full.at, full.note))
    }) else {
        return;
    };
    let line = note.map_or_else(|| marked_line(count, at), str::to_owned);
    set_text(window, MARKED_ID, &line);
    set_shown(window, FIRST_BUTTON + PREVIOUS, count > 0);
    set_shown(window, FIRST_BUTTON + NEXT, count > 0);
}

/// A read of the session ended: the text shows it, when it waits for it.
fn read(window: HWND, number: usize) {
    let preview = FULL.with_borrow_mut(|full| {
        let full = full.as_mut()?;
        if number != full.reads {
            return None;
        }
        let (read, preview) = full
            .read
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .take()?;
        full.reading = None;
        (read == number).then_some(preview)
    });
    if let Some(preview) = preview {
        show_text(window, preview.parts());
        lay_out(window);
    }
}

/// Previous or Next: the marked word before or after the one it shows,
/// selected and in view.
fn go_to_mark(window: HWND, forward: bool) {
    let range = FULL.with_borrow_mut(|full| {
        let full = full.as_mut()?;
        let at = next_mark(full.marks.len(), full.at, forward)?;
        full.at = Some(at);
        full.note = None;
        Some(full.marks[at])
    });
    let Some((start, end)) = range else {
        return;
    };
    rich_text::select(control(window, TEXT_ID), start, end);
    show_marked(window);
    lay_out(window);
}

/// Find…: the field at the top, with its words selected.
fn show_find(window: HWND) {
    FULL.with_borrow_mut(|full| {
        if let Some(full) = full {
            full.finding = true;
        }
    });
    set_shown(window, FIND_FIELD_ID, true);
    lay_out(window);
    let field = control(window, FIND_FIELD_ID);
    // SAFETY: a field of ours: all of its text is selected.
    unsafe {
        SetFocus(field);
        SendMessageW(field, EM_SETSEL, 0, -1);
    }
}

fn hide_find(window: HWND) {
    FULL.with_borrow_mut(|full| {
        if let Some(full) = full {
            full.finding = false;
            full.note = None;
        }
    });
    set_shown(window, FIND_FIELD_ID, false);
    show_marked(window);
    lay_out(window);
    // SAFETY: a control of ours.
    unsafe { SetFocus(control(window, TEXT_ID)) };
}

/// Finds the words of the field: the next place (`forward`) or the one
/// before, or, as the person types (`typed`), from where the selection
/// starts. With no words in the field, it shows the field.
fn find(window: HWND, forward: bool, typed: bool) {
    let words = text_of(window, FIND_FIELD_ID);
    if words.trim().is_empty() {
        if !typed {
            show_find(window);
        }
        return;
    }
    let text = control(window, TEXT_ID);
    let (start, end) = rich_text::selection(text);
    let from = match (typed, forward) {
        (true, _) => start,
        (false, true) => end,
        (false, false) => start,
    };
    let found = rich_text::find(text, &words, from, forward);
    if let Some((start, end)) = found {
        rich_text::select(text, start, end);
    }
    FULL.with_borrow_mut(|full| {
        if let Some(full) = full {
            full.note = found.is_none().then_some(NOT_FOUND);
        }
    });
    show_marked(window);
    lay_out(window);
}

/// The fonts at `dpi`: the controls', the title's and the text's. Those of
/// the scale before are deleted.
fn fonts_at(dpi: u32) -> Option<[HFONT; 3]> {
    let changed = FULL.with_borrow(|full| full.as_ref().map(|full| full.dpi != dpi))?;
    if changed {
        let fonts = [
            font_at(dpi, |_| {}),
            font_at(dpi, |font| {
                font.lfHeight = font.lfHeight * 4 / 3;
                font.lfWeight = FW_SEMIBOLD as i32;
            }),
            font_at(dpi, |font| font.lfHeight = font.lfHeight * 7 / 6),
        ];
        let before = FULL.with_borrow_mut(|full| {
            let full = full.as_mut()?;
            full.dpi = dpi;
            Some(std::mem::replace(
                &mut full.fonts,
                fonts.map(|font| font as usize),
            ))
        });
        delete_fonts(before.unwrap_or_default());
    }
    FULL.with_borrow(|full| {
        full.as_ref()
            .map(|full| full.fonts.map(|font| font as HFONT))
    })
}

fn delete_fonts(fonts: [usize; 3]) {
    for font in fonts {
        if font != 0 {
            // SAFETY: a font of the scale before; no control uses it now.
            unsafe { DeleteObject(font as _) };
        }
    }
}

/// The places of the controls in a client area of `size` at `dpi`.
#[derive(Debug, PartialEq, Eq)]
struct Layout {
    title: Area,
    detail: Area,
    marked: Area,
    find: Area,
    /// Find…, Previous, Next and Close; a hidden one has no width.
    buttons: [Area; 4],
    text: Area,
}

/// The bar at the top: the title and where it is from on the left; the
/// buttons on the right, with the count of the marked words before them,
/// and the field of Find… under them. The text under the bar, to the edges
/// of the window. `buttons`: the width of the text of each, 0 when it is
/// hidden.
fn layout(
    dpi: u32,
    size: (i32, i32),
    heights: (i32, i32),
    buttons: [i32; 4],
    marked: i32,
    finding: bool,
) -> Layout {
    let px = |value: i32| scaled(value, dpi);
    let (width, height) = size;
    let padding = px(PADDING);
    let button_height = px(BUTTON_HEIGHT);
    let mut right = width - padding;
    let mut places = [Area {
        left: right,
        top: padding,
        right,
        bottom: padding,
    }; 4];
    for index in [CLOSE, NEXT, PREVIOUS, FIND] {
        if buttons[index] == 0 {
            continue;
        }
        let button = px(BUTTON_WIDTH).max(buttons[index] + 2 * px(BUTTON_TEXT_INSET));
        places[index] = Area {
            left: right - button,
            top: padding,
            right,
            bottom: padding + button_height,
        };
        right -= button + px(GAP);
    }
    let marked_top = padding + (button_height - heights.1) / 2;
    let marked = Area {
        left: right - marked,
        top: marked_top,
        right,
        bottom: marked_top + heights.1,
    };
    let title_right = (marked.left - px(GAP)).max(padding);
    let title = Area {
        left: padding,
        top: padding,
        right: title_right,
        bottom: padding + heights.0,
    };
    let find_top = padding + button_height + px(GAP);
    let find = if finding {
        Area {
            left: (width - padding - px(FIND_WIDTH)).max(padding),
            top: find_top,
            right: width - padding,
            bottom: find_top + px(FIND_HEIGHT),
        }
    } else {
        Area {
            left: width - padding,
            top: find_top,
            right: width - padding,
            bottom: find_top,
        }
    };
    let detail_top = title.bottom + px(4);
    let detail = Area {
        left: padding,
        top: detail_top,
        right: if finding {
            (find.left - px(GAP)).max(padding)
        } else {
            width - padding
        },
        bottom: detail_top + heights.1,
    };
    let text_top = detail.bottom.max(find.bottom).max(padding + button_height) + px(12);
    Layout {
        title,
        detail,
        marked,
        find,
        buttons: places,
        text: Area {
            left: 0,
            top: text_top.min(height),
            right: width,
            bottom: height,
        },
    }
}

/// The room at each side of the column of text in a box `width` wide.
fn column_side(width: i32, dpi: u32) -> i32 {
    ((width - scaled(COLUMN, dpi)) / 2).max(scaled(SIDE, dpi))
}

/// Places every control as the window is now, with the fonts of its scale.
fn lay_out(window: HWND) {
    let dpi = window_dpi(window);
    let changed = FULL.with_borrow(|full| full.as_ref().map(|full| full.dpi != dpi));
    let Some(changed) = changed else {
        return;
    };
    let Some([font, title_font, text_font]) = fonts_at(dpi) else {
        return;
    };
    let mut client = RECT::default();
    // SAFETY: a window of ours; `client` is a valid RECT.
    unsafe { GetClientRect(window, &mut client) };
    let (marks, finding) = FULL.with_borrow(|full| {
        full.as_ref()
            .map_or((0, false), |full| (full.marks.len(), full.finding))
    });
    let buttons: [i32; 4] = std::array::from_fn(|index| {
        let hidden = matches!(index, PREVIOUS | NEXT) && marks == 0;
        if hidden {
            0
        } else {
            text_width(&wide(BUTTON_LABELS[index]), font).max(1)
        }
    });
    let line = |text: &str, font: HFONT| measure_with(&wide(text), 0, font, DT_SINGLELINE);
    let marked = text_of(window, MARKED_ID);
    let marked_width = if marked.is_empty() {
        0
    } else {
        line(&marked, font).0
    };
    let heights = (line("Ag", title_font).1.max(1), line("Ag", font).1.max(1));
    let places = layout(
        dpi,
        (client.right - client.left, client.bottom - client.top),
        heights,
        buttons,
        marked_width,
        finding,
    );
    let place = |id: usize, area: Area, font: HFONT| {
        let control = control(window, id);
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
    place(TITLE_ID, places.title, title_font);
    place(DETAIL_ID, places.detail, font);
    place(MARKED_ID, places.marked, font);
    place(FIND_FIELD_ID, places.find, font);
    for (index, area) in places.buttons.iter().enumerate() {
        place(FIRST_BUTTON + index, *area, font);
    }
    let text = control(window, TEXT_ID);
    // SAFETY: a control of this window.
    unsafe {
        MoveWindow(
            text,
            places.text.left,
            places.text.top,
            places.text.right - places.text.left,
            places.text.bottom - places.text.top,
            1,
        )
    };
    if changed {
        // A font sent to RichEdit takes the colours of its text away: the
        // text again, with the marked word it showed.
        // SAFETY: a control of ours; RichEdit copies what it needs of the
        // font.
        unsafe { SendMessageW(text, WM_SETFONT, text_font as usize, 0) };
        reshow(window);
    }
    // The column of text: the room at its sides grows with the window.
    let mut inside = RECT::default();
    // SAFETY: a control of ours; `inside` is a valid RECT.
    unsafe { GetClientRect(text, &mut inside) };
    let side = column_side(inside.right - inside.left, dpi);
    let column = RECT {
        left: side,
        top: scaled(12, dpi),
        right: (inside.right - side).max(side + 1),
        bottom: (inside.bottom - scaled(12, dpi)).max(scaled(12, dpi) + 1),
    };
    // SAFETY: a control of ours; the rectangle lives for the call.
    unsafe {
        SendMessageW(text, EM_SETRECT, 0, (&raw const column) as isize);
        InvalidateRect(window, std::ptr::null(), 1);
    }
}

/// The text again, as it was: after a change of its font or of the look.
fn reshow(window: HWND) {
    let Some((parts, at)) =
        FULL.with_borrow(|full| full.as_ref().map(|full| (full.parts.clone(), full.at)))
    else {
        return;
    };
    let note = FULL.with_borrow(|full| full.as_ref().and_then(|full| full.note));
    show_text(window, parts);
    let range = FULL.with_borrow_mut(|full| {
        let full = full.as_mut()?;
        full.note = note;
        let at = at.filter(|at| *at < full.marks.len())?;
        full.at = Some(at);
        Some(full.marks[at])
    });
    if let Some((start, end)) = range {
        rich_text::select(control(window, TEXT_ID), start, end);
    }
    show_marked(window);
}

/// The look of the person: the title bar, the theme of the controls and
/// the colours of the text.
fn apply_look(window: HWND) {
    let look = DIALOG.with_borrow(|state| state.look);
    let Some(look) = look else {
        return;
    };
    theme::title_bar(window, look);
    let dark = look.is_dark();
    for id in (FIRST_BUTTON..FIRST_BUTTON + BUTTON_LABELS.len()).chain([TEXT_ID, FIND_FIELD_ID]) {
        theme::control(control(window, id), dark);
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
}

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
            lpfnWndProc: Some(procedure),
            hInstance: instance,
            hCursor: cursor,
            hIcon: large,
            hIconSm: small,
            lpszClassName: class_name.as_ptr(),
            ..WNDCLASSEXW::default()
        };
        // SAFETY: the class is filled in, and its strings live for the call.
        if unsafe { RegisterClassExW(&class) } == 0 {
            tracing::warn!(
                error = %std::io::Error::last_os_error(),
                "the class of the full view"
            );
        }
    });
}

/// The window procedure of the full view.
unsafe extern "system" fn procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_COMMAND => {
            let id = wparam & 0xffff;
            let code = ((wparam >> 16) & 0xffff) as u32;
            if id == FIND_FIELD_ID {
                if code == EN_CHANGE {
                    find(window, true, true);
                }
                return 0;
            }
            if code == BN_CLICKED {
                match id.checked_sub(FIRST_BUTTON) {
                    Some(FIND) => show_find(window),
                    Some(PREVIOUS) => go_to_mark(window, false),
                    Some(NEXT) => go_to_mark(window, true),
                    Some(CLOSE) => close(),
                    _ => {}
                }
            }
            0
        }
        READ_MESSAGE => {
            read(window, wparam);
            0
        }
        WM_SIZE => {
            lay_out(window);
            0
        }
        WM_GETMINMAXINFO => {
            let dpi = window_dpi(window);
            // SAFETY: Windows gives the structure with the message.
            let info = unsafe { &mut *(lparam as *mut MINMAXINFO) };
            info.ptMinTrackSize.x = scaled(MIN_SIZE.0, dpi);
            info.ptMinTrackSize.y = scaled(MIN_SIZE.1, dpi);
            0
        }
        WM_ERASEBKGND => {
            let brush = DIALOG
                .with_borrow(|state| state.colours.as_ref().map(|colours| colours.content.brush));
            let Some(brush) = brush else {
                // SAFETY: the arguments are those that Windows gave.
                return unsafe { DefWindowProcW(window, message, wparam, lparam) };
            };
            let mut client = RECT::default();
            // SAFETY: the device context that Windows gave; a brush of the
            // look that lives while it is the look.
            unsafe {
                GetClientRect(window, &mut client);
                FillRect(wparam as HDC, &client, brush as HBRUSH);
            }
            1
        }
        // The title and the text in the colours of the look; where the
        // session is from, and the count, in the second colour.
        WM_CTLCOLORSTATIC | WM_CTLCOLOREDIT | WM_CTLCOLORBTN => {
            // SAFETY: the control that asks.
            let id = unsafe { GetDlgCtrlID(lparam as HWND) } as usize;
            let picked = DIALOG.with_borrow(|state| {
                let colours = state.colours.as_ref()?;
                let fill = if id == FIND_FIELD_ID {
                    colours.field_fill(false)
                } else {
                    &colours.content
                };
                let text = if matches!(id, DETAIL_ID | MARKED_ID) {
                    colours.secondary
                } else {
                    colours.text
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
        // The look changed: the wizard takes it into the colours that both
        // windows use, so this one takes it after.
        WM_SETTINGCHANGE | WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            if message != WM_SETTINGCHANGE || theme::is_look_change(wparam, lparam) {
                // SAFETY: plain call.
                unsafe { PostMessageW(window, LOOK_MESSAGE, 0, 0) };
            }
            // SAFETY: the arguments are those that Windows gave.
            unsafe { DefWindowProcW(window, message, wparam, lparam) }
        }
        LOOK_MESSAGE => {
            apply_look(window);
            reshow(window);
            0
        }
        // The window moved to a screen of another scale: where and as large
        // as Windows suggests, laid out for it.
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
            0
        }
        // Back to the window: the keys go to the text.
        WM_SETFOCUS => {
            // SAFETY: a control of ours.
            unsafe { SetFocus(control(window, TEXT_ID)) };
            0
        }
        WM_CLOSE => {
            close();
            0
        }
        WM_DESTROY => {
            if let Some(full) = FULL.take() {
                if let Some(stop) = full.reading {
                    stop.store(true, Ordering::Relaxed);
                }
                delete_fonts(full.fonts);
            }
            0
        }
        // SAFETY: the arguments are those that Windows gave.
        _ => unsafe { DefWindowProcW(window, message, wparam, lparam) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn area(left: i32, top: i32, right: i32, bottom: i32) -> Area {
        Area {
            left,
            top,
            right,
            bottom,
        }
    }

    #[test]
    fn it_opens_on_most_of_the_screen_in_its_middle() {
        let (x, y, width, height) = opened_at(area(0, 0, 2000, 1000), 96);
        assert_eq!((width, height), (1700, 850));
        assert_eq!((x, y), (150, 75));
        // A small screen: never smaller than it can be, nor than the screen.
        let (_, _, width, height) = opened_at(area(0, 0, 500, 300), 96);
        assert_eq!((width, height), (500, 300));
    }

    #[test]
    fn the_buttons_go_from_the_right_and_a_hidden_one_takes_no_room() {
        let places = layout(96, (1000, 700), (24, 16), [40, 0, 0, 40], 0, false);
        assert_eq!(places.buttons[CLOSE].right, 1000 - PADDING);
        assert_eq!(places.buttons[FIND].right, places.buttons[CLOSE].left - GAP);
        assert_eq!(
            places.buttons[PREVIOUS].left,
            places.buttons[PREVIOUS].right
        );
        assert!(places.title.right <= places.buttons[FIND].left);
        assert_eq!(places.text.right, 1000);
        assert_eq!(places.text.bottom, 700);
        assert!(places.text.top >= places.buttons[CLOSE].bottom);
    }

    #[test]
    fn the_field_of_find_goes_under_the_buttons_and_the_detail_stops_before_it() {
        let places = layout(96, (1000, 700), (24, 16), [40, 50, 40, 40], 90, true);
        assert_eq!(places.find.right, 1000 - PADDING);
        assert_eq!(places.find.right - places.find.left, FIND_WIDTH);
        assert!(places.find.top >= places.buttons[CLOSE].bottom);
        assert!(places.detail.right <= places.find.left);
        assert!(places.text.top >= places.find.bottom);
        assert_eq!(places.marked.right, places.buttons[FIND].left - GAP);
    }

    #[test]
    fn the_text_keeps_to_a_column_in_the_middle() {
        assert_eq!(column_side(2000, 96), (2000 - COLUMN) / 2);
        assert_eq!(column_side(600, 96), SIDE);
        assert_eq!(column_side(4000, 192), (4000 - 2 * COLUMN) / 2);
    }
}
