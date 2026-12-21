//! Reads the [`State`] of the menu from this computer, with the functions
//! that the commands use: the contexts (`contexts::list`), the receipts and
//! the status of each setup (`connect::status`), the MCP bridge as
//! `archestra bridge status` reads it, and the last check of the current
//! context's Archestra ([`check`]). It writes nothing.

use std::path::Path;
use std::time::Duration;

use super::actions::Runs;
use super::model::{
    Account, AppLine, AppStatus, Bridge, ContextLine, Contexts, Health, HostRun, LocalApp,
    McpServer, PRODUCT, ProposalLine, Reach, SessionsLine, Setup, Sign, State, Step,
};
use super::status::{NO_APP, setup_needs_person, setup_steps};
use crate::bridge::Update;
use crate::bridge::control_plane::ServedProgram;
use crate::bridge::state_file;
use crate::connect::apps::APPS;
use crate::connect::command::CommandRunner;
use crate::connect::manifest::{self, ManifestError};
use crate::connect::paths::Environment;
use crate::connect::receipt::{self, Receipt};
use crate::connect::remote::Remote;
use crate::connect::status::{self as setup, AppStatus as SetupStatus};
use crate::contexts::{self, BridgeControl, Listed, host_of};
use crate::update;

/// How long the check waits for Archestra: it runs again soon.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);

/// How long the tray icon waits before it asks the current Archestra
/// again: about a minute after an answer, about a quarter of one after
/// none, so that the icon and the menu follow the network soon in both
/// directions.
///
/// The wait is from 75% to 125% of that, by `chance` (from 0 to 1, a new
/// one for each wait), as the checks of the update spread theirs
/// ([`update::jittered`]).
pub fn check_wait(last: Option<&Check>, chance: f64) -> Duration {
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
    /// The program that it serves is an update of the one in
    /// `~/.archestra/bin` ([`update::update_of`]): the tray icon installs it
    /// by itself ([`super::actions::update_due`]).
    pub update: Option<Update>,
    /// The apps that it lets this program connect. `None`: not known.
    pub offered: Option<Vec<String>>,
    /// The apps that it shows on its Connect page and has no plan for.
    pub page_only: Vec<String>,
    /// It offers the sign-in of `archestra login`.
    pub sign_in: bool,
    /// The apps connected to it by an earlier revision of their setup.
    pub outdated: Vec<String>,
    /// The person's personal Dreamer proposals not applied yet, when this
    /// computer is signed in to it.
    pub proposals: Vec<ProposalLine>,
}

/// Asks the Archestra at `base_url` for its manifest, as a connect does
/// first. The update is the one that `archestra update` would install.
pub fn check(home: &Path, base_url: &str) -> Check {
    let unreachable = Check {
        base_url: base_url.to_owned(),
        reachable: false,
        update: None,
        offered: None,
        page_only: Vec::new(),
        sign_in: false,
        outdated: Vec::new(),
        proposals: Vec::new(),
    };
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
        Ok(manifest) => {
            #[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
            runtime.block_on(follow_brand(home, &remote, &manifest));
            let served = manifest.program_sha256.map(|sha256| ServedProgram {
                version: manifest.program_version,
                sha256,
                auto_update: false,
            });
            Check {
                base_url: base_url.to_owned(),
                reachable: true,
                update: update::update_of(served, update::Own::installed(home).as_ref()),
                offered: Some(
                    manifest
                        .apps
                        .iter()
                        .filter(|app| app.enabled && app.has_plan)
                        .map(|app| app.id.clone())
                        .collect(),
                ),
                page_only: manifest
                    .apps
                    .iter()
                    .filter(|app| app.enabled && !app.has_plan)
                    .map(|app| app.id.clone())
                    .collect(),
                sign_in: manifest.cli_grant,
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
                proposals: proposals(home, base_url),
            }
        }
        Err(ManifestError::Remote(_)) => unreachable,
        // It answered, as an Archestra from before the command: it is
        // there, and each app is set up on its Connect page.
        Err(ManifestError::NotOffered { .. }) => Check {
            reachable: true,
            offered: Some(Vec::new()),
            page_only: APPS.iter().map(|app| app.id.to_owned()).collect(),
            sign_in: false,
            ..unreachable
        },
        // It answered, and needs a newer program: what it offers is not
        // known until the update. The program it serves comes from its own
        // route, which every Archestra from 1.6.0 on has, so the tray icon
        // gets the update that reads the new format.
        Err(ManifestError::NewerFormat { .. }) => {
            let served = crate::bridge::http_client().ok().and_then(|http| {
                runtime
                    .block_on(update::served_program(&http, base_url))
                    .ok()
                    .flatten()
            });
            Check {
                reachable: true,
                update: update::update_of(served, update::Own::installed(home).as_ref()),
                ..unreachable
            }
        }
    }
}

