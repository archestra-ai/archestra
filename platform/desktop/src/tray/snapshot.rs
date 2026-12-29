//! Reads the [`State`] of the menu from this computer, with the functions
//! that the commands use: the contexts (`contexts::list`), the receipts and
//! the status of each setup (`connect::status`), the MCP bridge as
//! `archestra bridge status` reads it, and the last check of the current
//! context's Archestra ([`check`]). It writes nothing.

use std::path::Path;
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

use super::actions::Runs;
use super::model::{
    Account, AppLine, AppStatus, Bridge, ContextLine, Contexts, Health, HostRun, LocalApp,
    McpServer, PRODUCT, ProposalLine, Reach, SessionsLine, Setup, Shared, Sign, State, Step,
};
use super::status::{NO_APP, setup_needs_person, setup_steps};
use crate::agent::watch::{CONNECT_TIMEOUT, Observation, REQUEST_TIMEOUT};
use crate::bridge::state_file;
use crate::connect::apps::{self, APPS, App, SharedSetup};
use crate::connect::command::CommandRunner;
use crate::connect::manifest::{self, ManifestError};
use crate::connect::paths::Environment;
use crate::connect::receipt::{self, Receipt, ReceiptError};
use crate::connect::remote::Remote;
use crate::connect::setup_check::{self, EndedSetup, LastAnswer};
use crate::connect::status::{self as setup, AppStatus as SetupStatus};
use crate::contexts::{self, BridgeControl, Listed, Offer, host_of};
use crate::update;

/// How long the tray icon waits before it asks the current Archestra
/// again: about a minute after an answer, about a quarter of one after
/// none, so that the icon and the menu follow the network soon in both
/// directions.
///
/// The wait is from 75% to 125% of that, by `chance` (from 0 to 1, a new
/// one for each wait), as the checks of the update spread theirs
/// ([`update::jittered`]).
pub fn check_wait(last: Option<&Check>, chance: f64) -> Duration {
    #[cfg(feature = "dev-commands")]
    if let Some(wait) = super::trace::check_every() {
        return wait;
    }
    let wait = match last {
        Some(check) if !check.reachable => CHECK_AFTER_NO_ANSWER,
        _ => CHECK_EVERY,
    };
    update::jittered(wait, chance)
}

/// The wait between two asks of an Archestra that answers, before the
/// jitter.
const CHECK_EVERY: Duration = Duration::from_secs(60);
/// The wait after no answer, before the jitter.
const CHECK_AFTER_NO_ANSWER: Duration = Duration::from_secs(15);

/// How often the tray icon asks the connected apps whether they are signed
/// in: it runs a command of each.
pub const ASK_APPS_INTERVAL: Duration = Duration::from_secs(10 * 60);

/// What the last ask of an Archestra said.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Check {
    pub base_url: String,
    /// It answered.
    pub reachable: bool,
    /// The apps that it lets this program connect. `None`: not known.
    pub offered: Option<Vec<String>>,
    /// The apps that it shows on its Connect page and has no plan for.
    pub page_only: Vec<String>,
    /// It offers the sign-in of `archestra login`.
    pub sign_in: bool,
    /// The apps connected to it by an earlier revision of their setup.
    pub outdated: Vec<String>,
    /// The person's personal Nocturne proposals not applied yet, when this
    /// computer is signed in to it.
    pub proposals: Vec<ProposalLine>,
    /// The setups of this computer that no longer work there.
    pub ended: Vec<EndedSetup>,
}

impl Check {
    /// The Archestra at `base_url` did not answer.
    fn unanswered(base_url: &str) -> Self {
        Self {
            base_url: base_url.to_owned(),
            reachable: false,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        }
    }

    /// The Archestra at `base_url` answered with `manifest`. What it
    /// offers is kept in its context ([`note_answer`]). With no proposals
    /// and no ended setups: [`check`] asks for them.
    fn answered(home: &Path, base_url: &str, manifest: &manifest::Manifest) -> Self {
        let offer = Offer::of(manifest);
        note_answer(home, base_url, &offer);
        Self {
            reachable: true,
            offered: Some(offer.apps),
            page_only: offer.page_only,
            sign_in: offer.sign_in,
            outdated: manifest
                .apps
                .iter()
                .filter(|app| {
                    receipt::load(home, &app.id)
                        .ok()
                        .flatten()
                        .is_some_and(|receipt| {
                            crate::connect::remote::origin_of(&receipt.base_url)
                                == crate::connect::remote::origin_of(base_url)
                                && receipt.revision < app.revision
                        })
                })
                .map(|app| app.id.clone())
                .collect(),
            ..Self::unanswered(base_url)
        }
    }

    /// The Archestra at `base_url` answered that it has no manifest, as one
    /// from before `archestra connect`: it is there, and each app is set up
    /// on its Connect page. One whose manifest was read before is no such
    /// Archestra: a proxy answered in its place, or it is starting. What it
    /// offers is then not in this answer, and its context keeps what it
    /// last said, until it answers so for minutes
    /// ([`contexts::note_no_manifest`]). `now`: in seconds since 1970.
    fn answered_no_manifest(home: &Path, base_url: &str, now: u64) -> Self {
        let there = Self {
            reachable: true,
            ..Self::unanswered(base_url)
        };
        let stands = contexts::note_no_manifest(home, base_url, now).unwrap_or_else(|error| {
            tracing::warn!(%error, "an answer with no manifest was not recorded");
            true
        });
        if stands {
            return there;
        }
        let offer = Offer::before_the_program();
        Self {
            offered: Some(offer.apps),
            page_only: offer.page_only,
            sign_in: offer.sign_in,
            ..there
        }
    }

    /// What the answer says that the Archestra offers this computer.
    /// `None`: it did not answer, or in a format that this program does not
    /// read.
    fn offer(&self) -> Option<Offer> {
        Some(Offer {
            apps: self.offered.clone()?,
            page_only: self.page_only.clone(),
            sign_in: self.sign_in,
        })
    }
}

/// What the current Archestra offers this computer: as the last check of it
/// says, else as its manifest last said (`kept`, from its context). So the menu lists the same apps before
/// the first check answers, and while the Archestra does not answer.
/// `None`: no manifest of it was read yet.
fn offer_of(kept: Option<&Offer>, check: Option<&Check>) -> Option<Offer> {
    check.and_then(Check::offer).or_else(|| kept.cloned())
}

/// The last check got an answer that offers the sign-in.
fn can_sign_in(check: Option<&Check>) -> bool {
    check.is_some_and(|check| check.reachable && check.sign_in)
}

/// The reach of the current Archestra, for a computer that is signed out of
/// it (`signed_out`) as well: one that answers with nothing to sign in with
/// (a proxy in its place, a format of a newer program) is out of reach.
/// "Not connected" would say that a click connects it, and none can now.
fn reach_of(check: Option<&Check>, signed_out: bool) -> Reach {
    match reach(check) {
        Reach::Reachable if signed_out && !can_sign_in(check) => Reach::Unreachable,
        reach => reach,
    }
}

/// This computer has a credential for the Archestra at `base_url`.
fn has_credential(home: &Path, base_url: &str) -> bool {
    crate::grant::signed_in(home, &crate::connect::remote::origin_of(base_url)).is_some()
}

/// Asks the Archestra at `base_url` itself for its manifest, as a connect
/// does first, and as the agent does ([`crate::agent::watch`]): where the
/// tray icon does not take what the agent found ([`super::look`]). The
/// proposals come from a run of the program ([`proposals`]): the tray icon
/// reads no secret.
pub fn check(home: &Path, base_url: &str) -> Check {
    let unreachable = Check::unanswered(base_url);
    let Ok(remote) = Remote::with_timeouts(base_url, CONNECT_TIMEOUT, REQUEST_TIMEOUT) else {
        return unreachable;
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return unreachable;
    };
    match runtime.block_on(manifest::fetch(&remote)) {
        Ok(manifest) => Check {
            proposals: proposals(home, base_url),
            ended: if manifest.setup_check {
                ended_setups(home, base_url)
            } else {
                Vec::new()
            },
            ..Check::answered(home, base_url, &manifest)
        },
        Err(ManifestError::Remote(_)) => {
            note_no_answer(home, base_url);
            unreachable
        }
        Err(ManifestError::NotOffered { .. }) => {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |since| since.as_secs());
            Check::answered_no_manifest(home, base_url, now)
        }
        // It answered, and needs a newer program: what it offers is not
        // known until `archestra` in the background updates the program.
        Err(ManifestError::NewerFormat { .. }) => {
            note_no_answer(home, base_url);
            Check {
                reachable: true,
                ..unreachable
            }
        }
    }
}

/// The person's personal Nocturne proposals not applied yet, for the menu:
/// none when this computer is not signed in or the ask fails. It never
/// signs in: `archestra nocturne list` does. Those whose Apply button was
/// clicked are applied by [`super::nocturne_watch`], not here. The ask
/// carries the device key, which is in the credential store of the system:
/// `archestra nocturne tray-list` asks, as the tray icon reads no secret.
fn proposals(home: &Path, base_url: &str) -> Vec<ProposalLine> {
    let signed_in = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.by_address(base_url).cloned())
        .and_then(|context| crate::sessions::api::Api::new(home, &context).ok())
        .is_some_and(|api| api.is_signed_in());
    if !signed_in {
        return Vec::new();
    }
    // The program of the tests is the test harness: it runs no command.
    if cfg!(test) {
        return Vec::new();
    }
    let program = super::child::ChildProgram::new(super::program_to_start(home));
    let ran = super::actions::Program::run(
        &program,
        &["nocturne".to_owned(), "tray-list".to_owned()],
        &super::actions::Cancel::after(REQUEST_TIMEOUT),
    );
    #[derive(serde::Deserialize)]
    struct Listed {
        label: String,
        url: String,
    }
    ran.lines
        .iter()
        .rev()
        .filter(|line| !line.error)
        .find_map(|line| serde_json::from_str::<Vec<Listed>>(&line.text).ok())
        .unwrap_or_default()
        .into_iter()
        .filter(|listed| is_page_link(&listed.url))
        .map(|listed| ProposalLine {
            label: listed.label,
            url: listed.url,
        })
        .collect()
}

/// What the Archestra at `base_url` last said of the setups of this
/// computer, for the checks of the tray icon itself ([`check`]).
static SETUPS: Mutex<Option<LastAnswer>> = Mutex::new(None);

/// The next [`check`] asks for the setups, however new the last ask is: a
/// run ended, and it can have connected one of the apps again.
pub fn ask_for_setups_again() {
    if let Some(last) = &mut *SETUPS.lock().unwrap_or_else(PoisonError::into_inner) {
        last.ask_again();
    }
}

/// The setups of this computer that no longer work at `base_url`: none when
/// this computer is not signed in there or no answer ever came. The ask
/// carries a token of the sign-in, which is in the credential store of the
/// system: `archestra ended-setups` asks, as the tray icon reads no secret.
fn ended_setups(home: &Path, base_url: &str) -> Vec<EndedSetup> {
    let setups = setup_check::setups_to_ask(home, base_url);
    let mut last = SETUPS.lock().unwrap_or_else(PoisonError::into_inner);
    let last = last.get_or_insert_default();
    // The program of the tests is the test harness: it runs no command.
    if !cfg!(test) && last.is_due(base_url, &setups) {
        let program = super::child::ChildProgram::new(super::program_to_start(home));
        let ran = super::actions::Program::run(
            &program,
            &[setup_check::COMMAND.to_owned(), base_url.to_owned()],
            &super::actions::Cancel::after(REQUEST_TIMEOUT),
        );
        let answer = ran
            .lines
            .iter()
            .rev()
            .filter(|line| !line.error)
            .find_map(|line| serde_json::from_str::<Vec<EndedSetup>>(&line.text).ok());
        last.keep(base_url, setups.clone(), answer);
    }
    last.ended(base_url, &setups)
}

