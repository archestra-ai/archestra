//! The `archestra://` link type, for the user of this computer: for a link,
//! the OS starts `archestra link --from-os <link>`. The released program
//! files stay as they are; the program writes the entry itself, with no
//! administrator rights.
//!
//! - Windows: the key `HKEY_CURRENT_USER\Software\Classes\archestra`.
//! - Linux: `archestra-link.desktop` in the applications folder of the
//!   user, made the handler of `x-scheme-handler/archestra` with
//!   `xdg-mime` where it is on the `PATH`.
//! - macOS: the app `~/Applications/Archestra.app`, whose `Info.plist`
//!   names the scheme, registered with LaunchServices
//!   ([`crate::tray::launcher::AppBundle`]). macOS gives links to an app,
//!   not to a program: the app takes each link from an Apple event, and
//!   hands it to the tray icon.
//!
//! `archestra connect` writes the entry when it installs the program, and
//! again when the entry is missing or names another file. `archestra
//! uninstall` removes it. A failure is never a failed command: links are a
//! convenience.

use std::io;
use std::path::Path;

/// What a registration did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Registered {
    /// The entry names the program already.
    Unchanged,
    /// The entry is there now.
    Written,
    /// This system gets no entry from the program.
    NotOnThisSystem,
}

/// The words after the program in the entry. `--from-os` says that the OS
/// started the run for a link: the tray icon takes it, or a terminal
/// window of its own stays open at the end. The help does not show it.
pub const LINK_ARGUMENTS: [&str; 2] = ["link", "--from-os"];

/// Makes the OS open `archestra://` links with `program`. The entry has
/// the name of the product of the current context: what a browser shows
/// when it asks whether to open a link.
pub fn register(home: &Path, program: &Path) -> io::Result<Registered> {
    let name = one_line(&crate::tray::product(home));
    #[cfg(windows)]
    {
        windows::register(&windows::SystemRegistry, program, &name)
    }
    #[cfg(target_os = "macos")]
    {
        // The app has the name of the product of the current deployment
        // by itself.
        let _ = name;
        let written = crate::tray::launcher::app_of_this_user(home, program.to_owned()).ensure()?;
        Ok(if written {
            Registered::Written
        } else {
            Registered::Unchanged
        })
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        desktop::register(
            &desktop::data_home(home, std::env::var_os("XDG_DATA_HOME")),
            program,
            &name,
            std::env::var_os("PATH"),
        )
    }
}

/// Gives the entry the name of the product of the current context, when
/// the OS has the entry: the name changed. It does not make an entry.
pub fn rename(home: &Path, program: &Path) -> io::Result<()> {
    #[cfg(windows)]
    let registered = {
        use windows::Registry as _;
        windows::SystemRegistry
            .get(windows::COMMAND_KEY, "")?
            .is_some()
    };
    #[cfg(target_os = "macos")]
    let registered = crate::tray::launcher::app_path(home).is_dir();
    #[cfg(all(unix, not(target_os = "macos")))]
    let registered =
        desktop::path(&desktop::data_home(home, std::env::var_os("XDG_DATA_HOME"))).is_file();
    if registered {
        register(home, program)?;
    }
    Ok(())
}

/// A name in one line, as an entry holds it. "Archestra" for one that
/// leaves nothing.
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
        "" => crate::tray::model::PRODUCT.to_owned(),
        name => name.to_owned(),
    }
}

/// Removes the entry. `false`: there was none.
pub fn unregister(home: &Path) -> io::Result<bool> {
    #[cfg(windows)]
    {
        let _ = home;
        windows::unregister(&windows::SystemRegistry)
    }
    #[cfg(target_os = "macos")]
    {
        crate::tray::launcher::app_of_this_user(home, std::path::PathBuf::new()).unregister()
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        desktop::unregister(&desktop::data_home(home, std::env::var_os("XDG_DATA_HOME")))
    }
}

