//! The paths of a plan. A plan never carries an absolute path: it names a
//! base (for example Claude Code's config folder) and a relative part. The
//! program resolves the bases from an [`Environment`] that the caller
//! passes in, so that a test never reaches the real home folder.
//!
//! The receipt keeps the resolved bases ([`Paths`]). A disconnect and an
//! update use those, and not the environment of the terminal they run in.

use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use thiserror::Error;

use super::plan::PathRef;

/// Claude Code reads its config folder from this variable.
pub const CLAUDE_CONFIG_DIR: &str = "CLAUDE_CONFIG_DIR";

/// Codex reads its config folder from this variable.
pub const CODEX_HOME: &str = "CODEX_HOME";

/// Where zsh reads `.zshrc` from, when it is not the home folder.
pub const ZDOTDIR: &str = "ZDOTDIR";

/// The name of Claude Desktop's folder for third-party configuration.
const CLAUDE_DESKTOP_DIR: &str = "Claude-3p";

/// The name of Claude Desktop's own folder, which it reads when the person
/// is signed in to Claude.ai (its standard mode).
const CLAUDE_DESKTOP_STANDARD_DIR: &str = "Claude";

/// The bases this program knows. A new base is one more variant here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Base {
    /// The user's home folder.
    Home,
    /// `{home}/.archestra`.
    ArchestraDir,
    /// `CLAUDE_CONFIG_DIR` when set and not empty, else `{home}/.claude`.
    ClaudeConfigDir,
    /// The folder of `.claude.json`: `CLAUDE_CONFIG_DIR` when set and not
    /// empty, else `{home}`.
    ClaudeConfigHome,
    /// `CODEX_HOME` when set and not empty, else `{home}/.codex`.
    CodexHome,
    /// The folder where Claude Desktop keeps its third-party configuration
    /// (`Claude-3p`): in `{home}/Library/Application Support` on macOS, in
    /// `LOCALAPPDATA` (else `{home}/AppData/Local`) on Windows, and in
    /// `XDG_CONFIG_HOME` (else `{home}/.config`) on Linux.
    ClaudeDesktopDir,
    /// The folder that Claude Desktop reads in its standard mode, signed in
    /// to Claude.ai (`Claude`): in `{home}/Library/Application Support` on
    /// macOS, in `APPDATA` (else `{home}/AppData/Roaming`) on Windows, and
    /// in `XDG_CONFIG_HOME` (else `{home}/.config`) on Linux.
    ClaudeDesktopStandardDir,
}

impl Base {
    pub const ALL: [Self; 7] = [
        Self::Home,
        Self::ArchestraDir,
        Self::ClaudeConfigDir,
        Self::ClaudeConfigHome,
        Self::CodexHome,
        Self::ClaudeDesktopDir,
        Self::ClaudeDesktopStandardDir,
    ];

    /// The name of the base in plans and receipts.
    pub fn name(self) -> &'static str {
        match self {
            Self::Home => "home",
            Self::ArchestraDir => "archestraDir",
            Self::ClaudeConfigDir => "claudeConfigDir",
            Self::ClaudeConfigHome => "claudeConfigHome",
            Self::CodexHome => "codexHome",
            Self::ClaudeDesktopDir => "claudeDesktopDir",
            Self::ClaudeDesktopStandardDir => "claudeDesktopStandardDir",
        }
    }
}

/// What the paths and the commands of a run depend on: the home folder, a
/// few variables (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `ZDOTDIR`, `PATH`,
/// `PATHEXT`, `LOCALAPPDATA`, `XDG_CONFIG_HOME`), and on
/// Windows the Documents folder (where the PowerShell profiles are).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Environment {
    home: PathBuf,
    variables: BTreeMap<String, OsString>,
    documents: Option<PathBuf>,
    /// The folder of the apps of every user (`/Applications` on macOS).
    /// None: only the user's own (`<home>/Applications`) counts.
    system_applications: Option<PathBuf>,
    /// The user's shell has not said its variables yet
    /// ([`crate::user_path::pending`]).
    shell_pending: bool,
}

impl Environment {
    /// An environment with a home folder and no variables. Its Documents
    /// folder is `<home>/Documents`.
    pub fn new(home: impl Into<PathBuf>) -> Self {
        Self {
            home: home.into(),
            variables: BTreeMap::new(),
            documents: None,
            system_applications: None,
            shell_pending: false,
        }
    }

