//! One upload: the sessions Archestra does not have as they are here, but
//! those of the skip list ([`super::skip`]), then the rule files and
//! skills of the folders of the sessions on Archestra, then the MCP servers
//! and skills of this computer for "My AI" ([`inventory`]). A session is sent
//! whole, each file once: it counts as uploaded only when Archestra has
//! all its files. An upload that stops, with no network, sends the rest the
//! next time. A computer that is not signed in to Archestra, or whose key
//! Archestra refuses, signs in first.

use std::future::Future;
use std::io::{self, Write as _};
use std::path::Path;
use std::time::{Duration, SystemTime};

use flate2::Compression;
use flate2::write::GzEncoder;

use super::api::{Api, ApiError, SESSIONS_CLIENT, ServerSetupItem, SessionBody};
use super::device::{self, DeviceError};
use super::progress::{self, Outcome, Progress};
use super::scan::{Found, scan};
use super::skip::{SkipList, Subject};
use super::store::{FileHash, SessionState, Store};
use crate::agent_files::inventory;
use crate::agent_files::setup::{self, SetupItem};
use crate::agent_files::{claude_dir, tilde};
use crate::bridge::backoff::Backoff;
use crate::bridge::timestamp;
use crate::contexts::Context;

/// The most rule files and skills Archestra takes in one setup.
const SETUP_MAX: usize = 2000;

/// How a call that got no answer is tried again.
#[derive(Debug, Clone, Copy)]
pub(crate) struct Retry {
    pub backoff: Backoff,
    /// Tries of one call in all.
    pub tries: u32,
}

pub(crate) const RETRY: Retry = Retry {
    backoff: Backoff {
        initial: Duration::from_secs(2),
        max: Duration::from_secs(60),
    },
    tries: 5,
};

#[derive(Debug, thiserror::Error)]
pub enum UploadError {
    #[error("An upload of sessions runs already. See how far it is: `archestra sessions status`.")]
    Busy,
    /// No upload started: the computer is not signed in, or the address
    /// is bad.
    #[error(transparent)]
    Api(#[from] ApiError),
    /// The sign-in of this computer did not work.
    #[error(transparent)]
    Device(#[from] DeviceError),
    #[error("archestra could not read or write its files of the sessions: {0}")]
    Files(#[from] io::Error),
    /// The skip list cannot be read: nothing goes, so that nothing it
    /// leaves out goes by mistake.
    #[error("{0}")]
    SkipList(String),
}

/// Writes the progress to `progress.json` and shows it to the caller.
struct Reporter<'a> {
    store: &'a Store,
    on_progress: &'a mut dyn FnMut(&Progress),
}

impl Reporter<'_> {
    fn show(&mut self, progress: &Progress) {
        progress::write(self.store, progress);
        (self.on_progress)(progress);
    }
}

/// Why a session did not go.
enum Failure {
    /// Of this session only: the upload goes on with the next one.
    Session(String),
    /// No later call can work: the upload stops.
    Upload(String),
}

impl Failure {
    fn of(error: ApiError) -> Self {
        if error.stops_the_upload() {
            Self::Upload(error.to_string())
        } else {
            Self::Session(error.to_string())
        }
    }
}

/// Whether an upload may sign this computer in.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SignIn {
    /// It signs in when it has no key or Archestra refuses it. The
    /// approval page opens in the browser when `open_browser` is set; the
    /// address is printed always.
    Allowed { open_browser: bool },
    /// It does not start without a key that works.
    Never,
}

