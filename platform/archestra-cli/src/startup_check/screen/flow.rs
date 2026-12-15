//! The interactive check, as today's startup screen runs it: the health
//! request with retries, one row per connected resource, and the ways out
//! (skip, disconnect what is down, disconnect the whole app).
//!
//! It runs against [`Terminal`], [`Clock`] and [`Probe`], so tests drive it
//! with scripted keys, a fake clock and scripted answers.

use std::io;
use std::time::Duration;

use super::render::{Palette, Renderer, header};
use crate::startup_check::descriptor::{Descriptor, Resource};
use crate::startup_check::health::Health;
use crate::startup_check::{Connection, ScreenEnd};

/// Keys are read between polls of the health request.
pub const TICK: Duration = Duration::from_millis(250);
/// One frame of a row in progress; a row shows at least [`MIN_FRAMES`].
pub const FRAME: Duration = Duration::from_millis(250);
pub const MIN_FRAMES: u32 = 3;
/// The time to press `[D]` on a healthy launch.
pub const KEYS_WAIT: Duration = Duration::from_millis(1500);
/// How long the check tries to reach the deployment.
pub const RETRY_TOTAL_SECONDS: u64 = 15;
/// From then on the row counts down and the outage panel shows.
pub const NOTICE_AFTER_SECONDS: u64 = 3;
/// The pause before leaving when the screen showed something to read.
pub const DWELL: Duration = Duration::from_millis(1200);
/// The outage panel and the confirmation have at most this many lines.
const PANEL_MAX_LINES: usize = 6;
/// A row in progress grows this many dots, then starts again.
const MAX_DOTS: u32 = 8;

pub use crate::connect::removal::BEDROCK_NOTE;

/// A key, as the screen tells keys apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Key {
    Space,
    /// Ctrl-C: it arrives as a key with signals off. The startup check
    /// reads it as Space ([`super::TerminalScreen`]).
    Interrupt,
    Enter,
    /// A lone Esc. A function key is [`Key::Other`].
    Esc,
    Up,
    Down,
    PageUp,
    PageDown,
    Home,
    End,
    A,
    D,
    N,
    P,
    Q,
    Y,
    Tab,
    Backspace,
    /// A character that is no other key, typed in a text field.
    Char(char),
    Other,
}

/// The terminal device.
pub trait Terminal {
    /// The next key within `timeout`, or `None` when it passed. With no
    /// timeout it waits for a key. An error: the terminal went away.
    fn read_key(&mut self, timeout: Option<Duration>) -> io::Result<Option<Key>>;
    /// Drops what was typed so far.
    fn drop_typed_ahead(&mut self);
    fn write(&mut self, bytes: &[u8]);
    /// Rows and columns.
    fn size(&self) -> (usize, usize);
}

/// Monotonic time, so a stepping wall clock cannot move the countdown back.
pub trait Clock {
    fn now(&self) -> Duration;
    fn sleep(&mut self, duration: Duration);
    /// 0 or 1 second added to a retry delay.
    fn jitter(&mut self) -> u64;
}

/// The health request, one at a time.
pub trait Probe {
    fn start(&mut self);
    fn busy(&self) -> bool;
    /// The finished request: `Some(None)` is no answer.
    fn poll(&mut self) -> Option<Option<Health>>;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Confirm {
    /// Disconnected, or the terminal went away: the screen ends.
    Done,
    /// Esc: back to where the confirmation opened.
    Back,
}

/// A line of the screen under the header.
#[derive(Debug, Clone, Copy)]
enum Line {
    Row(usize),
    Below(usize),
}

/// The lines on screen: the header, one row per resource, and the area
/// below the rows (the keys, a panel, a prompt, result lines).
struct Canvas<'t> {
    terminal: &'t mut dyn Terminal,
    renderer: Renderer,
    header: Vec<String>,
    rows: Vec<String>,
    below: Vec<String>,
}

impl Canvas<'_> {
    fn get(&self, line: Line) -> &str {
        match line {
            Line::Row(index) => self.rows.get(index),
            Line::Below(index) => self.below.get(index),
        }
        .map_or("", String::as_str)
    }

    fn set(&mut self, line: Line, text: String) {
        let (lines, index) = match line {
            Line::Row(index) => (&mut self.rows, index),
            Line::Below(index) => (&mut self.below, index),
        };
        if lines.len() <= index {
            lines.resize(index + 1, String::new());
        }
        lines[index] = text;
    }

    fn draw(&mut self) {
        let (height, width) = self.terminal.size();
        let lines: Vec<String> = self
            .header
            .iter()
            .chain(&self.rows)
            .chain(&self.below)
            .cloned()
            .collect();
        let bytes = self.renderer.draw(&lines, height, width);
        self.terminal.write(&bytes);
    }
}

