//! The refresh token of a CLI grant, in the credential store of the system:
//! the Keychain on macOS, the Credential Manager on Windows and the Secret
//! Service on Linux, each under the service `ai.archestra.cli` and the
//! origin of the deployment as the account. Where the system store does not
//! serve, the grant's own file of mode 0600 keeps it ([`Store::File`]):
//!
//! - A Linux with no Secret Service (WSL, SSH, a server with no desktop).
//! - On macOS, a program that no team signed: a plain `cargo build`, a
//!   test, a CI runner. The Keychain knows such a program by the bytes of
//!   one build, so it would ask the person again after each build, or find
//!   no keychain under the home folder of a test. It never calls the
//!   Keychain.
//! - A computer where `ARCHESTRA_CLI_CREDENTIAL_STORE=file`.
//!
//! A macOS dev build signed with an Apple Development certificate is a
//! variant of its own, with its own folder and Keychain service
//! ([`crate::variant`]). A build that no team signed shares the release's
//! folder: to it a sign-in that the release kept in the Keychain does not
//! exist, so it never reads, revokes or removes one. The Credential
//! Manager and the Secret Service know no program, so on Windows and Linux
//! every build is the release's.

use thiserror::Error;

/// The service name of the items of the release, on every system.
pub const SERVICE: &str = "ai.archestra.cli";

/// Who signed this program. On macOS the Keychain keeps a program's items
/// in the partition of its team. On Windows and Linux every program is
/// [`Signer::Release`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Signer {
    /// The release, signed with a Developer ID: the service
    /// `ai.archestra.cli`.
    Release,
    /// A local build signed with an Apple Development certificate: the dev
    /// variant ([`crate::variant`]), with the service `ai.archestra.cli.dev`.
    Developer,
    /// A local build that no team signed: never the Keychain.
    Nobody,
}

impl Signer {
    /// The service of its items in the system store.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn service(self) -> &'static str {
        match self {
            Self::Developer => "ai.archestra.cli.dev",
            Self::Release | Self::Nobody => SERVICE,
        }
    }
}

/// Who signed this program ([`Signer`]).
pub fn signer() -> Signer {
    os::signer()
}

/// Where a refresh token is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Store {
    /// The credential store of the system.
    System,
    /// The grant's file in `~/.archestra/grants`, mode 0600.
    File,
}

impl Store {
    /// The name a person reads.
    /// Where the sign-in is kept, as a sentence names it.
    pub fn label(self) -> String {
        match self {
            Self::System => format!("the {SYSTEM_LABEL}"),
            Self::File => "a file only you can read".to_owned(),
        }
    }
}

#[derive(Debug, Error)]
#[error("the {SYSTEM_LABEL} did not answer: {0}")]
pub struct SecretError(pub String);

/// Settles [`signer`] at the start of the process, while the program on
/// disk is still the one that runs: an update that replaces it later would
/// fail the check of the signature.
pub fn settle() {
    let _ = os::signer();
    let _ = crate::variant::is_dev();
}

/// Why `new` may not take the place of `installed`, the program of this
/// program's variant ([`crate::variant`]), on macOS: a dev build signed with
/// an Apple Development certificate has its own folder, and a program that
/// is not the release never replaces the release, so that a Mac linked to a
/// local Archestra keeps its release. Install and update refuse with it.
pub fn refusal_to_install(
    installed: &std::path::Path,
    new: &std::path::Path,
) -> Option<&'static str> {
    let new_signer = os::signer_of(new);
    let new_is_dev = new_signer == Signer::Developer;
    if new_is_dev && !crate::variant::is_dev() {
        return Some(
            "this program is a dev build signed with an Apple Development certificate: it installs in ~/.archestra-dev with its own install command, not in place of this one",
        );
    }
    if !new_is_dev && crate::variant::is_dev() {
        return Some(
            "this program is not a dev build signed with an Apple Development certificate, so it does not take the place of the one in ~/.archestra-dev",
        );
    }
    if installed.is_file()
        && os::signer_of(installed) == Signer::Release
        && new_signer != Signer::Release
    {
        return Some(
            "the release of Archestra is installed and this program is not a release, so the release stays: sign dev builds with an Apple Development certificate to install them next to it (platform/desktop/README.md)",
        );
    }
    None
}

