//! The start of the tray icon at each login. The first start of the tray
//! icon turns it on; the menu turns it off and on.
//!
//! - Windows: the value `ArchestraTray` in the `Run` key of the user, next
//!   to the value of the MCP bridge and through the same [`RunKey`] seam, so
//!   that a test writes no registry.
//! - Linux: the XDG autostart entry `~/.config/autostart/archestra-tray.desktop`,
//!   next to the entry of the MCP bridge, in the home folder it is given, so
//!   that a test writes in a folder of its own.
//! - macOS: the LaunchAgent `~/Library/LaunchAgents/ai.archestra.tray.plist`,
//!   next to the one of the MCP bridge, in the home folder it is given. It
//!   runs the program of the app in `~/Applications` ([`super::launcher`]),
//!   so that the tray icon is that app, which macOS gives the links to.
//!   launchd reads it at the next login: nothing starts or stops now.

#[cfg(any(windows, test))]
use std::path::Path;
use std::path::PathBuf;
#[cfg(any(windows, test))]
use std::sync::{Mutex, PoisonError};

use super::actions::AtLogin;
#[cfg(any(windows, test))]
use crate::bridge::autostart::{RunKey, run_value};

/// The name of the value in the `Run` key.
#[cfg(any(windows, test))]
pub const RUN_VALUE_NAME: &str = "ArchestraTray";

/// The name of the XDG autostart entry.
#[cfg(any(target_os = "linux", test))]
pub const AUTOSTART_ENTRY: &str = "archestra-tray.desktop";

/// The start at login of the tray icon of `program`.
#[cfg(any(windows, test))]
#[derive(Debug)]
pub(crate) struct TrayLogin<K> {
    key: Mutex<K>,
    program: PathBuf,
}

#[cfg(any(windows, test))]
impl<K: RunKey> TrayLogin<K> {
    pub(crate) fn new(key: K, program: PathBuf) -> Self {
        Self {
            key: Mutex::new(key),
            program,
        }
    }

    /// Takes the value out, for `archestra uninstall`. `false`: it was not
    /// there.
    pub(crate) fn remove(&self) -> std::io::Result<bool> {
        self.key().delete(RUN_VALUE_NAME)
    }

    fn key(&self) -> std::sync::MutexGuard<'_, K> {
        self.key.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(any(windows, test))]
impl<K: RunKey> AtLogin for TrayLogin<K> {
    fn is_on(&self) -> bool {
        self.key().contains(RUN_VALUE_NAME).unwrap_or(false)
    }

    fn set(&self, on: bool) -> Result<(), String> {
        let mut key = self.key();
        let changed = if on {
            let value = command(&self.program)?;
            key.set(RUN_VALUE_NAME, &value)
        } else {
            key.delete(RUN_VALUE_NAME).map(drop)
        };
        changed.map_err(|error| error.to_string())
    }
}

/// The command of the value: the tray icon in the process that Windows
/// starts.
#[cfg(any(windows, test))]
fn command(program: &Path) -> Result<String, String> {
    let program = program.to_str().ok_or_else(|| {
        format!(
            "the path {} has characters that the Run key cannot hold",
            program.display()
        )
    })?;
    Ok(run_value(&[program, "tray", "--foreground"]))
}

/// The start at login of this user, for the program in `~/.archestra/bin`
/// when it is there, else the program that runs.
#[cfg(windows)]
pub(crate) fn of_this_user(home: &Path) -> TrayLogin<crate::bridge::autostart::SystemRunKey> {
    TrayLogin::new(
        crate::bridge::autostart::SystemRunKey,
        super::program_to_start(home),
    )
}

/// The XDG autostart entry of the tray icon of `program`, in the home
/// folder `home`.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug)]
pub(crate) struct AutostartEntry {
    home: PathBuf,
    path: PathBuf,
    program: PathBuf,
}

#[cfg(any(target_os = "linux", test))]
impl AutostartEntry {
    pub(crate) fn new(home: &std::path::Path, program: PathBuf) -> Self {
        Self {
            home: home.to_owned(),
            path: home.join(".config/autostart").join(AUTOSTART_ENTRY),
            program,
        }
    }

    /// Writes the entry again when it is there, so that it has the name
    /// of the current deployment's product.
    pub(crate) fn rename(&self) -> Result<(), String> {
        if self.is_on() {
            self.set(true)?;
        }
        Ok(())
    }

    /// Takes the entry out, for `archestra uninstall`. `false`: it was not
    /// there.
    pub(crate) fn remove(&self) -> std::io::Result<bool> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }
}

#[cfg(any(target_os = "linux", test))]
impl AtLogin for AutostartEntry {
    fn is_on(&self) -> bool {
        self.path.is_file()
    }

