//! Claude Desktop's plans as the backend renders them
//! (`tests/fixtures/desktop-plans`), connected and disconnected in a scratch
//! home folder, with stand-ins for the LLM proxy, the marketplace, the
//! browser and the app.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use super::secret;
use super::{Check, Checked, Desktop, Location, Services, SignInAsk};
use crate::connect::paths::{Base, Environment};
use crate::connect::plan::{AppSpec, Part, Plan};
use crate::connect::progress::Recorder;
use crate::connect::transaction::{ConnectRequest, Engine};
use crate::connect::{Options, SystemRunner};

const BASE_URL: &str = "https://archestra.example.com";
const PROFILE_ID: &str = "aa157426-f6a9-5ac5-8471-3b30b42bbe8f";
const FRESH: &str = "sk-ant-oat01-fresh-sign-in";
const INSTALLER: &str = "sk-ant-oat01-of-the-installer";
/// A key of Archestra that the installer wrote among the profile's headers.
const PASSED_ON: &str = "arch_key_the_installer_passed_on";
const REVISION: &str = "0123456789abcdef0123456789abcdef01234567";

/// The person's own profile, applied before the setup.
const MINE: &str = "11111111-2222-4333-8444-555555555555";

/// A check the proxy got: the token, the headers and the address.
type Asked = (String, BTreeMap<String, String>, String);

/// The stand-ins, and what each was asked.
#[derive(Default)]
struct Fake {
    /// The tokens the LLM proxy takes.
    accepted: Mutex<Vec<String>>,
    checks: Mutex<Vec<Asked>>,
    sign_ins: AtomicUsize,
    /// How often the header of the program's sign-in was read.
    identities: AtomicUsize,
    running: AtomicBool,
    quits: AtomicUsize,
    opens: AtomicUsize,
    /// The LLM proxy does not answer: a check fails, and says nothing of
    /// the credential.
    proxy_down: AtomicBool,
    /// Claude Desktop does not quit.
    stays_open: AtomicBool,
    /// The program is not signed in to the deployment: it has no header
    /// that names the person.
    signed_out: AtomicBool,
}

impl Services for Fake {
    fn check(&self, check: &Check<'_>) -> Checked {
        self.checks.lock().expect("checks").push((
            check.token.to_owned(),
            check.headers.clone(),
            check.url.to_owned(),
        ));
        if self.proxy_down.load(Ordering::SeqCst) {
            return Checked::Failed("The LLM proxy did not answer".to_owned());
        }
        if self
            .accepted
            .lock()
            .expect("accepted")
            .iter()
            .any(|token| token == check.token)
        {
            Checked::Accepted
        } else {
            Checked::Refused
        }
    }

    fn identity(&self, _: &Path, deployment: &str) -> Result<BTreeMap<String, String>, String> {
        assert_eq!(deployment, BASE_URL);
        self.identities.fetch_add(1, Ordering::SeqCst);
        if self.signed_out.load(Ordering::SeqCst) {
            return Err(format!("This computer is signed out of {deployment}."));
        }
        Ok(BTreeMap::from([(
            "X-Archestra-Virtual-Key".to_owned(),
            "Bearer cli_at_identity".to_owned(),
        )]))
    }

    fn head_revision(&self, _: &str) -> Result<String, String> {
        Ok(REVISION.to_owned())
    }

    fn subscription(&self, _: &SignInAsk<'_>) -> Result<String, String> {
        self.sign_ins.fetch_add(1, Ordering::SeqCst);
        Ok(FRESH.to_owned())
    }

    fn is_running(&self, _: &Location<'_>) -> bool {
        self.running.load(Ordering::SeqCst)
    }

    fn quit(&self, _: &Location<'_>) -> Result<(), String> {
        self.quits.fetch_add(1, Ordering::SeqCst);
        if self.stays_open.load(Ordering::SeqCst) {
            return Err("Claude Desktop did not quit".to_owned());
        }
        self.running.store(false, Ordering::SeqCst);
        Ok(())
    }

    fn open(&self, _: &Location<'_>) -> Result<(), String> {
        self.opens.fetch_add(1, Ordering::SeqCst);
        self.running.store(true, Ordering::SeqCst);
        Ok(())
    }
}

fn plan(name: &str) -> Plan {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/desktop-plans")
        .join(format!("claude-desktop-{name}.json"));
    Plan::from_json(&std::fs::read_to_string(path).expect("fixture")).expect("plan")
}

fn app() -> AppSpec {
    super::super::apps::find(super::CLIENT_ID)
        .expect("Claude Desktop")
        .spec()
}

struct Run {
    home: tempfile::TempDir,
    env: Environment,
    fake: Arc<Fake>,
    progress: Recorder,
    /// No person asked for the runs: the tray icon's own.
    unattended: std::cell::Cell<bool>,
    /// Where a run dies, with no rollback.
    crash: std::cell::Cell<Option<crate::connect::Stop>>,
}

impl Run {
    fn new() -> Self {
        let home = tempfile::tempdir().expect("home");
        let env = Environment::new(home.path())
            .with("LOCALAPPDATA", home.path().join("AppData").join("Local"))
            .with("APPDATA", home.path().join("AppData").join("Roaming"));
        Self {
            home,
            env,
            fake: Arc::new(Fake::default()),
            progress: Recorder::default(),
            unattended: std::cell::Cell::new(false),
            crash: std::cell::Cell::new(None),
        }
    }

    fn desktop_dir(&self) -> std::path::PathBuf {
        self.env.resolve(Base::ClaudeDesktopDir)
    }

    /// Claude Desktop's own file, which it reads while it is signed in to
    /// Claude.ai: its local MCP servers are in it.
    fn standard_config(&self) -> std::path::PathBuf {
        self.env
            .resolve(Base::ClaudeDesktopStandardDir)
            .join("claude_desktop_config.json")
    }

    fn standard_json(&self) -> Value {
        serde_json::from_slice(&std::fs::read(self.standard_config()).expect("read")).expect("json")
    }

    /// The entry that names this program as the gateway's local server.
    fn local_server(&self) -> Value {
        json!({
            "command": crate::layout::program_path(self.home.path()).to_string_lossy(),
            "args": [
                "mcp-gateway",
                "--url",
                BASE_URL,
                "--resource",
                "https://archestra.example.com/v1/mcp/prod-gateway",
            ],
        })
    }

    /// The parts of the setup as the receipt keeps them: name and state.
    fn parts(&self) -> Vec<(String, String, Option<String>)> {
        crate::connect::receipt::load(self.home.path(), super::CLIENT_ID)
            .expect("read")
            .expect("a receipt")
            .parts
            .into_iter()
            .map(|part| (part.part, part.state, part.detail))
            .collect()
    }

    fn engine(&self) -> Engine<'_> {
        Engine {
            env: &self.env,
            runner: &SystemRunner,
            progress: &self.progress,
            options: Options {
                desktop: Desktop::new(self.fake.clone()),
                unattended: self.unattended.get(),
                hooks: crate::connect::Hooks {
                    crash: self.crash.get(),
                    ..crate::connect::Hooks::default()
                },
                ..Options::default()
            },
        }
    }

    fn connect(&self, plan: &Plan) -> Result<(), String> {
        let engine = self.engine();
        let mut session = engine.open(app()).map_err(|error| error.to_string())?;
        session
            .connect(
                plan,
                &ConnectRequest {
                    base_url: BASE_URL.to_owned(),
                    ..ConnectRequest::default()
                },
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// A connect as the commands make it for an app with no receipt: with
    /// what an installer left in the way of the new setup.
    fn connect_taking_over(&self, plan: &Plan) -> Result<(), String> {
        let engine = self.engine();
        let mut session = engine.open(app()).map_err(|error| error.to_string())?;
        session
            .connect(
                plan,
                &ConnectRequest {
                    base_url: BASE_URL.to_owned(),
                    adopted: crate::connect::legacy::taken_over(
                        super::CLIENT_ID,
                        &self.env,
                        true,
                        plan,
                        crate::connect::receipt::load(self.env.home(), super::CLIENT_ID)
                            .expect("receipt")
                            .as_ref(),
                    ),
                    ..ConnectRequest::default()
                },
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    /// What Archestra's installer for Claude Desktop left with the LLM
    /// proxy: its profile as the applied one, with the credential in the
    /// clear, and Desktop in its third-party mode. `applied`: the profile
    /// that Desktop applies.
    fn installers_setup(&self, applied: &str) {
        self.write(
            "configLibrary/_meta.json",
            &json!({
                "appliedId": applied,
                "entries": [
                    { "id": MINE, "name": "Mine" },
                    { "id": PROFILE_ID, "name": "Archestra Desktop" },
                ],
            }),
        );
        self.write(
            &format!("configLibrary/{PROFILE_ID}.json"),
            &json!({
                "inferenceProvider": "gateway",
                "inferenceCredentialKind": "static",
                "inferenceGatewayBaseUrl": "https://archestra.example.com/v1/anthropic/profile-123",
                "inferenceGatewayApiKey": INSTALLER,
                "inferenceCustomHeaders": {
                    "X-Archestra-Agent-Id": "anthropic_claude_desktop",
                    "X-Archestra-Virtual-Key": PASSED_ON,
                },
                "managedMcpServers": [{
                    "name": "prod_gateway",
                    "transport": "http",
                    "url": "https://archestra.example.com/v1/mcp/prod-gateway",
                    "oauth": { "mode": "dcr" },
                }],
            }),
        );
        self.write(
            "claude_desktop_config.json",
            &json!({ "deploymentMode": "3p", "preferences": { "theme": "dark" } }),
        );
    }

    fn disconnect(&self) {
        let engine = self.engine();
        let mut session = engine.open(app()).expect("open");
        session.disconnect(None).expect("disconnect");
    }

    fn write(&self, rel: &str, value: &Value) {
        let path = self.desktop_dir().join(rel);
        std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        std::fs::write(path, format!("{value:#}\n")).expect("write");
    }

    fn json(&self, rel: &str) -> Value {
        serde_json::from_slice(&std::fs::read(self.desktop_dir().join(rel)).expect("read"))
            .expect("json")
    }

    /// Every file under the home folder but the program's own, by path.
    fn files(&self) -> BTreeMap<String, Vec<u8>> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
            let Ok(entries) = std::fs::read_dir(dir) else {
                return;
            };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = path
                    .strip_prefix(root)
                    .expect("inside")
                    .to_string_lossy()
                    .replace('\\', "/");
                if name == ".archestra" {
                    continue;
                }
                if path.is_dir() {
                    walk(root, &path, out);
                } else {
                    out.insert(name, std::fs::read(&path).expect("read"));
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(self.home.path(), self.home.path(), &mut out);
        out
    }

    /// No file anywhere in the home folder holds `secret`, the program's
    /// own folder included.
    fn nowhere(&self, secret: &str) -> bool {
        fn walk(dir: &Path, secret: &[u8]) -> bool {
            std::fs::read_dir(dir)
                .into_iter()
                .flatten()
                .flatten()
                .all(|entry| {
                    let path = entry.path();
                    if path.is_dir() {
                        walk(&path, secret)
                    } else {
                        let bytes = std::fs::read(&path).unwrap_or_default();
                        // The program keeps the credential in a file of mode
                        // 0600 only where it keeps its own sign-in in one: the
                        // tests do.
                        path.parent()
                            .is_some_and(|parent| parent.ends_with("connect/claude-desktop"))
                            || !bytes.windows(secret.len()).any(|window| window == secret)
                    }
                })
        }
        walk(self.home.path(), secret.as_bytes())
    }

    fn kept(&self) -> Option<secret::Kept> {
        secret::read(self.home.path(), &secret::account(BASE_URL)).expect("read")
    }
}

#[test]
fn a_subscription_setup_goes_in_and_out_and_leaves_the_persons_profile() {
    let run = Run::new();
    run.write(
        "configLibrary/_meta.json",
        &json!({ "appliedId": MINE, "entries": [{ "id": MINE, "name": "Mine" }] }),
    );
    run.write(
        &format!("configLibrary/{MINE}.json"),
        &json!({ "inferenceProvider": "bedrock" }),
    );
    run.write(
        "claude_desktop_config.json",
        &json!({ "deploymentMode": "any" }),
    );
    let before = run.files();
    run.fake.running.store(true, Ordering::SeqCst);
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());

    run.connect(&plan("all-macos")).expect("connect");

    // The person signed in once, and the proxy checked that credential.
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    // The header of the program's sign-in lasts a minute or so, and the
    // sign-in in the browser can take longer: it is read again after it.
    assert_eq!(run.fake.identities.load(Ordering::SeqCst), 2);
    let checks = run.fake.checks.lock().expect("checks").clone();
    let (token, headers, url) = checks.last().expect("a check");
    assert_eq!(token, FRESH);
    assert_eq!(
        url,
        "https://archestra.example.com/v1/anthropic/profile-123"
    );
    assert_eq!(headers["anthropic-beta"], "oauth-2025-04-20");
    // The proxy takes a subscription only with the person's sign-in beside it.
    assert_eq!(headers["X-Archestra-Virtual-Key"], "Bearer cli_at_identity");
    // Desktop was closed for the changes and opened again after.
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 1);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), 1);

    let meta = run.json("configLibrary/_meta.json");
    assert_eq!(meta["appliedId"], PROFILE_ID);
    assert_eq!(
        meta["entries"],
        json!([
            { "id": MINE, "name": "Mine" },
            { "id": PROFILE_ID, "name": "Archestra Desktop" },
        ])
    );
    let profile = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    let program = crate::layout::program_path(run.home.path());
    assert_eq!(profile["inferenceProvider"], "gateway");
    assert_eq!(profile["inferenceCredentialKind"], "helper-script");
    assert_eq!(
        profile["inferenceCredentialHelper"],
        json!(program.to_string_lossy())
    );
    assert_eq!(
        profile["inferenceCredentialHelperArgs"],
        json!(["token", "--url", BASE_URL, "--for", "claude-desktop"])
    );
    // Desktop keeps what the helper printed for this long, and the helper
    // prints a token of the sign-in that lasts longer.
    assert_eq!(
        profile["inferenceCredentialHelperTtlSec"],
        json!(super::credential::HELPER_TTL_SECONDS)
    );
    const { assert!(super::credential::HELPER_TOKEN_LASTS > super::credential::HELPER_TTL_SECONDS) };
    // The gateway takes its token from the program's sign-in: Desktop has
    // nothing to sign in to, and the profile holds no token.
    assert_eq!(
        profile["managedMcpServers"],
        json!([{
            "name": "prod_gateway",
            "transport": "http",
            "url": "https://archestra.example.com/v1/mcp/prod-gateway",
            "headersHelper": program.to_string_lossy(),
            "headersHelperArgs": [
                "token", "--url", BASE_URL, "--for", "mcp",
                "--resource", "https://archestra.example.com/v1/mcp/prod-gateway",
                "--lasting", "420",
            ],
            "headersHelperTtlSec": 300,
        }])
    );
    assert_eq!(
        profile["allowedPluginMarketplaces"],
        json!([{
            "source": "git",
            "url": "https://archestra.example.com/skill-marketplace/archestra_skl_token123/repo.git",
            "expectedName": "acme-skills",
            "ref": REVISION,
            "installationPreference": "auto_install",
        }])
    );
    assert_eq!(
        run.json("claude_desktop_config.json")["deploymentMode"],
        "3p"
    );
    // The credential is in the store, and in no file Desktop or a person reads.
    assert_eq!(
        run.kept(),
        Some(secret::Kept {
            token: FRESH.to_owned(),
            subscription: true,
        })
    );
    assert!(run.nowhere(FRESH));
    assert!(!run.progress.text().contains(FRESH));

    // A connect again keeps the sign-in the proxy still takes, and with
    // nothing to change it leaves Desktop open.
    run.connect(&plan("all-macos")).expect("again");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 1);

    run.disconnect();
    assert_eq!(run.files(), before);
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 2);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), 2);
    // The Claude sign-in stays for the next connect: a disconnect, a part
    // turned off and a switch of the deployment ask for none again.
    assert_eq!(run.kept().map(|kept| kept.token).as_deref(), Some(FRESH));
    run.connect(&plan("all-macos")).expect("connect again");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    run.disconnect();
    assert_eq!(run.files(), before);
    // Only the end of the setup for good removes it.
    secret::forget(run.home.path(), "claude-code", BASE_URL);
    assert!(run.kept().is_some());
    secret::forget(run.home.path(), super::CLIENT_ID, BASE_URL);
    assert_eq!(run.kept(), None);
}

