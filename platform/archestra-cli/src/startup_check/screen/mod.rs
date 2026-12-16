//! The interactive startup check on the terminal device: today's startup
//! screen, drawn by the program. Nothing goes to stdout or stderr: stdout
//! carries the answer to the shell function.

mod flow;
mod render;
#[cfg(test)]
mod tests;
#[cfg(unix)]
mod tty_unix;
#[cfg(windows)]
mod tty_windows;

use std::time::{Duration, Instant};

use tokio::task::JoinHandle;

pub(crate) use self::flow::{Key, Terminal};
pub(crate) use self::render::{Palette, Renderer};
#[cfg(unix)]
pub(crate) use self::tty_unix::Tty;
#[cfg(windows)]
pub(crate) use self::tty_windows::Tty;
use super::health::{self, Health};
use super::{Connection, Screen, ScreenEnd, ScreenView};

/// The screen on the terminal device. On a computer without one it is not
/// shown, and the check prints its lines on stderr instead. So is a Windows
/// console that cannot show escape sequences.
pub struct TerminalScreen;

impl Screen for TerminalScreen {
    fn show(&mut self, view: ScreenView<'_>, connection: &mut dyn Connection) -> Option<ScreenEnd> {
        if view.resources.is_empty() {
            return None;
        }
        let url = view.health_url.clone()?;
        show_on_terminal(&view, url, connection)
    }
}

fn show_on_terminal(
    view: &ScreenView<'_>,
    url: reqwest::Url,
    connection: &mut dyn Connection,
) -> Option<ScreenEnd> {
    let mut terminal = CheckKeys(Tty::open()?);
    let mut clock = SystemClock::new();
    let mut probe = HealthProbe {
        runtime: view.runtime,
        client: view.client.clone(),
        url,
        task: None,
    };
    let end = flow::Flow::new(
        &mut terminal,
        &mut clock,
        &mut probe,
        connection,
        view.descriptor,
        view.resources.clone(),
        render::Palette::from_env(),
    )
    .run();
    terminal
        .0
        .close(&flow::closing_lines(view.descriptor, &end));
    Some(end)
}

/// The terminal as the startup check reads it: Ctrl-C is Space, the key
/// that starts the app now.
struct CheckKeys(Tty);

impl Terminal for CheckKeys {
    fn read_key(&mut self, timeout: Option<Duration>) -> std::io::Result<Option<Key>> {
        Ok(self.0.read_key(timeout)?.map(|key| match key {
            Key::Interrupt => Key::Space,
            key => key,
        }))
    }

    fn drop_typed_ahead(&mut self) {
        self.0.drop_typed_ahead();
    }

    fn write(&mut self, bytes: &[u8]) {
        self.0.write(bytes);
    }

    fn size(&self) -> (usize, usize) {
        self.0.size()
    }
}

/// Time since the screen opened, from the monotonic clock.
struct SystemClock {
    opened: Instant,
}

impl SystemClock {
    fn new() -> Self {
        Self {
            opened: Instant::now(),
        }
    }
}

impl flow::Clock for SystemClock {
    fn now(&self) -> Duration {
        self.opened.elapsed()
    }

    fn sleep(&mut self, duration: Duration) {
        std::thread::sleep(duration);
    }

    fn jitter(&mut self) -> u64 {
        fastrand::u64(0..=1)
    }
}

/// The health request on the check's runtime, so keys are read while it is
/// out.
struct HealthProbe<'a> {
    runtime: &'a tokio::runtime::Handle,
    client: reqwest::Client,
    url: reqwest::Url,
    task: Option<JoinHandle<Option<Health>>>,
}

impl flow::Probe for HealthProbe<'_> {
    fn start(&mut self) {
        let client = self.client.clone();
        let url = self.url.clone();
        self.task = Some(
            self.runtime
                .spawn(async move { health::fetch(&client, url).await }),
        );
    }

    fn busy(&self) -> bool {
        self.task.as_ref().is_some_and(|task| !task.is_finished())
    }

    fn poll(&mut self) -> Option<Option<Health>> {
        if !self.task.as_ref()?.is_finished() {
            return None;
        }
        let task = self.task.take()?;
        Some(self.runtime.block_on(task).ok().flatten())
    }
}

impl Drop for HealthProbe<'_> {
    fn drop(&mut self) {
        if let Some(task) = self.task.take() {
            task.abort();
        }
    }
}
