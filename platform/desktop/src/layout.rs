//! The files that `archestra` keeps in the home folder of the user:
//!
//! ```text
//! ~/.archestra/bin/archestra               the program
//! ~/.archestra/contexts.json               the Archestras this computer knows, and the current one
//! ~/.archestra/contexts/<id>/mcp-bridge.yaml the config file of the MCP bridge for one context
//! ~/.archestra/contexts/<id>/icon.ico     the icon of a deployment that an earlier version kept (also icon-dark.ico, icon.png); none reads it, and it goes with the folder
//! ~/.archestra/contexts/<id>/sessions/state.json  the upload of sessions: whether the upload opened once
//! ~/.archestra/contexts/<id>/sessions/items/<id>.json  one Claude Code session: its files and what Archestra has
//! ~/.archestra/contexts/<id>/sessions/progress.json  how the upload that runs, or ran last, stands
//! ~/.archestra/contexts/<id>/sessions/upload.lock  held while an upload runs
//! ~/.archestra/mcp-bridge/config.yaml      the config file of the MCP bridge from before contexts
//! ~/.archestra/mcp-bridge/mcp-bridge.log   the log file of `archestra` in the background of an older program (also .log.1, .lock, .pid)
//! ~/.archestra/agent/agent.log             the log file of the agent, `archestra` in the background, with the lines of the MCP bridge
//! ~/.archestra/agent/agent.log.1           the log file before it, put aside when it grew large
//! ~/.archestra/agent/agent.lock            held by the agent while it runs (Windows, and Linux with no systemd)
//! ~/.archestra/agent/agent.pid             its process id
//! ~/.archestra/agent/agent.sock            the local API of the agent, which the tray icon reads (other systems than Windows; also agent.sock.lock, held by the agent that answers there)
//! ~/.archestra/agent/agent.address         the local API of the agent (Windows: the name of its pipe; also agent.address.lock)
//! ~/.archestra/mcp-bridge/stopped         there while `archestra bridge stop` keeps the MCP bridge off
//! ~/.archestra/config.yaml              what is turned on for this device: `rooms: {enabled: true}`; the skip list of the session upload
//! ~/.archestra/url                         the address of the Archestra that the program comes from
//! ~/.archestra/update-tried                the last program that an update tried, and how many times
//! ~/.archestra/rooms/state.json            the rooms: the connection, and what each session joined
//! ~/.archestra/rooms/state.lock            held while the file above is read and written
//! ~/.archestra/connections/<app>.json      the receipt of an app's setup: how to undo it
//! ~/.archestra/connect/journal/<app>.json  an app's run while it applies (or failed to undo)
//! ~/.archestra/connect/locks/<app>.lock    held by the run that works on the app
//! ~/.archestra/connect/locks/<app>.lock.owner  the process id of that run
//! ~/.archestra/tray/tray.lock              held by the tray icon while it runs
//! ~/.archestra/tray/tray.pid               its process id
//! ~/.archestra/tray/tray.follows-agent     its process id again, from a tray icon that leaves the Nocturne proposals to an agent with the local API
//! ~/.archestra/tray/tray.address           where it takes links (Windows: the name of its pipe)
//! ~/.archestra/tray/tray.sock              where it takes links (other systems; also tray.sock.lock, and on Windows tray.address.lock, held by the tray icon that listens there)
//! ~/.archestra/nocturne/history/           the git repository of the files that Nocturne proposals changed here
//! ~/.archestra/nocturne/watch.lock         held by the one process that waits for the Nocturne proposals to apply here
//! ~/.archestra/nocturne/handled.json       the proposals that were applied or undone here, by their click, so that none is written twice
//! ~/.archestra/tray/tray.log               the log file of the tray icon
//! ~/.archestra/local/nocturne.db           the local app (macOS, Linux): its one SQLite database (runs, insights, proposals, settings)
//! ~/.archestra/local/nocturne/openrouter.key  its model key; mode 0600, never in the database
//! ~/.archestra/local/nocturne/runs/run-<UTC>-<id>/  the debug output of one local run
//! ~/.archestra/local/server.json           the port of the running local server and what makes its launch links; mode 0600, removed when it stops
//! ~/.archestra/local/app.lock              held by the window of the local app (macOS) while it is open; its process id
//! ```
//!
//! On Windows the home folder is `%USERPROFILE%` and the program is
//! `archestra.exe`.
//!
//! Each function takes the home folder, so that a test never uses the real
//! one.