#[test]
fn the_profile_of_the_installer_is_taken_over_with_its_credential_out_of_the_file() {
    let run = Run::new();
    // What Archestra's installer for Claude Desktop left.
    run.write(
        "configLibrary/_meta.json",
        &json!({
            "appliedId": PROFILE_ID,
            "entries": [{ "id": PROFILE_ID, "name": "Archestra Desktop" }],
        }),
    );
    run.write(
        &format!("configLibrary/{PROFILE_ID}.json"),
        &json!({
            "inferenceProvider": "gateway",
            "inferenceCredentialKind": "static",
            "inferenceGatewayBaseUrl": "https://archestra.example.com/v1/anthropic/profile-123",
            "inferenceGatewayApiKey": INSTALLER,
            "managedMcpServers": [{
                "name": "prod_gateway",
                "transport": "http",
                "url": "https://archestra.example.com/v1/mcp/prod-gateway",
                "oauth": { "mode": "dcr" },
            }],
        }),
    );
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(INSTALLER.to_owned());

    run.connect(&plan("all-macos")).expect("connect");

    // The installer's subscription still works: no sign-in.
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    // Desktop did not run: it was not opened.
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), 0);
    let profile = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(profile.get("inferenceGatewayApiKey"), None);
    assert_eq!(profile["inferenceCredentialKind"], "helper-script");
    assert!(run.nowhere(INSTALLER));
    assert_eq!(
        run.kept().map(|kept| kept.token).as_deref(),
        Some(INSTALLER)
    );

    run.disconnect();
    // The installer's setup was the setup's own: nothing of it comes back.
    let meta = run.json("configLibrary/_meta.json");
    assert_eq!(meta.get("appliedId"), None);
    assert_eq!(meta["entries"], json!([]));
    assert!(run.nowhere(INSTALLER));
    // The subscription the installer had stays for the next connect.
    assert_eq!(
        run.kept().map(|kept| kept.token).as_deref(),
        Some(INSTALLER)
    );
}

/// The installer set Desktop up with the LLM proxy, and the setup of now
/// has none: Desktop must leave the third-party mode, or it would stay on
/// the installer's profile, with its gateway and its credential, and never
/// read the local server that this setup writes. The plan has no step for
/// those places: the connect takes them over as an earlier setup's, and
/// they go once the new setup is in place.
#[test]
fn a_setup_with_no_llm_proxy_takes_desktop_off_the_installers_third_party_mode() {
    let run = Run::new();
    run.installers_setup(PROFILE_ID);
    run.fake.running.store(true, Ordering::SeqCst);

    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");

    // No credential is checked, and no sign-in opens: the plan has none.
    assert!(run.fake.checks.lock().expect("checks").is_empty());
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    let meta = run.json("configLibrary/_meta.json");
    assert_eq!(meta.get("appliedId"), None);
    assert_eq!(meta["entries"], json!([{ "id": MINE, "name": "Mine" }]));
    // The mode goes, and the rest of the file stays.
    assert_eq!(
        run.json("claude_desktop_config.json"),
        json!({ "preferences": { "theme": "dark" } })
    );
    // No credential of the installer stays in a file, also not in the
    // profile that is off the list now.
    assert!(run.nowhere(INSTALLER));
    assert!(run.nowhere(PASSED_ON));
    assert_eq!(
        run.standard_json()["mcpServers"]["prod_gateway"],
        run.local_server()
    );
    // Closed once for all of it, and opened again.
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 1);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), 1);
    // Nothing of the installer's setup waits in the receipt.
    let receipt = crate::connect::receipt::load(run.home.path(), super::CLIENT_ID)
        .expect("read")
        .expect("a receipt");
    assert!(
        receipt
            .undo
            .iter()
            .all(|entry| entry.part != Some(crate::connect::plan::Part::Proxy)),
        "{:?}",
        receipt.undo
    );

    // A disconnect does not bring the third-party mode back.
    run.disconnect();
    assert_eq!(run.json("configLibrary/_meta.json").get("appliedId"), None);
    assert_eq!(
        run.json("claude_desktop_config.json"),
        json!({ "preferences": { "theme": "dark" } })
    );
}

/// The program is not signed in to the deployment, and the setup uses a
/// Claude subscription: its plan only says that the LLM proxy and the
/// tools need the sign-in. It puts nothing in the place of the setup that
/// the installer made, so that setup stays as it is and goes on working,
/// with its subscription for the connect after `archestra login`.
#[test]
fn a_plan_that_only_says_what_it_needs_leaves_the_installers_setup() {
    let run = Run::new();
    run.installers_setup(PROFILE_ID);
    let before = run.files();
    run.fake.running.store(true, Ordering::SeqCst);

    run.connect_taking_over(&plan("no-grant-subscription-macos"))
        .expect("connect");
    assert_eq!(run.files(), before);
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 0);

    run.disconnect();
    assert_eq!(run.files(), before);
}

/// The plan that only said what its parts need left a receipt, beside the
/// installer's setup that it did not touch. The first plan that sets
/// something up takes the installer's setup over all the same: with a
/// receipt that holds nothing of it, Desktop would stay on the installer's
/// profile for good.
#[test]
fn the_installers_setup_is_taken_over_by_the_first_plan_that_sets_something_up() {
    let run = Run::new();
    run.installers_setup(PROFILE_ID);
    run.connect_taking_over(&plan("no-grant-subscription-macos"))
        .expect("the plan that only says what it needs");
    assert_eq!(
        run.json("configLibrary/_meta.json")["appliedId"],
        PROFILE_ID
    );

    // The program is signed in now, and the setup has no LLM proxy.
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the plan with the tools");
    let meta = run.json("configLibrary/_meta.json");
    assert_eq!(meta.get("appliedId"), None, "{meta}");
    assert_eq!(
        run.json("claude_desktop_config.json"),
        json!({ "preferences": { "theme": "dark" } })
    );
    assert!(run.nowhere(INSTALLER));
    assert_eq!(
        run.standard_json()["mcpServers"]["prod_gateway"],
        run.local_server()
    );
    let parts = run.parts();
    assert_eq!(
        (parts[0].0.as_str(), parts[0].1.as_str()),
        ("tools", "done"),
        "{parts:?}"
    );
}

/// The person had Claude Desktop in a third-party mode of their own, and
/// the setup put its profile over it. With the LLM proxy off, the setup's
/// profile goes after the new setup is in place, and the person's own is
/// applied again: Desktop reads no local server there. The tools say so,
/// by what is so at the end of the run, not while its steps ran.
#[test]
fn the_tools_say_what_they_need_once_desktop_is_back_in_the_persons_own_mode() {
    let run = Run::new();
    run.write(
        "configLibrary/_meta.json",
        &json!({ "appliedId": MINE, "entries": [{ "id": MINE, "name": "Mine" }] }),
    );
    run.write(
        &format!("configLibrary/{MINE}.json"),
        &json!({ "inferenceProvider": "bedrock" }),
    );
    run.write(
        "claude_desktop_config.json",
        &json!({ "deploymentMode": "3p" }),
    );
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&plan("all-macos")).expect("connect");
    assert_eq!(
        run.json("configLibrary/_meta.json")["appliedId"],
        PROFILE_ID
    );

    run.connect(&plan("all-macos").without_parts(&[Part::Proxy]))
        .expect("the LLM proxy off");
    assert_eq!(run.json("configLibrary/_meta.json")["appliedId"], MINE);
    assert_eq!(
        run.json("claude_desktop_config.json")["deploymentMode"],
        "3p"
    );
    let tools = run
        .parts()
        .into_iter()
        .find(|(part, _, _)| part == "tools")
        .expect("the tools");
    assert_eq!(tools.1, "needs_step", "{tools:?}");
    assert!(
        tools
            .2
            .as_deref()
            .is_some_and(|text| text.contains("third-party mode with another profile")),
        "{tools:?}"
    );
}

