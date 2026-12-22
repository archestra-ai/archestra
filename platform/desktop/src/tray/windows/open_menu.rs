//! The menu while it is open: it follows the state.
//!
//! `TrackPopupMenu` keeps the menu open in a loop of its own, which still
//! hands the messages of the window to it: the timer, and the message of a
//! worker whose run changed. Each one reads the state again. A menu of the
//! same lines in the same places is changed where it is, and drawn again: a
//! submenu that is open stays open, and the line under the pointer stays
//! selected. An open menu cannot change its size: a menu of other lines (a
//! line more, a line less), or with a text wider than the menu has room for,
//! closes and opens again at the same point.
//!
//! A click on a switch or on a host ([`stays_open`]) leaves the menu open.
//! A menu of Windows ends at a click on any line, so while it is open a
//! filter of the thread's messages (`WH_MSGFILTER`, which the loop of a
//! menu calls with `MSGF_MENU`) takes the press and the release of the
//! button on such a line before the menu sees them, and the press of Enter
//! while one is selected. A switch then turns where it is, and the run of
//! the line starts. While that run is in work, the line of a host has no
//! action: the filter takes a click on it all the same, and the menu stays
//! open. Such a line has a mark of its own in the menu ([`keep_last`]).
//!
//! [`stays_open`]: crate::tray::model::stays_open

use std::cell::RefCell;

use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, POINT, SIZE, TRUE, WPARAM};
use windows_sys::Win32::Graphics::Gdi::{
    CreateFontIndirectW, DeleteObject, GetDC, GetTextExtentPoint32W, HDC, HFONT, InvalidateRect,
    ReleaseDC, SelectObject,
};
use windows_sys::Win32::System::Threading::GetCurrentThreadId;
use windows_sys::Win32::UI::HiDpi::SystemParametersInfoForDpi;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_RETURN;
use windows_sys::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, CheckMenuItem, DestroyMenu, EndMenu, EnumThreadWindows, GetClassNameW,
    GetMenuItemCount, GetMenuItemID, GetMenuItemInfoW, GetMenuState, HHOOK, HMENU, MENUITEMINFOW,
    MF_BYPOSITION, MF_CHECKED, MF_POPUP, MF_UNCHECKED, MFS_DISABLED, MFS_GRAYED, MFS_HILITE,
    MFT_SEPARATOR, MIIM_BITMAP, MIIM_DATA, MIIM_FTYPE, MIIM_ID, MIIM_STATE, MIIM_STRING,
    MIIM_SUBMENU, MSG, MSGF_MENU, MenuItemFromPoint, NONCLIENTMETRICSW, SPI_GETNONCLIENTMETRICS,
    SetMenuItemInfoW, SetWindowsHookExW, UnhookWindowsHookEx, WH_MSGFILTER, WM_KEYDOWN,
    WM_LBUTTONDOWN, WM_LBUTTONUP, WM_RBUTTONDOWN, WM_RBUTTONUP,
};

use super::menu_icons::MenuIcons;
use crate::tray::model::{self, Action, Entry};

/// The class of the windows of a popup menu.
const MENU_CLASS: &str = "#32768";

/// The mark of a line that leaves the menu open, in the data of its item
/// (`dwItemData`): the menu itself keeps it with the line.
const KEPT: usize = 1;

/// The menu that is open.
struct Open {
    menu: HMENU,
    /// The window that owns it.
    owner: HWND,
    point: POINT,
    /// The lines that it shows.
    entries: Vec<Entry>,
    /// What its ids do: the id of a line is its place here, plus 1.
    actions: Vec<Action>,
    /// The bitmaps of its lines. A change puts new ones on the lines; the
    /// ones before stay until the menu is gone, as `DestroyMenu` leaves
    /// them.
    icons: Vec<MenuIcons>,
    /// The lines changed in a way that the open menu cannot show: it opens
    /// again at the same point.
    reopen: bool,
    /// The menu, or the submenu, where the selection is, and the line that
    /// is selected in it (`WM_MENUSELECT`): an id, or a place for a line
    /// that opens a submenu.
    selected: Option<(HMENU, u32, bool)>,
    /// The line that leaves the menu open and that the button was pressed
    /// on: its menu and its place.
    pressed: Option<(HMENU, i32)>,
    /// The filter of the messages of the menu, until it closes.
    hook: HHOOK,
}

