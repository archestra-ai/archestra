//! The refresh token of a sign-in that an earlier program kept in the
//! credential store of the system: the Keychain on macOS, the Credential
//! Manager on Windows and the Secret Service on Linux, each under the service
//! `ai.archestra.cli` and the origin of the deployment as the account.
//!
//! This program keeps every refresh token in the grant's own file of mode
//! 0600 ([`Store::File`]), on every system, and never writes to the store of
//! the system. What it does here is take an earlier sign-in out of it:
//! [`read`] it once, and [`delete`] it when the file holds it.
//!
//! Neither call asks the person anything. The apps' token helpers and the
//! tray icon run them with nobody at a terminal, so a store that would ask
//! (a locked keychain, an item that another build of the program wrote)
//! answers with an error instead, and the person signs in again.

use thiserror::Error;

/// The service name of every item.
#[cfg(all(not(test), any(target_os = "macos", windows, target_os = "linux")))]
const SERVICE: &str = "ai.archestra.cli";

/// Where the grant's file says the refresh token is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Store {
    /// The credential store of the system: only a sign-in of an earlier
    /// program, until this program moves it to the file.
    System,
    /// The grant's file in `~/.archestra/grants`, mode 0600.
    File,
}

/// Why the store of the system gave no answer.
#[derive(Debug, Error)]
#[error("{0}")]
pub struct SecretError(pub String);

/// The name of the system's store, as a sentence names it after "the".
#[cfg(target_os = "macos")]
pub const SYSTEM_LABEL: &str = "macOS Keychain";
#[cfg(windows)]
pub const SYSTEM_LABEL: &str = "Windows Credential Manager";
#[cfg(not(any(target_os = "macos", windows)))]
pub const SYSTEM_LABEL: &str = "Secret Service of the desktop";

/// The secret of `account` in the system store. `None`: there is none.
pub fn read(account: &str) -> Result<Option<String>, SecretError> {
    os::read(account)
}

/// Removes the secret of `account` from the system store. One that is not
/// there is removed already.
pub fn delete(account: &str) -> Result<(), SecretError> {
    os::delete(account)
}

/// Puts `secret` in the store of the tests, as an earlier program put it in
/// the store of the system.
#[cfg(test)]
pub(super) fn keep_for_tests(account: &str, secret: &str) {
    os::set(account, os::Item::Secret(secret.to_owned()));
}

/// Makes the store of the tests refuse `account`, as a locked keychain does.
#[cfg(test)]
pub(super) fn refuse_for_tests(account: &str) {
    os::set(account, os::Item::Refused);
}

/// The store of the tests, in memory: a test never reads or changes the
/// store of the computer that runs it.
#[cfg(test)]
mod os {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, PoisonError};

    use super::SecretError;

    pub enum Item {
        Secret(String),
        /// The store does not give it without asking the person.
        Refused,
    }

    /// By account. Every test has a deployment of its own, so an origin of
    /// its own.
    static ITEMS: Mutex<BTreeMap<String, Item>> = Mutex::new(BTreeMap::new());

    pub fn set(account: &str, item: Item) {
        ITEMS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .insert(account.to_owned(), item);
    }

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        match ITEMS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .get(account)
        {
            Some(Item::Secret(secret)) => Ok(Some(secret.clone())),
            Some(Item::Refused) => Err(SecretError("it is locked".to_owned())),
            None => Ok(None),
        }
    }

    pub fn delete(account: &str) -> Result<(), SecretError> {
        let mut items = ITEMS.lock().unwrap_or_else(PoisonError::into_inner);
        if matches!(items.get(account), Some(Item::Refused)) {
            return Err(SecretError("it is locked".to_owned()));
        }
        items.remove(account);
        Ok(())
    }
}

#[cfg(all(not(test), target_os = "macos"))]
mod os {
    //! The login keychain, a file that macOS finds under `$HOME`. While a
    //! call runs, the keychain asks the person nothing: with no window to
    //! unlock it or to allow this program, it answers
    //! `errSecInteractionNotAllowed`.

    use std::sync::{Mutex, PoisonError};

    use security_framework::base::Error;
    use security_framework::os::macos::keychain::SecKeychain;
    use security_framework::passwords::{delete_generic_password, get_generic_password};

    use super::{SERVICE, SecretError};

    /// `errSecItemNotFound`.
    const NOT_FOUND: i32 = -25300;

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        match quietly(|| get_generic_password(SERVICE, account)) {
            Ok(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|_| SecretError("the item is not text".to_owned())),
            Err(error) if error.code() == NOT_FOUND => Ok(None),
            Err(error) => Err(SecretError(error.to_string())),
        }
    }

    pub fn delete(account: &str) -> Result<(), SecretError> {
        match quietly(|| delete_generic_password(SERVICE, account)) {
            Ok(()) => Ok(()),
            Err(error) if error.code() == NOT_FOUND => Ok(()),
            Err(error) => Err(SecretError(error.to_string())),
        }
    }

    /// Runs `call` while the keychain may show no window. The switch is one
    /// for the whole process and the end of a call turns it back, so the
    /// calls run one at a time: none ends the quiet of another.
    fn quietly<T>(call: impl FnOnce() -> Result<T, Error>) -> Result<T, Error> {
        static ONE_AT_A_TIME: Mutex<()> = Mutex::new(());
        let _one = ONE_AT_A_TIME.lock().unwrap_or_else(PoisonError::into_inner);
        let _quiet = SecKeychain::disable_user_interaction()?;
        call()
    }
}

