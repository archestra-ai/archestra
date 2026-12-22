//! Claude Desktop: the steps of its plan that a list of keys cannot say,
//! and the app itself (closed before a setup changes its files, and opened
//! again after).
//!
//! Claude Desktop has no command. It reads its configuration at its start
//! from a folder of profiles (`configLibrary` of its third-party folder,
//! [`Base::ClaudeDesktopDir`]): `_meta.json` names the profiles and the one
//! that is applied, and each profile is a file `<id>.json` beside it. The
//! setup has one profile of its own, with an id that is the same on every
//! computer. The plan fills it with `jsonSet` steps, so each key is undone
//! by itself, and these steps do the rest:
//!
//! - `claudeDesktopProfile` ([`profile`]) makes the profile the applied one.
//! - `claudeDesktopCredential` ([`credential`]) checks the credential of the
//!   LLM proxy, keeps it in the credential store of the system ([`secret`])
//!   and makes this program the profile's credential helper: a key of
//!   Archestra, or the person's Claude subscription, which they sign in to
//!   with the browser ([`sign_in`]).
//! - `claudeDesktopGateway` ([`gateway`]) adds the MCP gateway as a
//!   connector that takes its token from the program's sign-in, with no
//!   sign-in of its own in Claude Desktop.
//! - `claudeDesktopMarketplace` ([`marketplace`]) pins the organization's
//!   marketplace to its revision of now.
//!
//! Claude Desktop reads that profile's connectors and marketplaces only in
//! its third-party mode, which a setup with the LLM proxy turns on. With
//! the LLM proxy off it stays signed in to Claude.ai, and the setup has no
//! profile: `claudeDesktopLocalGateway` ([`local_gateway`]) names this
//! program as a local MCP server in Claude Desktop's own file
//! ([`Base::ClaudeDesktopStandardDir`]), and the program passes Claude
//! Desktop's messages to the gateway ([`relay`]).
//!
//! The app is closed before the first change of a run and opened again
//! after it, when it was open ([`app`]). What reaches outside the files goes
//! through [`Services`], so that a test reaches no network, no browser and
//! no app.

pub(crate) mod app;
pub(crate) mod credential;
pub(crate) mod gateway;
mod http;
pub(crate) mod local_gateway;
pub(crate) mod marketplace;
pub(crate) mod profile;
pub(crate) mod relay;
pub(crate) mod secret;
mod sign_in;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use super::cancel::CancelRequest;
use super::command::CommandEnv;
use super::edit::StepError;
use super::paths::{Base, Environment, Paths};
use super::progress::Progress;

/// The list of profiles, below [`Base::ClaudeDesktopDir`].
pub(crate) const META_REL: &str = "configLibrary/_meta.json";

/// The folder of the profiles, below [`Base::ClaudeDesktopDir`].
const LIBRARY: &str = "configLibrary";

/// How a run that no person asked for says that the setup needs the person's
/// sign-in to Claude. The tray icon, which started the run, reads it.
pub const NEEDS_CLAUDE_SIGN_IN: &str = "Claude Desktop needs your sign-in to Claude";

/// The id of the app.
pub(crate) const CLIENT_ID: &str = "claude-desktop";

/// The bundle identifier of the app on macOS.
pub(crate) const BUNDLE_ID: &str = "com.anthropic.claudefordesktop";

/// One small request that checks a credential of the LLM proxy.
pub struct Check<'a> {
    /// The address of the LLM proxy.
    pub url: &'a str,
    pub headers: &'a BTreeMap<String, String>,
    pub model: &'a str,
    pub token: &'a str,
    /// The token is the person's Claude subscription, which only the
    /// provider judges: a refusal of the proxy's own is then of the
    /// program's sign-in that goes with it, not of the token.
    pub subscription: bool,
}

/// How the LLM proxy answered a [`Check`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Checked {
    /// A completion came back.
    Accepted,
    /// The proxy did not take the credential (HTTP 401).
    Refused,
    /// Anything else, as a sentence for the person.
    Failed(String),
}

/// What a sign-in to the Claude subscription needs from the run.
pub struct SignInAsk<'a> {
    pub progress: &'a dyn Progress,
    pub cancel: &'a CancelRequest,
    /// How long the person has.
    pub limit: Duration,
}

/// Where the app of a run is: the home folder of the run and the `PATH` of
/// its commands.
pub struct Location<'a> {
    pub home: &'a Path,
    pub command_env: &'a CommandEnv,
}

