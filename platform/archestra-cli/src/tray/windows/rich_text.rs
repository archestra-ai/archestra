//! A read-only box of text with colours: the RichEdit control of Windows
//! (`Msftedit.dll`), for the preview of a session in the review window and
//! its full view, where the words of the search stand out. The full view
//! also goes through the marked words and finds others in it.
//!
//! `windows-sys` has no bindings of RichEdit: the few messages and the
//! record of a format that this uses are here, as `richedit.h` has them.

use std::sync::OnceLock;

use windows_sys::Win32::Foundation::{COLORREF, HWND};
use windows_sys::Win32::System::LibraryLoader::{LOAD_LIBRARY_SEARCH_SYSTEM32, LoadLibraryExW};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    SB_TOP, SendMessageW, WM_SETREDRAW, WM_SETTEXT, WM_USER, WM_VSCROLL,
};

use crate::bridge::win32::wide;
use crate::sessions::Look;

/// The class of the control, from `Msftedit.dll`.
pub(super) const CLASS: &str = "RICHEDIT50W";

const EM_EXGETSEL: u32 = WM_USER + 52;
const EM_EXSETSEL: u32 = WM_USER + 55;
const EM_GETTEXTLENGTHEX: u32 = WM_USER + 95;
const EM_FINDTEXTEXW: u32 = WM_USER + 124;
/// Scrolls the caret, the start of the selection, into view.
const EM_SCROLLCARET: u32 = 0x00B7;
/// Finds toward the end; without it, toward the start.
const FR_DOWN: usize = 0x0000_0001;
const GTL_PRECISE: u32 = 2;
const GTL_NUMCHARS: u32 = 8;
/// UTF-16, as `GETTEXTLENGTHEX` names it.
const CODEPAGE_UTF16: u32 = 1200;
const EM_SETBKGNDCOLOR: u32 = WM_USER + 67;
const EM_SETCHARFORMAT: u32 = WM_USER + 68;
const SCF_SELECTION: usize = 0x0001;
const SCF_ALL: usize = 0x0004;
const CFM_BOLD: u32 = 0x0000_0001;
const CFM_ITALIC: u32 = 0x0000_0002;
const CFM_BACKCOLOR: u32 = 0x0400_0000;
const CFM_COLOR: u32 = 0x4000_0000;
const CFE_BOLD: u32 = 0x0000_0001;
const CFE_ITALIC: u32 = 0x0000_0002;
/// No colour of its own behind the text: the background of the box.
const CFE_AUTOBACKCOLOR: u32 = 0x0400_0000;

/// `CHARRANGE`.
#[repr(C)]
struct CharRange {
    min: i32,
    max: i32,
}

/// `FINDTEXTEXW`.
#[repr(C)]
struct FindTextEx {
    range: CharRange,
    text: *const u16,
    found: CharRange,
}

/// `GETTEXTLENGTHEX`.
#[repr(C)]
struct TextLength {
    flags: u32,
    codepage: u32,
}

/// `CHARFORMAT2W`.
#[repr(C)]
struct CharFormat2 {
    size: u32,
    mask: u32,
    effects: u32,
    height: i32,
    offset: i32,
    text_colour: COLORREF,
    char_set: u8,
    pitch_and_family: u8,
    face_name: [u16; 32],
    weight: u16,
    spacing: i16,
    back_colour: COLORREF,
    lcid: u32,
    reserved: u32,
    style: i16,
    kerning: u16,
    underline_type: u8,
    animation: u8,
    rev_author: u8,
    underline_colour: u8,
}

impl CharFormat2 {
    fn new(mask: u32, effects: u32) -> Self {
        Self {
            size: size_of::<Self>() as u32,
            mask,
            effects,
            height: 0,
            offset: 0,
            text_colour: 0,
            char_set: 0,
            pitch_and_family: 0,
            face_name: [0; 32],
            weight: 0,
            spacing: 0,
            back_colour: 0,
            lcid: 0,
            reserved: 0,
            style: 0,
            kerning: 0,
            underline_type: 0,
            animation: 0,
            rev_author: 0,
            underline_colour: 0,
        }
    }
}

/// The colours of the box.
pub(super) struct Colours {
    pub background: COLORREF,
    pub text: COLORREF,
    pub secondary: COLORREF,
}

/// The colours of a word of the search: dark text on yellow, in either
/// look, so that it stands out from everything else of the window.
const MARK_BACK: COLORREF = rgb(255, 214, 10);
const MARK_TEXT: COLORREF = rgb(0, 0, 0);

const fn rgb(red: u8, green: u8, blue: u8) -> COLORREF {
    red as u32 | (green as u32) << 8 | (blue as u32) << 16
}

