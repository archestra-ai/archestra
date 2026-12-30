//! The descriptor of an app's startup check:
//! `{archestraDir}/connect/startup/<clientId>.json`. A step of the app's
//! plan writes it (part `launch`), so it changes with each connect and goes
//! away with a disconnect. It holds the token of the managed instructions,
//! so the file is private.

use std::path::{Path, PathBuf};

use serde::Deserialize;

/// The descriptor format this program reads. A newer one is left alone: the
/// app then starts plainly until this program is updated.
pub const DESCRIPTOR_FORMAT: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Descriptor {
    pub format: u32,
    pub client_id: String,
    /// The app, as people see it: "Claude Code".
    pub label: String,
    /// The deployment, as `scheme://host[:port]`.
    pub origin: String,
    /// The app's program name on `PATH`: `claude`.
    #[serde(default)]
    pub command: Option<String>,
    /// The app's short name in the screen's `(Y/n)` prompt: "Claude". The
    /// label when absent.
    #[serde(default)]
    pub prompt_name: Option<String>,
    /// The prefix the gateway gives tool names, when the setup has a gateway.
    #[serde(default)]
    pub tool_prefix: Option<String>,
    /// First arguments that start a utility of the app, not a session.
    #[serde(default)]
    pub utility_subcommands: Vec<String>,
    /// Arguments that mean no person is at the terminal (`-p`).
    #[serde(default)]
    pub non_interactive_args: Vec<String>,
    /// What the check asks the deployment about, in the order shown.
    #[serde(default)]
    pub resources: Vec<Resource>,
    #[serde(default)]
    pub prompt: Option<PromptRules>,
    #[serde(default)]
    pub instructions: Option<Instructions>,
    #[serde(default)]
    pub refresh: Option<Refresh>,
    #[serde(default)]
    pub permissions: Option<Permissions>,
    /// The setup has the LLM proxy and the app must call each tool itself,
    /// so the proxy sees it (Codex: no code mode, no web search of its own).
    #[serde(default)]
    pub direct_tools: bool,
    /// The launch shows nothing: no screen, no check of the deployment, no
    /// instructions and no refresh. It only passes the arguments of
    /// `direct_tools`. A program from before the field runs the whole check.
    #[serde(default)]
    pub quiet: bool,
    /// Codex: the gateway is required on a launch with no person at the
    /// terminal (`codex exec`), which otherwise sends its first request
    /// before the gateway's tools exist.
    #[serde(default)]
    pub unattended_gateway: Option<UnattendedGateway>,
}

impl Descriptor {
    /// The program name in messages and for the app's own commands.
    pub fn command(&self) -> &str {
        self.command.as_deref().unwrap_or(&self.client_id)
    }
}

/// One row of the check.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Resource {
    /// The part of the setup it belongs to: `proxy`, `tools` or `skills`.
    pub part: String,
    /// The row text: "MCP gateway (prod_gateway)".
    pub label: String,
    /// The name in a failure: "MCP gateway (prod-gateway)".
    pub fail_name: String,
    /// The health query key: `mcp` or `llm`. None: no down marker.
    #[serde(default)]
    pub query: Option<String>,
    /// The id or slug the deployment knows the resource by.
    #[serde(default, rename = "ref")]
    pub reference: Option<String>,
}

/// When the managed instructions are not passed to the app, and how.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PromptRules {
    #[serde(default)]
    pub skip_subcommands: Vec<String>,
    #[serde(default)]
    pub skip_flags: Vec<String>,
    #[serde(default)]
    pub style: PromptStyle,
}

/// How the instructions reach the app.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PromptStyle {
    /// `--append-system-prompt-file <file>` (Claude Code).
    #[default]
    AppendSystemPromptFile,
    /// `-c developer_instructions="<text>"` (Codex).
    CodexDeveloperInstructions,
    /// A style from a newer deployment: no instructions argument.
    #[serde(other)]
    Unknown,
}

/// Where the managed instructions come from.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Instructions {
    pub url: String,
    pub token: String,
}

/// The marketplace and plugins brought up to date after the app exits.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Refresh {
    pub marketplace: String,
    #[serde(default)]
    pub plugins: Vec<String>,
    /// The app's arguments for each command, in order. Absent: Claude
    /// Code's commands for the marketplace and its plugins.
    #[serde(default)]
    pub commands: Option<Vec<Vec<String>>>,
}

/// The permission rules a setup owns, for the tool-prefix sync.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Permissions {
    pub server_name: String,
    #[serde(default)]
    pub tool_names: Vec<String>,
    pub step_id: String,
}

/// What makes the gateway required on a launch with no person at the
/// terminal. It applies only while `config_line` is a line of Codex's
/// `config.toml` (the override on a server Codex does not have is a config
/// error) and `url` answers: an unreachable gateway never stops a launch.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnattendedGateway {
    pub config_line: String,
    pub url: String,
    /// Put before the person's arguments.
    #[serde(default)]
    pub arguments: Vec<String>,
}

/// The folder of the descriptors and the check's own files.
pub fn startup_dir(archestra_dir: &Path) -> PathBuf {
    archestra_dir.join("connect").join("startup")
}

pub fn descriptor_path(archestra_dir: &Path, client_id: &str) -> PathBuf {
    startup_dir(archestra_dir).join(format!("{client_id}.json"))
}

/// The managed instructions the app reads at start.
pub fn prompt_path(archestra_dir: &Path, client_id: &str) -> PathBuf {
    startup_dir(archestra_dir).join(format!("{client_id}.prompt.md"))
}

