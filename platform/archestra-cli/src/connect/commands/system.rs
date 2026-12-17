//! The computer the program runs on, for [`super::System`].

use std::io;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use super::System;
use crate::bridge::{open_url, sign_in};
use crate::connect::cancel::CancelRequest;
use crate::connect::command::{self, CommandEnv, Limited};
use crate::connect::install::{self, Installed};
use crate::connect::manifest::{self, Manifest};
use crate::connect::plan::PROGRAM_VERSION;
use crate::connect::remote::Remote;
use crate::contexts::{BridgeControl, OsBridge};
use crate::links::{self, register::Registered};
use crate::{layout, update};

/// Set for the run of a program that `archestra connect` just got from the
/// deployment: a program that is still too old then stops, and does not
/// get itself again.
const UPDATED_VARIABLE: &str = "ARCHESTRA_CONNECT_PROGRAM_UPDATED";

/// Downloads the program that the deployment serves, checks its SHA-256,
/// and installs it. Why it could not be done: the text for the person.
fn get_served_program(remote: &Remote, manifest: &Manifest, home: &Path) -> Result<(), String> {
    let served = manifest.program_version.as_deref().unwrap_or("none");
    if std::env::var_os(UPDATED_VARIABLE).is_some()
        || manifest::is_older(served, &manifest.min_program_version)
    {
        return Err(format!(
            "the program it serves ({served}) is older than the one it needs ({})",
            manifest.min_program_version
        ));
    }
    let Some(sha256) = manifest.program_sha256.as_deref() else {
        return Err("it serves no program for this computer".to_owned());
    };
    // One update at a time: the tray icon or `archestra` in the background
    // may be updating now. This waits for it, then looks again: the program
    // it installed may be new enough.
    let _lock = wait_for_update_lock(home)?;
    // Only forward: a program whose version is not known may be older than
    // the one on this computer.
    let Some(served_version) = update::version_core(served) else {
        return Err(format!(
            "it names no version for the program it serves ({served})"
        ));
    };
    if let install::Probe::Named(installed) = install::probe_version(&layout::program_path(home))
        && installed >= served_version
    {
        return Ok(());
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| error.to_string())?;
    // A client of its own for this runtime. The client of the run keeps
    // its connection to the deployment open, and that connection lives in
    // the runtime of the run, which does not run now: a request on it
    // would wait for ever.
    let remote = Remote::new(remote.base_url()).map_err(|error| error.to_string())?;
    // Nothing is touched before the SHA-256 of the download is right.
    let downloaded = runtime
        .block_on(update::download_verified(
            remote.http(),
            remote.base_url(),
            sha256,
            home,
        ))
        .map_err(|error| error.to_string())?;
    let installed = install_downloaded(home, &downloaded, Some(served_version));
    update::remove_downloaded_program(home);
    installed.map_err(|error| error.to_string())?;
    // The run goes on with the program in place, so it must answer with a
    // version new enough. A program that did not answer in time stays (it
    // may be newer), and the connect can be tried again. A computer busy
    // with the install a moment ago gets a few more tries.
    let target = layout::program_path(home);
    let mut probe = install::probe_version(&target);
    for _ in 0..2 {
        if probe != install::Probe::Unknown {
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
        probe = install::probe_version(&target);
    }
    match probe {
        install::Probe::Named(installed) if installed >= served_version => Ok(()),
        install::Probe::Unknown => Err(
            "the program on this computer did not say its version in time: try again".to_owned(),
        ),
        _ => Err("the program on this computer is still older than the one it serves".to_owned()),
    }
}

/// The lock of the update, once no other update holds it: at most the time
/// an install may take ([`update::INSTALL_TIMEOUT`]).
fn wait_for_update_lock(home: &Path) -> Result<update::UpdateLock, String> {
    let deadline = std::time::Instant::now() + update::INSTALL_TIMEOUT;
    loop {
        match update::UpdateLock::try_acquire(home) {
            Ok(Some(lock)) => return Ok(lock),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(200));
            }
            Ok(None) => {
                return Err(
                    "another update of the program is still in work: try again when it ends"
                        .to_owned(),
                );
            }
            Err(error) => return Err(format!("cannot take the lock of the update: {error}")),
        }
    }
}

