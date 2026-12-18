//! The entry of the desktop app among the apps of the system: what a
//! person clicks to start the tray icon again after Quit. It has the name
//! and the icon of the current deployment ([`super::brand`]): "Archestra"
//! and the logo of the program where the deployment has none of its own.
//!
//! - Windows: the shortcut `<name>.lnk` in the Start menu of the user (the
//!   Programs folder), so that Start and its search list the name, with
//!   the stored icon of the deployment, else the logo of the program file.
//! - Linux: the desktop entry `archestra.desktop` in the applications
//!   folder of the user, with `Name=<name>`. Its icon is the largest image
//!   of the stored icon, written as a PNG beside that file; else the logo,
//!   in the icons folder beside the entry.
//! - macOS: the app `~/Applications/Archestra.app` ([`AppBundle`]), with
//!   the name of the product in its `Info.plist` and the stored icon of the
//!   deployment as its icon, else the logo. It is also what macOS gives the
//!   `archestra://` links to. Opened with no link, the app of the user runs
//!   the tray icon, as the entries of the other systems do.
//!
//! Each start of the tray icon, and each change of the name or the icon,
//! writes the entry when it is missing or differs. An entry of another
//! name goes in the same step: there are never two. `archestra uninstall`
//! removes the entry under whatever name it has. The entry runs
//! `archestra tray --foreground --from-menu`: with a tray icon that runs
//! already, that one says where it is.

use std::io;
use std::path::{Path, PathBuf};

/// The words after the program in the entry.
#[cfg(any(windows, target_os = "linux", test))]
pub const ARGUMENTS: [&str; 3] = ["tray", "--foreground", "--from-menu"];

/// What the entry shows: the name of the desktop app, which the list of
/// the apps shows (the shortcut of Windows has it as the name of its
/// file), and its icon.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shown {
    pub name: String,
    /// The stored icon file of the current deployment. `None`: the logo of
    /// the program.
    pub icon: Option<PathBuf>,
}

impl Shown {
    /// What the entry of the current deployment of `home` shows.
    #[cfg(any(windows, target_os = "linux", target_os = "macos"))]
    fn of(home: &Path) -> Self {
        let brand = super::brand::Brand::read(home);
        Self {
            name: brand.name,
            icon: brand.icon.map(|(path, _)| path),
        }
    }

    /// With no deployment that is known.
    fn of_the_program() -> Self {
        Self {
            name: super::model::PRODUCT.to_owned(),
            icon: None,
        }
    }

    /// The name in one line: an entry holds no line break.
    fn name(&self) -> String {
        one_line(&self.name)
    }

    /// What the list of the apps says under the name.
    #[cfg(any(windows, target_os = "linux", test))]
    fn comment(&self) -> String {
        format!("Connects your agents to {}", self.name())
    }
}

/// A name in one line, as an entry holds no line break. A name with no
/// letter is the name of the program.
fn one_line(name: &str) -> String {
    let name: String = name
        .chars()
        .map(|character| {
            if character.is_control() {
                ' '
            } else {
                character
            }
        })
        .collect();
    match name.trim() {
        "" => super::model::PRODUCT.to_owned(),
        name => name.to_owned(),
    }
}

