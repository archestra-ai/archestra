//! The status window of a run: its title, its body, the code of the
//! approval alone on its line, one row for each step with its state, and
//! its buttons, as [`View`](crate::tray::status::View) says them, on one
//! left edge and in three styles of text ([`look::TextStyle`]).
//!
//! Each window has a thread of its own with its message loop, as a dialog
//! has. The run goes on in its worker, which posts each change to the
//! window; the window reads the status again then. It looks as a dialog
//! does, through the dialog state of its thread ([`DIALOG`]): the colours,
//! the title bar and the theme of the buttons follow the person's choice of
//! light or dark and high contrast, the background has the strip of the
//! buttons, and the icons and the fonts are made at the scale of its screen,
//! again when it moves to another one. The title bar has the icon of the
//! window; the client area has no logo.

use std::cell::RefCell;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, MutexGuard, PoisonError};

use tracing::{info, warn};
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    DT_EDITCONTROL, DT_WORDBREAK, DeleteObject, FF_MODERN, FIXED_PITCH, FW_SEMIBOLD,
    GetMonitorInfoW, HDC, HFONT, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
    RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE, RedrawWindow, SetBkColor, SetTextColor,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{EnableWindow, SetFocus};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BS_DEFPUSHBUTTON, BS_PUSHBUTTON, CreateWindowExW, DestroyWindow, DispatchMessageW,
    FLASHW_TIMERNOFG, FLASHW_TRAY, FLASHWINFO, FlashWindowEx, GetDlgCtrlID, GetDlgItem,
    GetForegroundWindow, GetMessageW, GetWindowRect, HMENU, IDC_ARROW, IDCANCEL, IDOK,
    IsDialogMessageW, IsIconic, IsWindow, LoadCursorW, MSG, MoveWindow, PostQuitMessage,
    RegisterClassExW, SW_HIDE, SW_RESTORE, SW_SHOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOZORDER,
    SendMessageW, SetForegroundWindow, SetWindowPos, SetWindowTextW, ShowWindow, TranslateMessage,
    WM_APP, WM_CLOSE, WM_COMMAND, WM_CTLCOLORSTATIC, WM_DESTROY, WM_DPICHANGED, WM_SETFONT,
    WNDCLASSEXW, WS_CHILD, WS_TABSTOP, WS_VISIBLE,
};

use super::{
    DIALOG, DIALOG_EX_STYLE, DIALOG_STYLE, Dialog, DialogState, FIRST_BUTTON, SS_NOPREFIX, Shared,
    Window, apply_look, class_icons, copy_to_clipboard, dialog, dialog_procedure, face_of, font_at,
    measure, measure_with, set_window_icons, text_width, theme, window_dpi, work_area_at_pointer,
};
use crate::bridge::win32::wide;
use crate::tray::look::{self, Area, Blocks, Piece, RowShape, TextStyle, Tone};
use crate::tray::status::{Button, Row, Tracked, View};

const CLASS_NAME: &str = "ArchestraTrayStatus";
/// The status of the run changed: the window shows it.
const CHANGED_MESSAGE: u32 = WM_APP + 10;
/// The window comes to the front, with the status as it is now.
const FRONT_MESSAGE: u32 = WM_APP + 11;
/// A static control with its text on the right, and one that breaks a
/// long word (an address) as an edit control does.
const SS_RIGHT: u32 = 0x2;
const SS_EDITCONTROL: u32 = 0x2000;
/// The ids of the controls: the title, the body, the code, the address,
/// and three for each row from `FIRST_ROW` (its name, its state, the text
/// under it). The buttons have the ids of a dialog's.
const TITLE_ID: usize = 21;
const BODY_ID: usize = 22;
const CODE_ID: usize = 23;
const ADDRESS_ID: usize = 24;
const FIRST_ROW: usize = 200;

/// A status window that is open, or that its thread is making.
pub(super) struct Open {
    /// The app of its run ([`Tracked::key`]).
    key: String,
    /// Tells two windows of one app apart: one that closes and the next.
    id: u64,
    /// The window; 0 until its thread made it.
    window: usize,
}

