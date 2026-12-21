//! What a deployment tells the program before a run: the apps it offers,
//! how to find each one on this computer, and the program it serves.
//! Nothing in it is secret.

use std::path::PathBuf;

use serde::Deserialize;

use super::command::{CommandEnv, CommandRunner};
use super::paths::{Base, Environment, Paths};
use super::plan::{PROGRAM_VERSION, PathRef};
use super::remote::{Remote, RemoteError};

/// The manifest format this program reads.
pub const MANIFEST_FORMAT: u64 = 1;

#[derive(Debug, thiserror::Error)]
pub enum ManifestError {
    #[error(transparent)]
    Remote(RemoteError),
    #[error(
        "{base_url} does not offer `archestra connect` yet. Use its Connect page to connect your apps."
    )]
    NotOffered { base_url: String },
    #[error(
        "{base_url} needs a newer archestra than {PROGRAM_VERSION}. Run `archestra update`, then try again."
    )]
    NewerFormat { base_url: String },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Manifest {
    pub format: u64,
    /// The stable id of the deployment. One deployment can serve several
    /// addresses, so a receipt is matched by this id.
    #[serde(default)]
    pub deployment_id: Option<String>,
    /// The product name: "Archestra", or a white-label name.
    pub app_name: String,
    /// The program the deployment serves, and the SHA-256 of its file for
    /// this computer.
    #[serde(default)]
    pub program_version: Option<String>,
    #[serde(default)]
    pub program_sha256: Option<String>,
    pub min_program_version: String,
    /// The release version of the deployment (`1.6.0`, `1.6.0-rc.1`).
    /// `None`: a build that is no release, or a deployment from before the
    /// field. The program switches only to a deployment of its own release
    /// line or of an older one ([`crate::contexts::line`]).
    #[serde(default)]
    pub platform_version: Option<String>,
    #[serde(default)]
    pub apps: Vec<ManifestApp>,
    /// The optional fields that the result route of the deployment takes
    /// (`parts`, `signIn`). A deployment of before has none, and its route
    /// gets `token` and `outcome` only.
    #[serde(default)]
    pub result_fields: Vec<String>,
    /// The optional fields that each app of the start of an approval takes
    /// (`exclude`). A deployment of before has none.
    #[serde(default)]
    pub start_fields: Vec<String>,
    /// The optional fields that the grant route takes (`lifetimeSeconds`).
    /// A deployment of before has none, and gives every grant the same
    /// lifetime.
    #[serde(default)]
    pub grant_fields: Vec<String>,
    /// The deployment gives a setup's fresh plan for the setup's token, and
    /// takes the outcome `disconnected` in a result: a client that was
    /// taken off this computer connects again with no approval. A
    /// deployment of before has no such field: there a disconnect ends the
    /// setup, and every connect is a first one.
    #[serde(default)]
    pub setup_refresh: bool,
    /// The deployment redeems an approval for the CLI grant
    /// (`POST /api/client-connections/grant`): the program signs in with it
    /// ([`crate::grant`]). A deployment of before has no such field: there
    /// each setup has a token of its own.
    #[serde(default)]
    pub cli_grant: bool,
    /// The MCP bridge, the session uploads and the Nocturne polls
    /// authenticate with the `connect` tokens of the CLI grant, and the
    /// device has no key of its own: one credential for everything. A
    /// deployment of before has no such field: there the device has a key.
    #[serde(default)]
    pub grant_device: bool,
    /// The icon of the deployment, for the tray icon. `None`: it has none,
    /// or it is a deployment from before the field.
    #[serde(default, deserialize_with = "icon_or_none")]
    pub icon: Option<ManifestIcon>,
}

/// The icon file that the deployment serves at `/api/archestra-cli/icon`,
/// by the SHA-256 of its bytes in hex.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestIcon {
    pub sha256: String,
    /// The one for dark surfaces (`?theme=dark`). `None`: one icon for all.
    #[serde(default)]
    pub dark_sha256: Option<String>,
}