pub struct Flow<'a> {
    canvas: Canvas<'a>,
    clock: &'a mut dyn Clock,
    probe: &'a mut dyn Probe,
    connection: &'a mut dyn Connection,
    descriptor: &'a Descriptor,
    resources: Vec<&'a Resource>,
    palette: Palette,
    /// The row in progress: its index, text and dots.
    spin: Option<(usize, String, u32)>,
    health: Option<Health>,
    skip_now: bool,
    skip_all: bool,
    skipped_wait: bool,
    disconnect_asked: bool,
    outage_disconnect: bool,
    /// A key typed during the rows: it answers the next prompt.
    pending: Option<Key>,
    panel_shown: bool,
    panel_seen: bool,
    dwell: bool,
    app_disconnected: bool,
    wait_spent: Duration,
    /// The setup's LLM proxy is the Bedrock one: its disconnect leaves a
    /// note.
    bedrock: bool,
    /// Lines for the normal screen after the check.
    notes: Vec<String>,
}

impl<'a> Flow<'a> {
    pub fn new(
        terminal: &'a mut dyn Terminal,
        clock: &'a mut dyn Clock,
        probe: &'a mut dyn Probe,
        connection: &'a mut dyn Connection,
        descriptor: &'a Descriptor,
        resources: Vec<&'a Resource>,
        palette: Palette,
    ) -> Self {
        let bedrock = connection.proxy_is_bedrock();
        Self {
            canvas: Canvas {
                terminal,
                renderer: Renderer::default(),
                header: header(&descriptor.app_name, &palette),
                rows: Vec::new(),
                below: Vec::new(),
            },
            clock,
            probe,
            connection,
            descriptor,
            resources,
            palette,
            spin: None,
            health: None,
            skip_now: false,
            skip_all: false,
            skipped_wait: false,
            disconnect_asked: false,
            outage_disconnect: false,
            pending: None,
            panel_shown: false,
            panel_seen: false,
            dwell: false,
            app_disconnected: false,
            wait_spent: Duration::ZERO,
            bedrock,
            notes: Vec::new(),
        }
    }

    /// Runs the screen to its end. The caller has the alternate screen up
    /// and at least one resource to show.
    pub fn run(mut self) -> ScreenEnd {
        let p = self.palette;
        self.canvas.rows = self
            .resources
            .iter()
            .map(|resource| format!("  {}{}{}", p.dim, resource.label, p.reset))
            .collect();
        self.show_keys();
        self.spin_start(0, self.resources[0].label.clone());
        let mut resumed = false;
        loop {
            self.wait_for_health(resumed);
            if !self.disconnect_asked {
                break;
            }
            // [D] while the request was out: ask at once, under the rows.
            self.disconnect_asked = false;
            if self.confirm() == Confirm::Done {
                return self.finish();
            }
            // Esc: the wait carries on where it stopped.
            self.show_keys();
            self.spin_start(0, self.resources[0].label.clone());
            resumed = true;
        }
        if self.skip_now {
            return self.finish();
        }
        if self.skip_all {
            self.spin = None;
            self.canvas.rows = vec![format!(
                "{}○{} {}Skipped — remotes stay configured; {} may fail to reach them this session{}",
                p.warn,
                p.reset,
                p.dim,
                self.prompt_name(),
                p.reset
            )];
            self.canvas.below.clear();
            self.canvas.draw();
            return self.finish();
        }
        if self.outage_disconnect {
            self.disconnect_app();
            return self.finish();
        }

        let mut down: Vec<usize> = Vec::new();
        if let Some(health) = self.health.clone() {
            'rows: for index in 0..self.resources.len() {
                self.spin_start(index, self.resources[index].label.clone());
                for _ in 0..MIN_FRAMES {
                    self.frame_tick();
                    if self.skip_now {
                        break 'rows;
                    }
                    self.spin_tick();
                }
                self.spin = None;
                let resource = self.resources[index];
                self.canvas.rows[index] = if health.is_down(resource) {
                    down.push(index);
                    format!(
                        "{}✗ Failed to connect to {}{}",
                        p.error, resource.fail_name, p.reset
                    )
                } else {
                    format!("{}✓{} {}", p.accent, p.reset, resource.label)
                };
                self.canvas.draw();
            }
        } else {
            // Nothing answered: one line stands for every row.
            self.spin = None;
            self.canvas.rows = vec![format!(
                "{}✗ Failed to connect to {}{}",
                p.error, self.descriptor.app_name, p.reset
            )];
            down = (0..self.resources.len()).collect();
            self.canvas.draw();
        }
        if self.skip_now {
            return self.finish();
        }