/// Whether this program calls the system store: every one but a macOS build
/// that no team signed.
pub fn used_by_this_program() -> bool {
    signer() != Signer::Nobody
}

/// The store this computer uses for a new sign-in.
pub fn preferred() -> Store {
    if cfg!(test)
        || std::env::var("ARCHESTRA_CLI_CREDENTIAL_STORE").is_ok_and(|value| value == "file")
    {
        return Store::File;
    }
    if used_by_this_program() && os::available() {
        Store::System
    } else {
        Store::File
    }
}

/// The secret of `account` in the system store. `None`: there is none, or
/// this program does not use the system store.
pub fn read(account: &str) -> Result<Option<String>, SecretError> {
    if !used_by_this_program() {
        return Ok(None);
    }
    os::read(account)
}

/// Keeps `secret` for `account` in the system store, in place of the one
/// before.
pub fn write(account: &str, secret: &str) -> Result<(), SecretError> {
    if !used_by_this_program() {
        return Err(SecretError(
            "this program keeps the sign-in in a file".to_owned(),
        ));
    }
    os::write(account, secret)
}

/// Removes the secret of `account` from the system store. One that is not
/// there is removed already, and so is every one of a program that does not
/// use the system store.
pub fn delete(account: &str) -> Result<(), SecretError> {
    if !used_by_this_program() {
        return Ok(());
    }
    os::delete(account)
}

#[cfg(target_os = "macos")]
const SYSTEM_LABEL: &str = "macOS Keychain";
#[cfg(windows)]
const SYSTEM_LABEL: &str = "Windows Credential Manager";
#[cfg(not(any(target_os = "macos", windows)))]
const SYSTEM_LABEL: &str = "Secret Service of the desktop";

#[cfg(target_os = "macos")]
mod os {
    use std::path::PathBuf;
    use std::sync::OnceLock;