/// An icon that this program cannot read is no icon: the manifest is still
/// one.
fn icon_or_none<'de, D>(deserializer: D) -> Result<Option<ManifestIcon>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = serde_json::Value::deserialize(deserializer)?;
    Ok(serde_json::from_value(value).ok())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestApp {
    pub id: String,
    pub label: String,
    /// The admin shows the app on the Connect page.
    pub enabled: bool,
    /// The deployment can set the app up from the terminal.
    #[serde(default)]
    pub has_plan: bool,
    #[serde(default)]
    pub revision: u64,
    #[serde(default)]
    pub min_program_version: Option<String>,
    /// The app's own command.
    #[serde(default)]
    pub command: Option<String>,
    /// How to find the app: one probe that matches is enough.
    #[serde(default)]
    pub detect: Vec<Probe>,
    /// The setup closes the app first.
    #[serde(default)]
    pub quits_app: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Probe {
    /// A program on `PATH`.
    Command { name: String },
    /// A file or a folder.
    Path { path: ProbePath },
    /// A probe of a newer deployment: it finds nothing.
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ProbePath {
    pub base: String,
    #[serde(default)]
    pub rel: String,
}

/// Whether one of the probes finds the app on this computer.
pub fn any_found(probes: &[Probe], env: &Environment, runner: &dyn CommandRunner) -> bool {
    let command_env = CommandEnv {
        path: env.var("PATH").map(ToOwned::to_owned),
        pathext: env.var("PATHEXT").map(ToOwned::to_owned),
        ..CommandEnv::default()
    };
    probes.iter().any(|probe| match probe {
        Probe::Command { name } => runner.find(name, &command_env).is_some(),
        Probe::Path { path } => resolve(path, env).is_some_and(|path| is_there(&path)),
        Probe::Unknown => false,
    })
}

/// Whether a file or a folder is at the path. On Windows the name of a
/// Store app's program (`…\WindowsApps\claude-desktop.exe`) is a link
/// that only Windows can follow: the name being there is enough.
fn is_there(path: &std::path::Path) -> bool {
    path.exists() || (cfg!(windows) && path.symlink_metadata().is_ok())
}

impl Probe {
    /// What the probe looks for, for a person.
    pub fn describe(&self, env: &Environment) -> Option<String> {
        match self {
            Self::Command { name } => Some(format!("the `{name}` command")),
            Self::Path { path } => resolve(path, env).map(|path| path.display().to_string()),
            Self::Unknown => None,
        }
    }
}

fn resolve(path: &ProbePath, env: &Environment) -> Option<PathBuf> {
    let base = [
        Base::Home,
        Base::ArchestraDir,
        Base::ClaudeConfigDir,
        Base::ClaudeConfigHome,
        Base::CodexHome,
    ]
    .into_iter()
    .find(|base| base.name() == path.base)?;
    Paths::resolve([base], env, None)
        .path(&PathRef {
            base,
            rel: path.rel.clone(),
        })
        .ok()
}

impl ManifestApp {
    /// Whether the app is on this computer.
    pub fn is_found(&self, env: &Environment, runner: &dyn CommandRunner) -> bool {
        any_found(&self.detect, env, runner)
    }

    /// The version this app's setup needs, when this program is older.
    pub fn needs_newer_program(&self) -> Option<&str> {
        self.min_program_version
            .as_deref()
            .filter(|needed| is_older(PROGRAM_VERSION, needed))
    }
}

impl Manifest {
    /// The result route takes the parts of a setup and its sign-in.
    pub fn takes_result_details(&self) -> bool {
        ["parts", "signIn"]
            .iter()
            .all(|field| self.result_fields.iter().any(|taken| taken == field))
    }

    /// The start of an approval takes the parts that an app starts without.
    pub fn takes_start_exclude(&self) -> bool {
        self.start_fields.iter().any(|field| field == "exclude")
    }

    /// The grant route takes the lifetime of a fixed grant.
    pub fn takes_grant_lifetime(&self) -> bool {
        self.grant_fields
            .iter()
            .any(|field| field == "lifetimeSeconds")
    }

    pub fn app(&self, id: &str) -> Option<&ManifestApp> {
        self.apps.iter().find(|app| app.id == id)
    }

    /// The version the deployment needs, when this program is older.
    pub fn needs_newer_program(&self) -> Option<&str> {
        Some(self.min_program_version.as_str()).filter(|needed| is_older(PROGRAM_VERSION, needed))
    }
}

/// `major.minor.patch` as numbers. Another text has no order.
pub fn version(text: &str) -> Option<(u64, u64, u64)> {
    let mut numbers = text.trim().split('.').map(str::parse::<u64>);
    let version = (
        numbers.next()?.ok()?,
        numbers.next()?.ok()?,
        numbers.next()?.ok()?,
    );
    numbers.next().is_none().then_some(version)
}

/// Whether `own` is a lower version than `needed`. A version that cannot be
/// read is not older: the run goes on, and the deployment decides.
pub fn is_older(own: &str, needed: &str) -> bool {
    matches!((version(own), version(needed)), (Some(own), Some(needed)) if own < needed)
}

/// Asks the deployment for its manifest for this computer.
pub async fn fetch(remote: &Remote) -> Result<Manifest, ManifestError> {
    let path = format!(
        "/api/archestra-cli/connect-manifest?platform={}&target={}",
        super::approval::platform(),
        crate::program::target()
    );
    let base_url = remote.base_url().to_owned();
    let answer = remote.get(&path).await.map_err(|error| match error {
        // A deployment from before `archestra connect` has no such route
        // (404). One that already serves the program reads the path as the
        // download for a computer named "connect-manifest", and refuses
        // that name (400).
        error if matches!(error.status(), Some(400 | 404)) => ManifestError::NotOffered {
            base_url: base_url.clone(),
        },
        error => ManifestError::Remote(error),
    })?;
    match answer.get("format").and_then(serde_json::Value::as_u64) {
        Some(MANIFEST_FORMAT) => {}
        Some(format) if format > MANIFEST_FORMAT => {
            return Err(ManifestError::NewerFormat { base_url });
        }
        _ => return Err(ManifestError::NotOffered { base_url }),
    }
    serde_json::from_value(answer).map_err(|error| {
        ManifestError::Remote(RemoteError::Unreadable {
            base_url,
            reason: error.to_string(),
        })
    })
}

/// Asks which of `urls` the deployment serves: a setup from another address
/// of the same deployment is not "another deployment".
pub async fn known_origins(remote: &Remote, urls: &[String]) -> Vec<String> {
    if urls.is_empty() {
        return Vec::new();
    }
    let body = serde_json::json!({ "origins": urls.iter().take(16).collect::<Vec<_>>() });
    remote
        .post("/api/archestra-cli/known-origins", &body)
        .await
        .ok()
        .and_then(|answer| answer.get("known").cloned())
        .and_then(|known| serde_json::from_value(known).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_have_an_order() {
        assert!(is_older("0.1.12", "0.2.0"));
        assert!(is_older("0.2.0", "0.10.0"));
        assert!(!is_older("0.2.0", "0.2.0"));
        assert!(!is_older("1.0.0", "0.9.9"));
        // A text that is no version decides nothing.
        assert!(!is_older("0.2.0", "next"));
        assert!(!is_older("dev", "0.2.0"));
        assert_eq!(version("1.2.3.4"), None);
    }

    #[test]
    fn the_icon_of_a_manifest_is_read_and_one_that_is_not_understood_is_none() {
        let with = |icon: serde_json::Value| -> Manifest {
            serde_json::from_value(serde_json::json!({
                "format": 1, "appName": "Acme AI", "minProgramVersion": "0.2.0", "icon": icon,
            }))
            .expect("manifest")
        };
        assert_eq!(
            with(serde_json::json!({ "sha256": "ab", "darkSha256": "cd" })).icon,
            Some(ManifestIcon {
                sha256: "ab".to_owned(),
                dark_sha256: Some("cd".to_owned()),
            })
        );
        assert_eq!(
            with(serde_json::json!({ "sha256": "ab", "darkSha256": null })).icon,
            Some(ManifestIcon {
                sha256: "ab".to_owned(),
                dark_sha256: None,
            })
        );
        assert_eq!(with(serde_json::Value::Null).icon, None);
        assert_eq!(with(serde_json::json!({ "darkSha256": "cd" })).icon, None);
        assert_eq!(with(serde_json::json!("later")).icon, None);
        // A deployment from before the field.
        let before: Manifest = serde_json::from_value(serde_json::json!({
            "format": 1, "appName": "Acme AI", "minProgramVersion": "0.2.0",
        }))
        .expect("manifest");
        assert_eq!(before.icon, None);
    }

    #[test]
    fn a_manifest_of_a_newer_deployment_is_read() {
        let manifest: Manifest = serde_json::from_value(serde_json::json!({
            "format": 1,
            "deploymentId": null,
            "appName": "Archestra",
            "programVersion": null,
            "programSha256": null,
            "minProgramVersion": "0.2.0",
            "mcpToolPrefix": "archestra__",
            "later": true,
            "apps": [{
                "id": "claude-code", "label": "Claude Code", "enabled": true, "hasPlan": true,
                "revision": 1, "minProgramVersion": "99.0.0", "command": "claude",
                "detect": [
                    { "kind": "command", "name": "claude" },
                    { "kind": "path", "path": { "base": "home", "rel": ".local/bin/claude" } },
                    { "kind": "path", "path": { "base": "moon", "rel": "x" } },
                    { "kind": "registry", "key": "HKCU" }
                ],
                "footprint": [], "quitsApp": false
            }]
        }))
        .expect("manifest");
        let app = manifest.app("claude-code").expect("app");
        assert_eq!(app.detect.len(), 4);
        assert!(matches!(app.detect[3], Probe::Unknown));
        assert_eq!(app.needs_newer_program(), Some("99.0.0"));
        assert_eq!(
            manifest.needs_newer_program().is_some(),
            is_older(PROGRAM_VERSION, "0.2.0")
        );

        let home = tempfile::tempdir().expect("home");
        let env = Environment::new(home.path());
        assert!(!app.is_found(&env, &super::super::command::SystemRunner));
        // Part by part: the path shows with this system's separators.
        let program = home.path().join(".local").join("bin").join("claude");
        std::fs::create_dir_all(program.parent().expect("folder")).expect("folder");
        std::fs::write(&program, "").expect("program");
        assert!(app.is_found(&env, &super::super::command::SystemRunner));
        assert_eq!(
            app.detect[1].describe(&env),
            Some(program.display().to_string())
        );
        assert_eq!(app.detect[2].describe(&env), None);
    }
}