pub struct ThisComputer;

/// Gives the run to the newer program. macOS and Linux: the newer program
/// takes the place of this one, so it reads the same stdin (the cancel of
/// the tray icon), gets the same signals, and ends when the one who
/// started this run ends it. It returns only when the program did not
/// start.
#[cfg(unix)]
fn hand_over(mut command: Command, _cancel: &CancelRequest) -> io::Result<u8> {
    use std::io::Write;
    use std::os::unix::process::CommandExt;

    // What this program said so far comes before what the newer one says.
    let _ = io::stdout().flush();
    let _ = io::stderr().flush();
    Err(command.exec())
}

/// Gives the run to the newer program, and waits for it. Windows has no
/// way to put a program in the place of another one. So this program, which
/// reads the cancel of the tray icon from its stdin, passes it on to the
/// newer one; and the newer one is in a job object that ends it when this
/// program ends, so the one who ends this run ends both. The programs
/// that the newer one starts are not in the job: the browser that it opens
/// lives on.
#[cfg(windows)]
fn hand_over(mut command: Command, cancel: &CancelRequest) -> io::Result<u8> {
    use std::io::Write;
    use std::os::windows::io::AsRawHandle;
    use std::process::Stdio;

    use crate::connect::cancel::{CANCEL_LINE, CANCEL_OPTION};

    /// How often this program looks for the cancel and for the end.
    const TICK: Duration = Duration::from_millis(100);

    crate::bridge::process_tree::share_console(&mut command);
    // In a terminal the newer program reads the person's answers itself.
    if std::env::args().any(|arg| arg == CANCEL_OPTION) {
        command.stdin(Stdio::piped());
    }
    let mut child = command.spawn()?;
    let _job = crate::bridge::process_tree::program_only_job(child.as_raw_handle())
        .inspect_err(|error| {
            tracing::warn!(%error, "the newer program may outlive this one");
        })
        .ok();
    let mut stdin = child.stdin.take();
    loop {
        if let Some(status) = child.try_wait()? {
            return Ok(status
                .code()
                .and_then(|code| u8::try_from(code).ok())
                .unwrap_or(1));
        }
        if cancel.is_requested()
            && let Some(mut stdin) = stdin.take()
        {
            // The newer program reads the line, or ended already.
            let _ = writeln!(stdin, "{CANCEL_LINE}").and_then(|()| stdin.flush());
        }
        std::thread::sleep(TICK);
    }
}

impl System for ThisComputer {
    fn device_name(&self) -> String {
        sign_in::device_name()
    }

    fn program_folder(&self) -> Option<PathBuf> {
        let program = std::env::current_exe().ok()?;
        // A link to the program: the folder of the file it names. Windows
        // gives the file itself, and its canonical form is a path that a
        // person does not type.
        #[cfg(unix)]
        let program = std::fs::canonicalize(&program).unwrap_or(program);
        #[cfg(target_os = "macos")]
        if let Some(home) = std::env::home_dir() {
            return folder_of_download(&program, &home);
        }
        program.parent().map(Path::to_path_buf)
    }

    fn bridge(&self) -> &dyn BridgeControl {
        &OsBridge
    }

    fn open_url(&self, url: &str) -> bool {
        open_url::open_url(url)
    }

    fn install_program(&self, home: &Path, by_double_click: bool) -> io::Result<Installed> {
        install::install(home, by_double_click)
    }

    fn update_program(
        &self,
        remote: &Remote,
        manifest: &Manifest,
        home: &Path,
        cancel: &CancelRequest,
    ) -> Result<Option<u8>, String> {
        get_served_program(remote, manifest, home)?;
        // A cancel that came during the download: this program read it,
        // so the newer one would not hear it.
        if cancel.is_requested() {
            return Ok(None);
        }
        let program = layout::program_path(home);
        let mut command = Command::new(&program);
        command
            .args(std::env::args_os().skip(1))
            .env(UPDATED_VARIABLE, PROGRAM_VERSION);
        hand_over(command, cancel)
            .map(Some)
            .map_err(|error| format!("{} did not start: {error}", program.display()))
    }