    use core_foundation::url::CFURL;
    use security_framework::os::macos::code_signing::{
        Flags, SecCode, SecRequirement, SecStaticCode,
    };
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };

    use super::{SecretError, Signer};

    /// `errSecItemNotFound`.
    const NOT_FOUND: i32 = -25300;
    /// Signed with a certificate that Apple issued to a team. An ad-hoc or
    /// self-signed signature has no team.
    pub(super) const TEAM: &str = "anchor apple generic";
    /// The release: a Developer ID Application certificate. Not pinned to
    /// the release's team or identifier, which are settings of its signing
    /// job: a value there that the program did not know would make every
    /// release a dev build, with no sign-in. A Developer ID is for programs
    /// that are given out, so a local build has none.
    pub(super) const RELEASE: &str =
        "anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists";

    pub fn available() -> bool {
        true
    }

    /// The Keychain lets a program read an item without asking only from
    /// the partition that the item was kept in: `teamid:<team>` for a
    /// program signed by a team, the same after each build and update;
    /// `cdhash:<hash>` for any other, the bytes of that one build.
    pub fn signer() -> Signer {
        static SIGNER: OnceLock<Signer> = OnceLock::new();
        *SIGNER.get_or_init(|| {
            let own = SecCode::for_self(Flags::NONE)
                .map(|code| judge(|requirement| code.check_validity(Flags::NONE, requirement)))
                .unwrap_or(Signer::Nobody);
            if own != Signer::Nobody {
                return own;
            }
            program_of_the_app()
                .and_then(|program| CFURL::from_path(&program, false))
                .and_then(|url| SecStaticCode::from_path(&url, Flags::NONE).ok())
                .map_or(Signer::Nobody, |code| {
                    judge(|requirement| code.check_validity(Flags::NONE, requirement))
                })
        })
    }

    /// The signer that a check of the signature against a requirement
    /// finds: no team first, the common case of a local build, with one
    /// check.
    fn judge(check: impl Fn(&SecRequirement) -> security_framework::base::Result<()>) -> Signer {
        let meets = |text: &str| {
            text.parse::<SecRequirement>()
                .is_ok_and(|requirement| check(&requirement).is_ok())
        };
        if !meets(TEAM) {
            Signer::Nobody
        } else if meets(RELEASE) {
            Signer::Release
        } else {
            Signer::Developer
        }
    }

    /// Who signed the program file at `path`.
    pub fn signer_of(path: &std::path::Path) -> Signer {
        CFURL::from_path(path, false)
            .and_then(|url| SecStaticCode::from_path(&url, Flags::NONE).ok())
            .map_or(Signer::Nobody, |code| {
                judge(|requirement| code.check_validity(Flags::NONE, requirement))
            })
    }

    /// The tray icon runs as the app in `~/Applications`, which the program
    /// writes from the installed program of its variant and signs ad hoc
    /// (`tray::launcher`): it is that program's, so when the app that runs
    /// is not signed by a team, the installed program's signature counts.
    /// The app of the release on its disk image is signed itself.
    fn program_of_the_app() -> Option<PathBuf> {
        // Not through `layout` or `variant`, which ask who signed this
        // program: the name of the app says the variant.
        let running = std::env::current_exe().ok()?;
        let app = crate::tray::launcher::app_of_program(&running)?;
        let names = if app.file_name()? == crate::variant::DEV.app {
            crate::variant::DEV
        } else {
            crate::variant::RELEASE
        };
        let program = std::env::home_dir()?
            .join(names.folder)
            .join("bin")
            .join("archestra");
        program.is_file().then_some(program)
    }

    fn service() -> &'static str {
        super::signer().service()
    }

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        match get_generic_password(service(), account) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| SecretError("the item is not text".to_owned())),
            Err(error) if error.code() == NOT_FOUND => Ok(None),
            Err(error) => Err(SecretError(error.to_string())),
        }
    }

    pub fn write(account: &str, secret: &str) -> Result<(), SecretError> {
        set_generic_password(service(), account, secret.as_bytes())
            .map_err(|error| SecretError(error.to_string()))
    }

    pub fn delete(account: &str) -> Result<(), SecretError> {
        match delete_generic_password(service(), account) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == NOT_FOUND => Ok(()),
            Err(error) => Err(SecretError(error.to_string())),
        }
    }
}

#[cfg(windows)]
mod os {
    use std::ptr;

    use windows_sys::Win32::Foundation::{ERROR_NOT_FOUND, GetLastError};
    use windows_sys::Win32::Security::Credentials::{
        CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree,
        CredReadW, CredWriteW,
    };

    use super::{SERVICE, SecretError};

    pub fn available() -> bool {
        true
    }

    /// The Credential Manager gives every program of the user its items.
    pub fn signer() -> super::Signer {
        super::Signer::Release
    }

    /// No code signature decides a variant here.
    pub fn signer_of(_: &std::path::Path) -> super::Signer {
        super::Signer::Release
    }

    /// `ai.archestra.cli:<origin>`, as UTF-16 with its end.
    fn target(account: &str) -> Vec<u16> {
        format!("{SERVICE}:{account}")
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect()
    }

