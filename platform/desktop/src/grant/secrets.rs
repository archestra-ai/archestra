//! The refresh token of a CLI grant, in the credential store of the system:
//! the Keychain on macOS, the Credential Manager on Windows and the Secret
//! Service on Linux, each under the service `ai.archestra.cli` and the
//! origin of the deployment as the account.
//!
//! A new sign-in goes to the grant's own file of mode 0600 instead
//! ([`Store::File`]):
//!
//! - On a Linux with no Secret Service (WSL, SSH, a server with no desktop).
//! - On a computer where `ARCHESTRA_CLI_CREDENTIAL_STORE=file`.
//! - From a dev build ([`dev_build`]): a macOS program that no team signed,
//!   such as a plain `cargo build`. The Keychain knows such a program by the
//!   bytes of one build, so it would ask the person again after each build.
//!   A dev build never calls the Keychain, keeps its sign-ins apart from the
//!   release's (`grants/<key>.dev.json`), and asks for a fixed grant of one
//!   hour ([`crate::grant`]). The release (Developer ID) and a dev build
//!   signed with an Apple Development certificate use the Keychain.
//!
//! `~/Applications/Archestra.app`, which the program writes and signs ad
//! hoc, is the installed program's: its signature counts for it, and it
//! follows a link through the installed program (`links::commands`).
//! Tests always use the file.

use thiserror::Error;

/// The service name of every item.
pub const SERVICE: &str = "ai.archestra.cli";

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

/// Settles who signed this program at the start of the process, while the
/// program on disk is still the one that runs: the check reads it, and an
/// update that replaces it later would fail the check.
pub fn settle() {
    let _ = os::knows_this_program();
}

/// `ARCHESTRA_CLI_CREDENTIAL_STORE=file`: the person chose the file.
pub fn file_chosen() -> bool {
    std::env::var("ARCHESTRA_CLI_CREDENTIAL_STORE").is_ok_and(|value| value == "file")
}

/// The code that runs is signed by a team itself (on macOS: the release, or
/// a dev build signed with an Apple Development certificate; elsewhere every
/// program). The app in `~/Applications`, signed ad hoc, is not.
pub fn own_code_signed_by_a_team() -> bool {
    os::own_code_signed_by_a_team()
}

/// A dev build: a macOS program that no team signed (the app in
/// `~/Applications` goes by the installed program). It never calls the
/// Keychain and keeps a fixed, one-hour sign-in in a file of its own.
pub fn dev_build() -> bool {
    #[cfg(test)]
    return memory::dev_build_in_this_thread();
    #[cfg(not(test))]
    {
        cfg!(target_os = "macos") && !os::knows_this_program()
    }
}

/// The store this computer uses for a new sign-in. Only code that a team
/// signed itself puts one in the system store: the ad-hoc app in
/// `~/Applications` would put it in a Keychain partition of its own build,
/// which the installed program then reads only with a password.
pub fn preferred() -> Store {
    #[cfg(test)]
    return if memory::system_store_in_this_thread() {
        Store::System
    } else {
        Store::File
    };
    #[cfg(not(test))]
    if file_chosen() {
        return Store::File;
    }
    #[cfg(not(test))]
    if os::own_code_signed_by_a_team() && os::available() {
        Store::System
    } else {
        Store::File
    }
}

/// This process does not use the system store from now on: each read, write
/// and delete fails. The tray icon calls it at its start: on macOS its app is
/// another program than `archestra`, which made the items, and the Keychain
/// would ask the person for their password. What needs a secret there runs
/// `archestra`.
pub fn forbid_in_this_process() {
    FORBIDDEN.store(true, std::sync::atomic::Ordering::SeqCst);
}

static FORBIDDEN: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The error of a use of the store in a process that does not use it.
fn forbidden() -> Result<(), SecretError> {
    if FORBIDDEN.load(std::sync::atomic::Ordering::SeqCst) {
        return Err(SecretError(
            "the tray icon does not use it: `archestra` does".to_owned(),
        ));
    }
    Ok(())
}

