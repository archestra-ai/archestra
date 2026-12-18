//! The hosts window: one row for each host with its name over its address,
//! its state over when this computer last used its sign-in there, and
//! "Connect" or "Disconnect", "Rename", "Revoke" (only for a host this
//! computer is signed in to) and "Remove"; then
//! a strip with "Add from profile" and "Close". It draws
//! [`HostsView`](crate::tray::model::HostsView), which it reads again on
//! the timer of the tray icon while it is open, so it follows the runs
//! that its buttons start.
//!
//! One window at a time, on a thread of its own with its message loop, as
//! a status window has. It looks as a dialog does, through the dialog
//! state of its thread ([`DIALOG`]): the colours, the title bar and the
//! theme of the buttons follow the person's choice of light or dark and
//! high contrast, and the fonts are made at the scale of its screen.

use std::cell::RefCell;
use std::io;
use std::sync::{Arc, MutexGuard, PoisonError};

use tracing::warn;
use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    DT_SINGLELINE, DeleteObject, HDC, RDW_ALLCHILDREN, RDW_ERASE, RDW_INVALIDATE, RedrawWindow,
    SetBkColor, SetTextColor,
};
use windows_sys::Win32::System::LibraryLoader::GetModuleHandleW;
use windows_sys::Win32::UI::HiDpi::AdjustWindowRectExForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::EnableWindow;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    BS_PUSHBUTTON, CreateWindowExW, DestroyWindow, DispatchMessageW, GetDlgCtrlID, GetDlgItem,
    GetMessageW, HMENU, IDC_ARROW, IDCANCEL, IsDialogMessageW, IsIconic, IsWindow, LoadCursorW,
    MSG, MoveWindow, PostQuitMessage, RegisterClassExW, SW_HIDE, SW_RESTORE, SW_SHOW,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOZORDER, SendMessageW, SetForegroundWindow, SetWindowPos,
    SetWindowTextW, ShowWindow, TranslateMessage, WM_APP, WM_CLOSE, WM_COMMAND, WM_CTLCOLORSTATIC,
    WM_DESTROY, WM_DPICHANGED, WM_SETFONT, WM_SETTINGCHANGE, WM_SYSCOLORCHANGE, WM_THEMECHANGED,
    WNDCLASSEXW, WS_CHILD, WS_TABSTOP, WS_VISIBLE,
};

use super::{
    DIALOG, DIALOG_EX_STYLE, DIALOG_STYLE, DialogState, FIRST_BUTTON, SS_ENDELLIPSIS, SS_NOPREFIX,
    Shared, Window, apply_look, class_icons, dialog_procedure, measure, measure_with, message_font,
    set_window_icons, text_width, theme, window_dpi, work_area_at_pointer,
};
use crate::bridge::win32::wide;
use crate::tray::actions;
use crate::tray::look::{self, Area};
use crate::tray::model::{self, Action, HostsView};
use crate::tray::snapshot;

const CLASS_NAME: &str = "ArchestraTrayHosts";
/// The hosts may have changed: the window reads them again.
const CHANGED_MESSAGE: u32 = WM_APP + 20;
/// The window comes to the front, with the hosts as they are now.
const FRONT_MESSAGE: u32 = WM_APP + 21;
/// The ids of the controls: the note over the rows, and eight for each row
/// from `FIRST_ROW` (its name, its address, its state, the last use of its
/// sign-in, its four buttons from `FIRST_BUTTON_OF_ROW`). The two buttons
/// of the strip have the ids of a dialog's.
const NOTE_ID: usize = 31;
const FIRST_ROW: usize = 300;
const PER_ROW: usize = 8;
const FIRST_BUTTON_OF_ROW: usize = 4;
const BUTTONS_OF_ROW: usize = PER_ROW - FIRST_BUTTON_OF_ROW;
const ADD_ID: usize = FIRST_BUTTON;
const CLOSE_ID: usize = FIRST_BUTTON + 1;
/// The window is being made: its thread has no handle for it yet.
const MAKING: usize = usize::MAX;

/// What the window of this thread shows.
struct HostsWindow {
    shared: Arc<Shared>,
    view: Option<HostsView>,
    /// The actions of the buttons of the rows: four for each row. `None`: a
    /// button that the row does not show ("Revoke" of a host this computer
    /// is not signed in to).
    actions: Vec<Option<Action>>,
}