/// Uploads what waits in the context. `reviewed_only`: only the sessions
/// that the periodic upload had Claude read as they are. `Ok` with how it
/// ended, also when it stopped; `Err` when it did not start.
pub(crate) async fn run(
    home: &Path,
    context: &Context,
    retry: &Retry,
    sign_in: SignIn,
    reviewed_only: bool,
    on_progress: &mut dyn FnMut(&Progress),
) -> Result<Progress, UploadError> {
    let store = Store::of(home, context);
    let Some(_lock) = store.lock_upload()? else {
        return Err(UploadError::Busy);
    };
    super::migrate(home, &store).map_err(UploadError::SkipList)?;
    let skip = SkipList::read(home).map_err(UploadError::SkipList)?;
    let api = Api::new(home, context)?;
    let api = &api;
    let mut signed_in = false;
    if !api.is_signed_in() {
        if sign_in == SignIn::Never {
            return Err(ApiError::NotSignedIn(api.base_url().to_owned()).into());
        }
        sign_in_for_upload(home, api, sign_in).await?;
        signed_in = true;
    }
    let mut server = retried(retry, move || api.state()).await;
    if matches!(server, Err(ApiError::Refused(_))) && sign_in != SignIn::Never && !signed_in {
        sign_in_for_upload(home, api, sign_in).await?;
        server = retried(retry, move || api.state()).await;
    }
    let mut reporter = Reporter {
        store: &store,
        on_progress,
    };
    let mut progress = Progress::start();
    reporter.show(&progress);

    let mut found = scan(home, &store)?;
    let server = match server {
        Ok(server) => server,
        Err(error) => {
            progress.last_error = Some(error.to_string());
            progress.finish(Outcome::Stopped);
            reporter.show(&progress);
            return Ok(progress);
        }
    };
    // What Archestra has is what counts as uploaded.
    for session in &mut found {
        let mut on_server = server
            .sessions
            .iter()
            .find(|known| known.client_id == SESSIONS_CLIENT && known.session_id == session.id)
            .map(|known| known.files.clone())
            .unwrap_or_default();
        on_server.sort_by(|a, b| a.path.cmp(&b.path));
        if session.entry.uploaded != on_server {
            session.entry.uploaded = on_server;
            store.save_entry(&session.id, &session.entry)?;
        }
    }

    let waiting: Vec<usize> = (0..found.len())
        .filter(|index| {
            let session = &found[*index];
            session.entry.waits()
                && !skip.skips(home, subject(session))
                && !(reviewed_only && session.entry.needs_review())
        })
        .collect();
    progress.sessions_total = waiting.len();
    progress.bytes_total = waiting
        .iter()
        .map(|index| found[*index].entry.scanned.size())
        .sum();
    reporter.show(&progress);

    let mut stopped = false;
    for index in waiting {
        let session = &found[index];
        let name = shown_title(session);
        let bytes_before = progress.bytes_done;
        progress.current = Some(name.clone());
        reporter.show(&progress);
        let result = send(api, retry, session, &mut progress, &mut reporter).await;
        progress.bytes_done = bytes_before + session.entry.scanned.size();
        match result {
            Ok(files) => {
                let session = &mut found[index];
                session.entry.uploaded = files;
                session.entry.uploaded_at = Some(timestamp::format(SystemTime::now()));
                store.save_entry(&session.id, &session.entry)?;
                progress.sessions_done += 1;
            }
            Err(Failure::Session(reason)) => {
                progress.sessions_failed += 1;
                progress.last_error = Some(format!("\"{name}\": {reason}"));
            }
            Err(Failure::Upload(reason)) => {
                progress.last_error = Some(reason);
                stopped = true;
                break;
            }
        }
        reporter.show(&progress);
    }

    let mut setup_failed = false;
    if !stopped {
        match send_setup(home, &store, api, retry, &found, &server.setup, &skip).await {
            Ok(()) => {}
            Err(Failure::Session(reason)) => {
                setup_failed = true;
                progress.last_error = Some(format!("The rule files and skills: {reason}"));
            }
            Err(Failure::Upload(reason)) => {
                stopped = true;
                progress.last_error = Some(reason);
            }
        }
    }

    let mut inventory_failed = false;
    if !stopped {
        match send_inventory(home, &store, api, retry, &skip).await {
            Ok(()) => {}
            Err(Failure::Session(reason)) => {
                inventory_failed = true;
                progress.last_error = Some(format!("The MCP servers and skills: {reason}"));
            }
            Err(Failure::Upload(reason)) => {
                stopped = true;
                progress.last_error = Some(reason);
            }
        }
    }

    let outcome = if stopped {
        Outcome::Stopped
    } else if progress.sessions_failed > 0 || setup_failed || inventory_failed {
        Outcome::SomeFailed
    } else {
        Outcome::Done
    };
    progress.finish(outcome);
    reporter.show(&progress);
    Ok(progress)
}

