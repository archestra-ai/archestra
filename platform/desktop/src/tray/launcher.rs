//! The entry of the desktop app among the apps of the system: what a
//! person clicks to start the tray icon again after Quit. It is called
//! "Archestra" and has the logo of the program.
//!
//! - Windows: the shortcut `Archestra.lnk` in the Start menu of the user
//!   (the Programs folder), so that Start and its search list it, with the
//!   icon of the program file.
//! - Linux: the desktop entry `archestra.desktop` in the applications
//!   folder of the user, with the logo in the icons folder beside it.
//! - macOS: the app `~/Applications/Archestra.app` ([`AppBundle`]). It is
//!   also what macOS gives the `archestra://` links to. Opened with no
//!   link, the app of the user runs the tray icon, as the entries of the
//!   other systems do.
//!
//! Each start of the tray icon writes the entry when it is missing or
//! differs. An entry that an earlier version wrote under another name goes
//! in the same step: there are never two. `archestra uninstall` removes the
//! entry under whatever name it has. The entry runs
//! `archestra tray --foreground --from-menu`: with a tray icon that runs
//! already, that one says where it is.

use std::io;
use std::path::{Path, PathBuf};

/// The words after the program in the entry.
#[cfg(any(windows, target_os = "linux", test))]
pub const ARGUMENTS: [&str; 3] = ["tray", "--foreground", "--from-menu"];

/// What the list of the apps says under the name.
#[cfg(any(windows, target_os = "linux", test))]
const COMMENT: &str = "Connects your agents to Archestra";

/// Writes the entry of this user for the program that the tray icon starts
/// from. A failure is only a line in the log: the tray icon runs without
/// it.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub fn ensure(home: &Path) {
    #[cfg(windows)]
    let written = StartMenu::new(windows::SystemShell, super::program_to_start(home)).ensure();
    #[cfg(target_os = "linux")]
    let written = DesktopEntry::of_this_user(home, super::program_to_start(home)).ensure();
    // The app follows the installed program only: none is written before
    // an install. A release's app that the person dragged over it is
    // installed first, when it is newer.
    #[cfg(target_os = "macos")]
    let written = if install_the_served_copy(home) {
        app_of_this_user(home).map_or(Ok(false), |app| app.ensure())
    } else {
        // The served copy is the only one of that program: the app stays
        // as it is until it is installed, at a later start.
        Ok(false)
    };
    match written {
        Ok(true) => tracing::info!("the entry among the apps of this user is written"),
        Ok(false) => {}
        Err(error) => tracing::warn!(%error, "the entry among the apps of this user"),
    }
}

/// Removes the entry of this user, for `archestra uninstall`. `false`:
/// there was none.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub fn remove(home: &Path) -> io::Result<bool> {
    #[cfg(windows)]
    {
        let _ = home;
        StartMenu::new(windows::SystemShell, PathBuf::new()).remove()
    }
    #[cfg(target_os = "linux")]
    {
        DesktopEntry::of_this_user(home, PathBuf::new()).remove()
    }
    #[cfg(target_os = "macos")]
    {
        AppBundle::new(app_path(home), PathBuf::new(), SystemLaunchServices).remove()
    }
}

/// The path of the program as text: the entries hold text.
#[cfg(any(windows, target_os = "linux", test))]
fn program_text(program: &Path) -> io::Result<&str> {
    program
        .to_str()
        .filter(|text| !text.contains(['\n', '\r', '\0']))
        .ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "the path of the program has characters that the entry cannot hold",
            )
        })
}

// ---- Linux -----------------------------------------------------------------

/// The desktop entry of the desktop app and its logo, in the data folder
/// of the user.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug)]
pub(crate) struct DesktopEntry {
    data_home: PathBuf,
    program: PathBuf,
}

#[cfg(any(target_os = "linux", test))]
impl DesktopEntry {
    /// The name of the file. The entry of the links is another file, which
    /// no menu shows.
    pub(crate) const FILE: &'static str = "archestra.desktop";
    /// The name of the logo, as `Icon=` names it.
    const ICON_NAME: &'static str = "archestra";
    /// The size of the logo, in pixels: the largest image of the icon file.
    const ICON_SIZE: u32 = 256;

    pub(crate) fn new(data_home: PathBuf, program: PathBuf) -> Self {
        Self { data_home, program }
    }

    #[cfg(target_os = "linux")]
    fn of_this_user(home: &Path, program: PathBuf) -> Self {
        Self::new(
            crate::links::register::desktop::data_home(home, std::env::var_os("XDG_DATA_HOME")),
            program,
        )
    }

    fn path(&self) -> PathBuf {
        self.data_home.join("applications").join(Self::FILE)
    }

    fn icon_path(&self) -> PathBuf {
        let size = Self::ICON_SIZE;
        self.data_home
            .join("icons/hicolor")
            .join(format!("{size}x{size}"))
            .join("apps")
            .join(format!("{}.png", Self::ICON_NAME))
    }

    /// The text of the entry. It starts with no terminal, and the menus
    /// show it with the logo.
    fn text(&self) -> io::Result<String> {
        let exec: Vec<String> = std::iter::once(program_text(&self.program)?)
            .chain(ARGUMENTS)
            .map(crate::links::register::exec_word)
            .collect();
        Ok(format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name={}\n\
             Comment={COMMENT}\n\
             Exec={}\n\
             Icon={}\n\
             Terminal=false\n\
             Categories=Utility;\n\
             StartupNotify=false\n",
            super::model::PRODUCT,
            exec.join(" "),
            Self::ICON_NAME,
        ))
    }

    /// Writes the entry and its logo when one is missing or differs.
    /// `true`: something was written.
    pub(crate) fn ensure(&self) -> io::Result<bool> {
        let wrote_logo = match super::icon_png(Self::ICON_SIZE) {
            Some(logo) => write_if_other(&self.icon_path(), logo)?,
            None => false,
        };
        let wrote_entry = write_if_other(&self.path(), self.text()?.as_bytes())?;
        Ok(wrote_logo || wrote_entry)
    }

    /// Removes the entry and the logo. `false`: there was no entry.
    pub(crate) fn remove(&self) -> io::Result<bool> {
        let gone = |path: &Path| match std::fs::remove_file(path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        };
        gone(&self.icon_path())?;
        gone(&self.path())
    }
}

/// Writes `content` to `path` unless the file holds it already.
#[cfg(any(target_os = "linux", target_os = "macos", test))]
fn write_if_other(path: &Path, content: &[u8]) -> io::Result<bool> {
    if std::fs::read(path).is_ok_and(|before| before == content) {
        return Ok(false);
    }
    if let Some(folder) = path.parent() {
        std::fs::create_dir_all(folder)?;
    }
    crate::bridge::files::replace_file(path, |temporary| std::fs::write(temporary, content))?;
    Ok(true)
}

// ---- macOS -----------------------------------------------------------------

/// The folder of the app in `~/Applications`. Its name stays:
/// LaunchServices knows the app by its path.
#[cfg(any(target_os = "macos", test))]
pub(crate) const APP: &str = "Archestra.app";

/// The `Info.plist` of the app, with `{{VERSION}}` in place of the version:
/// the file that the release's own app has too.
#[cfg(any(target_os = "macos", test))]
const INFO_PLIST: &str = include_str!("../../assets/macos/Info.plist");

/// The icon of the app, from 16 to 1024 pixels.
#[cfg(any(target_os = "macos", test))]
const ICNS: &[u8] = include_bytes!("../../assets/archestra.icns");

/// The app of this user: `~/Applications/Archestra.app`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn app_path(home: &Path) -> PathBuf {
    home.join("Applications").join(APP)
}

/// The program in an app.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn app_program(app: &Path) -> PathBuf {
    app.join("Contents").join("MacOS").join("archestra")
}

