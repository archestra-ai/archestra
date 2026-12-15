//! The terminal device on Unix: `/dev/tty` with echo, line editing and
//! signals off, output processing kept. The modes come back on every way out:
//! [`Tty::close`], the drop of the value, and a panic.

use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::sync::Mutex;
use std::time::Duration;

use rustix::event::{FdSetElement, Timespec, fd_set_insert, fd_set_num_elements, select};
use rustix::termios::{
    InputModes, LocalModes, OptionalActions, QueueSelector, SpecialCodeIndex, Termios, isatty,
    tcflush, tcgetattr, tcgetwinsize, tcsetattr,
};

use super::flow::{Key, Terminal};
use super::render::{ENTER_SCREEN as ENTER, LEAVE_SCREEN as LEAVE};

/// The rest of an escape sequence arrives within this time; a lone Esc has
/// nothing after it.
const SEQUENCE_WAIT: Duration = Duration::from_millis(30);

/// The modes to restore if the program panics while the screen is up.
static SAVED: Mutex<Option<Termios>> = Mutex::new(None);

pub struct Tty {
    file: File,
    saved: Termios,
    open: bool,
}

impl Tty {
    /// The terminal in the screen's modes, on the alternate screen. None:
    /// there is no terminal device, or its modes cannot be set.
    pub fn open() -> Option<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/tty")
            .ok()?;
        if !isatty(&file) {
            return None;
        }
        let saved = tcgetattr(&file).ok()?;
        let mut modes = saved.clone();
        // Ctrl-C arrives as a key: the screen reads it as Space.
        modes
            .local_modes
            .remove(LocalModes::ICANON | LocalModes::ECHO | LocalModes::ISIG | LocalModes::IEXTEN);
        modes
            .input_modes
            .remove(InputModes::IXON | InputModes::ICRNL);
        modes.special_codes[SpecialCodeIndex::VMIN] = 1;
        modes.special_codes[SpecialCodeIndex::VTIME] = 0;
        install_panic_hook();
        *SAVED.lock().unwrap_or_else(|poison| poison.into_inner()) = Some(saved.clone());
        tcsetattr(&file, OptionalActions::Now, &modes).ok()?;
        let mut tty = Self {
            file,
            saved,
            open: true,
        };
        tty.write(ENTER);
        Some(tty)
    }

    /// Back to the normal screen and modes, then `lines` there.
    pub fn close(mut self, lines: &[String]) {
        self.restore();
        let mut text = String::new();
        for line in lines {
            text.push_str(line);
            text.push('\n');
        }
        let _ = self.file.write_all(text.as_bytes());
        let _ = self.file.flush();
    }

    fn restore(&mut self) {
        if !std::mem::replace(&mut self.open, false) {
            return;
        }
        let _ = self.file.write_all(LEAVE);
        let _ = self.file.flush();
        let _ = tcsetattr(&self.file, OptionalActions::Now, &self.saved);
        *SAVED.lock().unwrap_or_else(|poison| poison.into_inner()) = None;
    }

    /// Waits up to `timeout` (forever: None) for input.
    ///
    /// `select`, not `poll`: macOS does not poll terminal devices. Its
    /// `poll` answers `POLLNVAL` for `/dev/tty` at once, which reads as
    /// input, and the read after it then waits for a key: the screen stood
    /// still until the person pressed one.
    fn ready(&self, timeout: Option<Duration>) -> io::Result<bool> {
        let timespec = timeout.map(|timeout| {
            Timespec::try_from(timeout).unwrap_or(Timespec {
                tv_sec: 1,
                tv_nsec: 0,
            })
        });
        let fd = self.file.as_raw_fd();
        let mut fds = vec![FdSetElement::default(); fd_set_num_elements(1, fd + 1)];
        loop {
            fds.fill(FdSetElement::default());
            fd_set_insert(&mut fds, fd);
            // SAFETY: the one file descriptor in the set is the open file of
            // this value, and the set has room for it.
            match unsafe { select(fd + 1, Some(&mut fds), None, None, timespec.as_ref()) } {
                Ok(count) => return Ok(count > 0),
                Err(rustix::io::Errno::INTR) => continue,
                Err(error) => return Err(error.into()),
            }
        }
    }

    fn byte(&mut self) -> io::Result<u8> {
        let mut byte = [0u8; 1];
        loop {
            match self.file.read(&mut byte) {
                Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
                Ok(_) => return Ok(byte[0]),
                Err(error) if error.kind() == io::ErrorKind::Interrupted => {}
                Err(error) => return Err(error),
            }
        }
    }

    /// The next byte when it follows at once.
    fn next_byte(&mut self) -> io::Result<Option<u8>> {
        if self.ready(Some(SEQUENCE_WAIT))? {
            self.byte().map(Some)
        } else {
            Ok(None)
        }
    }

    /// The rest of an escape sequence, so its last byte does not read as a
    /// key: CSI (`ESC [` … final byte), SS3 (`ESC O` and one byte), or Alt
    /// with a key. Returns whether anything followed the Esc.
    fn skip_sequence(&mut self) -> io::Result<bool> {
        match self.next_byte()? {
            None => Ok(false),
            Some(b'[') => {
                while let Some(byte) = self.next_byte()? {
                    if (0x40..=0x7e).contains(&byte) {
                        break;
                    }
                }
                Ok(true)
            }
            Some(b'O') => {
                self.next_byte()?;
                Ok(true)
            }
            Some(_) => Ok(true),
        }
    }
}

impl Terminal for Tty {
    fn read_key(&mut self, timeout: Option<Duration>) -> io::Result<Option<Key>> {
        if !self.ready(timeout)? {
            return Ok(None);
        }
        let key = match self.byte()? {
            b' ' | 0x03 => Key::Space,
            b'\r' | b'\n' => Key::Enter,
            b'd' | b'D' => Key::D,
            b'n' | b'N' => Key::N,
            b'y' | b'Y' => Key::Y,
            0x1b => {
                if self.skip_sequence()? {
                    Key::Other
                } else {
                    Key::Esc
                }
            }
            lead @ 0xc0..=0xff => {
                // The rest of a UTF-8 character.
                let more = lead.leading_ones().saturating_sub(1);
                for _ in 0..more {
                    self.next_byte()?;
                }
                Key::Other
            }
            _ => Key::Other,
        };
        Ok(Some(key))
    }

    fn drop_typed_ahead(&mut self) {
        let _ = tcflush(&self.file, QueueSelector::IFlush);
    }

    fn write(&mut self, bytes: &[u8]) {
        let _ = self.file.write_all(bytes);
        let _ = self.file.flush();
    }

    fn size(&self) -> (usize, usize) {
        match tcgetwinsize(&self.file) {
            Ok(size) if size.ws_row > 0 && size.ws_col > 0 => {
                (usize::from(size.ws_row), usize::from(size.ws_col))
            }
            _ => (24, 80),
        }
    }
}

impl Drop for Tty {
    fn drop(&mut self) {
        self.restore();
    }
}

/// A panic while the screen is up leaves the terminal as it was found.
fn install_panic_hook() {
    static INSTALLED: std::sync::Once = std::sync::Once::new();
    INSTALLED.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let saved = SAVED
                .lock()
                .unwrap_or_else(|poison| poison.into_inner())
                .take();
            if let Some(saved) = saved
                && let Ok(mut tty) = OpenOptions::new().write(true).open("/dev/tty")
            {
                let _ = tty.write_all(LEAVE);
                let _ = tcsetattr(&tty, OptionalActions::Now, &saved);
            }
            previous(info);
        }));
    });
}
