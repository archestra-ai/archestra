//! `archestra nocturne`: the person's personal Nocturne proposals, which
//! change their own files in the home folder (`~/.claude/CLAUDE.md`, a skill
//! in `~/.claude/skills`). `list` shows those not applied yet, `show` one
//! change in full, and `apply` writes it to the files here and tells
//! Archestra, so the proposal's page shows it applied. `list --team` shows
//! the team's instead, which change a repo: `apply` has Archestra open a
//! pull request with one.
//! The calls carry the device key of this computer, as the session uploads
//! do: a computer with none signs in first.

pub(crate) mod change;
mod history;

use std::fmt::Write as _;
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use self::change::{ChangeError, Proposal};
use crate::contexts::{self, Context, ContextError};
use crate::sessions::api::{Api, ApiError};
use crate::sessions::device::{self, DeviceError};

/// What `archestra nocturne` does. An id may be the start of one.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NocturneCommand {
    List,
    ListTeam,
    Show {
        id: String,
    },
    Apply {
        id: String,
    },
    /// `archestra nocturne tray-list`, for the tray icon: the proposals not
    /// applied yet as one line of JSON, `[{"label": …, "url": …}]`. It never
    /// signs in: with no device key, or when the ask fails, the list is
    /// empty. The device key is in the credential store of the system, which
    /// the tray icon does not read: it runs this.
    TrayList,
    /// `archestra nocturne watch`, for the tray icon: the long poll of the
    /// proposals whose Apply or Undo button was clicked, for as long as its
    /// stdin is open. Each that it applied prints a line `applied`.
    Watch,
    /// `archestra nocturne serve`: the local app, with no deployment.
    Serve(crate::local::ServeOptions),
    /// `archestra nocturne run --local`: one run of the local app.
    RunLocal(crate::local::RunOptions),
}

#[derive(Debug, thiserror::Error)]
pub enum NocturneError {
    #[error("archestra cannot find the home folder.")]
    NoHome,
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error(transparent)]
    Api(#[from] ApiError),
    #[error(transparent)]
    Device(#[from] DeviceError),
    #[error("archestra could not start: {0}")]
    Runtime(#[from] std::io::Error),
    #[error(
        "No proposal has an id that starts with {0}. Run `archestra nocturne list`, or `archestra nocturne list --team`."
    )]
    Unknown(String),
    #[error(
        "{0} is an older Archestra that cannot list team proposals here. See them on its Nocturne page."
    )]
    NoTeamList(String),
    #[error("More than one proposal has an id that starts with {0}. Give more of it.")]
    Ambiguous(String),
    #[error("{0}")]
    Change(String),
    #[error(transparent)]
    Local(#[from] crate::local::LocalError),
}

pub fn run(command: &NocturneCommand) -> Result<ExitCode, NocturneError> {
    // The local app needs no context: it reaches no deployment.
    match command {
        NocturneCommand::Serve(options) => return Ok(crate::local::serve(options)?),
        NocturneCommand::RunLocal(options) => return Ok(crate::local::run(options)?),
        _ => {}
    }
    let home = std::env::home_dir().ok_or(NocturneError::NoHome)?;
    if *command == NocturneCommand::Watch {
        watch(&home);
    }
    let contexts = contexts::load(&home).ready()?;
    let context = contexts::current_of(&contexts)?.clone();
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(run_in(&home, &context, command))
}

async fn run_in(
    home: &Path,
    context: &Context,
    command: &NocturneCommand,
) -> Result<ExitCode, NocturneError> {
    let api = Api::new(home, context)?;
    if *command == NocturneCommand::TrayList {
        let lines: Vec<serde_json::Value> = match api.is_signed_in() {
            true => api.nocturne_proposals().await.unwrap_or_default(),
            false => Vec::new(),
        }
        .iter()
        .map(|proposal| serde_json::json!({ "label": menu_label(proposal), "url": proposal.url }))
        .collect();
        println!("{}", serde_json::Value::Array(lines));
        return Ok(ExitCode::SUCCESS);
    }
    match command {
        NocturneCommand::List => {
            print!("{}", list_text(&proposals(home, &api, Whose::Mine).await?));
            Ok(ExitCode::SUCCESS)
        }
        NocturneCommand::ListTeam => {
            print!(
                "{}",
                team_list_text(&proposals(home, &api, Whose::Team).await?)
            );
            Ok(ExitCode::SUCCESS)
        }
        NocturneCommand::Show { id } => {
            let (proposal, whose) = find_anywhere(home, &api, id).await?;
            print!("{}", show_text(&proposal, whose));
            Ok(ExitCode::SUCCESS)
        }
        NocturneCommand::Apply { id } => {
            let (proposal, whose) = find_anywhere(home, &api, id).await?;
            match whose {
                Whose::Mine => apply(home, &api, &proposal).await,
                Whose::Team => {
                    println!("{}", open_pull_request(&api, &proposal).await?);
                    Ok(ExitCode::SUCCESS)
                }
            }
        }
        NocturneCommand::TrayList
        | NocturneCommand::Watch
        | NocturneCommand::Serve(_)
        | NocturneCommand::RunLocal(_) => Ok(ExitCode::SUCCESS),
    }
}

/// The wait each poll of [`watch`] asks for; Archestra holds it for less,
/// below the timeout of its load balancer.
const WATCH_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
/// The pause before the next poll when there is nothing to poll, or the poll
/// or a report failed.
const WATCH_PAUSE: std::time::Duration = std::time::Duration::from_secs(15);

/// How often a process that waits for the lock of the watch tries again.
const WATCH_LOCK_RETRY: std::time::Duration = std::time::Duration::from_secs(2);
/// How long the agent waits for the credential store of the system to give
/// the device key, before each poll.
const KEY_WAIT: std::time::Duration = std::time::Duration::from_secs(5);

/// The lock of the watch: the one process that waits for the proposals of
/// this computer holds it for as long as it does, so that one process
/// applies each. It is the agent, or the `archestra nocturne watch` of the
/// tray icon where no agent with the local API runs. The OS frees it when
/// the process ends, in any way.
#[derive(Debug)]
pub(crate) struct WatchLock {
    _file: std::fs::File,
}

impl WatchLock {
    /// `None`: another process holds it.
    pub(crate) fn try_acquire(home: &Path) -> std::io::Result<Option<Self>> {
        let path = crate::layout::nocturne_watch_lock_path(home);
        if let Some(folder) = path.parent() {
            std::fs::create_dir_all(folder)?;
        }
        let file = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(Self { _file: file })),
            Err(std::fs::TryLockError::WouldBlock) => Ok(None),
            Err(std::fs::TryLockError::Error(error)) => Err(error),
        }
    }
}