thread_local! {
    static HOSTS: RefCell<Option<HostsWindow>> = const { RefCell::new(None) };
}

/// The handle of the window that is open: 0 with none, [`MAKING`] while
/// its thread makes it.
fn handle(shared: &Shared) -> MutexGuard<'_, usize> {
    shared
        .hosts_window
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
}

/// Shows the window with the hosts as they are now, or brings it to the
/// front.
pub(super) fn show(shared: &Arc<Shared>) {
    let mut open = handle(shared);
    match *open {
        0 => {}
        MAKING => return,
        // SAFETY: plain call; false for a window that is gone.
        window if unsafe { IsWindow(window as HWND) } != 0 => {
            return Window(window).post(FRONT_MESSAGE);
        }
        _ => {}
    }
    *open = MAKING;
    drop(open);
    let shared = Arc::clone(shared);
    std::thread::spawn(move || {
        // Open, the window holds the start again after an update: its
        // thread runs until it closes.
        let _open = shared.runs.work();
        if let Err(error) = run(&shared) {
            warn!(%error, "the hosts window could not be shown");
        }
        *handle(&shared) = 0;
    });
}

/// The hosts may have changed: the window, when open, shows them.
pub(super) fn changed(shared: &Shared) {
    let window = *handle(shared);
    if window != 0 && window != MAKING {
        Window(window).post(CHANGED_MESSAGE);
    }
}

