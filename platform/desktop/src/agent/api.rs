//! The local API of the agent: what the tray icon asks it, on a channel
//! that only this user opens ([`crate::local_socket`]):
//! `~/.archestra/agent/agent.sock`, or on Windows the pipe that
//! `agent.address` names.
//!
//! One request per connection, one line of JSON each way:
//!
//! ```text
//! {"get":"state"}   -> {"format":1,"version":"0.6.0","observation":{...}|null}
//! {"ask":"again"}   -> {"ok":true}
//! ```
//!
//! `observation` is what the agent last found at the current Archestra
//! ([`super::watch::Observation`]). The names are a contract: a field may be
//! added, none renamed. An agent that does not answer (none runs, or one of
//! an older program, which has no API) is no error: the tray icon asks
//! Archestra itself then.

use std::io::{self, BufRead, BufReader, Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::watch::{Observation, Watch};
use crate::layout;
use crate::local_socket::{self, Endpoint};

/// The version of the answers.
const FORMAT: u32 = 1;
/// The longest line, in bytes.
const MAX_LINE: u64 = 1024 * 1024;
/// How long a read or a write waits: the agent answers from memory.
const WAIT: Duration = Duration::from_secs(2);

/// What the agent says of itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct State {
    pub format: u32,
    /// The version of the program that the agent runs.
    pub version: String,
    /// What it last found at the current Archestra. `None`: nothing yet.
    #[serde(default)]
    pub observation: Option<Observation>,
}

#[derive(Debug, Deserialize)]
struct Request {
    #[serde(default)]
    get: Option<String>,
    #[serde(default)]
    ask: Option<String>,
}

/// Where the agent takes requests.
fn endpoint(home: &Path) -> Endpoint {
    let folder = layout::agent_dir(home);
    Endpoint {
        socket: folder.join("agent.sock"),
        address: folder.join("agent.address"),
        pipe_prefix: r"\\.\pipe\archestra-agent-",
        foreground: false,
    }
}

/// Answers the requests of the tray icon until the agent ends, on a thread
/// of its own. A request that cannot be read is answered with an error
/// line and does not end the API.
pub fn serve(home: &Path, watch: Arc<Watch>) -> io::Result<()> {
    let mut listener = local_socket::Listener::bind(&endpoint(home), WAIT)?;
    std::thread::Builder::new()
        .name("agent-api".to_owned())
        .spawn(move || {
            loop {
                match listener.accept() {
                    Ok(mut stream) => {
                        if let Err(error) = answer(&mut stream, &watch) {
                            tracing::debug!(%error, "a request of the local API did not finish");
                        }
                    }
                    Err(error) => {
                        tracing::warn!(%error, "the local API of the agent stops");
                        return;
                    }
                }
            }
        })?;
    Ok(())
}

/// Reads one request and writes its answer.
fn answer(stream: &mut (impl Read + Write), watch: &Watch) -> io::Result<()> {
    let mut line = String::new();
    BufReader::new(Read::by_ref(stream).take(MAX_LINE)).read_line(&mut line)?;
    let reply = match serde_json::from_str::<Request>(&line) {
        Ok(Request {
            get: Some(what), ..
        }) if what == "state" => serde_json::to_string(&State {
            format: FORMAT,
            version: crate::connect::plan::PROGRAM_VERSION.to_owned(),
            observation: watch.last(),
        })?,
        Ok(Request {
            ask: Some(what), ..
        }) if what == "again" => {
            watch.ask_again();
            r#"{"ok":true}"#.to_owned()
        }
        _ => r#"{"error":"unknown request"}"#.to_owned(),
    };
    stream.write_all(format!("{reply}\n").as_bytes())?;
    stream.flush()
}

/// Sends one request and reads its answer line.
fn ask(home: &Path, request: &str) -> io::Result<String> {
    let mut stream = local_socket::connect(&endpoint(home), WAIT)?;
    stream.write_all(format!("{request}\n").as_bytes())?;
    stream.flush()?;
    let mut reply = String::new();
    BufReader::new(stream.take(MAX_LINE)).read_line(&mut reply)?;
    Ok(reply)
}

/// What the agent says of itself. `None`: no agent with an API answers.
pub fn state(home: &Path) -> Option<State> {
    let reply = ask(home, r#"{"get":"state"}"#).ok()?;
    serde_json::from_str::<State>(&reply)
        .ok()
        .filter(|state| state.format >= FORMAT)
}

/// Asks the agent to ask the current Archestra again now, as after a switch
/// or a run that changed what it offers. `false`: no agent answered.
pub fn ask_again(home: &Path) -> bool {
    ask(home, r#"{"ask":"again"}"#).is_ok_and(|reply| reply.contains(r#""ok":true"#))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    /// The tray icon asks the agent for its state and to ask again; no
    /// agent, or one that answers no line it reads, is no state.
    #[test]
    fn the_tray_reads_the_state_of_the_agent_over_the_local_channel() {
        let home = tempfile::tempdir().expect("home");
        assert_eq!(state(home.path()), None, "no agent runs");

        let watch = Arc::new(Watch::default());
        serve(home.path(), Arc::clone(&watch)).expect("serve");
        let first = state(home.path()).expect("the state");
        assert_eq!(first.format, FORMAT);
        assert_eq!(first.version, crate::connect::plan::PROGRAM_VERSION);
        assert_eq!(first.observation, None, "nothing asked yet");
        assert!(ask_again(home.path()));

        // An unknown request is answered, and the API goes on.
        assert!(
            ask(home.path(), r#"{"get":"later"}"#)
                .expect("an answer")
                .contains("error")
        );
        assert!(state(home.path()).is_some());

        // Only the user reads the channel.
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(endpoint(home.path()).socket)
            .expect("the socket")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