/// `archestra nocturne watch`: polls, with the current context of each turn,
/// until its stdin ends (the tray icon that started it ended). It does not
/// return. What it applied stays known between the polls and for the
/// process after it ([`Handled`]), so a report that did not reach Archestra
/// never writes a change twice.
///
/// It polls only while it holds the lock of the watch, and ends as soon as
/// an agent with the local API says that it waits for the proposals
/// ([`crate::agent::api::takes_the_proposals`]): that agent takes the lock
/// after this watch let go of it. An agent that cannot (behind a proxy
/// that only the session of the tray icon knows, or with no device key
/// from the credential store) leaves them to this watch, and so does every
/// agent
/// while a tray icon from before the local API runs: the watch of that
/// tray icon, which is this one after an update, does not end for it.
fn watch(home: &Path) -> ! {
    std::thread::spawn(|| {
        let mut sink = Vec::new();
        let _ = std::io::Read::read_to_end(&mut std::io::stdin(), &mut sink);
        std::process::exit(0);
    });
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        tracing::warn!("archestra cannot wait for Nocturne proposals");
        std::process::exit(1);
    };
    let mut watching: Option<(WatchLock, Handled)> = None;
    loop {
        // Not next to a tray icon from before the local API: the agent
        // leaves the proposals to the watch of that one, and it starts
        // this watch from the program that is installed now.
        if crate::agent::api::takes_the_proposals(home)
            && !crate::tray::watches_nocturne_itself(home)
        {
            tracing::info!("the agent waits for Nocturne proposals: this watch ends");
            std::process::exit(0);
        }
        if watching.is_none() {
            watching = WatchLock::try_acquire(home)
                .unwrap_or_else(|error| {
                    tracing::warn!(%error, "cannot take the lock of the watch of Nocturne");
                    None
                })
                .map(|lock| (lock, Handled::load(home)));
        }
        let Some((_, handled)) = watching.as_mut() else {
            // Another process waits for the proposals.
            std::thread::sleep(WATCH_PAUSE);
            continue;
        };
        match runtime.block_on(watch_once(home, handled, None)) {
            Watched::Applied => {
                println!("applied");
                let _ = std::io::Write::flush(&mut std::io::stdout());
            }
            Watched::Nothing => {}
            Watched::Pause => std::thread::sleep(WATCH_PAUSE),
        }
    }
}

/// What the watch of the agent takes from the agent, and tells it.
pub(crate) struct AgentWatch<Sees, Waits, Applied> {
    /// The agent sees Archestra: its last look read the manifest and the
    /// proposals, and is not old.
    pub sees_archestra: Sees,
    /// Tells the agent whether this watch waits for the proposals. The
    /// agent says it in its local API, and the tray icon starts a watch of
    /// its own while it does not.
    pub waits: Waits,
    /// Called after proposals came and were applied.
    pub applied: Applied,
}

/// Starts what `archestra nocturne watch` does, as a part of the agent,
/// which waits for the proposals of this computer for as long as it runs.
/// `applies` counts an apply that is in work, for an update and the end of
/// the agent to wait for, and stops new ones when the agent ends.
///
/// On a thread and a runtime of its own: each poll reads the device key
/// from the credential store of the system, which can wait for the person,
/// and an apply writes files. Neither holds the other parts of the agent.
pub(crate) fn watch_in_agent<Sees, Waits, Applied>(
    home: &Path,
    applies: Arc<Applies>,
    agent: AgentWatch<Sees, Waits, Applied>,
) -> std::io::Result<()>
where
    Sees: Fn() -> bool + Send + 'static,
    Waits: Fn(bool) + Send + 'static,
    Applied: Fn() + Send + 'static,
{
    let home = home.to_owned();
    std::thread::Builder::new()
        .name("agent-nocturne".to_owned())
        .spawn(move || {
            // A watch that ended, in any way, waits for no proposal: the
            // tray icon starts a watch of its own then.
            let _ended = Ended(&agent.waits);
            match tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime.block_on(watch_for_the_agent(&home, &applies, &agent)),
                Err(error) => {
                    tracing::warn!(%error, "the agent cannot wait for Nocturne proposals")
                }
            }
        })?;
    Ok(())
}

/// Tells the agent that its watch waits for no proposal, when it goes.
struct Ended<'a, Waits: Fn(bool)>(&'a Waits);

impl<Waits: Fn(bool)> Drop for Ended<'_, Waits> {
    fn drop(&mut self) {
        (self.0)(false);
    }
}

/// The watch of the agent. It does not return.
///
/// It waits for the proposals only while it can: the agent sees Archestra,
/// and the credential store gives the device key in time. It says so to
/// the agent ([`AgentWatch::waits`]), so that a watch of the tray icon
/// runs in its place while it cannot: that one may reach an Archestra, or
/// a credential store, that the agent does not.
///
/// It polls only with the lock of the watch. A watch of the tray icon that
/// still runs lets go of it when the agent says that it waits. The watch
/// of a tray icon from before the local API takes no lock and does not end
/// for an agent, so the agent leaves the proposals to it for as long as
/// that tray icon runs: after an update it starts again from this program.
///
/// What it applied itself it keeps over its pauses, with what the file
/// has.
async fn watch_for_the_agent<Sees, Waits, Applied>(
    home: &Path,
    applies: &Applies,
    agent: &AgentWatch<Sees, Waits, Applied>,
) where
    Sees: Fn() -> bool,
    Waits: Fn(bool),
    Applied: Fn(),
{
    let mut handled = Handled::default();
    let mut lock: Option<WatchLock> = None;
    loop {
        if !(agent.sees_archestra)() || crate::tray::watches_nocturne_itself(home) {
            (agent.waits)(false);
            lock = None;
            tokio::time::sleep(WATCH_LOCK_RETRY).await;
            continue;
        }
        // Before each poll, and not often after a read that failed: the
        // store may ask the person each time.
        if !key_answers(home) {
            (agent.waits)(false);
            lock = None;
            tokio::time::sleep(WATCH_PAUSE).await;
            continue;
        }
        (agent.waits)(true);
        if lock.is_none() {
            lock = WatchLock::try_acquire(home).unwrap_or_else(|error| {
                tracing::warn!(%error, "cannot take the lock of the watch of Nocturne");
                None
            });
            if lock.is_none() {
                // A watch of the tray icon holds it until it sees that the
                // agent waits.
                tokio::time::sleep(WATCH_LOCK_RETRY).await;
                continue;
            }
            // What the holder before this one applied is in the file.
            handled.add_the_file(home);
        }
        match watch_once(home, &mut handled, Some(applies)).await {
            Watched::Applied => (agent.applied)(),
            Watched::Nothing => {}
            Watched::Pause => tokio::time::sleep(WATCH_PAUSE).await,
        }
    }
}

/// A read of the device key is in work. One that the credential store
/// holds keeps its thread: no second one starts beside it.
static ASKS_KEY: AtomicBool = AtomicBool::new(false);