    fn last_error(what: &str) -> SecretError {
        // SAFETY: reads the error of this thread.
        let code = unsafe { GetLastError() };
        SecretError(format!("{what} failed with error {code}"))
    }

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        let target = target(account);
        let mut found: *mut CREDENTIALW = ptr::null_mut();
        // SAFETY: `target` ends with 0, and `found` is freed below.
        let read = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut found) };
        if read == 0 {
            // SAFETY: reads the error of this thread.
            if unsafe { GetLastError() } == ERROR_NOT_FOUND {
                return Ok(None);
            }
            return Err(last_error("CredReadW"));
        }
        // SAFETY: CredReadW gave a credential whose blob has this size.
        let bytes = unsafe {
            let credential = &*found;
            std::slice::from_raw_parts(
                credential.CredentialBlob,
                credential.CredentialBlobSize as usize,
            )
            .to_vec()
        };
        // SAFETY: frees what CredReadW gave.
        unsafe { CredFree(found.cast()) };
        String::from_utf8(bytes)
            .map(Some)
            .map_err(|_| SecretError("the credential is not text".to_owned()))
    }

    pub fn write(account: &str, secret: &str) -> Result<(), SecretError> {
        let mut target = target(account);
        let mut user: Vec<u16> = account.encode_utf16().chain(std::iter::once(0)).collect();
        let mut blob = secret.as_bytes().to_vec();
        // SAFETY: an all-zero CREDENTIALW is valid: no pointers, no sizes.
        let mut credential: CREDENTIALW = unsafe { std::mem::zeroed() };
        credential.Type = CRED_TYPE_GENERIC;
        credential.TargetName = target.as_mut_ptr();
        credential.UserName = user.as_mut_ptr();
        credential.CredentialBlob = blob.as_mut_ptr();
        credential.CredentialBlobSize = blob.len() as u32;
        credential.Persist = CRED_PERSIST_LOCAL_MACHINE;
        // SAFETY: every pointer lives until the call returns.
        if unsafe { CredWriteW(&credential, 0) } == 0 {
            return Err(last_error("CredWriteW"));
        }
        Ok(())
    }

    pub fn delete(account: &str) -> Result<(), SecretError> {
        let target = target(account);
        // SAFETY: `target` ends with 0.
        if unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) } == 0 {
            // SAFETY: reads the error of this thread.
            if unsafe { GetLastError() } == ERROR_NOT_FOUND {
                return Ok(());
            }
            return Err(last_error("CredDeleteW"));
        }
        Ok(())
    }
}

#[cfg(target_os = "linux")]
mod os {
    //! The Secret Service (`org.freedesktop.secrets`) over the session bus,
    //! with the `plain` algorithm: the bus is the user's own. Each call runs
    //! on a runtime of its own, on a thread of its own, so a caller on a
    //! runtime can call it.

    use std::collections::HashMap;
    use std::future::Future;
    use std::pin::Pin;
    use std::time::Duration;

    use zbus::export::futures_core::Stream;
    use zbus::{
        Connection, MatchRule, MessageStream, ObjectPath, OwnedObjectPath, OwnedVariant, Variant,
    };

    use super::{SERVICE, SecretError};

    const SECRETS: &str = "org.freedesktop.secrets";
    const SECRETS_PATH: &str = "/org/freedesktop/secrets";
    const SERVICE_IFACE: &str = "org.freedesktop.Secret.Service";
    const COLLECTION_IFACE: &str = "org.freedesktop.Secret.Collection";
    const ITEM_IFACE: &str = "org.freedesktop.Secret.Item";
    const PROMPT_IFACE: &str = "org.freedesktop.Secret.Prompt";
    const DEFAULT_COLLECTION: &str = "/org/freedesktop/secrets/aliases/default";
    /// A call that needs no person.
    const CALL_WAIT: Duration = Duration::from_secs(5);
    /// A call that may ask the person to unlock the keyring.
    const PROMPT_WAIT: Duration = Duration::from_secs(120);

    /// `(session, parameters, value, content type)`.
    type Secret = (OwnedObjectPath, Vec<u8>, Vec<u8>, String);

    /// The Secret Service gives every program of the user its items.
    pub fn signer() -> super::Signer {
        super::Signer::Release
    }

    /// No code signature decides a variant here.
    pub fn signer_of(_: &std::path::Path) -> super::Signer {
        super::Signer::Release
    }

