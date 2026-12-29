//! Reads the API key for `rooms connect` from standard input. In a terminal
//! the person types or pastes it and presses Enter, and the terminal shows a
//! `*` for each character. From a pipe or a file it is the first line.

use std::io::{self, BufRead, IsTerminal, Read, Write};

/// The longest input read for a key, in bytes.
const INPUT_MAX: u64 = 4096;

const BACKSPACE: u8 = 0x08;
const DELETE: u8 = 0x7f;
const CTRL_C: u8 = 0x03;
const CTRL_D: u8 = 0x04;
const CTRL_U: u8 = 0x15;

/// The key as given, not yet trimmed or checked.
pub fn read() -> io::Result<String> {
    let stdin = io::stdin();
    if !stdin.is_terminal() {
        let mut line = String::new();
        stdin.lock().take(INPUT_MAX).read_line(&mut line)?;
        return Ok(line);
    }
    let mut screen = io::stderr();
    write!(screen, "Archestra API key, then Enter: ")?;
    screen.flush()?;
    let _keys = terminal::KeyByKey::start()?;
    masked(stdin.lock().take(INPUT_MAX), screen)
}

/// Reads one line key by key and writes a `*` for each character. The
/// terminal gives every key as it is pressed and shows nothing by itself.
fn masked(mut input: impl Read, mut screen: impl Write) -> io::Result<String> {
    let mut key: Vec<u8> = Vec::new();
    let mut pressed = [0u8; 256];
    'line: loop {
        let count = input.read(&mut pressed)?;
        if count == 0 {
            break;
        }
        for &byte in &pressed[..count] {
            match byte {
                b'\r' | b'\n' => break 'line,
                CTRL_D if !key.is_empty() => break 'line,
                CTRL_C | CTRL_D => {
                    writeln!(screen)?;
                    return Err(io::Error::new(
                        io::ErrorKind::Interrupted,
                        "no API key was given",
                    ));
                }
                BACKSPACE | DELETE => {
                    if remove_last_character(&mut key) {
                        write!(screen, "\u{8} \u{8}")?;
                    }
                }
                CTRL_U => {
                    while remove_last_character(&mut key) {
                        write!(screen, "\u{8} \u{8}")?;
                    }
                }
                byte if byte.is_ascii_control() => {}
                byte => {
                    key.push(byte);
                    // One `*` for a character, not for each of its bytes.
                    if !is_continuation(byte) {
                        write!(screen, "*")?;
                    }
                }
            }
        }
        screen.flush()?;
    }
    writeln!(screen)?;
    Ok(String::from_utf8_lossy(&key).into_owned())
}

fn is_continuation(byte: u8) -> bool {
    byte & 0b1100_0000 == 0b1000_0000
}

fn remove_last_character(key: &mut Vec<u8>) -> bool {
    while let Some(byte) = key.pop() {
        if !is_continuation(byte) {
            return true;
        }
    }
    false
}

#[cfg(unix)]
mod terminal {
    use std::io;

    use rustix::termios::{
        LocalModes, OptionalActions, SpecialCodeIndex, Termios, tcgetattr, tcsetattr,
    };

    /// While it lives, the terminal gives each key as it is pressed, shows
    /// none, and gives Ctrl-C as a key: the program then puts the terminal
    /// back before it ends.
    pub struct KeyByKey {
        before: Termios,
    }

    impl KeyByKey {
        pub fn start() -> io::Result<Self> {
            let stdin = io::stdin();
            let before = tcgetattr(&stdin)?;
            let mut now = before.clone();
            now.local_modes
                .remove(LocalModes::ICANON | LocalModes::ECHO | LocalModes::ISIG);
            now.special_codes[SpecialCodeIndex::VMIN] = 1;
            now.special_codes[SpecialCodeIndex::VTIME] = 0;
            tcsetattr(&stdin, OptionalActions::Flush, &now)?;
            Ok(Self { before })
        }
    }

    impl Drop for KeyByKey {
        fn drop(&mut self) {
            let _ = tcsetattr(io::stdin(), OptionalActions::Flush, &self.before);
        }
    }
}

#[cfg(windows)]
mod terminal {
    use std::io;

    use windows_sys::Win32::Foundation::HANDLE;
    use windows_sys::Win32::System::Console::{
        ENABLE_ECHO_INPUT, ENABLE_LINE_INPUT, ENABLE_PROCESSED_INPUT, GetConsoleMode, GetStdHandle,
        STD_INPUT_HANDLE, SetConsoleMode,
    };

    /// While it lives, the console gives each key as it is pressed, shows
    /// none, and gives Ctrl-C as a key: the program then puts the console
    /// back before it ends.
    pub struct KeyByKey {
        console: HANDLE,
        before: u32,
    }

    impl KeyByKey {
        pub fn start() -> io::Result<Self> {
            // SAFETY: both calls only read the console of this process, and
            // `before` is a valid place for the mode.
            let (console, before) = unsafe {
                let console = GetStdHandle(STD_INPUT_HANDLE);
                let mut before = 0;
                if GetConsoleMode(console, &mut before) == 0 {
                    return Err(io::Error::last_os_error());
                }
                (console, before)
            };
            let now = before & !(ENABLE_ECHO_INPUT | ENABLE_LINE_INPUT | ENABLE_PROCESSED_INPUT);
            // SAFETY: the handle is the console that gave its mode above.
            if unsafe { SetConsoleMode(console, now) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Self { console, before })
        }
    }

    impl Drop for KeyByKey {
        fn drop(&mut self) {
            // SAFETY: the handle is the console whose mode `start` changed.
            unsafe { SetConsoleMode(self.console, self.before) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn typed(keys: &[u8]) -> (io::Result<String>, String) {
        let mut screen = Vec::new();
        let key = masked(keys, &mut screen);
        (key, String::from_utf8(screen).expect("text"))
    }

    #[test]
    fn enter_ends_the_key_and_the_screen_shows_only_stars() {
        let (key, screen) = typed(b"arch_abc\nrest");

        assert_eq!(key.expect("key"), "arch_abc");
        assert_eq!(screen, "********\n");
    }

    #[test]
    fn backspace_removes_the_last_character() {
        let (key, screen) = typed(b"abx\x7fc\r");

        assert_eq!(key.expect("key"), "abc");
        assert_eq!(screen, "***\u{8} \u{8}*\n");
    }

    #[test]
    fn ctrl_c_gives_no_key() {
        let (key, _) = typed(b"arch_abc\x03");

        assert_eq!(key.expect_err("stopped").kind(), io::ErrorKind::Interrupted);
    }
}
