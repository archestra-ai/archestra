//! `archestra`: the program a user runs on their own computer to connect it
//! to Archestra.
//!
//! Each component of the program is a module: [`bridge`] is the MCP bridge
//! (the tunnel client). [`install`] puts the program on the device, and
//! [`background`] is the process that the OS runs: it updates the program
//! and runs the MCP bridge while that is on. [`layout`] has the files that the program keeps in
//! the home folder of the user, [`login`] signs the program in as the person
//! (`archestra login`, `archestra logout`), [`rooms`] has the rooms that coding sessions
//! share (off by default), [`dreamer`] sends Archestra what the person's
//! coding sessions did (off by default), [`shell_path`] puts the program on
//! the `PATH`, [`update`] brings the program to the one that Archestra
//! serves, and [`uninstall`] removes the program with all its components.

pub mod background;
pub mod bridge;
pub mod dreamer;
pub mod install;
pub mod layout;
pub mod login;
pub mod program;
pub mod rooms;
pub mod shell_path;
pub mod uninstall;
pub mod update;