thread_local! {
    static OPEN: RefCell<Option<Open>> = const { RefCell::new(None) };
}

/// How an open menu ended.
pub(super) enum Closed {
    /// The person picked the line of this action, in the menu that opened
    /// at this point.
    Picked(Action, POINT),
    /// Its lines changed: it opens again at this point.
    Reopen(POINT),
    /// The person closed it.
    Nothing,
}

/// The menu `menu` of `entries`, which `owner` owns, opens at `point`.
pub(super) fn opened(
    menu: HMENU,
    owner: HWND,
    point: POINT,
    entries: Vec<Entry>,
    actions: Vec<Action>,
    icons: MenuIcons,
) {
    // SAFETY: a filter of this thread's messages, with no module: the
    // procedure is in this program. `closed` removes it.
    let hook = unsafe {
        SetWindowsHookExW(
            WH_MSGFILTER,
            Some(filter),
            std::ptr::null_mut(),
            GetCurrentThreadId(),
        )
    };
    OPEN.set(Some(Open {
        menu,
        owner,
        point,
        entries,
        actions,
        icons: vec![icons],
        reopen: false,
        selected: None,
        pressed: None,
        hook,
    }));
}

/// The menu closed: `picked` is what `TrackPopupMenu` gave, 0 for no line.
/// It destroys the menu, and then the bitmaps of its lines.
pub(super) fn closed(picked: i32) -> Closed {
    let Some(open) = OPEN.take() else {
        return Closed::Nothing;
    };
    if !open.hook.is_null() {
        // SAFETY: the filter that `opened` set.
        unsafe { UnhookWindowsHookEx(open.hook) };
    }
    // SAFETY: the menu is ours, and closed. It destroys its submenus.
    unsafe { DestroyMenu(open.menu) };
    let action = usize::try_from(picked)
        .ok()
        .and_then(|id| id.checked_sub(1))
        .and_then(|index| open.actions.get(index).cloned());
    match action {
        Some(action) => Closed::Picked(action, open.point),
        None if open.reopen => Closed::Reopen(open.point),
        None => Closed::Nothing,
    }
}

/// `WM_MENUSELECT`: the selection of the open menu moved.
pub(super) fn selected(wparam: WPARAM, lparam: LPARAM) {
    let item = (wparam & 0xffff) as u32;
    let flags = ((wparam >> 16) & 0xffff) as u32;
    let menu = lparam as HMENU;
    OPEN.with_borrow_mut(|open| {
        if let Some(open) = open {
            // All the flags and no menu: the menu closed.
            open.selected =
                (!menu.is_null() && flags != 0xffff).then_some((menu, item, flags & MF_POPUP != 0));
        }
    });
}

/// The point where the open menu opened. `None`: no menu is open.
pub(super) fn point() -> Option<POINT> {
    OPEN.with_borrow(|open| open.as_ref().map(|open| open.point))
}

/// The state gives the open menu these `entries`, with the menu `fresh`
/// built from them, its `actions` and its `icons`, at the scale `dpi`.
/// `Some`: the lines changed in place, with the help texts of the ids.
/// `None`: no change, or the menu closes to open again.
pub(super) fn change(
    entries: Vec<Entry>,
    dpi: u32,
    build: impl FnOnce(&[Entry]) -> Option<(HMENU, Vec<Action>, MenuIcons)>,
) -> Option<Vec<Action>> {
    let menu = OPEN.with_borrow(|open| {
        open.as_ref()
            .filter(|open| open.entries != entries && !open.reopen)
            .map(|open| open.menu)
    })?;
    let (fresh, actions, icons) = build(&entries)?;
    let kept = Measure::at(dpi).is_some_and(|measure| fits(menu, fresh, &measure));
    // Every line took its new bitmap: the bitmaps of before are no longer
    // on any line.
    let replaced = kept && copy_lines(fresh, menu);
    // SAFETY: a menu of ours that is not shown. The open menu does not use
    // its submenus: only their texts, states and bitmaps were copied.
    unsafe { DestroyMenu(fresh) };
    OPEN.with_borrow_mut(|open| {
        let open = open.as_mut()?;
        if kept {
            open.entries = entries;
            open.actions = actions.clone();
            if replaced {
                // Drops the bitmaps of before, which no line shows.
                open.icons = vec![icons];
            } else {
                // A line that did not change may still show one of them.
                open.icons.push(icons);
            }
        } else {
            open.reopen = true;
        }
        Some(())
    })?;
    if kept {
        redraw();
        Some(actions)
    } else {
        // SAFETY: plain call: the menu of this thread closes, and
        // `TrackPopupMenu` gives 0.
        unsafe { EndMenu() };
        None
    }
}