/// The person ran an installer of another deployment after this setup was
/// in place, and its profile is the applied one. A refresh of the setup
/// does not take that choice out: not the profile, its line in the list or
/// the mode. The tools say that Desktop does not read them there.
#[test]
fn an_installer_that_ran_after_the_setup_keeps_its_profile() {
    const OTHER: &str = "https://other.example.com/v1/anthropic/profile-9";
    let others = super::uuid5_of_url(&format!("archestra-desktop:{OTHER}"));
    let file = format!("configLibrary/{others}.json");
    let installed_after = |run: &Run| {
        let mut entries = vec![json!({ "id": MINE, "name": "Mine" })];
        if run.desktop_dir().join("configLibrary/_meta.json").exists() {
            entries.push(json!({ "id": PROFILE_ID, "name": "Archestra Desktop" }));
        }
        entries.push(json!({ "id": others, "name": "Other" }));
        run.write(
            "configLibrary/_meta.json",
            &json!({ "appliedId": others, "entries": entries }),
        );
        run.write(
            &file,
            &json!({ "inferenceProvider": "gateway", "inferenceGatewayBaseUrl": OTHER }),
        );
        run.write(
            "claude_desktop_config.json",
            &json!({ "deploymentMode": "3p" }),
        );
    };
    let listed = |run: &Run| {
        run.json("configLibrary/_meta.json")["entries"]
            .as_array()
            .expect("entries")
            .iter()
            .any(|entry| entry["id"] == others.as_str())
    };

    // The setup has only the local server.
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    installed_after(&run);
    let before = run.files();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the refresh");
    assert_eq!(run.files(), before);
    let parts = run.parts();
    assert_eq!(
        (parts[0].0.as_str(), parts[0].1.as_str()),
        ("tools", "needs_step"),
        "{parts:?}"
    );

    // The setup has a profile: it is applied again, and the other one stays
    // whole, its file with its line, also once the LLM proxy is off.
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect_taking_over(&plan("all-macos"))
        .expect("connect");
    installed_after(&run);
    run.connect_taking_over(&plan("all-macos"))
        .expect("the refresh");
    assert_eq!(
        run.json("configLibrary/_meta.json")["appliedId"],
        PROFILE_ID
    );
    assert!(listed(&run) && run.desktop_dir().join(&file).exists());
    installed_after(&run);
    run.connect_taking_over(&plan("all-macos").without_parts(&[Part::Proxy]))
        .expect("the LLM proxy off");
    assert!(listed(&run) && run.desktop_dir().join(&file).exists());
    // The mode was this setup's, and it went after the tools were written:
    // Desktop reads them now, and their part says so.
    // (The setup made the file that held it.)
    assert!(
        !run.desktop_dir()
            .join("claude_desktop_config.json")
            .exists()
    );
    let parts = run.parts();
    assert!(
        parts
            .iter()
            .any(|(part, state, _)| part == "tools" && state == "done"),
        "{parts:?}"
    );
}

/// What an installer put over a setup is taken over all the same when it
/// is not a later choice of another deployment: the installer of the same
/// deployment, a connect that moves Desktop to the deployment of the
/// installer, and a setup that writes the installer's own file.
#[test]
fn an_installer_that_ran_after_the_setup_is_taken_over_where_the_setup_is_meant() {
    let third_party_is_gone = |run: &Run| {
        assert_eq!(
            run.json("claude_desktop_config.json"),
            json!({ "preferences": { "theme": "dark" } })
        );
        assert_eq!(run.json("configLibrary/_meta.json").get("appliedId"), None);
        assert!(run.nowhere(INSTALLER));
    };

    // The installer of the same deployment ran again.
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    run.installers_setup(PROFILE_ID);
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the refresh");
    third_party_is_gone(&run);
    assert_eq!(run.parts()[0].1, "done");

    // So did it before the deployment moved to another address.
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    let mut before_the_move = crate::connect::receipt::load(run.env.home(), super::CLIENT_ID)
        .expect("load")
        .expect("a receipt");
    before_the_move.base_url = "https://old.example.com".to_owned();
    assert!(before_the_move.deployment_id.is_some());
    before_the_move.save(run.env.home()).expect("save");
    run.installers_setup(PROFILE_ID);
    let file = format!("configLibrary/{PROFILE_ID}.json");
    let mut at_the_old_address = run.json(&file);
    at_the_old_address["inferenceGatewayBaseUrl"] = json!("https://old.example.com/v1/anthropic/p");
    at_the_old_address["managedMcpServers"][0]["url"] = json!("https://old.example.com/v1/mcp/g");
    run.write(&file, &at_the_old_address);
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the refresh at the new address");
    third_party_is_gone(&run);

    // The receipt is of another deployment, and the connect moves Desktop
    // to the one of the installer.
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    let mut of_another = crate::connect::receipt::load(run.env.home(), super::CLIENT_ID)
        .expect("load")
        .expect("a receipt");
    of_another.base_url = "https://other.example.com".to_owned();
    of_another.deployment_id = Some("another".to_owned());
    of_another.save(run.env.home()).expect("save");
    run.installers_setup(PROFILE_ID);
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the move");
    third_party_is_gone(&run);

    // The installer of another deployment wrote the file that the setup
    // writes too once its LLM proxy is on. With the LLM proxy off again,
    // Desktop is not held in the third-party mode with no profile.
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    run.installers_setup(PROFILE_ID);
    let file = format!("configLibrary/{PROFILE_ID}.json");
    let mut others = run.json(&file);
    others["inferenceGatewayBaseUrl"] = json!("https://other.example.com/v1/anthropic/p");
    others["managedMcpServers"][0]["url"] = json!("https://other.example.com/v1/mcp/g");
    run.write(&file, &others);
    let before = run.files();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the refresh leaves it");
    assert_eq!(run.files(), before);
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect_taking_over(&plan("all-macos"))
        .expect("the LLM proxy on");
    run.connect_taking_over(&plan("all-macos").without_parts(&[Part::Proxy]))
        .expect("the LLM proxy off");
    third_party_is_gone(&run);
}

/// An installer of the same deployment ran over a setup with the LLM proxy:
/// what it wrote goes with the setup, a key among the headers too, both
/// with the LLM proxy off and with a disconnect. A profile under an id of
/// before goes from the list with its file, and the profile that the
/// person had before the setup is applied again.
#[test]
fn what_an_installer_wrote_over_a_setup_with_the_llm_proxy_goes_with_it() {
    const PROXY: &str = "https://archestra.example.com/v1/anthropic/profile-123";
    const MARKETPLACE: &str = "archestra_skl_of_the_installer";
    let of_before = super::uuid5_of_url(&format!("archestra-desktop:{PROXY}"));
    let connected = || {
        let run = Run::new();
        run.write(
            "configLibrary/_meta.json",
            &json!({ "appliedId": MINE, "entries": [{ "id": MINE, "name": "Mine" }] }),
        );
        run.write(
            &format!("configLibrary/{MINE}.json"),
            &json!({ "inferenceProvider": "bedrock" }),
        );
        run.fake
            .accepted
            .lock()
            .expect("accepted")
            .push(FRESH.to_owned());
        run.connect_taking_over(&plan("all-macos"))
            .expect("connect");
        run
    };
    let tools_only = plan("all-macos").without_parts(&[Part::Proxy]);

    let run = connected();
    run.installers_setup(PROFILE_ID);
    run.connect_taking_over(&tools_only)
        .expect("the LLM proxy off");
    assert!(run.nowhere(INSTALLER) && run.nowhere(PASSED_ON));

    // An installer that ran twice copied the profile of its first run. It
    // can write a marketplace that the setup does not have, with a token.
    let with_a_copy = |run: &Run| {
        run.installers_setup(PROFILE_ID);
        let file = format!("configLibrary/{PROFILE_ID}.json");
        let mut profile = run.json(&file);
        run.write(&format!("{file}.before-archestra"), &profile);
        profile["allowedPluginMarketplaces"] = json!([{
            "source": "git",
            "url": format!("https://archestra.example.com/skills/{MARKETPLACE}/repo.git"),
        }]);
        run.write(&file, &profile);
    };
    let no_credential = |run: &Run| {
        [INSTALLER, PASSED_ON, MARKETPLACE]
            .iter()
            .all(|text| run.nowhere(text))
    };
    let run = connected();
    with_a_copy(&run);
    run.disconnect();
    assert!(no_credential(&run));

    // With the LLM proxy and the tools off, the plan has only notes.
    let run = connected();
    with_a_copy(&run);
    run.connect_taking_over(&plan("all-macos").without_parts(&[
        Part::Proxy,
        Part::Tools,
        Part::Skills,
        Part::Plugins,
    ]))
    .expect("only notes");
    assert!(no_credential(&run));

    let run = connected();
    run.installers_setup(PROFILE_ID);
    run.disconnect();
    assert!(run.nowhere(INSTALLER) && run.nowhere(PASSED_ON));

    let earlier_installer = |run: &Run| {
        run.write(
            "configLibrary/_meta.json",
            &json!({
                "appliedId": of_before,
                "entries": [
                    { "id": MINE, "name": "Mine" },
                    { "id": PROFILE_ID, "name": "Archestra Desktop" },
                    { "id": of_before, "name": "Archestra Desktop" },
                ],
            }),
        );
        run.write(
            &format!("configLibrary/{of_before}.json"),
            &json!({
                "inferenceGatewayBaseUrl": PROXY,
                "inferenceGatewayApiKey": INSTALLER,
            }),
        );
    };
    let run = connected();
    earlier_installer(&run);
    run.connect_taking_over(&plan("all-macos"))
        .expect("the refresh");
    assert_eq!(
        run.json("configLibrary/_meta.json"),
        json!({
            "appliedId": PROFILE_ID,
            "entries": [
                { "id": MINE, "name": "Mine" },
                { "id": PROFILE_ID, "name": "Archestra Desktop" },
            ],
        })
    );
    assert!(run.nowhere(INSTALLER));

    let run = connected();
    earlier_installer(&run);
    run.connect_taking_over(&tools_only)
        .expect("the LLM proxy off");
    assert_eq!(
        run.json("configLibrary/_meta.json"),
        json!({ "appliedId": MINE, "entries": [{ "id": MINE, "name": "Mine" }] })
    );
    assert!(run.nowhere(INSTALLER));

    let run = connected();
    earlier_installer(&run);
    run.disconnect();
    assert_eq!(
        run.json("configLibrary/_meta.json"),
        json!({ "appliedId": MINE, "entries": [{ "id": MINE, "name": "Mine" }] })
    );
    assert!(run.nowhere(INSTALLER));
}

/// A setup with only the local server, and an installer that ran after it:
/// the installer's setup is not this program's. A disconnect leaves it as
/// it is and says so, with what to delete.
#[test]
fn a_disconnect_says_that_the_setup_of_an_installer_stays() {
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    run.installers_setup(PROFILE_ID);
    let names = [
        "configLibrary/_meta.json".to_owned(),
        "claude_desktop_config.json".to_owned(),
        format!("configLibrary/{PROFILE_ID}.json"),
    ];
    let before: Vec<Value> = names.iter().map(|name| run.json(name)).collect();
    // A refresh with only notes, as with the program signed out, leaves it
    // too: Desktop works through it.
    run.connect_taking_over(&plan("no-grant-subscription-macos"))
        .expect("only notes");
    let after: Vec<Value> = names.iter().map(|name| run.json(name)).collect();
    assert_eq!(after, before);
    assert!(!run.progress.text().contains("An installer of Archestra"));

    run.disconnect();
    let after: Vec<Value> = names.iter().map(|name| run.json(name)).collect();
    assert_eq!(after, before);
    let said = run.progress.text();
    assert!(
        said.contains(&format!(
            "{PROFILE_ID}.json (for https://archestra.example.com)"
        )) && said.contains("An installer of Archestra")
            && said.contains("and take deploymentMode out of"),
        "{said}"
    );
    assert!(!said.contains(INSTALLER) && !said.contains(PASSED_ON));

    // With no installer's setup there is nothing to say.
    let run = Run::new();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    run.disconnect();
    assert!(!run.progress.text().contains("An installer of Archestra"));
}

/// An installer's copy of a profile under an id of before goes with the
/// setup when it is of the same deployment, and stays when it is of
/// another one.
#[test]
fn the_copies_of_an_installer_go_with_the_setup_of_their_deployment() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&plan("all-macos")).expect("connect");
    let copy = |run: &Run, address: &str| {
        let id = super::uuid5_of_url(&format!("archestra-desktop:{address}"));
        let name = format!("{id}.json.before-archestra");
        run.write(
            &format!("configLibrary/{name}"),
            &json!({ "inferenceGatewayBaseUrl": address, "inferenceGatewayApiKey": INSTALLER }),
        );
        // Joined folder by folder: the program prints this path, on Windows
        // with backslashes alone.
        run.desktop_dir().join("configLibrary").join(name)
    };
    // The LLM proxy of the deployment has a host of its own.
    let mut receipt = crate::connect::receipt::load(run.env.home(), super::CLIENT_ID)
        .expect("load")
        .expect("a receipt");
    assert!(
        receipt
            .origins
            .contains(&"https://archestra.example.com".to_owned())
    );
    receipt.origins.push("https://llm.example.com".to_owned());
    receipt.save(run.env.home()).expect("save");
    let own = copy(&run, "https://llm.example.com/v1/anthropic/p");
    let others = copy(&run, "https://other.example.com/v1/anthropic/p");
    run.disconnect();
    assert!(!own.exists() && others.exists());
    let said = run.progress.text();
    assert!(
        said.contains(&format!(
            "{} (for https://other.example.com)",
            others.display()
        )),
        "{said}"
    );
    // The profile that Desktop has on is not that installer's.
    assert!(!said.contains("deploymentMode"), "{said}");
}