/// When the marketplace was last brought up to date.
pub fn refresh_stamp_path(archestra_dir: &Path, client_id: &str) -> PathBuf {
    startup_dir(archestra_dir).join(format!("{client_id}.refresh"))
}

/// The model catalog the app reads when it must call tools directly.
pub fn model_catalog_path(archestra_dir: &Path, client_id: &str) -> PathBuf {
    startup_dir(archestra_dir).join(format!("{client_id}.models.json"))
}

/// The descriptor of the app, when there is one this program can use.
pub fn load(archestra_dir: &Path, client_id: &str) -> Option<Descriptor> {
    let text = std::fs::read(descriptor_path(archestra_dir, client_id)).ok()?;
    let descriptor: Descriptor = serde_json::from_slice(&text).ok()?;
    (descriptor.format == DESCRIPTOR_FORMAT && descriptor.client_id == client_id)
        .then_some(descriptor)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXAMPLE: &str = r#"{
      "format": 1,
      "clientId": "claude-code",
      "label": "Claude Code",
      "appName": "Archestra",
      "origin": "https://archestra.example.com",
      "command": "claude",
      "toolPrefix": "archestra__",
      "utilitySubcommands": ["auth", "mcp"],
      "nonInteractiveArgs": ["-p", "--print"],
      "resources": [
        { "part": "proxy", "label": "LLM proxy (Anthropic)", "failName": "LLM proxy (profile-123)", "query": "llm", "ref": "profile-123" },
        { "part": "skills", "label": "Skills (acme)", "failName": "skills (acme)", "query": null, "ref": null }
      ],
      "prompt": { "skipSubcommands": ["auth"], "skipFlags": ["--help"] },
      "instructions": { "url": "https://archestra.example.com/v1/connection-instructions", "token": "cmi1_x" },
      "refresh": { "marketplace": "acme", "plugins": ["acme", "tools"] },
      "permissions": { "serverName": "prod_gateway", "toolNames": ["run_tool"], "stepId": "claude-code.permissions" },
      "later": "a field from a newer deployment"
    }"#;

    #[test]
    fn reads_the_descriptor_of_the_app() {
        let dir = tempfile::tempdir().unwrap();
        let path = descriptor_path(dir.path(), "claude-code");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, EXAMPLE).unwrap();
        let descriptor = load(dir.path(), "claude-code").unwrap();
        assert_eq!(descriptor.resources.len(), 2);
        assert_eq!(
            descriptor.resources[0].reference.as_deref(),
            Some("profile-123")
        );
        assert_eq!(descriptor.resources[1].query, None);
        assert_eq!(descriptor.refresh.unwrap().plugins, ["acme", "tools"]);
        assert!(load(dir.path(), "codex").is_none());
        // Fields that came later: their defaults for an older descriptor.
        let descriptor = load(dir.path(), "claude-code").unwrap();
        assert_eq!(
            descriptor.prompt.unwrap().style,
            PromptStyle::AppendSystemPromptFile
        );
        assert_eq!(descriptor.refresh.unwrap().commands, None);
        assert!(!descriptor.direct_tools);
    }

    #[test]
    fn reads_the_fields_of_codex() {
        let dir = tempfile::tempdir().unwrap();
        let path = descriptor_path(dir.path(), "codex");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        let codex = |style: &str| {
            EXAMPLE
                .replace("\"clientId\": \"claude-code\"", "\"clientId\": \"codex\"")
                .replace(
                    "\"skipFlags\": [\"--help\"] }",
                    &format!("\"skipFlags\": [\"--help\"], \"style\": \"{style}\" }}"),
                )
                .replace(
                    "\"plugins\": [\"acme\", \"tools\"] }",
                    "\"plugins\": [\"tools\"], \"commands\": [[\"plugin\", \"marketplace\", \"upgrade\", \"acme\"]] }",
                )
                .replace("\"permissions\": {", "\"directTools\": true, \"permissions\": {")
        };
        std::fs::write(&path, codex("codexDeveloperInstructions")).unwrap();
        let descriptor = load(dir.path(), "codex").unwrap();
        assert_eq!(
            descriptor.prompt.unwrap().style,
            PromptStyle::CodexDeveloperInstructions
        );
        assert_eq!(
            descriptor.refresh.unwrap().commands,
            Some(vec![vec![
                "plugin".to_owned(),
                "marketplace".to_owned(),
                "upgrade".to_owned(),
                "acme".to_owned()
            ]])
        );
        assert!(descriptor.direct_tools);
        std::fs::write(&path, codex("somethingNewer")).unwrap();
        let descriptor = load(dir.path(), "codex").unwrap();
        assert_eq!(descriptor.prompt.unwrap().style, PromptStyle::Unknown);
    }

    #[test]
    fn leaves_a_newer_or_broken_descriptor_alone() {
        let dir = tempfile::tempdir().unwrap();
        let path = descriptor_path(dir.path(), "claude-code");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, EXAMPLE.replace("\"format\": 1", "\"format\": 2")).unwrap();
        assert!(load(dir.path(), "claude-code").is_none());
        std::fs::write(&path, "{").unwrap();
        assert!(load(dir.path(), "claude-code").is_none());
        std::fs::write(
            &path,
            EXAMPLE.replace("\"clientId\": \"claude-code\"", "\"clientId\": \"codex\""),
        )
        .unwrap();
        assert!(load(dir.path(), "claude-code").is_none());
    }
}