    fn set(&self, on: bool) -> Result<(), String> {
        if !on {
            return self.remove().map(drop).map_err(|error| error.to_string());
        }
        let name = super::brand::Brand::read(&self.home).name;
        let text = super::freedesktop::autostart_entry(&self.program, &name).ok_or_else(|| {
            format!(
                "the path {} has characters that the entry cannot hold",
                self.program.display()
            )
        })?;
        let write = || {
            if std::fs::read(&self.path).is_ok_and(|before| before == text.as_bytes()) {
                return Ok(());
            }
            if let Some(folder) = self.path.parent() {
                std::fs::create_dir_all(folder)?;
            }
            crate::bridge::files::replace_file(&self.path, |temporary| {
                std::fs::write(temporary, &text)
            })
        };
        write().map_err(|error| error.to_string())
    }
}

/// The start at login of this user, for the program in `~/.archestra/bin`
/// when it is there, else the program that runs.
#[cfg(target_os = "linux")]
pub(crate) fn of_this_user(home: &std::path::Path) -> AutostartEntry {
    AutostartEntry::new(home, super::program_to_start(home))
}

/// The label of the LaunchAgent of the tray icon.
#[cfg(any(target_os = "macos", test))]
pub const LAUNCH_AGENT_LABEL: &str = "ai.archestra.tray";

/// The LaunchAgent of the tray icon of `program`, in the home folder
/// `home`.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
pub(crate) struct LaunchAgent {
    path: PathBuf,
    program: PathBuf,
}

#[cfg(any(target_os = "macos", test))]
impl LaunchAgent {
    pub(crate) fn new(home: &std::path::Path, program: PathBuf) -> Self {
        Self {
            path: home
                .join("Library/LaunchAgents")
                .join(format!("{LAUNCH_AGENT_LABEL}.plist")),
            program,
        }
    }

    /// Writes the file again when it is there, so that it names the
    /// program of the app as it is now.
    pub(crate) fn rename(&self) -> Result<(), String> {
        if self.is_on() {
            self.set(true)?;
        }
        Ok(())
    }