    fn run_in_terminal(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
    ) -> io::Result<bool> {
        let mut command = Command::new(program);
        command.args(args);
        if let Some(path) = &env.path {
            command.env("PATH", path);
        }
        for name in &env.remove {
            command.env_remove(name);
        }
        for (name, value) in &env.set {
            command.env(name, value);
        }
        crate::bridge::process_tree::share_console(&mut command);
        Ok(command.status()?.success())
    }

    fn run_captured(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
        limit: Duration,
        terminal: bool,
        cancel: &CancelRequest,
        line: &mut dyn FnMut(&str),
    ) -> io::Result<Limited> {
        command::run_cancellable(program, args, env, limit, terminal, cancel, line)
    }

    fn register_links(&self, home: &Path) -> Result<Registered, String> {
        let installed = layout::program_path(home);
        let program = if installed.is_file() {
            installed
        } else {
            std::env::current_exe().map_err(|error| error.to_string())?
        };
        links::register::register(home, &program).map_err(|error| error.to_string())
    }

    fn hand_to_tray(&self, home: &Path, link: &str) -> bool {
        crate::tray::hand_link(home, link)
    }

    fn start_tray(&self, home: &Path, after_setup: bool) -> bool {
        crate::tray::start_in_background(home, after_setup)
    }

    fn follow_without_terminal(&self, home: &Path, link: &str) -> bool {
        crate::tray::follow_without_terminal(home, link)
    }

    fn download_record(&self, home: &Path) -> Vec<String> {
        let Ok(program) = std::env::current_exe() else {
            return Vec::new();
        };
        if install::same_file(&program, &layout::program_path(home)) {
            return Vec::new();
        }
        let record = links::download::record_of(&program);
        // The browser keeps the record with what it downloaded: the disk
        // image of the app, which is attached while the app on it, or a copy
        // dragged from it, starts. An app that came in an archive has the
        // record itself: the Finder gives it to the app that it unpacks.
        #[cfg(target_os = "macos")]
        if record.is_empty()
            && let Some(app) = crate::tray::launcher::app_of_program(&program)
        {
            let own = links::download::record_of(app);
            if !own.is_empty() {
                return own;
            }
            return links::download::disk_image_record_of(app);
        }
        record
    }

    fn trash_download(&self, home: &Path) {
        #[cfg(target_os = "macos")]
        trash_installed_download(home);
        #[cfg(not(target_os = "macos"))]
        let _ = home;
    }
}

/// Moves the downloaded app that runs to the Trash when the person put it
/// among the apps ([`installed_download`]), and only while the app of this
/// user is there: the person keeps one Archestra among the apps, never
/// none. The Trash, not a delete: the person can take the app back.
#[cfg(target_os = "macos")]
fn trash_installed_download(home: &Path) {
    use crate::tray::launcher;

    let Ok(program) = std::env::current_exe() else {
        return;
    };
    let Some(download) = installed_download(&program, home) else {
        return;
    };
    let own = launcher::app_path(home);
    // A link to the app of this user is that app under another path.
    if !launcher::app_program(&own).is_file() || install::same_file(&download, &own) {
        return;
    }
    match launcher::move_to_trash(&download) {
        Ok(()) => tracing::info!(
            app = %download.display(),
            "the downloaded app is in the Trash: the app of this user is the one among the apps"
        ),
        Err(error) => tracing::warn!(
            %error,
            app = %download.display(),
            "the downloaded app is not in the Trash: the apps list it beside the app of this user"
        ),
    }
}