static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn open_windows(shared: &Shared) -> MutexGuard<'_, Vec<Open>> {
    shared
        .status_windows
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Shows the window of `tracked`, or brings it to the front: one window for
/// each app.
pub(super) fn show(shared: &Arc<Shared>, tracked: &Arc<Tracked>) {
    let mut open = open_windows(shared);
    if let Some(found) = open.iter().find(|open| open.key == tracked.key()) {
        if found.window == 0 {
            // Its thread makes it, with the status as it is then.
            return;
        }
        // SAFETY: plain call; false for a window that is gone.
        if unsafe { IsWindow(found.window as HWND) } != 0 {
            return Window(found.window).post(FRONT_MESSAGE);
        }
    }
    // A window that closed and whose thread did not end yet.
    open.retain(|open| open.key != tracked.key());
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
    open.push(Open {
        key: tracked.key().to_owned(),
        id,
        window: 0,
    });
    // Shown from now: the end of the run is no notification.
    tracked.set_shown(true);
    drop(open);
    let (shared, tracked) = (Arc::clone(shared), Arc::clone(tracked));
    std::thread::spawn(move || {
        if let Err(error) = run(&shared, &tracked, id) {
            warn!(%error, "a status window could not be shown");
        }
        let mut open = open_windows(&shared);
        open.retain(|open| open.id != id);
        // Unless another window of the app took its place.
        if !open.iter().any(|open| open.key == tracked.key()) {
            tracked.set_shown(false);
        }
    });
}

/// The status of `tracked` changed: its window, when open, shows it.
pub(super) fn changed(shared: &Shared, tracked: &Tracked) {
    for open in open_windows(shared).iter() {
        if open.key == tracked.key() && open.window != 0 {
            Window(open.window).post(CHANGED_MESSAGE);
        }
    }
}

/// What the window of this thread shows. The handles are numbers.
struct StatusWindow {
    shared: Arc<Shared>,
    tracked: Arc<Tracked>,
    /// What it shows now.
    view: Option<View>,
    /// The rows that have controls.
    shapes: Vec<RowShape>,
    buttons: Vec<Button>,
    /// The fonts of the title and of the code, at the scale of the window.
    /// The body has the font of the dialog state.
    title_font: usize,
    code_font: usize,
    /// The face that the code got: logged when it changes.
    code_face: String,
}

thread_local! {
    static STATUS: RefCell<Option<StatusWindow>> = const { RefCell::new(None) };
}

/// Makes the window, shows it, and runs its messages until it closes.
fn run(shared: &Arc<Shared>, tracked: &Arc<Tracked>, id: u64) -> io::Result<()> {
    register_class();
    // In the middle of the screen with the pointer, as a dialog. Made there
    // hidden and empty, it has the scale of that screen, and is laid out
    // for it.
    let area = work_area_at_pointer();
    let middle = ((area.left + area.right) / 2, (area.top + area.bottom) / 2);
    let class_name = wide(CLASS_NAME);
    let title = wide(tracked.status().product());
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
    child(window, "STATIC", "", SS_NOPREFIX, TITLE_ID);
    child(window, "STATIC", "", SS_NOPREFIX, BODY_ID);
    child(window, "STATIC", "", SS_NOPREFIX, CODE_ID);
    child(
        window,
        "STATIC",
        "",
        SS_NOPREFIX | SS_EDITCONTROL,
        ADDRESS_ID,
    );
    DIALOG.with_borrow_mut(|state| *state = DialogState::default());
    STATUS.with_borrow_mut(|state| {
        *state = Some(StatusWindow {
            shared: Arc::clone(shared),
            tracked: Arc::clone(tracked),
            view: None,
            shapes: Vec::new(),
            buttons: Vec::new(),
            title_font: 0,
            code_font: 0,
            code_face: String::new(),
        });
    });
    // From here the runs post their changes to it; the status is read
    // after, so none is missed.
    if let Some(open) = open_windows(shared).iter_mut().find(|open| open.id == id) {
        open.window = window as usize;
    }
    let view = tracked.status().view();
    show_view(window, &view);
    let (width, height) = lay_out(window, window_dpi(window));
    let x = (middle.0 - width / 2).max(area.left);
    let y = (middle.1 - height / 2).max(area.top);
    apply_look(window);
    // SAFETY: a window of ours.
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
    }
    if !view.running {
        focus_default(window);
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
    STATUS.with_borrow_mut(|state| *state = None);
    Ok(())
}