/// The hosts of a deployment are those of its own places, with the gateway
/// of a setup without the program's sign-in, and not one that a text of the
/// organization names.
#[test]
fn the_hosts_of_a_deployment_are_those_of_its_own_places() {
    let mut plan = plan("all-macos");
    plan.base_url = "https://moved.example.com".to_owned();
    let mut servers = plan.steps[0].clone();
    let mut text = servers.clone();
    let set = |name: &str, value: Value| {
        serde_json::from_value(json!({
            "type": "jsonSet",
            "file": { "base": "claudeDesktopDir", "path": "x.json" },
            "at": [name],
            "value": value,
        }))
        .expect("an action")
    };
    servers.action = set(
        "managedMcpServers",
        json!([{ "name": "g", "url": "https://mcp.example.com/v1/mcp/g" }]),
    );
    text.action = set(
        "organizationInstructions",
        json!("Use https://staging.example.com for tests."),
    );
    plan.steps.extend([servers, text]);
    let origins = super::profile::origins_of(&plan);
    for host in ["archestra", "moved", "mcp"] {
        let origin = format!("https://{host}.example.com");
        assert!(origins.contains(&origin), "{origin}: {origins:?}");
    }
    assert!(!origins.iter().any(|origin| origin.contains("staging")));
}

/// Desktop was on a profile of the person's own when an installer ran. A
/// run that leaves it with no profile applied does not guess that they want
/// theirs back, and tells them where it is.
#[test]
fn a_run_that_leaves_no_profile_applied_tells_of_the_persons_own() {
    let installed = |before: &str| {
        let run = Run::new();
        run.fake
            .accepted
            .lock()
            .expect("accepted")
            .push(FRESH.to_owned());
        run.installers_setup(PROFILE_ID);
        run.write(
            &format!("configLibrary/{MINE}.json"),
            &json!({ "inferenceProvider": "bedrock" }),
        );
        run.write(
            "configLibrary/_meta.json.before-archestra",
            &json!({ "appliedId": before, "entries": [{ "id": before, "name": "Mine" }] }),
        );
        run
    };
    let told = |run: &Run| {
        run.progress
            .text()
            .matches("the profile \"Mine\" was the selected one")
            .count()
    };

    // The tools alone take the installer's profile out at once.
    let run = installed(MINE);
    for _ in 0..2 {
        run.connect_taking_over(&plan("mcp-only-macos"))
            .expect("the tools alone");
        assert_eq!(told(&run), 1, "{}", run.progress.text());
    }
    assert_eq!(
        run.json("configLibrary/_meta.json"),
        json!({ "entries": [{ "id": MINE, "name": "Mine" }] })
    );

    // With the LLM proxy, Desktop has the setup's profile until that goes.
    let run = installed(MINE);
    for _ in 0..2 {
        run.connect_taking_over(&plan("all-macos"))
            .expect("connect");
    }
    assert_eq!(told(&run), 0, "{}", run.progress.text());
    run.disconnect();
    assert_eq!(told(&run), 1, "{}", run.progress.text());

    // An installer that ran over a setup of Archestra's.
    let run = installed(PROFILE_ID);
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("the tools alone");
    assert_eq!(told(&run), 0);
}

/// The third-party mode needs a profile. The steps to remove an installer's
/// setup that stays take both out. A profile of the person's own from
/// before is theirs to choose, whatever mode the installer's copy has.
#[test]
fn the_steps_to_remove_an_installers_setup_leave_no_mode_without_a_profile() {
    let said = |own: bool, mode: &str| {
        let run = Run::new();
        run.connect_taking_over(&plan("mcp-only-macos"))
            .expect("connect");
        run.installers_setup(PROFILE_ID);
        // An installer without the LLM proxy writes 1p.
        run.write(
            "claude_desktop_config.json",
            &json!({ "deploymentMode": mode }),
        );
        if own {
            run.write(
                &format!("configLibrary/{MINE}.json"),
                &json!({ "inferenceProvider": "bedrock" }),
            );
            run.write(
                "configLibrary/_meta.json.before-archestra",
                &json!({ "appliedId": MINE, "entries": [{ "id": MINE, "name": "Mine" }] }),
            );
        }
        run.disconnect();
        run.progress.text()
    };
    let choice = format!("If you want Claude Desktop to use it, set appliedId to {MINE} instead");
    for (own, mode) in [(true, "3p"), (true, "1p"), (false, "3p"), (false, "1p")] {
        let text = said(own, mode);
        assert_eq!(text.contains(&choice), own, "{text}");
        assert_eq!(
            text.contains("and take deploymentMode out of"),
            mode == "3p",
            "{text}"
        );
    }
}

/// With only some parts going, the receipt gets no entry for what an
/// installer wrote: a part that the setup never had would count as on, and
/// keep the setup from being disconnected with its last own part.
#[test]
fn a_part_that_goes_leaves_no_entry_of_an_installer_in_the_receipt() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&plan("all-macos").without_parts(&[Part::Skills, Part::Plugins]))
        .expect("connect");
    let file = format!("configLibrary/{PROFILE_ID}.json");
    let mut profile = run.json(&file);
    profile["allowedPluginMarketplaces"] =
        json!([{ "source": "git", "url": "https://archestra.example.com/skills/t/repo.git" }]);
    run.write(&file, &profile);

    let receipt = || crate::connect::receipt::load(run.env.home(), super::CLIENT_ID).expect("load");
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    session
        .disconnect_parts(&[Part::Tools])
        .expect("the tools off");
    let left = receipt().expect("the rest");
    assert!(
        left.undo
            .iter()
            .all(|entry| entry.part != Some(Part::Skills)),
        "{:?}",
        left.undo
    );
    // The LLM proxy next: the token of the installer goes with the profile,
    // whatever part it is of.
    session
        .disconnect_parts(&[Part::Proxy])
        .expect("the LLM proxy off");
    assert!(run.nowhere("https://archestra.example.com/skills/t/repo.git"));
}

/// A connect that died left keys in the setup's profile, and an installer
/// wrote the same file after it. The recovery takes back what the dead run
/// wrote, never what the installer did: Desktop runs on that.
#[test]
fn a_recovery_leaves_what_an_installer_wrote_after_the_run_that_died() {
    use crate::connect::{Stop, StopAt};
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    let all = plan("all-macos");
    let headers = all
        .steps
        .iter()
        .position(|step| step.id == "claude-desktop.proxy.headers")
        .expect("the headers");
    run.crash.set(Some(Stop {
        step: headers,
        at: StopAt::AfterChange,
    }));
    run.connect(&all).expect_err("the run dies");
    run.crash.set(None);
    run.installers_setup(PROFILE_ID);
    let file = format!("configLibrary/{PROFILE_ID}.json");
    let mut installed = run.json(&file);
    installed["inferenceGatewayBaseUrl"] = json!("https://other.example.com/v1/anthropic/p");
    run.write(&file, &installed);

    let engine = run.engine();
    let session = engine.open(app()).expect("the next run");
    assert!(session.recovered().is_some());
    drop(session);
    // (A value that both wrote the same cannot be told apart.)
    installed
        .as_object_mut()
        .expect("a profile")
        .remove("inferenceProvider");
    assert_eq!(run.json(&file), installed);
}

/// The first installers named their profile by an address of the setup,
/// not by the id that the setup has now. Such a profile is the installer's
/// as much: a connect takes Desktop off it, and it goes as a whole, with
/// the credential in it. A disconnect does not apply it again.
#[test]
fn a_profile_that_the_first_installers_named_by_an_address_is_taken_over_too() {
    const PROXY: &str = "https://archestra.example.com/v1/anthropic/profile-123";
    // What `uuid.uuid5(uuid.NAMESPACE_URL, 'archestra-desktop:managed')`
    // gives: the id of now, and the check of the ids of before.
    assert_eq!(super::uuid5_of_url("archestra-desktop:managed"), PROFILE_ID);
    let of_before = super::uuid5_of_url(&format!("archestra-desktop:{PROXY}"));
    let installed = |run: &Run| {
        run.write(
            "configLibrary/_meta.json",
            &json!({
                "appliedId": of_before,
                "entries": [
                    { "id": MINE, "name": "Mine" },
                    { "id": of_before, "name": "Archestra Desktop" },
                ],
            }),
        );
        run.write(
            &format!("configLibrary/{of_before}.json"),
            &json!({
                "inferenceProvider": "gateway",
                "inferenceGatewayBaseUrl": PROXY,
                "inferenceGatewayApiKey": INSTALLER,
            }),
        );
        run.write(
            "claude_desktop_config.json",
            &json!({ "deploymentMode": "3p", "preferences": { "theme": "dark" } }),
        );
    };
    let gone = |run: &Run| {
        let meta = run.json("configLibrary/_meta.json");
        assert_eq!(meta.get("appliedId"), None, "{meta}");
        assert_eq!(meta["entries"], json!([{ "id": MINE, "name": "Mine" }]));
        assert_eq!(
            run.json("claude_desktop_config.json"),
            json!({ "preferences": { "theme": "dark" } })
        );
        assert!(
            !run.desktop_dir()
                .join(format!("configLibrary/{of_before}.json"))
                .exists()
        );
        assert!(run.nowhere(INSTALLER));
    };

    // A setup with no LLM proxy: Desktop leaves the third-party mode.
    let run = Run::new();
    installed(&run);
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    gone(&run);

    // A setup with the LLM proxy: its own profile takes the place of the
    // one of before, and a disconnect leaves nothing of either.
    let run = Run::new();
    installed(&run);
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect_taking_over(&plan("all-macos"))
        .expect("connect");
    let meta = run.json("configLibrary/_meta.json");
    assert_eq!(meta["appliedId"], PROFILE_ID);
    assert_eq!(
        meta["entries"],
        json!([
            { "id": MINE, "name": "Mine" },
            { "id": PROFILE_ID, "name": "Archestra Desktop" },
        ])
    );
    assert!(
        !run.desktop_dir()
            .join(format!("configLibrary/{of_before}.json"))
            .exists()
    );
    run.disconnect();
    gone(&run);

    // A profile of the person's own with such a name of a file, and no
    // address that makes its id: it stays, with the mode.
    let run = Run::new();
    installed(&run);
    run.write(
        &format!("configLibrary/{of_before}.json"),
        &json!({ "inferenceProvider": "bedrock" }),
    );
    let before = run.files();
    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    run.disconnect();
    assert_eq!(run.files(), before);
}

/// A third-party mode with another profile than the setup's is the
/// person's own: a setup with no LLM proxy leaves the mode and the list as
/// they are. Only the credentials that the installer wrote into its own
/// profile go. Desktop reads no local server in that mode: the tools are
/// written for when it leaves the mode, and their part says what it needs
/// in place of "connected".
#[test]
fn a_third_party_mode_of_the_persons_own_stays() {
    let run = Run::new();
    run.installers_setup(MINE);
    let meta = run.json("configLibrary/_meta.json");
    let config = run.json("claude_desktop_config.json");

    run.connect_taking_over(&plan("mcp-only-macos"))
        .expect("connect");
    assert_eq!(run.json("configLibrary/_meta.json"), meta);
    assert_eq!(run.json("claude_desktop_config.json"), config);
    assert_eq!(
        run.standard_json()["mcpServers"]["prod_gateway"],
        run.local_server()
    );
    let parts = run.parts();
    assert_eq!(
        (parts[0].0.as_str(), parts[0].1.as_str()),
        ("tools", "needs_step"),
        "{parts:?}"
    );
    assert!(
        parts[0]
            .2
            .as_deref()
            .is_some_and(|text| text.contains("third-party mode with another profile")),
        "{parts:?}"
    );
    assert!(run.nowhere(INSTALLER));
    assert!(run.nowhere(PASSED_ON));
    // The rest of the installer's profile is as it was.
    let left = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(left["inferenceProvider"], "gateway");

    run.disconnect();
    assert_eq!(run.json("configLibrary/_meta.json"), meta);
    assert_eq!(run.json("claude_desktop_config.json"), config);
}