/// The credential store of the system gives the device key of the current
/// context within [`KEY_WAIT`]. A store that waits (for the person, or for
/// a session that the agent is not in) holds a thread of its own, not the
/// watch with its lock. With no context, or none that is signed in, there
/// is no key to wait for.
fn key_answers(home: &Path) -> bool {
    let Some(context) = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.current().cloned())
    else {
        return true;
    };
    if ASKS_KEY.swap(true, Ordering::SeqCst) {
        return false;
    }
    let (answer, answered) = std::sync::mpsc::channel();
    let home = home.to_owned();
    let asked = std::thread::Builder::new()
        .name("agent-nocturne-key".to_owned())
        .spawn(move || {
            let read = device::auth(&home, &context.base_url).is_ok();
            ASKS_KEY.store(false, Ordering::SeqCst);
            let _ = answer.send(read);
        });
    if asked.is_err() {
        ASKS_KEY.store(false, Ordering::SeqCst);
        return false;
    }
    answered.recv_timeout(KEY_WAIT).unwrap_or(false)
}

enum Watched {
    /// Proposals came and were applied (or failed), and reported.
    Applied,
    /// The wait ended with none.
    Nothing,
    /// No signed-in context, or the poll or a report failed.
    Pause,
}

/// The applies of the watch of the agent: how many are in work, and
/// whether the agent ends. The agent that ends calls [`Applies::end`] and
/// then waits for [`Applies::in_work`] to be zero: an apply that began
/// ends, and no other begins, so no change is left half written. An apply
/// in work is the write of one proposal and the record of it
/// ([`Handled`]), not the report to Archestra, which the next agent sends
/// again.
#[derive(Debug, Default)]
pub(crate) struct Applies {
    in_work: AtomicUsize,
    ended: AtomicBool,
}

impl Applies {
    /// The count of the applies that are in work.
    pub(crate) fn in_work(&self) -> &AtomicUsize {
        &self.in_work
    }

    /// No apply begins from now on.
    pub(crate) fn end(&self) {
        self.ended.store(true, Ordering::SeqCst);
    }

    /// Begins an apply. `None`: the agent ends, and nothing is written.
    ///
    /// It counts first and looks then, and [`Applies::end`] is called
    /// before the count is read: one of the two sees the other.
    fn begin(&self) -> Option<InWork<'_>> {
        let in_work = InWork::start(&self.in_work);
        (!self.ended.load(Ordering::SeqCst)).then_some(in_work)
    }
}

/// Counts one piece of work in `count` for as long as it lives.
struct InWork<'a>(&'a AtomicUsize);

impl<'a> InWork<'a> {
    fn start(count: &'a AtomicUsize) -> Self {
        count.fetch_add(1, Ordering::SeqCst);
        Self(count)
    }
}

impl Drop for InWork<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

/// One poll, and the apply of what it brought. `applies`: the applies of
/// the agent, which count each write and refuse it when the agent ends;
/// the proposals then wait for the next agent.
async fn watch_once(home: &Path, handled: &mut Handled, applies: Option<&Applies>) -> Watched {
    let Some(context) = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.current().cloned())
    else {
        return Watched::Pause;
    };
    let Ok(api) = Api::new(home, &context) else {
        return Watched::Pause;
    };
    if !api.is_signed_in() {
        return Watched::Pause;
    }
    match api.nocturne_waiting(WATCH_WAIT).await {
        Ok(proposals) if proposals.is_empty() => Watched::Nothing,
        Ok(proposals) => {
            if apply_waiting(home, &api, &proposals, handled, applies).await {
                Watched::Applied
            } else {
                Watched::Pause
            }
        }
        Err(error) => {
            tracing::debug!(%error, "archestra could not wait for Nocturne proposals");
            Watched::Pause
        }
    }
}

/// Whose proposals: the person's personal ones, or the team's.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Whose {
    Mine,
    Team,
}

/// The proposals, signing this computer in first when it has no device
/// key, or when Archestra refuses the one it has.
async fn proposals(home: &Path, api: &Api, whose: Whose) -> Result<Vec<Proposal>, NocturneError> {
    if api.is_signed_in() {
        match read(api, whose).await {
            Err(NocturneError::Api(ApiError::Refused(_))) => {}
            other => return other,
        }
    }
    sign_in(home, api).await?;
    read(api, whose).await
}

async fn read(api: &Api, whose: Whose) -> Result<Vec<Proposal>, NocturneError> {
    match whose {
        Whose::Mine => Ok(api.nocturne_proposals().await?),
        Whose::Team => match api.nocturne_team_proposals().await {
            Err(ApiError::Status { status: 404, .. }) => {
                Err(NocturneError::NoTeamList(api.base_url().to_owned()))
            }
            other => Ok(other?),
        },
    }
}

/// The person's proposal whose id is `id` or starts with it, or else the
/// team's.
async fn find_anywhere(
    home: &Path,
    api: &Api,
    id: &str,
) -> Result<(Proposal, Whose), NocturneError> {
    for whose in [Whose::Mine, Whose::Team] {
        let proposals = match proposals(home, api, whose).await {
            Err(NocturneError::NoTeamList(_)) => break,
            other => other?,
        };
        match find(&proposals, id) {
            Err(NocturneError::Unknown(_)) => {}
            found => return Ok((found?.clone(), whose)),
        }
    }
    Err(NocturneError::Unknown(id.trim().to_lowercase()))
}

async fn sign_in(home: &Path, api: &Api) -> Result<(), NocturneError> {
    let origin = crate::connect::remote::origin_of(api.base_url());
    if crate::grant::signed_in(home, &origin).is_none() {
        println!(
            "Sign this computer in to {} to read your proposals.",
            api.base_url()
        );
    }
    device::sign_in_here(home, api.base_url(), true).await?;
    Ok(())
}

/// Writes the change to the files here, then tells Archestra how it went.
async fn apply(home: &Path, api: &Api, proposal: &Proposal) -> Result<ExitCode, NocturneError> {
    match apply_and_report(home, api, proposal).await {
        Ok(applied) => {
            println!("Applied the {} to {}.", kind(proposal), proposal.target);
            for write in applied.writes.iter().skip(1) {
                println!("Wrote {}.", crate::agent_files::tilde(home, &write.path));
            }
            if let Some(commit) = applied.commit {
                println!(
                    "Kept as commit {commit} in {}.",
                    crate::agent_files::tilde(home, &crate::layout::nocturne_history_dir(home))
                );
            }
            Ok(ExitCode::SUCCESS)
        }
        Err(reason) => Err(NocturneError::Change(format!(
            "The proposal was not applied: {reason}"
        ))),
    }
}

/// Has Archestra open the pull request of a team proposal, and returns what
/// to say of it. One that is open already is not opened again.
async fn open_pull_request(api: &Api, proposal: &Proposal) -> Result<String, NocturneError> {
    if let Some(url) = proposal.pull_request() {
        return Ok(format!("The proposal already has a pull request: {url}"));
    }
    let apply = api.put_nocturne_pull_request(&proposal.id).await?;
    match (apply.state.as_str(), &apply.url) {
        ("failed", _) => Err(NocturneError::Change(format!(
            "The pull request was not opened: {}",
            apply.error.as_deref().unwrap_or("no reason given")
        ))),
        (_, Some(url)) => Ok(format!("Opened a pull request: {url}")),
        (_, None) => Ok(format!(
            "The pull request is being opened. See it on the proposal's page: {}",
            proposal.url
        )),
    }
}