/// A control of the window.
fn child(window: HWND, class: &str, text: &str, style: u32, id: usize) -> HWND {
    let (class, text) = (wide(class), wide(text));
    // SAFETY: the parent is ours; the strings live for the call; the id of a
    // child takes the place of a menu. `lay_out` places it.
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

fn destroy(window: HWND, id: usize) {
    let control = control(window, id);
    if !control.is_null() {
        // SAFETY: a control of this thread's window.
        unsafe { DestroyWindow(control) };
    }
}

/// Puts the texts of `view` in the controls, and makes the controls of its
/// rows and its buttons when they changed. `lay_out` places them after.
fn show_view(window: HWND, view: &View) {
    let shapes: Vec<RowShape> = view
        .rows
        .iter()
        .map(|row| RowShape {
            indent: row.indent,
            note: row.note.is_some(),
        })
        .collect();
    let buttons = view.buttons();
    // No borrow while a control changes: Windows sends messages then.
    let Some((shapes_before, buttons_before)) = STATUS.with_borrow(|state| {
        state
            .as_ref()
            .map(|state| (state.shapes.clone(), state.buttons.clone()))
    }) else {
        return;
    };
    set_text(window, TITLE_ID, &view.title);
    for (id, text) in [
        (BODY_ID, &view.body),
        (CODE_ID, &view.code),
        (ADDRESS_ID, &view.address),
    ] {
        set_text(window, id, text.as_deref().unwrap_or_default());
        let shown = if text.is_some() { SW_SHOW } else { SW_HIDE };
        // SAFETY: a control of this window, or null, which does nothing.
        unsafe { ShowWindow(control(window, id), shown) };
    }
    if shapes == shapes_before {
        for (index, row) in view.rows.iter().enumerate() {
            let first = FIRST_ROW + 3 * index;
            set_text(window, first, &row.label);
            set_text(window, first + 1, &row.state);
            if let Some(note) = &row.note {
                set_text(window, first + 2, note);
            }
        }
    } else {
        for id in FIRST_ROW..FIRST_ROW + 3 * shapes_before.len() {
            destroy(window, id);
        }
        for (index, row) in view.rows.iter().enumerate() {
            let first = FIRST_ROW + 3 * index;
            child(window, "STATIC", &row.label, SS_NOPREFIX, first);
            child(
                window,
                "STATIC",
                &row.state,
                SS_NOPREFIX | SS_RIGHT,
                first + 1,
            );
            if let Some(note) = &row.note {
                child(window, "STATIC", note, SS_NOPREFIX, first + 2);
            }
        }
    }
    if buttons != buttons_before {
        for index in 0..buttons_before.len() {
            destroy(window, FIRST_BUTTON + index);
        }
        let look = DIALOG.with_borrow(|state| state.look);
        let last = buttons.len().saturating_sub(1);
        for (index, button) in buttons.iter().enumerate() {
            // At the end, the last button (Close) is the default one.
            let kind = if index == last && !view.running {
                BS_DEFPUSHBUTTON
            } else {
                BS_PUSHBUTTON
            };
            let made = child(
                window,
                "BUTTON",
                button.label(),
                kind as u32 | WS_TABSTOP,
                FIRST_BUTTON + index,
            );
            // Before the first look, `apply_look` themes them all.
            if let Some(look) = look {
                theme::control(made, look.is_dark());
            }
        }
        DIALOG.with_borrow_mut(|state| state.buttons = buttons.len());
    }
    STATUS.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.shapes = shapes;
            state.buttons = buttons;
            state.view = Some(view.clone());
        }
    });
}

/// The font of `style` at `dpi`, from the message font of the system: its
/// size and its weight, and for the code the first face of fixed pitch
/// that the system has (else the one Windows takes for the last). Gives
/// the face that it got.
fn style_font(dpi: u32, style: TextStyle) -> (HFONT, String) {
    let spec = style.font();
    let made = |face: Option<&str>| {
        font_at(dpi, |font| {
            font.lfHeight = font.lfHeight * spec.numerator / spec.denominator;
            if spec.semibold {
                font.lfWeight = FW_SEMIBOLD as i32;
            }
            if let Some(face) = face {
                font.lfFaceName = [0; 32];
                for (to, from) in font.lfFaceName.iter_mut().zip(face.encode_utf16().take(31)) {
                    *to = from;
                }
                font.lfPitchAndFamily = FIXED_PITCH | FF_MODERN;
            }
        })
    };
    let mut last: HFONT = std::ptr::null_mut();
    for face in spec.fixed_faces {
        if !last.is_null() {
            // SAFETY: a font made here that nothing uses.
            unsafe { DeleteObject(last as _) };
        }
        last = made(Some(face));
        let got = face_of(last);
        if got.eq_ignore_ascii_case(face) {
            return (last, got);
        }
    }
    if last.is_null() {
        last = made(None);
    }
    (last, face_of(last))
}