/// The secret of `account` in the system store. `None`: there is none, or
/// this is a dev build, which never calls the store.
pub fn read(account: &str) -> Result<Option<String>, SecretError> {
    forbidden()?;
    if dev_build() {
        return Ok(None);
    }
    #[cfg(test)]
    return Ok(memory::items().get(account).cloned());
    #[cfg(not(test))]
    os::read(account)
}

/// Keeps `secret` for `account` in the system store, in place of the one
/// before. A dev build keeps it in a file instead.
pub fn write(account: &str, secret: &str) -> Result<(), SecretError> {
    forbidden()?;
    if dev_build() {
        return Err(SecretError(
            "a dev build keeps the sign-in in a file".to_owned(),
        ));
    }
    #[cfg(test)]
    {
        memory::items().insert(account.to_owned(), secret.to_owned());
        Ok(())
    }
    #[cfg(not(test))]
    os::write(account, secret)
}

/// Removes the secret of `account` from the system store. One that is not
/// there is removed already.
pub fn delete(account: &str) -> Result<(), SecretError> {
    forbidden()?;
    if dev_build() {
        return Ok(());
    }
    #[cfg(test)]
    {
        memory::items().remove(account);
        Ok(())
    }
    #[cfg(not(test))]
    os::delete(account)
}

/// The system store of the unit tests: in memory, so that no test reads or
/// writes the store of the computer it runs on. Each test uses accounts of
/// its own.
#[cfg(test)]
pub(crate) mod memory {
    use std::collections::HashMap;
    use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};

    thread_local! {
        static SYSTEM: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    /// The test of this thread has a system store, the one in memory: what
    /// keeps a secret keeps it there. The other tests use their files.
    pub(crate) fn use_system_store_in_this_thread() {
        SYSTEM.with(|system| system.set(true));
    }

    pub(super) fn system_store_in_this_thread() -> bool {
        SYSTEM.with(std::cell::Cell::get)
    }

    thread_local! {
        static DEV_BUILD: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    }

    /// The test of this thread runs as a dev build ([`super::dev_build`]).
    pub(crate) fn be_a_dev_build_in_this_thread() {
        DEV_BUILD.with(|dev| dev.set(true));
    }

    pub(super) fn dev_build_in_this_thread() -> bool {
        DEV_BUILD.with(std::cell::Cell::get)
    }

    pub(crate) fn items() -> MutexGuard<'static, HashMap<String, String>> {
        static ITEMS: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
        ITEMS
            .get_or_init(Mutex::default)
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(target_os = "macos")]
const SYSTEM_LABEL: &str = "macOS Keychain";
#[cfg(windows)]
const SYSTEM_LABEL: &str = "Windows Credential Manager";
#[cfg(not(any(target_os = "macos", windows)))]
const SYSTEM_LABEL: &str = "Secret Service of the desktop";

#[cfg(target_os = "macos")]
// The unit tests use the store in memory ([`memory`]).
#[cfg_attr(test, allow(dead_code))]
mod os {
    use security_framework::passwords::{
        delete_generic_password, get_generic_password, set_generic_password,
    };

    use super::{SERVICE, SecretError};

    /// `errSecItemNotFound`.
    const NOT_FOUND: i32 = -25300;
    /// A signature with a certificate that Apple issued to a team: the
    /// Developer ID of the release, or an Apple Development certificate.
    /// An ad-hoc or self-signed signature has no team.
    const SIGNED_BY_A_TEAM: &str = "anchor apple generic";

    pub fn available() -> bool {
        true
    }