/// The served program that the release's app carries beside its own
/// executable, byte for byte (`scripts/make-macos-app.sh`). The signature
/// of the app rewrites the executable of `Contents/MacOS`; this copy keeps
/// the bytes, and so the SHA-256, of the program that Archestra serves.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn app_served_program(app: &Path) -> PathBuf {
    app.join("Contents").join("Helpers").join("archestra")
}

/// The app whose program `program` is: the folder `<name>.app` of
/// `<name>.app/Contents/MacOS/<program>`. `None`: a program of no app.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn app_of_program(program: &Path) -> Option<&Path> {
    let macos = program.parent()?;
    let contents = macos.parent()?;
    let app = contents.parent()?;
    let is_app = app
        .extension()
        .is_some_and(|extension| extension.eq_ignore_ascii_case("app"));
    (macos.file_name()? == "MacOS" && contents.file_name()? == "Contents" && is_app).then_some(app)
}

/// A text as the content of an element of a property list.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

/// What macOS does with an app that the program writes: the signature of
/// the app, and the register of the apps, which knows which app opens
/// `archestra://` links. [`SystemLaunchServices`] runs `codesign` and
/// `lsregister`; a test gives a recorder.
#[cfg(any(target_os = "macos", test))]
// The tests of the app that use these are of Unix (hard links).
#[cfg_attr(all(test, not(unix)), allow(dead_code))]
pub(crate) trait LaunchServices {
    /// Registers the app at `app`, as the Finder does when it sees one.
    fn register(&self, app: &Path) -> io::Result<()>;
    /// Takes the app at `app` out of the register.
    fn unregister(&self, app: &Path) -> io::Result<()>;
}

/// `lsregister` of the system.
#[cfg(target_os = "macos")]
pub(crate) struct SystemLaunchServices;

#[cfg(target_os = "macos")]
impl SystemLaunchServices {
    const LSREGISTER: &'static str = "/System/Library/Frameworks/CoreServices.framework/Versions/A/Frameworks/LaunchServices.framework/Versions/A/Support/lsregister";

    fn run(option: &str, app: &Path) -> io::Result<()> {
        // The database of LaunchServices is the person's, whatever `HOME`
        // says: an app in another home (a run of the tests, a home of a
        // tool) stays out of it, or it would take the person's links.
        if !Self::in_the_users_home(app) {
            tracing::info!(app = %app.display(), "an app outside the home of the user: LaunchServices is left as it is");
            return Ok(());
        }
        Self::status(Self::LSREGISTER, &[option.as_ref(), app.as_os_str()])
    }

    fn status(program: &str, arguments: &[&std::ffi::OsStr]) -> io::Result<()> {
        let status = std::process::Command::new(program)
            .args(arguments)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()?;
        if status.success() {
            Ok(())
        } else {
            Err(io::Error::other(format!("{program} ended with {status}")))
        }
    }

    /// `app` is in the home folder of the user of this process, as the
    /// user database has it.
    fn in_the_users_home(app: &Path) -> bool {
        let user = objc2_foundation::NSUserName();
        let Some(home) = objc2_foundation::NSHomeDirectoryForUser(Some(&user)) else {
            return false;
        };
        let home = PathBuf::from(home.to_string());
        let resolved =
            |path: &Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
        resolved(app).starts_with(resolved(&home))
    }
}

#[cfg(target_os = "macos")]
impl LaunchServices for SystemLaunchServices {
    fn register(&self, app: &Path) -> io::Result<()> {
        Self::run("-f", app)
    }

    fn unregister(&self, app: &Path) -> io::Result<()> {
        Self::run("-u", app)
    }
}

/// The app of the desktop app on macOS: `~/Applications/Archestra.app`,
/// which the program writes itself, as the release's app is made
/// (`scripts/make-macos-app.sh`): the `Info.plist` with the version of
/// this program, the logo, and the program of `~/.archestra/bin` as its
/// program. The Finder, Launchpad and Spotlight list it; a click on it
/// starts the tray icon, and macOS gives it the `archestra://` links (the
/// `Info.plist` names the scheme).
///
/// Its program is the installed program itself: a hard link to its file.
/// The app runs the program as the release signed it, so the Keychain and
/// the privacy settings of macOS know one program, and the app has no
/// signature of its own. A program that carries the quarantine of a
/// download, or that is on another volume, is copied byte for byte
/// instead: the copy has the same signature and none of the attributes of
/// the download. The program is always the installed one
/// ([`app_of_this_user`]). An install of the program links it again
/// ([`refresh_app`]).
#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
pub(crate) struct AppBundle<L> {
    app: PathBuf,
    program: PathBuf,
    services: L,
}

#[cfg(any(target_os = "macos", test))]
#[cfg_attr(all(test, not(unix)), allow(dead_code))]
impl<L: LaunchServices> AppBundle<L> {
    pub(crate) fn new(app: PathBuf, program: PathBuf, services: L) -> Self {
        Self {
            app,
            program,
            services,
        }
    }

    /// The text of `Contents/Info.plist`: the release's, with the version
    /// of this program.
    fn info_plist() -> String {
        INFO_PLIST.replace(
            "{{VERSION}}",
            &xml_text(crate::connect::plan::PROGRAM_VERSION),
        )
    }

    /// Writes the app where a part is missing or differs, and signs and
    /// registers it again then. `true`: something was written.
    pub(crate) fn ensure(&self) -> io::Result<bool> {
        // The program first: until it is the installed one, the files of
        // the app (an earlier version's, or a release's app dragged here)
        // stay as they are.
        let mut wrote = self.ensure_program()?;
        let contents = self.app.join("Contents");
        wrote |= write_if_other(&contents.join("Info.plist"), Self::info_plist().as_bytes())?;
        wrote |= write_if_other(&contents.join("PkgInfo"), b"APPL????")?;
        wrote |= write_if_other(&contents.join("Resources").join("archestra.icns"), ICNS)?;
        wrote |= remove_leftovers(&self.app, &self.program)?;
        if wrote {
            self.services.register(&self.app)?;
        }
        Ok(wrote)
    }

    /// The program of the app only, and the register again when it was
    /// written. `true`: it was written.
    #[cfg(target_os = "macos")]
    pub(crate) fn relink(&self) -> io::Result<bool> {
        let wrote = self.ensure_program()?;
        if wrote {
            self.services.register(&self.app)?;
        }
        Ok(wrote)
    }

    /// The program of the app is the installed program: a hard link to it,
    /// else a copy of its bytes. `true`: it was written.
    fn ensure_program(&self) -> io::Result<bool> {
        let inside = app_program(&self.app);
        if crate::connect::install::same_file(&inside, &self.program) {
            return Ok(false);
        }
        if let Some(folder) = inside.parent() {
            std::fs::create_dir_all(folder)?;
        }
        // The file itself: a link at the installed path (a developer's
        // build) would point nowhere from inside the app.
        let program = std::fs::canonicalize(&self.program).unwrap_or_else(|_| self.program.clone());
        if !quarantined(&program) {
            // The link goes in place in one rename, as a copy would. Its
            // name is of this process and this call: an install and a tray
            // icon may write the app at the same time.
            static LINKS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
            let temporary = inside.with_file_name(format!(
                ".archestra.{}.{}.link",
                std::process::id(),
                LINKS.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
            ));
            let _ = std::fs::remove_file(&temporary);
            match std::fs::hard_link(&program, &temporary) {
                Ok(()) => {
                    // A rename onto the same file (another process linked
                    // it first) does nothing: the temporary name goes too.
                    let renamed = std::fs::rename(&temporary, &inside);
                    let _ = std::fs::remove_file(&temporary);
                    renamed?;
                    return Ok(true);
                }
                Err(error) => tracing::info!(%error, "the app gets a copy of the program"),
            }
        }
        if crate::connect::install::same_bytes(&inside, &self.program) {
            return Ok(false);
        }
        crate::bridge::files::replace_file(&inside, |temporary| {
            // The bytes only, into a new file: not the attributes of the
            // program (its quarantine, from the download).
            let mut from = std::fs::File::open(&self.program)?;
            let mut to = std::fs::File::create(temporary)?;
            io::copy(&mut from, &mut to)?;
            to.sync_all()?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(temporary, std::fs::Permissions::from_mode(0o755))?;
            }
            Ok(())
        })?;
        Ok(true)
    }

    /// Takes the app out of the register, for `archestra uninstall`.
    /// `false`: there was no app.
    pub(crate) fn unregister(&self) -> io::Result<bool> {
        if !self.app.is_dir() {
            return Ok(false);
        }
        self.services.unregister(&self.app)?;
        Ok(true)
    }

    /// Removes the app, for `archestra uninstall`. `false`: there was none.
    pub(crate) fn remove(&self) -> io::Result<bool> {
        if !self.app.is_dir() {
            return Ok(false);
        }
        // A register that keeps an app that is gone: no matter.
        if let Err(error) = self.services.unregister(&self.app) {
            tracing::debug!(%error, "the app stays in the register of the apps");
        }
        std::fs::remove_dir_all(&self.app)?;
        Ok(true)
    }
}

