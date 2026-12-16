//! The console on Windows: `CONIN$` for keys and `CONOUT$` for the screen,
//! whatever the standard input and output are. Line input, echo and the
//! Ctrl-C signal are off, and escape sequences are on. The modes come back
//! on every way out: [`Tty::close`], the drop of the value, a panic, and
//! Ctrl-Break or a closing window.
//!
//! A console that cannot show escape sequences gets no screen: the check
//! then prints its lines, as it does without a person at the terminal.

use std::io;
use std::os::windows::io::{AsRawHandle, HandleOrInvalid, OwnedHandle};
use std::sync::{Mutex, Once, PoisonError};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    FALSE, GENERIC_READ, GENERIC_WRITE, HANDLE, TRUE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::Storage::FileSystem::{
    CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows_sys::Win32::System::Console::{
    CONSOLE_SCREEN_BUFFER_INFO, ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT,
    ENABLE_PROCESSED_OUTPUT, ENABLE_VIRTUAL_TERMINAL_INPUT, ENABLE_VIRTUAL_TERMINAL_PROCESSING,
    ENABLE_WRAP_AT_EOL_OUTPUT, FlushConsoleInputBuffer, GetConsoleMode, GetConsoleScreenBufferInfo,
    INPUT_RECORD, KEY_EVENT, LEFT_ALT_PRESSED, LEFT_CTRL_PRESSED, RIGHT_ALT_PRESSED,
    RIGHT_CTRL_PRESSED, ReadConsoleInputW, SetConsoleCtrlHandler, SetConsoleMode, WriteConsoleW,
};
use windows_sys::Win32::System::Threading::{INFINITE, WaitForSingleObject};
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    VK_CAPITAL, VK_CONTROL, VK_DOWN, VK_END, VK_ESCAPE, VK_HOME, VK_LCONTROL, VK_LMENU, VK_LSHIFT,
    VK_LWIN, VK_MENU, VK_NEXT, VK_NUMLOCK, VK_PRIOR, VK_RCONTROL, VK_RMENU, VK_RSHIFT, VK_RWIN,
    VK_SCROLL, VK_SHIFT, VK_UP,
};

use super::flow::{Key, Terminal};
use super::render::{ENTER_SCREEN as ENTER, LEAVE_SCREEN as LEAVE};
use crate::bridge::win32::wide;

/// At most this many UTF-16 units go to the console in one write.
const WRITE_CHUNK: usize = 8192;
/// Keys that type nothing by themselves: pressed alone, they are no key
/// for the screen.
const MODIFIERS: [u16; 14] = [
    VK_SHIFT,
    VK_CONTROL,
    VK_MENU,
    VK_LSHIFT,
    VK_RSHIFT,
    VK_LCONTROL,
    VK_RCONTROL,
    VK_LMENU,
    VK_RMENU,
    VK_LWIN,
    VK_RWIN,
    VK_CAPITAL,
    VK_NUMLOCK,
    VK_SCROLL,
];

/// The modes to restore if the program panics or is stopped while the
/// screen is up.
static SAVED: Mutex<Option<Saved>> = Mutex::new(None);

pub struct Tty {
    input: OwnedHandle,
    output: OwnedHandle,
    saved: Saved,
    open: bool,
}

/// The console modes as the screen found them, with the handles they
/// belong to. The handles are kept as numbers so that the hooks can reach
/// them from any thread. They stay open for as long as the hooks can see
/// them: [`Tty::restore`] takes them out first.
#[derive(Debug, Clone, Copy)]
struct Saved {
    input: usize,
    output: usize,
    input_mode: u32,
    output_mode: u32,
}

impl Saved {
    fn input(&self) -> HANDLE {
        self.input as HANDLE
    }

    fn output(&self) -> HANDLE {
        self.output as HANDLE
    }

    /// Back to the normal screen, then the modes as they were.
    fn put_back(&self) {
        write_console(self.output(), LEAVE);
        set_mode(self.input(), self.input_mode);
        set_mode(self.output(), self.output_mode);
    }
}