/// Lays the window out at `dpi`: the fonts of that scale, the place of each
/// control, the icons of its window. Gives the size of the window.
fn lay_out(window: HWND, dpi: u32) -> (i32, i32) {
    let Some((view, shapes, buttons, face_before)) = STATUS.with_borrow(|state| {
        let state = state.as_ref()?;
        Some((
            state.view.clone()?,
            state.shapes.clone(),
            state.buttons.clone(),
            state.code_face.clone(),
        ))
    }) else {
        return (0, 0);
    };
    let (font, _) = style_font(dpi, TextStyle::Body);
    let (title_font, _) = style_font(dpi, TextStyle::Title);
    let (code_font, code_face) = style_font(dpi, TextStyle::Code);
    if code_face != face_before {
        info!(face = %code_face, "the font of the code of the approval");
    }
    let title = wide(&view.title);
    let block = |text: &Option<String>| wide(text.as_deref().unwrap_or_default());
    let (body, code, address) = (block(&view.body), block(&view.code), block(&view.address));
    let texts = |pick: fn(&Row) -> Option<&str>| -> Vec<Vec<u16>> {
        view.rows
            .iter()
            .map(|row| wide(pick(row).unwrap_or_default()))
            .collect()
    };
    let labels = texts(|row| Some(row.label.as_str()));
    let states = texts(|row| Some(row.state.as_str()));
    let notes = texts(|row| row.note.as_deref());
    let button_texts: Vec<i32> = buttons
        .iter()
        .map(|button| text_width(&wide(button.label()), font))
        .collect();
    let blocks = Blocks {
        body: view.body.is_some(),
        code: view.code.is_some(),
        address: view.address.is_some(),
    };
    let layout = look::status_layout(
        dpi,
        blocks,
        &shapes,
        &button_texts,
        |piece, width| match piece {
            Piece::Title => measure(&title, width, title_font),
            Piece::Body => measure(&body, width, font),
            Piece::Code => measure(&code, width, code_font),
            Piece::Address => measure_with(&address, width, font, DT_WORDBREAK | DT_EDITCONTROL).1,
            Piece::Label(index) => measure(&labels[index], width, font),
            Piece::State(index) => measure(&states[index], width, font),
            Piece::Note(index) => measure(&notes[index], width, font),
        },
    );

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
    place(TITLE_ID, layout.title, title_font);
    for (id, area, font) in [
        (BODY_ID, layout.body, font),
        (CODE_ID, layout.code, code_font),
        (ADDRESS_ID, layout.address, font),
    ] {
        place(id, area.unwrap_or_default(), font);
    }
    for (index, row) in layout.rows.iter().enumerate() {
        let first = FIRST_ROW + 3 * index;
        place(first, row.label, font);
        place(first + 1, row.state, font);
        if let Some(note) = row.note {
            place(first + 2, note, font);
        }
    }
    for (index, area) in layout.buttons.iter().enumerate() {
        place(FIRST_BUTTON + index, *area, font);
    }
    let font_before = DIALOG.with_borrow_mut(|state| {
        state.footer_top = layout.footer_top;
        std::mem::replace(&mut state.font, font as usize)
    });
    let (title_before, code_before) = STATUS.with_borrow_mut(|state| {
        state.as_mut().map_or((0, 0), |state| {
            state.code_face = code_face;
            (
                std::mem::replace(&mut state.title_font, title_font as usize),
                std::mem::replace(&mut state.code_font, code_font as usize),
            )
        })
    });
    for before in [font_before, title_before, code_before] {
        if before != 0 {
            // SAFETY: a font of the layout before; no control uses it now.
            unsafe { DeleteObject(before as _) };
        }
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

/// The status changed, or the window is asked to the front.
fn refresh(window: HWND, front: bool) {
    let Some((tracked, before)) = STATUS.with_borrow(|state| {
        let state = state.as_ref()?;
        Some((Arc::clone(&state.tracked), state.view.clone()))
    }) else {
        return;
    };
    let view = tracked.status().view();
    if before.as_ref() != Some(&view) {
        show_view(window, &view);
        let (width, height) = lay_out(window, window_dpi(window));
        let ((x, y), moves) = match inside_screen(window, (width, height)) {
            Some(at) => (at, 0),
            None => ((0, 0), SWP_NOMOVE),
        };
        // SAFETY: a window of ours: its size follows the rows, and it
        // stays on its screen; all of it is drawn again, the strip moved.
        unsafe {
            SetWindowPos(
                window,
                std::ptr::null_mut(),
                x,
                y,
                width,
                height,
                moves | SWP_NOZORDER | SWP_NOACTIVATE,
            );
            RedrawWindow(
                window,
                std::ptr::null(),
                std::ptr::null_mut(),
                RDW_ERASE | RDW_INVALIDATE | RDW_ALLCHILDREN,
            );
        }
        let ended = before.is_some_and(|before| before.running) && !view.running;
        if ended {
            focus_default(window);
            // SAFETY: plain calls on a window of ours.
            if unsafe { GetForegroundWindow() } != window {
                let flash = FLASHWINFO {
                    cbSize: size_of::<FLASHWINFO>() as u32,
                    hwnd: window,
                    dwFlags: FLASHW_TRAY | FLASHW_TIMERNOFG,
                    uCount: 0,
                    dwTimeout: 0,
                };
                // SAFETY: `flash` is filled in and lives for the call.
                unsafe { FlashWindowEx(&flash) };
            }
        }
    }
    if front {
        // SAFETY: a window of ours.
        unsafe {
            if IsIconic(window) != 0 {
                ShowWindow(window, SW_RESTORE);
            }
            SetForegroundWindow(window);
        }
    }
}

/// Where `window` goes with its new `size`: where it is, moved in when it
/// would cross the edge of the work area of its screen (the taskbar
/// included). `None`: its place or its screen is not known; it stays.
fn inside_screen(window: HWND, size: (i32, i32)) -> Option<(i32, i32)> {
    let mut at = RECT::default();
    let mut info = MONITORINFO {
        cbSize: size_of::<MONITORINFO>() as u32,
        ..MONITORINFO::default()
    };
    // SAFETY: `at` and `info` are valid, `info` with its size.
    let known = unsafe {
        GetWindowRect(window, &mut at) != 0
            && GetMonitorInfoW(
                MonitorFromWindow(window, MONITOR_DEFAULTTONEAREST),
                &mut info,
            ) != 0
    };
    let work = info.rcWork;
    known.then(|| {
        look::keep_inside(
            (at.left, at.top),
            size,
            (work.left, work.top, work.right, work.bottom),
        )
    })
}

/// The focus on the last button, the default one at the end.
fn focus_default(window: HWND) {
    let count = DIALOG.with_borrow(|state| state.buttons);
    let button = control(window, FIRST_BUTTON + count.saturating_sub(1));
    if !button.is_null() {
        // SAFETY: a control of this thread's window.
        unsafe { SetFocus(button) };
    }
}

/// A click on a button, Enter or Esc. Esc and the close box close the
/// window and never stop the run.
fn command(window: HWND, id: usize) {
    let Some((buttons, running, shared, tracked)) = STATUS.with_borrow(|state| {
        let state = state.as_ref()?;
        let running = state.view.as_ref().is_some_and(|view| view.running);
        Some((
            state.buttons.clone(),
            running,
            Arc::clone(&state.shared),
            Arc::clone(&state.tracked),
        ))
    }) else {
        return;
    };
    let pressed = if id == IDCANCEL as usize {
        Some((buttons.len(), Button::Close))
    } else if id == IDOK as usize {
        (!running).then_some((buttons.len(), Button::Close))
    } else {
        id.checked_sub(FIRST_BUTTON)
            .and_then(|index| Some((index, *buttons.get(index)?)))
    };
    match pressed {
        Some((_, Button::Close)) => {
            // SAFETY: the window of this thread.
            unsafe { DestroyWindow(window) };
        }
        Some((index, Button::Cancel)) => {
            shared.runs.cancel(tracked.key());
            // Pressed once: the end of the run says the rest.
            // SAFETY: a control of this window.
            unsafe { EnableWindow(control(window, FIRST_BUTTON + index), 0) };
            // A run that takes itself back says so at once, before its
            // next line comes.
            changed(&shared, &tracked);
        }
        Some((_, Button::CopyAddress)) => {
            let address = tracked.status().view().address;
            if let Some(address) = address
                && let Err(error) = copy_to_clipboard(window, &address)
            {
                warn!(%error, "the address could not be copied");
            }
        }
        Some((_, Button::OpenPage)) => {
            if let Some(page) = tracked.status().view().page {
                crate::bridge::open_url::open_url(&page);
            }
        }
        Some((_, Button::Details)) => {
            let status = tracked.status();
            let text = match status.end_text() {
                Some(text) => text.to_owned(),
                None => status.view().title,
            };
            let dialog_of = Dialog {
                title: status.product().to_owned(),
                text,
                details: Some(status.lines().to_vec()),
                field: None,
                note: None,
                buttons: vec!["Copy".to_owned(), "Close".to_owned()],
                copy: Some(0),
            };
            // A dialog of its own thread, as the details of a notification.
            std::thread::spawn(move || {
                dialog(&dialog_of);
            });
        }
        None => {}
    }
}

/// The text of the control `id`.
fn piece_of(id: usize) -> Option<Piece> {
    match id {
        TITLE_ID => Some(Piece::Title),
        BODY_ID => Some(Piece::Body),
        CODE_ID => Some(Piece::Code),
        ADDRESS_ID => Some(Piece::Address),
        _ => {
            let offset = id.checked_sub(FIRST_ROW)?;
            let index = offset / 3;
            Some(match offset % 3 {
                0 => Piece::Label(index),
                1 => Piece::State(index),
                _ => Piece::Note(index),
            })
        }
    }
}

/// The control `id` is in the second colour of the look: a note, and a
/// state that needs nothing of the person.
fn is_secondary(id: usize) -> bool {
    let Some(piece) = piece_of(id) else {
        return false;
    };
    let row = match piece {
        Piece::Label(index) | Piece::State(index) | Piece::Note(index) => Some(index),
        _ => None,
    };
    let attention = STATUS.with_borrow(|state| {
        let view = state.as_ref()?.view.as_ref()?;
        Some(view.rows.get(row?)?.attention)
    });
    look::piece_look(piece, attention.unwrap_or(false)).1 == Tone::Secondary
}

/// The window class of the status windows, registered once.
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
            lpfnWndProc: Some(status_procedure),
            hInstance: instance,
            hCursor: cursor,
            hIcon: large,
            hIconSm: small,
            lpszClassName: class_name.as_ptr(),
            ..WNDCLASSEXW::default()
        };
        // SAFETY: the class is filled in, and its strings live for the call.
        if unsafe { RegisterClassExW(&class) } == 0 {
            warn!(error = %io::Error::last_os_error(), "the class of the status windows");
        }
    });
}