/// What the app of an earlier version holds and this one does not: the
/// record of the program that its copy was of, and its ad-hoc signature,
/// which covered that copy. `true`: something went.
#[cfg(any(target_os = "macos", test))]
fn remove_leftovers(app: &Path, program: &Path) -> io::Result<bool> {
    let contents = app.join("Contents");
    let mut removed = false;
    match std::fs::remove_file(contents.join("Resources").join("program.sha256")) {
        Ok(()) => removed = true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    // The signature of a release's app, and the served copy that it
    // carries, when the person dragged that app here: the app of this user
    // has the installed program only.
    // A served copy newer than the program stays: it is the only one of
    // that program until an install takes it ([`ensure`]).
    let served = contents.join("Helpers").join("archestra");
    let keeps_served = served.is_file()
        && !crate::connect::install::same_bytes(&served, program)
        && served_is_newer(&served, program);
    let folders: &[&str] = if keeps_served {
        &["_CodeSignature"]
    } else {
        &["_CodeSignature", "Helpers"]
    };
    for folder in folders {
        match std::fs::remove_dir_all(contents.join(folder)) {
            Ok(()) => removed = true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(removed)
}

/// The program at `served` is newer than the one at `program`, or may be:
/// a version did not come in time.
#[cfg(any(target_os = "macos", test))]
fn served_is_newer(served: &Path, program: &Path) -> bool {
    use crate::connect::install::{Probe, probe_version};
    match (probe_version(served), probe_version(program)) {
        (Probe::Named(served), Probe::Named(program)) => served > program,
        // Either did not answer in time: it may be newer.
        (Probe::Unknown, _) | (_, Probe::Unknown) => true,
        _ => false,
    }
}

/// The file has the quarantine of a download. Linked into the app, it would
/// make macOS check the app, which no developer signed, as a download.
#[cfg(target_os = "macos")]
fn quarantined(program: &Path) -> bool {
    let mut value = [0u8; 256];
    match rustix::fs::getxattr(program, "com.apple.quarantine", &mut value[..]) {
        Ok(_) => true,
        Err(error) => error == rustix::io::Errno::RANGE,
    }
}

#[cfg(all(test, not(target_os = "macos")))]
fn quarantined(_program: &Path) -> bool {
    false
}

/// After an install of the program: the app of this user, where there is
/// one, runs the new program. It makes no app.
#[cfg(target_os = "macos")]
pub(crate) fn refresh_app(home: &Path) {
    if !app_path(home).is_dir() {
        return;
    }
    let program = crate::layout::program_path(home);
    // A newer program than this one: the app follows it, and its Info.plist
    // is that program's to write (its tray icon does at its start).
    let newer = crate::connect::install::keeps_installed(
        crate::connect::install::probe_version(&program),
        crate::update::version_core(crate::connect::plan::PROGRAM_VERSION),
    );
    let Some(bundle) = app_of_this_user(home) else {
        return;
    };
    let written = if newer {
        bundle.relink()
    } else {
        bundle.ensure()
    };
    match written {
        Ok(true) => tracing::info!("the app of this user runs the new program"),
        Ok(false) => {}
        Err(error) => tracing::warn!(%error, "the app of this user keeps the program before"),
    }
}

/// The app of this user, for the installed program. `None`: no program is
/// installed, and the app is not written: it never runs another program
/// (a download, a release's app, or a copy of one), which an install would
/// then take for the installed one.
#[cfg(target_os = "macos")]
pub(crate) fn app_of_this_user(home: &Path) -> Option<AppBundle<SystemLaunchServices>> {
    let installed = crate::layout::program_path(home);
    installed
        .is_file()
        .then(|| AppBundle::new(app_path(home), installed, SystemLaunchServices))
}

/// The served copy that a release's app carries, when the person dragged
/// one to the place of the app of this user: installed, as opening that
/// app from a download installs it, unless the installed program is newer.
/// Then the app follows the installed program again. `false`: the copy is
/// there and was not installed (its version did not come in time, or the
/// install failed), so the app must keep it.
#[cfg(target_os = "macos")]
fn install_the_served_copy(home: &Path) -> bool {
    use crate::connect::install;
    let served = app_served_program(&app_path(home));
    let installed = crate::layout::program_path(home);
    if !served.is_file() || (installed.is_file() && install::same_bytes(&served, &installed)) {
        return true;
    }
    let install::Probe::Named((major, minor, patch)) = install::probe_version(&served) else {
        tracing::warn!("the served copy of the app named no version: it is not installed yet");
        return false;
    };
    let version = format!("{major}.{minor}.{patch}");
    match install::install_from(home, &served, &version, install::Replaces::Older) {
        Ok(installed) => {
            tracing::info!(?installed, "the served copy of the app");
            true
        }
        Err(error) => {
            tracing::warn!(%error, "the served copy of the app is not installed yet");
            false
        }
    }
}

/// The app of this user runs the installed program: its program is that
/// file, or a copy of its bytes.
#[cfg(target_os = "macos")]
pub(crate) fn app_runs_the_installed(home: &Path) -> bool {
    let installed = crate::layout::program_path(home);
    let inside = app_program(&app_path(home));
    installed.is_file()
        && (crate::connect::install::same_file(&inside, &installed)
            || crate::connect::install::same_bytes(&inside, &installed))
}

/// Takes the app of this user out of the register of the apps.
#[cfg(target_os = "macos")]
pub(crate) fn unregister_app(home: &Path) -> io::Result<bool> {
    AppBundle::new(app_path(home), PathBuf::new(), SystemLaunchServices).unregister()
}

/// Moves the app at `app` to the Trash of the user, as the Finder does:
/// nothing is deleted, and the person can put it back from there. An app
/// that runs goes on from the Trash.
#[cfg(target_os = "macos")]
pub(crate) fn move_to_trash(app: &Path) -> io::Result<()> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};

    let path = app
        .to_str()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "its path is not UTF-8"))?;
    let url = NSURL::fileURLWithPath_isDirectory(&NSString::from_str(path), true);
    NSFileManager::defaultManager()
        .trashItemAtURL_resultingItemURL_error(&url, None)
        .map_err(|error| io::Error::other(error.localizedDescription().to_string()))
}

/// The id of the app, in the release's app and in the app of this user
/// (`assets/macos/Info.plist`).
#[cfg(any(target_os = "macos", test))]
const BUNDLE_ID: &str = "ai.archestra.connect";