impl Tty {
    /// The console in the screen's modes, on the alternate screen. None:
    /// there is no console, or it cannot show escape sequences, or its
    /// modes cannot be set.
    pub fn open() -> Option<Self> {
        let input = open_console("CONIN$")?;
        let output = open_console("CONOUT$")?;
        let saved = Saved {
            input: input.as_raw_handle() as usize,
            output: output.as_raw_handle() as usize,
            input_mode: mode_of(input.as_raw_handle())?,
            output_mode: mode_of(output.as_raw_handle())?,
        };
        // Escape sequences draw the screen. Line wrap is off, as on the
        // alternate screen of a Unix terminal.
        let drawing =
            (saved.output_mode | ENABLE_PROCESSED_OUTPUT | ENABLE_VIRTUAL_TERMINAL_PROCESSING)
                & !ENABLE_WRAP_AT_EOL_OUTPUT;
        if !set_mode(saved.output(), drawing) {
            return None;
        }
        // Keys one at a time, as key events, without echo. Ctrl-C arrives
        // as a key: the screen reads it as Space.
        let keys = saved.input_mode
            & !(ENABLE_LINE_INPUT
                | ENABLE_ECHO_INPUT
                | ENABLE_PROCESSED_INPUT
                | ENABLE_VIRTUAL_TERMINAL_INPUT);
        install_hooks();
        *SAVED.lock().unwrap_or_else(PoisonError::into_inner) = Some(saved);
        let mut tty = Self {
            input,
            output,
            saved,
            open: true,
        };
        if !set_mode(saved.input(), keys) {
            // The drop puts the output mode back.
            return None;
        }
        tty.write(ENTER);
        Some(tty)
    }

    /// Back to the normal screen and modes, then `lines` there.
    pub fn close(mut self, lines: &[String]) {
        self.restore();
        let mut text = String::new();
        for line in lines {
            text.push_str(line);
            text.push_str("\r\n");
        }
        write_console(self.output.as_raw_handle(), text.as_bytes());
    }

    fn restore(&mut self) {
        if !std::mem::replace(&mut self.open, false) {
            return;
        }
        *SAVED.lock().unwrap_or_else(PoisonError::into_inner) = None;
        self.saved.put_back();
    }

    /// Waits up to `deadline` (forever: None) for an input event.
    fn ready(&self, deadline: Option<Instant>) -> io::Result<bool> {
        let milliseconds = deadline.map_or(INFINITE, |deadline| {
            let left = deadline.saturating_duration_since(Instant::now());
            // Rounded up, so that a wait never ends early and spins.
            u32::try_from(left.as_micros().div_ceil(1000)).unwrap_or(INFINITE - 1)
        });
        // SAFETY: the handle is the open console input.
        match unsafe { WaitForSingleObject(self.input.as_raw_handle(), milliseconds) } {
            WAIT_OBJECT_0 => Ok(true),
            WAIT_TIMEOUT => Ok(false),
            _ => Err(io::Error::last_os_error()),
        }
    }

    /// The next input event: a key press, a key release, a mouse move, a
    /// change of focus or size.
    fn event(&mut self) -> io::Result<INPUT_RECORD> {
        let mut record = INPUT_RECORD::default();
        let mut count = 0u32;
        // SAFETY: the handle is the open console input, and the record and
        // the count are valid places for one event and its count.
        let read =
            unsafe { ReadConsoleInputW(self.input.as_raw_handle(), &mut record, 1, &mut count) };
        if read == FALSE {
            return Err(io::Error::last_os_error());
        }
        if count == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        Ok(record)
    }
}

impl Terminal for Tty {
    fn read_key(&mut self, timeout: Option<Duration>) -> io::Result<Option<Key>> {
        let deadline = timeout.map(|timeout| Instant::now() + timeout);
        loop {
            if !self.ready(deadline)? {
                return Ok(None);
            }
            if let Some(key) = key_of(&self.event()?) {
                return Ok(Some(key));
            }
            // Not a key: wait on for the time that is left.
            if deadline.is_some_and(|deadline| Instant::now() >= deadline) {
                return Ok(None);
            }
        }
    }

    fn drop_typed_ahead(&mut self) {
        // SAFETY: the handle is the open console input.
        unsafe { FlushConsoleInputBuffer(self.input.as_raw_handle()) };
    }

    fn write(&mut self, bytes: &[u8]) {
        write_console(self.output.as_raw_handle(), bytes);
    }

    fn size(&self) -> (usize, usize) {
        let mut info = CONSOLE_SCREEN_BUFFER_INFO::default();
        // SAFETY: the handle is the open console output, and `info` is a
        // valid place for the answer.
        let answered =
            unsafe { GetConsoleScreenBufferInfo(self.output.as_raw_handle(), &mut info) } != FALSE;
        let window = info.srWindow;
        let rows = usize::try_from(i32::from(window.Bottom) - i32::from(window.Top) + 1);
        let columns = usize::try_from(i32::from(window.Right) - i32::from(window.Left) + 1);
        match (answered, rows, columns) {
            (true, Ok(rows), Ok(columns)) if rows > 0 && columns > 0 => (rows, columns),
            _ => (24, 80),
        }
    }
}

impl Drop for Tty {
    fn drop(&mut self) {
        self.restore();
    }
}

