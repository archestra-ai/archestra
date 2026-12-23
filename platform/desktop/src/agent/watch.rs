//! What the agent learns of the current Archestra: its manifest and the
//! person's personal Nocturne proposals, asked about once a minute
//! ([`run`]). The agent is the one process of the program that asks
//! Archestra; the tray icon reads what it found through
//! [`super::api`].
//!
//! An [`Observation`] is plain data that crosses the local channel as JSON:
//! a field may be added, none renamed. What depends on this computer alone
//! (which setup is of an earlier revision) the tray icon reads itself.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::connect::manifest::{self, ManifestError};
use crate::connect::remote::Remote;
use crate::contexts;

/// How long one ask may take to connect, and in all.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// The wait between two asks of an Archestra that answers, and after one
/// that does not, before the jitter.
const ASK_EVERY: Duration = Duration::from_secs(60);
const ASK_AFTER_NO_ANSWER: Duration = Duration::from_secs(15);
/// How often [`run`] looks whether the current context changed.
const LOOK_EVERY: Duration = Duration::from_secs(2);

/// What one ask of an Archestra found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Observation {
    /// The address that was asked.
    pub base_url: String,
    /// It answered.
    pub reachable: bool,
    /// The apps that its manifest names. `None`: no manifest that this
    /// program reads (no answer, or a newer format).
    #[serde(default)]
    pub apps: Option<Vec<ObservedApp>>,
    /// It answered with no manifest, as an Archestra from before the
    /// command does.
    #[serde(default)]
    pub before_the_program: bool,
    /// It offers the sign-in of `archestra login`.
    #[serde(default)]
    pub sign_in: bool,
    /// The person's personal Nocturne proposals not applied yet, when this
    /// computer is signed in to it.
    #[serde(default)]
    pub proposals: Vec<ObservedProposal>,
    /// This computer is signed in to it, and the ask for the proposals got
    /// no answer: Archestra did not give one, or the credential store of
    /// the system did not give the device key. `proposals` are those of
    /// the look before, and the tray icon asks itself.
    #[serde(default)]
    pub proposals_failed: bool,
}

/// One app of the manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedApp {
    pub id: String,
    /// The admin shows it on the Connect page.
    pub enabled: bool,
    /// The program can set it up from the terminal.
    pub has_plan: bool,
    /// The revision of its setup.
    pub revision: u64,
    /// Its LLM proxy, where that needs an admin's key for it.
    #[serde(default)]
    pub proxy: Option<manifest::ProxyOffer>,
}

/// One Nocturne proposal, as the menu shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ObservedProposal {
    pub label: String,
    pub url: String,
}

impl Observation {
    /// The regular answer: the manifest of the Archestra was read, and the
    /// ask for the proposals was answered. The tray icon takes it as it is;
    /// for any other one it asks Archestra itself.
    pub fn is_whole(&self) -> bool {
        self.apps.is_some() && !self.proposals_failed
    }

    /// An Archestra that did not answer.
    pub fn unreachable(base_url: &str) -> Self {
        Self {
            base_url: base_url.to_owned(),
            reachable: false,
            apps: None,
            before_the_program: false,
            sign_in: false,
            proposals: Vec::new(),
            proposals_failed: false,
        }
    }
}

/// Asks the Archestra at `base_url` for its manifest, as a connect does
/// first, and for the person's proposals when this computer is signed in
/// there. Only the agent calls it: the ask for the proposals reads the
/// device key from the credential store of the system.
///
/// `last`: what the look before found. When the ask for the proposals gets
/// no answer, the ones that it found at this Archestra stay, and the
/// observation says so ([`Observation::proposals_failed`]).
pub async fn observe(home: &Path, base_url: &str, last: Option<&Observation>) -> Observation {
    let mut observation = observe_manifest(base_url).await;
    if observation.apps.is_some() {
        match proposals_in_time(home, base_url).await {
            Some(found) => observation.proposals = found,
            None => {
                observation.proposals_failed = true;
                observation.proposals = last
                    .filter(|last| last.base_url == base_url)
                    .map(|last| last.proposals.clone())
                    .unwrap_or_default();
            }
        }
    }
    observation
}

