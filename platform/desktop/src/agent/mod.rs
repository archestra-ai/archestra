//! The agent: `archestra` in the background ([`crate::background`]), the
//! one process of the program that runs for the whole session. It updates
//! the program, and runs the parts that are on; the MCP bridge is one of
//! them, and the agent runs with it off.
//!
//! - [`autostart`]: how the OS starts the agent, at login and now.
//! - [`instance`]: one agent at a time where no service manager sees to it.
//! - [`watch`]: the agent asks the current Archestra once a minute; it is
//!   the one process of the program that asks Archestra.
//! - [`api`]: the local API, where the tray icon reads what it found.

pub mod api;
pub mod autostart;
#[cfg(any(target_os = "linux", windows, test))]
pub(crate) mod instance;
pub mod watch;
