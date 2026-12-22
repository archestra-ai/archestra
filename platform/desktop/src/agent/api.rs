//! The local API of the agent: what the tray icon asks it, on a channel
//! that only this user opens ([`crate::local_socket`]):
//! `~/.archestra/agent/agent.sock`, or on Windows the pipe that
//! `agent.address` names.
//!
//! One request per connection, one line of JSON each way:
//!
//! ```text
//! {"get":"state"}   -> {"format":1,"version":"0.6.0","observation":{...}|null,
//!                       "observation_age_seconds":12|null}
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
/// How long the tray icon waits for a read or a write: the agent answers
/// from memory.
const WAIT: Duration = Duration::from_secs(2);
/// How long the agent waits for the request of a run that connected, and
/// for it to take the answer. Shorter than [`WAIT`]: the agent answers one
/// run at a time, and a run that says nothing must not use up the wait of
/// the next one.
const SERVE_WAIT: Duration = Duration::from_millis(500);
/// The pause after the agent could not take a connection.
const ACCEPT_PAUSE: Duration = Duration::from_secs(1);

/// How old an observation may be: about two asks of the agent, with the
/// time of an ask. An older one says that its watch does not turn, and the
/// tray icon asks Archestra itself.
const FRESH_FOR: Duration = Duration::from_secs(180);

/// What the agent says of itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct State {
    pub format: u32,
    /// The version of the program that the agent runs.
    pub version: String,
    /// What it last found at the current Archestra. `None`: nothing yet.
    #[serde(default)]
    pub observation: Option<Observation>,
    /// How long ago it found it, in seconds.
    #[serde(default)]
    pub observation_age_seconds: Option<u64>,
}

impl State {
    /// The observation is older than the agent lets one get: its watch
    /// does not turn.
    pub fn is_stale(&self) -> bool {
        self.observation.is_some()
            && self
                .observation_age_seconds
                .is_some_and(|age| age > FRESH_FOR.as_secs())
    }

    /// The last look of the agent reached Archestra, with its ask for the
    /// proposals, and is not old: the agent sees Archestra as the tray icon
    /// would.
    pub fn sees_archestra(&self) -> bool {
        !self.is_stale()
            && self
                .observation
                .as_ref()
                .is_some_and(|observation| observation.reachable && !observation.proposals_failed)
    }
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
/// line and does not end the API. An error: the API does not run, as when
/// another agent of this user answers there already
/// ([`io::ErrorKind::AddrInUse`]).
pub fn serve(home: &Path, watch: Arc<Watch>) -> io::Result<()> {
    let mut listener = local_socket::Listener::bind(&endpoint(home), SERVE_WAIT)?;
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
                        tracing::warn!(%error, "the local API of the agent took no connection");
                        std::thread::sleep(ACCEPT_PAUSE);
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
        }) if what == "state" => {
            let (observation, age) = watch.last_and_age().unzip();
            serde_json::to_string(&State {
                format: FORMAT,
                version: crate::connect::plan::PROGRAM_VERSION.to_owned(),
                observation,
                observation_age_seconds: age.map(|age: Duration| age.as_secs()),
            })?
        }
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

/// An agent answers, and its last look reached Archestra, with its ask for
/// the proposals: it is the one that waits for the Nocturne proposals. One
/// that cannot (behind a proxy that only the session of the tray icon
/// knows, or with a credential store that does not give it the device key)
/// leaves them to the watch of the tray icon.
pub fn sees_archestra(home: &Path) -> bool {
    state(home).is_some_and(|state| state.sees_archestra())
}

/// Asks the agent to ask the current Archestra again now, as after a switch
/// or a run that changed what it offers. `false`: no agent answered.
pub fn ask_again(home: &Path) -> bool {
    ask(home, r#"{"ask":"again"}"#).is_ok_and(|reply| reply.contains(r#""ok":true"#))
}

#[cfg(all(test, any(unix, windows)))]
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
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(endpoint(home.path()).socket)
                .expect("the socket")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    /// The state says how old the observation is; one that the agent let
    /// get old, or that did not reach Archestra, is not one to rely on.
    #[test]
    fn an_old_observation_and_one_with_no_answer_are_not_relied_on() {
        let home = tempfile::tempdir().expect("home");
        assert!(!sees_archestra(home.path()), "no agent runs");
        let watch = Arc::new(Watch::default());
        serve(home.path(), Arc::clone(&watch)).expect("serve");
        assert!(!sees_archestra(home.path()), "nothing found yet");

        let found = Observation {
            reachable: true,
            ..Observation::unreachable("https://acme.example.com")
        };
        watch.keep(found.clone());
        let fresh = state(home.path()).expect("the state");
        assert!(fresh.observation_age_seconds.is_some_and(|age| age < 60));
        assert!(!fresh.is_stale() && fresh.sees_archestra());
        assert!(sees_archestra(home.path()));

        watch.keep(Observation::unreachable("https://acme.example.com"));
        assert!(!sees_archestra(home.path()), "Archestra did not answer");
        watch.keep(Observation {
            proposals_failed: true,
            ..found.clone()
        });
        assert!(
            !sees_archestra(home.path()),
            "the ask for the proposals got no answer"
        );

        watch.keep_from(found, FRESH_FOR + Duration::from_secs(5));
        let old = state(home.path()).expect("the state");
        assert!(old.is_stale() && !old.sees_archestra());

        // The state of an agent that does not say the age is taken as it is.
        let unaged: State = serde_json::from_str(
            r#"{"format":1,"version":"0.6.0","observation":{"baseUrl":"https://a.example.com","reachable":true}}"#,
        )
        .expect("a state");
        assert!(!unaged.is_stale() && unaged.sees_archestra());
    }

    /// A second agent of the same user does not take the API of the one
    /// that runs: the tray icon keeps reading the first.
    #[test]
    fn a_second_agent_does_not_take_the_api_of_the_first() {
        let home = tempfile::tempdir().expect("home");
        let first = Arc::new(Watch::default());
        serve(home.path(), Arc::clone(&first)).expect("serve");
        first.keep(Observation::unreachable("https://first.example.com"));

        let second = serve(home.path(), Arc::new(Watch::default()));
        assert_eq!(
            second.err().map(|error| error.kind()),
            Some(io::ErrorKind::AddrInUse)
        );
        let observed = state(home.path())
            .expect("the first agent answers")
            .observation
            .expect("what it found");
        assert_eq!(observed.base_url, "https://first.example.com");
    }

    /// A run that connects and says nothing does not hold the API: the
    /// agent stops waiting for it, and the tray icon gets its answer.
    #[test]
    fn a_run_that_says_nothing_does_not_hold_the_api() {
        let home = tempfile::tempdir().expect("home");
        serve(home.path(), Arc::new(Watch::default())).expect("serve");
        let silent = local_socket::connect(&endpoint(home.path()), WAIT).expect("connect");
        assert!(
            state(home.path()).is_some(),
            "the agent answers the next run"
        );
        drop(silent);
        assert!(state(home.path()).is_some());
    }
}