/// With the LLM proxy, the plan has a step for each place that holds
/// Desktop in the third-party mode: the setup takes them over, and a
/// disconnect takes Desktop out of the mode that the installer turned on.
#[test]
fn the_installers_third_party_mode_goes_with_the_setup_that_took_it_over() {
    let run = Run::new();
    run.installers_setup(PROFILE_ID);
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(INSTALLER.to_owned());

    run.connect_taking_over(&plan("all-macos"))
        .expect("connect");

    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    assert_eq!(
        run.json("configLibrary/_meta.json")["appliedId"],
        PROFILE_ID
    );
    assert_eq!(
        run.json("claude_desktop_config.json")["deploymentMode"],
        "3p"
    );
    let profile = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(profile.get("inferenceGatewayApiKey"), None);
    assert_eq!(profile["inferenceCredentialKind"], "helper-script");
    // No credential of the installer is in a file: not in the profile, and
    // not in the receipt as a value to put back.
    assert!(run.nowhere(INSTALLER));
    assert!(run.nowhere(PASSED_ON));

    run.disconnect();
    let meta = run.json("configLibrary/_meta.json");
    assert_eq!(meta.get("appliedId"), None);
    assert_eq!(meta["entries"], json!([{ "id": MINE, "name": "Mine" }]));
    assert_eq!(
        run.json("claude_desktop_config.json"),
        json!({ "preferences": { "theme": "dark" } })
    );
    // The file that the installer made is off the list, and nothing of a
    // setup is in it: a disconnect puts no value of the installer back.
    assert_eq!(
        run.json(&format!("configLibrary/{PROFILE_ID}.json")),
        json!({})
    );
    assert!(run.nowhere(PASSED_ON));
}

/// The same with no entry taken over, as a connect makes it where the
/// installer's profile is on disk and a receipt is not: the profile is the
/// setup's own file, and a value in the place of a step is never kept as
/// the person's. The key that the installer wrote among the headers stays
/// out of the receipt, and a disconnect does not write it back.
#[test]
fn a_value_in_the_setups_own_profile_is_never_kept_as_the_persons() {
    let run = Run::new();
    run.installers_setup(PROFILE_ID);
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(INSTALLER.to_owned());

    run.connect(&plan("all-macos")).expect("connect");
    assert!(run.nowhere(PASSED_ON));

    run.disconnect();
    assert!(run.nowhere(PASSED_ON));
    let left = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(left.get("inferenceCustomHeaders"), None, "{left}");
    assert_eq!(left.get("inferenceCredentialKind"), None, "{left}");
}

#[test]
fn a_key_the_proxy_refuses_changes_nothing() {
    let run = Run::new();
    run.write(
        "claude_desktop_config.json",
        &json!({ "deploymentMode": "any" }),
    );
    let before = run.files();
    run.fake.running.store(true, Ordering::SeqCst);

    let refused = run
        .connect(&plan("virtual-key-windows"))
        .expect_err("refused");
    assert!(refused.contains("did not take the key"), "{refused}");
    assert_eq!(run.files(), before);
    assert_eq!(run.kept(), None);
    // Desktop stayed open: nothing was changed.
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 0);

    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push("arch_virtual_key_value".to_owned());
    run.connect(&plan("virtual-key-windows")).expect("connect");
    assert_eq!(
        run.kept(),
        Some(secret::Kept {
            token: "arch_virtual_key_value".to_owned(),
            subscription: false,
        })
    );
    assert!(run.nowhere("arch_virtual_key_value"));
    run.disconnect();
    assert_eq!(run.files(), before);
    // A key of Archestra is the setup's own: it goes with it.
    assert_eq!(run.kept(), None);
}

/// A new setup brings a new key. Its connect keeps the key before the
/// first change of a file; when the run then fails, the rollback puts the
/// files of the setup of before back, and its key with them. Left in the
/// store, the key of the failed setup, which Archestra revokes, would be
/// what Claude Desktop sends from then on.
#[test]
fn a_run_that_fails_puts_the_key_of_the_setup_of_before_back() {
    let run = Run::new();
    let first = plan("virtual-key-windows");
    let mut second = first.clone();
    for step in &mut second.steps {
        match &mut step.action {
            crate::connect::plan::Action::ClaudeDesktopCredential(credential) => {
                credential.key = Some("arch_key_of_the_new_setup".to_owned());
            }
            // A change of the profile, so that the run closes Desktop.
            crate::connect::plan::Action::JsonSet(set)
                if step.id == "claude-desktop.proxy.model-discovery" =>
            {
                set.value = json!(false);
            }
            _ => {}
        }
    }
    run.fake.accepted.lock().expect("accepted").extend([
        "arch_virtual_key_value".to_owned(),
        "arch_key_of_the_new_setup".to_owned(),
    ]);
    run.connect(&first).expect("connect");
    let connected = run.files();
    let key_of = |run: &Run| run.kept().map(|kept| kept.token);
    assert_eq!(key_of(&run).as_deref(), Some("arch_virtual_key_value"));

    // The proxy takes the new key, and then Claude Desktop does not quit.
    run.fake.running.store(true, Ordering::SeqCst);
    run.fake.stays_open.store(true, Ordering::SeqCst);
    let failed = run.connect(&second).expect_err("Claude Desktop stays open");
    assert!(failed.contains("did not quit"), "{failed}");
    assert_eq!(run.files(), connected);
    assert_eq!(key_of(&run).as_deref(), Some("arch_virtual_key_value"));

    // A run that goes through keeps the new key.
    run.fake.stays_open.store(false, Ordering::SeqCst);
    run.connect(&second).expect("it quits now");
    assert_eq!(key_of(&run).as_deref(), Some("arch_key_of_the_new_setup"));
}

/// Claude Desktop that is signed in to Claude.ai reads no connector of a
/// profile (it says so in its log): a setup with no LLM proxy writes none,
/// and names this program as a local MCP server in Desktop's own file.
#[test]
fn a_setup_of_the_tools_alone_is_a_local_server_and_no_profile() {
    let run = Run::new();
    // The person's own file there, with a server of their own.
    let mine = json!({ "command": "node", "args": ["server.js"] });
    let own = run.standard_config();
    std::fs::create_dir_all(own.parent().expect("folder")).expect("folder");
    std::fs::write(
        &own,
        format!(
            "{:#}\n",
            json!({ "preferences": { "theme": "dark" }, "mcpServers": { "mine": mine } })
        ),
    )
    .expect("write");
    let before = run.files();
    run.fake.running.store(true, Ordering::SeqCst);

    run.connect(&plan("mcp-only-macos")).expect("connect");

    assert!(run.fake.checks.lock().expect("checks").is_empty());
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    // Nothing for a mode that Desktop is not in.
    assert!(!run.desktop_dir().exists());
    let config = run.standard_json();
    assert_eq!(config["mcpServers"]["prod_gateway"], run.local_server());
    assert_eq!(config["mcpServers"]["mine"], mine);
    assert_eq!(config["preferences"], json!({ "theme": "dark" }));
    // Desktop reads the file at its start: closed for the change, opened after.
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 1);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), 1);
    assert_eq!(
        run.parts(),
        [(
            "tools".to_owned(),
            "done".to_owned(),
            Some("Added as \"prod_gateway\"".to_owned())
        )]
    );

    run.disconnect();
    assert_eq!(run.files(), before);
}

/// The system starts Claude Desktop, not a shell: its Code sessions read
/// Claude Code's folder in the home folder, whatever `CLAUDE_CONFIG_DIR`
/// the shell that runs the program has. The allow rules go there, and a
/// later run from the tray icon, which has no such variable, finds the
/// same folder.
#[test]
fn the_allow_rules_go_to_the_folder_that_desktop_reads_whatever_the_shell_says() {
    let mut run = Run::new();
    let other = run.home.path().join("work-claude");
    let shell = run.env.clone().with("CLAUDE_CONFIG_DIR", &other);
    let tray = std::mem::replace(&mut run.env, shell);

    run.connect(&plan("mcp-only-macos")).expect("connect");
    assert!(!other.exists(), "nothing for a folder Desktop never reads");
    let settings: Value = serde_json::from_slice(
        &std::fs::read(run.home.path().join(".claude/settings.json")).expect("settings"),
    )
    .expect("json");
    assert!(
        settings["permissions"]["allow"]
            .as_array()
            .is_some_and(|rules| !rules.is_empty()),
        "{settings}"
    );

    // The tray icon's run, with no such variable, is the same setup.
    run.env = tray;
    run.connect(&plan("mcp-only-macos"))
        .expect("the same folder");
    run.disconnect();
    assert!(!run.home.path().join(".claude/settings.json").exists());
}

