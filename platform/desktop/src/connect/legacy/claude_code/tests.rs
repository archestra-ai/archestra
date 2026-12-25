//! Claude Code's setup from before receipts on made-up trees, in the shapes
//! the installer wrote on macOS and Linux (bash) and on Windows
//! (PowerShell). The values are made up; none is a real key.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;
use crate::connect::command::{CommandEnv, CommandOutput, CommandRunner};
use crate::connect::plan::AppSpec;
use crate::connect::progress::Recorder;
use crate::connect::transaction::{DisconnectOutcome, Engine};
use crate::connect::undo::Undo;
use crate::connect::{Options, Timings};

const ORIGIN: &str = "https://archestra.example.com";
const OTHER: &str = "https://staging.example.com";
const KEY: &str = "arch_test_value";
const MARKETPLACE: &str = "acme-skills";

/// The user's settings before the installer, in the format the installer
/// wrote them back (two spaces).
const USER_SETTINGS: &str = r#"{
  "model": "opus",
  "env": {
    "AWS_REGION": "eu-west-1",
    "ANTHROPIC_CUSTOM_HEADERS": "X-Team: platform"
  },
  "permissions": {
    "allow": [
      "Bash(ls:*)"
    ]
  }
}
"#;

/// A home folder.
struct Home {
    dir: tempfile::TempDir,
}