/// Where a person puts a downloaded app: the apps of the computer.
#[cfg(target_os = "macos")]
const SHARED_APPS: &str = "/Applications";

/// `info_plist` is of a downloaded Archestra app that the tray icon of
/// version `own_version` leaves no use for: it has the id of the app, and
/// its version is this one or an older one, so its program is on the
/// computer already. A newer download stays: the person opens it to
/// install it. So does an app with another id, or with a version that
/// cannot be read.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn is_installed_download(info_plist: &str, own_version: &str) -> bool {
    use crate::connect::manifest::version;

    let value = |key: &str| {
        let after = info_plist.split(&format!("<key>{key}</key>")).nth(1)?;
        let text = after.split("<string>").nth(1)?;
        text.split("</string>").next()
    };
    if value("CFBundleIdentifier") != Some(BUNDLE_ID) {
        return false;
    }
    match (
        value("CFBundleShortVersionString").and_then(version),
        version(own_version),
    ) {
        (Some(download), Some(own)) => download <= own,
        _ => false,
    }
}

/// When the tray icon starts from the app of this user: a downloaded
/// Archestra app that the person dragged to the apps of the computer
/// (`/Applications/Archestra.app`) goes to the Trash once its program is
/// installed ([`is_installed_download`]). The apps of the computer (the
/// Finder, Launchpad, Spotlight) then show Archestra one time. This also
/// tidies a computer that an earlier version set up, and one whose setup
/// ran from a download of an earlier version. A failure is a line in the
/// log.
#[cfg(target_os = "macos")]
pub(crate) fn trash_installed_download(home: &Path) {
    let own = app_path(home);
    let runs_from_own = std::env::current_exe()
        .ok()
        .is_some_and(|program| app_of_program(&program) == Some(own.as_path()));
    if !runs_from_own {
        return;
    }
    let download = Path::new(SHARED_APPS).join(APP);
    // A link to the app of this user is that app under another path.
    let same = match (
        std::fs::canonicalize(&download),
        std::fs::canonicalize(&own),
    ) {
        (Ok(download), Ok(own)) => download == own,
        _ => true,
    };
    if same {
        return;
    }
    let Ok(info) = std::fs::read_to_string(download.join("Contents").join("Info.plist")) else {
        return;
    };
    if !is_installed_download(&info, crate::connect::plan::PROGRAM_VERSION) {
        return;
    }
    match move_to_trash(&download) {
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

// ---- Windows ---------------------------------------------------------------

/// What a shortcut starts.
#[cfg(any(windows, test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Target {
    pub program: String,
    pub arguments: String,
    /// The icon file of the shortcut. Empty: the icon of the program.
    pub icon: String,
}

#[cfg(any(windows, test))]
impl Target {
    /// It starts the tray icon of this program, wherever the program is:
    /// a shortcut that this program wrote.
    fn is_ours(&self) -> bool {
        let file = self.program.rsplit(['\\', '/']).next().unwrap_or_default();
        file.eq_ignore_ascii_case("archestra.exe") && self.arguments == ARGUMENTS.join(" ")
    }
}

/// The name of the file of the shortcut.
#[cfg(any(windows, test))]
const SHORTCUT: &str = "Archestra.lnk";

/// The shell of Windows, as far as a shortcut needs it: a test has one in
/// memory and writes no Start menu.
#[cfg(any(windows, test))]
pub(crate) trait Shell {
    /// The Programs folder of the Start menu of the user.
    fn programs_folder(&self) -> io::Result<PathBuf>;
    /// What the shortcut at `path` starts. `None`: no such file, or it
    /// cannot be read as a shortcut.
    fn read(&self, path: &Path) -> Option<Target>;
    fn write(&self, path: &Path, target: &Target, description: &str) -> io::Result<()>;
    /// `false`: there was no such file.
    fn delete(&self, path: &Path) -> io::Result<bool>;
    /// The shortcuts in `folder` itself, not in the folders under it.
    fn shortcuts(&self, folder: &Path) -> io::Result<Vec<PathBuf>>;
}

/// The shortcut of the desktop app in the Start menu of the user.
#[cfg(any(windows, test))]
#[derive(Debug)]
pub(crate) struct StartMenu<S> {
    shell: S,
    program: PathBuf,
}

#[cfg(any(windows, test))]
impl<S: Shell> StartMenu<S> {
    pub(crate) fn new(shell: S, program: PathBuf) -> Self {
        Self { shell, program }
    }

    /// The shortcuts of the Programs folder that this program wrote, under
    /// whatever name.
    fn ours(&self, folder: &Path) -> io::Result<Vec<PathBuf>> {
        let mut ours = self.shell.shortcuts(folder)?;
        ours.retain(|path| self.shell.read(path).is_some_and(|target| target.is_ours()));
        Ok(ours)
    }

    /// Writes the shortcut when it is missing, starts something else or
    /// shows another icon, and removes a shortcut of another name that an
    /// earlier version wrote. `true`: something was written or removed. A shortcut that is right stays as it is: Windows marks a
    /// new one as recently added.
    pub(crate) fn ensure(&self) -> io::Result<bool> {
        let folder = self.shell.programs_folder()?;
        let path = folder.join(SHORTCUT);
        let target = Target {
            program: program_text(&self.program)?.to_owned(),
            arguments: ARGUMENTS.join(" "),
            icon: String::new(),
        };
        let same = |before: Target| {
            before.program.eq_ignore_ascii_case(&target.program)
                && before.arguments == target.arguments
                && before.icon.eq_ignore_ascii_case(&target.icon)
        };
        let same_file = |other: &Path| {
            other
                .to_string_lossy()
                .eq_ignore_ascii_case(&path.to_string_lossy())
        };
        let mut changed = false;
        for other in self.ours(&folder)? {
            if !same_file(&other) {
                changed |= self.shell.delete(&other)?;
            }
        }
        if !self.shell.read(&path).is_some_and(same) {
            self.shell.write(&path, &target, COMMENT)?;
            changed = true;
        }
        Ok(changed)
    }

    /// Removes the shortcut, under whatever name it has. `false`: there
    /// was none.
    pub(crate) fn remove(&self) -> io::Result<bool> {
        let folder = self.shell.programs_folder()?;
        let mut removed = false;
        for path in self.ours(&folder)? {
            removed |= self.shell.delete(&path)?;
        }
        Ok(removed)
    }
}

/// The shell of this user: the shortcut is written and read through the
/// shell's own object for shortcuts (`IShellLinkW`, `IPersistFile`), the
/// way every installer does it. The released bindings have no interfaces,
/// so the two are called through their tables here.
#[cfg(windows)]
pub(crate) mod windows {
    use std::ffi::c_void;
    use std::io;
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};

    use windows_sys::Win32::System::Com::{
        CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, CoCreateInstance, CoInitializeEx,
        CoTaskMemFree, CoUninitialize,
    };
    use windows_sys::Win32::UI::Shell::{FOLDERID_Programs, KF_FLAG_CREATE, SHGetKnownFolderPath};
    use windows_sys::core::{GUID, HRESULT};

    use super::{Shell, Target};

    const CLSID_SHELL_LINK: GUID = GUID::from_u128(0x0002_1401_0000_0000_c000_0000_0000_0046);
    const IID_SHELL_LINK_W: GUID = GUID::from_u128(0x0002_14f9_0000_0000_c000_0000_0000_0046);
    const IID_PERSIST_FILE: GUID = GUID::from_u128(0x0000_010b_0000_0000_c000_0000_0000_0046);

    // The places of the functions in the tables, as the headers of Windows
    // list them (`IUnknown` first, then `IShellLinkW` in shobjidl_core.h and
    // `IPersist`, `IPersistFile` in objidl.h).
    const QUERY_INTERFACE: usize = 0;
    const RELEASE: usize = 2;
    const LINK_GET_PATH: usize = 3;
    const LINK_SET_DESCRIPTION: usize = 7;
    const LINK_GET_ARGUMENTS: usize = 10;
    const LINK_SET_ARGUMENTS: usize = 11;
    const LINK_GET_ICON_LOCATION: usize = 16;
    const LINK_SET_ICON_LOCATION: usize = 17;
    const LINK_SET_PATH: usize = 20;
    const FILE_LOAD: usize = 5;
    const FILE_SAVE: usize = 6;

    /// `SLGP_RAWPATH`: the path as the shortcut holds it.
    const RAW_PATH: u32 = 4;
    /// The longest text that is read back, in characters.
    const TEXT_LEN: usize = 1024;

    type QueryInterface =
        unsafe extern "system" fn(*mut c_void, *const GUID, *mut *mut c_void) -> HRESULT;
    type Release = unsafe extern "system" fn(*mut c_void) -> u32;
    type SetText = unsafe extern "system" fn(*mut c_void, *const u16) -> HRESULT;
    type GetText = unsafe extern "system" fn(*mut c_void, *mut u16, i32) -> HRESULT;
    type GetPath =
        unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut c_void, u32) -> HRESULT;
    type GetIconLocation =
        unsafe extern "system" fn(*mut c_void, *mut u16, i32, *mut i32) -> HRESULT;
    type SetIconLocation = unsafe extern "system" fn(*mut c_void, *const u16, i32) -> HRESULT;
    type Load = unsafe extern "system" fn(*mut c_void, *const u16, u32) -> HRESULT;
    type Save = unsafe extern "system" fn(*mut c_void, *const u16, i32) -> HRESULT;

    /// The shell of the user who runs the program.
    #[derive(Debug, Clone, Copy)]
    pub(crate) struct SystemShell;

    impl Shell for SystemShell {
        fn programs_folder(&self) -> io::Result<PathBuf> {
            let mut text: *mut u16 = std::ptr::null_mut();
            // SAFETY: `text` takes a string that the call allocates, freed
            // below with CoTaskMemFree as the function asks, also after a
            // failure.
            let result = unsafe {
                SHGetKnownFolderPath(
                    &FOLDERID_Programs,
                    KF_FLAG_CREATE as _,
                    std::ptr::null_mut(),
                    &mut text,
                )
            };
            let folder = (result >= 0 && !text.is_null()).then(|| {
                // SAFETY: on success `text` is a string that ends with 0.
                let length = unsafe { (0..).take_while(|&at| *text.add(at) != 0).count() };
                // SAFETY: `length` characters are in the string.
                let characters = unsafe { std::slice::from_raw_parts(text, length) };
                PathBuf::from(std::ffi::OsString::from_wide(characters))
            });
            // SAFETY: the string of the call above, or null.
            unsafe { CoTaskMemFree(text.cast()) };
            folder.ok_or_else(|| failed("the Start menu folder was not found", result))
        }

        fn read(&self, path: &Path) -> Option<Target> {
            if !path.is_file() {
                return None;
            }
            let path = path.to_owned();
            in_apartment(move || {
                let link = Interface::shell_link()?;
                let file = link.query(&IID_PERSIST_FILE)?;
                let name = wide(path.as_os_str());
                // SAFETY: the table of IPersistFile has Load at this place
                // with this signature; `name` ends with 0. 0 is STGM_READ.
                let loaded = unsafe { file.method::<Load>(FILE_LOAD)(file.0, name.as_ptr(), 0) };
                check("the shortcut was not read", loaded)?;
                let mut program = [0u16; TEXT_LEN];
                // SAFETY: GetPath at its place; the buffer has `TEXT_LEN`
                // characters, and the find data may be null.
                let got = unsafe {
                    link.method::<GetPath>(LINK_GET_PATH)(
                        link.0,
                        program.as_mut_ptr(),
                        TEXT_LEN as i32,
                        std::ptr::null_mut(),
                        RAW_PATH,
                    )
                };
                check("the shortcut has no path", got)?;
                let mut arguments = [0u16; TEXT_LEN];
                // SAFETY: GetArguments at its place; the buffer has
                // `TEXT_LEN` characters.
                let got = unsafe {
                    link.method::<GetText>(LINK_GET_ARGUMENTS)(
                        link.0,
                        arguments.as_mut_ptr(),
                        TEXT_LEN as i32,
                    )
                };
                check("the shortcut has no arguments", got)?;
                let mut icon = [0u16; TEXT_LEN];
                let mut index = 0i32;
                // SAFETY: GetIconLocation at its place; the buffer has
                // `TEXT_LEN` characters, and `index` takes the number of
                // the icon in the file. A shortcut with the icon of its
                // program gives an empty text.
                let got = unsafe {
                    link.method::<GetIconLocation>(LINK_GET_ICON_LOCATION)(
                        link.0,
                        icon.as_mut_ptr(),
                        TEXT_LEN as i32,
                        &mut index,
                    )
                };
                // A shortcut that does not say where its icon is has the
                // icon of its program.
                let icon = if got >= 0 {
                    text_of(&icon)
                } else {
                    String::new()
                };
                Ok(Target {
                    program: text_of(&program),
                    arguments: text_of(&arguments),
                    icon,
                })
            })
            .inspect_err(|error| tracing::debug!(%error, "the shortcut is written again"))
            .ok()
        }

        fn write(&self, path: &Path, target: &Target, description: &str) -> io::Result<()> {
            if let Some(folder) = path.parent() {
                std::fs::create_dir_all(folder)?;
            }
            let path = path.to_owned();
            let target = target.clone();
            let description = description.to_owned();
            in_apartment(move || {
                let link = Interface::shell_link()?;
                for (place, text, what) in [
                    (LINK_SET_PATH, &target.program, "the path"),
                    (LINK_SET_ARGUMENTS, &target.arguments, "the arguments"),
                    (LINK_SET_DESCRIPTION, &description, "the description"),
                ] {
                    let text = wide(std::ffi::OsStr::new(text));
                    // SAFETY: the three functions have this signature at
                    // these places; `text` ends with 0.
                    let set = unsafe { link.method::<SetText>(place)(link.0, text.as_ptr()) };
                    if set < 0 {
                        return Err(failed(&format!("the shortcut did not take {what}"), set));
                    }
                }
                if !target.icon.is_empty() {
                    let icon = wide(std::ffi::OsStr::new(&target.icon));
                    // SAFETY: SetIconLocation at its place with this
                    // signature; `icon` ends with 0. 0: the first icon of
                    // the file.
                    let set = unsafe {
                        link.method::<SetIconLocation>(LINK_SET_ICON_LOCATION)(
                            link.0,
                            icon.as_ptr(),
                            0,
                        )
                    };
                    check("the shortcut did not take the icon", set)?;
                }
                let file = link.query(&IID_PERSIST_FILE)?;
                let name = wide(path.as_os_str());
                // SAFETY: Save at its place with this signature; `name`
                // ends with 0. 1: the object keeps the name.
                let saved = unsafe { file.method::<Save>(FILE_SAVE)(file.0, name.as_ptr(), 1) };
                check("the shortcut was not saved", saved)
            })
        }

        fn delete(&self, path: &Path) -> io::Result<bool> {
            match std::fs::remove_file(path) {
                Ok(()) => Ok(true),
                Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
                Err(error) => Err(error),
            }
        }

        fn shortcuts(&self, folder: &Path) -> io::Result<Vec<PathBuf>> {
            let entries = match std::fs::read_dir(folder) {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
                Err(error) => return Err(error),
            };
            Ok(entries
                .filter_map(Result::ok)
                .map(|entry| entry.path())
                .filter(|path| {
                    path.is_file()
                        && path
                            .extension()
                            .is_some_and(|extension| extension.eq_ignore_ascii_case("lnk"))
                })
                .collect())
        }
    }

    /// A pointer to an interface, released at its end.
    struct Interface(*mut c_void);

    impl Interface {
        /// A new, empty shortcut object.
        fn shell_link() -> io::Result<Self> {
            let mut object: *mut c_void = std::ptr::null_mut();
            // SAFETY: the class and the interface of the shortcut object;
            // `object` takes the pointer.
            let created = unsafe {
                CoCreateInstance(
                    &CLSID_SHELL_LINK,
                    std::ptr::null_mut(),
                    CLSCTX_INPROC_SERVER,
                    &IID_SHELL_LINK_W,
                    &mut object,
                )
            };
            if created < 0 || object.is_null() {
                return Err(failed("the shell made no shortcut object", created));
            }
            Ok(Self(object))
        }

        /// The function at `place` of the table of the interface.
        ///
        /// # Safety
        /// `F` is the signature of the function at that place.
        unsafe fn method<F>(&self, place: usize) -> F {
            // SAFETY: an interface pointer points at a pointer to its
            // table of function pointers; the caller names a place in it
            // and its signature. A function pointer has the size of a
            // pointer.
            unsafe {
                let table = *self.0.cast::<*const *const c_void>();
                std::mem::transmute_copy::<*const c_void, F>(&*table.add(place))
            }
        }

        fn query(&self, interface: &GUID) -> io::Result<Self> {
            let mut other: *mut c_void = std::ptr::null_mut();
            // SAFETY: QueryInterface is the first function of every
            // interface; `other` takes the pointer.
            let result = unsafe {
                self.method::<QueryInterface>(QUERY_INTERFACE)(self.0, interface, &mut other)
            };
            if result < 0 || other.is_null() {
                return Err(failed("the shortcut object cannot be saved", result));
            }
            Ok(Self(other))
        }
    }

    impl Drop for Interface {
        fn drop(&mut self) {
            // SAFETY: Release is the third function of every interface, and
            // this pointer holds one reference.
            unsafe { self.method::<Release>(RELEASE)(self.0) };
        }
    }

    /// Runs `work` in a thread of its own with the shell's objects ready
    /// (an apartment of its own), so that it does not depend on what the
    /// calling thread did with them.
    fn in_apartment<T: Send + 'static>(
        work: impl FnOnce() -> io::Result<T> + Send + 'static,
    ) -> io::Result<T> {
        std::thread::spawn(move || {
            // SAFETY: the first call of this thread; the reserved pointer
            // is null.
            let ready = unsafe { CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED as _) };
            if ready < 0 {
                return Err(failed("the shell's objects did not start", ready));
            }
            let result = work();
            // SAFETY: pairs with the call above, after every interface of
            // `work` is released.
            unsafe { CoUninitialize() };
            result
        })
        .join()
        .unwrap_or_else(|_| Err(io::Error::other("the work on the shortcut stopped")))
    }

    fn check(what: &str, result: HRESULT) -> io::Result<()> {
        if result < 0 {
            return Err(failed(what, result));
        }
        Ok(())
    }

    fn failed(what: &str, result: HRESULT) -> io::Error {
        io::Error::other(format!("{what} (0x{:08x})", result as u32))
    }

    /// The text with a 0 at its end, as Windows takes it.
    fn wide(text: &std::ffi::OsStr) -> Vec<u16> {
        text.encode_wide().chain(std::iter::once(0)).collect()
    }

    /// The text of a buffer up to its first 0.
    fn text_of(buffer: &[u16]) -> String {
        let length = buffer.iter().position(|&c| c == 0).unwrap_or(buffer.len());
        String::from_utf16_lossy(&buffer[..length])
    }
}

