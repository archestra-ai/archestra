//! Whether the setups of this computer still work in Archestra. An admin
//! can end one there (its LLM key is deleted, its MCP gateway is no longer
//! the person's), and nothing on this computer changes: the app then gets
//! refused while its receipt says that it is connected.
//!
//! Archestra answers for the setups of this computer's sign-in, in one call
//! that changes nothing there. Only an answer makes a setup an ended one. No
//! answer, an Archestra from before the route
//! ([`super::manifest::Manifest::setup_check`]) and a setup that it does not
//! speak of all leave the setup as its receipt has it.
//!
//! The call reads the sign-in from the credential store of the system: the
//! tray icon reads no secret, so it runs the program for it
//! (`archestra ended-setups`, [`run`]).

use std::path::Path;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

use super::apps::APPS;
use super::plan::Part;
use super::receipt::{self, Receipt};
use super::remote::{Remote, RemoteError, origin_of};
use crate::grant;

/// The command of [`run`]. The help does not show it.
pub const COMMAND: &str = "ended-setups";

const ROUTE: &str = "/api/client-connections/setups/check";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// How long an answer counts, for a process that asks again and again. A
/// setup ends seldom, and each computer asks.
const ASK_EVERY: Duration = Duration::from_secs(5 * 60);

/// The state of an ended setup, in the words of `archestra connect --list`.
pub const ENDED: &str = "No longer works";

/// A setup that no longer works in Archestra.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndedSetup {
    pub setup_id: String,
    /// Why, as Archestra says it: one sentence.
    pub reason: String,
    pub remedy: Remedy,
}

/// Who can make the app work again.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Remedy {
    /// An admin of Archestra.
    Admin,
    /// The person, with a new connect. Also a remedy that this program does
    /// not know: a connect says what is missing.
    #[serde(other)]
    Connect,
}

impl EndedSetup {
    /// What to do about it in a terminal.
    pub fn how_to(&self, app: &str) -> String {
        match self.remedy {
            Remedy::Connect => format!("Connect it again: `archestra connect {app}`"),
            Remedy::Admin => ASK_AN_ADMIN.to_owned(),
        }
    }
}

/// What to do about a setup that only an admin can bring back.
pub const ASK_AN_ADMIN: &str = "Ask an admin of your Archestra to give you access";

/// A setup to ask about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AskedSetup {
    pub setup_id: String,
    /// The parts that the app does not use on this computer, as when the
    /// person turned its LLM proxy off. The setup in Archestra still has
    /// them, and they do not end it.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub exclude: Vec<Part>,
}

impl AskedSetup {
    fn of(setup_id: &str, receipt: &Receipt) -> Self {
        // A receipt of an earlier program names no part: all may be in use.
        let known = !receipt.parts.is_empty() || !receipt.off.is_empty();
        let unused = |part: &Part| {
            known
                && !receipt
                    .parts
                    .iter()
                    .any(|status| status.part == part.name())
        };
        Self {
            setup_id: setup_id.to_owned(),
            exclude: [Part::Tools, Part::Proxy]
                .into_iter()
                .filter(unused)
                .collect(),
        }
    }
}

/// The setups of this computer that the Archestra at `base_url` can answer
/// for: those of the sign-in to it. Empty: this computer is not signed in
/// there, or no app is connected with that sign-in. It reads no secret.
pub fn setups_to_ask(home: &Path, base_url: &str) -> Vec<AskedSetup> {
    let origin = origin_of(base_url);
    if grant::signed_in(home, &origin).is_none() {
        return Vec::new();
    }
    APPS.iter()
        .filter_map(|app| receipt::load(home, app.id).ok().flatten())
        .filter(|receipt| origin_of(&receipt.base_url) == origin)
        .filter_map(|receipt| {
            grant::marked_setup(&receipt.revoke_token).map(|id| AskedSetup::of(id, &receipt))
        })
        .collect()
}

/// Asks the Archestra at `base_url` which of `setups` no longer work.
/// `None`: not known now, for any reason. It never signs in.
pub async fn ask(home: &Path, base_url: &str, setups: &[AskedSetup]) -> Option<Vec<EndedSetup>> {
    if setups.is_empty() {
        return Some(Vec::new());
    }
    match ask_archestra(home, base_url, setups).await {
        Ok(ended) => Some(ended),
        Err(error) => {
            tracing::debug!(%error, "whether the setups still work is not known");
            None
        }
    }
}