    /// The home folder given, the variables of this process that a run
    /// reads, and the user's Documents folder as Windows knows it (a folder
    /// moved to OneDrive too). In a run that the OS started, `PATH` and
    /// `CODEX_HOME` are those of the user's shell
    /// ([`crate::user_path::path`]), which it may wait for.
    pub fn of_this_process(home: impl Into<PathBuf>) -> Self {
        Self::of_this_process_with(
            home,
            crate::user_path::path(),
            crate::user_path::codex_home(),
        )
    }

    /// [`Self::of_this_process`] with no wait for the user's shell
    /// ([`crate::user_path::path_now`]): for the main thread of the tray
    /// icon, where the menu is built.
    pub fn of_this_process_now(home: impl Into<PathBuf>) -> Self {
        // Before the values: an answer in between only makes this one late.
        let shell_pending = crate::user_path::pending();
        Self {
            shell_pending,
            ..Self::of_this_process_with(
                home,
                crate::user_path::path_now(),
                crate::user_path::codex_home_now(),
            )
        }
    }

    /// Whether the variables of the user's shell are still to come: a
    /// `CODEX_HOME` of Codex's own is then not known.
    pub fn shell_pending(&self) -> bool {
        self.shell_pending
    }

    fn of_this_process_with(
        home: impl Into<PathBuf>,
        mut user_path: Option<OsString>,
        mut codex_home: Option<OsString>,
    ) -> Self {
        let mut environment = Self::new(home);
        // `XDG_STATE_HOME` and `LOCALAPPDATA`: where the startup guard of
        // an earlier version kept the time of its last refresh.
        // `LOCALAPPDATA` and `XDG_CONFIG_HOME`: where Claude Desktop keeps
        // its third-party configuration. `APPDATA`: where it keeps its own.
        for name in [
            CLAUDE_CONFIG_DIR,
            CODEX_HOME,
            ZDOTDIR,
            "PATH",
            "PATHEXT",
            "XDG_STATE_HOME",
            "XDG_CONFIG_HOME",
            "LOCALAPPDATA",
            "APPDATA",
        ] {
            let value = match name {
                "PATH" => user_path.take().or_else(|| std::env::var_os(name)),
                CODEX_HOME => codex_home.take().or_else(|| std::env::var_os(name)),
                _ => std::env::var_os(name),
            };
            if let Some(value) = value {
                environment.variables.insert(name.to_owned(), value);
            }
        }
        environment.documents = known_documents_folder();
        if cfg!(target_os = "macos") {
            environment.system_applications = Some(PathBuf::from("/Applications"));
        }
        environment
    }

    /// The same environment with one variable set.
    pub fn with(mut self, name: &str, value: impl Into<OsString>) -> Self {
        self.variables.insert(name.to_owned(), value.into());
        self
    }

    /// The same environment before the user's shell answered.
    #[cfg(test)]
    pub fn with_shell_pending(mut self) -> Self {
        self.shell_pending = true;
        self
    }

    /// The same environment without a variable.
    pub fn without(mut self, name: &str) -> Self {
        self.variables.remove(name);
        self
    }

    /// The same environment with a folder of the apps of every user.
    pub fn with_system_applications(mut self, folder: impl Into<PathBuf>) -> Self {
        self.system_applications = Some(folder.into());
        self
    }

    /// The folders that hold the apps of the user, in order: the one of
    /// every user, then `<home>/Applications`.
    pub fn applications(&self) -> Vec<PathBuf> {
        self.system_applications
            .iter()
            .cloned()
            .chain([self.home.join("Applications")])
            .collect()
    }

    /// The same environment with another Documents folder.
    pub fn with_documents(mut self, folder: impl Into<PathBuf>) -> Self {
        self.documents = Some(folder.into());
        self
    }

    pub fn home(&self) -> &Path {
        &self.home
    }

    /// The Documents folder (Windows): where the PowerShell profiles are.
    pub fn documents(&self) -> PathBuf {
        self.documents
            .clone()
            .unwrap_or_else(|| self.home.join("Documents"))
    }