/// The downloaded app of `program` that a person put among the apps: an
/// app directly in `/Applications`, or in `~/Applications` under another
/// name than the app of this user ([`crate::tray::launcher::app_path`]).
/// The setup makes the app of this user and starts the tray icon from it,
/// so this one is a second Archestra in Launchpad and Spotlight from then
/// on. `None`: the program of no app, the app of this user itself, and an
/// app that is not among the apps: on the disk image (a volume that cannot
/// be written), in the folder of its download, or run by macOS from a
/// folder of its own (App Translocation).
#[cfg(any(target_os = "macos", test))]
fn installed_download(program: &Path, home: &Path) -> Option<PathBuf> {
    use crate::tray::launcher;

    let app = launcher::app_of_program(program)?;
    let translocated = app
        .components()
        .any(|part| part.as_os_str() == "AppTranslocation");
    if translocated || app == launcher::app_path(home) {
        return None;
    }
    let folder = app.parent()?;
    (folder == Path::new("/Applications") || folder == home.join("Applications"))
        .then(|| app.to_path_buf())
}

/// The folder where the download of `program` has its context file
/// ([`crate::contexts::context_file`]): the folder of the program, or of
/// its app. macOS runs a downloaded app that is still in quarantine from a
/// copy in a folder of its own (App Translocation), where nothing is beside
/// it: the Connect page saves the context file in the Downloads folder,
/// beside the archive of the app, so a downloaded app with no context file
/// beside it looks there. The app of this user in `~/Applications` does
/// not.
#[cfg(any(target_os = "macos", test))]
fn folder_of_download(program: &Path, home: &Path) -> Option<PathBuf> {
    use crate::contexts::context_file;
    use crate::tray::launcher;

    let Some(app) = launcher::app_of_program(program) else {
        return program.parent().map(Path::to_path_buf);
    };
    let beside = app.parent()?.to_path_buf();
    if context_file::find(&beside).is_some() || install::same_file(app, &launcher::app_path(home)) {
        return Some(beside);
    }
    Some(home.join("Downloads"))
}

/// Puts a downloaded program into `~/.archestra/bin`. With `archestra` in
/// the background, the program does it itself and starts `archestra` again
/// on it, as `archestra update` does.
fn install_downloaded(
    home: &Path,
    downloaded: &Path,
    version: Option<(u64, u64, u64)>,
) -> io::Result<()> {
    // The download says its own version before it goes anywhere: the
    // manifest names a version, and the file it serves may be another one.
    // Only forward: an older program, or one that names no version, is not
    // installed.
    let installer = match (install::probe_version(downloaded), version) {
        (install::Probe::Named(theirs), Some(served)) if theirs >= served => theirs,
        (install::Probe::Unknown, _) => {
            return Err(io::Error::other(
                "the downloaded program did not say its version in time: try again",
            ));
        }
        _ => {
            return Err(io::Error::other(
                "the downloaded program is not the version that the deployment names",
            ));
        }
    };
    if !install::runs_in_the_background(home) {
        let target = layout::program_path(home);
        // Never in place of a program that is newer, or that may be (it
        // did not say its version in time).
        if target.is_file() && install::keeps_installed(install::probe_version(&target), version) {
            return Ok(());
        }
        return install::replace_program(downloaded, &target);
    }
    let mut command = Command::new(downloaded);
    command
        .args(update::install_arguments())
        .stdin(std::process::Stdio::null());
    // This run holds the lock of the update for the install.
    update::hand_the_lock(&mut command, Some(installer));
    crate::bridge::process_tree::share_console(&mut command);
    // At most the time an install may take: one that hangs is stopped, so
    // it never holds the lock of the update for good.
    let child = command.spawn()?;
    let _ends_with_this = update::end_with_this_process(&child);
    let Some(status) = update::wait_at_most(child, update::INSTALL_TIMEOUT) else {
        return Err(io::Error::other(
            "the downloaded program did not finish installing itself in time and was stopped",
        ));
    };
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "the downloaded program did not install itself ({status})"
        )))
    }
}