    pub fn available() -> bool {
        on_own_runtime(CALL_WAIT, async {
            let conn = Connection::session().await?;
            let owned: bool = conn
                .call_method(
                    Some("org.freedesktop.DBus"),
                    "/org/freedesktop/DBus",
                    Some("org.freedesktop.DBus"),
                    "NameHasOwner",
                    &(SECRETS,),
                )
                .await?
                .body()
                .deserialize()?;
            if owned {
                return Ok(true);
            }
            // A service that starts on demand.
            let activatable: Vec<String> = conn
                .call_method(
                    Some("org.freedesktop.DBus"),
                    "/org/freedesktop/DBus",
                    Some("org.freedesktop.DBus"),
                    "ListActivatableNames",
                    &(),
                )
                .await?
                .body()
                .deserialize()?;
            Ok(activatable.iter().any(|name| name == SECRETS))
        })
        .unwrap_or(false)
    }

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        let account = account.to_owned();
        on_own_runtime(PROMPT_WAIT, async move {
            let conn = Connection::session().await?;
            let session = open_session(&conn).await?;
            let Some(item) = find(&conn, &account).await? else {
                return Ok(None);
            };
            let secrets: HashMap<OwnedObjectPath, Secret> = conn
                .call_method(
                    Some(SECRETS),
                    SECRETS_PATH,
                    Some(SERVICE_IFACE),
                    "GetSecrets",
                    &(vec![item], &session),
                )
                .await?
                .body()
                .deserialize()?;
            Ok(secrets
                .into_values()
                .next()
                .and_then(|(_, _, value, _)| String::from_utf8(value).ok()))
        })
        .map_err(SecretError)
    }

    pub fn write(account: &str, secret: &str) -> Result<(), SecretError> {
        let (account, secret) = (account.to_owned(), secret.to_owned());
        on_own_runtime(PROMPT_WAIT, async move {
            let conn = Connection::session().await?;
            let session = open_session(&conn).await?;
            let mut properties: HashMap<&str, Variant<'_>> = HashMap::new();
            properties.insert(
                "org.freedesktop.Secret.Item.Label",
                Variant::from(format!("archestra: {account}")),
            );
            properties.insert(
                "org.freedesktop.Secret.Item.Attributes",
                Variant::from(attributes(&account)),
            );
            let value: Secret = (
                session,
                Vec::new(),
                secret.into_bytes(),
                "text/plain".to_owned(),
            );
            let (_, prompt): (OwnedObjectPath, OwnedObjectPath) = conn
                .call_method(
                    Some(SECRETS),
                    DEFAULT_COLLECTION,
                    Some(COLLECTION_IFACE),
                    "CreateItem",
                    &(properties, value, true),
                )
                .await?
                .body()
                .deserialize()?;
            run_prompt(&conn, &prompt).await
        })
        .map_err(SecretError)
    }

    pub fn delete(account: &str) -> Result<(), SecretError> {
        let account = account.to_owned();
        on_own_runtime(PROMPT_WAIT, async move {
            let conn = Connection::session().await?;
            let Some(item) = find(&conn, &account).await? else {
                return Ok(());
            };
            let prompt: OwnedObjectPath = conn
                .call_method(
                    Some(SECRETS),
                    item.as_str(),
                    Some(ITEM_IFACE),
                    "Delete",
                    &(),
                )
                .await?
                .body()
                .deserialize()?;
            run_prompt(&conn, &prompt).await
        })
        .map_err(SecretError)
    }

    fn attributes(account: &str) -> HashMap<String, String> {
        HashMap::from([
            ("service".to_owned(), SERVICE.to_owned()),
            ("account".to_owned(), account.to_owned()),
        ])
    }

    async fn open_session(conn: &Connection) -> zbus::Result<OwnedObjectPath> {
        let (_, session): (OwnedVariant, OwnedObjectPath) = conn
            .call_method(
                Some(SECRETS),
                SECRETS_PATH,
                Some(SERVICE_IFACE),
                "OpenSession",
                &("plain", Variant::from("")),
            )
            .await?
            .body()
            .deserialize()?;
        Ok(session)
    }

    /// The item of `account`, unlocked.
    async fn find(conn: &Connection, account: &str) -> zbus::Result<Option<OwnedObjectPath>> {
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) = conn
            .call_method(
                Some(SECRETS),
                SECRETS_PATH,
                Some(SERVICE_IFACE),
                "SearchItems",
                &(attributes(account),),
            )
            .await?
            .body()
            .deserialize()?;
        if let Some(item) = unlocked.into_iter().next() {
            return Ok(Some(item));
        }
        let Some(item) = locked.into_iter().next() else {
            return Ok(None);
        };
        let (_, prompt): (Vec<OwnedObjectPath>, OwnedObjectPath) = conn
            .call_method(
                Some(SECRETS),
                SECRETS_PATH,
                Some(SERVICE_IFACE),
                "Unlock",
                &(vec![&item],),
            )
            .await?
            .body()
            .deserialize()?;
        run_prompt(conn, &prompt).await?;
        Ok(Some(item))
    }

    /// Shows the prompt that a call asked for (the unlock of the keyring),
    /// and waits for the person. `/`: no prompt.
    async fn run_prompt(conn: &Connection, prompt: &ObjectPath<'_>) -> zbus::Result<()> {
        if prompt.as_str() == "/" {
            return Ok(());
        }
        let rule = MatchRule::builder()
            .msg_type(zbus::message::Type::Signal)
            .interface(PROMPT_IFACE)
            .member("Completed")
            .path(prompt.clone())
            .build()?;
        let mut completed = MessageStream::for_match_rule(rule, conn, None).await?;
        conn.call_method(Some(SECRETS), prompt, Some(PROMPT_IFACE), "Prompt", &("",))
            .await?;
        let Some(message) = std::future::poll_fn(|cx| Pin::new(&mut completed).poll_next(cx)).await
        else {
            return Err(zbus::Error::Failure("the prompt ended".to_owned()));
        };
        let (dismissed, _): (bool, OwnedVariant) = message?.body().deserialize()?;
        if dismissed {
            return Err(zbus::Error::Failure("the keyring stayed locked".to_owned()));
        }
        Ok(())
    }

    fn on_own_runtime<T: Send + 'static>(
        wait: Duration,
        work: impl Future<Output = zbus::Result<T>> + Send + 'static,
    ) -> Result<T, String> {
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| error.to_string())?;
            match runtime.block_on(async { tokio::time::timeout(wait, work).await }) {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err("no answer in time".to_owned()),
            }
        })
        .join()
        .unwrap_or_else(|_| Err("the call stopped".to_owned()))
    }
}