/// The filter of the messages of the thread: the loop of the open menu
/// calls it with `MSGF_MENU` before it handles a message. Not 0: the menu
/// does not see the message.
unsafe extern "system" fn filter(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == MSGF_MENU as i32 && lparam != 0 {
        // SAFETY: with `MSGF_MENU`, `lparam` is the message, valid for the
        // call.
        let message = unsafe { &*(lparam as *const MSG) };
        if take(message) {
            return 1;
        }
    }
    // SAFETY: the next filter, with what this one got.
    unsafe { CallNextHookEx(std::ptr::null_mut(), code, wparam, lparam) }
}

/// The message is a click on a line that leaves the open menu open: the
/// press of the button on it, its release there, or Enter while it is
/// selected. `true`: the menu does not see it.
fn take(message: &MSG) -> bool {
    match message.message {
        WM_LBUTTONDOWN | WM_RBUTTONDOWN => {
            let at = kept_at(message.pt);
            OPEN.with_borrow_mut(|open| {
                if let Some(open) = open {
                    open.pressed = at;
                }
            });
            at.is_some()
        }
        WM_LBUTTONUP | WM_RBUTTONUP => {
            let pressed = OPEN.with_borrow_mut(|open| open.as_mut()?.pressed.take());
            // A press that ends on another line is the menu's, and so is a
            // release with no press on such a line.
            match pressed {
                Some(pressed) if kept_at(message.pt) == Some(pressed) => {
                    click(pressed);
                    true
                }
                _ => false,
            }
        }
        WM_KEYDOWN if message.wParam == usize::from(VK_RETURN) => match selected_kept() {
            Some(at) => {
                click(at);
                true
            }
            None => false,
        },
        _ => false,
    }
}

/// The line under `point` that leaves the menu open, in the menu where the
/// selection is: its menu and its place.
fn kept_at(point: POINT) -> Option<(HMENU, i32)> {
    let (menu, _, _) = OPEN.with_borrow(|open| open.as_ref()?.selected)?;
    // SAFETY: a null window: the menu is a popup menu, open now, and the
    // point is in the coordinates of the screen.
    let place = unsafe { MenuItemFromPoint(std::ptr::null_mut(), menu, point) };
    (place >= 0 && kept(menu, place).is_some()).then_some((menu, place))
}

/// The line that leaves the menu open and that the selection rests on.
fn selected_kept() -> Option<(HMENU, i32)> {
    let (menu, id, submenu) = OPEN.with_borrow(|open| open.as_ref()?.selected)?;
    if submenu {
        return None;
    }
    // SAFETY: plain calls on the menu that Windows named, open now.
    let place = (0..unsafe { GetMenuItemCount(menu) })
        .find(|place| unsafe { GetMenuItemID(menu, *place) } == id)?;
    kept(menu, place).map(|_| (menu, place))
}

/// What a click on a line that leaves the menu open does.
#[derive(Debug, PartialEq, Eq)]
enum Kept {
    /// Its run starts.
    Runs(Action),
    /// Nothing: a run is in work, and the line has no action.
    Waits,
}