/// Loads the control once; `false` when Windows has it not.
pub(super) fn load() -> bool {
    static LOADED: OnceLock<bool> = OnceLock::new();
    *LOADED.get_or_init(|| {
        let name = wide("Msftedit.dll");
        // SAFETY: a NUL-terminated name; only the system folder is searched.
        let module = unsafe {
            LoadLibraryExW(
                name.as_ptr(),
                std::ptr::null_mut(),
                LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        };
        !module.is_null()
    })
}

/// Shows `parts` in the box from its top, each as its look says. The
/// ranges of the marked words in it, as the box counts its characters.
pub(super) fn show(control: HWND, parts: &[(String, Look)], colours: &Colours) -> Vec<(i32, i32)> {
    if control.is_null() {
        return Vec::new();
    }
    // The text, with a paragraph as "\r", which RichEdit counts as one
    // character: the ranges below count UTF-16 units as it does.
    let mut text: Vec<u16> = Vec::new();
    let mut ranges: Vec<(i32, i32, Look)> = Vec::new();
    for (part, look) in parts {
        let start = text.len() as i32;
        text.extend(
            part.replace("\r\n", "\r")
                .replace('\n', "\r")
                .encode_utf16(),
        );
        ranges.push((start, text.len() as i32, *look));
    }
    let marks = ranges
        .iter()
        .filter(|(_, _, look)| *look == Look::Mark)
        .map(|(start, end, _)| (*start, *end))
        .collect();
    text.push(0);
    // SAFETY: a control of ours; the text and the records live for each
    // call, which copies them.
    unsafe {
        SendMessageW(control, WM_SETREDRAW, 0, 0);
        SendMessageW(control, EM_SETBKGNDCOLOR, 0, colours.background as isize);
        let mut all = CharFormat2::new(
            CFM_COLOR | CFM_BACKCOLOR | CFM_BOLD | CFM_ITALIC,
            CFE_AUTOBACKCOLOR,
        );
        all.text_colour = colours.text;
        SendMessageW(
            control,
            EM_SETCHARFORMAT,
            SCF_ALL,
            (&raw const all) as isize,
        );
        SendMessageW(control, WM_SETTEXT, 0, text.as_ptr() as isize);
        for (start, end, look) in ranges {
            let format = match look {
                Look::Text => continue,
                Look::Label => {
                    let mut format = CharFormat2::new(CFM_BOLD | CFM_COLOR, CFE_BOLD);
                    format.text_colour = colours.text;
                    format
                }
                Look::Note => {
                    let mut format = CharFormat2::new(CFM_ITALIC | CFM_COLOR, CFE_ITALIC);
                    format.text_colour = colours.secondary;
                    format
                }
                Look::Mark => {
                    // Not bold: bold is wider, and the yellow would run
                    // into the next character.
                    let mut format = CharFormat2::new(CFM_COLOR | CFM_BACKCOLOR, 0);
                    format.text_colour = MARK_TEXT;
                    format.back_colour = MARK_BACK;
                    format
                }
            };
            let range = CharRange {
                min: start,
                max: end,
            };
            SendMessageW(control, EM_EXSETSEL, 0, (&raw const range) as isize);
            SendMessageW(
                control,
                EM_SETCHARFORMAT,
                SCF_SELECTION,
                (&raw const format) as isize,
            );
        }
        let top = CharRange { min: 0, max: 0 };
        SendMessageW(control, EM_EXSETSEL, 0, (&raw const top) as isize);
        SendMessageW(control, WM_VSCROLL, SB_TOP as usize, 0);
        SendMessageW(control, WM_SETREDRAW, 1, 0);
        windows_sys::Win32::Graphics::Gdi::InvalidateRect(control, std::ptr::null(), 1);
    }
    marks
}

/// Selects the characters from `start` to `end` and scrolls them into view.
pub(super) fn select(control: HWND, start: i32, end: i32) {
    let range = CharRange {
        min: start,
        max: end,
    };
    // SAFETY: a control of ours; the range lives for the call.
    unsafe {
        SendMessageW(control, EM_EXSETSEL, 0, (&raw const range) as isize);
        SendMessageW(control, EM_SCROLLCARET, 0, 0);
    }
}

/// The selection: where it starts and ends.
pub(super) fn selection(control: HWND) -> (i32, i32) {
    let mut range = CharRange { min: 0, max: 0 };
    // SAFETY: a control of ours; the range lives for the call, which fills
    // it in.
    unsafe { SendMessageW(control, EM_EXGETSEL, 0, (&raw mut range) as isize) };
    (range.min, range.max)
}

/// How many characters the box has, as it counts them.
pub(super) fn length(control: HWND) -> i32 {
    let length = TextLength {
        flags: GTL_PRECISE | GTL_NUMCHARS,
        codepage: CODEPAGE_UTF16,
    };
    // SAFETY: a control of ours; the record lives for the call.
    let count =
        unsafe { SendMessageW(control, EM_GETTEXTLENGTHEX, (&raw const length) as usize, 0) };
    i32::try_from(count).unwrap_or(0).max(0)
}

/// Where `words` are next, case aside: from `from` toward the end
/// (`forward`) or the start, then around from the other end. `None`: they
/// are not in the text.
pub(super) fn find(control: HWND, words: &str, from: i32, forward: bool) -> Option<(i32, i32)> {
    let words = wide(words);
    if words.len() <= 1 {
        return None;
    }
    let once = |start: i32| {
        let mut find = FindTextEx {
            range: CharRange {
                min: start,
                max: if forward { -1 } else { 0 },
            },
            text: words.as_ptr(),
            found: CharRange { min: 0, max: 0 },
        };
        let flags = if forward { FR_DOWN } else { 0 };
        // SAFETY: a control of ours; the record and its NUL-terminated
        // words live for the call, which fills in where it found them.
        let at = unsafe { SendMessageW(control, EM_FINDTEXTEXW, flags, (&raw mut find) as isize) };
        (at >= 0).then_some((find.found.min, find.found.max))
    };
    once(from).or_else(|| once(around(forward, length(control))))
}

/// Where a find starts again once it reached an end of the text.
fn around(forward: bool, length: i32) -> i32 {
    if forward { 0 } else { length }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_format_record_has_the_size_of_richedit_h() {
        assert_eq!(size_of::<CharFormat2>(), 116);
        assert_eq!(size_of::<CharRange>(), 8);
        assert_eq!(rgb(1, 2, 3), 0x0003_0201);
        assert_eq!(size_of::<TextLength>(), 8);
        assert_eq!(size_of::<FindTextEx>(), 8 + size_of::<usize>() + 8);
    }

    #[test]
    fn a_find_that_reached_an_end_starts_at_the_other() {
        assert_eq!(around(true, 120), 0);
        assert_eq!(around(false, 120), 120);
    }
}