/// The key of one input event. None: the event is no key press (a key
/// release, the mouse, focus or size), or the key types nothing by itself
/// (Shift, Ctrl, Alt, the Windows keys and the lock keys).
fn key_of(record: &INPUT_RECORD) -> Option<Key> {
    if u32::from(record.EventType) != KEY_EVENT {
        return None;
    }
    // SAFETY: the event is a key event, so its key fields are the ones set.
    let event = unsafe { record.Event.KeyEvent };
    if event.bKeyDown == FALSE {
        return None;
    }
    // SAFETY: both fields of the union are plain numbers; the `W` function
    // sets the UTF-16 one.
    let unit = unsafe { event.uChar.UnicodeChar };
    if unit == 0 {
        return match event.wVirtualKeyCode {
            // Some consoles report Esc without its character.
            VK_ESCAPE => Some(Key::Esc),
            VK_UP => Some(Key::Up),
            VK_DOWN => Some(Key::Down),
            VK_PRIOR => Some(Key::PageUp),
            VK_NEXT => Some(Key::PageDown),
            VK_HOME => Some(Key::Home),
            VK_END => Some(Key::End),
            code if MODIFIERS.contains(&code) => None,
            // Another arrow or a function key.
            _ => Some(Key::Other),
        };
    }
    // The second half of a character outside the basic plane: its first
    // half was the key.
    if (0xdc00..=0xdfff).contains(&unit) {
        return None;
    }
    let state = event.dwControlKeyState;
    let alt = state & (LEFT_ALT_PRESSED | RIGHT_ALT_PRESSED) != 0;
    let ctrl = state & (LEFT_CTRL_PRESSED | RIGHT_CTRL_PRESSED) != 0;
    // Alt with a key is no answer, as on a Unix terminal. AltGr is Ctrl
    // with Alt, and types a character of its own.
    if alt && !ctrl {
        return Some(Key::Other);
    }
    // The first half of a character outside the basic plane is no `char`:
    // it is some other key.
    Some(match char::from_u32(u32::from(unit)) {
        Some(' ') => Key::Space,
        Some('\u{3}') => Key::Interrupt,
        Some('\r' | '\n') => Key::Enter,
        Some('\u{1b}') => Key::Esc,
        Some('a' | 'A') => Key::A,
        Some('d' | 'D') => Key::D,
        Some('n' | 'N') => Key::N,
        Some('p' | 'P') => Key::P,
        Some('q' | 'Q') => Key::Q,
        Some('y' | 'Y') => Key::Y,
        Some('\t') => Key::Tab,
        Some('\u{8}' | '\u{7f}') => Key::Backspace,
        Some(character) if !character.is_control() => Key::Char(character),
        _ => Key::Other,
    })
}

/// `CONIN$` or `CONOUT$`: the console of this program.
fn open_console(name: &str) -> Option<OwnedHandle> {
    let name = wide(name);
    // SAFETY: the name is NUL-terminated UTF-16 and the other arguments
    // are plain values. CreateFileW returns a new handle, or
    // INVALID_HANDLE_VALUE when it fails.
    let handle = unsafe {
        HandleOrInvalid::from_raw_handle(CreateFileW(
            name.as_ptr(),
            GENERIC_READ | GENERIC_WRITE,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        ))
    };
    OwnedHandle::try_from(handle).ok()
}

/// The mode of a console handle. None: the handle is no console.
fn mode_of(handle: HANDLE) -> Option<u32> {
    let mut mode = 0u32;
    // SAFETY: `mode` is a valid place for the answer; a handle that is no
    // console makes the call fail.
    (unsafe { GetConsoleMode(handle, &mut mode) } != FALSE).then_some(mode)
}

fn set_mode(handle: HANDLE, mode: u32) -> bool {
    // SAFETY: plain values; a handle that is no console makes the call fail.
    unsafe { SetConsoleMode(handle, mode) != FALSE }
}

/// Writes UTF-8 text to the console as UTF-16, so that the console's code
/// page cannot change a character.
fn write_console(output: HANDLE, bytes: &[u8]) {
    let text: Vec<u16> = String::from_utf8_lossy(bytes).encode_utf16().collect();
    let mut rest = text.as_slice();
    while !rest.is_empty() {
        let mut length = rest.len().min(WRITE_CHUNK);
        // A character in two halves stays in one write.
        if length < rest.len() && (0xd800..=0xdbff).contains(&rest[length - 1]) {
            length -= 1;
        }
        let mut written = 0u32;
        // SAFETY: the first `length` units of `rest` are valid to read, and
        // `written` is a valid place for the count.
        let done = unsafe {
            WriteConsoleW(
                output,
                rest.as_ptr(),
                u32::try_from(length).unwrap_or(u32::MAX),
                &mut written,
                std::ptr::null(),
            )
        };
        if done == FALSE || written == 0 {
            return;
        }
        rest = rest.get(written as usize..).unwrap_or_default();
    }
}

