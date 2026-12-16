//! `archestra sessions`: the upload of the person's Claude Code sessions to
//! the Archestra of the current context, with the rule files and skills of
//! their folders. Nothing goes before the person approves it in a review: a
//! new session and a session that changed after its upload wait for one,
//! and a session the person left out stays out. The upload carries the
//! device key of this computer, which the MCP bridge uses too: a computer
//! with none signs in when the upload starts. No app needs to be connected.
//!
//! The tray icon uses the same parts: [`load_review`] and [`apply_review`]
//! for its review window, [`overview`] for its menu, a child process with
//! [`UPLOAD_ARGS`] for the upload, and [`current_progress`] for how far it
//! is.
//!
//! Not on Linux yet: there the command says so.

mod api;
mod content;
mod device;
mod matching;
mod mcp;
mod preview;
mod progress;
mod review;
mod scan;
mod search;
mod staged;
mod store;
mod terminal;
mod upload;

use std::io::{self, BufRead, IsTerminal, Write};
use std::path::Path;
use std::process::ExitCode;

use self::progress::{plural, size};
use self::scan::Found;
use self::store::{Decision, Store};
use crate::contexts::{self, Context, ContextError};
use crate::startup_check::screen::{Palette, Tty};

pub use self::api::ApiError;
pub use self::preview::{Look, Place, Preview, PreviewJob};
pub(crate) use self::progress::size as shown_size;
pub use self::progress::{Outcome, Progress};
#[cfg(test)]
pub(crate) use self::review::tests::sample_review;
pub use self::review::{
    LIMITS, Limit, ProjectRow, Review, ReviewRow, SetupRow, SetupSearch, Totals,
};
pub use self::search::{Hit, SearchJob, SearchResult};
pub use self::store::SessionState;
pub use self::upload::UploadError;