/// A system with no store this program knows: the file only.
#[cfg(not(any(target_os = "macos", windows, target_os = "linux")))]
mod os {
    use super::SecretError;

    pub fn available() -> bool {
        false
    }

    pub fn signer() -> super::Signer {
        super::Signer::Release
    }

    pub fn signer_of(_: &std::path::Path) -> super::Signer {
        super::Signer::Release
    }

    pub fn read(_: &str) -> Result<Option<String>, SecretError> {
        Ok(None)
    }

    pub fn write(_: &str, _: &str) -> Result<(), SecretError> {
        Err(SecretError("there is none".to_owned()))
    }

    pub fn delete(_: &str) -> Result<(), SecretError> {
        Ok(())
    }
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::{Signer, signer};

    /// A requirement that did not parse would make the release a dev build.
    #[test]
    fn the_requirements_of_each_signer_are_valid() {
        use security_framework::os::macos::code_signing::SecRequirement;
        for text in [super::os::TEAM, super::os::RELEASE] {
            assert!(text.parse::<SecRequirement>().is_ok(), "{text}");
        }
    }

    /// A test binary is signed ad hoc, as a plain `cargo build` is: it
    /// keeps its sign-ins in the file and never calls the Keychain.
    #[test]
    fn a_build_no_team_signed_uses_no_keychain() {
        assert_eq!(signer(), Signer::Nobody);
        assert!(!super::used_by_this_program());
    }

    /// The test binary is no release and no dev build: it may replace
    /// another such program of the release's variant.
    #[test]
    fn a_build_no_team_signed_installs_over_another() {
        let own = std::env::current_exe().unwrap();
        assert_eq!(super::os::signer_of(&own), Signer::Nobody);
        assert_eq!(super::refusal_to_install(&own, &own), None);
    }
}