/// Signs this computer in for the upload: with the sign-in of `archestra
/// login` when there is one, else with an approval that the terminal, or the
/// window of the tray icon, shows.
async fn sign_in_for_upload(home: &Path, api: &Api, sign_in: SignIn) -> Result<(), UploadError> {
    // Signed in with `archestra login`: the device signs in with it, and
    // there is nothing to approve.
    let origin = crate::connect::remote::origin_of(api.base_url());
    if crate::grant::signed_in(home, &origin).is_none() {
        println!(
            "Connect this computer to {} to upload the sessions.",
            api.base_url()
        );
    }
    let open_browser = matches!(sign_in, SignIn::Allowed { open_browser: true });
    device::sign_in_here(home, api.base_url(), open_browser).await?;
    Ok(())
}

/// What the skip list looks at of a session.
pub(crate) fn subject(session: &Found) -> Subject<'_> {
    Subject {
        id: &session.id,
        project: &session.entry.scanned.project,
        cwd: &session.entry.scanned.cwd,
    }
}

/// Sends one session: its description, then the files Archestra lacks.
/// The files Archestra has of it after.
async fn send(
    api: &Api,
    retry: &Retry,
    session: &Found,
    progress: &mut Progress,
    reporter: &mut Reporter<'_>,
) -> Result<Vec<FileHash>, Failure> {
    let scanned = &session.entry.scanned;
    let files = scanned.hashes();
    let body = SessionBody {
        repo: &scanned.repo,
        project: &scanned.project,
        title: &scanned.title,
        started_at: scanned.started_at.as_deref(),
        ended_at: scanned.ended_at.as_deref(),
        checkout: &scanned.checkout,
        files: &files,
    };
    let id = session.id.as_str();
    let body = &body;
    let missing = retried(retry, move || api.put_session(id, body))
        .await
        .map_err(Failure::of)?;
    for file in &files {
        if !missing.contains(&file.path) {
            progress.bytes_done += file.size;
            continue;
        }
        let Some(local) = session.path_of(&file.path) else {
            return Err(Failure::Session(changed()));
        };
        let gzip = gzip_of(local, &file.sha256).await?;
        let (path, sha256) = (file.path.as_str(), file.sha256.as_str());
        retried(retry, move || api.put_file(id, path, sha256, gzip.clone()))
            .await
            .map_err(Failure::of)?;
        progress.bytes_done += file.size;
        reporter.show(progress);
    }
    Ok(files)
}

fn changed() -> String {
    "it changed during the upload. The next upload sends it.".to_owned()
}

/// The gzip of a file that still has the hash of the scan.
async fn gzip_of(path: &Path, sha256: &str) -> Result<bytes::Bytes, Failure> {
    let path = path.to_path_buf();
    let sha256 = sha256.to_owned();
    let read = tokio::task::spawn_blocking(move || -> io::Result<Option<Vec<u8>>> {
        let bytes = std::fs::read(&path)?;
        if crate::program::sha256_hex(&bytes) != sha256 {
            return Ok(None);
        }
        let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
        encoder.write_all(&bytes)?;
        encoder.finish().map(Some)
    })
    .await;
    match read {
        Ok(Ok(Some(gzip))) => Ok(gzip.into()),
        Ok(Ok(None)) => Err(Failure::Session(changed())),
        Ok(Err(error)) if error.kind() == io::ErrorKind::NotFound => {
            Err(Failure::Session(changed()))
        }
        Ok(Err(error)) => Err(Failure::Session(format!(
            "archestra could not read a file of it: {error}"
        ))),
        Err(error) => Err(Failure::Session(error.to_string())),
    }
}