use std::path::{Path, PathBuf};

/// The program in the home folder: the copy that runs in the background.
pub fn program_path(home: &Path) -> PathBuf {
    bin_dir(home).join(format!("archestra{}", std::env::consts::EXE_SUFFIX))
}

/// The folder of the program.
pub fn bin_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("bin")
}

/// The Archestras this computer knows (the contexts), and the one that
/// commands use.
pub fn contexts_path(home: &Path) -> PathBuf {
    archestra_dir(home).join("contexts.json")
}

/// The folders of the contexts: one for each, named by its id.
pub fn contexts_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("contexts")
}

/// The folder of the agent, `archestra` in the background
/// ([`crate::agent`]): its log, lock and pid files.
pub fn agent_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("agent")
}

/// The log file of the agent, with the lines of the MCP bridge that it runs.
pub fn agent_log_path(home: &Path) -> PathBuf {
    agent_dir(home).join("agent.log")
}

/// The agent holds a lock on this file while it runs (Windows, and Linux
/// with no systemd; launchd and systemd know their job).
pub fn agent_lock_path(home: &Path) -> PathBuf {
    agent_dir(home).join("agent.lock")
}

/// The process id of the agent that holds the lock.
pub fn agent_pid_path(home: &Path) -> PathBuf {
    agent_dir(home).join("agent.pid")
}

/// The folder of the MCP bridge: its config file. An older program kept the
/// log, lock and pid files of `archestra` in the background here too.
pub fn bridge_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("mcp-bridge")
}

/// The config file of the MCP bridge from before contexts. The context that
/// took it over keeps it here.
pub fn bridge_config_path(home: &Path) -> PathBuf {
    bridge_dir(home).join("config.yaml")
}

/// The log file of `archestra` in the background of an older program.
pub fn bridge_log_path(home: &Path) -> PathBuf {
    bridge_dir(home).join("mcp-bridge.log")
}

/// The lock of `archestra` in the background of an older program.
pub fn bridge_lock_path(home: &Path) -> PathBuf {
    bridge_dir(home).join("mcp-bridge.lock")
}

/// The process id of `archestra` in the background of an older program.
pub fn bridge_pid_path(home: &Path) -> PathBuf {
    bridge_dir(home).join("mcp-bridge.pid")
}

/// What is turned on for this device. The user writes it; the program only
/// reads it.
pub fn device_config_path(home: &Path) -> PathBuf {
    archestra_dir(home).join("config.yaml")
}

/// The address of the Archestra that the program comes from:
/// `archestra install --url` writes it, the updates read it.
pub fn archestra_url_path(home: &Path) -> PathBuf {
    archestra_dir(home).join("url")
}

/// The folder of the rooms: the connection to Archestra, and what each
/// session joined.
pub fn rooms_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("rooms")
}

/// The receipts of the apps that `archestra connect` set up.
pub fn connections_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("connections")
}

/// The folder of `archestra connect`'s journal and locks.
pub fn connect_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("connect")
}

/// The folder of the tray icon: its lock, its process id, where it takes
/// links, and its log file. `archestra uninstall` removes it.
pub fn tray_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("tray")
}

/// The tray icon holds a lock on this file while it runs: one for each user.
pub fn tray_lock_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.lock")
}

/// The process id of the tray icon that holds the lock.
pub fn tray_pid_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.pid")
}

/// Windows: the name of the pipe where the tray icon takes links. The name
/// has a random part, so only the user who can read this file finds it.
pub fn tray_address_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.address")
}

/// Other systems: the socket where the tray icon takes links.
pub fn tray_socket_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.sock")
}

/// The log file of the tray icon.
pub fn tray_log_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.log")
}

