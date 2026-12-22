//! `archestra`: the program a user runs on their own computer to connect it
//! to Archestra.
//!
//! Each component of the program is a module: [`bridge`] is the MCP bridge
//! (the tunnel client). [`install`] puts the program on the device, and
//! [`background`] is the process that the OS runs: it updates the program
//! and runs the MCP bridge while that is on. [`connect`] sets up the user's
//! AI apps for Archestra and takes a setup out again, and [`startup_check`]
//! is what a connected app asks at each start. [`contexts`] are the
//! Archestras this computer knows, [`grant`] is the sign-in to one of them
//! (`archestra login`), and the one that commands use. [`links`]
//! are the `archestra://` links of Archestra pages. [`local`] is the local
//! app: the Archestra pages served from this computer with no deployment.
//! [`layout`] has the files
//! that the program keeps in the home folder of the user, [`rooms`] has the
//! rooms that coding sessions share (off by default), [`sessions`] uploads
//! the person's Claude Code sessions, less those of their skip list, [`shell_path`] puts
//! the program on the `PATH`, [`status`] prints what the tray icon's menu
//! shows, [`update`] brings the
//! program to the one that Archestra serves, [`tray`] is the tray icon with
//! its menu, and [`uninstall`] removes the program with all its components.

pub mod agent;
mod agent_files;
pub mod background;
pub mod bridge;
pub mod connect;
pub mod contexts;
pub mod grant;
pub mod install;
pub mod layout;
pub mod links;
pub mod local;
pub(crate) mod local_socket;
pub mod loopback;
pub mod nocturne;
pub(crate) mod pipes;
pub mod program;
pub mod rooms;
pub mod sessions;
pub mod shell_path;
pub mod startup_check;
pub mod status;
pub mod tray;
pub mod uninstall;
pub mod update;
pub mod user_path;
pub mod windowless;