async fn ask_archestra(
    home: &Path,
    base_url: &str,
    setups: &[AskedSetup],
) -> Result<Vec<EndedSetup>, RemoteError> {
    let remote = Remote::with_timeouts(&origin_of(base_url), CONNECT_TIMEOUT, REQUEST_TIMEOUT)?
        .with_home(home);
    let token = remote.connect_token().await?;
    let answer = remote
        .post_signed_in(ROUTE, json!({ "token": token, "setups": setups }))
        .await?;
    let answer: Answer =
        serde_json::from_value(answer).map_err(|error| RemoteError::Unreadable {
            base_url: remote.base_url().to_owned(),
            reason: error.to_string(),
        })?;
    Ok(answer.ended(setups))
}

#[derive(Deserialize)]
struct Answer {
    setups: Vec<Checked>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Checked {
    setup_id: String,
    /// `null`: it works.
    #[serde(default)]
    ended: Option<End>,
}

#[derive(Deserialize)]
struct End {
    reason: String,
    remedy: Remedy,
}

impl Answer {
    /// The ended ones of the setups that were asked about.
    fn ended(self, asked: &[AskedSetup]) -> Vec<EndedSetup> {
        self.setups
            .into_iter()
            .filter(|checked| asked.iter().any(|one| one.setup_id == checked.setup_id))
            .filter_map(|checked| {
                let end = checked.ended?;
                Some(EndedSetup {
                    setup_id: checked.setup_id,
                    // One line of a menu or of a terminal.
                    reason: end
                        .reason
                        .split(|c: char| c.is_whitespace() || c.is_control())
                        .filter(|word| !word.is_empty())
                        .collect::<Vec<_>>()
                        .join(" "),
                    remedy: end.remedy,
                })
            })
            .collect()
    }
}

/// `archestra ended-setups <url>`, for the tray icon: the answer as one line
/// of JSON. `false`: not known, and nothing is printed.
pub fn run(base_url: &str) -> Result<bool, String> {
    let home = std::env::home_dir().ok_or("the home folder of this user is not known")?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    let setups = setups_to_ask(&home, base_url);
    let Some(ended) = runtime.block_on(ask(&home, base_url, &setups)) else {
        return Ok(false);
    };
    println!("{}", json!(ended));
    Ok(true)
}

/// The last answer of a process that looks about once a minute, so that it
/// asks only when the last ask is old ([`ASK_EVERY`]) or was about other
/// setups. An ask with no answer keeps the last answer, as it says nothing
/// of the setups, and waits as long for the next one: it can have opened the
/// prompt of a locked credential store, which must not come back each minute.
#[derive(Debug, Default)]
pub struct LastAnswer {
    asked: Option<Asked>,
    /// The origin that answered, and what it said.
    answer: Option<(String, Vec<EndedSetup>)>,
}

#[derive(Debug)]
struct Asked {
    origin: String,
    setups: Vec<AskedSetup>,
    at: Instant,
}

impl LastAnswer {
    /// The answer has to be asked for: nothing asked about these setups, or
    /// not for a while.
    pub fn is_due(&self, base_url: &str, setups: &[AskedSetup]) -> bool {
        !setups.is_empty()
            && !self.asked.as_ref().is_some_and(|last| {
                last.origin == origin_of(base_url)
                    && last.setups == setups
                    && last.at.elapsed() < ASK_EVERY
            })
    }

    /// The next look asks, however new the last ask is.
    pub fn ask_again(&mut self) {
        self.asked = None;
    }

    /// Keeps the answer of [`ask`] about `setups`.
    pub fn keep(
        &mut self,
        base_url: &str,
        setups: Vec<AskedSetup>,
        answer: Option<Vec<EndedSetup>>,
    ) {
        let origin = origin_of(base_url);
        if let Some(ended) = answer {
            self.answer = Some((origin.clone(), ended));
        }
        self.asked = Some(Asked {
            origin,
            setups,
            at: Instant::now(),
        });
    }