#[cfg(test)]
mod tests {

    /// The tray icon's start tidies only a download whose program is on the
    /// computer already: the app with our id, of this version or an older
    /// one. A newer download waits for the person to open it, and no other
    /// app is touched.
    #[test]
    fn only_a_download_that_is_installed_already_goes_to_the_trash() {
        let plist = |id: &str, version: &str| {
            INFO_PLIST
                .replace("{{VERSION}}", version)
                .replace(BUNDLE_ID, id)
        };
        assert!(is_installed_download(&plist(BUNDLE_ID, "0.4.0"), "0.4.2"));
        assert!(is_installed_download(&plist(BUNDLE_ID, "0.4.2"), "0.4.2"));
        // A newer download: the person opens it to install it.
        assert!(!is_installed_download(&plist(BUNDLE_ID, "0.5.0"), "0.4.2"));
        // Another app with the name, and a file that says no version.
        assert!(!is_installed_download(
            &plist("com.example.archestra", "0.4.0"),
            "0.4.2"
        ));
        assert!(!is_installed_download(&plist(BUNDLE_ID, "next"), "0.4.2"));
        assert!(!is_installed_download("", "0.4.2"));
    }

    use std::cell::RefCell;
    use std::collections::BTreeMap;

    use super::*;

    /// The desktop entry starts the tray icon with no terminal, shows in
    /// the menus with the logo, follows the program, and goes again.
    #[test]
    fn the_desktop_entry_lists_archestra_with_its_logo_and_goes_again() {
        let folder = tempfile::tempdir().expect("folder");
        let data_home = folder.path().join("share");
        let program = PathBuf::from("/home/someone/.archestra/bin/archestra");
        let entry = DesktopEntry::new(data_home.clone(), program);
        assert!(entry.ensure().expect("ensure"));
        assert_eq!(
            std::fs::read_to_string(data_home.join("applications/archestra.desktop"))
                .expect("the entry"),
            "[Desktop Entry]\n\
             Type=Application\n\
             Name=Archestra\n\
             Comment=Connects your agents to Archestra\n\
             Exec=/home/someone/.archestra/bin/archestra tray --foreground --from-menu\n\
             Icon=archestra\n\
             Terminal=false\n\
             Categories=Utility;\n\
             StartupNotify=false\n"
        );
        let logo = std::fs::read(data_home.join("icons/hicolor/256x256/apps/archestra.png"))
            .expect("the logo");
        assert!(logo.starts_with(b"\x89PNG"));
        // The size in the header of the image is the size of the folder.
        assert_eq!(logo[16..24], [0, 0, 1, 0, 0, 0, 1, 0]);
        // A second start writes nothing.
        assert!(!entry.ensure().expect("again"));

        // Another program: the entry follows it, with a path in quotes
        // where it has a space.
        let other = DesktopEntry::new(data_home.clone(), PathBuf::from("/home/some one/archestra"));
        assert!(other.ensure().expect("other"));
        assert!(
            std::fs::read_to_string(data_home.join("applications/archestra.desktop"))
                .expect("the entry")
                .contains("\nExec=\"/home/some one/archestra\" tray --foreground --from-menu\n")
        );

        assert!(other.remove().expect("remove"));
        assert!(!data_home.join("applications/archestra.desktop").exists());
        assert!(
            !data_home
                .join("icons/hicolor/256x256/apps/archestra.png")
                .exists()
        );
        assert!(!other.remove().expect("again"));
    }