/// What the menu takes from what the agent found at an Archestra
/// ([`crate::agent::watch`]), as [`check`] takes it from an answer of its
/// own. It keeps nothing ([`keep_offer`] does). Which app is connected by
/// an earlier revision of its setup comes from the receipts of this
/// computer.
pub fn check_of(home: &Path, observation: &Observation) -> Check {
    let base_url = observation.base_url.as_str();
    let apps = observation.apps.as_deref();
    let offer = match apps {
        Some(apps) => {
            let ids = |has_plan: bool| {
                apps.iter()
                    .filter(|app| app.enabled && app.has_plan == has_plan)
                    .map(|app| app.id.clone())
                    .collect()
            };
            Some(Offer {
                apps: ids(true),
                page_only: ids(false),
                sign_in: observation.sign_in,
            })
        }
        // An Archestra from before the command, and nothing that it
        // offered before stands: each app is set up on its Connect page.
        None if observation.before_the_program => Some(Offer::before_the_program()),
        // No answer, one in a format of a newer program, or one with no
        // manifest while what it offered before stands.
        None => None,
    };
    let (offered, page_only, sign_in) = match offer {
        Some(offer) => (Some(offer.apps), offer.page_only, offer.sign_in),
        None => (None, Vec::new(), false),
    };
    Check {
        reachable: observation.reachable,
        offered,
        page_only,
        sign_in,
        outdated: apps
            .unwrap_or_default()
            .iter()
            .filter(|app| {
                receipt::load(home, &app.id)
                    .ok()
                    .flatten()
                    .is_some_and(|receipt| {
                        crate::connect::remote::origin_of(&receipt.base_url)
                            == crate::connect::remote::origin_of(base_url)
                            && receipt.revision < app.revision
                    })
            })
            .map(|app| app.id.clone())
            .collect(),
        // A line of the menu opens its link: only one to a page.
        proposals: observation
            .proposals
            .iter()
            .filter(|proposal| is_page_link(&proposal.url))
            .map(|proposal| ProposalLine {
                label: proposal.label.clone(),
                url: proposal.url.clone(),
            })
            .collect(),
        ended: observation.ended_setups.clone(),
        ..Check::unanswered(base_url)
    }
}

/// Keeps what `check` says that its Archestra offers in the context, as
/// [`check`] does with an answer of its own: for a check that the tray icon
/// took from the agent.
pub fn keep_offer(home: &Path, check: &Check) {
    if let Some(offer) = check.offer() {
        note_answer(home, &check.base_url, &offer);
    }
}

/// A link to a page: `http` or `https`. The menu opens nothing else for a
/// proposal, whatever said its link.
fn is_page_link(url: &str) -> bool {
    let scheme = url.split_once("://").map(|(scheme, _)| scheme);
    scheme.is_some_and(|scheme| {
        scheme.eq_ignore_ascii_case("https") || scheme.eq_ignore_ascii_case("http")
    })
}

/// Whether the Archestra at `base_url` answers, as [`check`] finds it:
/// with its manifest, or as an Archestra from before the command or of a
/// newer format.
pub fn answers(base_url: &str) -> bool {
    let Ok(remote) = Remote::with_timeouts(base_url, CONNECT_TIMEOUT, REQUEST_TIMEOUT) else {
        return false;
    };
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return false;
    };
    !matches!(
        runtime.block_on(manifest::fetch(&remote)),
        Err(ManifestError::Remote(_))
    )
}

/// Whether the Archestra at `base_url` gives this computer a credential
/// (`archestra login`), as its manifest says. `None`: it gave no manifest
/// that this program reads.
pub fn offers_credential(base_url: &str) -> Option<bool> {
    let remote = Remote::with_timeouts(base_url, CONNECT_TIMEOUT, REQUEST_TIMEOUT).ok()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    match runtime.block_on(manifest::fetch(&remote)) {
        Ok(manifest) => Some(manifest.cli_grant),
        Err(_) => None,
    }
}

/// Keeps what the Archestra at `base_url` offers this computer in its
/// context. The menu reads it from there, so it has it at the next start of
/// the tray icon, after a switch back to this Archestra, and while this
/// Archestra does not answer.
fn note_answer(home: &Path, base_url: &str, offer: &Offer) {
    if let Err(error) = contexts::note_answer(home, base_url, offer) {
        tracing::warn!(%error, "what the deployment answered was not recorded");
    }
}

/// The Archestra at `base_url` did not answer, or not in a format that this
/// program reads: what its context keeps stands.
fn note_no_answer(home: &Path, base_url: &str) {
    if let Err(error) = contexts::note_no_answer(home, base_url) {
        tracing::warn!(%error, "a check with no answer was not recorded");
    }
}

/// What an app said of its setup ([`ask`]). Asking may take seconds, so
/// the tray icon asks off the thread of the menu and keeps the answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Asked {
    app: &'static str,
    /// The receipt it is about: its setup and the sign-in it recorded. A
    /// run that changed either makes the answer old.
    receipt: (String, Option<String>),
    status: SetupStatus,
    /// The Codex of the app that shares the settings, and has no setup of
    /// its own, is too old for the gateway of this one.
    other_too_old: bool,
}

/// Asks each app that is connected for the status of its setup
/// (`connect::status`): whether it is signed in, where its plan says how.
pub fn ask(env: &Environment, runner: &dyn CommandRunner) -> Vec<Asked> {
    APPS.iter()
        .filter_map(|app| {
            let receipt = receipt::load(env.home(), app.id).ok()??;
            Some(Asked {
                app: app.id,
                receipt: asked_about(&receipt),
                status: setup::status_of(env, runner, &receipt),
                other_too_old: other_too_old(app.id, &receipt, env, runner),
            })
        })
        .collect()
}

fn other_too_old(
    app: &str,
    receipt: &Receipt,
    env: &Environment,
    runner: &dyn CommandRunner,
) -> bool {
    apps::shares_settings_with(app, env).is_some_and(|other| {
        matches!(receipt::load(env.home(), other.id), Ok(None))
            && other.is_found(env, runner)
            && apps::too_old_for_the_tools(other.id, receipt, env, runner)
    })
}

fn asked_about(receipt: &Receipt) -> (String, Option<String>) {
    (
        receipt.setup_id.clone(),
        receipt
            .sign_in
            .as_ref()
            .map(|sign_in| sign_in.state.clone()),
    )
}

/// The setup of a receipt in the menu: as the app said it about this
/// receipt, else as the receipt recorded it. `ended`: the setups that no
/// longer work in Archestra. No step of such a one says what holds, and no
/// sign-in of the app brings it back.
fn setup_of(app: &str, receipt: &Receipt, asked: &[Asked], ended: &[EndedSetup]) -> Setup {
    if let Some(ended) = ended
        .iter()
        .find(|ended| ended.setup_id == receipt.setup_id)
    {
        return Setup {
            needs_person: true,
            ended: Some(ended.clone()),
            ..Setup::default()
        };
    }
    let about = asked_about(receipt);
    let status = asked
        .iter()
        .find(|asked| asked.app == app && asked.receipt == about)
        .map_or_else(|| setup::recorded(receipt), |asked| asked.status.clone());
    let sign_in_needed = !status.signed_in();
    Setup {
        steps: setup_steps(&status),
        sign_in_needed,
        needs_person: sign_in_needed || setup_needs_person(&status),
        ended: None,
    }
}

/// Where the state comes from.
pub struct Sources<'a> {
    pub env: &'a Environment,
    /// Finds the commands of the apps on `PATH`.
    pub runner: &'a dyn CommandRunner,
    pub bridge: &'a dyn BridgeControl,
    pub runs: &'a Runs,
    /// The last check; one of another address than the current context's
    /// is not used.
    pub check: Option<&'a Check>,
    /// What the apps said of their setups the last time they were asked.
    pub asked: &'a [Asked],
    /// The menu of this desktop draws a picture before a line
    /// ([`State::signs`]).
    pub signs: bool,
}

/// The state of the menu now.
pub fn read(sources: &Sources<'_>) -> State {
    let home = sources.env.home();
    let runs = sources.runs;
    let listed = match contexts::list(home) {
        Ok(listed) => listed,
        Err(error) => {
            return State {
                contexts: Contexts::Unreadable(error.to_string().replace('`', "")),
                reach: Reach::Unknown,
                apps: Vec::new(),
                bridge: Bridge::NotLinked,
                switching: runs.switching(),
                busy: runs.busy(),
                sessions: None,
                account: Account::NotOffered,
                knows_offer: false,
                can_sign_in: false,
                offers_now: false,
                has_credential: false,
                chosen_off: Vec::new(),
                proposals: Vec::new(),
                signs: sources.signs,
                host_run: None,
                shared_cancel: false,
                approval_waiting: false,
                host_failure: None,
                faded: false,
                local: local_app(),
            };
        }
    };
    let current = listed.iter().find(|context| context.current);
    let check = sources
        .check
        .filter(|check| current.is_some_and(|current| current.base_url == check.base_url));
    let offer = offer_of(current.and_then(|current| current.offer.as_ref()), check);
    let account = account(
        home,
        current.map(|current| current.base_url.as_str()),
        offer.as_ref(),
        runs,
    );
    let bridge = bridge(home, current, sources);
    let mut state = State {
        contexts: Contexts::Ready(
            listed
                .iter()
                .map(|context| ContextLine {
                    name: context.name.clone(),
                    base_url: context.base_url.clone(),
                    current: context.current,
                    connected: context.connected,
                })
                .collect(),
        ),
        reach: reach_of(check, account == Account::SignedOut),
        apps: with_shared_approval(
            with_failed_run_of_all(
                home,
                apps(
                    &listed,
                    offer.as_ref(),
                    check
                        .map(|check| check.ended.as_slice())
                        .unwrap_or_default(),
                    sources,
                ),
                sources.runs,
            ),
            sources.runs,
        ),
        bridge,
        switching: runs.switching(),
        busy: runs.busy(),
        sessions: sessions(home, runs),
        account,
        knows_offer: offer.is_some(),
        offers_now: check.is_some_and(|check| check.offer().is_some()),
        can_sign_in: can_sign_in(check),
        has_credential: current.is_some_and(|current| has_credential(home, &current.base_url)),
        chosen_off: crate::connect::choice::off(home),
        proposals: check
            .map(|check| check.proposals.clone())
            .unwrap_or_default(),
        signs: sources.signs,
        host_run: runs.host(),
        shared_cancel: false,
        approval_waiting: runs
            .statuses()
            .running(NO_APP)
            .is_some_and(|tracked| tracked.status().waiting_page().is_some()),
        host_failure: runs.host_failure(),
        faded: super::pulse::faded_now(),
        local: local_app(),
    };
    // A run of all clients that works on none of them yet has its own Cancel.
    state.shared_cancel = runs.shared_cancellable()
        && !state.apps.iter().any(|app| {
            app.cancellable
                && matches!(
                    app.status,
                    AppStatus::Connecting | AppStatus::Disconnecting | AppStatus::SigningIn
                )
        });
    state
}

/// The sessions of the current context, as the watch of the sessions last
/// counted them, and the upload that runs.
fn sessions(home: &Path, runs: &Runs) -> Option<SessionsLine> {
    let line = crate::sessions::tray_line(home)?;
    let uploading = runs.uploading().then(|| {
        crate::sessions::current_progress(home)
            .filter(|progress| progress.is_running() && progress.sessions_total > 0)
            .map_or_else(
                || "Uploading".to_owned(),
                |progress| {
                    format!(
                        "Uploading {} of {}",
                        (progress.sessions_done + progress.sessions_failed + 1)
                            .min(progress.sessions_total),
                        progress.sessions_total
                    )
                },
            )
    });
    Some(SessionsLine {
        waiting: line.waiting,
        periodic: line.periodic,
        uploading,
        checked: line.checked,
        uploaded: line.uploaded,
        left_out: line.left_out,
        failed: line.failed,
    })
}

/// The sign-in to the current deployment. It is read from this computer
/// alone: a sign-in that is there shows even before the first check, and
/// "Log in" shows once the deployment said that it offers it
/// ([`offer_of`]).
fn account(home: &Path, base_url: Option<&str>, offer: Option<&Offer>, runs: &Runs) -> Account {
    let Some(base_url) = base_url else {
        return Account::NotOffered;
    };
    // "Log in" in work: what it waits for, and its way out.
    if runs.logging_in() {
        let waiting = runs
            .statuses()
            .running(NO_APP)
            .is_some_and(|tracked| tracked.status().waiting_page().is_some());
        return Account::LoggingIn { waiting };
    }
    match crate::grant::signed_in(home, &crate::connect::remote::origin_of(base_url)) {
        Some(signed_in) => Account::SignedIn(signed_in.account.email),
        None if offer.is_some_and(|offer| offer.sign_in) => Account::SignedOut,
        None => Account::NotOffered,
    }
}

/// What a check says of the reach of its Archestra.
fn reach(check: Option<&Check>) -> Reach {
    match check {
        None => Reach::Unknown,
        Some(check) if check.reachable => Reach::Reachable,
        Some(_) => Reach::Unreachable,
    }
}

/// What the icon shows now: its tooltip, and the connection to Archestra
/// that its badge shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Face {
    pub tooltip: String,
    pub health: Health,
    /// The faded frame of the pulse of a badge that pulses (connecting),
    /// on the beat of [`super::pulse`].
    pub faded: bool,
}