/// What an apply wrote, and its commit in the history.
struct Applied {
    writes: Vec<change::Write>,
    commit: Option<String>,
}

/// Writes the change to the files here, keeps it in the history, and tells
/// Archestra how it went: the files written, or why nothing was. A history
/// or a report that fails is logged: the files stay as they are.
async fn apply_and_report(home: &Path, api: &Api, proposal: &Proposal) -> Result<Applied, String> {
    let written = change::plan(home, proposal).and_then(|writes| {
        let commit = write_with_history(home, proposal, &writes)?;
        Ok(Applied { writes, commit })
    });
    let reason = written.as_ref().err().map(ToString::to_string);
    if let Err(error) = api
        .put_nocturne_apply(&proposal.id, reason.as_deref())
        .await
    {
        tracing::warn!(%error, id = %proposal.id, "archestra could not tell Archestra how the apply went");
        eprintln!("archestra could not tell Archestra how the apply went: {error}");
    }
    written.map_err(|_| reason.unwrap_or_default())
}

/// Writes the files, between the two commits of the history: the person's
/// own edits before, the proposal after. Returns the proposal's commit.
pub(crate) fn write_with_history(
    home: &Path,
    proposal: &Proposal,
    writes: &[change::Write],
) -> Result<Option<String>, ChangeError> {
    let history = history::History::open(home)
        .and_then(|history| history.keep_edits(writes).map(|()| history))
        .inspect_err(|error| tracing::warn!(%error, "the Nocturne history did not keep the files"))
        .ok();
    change::write(writes).map_err(|error| ChangeError::Read {
        path: proposal.target.clone(),
        reason: error.to_string(),
    })?;
    let message = format!(
        "{} to {}\n\n{}\n\nProposal: {}",
        kind(proposal),
        proposal.target,
        proposal.why,
        proposal.url
    );
    Ok(history.and_then(|history| {
        history
            .keep_change(writes, &message)
            .inspect_err(
                |error| tracing::warn!(%error, "the Nocturne history did not keep the change"),
            )
            .ok()
            .flatten()
    }))
}

/// The applies this computer made for the proposals that waited for it,
/// by proposal and the time of its click, with why one failed. A proposal
/// that comes again with the same click was written already: only how it
/// went is sent again, so a report that did not reach Archestra never
/// writes the change twice.
///
/// It is kept in `~/.archestra/nocturne/handled.json`, which the holder of
/// the lock of the watch reads at its start and writes after each apply:
/// the next process that waits for the proposals (the agent after the
/// watch of a tray icon, a new start after an update) knows what was
/// written before it. The last [`HANDLED_KEPT`] stay.
#[derive(Debug, Default)]
pub(crate) struct Handled(Vec<HandledApply>);

/// How many applies [`Handled`] keeps.
const HANDLED_KEPT: usize = 200;

/// One apply or undo that was made here.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
struct HandledApply {
    /// The proposal.
    id: String,
    /// Its click: the state and the time that Archestra gave it.
    click: String,
    /// Why it failed. `None`: it was written.
    #[serde(default)]
    error: Option<String>,
}

/// The file of [`Handled`]. A field may be added, none renamed.
#[derive(Debug, Default, serde::Serialize, serde::Deserialize)]
struct HandledFile {
    format: u32,
    #[serde(default)]
    applies: Vec<HandledApply>,
}

impl Handled {
    /// What was applied here before. A file that is missing or cannot be
    /// read is nothing applied.
    pub(crate) fn load(home: &Path) -> Self {
        let applies = std::fs::read(crate::layout::nocturne_handled_path(home))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<HandledFile>(&bytes).ok())
            .map(|file| file.applies)
            .unwrap_or_default();
        Self(applies)
    }

    /// Adds what the file has and this value does not: another process
    /// held the lock of the watch meanwhile. What this process applied and
    /// could not write to the file stays.
    fn add_the_file(&mut self, home: &Path) {
        for apply in Self::load(home).0 {
            if self.outcome(&apply.id, &apply.click).is_none() {
                self.0.push(apply);
            }
        }
    }

    /// How the apply of this click of the proposal went, when it was made.
    fn outcome(&self, id: &str, click: &str) -> Option<Option<String>> {
        self.0
            .iter()
            .find(|apply| apply.id == id && apply.click == click)
            .map(|apply| apply.error.clone())
    }

    /// Keeps how an apply went, here and in the file. A file that cannot
    /// be written is a warning: this process still knows.
    fn keep(&mut self, home: &Path, id: &str, click: &str, error: Option<String>) {
        self.0.push(HandledApply {
            id: id.to_owned(),
            click: click.to_owned(),
            error,
        });
        let extra = self.0.len().saturating_sub(HANDLED_KEPT);
        self.0.drain(..extra);
        let file = HandledFile {
            format: 1,
            applies: self.0.clone(),
        };
        let written = serde_json::to_vec(&file)
            .map_err(std::io::Error::other)
            .and_then(|bytes| {
                crate::bridge::files::replace_file(
                    &crate::layout::nocturne_handled_path(home),
                    |temporary| std::fs::write(temporary, &bytes),
                )
            });
        if let Err(error) = written {
            tracing::warn!(%error, "cannot keep what was applied for Nocturne");
        }
    }
}

/// Applies or undoes the proposals that wait for this computer: their
/// Apply or Undo button on the page was clicked. The tray icon runs this as
/// soon as Archestra answers its long poll. False when a report did not
/// reach Archestra, or the agent ends: `applies`, of the agent, counts the
/// write of each proposal with its record, and lets none begin when the
/// agent ends. The proposals that are left wait for the next agent.
pub(crate) async fn apply_waiting(
    home: &Path,
    api: &Api,
    proposals: &[Proposal],
    handled: &mut Handled,
    applies: Option<&Applies>,
) -> bool {
    let mut reported = true;
    for proposal in proposals {
        let undo = proposal.undo_waits();
        if !undo && !proposal.waits() {
            continue;
        }
        let click = proposal
            .apply
            .as_ref()
            .map(|apply| format!("{} {}", apply.state, apply.updated_at))
            .unwrap_or_default();
        let outcome = match handled.outcome(&proposal.id, &click) {
            Some(outcome) => outcome,
            None => {
                // Counted until the write and its record are done.
                let _in_work = match applies.map(Applies::begin) {
                    Some(None) => return false,
                    in_work => in_work.flatten(),
                };
                let outcome = if undo {
                    undo_with_history(home, proposal)
                } else {
                    change::plan(home, proposal)
                        .and_then(|writes| write_with_history(home, proposal, &writes))
                        .map(drop)
                        .map_err(|error| error.to_string())
                }
                .err();
                match &outcome {
                    None => {
                        tracing::info!(id = %proposal.id, target = %proposal.target, undo, "changed the files for a Nocturne proposal")
                    }
                    Some(reason) => {
                        tracing::warn!(id = %proposal.id, %reason, undo, "a Nocturne proposal was not changed")
                    }
                }
                handled.keep(home, &proposal.id, &click, outcome.clone());
                outcome
            }
        };
        let report = if undo {
            api.put_nocturne_undo(&proposal.id, outcome.as_deref())
                .await
        } else {
            api.put_nocturne_apply(&proposal.id, outcome.as_deref())
                .await
        };
        if let Err(error) = report {
            tracing::warn!(%error, id = %proposal.id, "archestra could not tell Archestra how it went");
            reported = false;
        }
    }
    reported
}