/// Sends the rule files and skills of the folders of the sessions that
/// Archestra has, but those the person left out or the skip list names, when they are not what it
/// has already. Archestra keeps the set it gets: one left out after an
/// earlier upload goes away there.
async fn send_setup(
    home: &Path,
    store: &Store,
    api: &Api,
    retry: &Retry,
    found: &[Found],
    known: &[ServerSetupItem],
    skip: &SkipList,
) -> Result<(), Failure> {
    let folders: Vec<(&str, &str)> = found
        .iter()
        .filter(|session| session.entry.state() == SessionState::Uploaded)
        .map(|session| {
            let scanned = &session.entry.scanned;
            (scanned.cwd.as_str(), scanned.project.as_str())
        })
        .collect();
    if folders.is_empty() {
        return Ok(());
    }
    let excluded = store.state().excluded_items;
    let mut items = setup::collect(home, &claude_dir(home), &folders);
    items.retain(|item| !excluded.contains(&item.path) && !skip.skips_file(home, &item.path));
    items.truncate(SETUP_MAX);
    if same_setup(&items, known) {
        return Ok(());
    }
    let items = &items;
    retried(retry, move || api.put_setup(items, known))
        .await
        .map_err(Failure::of)
}

/// Sends the MCP servers and skills of this computer, whole: Archestra
/// replaces what it had of the device. A skill the person left out of the
/// rule files and skills, or that the skip list names, goes without its
/// text and files. An Archestra older than "My AI" does not take them, and
/// that is no error.
async fn send_inventory(
    home: &Path,
    store: &Store,
    api: &Api,
    retry: &Retry,
    skip: &SkipList,
) -> Result<(), Failure> {
    let places = inventory::Places::of(home);
    let mut found = tokio::task::spawn_blocking(move || inventory::collect(&places))
        .await
        .map_err(|error| Failure::Session(error.to_string()))?;
    let excluded = store.state().excluded_items;
    for skill in &mut found.skills {
        let path = tilde(home, &skill.file);
        if excluded.contains(&path) || skip.skips_file(home, &path) {
            skill.content = None;
            skill.files.clear();
        }
    }
    tracing::debug!(
        mcp_servers = found.mcp_servers.len(),
        skills = found.skills.len(),
        "sending the inventory of MCP servers and skills"
    );
    let found = &found;
    match retried(retry, move || api.put_inventory(found)).await {
        Err(error) if error.is_missing_route() => {
            tracing::debug!(
                "{} does not take the inventory of MCP servers and skills",
                api.base_url()
            );
            Ok(())
        }
        result => result.map_err(Failure::of),
    }
}

/// Archestra has these items, each at its hash, and no other.
fn same_setup(items: &[SetupItem], known: &[ServerSetupItem]) -> bool {
    let mut ours: Vec<(&str, String)> = items
        .iter()
        .map(|item| {
            (
                item.path.as_str(),
                crate::program::sha256_hex(item.text.as_bytes()),
            )
        })
        .collect();
    let mut theirs: Vec<(&str, String)> = known
        .iter()
        .map(|item| (item.path.as_str(), item.sha256.clone()))
        .collect();
    ours.sort();
    theirs.sort();
    ours == theirs
}

fn shown_title(session: &Found) -> String {
    match session.entry.scanned.title.trim() {
        "" => session.id.clone(),
        title => title.to_owned(),
    }
}

/// A call, tried again after a growing pause while it gets no answer.
async fn retried<T, F, Fut>(retry: &Retry, mut call: F) -> Result<T, ApiError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, ApiError>>,
{
    let mut failures = 0;
    loop {
        match call().await {
            Err(error) if error.is_transient() && failures + 1 < retry.tries => {
                failures += 1;
                tokio::time::sleep(retry.backoff.delay(failures)).await;
            }
            result => return result,
        }
    }
}