    /// An entry that an earlier version wrote with the name and the image
    /// of a deployment says Archestra, with the logo, again.
    #[test]
    fn an_entry_with_the_name_of_a_deployment_says_archestra_again() {
        let folder = tempfile::tempdir().expect("folder");
        let data_home = folder.path().join("share");
        let path = data_home.join("applications/archestra.desktop");
        std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        std::fs::write(
            &path,
            "[Desktop Entry]\nType=Application\nName=Acme AI\nComment=Connects your agents to Acme AI\n\
             Exec=/home/someone/.archestra/bin/archestra tray --foreground --from-menu\n\
             Icon=/home/someone/.archestra/contexts/1a2b3c4d/icon.png\nTerminal=false\n\
             Categories=Utility;\nStartupNotify=false\n",
        )
        .expect("the entry of an earlier version");
        let entry = DesktopEntry::new(
            data_home.clone(),
            PathBuf::from("/home/someone/.archestra/bin/archestra"),
        );
        assert!(entry.ensure().expect("ensure"));
        let text = std::fs::read_to_string(&path).expect("the entry");
        assert!(text.contains("\nName=Archestra\n"), "{text}");
        assert!(text.contains("\nIcon=archestra\n"), "{text}");
        assert!(!text.contains("Acme"), "{text}");
        let entries: Vec<_> = std::fs::read_dir(data_home.join("applications"))
            .expect("the folder")
            .collect();
        assert_eq!(entries.len(), 1, "never two entries");
    }