/// Undoes the proposal's last apply here, from the Nocturne history.
pub(crate) fn undo_with_history(home: &Path, proposal: &Proposal) -> Result<(), String> {
    let message = format!(
        "Undo {} to {}\n\nProposal: {}",
        kind(proposal),
        proposal.target,
        proposal.url
    );
    history::History::open(home)
        .map_err(|error| error.to_string())?
        .undo(&proposal.id, &message)
        .map_err(|error| error.to_string())
}

/// The proposal whose id is `id` or starts with it.
fn find<'a>(proposals: &'a [Proposal], id: &str) -> Result<&'a Proposal, NocturneError> {
    let id = id.trim().to_lowercase();
    let found: Vec<&Proposal> = proposals
        .iter()
        .filter(|proposal| !id.is_empty() && proposal.id.starts_with(&id))
        .collect();
    match found.as_slice() {
        [one] => Ok(one),
        [] => Err(NocturneError::Unknown(id)),
        _ => Err(NocturneError::Ambiguous(id)),
    }
}

/// The words for the kind of change, as the Nocturne page says them.
fn kind(proposal: &Proposal) -> &str {
    match proposal.change_kind.as_str() {
        "skill_edit" => "skill edit",
        "new_skill" => "new skill",
        "setup" => "setup change",
        other => other,
    }
}

/// The line of the proposal in the menu of the tray icon:
/// `rule to ~/.claude/CLAUDE.md`.
pub(crate) fn menu_label(proposal: &Proposal) -> String {
    format!("{} to {}", kind(proposal), proposal.target)
}

/// `3f2a9c1e  rule to ~/.claude/CLAUDE.md, from 3 of 12 pieces`; a team
/// one also says its repo and how many people it comes from:
/// `3f2a9c1e  rule to AGENTS.md in github.com/acme/app, from 3 of 12 pieces of 2 people`.
fn head_line(proposal: &Proposal, id: &str) -> String {
    let mut line = format!("{id}  {} to {}", kind(proposal), proposal.target);
    if let Some(repo) = &proposal.repo {
        let _ = write!(line, " in {repo}");
    }
    let _ = write!(
        line,
        ", from {} of {} pieces",
        proposal.support_pieces, proposal.corpus_pieces
    );
    match proposal.people_count {
        Some(1) => line.push_str(" of 1 person"),
        Some(people) => {
            let _ = write!(line, " of {people} people");
        }
        None => {}
    }
    line
}

fn short_id(id: &str) -> &str {
    id.get(..8).unwrap_or(id)
}

fn list_text(proposals: &[Proposal]) -> String {
    if proposals.is_empty() {
        return "You have no personal proposals to apply.\n".to_owned();
    }
    let mut text = String::new();
    let count = match proposals.len() {
        1 => "1 personal proposal".to_owned(),
        n => format!("{n} personal proposals"),
    };
    let _ = writeln!(text, "{count} to apply:");
    push_items(&mut text, proposals);
    let _ = writeln!(
        text,
        "\nSee a change with `archestra nocturne show <id>`, and write it to your files with `archestra nocturne apply <id>`."
    );
    text
}

fn team_list_text(proposals: &[Proposal]) -> String {
    if proposals.is_empty() {
        return "There are no team proposals to review.\n".to_owned();
    }
    let mut text = String::new();
    let count = match proposals.len() {
        1 => "1 team proposal".to_owned(),
        n => format!("{n} team proposals"),
    };
    let _ = writeln!(text, "{count} to review:");
    push_items(&mut text, proposals);
    let _ = writeln!(
        text,
        "\nSee a change with `archestra nocturne show <id>`, and open a pull request with it with `archestra nocturne apply <id>`."
    );
    text
}

fn push_items(text: &mut String, proposals: &[Proposal]) {
    for proposal in proposals {
        let _ = writeln!(text, "\n{}", head_line(proposal, short_id(&proposal.id)));
        push_about(text, proposal, "  ");
    }
}

/// Why, the page, and how the last apply went, each line after `indent`.
fn push_about(text: &mut String, proposal: &Proposal, indent: &str) {
    let _ = writeln!(text, "{indent}Why: {}", proposal.why);
    let _ = writeln!(text, "{indent}Page: {}", proposal.url);
    if let Some(url) = proposal.pull_request() {
        let _ = writeln!(text, "{indent}Pull request: {url}");
    }
    if let Some(error) = failed(proposal) {
        let _ = writeln!(text, "{indent}The last apply failed: {error}");
    }
}

fn show_text(proposal: &Proposal, whose: Whose) -> String {
    let mut text = String::new();
    let _ = writeln!(text, "{}", head_line(proposal, &proposal.id));
    push_about(&mut text, proposal, "");
    let total = proposal.edits.len();
    for (index, edit) in proposal.edits.iter().enumerate() {
        let what = if edit.old.is_empty() {
            "add at the end"
        } else {
            "replace"
        };
        let _ = writeln!(text, "\nEdit {} of {total}, {what}:", index + 1);
        for line in edit.old.lines() {
            let _ = writeln!(text, "- {line}");
        }
        for line in edit.new.lines() {
            let _ = writeln!(text, "+ {line}");
        }
    }
    for reference in &proposal.references {
        let _ = writeln!(text, "\nreferences/{}:", reference.file);
        for line in reference.text.lines() {
            let _ = writeln!(text, "+ {line}");
        }
    }
    let _ = match whose {
        Whose::Mine => writeln!(
            text,
            "\nWrite it to your files with `archestra nocturne apply {}`.",
            short_id(&proposal.id)
        ),
        Whose::Team => writeln!(
            text,
            "\nOpen a pull request with it with `archestra nocturne apply {}`.",
            short_id(&proposal.id)
        ),
    };
    text
}

fn failed(proposal: &Proposal) -> Option<&str> {
    let apply = proposal.apply.as_ref()?;
    (apply.state == "failed").then(|| apply.error.as_deref().unwrap_or("no reason given"))
}

#[cfg(test)]
mod tests {
    use super::change::{Apply, Edit};
    use super::*;