/// The path of the program as text: the entries hold text.
#[cfg_attr(target_os = "macos", allow(dead_code))]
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

/// One word of `Exec` in a desktop entry (the link type, and the start at
/// login of the tray icon), as the rules of desktop entries have it: a word
/// with a space or another reserved character is in double quotes, where
/// `"`, `` ` ``, `$` and `\` take a backslash. The file's own escape
/// doubles each backslash again, and `%` is `%%`.
#[cfg_attr(not(any(target_os = "linux", test)), allow(dead_code))]
pub(crate) fn exec_word(word: &str) -> String {
    let word = word.replace('%', "%%");
    let reserved = |c: char| " \t\"'\\><~|&;$*?#()`".contains(c);
    if !word.is_empty() && !word.contains(reserved) {
        return word;
    }
    let mut quoted = String::from("\"");
    for c in word.chars() {
        match c {
            '"' | '`' | '$' => {
                quoted.push_str("\\\\");
                quoted.push(c);
            }
            '\\' => quoted.push_str("\\\\\\\\"),
            _ => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted
}

/// Linux: a desktop entry that is the handler of the scheme.
#[cfg(all(unix, not(target_os = "macos")))]
pub(crate) mod desktop {
    use std::ffi::OsString;
    use std::fs;
    use std::io;
    use std::path::{Path, PathBuf};

    use super::{LINK_ARGUMENTS, Registered, exec_word, program_text};
    use crate::connect::command::{CommandEnv, CommandRunner, SystemRunner, find_program};

    /// The name of the file, which `xdg-mime` takes.
    pub(crate) const FILE: &str = "archestra-link.desktop";
    const MIME_TYPE: &str = "x-scheme-handler/archestra";

    /// `XDG_DATA_HOME` when it is an absolute path, else
    /// `~/.local/share`.
    pub(crate) fn data_home(home: &Path, variable: Option<OsString>) -> PathBuf {
        variable
            .map(PathBuf::from)
            .filter(|folder| folder.is_absolute())
            .unwrap_or_else(|| home.join(".local").join("share"))
    }

    pub(crate) fn path(data_home: &Path) -> PathBuf {
        data_home.join("applications").join(FILE)
    }

    /// The text of the file. It runs with no terminal: the run gives the
    /// link to the tray icon, or asks in the dialogs of the desktop
    /// ([`crate::tray::follow_without_terminal`]). It is not shown in the
    /// menus.
    pub(crate) fn text(program: &Path, name: &str) -> io::Result<String> {
        // A `\` is written twice in a value of an entry.
        let name = name.replace('\\', "\\\\");
        Ok(format!(
            "[Desktop Entry]\n\
             Type=Application\n\
             Name={name}\n\
             Comment=Opens archestra:// links of {name} pages\n\
             Exec={} {} %u\n\
             Terminal=false\n\
             NoDisplay=true\n\
             MimeType={MIME_TYPE};\n",
            exec_word(program_text(program)?),
            LINK_ARGUMENTS.join(" ")
        ))
    }

    /// Writes the file when it is missing or names another program, then
    /// makes it the handler with `xdg-mime` when that is on `path`. Without
    /// `xdg-mime` the file alone stays: many desktops read it.
    pub(crate) fn register(
        data_home: &Path,
        program: &Path,
        name: &str,
        path: Option<OsString>,
    ) -> io::Result<Registered> {
        let file = self::path(data_home);
        let text = text(program, name)?;
        if fs::read_to_string(&file).is_ok_and(|before| before == text) {
            return Ok(Registered::Unchanged);
        }
        if let Some(folder) = file.parent() {
            fs::create_dir_all(folder)?;
        }
        fs::write(&file, text)?;
        let env = CommandEnv {
            path,
            ..CommandEnv::default()
        };
        if let Some(xdg_mime) = find_program("xdg-mime", &env) {
            let arguments = ["default", FILE, MIME_TYPE].map(str::to_owned);
            match SystemRunner.run(&xdg_mime, &arguments, &env) {
                Ok(output) if output.success => {}
                Ok(output) => tracing::debug!(output = output.output, "xdg-mime failed"),
                Err(error) => tracing::debug!(%error, "xdg-mime did not run"),
            }
        }
        Ok(Registered::Written)
    }

    pub(crate) fn unregister(data_home: &Path) -> io::Result<bool> {
        match fs::remove_file(path(data_home)) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    #[cfg(test)]
    mod tests {
        use std::os::unix::fs::PermissionsExt;

        use super::*;

        /// A stand-in `xdg-mime` that notes its arguments, alone on a
        /// scratch `PATH`.
        fn fake_xdg_mime(folder: &Path) -> (OsString, PathBuf) {
            let bin = folder.join("bin");
            fs::create_dir_all(&bin).expect("bin");
            let calls = folder.join("xdg-mime-calls");
            let script = bin.join("xdg-mime");
            fs::write(
                &script,
                format!("#!/bin/sh\necho \"$*\" >> '{}'\n", calls.display()),
            )
            .expect("script");
            fs::set_permissions(&script, fs::Permissions::from_mode(0o755)).expect("mode");
            (bin.into_os_string(), calls)
        }

        #[test]
        fn the_desktop_file_names_the_program_and_xdg_mime_is_called_once() {
            let folder = tempfile::tempdir().expect("folder");
            let home = folder.path().join("home");
            let data_home = data_home(&home, None);
            assert_eq!(data_home, home.join(".local/share"));
            let (path, calls) = fake_xdg_mime(folder.path());
            let program = Path::new("/home/someone/.archestra/bin/archestra");

            assert_eq!(
                register(&data_home, program, "Archestra", Some(path.clone())).expect("register"),
                Registered::Written
            );
            assert_eq!(
                fs::read_to_string(self::path(&data_home)).expect("file"),
                "[Desktop Entry]\n\
                 Type=Application\n\
                 Name=Archestra\n\
                 Comment=Opens archestra:// links of Archestra pages\n\
                 Exec=/home/someone/.archestra/bin/archestra link --from-os %u\n\
                 Terminal=false\n\
                 NoDisplay=true\n\
                 MimeType=x-scheme-handler/archestra;\n"
            );
            // A second run changes nothing, and calls nothing.
            assert_eq!(
                register(&data_home, program, "Archestra", Some(path.clone())).expect("again"),
                Registered::Unchanged
            );
            assert_eq!(
                fs::read_to_string(&calls).expect("calls"),
                "default archestra-link.desktop x-scheme-handler/archestra\n"
            );
            // Another program: the entry follows it.
            let other = Path::new("/home/someone/Downloads/archestra");
            assert_eq!(
                register(&data_home, other, "Archestra", Some(path)).expect("other"),
                Registered::Written
            );
            assert!(
                fs::read_to_string(self::path(&data_home))
                    .expect("file")
                    .contains("Exec=/home/someone/Downloads/archestra link")
            );

            assert!(unregister(&data_home).expect("unregister"));
            assert!(!self::path(&data_home).exists());
            assert!(!unregister(&data_home).expect("again"));
        }

        #[test]
        fn xdg_data_home_and_no_xdg_mime() {
            let folder = tempfile::tempdir().expect("folder");
            let data = folder.path().join("data");
            assert_eq!(
                data_home(folder.path(), Some(data.clone().into_os_string())),
                data
            );
            // A relative folder is not one.
            assert_eq!(
                data_home(folder.path(), Some("relative".into())),
                folder.path().join(".local/share")
            );
            let empty = folder.path().join("empty");
            fs::create_dir_all(&empty).expect("empty");
            assert_eq!(
                register(
                    &data,
                    Path::new("/opt/archestra"),
                    "Archestra",
                    Some(empty.into_os_string())
                )
                .expect("register"),
                Registered::Written
            );
            assert!(self::path(&data).is_file());
        }

        #[test]
        fn the_desktop_file_has_the_name_of_the_product() {
            let text = text(Path::new("/opt/archestra"), "Acme AI").expect("text");
            assert!(text.contains("\nName=Acme AI\n"), "{text}");
            assert!(
                text.contains("\nComment=Opens archestra:// links of Acme AI pages\n"),
                "{text}"
            );
            assert!(!text.contains("Archestra"), "{text}");
        }

        #[test]
        fn a_path_with_spaces_is_quoted_for_the_desktop_entry() {
            assert_eq!(exec_word("/opt/archestra"), "/opt/archestra");
            assert_eq!(
                exec_word("/home/a b/My $tuff/50%/archestra"),
                "\"/home/a b/My \\\\$tuff/50%%/archestra\""
            );
            assert_eq!(exec_word(r"/a\b"), "\"/a\\\\\\\\b\"");
            assert!(text(Path::new("/a\nb"), "Archestra").is_err());
        }
    }
}

/// Windows: the key of the scheme in the classes of the user.
#[cfg(any(windows, test))]
pub(crate) mod windows {
    use std::io;
    use std::path::Path;

    use super::{LINK_ARGUMENTS, Registered, program_text};

    pub(crate) const KEY: &str = r"Software\Classes\archestra";
    pub(crate) const ICON_KEY: &str = r"Software\Classes\archestra\DefaultIcon";
    pub(crate) const COMMAND_KEY: &str = r"Software\Classes\archestra\shell\open\command";
    /// Where Windows reads the name of the program that opens the link. A
    /// browser asks "Open Archestra?" with it. Without it Windows takes the
    /// name from the program file and keeps the first one it read for a
    /// path, also after the file changed: a prompt then says
    /// "Open archestra.exe?".
    pub(crate) const OPEN_KEY: &str = r"Software\Classes\archestra\shell\open";
    /// The same name for the program by its file name, where Windows looks
    /// for the name of a program too: the value on the key itself is the
    /// documented place, the one under `shell\open` is what a link asks for.
    pub(crate) const APP_KEY: &str = r"Software\Classes\Applications\archestra.exe";
    pub(crate) const APP_OPEN_KEY: &str = r"Software\Classes\Applications\archestra.exe\shell\open";
    const NAME: &str = "FriendlyAppName";

    /// The text values of keys under `HKEY_CURRENT_USER`. A name of `""` is
    /// the default value of the key. [`SystemRegistry`] is the real one; a
    /// test gives a recorder.
    pub(crate) trait Registry {
        /// `None`: no such key or value.
        fn get(&self, key: &str, name: &str) -> io::Result<Option<String>>;
        /// Writes a text value, and makes the key when it is missing.
        fn set(&self, key: &str, name: &str, value: &str) -> io::Result<()>;
        /// Deletes the key with all under it. `false`: there was none.
        fn delete_tree(&self, key: &str) -> io::Result<bool>;
    }

    /// The values of the entry. `DefaultIcon` is the first icon of the
    /// program, so the link type shows the logo. `NoOpenWith` keeps the
    /// program out of the "Open with" lists of files: it opens none.
    fn values(program: &Path, name: &str) -> io::Result<[(&'static str, &'static str, String); 8]> {
        let program = program_text(program)?;
        let command = format!("\"{program}\" {} \"%1\"", LINK_ARGUMENTS.join(" "));
        Ok([
            (KEY, "", format!("URL:{name}")),
            (KEY, "URL Protocol", String::new()),
            (ICON_KEY, "", format!("{program},0")),
            (COMMAND_KEY, "", command),
            (OPEN_KEY, NAME, name.to_owned()),
            (APP_KEY, "NoOpenWith", String::new()),
            (APP_KEY, NAME, name.to_owned()),
            (APP_OPEN_KEY, NAME, name.to_owned()),
        ])
    }

    /// Writes the values when one of them is not as it should be.
    pub(crate) fn register(
        registry: &dyn Registry,
        program: &Path,
        name: &str,
    ) -> io::Result<Registered> {
        let values = values(program, name)?;
        let mut same = true;
        for (key, name, value) in &values {
            if registry.get(key, name)?.as_deref() != Some(value.as_str()) {
                same = false;
                break;
            }
        }
        if same {
            return Ok(Registered::Unchanged);
        }
        for (key, name, value) in &values {
            registry.set(key, name, value)?;
        }
        Ok(Registered::Written)
    }

    pub(crate) fn unregister(registry: &dyn Registry) -> io::Result<bool> {
        let name = registry.delete_tree(APP_KEY)?;
        Ok(registry.delete_tree(KEY)? || name)
    }

    /// The registry of the user who runs the program.
    #[cfg(windows)]
    pub(crate) struct SystemRegistry;

    #[cfg(windows)]
    impl Registry for SystemRegistry {
        fn get(&self, key: &str, name: &str) -> io::Result<Option<String>> {
            use windows_sys::Win32::System::Registry::RRF_RT_REG_SZ;

            Ok(
                crate::bridge::win32::registry_text(key, name, RRF_RT_REG_SZ)?
                    .map(|(text, _)| text),
            )
        }

        fn set(&self, key: &str, name: &str, value: &str) -> io::Result<()> {
            use windows_sys::Win32::System::Registry::REG_SZ;

            crate::bridge::win32::set_registry_value(key, name, REG_SZ, value)
        }

        fn delete_tree(&self, key: &str) -> io::Result<bool> {
            crate::bridge::win32::delete_registry_tree(key)
        }
    }

    #[cfg(test)]
    mod tests {
        use std::cell::RefCell;
        use std::collections::BTreeMap;

        use super::*;

        /// The registry of a test: keys and values in memory, and each write.
        #[derive(Default)]
        struct Recorder {
            values: RefCell<BTreeMap<(String, String), String>>,
            writes: RefCell<u32>,
        }

        impl Registry for Recorder {
            fn get(&self, key: &str, name: &str) -> io::Result<Option<String>> {
                Ok(self
                    .values
                    .borrow()
                    .get(&(key.to_owned(), name.to_owned()))
                    .cloned())
            }

            fn set(&self, key: &str, name: &str, value: &str) -> io::Result<()> {
                *self.writes.borrow_mut() += 1;
                self.values
                    .borrow_mut()
                    .insert((key.to_owned(), name.to_owned()), value.to_owned());
                Ok(())
            }

            fn delete_tree(&self, key: &str) -> io::Result<bool> {
                let mut values = self.values.borrow_mut();
                let before = values.len();
                values.retain(|(given, _), _| {
                    given != key && !given.starts_with(&format!("{key}\\"))
                });
                Ok(values.len() != before)
            }
        }

        #[test]
        fn the_values_with_the_path_in_quotes_the_icon_and_the_name() {
            let registry = Recorder::default();
            let program = Path::new(r"C:\Users\Some One\.archestra\bin\archestra.exe");
            assert_eq!(
                register(&registry, program, "Archestra").expect("register"),
                Registered::Written
            );
            let values: Vec<(String, String, String)> = registry
                .values
                .borrow()
                .iter()
                .map(|((key, name), value)| (key.clone(), name.clone(), value.clone()))
                .collect();
            assert_eq!(
                values,
                [
                    (
                        APP_KEY.to_owned(),
                        "FriendlyAppName".to_owned(),
                        "Archestra".to_owned()
                    ),
                    (APP_KEY.to_owned(), "NoOpenWith".to_owned(), String::new()),
                    (
                        APP_OPEN_KEY.to_owned(),
                        "FriendlyAppName".to_owned(),
                        "Archestra".to_owned()
                    ),
                    (KEY.to_owned(), String::new(), "URL:Archestra".to_owned()),
                    (KEY.to_owned(), "URL Protocol".to_owned(), String::new()),
                    (
                        ICON_KEY.to_owned(),
                        String::new(),
                        r"C:\Users\Some One\.archestra\bin\archestra.exe,0".to_owned()
                    ),
                    (
                        OPEN_KEY.to_owned(),
                        "FriendlyAppName".to_owned(),
                        "Archestra".to_owned()
                    ),
                    (
                        COMMAND_KEY.to_owned(),
                        String::new(),
                        r#""C:\Users\Some One\.archestra\bin\archestra.exe" link --from-os "%1""#
                            .to_owned()
                    ),
                ]
            );
            // A second run changes nothing.
            assert_eq!(
                register(&registry, program, "Archestra").expect("again"),
                Registered::Unchanged
            );
            assert_eq!(*registry.writes.borrow(), 8);
            // Another program: the entry follows it.
            let other = Path::new(r"C:\Users\Some One\Downloads\archestra.exe");
            assert_eq!(
                register(&registry, other, "Archestra").expect("other"),
                Registered::Written
            );

            // The uninstall removes both keys with all under them.
            registry
                .set(r"Software\Classes\archestra-other", "", "kept")
                .expect("other key");
            assert!(unregister(&registry).expect("unregister"));
            assert_eq!(registry.values.borrow().len(), 1);
            assert!(!unregister(&registry).expect("again"));
        }

        #[test]
        fn an_entry_from_before_the_name_gets_it() {
            let registry = Recorder::default();
            let program = Path::new(r"C:\Users\Some One\.archestra\bin\archestra.exe");
            for (key, name, value) in values(program, "Archestra").expect("values") {
                if name != NAME {
                    registry.set(key, name, &value).expect("before");
                }
            }
            assert_eq!(
                register(&registry, program, "Archestra").expect("register"),
                Registered::Written
            );
            for key in [OPEN_KEY, APP_OPEN_KEY] {
                assert_eq!(
                    registry.get(key, NAME).expect("name").as_deref(),
                    Some("Archestra")
                );
            }
        }

        /// The name that Windows shows when a browser asks to open a link
        /// is the name of the product, and follows it.
        #[test]
        fn the_entry_has_the_name_of_the_product() {
            let registry = Recorder::default();
            let program = Path::new(r"C:\Users\Some One\.archestra\bin\archestra.exe");
            assert_eq!(
                register(&registry, program, "Archestra").expect("register"),
                Registered::Written
            );
            assert_eq!(
                register(&registry, program, "Acme AI").expect("the name changed"),
                Registered::Written
            );
            for key in [OPEN_KEY, APP_KEY, APP_OPEN_KEY] {
                assert_eq!(
                    registry.get(key, NAME).expect("name").as_deref(),
                    Some("Acme AI"),
                    "{key}"
                );
            }
            assert_eq!(
                registry.get(KEY, "").expect("the type").as_deref(),
                Some("URL:Acme AI")
            );
            assert_eq!(
                register(&registry, program, "Acme AI").expect("again"),
                Registered::Unchanged
            );
        }

        #[test]
        fn an_entry_from_before_the_icon_gets_it() {
            let registry = Recorder::default();
            let program = Path::new(r"C:\Users\Some One\.archestra\bin\archestra.exe");
            for (key, name, value) in values(program, "Archestra").expect("values") {
                if key != ICON_KEY {
                    registry.set(key, name, &value).expect("before");
                }
            }
            assert_eq!(
                register(&registry, program, "Archestra").expect("register"),
                Registered::Written
            );
            assert_eq!(
                registry.get(ICON_KEY, "").expect("icon").as_deref(),
                Some(r"C:\Users\Some One\.archestra\bin\archestra.exe,0")
            );
        }
    }
}