    /// Takes the file out, for `archestra uninstall`. `false`: it was not
    /// there. A tray icon that launchd started runs on until it quits.
    pub(crate) fn remove(&self) -> std::io::Result<bool> {
        match std::fs::remove_file(&self.path) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// The text of the file: the tray icon in the process that launchd
    /// starts, in the session of the person at the screen.
    fn text(&self) -> Result<String, String> {
        let program = self
            .program
            .to_str()
            .filter(|text| !text.contains(['\n', '\r', '\0']))
            .ok_or_else(|| {
                format!(
                    "the path {} has characters that the LaunchAgent cannot hold",
                    self.program.display()
                )
            })?;
        let arguments: String = [program, "tray", "--foreground"]
            .iter()
            .map(|argument| {
                format!(
                    "    <string>{}</string>\n",
                    super::launcher::xml_text(argument)
                )
            })
            .collect();
        Ok(format!(
            r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>{LAUNCH_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
{arguments}  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProcessType</key>
  <string>Interactive</string>
</dict>
</plist>
"#
        ))
    }
}

#[cfg(any(target_os = "macos", test))]
impl AtLogin for LaunchAgent {
    fn is_on(&self) -> bool {
        self.path.is_file()
    }

    fn set(&self, on: bool) -> Result<(), String> {
        if !on {
            return self.remove().map(drop).map_err(|error| error.to_string());
        }
        let text = self.text()?;
        let write = || {
            if std::fs::read(&self.path).is_ok_and(|before| before == text.as_bytes()) {
                return Ok(());
            }
            crate::bridge::files::replace_file(&self.path, |temporary| {
                std::fs::write(temporary, &text)
            })
        };
        write().map_err(|error| error.to_string())
    }
}

/// The start at login of this user, for the program of the app in
/// `~/Applications` when it is there, else the one in `~/.archestra/bin`,
/// else the program that runs.
#[cfg(target_os = "macos")]
pub(crate) fn of_this_user(home: &std::path::Path) -> LaunchAgent {
    LaunchAgent::new(home, super::launcher::tray_program(home))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bridge::autostart::MemoryRunKey;

    /// The entry of the start at login is written in the home folder it is
    /// given, next to the one of the MCP bridge, and goes again.
    // The autostart entry is Linux only; it quotes a Windows path.
    #[cfg(not(windows))]
    #[test]
    fn the_autostart_entry_starts_the_tray_icon_and_goes_again() {
        let home = tempfile::tempdir().expect("home");
        let program = home.path().join(".archestra/bin/archestra");
        let login = AutostartEntry::new(home.path(), program.clone());
        assert!(!login.is_on());
        login.set(true).expect("on");
        assert!(login.is_on());
        let path = home.path().join(".config/autostart/archestra-tray.desktop");
        let text = std::fs::read_to_string(&path).expect("the entry");
        assert!(text.contains(&format!("\nExec={} tray --foreground\n", program.display())));
        assert!(text.contains("\nTerminal=false\n"));
        login.set(false).expect("off");
        assert!(!login.is_on());
        login.set(false).expect("off again");
        assert!(!login.remove().expect("remove"));
        login.set(true).expect("on");
        assert!(login.remove().expect("remove"));
        assert!(!path.exists());
    }

    /// The entry has the name of the current deployment's product, and
    /// follows it when the tray icon names its entries again. An entry
    /// that is off stays off.
    #[test]
    fn the_autostart_entry_follows_the_name_of_the_product() {
        use crate::contexts;
        let home = tempfile::tempdir().expect("home");
        let name_the_product = |name: Option<&str>| {
            let mut all = contexts::Contexts::empty();
            let id = all.add("https://acme.example.com", None);
            all.by_id_mut(&id).expect("the context").app_name = name.map(str::to_owned);
            all.current = Some(id);
            contexts::save(home.path(), &all).expect("save");
        };
        let login = AutostartEntry::new(home.path(), PathBuf::from("/bin/archestra"));
        let path = home.path().join(".config/autostart/archestra-tray.desktop");
        name_the_product(Some("Acme AI"));
        login.rename().expect("rename");
        assert!(!path.exists());
        login.set(true).expect("on");
        let text = std::fs::read_to_string(&path).expect("the entry");
        assert!(
            text.contains("\nName=Acme AI\n") && !text.contains("Archestra"),
            "{text}"
        );
        name_the_product(None);
        login.rename().expect("rename");
        let text = std::fs::read_to_string(&path).expect("the entry");
        assert!(text.contains("\nName=Archestra\n"), "{text}");
    }

    /// The LaunchAgent runs the tray icon of the program it names at each
    /// login, in the session at the screen, and goes again.
    #[test]
    fn the_launch_agent_starts_the_tray_icon_and_goes_again() {
        let home = tempfile::tempdir().expect("home");
        let program =
            PathBuf::from("/Users/Some One/Applications/Archestra.app/Contents/MacOS/archestra");
        let login = LaunchAgent::new(home.path(), program);
        assert!(!login.is_on());
        login.rename().expect("rename");
        assert!(!login.is_on(), "a rename makes no file");
        login.set(true).expect("on");
        assert!(login.is_on());
        let path = home
            .path()
            .join("Library/LaunchAgents/ai.archestra.tray.plist");
        let text = std::fs::read_to_string(&path).expect("the file");
        assert!(
            text.contains("<key>Label</key>\n  <string>ai.archestra.tray</string>"),
            "{text}"
        );
        assert!(
            text.contains(
                "  <array>\n    <string>/Users/Some One/Applications/Archestra.app/Contents/MacOS/archestra</string>\n    <string>tray</string>\n    <string>--foreground</string>\n  </array>"
            ),
            "{text}"
        );
        assert!(text.contains("<key>RunAtLoad</key>\n  <true/>"), "{text}");
        assert!(text.contains("<string>Aqua</string>"), "{text}");

        // Another program: the file follows it.
        let moved = LaunchAgent::new(home.path(), PathBuf::from("/a & b/<archestra>"));
        moved.rename().expect("rename");
        let text = std::fs::read_to_string(&path).expect("the file");
        assert!(
            text.contains("<string>/a &amp; b/&lt;archestra&gt;</string>"),
            "{text}"
        );

        login.set(false).expect("off");
        assert!(!login.is_on());
        login.set(false).expect("off again");
        assert!(!login.remove().expect("remove"));
        login.set(true).expect("on");
        assert!(login.remove().expect("remove"));
        assert!(!path.exists());
        assert!(
            LaunchAgent::new(home.path(), PathBuf::from("/a\nb"))
                .set(true)
                .is_err()
        );
    }

    #[test]
    fn the_value_starts_the_tray_icon_of_the_program_and_goes_again() {
        let login = TrayLogin::new(
            MemoryRunKey::default(),
            PathBuf::from(r"C:\Users\Some One\.archestra\bin\archestra.exe"),
        );
        assert!(!login.is_on());
        login.set(true).expect("on");
        assert!(login.is_on());
        assert_eq!(
            login.key().values.get(RUN_VALUE_NAME).map(String::as_str),
            Some(r#""C:\Users\Some One\.archestra\bin\archestra.exe" tray --foreground"#)
        );
        login.set(false).expect("off");
        assert!(!login.is_on());
        // Off twice is no error; the uninstall finds nothing.
        login.set(false).expect("off again");
        assert!(!login.remove().expect("remove"));
    }
}