/// Marks the last line of `menu` as one that leaves the menu open
/// ([`crate::tray::model::stays_open`]).
pub(super) fn keep_last(menu: HMENU) {
    let item = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_DATA,
        dwItemData: KEPT,
        ..MENUITEMINFOW::default()
    };
    // SAFETY: the menu is valid; the structure is valid for the call, with
    // its size set.
    unsafe {
        let last = GetMenuItemCount(menu) - 1;
        if last >= 0 {
            SetMenuItemInfoW(menu, last as u32, TRUE, &item);
        }
    }
}

/// The line at `place` of `menu`, when a click on it now leaves the menu
/// open: a switch or a host. Not a greyed line: the menu takes no click on
/// one, and stays open by itself.
fn kept(menu: HMENU, place: i32) -> Option<Kept> {
    let mut item = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_DATA | MIIM_STATE | MIIM_ID,
        ..MENUITEMINFOW::default()
    };
    // SAFETY: the menu is open now; the structure is valid for the call,
    // with its size set, and has no text buffer.
    if unsafe { GetMenuItemInfoW(menu, place as u32, TRUE, &mut item) } == 0 {
        return None;
    }
    let greyed = item.fState & (MFS_GRAYED | MFS_DISABLED) != 0;
    kept_line(item.dwItemData == KEPT, greyed, item.wID, |index| {
        OPEN.with_borrow(|open| open.as_ref()?.actions.get(index).cloned())
    })
}

/// What a click does on a line that has the mark of the lines that leave
/// the menu open (`marked`), is `greyed` or not, and has the id `id`.
/// `action_at` gives the action at a place of the actions of the menu: the
/// id of a line with an action is that place, plus 1. `None`: the click is
/// the menu's.
fn kept_line(
    marked: bool,
    greyed: bool,
    id: u32,
    action_at: impl FnOnce(usize) -> Option<Action>,
) -> Option<Kept> {
    if !marked || greyed {
        return None;
    }
    let action = (id as usize).checked_sub(1).and_then(action_at);
    Some(action.map_or(Kept::Waits, Kept::Runs))
}

/// The click on the line at `place` of `menu`, which leaves the menu open:
/// the lines first follow the state as it is now (a run that ended a
/// moment ago changed the action of this one), then the run of the line
/// starts. The check mark of a switch turns at once; the line of a host
/// shows its run as the menu follows the state.
fn click((menu, place): (HMENU, i32)) {
    let Some(owner) = OPEN.with_borrow(|open| open.as_ref().map(|open| open.owner)) else {
        return;
    };
    super::menu_changed(owner);
    let Some(Kept::Runs(action)) = kept(menu, place) else {
        return;
    };
    if action.turns_mark() {
        // SAFETY: plain calls on a menu that is open now.
        unsafe {
            let on = GetMenuState(menu, place as u32, MF_BYPOSITION) & MF_CHECKED != 0;
            let mark = if on { MF_UNCHECKED } else { MF_CHECKED };
            CheckMenuItem(menu, place as u32, MF_BYPOSITION | mark);
        }
        redraw();
    }
    super::turned(action);
}

/// The kind of each line of a menu: a separator, a submenu, another line.
fn shape_of(menu: HMENU, index: i32) -> Option<(bool, HMENU)> {
    let mut item = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_FTYPE | MIIM_SUBMENU,
        ..MENUITEMINFOW::default()
    };
    // SAFETY: the menu is valid; the structure is valid for the call, with
    // its size set, and has no text buffer.
    let found = unsafe { GetMenuItemInfoW(menu, index as u32, TRUE, &mut item) };
    (found != 0).then_some((item.fType & MFT_SEPARATOR != 0, item.hSubMenu))
}

