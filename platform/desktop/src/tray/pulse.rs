//! The beat of a dot that pulses: a connection in work (connecting or
//! disconnecting), as the dot of a computer that connects on the web app's
//! Connect page (`animate-pulse`). The tray icon and the menu show the full
//! frame of the dot, then the faded one, each for one beat, while a run is
//! in work. The frame comes from the clock, so every picture of one moment
//! has the same frame.

use std::sync::OnceLock;
use std::time::{Duration, Instant};

/// How long each frame shows.
pub const BEAT: Duration = Duration::from_millis(700);

/// The frame of now: the faded one every other beat.
pub fn faded_now() -> bool {
    // The tests compare whole pictures and menus: always the full frame.
    if cfg!(test) {
        return false;
    }
    static START: OnceLock<Instant> = OnceLock::new();
    let beats = START.get_or_init(Instant::now).elapsed().as_millis() / BEAT.as_millis();
    beats % 2 == 1
}
