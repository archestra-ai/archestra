//! How another run of the program reaches the tray icon that runs: one line
//! to it, and `ok` back.
//!
//! - `archestra link` hands it a link that the OS gave;
//! - a double-click that set up the computer tells it of the setup (a
//!   tray icon of an earlier version shows a notification for it; this
//!   one shows none);
//! - `archestra uninstall` asks it to quit.
//!
//! Windows: a named pipe that takes no remote client. Its name has a random
//! part and is in `~/.archestra/tray/tray.address`, which only the user
//! reads. Other systems: the socket `~/.archestra/tray/tray.sock`, in the
//! private folder of the tray icon.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::time::Duration;

use crate::layout;

/// What the tray icon is asked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Message {
    /// An `archestra://` link to follow.
    Link(String),
    /// A setup ended. A tray icon of an earlier version shows a
    /// notification for it; this one shows none.
    SetUp,
    /// A person started the tray icon again while it runs. A tray icon of
    /// an earlier version says where it is; this one shows nothing.
    Show,
    Quit,
}

impl Message {
    fn line(&self) -> String {
        match self {
            Self::Link(link) => format!("link {link}"),
            Self::SetUp => "set-up".to_owned(),
            Self::Show => "show".to_owned(),
            Self::Quit => "quit".to_owned(),
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    fn parse(line: &str) -> Option<Self> {
        match line.trim_end_matches(['\r', '\n']) {
            "set-up" => Some(Self::SetUp),
            "show" => Some(Self::Show),
            "quit" => Some(Self::Quit),
            line => line
                .strip_prefix("link ")
                .filter(|link| !link.is_empty())
                .map(|link| Self::Link(link.to_owned())),
        }
    }
}

const REPLY: &str = "ok";
/// The longest line, in bytes: a link has at most 2048 characters.
const MAX_LINE: u64 = 16 * 1024;
/// How long a run waits for the tray icon.
const WAIT: Duration = Duration::from_secs(5);

/// Gives the tray icon that runs a message. An error: none runs, or it did
/// not take it.
pub fn send(home: &Path, message: &Message) -> io::Result<()> {
    let line = message.line();
    if line.contains(['\r', '\n']) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "a message is one line",
        ));
    }
    let mut stream = crate::local_socket::connect(&endpoint(home), WAIT)?;
    stream.write_all(format!("{line}\n").as_bytes())?;
    stream.flush()?;
    let mut reply = String::new();
    BufReader::new(stream.take(MAX_LINE)).read_line(&mut reply)?;
    if reply.trim_end() == REPLY {
        Ok(())
    } else {
        Err(io::Error::other("the tray icon did not take the message"))
    }
}

/// Reads one message from a run that connected, and answers it.
#[cfg_attr(not(windows), allow(dead_code))]
fn take(stream: &mut (impl Read + Write)) -> io::Result<Option<Message>> {
    let mut line = String::new();
    BufReader::new(Read::by_ref(stream).take(MAX_LINE)).read_line(&mut line)?;
    let message = Message::parse(&line);
    let reply = if message.is_some() { REPLY } else { "no" };
    stream.write_all(format!("{reply}\n").as_bytes())?;
    stream.flush()?;
    Ok(message)
}

/// Where the tray icon takes messages.
fn endpoint(home: &Path) -> crate::local_socket::Endpoint {
    crate::local_socket::Endpoint {
        socket: layout::tray_socket_path(home),
        address: layout::tray_address_path(home),
        pipe_prefix: r"\\.\pipe\archestra-tray-",
        foreground: true,
    }
}

/// Where the tray icon takes messages. Make it while holding the lock of
/// the tray icon: it replaces what a tray icon before it left, and waits a
/// moment for one that is ending ([`crate::local_socket::Listener::bind`]).
#[cfg_attr(not(windows), allow(dead_code))]
pub struct Listener {
    listener: crate::local_socket::Listener,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl Listener {
    pub fn bind(home: &Path) -> io::Result<Self> {
        super::instance::make_folder(&layout::tray_dir(home))?;
        Ok(Self {
            listener: crate::local_socket::Listener::bind(&endpoint(home), WAIT)?,
        })
    }

    /// Waits for the next message. A run that sends nothing that can be
    /// read is answered `no` and does not end the wait. An error: the
    /// listener takes no more connections.
    pub fn next(&mut self) -> io::Result<Message> {
        loop {
            let mut stream = self.listener.accept()?;
            match take(&mut stream) {
                Ok(Some(message)) => return Ok(message),
                Ok(None) => tracing::debug!("a run sent the tray icon no message it knows"),
                Err(error) => tracing::debug!(%error, "a run did not finish its message"),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_one_line_and_back() {
        for message in [
            Message::Link("archestra://connect?url=https%3A%2F%2Fa.example.com".to_owned()),
            Message::SetUp,
            Message::Show,
            Message::Quit,
        ] {
            assert_eq!(
                Message::parse(&format!("{}\n", message.line())),
                Some(message)
            );
        }
        assert_eq!(Message::parse("link \n"), None);
        assert_eq!(Message::parse("open the door\n"), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_running_tray_icon_takes_what_other_runs_send() {
        let home = tempfile::tempdir().expect("home");
        let mut listener = Listener::bind(home.path()).expect("bind");
        let taken = std::thread::spawn(move || {
            (0..4)
                .map(|_| listener.next().expect("a message"))
                .collect::<Vec<_>>()
        });

        // A run that sends no message it knows does not stop it.
        let mut stray =
            std::os::unix::net::UnixStream::connect(layout::tray_socket_path(home.path()))
                .expect("connect");
        stray.write_all(b"hello\n").expect("write");
        let mut reply = String::new();
        BufReader::new(stray).read_line(&mut reply).expect("reply");
        assert_eq!(reply, "no\n");

        let link = "archestra://disconnect?app=codex".to_owned();
        send(home.path(), &Message::Link(link.clone())).expect("the link");
        send(home.path(), &Message::SetUp).expect("the setup");
        send(home.path(), &Message::Show).expect("the show");
        send(home.path(), &Message::Quit).expect("the quit");
        assert_eq!(
            taken.join().expect("the listener"),
            [
                Message::Link(link),
                Message::SetUp,
                Message::Show,
                Message::Quit
            ]
        );
        assert!(
            send(home.path(), &Message::Link("a\nb".to_owned())).is_err(),
            "a link of two lines"
        );
    }

    #[test]
    fn with_no_tray_icon_a_message_goes_nowhere() {
        let home = tempfile::tempdir().expect("home");
        assert!(send(home.path(), &Message::Quit).is_err());
    }
}