/// The face of the icon now. Unlike [`read`] it reads only the contexts,
/// so that a timer may ask it every few seconds.
/// `host_run`: the host that a run in work connects, disconnects or removes
/// ([`super::actions::Runs::host`]). The icon follows it from the click on,
/// as the line of the host does: a host that a run disconnects is not
/// connected, and one that a run connects is connecting (also one that is
/// not the current one yet), whatever the last check of the host said.
pub fn face(home: &Path, check: Option<&Check>, host_run: Option<(&str, HostRun)>) -> Face {
    let contexts = match contexts::load(home).ready() {
        Ok(contexts) => contexts,
        Err(error) => {
            let state = State {
                contexts: Contexts::Unreadable(error.to_string().replace('`', "")),
                ..blank(Reach::Unknown, Vec::new())
            };
            return Face {
                tooltip: super::model::tooltip(&state),
                health: super::model::health(&state),
                faded: false,
            };
        }
    };
    let joining = match host_run {
        Some((base_url, HostRun::Connecting)) => contexts
            .contexts
            .iter()
            .find(|context| context.base_url == base_url),
        _ => None,
    };
    let leaving = match host_run {
        Some((base_url, HostRun::Disconnecting)) => Some(base_url),
        _ => None,
    };
    let current = joining.or_else(|| contexts.current()).cloned();
    let connected = joining.is_some()
        || (contexts.connected().is_some()
            && current
                .as_ref()
                .is_none_or(|current| Some(current.base_url.as_str()) != leaving));
    let check = check.filter(|check| {
        joining.is_none()
            && current
                .as_ref()
                .is_some_and(|current| current.base_url == check.base_url)
    });
    // It answers and signs this computer in, as it says now or said last,
    // and this computer has no credential for it (the person revoked it):
    // not connected, as the line of the host says.
    let signed_out = connected
        && check.is_some_and(|check| check.reachable)
        && current.as_ref().is_some_and(|current| {
            offer_of(current.offer(), check).is_some_and(|offer| offer.sign_in)
                && !has_credential(home, &current.base_url)
        });
    let state = blank(
        reach_of(check, signed_out),
        current
            .into_iter()
            .map(|current| ContextLine {
                name: current.name,
                base_url: current.base_url,
                current: true,
                connected,
            })
            .collect(),
    );
    if signed_out
        && can_sign_in(check)
        && let Contexts::Ready(lines) = &state.contexts
    {
        let shown = lines.first().map(ContextLine::shown).unwrap_or_default();
        return Face {
            tooltip: format!("{PRODUCT}\nNot connected to {shown}"),
            health: Health::NotConnected,
            faded: false,
        };
    }
    let health = super::model::health(&state);
    Face {
        tooltip: super::model::tooltip(&state),
        health,
        faded: health == Health::Connecting && super::pulse::faded_now(),
    }
}

/// The hosts window now: each host with its state, as the menu has it
/// ([`super::model::hosts_view`]), and when this computer last used its
/// sign-in there. It reads the contexts and the sign-in files of this
/// computer only, so the window can follow them every few seconds.
pub fn hosts(home: &Path, check: Option<&Check>, runs: &Runs) -> super::model::HostsView {
    let state = match contexts::list(home) {
        Ok(listed) => {
            let current = listed.iter().find(|context| context.current);
            let check = check
                .filter(|check| current.is_some_and(|current| current.base_url == check.base_url));
            let account = account(
                home,
                current.map(|current| current.base_url.as_str()),
                offer_of(current.and_then(|current| current.offer.as_ref()), check).as_ref(),
                runs,
            );
            let reach = reach_of(check, account == Account::SignedOut);
            State {
                busy: !runs.idle(),
                switching: runs.switching(),
                account,
                can_sign_in: can_sign_in(check),
                host_run: runs.host(),
                host_failure: runs.host_failure(),
                ..blank(
                    reach,
                    listed
                        .iter()
                        .map(|context| ContextLine {
                            name: context.name.clone(),
                            base_url: context.base_url.clone(),
                            current: context.current,
                            connected: context.connected,
                        })
                        .collect(),
                )
            }
        }
        Err(error) => State {
            contexts: Contexts::Unreadable(error.to_string().replace('`', "")),
            busy: !runs.idle(),
            ..blank(Reach::Unknown, Vec::new())
        },
    };
    super::model::hosts_view(&state, &sign_ins(home))
}

/// When each sign-in of this computer was last used, from the grant files
/// alone: no credential is read.
fn sign_ins(home: &Path) -> super::model::SignIns {
    super::model::SignIns {
        last_used: crate::grant::every_sign_in(home)
            .into_iter()
            .map(|signed_in| (signed_in.origin, signed_in.last_used_at))
            .collect(),
        now: std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |since| since.as_secs()),
    }
}

/// A state with the connection only: what [`face`] needs.
fn blank(reach: Reach, contexts: Vec<ContextLine>) -> State {
    State {
        reach,
        contexts: Contexts::Ready(contexts),
        apps: Vec::new(),
        bridge: Bridge::NotLinked,
        switching: false,
        busy: false,
        sessions: None,
        account: Account::NotOffered,
        knows_offer: false,
        can_sign_in: false,
        offers_now: false,
        has_credential: false,
        chosen_off: Vec::new(),
        proposals: Vec::new(),
        signs: false,
        host_run: None,
        shared_cancel: false,
        approval_waiting: false,
        host_failure: None,
        faded: false,
        local: LocalApp::None,
    }
}

/// The line of the local app that this tray icon serves.
fn local_app() -> LocalApp {
    #[cfg(unix)]
    {
        crate::local::tray::line()
    }
    #[cfg(not(unix))]
    {
        LocalApp::None
    }
}

/// Every app, in the order of the built-in list: connected, set up by an
/// earlier version, or what stands in the way of a connect: the Archestra
/// of the context does not offer it (`offer`: [`offer_of`]), has not said
/// yet what it offers, or this computer does not have it. One that is disconnected and that the
/// current deployment keeps the setup of says so. After them, the agents that the Connect
/// page sets up by hand, so that the list has every agent of that page:
/// one that the admin hides there is off here.
/// `ended`: the setups that no longer work there.
fn apps(
    listed: &[Listed],
    offer: Option<&Offer>,
    ended: &[EndedSetup],
    sources: &Sources<'_>,
) -> Vec<AppLine> {
    let home = sources.env.home();
    // The clients whose setup the current deployment keeps.
    let remembered: &[&crate::connect::apps::App] = listed
        .iter()
        .find(|context| context.current && context.keeps_setups)
        .map(|context| context.remembered.as_slice())
        .unwrap_or_default();
    // A run over the clients of the deployment: each client that it works
    // on says so, the others say what they are.
    let operation = sources.runs.statuses().running(NO_APP);
    // What each line says while no run works on its app.
    let resting = |app: &App, loaded: &Result<Option<Receipt>, ReceiptError>| match loaded {
        Ok(Some(receipt)) => {
            let of = listed
                .iter()
                .find(|context| context.apps.iter().any(|of| of.id == app.id));
            match of {
                Some(context) if context.current => AppStatus::Connected,
                Some(context) => AppStatus::ConnectedElsewhere(crate::contexts::names::shown(
                    &context.name,
                    &context.base_url,
                )),
                None => AppStatus::ConnectedElsewhere(host_of(&receipt.base_url)),
            }
        }
        // A receipt that cannot be read is a setup: the commands
        // say what is wrong with it.
        Err(_) => AppStatus::Connected,
        Ok(None) if crate::connect::legacy::find(app.id, sources.env).is_some() => {
            AppStatus::EarlierVersion
        }
        Ok(None) => {
            let names = |ids: &[String]| ids.iter().any(|id| id == app.id);
            // What the deployment does not let the program
            // connect comes first: the menu has no line for
            // it, on this computer or not. Nor while the
            // deployment has not said what it offers: a line
            // that shows on a guess goes away again at its answer.
            let Some(offer) = offer else {
                return AppStatus::NotKnown;
            };
            if names(&offer.page_only) {
                AppStatus::PageOnly
            } else if !names(&offer.apps) {
                AppStatus::Disabled
            } else if !app.is_found(sources.env, sources.runner) {
                AppStatus::NotInstalled
            } else if remembered.iter().any(|kept| kept.id == app.id) {
                AppStatus::Remembered
            } else {
                AppStatus::NotConnected
            }
        }
    };
    let found: Vec<_> = APPS
        .iter()
        .map(|app| {
            let loaded = receipt::load(home, app.id);
            let resting = resting(app, &loaded);
            let setup = match &loaded {
                Ok(Some(receipt)) => Some(setup_of(app.id, receipt, sources.asked, ended)),
                _ => None,
            };
            Found {
                app,
                receipt: loaded.ok().flatten(),
                resting,
                setup,
            }
        })
        .collect();
    let shared: Vec<Option<Shared>> = found
        .iter()
        .map(|one| shared_with(one, &found, sources))
        .collect();
    found
        .into_iter()
        .zip(shared)
        .map(|(found, shared)| {
            let Found {
                app,
                resting,
                setup,
                ..
            } = found;
            // Connected through the setup of another client, with none of
            // its own.
            let resting = match &shared {
                Some(Shared::Whole { .. }) => AppStatus::Connected,
                _ => resting,
            };
            let in_operation = operation.as_ref().and_then(|tracked| {
                let status = tracked.status();
                let leaving = status.in_work_of(app.id)?;
                Some(if status.cancelling() {
                    AppStatus::Cancelling
                } else if leaving {
                    AppStatus::Disconnecting
                } else {
                    AppStatus::Connecting
                })
            });
            let operating = in_operation.is_some();
            // Only what still holds: signed out, nothing connects on its own.
            let waits = listed
                .iter()
                .find(|context| context.current)
                .filter(|_| resting == AppStatus::NotConnected)
                .filter(|current| has_credential(home, &current.base_url))
                .and_then(|current| sources.runs.wait_of(&current.base_url, app.id));
            let connected_here = resting == AppStatus::Connected;
            let status = match sources.runs.app(app.id).or(in_operation) {
                // A connect of no single app says "Connecting" of every
                // client until its own status names the ones it works on.
                // Meanwhile a client that the menu does not list (not on
                // this computer, not offered) stays off it, and a connected
                // one stays connected: the run has not touched them.
                Some(_)
                    if !operating
                        && sources.runs.connects_all()
                        && (unlisted(&resting) || connected_here) =>
                {
                    resting
                }
                Some(busy) => busy,
                None => resting,
            };
            AppLine {
                id: app.id,
                label: app.label,
                status,
                connected_here,
                setup,
                shared,
                waits,
                run: run_steps(sources.env.home(), sources.runs, app.id),
                part_run: sources.runs.part(app.id),
                cancellable: sources.runs.can_cancel(app.id),
            }
        })
        .collect()
}

/// A client as the files of this computer say it, before the runs.
struct Found {
    app: &'static App,
    receipt: Option<Receipt>,
    resting: AppStatus,
    setup: Option<Setup>,
}

/// What the setup of another client, on the same settings and connected to
/// the current deployment, gives to `one`, which is on this computer and
/// has no setup of its own.
fn shared_with(one: &Found, found: &[Found], sources: &Sources<'_>) -> Option<Shared> {
    if !matches!(one.resting, AppStatus::NotConnected | AppStatus::Remembered)
        || !one.app.installed(sources.env, sources.runner)
    {
        return None;
    }
    // The shell may give Codex a folder of its own (`CODEX_HOME`): until it
    // answered, whether the two share one is a guess.
    if one.app.desktop.is_none() && sources.env.shell_pending() {
        return None;
    }
    let with = apps::shares_settings_with(one.app.id, sources.env)?;
    let other = found
        .iter()
        .find(|other| other.app.id == with.id && other.resting == AppStatus::Connected)?;
    let receipt = other.receipt.as_ref()?;
    Some(match apps::shared_setup(one.app.id, receipt) {
        SharedSetup::Whole => Shared::Whole {
            with: with.label,
            setup: other.setup.clone()?,
            too_old: sources.asked.iter().any(|asked| {
                asked.app == with.id && asked.receipt == asked_about(receipt) && asked.other_too_old
            }),
        },
        SharedSetup::ToolCallsUnseen => Shared::ToolCallsUnseen {
            with: with.label,
            change: apps::change_for_codex(
                receipt,
                &crate::connect::choice::off(sources.env.home()),
            ),
        },
    })
}

/// The menu has no line for a client of this status: it is not on this
/// computer, the deployment does not let the program connect it, or the
/// deployment has not said yet.
fn unlisted(status: &AppStatus) -> bool {
    matches!(
        status,
        AppStatus::Disabled | AppStatus::PageOnly | AppStatus::NotInstalled | AppStatus::NotKnown
    )
}

/// The steps of the run of the app that is in work: its own, or those of
/// a connect that picks the apps.
fn run_steps(home: &Path, runs: &Runs, app: &str) -> Vec<Step> {
    let board = runs.statuses();
    // A run of no single app has one approval for all clients: it shows
    // once ([`with_shared_approval`]), not under each.
    let (tracked, shared) = match board.running(app) {
        Some(tracked) => (tracked, false),
        None => match board.running(NO_APP) {
            Some(tracked) => (tracked, true),
            None => return failed_end(home, runs, app),
        },
    };
    tracked
        .status()
        .rows_of(app)
        .into_iter()
        .filter(|row| !(shared && row.label == super::status::APPROVAL_LABEL))
        .map(|row| Step {
            label: row.label,
            state: row.state,
            sign: row.sign,
            note: row.note,
            part: row.part,
        })
        .collect()
}