    /// A variable. An empty value counts as not set.
    pub fn var(&self, name: &str) -> Option<&OsStr> {
        self.variables
            .get(name)
            .map(OsString::as_os_str)
            .filter(|value| !value.is_empty())
    }

    /// The folder a base names here.
    pub fn resolve(&self, base: Base) -> PathBuf {
        let config_dir = self.var(CLAUDE_CONFIG_DIR).map(PathBuf::from);
        match base {
            Base::Home => self.home.clone(),
            Base::ArchestraDir => crate::layout::archestra_dir(&self.home),
            Base::ClaudeConfigDir => config_dir.unwrap_or_else(|| self.home.join(".claude")),
            Base::ClaudeConfigHome => config_dir.unwrap_or_else(|| self.home.clone()),
            Base::CodexHome => self
                .var(CODEX_HOME)
                .map_or_else(|| self.home.join(".codex"), PathBuf::from),
            Base::ClaudeDesktopDir => self
                .claude_desktop_parent(std::env::consts::OS)
                .join(CLAUDE_DESKTOP_DIR),
            Base::ClaudeDesktopStandardDir => self
                .claude_desktop_standard_parent(std::env::consts::OS)
                .join(CLAUDE_DESKTOP_STANDARD_DIR),
        }
    }

    /// The folder that holds Claude Desktop's own folder on the system
    /// `os`: where [`Self::claude_desktop_parent`] is, except on Windows,
    /// where it is the roaming one.
    pub(crate) fn claude_desktop_standard_parent(&self, os: &str) -> PathBuf {
        match os {
            "windows" => self
                .var("APPDATA")
                .map_or_else(|| self.home.join("AppData").join("Roaming"), PathBuf::from),
            _ => self.claude_desktop_parent(os),
        }
    }

    /// The folder that holds Claude Desktop's folders on the system `os`
    /// (`macos`, `windows`, or another name for Linux).
    pub(crate) fn claude_desktop_parent(&self, os: &str) -> PathBuf {
        match os {
            "macos" => self.home.join("Library").join("Application Support"),
            "windows" => self
                .var("LOCALAPPDATA")
                .map_or_else(|| self.home.join("AppData").join("Local"), PathBuf::from),
            _ => self
                .var("XDG_CONFIG_HOME")
                .map_or_else(|| self.home.join(".config"), PathBuf::from),
        }
    }
}

/// The resolved bases of a setup, by name, as the receipt keeps them.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Paths(BTreeMap<String, PathBuf>);

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum PathError {
    #[error("the path base \"{0}\" is not known for this setup")]
    UnknownBase(String),
    #[error("{0}")]
    Rel(String),
}

impl Paths {
    /// The bases in `bases`, plus the home folder, resolved: each one from
    /// `stored` when it has it, else from `environment`.
    pub fn resolve(
        bases: impl IntoIterator<Item = Base>,
        environment: &Environment,
        stored: Option<&Paths>,
    ) -> Self {
        let mut paths = BTreeMap::new();
        for base in std::iter::once(Base::Home).chain(bases) {
            let path = stored
                .and_then(|stored| stored.get(base))
                .map_or_else(|| environment.resolve(base), Path::to_path_buf);
            paths.insert(base.name().to_owned(), path);
        }
        Self(paths)
    }

    pub fn get(&self, base: Base) -> Option<&Path> {
        self.0.get(base.name()).map(PathBuf::as_path)
    }