    /// Whether this program is signed by a team. The Keychain lets a program
    /// read an item without asking only from the partition that the item
    /// was kept in: `teamid:<team>` for a program signed by a team, the same
    /// after each build and update; `cdhash:<hash>` for any other, the
    /// bytes of that one build.
    /// The code that runs is signed by a team. The Keychain lets a program
    /// read an item without asking only from the partition that the item
    /// was kept in: `teamid:<team>` for a program signed by a team, the same
    /// after each build and update; `cdhash:<hash>` for any other, the
    /// bytes of that one build.
    pub fn own_code_signed_by_a_team() -> bool {
        use std::sync::OnceLock;

        use security_framework::os::macos::code_signing::{Flags, SecCode, SecRequirement};

        static SIGNED: OnceLock<bool> = OnceLock::new();
        *SIGNED.get_or_init(|| {
            let Ok(requirement) = SIGNED_BY_A_TEAM.parse::<SecRequirement>() else {
                return false;
            };
            match SecCode::for_self(Flags::NONE)
                .and_then(|code| code.check_validity(Flags::NONE, &requirement))
            {
                Ok(()) => true,
                Err(error) => {
                    tracing::info!(%error, "this program is not signed by a team");
                    false
                }
            }
        })
    }

    /// This program is signed by a team, or is the app in `~/Applications`
    /// of an installed program signed by a team: the program writes that app
    /// from the installed program and signs it ad hoc (`tray::launcher`).
    pub fn knows_this_program() -> bool {
        use std::sync::OnceLock;

        use core_foundation::url::CFURL;
        use security_framework::os::macos::code_signing::{Flags, SecRequirement, SecStaticCode};

        static KNOWN: OnceLock<bool> = OnceLock::new();
        *KNOWN.get_or_init(|| {
            if own_code_signed_by_a_team() {
                return true;
            }
            if !crate::tray::opened_as_app() {
                return false;
            }
            let Some(program) = std::env::home_dir()
                .map(|home| crate::layout::program_path(&home))
                .filter(|program| program.is_file())
            else {
                return false;
            };
            let Ok(requirement) = SIGNED_BY_A_TEAM.parse::<SecRequirement>() else {
                return false;
            };
            CFURL::from_path(&program, false)
                .and_then(|url| SecStaticCode::from_path(&url, Flags::NONE).ok())
                .is_some_and(|code| code.check_validity(Flags::NONE, &requirement).is_ok())
        })
    }

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        match get_generic_password(SERVICE, account) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| SecretError("the item is not text".to_owned())),
            Err(error) if error.code() == NOT_FOUND => Ok(None),
            Err(error) => Err(SecretError(error.to_string())),
        }
    }

    pub fn write(account: &str, secret: &str) -> Result<(), SecretError> {
        set_generic_password(SERVICE, account, secret.as_bytes())
            .map_err(|error| SecretError(error.to_string()))
    }

    pub fn delete(account: &str) -> Result<(), SecretError> {
        match delete_generic_password(SERVICE, account) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == NOT_FOUND => Ok(()),
            Err(error) => Err(SecretError(error.to_string())),
        }
    }
}

#[cfg(windows)]
// The unit tests use the store in memory ([`memory`]).
#[cfg_attr(test, allow(dead_code))]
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
    pub fn knows_this_program() -> bool {
        true
    }

    pub fn own_code_signed_by_a_team() -> bool {
        true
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
// The unit tests use the store in memory ([`memory`]).
#[cfg_attr(test, allow(dead_code))]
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
    pub fn knows_this_program() -> bool {
        true
    }

    pub fn own_code_signed_by_a_team() -> bool {
        true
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
// The unit tests use the store in memory ([`memory`]).
#[cfg_attr(test, allow(dead_code))]
mod os {
    use super::SecretError;

    pub fn available() -> bool {
        false
    }

    pub fn knows_this_program() -> bool {
        false
    }

    pub fn own_code_signed_by_a_team() -> bool {
        false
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
    /// A test binary is signed ad hoc, as a plain `cargo build` is: its new
    /// sign-ins go to the file, never to the Keychain.
    #[test]
    fn a_build_no_team_signed_is_not_known_to_the_keychain() {
        assert!(!super::os::knows_this_program());
    }
}
