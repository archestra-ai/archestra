//! The agent: `archestra` in the background ([`crate::background`]), the
//! one process of the program that runs for the whole session. It updates
//! the program, and runs the parts that are on; the MCP bridge is one of
//! them, and the agent runs with it off.
//!
//! - [`autostart`]: how the OS starts the agent, at login and now.
//! - [`instance`]: one agent at a time where no service manager sees to it.

pub mod autostart;
#[cfg(any(target_os = "linux", windows, test))]
pub(crate) mod instance;