/// Asks the Archestra at `base_url` for its manifest, as a connect does
/// first, with no proposals. It keeps nothing: the tray icon keeps what an
/// Archestra offers in its context, from what it takes of this
/// ([`crate::tray::snapshot`]).
async fn observe_manifest(base_url: &str) -> Observation {
    let unreachable = Observation::unreachable(base_url);
    let Ok(remote) = Remote::with_timeouts(base_url, CONNECT_TIMEOUT, REQUEST_TIMEOUT) else {
        return unreachable;
    };
    match manifest::fetch(&remote).await {
        Ok(manifest) => Observation {
            reachable: true,
            apps: Some(
                manifest
                    .apps
                    .iter()
                    .map(|app| ObservedApp {
                        id: app.id.clone(),
                        enabled: app.enabled,
                        has_plan: app.has_plan,
                        revision: app.revision,
                        proxy: app.proxy,
                    })
                    .collect(),
            ),
            sign_in: manifest.cli_grant,
            ..unreachable
        },
        Err(ManifestError::Remote(_)) => unreachable,
        Err(ManifestError::NotOffered { .. }) => Observation {
            reachable: true,
            before_the_program: true,
            ..unreachable
        },
        // A newer format: what it offers is not known until the update.
        Err(ManifestError::NewerFormat { .. }) => Observation {
            reachable: true,
            ..unreachable
        },
    }
}

/// An ask for the proposals is in work. One that the credential store of
/// the system holds (it can wait for the person) keeps its thread: no
/// second one starts beside it.
static ASKS_PROPOSALS: AtomicBool = AtomicBool::new(false);

/// [`proposals`], for [`REQUEST_TIMEOUT`] at most, on a thread that may
/// wait: the watch goes on when the credential store or the grant of a
/// token does not answer. `None`: not known now (the ask got no answer or
/// took too long, or one before it did not end yet).
async fn proposals_in_time(home: &Path, base_url: &str) -> Option<Vec<ObservedProposal>> {
    if ASKS_PROPOSALS.swap(true, Ordering::AcqRel) {
        tracing::debug!("an earlier ask for the Nocturne proposals did not end yet");
        return None;
    }
    let runtime = tokio::runtime::Handle::current();
    let (home, base_url) = (home.to_owned(), base_url.to_owned());
    let asked = tokio::task::spawn_blocking(move || {
        let found = runtime.block_on(proposals(&home, &base_url));
        ASKS_PROPOSALS.store(false, Ordering::Release);
        found
    });
    match tokio::time::timeout(REQUEST_TIMEOUT, asked).await {
        Ok(Ok(found)) => found,
        Ok(Err(error)) => {
            ASKS_PROPOSALS.store(false, Ordering::Release);
            tracing::warn!(%error, "the ask for the Nocturne proposals ended early");
            None
        }
        Err(_) => {
            tracing::warn!("the ask for the Nocturne proposals took too long");
            None
        }
    }
}

/// The person's personal Nocturne proposals not applied yet: none when this
/// computer is not signed in there, or Archestra answered that it gives
/// none (it refused the device key, or it is older than the proposals).
/// `None`: it is signed in, and the ask got no answer (no network answer,
/// or no device key from the credential store). It never signs in.
async fn proposals(home: &Path, base_url: &str) -> Option<Vec<ObservedProposal>> {
    let api = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.by_address(base_url).cloned())
        .and_then(|context| crate::sessions::api::Api::new(home, &context).ok());
    let Some(api) = api.filter(crate::sessions::api::Api::is_signed_in) else {
        return Some(Vec::new());
    };
    match api.nocturne_proposals().await {
        Ok(found) => Some(
            found
                .iter()
                .map(|proposal| ObservedProposal {
                    label: crate::nocturne::menu_label(proposal),
                    url: proposal.url.clone(),
                })
                .collect(),
        ),
        Err(error) if error.is_transient() => {
            tracing::debug!(%error, "the ask for the Nocturne proposals got no answer");
            None
        }
        // An answer: none to show, as `archestra nocturne tray-list` has it.
        Err(error) => {
            tracing::debug!(%error, "Archestra gave no Nocturne proposals");
            Some(Vec::new())
        }
    }
}

/// The last observation, shared with [`super::api`], and a way to ask again
/// at once.
#[derive(Debug, Default)]
pub struct Watch {
    last: Mutex<Option<Kept>>,
    again: tokio::sync::Notify,
    /// The agent waits for the Nocturne proposals to apply
    /// ([`crate::nocturne::watch_in_agent`] says so).
    waits_for_proposals: AtomicBool,
}

/// An observation that the watch keeps.
#[derive(Debug)]
struct Kept {
    observation: Observation,
    at: std::time::Instant,
    /// How old it was when it was kept: zero, but for a test.
    age_then: Duration,
}