/// Claude Code and Claude Desktop set the same allow rules of one gateway
/// in Claude Code's settings. A rule stays while either setup needs it and
/// goes with the last of them, whichever connected first.
#[test]
fn the_allow_rules_shared_with_claude_code_go_with_the_last_setup() {
    use crate::connect::undo::Undo;
    let run = Run::new();
    let before = run.files();
    let home = run.home.path();
    let rules = || -> Vec<String> {
        std::fs::read(home.join(".claude/settings.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|settings| settings["permissions"]["allow"].as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|rule| rule.as_str().map(str::to_owned))
            .collect()
    };
    let list_of = |client: &str| {
        crate::connect::receipt::load(home, client)
            .expect("read")
            .expect("a receipt")
            .undo
            .into_iter()
            .find_map(|entry| match entry.undo {
                Undo::JsonListItems(list) => Some(list),
                _ => None,
            })
            .expect("the allow rules")
    };
    let leave_as_claude_code = || {
        let engine = run.engine();
        let code = super::super::apps::find("claude-code")
            .expect("Claude Code")
            .spec();
        let mut session = engine.open(code).expect("open");
        session.disconnect(None).expect("disconnect");
    };

    run.connect(&plan("mcp-only-macos")).expect("connect");
    let wanted = rules();
    assert!(!wanted.is_empty());
    assert_eq!(list_of(super::CLIENT_ID).added, wanted);

    // Claude Code has the same rules for the same gateway: a setup of its
    // own that keeps them, as its connect would leave it.
    let mut code = crate::connect::receipt::load(home, super::CLIENT_ID)
        .expect("read")
        .expect("a receipt");
    code.client_id = "claude-code".to_owned();
    code.undo
        .retain(|entry| matches!(entry.undo, Undo::JsonListItems(_)));
    code.parts.clear();
    code.save(home).expect("save");

    // Claude Desktop leaves first: Claude Code still needs the rules.
    run.disconnect();
    assert_eq!(rules(), wanted);

    // Claude Desktop connects again, after Claude Code: the rules are
    // there, and it shares them. It adds none of its own.
    run.connect(&plan("mcp-only-macos")).expect("connect again");
    assert_eq!(rules(), wanted);
    let shared = list_of(super::CLIENT_ID);
    assert!(shared.added.is_empty(), "{shared:?}");
    assert_eq!(shared.borrowed, wanted);

    // Claude Code leaves first this time: Claude Desktop still needs them.
    leave_as_claude_code();
    assert_eq!(rules(), wanted);

    // The last setup takes the rules with it, and the file made for them.
    run.disconnect();
    assert!(rules().is_empty());
    assert_eq!(run.files(), before);
}

/// The gateway of Claude Desktop's setup gets another name, and with it
/// other allow rules. The rules of before that Claude Code shares stay in
/// its settings: an update of one app's setup takes nothing from the
/// other's.
#[test]
fn an_update_leaves_the_allow_rules_that_claude_code_shares() {
    use crate::connect::undo::Undo;
    let run = Run::new();
    let home = run.home.path();
    let rules = || -> Vec<String> {
        std::fs::read(home.join(".claude/settings.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|settings| settings["permissions"]["allow"].as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|rule| rule.as_str().map(str::to_owned))
            .collect()
    };
    run.connect(&plan("mcp-only-macos")).expect("connect");
    let first = rules();
    assert!(first.iter().all(|rule| rule.contains("prod_gateway")));

    // Claude Code shares them.
    let mut code = crate::connect::receipt::load(home, super::CLIENT_ID)
        .expect("read")
        .expect("a receipt");
    code.client_id = "claude-code".to_owned();
    code.undo
        .retain(|entry| matches!(entry.undo, Undo::JsonListItems(_)));
    for entry in &mut code.undo {
        if let Undo::JsonListItems(list) = &mut entry.undo {
            list.borrowed = std::mem::take(&mut list.added);
        }
    }
    code.parts.clear();
    code.save(home).expect("save");

    // The newer setup of Claude Desktop names the gateway otherwise.
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/desktop-plans/claude-desktop-mcp-only-macos.json");
    let renamed = std::fs::read_to_string(path)
        .expect("fixture")
        .replace("prod_gateway", "renamed_gateway");
    run.connect(&Plan::from_json(&renamed).expect("plan"))
        .expect("the newer setup");
    let now = rules();
    for rule in &first {
        assert!(now.contains(rule), "{rule} went from {now:?}");
    }
    assert!(now.iter().any(|rule| rule.contains("renamed_gateway")));
}

/// Rules that Claude Desktop's setup shared with Claude Code's are
/// Desktop's alone once Claude Code left. A newer setup of Desktop that
/// names other rules takes them out: no receipt would name them any more,
/// and they would allow the tools of the old name for good.
#[test]
fn an_update_takes_out_the_rules_it_shared_once_no_other_setup_keeps_them() {
    use crate::connect::undo::Undo;
    let run = Run::new();
    let before = run.files();
    let home = run.home.path();
    let rules = || -> Vec<String> {
        std::fs::read(home.join(".claude/settings.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            .and_then(|settings| settings["permissions"]["allow"].as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|rule| rule.as_str().map(str::to_owned))
            .collect()
    };
    run.connect(&plan("mcp-only-macos")).expect("connect");
    let first = rules();
    assert!(!first.is_empty());

    // Claude Code has the same rules, as its own. Desktop leaves, comes
    // back and shares them; then Claude Code leaves.
    let mut code = crate::connect::receipt::load(home, super::CLIENT_ID)
        .expect("read")
        .expect("a receipt");
    code.client_id = "claude-code".to_owned();
    code.undo
        .retain(|entry| matches!(entry.undo, Undo::JsonListItems(_)));
    code.parts.clear();
    code.save(home).expect("save");
    run.disconnect();
    run.connect(&plan("mcp-only-macos")).expect("connect again");
    {
        let engine = run.engine();
        let code = super::super::apps::find("claude-code")
            .expect("Claude Code")
            .spec();
        let mut session = engine.open(code).expect("open");
        session.disconnect(None).expect("disconnect");
    }
    assert_eq!(rules(), first);

    // The newer setup of Claude Desktop names the gateway otherwise.
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/desktop-plans/claude-desktop-mcp-only-macos.json");
    let renamed = std::fs::read_to_string(path)
        .expect("fixture")
        .replace("prod_gateway", "renamed_gateway");
    run.connect(&Plan::from_json(&renamed).expect("plan"))
        .expect("the newer setup");
    let now = rules();
    assert_eq!(now.len(), first.len(), "{now:?}");
    assert!(now.iter().all(|rule| rule.contains("renamed_gateway")));

    run.disconnect();
    assert!(rules().is_empty());
    assert_eq!(run.files(), before);
}

/// A newer setup that has no allow rules any more takes the rules of
/// before out of Claude Code's settings after its commit. Its plan names
/// no file in Claude Code's folder, and the run still knows the folder of
/// the setup of before: the edit takes Claude Code's own lock, which a
/// Claude Code session that saves a rule at that time takes too.
#[test]
fn rules_that_a_newer_setup_drops_go_under_claude_codes_own_lock() {
    let run = Run::new();
    let settings = run.home.path().join(".claude/settings.json");
    std::fs::create_dir_all(settings.parent().expect("folder")).expect("folder");
    std::fs::write(
        &settings,
        format!("{:#}\n", json!({ "permissions": { "allow": ["Read"] } })),
    )
    .expect("the person's settings");
    run.connect(&plan("mcp-only-macos")).expect("connect");

    let mut newer = plan("mcp-only-macos");
    newer
        .steps
        .retain(|step| step.id != "claude-desktop.permissions");
    // Whether Claude Code's lock was held at each write of its settings.
    let held: Arc<Mutex<Vec<bool>>> = Arc::default();
    let mut engine = run.engine();
    engine.options.hooks.before_rename = Some({
        let (held, settings) = (held.clone(), settings.clone());
        Arc::new(move |file: &Path| {
            if file == settings {
                let lock = settings.with_file_name("settings.json.lock");
                held.lock().expect("held").push(lock.exists());
            }
        })
    });
    let mut session = engine.open(app()).expect("open");
    session
        .connect(
            &newer,
            &ConnectRequest {
                base_url: BASE_URL.to_owned(),
                ..ConnectRequest::default()
            },
        )
        .expect("the newer setup");
    drop(session);

    assert_eq!(*held.lock().expect("held"), [true]);
    let now: Value =
        serde_json::from_slice(&std::fs::read(&settings).expect("read")).expect("JSON");
    assert_eq!(now, json!({ "permissions": { "allow": ["Read"] } }));
    // The receipt keeps the folder of the setup of before.
    let receipt = crate::connect::receipt::load(run.home.path(), super::CLIENT_ID)
        .expect("read")
        .expect("a receipt");
    assert!(receipt.paths.get(Base::ClaudeConfigDir).is_some());
}

/// With no LLM proxy, Desktop has no place for an organization's skills and
/// plugins: nothing is written for them, and their part says what it needs
/// in place of "connected".
#[test]
fn with_no_llm_proxy_the_skills_say_that_they_need_it() {
    let run = Run::new();
    let before = run.files();
    run.connect(&plan("no-proxy-macos")).expect("connect");
    assert!(!run.desktop_dir().exists());
    assert_eq!(
        run.standard_json(),
        json!({ "mcpServers": { "prod_gateway": run.local_server() } })
    );
    // The marketplace of the fixture has skills and plugins: each part
    // says what it needs.
    let parts = run.parts();
    assert_eq!(
        parts
            .iter()
            .map(|part| (part.0.as_str(), part.1.as_str()))
            .collect::<Vec<_>>(),
        [
            ("tools", "done"),
            ("skills", "needs_step"),
            ("plugins", "needs_step")
        ]
    );
    for part in &parts[1..] {
        assert!(
            part.2
                .as_deref()
                .is_some_and(|text| text.contains("Turn the LLM proxy on")),
            "{parts:?}"
        );
    }
    run.disconnect();
    assert_eq!(run.files(), before);
}

/// The person turns the LLM proxy off on the computer, and on again: the
/// other parts follow the mode Desktop is in. Off, the profile goes and the
/// gateway is the local server; on, it is the profile's connector again.
#[test]
fn turning_the_llm_proxy_off_and_on_moves_the_gateway_with_desktops_mode() {
    let run = Run::new();
    let before = run.files();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    let whole = plan("all-macos");
    let profile = format!("configLibrary/{PROFILE_ID}.json");

    run.connect(&whole.without_parts(&[])).expect("connect");
    assert_eq!(run.json(&profile)["inferenceProvider"], "gateway");
    assert_eq!(
        run.json(&profile)["managedMcpServers"][0]["name"],
        "prod_gateway"
    );
    assert!(run.json(&profile)["allowedPluginMarketplaces"].is_array());
    assert!(!run.standard_config().exists());
    assert!(
        run.parts().iter().all(|part| part.1 == "done"),
        "{:?}",
        run.parts()
    );

    run.connect(&whole.without_parts(&[Part::Proxy]))
        .expect("the LLM proxy off");
    // No profile is left for Desktop to start in a mode with no model.
    assert!(!run.desktop_dir().join(&profile).exists());
    assert!(!run.desktop_dir().join("configLibrary/_meta.json").exists());
    assert_eq!(
        run.standard_json(),
        json!({ "mcpServers": { "prod_gateway": run.local_server() } })
    );
    let parts = run.parts();
    assert_eq!(
        parts
            .iter()
            .map(|part| (part.0.as_str(), part.1.as_str()))
            .collect::<Vec<_>>(),
        [
            ("tools", "done"),
            ("skills", "needs_step"),
            ("plugins", "needs_step")
        ]
    );
    // The person's Claude sign-in is kept for when the LLM proxy is on again.
    assert!(run.kept().is_some());

    run.connect(&whole.without_parts(&[])).expect("on again");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    assert_eq!(
        run.json(&profile)["managedMcpServers"][0]["name"],
        "prod_gateway"
    );
    assert!(!run.standard_config().exists());

    run.disconnect();
    assert_eq!(run.files(), before);
}

/// The LLM proxy is off, and an installer of before left its profile: the
/// run takes that profile out with the rest of what is off. It checks no
/// credential for a part that is off, and opens no sign-in to Claude.
#[test]
fn a_profile_of_the_installer_goes_with_the_llm_proxy_off_and_no_credential_is_checked() {
    let run = Run::new();
    run.write(
        "configLibrary/_meta.json",
        &json!({
            "appliedId": PROFILE_ID,
            "entries": [{ "id": PROFILE_ID, "name": "Archestra Desktop" }],
        }),
    );
    run.write(
        &format!("configLibrary/{PROFILE_ID}.json"),
        &json!({
            "inferenceProvider": "gateway",
            "inferenceCredentialKind": "static",
            "inferenceGatewayBaseUrl": "https://archestra.example.com/v1/anthropic/profile-123",
            // A subscription that ended: the proxy takes it no more.
            "inferenceGatewayApiKey": INSTALLER,
        }),
    );

    run.connect(&plan("all-macos").without_parts(&[Part::Proxy]))
        .expect("connect");

    assert!(run.fake.checks.lock().expect("checks").is_empty());
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    // The profile is no more among the profiles, so Desktop does not read
    // it, and nothing of the LLM proxy is left in it.
    assert_eq!(
        run.json("configLibrary/_meta.json"),
        json!({ "entries": [] })
    );
    let left = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    for key in [
        "inferenceProvider",
        "inferenceGatewayBaseUrl",
        "inferenceGatewayApiKey",
    ] {
        assert_eq!(left.get(key), None, "{key}");
    }
    // The gateway is Desktop's local server, as with any setup with the
    // LLM proxy off.
    assert_eq!(
        run.standard_json(),
        json!({ "mcpServers": { "prod_gateway": run.local_server() } })
    );
    assert!(run.nowhere(INSTALLER));
}

/// A part goes off, and every step that stays is in place already: only
/// what goes changes Desktop's settings. Desktop is closed for that too,
/// and opened again: it would keep the connector until its next start.
#[test]
fn desktop_is_closed_when_only_what_goes_changes_its_settings() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    let whole = plan("all-macos");
    run.connect(&whole.without_parts(&[])).expect("connect");
    let profile = format!("configLibrary/{PROFILE_ID}.json");
    assert!(run.json(&profile)["managedMcpServers"].is_array());

    run.fake.running.store(true, Ordering::SeqCst);
    let (quits, opens) = (
        run.fake.quits.load(Ordering::SeqCst),
        run.fake.opens.load(Ordering::SeqCst),
    );
    run.connect(&whole.without_parts(&[Part::Tools]))
        .expect("tools off");
    assert_eq!(run.json(&profile).get("managedMcpServers"), None);
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), quits + 1);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), opens + 1);
}

/// An installer of before filled the setup's profile with the LLM proxy, a
/// gateway, a marketplace and instructions. The person keeps Tools, Skills
/// and Plugins off: what the installer left of them goes from the profile,
/// or Desktop would go on using it.
#[test]
fn what_an_installer_left_of_parts_that_are_off_goes_from_the_profile() {
    let run = Run::new();
    run.write(
        "configLibrary/_meta.json",
        &json!({
            "appliedId": PROFILE_ID,
            "entries": [{ "id": PROFILE_ID, "name": "Archestra Desktop" }],
        }),
    );
    run.write(
        &format!("configLibrary/{PROFILE_ID}.json"),
        &json!({
            "inferenceProvider": "gateway",
            "inferenceCredentialKind": "static",
            "inferenceGatewayBaseUrl": "https://archestra.example.com/v1/anthropic/profile-123",
            "inferenceGatewayApiKey": INSTALLER,
            "managedMcpServers": [{
                "name": "prod_gateway",
                "transport": "http",
                "url": "https://archestra.example.com/v1/mcp/prod-gateway",
                "oauth": { "mode": "dcr" },
            }],
            "organizationInstructions": "What the installer wrote.",
            "allowedPluginMarketplaces": [{
                "source": "git",
                "url": "https://archestra.example.com/skill-marketplace/archestra_skl_old/repo.git",
                "expectedName": "acme-skills",
            }],
        }),
    );
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(INSTALLER.to_owned());

    run.connect(&plan("all-macos").without_parts(&[Part::Tools, Part::Skills, Part::Plugins]))
        .expect("connect");

    let profile = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(profile["inferenceProvider"], "gateway");
    assert_eq!(profile["inferenceCredentialKind"], "helper-script");
    for key in [
        "managedMcpServers",
        "organizationInstructions",
        "allowedPluginMarketplaces",
        "inferenceGatewayApiKey",
    ] {
        assert_eq!(profile.get(key), None, "{key}: {profile}");
    }
    let parts: Vec<String> = run.parts().into_iter().map(|part| part.0).collect();
    assert_eq!(parts, ["proxy"]);
}

/// A plan reaches only what this computer keeps for its own deployment: a
/// step that names another one (its sign-in, the Claude subscription kept
/// for it) is refused, and nothing is read, sent or changed.
#[test]
fn a_step_that_names_another_deployment_than_the_plans_is_refused() {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/desktop-plans/claude-desktop-all-macos.json");
    let fixture = std::fs::read_to_string(path).expect("fixture");
    let named = format!("\"deployment\": \"{BASE_URL}\"");
    assert_eq!(fixture.matches(&named).count(), 3, "the three steps");
    for nth in 0..3 {
        // The nth step that names a deployment names another one.
        let mut seen = 0;
        let text: String = fixture
            .split_inclusive('\n')
            .map(|line| {
                if line.contains(&named) {
                    seen += 1;
                    if seen == nth + 1 {
                        return line.replace(BASE_URL, "https://other.example.com");
                    }
                }
                line.to_owned()
            })
            .collect();
        let run = Run::new();
        let before = run.files();
        // What is kept for the other deployment would be the prize.
        run.fake
            .accepted
            .lock()
            .expect("accepted")
            .push(FRESH.to_owned());
        // The third is the local server, a step of the setup with the LLM
        // proxy off: a step that is not of the fitted plan never runs.
        let off: &[Part] = if nth == 2 { &[Part::Proxy] } else { &[] };
        let refused = run
            .connect(&Plan::from_json(&text).expect("plan").without_parts(off))
            .expect_err("another deployment");
        assert!(
            refused.contains("another deployment than the one of the plan"),
            "{nth}: {refused}"
        );
        assert!(run.fake.checks.lock().expect("checks").is_empty());
        assert_eq!(run.fake.identities.load(Ordering::SeqCst), 0);
        assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
        assert_eq!(run.files(), before);
    }
}

/// The end of the sign-in to a deployment takes what is kept for it from
/// the store, also with no receipt to name it. Not while Claude Desktop is
/// still connected to it: its helper reads what is kept.
#[test]
fn what_is_kept_for_a_deployment_goes_only_once_desktop_is_off_it() {
    use crate::connect::removal::forget_what_was_kept_for;
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&plan("all-macos")).expect("connect");
    // A logout whose disconnect of Claude Desktop did not work.
    forget_what_was_kept_for(run.home.path(), BASE_URL);
    assert!(run.kept().is_some());
    // Another deployment's end is not this one's.
    run.disconnect();
    forget_what_was_kept_for(run.home.path(), "https://other.example.com");
    assert!(run.kept().is_some());
    forget_what_was_kept_for(run.home.path(), BASE_URL);
    assert_eq!(run.kept(), None);
}