/// The window procedure of a status window. What it does not handle, the
/// procedure of a dialog does: the background, the colours, a change of
/// the look.
unsafe extern "system" fn status_procedure(
    window: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match message {
        WM_COMMAND => command(window, wparam & 0xffff),
        WM_CLOSE => {
            // SAFETY: the window of this thread.
            unsafe { DestroyWindow(window) };
        }
        CHANGED_MESSAGE => refresh(window, false),
        FRONT_MESSAGE => refresh(window, true),
        WM_CTLCOLORSTATIC if is_secondary(unsafe { GetDlgCtrlID(lparam as HWND) } as usize) => {
            let picked = DIALOG.with_borrow(|state| {
                let colours = state.colours.as_ref()?;
                Some((
                    colours.content.colour,
                    colours.content.brush,
                    colours.secondary,
                ))
            });
            if let Some((background, brush, text)) = picked {
                // SAFETY: the device context that Windows gave for the
                // control.
                unsafe {
                    SetTextColor(wparam as HDC, text);
                    SetBkColor(wparam as HDC, background);
                }
                return brush as LRESULT;
            }
            // SAFETY: the arguments are those that Windows gave.
            return unsafe { dialog_procedure(window, message, wparam, lparam) };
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
        WM_DESTROY => {
            let fonts = STATUS.with_borrow_mut(|state| {
                state.as_mut().map_or([0, 0], |state| {
                    [
                        std::mem::take(&mut state.title_font),
                        std::mem::take(&mut state.code_font),
                    ]
                })
            });
            for font in fonts {
                if font != 0 {
                    // SAFETY: a font of the title or the code, whose control
                    // is gone.
                    unsafe { DeleteObject(font as _) };
                }
            }
            // The font, the colours and the icons of the dialog state.
            // SAFETY: the arguments are those that Windows gave.
            unsafe { dialog_procedure(window, message, wparam, lparam) };
            // SAFETY: plain call: it ends the message loop of `run`.
            unsafe { PostQuitMessage(0) };
        }
        // SAFETY: the arguments are those that Windows gave.
        _ => return unsafe { dialog_procedure(window, message, wparam, lparam) },
    }
    0
}
