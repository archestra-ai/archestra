//! The help of a line of the menu: a tooltip that shows when the pointer,
//! or the selection of the keyboard, rests on the line ([`model::help`]).
//!
//! A popup menu of Windows has no tooltips of its own. The menu tells its
//! owner which line is selected (`WM_MENUSELECT`); after the time that a
//! tooltip of Windows waits, a tooltip control shows the text under that
//! line, in the look of the person's choice. It goes when the selection
//! moves, and with the menu.
//!
//! `comctl32.dll` is loaded here, at run time, so that a command in a
//! terminal never loads it. With no tooltip control the menu is as it was.
//!
//! [`model::help`]: crate::tray::model::help

use std::cell::RefCell;

use windows_sys::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromPoint,
};
use windows_sys::Win32::System::LibraryLoader::{
    GetModuleHandleW, LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW,
};
use windows_sys::Win32::UI::Controls::{
    TOOLTIPS_CLASSW, TTF_ABSOLUTE, TTF_TRACK, TTM_ADDTOOLW, TTM_SETMAXTIPWIDTH, TTM_TRACKACTIVATE,
    TTM_TRACKPOSITION, TTS_ALWAYSTIP, TTS_NOPREFIX, TTTOOLINFOW,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CW_USEDEFAULT, CreateWindowExW, DestroyWindow, GetMenuItemCount, GetMenuItemID,
    GetMenuItemRect, GetWindowRect, HMENU, HWND_TOPMOST, KillTimer, MF_POPUP, MF_SYSMENU,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SendMessageW, SetTimer, SetWindowPos, WS_EX_TOPMOST,
    WS_POPUP,
};

use super::theme;
use crate::bridge::win32::wide;
use crate::tray::look;

/// The timer of the tooltip, among the timers of the window of the tray
/// icon.
const TIMER_ID: usize = 0x7170;
/// How long the selection rests on a line before its tooltip shows: the
/// time that a tooltip of Windows waits.
const WAIT_MS: u32 = 500;
/// The widest tooltip at 100%: a longer text takes more lines.
const WIDTH: u32 = 320;
/// The space between the line and its tooltip, at 100%.
const GAP: u32 = 4;

/// The tooltips of the menu that is open.
struct Tips {
    owner: HWND,
    tip: HWND,
    dpi: u32,
    /// The id of a line with a help text. Each is a tool of the tooltip
    /// control, with this id.
    ids: Vec<u32>,
    /// The texts of the lines, by their ids, as [`begin`] got them.
    texts: Vec<(u32, String)>,
    /// The line that the selection rests on, and where it is on the
    /// screen.
    waiting: Option<(u32, RECT)>,
    /// The line whose tooltip shows.
    shown: Option<u32>,
}

thread_local! {
    static TIPS: RefCell<Option<Tips>> = const { RefCell::new(None) };
}

/// Makes the tooltips of a menu that opens now: `texts` has the id of each
/// line with a help text. `owner` is the window that the menu tells its
/// selection. With no text, or no tooltip control, there are none. The
/// same texts again, for a menu whose lines changed while it is open, leave
/// the tooltips as they are.
pub(super) fn begin(owner: HWND, texts: &[(u32, String)], dpi: u32) {
    let same = TIPS.with_borrow(|tips| {
        tips.as_ref()
            .is_some_and(|tips| tips.owner == owner && tips.dpi == dpi && tips.texts == texts)
    });
    if same {
        return;
    }
    end();
    if texts.is_empty() {
        return;
    }
    let library = wide("comctl32.dll");
    // SAFETY: the name is NUL-terminated; the library stays loaded. Null
    // when it is not there: the class is then not there either.
    unsafe {
        LoadLibraryExW(
            library.as_ptr(),
            std::ptr::null_mut(),
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    };
    // SAFETY: the class is the tooltip control's; the owner is a window of
    // ours. Null: no tooltip control.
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
            owner,
            std::ptr::null_mut(),
            GetModuleHandleW(std::ptr::null()),
            std::ptr::null(),
        )
    };
    if tip.is_null() {
        return;
    }
    theme::control(tip, theme::current().is_dark());
    let width = (WIDTH * dpi / look::BASE_DPI) as LPARAM;
    // SAFETY: a tooltip control of ours. Each tool copies its text.
    unsafe {
        SendMessageW(tip, TTM_SETMAXTIPWIDTH, 0, width);
        for (id, text) in texts {
            let mut text = wide(text);
            let tool = TTTOOLINFOW {
                lpszText: text.as_mut_ptr(),
                ..tool(owner, *id)
            };
            SendMessageW(tip, TTM_ADDTOOLW, 0, &raw const tool as LPARAM);
        }
    }
    TIPS.set(Some(Tips {
        owner,
        tip,
        dpi,
        ids: texts.iter().map(|(id, _)| *id).collect(),
        texts: texts.to_vec(),
        waiting: None,
        shown: None,
    }));
}

/// The tool of the line `id`: the tooltip goes where it is told to, and
/// follows no pointer.
fn tool(owner: HWND, id: u32) -> TTTOOLINFOW {
    TTTOOLINFOW {
        cbSize: size_of::<TTTOOLINFOW>() as u32,
        uFlags: TTF_TRACK | TTF_ABSOLUTE,
        hwnd: owner,
        uId: id as usize,
        ..TTTOOLINFOW::default()
    }
}

