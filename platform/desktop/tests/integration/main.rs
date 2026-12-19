//! Integration tests: the run loop of the tunnel client against a mock
//! Archestra (inside the test) and the test MCP servers in `tests/fixtures`.
//!
//! The tests use temp folders only. They do not read the home folder, do not
//! add a start at login, and do not open a browser. Python (`python3`, or
//! `python` on Windows) is the only external program.

mod bridge_control;
mod compatibility;
mod connect;
mod connect_commands;
mod connect_removal;
mod dev_commands;
mod harness;
#[cfg(all(unix, feature = "dev-commands"))]
mod local_app;
mod mock_control_plane;
mod mock_deployment;
#[cfg(feature = "dev-commands")]
mod pseudo_terminal;
mod sign_in;
#[cfg(unix)]
mod startup_check;
mod tunnel;
mod uninstall;
mod update;
