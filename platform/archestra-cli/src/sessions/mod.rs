//! `archestra sessions`: the upload of the person's Claude Code sessions to
//! the Archestra of the current context, with the rule files and skills of
//! their folders. An upload sends every session that Archestra does not
//! have as it is here: the new ones, and those that changed since their
//! upload. The skip list ([`skip`]) leaves sessions out, for this upload and
//! the later ones. The upload carries the device key of this computer,
//! which the MCP bridge uses too: a computer with none signs in when the
//! upload starts. No app needs to be connected.
//!
//! The tray icon uses the same parts: [`pending`] and [`Pending::count`]
//! for its dialog, a child process with [`UPLOAD_ARGS`] for the upload, and
//! [`current_progress`] for how far it is.

pub(crate) mod api;
pub(crate) mod device;
mod progress;
mod scan;
pub mod skip;
mod store;
mod upload;

use std::collections::BTreeSet;
use std::io::{self, BufRead, IsTerminal};
use std::path::Path;
use std::process::ExitCode;

use self::progress::{plural, size};
use self::scan::Found;
use self::skip::{Rule, SkipList};
use self::store::Store;
use crate::contexts::{self, Context, ContextError};

pub use self::api::ApiError;
pub use self::progress::{Outcome, Progress};
pub use self::store::SessionState;
pub use self::upload::UploadError;

/// The arguments of `archestra` that upload the new sessions at once, for
/// a child process of the tray icon. It writes its progress where
/// [`current_progress`] reads it.
pub const UPLOAD_ARGS: [&str; 3] = ["sessions", "upload", "--now"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionsCommand {
    /// Count the new sessions, show how to leave some out, then upload.
    /// `now`: upload at once.
    Upload {
        now: bool,
    },
    Status,
    List,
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
    #[error("{0}")]
    SkipList(String),
}

/// The sessions that Archestra does not have as they are here, before the
/// skip list.
#[derive(Debug, Clone, Default)]
pub struct Pending {
    pub sessions: Vec<PendingSession>,
    /// The rule files and skills that go with them, by their paths from
    /// `~`.
    pub setup: Vec<String>,
    /// An upload runs now.
    pub uploading: bool,
}

#[derive(Debug, Clone)]
pub struct PendingSession {
    pub id: String,
    pub project: String,
    /// The folder it ran in.
    pub cwd: String,
    pub size: u64,
    /// The folder of its transcript, from `~`.
    pub transcripts: String,
}

/// What an upload sends with a skip list.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Count {
    pub to_upload: usize,
    /// The projects of the sessions it sends.
    pub projects: usize,
    pub bytes: u64,
    /// New sessions that the skip list leaves out.
    pub skipped: usize,
}

impl Pending {
    pub fn count(&self, home: &Path, skip: &SkipList) -> Count {
        let mut count = Count::default();
        let mut projects = BTreeSet::new();
        for session in &self.sessions {
            let subject = skip::Subject {
                id: &session.id,
                project: &session.project,
                cwd: &session.cwd,
            };
            if skip.skips(home, subject) {
                count.skipped += 1;
            } else {
                count.to_upload += 1;
                count.bytes += session.size;
                projects.insert(session.project.as_str());
            }
        }
        count.projects = projects.len();
        count
    }
}

/// The line that says what an upload sends, the same in the terminal and
/// in the tray icon.
pub fn count_line(count: &Count, target: &str) -> String {
    let skipped = match count.skipped {
        0 => String::new(),
        n if count.to_upload == 0 => format!(" The skip list leaves out {}.", plural(n, "session")),
        n => format!(" The skip list leaves out {n} more."),
    };
    if count.to_upload == 0 {
        return format!("No new Claude Code sessions to upload to {target}.{skipped}");
    }
    let sessions = match count.to_upload {
        1 => "1 new Claude Code session".to_owned(),
        n => format!("{n} new Claude Code sessions"),
    };
    let from = match count.skipped {
        0 => "all projects".to_owned(),
        _ => plural(count.projects, "project"),
    };
    format!("Upload {sessions} from {from} to {target}.{skipped}")
}