    /// One process waits for the proposals at a time: a second one does
    /// not get the lock of the watch until the first let go of it.
    #[test]
    fn one_process_holds_the_lock_of_the_watch() {
        let home = tempfile::tempdir().expect("home");
        let first = WatchLock::try_acquire(home.path())
            .expect("the lock")
            .expect("free");
        assert!(
            WatchLock::try_acquire(home.path())
                .expect("the lock")
                .is_none(),
            "held by the first"
        );
        drop(first);
        // A process that another test starts just now holds the lock until
        // its `exec`: try for that short time.
        let again = crate::bridge::wait::wait_until(
            std::time::Duration::from_secs(10),
            std::time::Duration::from_millis(20),
            || WatchLock::try_acquire(home.path()),
        )
        .expect("the lock");
        assert!(again.is_some());
    }

    /// The agent says that it waits for the proposals only while it sees
    /// Archestra, takes no lock beside a watch of the tray icon that holds
    /// it, and waits for none any more when its watch ended.
    #[tokio::test]
    async fn the_agent_waits_for_the_proposals_only_while_it_can() {
        let home = tempfile::tempdir().expect("home");
        let applies = Applies::default();
        let sees = AtomicBool::new(false);
        let waits = AtomicBool::new(true);
        let agent = AgentWatch {
            sees_archestra: || sees.load(Ordering::SeqCst),
            waits: |can: bool| waits.store(can, Ordering::SeqCst),
            applied: || {},
        };
        let run_for_a_moment = || async {
            let ran = tokio::time::timeout(
                std::time::Duration::from_millis(300),
                watch_for_the_agent(home.path(), &applies, &agent),
            )
            .await;
            assert!(ran.is_err(), "it does not return");
        };

        // The agent does not see Archestra: it says so, and takes no lock.
        run_for_a_moment().await;
        assert!(!waits.load(Ordering::SeqCst));
        let held = WatchLock::try_acquire(home.path())
            .expect("the lock")
            .expect("the agent left it free");

        // It sees Archestra: it says that it waits, and the watch of the
        // tray icon that holds the lock keeps it until it ends.
        sees.store(true, Ordering::SeqCst);
        run_for_a_moment().await;
        assert!(waits.load(Ordering::SeqCst));
        drop(held);

        // A watch that ended (a panic on its thread) waits for none.
        drop(Ended(&agent.waits));
        assert!(!waits.load(Ordering::SeqCst));
    }

    /// An apply is counted while it is in work, and none begins after the
    /// agent said that it ends.
    #[test]
    fn no_apply_begins_after_the_agent_ends() {
        let applies = Applies::default();
        let in_work = applies.begin().expect("the agent runs");
        assert_eq!(applies.in_work().load(Ordering::SeqCst), 1);
        // The agent ends while that apply is in work: it still counts.
        applies.end();
        assert_eq!(applies.in_work().load(Ordering::SeqCst), 1);
        assert!(applies.begin().is_none(), "no other begins");
        assert_eq!(applies.in_work().load(Ordering::SeqCst), 1);
        drop(in_work);
        assert_eq!(applies.in_work().load(Ordering::SeqCst), 0);
    }

    /// What one process applied, the next one knows from the file, and
    /// only the last applies are kept.
    #[test]
    fn the_next_process_knows_what_was_applied_before_it() {
        let home = tempfile::tempdir().expect("home");
        let mut first = Handled::load(home.path());
        assert_eq!(first.outcome("a", "running 1"), None);
        first.keep(home.path(), "a", "running 1", None);
        first.keep(home.path(), "b", "running 2", Some("no file".to_owned()));

        let next = Handled::load(home.path());
        assert_eq!(next.outcome("a", "running 1"), Some(None), "written");
        assert_eq!(
            next.outcome("b", "running 2"),
            Some(Some("no file".to_owned()))
        );
        assert_eq!(next.outcome("a", "undoing 3"), None, "another click");

        let mut many = Handled::load(home.path());
        for n in 0..HANDLED_KEPT {
            many.keep(home.path(), "c", &format!("running {n}"), None);
        }
        let kept = Handled::load(home.path());
        assert_eq!(kept.0.len(), HANDLED_KEPT);
        assert_eq!(kept.outcome("a", "running 1"), None, "the oldest went");
        assert_eq!(kept.outcome("c", "running 0"), Some(None));

        // A file that cannot be read is nothing applied.
        std::fs::write(crate::layout::nocturne_handled_path(home.path()), "{").expect("write");
        assert!(Handled::load(home.path()).0.is_empty());

        // What a process applied and could not write stays when it reads
        // the file again, beside what another process wrote meanwhile.
        let mut own = Handled::default();
        own.0.push(HandledApply {
            id: "d".to_owned(),
            click: "running 9".to_owned(),
            error: None,
        });
        let mut other = Handled::default();
        other.keep(home.path(), "e", "running 10", None);
        own.add_the_file(home.path());
        assert_eq!(own.outcome("d", "running 9"), Some(None), "its own");
        assert_eq!(own.outcome("e", "running 10"), Some(None), "the file's");
        own.add_the_file(home.path());
        assert_eq!(own.0.len(), 2, "nothing twice");
    }

    fn proposal(id: &str) -> Proposal {
        Proposal {
            id: id.into(),
            change_kind: "rule".into(),
            target: "~/.claude/CLAUDE.md".into(),
            why: "Pushes went out unasked.".into(),
            edits: vec![
                Edit {
                    old: "- Be brief.".into(),
                    new: "- Be brief and plain.".into(),
                },
                Edit {
                    old: String::new(),
                    new: "- Ask before you push.\n".into(),
                },
            ],
            references: Vec::new(),
            support_pieces: 3,
            corpus_pieces: 12,
            url: format!("https://archestra.example/nocturne/proposals/{id}"),
            apply: None,
            repo: None,
            people_count: None,
        }
    }

    fn team_proposal(id: &str) -> Proposal {
        Proposal {
            target: "platform/AGENTS.md".into(),
            repo: Some("github.com/acme/app".into()),
            people_count: Some(2),
            ..proposal(id)
        }
    }

    #[test]
    fn the_team_list_says_the_repo_the_people_and_the_pull_request() {
        let mut open = team_proposal("7b0c55aa-0000-4000-8000-000000000002");
        open.apply = Some(Apply {
            state: "done".into(),
            error: None,
            url: Some("https://github.com/acme/app/pull/7".into()),
            updated_at: String::new(),
        });
        assert_eq!(
            team_list_text(&[open]),
            "1 team proposal to review:\n\
             \n\
             7b0c55aa  rule to platform/AGENTS.md in github.com/acme/app, from 3 of 12 pieces of 2 people\n  \
             Why: Pushes went out unasked.\n  \
             Page: https://archestra.example/nocturne/proposals/7b0c55aa-0000-4000-8000-000000000002\n  \
             Pull request: https://github.com/acme/app/pull/7\n\
             \n\
             See a change with `archestra nocturne show <id>`, and open a pull request with it with `archestra nocturne apply <id>`.\n"
        );
        assert_eq!(
            team_list_text(&[]),
            "There are no team proposals to review.\n"
        );
    }

    #[test]
    fn show_of_a_team_proposal_offers_a_pull_request() {
        let text = show_text(
            &team_proposal("3f2a9c1e-0000-4000-8000-000000000001"),
            Whose::Team,
        );
        assert!(
            text.ends_with(
                "\nOpen a pull request with it with `archestra nocturne apply 3f2a9c1e`.\n"
            ),
            "{text}"
        );
    }