/// The SHA-256 of the program that the tray icon that runs started from,
/// as it was then: a setup that replaced the program starts it again.
pub fn tray_program_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.program")
}

/// The process id of a tray icon that leaves the Nocturne proposals to an
/// agent with the local API (`crate::tray::watches_nocturne_itself`).
pub fn tray_follows_agent_path(home: &Path) -> PathBuf {
    tray_dir(home).join("tray.follows-agent")
}

/// The git repository of the files that Nocturne proposals changed here
/// (`crate::nocturne::history`).
pub fn nocturne_history_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("nocturne").join("history")
}

/// The lock of the one process that waits for the Nocturne proposals whose
/// Apply button was clicked (`crate::nocturne::WatchLock`).
pub fn nocturne_watch_lock_path(home: &Path) -> PathBuf {
    archestra_dir(home).join("nocturne").join("watch.lock")
}

/// What was applied or undone here for the Nocturne proposals that waited
/// (`crate::nocturne::Handled`).
pub fn nocturne_handled_path(home: &Path) -> PathBuf {
    archestra_dir(home).join("nocturne").join("handled.json")
}

/// The folder of the local app: its database, its model key and the debug
/// output of its runs (`nocturne_local::job::LocalPaths`).
pub fn local_dir(home: &Path) -> PathBuf {
    archestra_dir(home).join("local")
}

/// The port of the local server that runs, and the secret that makes a
/// launch link for it (`local_server::ServerInfo`). Mode 0600.
pub fn local_server_path(home: &Path) -> PathBuf {
    local_dir(home).join("server.json")
}

/// Held by the window of the local app while it is open: one window per
/// user. It holds the process id of that window.
pub fn local_app_lock_path(home: &Path) -> PathBuf {
    local_dir(home).join("app.lock")
}

/// The folder of all the files above. Other Archestra tools can keep files
/// in it too, so `archestra uninstall` removes it only when it is empty.
pub fn archestra_dir(home: &Path) -> PathBuf {
    home.join(".archestra")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_are_in_the_archestra_folder_of_the_home_folder() {
        let home = Path::new("/Users/someone");
        assert_eq!(
            program_path(home),
            PathBuf::from(format!(
                "/Users/someone/.archestra/bin/archestra{}",
                std::env::consts::EXE_SUFFIX
            ))
        );
        assert_eq!(
            bridge_config_path(home),
            PathBuf::from("/Users/someone/.archestra/mcp-bridge/config.yaml")
        );
        assert_eq!(
            bridge_log_path(home),
            PathBuf::from("/Users/someone/.archestra/mcp-bridge/mcp-bridge.log")
        );
        assert_eq!(
            bridge_lock_path(home),
            PathBuf::from("/Users/someone/.archestra/mcp-bridge/mcp-bridge.lock")
        );
        assert_eq!(
            bridge_pid_path(home),
            PathBuf::from("/Users/someone/.archestra/mcp-bridge/mcp-bridge.pid")
        );
        assert_eq!(
            agent_log_path(home),
            PathBuf::from("/Users/someone/.archestra/agent/agent.log")
        );
        assert_eq!(
            agent_lock_path(home),
            PathBuf::from("/Users/someone/.archestra/agent/agent.lock")
        );
        assert_eq!(
            agent_pid_path(home),
            PathBuf::from("/Users/someone/.archestra/agent/agent.pid")
        );
        assert_eq!(
            contexts_path(home),
            PathBuf::from("/Users/someone/.archestra/contexts.json")
        );
        assert_eq!(
            contexts_dir(home),
            PathBuf::from("/Users/someone/.archestra/contexts")
        );
        assert_eq!(
            tray_lock_path(home),
            PathBuf::from("/Users/someone/.archestra/tray/tray.lock")
        );
        assert_eq!(
            tray_address_path(home),
            PathBuf::from("/Users/someone/.archestra/tray/tray.address")
        );
        assert_eq!(
            local_dir(home),
            PathBuf::from("/Users/someone/.archestra/local")
        );
        assert_eq!(
            local_server_path(home),
            PathBuf::from("/Users/someone/.archestra/local/server.json")
        );
    }
}