/// Runs a command of `archestra sessions`.
pub fn run(command: &SessionsCommand) -> Result<ExitCode, SessionsError> {
    let home = std::env::home_dir().ok_or(SessionsError::NoHome)?;
    let context = current_context(&home)?;
    let store = Store::of(&home, &context);
    match command {
        SessionsCommand::Upload { now: true } => upload_here(&home, &context),
        SessionsCommand::Upload { now: false } => upload_on_terminal(&home, &context),
        SessionsCommand::Status => {
            for line in status_lines(&home, &context, &store)? {
                println!("{line}");
            }
            Ok(ExitCode::SUCCESS)
        }
        SessionsCommand::List => {
            migrate(&home, &store).map_err(SessionsError::SkipList)?;
            let skip = SkipList::read(&home).map_err(SessionsError::SkipList)?;
            let found = scan::scan(&home, &store)?;
            if found.is_empty() {
                println!("This computer has no Claude Code sessions.");
            }
            for session in &found {
                println!("{}", list_line(&home, &skip, session));
            }
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn current_context(home: &Path) -> Result<Context, SessionsError> {
    let contexts = contexts::load(home).ready()?;
    Ok(contexts::current_of(&contexts)?.clone())
}

/// The sessions of the current context that an upload would send before
/// the skip list. It reads every new or changed file of the sessions, so it
/// can take a while the first time.
pub fn pending(home: &Path) -> Result<Pending, SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    migrate(home, &store).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, &store)?;
    let mut pending = pending_of(home, &store, &found);
    let folders: Vec<(&str, &str)> = pending
        .sessions
        .iter()
        .map(|session| (session.cwd.as_str(), session.project.as_str()))
        .collect();
    pending.setup =
        crate::agent_files::setup::collect(home, &crate::agent_files::claude_dir(home), &folders)
            .into_iter()
            .map(|item| item.path)
            .collect();
    Ok(pending)
}

fn pending_of(home: &Path, store: &Store, found: &[Found]) -> Pending {
    Pending {
        sessions: found
            .iter()
            .filter(|session| session.entry.state() != SessionState::Uploaded)
            .map(|session| PendingSession {
                id: session.id.clone(),
                project: session.entry.scanned.project.clone(),
                cwd: session.entry.scanned.cwd.clone(),
                size: session.entry.scanned.size(),
                transcripts: session
                    .paths
                    .first()
                    .and_then(|(_, main)| main.parent())
                    .map(|folder| crate::agent_files::tilde(home, folder))
                    .unwrap_or_default(),
            })
            .collect(),
        setup: Vec::new(),
        uploading: progress::read(store).is_some_and(|progress| progress.is_running()),
    }
}

/// The rule files of the upload, one a line, and its skills, one line for
/// each folder of skills: `12 skills in ~/code/.claude/skills`.
fn setup_lines(paths: &[String]) -> Vec<String> {
    let mut files = Vec::new();
    let mut skills: Vec<(String, usize)> = Vec::new();
    for path in paths {
        let skill_folder = Path::new(path)
            .file_name()
            .filter(|name| *name == "SKILL.md")
            .and_then(|_| Path::new(path).parent()?.parent());
        match skill_folder {
            Some(folder) => {
                let folder = folder.to_string_lossy().into_owned();
                match skills.iter_mut().find(|(known, _)| *known == folder) {
                    Some((_, count)) => *count += 1,
                    None => skills.push((folder, 1)),
                }
            }
            None => files.push(path.clone()),
        }
    }
    files.extend(
        skills
            .into_iter()
            .map(|(folder, count)| format!("{} in {folder}", plural(count, "skill"))),
    );
    files
}

/// The most folders the prompt names for one project, and the most rule
/// files and skills it names.
const PROMPT_FOLDERS: usize = 5;
const PROMPT_FILES: usize = 40;

/// What the person asks an agent so that it writes the skip list: the
/// request, then what the scan found that would go, by project, and the
/// rule files and skills that go with it.
pub fn agent_prompt(home: &Path, product: &str, pending: &Pending) -> String {
    let mut prompt = skip::agent_prompt(home, product);
    prompt.push_str(&scan_lines(home, pending));
    prompt.push_str("\n\n");
    prompt.push_str(&skip::save_instruction(home));
    prompt
}

/// What the scan found that would go, for the prompt: the projects with
/// their folders and transcripts, and the rule files and skills.
fn scan_lines(home: &Path, pending: &Pending) -> String {
    let mut prompt = String::new();
    if pending.sessions.is_empty() {
        return prompt;
    }
    // The projects, the one with the most sessions first.
    let mut projects: Vec<(&str, Vec<&PendingSession>)> = Vec::new();
    for session in &pending.sessions {
        match projects
            .iter_mut()
            .find(|(name, _)| *name == session.project)
        {
            Some((_, sessions)) => sessions.push(session),
            None => projects.push((&session.project, vec![session])),
        }
    }
    projects.sort_by(|a, b| b.1.len().cmp(&a.1.len()).then(a.0.cmp(b.0)));
    prompt.push_str(&format!(
        "\n\nThe upload sends {} from these projects:",
        plural(pending.sessions.len(), "session")
    ));
    for (name, sessions) in &projects {
        let mut folders: Vec<String> = Vec::new();
        let mut transcripts: Vec<&str> = Vec::new();
        for session in sessions {
            let folder = crate::agent_files::tilde(home, Path::new(&session.cwd));
            if !folders.contains(&folder) {
                folders.push(folder);
            }
            if !transcripts.contains(&session.transcripts.as_str()) {
                transcripts.push(&session.transcripts);
            }
        }
        let more = folders.len().saturating_sub(PROMPT_FOLDERS);
        folders.truncate(PROMPT_FOLDERS);
        let mut shown = folders.join(", ");
        if more > 0 {
            shown.push_str(&format!(" and {more} more"));
        }
        prompt.push_str(&format!(
            "\n- {}: {}, run in {shown}; transcripts in {}",
            if *name == "no repo" {
                "no repo".to_owned()
            } else {
                format!("project {name}")
            },
            plural(sessions.len(), "session"),
            transcripts.join(", ")
        ));
    }
    if !pending.setup.is_empty() {
        prompt.push_str(
            "\n\nThese rule files and skills go with them. Leave one out with a line `file: <path>`, or a folder of skills with `file: <folder>/**`:",
        );
        let lines = setup_lines(&pending.setup);
        for line in lines.iter().take(PROMPT_FILES) {
            prompt.push_str(&format!("\n- {line}"));
        }
        if lines.len() > PROMPT_FILES {
            prompt.push_str(&format!("\n- and {} more", lines.len() - PROMPT_FILES));
        }
    }
    prompt
}

/// The progress of the upload of the current context, if one ran.
pub fn current_progress(home: &Path) -> Option<Progress> {
    progress::of_current(home)
}

/// Once for each context: moves what the reviews of an older program left
/// out to the skip list, so that no upload sends it. The sessions keep
/// their ids; the projects and folders left out become lines too. A review
/// named the sessions with no folder by "": that name becomes no line, and
/// their ids keep them out.
pub(crate) fn migrate(home: &Path, store: &Store) -> Result<(), String> {
    let mut state = store.state();
    if state.skip_list_migrated {
        return Ok(());
    }
    const WHY: &str = "left out in an earlier review";
    let sessions: Vec<String> = store
        .entries()
        .into_iter()
        .filter(|(_, entry)| entry.was_left_out())
        .map(|(id, _)| id)
        .collect();
    let mut lines: Vec<(Rule, &str)> = state
        .excluded_projects
        .iter()
        .map(|name| {
            // The review named a folder that is no repo by its path.
            let rule = if name.starts_with(['~', '/', '\\']) || name.contains(":\\") {
                Rule::Folder(name.clone())
            } else {
                Rule::Project(name.clone())
            };
            (rule, WHY)
        })
        .collect();
    lines.extend(sessions.into_iter().map(|id| (Rule::Session(id), WHY)));
    skip::append(home, &lines)?;
    state.skip_list_migrated = true;
    store
        .save_state(&state)
        .map_err(|error| format!("archestra could not write its files of the sessions: {error}"))
}

fn status_lines(
    home: &Path,
    context: &Context,
    store: &Store,
) -> Result<Vec<String>, SessionsError> {
    migrate(home, store).map_err(SessionsError::SkipList)?;
    let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, store)?;
    let pending = pending_of(home, store, &found);
    let count = pending.count(home, &skip);
    let uploaded = found.len() - pending.sessions.len();
    let mut lines = vec![format!(
        "Sessions of {}: {uploaded} uploaded, {} new or changed, {} left out by the skip list ({}).",
        context.name,
        count.to_upload,
        count.skipped,
        skip::SHOWN_PATH
    )];
    if let Some(progress) = progress::read(store) {
        lines.push(progress.line());
    }
    let api = api::Api::new(home, context).ok();
    if !api.as_ref().is_some_and(api::Api::is_signed_in) {
        // With `archestra login` the upload signs the computer in with no
        // approval.
        let logged_in = api.as_ref().is_some_and(|api| {
            crate::grant::signed_in(home, &crate::connect::remote::origin_of(api.base_url()))
                .is_some()
        });
        lines.push(if logged_in {
            format!(
                "This computer is not signed in to {}. The upload signs it in with your archestra login.",
                context.name
            )
        } else {
            format!(
                "This computer is not signed in to {}. The upload signs it in: you approve it in the browser.",
                context.name
            )
        });
    }
    if count.to_upload > 0 {
        lines.push("Upload them: `archestra sessions upload`.".to_owned());
    }
    Ok(lines)
}