/// The open menu `open` can show the lines of `fresh` where it is: the
/// same lines in the same places, their submenus included, and no text
/// wider than its column of the open menu has room for. It then takes the
/// texts, states and bitmaps of `fresh`.
fn fits(open: HMENU, fresh: HMENU, measure: &Measure) -> bool {
    // SAFETY: plain calls on valid menus.
    let count = unsafe { GetMenuItemCount(open) };
    if count < 0 || count != unsafe { GetMenuItemCount(fresh) } {
        return false;
    }
    let same = (0..count).all(
        |index| match (shape_of(open, index), shape_of(fresh, index)) {
            (Some((separator, submenu)), Some((fresh_separator, fresh_submenu))) => {
                separator == fresh_separator
                    && submenu.is_null() == fresh_submenu.is_null()
                    && (submenu.is_null() || fits(submenu, fresh_submenu, measure))
            }
            _ => false,
        },
    );
    if !same {
        return false;
    }
    // The menu is as wide as its widest label plus its widest text after a
    // tab: each new text must fit in those two columns. The spaces that
    // keep room after a text ([`Measure::padded`]) are room of the open
    // menu, and need none in the new one: such a text may be a pixel or
    // two wider with them than the line that it stands for.
    let (label, after) = measure.columns(open, count, false);
    let (fresh_label, fresh_after) = measure.columns(fresh, count, true);
    fresh_label <= label && fresh_after <= after
}

/// A text of a line as the menu draws it: `&&` is one `&` there
/// (`menu_text` writes it so). A text is measured as it is drawn, or the
/// room of a label with an `&` counts one character too many.
fn drawn(text: &[u16]) -> Vec<u16> {
    let ampersand = u16::from(b'&');
    let mut drawn = Vec::with_capacity(text.len());
    let mut characters = text.iter().copied().peekable();
    while let Some(character) = characters.next() {
        if character == ampersand && characters.peek() == Some(&ampersand) {
            characters.next();
        }
        drawn.push(character);
    }
    drawn
}

/// The place of the last line of `menu`.
pub(super) fn last(menu: HMENU) -> i32 {
    // SAFETY: plain call on a valid menu.
    unsafe { GetMenuItemCount(menu) - 1 }
}

/// Gives the line at `index` of `menu` the text `text`.
pub(super) fn set_text(menu: HMENU, index: i32, text: &str) {
    let mut text: Vec<u16> = text.encode_utf16().chain([0]).collect();
    let item = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_STRING,
        dwTypeData: text.as_mut_ptr(),
        ..MENUITEMINFOW::default()
    };
    // SAFETY: the menu is valid; the structure holds the text, which ends
    // with a zero and lives for the call (the menu copies it).
    unsafe { SetMenuItemInfoW(menu, index as u32, TRUE, &item) };
}

/// The text of a line. `None`: a line with no text, or no line.
fn text_of(menu: HMENU, index: i32) -> Option<Vec<u16>> {
    let mut item = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_STRING,
        ..MENUITEMINFOW::default()
    };
    // SAFETY: the menu is valid; the structure is valid for the call, with
    // its size set and no text buffer: it gets the length of the text.
    if unsafe { GetMenuItemInfoW(menu, index as u32, TRUE, &mut item) } == 0 || item.cch == 0 {
        return None;
    }
    let mut text = vec![0u16; item.cch as usize + 1];
    item.dwTypeData = text.as_mut_ptr();
    item.cch = text.len() as u32;
    // SAFETY: as above, with a buffer of `cch` characters.
    if unsafe { GetMenuItemInfoW(menu, index as u32, TRUE, &mut item) } == 0 {
        return None;
    }
    text.truncate(item.cch as usize);
    Some(text)
}

/// Measures the texts of lines in the font of menus, at a scale.
pub(super) struct Measure {
    context: HDC,
    font: HFONT,
    before: *mut core::ffi::c_void,
}