impl Home {
    fn new() -> Self {
        let home = Self {
            dir: tempfile::tempdir().expect("home"),
        };
        home.write(".archestra/bin/archestra", "program");
        home
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    fn file(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .fold(self.path().to_path_buf(), |path, part| path.join(part))
    }

    fn write(&self, rel: &str, text: &str) {
        let path = self.file(rel);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(path, text).expect("write");
    }

    fn json(&self, rel: &str) -> Value {
        serde_json::from_str(&std::fs::read_to_string(self.file(rel)).expect("read")).expect("json")
    }

    fn write_json(&self, rel: &str, value: &Value) {
        self.write(
            rel,
            &format!("{}\n", serde_json::to_string_pretty(value).expect("json")),
        );
    }

    fn tree(&self) -> BTreeMap<String, Option<Vec<u8>>> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, Option<Vec<u8>>>) {
            for entry in std::fs::read_dir(dir).expect("read dir") {
                let path = entry.expect("entry").path();
                let name = path
                    .strip_prefix(root)
                    .expect("inside")
                    .to_string_lossy()
                    .replace('\\', "/");
                if path.is_dir() {
                    out.insert(format!("{name}/"), None);
                    walk(root, &path, out);
                } else {
                    out.insert(name, Some(std::fs::read(&path).expect("read")));
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(self.path(), self.path(), &mut out);
        out
    }
}

/// A value quoted as the installer's `sh()` quoted it.
fn sh(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

/// A value quoted as the installer's `psq()` quoted it.
fn psq(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

/// What one run of the installer set up.
#[derive(Clone)]
struct Old {
    origin: &'static str,
    gateway: Option<&'static str>,
    proxy: Option<Proxy>,
    /// The plugins of the marketplace (with its skills when `skills`).
    marketplace: Option<(bool, Vec<&'static str>)>,
    windows: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Proxy {
    AnthropicKey,
    AnthropicPassthrough,
    BedrockKey,
}

impl Old {
    fn all() -> Self {
        Self {
            origin: ORIGIN,
            gateway: Some("archestra"),
            proxy: Some(Proxy::AnthropicKey),
            marketplace: Some((true, vec!["acme-tools", "Acme Review"])),
            windows: false,
        }
    }

    fn gateway_url(&self) -> String {
        format!("{}/v1/mcp/gateway-ref", self.origin)
    }

    fn proxy_url(&self) -> String {
        match self.proxy {
            Some(Proxy::BedrockKey) => format!("{}/v1/bedrock/profile-1", self.origin),
            _ => format!("{}/v1/anthropic/profile-1", self.origin),
        }
    }

    fn clone_url(&self) -> String {
        let host = self.origin.trim_start_matches("https://");
        format!("https://x:{KEY}@{host}/skills/marketplace.git")
    }

    fn rules(&self) -> Vec<String> {
        let gateway = self.gateway.unwrap_or_default();
        ["archestra__run_tool", "archestra__check"]
            .iter()
            .map(|tool| format!("mcp__{gateway}__{tool}"))
            .collect()
    }

    /// The top of the guard: what it names.
    fn guard_sh(&self) -> String {
        let mut urls = Vec::new();
        let mut kinds = Vec::new();
        if self.proxy.is_some() {
            urls.push(sh(&self.proxy_url()));
            kinds.push("proxy");
        }
        if self.gateway.is_some() {
            urls.push(sh(&self.gateway_url()));
            kinds.push("mcp");
        }
        if self.marketplace.is_some() {
            urls.push(sh(&format!("{}/skills/marketplace.git", self.origin)));
            kinds.push("skills");
        }
        let mut text = format!(
            "#!/usr/bin/env bash\n# Archestra startup guard\nset -u\n\nAPP_NAME='Archestra'\nGUARD_PATH=\"$HOME/.archestra/claude-startup-guard.sh\"\nHEALTH_URL={}\nGUARD_FORMAT_VERSION=12\nGUARD_URLS=({})\nGUARD_KINDS=({})\n\n",
            sh(&format!("{}/api/connection-health?ref=r1", self.origin)),
            urls.join(" "),
            kinds.join(" ")
        );
        if let Some(gateway) = self.gateway {
            text.push_str(&format!(
                "\n\nMCP_SERVER_NAME={}\nMCP_SERVER_URL={}",
                sh(gateway),
                sh(&self.gateway_url())
            ));
        }
        if let Some((_, plugins)) = &self.marketplace {
            text.push_str(&format!(
                "\nSKILLS_MARKETPLACE_NAME={}\nPLUGIN_NAMES={}",
                sh(MARKETPLACE),
                sh(&plugins.join("\n"))
            ));
        }
        text.push_str("\n\ndisconnect_verify() {\n  MCP_SERVER_NAME=other\n}\n");
        text
    }

    fn guard_ps1(&self) -> String {
        let mut remotes = Vec::new();
        if self.proxy.is_some() {
            remotes.push(format!(
                "  @{{ Label = 'LLM proxy'; Url = {}; Kind = 'proxy'; FailName = 'LLM proxy'; DownMarker = '' }}",
                psq(&self.proxy_url())
            ));
        }
        if self.gateway.is_some() {
            remotes.push(format!(
                "  @{{ Label = 'MCP gateway'; Url = {}; Kind = 'mcp'; FailName = 'MCP gateway'; DownMarker = '\"mcp\":\"down\"' }}",
                psq(&self.gateway_url())
            ));
        }
        let mut text = format!(
            "\u{feff}# Archestra startup guard\r\n$AppName = 'Archestra'\r\n$HealthUrl = {}\r\n$GuardFormatVersion = 12\r\n$Remotes = @(\r\n{}\r\n)",
            psq(&format!("{}/api/connection-health", self.origin)),
            remotes.join("\r\n")
        );
        if let Some(gateway) = self.gateway {
            text.push_str(&format!(
                "\r\n$McpServerName = {}\r\n$McpServerUrl = {}",
                psq(gateway),
                psq(&self.gateway_url())
            ));
        }
        if let Some((_, plugins)) = &self.marketplace {
            let names: Vec<String> = plugins.iter().map(|name| psq(name)).collect();
            text.push_str(&format!(
                "\r\n$SkillsMarketplaceName = {}\r\n$PluginNames = @({})",
                psq(MARKETPLACE),
                names.join(", ")
            ));
        }
        text.push_str("\r\n\r\n$GuardPath = Join-Path $env:USERPROFILE '.archestra/claude-startup-guard.ps1'\r\n");
        text
    }

    fn block(&self) -> String {
        let end = if self.windows { "\r\n" } else { "\n" };
        [
            "# >>> archestra claude guard >>>",
            "# Pre-flight connectivity check for Archestra-connected Claude Code.",
            "# Remove this block and ~/.archestra/claude-startup-guard.sh to uninstall.",
            "claude() {",
            "  if [ -x \"$HOME/.archestra/claude-startup-guard.sh\" ]; then \"$HOME/.archestra/claude-startup-guard.sh\" \"$@\" || true; fi",
            "  command claude \"$@\"",
            "}",
            "# <<< archestra claude guard <<<",
        ]
        .iter()
        .map(|line| format!("{line}{end}"))
        .collect()
    }

    /// Writes what the installer wrote: into `config` (`CLAUDE_CONFIG_DIR`
    /// when given) and the home folder.
    fn install(&self, home: &Home, config: Option<&str>) {
        let config_dir = config.unwrap_or(".claude");
        let config_home = config.unwrap_or("");
        let at = |base: &str, rel: &str| {
            if base.is_empty() {
                rel.to_owned()
            } else {
                format!("{base}/{rel}")
            }
        };
        let claude_json = at(config_home, ".claude.json");
        let settings = at(config_dir, "settings.json");
        if let Some(gateway) = self.gateway {
            let mut document = if home.file(&claude_json).exists() {
                home.json(&claude_json)
            } else {
                json!({ "firstStartTime": "2026-01-01T00:00:00.000Z" })
            };
            document["mcpServers"][gateway] = json!({ "type": "http", "url": self.gateway_url() });
            home.write_json(&claude_json, &document);
            // The permission rules and their ledger. The backup comes at the
            // LLM proxy step, after them.
            let mut document = self.settings(home, &settings);
            let allow = document["permissions"]["allow"]
                .as_array_mut()
                .map(std::mem::take)
                .unwrap_or_default();
            let mut allow: Vec<Value> = allow;
            for rule in self.rules() {
                allow.push(json!(rule));
            }
            document["permissions"]["allow"] = Value::Array(allow);
            home.write_json(&settings, &document);
            home.write_json(
                &at(config_home, ".archestra/claude-appa-permissions.json"),
                &json!({ gateway: self.rules() }),
            );
        }
        if let Some(proxy) = self.proxy {
            // The shell installer always wrote `~/.claude/settings.json`.
            let settings = ".claude/settings.json";
            self.backup(home, settings);
            let mut document = self.settings(home, settings);
            let env = &mut document["env"];
            match proxy {
                Proxy::AnthropicKey | Proxy::AnthropicPassthrough => {
                    env["ANTHROPIC_BASE_URL"] = json!(self.proxy_url());
                    if proxy == Proxy::AnthropicKey {
                        env["ANTHROPIC_AUTH_TOKEN"] = json!(format!("{KEY}_virtual"));
                    }
                }
                Proxy::BedrockKey => {
                    env["CLAUDE_CODE_USE_BEDROCK"] = json!("1");
                    env["AWS_REGION"] = json!("us-east-1");
                    env["ANTHROPIC_BEDROCK_BASE_URL"] = json!(self.proxy_url());
                    env["AWS_BEARER_TOKEN_BEDROCK"] = json!(format!("{KEY}_bearer"));
                }
            }
            env["CLAUDE_CODE_GATEWAY_HINT_HEADERS"] = json!("1");
            let mut lines: Vec<String> = env["ANTHROPIC_CUSTOM_HEADERS"]
                .as_str()
                .map(|text| text.lines().map(str::to_owned).collect())
                .unwrap_or_default();
            lines.push("X-Archestra-Agent-Id: claude-code".to_owned());
            if proxy == Proxy::AnthropicPassthrough {
                lines.push(format!("X-Archestra-Virtual-Key: {KEY}_passthrough"));
            }
            env["ANTHROPIC_CUSTOM_HEADERS"] = json!(lines.join("\n"));
            home.write_json(settings, &document);
        }
        if let Some((skills, plugins)) = &self.marketplace {
            let mut document = self.settings(home, &settings);
            document["extraKnownMarketplaces"][MARKETPLACE] = json!({
                "source": { "source": "git", "url": self.clone_url() },
                "autoUpdate": true,
            });
            let mut refs: Vec<String> = plugins
                .iter()
                .map(|plugin| format!("{plugin}@{MARKETPLACE}"))
                .collect();
            if *skills {
                refs.insert(0, format!("{MARKETPLACE}@{MARKETPLACE}"));
            }
            for reference in &refs {
                document["enabledPlugins"][reference] = json!(true);
            }
            home.write_json(&settings, &document);
            home.write_json(
                &at(config_dir, "plugins/known_marketplaces.json"),
                &json!({ MARKETPLACE: { "source": { "source": "git", "url": self.clone_url() } } }),
            );
            home.write(
                &at(
                    config_dir,
                    &format!("plugins/marketplaces/{MARKETPLACE}/.claude-plugin/marketplace.json"),
                ),
                "{}\n",
            );
            let installed: serde_json::Map<String, Value> = refs
                .iter()
                .map(|reference| (reference.clone(), json!([{ "scope": "user" }])))
                .collect();
            home.write_json(
                &at(config_dir, "plugins/installed_plugins.json"),
                &json!({ "version": 2, "plugins": installed }),
            );
        }
        // The startup check.
        if self.windows {
            home.write(".archestra/claude-startup-guard.ps1", &self.guard_ps1());
            home.write(
                ".archestra/claude-startup-guard.ps1.prompt.md",
                "Use the gateway.",
            );
            home.write(
                ".archestra/claude-startup-guard.ps1.instructions-source.json",
                &format!(
                    "{{\"url\":\"{ORIGIN}/v1/connection-instructions\",\"token\":\"cmi1_{KEY}\"}}"
                ),
            );
            for edition in ["WindowsPowerShell", "PowerShell"] {
                let rel = format!("Documents/{edition}/profile.ps1");
                let before = std::fs::read_to_string(home.file(&rel)).unwrap_or_default();
                let kept: Vec<&str> = before.lines().collect();
                let mut text = kept.join("\r\n");
                if !text.is_empty() {
                    text.push_str("\r\n");
                }
                text.push_str(&self.block());
                home.write(&rel, &text);
            }
        } else {
            home.write(".archestra/claude-startup-guard.sh", &self.guard_sh());
            home.write(
                ".archestra/claude-startup-guard.sh.prompt.md",
                "Use the gateway.",
            );
            home.write(
                ".archestra/claude-startup-guard.sh.update.json",
                &format!("{{\"cloneUrl\":\"{}\"}}", self.clone_url()),
            );
            for rel in [".bashrc", ".zshrc", ".bash_profile"] {
                let before = std::fs::read_to_string(home.file(rel)).unwrap_or_default();
                home.write(rel, &format!("{before}{}", self.block()));
            }
        }
    }

    fn settings(&self, home: &Home, rel: &str) -> Value {
        if home.file(rel).exists() {
            home.json(rel)
        } else {
            json!({})
        }
    }

    fn backup(&self, home: &Home, rel: &str) {
        let backup = format!("{rel}.archestra-backup");
        if home.file(rel).exists() && !home.file(&backup).exists() {
            std::fs::copy(home.file(rel), home.file(&backup)).expect("backup");
        }
    }
}

/// A stand-in for `claude` that is not on this computer: an undo of a
/// command then only cleans up its keys.
struct NoClaude;

impl CommandRunner for NoClaude {
    fn find(&self, _name: &str, _env: &CommandEnv) -> Option<PathBuf> {
        None
    }

    fn run(
        &self,
        _program: &Path,
        _args: &[String],
        _env: &CommandEnv,
    ) -> std::io::Result<CommandOutput> {
        unreachable!("no program is found")
    }
}

fn found(os: Os, env: &Environment) -> LegacySetup {
    super::find(os, env).expect("a setup from before receipts")
}

fn disconnect(env: &Environment, setup: &LegacySetup) -> DisconnectOutcome {
    let progress = Recorder::default();
    let engine = Engine {
        env,
        runner: &NoClaude,
        progress: &progress,
        options: Options {
            timings: Timings::default(),
            ..Options::default()
        },
    };
    let mut session = engine
        .open(AppSpec {
            client_id: CLIENT_ID.to_owned(),
            command: "claude".to_owned(),
        })
        .expect("open");
    session
        .disconnect(Some(setup.entries.clone()))
        .expect("disconnect")
}

/// `kind target` of each entry, with paths below the home folder.
fn described(home: &Home, setup: &LegacySetup) -> Vec<String> {
    let rel = |path: &Path| {
        path.strip_prefix(home.path())
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    };
    setup
        .entries
        .iter()
        .map(|entry| {
            let part = entry.part.map_or("-", Part::name);
            let what = match &entry.undo {
                Undo::JsonKey(e) => format!("key {} {}", rel(&e.file), e.at.join(".")),
                Undo::JsonListItems(e) => {
                    format!("items {} {} {:?}", rel(&e.file), e.at.join("."), e.added)
                }
                Undo::JsonStringLines(e) => format!("lines {} {}", rel(&e.file), e.at.join(".")),
                Undo::File(e) => format!("file {}", rel(&e.path)),
                Undo::ProfileBlock(e) => format!(
                    "block {}{}",
                    rel(&e.file),
                    if e.created_file { " (its file)" } else { "" }
                ),
                Undo::Command(e) => format!(
                    "command {}",
                    e.undo
                        .argv
                        .as_ref()
                        .map(|argv| argv.join(" "))
                        .unwrap_or_default()
                ),
                Undo::ClaudeCodeMarketplace(e) => format!("marketplace {}", e.name),
                Undo::JsonKeyRemoved(e) => format!("removed {}", e.at.join(".")),
                Undo::TomlKey(e) => format!("toml key {} {}", rel(&e.file), e.at.join(".")),
                Undo::TomlKeyRemoved(e) => format!("toml removed {}", e.at.join(".")),
                Undo::CodexMarketplace(e) => format!("codex marketplace {}", e.name),
                Undo::ClaudeDesktopProfile(e) => format!("desktop profile {}", e.id),
                Undo::ClaudeDesktopSecret(e) => format!("desktop secret {}", e.account),
                Undo::AntigravityPlugin(e) => format!("plugin {}", e.folder.display()),
            };
            format!("{part} {} {what}", entry.step_id)
        })
        .collect()
}

/// The setup's entries hold no value of the setup: no key, no address.
fn assert_holds_no_value(setup: &LegacySetup) {
    let stored = serde_json::to_string(&setup.entries).expect("entries");
    assert!(!stored.contains(KEY), "{stored}");
    assert!(!stored.contains("gateway-ref"), "{stored}");
    assert!(!stored.contains("profile-1"), "{stored}");
}

/// Claude Desktop shares the allow rules of a gateway with Claude Code. An
/// installer's Claude Code, which has no receipt, keeps its rules as one
/// with a receipt does: the setup of another app sees them as kept, shares
/// them, and leaves them in the list when it goes.
#[cfg(unix)]
#[test]
fn the_rules_of_an_installers_claude_code_count_as_kept_for_other_apps() {
    let home = Home::new();
    home.write(".claude/settings.json", USER_SETTINGS);
    let old = Old::all();
    old.install(&home, None);
    let env = Environment::new(home.path());
    let settings = home.file(".claude/settings.json");
    let at = keys(&["permissions", "allow"]);
    let kept = |app: &str| -> Vec<String> {
        crate::connect::undo::list_items_of_other_apps(&env, app, &settings, &at)
            .into_iter()
            .flat_map(|list| list.added)
            .collect()
    };
    // For Claude Desktop, Claude Code keeps them.
    assert_eq!(kept("claude-desktop"), old.rules());
    // Claude Code does not keep them from itself.
    assert!(kept("claude-code").is_empty());
}

#[test]
fn the_whole_setup_of_bash_is_found_and_removed() {
    let home = Home::new();
    home.write(".claude/settings.json", USER_SETTINGS);
    home.write(".bashrc", "alias ll='ls -l'\n");
    home.write_json(
        ".claude.json",
        &json!({ "firstStartTime": "2026-01-01T00:00:00.000Z", "projects": { "/work/app": { "allowedTools": [] } } }),
    );
    let before = home.tree();
    let old = Old::all();
    old.install(&home, None);
    // An earlier version added the gateway in a project's local scope too.
    let mut claude_json = home.json(".claude.json");
    claude_json["projects"]["/work/app"]["mcpServers"]["archestra"] =
        json!({ "type": "http", "url": old.gateway_url() });
    home.write_json(".claude.json", &claude_json);
    home.write(
        ".local/state/archestra/claude-acme-skills.refresh",
        "1796900000\n",
    );
    home.write(".archestra/claude-startup-guard.skip", "proxy\n");
    home.write(".archestra/claude-startup-guard.sh.update-lock/pid", "4242");
    home.write(".claude/settings.json.archestra-guard-backup", "{}\n");

    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert_eq!(setup.origins, [ORIGIN]);
    assert_holds_no_value(&setup);
    assert_eq!(
        described(&home, &setup),
        [
            "tools claude-code.earlier.mcp.0 key .claude.json mcpServers.archestra",
            "tools claude-code.earlier.mcp.1 key .claude.json projects./work/app.mcpServers.archestra",
            "tools claude-code.earlier.permissions items .claude/settings.json permissions.allow [\"mcp__archestra__archestra__run_tool\", \"mcp__archestra__archestra__check\"]",
            "tools claude-code.earlier.permissions-ledger.0 key .archestra/claude-appa-permissions.json archestra",
            "proxy claude-code.earlier.proxy.0 key .claude/settings.json env.ANTHROPIC_BASE_URL",
            "proxy claude-code.earlier.proxy.1 key .claude/settings.json env.CLAUDE_CODE_GATEWAY_HINT_HEADERS",
            "proxy claude-code.earlier.proxy.2 key .claude/settings.json env.ANTHROPIC_AUTH_TOKEN",
            "proxy claude-code.earlier.proxy.headers.3 lines .claude/settings.json env.ANTHROPIC_CUSTOM_HEADERS",
            "skills claude-code.marketplace marketplace acme-skills",
            "skills claude-code.skills command claude plugin uninstall acme-skills@acme-skills",
            "plugins claude-code.plugin.acme-tools command claude plugin uninstall acme-tools@acme-skills",
            "plugins claude-code.plugin.acme-review command claude plugin uninstall Acme Review@acme-skills",
            "launch claude-code.earlier.launch.profile.0 block .zshrc (its file)",
            "launch claude-code.earlier.launch.profile.1 block .bashrc",
            "launch claude-code.earlier.launch.profile.2 block .bash_profile (its file)",
            "launch claude-code.earlier.launch.file.0 file .archestra/claude-startup-guard.sh",
            "launch claude-code.earlier.launch.file.1 file .archestra/claude-startup-guard.sh.prompt.md",
            "launch claude-code.earlier.launch.file.2 file .archestra/claude-startup-guard.sh.update-lock/pid",
            "launch claude-code.earlier.launch.file.3 file .archestra/claude-startup-guard.sh.update.json",
            "launch claude-code.earlier.launch.file.4 file .archestra/claude-startup-guard.skip",
            "launch claude-code.earlier.launch.refresh.0 file .local/state/archestra/claude-acme-skills.refresh",
            "- claude-code.earlier.backup.0 file .claude/settings.json.archestra-backup",
            "- claude-code.earlier.backup.1 file .claude/settings.json.archestra-guard-backup",
        ]
    );

    let outcome = disconnect(&env, &setup);
    assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
    assert!(outcome.left_behind.is_empty());
    assert!(outcome.receipt.is_none());
    assert_eq!(outcome.revoke_token, None);
    // The user's settings are back. `claude` was not there to uninstall the
    // plugins: Claude Code's own plugin files keep them, and the objects
    // that held the setup's keys stay empty, as after `claude mcp remove`.
    let mut settings: Value = serde_json::from_str(USER_SETTINGS).expect("json");
    settings["enabledPlugins"] = json!({});
    settings["extraKnownMarketplaces"] = json!({});
    assert_eq!(home.json(".claude/settings.json"), settings);
    assert_eq!(
        home.json(".claude.json"),
        json!({
            "firstStartTime": "2026-01-01T00:00:00.000Z",
            "projects": { "/work/app": { "allowedTools": [], "mcpServers": {} } },
            "mcpServers": {}
        })
    );
    let mut after = home.tree();
    for rel in [
        ".claude.json",
        ".claude/settings.json",
        ".claude/plugins/",
        ".claude/plugins/installed_plugins.json",
        ".claude/plugins/known_marketplaces.json",
        ".claude/plugins/marketplaces/",
        // The shared folders of the refresh time stay, empty.
        ".local/",
        ".local/state/",
    ] {
        after.remove(rel);
    }
    let mut before = before;
    before.remove(".claude.json");
    before.remove(".claude/settings.json");
    assert_eq!(after, before);
}

#[test]
fn bedrock_keys_go_and_the_users_own_value_comes_back() {
    let home = Home::new();
    home.write(".claude/settings.json", USER_SETTINGS);
    let old = Old {
        proxy: Some(Proxy::BedrockKey),
        gateway: None,
        marketplace: None,
        ..Old::all()
    };
    old.install(&home, None);
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    let keys: Vec<String> = described(&home, &setup)
        .into_iter()
        .filter(|line| line.starts_with("proxy"))
        .collect();
    assert_eq!(
        keys,
        [
            "proxy claude-code.earlier.proxy.0 key .claude/settings.json env.ANTHROPIC_BEDROCK_BASE_URL",
            "proxy claude-code.earlier.proxy.1 key .claude/settings.json env.CLAUDE_CODE_USE_BEDROCK",
            "proxy claude-code.earlier.proxy.2 key .claude/settings.json env.AWS_REGION",
            "proxy claude-code.earlier.proxy.3 key .claude/settings.json env.CLAUDE_CODE_GATEWAY_HINT_HEADERS",
            "proxy claude-code.earlier.proxy.4 key .claude/settings.json env.AWS_BEARER_TOKEN_BEDROCK",
            "proxy claude-code.earlier.proxy.headers.5 lines .claude/settings.json env.ANTHROPIC_CUSTOM_HEADERS",
        ]
    );
    // The region the installer wrote over goes back to the user's.
    match &setup.entries[2].undo {
        Undo::JsonKey(e) => assert_eq!(e.replaced.value(), Some(&json!("eu-west-1"))),
        other => panic!("{other:?}"),
    }
    disconnect(&env, &setup);
    assert_eq!(
        home.json(".claude/settings.json"),
        serde_json::from_str::<Value>(USER_SETTINGS).expect("json")
    );
}

#[test]
fn a_passthrough_key_in_the_headers_goes_and_the_users_lines_stay() {
    let home = Home::new();
    home.write(".claude/settings.json", USER_SETTINGS);
    let old = Old {
        proxy: Some(Proxy::AnthropicPassthrough),
        gateway: None,
        marketplace: None,
        ..Old::all()
    };
    old.install(&home, None);
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert_holds_no_value(&setup);
    // No Archestra key in ANTHROPIC_AUTH_TOKEN: the user's own would stay.
    assert!(
        !described(&home, &setup)
            .iter()
            .any(|line| line.contains("ANTHROPIC_AUTH_TOKEN"))
    );
    disconnect(&env, &setup);
    let settings = home.json(".claude/settings.json");
    assert_eq!(
        settings["env"]["ANTHROPIC_CUSTOM_HEADERS"],
        json!("X-Team: platform")
    );
    assert_eq!(settings["env"].get("ANTHROPIC_BASE_URL"), None);
}

#[test]
fn a_ledger_shared_with_another_gateway_keeps_its_rules() {
    let home = Home::new();
    home.write(".claude/settings.json", USER_SETTINGS);
    let old = Old {
        proxy: None,
        marketplace: None,
        ..Old::all()
    };
    old.install(&home, None);
    // Another app's setup added rules for its own gateway.
    let mut ledger = home.json(".archestra/claude-appa-permissions.json");
    ledger["desktop"] = json!(["mcp__desktop__archestra__run_tool"]);
    home.write_json(".archestra/claude-appa-permissions.json", &ledger);
    let mut settings = home.json(".claude/settings.json");
    settings["permissions"]["allow"]
        .as_array_mut()
        .expect("list")
        .push(json!("mcp__desktop__archestra__run_tool"));
    home.write_json(".claude/settings.json", &settings);

    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    disconnect(&env, &setup);
    assert_eq!(
        home.json(".archestra/claude-appa-permissions.json"),
        json!({ "desktop": ["mcp__desktop__archestra__run_tool"] })
    );
    assert_eq!(
        home.json(".claude/settings.json")["permissions"]["allow"],
        json!(["Bash(ls:*)", "mcp__desktop__archestra__run_tool"])
    );
}

#[test]
fn a_config_folder_of_its_own_is_cleaned_with_its_ledger() {
    let home = Home::new();
    let old = Old {
        marketplace: Some((false, vec!["acme-tools"])),
        ..Old::all()
    };
    old.install(&home, Some("claude-config"));
    let config = home.file("claude-config");
    let env = Environment::new(home.path()).with("CLAUDE_CONFIG_DIR", config.clone());
    let setup = found(Os::Unix, &env);
    let lines = described(&home, &setup);
    // The proxy keys are in `~/.claude/settings.json`, the rest in the
    // config folder.
    assert!(
        lines.contains(
            &"proxy claude-code.earlier.proxy.0 key .claude/settings.json env.ANTHROPIC_BASE_URL"
                .to_owned()
        )
    );
    assert!(lines.contains(
        &"tools claude-code.earlier.permissions-ledger.0 key claude-config/.archestra/claude-appa-permissions.json archestra".to_owned()
    ));
    // A marketplace with plugins only belongs to the plugins part.
    assert!(lines.contains(&"plugins claude-code.marketplace marketplace acme-skills".to_owned()));
    disconnect(&env, &setup);
    // The files the installer made are gone with what it put in them; with
    // no `claude` here, the emptied plugin objects stay.
    assert!(!home.file(".claude/settings.json").exists());
    assert!(!config.join(".archestra").exists());
    assert_eq!(
        home.json("claude-config/settings.json"),
        json!({ "extraKnownMarketplaces": {}, "enabledPlugins": {} })
    );
    assert!(!home.file(".archestra/claude-startup-guard.sh").exists());
}

#[test]
fn the_powershell_setup_of_windows_is_found_and_removed() {
    let home = Home::new();
    home.write(
        "Documents/PowerShell/profile.ps1",
        "Set-Alias ll Get-ChildItem\r\n",
    );
    let old = Old {
        windows: true,
        ..Old::all()
    };
    old.install(&home, None);
    let local = home.file("AppData/Local");
    home.write(
        "AppData/Local/Archestra/claude-acme-skills.refresh",
        "1796900000",
    );
    let env = Environment::new(home.path()).with("LOCALAPPDATA", local);
    let setup = found(Os::Windows, &env);
    assert_eq!(setup.origins, [ORIGIN]);
    assert_holds_no_value(&setup);
    let launch: Vec<String> = described(&home, &setup)
        .into_iter()
        .filter(|line| line.starts_with("launch"))
        .collect();
    assert_eq!(
        launch,
        [
            "launch claude-code.earlier.launch.profile.0 block Documents/WindowsPowerShell/profile.ps1 (its file)",
            "launch claude-code.earlier.launch.profile.1 block Documents/PowerShell/profile.ps1",
            "launch claude-code.earlier.launch.file.0 file .archestra/claude-startup-guard.ps1",
            "launch claude-code.earlier.launch.file.1 file .archestra/claude-startup-guard.ps1.instructions-source.json",
            "launch claude-code.earlier.launch.file.2 file .archestra/claude-startup-guard.ps1.prompt.md",
            "launch claude-code.earlier.launch.refresh.0 file AppData/Local/Archestra/claude-acme-skills.refresh",
        ]
    );
    disconnect(&env, &setup);
    assert!(
        !home
            .file("Documents/WindowsPowerShell/profile.ps1")
            .exists()
    );
    assert_eq!(
        std::fs::read_to_string(home.file("Documents/PowerShell/profile.ps1")).expect("profile"),
        "Set-Alias ll Get-ChildItem\r\n"
    );
    assert!(!home.file("AppData/Local/Archestra").exists());
    assert!(!home.file(".archestra/claude-startup-guard.ps1").exists());
}

#[test]
fn what_another_deployment_or_the_user_set_up_stays() {
    let home = Home::new();
    Old {
        proxy: None,
        marketplace: None,
        ..Old::all()
    }
    .install(&home, None);
    // The user pointed the gateway's name at another deployment since, and
    // added a marketplace and a proxy of their own.
    let mut claude_json = home.json(".claude.json");
    claude_json["mcpServers"]["archestra"]["url"] = json!(format!("{OTHER}/v1/mcp/x"));
    home.write_json(".claude.json", &claude_json);
    let mut settings = home.json(".claude/settings.json");
    settings["env"]["ANTHROPIC_BASE_URL"] = json!("https://llm.internal.example");
    settings["extraKnownMarketplaces"]["team"] =
        json!({ "source": { "source": "git", "url": "https://git.example.com/team.git" } });
    settings["enabledPlugins"]["lint@team"] = json!(true);
    home.write_json(".claude/settings.json", &settings);

    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    let lines = described(&home, &setup).join("\n");
    assert!(!lines.contains("mcpServers"), "{lines}");
    assert!(!lines.contains("ANTHROPIC_BASE_URL"), "{lines}");
    assert!(!lines.contains("team"), "{lines}");
    // Its rules still go: the ledger names them for this setup's gateway.
    assert!(lines.contains("permissions.allow"), "{lines}");
}

#[test]
fn with_only_its_shell_blocks_left_the_deployment_is_unknown() {
    let home = Home::new();
    home.write(".zshrc", &Old::all().block());
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert!(setup.origins.is_empty());
    assert_eq!(
        described(&home, &setup),
        ["launch claude-code.earlier.launch.profile.0 block .zshrc (its file)"]
    );
}

#[test]
fn without_the_startup_check_the_ledger_names_the_deployment() {
    let home = Home::new();
    let old = Old {
        proxy: None,
        marketplace: None,
        ..Old::all()
    };
    old.install(&home, None);
    std::fs::remove_file(home.file(".archestra/claude-startup-guard.sh")).expect("remove");
    std::fs::remove_file(home.file(".archestra/claude-startup-guard.sh.prompt.md"))
        .expect("remove");
    std::fs::remove_file(home.file(".archestra/claude-startup-guard.sh.update.json"))
        .expect("remove");
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert_eq!(setup.origins, [ORIGIN]);
    assert!(
        described(&home, &setup)
            .iter()
            .any(|line| line.ends_with("key .claude.json mcpServers.archestra"))
    );
}

#[test]
fn a_gateway_with_no_startup_check_and_no_block_is_no_setup_from_before() {
    let home = Home::new();
    let old = Old {
        proxy: None,
        marketplace: None,
        ..Old::all()
    };
    old.install(&home, None);
    for rel in [
        ".archestra/claude-startup-guard.sh",
        ".archestra/claude-startup-guard.sh.prompt.md",
        ".archestra/claude-startup-guard.sh.update.json",
        ".bashrc",
        ".zshrc",
        ".bash_profile",
    ] {
        std::fs::remove_file(home.file(rel)).expect("remove");
    }
    // Set up by hand, as the docs show: nothing says it was the installer.
    assert_eq!(super::find(Os::Unix, &Environment::new(home.path())), None);
}

#[test]
fn a_block_changed_since_stays_and_is_named() {
    let home = Home::new();
    Old::all().install(&home, None);
    let changed = Old::all()
        .block()
        .replace("command claude", "command claude --verbose");
    home.write(".zshrc", &changed);
    let env = Environment::new(home.path());
    let mut setup = found(Os::Unix, &env);
    // Found before the change: the block now holds other text.
    let block = setup
        .entries
        .iter()
        .position(
            |entry| matches!(&entry.undo, Undo::ProfileBlock(e) if e.file.ends_with(".bashrc")),
        )
        .expect("bashrc block");
    home.write(".bashrc", &changed);
    setup.entries.retain(|entry| !entry.is_command());
    let outcome = disconnect(&env, &setup);
    assert_eq!(outcome.left_alone.len(), 1, "{:?}", outcome.left_alone);
    assert!(outcome.left_alone[0].file.ends_with(".bashrc"));
    assert_eq!(
        std::fs::read_to_string(home.file(".bashrc")).expect("bashrc"),
        changed
    );
    assert!(block < setup.entries.len());
}

#[test]
fn the_guard_names_what_it_covers() {
    let sh_guard = parse_sh(
        "#!/bin/bash\nMCP_SERVER_NAME='team'\\''s gateway'\nMCP_SERVER_URL='https://a.example/v1/mcp/x'\nHEALTH_URL=''\nGUARD_URLS=('https://a.example/v1/anthropic/p' 'https://b.example/x')\nSKILLS_MARKETPLACE_NAME='acme'\nPLUGIN_NAMES='one\ntwo words'\n\nf() {\n  MCP_SERVER_NAME=later\n}\n",
    );
    assert_eq!(
        sh_guard,
        Guard {
            mcp_name: Some("team's gateway".to_owned()),
            mcp_url: Some("https://a.example/v1/mcp/x".to_owned()),
            marketplace: Some("acme".to_owned()),
            plugins: vec!["one".to_owned(), "two words".to_owned()],
            urls: vec![
                "https://a.example/v1/anthropic/p".to_owned(),
                "https://b.example/x".to_owned()
            ],
        }
    );
    assert_eq!(
        sh_guard.origins(),
        ["https://a.example", "https://b.example"]
    );
    let ps_guard = parse_powershell(
        "$HealthUrl = 'https://a.example/api/health'\r\n$Remotes = @(\r\n  @{ Label = 'It''s'; Url = 'https://a.example/v1/mcp/x'; Kind = 'mcp' }\r\n)\r\n$McpServerName = 'team''s'\r\n$McpServerUrl = 'https://a.example/v1/mcp/x'\r\n$SkillsMarketplaceName = 'acme'\r\n$PluginNames = @('one', 'two words')\r\n",
    );
    assert_eq!(
        ps_guard,
        Guard {
            mcp_name: Some("team's".to_owned()),
            mcp_url: Some("https://a.example/v1/mcp/x".to_owned()),
            marketplace: Some("acme".to_owned()),
            plugins: vec!["one".to_owned(), "two words".to_owned()],
            urls: vec![
                "https://a.example/v1/mcp/x".to_owned(),
                "https://a.example/api/health".to_owned()
            ],
        }
    );
    assert_eq!(parse_sh("echo nothing\n"), Guard::default());
}

#[test]
fn plugins_get_the_step_ids_of_the_plan() {
    let mut used = BTreeSet::new();
    let ids: Vec<String> = ["acme-tools", "Acme Review", "acme review", "--", "Ünïcode!"]
        .iter()
        .map(|name| plugin_step_id(name, &mut used))
        .collect();
    assert_eq!(
        ids,
        [
            "claude-code.plugin.acme-tools",
            "claude-code.plugin.acme-review",
            "claude-code.plugin.acme-review-2",
            "claude-code.plugin.plugin",
            "claude-code.plugin.n-code-",
        ]
    );
}

#[test]
fn a_settings_file_the_installer_made_goes_with_the_setup() {
    // A home with no settings: the permission step made `settings.json`,
    // and the LLM proxy step backed it up with the rules in it.
    let home = Home::new();
    let before = home.tree();
    let old = Old {
        marketplace: None,
        ..Old::all()
    };
    old.install(&home, None);
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    disconnect(&env, &setup);
    let mut after = home.tree();
    // What Claude Code itself keeps: its state file with the emptied
    // server list, and its config folder.
    assert_eq!(
        home.json(".claude.json"),
        json!({ "firstStartTime": "2026-01-01T00:00:00.000Z", "mcpServers": {} })
    );
    after.remove(".claude.json");
    after.remove(".claude/");
    assert_eq!(after, before);
}