fn list_line(home: &Path, skip: &SkipList, session: &Found) -> String {
    let scanned = &session.entry.scanned;
    let state = match session.entry.state() {
        _ if skip.skips(home, upload::subject(session)) => "skipped",
        SessionState::New => "new",
        SessionState::Changed => "changed",
        SessionState::Uploaded => "uploaded",
    };
    let activity = scanned
        .ended_at
        .as_deref()
        .or(scanned.started_at.as_deref())
        .map(progress::shown_time)
        .unwrap_or_default();
    let folder = crate::agent_files::tilde(home, Path::new(&scanned.cwd));
    format!(
        "{}  {state:<8}  {activity:<16}  {}  {folder}  {}  {}",
        session.id,
        scanned.project,
        size(scanned.size()),
        scanned.title
    )
}

/// `archestra sessions upload`: how many sessions go, how to leave some
/// out with an agent, then the upload once the person is ready. With no
/// terminal to wait in, it says how to upload later.
fn upload_on_terminal(home: &Path, context: &Context) -> Result<ExitCode, SessionsError> {
    eprintln!("Looking for new Claude Code sessions…");
    let pending = pending(home)?;
    let count = |pending: &Pending| -> Result<Count, SessionsError> {
        let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
        Ok(pending.count(home, &skip))
    };
    // The product name, as the tray icon says it.
    let product = context.app_name.as_deref().unwrap_or("Archestra");
    let before = count(&pending)?;
    println!("{}", count_line(&before, product));
    if before.to_upload == 0 {
        return Ok(ExitCode::SUCCESS);
    }
    println!("\nTo leave some sessions out, ask Claude in any session:\n");
    for line in agent_prompt(home, product, &pending).lines() {
        println!("    {line}");
    }
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        println!(
            "\nClaude saves the skip list to {}. Then upload: `archestra sessions upload --now`.",
            skip::SHOWN_PATH
        );
        return Ok(ExitCode::SUCCESS);
    }
    println!(
        "\nClaude saves the skip list to {}, which later uploads use too. Press Enter when it is done, or paste what Claude wrote and press Enter on an empty line. Ctrl-C cancels.",
        skip::SHOWN_PATH
    );
    loop {
        let pasted = read_paste()?;
        if pasted.trim().is_empty() {
            break;
        }
        match skip::add_text(home, &pasted) {
            Ok(added) => {
                println!("Added {} to the skip list.", plural(added, "line"));
                break;
            }
            Err(error) => println!("{error}\nPaste it again, or press Enter to upload without it."),
        }
    }
    let after = count(&pending)?;
    if after != before {
        println!("{}", count_line(&after, product));
    }
    if after.to_upload == 0 {
        return Ok(ExitCode::SUCCESS);
    }
    upload_here(home, context)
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

/// Lines from the terminal up to an empty one, or up to the end of the
/// input.
fn read_paste() -> io::Result<String> {
    let mut text = String::new();
    for line in io::stdin().lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            break;
        }
        text.push_str(&line);
        text.push('\n');
    }
    Ok(text)
}

/// Whether to offer the upload of the sessions of the current context now:
/// once for each context, when this computer has sessions. `true` keeps
/// that it was offered, so neither the terminal nor the tray icon offers it
/// again.
pub fn take_offer(home: &Path) -> bool {
    current_context(home).is_ok_and(|context| take_offer_of(home, &context))
}

fn take_offer_of(home: &Path, context: &Context) -> bool {
    let store = Store::of(home, context);
    let mut state = store.state();
    if state.offered {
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
/// once per context, the upload opens with no question first. Nothing goes
/// before the person presses Enter; Ctrl-C leaves it.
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
    println!(
        "\nArchestra can learn from your Claude Code sessions. Nothing goes before you press Enter; `archestra sessions upload` brings this back later."
    );
    if let Err(error) = upload_on_terminal(&home, &context) {
        eprintln!("archestra: {error}");
    }
}

#[cfg(test)]
mod tests;
