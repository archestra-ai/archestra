//! The inventory for "My AI" in Archestra: the MCP servers and the skills
//! that Claude Code and Codex have on this computer, read from their own
//! files. Nothing is started to find them (`claude mcp list` would start the
//! servers). The upload of sessions (`crate::sessions`) sends it whole to
//! `PUT /api/my-ai/inventory`; each send replaces what Archestra had of the
//! device.
//!
//! Each entry is reported as one harness has it in one scope: Archestra
//! merges them. The values of environment variables and headers never
//! leave the computer, only their names; arguments and addresses go with
//! what looks like a credential in them replaced ([`server`]). What
//! Archestra itself installed (its marketplace, its plugins) is left out,
//! so that nothing comes back to it as the person's own.

mod claude;
mod codex;
mod server;
mod skills;

use std::path::{Path, PathBuf};

use serde::Serialize;
use serde_json::Value;

/// The variable that moves the folder of Codex.
const CODEX_HOME: &str = "CODEX_HOME";

/// What `PUT /api/my-ai/inventory` takes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Inventory {
    pub device: Device,
    pub harnesses: Vec<Harness>,
    pub mcp_servers: Vec<McpServer>,
    pub skills: Vec<Skill>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Device {
    pub hostname: String,
    /// `macos`, `linux` or `windows`.
    pub platform: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum HarnessId {
    ClaudeCode,
    Codex,
}

/// A harness on this computer; its version when it is known without
/// running it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct Harness {
    pub id: HarnessId,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Scope {
    /// The person's, in every project.
    User,
    /// In a project's own file, shared with whoever has the project.
    Project,
    /// The person's, in one project (Claude Code's `~/.claude.json`).
    Local,
    /// From a plugin.
    Plugin,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Transport {
    Stdio,
    Http,
    Sse,
}

/// One MCP server as one harness has it in one scope. No value of a
/// variable or a header: only their names.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpServer {
    pub harness: HarnessId,
    pub scope: Scope,
    /// The project's folder, or the plugin (`name@marketplace`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_ref: Option<String>,
    pub name: String,
    pub transport: Transport,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub args: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub env_keys: Vec<String>,
    pub header_keys: Vec<String>,
    /// The variables and headers whose value is written in the config
    /// itself, not taken from the environment.
    pub inline_secret_keys: Vec<String>,
    pub enabled: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum SkillSource {
    User,
    Project,
    Plugin,
    /// Shipped with the harness, or synced to every account by its vendor.
    System,
    /// The person's, put there by the harness's own sync (Claude Code's
    /// `skills/synced`).
    Synced,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Skill {
    pub harness: HarnessId,
    pub source: SkillSource,
    /// The project's folder, or the plugin (`name@marketplace`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
    pub name: String,
    pub description: String,
    /// SHA-256 of the skill's folder: its files in path order, each its
    /// path and its bytes.
    pub digest: String,
    /// The whole `SKILL.md`: of a user's skill only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// The other files of the folder: of a user's skill only.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub files: Vec<SkillFile>,
    /// Where its `SKILL.md` is, with links resolved: not sent.
    #[serde(skip)]
    pub file: PathBuf,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub(crate) struct SkillFile {
    pub path: String,
    pub content: String,
    pub encoding: Encoding,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Encoding {
    Utf8,
    Base64,
}

/// Where the harnesses keep their files, and what of them Archestra put
/// there.
#[derive(Debug, Clone)]
pub(crate) struct Places {
    pub home: PathBuf,
    /// Claude Code's folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`.
    pub claude_dir: PathBuf,
    /// Claude Code's state file: in `CLAUDE_CONFIG_DIR` when it is set,
    /// else `~/.claude.json`.
    pub claude_json: PathBuf,
    /// `CODEX_HOME`, else `~/.codex`.
    pub codex_home: PathBuf,
    pub archestra: Archestra,
}

impl Places {
    /// The places of this computer, by the variables of this process.
    pub(crate) fn of(home: &Path) -> Self {
        let claude_config = std::env::var_os(super::CLAUDE_CONFIG_DIR)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from);
        let codex_home = std::env::var_os(CODEX_HOME)
            .filter(|value| !value.is_empty())
            .map_or_else(|| home.join(".codex"), PathBuf::from);
        Self {
            home: home.to_path_buf(),
            claude_dir: super::claude_dir(home),
            claude_json: claude_config
                .unwrap_or_else(|| home.to_path_buf())
                .join(".claude.json"),
            codex_home,
            archestra: Archestra::of(home),
        }
    }
}

/// What tells that Archestra installed a marketplace: its source is in
/// Archestra's own folder, or at the address of a deployment this computer
/// knows.
#[derive(Debug, Clone)]
pub(crate) struct Archestra {
    pub dir: PathBuf,
    /// The origins (`https://host:port`) of the deployments.
    pub origins: Vec<String>,
}

impl Archestra {
    fn of(home: &Path) -> Self {
        let origins = match crate::contexts::load(home) {
            crate::contexts::Loaded::Ready(contexts) => contexts
                .contexts
                .iter()
                .filter_map(|context| origin(&context.base_url))
                .collect(),
            _ => Vec::new(),
        };
        Self {
            dir: crate::layout::archestra_dir(home),
            origins,
        }
    }

    /// Whether a marketplace's source (an address or a folder) is
    /// Archestra's.
    fn owns(&self, source: &str) -> bool {
        if let Some(origin) = origin(source) {
            return self.origins.contains(&origin);
        }
        let path = Path::new(source);
        path.is_absolute()
            && (path.starts_with(&self.dir) || real(path).starts_with(real(&self.dir)))
    }

    /// Whether any of the places a marketplace entry names is Archestra's:
    /// the strings in it, one level down (`source.url`, `source.path`,
    /// `installLocation`).
    fn owns_entry(&self, entry: &Value) -> bool {
        let strings = |value: &Value| -> Vec<String> {
            match value {
                Value::String(text) => vec![text.clone()],
                Value::Object(map) => map
                    .values()
                    .filter_map(Value::as_str)
                    .map(str::to_owned)
                    .collect(),
                _ => Vec::new(),
            }
        };
        let mut found = strings(entry);
        if let Value::Object(map) = entry {
            for value in map.values().filter(|value| value.is_object()) {
                found.extend(strings(value));
            }
        }
        found.iter().any(|source| self.owns(source))
    }
}

/// `scheme://host[:port]` of an address; `None` for anything that is not
/// one.
fn origin(text: &str) -> Option<String> {
    let url = reqwest::Url::parse(text).ok()?;
    if !matches!(url.scheme(), "http" | "https" | "ssh" | "git") {
        return None;
    }
    let host = url.host_str()?;
    Some(match url.port_or_known_default() {
        Some(port) => format!("{}://{host}:{port}", url.scheme()),
        None => format!("{}://{host}", url.scheme()),
    })
}

fn real(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

/// The inventory of this computer: it reads files only.
pub(crate) fn collect(places: &Places) -> Inventory {
    let mut inventory = Inventory {
        device: Device {
            hostname: crate::bridge::sign_in::device_name(),
            platform: crate::connect::approval::platform(),
        },
        harnesses: Vec::new(),
        mcp_servers: Vec::new(),
        skills: Vec::new(),
    };
    if places.claude_dir.is_dir() || places.claude_json.is_file() {
        inventory.harnesses.push(Harness {
            id: HarnessId::ClaudeCode,
            version: claude::version(&places.home),
        });
        claude::collect(places, &mut inventory);
    }
    if places.codex_home.is_dir() {
        inventory.harnesses.push(Harness {
            id: HarnessId::Codex,
            version: None,
        });
        codex::collect(places, &mut inventory);
    }
    inventory
}

/// A JSON file, read as it is now; `None` when it is missing or not JSON
/// (a file a harness is writing at this moment counts as missing).
fn read_json(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

/// The newest folder in `dir`: the version of a plugin that its harness
/// installed last.
fn newest_dir(dir: &Path) -> Option<PathBuf> {
    std::fs::read_dir(dir)
        .ok()?
        .flatten()
        .filter(|entry| entry.path().is_dir())
        .max_by_key(|entry| {
            let modified = entry.metadata().and_then(|meta| meta.modified()).ok();
            (modified, entry.file_name())
        })
        .map(|entry| entry.path())
}

/// The folders a plugin's manifest names for a key (`skills`, `mcpServers`):
/// a path or a list of paths, from the plugin's folder.
fn manifest_paths(root: &Path, value: Option<&Value>) -> Vec<PathBuf> {
    let paths: Vec<&str> = match value {
        Some(Value::String(path)) => vec![path.as_str()],
        Some(Value::Array(items)) => items.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    paths
        .into_iter()
        .map(|path| root.join(path.trim_start_matches("./")))
        .collect()
}

#[cfg(test)]
mod tests;