impl Watch {
    pub fn last(&self) -> Option<Observation> {
        self.last_and_age().map(|(observation, _)| observation)
    }

    /// The last observation, and how long ago it was made.
    pub fn last_and_age(&self) -> Option<(Observation, Duration)> {
        self.last
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .as_ref()
            .map(|kept| (kept.observation.clone(), kept.at.elapsed() + kept.age_then))
    }

    /// The next look asks the current Archestra at once.
    pub fn ask_again(&self) {
        self.again.notify_one();
    }

    /// The last look is the regular answer ([`Observation::is_whole`]) and
    /// not older than `fresh_for`.
    pub fn sees_archestra(&self, fresh_for: Duration) -> bool {
        self.last_and_age()
            .is_some_and(|(observation, age)| observation.is_whole() && age <= fresh_for)
    }

    /// The agent waits for the Nocturne proposals to apply.
    pub fn waits_for_proposals(&self) -> bool {
        self.waits_for_proposals.load(Ordering::SeqCst)
    }

    pub fn set_waits_for_proposals(&self, waits: bool) {
        self.waits_for_proposals.store(waits, Ordering::SeqCst);
    }

    pub(crate) fn keep(&self, observation: Observation) {
        self.keep_aged(observation, Duration::ZERO);
    }

    /// [`Watch::keep`], with an observation that was made `ago`.
    #[cfg(test)]
    pub(crate) fn keep_from(&self, observation: Observation, ago: Duration) {
        self.keep_aged(observation, ago);
    }

    fn keep_aged(&self, observation: Observation, age_then: Duration) {
        *self.last.lock().unwrap_or_else(PoisonError::into_inner) = Some(Kept {
            observation,
            at: std::time::Instant::now(),
            age_then,
        });
    }
}

/// The address of the current context. `None`: there is none.
fn current_base_url(home: &Path) -> Option<String> {
    contexts::load(home)
        .ready()
        .ok()?
        .current()
        .map(|context| context.base_url.clone())
}

/// Asks the current Archestra once a minute (15 seconds after no answer),
/// at once after a switch of the context and when [`Watch::ask_again`] is
/// called, and keeps what it found in `watch`. It does not return. The
/// agent runs it as a task of its own: a part of the agent that waits (for
/// the credential store of the system) does not hold it.
pub async fn run(home: std::path::PathBuf, watch: Arc<Watch>) {
    let home = home.as_path();
    let mut asked: Option<(String, std::time::Instant, Duration)> = None;
    loop {
        let current = current_base_url(home);
        let due = match (&current, &asked) {
            (None, _) => false,
            (Some(base_url), Some((last, at, wait))) => base_url != last || at.elapsed() >= *wait,
            (Some(_), None) => true,
        };
        if let Some(base_url) = current.filter(|_| due) {
            let observation = observe(home, &base_url, watch.last().as_ref()).await;
            let wait = if observation.reachable {
                ASK_EVERY
            } else {
                ASK_AFTER_NO_ANSWER
            };
            let wait = crate::update::jittered(wait, fastrand::f64());
            watch.keep(observation);
            asked = Some((base_url, std::time::Instant::now(), wait));
        }
        tokio::select! {
            () = tokio::time::sleep(LOOK_EVERY) => {}
            () = watch.again.notified() => {
                // Asked again: the next turn asks at once.
                asked = None;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An observation crosses the channel as JSON, and one of a later
    /// program with fields this one does not know is read all the same.
    #[test]
    fn an_observation_is_read_back_and_one_of_a_later_program_too() {
        let observation = Observation {
            apps: Some(vec![ObservedApp {
                id: "claude-code".to_owned(),
                enabled: true,
                has_plan: true,
                revision: 3,
                proxy: Some(manifest::ProxyOffer::NeedsKey),
            }]),
            sign_in: true,
            proposals: vec![ObservedProposal {
                label: "Fix the login".to_owned(),
                url: "https://acme.example.com/nocturne/1".to_owned(),
            }],
            reachable: true,
            ..Observation::unreachable("https://acme.example.com")
        };
        let text = serde_json::to_string(&observation).expect("json");
        assert_eq!(
            serde_json::from_str::<Observation>(&text).expect("read"),
            observation
        );
        let later: Observation = serde_json::from_str(
            r#"{"baseUrl":"https://acme.example.com","reachable":false,"later":1}"#,
        )
        .expect("a later program's");
        assert_eq!(later, Observation::unreachable("https://acme.example.com"));
    }
}