/// The approval in the browser of a run of no single app, once: under the
/// first client the menu lists.
fn with_shared_approval(mut apps: Vec<AppLine>, runs: &Runs) -> Vec<AppLine> {
    let Some(tracked) = runs.statuses().running(NO_APP) else {
        return apps;
    };
    let listed = apps.iter().position(|app| !unlisted(&app.status));
    let carrier = listed.or(if apps.is_empty() { None } else { Some(0) });
    let Some(carrier) = carrier else {
        return apps;
    };
    let approval: Vec<Step> = tracked
        .status()
        .rows_of(apps[carrier].id)
        .into_iter()
        .filter(|row| row.label == super::status::APPROVAL_LABEL)
        .map(|row| Step {
            label: row.label,
            state: row.state,
            sign: row.sign,
            note: row.note,
            part: row.part,
        })
        .collect();
    let run = &mut apps[carrier].run;
    let rest = std::mem::take(run);
    *run = approval;
    run.extend(rest);
    apps
}

/// A run of no single app (Connect all, a sign-in, a switch) that failed
/// leaves its end once in the Clients submenu, until the next such run: no
/// notification says why any more. Also with no client to list: the menu
/// shows it alone then.
fn with_failed_run_of_all(home: &Path, mut apps: Vec<AppLine>, runs: &Runs) -> Vec<AppLine> {
    if runs.statuses().running(NO_APP).is_some() {
        return apps;
    }
    let failed = failed_end(home, runs, NO_APP);
    if failed.is_empty() {
        return apps;
    }
    // The first client the menu lists that has no end of its own, else any
    // client with none: the menu shows the steps of a client it does not
    // list on their own.
    let listed = |app: &AppLine| !unlisted(&app.status);
    let carrier = apps
        .iter()
        .position(|app| listed(app) && app.run.is_empty())
        .or_else(|| apps.iter().position(|app| app.run.is_empty()));
    if let Some(carrier) = carrier {
        apps[carrier].run = failed;
    }
    apps
}

/// A failure of `app` that ended at `ended` is old news: the setup of the
/// app was written since (a connect by a run of all clients, or one that
/// connected it by itself), or a run of all clients went well since.
fn overtaken(home: &Path, runs: &Runs, app: &str, ended: Option<std::time::SystemTime>) -> bool {
    let Some(ended) = ended else {
        return false;
    };
    let written_since = std::fs::metadata(receipt::receipt_path(home, app))
        .and_then(|metadata| metadata.modified())
        .is_ok_and(|written| written > ended);
    written_since || runs.shared_success_after(ended)
}

/// The end of the last run of `app` when it failed, until the next run of
/// the app: the tray icon shows no notification, so the menu is the one
/// place that says why (a denied approval, a connect that failed).
fn failed_end(home: &Path, runs: &Runs, app: &str) -> Vec<Step> {
    let Some(tracked) = runs.statuses().get(app) else {
        return Vec::new();
    };
    let status = tracked.status();
    if !status.failed() || overtaken(home, runs, app, status.ended_at()) {
        return Vec::new();
    }
    let view = status.view();
    vec![Step {
        label: view.title,
        state: String::new(),
        sign: Sign::Failed,
        note: view.plain_body.or(view.body),
        part: None,
    }]
}

/// The MCP bridge of the current context, as `archestra bridge status`
/// says it.
fn bridge(home: &Path, current: Option<&Listed>, sources: &Sources<'_>) -> Bridge {
    let linked = current.is_some_and(|current| current.bridge);
    // A start has Cancel: the one of a computer that is not linked waits
    // for the person in the browser.
    if sources.runs.bridge_starting() {
        return Bridge::Starting { linked };
    }
    if sources.runs.bridge() || sources.runs.switching() {
        return Bridge::Busy;
    }
    if !linked {
        return Bridge::NotLinked;
    }
    let status = sources.bridge.status(home).unwrap_or_else(|error| {
        tracing::debug!(%error, "the MCP bridge could not be asked how it runs");
        crate::agent::autostart::Status { running: false }
    });
    if !status.running {
        return Bridge::Stopped;
    }
    let config = contexts::current_bridge_config(home);
    let servers = config
        .as_deref()
        .and_then(|config| state_file::read(&state_file::path_beside(config)))
        .and_then(|state| state.servers)
        .map(|servers| {
            let channels = config.as_deref().map(channels).unwrap_or_default();
            servers
                .into_iter()
                .map(|server| McpServer {
                    // The file of an older program has no ids: by the name.
                    channel: server
                        .channel
                        .or_else(|| channels.get(&server.name).cloned()),
                    name: server.name,
                    state: server.state,
                    error: server.error,
                })
                .collect()
        });
    Bridge::Running { servers }
}