        if down.is_empty() {
            self.offer_launch_keys();
        } else {
            self.clear_below();
            let mut result = Confirm::Back;
            if self.disconnect_asked {
                self.disconnect_asked = false;
                result = self.confirm();
            }
            if result == Confirm::Back {
                if self.health.is_some() {
                    self.prompt_down(&down);
                } else {
                    self.prompt_outage();
                }
            }
        }
        self.finish()
    }

    // ---- The health wait --------------------------------------------------

    fn wait_for_health(&mut self, resumed: bool) {
        let mut next_attempt: Option<Duration> = None;
        let mut next_delay: u64 = 1;
        // The budget starts when the first request finished without an
        // answer; a resumed wait goes on from the time already spent, and
        // asks again at once.
        let mut start = resumed.then(|| self.clock.now().saturating_sub(self.wait_spent));
        let mut last_elapsed = self.wait_spent;
        let mut note = String::new();
        if resumed {
            next_attempt = Some(self.clock.now());
        } else {
            self.probe.start();
        }
        loop {
            match self.canvas.terminal.read_key(Some(TICK)) {
                Ok(Some(Key::N)) => {
                    self.skip_all = true;
                    self.skipped_wait = true;
                    break;
                }
                Ok(Some(Key::Space)) => {
                    self.skip_now = true;
                    self.skipped_wait = true;
                    break;
                }
                // Each key counts only while the line that offers it shows.
                Ok(Some(Key::D)) if !self.panel_shown => {
                    self.disconnect_asked = true;
                    break;
                }
                Ok(Some(Key::Enter)) if self.panel_shown => {
                    self.outage_disconnect = true;
                    break;
                }
                Ok(_) => {}
                Err(_) => self.clock.sleep(TICK),
            }
            if let Some(result) = self.probe.poll() {
                if let Some(health) = result {
                    self.health = Some(health);
                    if self.panel_shown {
                        self.panel_shown = false;
                        self.show_keys();
                    }
                    return;
                }
                let now = self.clock.now();
                if start.is_none() {
                    start = Some(now);
                    next_attempt = Some(now + Duration::from_secs(1));
                } else {
                    next_delay = (next_delay * 2).min(4);
                    next_attempt =
                        Some(now + Duration::from_secs(next_delay + self.clock.jitter()));
                }
            }
            let now = self.clock.now();
            if !self.probe.busy() && next_attempt.is_some_and(|at| now >= at) {
                next_attempt = None;
                self.probe.start();
            }
            let Some(started) = start else {
                self.spin_tick();
                continue;
            };
            let elapsed = now.saturating_sub(started).max(last_elapsed);
            last_elapsed = elapsed;
            if elapsed.as_secs() >= RETRY_TOTAL_SECONDS {
                break;
            }
            let new_note = if elapsed.as_secs() >= NOTICE_AFTER_SECONDS {
                let left = RETRY_TOTAL_SECONDS - elapsed.as_secs();
                let unit = if left == 1 { "second" } else { "seconds" };
                format!(" · no answer, trying for {left} more {unit}")
            } else {
                String::new()
            };
            if new_note == note {
                self.spin_tick();
            } else {
                note = new_note;
                if !note.is_empty() && !self.panel_shown {
                    self.show_outage_panel();
                }
                self.spin_start(0, format!("{}{note}", self.resources[0].label));
            }
        }
        self.wait_spent = last_elapsed;
        if self.panel_shown {
            self.panel_shown = false;
            self.show_keys();
        }
    }

    // ---- The rows ---------------------------------------------------------

    /// One frame of a row; hears Space and `[D]`. Any other key belongs to
    /// a prompt that has not appeared yet: it is kept for it, and frames
    /// stop reading keys.
    fn frame_tick(&mut self) {
        if self.pending.is_some() || self.disconnect_asked {
            self.clock.sleep(FRAME);
            return;
        }
        match self.canvas.terminal.read_key(Some(FRAME)) {
            Ok(Some(Key::Space)) => self.skip_now = true,
            Ok(Some(Key::D)) => self.disconnect_asked = true,
            Ok(Some(key)) => self.pending = Some(key),
            Ok(None) => {}
            Err(_) => self.clock.sleep(FRAME),
        }
    }

    /// The row in progress shows bright; its two leading spaces keep the
    /// column of the glyph a landed row gets.
    fn spin_start(&mut self, index: usize, text: String) {
        self.canvas.set(Line::Row(index), format!("  {text}"));
        self.spin = Some((index, text, 0));
        self.canvas.draw();
    }

    /// One more dim dot, appended; after [`MAX_DOTS`] the row starts again.
    fn spin_tick(&mut self) {
        let Some((index, text, dots)) = self.spin.take() else {
            return;
        };
        if dots >= MAX_DOTS {
            self.spin_start(index, text);
            return;
        }
        let p = self.palette;
        let line = format!("{}{}.{}", self.canvas.get(Line::Row(index)), p.dim, p.reset);
        self.canvas.set(Line::Row(index), line);
        self.spin = Some((index, text, dots + 1));
        self.canvas.draw();
    }

    // ---- The area below the rows -----------------------------------------

    fn show_keys(&mut self) {
        let p = self.palette;
        self.canvas.below = vec![
            String::new(),
            format!("  {}[Space]{}  Skip this check", p.accent, p.reset),
            format!(
                "  {}[D]{}      Disconnect {} from {}",
                p.accent, p.reset, self.descriptor.label, self.descriptor.app_name
            ),
        ];
        self.canvas.draw();
    }

    fn clear_below(&mut self) {
        self.canvas.below = vec![String::new()];
        self.canvas.draw();
    }

    /// How many panel lines fit under the rows and the blank line above the
    /// panel: the mark may leave the screen, the rows stay.
    fn panel_room(&self) -> usize {
        let (height, _) = self.canvas.terminal.size();
        height
            .saturating_sub(2 + self.canvas.rows.len())
            .clamp(1, PANEL_MAX_LINES)
    }

    /// What is unreachable, what that means for the app, and the key that
    /// disconnects. Keys typed before it first showed do not count.
    fn show_outage_panel(&mut self) {
        if !self.panel_seen {
            self.panel_seen = true;
            self.canvas.terminal.drop_typed_ahead();
        }
        let p = self.palette;
        let room = self.panel_room();
        let (label, app) = (&self.descriptor.label, &self.descriptor.app_name);
        let mut lines = Vec::new();
        if room >= 2 {
            lines.push(format!(
                "  {}{app} is unreachable at {}{}",
                p.logo, self.descriptor.origin, p.reset
            ));
        }
        if room >= 4 {
            let proxy = self
                .resources
                .iter()
                .any(|resource| resource.part == "proxy");
            lines.push(if proxy {
                format!("  {label} cannot answer until {app} is reachable again.")
            } else {
                format!("  {label} cannot use its {app} tools for now.")
            });
        }
        if room >= 5 {
            lines.push(String::new());
        }
        lines.extend(self.disconnect_key_lines(room >= 3));
        self.panel_shown = true;
        self.set_panel(lines);
    }

    fn disconnect_key_lines(&self, with_hint: bool) -> Vec<String> {
        let p = self.palette;
        let mut lines = vec![format!(
            "  {}[Enter]{}  Disconnect and start {}",
            p.accent, p.reset, self.descriptor.label
        )];
        if with_hint {
            lines.push(format!(
                "           {}To connect again later, use the Connect page.{}",
                p.dim, p.reset
            ));
        }
        lines
    }

    fn set_panel(&mut self, lines: Vec<String>) {
        self.canvas.below = std::iter::once(String::new()).chain(lines).collect();
        self.canvas.draw();
    }

    /// `[D]`: one more key before the removal. Enter disconnects the whole
    /// app; Esc goes back. Keys typed before it showed do not count.
    fn confirm(&mut self) -> Confirm {
        self.canvas.terminal.drop_typed_ahead();
        let p = self.palette;
        let room = self.panel_room();
        let mut lines = Vec::new();
        if room >= 3 {
            lines.push(format!(
                "  {}Disconnect {} from {}?{}",
                p.logo, self.descriptor.label, self.descriptor.app_name, p.reset
            ));
        }
        if room >= 5 {
            lines.push(String::new());
        }
        lines.extend(self.disconnect_key_lines(room >= 4));
        if room >= 2 {
            lines.push(format!("  {}[Esc]{}    Back", p.accent, p.reset));
        }
        self.set_panel(lines);
        let confirmed = loop {
            match self.canvas.terminal.read_key(None) {
                Ok(Some(Key::Enter)) => break true,
                Ok(Some(Key::Esc)) => break false,
                Ok(_) => {}
                // The terminal went away: leave, with nothing removed.
                Err(_) => {
                    self.clear_below();
                    return Confirm::Done;
                }
            }
        };
        self.clear_below();
        if confirmed {
            self.disconnect_app();
            return Confirm::Done;
        }
        // Nothing typed here is for the screen Esc goes back to.
        self.canvas.terminal.drop_typed_ahead();
        Confirm::Back
    }

    /// Something is down: `(Y/n)` disconnects all of it. A key typed during
    /// the rows answers it.
    fn prompt_down(&mut self, down: &[usize]) {
        let question = match down {
            [one] => format!(
                "Disconnect {} from {} now? (Y/n)",
                self.resources[*one].fail_name,
                self.prompt_name()
            ),
            _ => format!(
                "Disconnect all {} unreachable resources from {} now? (Y/n)",
                down.len(),
                self.prompt_name()
            ),
        };
        self.canvas.below = vec![String::new(), question];
        self.canvas.draw();
        let key = match self.pending.take() {
            Some(key) => key,
            None => self
                .canvas
                .terminal
                .read_key(None)
                .ok()
                .flatten()
                .unwrap_or(Key::N),
        };
        self.canvas.below.clear();
        self.canvas.draw();
        if matches!(key, Key::Y | Key::Enter) {
            self.dwell = true;
            for &index in down {
                self.disconnect_resource(index);
            }
        } else {
            let p = self.palette;
            let them = if down.len() == 1 { "it" } else { "them" };
            self.canvas.below = vec![format!(
                "{}○{} {}Skipped — still configured; {} may fail to reach {them} this session{}",
                p.warn,
                p.reset,
                p.dim,
                self.prompt_name(),
                p.reset
            )];
            self.canvas.draw();
        }
    }

    /// The closing prompt of an outage: Enter disconnects the whole app;
    /// any other key starts it still connected.
    fn prompt_outage(&mut self) {
        self.show_outage_panel();
        let key = self.canvas.terminal.read_key(None).ok().flatten();
        self.panel_shown = false;
        self.clear_below();
        if key == Some(Key::Enter) {
            self.disconnect_app();
        }
    }

    /// A healthy launch: the keys stay up for a moment for `[D]`. Any other
    /// key ends the moment; it is not an answer here.
    fn offer_launch_keys(&mut self) {
        loop {
            let mut asked = std::mem::take(&mut self.disconnect_asked);
            if !asked && self.pending.is_none() {
                match self.canvas.terminal.read_key(Some(KEYS_WAIT)) {
                    Ok(Some(Key::D)) => asked = true,
                    Ok(Some(other)) => self.pending = Some(other),
                    _ => {}
                }
            }
            self.clear_below();
            if !asked || self.confirm() == Confirm::Done {
                return;
            }
            self.show_keys();
        }
    }

    // ---- Disconnects ------------------------------------------------------

    /// One down resource, through the engine's disconnect of parts.
    fn disconnect_resource(&mut self, index: usize) {
        let resource = self.resources[index];
        let parts: Vec<&str> = match resource.part.as_str() {
            "skills" => vec!["skills", "plugins"],
            part => vec![part],
        };
        let line = Line::Below(self.canvas.below.len());
        let result = self.animate(
            line,
            &format!("Disconnecting {}", resource.label),
            |connection| connection.disconnect_parts(&parts),
        );
        let p = self.palette;
        let done = result.is_ok();
        let text = if done {
            format!("{}✓{} Disconnected {}", p.accent, p.reset, resource.label)
        } else {
            format!(
                "{}✗ Could not disconnect {}{}",
                p.error, resource.label, p.reset
            )
        };
        self.canvas.set(line, text);
        let mut notes = result.unwrap_or_default();
        if done && resource.part == "proxy" && self.bedrock {
            notes.push(BEDROCK_NOTE.to_owned());
        }
        for note in notes {
            let below = Line::Below(self.canvas.below.len());
            self.canvas.set(below, self.note_line(&note));
            self.notes.push(note);
        }
        self.canvas.draw();
    }

    /// A note under a disconnect, dim: the Bedrock key that stays, or a
    /// sign-out that did not finish.
    fn note_line(&self, note: &str) -> String {
        let p = self.palette;
        format!("  {}{note}{}", p.dim, p.reset)
    }

    /// The whole app: one line in place of the rows.
    fn disconnect_app(&mut self) {
        self.dwell = true;
        self.spin = None;
        self.canvas.rows = vec![String::new()];
        self.canvas.below.clear();
        let label = self.descriptor.label.clone();
        let app = self.descriptor.app_name.clone();
        let result = self.animate(
            Line::Row(0),
            &format!("Disconnecting {label} from {app}"),
            |connection| connection.disconnect_app(),
        );
        let p = self.palette;
        match result {
            Ok(mut notes) => {
                self.app_disconnected = true;
                self.canvas.rows[0] = format!(
                    "{}✓{} {label} is fully disconnected from {app}",
                    p.accent, p.reset
                );
                if self.bedrock {
                    notes.push(BEDROCK_NOTE.to_owned());
                }
                for note in notes {
                    let line = self.note_line(&note);
                    self.canvas.rows.push(line);
                    self.notes.push(note);
                }
            }
            Err(error) => {
                self.canvas.rows[0] = format!(
                    "{}✗ Could not disconnect {label} from {app}{}",
                    p.error, p.reset
                );
                self.canvas
                    .rows
                    .push(format!("  {}{error}{}", p.dim, p.reset));
            }
        }
        self.canvas.draw();
    }

    /// Runs `work` on its own thread while `target` grows dots, for at
    /// least the frames a row gets.
    fn animate<T: Send>(
        &mut self,
        target: Line,
        text: &str,
        work: impl FnOnce(&mut dyn Connection) -> T + Send,
    ) -> T {
        let p = self.palette;
        let start = format!("  {text}");
        self.canvas.set(target, start.clone());
        self.canvas.draw();
        let connection = &mut *self.connection;
        let canvas = &mut self.canvas;
        let clock = &mut *self.clock;
        std::thread::scope(|scope| {
            let task = scope.spawn(move || work(connection));
            let mut frames = 0;
            let mut dots = 0;
            while frames < MIN_FRAMES || !task.is_finished() {
                clock.sleep(FRAME);
                frames += 1;
                if dots >= MAX_DOTS {
                    dots = 0;
                    canvas.set(target, start.clone());
                } else {
                    dots += 1;
                    let line = format!("{}{}.{}", canvas.get(target), p.dim, p.reset);
                    canvas.set(target, line);
                }
                canvas.draw();
            }
            match task.join() {
                Ok(result) => result,
                Err(panic) => std::panic::resume_unwind(panic),
            }
        })
    }

    // ---- The end ----------------------------------------------------------

    fn finish(self) -> ScreenEnd {
        if self.dwell {
            self.clock.sleep(DWELL);
        }
        ScreenEnd {
            health: self.health,
            skipped: self.skipped_wait,
            app_disconnected: self.app_disconnected,
            notes: self.notes,
        }
    }

    fn prompt_name(&self) -> &str {
        self.descriptor
            .prompt_name
            .as_deref()
            .unwrap_or(&self.descriptor.label)
    }
}

/// The lines left on the normal screen after the check closed it, so the
/// app's own errors that follow have their context, and what the person
/// still does by hand stays readable.
pub fn closing_lines(descriptor: &Descriptor, end: &ScreenEnd) -> Vec<String> {
    let app = &descriptor.app_name;
    let mut lines = Vec::new();
    if end.app_disconnected {
        if end.health.is_none() {
            lines.push(format!("{app} is unreachable at {}.", descriptor.origin));
        }
        lines.push(format!("Disconnected {} from {app}.", descriptor.label));
        lines.push(format!("To connect again, use the Connect page in {app}."));
    } else if end.health.is_none() {
        lines.extend(crate::startup_check::unreachable_lines(descriptor));
    }
    lines.extend(end.notes.iter().cloned());
    lines
}