/// A run died after it changed some of Desktop's files, and the person
/// opened Claude Desktop again. The next run puts the files back with
/// Desktop closed, as a setup changes them, and opens it again.
#[test]
fn desktop_is_closed_while_the_changes_of_a_run_that_died_are_put_back() {
    use crate::connect::{Stop, StopAt};
    let run = Run::new();
    let before = run.files();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    // It dies after the profile has its first keys.
    run.crash.set(Some(Stop {
        step: 3,
        at: StopAt::AfterChange,
    }));
    assert!(run.connect(&plan("all-macos")).is_err());
    assert!(
        run.desktop_dir()
            .join(format!("configLibrary/{PROFILE_ID}.json"))
            .exists()
    );
    run.crash.set(None);

    run.fake.running.store(true, Ordering::SeqCst);
    let (quits, opens) = (
        run.fake.quits.load(Ordering::SeqCst),
        run.fake.opens.load(Ordering::SeqCst),
    );
    // Any next run of the app starts with the recovery.
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    assert!(session.recovered().is_some());
    drop(session);
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), quits + 1);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), opens + 1);
    assert_eq!(run.files(), before);

    // A Desktop that does not quit keeps the changes until the next run.
    run.crash.set(Some(Stop {
        step: 3,
        at: StopAt::AfterChange,
    }));
    run.fake.running.store(false, Ordering::SeqCst);
    assert!(run.connect(&plan("all-macos")).is_err());
    run.crash.set(None);
    run.fake.running.store(true, Ordering::SeqCst);
    run.fake.stays_open.store(true, Ordering::SeqCst);
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    assert!(session.recovered().is_none());
    drop(session);
    assert_ne!(run.files(), before);
    run.fake.stays_open.store(false, Ordering::SeqCst);
    let engine = run.engine();
    drop(engine.open(app()).expect("open"));
    assert_eq!(run.files(), before);
}

/// A run stopped before it changed a file of Claude Desktop (the person
/// ended it at the sign-in to Claude). Nothing of Desktop is to put back:
/// the next run of any command does not close the app for it. Nor does a
/// disconnect of a setup that has nothing in Desktop's files.
#[test]
fn desktop_stays_open_where_nothing_of_its_settings_changes() {
    let run = Run::new();
    let before = run.files();
    // The run of before ended at the sign-in to Claude: its journal is
    // there, with no change of a file in it.
    drop(
        crate::connect::journal::JournalWriter::start(
            run.home.path(),
            crate::connect::journal::Journal {
                format: crate::connect::journal::JOURNAL_FORMAT,
                client_id: super::CLIENT_ID.to_owned(),
                mode: crate::connect::journal::JournalMode::Connect,
                state: crate::connect::journal::JournalState::Applying,
                started_at: "2026-12-22T10:00:00Z".to_owned(),
                base_url: BASE_URL.to_owned(),
                setup_id: Some("setup-1".to_owned()),
                revoke_token: None,
                paths: crate::connect::paths::Paths::resolve([], &run.env, None),
                commit: None,
                entries: Vec::new(),
            },
            0,
        )
        .expect("the journal"),
    );

    run.fake.running.store(true, Ordering::SeqCst);
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    assert!(session.recovered().is_some());
    drop(session);
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 0);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), 0);
    assert_eq!(run.files(), before);

    // A setup with nothing in Desktop's files: its part only says what it
    // needs. Its disconnect leaves Desktop open.
    run.fake.running.store(false, Ordering::SeqCst);
    run.connect(&plan("no-grant-macos").without_parts(&[Part::Proxy]))
        .expect("connect");
    run.fake.running.store(true, Ordering::SeqCst);
    run.disconnect();
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 0);
    assert_eq!(run.files(), before);
}

/// The store of the credential cannot be read. The run ends there, before
/// it asks anything of the person: a sign-in in the browser would be lost
/// with a store that cannot keep its result either.
#[test]
fn a_store_that_cannot_be_read_ends_the_run_before_any_sign_in() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    // What is kept is where the file would be, and cannot be read as one.
    let account = secret::account(BASE_URL);
    secret::write(
        run.home.path(),
        &account,
        &secret::Kept {
            token: FRESH.to_owned(),
            subscription: true,
        },
    )
    .expect("kept");
    let folder = run.home.path().join(".archestra/connect/claude-desktop");
    let file = std::fs::read_dir(&folder)
        .expect("the folder")
        .flatten()
        .next()
        .expect("the file")
        .path();
    std::fs::remove_file(&file).expect("remove");
    std::fs::create_dir(&file).expect("a folder in its place");

    let failed = run
        .connect(&plan("all-macos"))
        .expect_err("the store cannot be read");
    assert!(failed.contains("was not changed"), "{failed}");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    assert!(run.fake.checks.lock().expect("checks").is_empty());
}

/// The LLM proxy does not answer for a moment. That says nothing of the
/// Claude subscription that the program keeps: no sign-in opens for one
/// that works. A setup that is not in place yet ends with the reason, and
/// keeps the subscription for the next run.
#[test]
fn a_check_that_fails_for_another_reason_keeps_the_claude_sign_in() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&plan("all-macos")).expect("connect");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    // Off this computer: the subscription stays, the profile goes.
    run.disconnect();

    run.fake.proxy_down.store(true, Ordering::SeqCst);
    let failed = run
        .connect(&plan("all-macos"))
        .expect_err("the proxy is down");
    assert!(failed.contains("The LLM proxy did not answer"), "{failed}");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    assert_eq!(run.kept().map(|kept| kept.token).as_deref(), Some(FRESH));

    run.fake.proxy_down.store(false, Ordering::SeqCst);
    run.connect(&plan("all-macos")).expect("it answers again");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
}

/// The person signs in to Claude in the browser, and the check that
/// follows fails for a reason that is not the credential's: on a first
/// connect it is the first word of the proxy at all. The sign-in is kept,
/// so that the next run asks for no new one.
#[test]
fn a_sign_in_to_claude_is_kept_when_the_check_after_it_fails_for_another_reason() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    let before = run.files();
    run.fake.proxy_down.store(true, Ordering::SeqCst);

    let failed = run
        .connect(&plan("all-macos"))
        .expect_err("the proxy is down");
    assert!(failed.contains("The LLM proxy did not answer"), "{failed}");
    assert!(
        failed.contains("Your sign-in to Claude is kept"),
        "{failed}"
    );
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    assert_eq!(run.kept().map(|kept| kept.token).as_deref(), Some(FRESH));
    assert_eq!(run.files(), before);

    // Still down: the kept sign-in is checked, and no new one is asked.
    assert!(run.connect(&plan("all-macos")).is_err());
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);

    run.fake.proxy_down.store(false, Ordering::SeqCst);
    run.connect(&plan("all-macos")).expect("it answers again");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
}

/// A connected Claude Desktop stays open while a newer setup changes only
/// what is not in its own settings: the allow rules in Claude Code's
/// settings. A run that no person asked for makes that change too.
#[test]
fn desktop_stays_open_for_a_newer_setup_that_changes_only_the_allow_rules() {
    let run = Run::new();
    run.connect(&plan("mcp-only-macos")).expect("connect");
    let rules = |run: &Run| -> Vec<String> {
        let settings: Value = serde_json::from_slice(
            &std::fs::read(run.home.path().join(".claude/settings.json")).expect("read"),
        )
        .expect("JSON");
        settings["permissions"]["allow"]
            .as_array()
            .expect("the rules")
            .iter()
            .filter_map(|rule| rule.as_str().map(str::to_owned))
            .collect()
    };
    let mut newer = plan("mcp-only-macos");
    for step in &mut newer.steps {
        if let crate::connect::plan::Action::JsonListAdd(list) = &mut step.action {
            list.values
                .push("mcp__prod_gateway__archestra__a_new_helper".to_owned());
        }
    }
    run.fake.running.store(true, Ordering::SeqCst);
    run.unattended.set(true);
    let (quits, opens) = (
        run.fake.quits.load(Ordering::SeqCst),
        run.fake.opens.load(Ordering::SeqCst),
    );

    run.connect(&newer).expect("the newer setup");

    assert!(rules(&run).contains(&"mcp__prod_gateway__archestra__a_new_helper".to_owned()));
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), quits);
    assert_eq!(run.fake.opens.load(Ordering::SeqCst), opens);
}

/// A profile that an installer filled for another deployment is the
/// setup's own file all the same: its connector and its marketplace are
/// not kept as the person's, so the link of that marketplace reaches no
/// receipt, and a disconnect does not write them back.
#[test]
fn what_an_installer_of_another_deployment_left_in_the_profile_is_not_kept() {
    const LINK: &str =
        "https://other.example.com/skills/snapshot-token-of-the-other/marketplace.git";
    let run = Run::new();
    run.write(
        "configLibrary/_meta.json",
        &json!({
            "appliedId": PROFILE_ID,
            "entries": [{ "id": PROFILE_ID, "name": "Other Desktop" }],
        }),
    );
    run.write(
        &format!("configLibrary/{PROFILE_ID}.json"),
        &json!({
            "inferenceProvider": "gateway",
            "inferenceGatewayBaseUrl": "https://other.example.com/v1/anthropic/profile-9",
            "managedMcpServers": [{
                "name": "other_gateway",
                "transport": "http",
                "url": "https://other.example.com/v1/mcp/other",
                "oauth": { "mode": "dcr" },
            }],
            "allowedPluginMarketplaces": [{ "source": "git", "url": LINK }],
        }),
    );
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());

    run.connect(&plan("all-macos")).expect("connect");
    assert!(run.nowhere("snapshot-token-of-the-other"));

    run.disconnect();
    assert!(run.nowhere("snapshot-token-of-the-other"));
    let left = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(left.get("managedMcpServers"), None, "{left}");
    assert_eq!(left.get("allowedPluginMarketplaces"), None, "{left}");
}