/// The arguments of `archestra` that upload what waits, for a child process
/// of the tray icon. It writes its progress where [`current_progress`]
/// reads it.
pub const UPLOAD_ARGS: [&str; 2] = ["sessions", "upload"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionsCommand {
    /// Check the sessions to upload and leave out the others, then upload.
    Review,
    /// Upload the approved sessions that Archestra does not have.
    Upload,
    Status,
    List,
    Exclude(Vec<String>),
    /// Approve sessions that were left out.
    Include(Vec<String>),
    UploadAgain(Vec<String>),
    /// The MCP server for an agent, on stdio ([`mcp`]).
    Mcp,
    /// Adds the MCP server to Claude Code.
    McpInstall,
    /// Shows what an agent staged, and uploads it after the person
    /// confirms.
    Confirm,
}

#[derive(Debug, thiserror::Error)]
pub enum SessionsError {
    #[error("archestra cannot find the home folder.")]
    NoHome,
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error(transparent)]
    Upload(#[from] UploadError),
    #[error("archestra could not read or write its files of the sessions: {0}")]
    Files(#[from] io::Error),
    #[error("This computer has no session {0}. See the sessions: `archestra sessions list`.")]
    Unknown(String),
    #[error("This needs a terminal to ask you. Run it in a terminal, or use the tray icon.")]
    NoTerminal,
}

/// The sessions by state, for the menu of the tray icon.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Overview {
    pub new: usize,
    pub changed: usize,
    pub waiting: usize,
    pub uploaded: usize,
    pub excluded: usize,
    /// Older than the sessions the last review proposed, and not changed
    /// since: a review with a higher limit proposes them.
    pub later: usize,
    /// The person went through a review once.
    pub reviewed: bool,
    /// This computer has a device key of the context. Without one, the
    /// upload signs in first.
    pub signed_in: bool,
}

impl Overview {
    /// Sessions wait for the person's review.
    pub fn review_due(&self) -> bool {
        self.new + self.changed > 0
    }
}

/// Runs a command of `archestra sessions`.
pub fn run(command: &SessionsCommand) -> Result<ExitCode, SessionsError> {
    let home = std::env::home_dir().ok_or(SessionsError::NoHome)?;
    // The MCP server starts with no context too: its tools say what is
    // missing.
    match command {
        SessionsCommand::Mcp => {
            mcp::serve()?;
            return Ok(ExitCode::SUCCESS);
        }
        SessionsCommand::McpInstall => return Ok(install_mcp(&home)),
        _ => {}
    }
    let context = current_context(&home)?;
    let store = Store::of(&home, &context);
    match command {
        SessionsCommand::Review => review_on_terminal(&home, &context),
        SessionsCommand::Upload => upload_here(&home, &context),
        SessionsCommand::Status => {
            for line in status_lines(&home, &context, &store)? {
                println!("{line}");
            }
            Ok(ExitCode::SUCCESS)
        }
        SessionsCommand::List => {
            let found = scan::scan(&home, &store)?;
            if found.is_empty() {
                println!("This computer has no Claude Code sessions.");
            }
            for session in &found {
                println!("{}", list_line(session));
            }
            Ok(ExitCode::SUCCESS)
        }
        SessionsCommand::Exclude(ids) => decide(&home, &store, ids, Change::Exclude),
        SessionsCommand::Include(ids) => decide(&home, &store, ids, Change::Include),
        SessionsCommand::UploadAgain(ids) => decide(&home, &store, ids, Change::Again),
        SessionsCommand::Mcp | SessionsCommand::McpInstall => unreachable!("handled above"),
        SessionsCommand::Confirm => confirm_on_terminal(&home, &context),
    }
}

/// The name of the MCP server in the agent's app.
const MCP_NAME: &str = "archestra-sessions";

/// Adds `archestra sessions mcp` to Claude Code for every folder of the
/// user, with `claude mcp add`. Without `claude`, prints the command.
fn install_mcp(home: &Path) -> ExitCode {
    let installed = crate::layout::program_path(home);
    let program = if installed.is_file() {
        installed
    } else {
        std::env::current_exe().unwrap_or(installed)
    };
    let program = program.to_string_lossy().into_owned();
    let arguments = [
        "mcp",
        "add",
        "--scope",
        "user",
        MCP_NAME,
        "--",
        program.as_str(),
        "sessions",
        "mcp",
    ];
    let shown = format!(
        "claude {}",
        arguments
            .iter()
            .map(|word| shell_word(word))
            .collect::<Vec<_>>()
            .join(" ")
    );
    let env = crate::connect::command::CommandEnv {
        path: std::env::var_os("PATH"),
        pathext: std::env::var_os("PATHEXT"),
        ..Default::default()
    };
    let Some(claude) = crate::connect::command::find_program("claude", &env) else {
        println!("Claude Code is not on the PATH. Add the MCP server to it with:\n  {shown}");
        return ExitCode::FAILURE;
    };
    match std::process::Command::new(claude).args(arguments).status() {
        Ok(status) if status.success() => {
            println!(
                "Added the MCP server {MCP_NAME} to Claude Code. In a new session, ask Claude to help you choose the sessions to upload to the Dreamer."
            );
            ExitCode::SUCCESS
        }
        Ok(_) => {
            println!(
                "Claude Code did not add the MCP server. When it has one of this name already, remove it with `claude mcp remove {MCP_NAME} --scope user`, then run this again. The command was:\n  {shown}"
            );
            ExitCode::FAILURE
        }
        Err(error) => {
            println!(
                "archestra could not run Claude Code: {error}. Add the MCP server with:\n  {shown}"
            );
            ExitCode::FAILURE
        }
    }
}

/// A word of a command as a person types it.
fn shell_word(word: &str) -> String {
    if !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '/' | ':' | '\\'))
    {
        word.to_owned()
    } else {
        format!("\"{word}\"")
    }
}

/// What an agent staged, on the terminal: the person confirms it, then it
/// is uploaded.
fn confirm_on_terminal(home: &Path, context: &Context) -> Result<ExitCode, SessionsError> {
    eprintln!("Reading your Claude Code sessions…");
    let store = Store::of(home, context);
    let staged = staged::Staged::read(&store);
    let review = load_review(home)?;
    let plan = staged::Plan::of(&review, &staged);
    if !plan.has_work(&staged) {
        println!("Nothing is staged and nothing waits for the upload.");
        return Ok(ExitCode::SUCCESS);
    }
    println!("{}", plan.summary(&context.name, usize::MAX));
    if !io::stdin().is_terminal() {
        return Err(SessionsError::NoTerminal);
    }
    print!(
        "{} [y/N] ",
        if plan.sessions.is_empty() {
            "Keep these choices?"
        } else {
            "Upload now?"
        }
    );
    io::stdout().flush()?;
    let mut answer = String::new();
    io::stdin().lock().read_line(&mut answer)?;
    if !matches!(answer.trim(), "y" | "Y" | "yes" | "Yes") {
        println!("Nothing changed. The selection stays staged.");
        return Ok(ExitCode::SUCCESS);
    }
    staged::apply(&store, &plan, &staged)?;
    if plan.sessions.is_empty() {
        println!("Saved. No session waits for the upload.");
        return Ok(ExitCode::SUCCESS);
    }
    upload_here(home, context)
}