/// The id of the catalog item of each MCP server of the config file, by
/// its name: the line of a server opens the page of its catalog item. For
/// the state file of an older program, which does not have the ids.
fn channels(config: &Path) -> std::collections::HashMap<String, String> {
    let Ok(Some(config)) = crate::bridge::config::Config::load(config) else {
        return std::collections::HashMap::new();
    };
    let mcp = config.mcp;
    let commands = mcp
        .commands
        .into_iter()
        .map(|entry| (entry.name, entry.channel));
    let urls = mcp
        .server_urls
        .into_iter()
        .map(|entry| (entry.name, entry.channel));
    commands.chain(urls).collect()
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::path::PathBuf;

    use super::*;

    /// What the agent found becomes the check that an answer to the tray
    /// icon itself gives: the apps with a plan and those of the Connect
    /// page, the sign-in, and nothing offered where the answer has no
    /// manifest that stands in for it.
    #[test]
    fn what_the_agent_found_is_a_check_as_of_an_answer() {
        use crate::agent::watch::ObservedApp;

        let home = tempfile::tempdir().expect("home");
        let url = "https://acme.example.com";
        let app = |id: &str, enabled: bool, has_plan: bool| ObservedApp {
            id: id.to_owned(),
            enabled,
            has_plan,
            revision: 1,
        };
        let answered = check_of(
            home.path(),
            &Observation {
                reachable: true,
                apps: Some(vec![
                    app("claude-code", true, true),
                    app("cursor", true, false),
                    app("codex", false, true),
                ]),
                sign_in: true,
                ..Observation::unreachable(url)
            },
        );
        assert!(answered.reachable && answered.sign_in);
        assert_eq!(
            answered.offered.as_deref(),
            Some(&["claude-code".to_owned()][..])
        );
        assert_eq!(answered.page_only, ["cursor"]);
        assert_eq!(
            answered.offer(),
            Some(Offer {
                apps: vec!["claude-code".to_owned()],
                page_only: vec!["cursor".to_owned()],
                sign_in: true,
            })
        );

        // An Archestra from before the command, with nothing that stands.
        let before = check_of(
            home.path(),
            &Observation {
                reachable: true,
                before_the_program: true,
                ..Observation::unreachable(url)
            },
        );
        assert_eq!(before.offer(), Some(Offer::before_the_program()));

        // An answer with no manifest that this program reads, and none:
        // what the context keeps stands, and the check offers nothing.
        let there = check_of(
            home.path(),
            &Observation {
                reachable: true,
                ..Observation::unreachable(url)
            },
        );
        assert!(there.reachable);
        assert_eq!(there.offer(), None);
        assert_eq!(
            check_of(home.path(), &Observation::unreachable(url)),
            Check::unanswered(url)
        );
    }

    /// A proposal of the menu opens its link, so only a link to a page is
    /// a line: what else an observation names is left out.
    #[test]
    fn only_a_proposal_with_a_link_to_a_page_is_a_line() {
        let home = tempfile::tempdir().expect("home");
        let proposal = |url: &str| crate::agent::watch::ObservedProposal {
            label: "rule to ~/.claude/CLAUDE.md".to_owned(),
            url: url.to_owned(),
        };
        let observation = Observation {
            reachable: true,
            proposals: vec![
                proposal("https://acme.example.com/nocturne/proposals/1"),
                proposal(r"\\host\share\run.exe"),
                proposal("file:///Applications/Calculator.app"),
                proposal("HTTP://localhost:3000/nocturne/proposals/2"),
                proposal("archestra://connect"),
            ],
            ..Observation::unreachable("https://acme.example.com")
        };
        let lines: Vec<String> = check_of(home.path(), &observation)
            .proposals
            .into_iter()
            .map(|line| line.url)
            .collect();
        assert_eq!(
            lines,
            [
                "https://acme.example.com/nocturne/proposals/1",
                "HTTP://localhost:3000/nocturne/proposals/2",
            ]
        );
    }
    use crate::agent::autostart::Status;

    /// A failure of a client is old news once its setup was written after it,
    /// or a run of all clients went well after it.
    #[test]
    fn a_failure_that_a_later_run_overtook_shows_no_more() {
        use super::super::status::{End, RunStatus};
        let home = tempfile::tempdir().expect("home");
        let runs = Runs::default();
        let failed = runs.statuses().put(
            "claude-code",
            RunStatus::connect(Some(("claude-code", "Claude Code"))),
        );
        failed.update(|status| {
            status.finish(
                End::not_connected(&[], false, Some("it did not answer".to_owned())),
                false,
            );
        });
        assert_eq!(run_steps(home.path(), &runs, "claude-code").len(), 1);
        std::thread::sleep(Duration::from_millis(20));
        // A run of all clients that failed after it says nothing of it.
        let all = runs.statuses().put(NO_APP, RunStatus::connect(None));
        all.update(|status| {
            status.finish(
                End::not_connected(&[], false, Some("it did not answer".to_owned())),
                false,
            );
        });
        assert_eq!(run_steps(home.path(), &runs, "claude-code").len(), 1);
        // One went well after it (the end of a run notes it).
        runs.note_shared_success(std::time::SystemTime::now());
        assert!(run_steps(home.path(), &runs, "claude-code").is_empty());
        // A later run of all clients that fails does not bring it back.
        let again = runs.statuses().put(NO_APP, RunStatus::connect(None));
        again.update(|status| {
            status.finish(
                End::not_connected(&[], false, Some("it did not answer".to_owned())),
                false,
            );
        });
        assert!(run_steps(home.path(), &runs, "claude-code").is_empty());

        // The setup of the client was written after its failure.
        let other = tempfile::tempdir().expect("home");
        let runs = Runs::default();
        let failed = runs
            .statuses()
            .put("codex", RunStatus::connect(Some(("codex", "Codex"))));
        failed.update(|status| {
            status.finish(
                End::not_connected(&[], false, Some("it did not answer".to_owned())),
                false,
            );
        });
        assert_eq!(run_steps(other.path(), &runs, "codex").len(), 1);
        std::thread::sleep(Duration::from_millis(20));
        write_receipt(other.path(), "codex", "https://acme.example.com");
        assert!(run_steps(other.path(), &runs, "codex").is_empty());
    }

    /// The approval of a run of no single app shows once, under the first
    /// client listed, not under each client.
    #[test]
    fn a_shared_approval_shows_once() {
        let runs = Runs::default();
        runs.statuses()
            .put(NO_APP, super::super::status::RunStatus::connect(None));
        let approval = |steps: &[Step]| {
            steps
                .iter()
                .filter(|step| step.label == super::super::status::APPROVAL_LABEL)
                .count()
        };
        let line = |id: &'static str, status: AppStatus| AppLine {
            id,
            label: id,
            status,
            connected_here: false,
            setup: None,
            shared: None,
            waits: None,
            run: run_steps(Path::new("/nowhere"), &runs, id),
            part_run: None,
            cancellable: false,
        };
        let apps = with_shared_approval(
            vec![
                line("cursor", AppStatus::NotInstalled),
                line("claude-code", AppStatus::NotConnected),
                line("codex", AppStatus::NotConnected),
            ],
            &runs,
        );
        let counts: Vec<usize> = apps.iter().map(|app| approval(&app.run)).collect();
        assert_eq!(counts, [0, 1, 0]);
    }

    /// A run of a client that failed leaves its end under the client in the
    /// menu, until the next run: no notification says why any more.
    #[test]
    fn a_failed_run_leaves_its_end_under_its_client() {
        let runs = Runs::default();
        assert!(run_steps(Path::new("/nowhere"), &runs, "claude-code").is_empty());
        let tracked = runs.statuses().put(
            "claude-code",
            super::super::status::RunStatus::connect(Some(("claude-code", "Claude Code"))),
        );
        tracked.update(|status| {
            status.finish(
                super::super::status::End::not_connected(
                    &[],
                    false,
                    Some("it did not answer".to_owned()),
                ),
                false,
            );
        });
        let steps = run_steps(Path::new("/nowhere"), &runs, "claude-code");
        assert_eq!(steps.len(), 1, "{steps:?}");
        assert_eq!(steps[0].sign, Sign::Failed);
        assert_eq!(steps[0].label, "Your apps are not connected");
        // A run that went well leaves nothing: the line of the client says
        // its state.
        tracked.update(|status| {
            status.finish(super::super::status::End::signed_in("Claude Code"), false);
        });
        assert!(run_steps(Path::new("/nowhere"), &runs, "claude-code").is_empty());

        // A run of no single app that failed shows once, under the first
        // client the menu lists.
        let all = runs
            .statuses()
            .put(NO_APP, super::super::status::RunStatus::connect(None));
        all.update(|status| {
            status.finish(
                super::super::status::End::not_connected(
                    &[],
                    false,
                    Some("it did not answer".to_owned()),
                ),
                false,
            );
        });
        let line = |id: &'static str, status: AppStatus| AppLine {
            id,
            label: id,
            status,
            connected_here: false,
            setup: None,
            shared: None,
            waits: None,
            run: Vec::new(),
            part_run: None,
            cancellable: false,
        };
        let apps = with_failed_run_of_all(
            Path::new("/nowhere"),
            vec![
                line("cursor", AppStatus::NotInstalled),
                line("claude-code", AppStatus::NotConnected),
                line("codex", AppStatus::NotConnected),
            ],
            &runs,
        );
        assert!(apps[0].run.is_empty());
        assert_eq!(apps[1].run.len(), 1);
        assert!(apps[2].run.is_empty());
    }
    use crate::connect::command::{CommandEnv, CommandOutput};
    use crate::connect::paths::Paths;
    use crate::connect::plan::PROGRAM_VERSION;
    use crate::connect::receipt::{RECEIPT_FORMAT, Receipt};
    use crate::contexts::Contexts as Store;
    use crate::layout;
    use crate::tray::model::Sign;

    /// Finds the commands named, and runs nothing.
    struct Commands(&'static [&'static str]);

    impl CommandRunner for Commands {
        fn find(&self, name: &str, _env: &CommandEnv) -> Option<PathBuf> {
            self.0
                .contains(&name)
                .then(|| PathBuf::from(format!("/usr/bin/{name}")))
        }

        fn run(&self, _: &Path, _: &[String], _: &CommandEnv) -> std::io::Result<CommandOutput> {
            unreachable!("a look at the computer runs nothing")
        }
    }

    /// The MCP bridge as the OS would say it.
    struct BridgeAnswer(Cell<Status>);

    impl BridgeControl for BridgeAnswer {
        fn status(&self, _home: &Path) -> Result<Status, String> {
            Ok(self.0.get())
        }
        fn start(&self, _: &Path, _: &Path) -> Result<(), String> {
            unreachable!()
        }
    }

    fn write_receipt(home: &Path, app: &str, base_url: &str) {
        Receipt {
            format: RECEIPT_FORMAT,
            client_id: app.to_owned(),
            deployment_id: None,
            base_url: base_url.to_owned(),
            setup_id: "setup".to_owned(),
            revision: 1,
            connected_at: "2026-12-11T12:00:00Z".to_owned(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths: Paths::default(),
            undo: Vec::new(),
            revoke_token: "token".to_owned(),
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
            origins: Vec::new(),
        }
        .save(home)
        .expect("a receipt");
    }

    /// What a deployment that connects these apps offers, with no app on
    /// its Connect page only and no sign-in.
    fn offers(apps: &[&str]) -> Offer {
        Offer {
            apps: apps.iter().map(|app| (*app).to_owned()).collect(),
            page_only: Vec::new(),
            sign_in: false,
        }
    }

    /// `acme` (current, linked, "Archestra") and `staging`. The manifest of
    /// `acme` last said that it connects every app; `staging` never
    /// answered.
    fn home() -> tempfile::TempDir {
        let home = tempfile::tempdir().expect("home");
        let mut store = Store::empty();
        let acme = store.add("https://acme.example.com", Some("acme"));
        store.add("https://staging.example.com", Some("staging"));
        let context = store.by_id_mut(&acme).expect("acme");
        let every: Vec<&str> = APPS.iter().map(|app| app.id).collect();
        context.hear_offer(offers(&every));
        context.app_name = Some("Acme AI".to_owned());
        context.bridge_config = Some(context.new_bridge_config());
        let config = context.bridge_config_path(home.path()).expect("config");
        store.current = Some(acme);
        contexts::save(home.path(), &store).expect("contexts");
        std::fs::create_dir_all(config.parent().expect("folder")).expect("folder");
        std::fs::write(&config, "linked").expect("config");
        std::fs::write(
            state_file::path_beside(&config),
            r#"{"servers":[{"name":"files","state":"running","error":null}],"update":{"version":"0.3.1","auto":false}}"#,
        )
        .expect("state");
        home
    }

    fn read_with(home: &Path, status: Status, check: Option<&Check>, runs: &Runs) -> State {
        read_asked(home, status, check, runs, &[])
    }

    fn read_asked(
        home: &Path,
        status: Status,
        check: Option<&Check>,
        runs: &Runs,
        asked: &[Asked],
    ) -> State {
        let env = Environment::new(home);
        read(&Sources {
            env: &env,
            runner: &Commands(&["claude", "codex", "cursor"]),
            bridge: &BridgeAnswer(Cell::new(status)),
            runs,
            check,
            asked,
            signs: false,
        })
    }

    const RUNNING: Status = Status { running: true };

    /// Gives the setup of `app` the LLM proxy, on or off here.
    fn with_proxy(home: &Path, app: &str, on: bool) {
        let mut receipt = receipt::load(home, app)
            .expect("a receipt")
            .expect("a receipt");
        receipt.parts = vec![receipt::PartStatus {
            part: "proxy".to_owned(),
            label: "LLM proxy".to_owned(),
            state: receipt::PART_DONE.to_owned(),
            detail: None,
        }];
        receipt.off.clear();
        if !on {
            receipt.turn_off(&[crate::connect::plan::Part::Proxy]);
        }
        receipt.save(home).expect("a receipt");
    }

    fn line(home: &Path, id: &str) -> AppLine {
        read_with(home, RUNNING, None, &Runs::default())
            .apps
            .into_iter()
            .find(|app| app.id == id)
            .expect("the app")
    }

    /// A client that waits to connect on its own says why, at the deployment
    /// it waits for and while this computer is signed in to it.
    #[test]
    fn a_client_that_waits_says_why_while_it_can_connect() {
        use super::super::model::Waits;
        let home = home();
        let runs = Runs::default();
        let waits_of = |home: &Path, runs: &Runs| {
            read_with(home, RUNNING, None, runs)
                .apps
                .into_iter()
                .find(|app| app.id == "codex")
                .expect("the app")
                .waits
        };
        let waits = |home: &Path| waits_of(home, &runs);
        runs.note_wait("https://acme.example.com", "codex", Waits::Closed);
        assert_eq!(waits(home.path()), None, "not signed in");
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        assert_eq!(waits(home.path()), Some(Waits::Closed));
        write_receipt(home.path(), "codex", "https://acme.example.com");
        assert_eq!(waits(home.path()), None, "connected");
        std::fs::remove_file(receipt::receipt_path(home.path(), "codex")).expect("off");
        let elsewhere = Runs::default();
        elsewhere.note_wait("https://other.example.com", "codex", Waits::Closed);
        assert_eq!(
            waits_of(home.path(), &elsewhere),
            None,
            "another deployment"
        );
    }

    /// ChatGPT's setup is in the settings that Codex reads: Codex is
    /// connected with none of its own, also with the LLM proxy.
    #[test]
    fn codex_is_connected_through_the_setup_of_chatgpt() {
        let home = home();
        assert_eq!(line(home.path(), "codex").status, AppStatus::NotConnected);
        write_receipt(home.path(), "chatgpt", "https://acme.example.com");
        for proxy in [false, true] {
            with_proxy(home.path(), "chatgpt", proxy);
            let chatgpt = line(home.path(), "chatgpt");
            let codex = line(home.path(), "codex");
            assert_eq!(codex.status, AppStatus::Connected, "proxy: {proxy}");
            assert!(codex.connected_here);
            assert_eq!(codex.setup, None);
            assert_eq!(
                codex.shared,
                Some(Shared::Whole {
                    with: "ChatGPT",
                    setup: chatgpt.setup.expect("setup"),
                    too_old: false
                })
            );
            // The one that has the setup shares nothing.
            assert_eq!(chatgpt.shared, None);
        }
        // A setup of another deployment connects neither one here.
        write_receipt(home.path(), "chatgpt", "https://staging.example.com");
        let codex = line(home.path(), "codex");
        assert_eq!(
            (codex.status, codex.shared),
            (AppStatus::NotConnected, None)
        );
    }

    /// ChatGPT's setup may wait for the person, or be for a newer Codex
    /// than the person's own: Codex is then no better off.
    #[test]
    fn codex_says_what_the_setup_of_chatgpt_does_not_give_it() {
        use crate::connect::receipt::{PART_DONE, PartStatus, SIGN_IN_NEEDED, SignInStatus};

        /// A `codex` that says this version.
        struct Version(&'static str);
        impl CommandRunner for Version {
            fn find(&self, name: &str, _: &CommandEnv) -> Option<PathBuf> {
                (name == "codex").then(|| PathBuf::from("/usr/bin/codex"))
            }
            fn run(
                &self,
                _: &Path,
                args: &[String],
                _: &CommandEnv,
            ) -> std::io::Result<CommandOutput> {
                assert_eq!(args, ["--version"]);
                Ok(CommandOutput {
                    success: true,
                    code: Some(0),
                    output: format!("codex-cli {}\n", self.0),
                })
            }
        }

        let home = home();
        write_receipt(home.path(), "chatgpt", "https://acme.example.com");
        let mut receipt = receipt::load(home.path(), "chatgpt")
            .expect("load")
            .expect("a receipt");
        receipt.parts = vec![PartStatus {
            part: "tools".to_owned(),
            label: "Tools".to_owned(),
            state: PART_DONE.to_owned(),
            detail: None,
        }];
        receipt.save(home.path()).expect("save");
        let env = Environment::new(home.path());
        let shared = |asked: &[Asked]| {
            let state = read_asked(home.path(), RUNNING, None, &Runs::default(), asked);
            let codex = state.apps.into_iter().find(|app| app.id == "codex");
            match codex.expect("Codex").shared {
                Some(Shared::Whole { setup, too_old, .. }) => (setup.sign_in_needed, too_old),
                other => panic!("{other:?}"),
            }
        };
        for (version, too_old) in [("0.151.9", true), ("0.152.0", false), ("nightly", false)] {
            let asked = ask(&env, &Version(version));
            assert_eq!(shared(&asked), (false, too_old), "{version}");
        }

        // A gateway with a sign-in of its own needs no newer Codex.
        receipt.sign_in = Some(SignInStatus {
            state: SIGN_IN_NEEDED.to_owned(),
            at: None,
            argv: None,
            how_to: "Sign in from the app.".to_owned(),
            check: None,
            terminal: false,
            sign_out: None,
        });
        receipt.save(home.path()).expect("save");
        let asked = ask(&env, &Version("0.151.9"));
        assert_eq!(shared(&asked), (true, false));
    }

    /// With a `CODEX_HOME` of its own, Codex does not read what ChatGPT's
    /// setup wrote. Until the user's shell has said whether it sets one, the
    /// menu claims nothing.
    #[test]
    fn codex_with_a_folder_of_its_own_shares_no_setup() {
        let home = home();
        write_receipt(home.path(), "chatgpt", "https://acme.example.com");
        for env in [
            Environment::new(home.path()).with("CODEX_HOME", home.path().join("work")),
            Environment::new(home.path()).with_shell_pending(),
        ] {
            let state = read(&Sources {
                env: &env,
                runner: &Commands(&["codex"]),
                bridge: &BridgeAnswer(Cell::new(RUNNING)),
                runs: &Runs::default(),
                check: None,
                asked: &[],
                signs: false,
            });
            let codex = state.apps.iter().find(|app| app.id == "codex").unwrap();
            assert_eq!(
                (&codex.status, &codex.shared),
                (&AppStatus::NotConnected, &None)
            );
        }
    }

    /// Codex's setup connects ChatGPT too, but for the LLM proxy: Codex
    /// makes its tool calls direct in the launcher of the shell, which
    /// ChatGPT never runs. A ChatGPT that is not installed has no line.
    #[cfg(target_os = "macos")]
    #[test]
    fn chatgpt_is_connected_through_the_setup_of_codex_unless_the_proxy_is_on() {
        let home = home();
        write_receipt(home.path(), "codex", "https://acme.example.com");
        // The folder of its data that a removed app leaves is no app.
        std::fs::create_dir_all(
            home.path()
                .join("Library/Application Support/com.openai.chat"),
        )
        .expect("data");
        assert_eq!(line(home.path(), "chatgpt").shared, None);

        std::fs::create_dir_all(home.path().join("Applications/ChatGPT.app/Contents/MacOS"))
            .expect("the app");
        with_proxy(home.path(), "codex", false);
        let chatgpt = line(home.path(), "chatgpt");
        assert_eq!(chatgpt.status, AppStatus::Connected);
        assert_eq!(
            chatgpt.shared,
            Some(Shared::Whole {
                with: "Codex",
                setup: line(home.path(), "codex").setup.expect("setup"),
                too_old: false
            })
        );

        // This setup has no tools: with ChatGPT's in its place, Codex would
        // get them, which is for the person to say.
        with_proxy(home.path(), "codex", true);
        let chatgpt = line(home.path(), "chatgpt");
        assert_eq!(chatgpt.status, AppStatus::NotConnected);
        assert!(!chatgpt.connected_here);
        let unseen = |change| {
            Some(Shared::ToolCallsUnseen {
                with: "Codex",
                change,
            })
        };
        assert_eq!(
            chatgpt.shared,
            unseen(Some(apps::CodexChange::PartsComeBack))
        );
        crate::connect::choice::set(home.path(), crate::connect::plan::Part::Tools, false)
            .expect("chosen");
        assert_eq!(line(home.path(), "chatgpt").shared, unseen(None));
    }

    /// Each server line opens the catalog item that the state file names.
    /// Two servers of the same name keep their own items; the file of an
    /// older program has no ids, and the config file gives them by name.
    #[test]
    fn a_server_line_has_the_catalog_item_of_its_state_file() {
        let home = home();
        let config = contexts::current_bridge_config(home.path()).expect("config");
        std::fs::write(
            &config,
            "control_plane:\n  base_url: https://acme.example.com\n  tunnel_id: tunnel_0123456789abcdef0123456789abcdef\n  api_key: archestra_dev_1\nmcp:\n  commands:\n  - channel: by-name\n    name: Old\n    command: old-server\n    enabled: true\n  server_urls: []\n",
        )
        .expect("config");
        std::fs::write(
            state_file::path_beside(&config),
            r#"{"servers":[{"name":"Docs","state":"running","error":null,"channel":"first"},{"name":"Docs","state":"running","error":null,"channel":"second"},{"name":"Old","state":"running","error":null}],"update":null}"#,
        )
        .expect("state");
        let state = read_with(home.path(), RUNNING, None, &Runs::default());
        let Bridge::Running {
            servers: Some(servers),
        } = state.bridge
        else {
            panic!("a running bridge with servers: {:?}", state.bridge);
        };
        let channels: Vec<Option<&str>> = servers
            .iter()
            .map(|server| server.channel.as_deref())
            .collect();
        assert_eq!(channels, [Some("first"), Some("second"), Some("by-name")]);
    }

    #[test]
    fn the_state_comes_from_the_contexts_the_receipts_and_the_bridge() {
        let home = home();
        write_receipt(home.path(), "claude-code", "https://acme.example.com");
        write_receipt(home.path(), "codex", "https://staging.example.com");
        write_receipt(home.path(), "pi", "https://other.example.com");
        let state = read_with(home.path(), RUNNING, None, &Runs::default());

        // Every app of the program, in their order: this computer has
        // Cursor (its folder) and none of the others without a setup.
        let line = |id: &str| {
            let app = state.apps.iter().find(|app| app.id == id).expect("app");
            (app.label, app.status.clone(), app.setup.clone())
        };
        assert_eq!(
            state.apps.iter().map(|app| app.id).collect::<Vec<_>>(),
            crate::connect::apps::listed_ids().collect::<Vec<_>>()
        );
        assert_eq!(
            line("claude-code"),
            ("Claude Code", AppStatus::Connected, Some(Setup::default()))
        );
        assert_eq!(line("cursor"), ("Cursor", AppStatus::NotConnected, None));
        assert_eq!(
            line("codex"),
            (
                "Codex",
                AppStatus::ConnectedElsewhere("staging".to_owned()),
                Some(Setup::default())
            )
        );
        assert_eq!(
            line("pi"),
            (
                "Pi",
                AppStatus::ConnectedElsewhere("other.example.com".to_owned()),
                Some(Setup::default())
            )
        );
        assert_eq!(
            line("opencode"),
            ("OpenCode", AppStatus::NotInstalled, None)
        );
        assert_eq!(
            state.bridge,
            Bridge::Running {
                servers: Some(vec![crate::tray::model::McpServer {
                    name: "files".to_owned(),
                    state: "running".to_owned(),
                    error: None,
                    channel: None,
                }]),
            }
        );
        // No check ended yet.
        assert_eq!(state.reach, Reach::Unknown);
    }

    /// The steps of a setup come from `connect::status`: what the app said
    /// about this receipt, else what the receipt recorded.
    #[test]
    fn the_setup_of_an_app_is_what_its_receipt_or_the_app_says() {
        use crate::connect::receipt::{
            PART_DONE, PartStatus, SIGN_IN_NEEDED, SIGNED_IN, SignInStatus,
        };

        let home = home();
        write_receipt(home.path(), "claude-code", "https://acme.example.com");
        let mut receipt = receipt::load(home.path(), "claude-code")
            .expect("load")
            .expect("a receipt");
        receipt.parts = vec![PartStatus {
            part: "tools".to_owned(),
            label: "Tools".to_owned(),
            state: PART_DONE.to_owned(),
            detail: None,
        }];
        receipt.sign_in = Some(SignInStatus {
            state: SIGN_IN_NEEDED.to_owned(),
            at: None,
            argv: None,
            how_to: "Sign in from the app.".to_owned(),
            check: None,
            terminal: false,
            sign_out: None,
        });
        receipt.save(home.path()).expect("save");
        let claude = |state: &State| state.apps[0].clone();

        let state = read_with(home.path(), RUNNING, None, &Runs::default());
        let needed = Setup {
            steps: vec![
                Step::of("Tools", "Connected", Sign::On).for_part("tools"),
                Step::of("Connection to the MCP gateway", "Needed", Sign::Needs),
            ],
            sign_in_needed: true,
            needs_person: true,
            ended: None,
        };
        assert_eq!(claude(&state).setup, Some(needed.clone()));

        // The app said it is signed in, about this receipt.
        let env = Environment::new(home.path());
        let mut asked = ask(&env, &Commands(&[]));
        assert_eq!(asked.len(), 1);
        asked[0]
            .status
            .sign_in
            .as_mut()
            .expect("sign-in")
            .status
            .state = SIGNED_IN.to_owned();
        let state = read_asked(home.path(), RUNNING, None, &Runs::default(), &asked);
        assert!(!claude(&state).setup.expect("setup").sign_in_needed);

        // A run changed the receipt since: the answer is old.
        receipt.setup_id = "setup-2".to_owned();
        receipt.save(home.path()).expect("save");
        let state = read_asked(home.path(), RUNNING, None, &Runs::default(), &asked);
        assert_eq!(claude(&state).setup, Some(needed));
    }

    /// The setup that a check of the current Archestra names as ended is so
    /// in the menu, whatever its receipt recorded. A check with no answer,
    /// or one of another setup, leaves it as it is.
    #[test]
    fn a_setup_that_the_check_names_no_longer_works_in_the_menu() {
        use crate::connect::setup_check::Remedy;

        let home = home();
        write_receipt(home.path(), "claude-code", "https://acme.example.com");
        let setup_id = receipt::load(home.path(), "claude-code")
            .expect("load")
            .expect("a receipt")
            .setup_id;
        let ended = |setup_id: &str| EndedSetup {
            setup_id: setup_id.to_owned(),
            reason: "The key it used for the LLM proxy was deleted.".to_owned(),
            remedy: Remedy::Connect,
        };
        let claude = |observation: &Observation| {
            let check = check_of(home.path(), observation);
            let state = read_with(home.path(), RUNNING, Some(&check), &Runs::default());
            let app = state.apps[0].clone();
            (app.status, app.setup.expect("a setup"))
        };
        let answered = |ended_setups: Vec<EndedSetup>| Observation {
            reachable: true,
            apps: Some(Vec::new()),
            ended_setups,
            ..Observation::unreachable("https://acme.example.com")
        };

        assert_eq!(
            claude(&answered(vec![ended(&setup_id)])),
            (
                AppStatus::Connected,
                Setup {
                    needs_person: true,
                    ended: Some(ended(&setup_id)),
                    ..Setup::default()
                }
            )
        );
        let as_recorded = (AppStatus::Connected, Setup::default());
        assert_eq!(claude(&answered(vec![ended("another")])), as_recorded);
        assert_eq!(claude(&answered(Vec::new())), as_recorded);
        let offline = Observation::unreachable("https://acme.example.com");
        assert_eq!(claude(&offline), as_recorded);
    }

    #[test]
    fn the_last_check_says_what_archestra_offers_and_whether_it_answered() {
        let home = home();
        let check = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: false,
            offered: Some(vec!["claude-code".to_owned(), "opencode".to_owned()]),
            page_only: vec!["cursor".to_owned(), "chatgpt".to_owned()],
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        };
        let stopped = Status { running: false };
        let state = read_with(home.path(), stopped, Some(&check), &Runs::default());
        assert_eq!(state.reach, Reach::Unreachable);
        let status = |state: &State, id: &str| {
            state
                .apps
                .iter()
                .find(|app| app.id == id)
                .expect("app")
                .status
                .clone()
        };
        // Every app has its status. Offered and on this computer; offered
        // and not on it; on the Connect page only, on this computer and not;
        // not offered.
        assert_eq!(state.apps.len(), APPS.len());
        assert_eq!(status(&state, "claude-code"), AppStatus::NotConnected);
        assert_eq!(status(&state, "opencode"), AppStatus::NotInstalled);
        assert_eq!(status(&state, "cursor"), AppStatus::PageOnly);
        assert_eq!(status(&state, "chatgpt"), AppStatus::PageOnly);
        assert_eq!(status(&state, "codex"), AppStatus::Disabled);
        assert_eq!(status(&state, "kilo"), AppStatus::Disabled);
        assert_eq!(state.bridge, Bridge::Stopped);

        // It answers again.
        let answered = Check {
            reachable: true,
            ..check.clone()
        };
        let state = read_with(home.path(), stopped, Some(&answered), &Runs::default());
        assert_eq!(state.reach, Reach::Reachable);

        // A check of another Archestra is not this one's: whether this one
        // answers is not known, and its apps are the ones its manifest
        // last said.
        let other = Check {
            base_url: "https://staging.example.com".to_owned(),
            ..check
        };
        let state = read_with(home.path(), stopped, Some(&other), &Runs::default());
        assert_eq!(state.reach, Reach::Unknown);
        assert_eq!(status(&state, "codex"), AppStatus::NotConnected);
    }

    fn statuses(state: &State) -> Vec<(&'static str, AppStatus)> {
        state
            .apps
            .iter()
            .map(|app| (app.id, app.status.clone()))
            .collect()
    }

    /// The menu lists the apps by what the manifest of the deployment last
    /// said, kept in its context: the same before the first check answers
    /// (the start of the tray icon, a switch to the deployment), while the
    /// deployment does not answer, and while it answers in a format that
    /// this program does not read. Before this, each of them listed every
    /// app on this computer, and the answer took the others away again.
    #[test]
    fn the_apps_are_the_ones_the_deployment_last_offered_while_it_has_not_answered() {
        let home = home();
        let stopped = Status { running: false };
        let answered = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: true,
            offered: Some(vec!["claude-code".to_owned(), "opencode".to_owned()]),
            page_only: vec!["cursor".to_owned(), "chatgpt".to_owned()],
            sign_in: true,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        };
        contexts::note_answer(
            home.path(),
            &answered.base_url,
            &answered.offer().expect("it answered"),
        )
        .expect("kept");
        let read = |check: Option<&Check>| read_with(home.path(), stopped, check, &Runs::default());
        let with_the_answer = read(Some(&answered));
        assert_eq!(
            statuses(&with_the_answer)
                .into_iter()
                .filter(|(_, status)| !unlisted(status))
                .collect::<Vec<_>>(),
            [("claude-code", AppStatus::NotConnected)]
        );
        assert_eq!(with_the_answer.account, Account::SignedOut);
        let no_answer = Check {
            reachable: false,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            ..answered.clone()
        };
        let newer_format = Check {
            reachable: true,
            ..no_answer.clone()
        };
        let of_another = Check {
            base_url: "https://staging.example.com".to_owned(),
            ..no_answer.clone()
        };
        for (case, check) in [
            ("before the first check", None),
            ("no answer", Some(&no_answer)),
            ("a newer format", Some(&newer_format)),
            ("a check of another deployment", Some(&of_another)),
        ] {
            let state = read(check);
            assert_eq!(statuses(&state), statuses(&with_the_answer), "{case}");
            assert_eq!(state.account, Account::SignedOut, "{case}");
            assert!(!state.can_sign_in, "{case}");
        }
        assert!(with_the_answer.can_sign_in);

        // An answer with no manifest, from a deployment that gave one: a
        // proxy in its place. It is there, and what it offers stays, in the
        // menu and in the context.
        let stray = Check::answered_no_manifest(home.path(), &answered.base_url, 0);
        assert!(stray.reachable);
        assert_eq!(statuses(&read(Some(&stray))), statuses(&with_the_answer));
        // Not for good: one that answers so for minutes was put back to a
        // version from before, and then no app is there to connect. That
        // stays known: at a start, in `archestra status`, and while it does
        // not answer.
        let url = &answered.base_url;
        let at = |now: u64| Check::answered_no_manifest(home.path(), url, now);
        for now in [60, 120, 180, 240, 299] {
            assert_eq!(at(now).offered, None, "it stands for five minutes");
        }
        // A check with no answer in between: the time starts again.
        note_no_answer(home.path(), url);
        for now in [300, 360, 420, 480, 540, 599] {
            assert_eq!(at(now).offered, None, "{now}");
        }
        let back = at(600);
        assert_eq!(back.offered.as_deref(), Some(&[][..]));
        for check in [Some(&back), None, Some(&no_answer), Some(&at(601))] {
            let state = read(check);
            assert!(
                state
                    .apps
                    .iter()
                    .all(|app| app.status == AppStatus::PageOnly),
                "{check:?}"
            );
            assert_eq!(state.account, Account::NotOffered, "{check:?}");
        }
        assert_eq!(read(Some(&back)).reach, Reach::Reachable);
        // Its next manifest goes again.
        contexts::note_answer(home.path(), url, &answered.offer().expect("it answered"))
            .expect("kept");
        assert_eq!(statuses(&read(None)), statuses(&with_the_answer));

        // The menu, the hosts window and the icon say the same of it, and
        // the words go with the click: "Not connected" where a click signs
        // in, "Can't reach" where it can only disconnect.
        for (check, sign, health) in [
            (&answered, Sign::Reached, Health::NotConnected),
            (&newer_format, Sign::Failed, Health::Failed),
            (&stray, Sign::Failed, Health::Failed),
            (&no_answer, Sign::Failed, Health::Failed),
        ] {
            let state = read(Some(check));
            let Contexts::Ready(lines) = &state.contexts else {
                panic!("the contexts can be read");
            };
            assert_eq!(super::super::model::host_state(&lines[0], &state).0, sign);
            let window = hosts(home.path(), Some(check), &Runs::default());
            assert_eq!(window.hosts[0].sign, sign, "{check:?}");
            assert_eq!(face(home.path(), Some(check), None).health, health);
        }
    }

    /// The clients on this computer, by the commands that are found.
    struct Installed(std::sync::Mutex<Vec<&'static str>>);

    impl CommandRunner for Installed {
        fn find(&self, name: &str, _env: &CommandEnv) -> Option<PathBuf> {
            self.0
                .lock()
                .expect("the clients")
                .contains(&name)
                .then(|| PathBuf::from(format!("/usr/bin/{name}")))
        }

        fn run(&self, _: &Path, _: &[String], _: &CommandEnv) -> std::io::Result<CommandOutput> {
            unreachable!("a look at the computer runs nothing")
        }
    }

    /// The menu over time, for many orders of what happens to a tray icon:
    /// it starts, a check answers, gets no answer or an answer that this
    /// program cannot read, the person switches the deployment, an admin
    /// changes what a deployment shows, a client is installed, removed,
    /// connected or disconnected.
    ///
    /// Two rules hold after each of them:
    /// - A client has a line only by what is known: it is connected here,
    ///   or it is on this computer and the last manifest of the current
    ///   deployment offers it. A deployment that never answered lists only
    ///   its connected clients.
    /// - A start of the tray icon, a check with no answer, an answer in a
    ///   newer format and one with no manifest from a deployment that gave
    ///   one before change no line of the menu: the menu learned
    ///   nothing from them. Before, each of them brought back the clients
    ///   that the deployment does not connect, and the next answer took
    ///   them away again.
    #[test]
    fn no_line_of_the_menu_shows_on_a_guess_in_any_order_of_events() {
        use super::super::model::{Entry, menu};

        #[derive(Clone, Debug)]
        struct Host {
            url: &'static str,
            /// What it offers now, as its admin set it.
            now: Offer,
        }
        #[derive(Clone, Copy, Debug, PartialEq)]
        enum Event {
            Start,
            Answer,
            NoAnswer,
            NewerFormat,
            NoManifest,
            Switch,
            Admin,
            Install(usize),
            Remove(usize),
            Connect(usize),
            Disconnect(usize),
        }
        // The clients that a command finds, with the command. Not an app
        // of the desktop (ChatGPT): its app finds it, and its command is
        // the Codex that its setup runs.
        let clients: Vec<(&'static str, &'static str)> = APPS
            .iter()
            .filter(|app| app.desktop.is_none())
            .filter_map(|app| Some((app.id, app.command?)))
            .collect();
        let ids: Vec<&'static str> = clients.iter().map(|(id, _)| *id).collect();
        // Every line of the menu with its place under the others, and no
        // sign: what a person sees come and go. The line of a host says
        // its state before its name ("Can't reach acme"): the same line.
        fn shape(entries: &[Entry], indent: usize, lines: &mut Vec<String>) {
            for entry in entries {
                let pad = " ".repeat(indent);
                match entry {
                    Entry::Separator => lines.push(format!("{pad}---")),
                    Entry::Note(label)
                    | Entry::Counts { text: label, .. }
                    | Entry::Item { label, .. }
                    | Entry::Stated { label, .. }
                    | Entry::Switch { label, .. }
                    | Entry::Act { label, .. } => {
                        let name = super::super::model::HOST_PREFIXES
                            .iter()
                            .find_map(|prefix| label.strip_prefix(prefix))
                            .unwrap_or(label);
                        lines.push(format!("{pad}{name}"));
                    }
                    Entry::Submenu { label, entries, .. } => {
                        lines.push(format!("{pad}{label} >"));
                        shape(entries, indent + 2, lines);
                    }
                }
            }
        }
        let random_offer = |rng: &mut fastrand::Rng| {
            let mut offer = Offer {
                apps: Vec::new(),
                page_only: Vec::new(),
                sign_in: rng.bool(),
            };
            for id in &ids {
                match rng.usize(..3) {
                    0 => offer.apps.push((*id).to_owned()),
                    1 => offer.page_only.push((*id).to_owned()),
                    _ => {}
                }
            }
            offer
        };
        let manifest_of = |offer: &Offer| -> manifest::Manifest {
            let apps: Vec<serde_json::Value> = ids
                .iter()
                .map(|id| {
                    let named = |ids: &[String]| ids.iter().any(|named| named == id);
                    serde_json::json!({
                        "id": id,
                        "label": id,
                        "enabled": named(&offer.apps) || named(&offer.page_only),
                        "hasPlan": named(&offer.apps),
                    })
                })
                .collect();
            serde_json::from_value(serde_json::json!({
                "format": manifest::MANIFEST_FORMAT,
                "appName": "Acme AI",
                "minProgramVersion": "0.0.0",
                "cliGrant": offer.sign_in,
                "apps": apps,
            }))
            .expect("a manifest")
        };
        let stopped = Status { running: false };
        for seed in 0..60 {
            let mut rng = fastrand::Rng::with_seed(seed);
            let home = tempfile::tempdir().expect("home");
            let mut store = Store::empty();
            let mut hosts = [
                Host {
                    url: "https://acme.example.com",
                    now: random_offer(&mut rng),
                },
                Host {
                    url: "https://staging.example.com",
                    now: random_offer(&mut rng),
                },
            ];
            let context_ids: Vec<String> =
                hosts.iter().map(|host| store.add(host.url, None)).collect();
            let mut current = 0;
            store.current = Some(context_ids[current].clone());
            contexts::save(home.path(), &store).expect("contexts");
            // What each deployment last said: what the menu may go by.
            let mut said: Vec<Option<Offer>> = vec![None, None];
            let installed = Installed(std::sync::Mutex::new(Vec::new()));
            let mut connected: Vec<&'static str> = Vec::new();
            let mut check: Option<Check> = None;
            let mut history: Vec<Event> = Vec::new();
            let mut before: Option<Vec<String>> = None;
            for _ in 0..40 {
                let event = match rng.usize(..15) {
                    0 | 1 => Event::Start,
                    2..=4 => Event::Answer,
                    5 | 6 => Event::NoAnswer,
                    7 => Event::NewerFormat,
                    8 => Event::Switch,
                    9 => Event::Admin,
                    10 => Event::Install(rng.usize(..clients.len())),
                    11 => Event::Remove(rng.usize(..clients.len())),
                    12 => Event::Connect(rng.usize(..clients.len())),
                    13 => Event::Disconnect(rng.usize(..clients.len())),
                    // Of an Archestra that is known: what a proxy answers
                    // in its place. The first answer of an unknown one
                    // tells the menu something.
                    _ if said[current].is_some() => Event::NoManifest,
                    _ => Event::NoAnswer,
                };
                history.push(event);
                let url = hosts[current].url;
                match event {
                    Event::Start => check = None,
                    Event::Answer => {
                        check = Some(Check::answered(
                            home.path(),
                            url,
                            &manifest_of(&hosts[current].now),
                        ));
                        said[current] = Some(hosts[current].now.clone());
                    }
                    Event::NoAnswer => check = Some(Check::unanswered(url)),
                    Event::NewerFormat => {
                        check = Some(Check {
                            reachable: true,
                            ..Check::unanswered(url)
                        });
                    }
                    Event::NoManifest => {
                        check = Some(Check::answered_no_manifest(home.path(), url, 0));
                    }
                    // A switch takes the clients off the deployment it
                    // leaves. The last check stays: it is of the other one.
                    Event::Switch => {
                        for id in connected.drain(..) {
                            let _ = std::fs::remove_file(
                                layout::connections_dir(home.path()).join(format!("{id}.json")),
                            );
                        }
                        current = 1 - current;
                        let mut store = contexts::load(home.path()).ready().expect("contexts");
                        store.current = Some(context_ids[current].clone());
                        contexts::save(home.path(), &store).expect("contexts");
                    }
                    Event::Admin => hosts[current].now = random_offer(&mut rng),
                    Event::Install(at) => {
                        let command = clients[at].1;
                        let mut found = installed.0.lock().expect("the clients");
                        if !found.contains(&command) {
                            found.push(command);
                        }
                    }
                    Event::Remove(at) => installed
                        .0
                        .lock()
                        .expect("the clients")
                        .retain(|c| *c != clients[at].1),
                    Event::Connect(at) => {
                        let id = clients[at].0;
                        if !connected.contains(&id) {
                            write_receipt(home.path(), id, url);
                            connected.push(id);
                        }
                    }
                    Event::Disconnect(at) => {
                        let id = clients[at].0;
                        connected.retain(|c| *c != id);
                        let _ = std::fs::remove_file(
                            layout::connections_dir(home.path()).join(format!("{id}.json")),
                        );
                    }
                }
                let env = Environment::new(home.path());
                let state = read(&Sources {
                    env: &env,
                    runner: &installed,
                    bridge: &BridgeAnswer(Cell::new(stopped)),
                    runs: &Runs::default(),
                    check: check.as_ref(),
                    asked: &[],
                    signs: true,
                });
                let told = || format!("seed {seed}, after {history:?}");
                // The first rule: a line only by what is known.
                let listed: Vec<&str> = state
                    .apps
                    .iter()
                    .filter(|app| !unlisted(&app.status))
                    .map(|app| app.id)
                    .collect();
                let known = said[current].as_ref();
                let found = installed.0.lock().expect("the clients").clone();
                let expected: Vec<&str> = APPS
                    .iter()
                    .map(|app| app.id)
                    .filter(|id| {
                        let named = |ids: &[String]| ids.iter().any(|named| named == id);
                        let on_this_computer = clients
                            .iter()
                            .any(|(of, command)| of == id && found.contains(command));
                        connected.contains(id)
                            || known.is_some_and(|offer| {
                                named(&offer.apps) && !named(&offer.page_only) && on_this_computer
                            })
                    })
                    .collect();
                assert_eq!(listed, expected, "{}", told());
                let signs_in = known.is_some_and(|offer| offer.sign_in);
                assert_eq!(state.account == Account::SignedOut, signs_in, "{}", told());
                // The second rule: no line comes or goes when the menu
                // learned nothing.
                let mut lines = Vec::new();
                shape(&menu(&state), 0, &mut lines);
                if matches!(
                    event,
                    Event::Start | Event::NoAnswer | Event::NewerFormat | Event::NoManifest
                ) && let Some(before) = &before
                {
                    assert_eq!(&lines, before, "{}", told());
                }
                before = Some(lines);
            }
        }
    }

    /// A deployment whose manifest no program has kept yet (a context of an
    /// older program, a profile added while the deployment was down): until
    /// it answers, the menu lists only the apps that are connected to it.
    /// It does not guess the others, and it does not say that no app is
    /// there to connect.
    #[test]
    fn a_deployment_that_never_answered_lists_only_its_connected_apps() {
        let home = home();
        let stopped = Status { running: false };
        let store = contexts::load(home.path()).ready().expect("contexts");
        for context in store.contexts.iter().filter(|c| c.offer().is_some()) {
            std::fs::remove_file(context.offer_path(home.path())).expect("the offer");
        }
        let lines = |state: &State| {
            super::super::model::menu(state)
                .into_iter()
                .filter_map(|entry| match entry {
                    super::super::model::Entry::Item { label, .. }
                    | super::super::model::Entry::Stated { label, .. }
                    | super::super::model::Entry::Note(label) => Some(label),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let no_answer = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: false,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        };
        for check in [None, Some(&no_answer)] {
            let state = read_with(home.path(), stopped, check, &Runs::default());
            assert!(
                state
                    .apps
                    .iter()
                    .all(|app| app.status == AppStatus::NotKnown),
                "{:?}",
                statuses(&state)
            );
            let lines = lines(&state);
            assert!(
                !lines.iter().any(|line| line.contains("Claude Code")
                    || line.contains("Codex")
                    || line.contains("Cursor")
                    || line == super::super::model::NO_CLIENTS),
                "{lines:?}"
            );
        }
        // One that is connected has its line: its receipt says so.
        write_receipt(home.path(), "codex", "https://acme.example.com");
        let state = read_with(home.path(), stopped, None, &Runs::default());
        assert_eq!(
            statuses(&state)
                .into_iter()
                .filter(|(_, status)| !unlisted(status))
                .collect::<Vec<_>>(),
            [("codex", AppStatus::Connected)]
        );
        assert!(lines(&state).iter().any(|line| line.contains("Codex")));
        // The first answer: the others come, and none goes away.
        let answered = Check {
            reachable: true,
            offered: Some(vec!["claude-code".to_owned(), "codex".to_owned()]),
            page_only: vec!["cursor".to_owned()],
            ..no_answer
        };
        let state = read_with(home.path(), stopped, Some(&answered), &Runs::default());
        assert_eq!(
            statuses(&state)
                .into_iter()
                .filter(|(_, status)| !unlisted(status))
                .collect::<Vec<_>>(),
            [
                ("claude-code", AppStatus::NotConnected),
                ("codex", AppStatus::Connected)
            ]
        );
    }

    /// The sign-in is read from this computer: "Log in" once a check
    /// found that the deployment offers it, and who is signed in even
    /// before a check.
    #[test]
    fn the_sign_in_of_the_current_deployment() {
        let home = home();
        let stopped = Status { running: false };
        let check = |sign_in: bool| Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: true,
            offered: Some(Vec::new()),
            page_only: Vec::new(),
            sign_in,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        };
        let account = |check: Option<&Check>| {
            read_with(home.path(), stopped, check, &Runs::default()).account
        };
        // The hosts window says the same of the current host as the menu.
        let host = |check: &Check| {
            let view = hosts(home.path(), Some(check), &Runs::default());
            (view.hosts[0].sign, view.hosts[0].state)
        };
        assert_eq!(account(None), Account::NotOffered);
        assert_eq!(account(Some(&check(false))), Account::NotOffered);
        assert_eq!(account(Some(&check(true))), Account::SignedOut);
        assert_eq!(
            host(&check(true)),
            (Sign::Reached, super::super::model::SIGNED_OUT)
        );
        // A sign-in to another deployment is not this one's.
        crate::grant::sign_in_for_tests(
            home.path(),
            "https://staging.example.com",
            "ada@example.com",
        );
        assert_eq!(account(Some(&check(true))), Account::SignedOut);
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        assert_eq!(
            account(None),
            Account::SignedIn("ada@example.com".to_owned())
        );
        assert_eq!(host(&check(true)), (Sign::On, "Connected"));
    }

    #[test]
    fn the_face_says_the_connection_to_the_current_context() {
        let home = home();
        let connecting = Face {
            tooltip: "Archestra\nConnecting to acme".to_owned(),
            health: Health::Connecting,
            faded: false,
        };
        assert_eq!(face(home.path(), None, None), connecting);
        let check = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: false,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        };
        assert_eq!(
            face(home.path(), Some(&check), None),
            Face {
                tooltip: "Archestra\nCan't reach acme".to_owned(),
                health: Health::Failed,
                faded: false,
            }
        );
        let answered = Check {
            reachable: true,
            ..check.clone()
        };
        assert_eq!(
            face(home.path(), Some(&answered), None),
            Face {
                tooltip: "Archestra\nConnected to acme".to_owned(),
                health: Health::Connected,
                faded: false,
            }
        );
        // A run that disconnects it: not connected from its start, though
        // the run marks it disconnected only at its end. A run that takes
        // another deployment off changes nothing.
        let leaving = face(
            home.path(),
            Some(&answered),
            Some(("https://acme.example.com", HostRun::Disconnecting)),
        );
        assert_eq!(leaving.health, Health::NotConnected);
        assert_eq!(
            face(
                home.path(),
                Some(&answered),
                Some(("https://other.example.com", HostRun::Disconnecting))
            )
            .health,
            Health::Connected
        );
        // A run that connects it, as the sign-in after this computer was
        // revoked: connecting from the click on, though the last check
        // found it, until the run ends.
        assert_eq!(
            face(
                home.path(),
                Some(&answered),
                Some(("https://acme.example.com", HostRun::Connecting))
            ),
            connecting
        );
        // It signs this computer in, and this computer has no credential
        // for it (revoked): not connected, as the line of the host says.
        let offers = Check {
            offered: Some(Vec::new()),
            sign_in: true,
            ..answered.clone()
        };
        assert_eq!(
            face(home.path(), Some(&offers), None),
            Face {
                tooltip: "Archestra\nNot connected to acme".to_owned(),
                health: Health::NotConnected,
                faded: false,
            }
        );
        crate::grant::sign_in_for_tests(home.path(), "https://acme.example.com", "ada@example.com");
        assert_eq!(
            face(home.path(), Some(&offers), None).health,
            Health::Connected
        );
        // After no answer the next check comes sooner, so that the icon
        // turns green soon after the network is back.
        // Each wait is from 75% to 125% of its length, so that the tray
        // icons of many computers do not ask in the same second.
        let secs = |seconds: f64| Duration::from_secs_f64(seconds);
        assert_eq!(check_wait(Some(&check), 0.5), secs(15.0));
        assert_eq!(check_wait(Some(&answered), 0.5), secs(60.0));
        assert_eq!(check_wait(None, 0.5), secs(60.0));
        assert_eq!(check_wait(Some(&answered), 0.0), secs(45.0));
        assert_eq!(check_wait(Some(&answered), 1.0), secs(75.0));
        assert_eq!(check_wait(Some(&check), 0.0), secs(11.25));
        assert_eq!(check_wait(Some(&check), 1.0), secs(18.75));
        // Whatever the chance, no answer is asked again sooner than an
        // answer.
        assert!(check_wait(Some(&check), 1.0) < check_wait(Some(&answered), 0.0));
        for _ in 0..1000 {
            let wait = check_wait(Some(&answered), fastrand::f64());
            assert!((secs(45.0)..=secs(75.0)).contains(&wait), "{wait:?}");
        }
        // A check of another Archestra says nothing of this one.
        let other = Check {
            base_url: "https://staging.example.com".to_owned(),
            ..check
        };
        assert_eq!(face(home.path(), Some(&other), None), connecting);

        let empty = tempfile::tempdir().expect("home");
        assert_eq!(
            face(empty.path(), None, None),
            Face {
                tooltip: "Archestra\nNot connected".to_owned(),
                health: Health::NotConnected,
                faded: false,
            }
        );
        // Contexts that cannot be read: the reason, and a failure.
        std::fs::create_dir_all(layout::archestra_dir(empty.path())).expect("folder");
        std::fs::write(layout::contexts_path(empty.path()), r#"{"format":99}"#).expect("file");
        let unreadable = face(empty.path(), None, None);
        assert_eq!(unreadable.health, Health::Failed);
        assert!(
            unreadable
                .tooltip
                .starts_with("Archestra\n~/.archestra/contexts.json")
        );
    }

    /// The current deployment that is disconnected: it says so, the icon
    /// has the badge of no connection, and a client that it keeps the
    /// setup of says that it is disconnected.
    #[test]
    fn a_disconnected_deployment_and_the_clients_that_it_remembers() {
        use crate::connect::remembered::{self, Remembered};
        use crate::tray::status::RunStatus;

        let home = home();
        let mut store = contexts::load(home.path()).ready().expect("contexts");
        store.disconnected = true;
        let acme = store.current().expect("acme").id.clone();
        store.by_id_mut(&acme).expect("acme").setup_refresh = true;
        contexts::save(home.path(), &store).expect("save");
        let acme = store.current().expect("acme").clone();
        // Claude Code was connected when the deployment was disconnected.
        write_receipt(home.path(), "claude-code", "https://acme.example.com");
        let receipt = receipt::load(home.path(), "claude-code")
            .expect("read")
            .expect("a receipt");
        remembered::save(home.path(), &acme, &Remembered::of(&receipt)).expect("kept");
        std::fs::remove_file(receipt::receipt_path(home.path(), "claude-code")).expect("off");

        let runs = Runs::default();
        let state = read_with(home.path(), RUNNING, None, &runs);
        let Contexts::Ready(lines) = &state.contexts else {
            panic!("the contexts");
        };
        assert_eq!(
            lines
                .iter()
                .map(|line| (line.name.as_str(), line.current, line.connected))
                .collect::<Vec<_>>(),
            [("acme", true, false), ("staging", false, false)]
        );
        let status = |state: &State, id: &str| {
            state
                .apps
                .iter()
                .find(|app| app.id == id)
                .map(|app| app.status.clone())
                .expect("the app")
        };
        assert_eq!(status(&state, "claude-code"), AppStatus::Remembered);
        assert_eq!(status(&state, "codex"), AppStatus::NotConnected);
        // The Archestra of the deployment answers: it is disconnected all
        // the same.
        let answered = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: true,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
            ended: Vec::new(),
        };
        assert_eq!(
            face(home.path(), Some(&answered), None),
            Face {
                tooltip: "Archestra\nDisconnected from acme".to_owned(),
                health: Health::NotConnected,
                faded: false,
            }
        );

        // A deployment that keeps no setup remembers none: the record is
        // of before.
        let mut store = contexts::load(home.path()).ready().expect("contexts");
        store.by_id_mut(&acme.id).expect("acme").setup_refresh = false;
        contexts::save(home.path(), &store).expect("save");
        let state = read_with(home.path(), RUNNING, None, &runs);
        assert_eq!(status(&state, "claude-code"), AppStatus::NotConnected);

        // A run over the clients of the deployment: the client that it
        // works on says so, the others say what they are.
        let tracked = runs
            .statuses()
            .put(NO_APP, RunStatus::operation("Connecting to acme"));
        tracked.update(|status| {
            status.apply(
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
            );
        });
        let state = read_with(home.path(), RUNNING, None, &runs);
        assert_eq!(status(&state, "claude-code"), AppStatus::Connecting);
        assert_eq!(status(&state, "codex"), AppStatus::NotConnected);
        // After Cancel, the run takes back what it did: no second Cancel.
        tracked.update(RunStatus::cancel_requested);
        let state = read_with(home.path(), RUNNING, None, &runs);
        assert_eq!(status(&state, "claude-code"), AppStatus::Cancelling);
        tracked.update(|status| *status = RunStatus::operation("Connecting to acme"));
        tracked.update(|status| {
            status.apply(
                r#"{"event":"app","app":"claude-code","label":"Claude Code","state":"started","parts":[{"part":"tools","label":"Tools"}]}"#,
            );
        });
        tracked.update(|status| {
            status.apply(r#"{"event":"app","app":"claude-code","state":"connected"}"#);
            status.apply(
                r#"{"event":"app","app":"codex","label":"Codex","state":"started","parts":[],"disconnect":true}"#,
            );
        });
        let state = read_with(home.path(), RUNNING, None, &runs);
        assert_eq!(status(&state, "claude-code"), AppStatus::NotConnected);
        assert_eq!(status(&state, "codex"), AppStatus::Disconnecting);
    }

    #[test]
    fn no_context_and_a_file_of_a_newer_program() {
        let home = tempfile::tempdir().expect("home");
        let state = read_with(home.path(), RUNNING, None, &Runs::default());
        assert_eq!(state.contexts, Contexts::Ready(Vec::new()));
        assert_eq!(state.bridge, Bridge::NotLinked);

        std::fs::create_dir_all(layout::archestra_dir(home.path())).expect("folder");
        std::fs::write(layout::contexts_path(home.path()), r#"{"format":99}"#).expect("file");
        let state = read_with(home.path(), RUNNING, None, &Runs::default());
        assert_eq!(
            state.contexts,
            Contexts::Unreadable(
                "~/.archestra/contexts.json was written by a newer archestra. Run archestra update."
                    .to_owned()
            )
        );
    }
}