impl Measure {
    /// The font of menus at the scale `dpi`. `None`: it cannot be read.
    pub(super) fn at(dpi: u32) -> Option<Self> {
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
            return None;
        }
        // SAFETY: a font of the metrics, deleted in `drop`; the screen's
        // device context, given back in `drop`.
        unsafe {
            let font = CreateFontIndirectW(&metrics.lfMenuFont);
            if font.is_null() {
                return None;
            }
            let context = GetDC(std::ptr::null_mut());
            let before = SelectObject(context, font);
            Some(Self {
                context,
                font,
                before,
            })
        }
    }

    fn width(&self, text: &[u16]) -> i32 {
        let mut size = SIZE::default();
        // SAFETY: the context holds the font; the text is valid for its
        // length.
        unsafe { GetTextExtentPoint32W(self.context, text.as_ptr(), text.len() as i32, &mut size) };
        size.cx
    }

    /// How wide `text` is.
    fn of(&self, text: &str) -> f64 {
        let text: Vec<u16> = text.encode_utf16().collect();
        f64::from(self.width(&text))
    }

    /// `text` with spaces after it until it is as wide as `room`
    /// ([`model::padding`]): the line keeps the room of that text in the
    /// menu.
    pub(super) fn padded(&self, text: &str, room: &str) -> String {
        let spaces = model::padding(text, room, |text| self.of(text));
        format!("{text}{}", " ".repeat(spaces))
    }

    /// `label` with as much of `detail` as fits at the right end of
    /// `room`, the width of the labels of its menu ([`model::spaced`]).
    pub(super) fn spaced(&self, label: &str, detail: &str, room: i32) -> String {
        model::spaced(label, detail, f64::from(room), |text| self.of(text))
    }

    /// As much of `label` as fits in `room` ([`model::cut`]). With room
    /// for none of it, the whole label: a line says what it does.
    pub(super) fn cut(&self, label: &str, room: i32) -> String {
        model::cut(label, |part| self.of(part) <= f64::from(room))
            .unwrap_or_else(|| label.to_owned())
    }

    /// How wide the widest label of the lines of `menu` is.
    pub(super) fn labels(&self, menu: HMENU) -> i32 {
        // SAFETY: plain call on a valid menu.
        let count = unsafe { GetMenuItemCount(menu) };
        self.columns(menu, count, false).0
    }

    /// The widest label of the `count` lines of `menu`, and the widest text
    /// after a tab. `shown`: of what each text shows alone, without the
    /// spaces at its end that keep room ([`Self::padded`]).
    fn columns(&self, menu: HMENU, count: i32, shown: bool) -> (i32, i32) {
        let tab = u16::from(b'\t');
        let space = u16::from(b' ');
        let width = |text: &[u16]| {
            let end = match shown {
                true => text
                    .iter()
                    .rposition(|&c| c != space)
                    .map_or(0, |at| at + 1),
                false => text.len(),
            };
            self.width(&drawn(&text[..end]))
        };
        (0..count)
            .filter_map(|index| text_of(menu, index))
            .fold((0, 0), |(label, after), text| {
                let (left, right) = match text.iter().position(|&c| c == tab) {
                    Some(at) => (&text[..at], &text[at + 1..]),
                    None => (&text[..], &text[..0]),
                };
                (label.max(width(left)), after.max(width(right)))
            })
    }
}

impl Drop for Measure {
    fn drop(&mut self) {
        // SAFETY: the objects that `at` made, on this thread.
        unsafe {
            SelectObject(self.context, self.before);
            ReleaseDC(std::ptr::null_mut(), self.context);
            DeleteObject(self.font);
        }
    }
}

/// Gives each line of `to` the text, the state, the id and the bitmap of
/// the line of `from` in its place, in the submenus too. A menu that fits
/// ([`fits`]). The line that the open menu selects stays
/// selected. `true`: every line changed.
fn copy_lines(from: HMENU, to: HMENU) -> bool {
    // SAFETY: plain call on a valid menu.
    let count = unsafe { GetMenuItemCount(from) };
    let mut all = true;
    for index in 0..count.max(0) {
        let Some((separator, submenu)) = shape_of(from, index) else {
            all = false;
            continue;
        };
        if separator {
            continue;
        }
        if !submenu.is_null() {
            all &= match shape_of(to, index) {
                Some((_, to_submenu)) => copy_lines(submenu, to_submenu),
                None => false,
            };
        }
        all &= copy_line(from, to, index, submenu.is_null());
    }
    all
}