    /// The bases these paths hold.
    pub fn bases(&self) -> impl Iterator<Item = Base> + '_ {
        Base::ALL
            .into_iter()
            .filter(|base| self.0.contains_key(base.name()))
    }

    /// The home folder of the setup.
    pub fn home(&self) -> Option<&Path> {
        self.get(Base::Home)
    }

    /// The absolute path of a path of a plan.
    pub fn path(&self, path: &PathRef) -> Result<PathBuf, PathError> {
        super::plan::check_rel(&path.rel).map_err(PathError::Rel)?;
        let base = self
            .get(path.base)
            .ok_or_else(|| PathError::UnknownBase(path.base.name().to_owned()))?;
        Ok(path
            .rel
            .split('/')
            .filter(|segment| !segment.is_empty())
            .fold(base.to_path_buf(), |path, segment| path.join(segment)))
    }

    /// The value of `CLAUDE_CONFIG_DIR` for a command of this setup, so that
    /// Claude Code works on the folders of the setup: `Some(folder)` to set
    /// it, `None` to remove it (the default folders), or no answer when the
    /// setup has no Claude Code paths.
    pub fn claude_config_dir_variable(&self) -> Option<Option<PathBuf>> {
        let config_dir = self.get(Base::ClaudeConfigDir)?;
        let home = self.home()?;
        let config_home = self.get(Base::ClaudeConfigHome).unwrap_or(home);
        if config_dir == home.join(".claude") && config_home == home {
            Some(None)
        } else {
            Some(Some(config_dir.to_path_buf()))
        }
    }

    /// The value of `CODEX_HOME` for a command of this setup, as
    /// [`Self::claude_config_dir_variable`] does for Claude Code.
    pub fn codex_home_variable(&self) -> Option<Option<PathBuf>> {
        let codex_home = self.get(Base::CodexHome)?;
        let home = self.home()?;
        if codex_home == home.join(".codex") {
            Some(None)
        } else {
            Some(Some(codex_home.to_path_buf()))
        }
    }

    /// The file whose lock folder follows Claude Code's convention
    /// (`<file>.lock`): files under the config folder, and `.claude.json`.
    pub fn uses_claude_lock(&self, file: &Path) -> bool {
        let in_config_dir = self
            .get(Base::ClaudeConfigDir)
            .is_some_and(|dir| file.starts_with(dir));
        let config_home = self.get(Base::ClaudeConfigHome).or_else(|| self.home());
        let is_claude_json = config_home.is_some_and(|dir| file == dir.join(".claude.json"));
        in_config_dir || is_claude_json
    }
}

/// The Documents folder as Windows knows it:
/// `SHGetKnownFolderPath(FOLDERID_Documents)`.
#[cfg(windows)]
fn known_documents_folder() -> Option<PathBuf> {
    use std::os::windows::ffi::OsStringExt;

    use windows_sys::Win32::System::Com::CoTaskMemFree;
    use windows_sys::Win32::UI::Shell::{FOLDERID_Documents, SHGetKnownFolderPath};

    let mut raw: windows_sys::core::PWSTR = std::ptr::null_mut();
    // SAFETY: the folder id lives for the call, no token means the current
    // user, and `raw` receives a string that the shell allocates (also when
    // the call fails), which is freed below.
    let status =
        unsafe { SHGetKnownFolderPath(&FOLDERID_Documents, 0, std::ptr::null_mut(), &mut raw) };
    let folder = if status >= 0 && !raw.is_null() {
        // SAFETY: on success `raw` is a NUL-terminated UTF-16 string.
        let wide = unsafe {
            let mut length = 0;
            while *raw.add(length) != 0 {
                length += 1;
            }
            std::slice::from_raw_parts(raw, length)
        };
        Some(PathBuf::from(OsString::from_wide(wide)))
    } else {
        None
    };
    // SAFETY: the string came from the shell's allocator; null is allowed.
    unsafe { CoTaskMemFree(raw.cast_const().cast()) };
    folder.filter(|folder| !folder.as_os_str().is_empty())
}