#[cfg(test)]
mod tests {
    /// The context file of a download is beside the program, or beside its
    /// app; a downloaded app with none there looks in the Downloads folder,
    /// and the app of this user does not.
    #[test]
    fn the_context_file_of_a_download_is_beside_it_or_in_downloads() {
        use super::folder_of_download;

        let home = tempfile::tempdir().expect("home");
        let home = home.path();
        let program = home.join("somewhere/archestra");
        assert_eq!(
            folder_of_download(&program, home),
            Some(home.join("somewhere"))
        );

        let unpacked = home.join("Downloads/archestra-darwin-arm64");
        let downloaded = unpacked.join("Archestra.app/Contents/MacOS/archestra");
        std::fs::create_dir_all(downloaded.parent().expect("MacOS")).expect("the app");
        // Moved by the system to a folder of its own, with nothing beside.
        assert_eq!(
            folder_of_download(&downloaded, home),
            Some(home.join("Downloads"))
        );
        std::fs::write(unpacked.join("archestra-context.json"), "{}").expect("context file");
        assert_eq!(folder_of_download(&downloaded, home), Some(unpacked));

        let installed = home.join("Applications/Archestra.app/Contents/MacOS/archestra");
        std::fs::create_dir_all(installed.parent().expect("MacOS")).expect("the app");
        assert_eq!(
            folder_of_download(&installed, home),
            Some(home.join("Applications"))
        );
    }

    /// Only a downloaded app that the person put among the apps goes to
    /// the Trash after its setup: never the app of this user, the app on
    /// the disk image, one that macOS runs from a folder of its own, or a
    /// program of no app.
    #[test]
    fn only_a_download_among_the_apps_goes_to_the_trash() {
        use super::installed_download;

        let home = Path::new("/Users/me");
        let program = |app: &str| PathBuf::from(app).join("Contents/MacOS/archestra");
        let download = |app: &str| installed_download(&program(app), home);

        // Dragged to Applications, under any name.
        assert_eq!(
            download("/Applications/Archestra.app"),
            Some(PathBuf::from("/Applications/Archestra.app"))
        );
        assert_eq!(
            download("/Applications/Archestra 2.app"),
            Some(PathBuf::from("/Applications/Archestra 2.app"))
        );
        // A second app beside the app of this user.
        assert_eq!(
            download("/Users/me/Applications/Archestra copy.app"),
            Some(PathBuf::from("/Users/me/Applications/Archestra copy.app"))
        );

        // The app of this user: the tray icon runs from it.
        assert_eq!(download("/Users/me/Applications/Archestra.app"), None);
        // On the disk image, which cannot be written, and in the folder of
        // a download.
        assert_eq!(download("/Volumes/Archestra/Archestra.app"), None);
        assert_eq!(
            download("/Volumes/Archestra/Applications/Archestra.app"),
            None
        );
        assert_eq!(download("/Users/me/Downloads/Archestra.app"), None);
        assert_eq!(
            download("/Users/me/Downloads/Applications/Archestra.app"),
            None
        );
        // Deeper in Applications: a folder that the person made.
        assert_eq!(download("/Applications/Tools/Archestra.app"), None);
        // The apps of another user are not this person's.
        assert_eq!(download("/Users/other/Applications/Archestra.app"), None);
        // Run by macOS from a folder of its own (App Translocation).
        assert_eq!(
            download("/private/var/folders/ab/T/AppTranslocation/0A1B/d/Archestra.app"),
            None
        );
        // Wherever that folder is: also with a home folder inside it.
        let inside = Path::new("/private/var/AppTranslocation/0A1B");
        assert_eq!(
            installed_download(
                &program("/private/var/AppTranslocation/0A1B/Applications/Archestra 2.app"),
                inside
            ),
            None
        );
        // A program of no app: the file in `~/.archestra/bin`, a build.
        assert_eq!(
            installed_download(Path::new("/Applications/archestra"), home),
            None
        );
        assert_eq!(
            installed_download(Path::new("/Users/me/.archestra/bin/archestra"), home),
            None
        );
    }