    /// A Start menu in memory.
    #[derive(Debug, Default)]
    struct MemoryShell {
        shortcuts: RefCell<BTreeMap<PathBuf, (Target, String)>>,
        writes: RefCell<u32>,
    }

    impl Shell for &MemoryShell {
        fn programs_folder(&self) -> io::Result<PathBuf> {
            Ok(PathBuf::from("Programs"))
        }

        fn read(&self, path: &Path) -> Option<Target> {
            self.shortcuts
                .borrow()
                .get(path)
                .map(|(target, _)| target.clone())
        }

        fn write(&self, path: &Path, target: &Target, description: &str) -> io::Result<()> {
            *self.writes.borrow_mut() += 1;
            self.shortcuts
                .borrow_mut()
                .insert(path.to_owned(), (target.clone(), description.to_owned()));
            Ok(())
        }

        fn delete(&self, path: &Path) -> io::Result<bool> {
            Ok(self.shortcuts.borrow_mut().remove(path).is_some())
        }

        fn shortcuts(&self, folder: &Path) -> io::Result<Vec<PathBuf>> {
            Ok(self
                .shortcuts
                .borrow()
                .keys()
                .filter(|path| path.parent() == Some(folder))
                .cloned()
                .collect())
        }
    }

    const INSTALLED: &str = r"C:\Users\Some One\.archestra\bin\archestra.exe";

    fn names(shell: &MemoryShell) -> Vec<String> {
        shell
            .shortcuts
            .borrow()
            .keys()
            .map(|path| path.display().to_string().replace('\\', "/"))
            .collect()
    }

    /// The shortcut is named "Archestra", starts the tray icon of the
    /// program, is written once, follows the program, and goes again.
    #[test]
    fn the_start_menu_shortcut_starts_the_tray_icon_and_is_written_once() {
        let shell = MemoryShell::default();
        let menu = StartMenu::new(&shell, PathBuf::from(INSTALLED));
        assert!(menu.ensure().expect("ensure"));
        let path = PathBuf::from("Programs").join("Archestra.lnk");
        assert_eq!(
            shell.shortcuts.borrow().get(&path),
            Some(&(
                Target {
                    program: INSTALLED.to_owned(),
                    arguments: "tray --foreground --from-menu".to_owned(),
                    icon: String::new(),
                },
                "Connects your agents to Archestra".to_owned()
            ))
        );
        // The same program, also in other letter case: it stays as it is.
        assert!(!menu.ensure().expect("again"));
        let upper = StartMenu::new(&shell, PathBuf::from(INSTALLED.to_uppercase()));
        assert!(!upper.ensure().expect("upper"));
        assert_eq!(*shell.writes.borrow(), 1);

        // Another program: the shortcut follows it.
        let other = StartMenu::new(&shell, PathBuf::from(r"C:\Downloads\archestra.exe"));
        assert!(other.ensure().expect("other"));
        assert_eq!(*shell.writes.borrow(), 2);

        assert!(other.remove().expect("remove"));
        assert!(shell.shortcuts.borrow().is_empty());
        assert!(!other.remove().expect("again"));
    }

    /// A shortcut that an earlier version wrote under the name of a
    /// deployment, with its icon, goes for `Archestra.lnk`. The shortcuts of
    /// other programs stay.
    #[test]
    fn a_shortcut_with_the_name_of_a_deployment_goes_for_archestra() {
        let shell = MemoryShell::default();
        let editor = PathBuf::from("Programs").join("Editor.lnk");
        let theirs = Target {
            program: r"C:\Program Files\Editor\editor.exe".to_owned(),
            arguments: String::new(),
            icon: String::new(),
        };
        (&shell)
            .write(&editor, &theirs, "An editor")
            .expect("another shortcut");
        let branded = Target {
            program: INSTALLED.to_owned(),
            arguments: "tray --foreground --from-menu".to_owned(),
            icon: r"C:\Users\Some One\.archestra\contexts\1a2b3c4d\icon.ico".to_owned(),
        };
        (&shell)
            .write(
                &PathBuf::from("Programs").join("Acme AI.lnk"),
                &branded,
                "Connects your agents to Acme AI",
            )
            .expect("the shortcut of an earlier version");
        let menu = StartMenu::new(&shell, PathBuf::from(INSTALLED));
        assert!(menu.ensure().expect("ensure"));
        assert_eq!(
            names(&shell),
            ["Programs/Archestra.lnk", "Programs/Editor.lnk"]
        );
        assert_eq!(
            shell
                .shortcuts
                .borrow()
                .get(&PathBuf::from("Programs").join("Archestra.lnk"))
                .map(|(target, _)| target.icon.clone()),
            Some(String::new())
        );
        assert!(!menu.ensure().expect("again"));

        // Uninstall removes it, and leaves the other programs' shortcuts.
        let uninstall = StartMenu::new(&shell, PathBuf::new());
        assert!(uninstall.remove().expect("remove"));
        assert_eq!(names(&shell), ["Programs/Editor.lnk"]);
    }

    /// The register of the apps, as a test sees it.
    #[derive(Debug, Default)]
    struct Register {
        calls: RefCell<Vec<String>>,
    }

    impl LaunchServices for &Register {
        fn register(&self, app: &Path) -> io::Result<()> {
            self.calls
                .borrow_mut()
                .push(format!("register {}", app.display()));
            Ok(())
        }

        fn unregister(&self, app: &Path) -> io::Result<()> {
            self.calls
                .borrow_mut()
                .push(format!("unregister {}", app.display()));
            Ok(())
        }
    }

    fn plist_value(text: &str, key: &str) -> Option<String> {
        let after = text.split(&format!("<key>{key}</key>")).nth(1)?;
        let value = after.split("<string>").nth(1)?.split("</string>").next()?;
        Some(value.to_owned())
    }

    /// The app has what the release's app has: the `Info.plist` with the
    /// link type and this version, the icon, and the program. It is written
    /// and registered once, and the register knows it only while it is
    /// there.
    // A hard link is one file only where `same_file` knows inodes; the
    // app is of macOS.
    #[cfg(unix)]
    #[test]
    fn the_app_has_the_program_its_icon_and_the_link_type_and_goes_again() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join(".archestra/bin/archestra");
        std::fs::create_dir_all(program.parent().expect("bin")).expect("bin");
        std::fs::write(&program, b"the program").expect("program");
        let app = app_path(home.path());
        assert!(app.ends_with("Applications/Archestra.app"));
        let register = Register::default();
        let bundle = AppBundle::new(app.clone(), program.clone(), &register);
        assert!(bundle.ensure().expect("ensure"));
        let info = std::fs::read_to_string(app.join("Contents/Info.plist")).expect("Info.plist");
        let version = crate::connect::plan::PROGRAM_VERSION;
        for (key, value) in [
            ("CFBundleIdentifier", "ai.archestra.connect"),
            ("CFBundleExecutable", "archestra"),
            ("CFBundleIconFile", "archestra"),
            ("CFBundleName", "Archestra"),
            ("CFBundleDisplayName", "Archestra"),
            ("CFBundleShortVersionString", version),
            ("CFBundleVersion", version),
            ("LSMinimumSystemVersion", "11.0"),
        ] {
            assert_eq!(plist_value(&info, key).as_deref(), Some(value), "{key}");
        }
        assert!(
            info.contains("<string>archestra</string>\n\t\t\t</array>"),
            "{info}"
        );
        assert!(info.contains("<key>LSUIElement</key>\n\t<true/>"), "{info}");
        assert!(!info.contains("{{"), "{info}");
        assert_eq!(
            std::fs::read(app.join("Contents/PkgInfo")).expect("PkgInfo"),
            b"APPL????"
        );
        assert_eq!(
            std::fs::read(app.join("Contents/Resources/archestra.icns")).expect("icon"),
            ICNS
        );
        // The program of the app is the installed file itself.
        let inside = app_program(&app);
        assert!(crate::connect::install::same_file(&inside, &program));
        assert!(
            !std::fs::symlink_metadata(&inside)
                .expect("the program")
                .is_symlink()
        );
        assert_eq!(
            *register.calls.borrow(),
            [format!("register {}", app.display())]
        );