/// Elsewhere there are no PowerShell profiles to find.
#[cfg(not(windows))]
fn known_documents_folder() -> Option<PathBuf> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::plan::PathRef;

    fn path_ref(base: Base, rel: &str) -> PathRef {
        PathRef {
            base,
            rel: rel.to_owned(),
        }
    }

    #[test]
    fn bases_resolve_with_and_without_claude_config_dir() {
        let home = Path::new("/home/u");
        let plain = Environment::new(home);
        assert_eq!(plain.resolve(Base::ArchestraDir), home.join(".archestra"));
        assert_eq!(plain.resolve(Base::ClaudeConfigDir), home.join(".claude"));
        assert_eq!(plain.resolve(Base::ClaudeConfigHome), home);
        // An empty value counts as not set.
        let empty = Environment::new(home).with(CLAUDE_CONFIG_DIR, "");
        assert_eq!(empty.resolve(Base::ClaudeConfigDir), home.join(".claude"));

        let custom = Environment::new(home).with(CLAUDE_CONFIG_DIR, "/data/claude");
        assert_eq!(
            custom.resolve(Base::ClaudeConfigDir),
            Path::new("/data/claude")
        );
        assert_eq!(
            custom.resolve(Base::ClaudeConfigHome),
            Path::new("/data/claude")
        );

        let paths = Paths::resolve(
            [Base::ClaudeConfigDir, Base::ClaudeConfigHome],
            &custom,
            None,
        );
        assert_eq!(
            paths
                .path(&path_ref(Base::ClaudeConfigHome, ".claude.json"))
                .expect("path"),
            Path::new("/data/claude").join(".claude.json")
        );
        assert_eq!(
            paths.claude_config_dir_variable(),
            Some(Some(PathBuf::from("/data/claude")))
        );
        assert!(paths.uses_claude_lock(&Path::new("/data/claude").join("settings.json")));
        assert!(paths.uses_claude_lock(&Path::new("/data/claude").join(".claude.json")));
        assert!(!paths.uses_claude_lock(&home.join(".bashrc")));

        let paths = Paths::resolve(
            [Base::ClaudeConfigDir, Base::ClaudeConfigHome],
            &plain,
            None,
        );
        assert_eq!(paths.claude_config_dir_variable(), Some(None));
        assert!(paths.uses_claude_lock(&home.join(".claude.json")));
        assert!(paths.uses_claude_lock(&home.join(".claude").join("plugins").join("x.json")));
        // A base the setup did not resolve is refused.
        assert!(paths.path(&path_ref(Base::ArchestraDir, "x")).is_err());
    }

    #[test]
    fn claude_desktop_keeps_its_folder_where_each_system_has_it() {
        let home = Path::new("/home/u");
        let plain = Environment::new(home);
        assert_eq!(
            plain.claude_desktop_parent("macos"),
            home.join("Library").join("Application Support")
        );
        assert_eq!(
            plain.claude_desktop_parent("windows"),
            home.join("AppData").join("Local")
        );
        assert_eq!(plain.claude_desktop_parent("linux"), home.join(".config"));
        let set = Environment::new(home)
            .with("LOCALAPPDATA", "/data/local")
            .with("XDG_CONFIG_HOME", "/data/config");
        assert_eq!(
            set.claude_desktop_parent("windows"),
            Path::new("/data/local")
        );
        assert_eq!(
            set.claude_desktop_parent("linux"),
            Path::new("/data/config")
        );
        assert_eq!(
            plain.resolve(Base::ClaudeDesktopDir),
            plain
                .claude_desktop_parent(std::env::consts::OS)
                .join("Claude-3p")
        );
    }

    #[test]
    fn claude_desktop_keeps_its_own_folder_beside_except_on_windows() {
        let home = Path::new("/home/u");
        let plain = Environment::new(home);
        for os in ["macos", "linux"] {
            assert_eq!(
                plain.claude_desktop_standard_parent(os),
                plain.claude_desktop_parent(os)
            );
        }
        assert_eq!(
            plain.claude_desktop_standard_parent("windows"),
            home.join("AppData").join("Roaming")
        );
        assert_eq!(
            Environment::new(home)
                .with("APPDATA", "/data/roaming")
                .with("LOCALAPPDATA", "/data/local")
                .claude_desktop_standard_parent("windows"),
            Path::new("/data/roaming")
        );
        assert_eq!(
            plain.resolve(Base::ClaudeDesktopStandardDir),
            plain
                .claude_desktop_standard_parent(std::env::consts::OS)
                .join("Claude")
        );
    }

    #[test]
    fn stored_paths_win_over_the_environment() {
        let stored = Paths::resolve(
            [Base::ClaudeConfigDir],
            &Environment::new("/home/u").with(CLAUDE_CONFIG_DIR, "/data/claude"),
            None,
        );
        let paths = Paths::resolve(
            [Base::ClaudeConfigDir],
            &Environment::new("/home/u"),
            Some(&stored),
        );
        assert_eq!(
            paths.get(Base::ClaudeConfigDir),
            Some(Path::new("/data/claude"))
        );
        let text = serde_json::to_string(&paths).expect("write");
        assert_eq!(
            text,
            r#"{"claudeConfigDir":"/data/claude","home":"/home/u"}"#
        );
        assert_eq!(serde_json::from_str::<Paths>(&text).expect("read"), paths);
    }
}