#[cfg(all(not(test), windows))]
mod os {
    use std::ptr;

    use windows_sys::Win32::Foundation::{ERROR_NOT_FOUND, GetLastError};
    use windows_sys::Win32::Security::Credentials::{
        CRED_TYPE_GENERIC, CREDENTIALW, CredDeleteW, CredFree, CredReadW,
    };

    use super::{SERVICE, SecretError};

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

#[cfg(all(not(test), target_os = "linux"))]
mod os {
    //! The Secret Service (`org.freedesktop.secrets`) over the session bus,
    //! with the `plain` algorithm: the bus is the user's own. Each call runs
    //! on a runtime of its own, on a thread of its own, so a caller on a
    //! runtime can call it. No call shows the prompt of the keyring: an item
    //! that is locked is one this program cannot read.

    use std::collections::HashMap;
    use std::future::Future;
    use std::time::Duration;

    use zbus::{Connection, OwnedObjectPath, OwnedVariant, Variant};

    use super::{SERVICE, SecretError};

    const SECRETS: &str = "org.freedesktop.secrets";
    const SECRETS_PATH: &str = "/org/freedesktop/secrets";
    const SERVICE_IFACE: &str = "org.freedesktop.Secret.Service";
    const ITEM_IFACE: &str = "org.freedesktop.Secret.Item";
    /// No call waits for a person.
    const CALL_WAIT: Duration = Duration::from_secs(5);

    /// `(session, parameters, value, content type)`.
    type Secret = (OwnedObjectPath, Vec<u8>, Vec<u8>, String);

    pub fn read(account: &str) -> Result<Option<String>, SecretError> {
        let account = account.to_owned();
        on_own_runtime(async move {
            let conn = Connection::session().await?;
            let item = match find(&conn, &account).await? {
                Found::Unlocked(item) => item,
                Found::Locked(_) => {
                    return Err(zbus::Error::Failure("the keyring is locked".to_owned()));
                }
                Found::None => return Ok(None),
            };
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

    pub fn delete(account: &str) -> Result<(), SecretError> {
        let account = account.to_owned();
        on_own_runtime(async move {
            let conn = Connection::session().await?;
            let item = match find(&conn, &account).await? {
                Found::Unlocked(item) | Found::Locked(item) => item,
                Found::None => return Ok(()),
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
            // `/`: removed. Anything else is a prompt, which nobody shows.
            if prompt.as_str() == "/" {
                Ok(())
            } else {
                Err(zbus::Error::Failure("the keyring is locked".to_owned()))
            }
        })
        .map_err(SecretError)
    }

    enum Found {
        Unlocked(OwnedObjectPath),
        Locked(OwnedObjectPath),
        None,
    }

    /// The item of `account`.
    async fn find(conn: &Connection, account: &str) -> zbus::Result<Found> {
        let attributes = HashMap::from([
            ("service".to_owned(), SERVICE.to_owned()),
            ("account".to_owned(), account.to_owned()),
        ]);
        let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) = conn
            .call_method(
                Some(SECRETS),
                SECRETS_PATH,
                Some(SERVICE_IFACE),
                "SearchItems",
                &(attributes,),
            )
            .await?
            .body()
            .deserialize()?;
        Ok(
            match (unlocked.into_iter().next(), locked.into_iter().next()) {
                (Some(item), _) => Found::Unlocked(item),
                (None, Some(item)) => Found::Locked(item),
                (None, None) => Found::None,
            },
        )
    }

    fn on_own_runtime<T: Send + 'static>(
        work: impl Future<Output = zbus::Result<T>> + Send + 'static,
    ) -> Result<T, String> {
        std::thread::spawn(move || {
            let runtime = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|error| error.to_string())?;
            match runtime.block_on(async { tokio::time::timeout(CALL_WAIT, work).await }) {
                Ok(Ok(value)) => Ok(value),
                Ok(Err(error)) => Err(error.to_string()),
                Err(_) => Err("no answer in time".to_owned()),
            }
        })
        .join()
        .unwrap_or_else(|_| Err("the call stopped".to_owned()))
    }
}

/// A system with no store that an earlier program knew: it kept the file.
#[cfg(all(not(test), not(any(target_os = "macos", windows, target_os = "linux"))))]
mod os {
    use super::SecretError;

    pub fn read(_: &str) -> Result<Option<String>, SecretError> {
        Ok(None)
    }

    pub fn delete(_: &str) -> Result<(), SecretError> {
        Ok(())
    }
}