/// Writes the entry of this user for the program that the tray icon starts
/// from, with the name and the icon of the current deployment. A failure
/// is only a line in the log: the tray icon runs without it.
#[cfg(any(windows, target_os = "linux", target_os = "macos"))]
pub fn ensure(home: &Path) {
    let program = super::program_to_start(home);
    #[cfg(any(windows, target_os = "linux"))]
    let shown = Shown::of(home);
    #[cfg(windows)]
    let written = StartMenu::new(windows::SystemShell, program, shown).ensure();
    #[cfg(target_os = "linux")]
    let written = DesktopEntry::of_this_user(home, program, shown).ensure();
    #[cfg(target_os = "macos")]
    let written = app_of_this_user(home, program).ensure();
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
        StartMenu::new(
            windows::SystemShell,
            PathBuf::new(),
            Shown::of_the_program(),
        )
        .remove()
    }
    #[cfg(target_os = "linux")]
    {
        DesktopEntry::of_this_user(home, PathBuf::new(), Shown::of_the_program()).remove()
    }
    #[cfg(target_os = "macos")]
    {
        AppBundle::new(
            app_path(home),
            PathBuf::new(),
            Shown::of_the_program(),
            SystemLaunchServices,
        )
        .remove()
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
    shown: Shown,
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

    pub(crate) fn new(data_home: PathBuf, program: PathBuf, shown: Shown) -> Self {
        Self {
            data_home,
            program,
            shown,
        }
    }

    #[cfg(target_os = "linux")]
    fn of_this_user(home: &Path, program: PathBuf, shown: Shown) -> Self {
        Self::new(
            crate::links::register::desktop::data_home(home, std::env::var_os("XDG_DATA_HOME")),
            program,
            shown,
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
    /// show it. `icon`: the name of an icon of the theme, or the path of
    /// an image.
    fn text(&self, icon: &str) -> io::Result<String> {
        let exec: Vec<String> = std::iter::once(program_text(&self.program)?)
            .chain(ARGUMENTS)
            .map(crate::links::register::exec_word)
            .collect();
        Ok(format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name={}\n\
             Comment={}\n\
             Exec={}\n\
             Icon={icon}\n\
             Terminal=false\n\
             Categories=Utility;\n\
             StartupNotify=false\n",
            entry_text(&self.shown.name()),
            entry_text(&self.shown.comment()),
            exec.join(" "),
        ))
    }

    /// The largest image of the stored icon of the deployment as a PNG
    /// file beside it, which the entry names by its path. `None`: no
    /// stored icon, or one with no such image, or a path that an entry
    /// cannot hold.
    fn brand_image(&self) -> io::Result<Option<PathBuf>> {
        let Some(stored) = &self.shown.icon else {
            return Ok(None);
        };
        let Ok(ico) = std::fs::read(stored) else {
            return Ok(None);
        };
        let image = super::pick_image(&ico, Self::ICON_SIZE, false)
            .filter(|(width, image)| *width == Self::ICON_SIZE && super::is_png(image));
        let path = stored.with_extension("png");
        match image {
            Some((_, image)) if program_text(&path).is_ok() => {
                write_if_other(&path, image)?;
                Ok(Some(path))
            }
            _ => Ok(None),
        }
    }

    /// Writes the entry and its image when one is missing or differs.
    /// `true`: something was written.
    pub(crate) fn ensure(&self) -> io::Result<bool> {
        let (wrote_logo, icon) = match self.brand_image()? {
            Some(image) => (false, image.to_string_lossy().into_owned()),
            None => {
                let wrote = match super::icon_png(Self::ICON_SIZE) {
                    Some(logo) => write_if_other(&self.icon_path(), logo)?,
                    None => false,
                };
                (wrote, Self::ICON_NAME.to_owned())
            }
        };
        let wrote_entry = write_if_other(&self.path(), self.text(&icon)?.as_bytes())?;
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

/// A text as the value of a key of a desktop entry: a `\\` is written
/// twice there.
#[cfg(any(target_os = "linux", test))]
fn entry_text(text: &str) -> String {
    text.replace('\\', "\\\\")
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
/// LaunchServices knows the app by its path. A macOS dev build has its own
/// ([`crate::variant`]).
#[cfg(any(target_os = "macos", test))]
pub(crate) fn app_name() -> &'static str {
    crate::variant::names().app
}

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
    home.join("Applications").join(app_name())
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

/// The stamp of an app: the SHA-256 of the program that its program is a
/// copy of. The signature of the app changes the bytes of the copy.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn program_stamp(app: &Path) -> PathBuf {
    app.join("Contents")
        .join("Resources")
        .join("program.sha256")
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
pub(crate) trait LaunchServices {
    /// Signs the app at `app` for this computer (an ad-hoc signature), so
    /// that its signature covers its `Info.plist`, its icon and its
    /// program as they are now. It may change the program inside.
    fn sign(&self, app: &Path) -> io::Result<()>;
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
    const CODESIGN: &'static str = "/usr/bin/codesign";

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
    fn sign(&self, app: &Path) -> io::Result<()> {
        Self::status(
            Self::CODESIGN,
            &[
                "--force".as_ref(),
                "--sign".as_ref(),
                "-".as_ref(),
                app.as_os_str(),
            ],
        )
    }

    fn register(&self, app: &Path) -> io::Result<()> {
        Self::run("-f", app)?;
        if Self::in_the_users_home(app) {
            Self::take_the_links();
        }
        Ok(())
    }

    fn unregister(&self, app: &Path) -> io::Result<()> {
        Self::run("-u", app)
    }
}

#[cfg(target_os = "macos")]
impl SystemLaunchServices {
    /// Makes the app of this variant the one that `archestra://` links open:
    /// the release's app and a dev build's app both name the scheme, and
    /// the one set up last takes the links ([`crate::variant`]). A failure is
    /// a line in the log.
    fn take_the_links() {
        use core_foundation::base::TCFType;
        use core_foundation::string::{CFString, CFStringRef};

        #[link(name = "CoreServices", kind = "framework")]
        unsafe extern "C" {
            fn LSSetDefaultHandlerForURLScheme(scheme: CFStringRef, handler: CFStringRef) -> i32;
        }
        let scheme = CFString::new(crate::links::SCHEME);
        let handler = CFString::new(crate::variant::names().bundle_id);
        // SAFETY: two valid CFStrings, which the call only reads.
        let status = unsafe {
            LSSetDefaultHandlerForURLScheme(
                scheme.as_concrete_TypeRef(),
                handler.as_concrete_TypeRef(),
            )
        };
        if status != 0 {
            tracing::warn!(status, "the app does not take the archestra:// links");
        }
    }
}

/// The app of the desktop app on macOS: `~/Applications/Archestra.app`,
/// which the program writes itself, as the release's app is made
/// (`scripts/make-macos-app.sh`): the `Info.plist` with the version of
/// this program and the name of the current deployment's product, the icon
/// of the deployment (else the logo), and a copy of the program of
/// `~/.archestra/bin` as its program. The Finder, Launchpad and Spotlight
/// list it; a click on it starts the tray icon, and macOS gives it the
/// `archestra://` links (the `Info.plist` names the scheme).
///
/// The app is made on this computer, so it is not signed as the release's
/// app is: each time a part changes, the program signs it again for this
/// computer (ad hoc), and its signature covers what it holds then. The
/// copy of the program is a new file, with none of the attributes of the
/// download (its quarantine): macOS does not check a signature of a
/// developer on it. `Contents/Resources/program.sha256` names the program
/// that it is a copy of, since the signature changes the bytes of the copy.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
pub(crate) struct AppBundle<L> {
    app: PathBuf,
    program: PathBuf,
    shown: Shown,
    services: L,
}

#[cfg(any(target_os = "macos", test))]
impl<L: LaunchServices> AppBundle<L> {
    pub(crate) fn new(app: PathBuf, program: PathBuf, shown: Shown, services: L) -> Self {
        Self {
            app,
            program,
            shown,
            services,
        }
    }

    /// The text of `Contents/Info.plist`.
    fn info_plist(&self) -> String {
        let name = xml_text(&self.shown.name());
        let version = xml_text(crate::connect::plan::PROGRAM_VERSION);
        let mut text = INFO_PLIST.replace("{{VERSION}}", &version).replace(
            &format!("<string>{BUNDLE_ID}</string>"),
            &format!("<string>{}</string>", crate::variant::names().bundle_id),
        );
        for key in ["CFBundleName", "CFBundleDisplayName"] {
            text = text.replace(
                &format!(
                    "<key>{key}</key>\n\t<string>{}</string>",
                    super::model::PRODUCT
                ),
                &format!("<key>{key}</key>\n\t<string>{name}</string>"),
            );
        }
        text
    }

    /// The icon of the app: the deployment's stored icon as an `.icns`
    /// when it has images that macOS takes, else the logo.
    fn icns(&self) -> Vec<u8> {
        self.shown
            .icon
            .as_ref()
            .and_then(|stored| std::fs::read(stored).ok())
            .and_then(|ico| icns_of_ico(&ico))
            .unwrap_or_else(|| ICNS.to_vec())
    }

    /// Writes the app where a part is missing or differs, and signs and
    /// registers it again then. `true`: something was written.
    pub(crate) fn ensure(&self) -> io::Result<bool> {
        let contents = self.app.join("Contents");
        let mut wrote = write_if_other(&contents.join("Info.plist"), self.info_plist().as_bytes())?;
        wrote |= write_if_other(&contents.join("PkgInfo"), b"APPL????")?;
        wrote |= write_if_other(
            &contents.join("Resources").join("archestra.icns"),
            &self.icns(),
        )?;
        wrote |= self.ensure_program()?;
        if wrote {
            // An app with no signature of its own still starts: the
            // program has its own.
            if let Err(error) = self.services.sign(&self.app) {
                tracing::warn!(%error, "the app is not signed for this computer");
            }
            self.services.register(&self.app)?;
        }
        Ok(wrote)
    }

    /// The program of the app is a copy of the program, and the stamp
    /// beside its icon names the program it copies.
    fn ensure_program(&self) -> io::Result<bool> {
        let inside = app_program(&self.app);
        let stamp = program_stamp(&self.app);
        let program = crate::program::file_sha256(&self.program)?;
        let copied = std::fs::read_to_string(&stamp).ok();
        if copied.as_deref() == Some(program.as_str()) && inside.is_file() {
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
        write_if_other(&stamp, program.as_bytes())?;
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

/// The app of this user for `program`, with what the current deployment
/// shows.
#[cfg(target_os = "macos")]
pub(crate) fn app_of_this_user(home: &Path, program: PathBuf) -> AppBundle<SystemLaunchServices> {
    AppBundle::new(
        app_path(home),
        program,
        Shown::of(home),
        SystemLaunchServices,
    )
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
/// (`assets/macos/Info.plist`); a macOS dev build has its own.
#[cfg(any(target_os = "macos", test))]
const BUNDLE_ID: &str = crate::variant::RELEASE.bundle_id;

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
    if value("CFBundleIdentifier") != Some(crate::variant::names().bundle_id) {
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
    let download = Path::new(SHARED_APPS).join(app_name());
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

/// An `.icns` file of the PNG images of an `.ico` file that macOS takes as
/// the images of an icon: the sizes from 16 to 1024 pixels. `None`: the
/// icon has none of 128 pixels or more, which the Finder shows.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn icns_of_ico(ico: &[u8]) -> Option<Vec<u8>> {
    const TYPES: [(&[u8; 4], u32); 7] = [
        (b"icp4", 16),
        (b"icp5", 32),
        (b"icp6", 64),
        (b"ic07", 128),
        (b"ic08", 256),
        (b"ic09", 512),
        (b"ic10", 1024),
    ];
    let images = super::ico_images(ico)?;
    let mut body = Vec::new();
    let mut large = false;
    for (kind, size) in TYPES {
        let Some((_, image)) = images
            .iter()
            .find(|(width, image)| *width == size && super::is_png(image))
        else {
            continue;
        };
        large |= size >= 128;
        let length = u32::try_from(8 + image.len()).ok()?;
        body.extend_from_slice(kind);
        body.extend_from_slice(&length.to_be_bytes());
        body.extend_from_slice(image);
    }
    if !large {
        return None;
    }
    let length = u32::try_from(8 + body.len()).ok()?;
    let mut icns = b"icns".to_vec();
    icns.extend_from_slice(&length.to_be_bytes());
    icns.extend_from_slice(&body);
    Some(icns)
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

/// The name of the file of the shortcut for the name of a product: without
/// the characters that a file name of Windows cannot hold, and "Archestra"
/// for a name that leaves nothing, or that Windows keeps for a device.
#[cfg(any(windows, test))]
pub(crate) fn shortcut_file(name: &str) -> String {
    const DEVICES: [&str; 22] = [
        "CON", "PRN", "AUX", "NUL", "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8",
        "COM9", "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    ];
    let kept: String = name
        .chars()
        .map(|character| match character {
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' => ' ',
            character if character.is_control() => ' ',
            character => character,
        })
        .collect();
    let words: Vec<&str> = kept.split_whitespace().collect();
    let name: String = words.join(" ").chars().take(80).collect();
    let name = name.trim_end_matches(['.', ' ']);
    let device = name.split('.').next().unwrap_or_default();
    let name = if name.is_empty() || DEVICES.iter().any(|kept| kept.eq_ignore_ascii_case(device)) {
        super::model::PRODUCT
    } else {
        name
    };
    format!("{name}.lnk")
}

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
    shown: Shown,
}

#[cfg(any(windows, test))]
impl<S: Shell> StartMenu<S> {
    pub(crate) fn new(shell: S, program: PathBuf, shown: Shown) -> Self {
        Self {
            shell,
            program,
            shown,
        }
    }

    /// The shortcuts of the Programs folder that this program wrote, under
    /// whatever name.
    fn ours(&self, folder: &Path) -> io::Result<Vec<PathBuf>> {
        let mut ours = self.shell.shortcuts(folder)?;
        ours.retain(|path| self.shell.read(path).is_some_and(|target| target.is_ours()));
        Ok(ours)
    }

    /// Writes the shortcut when it is missing, starts something else or
    /// shows another icon, and removes the shortcut of another name: the
    /// name of the product changed. `true`: something was written or
    /// removed. A shortcut that is right stays as it is: Windows marks a
    /// new one as recently added.
    pub(crate) fn ensure(&self) -> io::Result<bool> {
        let folder = self.shell.programs_folder()?;
        let path = folder.join(shortcut_file(&self.shown.name));
        let target = Target {
            program: program_text(&self.program)?.to_owned(),
            arguments: ARGUMENTS.join(" "),
            icon: match &self.shown.icon {
                Some(icon) => program_text(icon)?.to_owned(),
                None => String::new(),
            },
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
            self.shell.write(&path, &target, &self.shown.comment())?;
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

    fn of_the_program() -> Shown {
        Shown::of_the_program()
    }

    /// The desktop entry starts the tray icon with no terminal, shows in
    /// the menus with the logo, follows the program, and goes again.
    #[test]
    fn the_desktop_entry_lists_archestra_with_its_logo_and_goes_again() {
        let folder = tempfile::tempdir().expect("folder");
        let data_home = folder.path().join("share");
        let program = PathBuf::from("/home/someone/.archestra/bin/archestra");
        let entry = DesktopEntry::new(data_home.clone(), program, of_the_program());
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
        let other = DesktopEntry::new(
            data_home.clone(),
            PathBuf::from("/home/some one/archestra"),
            of_the_program(),
        );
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

    /// The one entry has the name and the icon of the deployment, and the
    /// ones of the program again when the deployment has none.
    #[test]
    fn the_desktop_entry_has_the_name_and_the_icon_of_the_deployment() {
        let folder = tempfile::tempdir().expect("folder");
        let data_home = folder.path().join("share");
        let program = PathBuf::from("/home/someone/.archestra/bin/archestra");
        let stored = folder.path().join("contexts/1a2b3c4d/icon.ico");
        std::fs::create_dir_all(stored.parent().expect("folder")).expect("folder");
        std::fs::write(&stored, crate::tray::ICON).expect("the icon");
        let branded = Shown {
            name: "Acme AI".to_owned(),
            icon: Some(stored.clone()),
        };
        let entry = DesktopEntry::new(data_home.clone(), program.clone(), branded);
        assert!(entry.ensure().expect("ensure"));
        let image = stored.with_extension("png");
        let text = std::fs::read_to_string(data_home.join("applications/archestra.desktop"))
            .expect("the entry");
        assert!(text.contains("\nName=Acme AI\n"), "{text}");
        assert!(
            text.contains("\nComment=Connects your agents to Acme AI\n"),
            "{text}"
        );
        assert!(
            text.contains(&format!("\nIcon={}\n", image.display())),
            "{text}"
        );
        assert!(!text.contains("Archestra"), "{text}");
        // The image is the largest one of the icon file, as it is there.
        let png = std::fs::read(&image).expect("the image");
        assert_eq!(png[..4], *b"\x89PNG");
        assert_eq!(png[16..24], [0, 0, 1, 0, 0, 0, 1, 0]);
        assert!(!entry.ensure().expect("again"));

        // A name with a line break or a `\` is still one line of the entry.
        let odd = Shown {
            name: "Acme\nAI \\ West".to_owned(),
            icon: None,
        };
        let entry = DesktopEntry::new(data_home.clone(), program.clone(), odd);
        assert!(entry.ensure().expect("ensure"));
        let text = std::fs::read_to_string(data_home.join("applications/archestra.desktop"))
            .expect("the entry");
        assert!(text.contains("\nName=Acme AI \\\\ West\n"), "{text}");

        // No deployment of a name: the same file says Archestra again.
        let entry = DesktopEntry::new(data_home.clone(), program, of_the_program());
        assert!(entry.ensure().expect("ensure"));
        let text = std::fs::read_to_string(data_home.join("applications/archestra.desktop"))
            .expect("the entry");
        assert!(text.contains("\nName=Archestra\n") && text.contains("\nIcon=archestra\n"));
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
        let menu = StartMenu::new(&shell, PathBuf::from(INSTALLED), of_the_program());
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
        let upper = StartMenu::new(
            &shell,
            PathBuf::from(INSTALLED.to_uppercase()),
            of_the_program(),
        );
        assert!(!upper.ensure().expect("upper"));
        assert_eq!(*shell.writes.borrow(), 1);

        // Another program: the shortcut follows it.
        let other = StartMenu::new(
            &shell,
            PathBuf::from(r"C:\Downloads\archestra.exe"),
            of_the_program(),
        );
        assert!(other.ensure().expect("other"));
        assert_eq!(*shell.writes.borrow(), 2);

        assert!(other.remove().expect("remove"));
        assert!(shell.shortcuts.borrow().is_empty());
        assert!(!other.remove().expect("again"));
    }

    /// The shortcut has the name and the icon of the deployment. Another
    /// name leaves one shortcut, and the shortcuts of other programs stay.
    #[test]
    fn the_start_menu_shortcut_follows_the_name_and_the_icon_of_the_deployment() {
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
        let program = PathBuf::from(INSTALLED);
        assert!(
            StartMenu::new(&shell, program.clone(), of_the_program())
                .ensure()
                .expect("ensure")
        );
        let icon = r"C:\Users\Some One\.archestra\contexts\1a2b3c4d\icon.ico";
        let branded = Shown {
            name: "Acme AI".to_owned(),
            icon: Some(PathBuf::from(icon)),
        };
        let menu = StartMenu::new(&shell, program.clone(), branded.clone());
        assert!(menu.ensure().expect("the name changed"));
        assert_eq!(
            names(&shell),
            ["Programs/Acme AI.lnk", "Programs/Editor.lnk"]
        );
        let acme = PathBuf::from("Programs").join("Acme AI.lnk");
        assert_eq!(
            shell.shortcuts.borrow().get(&acme),
            Some(&(
                Target {
                    program: INSTALLED.to_owned(),
                    arguments: "tray --foreground --from-menu".to_owned(),
                    icon: icon.to_owned(),
                },
                "Connects your agents to Acme AI".to_owned()
            ))
        );
        assert!(!menu.ensure().expect("again"));

        // The deployment has no icon any more: the icon of the program.
        let no_icon = Shown {
            icon: None,
            ..branded
        };
        assert!(
            StartMenu::new(&shell, program.clone(), no_icon)
                .ensure()
                .expect("the icon went")
        );
        assert_eq!(
            shell
                .shortcuts
                .borrow()
                .get(&acme)
                .map(|(target, _)| target.icon.clone()),
            Some(String::new())
        );

        // Uninstall knows no name: the shortcut goes under the one it has.
        let uninstall = StartMenu::new(&shell, PathBuf::new(), of_the_program());
        assert!(uninstall.remove().expect("remove"));
        assert_eq!(names(&shell), ["Programs/Editor.lnk"]);
    }

    #[test]
    fn the_file_of_the_shortcut_is_a_name_that_windows_takes() {
        for (name, file) in [
            ("Archestra", "Archestra.lnk"),
            ("Acme AI", "Acme AI.lnk"),
            ("Acme: AI / West?", "Acme AI West.lnk"),
            ("  Acme\tAI\n", "Acme AI.lnk"),
            ("Acme Inc.", "Acme Inc.lnk"),
            ("Ünïcode 株式会社", "Ünïcode 株式会社.lnk"),
            ("", "Archestra.lnk"),
            ("???", "Archestra.lnk"),
            ("con", "Archestra.lnk"),
            ("LPT1.tools", "Archestra.lnk"),
        ] {
            assert_eq!(shortcut_file(name), file, "{name:?}");
        }
        assert_eq!(shortcut_file(&"a".repeat(300)).chars().count(), 84);
    }

    /// The register of the apps, as a test sees it.
    #[derive(Debug, Default)]
    struct Register {
        calls: RefCell<Vec<String>>,
    }

    impl LaunchServices for &Register {
        /// As `codesign` does, it changes the program inside.
        fn sign(&self, app: &Path) -> io::Result<()> {
            use std::io::Write as _;
            std::fs::OpenOptions::new()
                .append(true)
                .open(app_program(app))?
                .write_all(b" signed")?;
            self.calls
                .borrow_mut()
                .push(format!("sign {}", app.display()));
            Ok(())
        }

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
    #[test]
    fn the_app_has_the_program_its_icon_and_the_link_type_and_goes_again() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join(".archestra/bin/archestra");
        std::fs::create_dir_all(program.parent().expect("bin")).expect("bin");
        std::fs::write(&program, b"the program").expect("program");
        let app = app_path(home.path());
        assert!(app.ends_with("Applications/Archestra.app"));
        let register = Register::default();
        let bundle = AppBundle::new(app.clone(), program.clone(), of_the_program(), &register);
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
        let inside = app_program(&app);
        assert_eq!(
            std::fs::read(&inside).expect("the program"),
            b"the program signed"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&inside)
                .expect("mode")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o755);
        }
        assert_eq!(
            *register.calls.borrow(),
            [
                format!("sign {}", app.display()),
                format!("register {}", app.display())
            ]
        );

        // A second start writes nothing, though the signature changed the
        // copy, and signs and registers nothing.
        assert!(!bundle.ensure().expect("again"));
        assert_eq!(register.calls.borrow().len(), 2);

        // An update of the program: the app runs the new one.
        std::fs::remove_file(&program).expect("old program");
        std::fs::write(&program, b"the new program").expect("new program");
        assert!(bundle.ensure().expect("update"));
        assert_eq!(
            std::fs::read(&inside).expect("the program"),
            b"the new program signed"
        );
        assert_eq!(register.calls.borrow().len(), 4);

        assert!(bundle.unregister().expect("unregister"));
        assert!(app.is_dir(), "unregister leaves the app");
        assert!(bundle.remove().expect("remove"));
        assert!(!app.exists());
        assert!(!bundle.remove().expect("again"));
        assert!(!bundle.unregister().expect("again"));
        assert_eq!(
            register.calls.borrow()[4..],
            [
                format!("unregister {}", app.display()),
                format!("unregister {}", app.display())
            ]
        );
    }

    /// The app has the name and the icon of the deployment, and the ones of
    /// the program again when the deployment has none.
    #[test]
    fn the_app_has_the_name_and_the_icon_of_the_deployment() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join("archestra");
        std::fs::write(&program, b"the program").expect("program");
        let stored = home.path().join("icon.ico");
        std::fs::write(&stored, super::super::ICON).expect("icon");
        let register = Register::default();
        let app = app_path(home.path());
        let shown = Shown {
            name: "Acme <AI> & Co\n".to_owned(),
            icon: Some(stored),
        };
        assert!(
            AppBundle::new(app.clone(), program.clone(), shown, &register)
                .ensure()
                .expect("ensure")
        );
        let info = std::fs::read_to_string(app.join("Contents/Info.plist")).expect("Info.plist");
        for key in ["CFBundleName", "CFBundleDisplayName"] {
            assert_eq!(
                plist_value(&info, key).as_deref(),
                Some("Acme &lt;AI&gt; &amp; Co"),
                "{key}"
            );
        }
        let icns = std::fs::read(app.join("Contents/Resources/archestra.icns")).expect("icon");
        assert_eq!(Some(icns), icns_of_ico(super::super::ICON));

        assert!(
            AppBundle::new(app.clone(), program, of_the_program(), &register)
                .ensure()
                .expect("back")
        );
        let info = std::fs::read_to_string(app.join("Contents/Info.plist")).expect("Info.plist");
        assert_eq!(
            plist_value(&info, "CFBundleName").as_deref(),
            Some("Archestra")
        );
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

    /// An `.icns` holds the PNG images of an icon file under the types of
    /// their sizes, and needs one that the Finder shows large.
    #[test]
    fn the_icns_of_an_icon_has_its_png_images() {
        let icns = icns_of_ico(super::super::ICON).expect("an icns");
        assert_eq!(&icns[..4], b"icns");
        assert_eq!(
            u32::from_be_bytes(icns[4..8].try_into().expect("length")) as usize,
            icns.len()
        );
        let mut kinds = Vec::new();
        let mut at = 8;
        while at < icns.len() {
            let length = u32::from_be_bytes(icns[at + 4..at + 8].try_into().expect("length"));
            assert!(icns[at + 8..].starts_with(b"\x89PNG"));
            kinds.push(String::from_utf8_lossy(&icns[at..at + 4]).into_owned());
            at += length as usize;
        }
        assert_eq!(at, icns.len());
        assert_eq!(kinds, ["icp6", "ic07", "ic08"]);
        assert_eq!(icns_of_ico(b"not an icon"), None);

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