    #[tokio::test]
    async fn apply_of_a_team_proposal_opens_its_pull_request_once_or_says_why_not() {
        let answer = |state: &str, url: Option<&str>, error: Option<&str>| {
            axum::routing::put(axum::Json(
                serde_json::json!({"state": state, "url": url, "error": error}),
            ))
        };
        let pull = "https://github.com/acme/app/pull/7";
        let (_home, api) = home_signed_in_to(
            axum::Router::new()
                .route(
                    "/api/nocturne-device/proposals/opens/pull-request",
                    answer("done", Some(pull), None),
                )
                .route(
                    "/api/nocturne-device/proposals/fails/pull-request",
                    answer("failed", None, Some("No GitHub App is chosen.")),
                ),
        )
        .await;
        assert_eq!(
            open_pull_request(&api, &team_proposal("opens"))
                .await
                .unwrap(),
            format!("Opened a pull request: {pull}")
        );
        assert_eq!(
            open_pull_request(&api, &team_proposal("fails"))
                .await
                .unwrap_err()
                .to_string(),
            "The pull request was not opened: No GitHub App is chosen."
        );

        // No route answers for this id: one that is open is not asked for again.
        let mut open = team_proposal("open");
        open.apply = Some(Apply {
            state: "done".into(),
            error: None,
            url: Some(pull.into()),
            updated_at: String::new(),
        });
        assert_eq!(
            open_pull_request(&api, &open).await.unwrap(),
            format!("The proposal already has a pull request: {pull}")
        );
    }

    #[tokio::test]
    async fn show_finds_a_team_proposal_when_no_personal_one_has_the_id() {
        let list = |id: &str| {
            serde_json::json!([{
                "id": id, "changeKind": "rule", "target": "AGENTS.md", "why": "",
                "edits": [], "supportPieces": 1, "corpusPieces": 1, "url": "", "apply": null,
            }])
        };
        let (home, api) = home_signed_in_to(
            axum::Router::new()
                .route(
                    "/api/nocturne-device/proposals",
                    axum::routing::get(axum::Json(list("aaaa"))),
                )
                .route(
                    "/api/nocturne-device/proposals/team",
                    axum::routing::get(axum::Json(list("bbbb"))),
                ),
        )
        .await;
        let found = async |id: &str| find_anywhere(home.path(), &api, id).await;
        assert_eq!(found("aa").await.unwrap().1, Whose::Mine);
        assert_eq!(found("bb").await.unwrap().1, Whose::Team);
        assert!(matches!(found("cc").await, Err(NocturneError::Unknown(_))));
    }

    #[tokio::test]
    async fn an_archestra_without_the_team_list_still_shows_personal_proposals() {
        let (home, api) = home_signed_in_to(axum::Router::new().route(
            "/api/nocturne-device/proposals",
            axum::routing::get(axum::Json(serde_json::json!([]))),
        ))
        .await;
        assert!(matches!(
            proposals(home.path(), &api, Whose::Team).await,
            Err(NocturneError::NoTeamList(_))
        ));
        assert!(matches!(
            find_anywhere(home.path(), &api, "aa").await,
            Err(NocturneError::Unknown(_))
        ));
    }

    #[test]
    fn the_list_says_each_change_why_and_how_to_apply_it() {
        let mut failed = proposal("7b0c55aa-0000-4000-8000-000000000002");
        failed.apply = Some(Apply {
            state: "failed".into(),
            error: Some("~/.claude/CLAUDE.md does not exist.".into()),
            url: None,
            updated_at: String::new(),
        });
        let text = list_text(&[proposal("3f2a9c1e-0000-4000-8000-000000000001"), failed]);
        assert_eq!(
            text,
            "2 personal proposals to apply:\n\
             \n\
             3f2a9c1e  rule to ~/.claude/CLAUDE.md, from 3 of 12 pieces\n  \
             Why: Pushes went out unasked.\n  \
             Page: https://archestra.example/nocturne/proposals/3f2a9c1e-0000-4000-8000-000000000001\n\
             \n\
             7b0c55aa  rule to ~/.claude/CLAUDE.md, from 3 of 12 pieces\n  \
             Why: Pushes went out unasked.\n  \
             Page: https://archestra.example/nocturne/proposals/7b0c55aa-0000-4000-8000-000000000002\n  \
             The last apply failed: ~/.claude/CLAUDE.md does not exist.\n\
             \n\
             See a change with `archestra nocturne show <id>`, and write it to your files with `archestra nocturne apply <id>`.\n"
        );
        assert_eq!(list_text(&[]), "You have no personal proposals to apply.\n");
    }

    #[test]
    fn show_prints_each_edit_as_lines_taken_out_and_put_in() {
        let text = show_text(
            &proposal("3f2a9c1e-0000-4000-8000-000000000001"),
            Whose::Mine,
        );
        assert!(
            text.ends_with(
                "Edit 1 of 2, replace:\n- - Be brief.\n+ - Be brief and plain.\n\
                 \nEdit 2 of 2, add at the end:\n+ - Ask before you push.\n\
                 \nWrite it to your files with `archestra nocturne apply 3f2a9c1e`.\n"
            ),
            "{text}"
        );
    }

    #[test]
    fn an_id_may_be_its_start_when_only_one_proposal_has_it() {
        let proposals = [
            proposal("3f2a9c1e-0000-4000-8000-000000000001"),
            proposal("3f2b0000-0000-4000-8000-000000000002"),
        ];
        assert_eq!(find(&proposals, "3F2A").unwrap().id, proposals[0].id);
        assert!(matches!(
            find(&proposals, "3f2"),
            Err(NocturneError::Ambiguous(_))
        ));
        assert!(matches!(
            find(&proposals, "ffff"),
            Err(NocturneError::Unknown(_))
        ));
        assert!(matches!(
            find(&proposals, ""),
            Err(NocturneError::Unknown(_))
        ));
    }

    /// A home folder with a current context for `url`, signed in with a
    /// device key, and an Archestra there that keeps each apply report.
    async fn signed_in_home() -> (tempfile::TempDir, Api, Reports) {
        use axum::extract::{Path as UrlPath, State};
        use axum::routing::put;

        async fn report(
            State(reports): State<Reports>,
            UrlPath(id): UrlPath<String>,
            body: axum::body::Bytes,
        ) -> axum::Json<serde_json::Value> {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            reports.lock().unwrap().push((id, body));
            axum::Json(serde_json::json!({}))
        }

        async fn report_undo(
            State(reports): State<Reports>,
            UrlPath(id): UrlPath<String>,
            body: axum::body::Bytes,
        ) -> axum::Json<serde_json::Value> {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            reports.lock().unwrap().push((format!("undo {id}"), body));
            axum::Json(serde_json::Value::Null)
        }

        let reports = Reports::default();
        let app = axum::Router::new()
            .route("/api/nocturne-device/proposals/{id}/apply", put(report))
            .route("/api/nocturne-device/proposals/{id}/undo", put(report_undo))
            .with_state(reports.clone());
        let (dir, api) = home_signed_in_to(app).await;
        (dir, api, reports)
    }