        // A second start writes and registers nothing.
        assert!(!bundle.ensure().expect("again"));
        assert_eq!(register.calls.borrow().len(), 1);

        // An update puts a new file in place, in one rename: the app runs
        // the new one, and the old file is gone from it too.
        let new = program.with_file_name("archestra.new");
        std::fs::write(&new, b"the new program").expect("new program");
        std::fs::rename(&new, &program).expect("install");
        assert!(bundle.ensure().expect("update"));
        assert!(crate::connect::install::same_file(&inside, &program));
        assert_eq!(
            std::fs::read(&inside).expect("the program"),
            b"the new program"
        );
        assert_eq!(register.calls.borrow().len(), 2);

        assert!(bundle.unregister().expect("unregister"));
        assert!(app.is_dir(), "unregister leaves the app");
        assert!(bundle.remove().expect("remove"));
        assert!(!app.exists());
        assert!(!bundle.remove().expect("again"));
        assert!(!bundle.unregister().expect("again"));
        assert_eq!(
            register.calls.borrow()[2..],
            [
                format!("unregister {}", app.display()),
                format!("unregister {}", app.display())
            ]
        );
    }

    /// An app that an earlier version wrote: a copy of the program that its
    /// ad-hoc signature changed, the record of the program it copied, and
    /// that signature. The app runs the installed program again, and
    /// neither the record nor the signature stays.
    // A hard link is one file only where `same_file` knows inodes; the
    // app is of macOS.
    #[cfg(unix)]
    #[test]
    fn an_app_with_a_signed_copy_runs_the_installed_program() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join(".archestra/bin/archestra");
        std::fs::create_dir_all(program.parent().expect("bin")).expect("bin");
        std::fs::write(&program, b"the program").expect("program");
        let app = app_path(home.path());
        let contents = app.join("Contents");
        for (path, bytes) in [
            ("MacOS/archestra", &b"the program, signed ad hoc"[..]),
            ("Resources/program.sha256", b"aa\n"),
            ("_CodeSignature/CodeResources", b"<plist/>"),
            // A release's app that the person dragged here.
            ("Helpers/archestra", b"an older served program"),
        ] {
            let path = contents.join(path);
            std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
            std::fs::write(&path, bytes).expect("a file of the earlier app");
        }
        let register = Register::default();
        let bundle = AppBundle::new(app.clone(), program.clone(), &register);
        assert!(bundle.ensure().expect("ensure"));
        assert!(crate::connect::install::same_file(
            &app_program(&app),
            &program
        ));
        assert!(!contents.join("Resources/program.sha256").exists());
        assert!(!contents.join("_CodeSignature").exists());
        assert!(!contents.join("Helpers").exists());
        assert!(!bundle.ensure().expect("again"));
    }

    /// A program with the quarantine of a download is copied into the app,
    /// not linked: the copy has its bytes, so its signature, and not the
    /// quarantine, which would make macOS check the app as a download.
    #[cfg(target_os = "macos")]
    #[test]
    fn a_program_in_quarantine_is_copied_without_it() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join(".archestra/bin/archestra");
        std::fs::create_dir_all(program.parent().expect("bin")).expect("bin");
        std::fs::write(&program, b"the program").expect("program");
        rustix::fs::setxattr(
            &program,
            "com.apple.quarantine",
            b"0083;00000000;Safari;",
            rustix::fs::XattrFlags::empty(),
        )
        .expect("the quarantine");
        assert!(quarantined(&program));
        let app = app_path(home.path());
        let register = Register::default();
        let bundle = AppBundle::new(app.clone(), program.clone(), &register);
        assert!(bundle.ensure().expect("ensure"));
        let inside = app_program(&app);
        assert!(!crate::connect::install::same_file(&inside, &program));
        assert_eq!(std::fs::read(&inside).expect("the copy"), b"the program");
        assert!(!quarantined(&inside));
        // The same bytes: a second start copies nothing.
        assert!(!bundle.ensure().expect("again"));
    }

    /// An app that an earlier version wrote with the name and the icon of
    /// a deployment is called Archestra, with the logo, again.
    #[test]
    fn an_app_with_the_name_of_a_deployment_is_archestra_again() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join("archestra");
        std::fs::write(&program, b"the program").expect("program");
        let register = Register::default();
        let app = app_path(home.path());
        let bundle = AppBundle::new(app.clone(), program, &register);
        assert!(bundle.ensure().expect("ensure"));
        let plist = app.join("Contents/Info.plist");
        let info = std::fs::read_to_string(&plist).expect("Info.plist");
        std::fs::write(
            &plist,
            info.replace("<string>Archestra</string>", "<string>Acme AI</string>"),
        )
        .expect("the name of an earlier version");
        std::fs::write(
            app.join("Contents/Resources/archestra.icns"),
            b"icns of acme",
        )
        .expect("the icon of an earlier version");

        assert!(bundle.ensure().expect("again"));
        let info = std::fs::read_to_string(&plist).expect("Info.plist");
        for key in ["CFBundleName", "CFBundleDisplayName"] {
            assert_eq!(
                plist_value(&info, key).as_deref(),
                Some("Archestra"),
                "{key}"
            );
        }
        assert_eq!(
            std::fs::read(app.join("Contents/Resources/archestra.icns")).expect("icon"),
            ICNS
        );
    }

    #[test]
    fn the_app_of_a_program_is_the_folder_around_contents() {
        let program = Path::new("/Users/someone/Downloads/Archestra.app/Contents/MacOS/archestra");
        assert_eq!(
            app_of_program(program),
            Some(Path::new("/Users/someone/Downloads/Archestra.app"))
        );
        assert_eq!(
            app_of_program(&app_program(Path::new("/x/Y.APP"))),
            Some(Path::new("/x/Y.APP"))
        );
        for other in [
            "/Users/someone/.archestra/bin/archestra",
            "/Users/someone/Archestra.app/MacOS/archestra",
            "/Users/someone/Archestra/Contents/MacOS/archestra",
            "archestra",
            "/",
        ] {
            assert_eq!(app_of_program(Path::new(other)), None, "{other}");
        }
    }

    #[test]
    fn the_icns_of_the_release_has_every_size() {
        // The release's icon has every size up to 1024 pixels.
        assert_eq!(&ICNS[..4], b"icns");
        let mut kinds = Vec::new();
        let mut at = 8;
        while at < ICNS.len() {
            let length = u32::from_be_bytes(ICNS[at + 4..at + 8].try_into().expect("length"));
            kinds.push(String::from_utf8_lossy(&ICNS[at..at + 4]).into_owned());
            at += length as usize;
        }
        assert!(kinds.contains(&"ic10".to_owned()) && kinds.contains(&"icp4".to_owned()));
    }
}
