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
//! - macOS: none yet. macOS has no tray icon yet.
//!
//! Each start of the tray icon, and each change of the name or the icon,
//! writes the entry when it is missing or differs. An entry of another
//! name goes in the same step: there are never two. `archestra uninstall`
//! removes the entry under whatever name it has. The entry runs
//! `archestra tray --foreground --from-menu`: with a tray icon that runs
//! already, that one says where it is.

#[cfg(any(windows, target_os = "linux", test))]
use std::io;
#[cfg(any(windows, target_os = "linux", test))]
use std::path::{Path, PathBuf};

/// The words after the program in the entry.
#[cfg(any(windows, target_os = "linux", test))]
pub const ARGUMENTS: [&str; 3] = ["tray", "--foreground", "--from-menu"];

/// What the entry shows: the name of the desktop app, which the list of
/// the apps shows (the shortcut of Windows has it as the name of its
/// file), and its icon.
#[cfg(any(windows, target_os = "linux", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Shown {
    pub name: String,
    /// The stored icon file of the current deployment. `None`: the logo of
    /// the program.
    pub icon: Option<PathBuf>,
}

#[cfg(any(windows, target_os = "linux", test))]
impl Shown {
    /// What the entry of the current deployment of `home` shows.
    #[cfg(any(windows, target_os = "linux"))]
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
    fn comment(&self) -> String {
        format!("Connects your agents to {}", self.name())
    }
}

/// A name in one line, as an entry holds no line break. A name with no
/// letter is the name of the program.
#[cfg(any(windows, target_os = "linux", test))]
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

/// The name of a deployment's product as the value of `Name=` in a desktop
/// entry.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn entry_name(name: &str) -> String {
    entry_text(&one_line(name))
}

/// Writes the entry of this user for the program that the tray icon starts
/// from, with the name and the icon of the current deployment. A failure
/// is only a line in the log: the tray icon runs without it.
#[cfg(any(windows, target_os = "linux"))]
pub fn ensure(home: &Path) {
    let program = super::program_to_start(home);
    let shown = Shown::of(home);
    #[cfg(windows)]
    let written = StartMenu::new(windows::SystemShell, program, shown).ensure();
    #[cfg(target_os = "linux")]
    let written = DesktopEntry::of_this_user(home, program, shown).ensure();
    match written {
        Ok(true) => tracing::info!("the entry among the apps of this user is written"),
        Ok(false) => {}
        Err(error) => tracing::warn!(%error, "the entry among the apps of this user"),
    }
}

/// Removes the entry of this user, for `archestra uninstall`. `false`:
/// there was none.
#[cfg(any(windows, target_os = "linux"))]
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
#[cfg(any(target_os = "linux", test))]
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
}