/// The person's personal Dreamer proposals not applied yet, for the menu:
/// none when this computer is not signed in or the ask fails. It never
/// signs in: `archestra dreamer list` does. Those whose Apply button was
/// clicked are applied by [`super::dreamer_watch`], not here. The ask
/// carries the device key, which is in the credential store of the system:
/// `archestra dreamer tray-list` asks, as the tray icon reads no secret.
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
        &["dreamer".to_owned(), "tray-list".to_owned()],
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
        .map(|listed| ProposalLine {
            label: listed.label,
            url: listed.url,
        })
        .collect()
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
/// (`archestra login`), as its manifest says. `None`: it did not answer.
/// One from before the credential, or before the command, gives none.
pub fn offers_credential(base_url: &str) -> Option<bool> {
    let remote = Remote::with_timeouts(base_url, CONNECT_TIMEOUT, REQUEST_TIMEOUT).ok()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .ok()?;
    match runtime.block_on(manifest::fetch(&remote)) {
        Ok(manifest) => Some(manifest.cli_grant),
        Err(ManifestError::Remote(_)) => None,
        Err(_) => Some(false),
    }
}

/// Takes the brand of the deployment from its manifest: the product name
/// into its context, and its icon into the folder of the context
/// ([`super::brand`]). The tray icon reads both again by itself.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
async fn follow_brand(home: &Path, remote: &Remote, manifest: &manifest::Manifest) {
    let context = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.by_address(remote.base_url()).cloned());
    let Some(context) = context else {
        return;
    };
    if let Err(error) = contexts::note_product(home, &context.id, &manifest.app_name) {
        tracing::warn!(%error, "the name of the product was not recorded");
    }
    super::brand::follow_manifest(home, &context, remote, manifest.icon.as_ref()).await;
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
            })
        })
        .collect()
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
/// receipt, else as the receipt recorded it.
fn setup_of(app: &str, receipt: &Receipt, asked: &[Asked]) -> Setup {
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
                product: PRODUCT.to_owned(),
                contexts: Contexts::Unreadable(error.to_string().replace('`', "")),
                reach: Reach::Unknown,
                apps: Vec::new(),
                bridge: Bridge::NotLinked,
                updating: runs.updating(),
                switching: runs.switching(),
                busy: runs.busy(),
                sessions: None,
                account: Account::NotOffered,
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
    let bridge = bridge(home, current, sources);
    let mut state = State {
        product: current
            .and_then(|current| current.app_name.clone())
            .unwrap_or_else(|| PRODUCT.to_owned()),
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
        reach: reach(check),
        apps: with_shared_approval(
            with_failed_run_of_all(home, apps(&listed, check, sources), sources.runs),
            sources.runs,
        ),
        bridge,
        updating: runs.updating(),
        switching: runs.switching(),
        busy: runs.busy(),
        sessions: sessions(home, runs),
        account: account(
            home,
            current.map(|current| current.base_url.as_str()),
            check,
            runs,
        ),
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
        first: line.first,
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
/// "Log in" shows once a check found that the deployment offers it.
fn account(home: &Path, base_url: Option<&str>, check: Option<&Check>, runs: &Runs) -> Account {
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
        None if check.is_some_and(|check| check.sign_in) => Account::SignedOut,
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
                ..blank(PRODUCT.to_owned(), Reach::Unknown, Vec::new())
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
    // It answers and signs this computer in, and this computer has no
    // credential for it (the person revoked it): not connected, as the
    // line of the host says.
    let signed_out = connected
        && check.is_some_and(|check| check.reachable && check.sign_in)
        && current.as_ref().is_some_and(|current| {
            crate::grant::signed_in(home, &crate::connect::remote::origin_of(&current.base_url))
                .is_none()
        });
    let state = blank(
        current
            .as_ref()
            .and_then(|current| current.app_name.clone())
            .unwrap_or_else(|| PRODUCT.to_owned()),
        reach(check),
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
    if signed_out && let Contexts::Ready(lines) = &state.contexts {
        let shown = lines.first().map(ContextLine::shown).unwrap_or_default();
        return Face {
            tooltip: format!("{}\nNot connected to {shown}", state.product),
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
            State {
                busy: !runs.idle(),
                switching: runs.switching(),
                account: account(
                    home,
                    current.map(|current| current.base_url.as_str()),
                    check,
                    runs,
                ),
                host_run: runs.host(),
                host_failure: runs.host_failure(),
                ..blank(
                    PRODUCT.to_owned(),
                    reach(check),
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
            ..blank(PRODUCT.to_owned(), Reach::Unknown, Vec::new())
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
fn blank(product: String, reach: Reach, contexts: Vec<ContextLine>) -> State {
    State {
        product,
        reach,
        contexts: Contexts::Ready(contexts),
        apps: Vec::new(),
        bridge: Bridge::NotLinked,
        updating: false,
        switching: false,
        busy: false,
        sessions: None,
        account: Account::NotOffered,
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
/// of the context does not offer it (when the last check knows that), or
/// this computer does not have it. One that is disconnected and that the
/// current deployment keeps the setup of says so. After them, the agents that the Connect
/// page sets up by hand, so that the list has every agent of that page:
/// one that the admin hides there is off here.
fn apps(listed: &[Listed], check: Option<&Check>, sources: &Sources<'_>) -> Vec<AppLine> {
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
    APPS.iter()
        .map(|app| {
            let loaded = receipt::load(home, app.id);
            let setup = match &loaded {
                Ok(Some(receipt)) => Some(setup_of(app.id, receipt, sources.asked)),
                _ => None,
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
            // What the line says while no run works on the app.
            let resting = || match &loaded {
                // Connected by the other build, under its own sign-in: not
                // here, until it connects again with this build's.
                Ok(Some(receipt)) if !receipt.of_this_build() => AppStatus::ConnectedElsewhere(
                    format!("{} from {}", host_of(&receipt.base_url), receipt.made_by()),
                ),
                Ok(Some(receipt)) => {
                    let of = listed
                        .iter()
                        .find(|context| context.apps.iter().any(|of| of.id == app.id));
                    match of {
                        Some(context) if context.current => AppStatus::Connected,
                        Some(context) => AppStatus::ConnectedElsewhere(
                            crate::contexts::names::shown(&context.name, &context.base_url),
                        ),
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
                    let offered = check.and_then(|check| check.offered.as_deref());
                    let page_only = check.is_some_and(|check| names(&check.page_only));
                    // What the deployment does not let the program
                    // connect comes first: the menu has no line for
                    // it, on this computer or not.
                    if page_only {
                        AppStatus::PageOnly
                    } else if offered.is_some_and(|offered| !names(offered)) {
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
            let operating = in_operation.is_some();
            let resting = resting();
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
                run: run_steps(sources.env.home(), sources.runs, app.id),
                part_run: sources.runs.part(app.id),
                cancellable: sources.runs.can_cancel(app.id),
            }
        })
        .collect()
}

/// The menu has no line for a client of this status: it is not on this
/// computer, or the deployment does not let the program connect it.
fn unlisted(status: &AppStatus) -> bool {
    matches!(
        status,
        AppStatus::Disabled | AppStatus::PageOnly | AppStatus::NotInstalled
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
        crate::bridge::autostart::Status { running: false }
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
    use crate::bridge::autostart::Status;

    /// A failure of a client is old news once its setup was written after it,
    /// or a run of all clients went well after it.
    #[test]
    fn a_failure_that_a_later_run_overtook_shows_no_more() {
        use super::super::status::{End, RunStatus};
        let home = tempfile::tempdir().expect("home");
        let runs = Runs::default();
        let failed = runs.statuses().put(
            "claude-code",
            RunStatus::connect(Some(("claude-code", "Claude Code")), "Acme AI"),
        );
        failed.update(|status| {
            status.finish(
                End::update_failed(Some("it did not answer".to_owned())),
                false,
            );
        });
        assert_eq!(run_steps(home.path(), &runs, "claude-code").len(), 1);
        std::thread::sleep(Duration::from_millis(20));
        // A run of all clients that failed after it says nothing of it.
        let all = runs
            .statuses()
            .put(NO_APP, RunStatus::connect(None, "Acme AI"));
        all.update(|status| {
            status.finish(
                End::update_failed(Some("it did not answer".to_owned())),
                false,
            );
        });
        assert_eq!(run_steps(home.path(), &runs, "claude-code").len(), 1);
        // One went well after it (the end of a run notes it).
        runs.note_shared_success(std::time::SystemTime::now());
        assert!(run_steps(home.path(), &runs, "claude-code").is_empty());
        // A later run of all clients that fails does not bring it back.
        let again = runs
            .statuses()
            .put(NO_APP, RunStatus::connect(None, "Acme AI"));
        again.update(|status| {
            status.finish(
                End::update_failed(Some("it did not answer".to_owned())),
                false,
            );
        });
        assert!(run_steps(home.path(), &runs, "claude-code").is_empty());

        // The setup of the client was written after its failure.
        let other = tempfile::tempdir().expect("home");
        let runs = Runs::default();
        let failed = runs.statuses().put(
            "codex",
            RunStatus::connect(Some(("codex", "Codex")), "Acme AI"),
        );
        failed.update(|status| {
            status.finish(
                End::update_failed(Some("it did not answer".to_owned())),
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
        runs.statuses().put(
            NO_APP,
            super::super::status::RunStatus::connect(None, "Acme AI"),
        );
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
            super::super::status::RunStatus::connect(
                Some(("claude-code", "Claude Code")),
                "Acme AI",
            ),
        );
        tracked.update(|status| {
            status.finish(
                super::super::status::End::update_failed(Some("it did not answer".to_owned())),
                false,
            );
        });
        let steps = run_steps(Path::new("/nowhere"), &runs, "claude-code");
        assert_eq!(steps.len(), 1, "{steps:?}");
        assert_eq!(steps[0].sign, Sign::Failed);
        assert_eq!(steps[0].label, "The update did not finish");
        // A run that went well leaves nothing: the line of the client says
        // its state.
        tracked.update(|status| {
            status.finish(
                super::super::status::End::up_to_date("Acme AI", "1.0.0"),
                false,
            );
        });
        assert!(run_steps(Path::new("/nowhere"), &runs, "claude-code").is_empty());

        // A run of no single app that failed shows once, under the first
        // client the menu lists.
        let all = runs.statuses().put(
            NO_APP,
            super::super::status::RunStatus::connect(None, "Acme AI"),
        );
        all.update(|status| {
            status.finish(
                super::super::status::End::update_failed(Some("it did not answer".to_owned())),
                false,
            );
        });
        let line = |id: &'static str, status: AppStatus| AppLine {
            id,
            label: id,
            status,
            connected_here: false,
            setup: None,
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
            dev_build: false,
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
        }
        .save(home)
        .expect("a receipt");
    }

    /// `acme` (current, linked, "Acme AI") and `staging`.
    fn home() -> tempfile::TempDir {
        let home = tempfile::tempdir().expect("home");
        let mut store = Store::empty();
        let acme = store.add("https://acme.example.com", Some("acme"));
        store.add("https://staging.example.com", Some("staging"));
        let context = store.by_id_mut(&acme).expect("acme");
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

        assert_eq!(state.product, "Acme AI");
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

    /// An app that the other kind of build connected is of its sign-in:
    /// here it is connected elsewhere, and named by that build.
    #[test]
    fn an_app_the_other_build_connected_is_connected_elsewhere() {
        let home = home();
        write_receipt(home.path(), "claude-code", "https://acme.example.com");
        crate::grant::secrets::memory::be_a_dev_build_in_this_thread();
        let state = read_with(home.path(), RUNNING, None, &Runs::default());
        let claude = state
            .apps
            .iter()
            .find(|app| app.id == "claude-code")
            .expect("app");
        assert_eq!(
            claude.status,
            AppStatus::ConnectedElsewhere("acme.example.com from the release".to_owned())
        );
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

    #[test]
    fn the_last_check_says_what_archestra_offers_and_whether_it_answered() {
        let home = home();
        let check = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: false,
            update: None,
            offered: Some(vec!["claude-code".to_owned(), "opencode".to_owned()]),
            page_only: vec!["cursor".to_owned(), "chatgpt".to_owned()],
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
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

        // A check of another Archestra is not this one's: nothing is known.
        let other = Check {
            base_url: "https://staging.example.com".to_owned(),
            ..check
        };
        let state = read_with(home.path(), stopped, Some(&other), &Runs::default());
        assert_eq!(state.reach, Reach::Unknown);
        assert_eq!(status(&state, "codex"), AppStatus::NotConnected);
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
            update: None,
            offered: None,
            page_only: Vec::new(),
            sign_in,
            outdated: Vec::new(),
            proposals: Vec::new(),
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
            tooltip: "Acme AI\nConnecting to acme".to_owned(),
            health: Health::Connecting,
            faded: false,
        };
        assert_eq!(face(home.path(), None, None), connecting);
        let check = Check {
            base_url: "https://acme.example.com".to_owned(),
            reachable: false,
            update: None,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
        };
        assert_eq!(
            face(home.path(), Some(&check), None),
            Face {
                tooltip: "Acme AI\nCan't reach acme".to_owned(),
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
                tooltip: "Acme AI\nConnected to acme".to_owned(),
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
            sign_in: true,
            ..answered.clone()
        };
        assert_eq!(
            face(home.path(), Some(&offers), None),
            Face {
                tooltip: "Acme AI\nNot connected to acme".to_owned(),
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
            update: None,
            offered: None,
            page_only: Vec::new(),
            sign_in: false,
            outdated: Vec::new(),
            proposals: Vec::new(),
        };
        assert_eq!(
            face(home.path(), Some(&answered), None),
            Face {
                tooltip: "Acme AI\nDisconnected from acme".to_owned(),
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
        let tracked = runs.statuses().put(
            NO_APP,
            RunStatus::operation("Connecting to acme", "Acme AI"),
        );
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
        tracked.update(|status| *status = RunStatus::operation("Connecting to acme", "Acme AI"));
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