fn current_context(home: &Path) -> Result<Context, SessionsError> {
    let contexts = contexts::load(home).ready()?;
    Ok(contexts::current_of(&contexts)?.clone())
}

/// The review of the sessions of the current context, for the window of
/// the tray icon. It reads every new or changed file of the sessions, so
/// it can take a while the first time.
pub fn load_review(home: &Path) -> Result<Review, SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    let found = scan::scan(home, &store)?;
    Ok(review_of(home, &store, &found))
}

/// Keeps what the person decided in the review. Start an upload after it
/// for the sessions that wait: [`UPLOAD_ARGS`].
pub fn apply_review(home: &Path, review: &Review) -> Result<(), SessionsError> {
    let context = current_context(home)?;
    review.apply(&Store::of(home, &context))?;
    Ok(())
}

/// The sessions of the current context by state.
pub fn overview(home: &Path) -> Result<Overview, SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    let found = scan::scan(home, &store)?;
    Ok(overview_of(home, &context, &store, &found))
}

/// The progress of the upload of the current context, if one ran.
pub fn current_progress(home: &Path) -> Option<Progress> {
    progress::of_current(home)
}

fn review_of(home: &Path, store: &Store, found: &[Found]) -> Review {
    Review::of(
        found,
        uploading(store),
        home,
        &store.state(),
        review::setup_of(home),
    )
}

fn uploading(store: &Store) -> bool {
    progress::read(store).is_some_and(|progress| progress.is_running())
}

fn overview_of(home: &Path, context: &Context, store: &Store, found: &[Found]) -> Overview {
    let mut overview = Overview {
        reviewed: store.state().reviewed,
        signed_in: api::Api::new(home, context).is_ok_and(|api| api.is_signed_in()),
        ..Overview::default()
    };
    for session in found {
        match session.entry.state() {
            SessionState::New => overview.new += 1,
            SessionState::Changed => overview.changed += 1,
            SessionState::Waiting | SessionState::Uploading => overview.waiting += 1,
            SessionState::Uploaded => overview.uploaded += 1,
            SessionState::Excluded => overview.excluded += 1,
            SessionState::Later => overview.later += 1,
        }
    }
    overview
}

fn status_lines(
    home: &Path,
    context: &Context,
    store: &Store,
) -> Result<Vec<String>, SessionsError> {
    let found = scan::scan(home, store)?;
    let overview = overview_of(home, context, store, &found);
    let mut lines = vec![format!(
        "Sessions of {}: {} uploaded, {} waiting for the upload, {} new, {} changed, {} left out, {} older than the last review proposed.",
        context.name,
        overview.uploaded,
        overview.waiting,
        overview.new,
        overview.changed,
        overview.excluded,
        overview.later
    )];
    if let Some(progress) = progress::read(store) {
        lines.push(progress.line());
    }
    if !overview.signed_in {
        lines.push(format!(
            "This computer is not signed in to {}. The upload signs it in: you approve it in the browser.",
            context.name
        ));
    }
    if overview.review_due() {
        lines.push("Review the new and changed sessions: `archestra sessions review`.".to_owned());
    } else if overview.waiting > 0 {
        lines.push("Upload them now: `archestra sessions upload`.".to_owned());
    }
    Ok(lines)
}