/// What the steps of Claude Desktop do outside the files of the setup.
pub trait Services: Send + Sync {
    /// Sends one small request to the LLM proxy with a credential.
    fn check(&self, check: &Check<'_>) -> Checked;
    /// The headers that name the person to the LLM proxy beside a Claude
    /// subscription: the program's sign-in to `deployment`, as the
    /// credential helper sends them ([`identity_headers`]).
    fn identity(&self, home: &Path, deployment: &str) -> Result<BTreeMap<String, String>, String>;
    /// The commit that `HEAD` of the marketplace at `clone_url` names.
    fn head_revision(&self, clone_url: &str) -> Result<String, String>;
    /// Signs the person in to their Claude subscription with the browser,
    /// and returns the credential. It stays on this computer.
    fn subscription(&self, ask: &SignInAsk<'_>) -> Result<String, String>;
    /// Whether Claude Desktop runs now.
    fn is_running(&self, at: &Location<'_>) -> bool;
    /// Asks Claude Desktop to quit, as its own Quit does, and waits for it.
    fn quit(&self, at: &Location<'_>) -> Result<(), String>;
    /// Starts Claude Desktop.
    fn open(&self, at: &Location<'_>) -> Result<(), String>;
}

/// The [`Services`] of a run: this computer's, unless a test gives others.
#[derive(Clone)]
pub struct Desktop(Arc<dyn Services>);

impl Desktop {
    pub fn new(services: Arc<dyn Services>) -> Self {
        Self(services)
    }

    pub(crate) fn services(&self) -> &dyn Services {
        self.0.as_ref()
    }
}

impl Default for Desktop {
    fn default() -> Self {
        Self(Arc::new(System))
    }
}

/// This computer: the network, the browser and the app.
struct System;

impl Services for System {
    fn check(&self, check: &Check<'_>) -> Checked {
        http::check(check)
    }

    fn identity(&self, home: &Path, deployment: &str) -> Result<BTreeMap<String, String>, String> {
        // The check is one request, now.
        identity_headers(home, deployment, 0)
    }

    fn head_revision(&self, clone_url: &str) -> Result<String, String> {
        http::head_revision(clone_url)
    }

    fn subscription(&self, ask: &SignInAsk<'_>) -> Result<String, String> {
        sign_in::subscription(ask, &sign_in::Endpoints::default(), &|url| {
            crate::bridge::open_url::open_url(url)
        })
    }

    fn is_running(&self, at: &Location<'_>) -> bool {
        app::is_running(at)
    }

    fn quit(&self, at: &Location<'_>) -> Result<(), String> {
        app::quit(at)
    }

    fn open(&self, at: &Location<'_>) -> Result<(), String> {
        app::open(at)
    }
}

/// Claude Desktop runs now, with a session the person may work in.
pub fn runs(env: &Environment) -> bool {
    let command_env = CommandEnv {
        path: env.var("PATH").map(ToOwned::to_owned),
        pathext: env.var("PATHEXT").map(ToOwned::to_owned),
        ..CommandEnv::default()
    };
    app::is_running(&Location {
        home: env.home(),
        command_env: &command_env,
    })
}

/// This computer keeps the credential of Claude Desktop's LLM proxy for
/// `deployment`: what its credential helper prints.
pub fn has_credential(home: &Path, deployment: &str) -> bool {
    secret::read(home, &secret::account(deployment)).is_ok_and(|kept| kept.is_some())
}

/// The header of the program's sign-in to `deployment` for the LLM proxy:
/// the proxy takes a Claude subscription only with it, as it names the
/// person. Claude Desktop's credential helper prints it beside the
/// subscription, and the setup's check sends it the same way. Its token
/// lasts `at_least` seconds more: Claude Desktop keeps what the helper
/// printed for a while ([`credential::HELPER_TTL_SECONDS`]).
pub fn identity_headers(
    home: &Path,
    deployment: &str,
    at_least: u64,
) -> Result<BTreeMap<String, String>, String> {
    let home = home.to_path_buf();
    let origin = super::remote::origin_of(deployment);
    let token = std::thread::spawn(move || -> Result<String, String> {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|error| error.to_string())?;
        let remote = super::remote::Remote::new(&origin)
            .map_err(|error| error.to_string())?
            .with_home(&home);
        runtime
            .block_on(crate::grant::token_lasting(
                &home,
                &remote,
                &crate::grant::Purpose::Llm,
                at_least,
            ))
            .map(|held| held.token)
            .map_err(|error| error.to_string())
    })
    .join()
    .map_err(|_| "archestra's sign-in stopped".to_owned())??;
    Ok(BTreeMap::from([(
        "X-Archestra-Virtual-Key".to_owned(),
        format!("Bearer {token}"),
    )]))
}

/// Claude Desktop's third-party folder in a setup.
fn desktop_dir(paths: &Paths) -> Result<PathBuf, StepError> {
    paths
        .get(Base::ClaudeDesktopDir)
        .map(Path::to_path_buf)
        .ok_or_else(|| StepError::Failed("Claude Desktop's folder is not known".to_owned()))
}

/// `text` has the shape of a UUID: 36 characters, hexadecimal digits and
/// `-` at the four places.
pub(crate) fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.char_indices().all(|(index, c)| match index {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// The name-based UUID (version 5) of `name` in the URL namespace: how
/// Archestra names the setup's profile (`archestra-desktop:managed`), as its
/// installer did.
#[cfg(test)]
fn uuid5_of_url_name(name: &str) -> String {
    /// `6ba7b811-9dad-11d1-80b4-00c04fd430c8`, the namespace of URLs.
    const NAMESPACE_URL: [u8; 16] = [
        0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30,
        0xc8,
    ];
    let mut context = aws_lc_rs::digest::Context::new(&aws_lc_rs::digest::SHA1_FOR_LEGACY_USE_ONLY);
    context.update(&NAMESPACE_URL);
    context.update(name.as_bytes());
    let digest = context.finish();
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&digest.as_ref()[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// A random UUID (version 4).
fn uuid4() -> String {
    let mut bytes = random_bytes::<16>();
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// The UUID (version 5) of `name` among the URLs: what `uuid.uuid5` of
/// Python gives for `uuid.NAMESPACE_URL`. Archestra's installer for Claude
/// Desktop names its profiles so.
pub(crate) fn uuid5_of_url(name: &str) -> String {
    const URLS: [u8; 16] = [
        0x6b, 0xa7, 0xb8, 0x11, 0x9d, 0xad, 0x11, 0xd1, 0x80, 0xb4, 0x00, 0xc0, 0x4f, 0xd4, 0x30,
        0xc8,
    ];
    let mut named = URLS.to_vec();
    named.extend_from_slice(name.as_bytes());
    // SHA-1 is what version 5 is made of: it names, and protects nothing.
    let hash = aws_lc_rs::digest::digest(&aws_lc_rs::digest::SHA1_FOR_LEGACY_USE_ONLY, &named);
    let mut bytes = [0u8; 16];
    bytes.copy_from_slice(&hash.as_ref()[..16]);
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

/// Bytes from the system's random source.
fn random_bytes<const N: usize>() -> [u8; N] {
    use aws_lc_rs::rand::SecureRandom;

    let mut bytes = [0u8; N];
    // The system's source does not fail on the systems the program runs
    // on; a failure leaves a value that no check accepts by chance.
    if aws_lc_rs::rand::SystemRandom::new()
        .fill(&mut bytes)
        .is_err()
    {
        for byte in &mut bytes {
            *byte = fastrand::u8(..);
        }
    }
    bytes
}

#[cfg(test)]
mod run_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_profile_of_the_setup_has_the_id_the_installers_gave_it() {
        // `uuid.uuid5(uuid.NAMESPACE_URL, 'archestra-desktop:managed')`.
        assert_eq!(
            uuid5_of_url_name("archestra-desktop:managed"),
            "aa157426-f6a9-5ac5-8471-3b30b42bbe8f"
        );
        // `uuid.uuid5(uuid.NAMESPACE_URL, 'https://example.com')`.
        assert_eq!(
            uuid5_of_url_name("https://example.com"),
            "4fd35a71-71ef-5a55-a9d9-aa75c889a6d0"
        );
        assert!(is_uuid(&uuid5_of_url_name("x")));
        assert!(is_uuid(&uuid4()));
        assert_ne!(uuid4(), uuid4());
        assert!(!is_uuid("4fd35a71-71ef-5a55-a9d9-aa75c889a6d"));
        assert!(!is_uuid("4fd35a71x71ef-5a55-a9d9-aa75c889a6d0"));
    }
}