    /// The ended ones of `setups`, as the last answer has them.
    pub fn ended(&self, base_url: &str, setups: &[AskedSetup]) -> Vec<EndedSetup> {
        self.answer
            .iter()
            .filter(|(origin, _)| *origin == origin_of(base_url))
            .flat_map(|(_, ended)| ended)
            .filter(|ended| setups.iter().any(|one| one.setup_id == ended.setup_id))
            .cloned()
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const URL: &str = "https://acme.example.com";

    fn ids(ids: &[&str]) -> Vec<AskedSetup> {
        ids.iter()
            .map(|id| AskedSetup {
                setup_id: (*id).to_owned(),
                exclude: Vec::new(),
            })
            .collect()
    }

    fn ended(setup_id: &str) -> EndedSetup {
        EndedSetup {
            setup_id: setup_id.to_owned(),
            reason: "The key it used for the LLM proxy was deleted.".to_owned(),
            remedy: Remedy::Connect,
        }
    }

    #[test]
    fn only_a_setup_that_the_answer_says_has_ended_is_ended() {
        let answer: Answer = serde_json::from_value(json!({
            "setups": [
                { "setupId": "works", "ended": null },
                { "setupId": "ended", "ended": { "reason": "The key\nwas  deleted.\u{1b}", "remedy": "connect" } },
                { "setupId": "admin", "ended": { "reason": "No access.", "remedy": "admin" } },
                { "setupId": "later", "ended": { "reason": "New.", "remedy": "somethingNew" }, "more": 1 },
                { "setupId": "not-asked", "ended": { "reason": "Other.", "remedy": "admin" } },
            ],
        }))
        .expect("the answer");
        let found = answer.ended(&ids(&["works", "ended", "admin", "later", "left-out"]));
        let found: Vec<_> = found
            .iter()
            .map(|ended| (ended.setup_id.as_str(), ended.reason.as_str(), ended.remedy))
            .collect();
        assert_eq!(
            found,
            [
                ("ended", "The key was deleted.", Remedy::Connect),
                ("admin", "No access.", Remedy::Admin),
                ("later", "New.", Remedy::Connect),
            ]
        );
    }

    #[test]
    fn an_ended_setup_crosses_to_the_tray_icon_as_json() {
        let one = ended("s1");
        let text = json!([one]).to_string();
        assert!(text.contains(r#""remedy":"connect""#), "{text}");
        assert_eq!(
            serde_json::from_str::<Vec<EndedSetup>>(&text).expect("read"),
            [one]
        );
    }

    #[test]
    fn the_last_answer_is_asked_for_again_when_old_or_about_other_setups() {
        let mut last = LastAnswer::default();
        let one = ids(&["s1"]);
        assert!(!last.is_due(URL, &[]), "no setup: nothing to ask");
        assert!(last.is_due(URL, &one));
        last.keep(URL, one.clone(), Some(vec![ended("s1")]));
        assert!(!last.is_due(URL, &one));
        assert!(!last.is_due(&format!("{URL}/"), &one), "the same address");
        assert_eq!(last.ended(URL, &one), [ended("s1")]);

        // No answer keeps what the last one said, and waits as long: the ask
        // can have opened a prompt.
        last.ask_again();
        assert!(last.is_due(URL, &one));
        last.keep(URL, one.clone(), None);
        assert_eq!(last.ended(URL, &one), [ended("s1")]);
        assert!(!last.is_due(URL, &one));
        last.ask_again();
        assert!(last.is_due(URL, &one), "after a run of the program");

        // A new setup of the app, and another Archestra.
        assert!(last.is_due(URL, &ids(&["s2"])));
        assert!(last.ended(URL, &ids(&["s2"])).is_empty());
        assert!(last.ended("https://other.example.com", &one).is_empty());

        last.keep(URL, one.clone(), Some(Vec::new()));
        assert!(last.ended(URL, &one).is_empty(), "it works again");
    }

    #[test]
    fn with_no_sign_in_there_is_nothing_to_ask() {
        let home = tempfile::tempdir().expect("a scratch home");
        assert!(setups_to_ask(home.path(), URL).is_empty());
    }
}