/// A panic, Ctrl-Break or a closing window while the screen is up leaves
/// the console as it was found.
fn install_hooks() {
    static INSTALLED: Once = Once::new();
    INSTALLED.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            put_back_saved();
            previous(info);
        }));
        // SAFETY: the handler is a function that lives as long as the
        // program.
        unsafe { SetConsoleCtrlHandler(Some(on_control), TRUE) };
    });
}

/// Ctrl-Break and a closing window still end the program: the modes go
/// back first, then the next handler ends it as before.
unsafe extern "system" fn on_control(_kind: u32) -> windows_sys::core::BOOL {
    put_back_saved();
    FALSE
}

fn put_back_saved() {
    let saved = SAVED.lock().unwrap_or_else(PoisonError::into_inner).take();
    if let Some(saved) = saved {
        saved.put_back();
    }
}

#[cfg(test)]
mod tests {
    use windows_sys::Win32::System::Console::{
        FOCUS_EVENT, INPUT_RECORD_0, KEY_EVENT_RECORD, KEY_EVENT_RECORD_0,
    };
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::VK_F1;

    use super::*;

    fn key(code: u16, unit: u16, state: u32, down: bool) -> INPUT_RECORD {
        INPUT_RECORD {
            EventType: KEY_EVENT as u16,
            Event: INPUT_RECORD_0 {
                KeyEvent: KEY_EVENT_RECORD {
                    bKeyDown: if down { TRUE } else { FALSE },
                    wRepeatCount: 1,
                    wVirtualKeyCode: code,
                    wVirtualScanCode: 0,
                    uChar: KEY_EVENT_RECORD_0 { UnicodeChar: unit },
                    dwControlKeyState: state,
                },
            },
        }
    }

    fn press(code: u16, unit: u16) -> Option<Key> {
        key_of(&key(code, unit, 0, true))
    }

    #[test]
    fn reads_the_keys_the_screen_answers_to() {
        assert_eq!(press(0x20, u16::from(b' ')), Some(Key::Space));
        // Ctrl-C with the signal off.
        assert_eq!(
            key_of(&key(0x43, 0x03, LEFT_CTRL_PRESSED, true)),
            Some(Key::Interrupt)
        );
        assert_eq!(press(0x0d, u16::from(b'\r')), Some(Key::Enter));
        assert_eq!(press(VK_ESCAPE, 0x1b), Some(Key::Esc));
        assert_eq!(press(VK_ESCAPE, 0), Some(Key::Esc));
        assert_eq!(press(0x44, u16::from(b'd')), Some(Key::D));
        assert_eq!(press(0x44, u16::from(b'D')), Some(Key::D));
        assert_eq!(press(0x4e, u16::from(b'n')), Some(Key::N));
        assert_eq!(press(0x59, u16::from(b'Y')), Some(Key::Y));
        assert_eq!(press(0x51, u16::from(b'q')), Some(Key::Q));
        // Another character is typed into a text field.
        assert_eq!(press(0x5a, u16::from(b'z')), Some(Key::Char('z')));
        assert_eq!(press(VK_UP, 0), Some(Key::Up));
        assert_eq!(press(VK_NEXT, 0), Some(Key::PageDown));
        assert_eq!(press(VK_F1, 0), Some(Key::Other));
    }

    #[test]
    fn hears_no_key_in_a_release_a_modifier_or_another_event() {
        assert_eq!(key_of(&key(0x20, u16::from(b' '), 0, false)), None);
        // Shift before a capital Y is not an answer of its own.
        assert_eq!(press(VK_SHIFT, 0), None);
        assert_eq!(press(VK_LMENU, 0), None);
        assert_eq!(press(VK_CAPITAL, 0), None);
        let focus = INPUT_RECORD {
            EventType: FOCUS_EVENT as u16,
            ..Default::default()
        };
        assert_eq!(key_of(&focus), None);
        // A character outside the basic plane is one key.
        assert_eq!(press(0, 0xd83d), Some(Key::Other));
        assert_eq!(press(0, 0xde00), None);
    }

    #[test]
    fn alt_with_a_key_is_no_answer() {
        assert_eq!(
            key_of(&key(0x44, u16::from(b'd'), LEFT_ALT_PRESSED, true)),
            Some(Key::Other)
        );
        assert_eq!(
            key_of(&key(0x59, u16::from(b'y'), RIGHT_ALT_PRESSED, true)),
            Some(Key::Other)
        );
    }
}