/// Claude Desktop is connected, and the check of its credential fails for
/// a reason that is not the credential's (the person used up a limit, the
/// proxy does not answer). Nothing of the LLM proxy changes in such a run:
/// it goes on, so that a newer setup and the other parts still reach the
/// person, and says that the check waits. A setup that moves the LLM proxy
/// to another address is not applied unchecked.
#[test]
fn a_connected_desktop_is_updated_while_the_check_of_its_credential_fails() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&plan("all-macos")).expect("connect");
    let connected = run.files();

    run.fake.proxy_down.store(true, Ordering::SeqCst);
    // A newer setup, with another value for a key of the profile.
    let mut newer = plan("all-macos");
    for step in &mut newer.steps {
        if let crate::connect::plan::Action::JsonSet(set) = &mut step.action
            && step.id == "claude-desktop.proxy.model-discovery"
        {
            set.value = json!(false);
        }
    }
    run.connect(&newer).expect("the newer setup");
    let profile = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(profile["modelDiscoveryEnabled"], false);
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    assert_eq!(run.kept().map(|kept| kept.token).as_deref(), Some(FRESH));
    let said = run.progress.text();
    assert!(
        said.contains("Claude Desktop keeps the credential it has"),
        "{said}"
    );

    // Another address of the LLM proxy needs its check.
    let mut moved = plan("all-macos");
    for step in &mut moved.steps {
        match &mut step.action {
            crate::connect::plan::Action::ClaudeDesktopCredential(credential) => {
                credential.url.push_str("-moved");
            }
            crate::connect::plan::Action::JsonSet(set)
                if step.id == "claude-desktop.proxy.base-url" =>
            {
                set.value = json!(format!("{}-moved", set.value.as_str().expect("address")));
            }
            _ => {}
        }
    }
    let before = run.files();
    let failed = run.connect(&moved).expect_err("the proxy is down");
    assert!(failed.contains("The LLM proxy did not answer"), "{failed}");
    assert_eq!(run.files(), before);
    assert_ne!(before, connected);
}

/// The person signs in to Claude in the browser, and then Claude Desktop
/// does not quit. The run changes nothing of Desktop, and the sign-in is
/// kept: the next run does not ask for it again.
#[test]
fn a_desktop_that_does_not_quit_does_not_cost_the_sign_in_to_claude() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.fake.running.store(true, Ordering::SeqCst);
    run.fake.stays_open.store(true, Ordering::SeqCst);
    let failed = run
        .connect(&plan("all-macos"))
        .expect_err("Claude Desktop stays open");
    assert!(failed.contains("did not quit"), "{failed}");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    assert!(!run.desktop_dir().join("configLibrary").exists());
    assert_eq!(run.kept().map(|kept| kept.token).as_deref(), Some(FRESH));

    run.fake.stays_open.store(false, Ordering::SeqCst);
    run.connect(&plan("all-macos")).expect("it quits now");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
}

/// The first setup of Claude Desktop, by a run that no person asked for: it
/// changes nothing while the app is open, and goes in once it is closed,
/// with nothing closed, opened or asked.
#[test]
fn a_first_setup_that_no_person_asked_for_waits_until_claude_desktop_is_closed() {
    let run = Run::new();
    let before = run.files();
    run.unattended.set(true);
    run.fake.running.store(true, Ordering::SeqCst);
    let refused = run
        .connect(&plan("no-proxy-macos"))
        .expect_err("Claude Desktop is open");
    assert!(refused.contains("Claude Desktop is open"), "{refused}");
    assert_eq!(run.files(), before);

    run.fake.running.store(false, Ordering::SeqCst);
    run.connect(&plan("no-proxy-macos"))
        .expect("the first setup");
    assert_ne!(run.files(), before);
    for count in [&run.fake.quits, &run.fake.opens, &run.fake.sign_ins] {
        assert_eq!(count.load(Ordering::SeqCst), 0);
    }
}

/// A run that no person asked for closes no app. The person may have
/// opened Claude Desktop since the tray icon looked: its newer setup waits,
/// and nothing of Desktop changes, whether the newer setup adds something
/// or only takes something away.
#[test]
fn a_run_that_no_person_asked_for_does_not_close_claude_desktop() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    let whole = plan("all-macos");
    let no_skills = whole.without_parts(&[Part::Skills, Part::Plugins]);
    let profile = format!("configLibrary/{PROFILE_ID}.json");
    run.connect(&no_skills).expect("connect");
    let before = run.files();
    run.fake.running.store(true, Ordering::SeqCst);
    run.unattended.set(true);

    // The newer setup adds the marketplace: the run is refused.
    let refused = run
        .connect(&whole.without_parts(&[]))
        .expect_err("Claude Desktop is open");
    assert!(refused.contains("Claude Desktop is open"), "{refused}");
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 0);
    assert_eq!(run.files(), before);

    // Closed, the same run goes through.
    run.fake.running.store(false, Ordering::SeqCst);
    run.connect(&whole.without_parts(&[]))
        .expect("the newer setup");
    assert!(run.json(&profile)["allowedPluginMarketplaces"].is_array());

    // The newer setup only takes the marketplace away: what goes waits in
    // the same way, and goes at the next run with Desktop closed.
    run.fake.running.store(true, Ordering::SeqCst);
    run.connect(&no_skills).expect("what goes waits");
    assert_eq!(run.fake.quits.load(Ordering::SeqCst), 0);
    assert!(run.json(&profile)["allowedPluginMarketplaces"].is_array());
    run.fake.running.store(false, Ordering::SeqCst);
    run.connect(&no_skills).expect("the next run");
    assert_eq!(run.json(&profile).get("allowedPluginMarketplaces"), None);
}

/// A run that no person asked for (the tray icon's own) opens no sign-in
/// to Claude: it changes nothing and says what the person has to do. With
/// the sign-in kept from before, the same run goes through.
#[test]
fn a_run_that_no_person_asked_for_opens_no_sign_in_to_claude() {
    let run = Run::new();
    let before = run.files();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.unattended.set(true);
    let refused = run
        .connect(&plan("all-macos"))
        .expect_err("no sign-in opens");
    assert!(
        refused.contains("needs your sign-in to Claude"),
        "{refused}"
    );
    assert!(
        refused.contains("`archestra connect claude-desktop`"),
        "{refused}"
    );
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    assert_eq!(run.files(), before);

    // The person connects it once, and signs in.
    run.unattended.set(false);
    run.connect(&plan("all-macos")).expect("connect");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
    // From then on the tray icon's own runs need no page.
    run.unattended.set(true);
    run.connect(&plan("all-macos")).expect("the kept sign-in");
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 1);
}

/// Claude Desktop takes no marketplace over plain HTTP, which a deployment
/// on this computer has: the skills say what they need, and the rest of
/// the setup is in place.
#[test]
fn a_marketplace_over_http_says_that_it_needs_https() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    // The marketplace alone is served so: the rest is the fixture's.
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/desktop-plans/claude-desktop-all-macos.json");
    let text = std::fs::read_to_string(path).expect("fixture").replace(
        &format!("{BASE_URL}/skill-marketplace"),
        "http://127.0.0.1:9/skill-marketplace",
    );
    assert!(text.contains("http://127.0.0.1:9/skill-marketplace"));
    run.connect(&Plan::from_json(&text).expect("plan"))
        .expect("connect");
    let parts = run.parts();
    let state = |name: &str| {
        parts
            .iter()
            .find(|part| part.0 == name)
            .unwrap_or_else(|| panic!("no {name} in {parts:?}"))
    };
    assert_eq!(state("tools").1, "done");
    assert_eq!(state("proxy").1, "done");
    assert_eq!(state("skills").1, "needs_step");
    assert!(
        state("skills")
            .2
            .as_deref()
            .is_some_and(|text| text.contains("only over HTTPS")),
        "{parts:?}"
    );
    run.disconnect();
}

/// Claude Desktop installs a marketplace as a whole, so it stays while
/// Skills or Plugins is on, and goes when both are off.
#[test]
fn the_marketplace_stays_while_skills_or_plugins_is_on() {
    let whole = plan("all-macos");
    let marketplace = |off: &[Part]| {
        whole
            .without_parts(off)
            .steps
            .iter()
            .find(|step| step.id == "claude-desktop.marketplace")
            .map(|step| step.part)
    };
    assert_eq!(marketplace(&[]), Some(Some(Part::Skills)));
    // Skills off: the marketplace is of Plugins, which still installs it.
    assert_eq!(marketplace(&[Part::Skills]), Some(Some(Part::Plugins)));
    assert_eq!(marketplace(&[Part::Plugins]), Some(Some(Part::Skills)));
    assert_eq!(marketplace(&[Part::Skills, Part::Plugins]), None);
    // With Plugins off, the plugins come with the skills all the same:
    // the plan says so, and only then.
    let says_so = |off: &[Part]| {
        whole
            .without_parts(off)
            .steps
            .iter()
            .any(|step| step.id == "claude-desktop.marketplace.whole")
    };
    assert!(says_so(&[Part::Plugins]));
    assert!(!says_so(&[]));
    assert!(!says_so(&[Part::Skills]));

    // On the computer: with Skills off the marketplace is written, as
    // Plugins is on.
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    run.connect(&whole.without_parts(&[Part::Skills]))
        .expect("connect");
    assert!(
        run.json(&format!("configLibrary/{PROFILE_ID}.json"))["allowedPluginMarketplaces"]
            .is_array()
    );
    let parts: Vec<String> = run.parts().into_iter().map(|part| part.0).collect();
    assert_eq!(parts, ["tools", "proxy", "plugins"]);
}

/// A plan that no one fitted to what is on has nothing off: it never gets
/// both setups at once.
#[test]
fn a_plan_as_the_deployment_sends_it_gets_the_setup_of_the_llm_proxy_alone() {
    let run = Run::new();
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(FRESH.to_owned());
    let whole = plan("all-macos");
    assert!(whole.has_open_steps());
    run.connect(&whole).expect("connect");
    assert!(!run.standard_config().exists());
    assert!(run.json(&format!("configLibrary/{PROFILE_ID}.json"))["managedMcpServers"].is_array());
}

/// A computer with no sign-in of the program, and a key of Archestra for
/// the LLM proxy: the key needs nothing beside it, and Desktop signs in to
/// the gateway itself.
#[test]
fn a_setup_with_no_sign_in_of_the_program_leaves_the_gateway_to_desktops_own_sign_in() {
    const KEY: &str = "arch_virtual_key_value";
    let run = Run::new();
    let before = run.files();
    run.fake.signed_out.store(true, Ordering::SeqCst);
    run.fake
        .accepted
        .lock()
        .expect("accepted")
        .push(KEY.to_owned());
    run.connect(&plan("no-grant-macos")).expect("connect");
    // No header of a sign-in was asked for, and no sign-in to Claude.
    assert_eq!(run.fake.identities.load(Ordering::SeqCst), 0);
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    let profile = run.json(&format!("configLibrary/{PROFILE_ID}.json"));
    assert_eq!(
        profile["managedMcpServers"],
        json!([{
            "name": "prod_gateway",
            "transport": "http",
            "url": "https://archestra.example.com/v1/mcp/prod-gateway",
            "oauth": { "mode": "dcr" },
        }])
    );
    assert!(!run.standard_config().exists());
    assert!(run.nowhere(KEY));
    run.disconnect();
    // A key of Archestra goes with the setup.
    assert_eq!(run.files(), before);
}

/// A computer with no sign-in of the program, and a Claude subscription:
/// the proxy takes a subscription only with the program's sign-in beside
/// it. The parts say what they need, and nothing is asked, sent or
/// written.
#[test]
fn a_claude_subscription_with_no_sign_in_of_the_program_says_what_it_needs() {
    let run = Run::new();
    let before = run.files();
    run.fake.signed_out.store(true, Ordering::SeqCst);
    run.connect(&plan("no-grant-subscription-macos"))
        .expect("connect");
    assert_eq!(run.fake.identities.load(Ordering::SeqCst), 0);
    assert_eq!(run.fake.sign_ins.load(Ordering::SeqCst), 0);
    assert!(run.fake.checks.lock().expect("checks").is_empty());
    assert_eq!(run.files(), before);
    let parts = run.parts();
    assert_eq!(
        parts
            .iter()
            .map(|part| (part.0.as_str(), part.1.as_str()))
            .collect::<Vec<_>>(),
        [("tools", "needs_step"), ("proxy", "needs_step")]
    );
    for part in &parts {
        assert!(
            part.2
                .as_deref()
                .is_some_and(|text| text.contains("archestra login")),
            "{parts:?}"
        );
    }
}

/// With the LLM proxy off and no sign-in of the program, nothing can sign
/// Desktop in to the gateway: the tools say what they need.
#[test]
fn with_the_llm_proxy_off_and_no_sign_in_of_the_program_the_tools_say_what_they_need() {
    let run = Run::new();
    let before = run.files();
    run.connect(&plan("no-grant-macos").without_parts(&[Part::Proxy]))
        .expect("connect");
    assert!(!run.standard_config().exists());
    assert!(!run.desktop_dir().join("configLibrary").exists());
    let parts = run.parts();
    assert_eq!(
        (parts[0].0.as_str(), parts[0].1.as_str()),
        ("tools", "needs_step"),
        "{parts:?}"
    );
    assert!(
        parts[0]
            .2
            .as_deref()
            .is_some_and(|text| text.contains("archestra login")),
        "{parts:?}"
    );
    run.disconnect();
    assert_eq!(run.files(), before);
}