/// Makes the window, shows it, and runs its messages until it closes.
fn run(shared: &Arc<Shared>) -> io::Result<()> {
    register_class();
    // In the middle of the screen with the pointer, as a dialog. Made there
    // hidden and empty, it has the scale of that screen.
    let area = work_area_at_pointer();
    let middle = ((area.left + area.right) / 2, (area.top + area.bottom) / 2);
    let class_name = wide(CLASS_NAME);
    let title = wide(model::HOSTS_TITLE);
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
    child(window, "STATIC", "", SS_NOPREFIX, NOTE_ID);
    let push = BS_PUSHBUTTON as u32 | WS_TABSTOP;
    child(window, "BUTTON", model::ADD_FROM_PROFILE, push, ADD_ID);
    child(window, "BUTTON", "Close", push, CLOSE_ID);
    DIALOG.with_borrow_mut(|state| {
        *state = DialogState::default();
        state.buttons = 2;
    });
    HOSTS.with_borrow_mut(|state| {
        *state = Some(HostsWindow {
            shared: Arc::clone(shared),
            view: None,
            actions: Vec::new(),
        });
    });
    // From here the timer posts its changes to it.
    *handle(shared) = window as usize;
    show_view(window);
    let (width, height) = lay_out(window, window_dpi(window));
    let x = (middle.0 - width / 2).max(area.left);
    let y = (middle.1 - height / 2).max(area.top);
    apply_look(window);
    theme_rows(window);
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

    let mut message = MSG::default();
    // SAFETY: `message` is a valid MSG. 0 is WM_QUIT (the window is gone),
    // -1 an error.
    while unsafe { GetMessageW(&mut message, std::ptr::null_mut(), 0, 0) } > 0 {
        // SAFETY: as above; Tab and Esc go to the window.
        unsafe {
            if IsDialogMessageW(window, &message) == 0 {
                TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
    }
    HOSTS.with_borrow_mut(|state| *state = None);
    Ok(())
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

fn enable(window: HWND, id: usize, on: bool) {
    let control = control(window, id);
    if !control.is_null() {
        // SAFETY: a control of ours.
        unsafe { EnableWindow(control, i32::from(on)) };
    }
}

/// Reads the hosts, and puts them in the controls when they changed: the
/// controls of the rows are made again when the number of hosts changed.
/// `true`: something changed, and `lay_out` places it after.
fn show_view(window: HWND) -> bool {
    let Some((shared, before)) = HOSTS.with_borrow(|state| {
        state
            .as_ref()
            .map(|state| (Arc::clone(&state.shared), state.view.clone()))
    }) else {
        return false;
    };
    let check = shared
        .check
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .clone();
    let view = snapshot::hosts(&shared.home, check.as_ref(), &shared.runs);
    if before.as_ref() == Some(&view) {
        return false;
    }
    let rows_before = before.as_ref().map_or(0, |before| before.hosts.len());
    if rows_before != view.hosts.len() {
        for id in FIRST_ROW..FIRST_ROW + PER_ROW * rows_before {
            let control = control(window, id);
            if !control.is_null() {
                // SAFETY: a control of this thread's window.
                unsafe { DestroyWindow(control) };
            }
        }
        let look = DIALOG.with_borrow(|state| state.look);
        for index in 0..view.hosts.len() {
            let first = FIRST_ROW + PER_ROW * index;
            child(window, "STATIC", "", SS_NOPREFIX | SS_ENDELLIPSIS, first);
            child(
                window,
                "STATIC",
                "",
                SS_NOPREFIX | SS_ENDELLIPSIS,
                first + 1,
            );
            child(window, "STATIC", "", SS_NOPREFIX, first + 2);
            child(
                window,
                "STATIC",
                "",
                SS_NOPREFIX | SS_ENDELLIPSIS,
                first + 3,
            );
            for part in FIRST_BUTTON_OF_ROW..PER_ROW {
                let made = child(
                    window,
                    "BUTTON",
                    "",
                    BS_PUSHBUTTON as u32 | WS_TABSTOP,
                    first + part,
                );
                // Before the first look, `theme_rows` themes them all.
                if let Some(look) = look {
                    theme::control(made, look.is_dark());
                }
            }
        }
    }
    let mut actions = Vec::new();
    for (index, host) in view.hosts.iter().enumerate() {
        let first = FIRST_ROW + PER_ROW * index;
        set_text(window, first, &host.shown);
        set_text(window, first + 1, &host.address);
        set_text(window, first + 2, host.state);
        set_text(
            window,
            first + 3,
            host.last_used.as_deref().unwrap_or_default(),
        );
        let (toggle, toggle_action) = &host.toggle;
        let buttons = [
            (*toggle, Some(toggle_action)),
            ("Rename", Some(&host.rename)),
            (model::REVOKE, host.revoke.as_ref()),
            ("Remove", Some(&host.remove)),
        ];
        for (part, (title, action)) in buttons.into_iter().enumerate() {
            let id = first + FIRST_BUTTON_OF_ROW + part;
            set_text(window, id, title);
            enable(window, id, !view.busy);
            let shown = if action.is_some() { SW_SHOW } else { SW_HIDE };
            // SAFETY: a control of this window.
            unsafe { ShowWindow(control(window, id), shown) };
            actions.push(action.cloned());
        }
    }
    set_text(window, NOTE_ID, view.note.as_deref().unwrap_or_default());
    let shown = if view.note.is_some() {
        SW_SHOW
    } else {
        SW_HIDE
    };
    // SAFETY: a control of this window.
    unsafe { ShowWindow(control(window, NOTE_ID), shown) };
    enable(window, ADD_ID, !view.busy);
    HOSTS.with_borrow_mut(|state| {
        if let Some(state) = state {
            state.view = Some(view);
            state.actions = actions;
        }
    });
    true
}

/// The buttons of the rows in the theme of the look: `apply_look` themes
/// only the two of the strip.
fn theme_rows(window: HWND) {
    let rows = HOSTS.with_borrow(|state| {
        state
            .as_ref()
            .and_then(|state| state.view.as_ref())
            .map_or(0, |view| view.hosts.len())
    });
    let Some(look) = DIALOG.with_borrow(|state| state.look) else {
        return;
    };
    for index in 0..rows {
        for part in FIRST_BUTTON_OF_ROW..PER_ROW {
            let control = control(window, FIRST_ROW + PER_ROW * index + part);
            if !control.is_null() {
                theme::control(control, look.is_dark());
            }
        }
    }
}

/// Lays the window out at `dpi`: the font of that scale, the place of each
/// control, the icons of its window. Gives the size of the window.
fn lay_out(window: HWND, dpi: u32) -> (i32, i32) {
    let Some(view) = HOSTS.with_borrow(|state| state.as_ref()?.view.clone()) else {
        return (0, 0);
    };
    let font = message_font(dpi);
    let line = measure_with(&wide("Ag"), 0, font, DT_SINGLELINE).1;
    let widest = |titles: &[&str]| {
        titles
            .iter()
            .map(|title| text_width(&wide(title), font))
            .max()
            .unwrap_or(0)
    };
    let note = view.note.as_deref().map(wide);
    let measure_note = |width| measure(note.as_deref().unwrap_or_default(), width, font);
    let note_height: Option<&dyn Fn(i32) -> i32> = note.is_some().then_some(&measure_note);
    let layout = look::hosts_layout(
        dpi,
        view.hosts.len(),
        line,
        note_height,
        [
            widest(&["Connect", "Disconnect"]),
            widest(&["Rename"]),
            widest(&[model::REVOKE]),
            widest(&["Remove"]),
        ],
        (widest(&[model::ADD_FROM_PROFILE]), widest(&["Close"])),
    );
    let place = |id: usize, area: Area| {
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
    if let Some(note) = layout.note {
        place(NOTE_ID, note);
    }
    for (index, row) in layout.rows.iter().enumerate() {
        let first = FIRST_ROW + PER_ROW * index;
        place(first, row.name);
        place(first + 1, row.address);
        place(first + 2, row.state);
        place(first + 3, row.last_used);
        for (part, area) in row.buttons.iter().enumerate() {
            place(first + FIRST_BUTTON_OF_ROW + part, *area);
        }
    }
    place(ADD_ID, layout.add);
    place(CLOSE_ID, layout.close);
    let before = DIALOG.with_borrow_mut(|state| {
        state.footer_top = layout.footer_top;
        std::mem::replace(&mut state.font, font as usize)
    });
    if before != 0 {
        // SAFETY: the font of the layout before; no control uses it now.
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

/// The hosts changed, or the window is asked to the front.
fn refresh(window: HWND, front: bool) {
    if show_view(window) {
        let (width, height) = lay_out(window, window_dpi(window));
        // SAFETY: a window of ours: its height follows the rows, its top
        // left corner stays; all of it is drawn again, the strip moved.
        unsafe {
            SetWindowPos(
                window,
                std::ptr::null_mut(),
                0,
                0,
                width,
                height,
                SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
            );
            RedrawWindow(
                window,
                std::ptr::null(),
                std::ptr::null_mut(),
                RDW_ERASE | RDW_INVALIDATE | RDW_ALLCHILDREN,
            );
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

/// A click on a button, or Esc. The window stays open while the runs of
/// its buttons go on: it shows the hosts as they change.
fn command(window: HWND, id: usize) {
    let action = match id {
        CLOSE_ID => None,
        _ if id == IDCANCEL as usize => None,
        ADD_ID => Some(Action::AddContext),
        _ => {
            let Some(offset) = id.checked_sub(FIRST_ROW) else {
                return;
            };
            let Some(part) = (offset % PER_ROW).checked_sub(FIRST_BUTTON_OF_ROW) else {
                return;
            };
            let index = offset / PER_ROW * BUTTONS_OF_ROW + part;
            let Some(action) =
                HOSTS.with_borrow(|state| state.as_ref()?.actions.get(index).cloned().flatten())
            else {
                return;
            };
            Some(action)
        }
    };
    let Some(action) = action else {
        // SAFETY: the window of this thread.
        unsafe { DestroyWindow(window) };
        return;
    };
    let Some(shared) =
        HOSTS.with_borrow(|state| state.as_ref().map(|state| Arc::clone(&state.shared)))
    else {
        return;
    };
    super::work(shared, move |seams| actions::perform(&action, seams));
}

/// The control `id` is in the second colour of the look: the address, the
/// state of a host and the last use of its sign-in.
fn is_secondary(id: usize) -> bool {
    id.checked_sub(FIRST_ROW)
        .is_some_and(|offset| matches!(offset % PER_ROW, 1..=3))
}

/// The window class of the hosts window, registered once.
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
            lpfnWndProc: Some(hosts_procedure),
            hInstance: instance,
            hCursor: cursor,
            hIcon: large,
            hIconSm: small,
            lpszClassName: class_name.as_ptr(),
            ..WNDCLASSEXW::default()
        };
        // SAFETY: the class is filled in, and its strings live for the call.
        if unsafe { RegisterClassExW(&class) } == 0 {
            warn!(error = %io::Error::last_os_error(), "the class of the hosts window");
        }
    });
}

/// The window procedure of the hosts window. What it does not handle, the
/// procedure of a dialog does: the background, the colours, the buttons.
unsafe extern "system" fn hosts_procedure(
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
        // A change of the look: the dialog takes it, then the buttons of
        // the rows.
        WM_SETTINGCHANGE | WM_SYSCOLORCHANGE | WM_THEMECHANGED => {
            // SAFETY: the arguments are those that Windows gave.
            let result = unsafe { dialog_procedure(window, message, wparam, lparam) };
            theme_rows(window);
            return result;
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