    use std::io::{BufRead, BufReader, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::mpsc;

    use super::*;
    use crate::program;

    /// The program that the test deployment serves.
    /// A stand-in that names the version it is served as, where a script
    /// runs.
    const SERVED: &[u8] = b"#!/bin/sh\necho 'archestra 99.0.0'\n";

    /// A deployment that keeps each connection open, as a real one does:
    /// its manifest, and its program for any computer.
    fn deployment() -> String {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a port");
        let address = listener.local_addr().expect("the address");
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                std::thread::spawn(move || answer_each(stream));
            }
        });
        format!("http://{address}")
    }

    /// Answers the requests of one connection until the client closes it.
    fn answer_each(stream: TcpStream) {
        let mut reader = BufReader::new(stream.try_clone().expect("a second handle"));
        let mut stream = stream;
        loop {
            let mut first = String::new();
            if reader.read_line(&mut first).unwrap_or(0) == 0 {
                return;
            }
            loop {
                let mut header = String::new();
                if reader.read_line(&mut header).unwrap_or(0) == 0 || header == "\r\n" {
                    break;
                }
            }
            let (kind, body): (&str, &[u8]) = if first.contains("connect-manifest") {
                ("application/json", b"{}")
            } else {
                ("application/octet-stream", SERVED)
            };
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {kind}\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                body.len()
            );
            if stream
                .write_all(head.as_bytes())
                .and_then(|()| stream.write_all(body))
                .is_err()
            {
                return;
            }
        }
    }

    /// A download that names an older version than the deployment says, or
    /// none, replaces nothing: only forward.
    #[cfg(unix)]
    #[test]
    fn a_download_older_than_the_manifest_says_is_not_installed() {
        use std::os::unix::fs::PermissionsExt;

        let home = tempfile::tempdir().expect("home");
        let target = layout::program_path(home.path());
        std::fs::create_dir_all(target.parent().expect("bin")).expect("bin");
        std::fs::write(&target, "#!/bin/sh\necho 'archestra 1.5.0'\n").expect("installed");
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).expect("mode");
        let downloaded = home.path().join("downloaded");
        for script in ["#!/bin/sh\necho 'archestra 1.0.0'\n", "#!/bin/sh\nexit 0\n"] {
            std::fs::write(&downloaded, script).expect("download");
            std::fs::set_permissions(&downloaded, std::fs::Permissions::from_mode(0o755))
                .expect("mode");
            assert!(install_downloaded(home.path(), &downloaded, Some((2, 0, 0))).is_err());
            assert_eq!(
                install::program_version(&target),
                Some((1, 5, 0)),
                "the installed program stays"
            );
        }
    }

    /// The run asks the deployment for its manifest in its own runtime, and
    /// its client keeps that connection open. The download has another
    /// runtime: on that connection it would wait for ever.
    #[test]
    fn the_served_program_is_downloaded_after_the_run_asked_the_deployment() {
        let home = tempfile::tempdir().expect("a home folder");
        let remote = Remote::new(&deployment()).expect("a loopback address");
        let run = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("the runtime of the run");
        run.block_on(remote.get("/api/archestra-cli/connect-manifest"))
            .expect("the manifest");
        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "format": 1,
            "appName": "Archestra",
            "programVersion": "99.0.0",
            "programSha256": program::sha256_hex(SERVED),
            "minProgramVersion": "99.0.0",
        }))
        .expect("a manifest");

        let (sender, got) = mpsc::channel();
        let folder = home.path().to_path_buf();
        std::thread::spawn(move || {
            let _ = sender.send(get_served_program(&remote, &manifest, &folder));
        });
        let got = got
            .recv_timeout(Duration::from_secs(30))
            .expect("the download ends");
        // Windows cannot run the stand-in: it names no version, so it is
        // not installed, and the run does not go on with it.
        if cfg!(unix) {
            assert_eq!(got, Ok(()));
            assert_eq!(
                std::fs::read(layout::program_path(home.path())).expect("the installed program"),
                SERVED
            );
        } else {
            assert!(got.is_err());
            assert!(!layout::program_path(home.path()).exists());
        }
    }
}