/// `true`: the line changed.
fn copy_line(from: HMENU, to: HMENU, index: i32, with_id: bool) -> bool {
    let position = index as u32;
    // The length of the text first, then the text.
    let mut item = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        // With the mark of a line that leaves the menu open.
        fMask: MIIM_STRING | MIIM_STATE | MIIM_ID | MIIM_BITMAP | MIIM_DATA,
        ..MENUITEMINFOW::default()
    };
    // SAFETY: the menu is valid; the structure is valid for the call, with
    // its size set and no text buffer: it gets the length of the text.
    if unsafe { GetMenuItemInfoW(from, position, TRUE, &mut item) } == 0 {
        return false;
    }
    let mut text = vec![0u16; item.cch as usize + 1];
    item.dwTypeData = text.as_mut_ptr();
    item.cch = text.len() as u32;
    // SAFETY: as above, with a buffer of `cch` characters.
    if unsafe { GetMenuItemInfoW(from, position, TRUE, &mut item) } == 0 {
        return false;
    }
    let mut now = MENUITEMINFOW {
        cbSize: size_of::<MENUITEMINFOW>() as u32,
        fMask: MIIM_STATE,
        ..MENUITEMINFOW::default()
    };
    // SAFETY: as above, with no text buffer.
    unsafe { GetMenuItemInfoW(to, position, TRUE, &mut now) };
    item.fState = (item.fState & !MFS_HILITE) | (now.fState & MFS_HILITE);
    if !with_id {
        // The id of a line that opens a submenu is not changed.
        item.fMask &= !MIIM_ID;
    }
    // SAFETY: the menu is valid; the structure holds the text, which lives
    // for the call (the menu copies it), and a bitmap that lives until the
    // menu is gone.
    unsafe { SetMenuItemInfoW(to, position, TRUE, &item) != 0 }
}

/// Draws the windows of the open menu again, the ones of its open submenus
/// too: they show the lines as they are now.
fn redraw() {
    unsafe extern "system" fn each(window: HWND, _: LPARAM) -> i32 {
        let mut class = [0u16; 16];
        // SAFETY: the buffer is valid for its length.
        let length = unsafe { GetClassNameW(window, class.as_mut_ptr(), class.len() as i32) };
        let class = String::from_utf16_lossy(&class[..length.max(0) as usize]);
        if class == MENU_CLASS {
            // SAFETY: a window of this thread.
            unsafe { InvalidateRect(window, std::ptr::null(), TRUE) };
        }
        TRUE
    }
    // SAFETY: the callback has the signature of `WNDENUMPROC` and keeps
    // nothing.
    unsafe { EnumThreadWindows(GetCurrentThreadId(), Some(each), 0) };
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A click on a switch or on a host leaves the menu open and starts
    /// its run; one on a host during a run does nothing, and leaves it
    /// open too. Every other line is the menu's: a click on it closes the
    /// menu, or does nothing on a greyed line.
    #[test]
    fn a_marked_line_leaves_the_menu_open() {
        let actions = [
            Action::ManageHosts,
            Action::DisconnectContext {
                name: "prod".to_owned(),
            },
        ];
        let kept = |marked: bool, greyed: bool, id: u32| {
            kept_line(marked, greyed, id, |index| actions.get(index).cloned())
        };
        // The id of a line with an action is its place, plus 1.
        assert_eq!(kept(true, false, 2), Some(Kept::Runs(actions[1].clone())));
        // A host during a run: no id, or the id of a line of a state.
        assert_eq!(kept(true, false, 0), Some(Kept::Waits));
        assert_eq!(kept(true, false, 0x4000), Some(Kept::Waits));
        // A switch during a run is greyed: the menu takes no click on it.
        assert_eq!(kept(true, true, 0), None);
        // A line with no mark, whatever its action ("Try again" connects
        // the host too).
        assert_eq!(kept(false, false, 1), None);
        assert_eq!(kept(false, false, 2), None);
        assert_eq!(kept(false, false, 0), None);
    }

    #[test]
    fn a_text_is_measured_as_the_menu_draws_it() {
        fn wide(text: &str) -> Vec<u16> {
            text.encode_utf16().collect()
        }
        // `menu_text` doubles each `&`: the menu draws one.
        assert_eq!(
            drawn(&wide("Research && Development")),
            wide("Research & Development")
        );
        assert_eq!(drawn(&wide("A &&&& B")), wide("A && B"));
        assert_eq!(
            drawn(&wide("Upload sessions  68")),
            wide("Upload sessions  68")
        );
        assert_eq!(drawn(&wide("")), wide(""));
    }
}