/// `WM_MENUSELECT`: the selection of the menu moved. The tooltip that shows
/// goes; a line with a help text gets its own after the wait.
pub(super) fn selected(wparam: WPARAM, lparam: LPARAM) {
    let item = (wparam & 0xffff) as u32;
    let flags = ((wparam >> 16) & 0xffff) as u32;
    let menu = lparam as HMENU;
    hide();
    // The menu closed (all the flags, and no menu), or the line opens a
    // submenu: `item` is then a place, not an id.
    if menu.is_null() || flags == 0xffff || flags & (MF_POPUP | MF_SYSMENU) != 0 {
        return;
    }
    let Some(owner) = TIPS.with_borrow(|tips| {
        tips.as_ref()
            .filter(|tips| tips.ids.contains(&item))
            .map(|tips| tips.owner)
    }) else {
        return;
    };
    let Some(rect) = rect_of(menu, item) else {
        return;
    };
    TIPS.with_borrow_mut(|tips| {
        if let Some(tips) = tips {
            tips.waiting = Some((item, rect));
        }
    });
    // SAFETY: the window is ours; no timer procedure: WM_TIMER comes to it.
    unsafe { SetTimer(owner, TIMER_ID, WAIT_MS, None) };
}

/// Where the line `id` of `menu` is on the screen.
fn rect_of(menu: HMENU, id: u32) -> Option<RECT> {
    // SAFETY: the menu is the one that Windows named, open now; the
    // rectangle is valid for the call. A null window: the menu is a popup
    // menu, and the rectangle is in the coordinates of the screen.
    unsafe {
        let place = (0..GetMenuItemCount(menu)).find(|place| GetMenuItemID(menu, *place) == id)?;
        let mut rect = RECT::default();
        (GetMenuItemRect(std::ptr::null_mut(), menu, place as u32, &mut rect) != 0).then_some(rect)
    }
}

/// `WM_TIMER`: `true` when it is the timer of the tooltip, which then shows
/// under the line that the selection rests on, or over it where the screen
/// ends.
pub(super) fn timer(wparam: WPARAM) -> bool {
    if wparam != TIMER_ID {
        return false;
    }
    let waiting = TIPS.with_borrow_mut(|tips| {
        let tips = tips.as_mut()?;
        // SAFETY: a timer of a window of ours.
        unsafe { KillTimer(tips.owner, TIMER_ID) };
        let (id, rect) = tips.waiting.take()?;
        tips.shown = Some(id);
        Some((tips.owner, tips.tip, tips.dpi, id, rect))
    });
    let Some((owner, tip, dpi, id, rect)) = waiting else {
        return true;
    };
    let gap = (GAP * dpi / look::BASE_DPI) as i32;
    let tool = tool(owner, id);
    let place = |x: i32, y: i32| ((y & 0xffff) << 16 | (x & 0xffff)) as LPARAM;
    // SAFETY: a tooltip control of ours and one of its tools; the
    // structures are valid for the calls. The control is over the menu,
    // and takes no focus from it.
    unsafe {
        SendMessageW(
            tip,
            TTM_TRACKPOSITION,
            0,
            place(rect.left, rect.bottom + gap),
        );
        SendMessageW(tip, TTM_TRACKACTIVATE, 1, &raw const tool as LPARAM);
        // Its size is known now: it stays on the screen of the line.
        let mut shown = RECT::default();
        let mut screen = MONITORINFO {
            cbSize: size_of::<MONITORINFO>() as u32,
            ..MONITORINFO::default()
        };
        let corner = POINT {
            x: rect.left,
            y: rect.top,
        };
        if GetWindowRect(tip, &mut shown) != 0
            && GetMonitorInfoW(
                MonitorFromPoint(corner, MONITOR_DEFAULTTONEAREST),
                &mut screen,
            ) != 0
        {
            let (width, height) = (shown.right - shown.left, shown.bottom - shown.top);
            let work = screen.rcWork;
            let x = rect.left.min(work.right - width).max(work.left);
            let y = if rect.bottom + gap + height > work.bottom {
                rect.top - gap - height
            } else {
                rect.bottom + gap
            };
            if (x, y) != (shown.left, shown.top) {
                SendMessageW(tip, TTM_TRACKPOSITION, 0, place(x, y));
            }
        }
        SetWindowPos(
            tip,
            HWND_TOPMOST,
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        );
    }
    true
}

/// The tooltip that shows goes, and none waits.
fn hide() {
    let shown = TIPS.with_borrow_mut(|tips| {
        let tips = tips.as_mut()?;
        // SAFETY: a timer of a window of ours; none is no error.
        unsafe { KillTimer(tips.owner, TIMER_ID) };
        tips.waiting = None;
        tips.shown.take().map(|id| (tips.owner, tips.tip, id))
    });
    if let Some((owner, tip, id)) = shown {
        let tool = tool(owner, id);
        // SAFETY: a tooltip control of ours and one of its tools.
        unsafe { SendMessageW(tip, TTM_TRACKACTIVATE, 0, &raw const tool as LPARAM) };
    }
}

/// The menu closed: its tooltips go with it.
pub(super) fn end() {
    hide();
    if let Some(tips) = TIPS.take() {
        // SAFETY: a window of ours, on its thread.
        unsafe { DestroyWindow(tips.tip) };
    }
}