    /// A home folder with a current context for an Archestra that answers
    /// with `app`, signed in with a device key.
    async fn home_signed_in_to(app: axum::Router) -> (tempfile::TempDir, Api) {
        use crate::bridge::config::{Config, ControlPlaneConfig};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let mut contexts = crate::contexts::Contexts::empty();
        let id = contexts.add(&url, Some("test"));
        contexts.current = Some(id.clone());
        let context = contexts.by_id_mut(&id).unwrap();
        context.bridge_config = Some(context.new_bridge_config());
        crate::contexts::save(dir.path(), &contexts).unwrap();
        let context = contexts.current().cloned().unwrap();
        let config = Config::new(ControlPlaneConfig {
            base_url: url,
            tunnel_id: "tunnel_t0".to_owned(),
            api_key: "key".to_owned(),
            grant: false,
        });
        let path = context.bridge_config_path(dir.path()).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        config.save(&path).unwrap();
        let api = Api::new(dir.path(), &context).unwrap();
        assert!(api.is_signed_in());
        (dir, api)
    }

    type Reports = std::sync::Arc<std::sync::Mutex<Vec<(String, serde_json::Value)>>>;

    #[tokio::test]
    async fn the_tray_applies_what_waits_once_and_says_how_it_went_again_when_asked_again() {
        let (home, api, reports) = signed_in_home().await;
        let waits = |id: &str, edits: Vec<Edit>| Proposal {
            edits,
            apply: Some(Apply {
                state: "running".into(),
                error: None,
                url: None,
                updated_at: "2026-12-17T14:37:02.502Z".into(),
            }),
            ..proposal(id)
        };
        let applied = waits(
            "00000000-0000-4000-8000-000000000001",
            vec![Edit {
                old: String::new(),
                new: "- Ask before you push.\n".into(),
            }],
        );
        let gone = Proposal {
            change_kind: "skill_edit".into(),
            target: "~/.claude/skills/push/SKILL.md".into(),
            ..waits(
                "00000000-0000-4000-8000-000000000002",
                vec![Edit {
                    old: "- Be brief.".into(),
                    new: "- Be plain.".into(),
                }],
            )
        };
        let not_asked = proposal("00000000-0000-4000-8000-000000000003");
        let all = [applied.clone(), gone.clone(), not_asked];
        let mut handled = Handled::default();
        let rules = home.path().join(".claude/CLAUDE.md");

        assert!(apply_waiting(home.path(), &api, &all, &mut handled, None).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        let done = (
            applied.id.clone(),
            serde_json::json!({"state": "done", "error": null}),
        );
        let failed = (
            gone.id.clone(),
            serde_json::json!({
                "state": "failed",
                "error": "~/.claude/skills/push/SKILL.md does not exist, so there is nothing to change."
            }),
        );
        assert_eq!(*reports.lock().unwrap(), vec![done.clone(), failed.clone()]);

        // Archestra did not keep the reports: the same click comes again.
        // Only the reports go again; the rule is not added twice.
        assert!(apply_waiting(home.path(), &api, &all, &mut handled, None).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        assert_eq!(
            *reports.lock().unwrap(),
            vec![done.clone(), failed.clone(), done, failed]
        );

        // The process after this one (the agent after the watch of a tray
        // icon, a new start) knows it too: the rule is not added twice.
        let mut next = Handled::load(home.path());
        assert!(apply_waiting(home.path(), &api, &all, &mut next, None).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        assert_eq!(reports.lock().unwrap().len(), 6);
    }

    /// The agent that ends writes no proposal that it did not begin: each
    /// write passes the gate of the applies, and the proposals that are
    /// left wait for the next agent. One that began is counted to its end.
    #[tokio::test]
    async fn an_agent_that_ends_writes_no_other_proposal() {
        let (home, api, reports) = signed_in_home().await;
        let rules = home.path().join(".claude/CLAUDE.md");
        let waits = |id: &str, rule: &str| Proposal {
            edits: vec![Edit {
                old: String::new(),
                new: format!("- {rule}\n"),
            }],
            apply: Some(Apply {
                state: "running".into(),
                error: None,
                url: None,
                updated_at: "2026-12-17T14:37:02.502Z".into(),
            }),
            ..proposal(id)
        };
        let first = waits(
            "00000000-0000-4000-8000-000000000001",
            "Ask before you push.",
        );
        let second = waits("00000000-0000-4000-8000-000000000002", "Be plain.");
        let applies = Applies::default();
        let mut handled = Handled::default();

        // The agent runs: the write passes, and is no longer counted when
        // the report goes.
        assert!(
            apply_waiting(
                home.path(),
                &api,
                std::slice::from_ref(&first),
                &mut handled,
                Some(&applies)
            )
            .await
        );
        assert_eq!(applies.in_work().load(Ordering::SeqCst), 0);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        assert_eq!(reports.lock().unwrap().len(), 1);

        // The agent ends: the second proposal is not written, and the
        // first is not written again.
        applies.end();
        let all = [first, second];
        assert!(!apply_waiting(home.path(), &api, &all, &mut handled, Some(&applies)).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Ask before you push.\n"
        );
        assert_eq!(applies.in_work().load(Ordering::SeqCst), 0);
    }

    #[tokio::test]
    async fn the_tray_undoes_what_it_applied_when_undo_is_clicked() {
        let (home, api, reports) = signed_in_home().await;
        let rules = home.path().join(".claude/CLAUDE.md");
        std::fs::create_dir_all(rules.parent().unwrap()).unwrap();
        std::fs::write(&rules, "- Be brief.\n").unwrap();
        let asked = |state: &str, at: &str| Proposal {
            edits: vec![Edit {
                old: String::new(),
                new: "- Ask before you push.\n".into(),
            }],
            apply: Some(Apply {
                state: state.into(),
                error: None,
                url: None,
                updated_at: at.into(),
            }),
            ..proposal("00000000-0000-4000-8000-000000000001")
        };
        let mut handled = Handled::default();

        let apply = [asked("running", "2026-12-17T14:00:00.000Z")];
        assert!(apply_waiting(home.path(), &api, &apply, &mut handled, None).await);
        assert_eq!(
            std::fs::read_to_string(&rules).unwrap(),
            "- Be brief.\n- Ask before you push.\n"
        );
        let undo = [asked("undoing", "2026-12-17T14:05:00.000Z")];
        assert!(apply_waiting(home.path(), &api, &undo, &mut handled, None).await);
        assert_eq!(std::fs::read_to_string(&rules).unwrap(), "- Be brief.\n");
        assert_eq!(
            reports.lock().unwrap().last().unwrap(),
            &(
                format!("undo {}", undo[0].id),
                serde_json::json!({"state": "done", "error": null})
            )
        );
    }
}