fn list_line(session: &Found) -> String {
    let scanned = &session.entry.scanned;
    let state = match session.entry.state() {
        SessionState::New => "new",
        SessionState::Changed => "changed",
        SessionState::Waiting | SessionState::Uploading => "waiting",
        SessionState::Uploaded => "uploaded",
        SessionState::Excluded => "left out",
        SessionState::Later => "older",
    };
    let activity = scanned
        .ended_at
        .as_deref()
        .or(scanned.started_at.as_deref())
        .map(progress::shown_time)
        .unwrap_or_default();
    format!(
        "{}  {state:<9}  {activity:<16}  {}  {}  {}",
        session.id,
        scanned.project,
        size(scanned.size()),
        scanned.title
    )
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Change {
    Exclude,
    Include,
    Again,
}

/// Excludes, includes or sends again the sessions with these ids. A
/// session included or sent again is approved at its files now.
fn decide(
    home: &Path,
    store: &Store,
    ids: &[String],
    change: Change,
) -> Result<ExitCode, SessionsError> {
    let found = scan::scan(home, store)?;
    let mut changed = Vec::new();
    for id in ids {
        let session = found
            .iter()
            .find(|session| session.id == *id)
            .ok_or_else(|| SessionsError::Unknown(id.clone()))?;
        changed.push(session);
    }
    for session in &changed {
        let mut entry = session.entry.clone();
        entry.decision = match change {
            Change::Exclude => Decision::Excluded,
            Change::Include | Change::Again => Decision::Approved {
                files: entry.scanned.hashes(),
                again: change == Change::Again,
            },
        };
        store.save_entry(&session.id, &entry)?;
    }
    let sessions = plural(changed.len(), "session");
    let them = if changed.len() == 1 { "it" } else { "them" };
    println!(
        "{}",
        match change {
            Change::Exclude => format!("Left out {sessions}. The upload does not send {them}."),
            Change::Include => format!(
                "Included {sessions}. The next upload sends {them}: `archestra sessions upload`."
            ),
            Change::Again =>
                format!("The next upload sends {sessions} again: `archestra sessions upload`."),
        }
    );
    Ok(ExitCode::SUCCESS)
}

/// The review on the terminal, then the upload of what it approved.
fn review_on_terminal(home: &Path, context: &Context) -> Result<ExitCode, SessionsError> {
    eprintln!("Reading your Claude Code sessions…");
    let store = Store::of(home, context);
    let found = scan::scan(home, &store)?;
    let mut review = review_of(home, &store, &found);
    let mut tty = Tty::open().ok_or(SessionsError::NoTerminal)?;
    let ended = terminal::run(&mut tty, &mut review, &context.name, Palette::from_env());
    tty.close(&[]);
    match ended? {
        terminal::Ended::Canceled => {
            println!("Nothing changed.");
            Ok(ExitCode::SUCCESS)
        }
        terminal::Ended::Confirmed => {
            review.apply(&store)?;
            if review.to_upload() == 0 {
                println!("Saved. No session waits for the upload.");
                return Ok(ExitCode::SUCCESS);
            }
            println!("Step 3 of 3: the upload to {}.", context.name);
            upload_here(home, context)
        }
    }
}

/// An upload in this process, with a line for each session.
fn upload_here(home: &Path, context: &Context) -> Result<ExitCode, SessionsError> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut shown = None;
    let mut on_progress = |progress: &Progress| {
        if progress.finished_at.is_none() && progress.current.is_some() && progress.current != shown
        {
            shown.clone_from(&progress.current);
            eprintln!(
                "Uploading {} of {}: {}",
                progress.sessions_done + progress.sessions_failed + 1,
                progress.sessions_total,
                progress.current.as_deref().unwrap_or_default()
            );
        }
    };
    let progress = runtime.block_on(upload::run(
        home,
        context,
        &upload::RETRY,
        upload::SignIn::Allowed { open_browser: true },
        &mut on_progress,
    ))?;
    println!("{}", progress.line());
    Ok(match progress.outcome {
        Some(Outcome::Done) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    })
}

/// Whether to offer the review of the sessions of the current context now:
/// once for each context, before any review, when this computer has
/// sessions. `true` keeps that it was
/// offered, so neither the terminal nor the tray icon offers it again.
pub fn take_offer(home: &Path) -> bool {
    current_context(home).is_ok_and(|context| take_offer_of(home, &context))
}

fn take_offer_of(home: &Path, context: &Context) -> bool {
    let store = Store::of(home, context);
    let mut state = store.state();
    if state.offered || state.reviewed {
        return false;
    }
    if crate::agent_files::sessions::find(&crate::agent_files::claude_dir(home)).is_empty() {
        return false;
    }
    state.offered = true;
    if let Err(error) = store.save_state(&state) {
        tracing::warn!(%error, "archestra could not keep that it asked about the sessions");
        return false;
    }
    true
}

/// After the first `archestra connect` in a terminal that connected an app:
/// asks once per context whether to review the sessions now.
pub fn offer_after_connect() {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return;
    }
    let Some(home) = std::env::home_dir() else {
        return;
    };
    let Ok(context) = current_context(&home) else {
        return;
    };
    if !take_offer_of(&home, &context) {
        return;
    }
    print!(
        "\nArchestra can keep your Claude Code sessions, so that it learns from them. Nothing goes before you choose.\nChoose the sessions to upload now? [y/N] "
    );
    let _ = io::stdout().flush();
    let mut answer = String::new();
    if io::stdin().lock().read_line(&mut answer).is_err() {
        return;
    }
    if !matches!(answer.trim(), "y" | "Y" | "yes" | "Yes") {
        println!("Choose them later: `archestra sessions review`.");
        return;
    }
    if let Err(error) = review_on_terminal(&home, &context) {
        eprintln!("archestra: {error}");
    }
}

#[cfg(test)]
mod tests;
