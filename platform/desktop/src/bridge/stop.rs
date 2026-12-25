//! `archestra bridge stop`: turns the MCP bridge off. `archestra` in the
//! background stops it within a few seconds and keeps running, so the
//! program still updates itself.
//!
//! The MCP bridge stays off, also after a new login, until `archestra bridge
//! start`. The config file and the device key stay, so that start continues
//! with no sign-in. An MCP bridge that runs in a terminal (`--foreground`) is
//! not in the background: stop it there with Ctrl-C.

use std::process::ExitCode;

use crate::agent::autostart::AutostartError;
use crate::layout;

/// Runs `archestra bridge stop`. Nothing to stop is a success.
pub fn run() -> Result<ExitCode, AutostartError> {
    let home = std::env::home_dir().ok_or(AutostartError::NoHome)?;
    // The MCP bridge of the current context. With none: the config file of
    // before contexts.
    let config_path = crate::contexts::current_bridge_config(&home)
        .unwrap_or_else(|| layout::bridge_config_path(&home));
    let stopped = config_path.is_file()
        && super::turn_off(&config_path).map_err(AutostartError::StopRunning)?;
    println!("{}", report(stopped));
    Ok(ExitCode::SUCCESS)
}

fn report(stopped: bool) -> &'static str {
    if stopped {
        "Stopped the MCP bridge. `archestra bridge start` starts it again.\n\
         archestra still runs in the background and keeps itself up to date."
    } else {
        "The MCP bridge does not run in the background."
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_says_what_stop_did_and_that_archestra_keeps_running() {
        assert!(report(false).starts_with("The MCP bridge does not run"));
        let stopped = report(true);
        assert!(stopped.starts_with("Stopped the MCP bridge"));
        assert!(stopped.contains("archestra still runs in the background"));
    }
}
