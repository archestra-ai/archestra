//! Codex's setup from before receipts on made-up trees, in the shapes the
//! installer wrote on macOS and Linux (bash) and on Windows (PowerShell).
//! Each step of the installer is done here on text, as its script does it:
//! the templates are those of the backend's `agents/codex.ts`, its guard
//! `guard/clients/codex.ts` and the guard's helper `codex-handoff.ts`. What
//! Codex itself changes (`codex mcp add`, `codex plugin marketplace add`,
//! `codex plugin add`) is done with `toml_edit`, as Codex does it. The
//! values are made up; none is a real key.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;
use crate::connect::command::{CommandEnv, CommandOutput, CommandRunner};
use crate::connect::plan::AppSpec;
use crate::connect::progress::Recorder;
use crate::connect::transaction::{DisconnectOutcome, Engine};
use crate::connect::{Options, Timings};

const ORIGIN: &str = "https://archestra.example.com";
const OTHER: &str = "https://staging.example.com";
const KEY: &str = "arch_test_value";
const GATEWAY: &str = "prod_gateway";
const PROXY: &str = "default_proxy";
const MARKETPLACE: &str = "acme-skills";
const PLUGINS: [&str; 2] = ["acme-tools", "Acme Review"];
const TOOLS: [&str; 3] = [
    "archestra__get_remedy_plans",
    "archestra__execute_remedy_plan",
    "archestra__ask_user",
];

/// The user's `config.toml` before the installer.
const USER_CONFIG: &str = r#"# My Codex settings
model = "gpt-5.1-codex"
model_provider = "azure"
approval_policy = "on-request"

# Servers I use every day
[mcp_servers.docs]
command = "docs-mcp"
args = ["--stdio"]

[model_providers.azure]
name = "Azure"
base_url = "https://example-resource.openai.azure.com/openai"
env_key = "AZURE_OPENAI_API_KEY"

[profiles.fast]
model = "gpt-5.1-codex-mini" # quick answers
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

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.file(rel)).expect("read")
    }

    fn read_or_empty(&self, rel: &str) -> String {
        std::fs::read_to_string(self.file(rel)).unwrap_or_default()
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

/// The installer's `tomlBasicString()`.
fn toml_basic(value: &str) -> String {
    format!("\"{}\"", value.replace('\\', "\\\\").replace('"', "\\\""))
}

/// What Codex does to `config.toml` when it adds a table: an edit of the
/// document with `toml_edit`, which puts a new table after the others and
/// before the comments that end the file.
fn codex_adds(text: &str, at: &[&str], values: &[(&str, toml_edit::Value)]) -> String {
    let mut doc: toml_edit::DocumentMut = text.parse().expect("config.toml");
    let (last, parents) = at.split_last().expect("a key");
    let mut table = doc.as_table_mut();
    for parent in parents {
        if !table.contains_key(parent) {
            let mut implicit = toml_edit::Table::new();
            implicit.set_implicit(true);
            table.insert(parent, toml_edit::Item::Table(implicit));
        }
        table = table[parent].as_table_mut().expect("a table");
    }
    let mut new = toml_edit::Table::new();
    for (key, value) in values {
        new.insert(key, toml_edit::Item::Value(value.clone()));
    }
    table.insert(last, toml_edit::Item::Table(new));
    doc.to_string()
}

/// What `codex plugin marketplace remove` and `codex mcp remove` do.
fn codex_removes(text: &str, at: &[&str]) -> String {
    let mut doc: toml_edit::DocumentMut = text.parse().expect("config.toml");
    let (last, parents) = at.split_last().expect("a key");
    let mut table = doc.as_table_mut();
    for parent in parents {
        match table
            .get_mut(parent)
            .and_then(toml_edit::Item::as_table_mut)
        {
            Some(inner) => table = inner,
            None => return text.to_owned(),
        }
    }
    table.remove(last);
    doc.to_string()
}

/// The text up to the first table header, by the helper's `tomlTables`.
fn is_header(line: &str) -> bool {
    line.trim_start().starts_with('[')
}

/// The key of a `key = value` line, as `tomlAssignment` reads it.
fn assignment_key(line: &str) -> Option<String> {
    let (key, _) = line.split_once('=')?;
    let key = key.trim();
    (!key.is_empty() && !key.starts_with('#')).then(|| key.replace(' ', ""))
}

/// What one run of the installer set up.
#[derive(Clone)]
struct Old {
    origin: &'static str,
    gateway: bool,
    proxy: Option<Proxy>,
    plugins: Vec<&'static str>,
    skills: bool,
    /// The marketplace has skills (`hasSkills`), not only plugins.
    has_skills: bool,
    windows: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Proxy {
    VirtualKey,
    Passthrough,
}

impl Old {
    fn all() -> Self {
        Self {
            origin: ORIGIN,
            gateway: true,
            proxy: Some(Proxy::VirtualKey),
            plugins: PLUGINS.to_vec(),
            skills: true,
            has_skills: true,
            windows: false,
        }
    }

    fn gateway_url(&self) -> String {
        format!("{}/v1/mcp/prod-gateway", self.origin)
    }

    fn proxy_url(&self) -> String {
        format!("{}/v1/openai/profile-123", self.origin)
    }

    fn clone_url(&self) -> String {
        format!(
            "{}/skill-marketplace/archestra_skl_token123/repo.git",
            self.origin
        )
    }

    /// The installer's whole run, in its order: the backup, the gateway,
    /// the LLM proxy, the marketplace, then the startup check (with the
    /// direct tool mode of its helper).
    fn install(&self, home: &Home) {
        let config = ".codex/config.toml";
        let backup = ".codex/config.toml.archestra-backup";
        if home.file(config).exists() && !home.file(backup).exists() {
            std::fs::copy(home.file(config), home.file(backup)).expect("backup");
        }
        if self.gateway {
            home.write(config, &self.add_gateway(&home.read_or_empty(config)));
        }
        if let Some(proxy) = self.proxy {
            home.write(
                config,
                &self.add_provider(&home.read_or_empty(config), proxy),
            );
            if proxy == Proxy::VirtualKey {
                // `codex login --with-api-key`.
                home.write(
                    ".codex/auth.json",
                    &format!(
                        "{{\n  \"OPENAI_API_KEY\": \"{KEY}_virtual\",\n  \"tokens\": null,\n  \"last_refresh\": null\n}}"
                    ),
                );
            }
        }
        if self.skills {
            let mut text =
                codex_removes(&home.read_or_empty(config), &["marketplaces", MARKETPLACE]);
            text = codex_adds(
                &text,
                &["marketplaces", MARKETPLACE],
                &[
                    ("last_updated", "2026-11-02T09:00:00Z".into()),
                    ("source_type", "git".into()),
                    ("source", self.clone_url().into()),
                ],
            );
            for plugin in &self.plugins {
                let reference = format!("{plugin}@{MARKETPLACE}");
                text = codex_adds(&text, &["plugins", &reference], &[("enabled", true.into())]);
            }
            home.write(config, &text);
            home.write(
                &format!(".codex/.tmp/marketplaces/{MARKETPLACE}/.agents/plugins/marketplace.json"),
                "{}\n",
            );
        }
        self.install_guard(home);
        if self.proxy.is_some() {
            // `node codex-startup-guard.sh.handoff.cjs --install-direct`.
            home.write(config, &install_direct(&home.read(config)));
            home.write(
                ".codex/archestra-direct-model-catalog.json",
                r#"{"models":[{"slug":"gpt-5.1-codex","tool_mode":"direct","supports_search_tool":false}]}"#,
            );
        }
    }

    /// `codex mcp add`, the `required = true` the installer's awk puts under
    /// its header, and the approvals it appends.
    fn add_gateway(&self, text: &str) -> String {
        let text = codex_adds(
            text,
            &["mcp_servers", GATEWAY],
            &[("url", self.gateway_url().into())],
        );
        let header = format!("[mcp_servers.{GATEWAY}]");
        let mut out = String::new();
        for line in text.lines() {
            out.push_str(line);
            out.push('\n');
            if line == header {
                out.push_str("required = true\n");
            }
        }
        let approvals: Vec<String> = TOOLS
            .iter()
            .map(|tool| {
                format!(
                    "[mcp_servers.{}.tools.{}]\napproval_mode = \"approve\"",
                    toml_basic(GATEWAY),
                    toml_basic(tool)
                )
            })
            .collect();
        format!("{out}\n{}\n", approvals.join("\n\n"))
    }

    /// The provider block, with `model_provider` moved to the top.
    fn add_provider(&self, text: &str, proxy: Proxy) -> String {
        let mut headers = vec![format!(
            "{} = {}",
            toml_basic("X-Archestra-Agent-Id"),
            toml_basic("codex")
        )];
        if proxy == Proxy::Passthrough {
            headers.push(format!(
                "{} = {}",
                toml_basic("X-Archestra-Virtual-Key"),
                toml_basic(&format!("{KEY}_passthrough"))
            ));
        }
        let block = format!(
            "# >>> archestra:{PROXY} >>>\n[model_providers.{PROXY}]\nname = \"{PROXY}\"\nbase_url = \"{}\"\nwire_api = \"responses\"\nrequires_openai_auth = true\n\n[model_providers.{PROXY}.http_headers]\n{}\n# <<< archestra:{PROXY} <<<",
            self.proxy_url(),
            headers.join("\n")
        );
        let mut kept = String::new();
        let mut in_table = false;
        for line in text.lines() {
            if line.starts_with('[') {
                in_table = true;
            }
            let selects = line
                .trim_start()
                .strip_prefix("model_provider")
                .is_some_and(|rest| rest.trim_start().starts_with('='));
            if !in_table && selects {
                continue;
            }
            kept.push_str(line);
            kept.push('\n');
        }
        format!("model_provider = \"{PROXY}\"\n{kept}{block}\n")
    }

    fn guard_sh(&self) -> String {
        let mut urls = Vec::new();
        let mut kinds = Vec::new();
        if self.proxy.is_some() {
            urls.push(sh(&self.proxy_url()));
            kinds.push("proxy");
        }
        if self.gateway {
            urls.push(sh(&self.gateway_url()));
            kinds.push("mcp");
        }
        if self.skills {
            urls.push(sh(&format!("{}/skill-marketplace", self.origin)));
            kinds.push("skills");
        }
        let mut text = format!(
            "#!/usr/bin/env bash\nset -u\n\nAPP_NAME='Archestra'\nGUARD_PATH=\"$HOME/.archestra/codex-startup-guard.sh\"\nSKIP_FILE=\"$HOME/.archestra/codex-startup-guard.skip\"\nHEALTH_URL={}\nGUARD_FORMAT_VERSION=12\nGUARD_URLS=({})\nGUARD_KINDS=({})\n\n",
            sh(&format!("{}/api/connection-health?ref=r1", self.origin)),
            urls.join(" "),
            kinds.join(" ")
        );
        if self.gateway {
            text.push_str(&format!(
                "\n\nMCP_SERVER_NAME={}\nMCP_SERVER_URL={}",
                sh(GATEWAY),
                sh(&self.gateway_url())
            ));
        }
        if self.skills {
            text.push_str(&format!(
                "\nSKILLS_MARKETPLACE_NAME={}\nPLUGIN_NAMES={}",
                sh(MARKETPLACE),
                sh(&self.plugins.join("\n"))
            ));
        }
        text.push_str(&format!(
            "\n\ndisconnect_proxy() {{\n  CONFIG=\"${{CODEX_HOME:-$HOME/.codex}}/config.toml\"\n  awk -v start={} '$0 == start {{skip=1; next}}'\n}}\n",
            sh(&format!("# >>> archestra:{PROXY} >>>"))
        ));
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
        if self.gateway {
            remotes.push(format!(
                "  @{{ Label = 'MCP gateway'; Url = {}; Kind = 'mcp'; FailName = 'MCP gateway'; DownMarker = '\"mcp\":\"down\"' }}",
                psq(&self.gateway_url())
            ));
        }
        let mut text = format!(
            "\u{feff}$AppName = 'Archestra'\r\n$HealthUrl = {}\r\n$GuardFormatVersion = 12\r\n$Remotes = @(\r\n{}\r\n)",
            psq(&format!("{}/api/connection-health", self.origin)),
            remotes.join("\r\n")
        );
        if self.gateway {
            text.push_str(&format!(
                "\r\n$McpServerName = {}\r\n$McpServerUrl = {}",
                psq(GATEWAY),
                psq(&self.gateway_url())
            ));
        }
        if self.skills {
            let names: Vec<String> = self.plugins.iter().map(|name| psq(name)).collect();
            text.push_str(&format!(
                "\r\n$SkillsMarketplaceName = {}\r\n$PluginNames = @({})",
                psq(MARKETPLACE),
                names.join(", ")
            ));
        }
        text.push_str("\r\n\r\n$GuardPath = Join-Path $env:USERPROFILE '.archestra/codex-startup-guard.ps1'\r\n");
        text
    }

    fn block(&self) -> String {
        let end = if self.windows { "\r\n" } else { "\n" };
        [
            "# >>> archestra codex guard >>>",
            "# Pre-flight connectivity check for Archestra-connected Codex.",
            "# Remove this block and ~/.archestra/codex-startup-guard.sh to uninstall.",
            "archestra_refresh_codex_marketplace() {",
            "  [ -f \"$HOME/.archestra/codex-startup-guard.sh\" ] || return 0",
            "}",
            "codex() {",
            "  case \"${1:-}\" in",
            "    mcp|plugin|plugins|login|logout|--help|-h|--version|-v) command codex \"$@\"; return $? ;;",
            "  esac",
            "  if [ -x \"$HOME/.archestra/codex-startup-guard.sh\" ]; then \"$HOME/.archestra/codex-startup-guard.sh\" \"$@\" || return $?; fi",
            "  command codex \"$@\"",
            "}",
            "# <<< archestra codex guard <<<",
        ]
        .iter()
        .map(|line| format!("{line}{end}"))
        .collect()
    }

    fn install_guard(&self, home: &Home) {
        if self.windows {
            home.write(".archestra/codex-startup-guard.ps1", &self.guard_ps1());
            home.write(
                ".archestra/codex-startup-guard.ps1.handoff.cjs",
                "// helper\n",
            );
            home.write(
                ".archestra/codex-startup-guard.ps1.update.json",
                &format!("{{\"clientId\":\"codex\",\"url\":\"{ORIGIN}/v1/x\"}}"),
            );
            for edition in ["WindowsPowerShell", "PowerShell"] {
                let rel = format!("Documents/{edition}/profile.ps1");
                let before = home.read_or_empty(&rel);
                let kept: Vec<&str> = before.lines().collect();
                let mut text = kept.join("\r\n");
                if !text.is_empty() {
                    text.push_str("\r\n");
                }
                text.push_str(&self.block());
                home.write(&rel, &text);
            }
        } else {
            home.write(".archestra/codex-startup-guard.sh", &self.guard_sh());
            home.write(
                ".archestra/codex-startup-guard.sh.handoff.cjs",
                "// helper\n",
            );
            home.write(
                ".archestra/codex-startup-guard.sh.update.cjs",
                "// refresh\n",
            );
            home.write(
                ".archestra/codex-startup-guard.sh.update.json",
                &format!(
                    "{{\"clientId\":\"codex\",\"context\":{{\"skills\":{{\"marketplaceName\":\"{MARKETPLACE}\",\"cloneUrl\":\"{}\",\"hasSkills\":{}}}}}}}",
                    self.clone_url(),
                    self.has_skills
                ),
            );
            home.write(
                ".archestra/codex-startup-guard.sh.prompt.md",
                "Use the gateway.",
            );
            home.write(
                ".archestra/codex-startup-guard.sh.instructions-source.json",
                &format!(
                    "{{\"url\":\"{ORIGIN}/v1/connection-instructions\",\"token\":\"cmi1_{KEY}\"}}"
                ),
            );
            for rel in [".bashrc", ".zshrc", ".bash_profile"] {
                let before = home.read_or_empty(rel);
                home.write(rel, &format!("{before}{}", self.block()));
            }
        }
    }
}

/// The guard helper's `updateDirectConfig` with a model list: the `root`
/// block before the first table, and the `features` block in `[features]`
/// or, with no such table, at the end with its header.
fn install_direct(text: &str) -> String {
    let newline = if text.contains("\r\n") { "\r\n" } else { "\n" };
    let mut lines: Vec<String> = text
        .split('\n')
        .map(|l| l.trim_end_matches('\r').to_owned())
        .collect();
    let first_table = |lines: &[String], from: usize| {
        (from..lines.len())
            .find(|&i| is_header(&lines[i]))
            .unwrap_or(lines.len())
    };
    // The root block.
    let mut end = first_table(&lines, 0);
    let mut originals = Vec::new();
    let mut i = end;
    while i > 0 {
        i -= 1;
        if matches!(
            assignment_key(&lines[i]).as_deref(),
            Some("web_search" | "model_catalog_json")
        ) {
            originals.insert(0, format!("# original: {}", lines[i]));
            lines.remove(i);
            end -= 1;
        }
    }
    let mut managed = vec!["# >>> archestra:codex-direct:root >>>".to_owned()];
    managed.extend(originals);
    managed.push("web_search = \"disabled\"".to_owned());
    managed.push("model_catalog_json = \"archestra-direct-model-catalog.json\"".to_owned());
    managed.push("# <<< archestra:codex-direct:root <<<".to_owned());
    lines.splice(end..end, managed);
    // The features block.
    let start = lines.iter().position(|line| line.trim() == "[features]");
    let from = start.map_or(lines.len(), |start| start + 1);
    let mut end = first_table(&lines, from);
    let mut originals = Vec::new();
    let mut i = end;
    while i > from {
        i -= 1;
        if assignment_key(&lines[i]).as_deref() == Some("code_mode_host") {
            originals.insert(0, format!("# original: {}", lines[i]));
            lines.remove(i);
            end -= 1;
        }
    }
    let _ = end;
    let mut managed = vec!["# >>> archestra:codex-direct:features >>>".to_owned()];
    managed.extend(originals);
    if start.is_none() {
        managed.push("[features]".to_owned());
    }
    managed.push("code_mode_host = false".to_owned());
    managed.push("# <<< archestra:codex-direct:features <<<".to_owned());
    let at = start.map_or(lines.len(), |start| start + 1);
    lines.splice(at..at, managed);
    let joined = lines.join(newline);
    format!("{}{newline}", joined.trim_end_matches(['\r', '\n']))
}

/// A stand-in for `codex` that is not on this computer: an undo of a
/// command then only cleans up its keys.
struct NoCodex;

impl CommandRunner for NoCodex {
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
        runner: &NoCodex,
        progress: &progress,
        options: Options {
            timings: Timings::default(),
            ..Options::default()
        },
    };
    let mut session = engine
        .open(AppSpec {
            client_id: CLIENT_ID.to_owned(),
            command: "codex".to_owned(),
        })
        .expect("open");
    session
        .disconnect(Some(setup.entries.clone()))
        .expect("disconnect")
}

/// `part step kind target` of each entry, with paths below the home folder.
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
                Undo::TomlKey(e) => format!(
                    "toml {} {}{}",
                    rel(&e.file),
                    e.at.join("."),
                    e.replaced
                        .value()
                        .map(|value| format!(" (back to {value})"))
                        .unwrap_or_default()
                ),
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
                Undo::CodexMarketplace(e) => format!("codex marketplace {}", e.name),
                other => format!("{other:?}"),
            };
            format!("{part} {} {what}", entry.step_id)
        })
        .collect()
}

/// The setup's entries hold no value of the setup: no key, no address.
fn assert_holds_no_value(setup: &LegacySetup) {
    let stored = serde_json::to_string(&setup.entries).expect("entries");
    // The message names the value by its place: it is a test key.
    for (index, value) in [KEY, "prod-gateway", "profile-123", "skl_token", "cmi1_"]
        .iter()
        .enumerate()
    {
        assert!(
            !stored.contains(value),
            "value {index} of the list is in the entries"
        );
    }
}

/// What the old setup's text looks like after Codex and the installer: the
/// test reads it, so a change of the emulation shows here first.
#[test]
fn the_installer_writes_what_its_script_writes() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    let config = home.read(".codex/config.toml");
    assert!(
        config.starts_with("model_provider = \"default_proxy\"\n# My Codex settings\n"),
        "{config}"
    );
    // Codex added its tables inside the provider block, before its end
    // marker, which was the last line of the file.
    let end = config
        .find("# <<< archestra:default_proxy <<<")
        .expect("end marker");
    assert!(
        config
            .find("[marketplaces.acme-skills]")
            .expect("marketplace")
            < end,
        "{config}"
    );
    assert!(
        config.contains("\n# >>> archestra:codex-direct:root >>>\nweb_search = \"disabled\"\n"),
        "{config}"
    );
    assert!(config.ends_with("\n\n# >>> archestra:codex-direct:features >>>\n[features]\ncode_mode_host = false\n# <<< archestra:codex-direct:features <<<\n"), "{config}");
    assert!(TomlDoc::parse(config.as_bytes()).is_ok(), "{config}");
}

#[test]
fn nothing_is_found_without_the_startup_check() {
    let home = Home::new();
    let env = Environment::new(home.path());
    assert_eq!(super::find(Os::Unix, &env), None);
    // The provider block alone: Codex set up by hand from the docs, or what
    // a disconnect left. Nothing says the installer is still here.
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    for rel in [
        ".archestra/codex-startup-guard.sh",
        ".archestra/codex-startup-guard.sh.handoff.cjs",
        ".archestra/codex-startup-guard.sh.update.cjs",
        ".archestra/codex-startup-guard.sh.update.json",
        ".archestra/codex-startup-guard.sh.prompt.md",
        ".archestra/codex-startup-guard.sh.instructions-source.json",
        ".bashrc",
        ".zshrc",
        ".bash_profile",
    ] {
        std::fs::remove_file(home.file(rel)).expect("remove");
    }
    assert_eq!(super::find(Os::Unix, &env), None);
}

#[test]
fn the_whole_setup_of_bash_is_found_and_removed() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    home.write(".bashrc", "alias ll='ls -l'\n");
    let before = home.tree();
    Old::all().install(&home);
    home.write(
        ".local/state/archestra/codex-acme-skills.refresh",
        "1796900000\n",
    );
    home.write(".archestra/codex-startup-guard.skip", "proxy\n");
    home.write(".archestra/codex-startup-guard.sh.update-lock/pid", "4242");

    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert_eq!(setup.origins, [ORIGIN]);
    assert_holds_no_value(&setup);
    assert_eq!(
        described(&home, &setup),
        [
            "tools codex.mcp toml .codex/config.toml mcp_servers.prod_gateway",
            "proxy codex.proxy.provider toml .codex/config.toml model_providers.default_proxy",
            "proxy codex.proxy.select toml .codex/config.toml model_provider (back to \"azure\")",
            "proxy codex.earlier.direct.0 toml .codex/config.toml web_search",
            "proxy codex.earlier.direct.1 toml .codex/config.toml model_catalog_json",
            "proxy codex.earlier.direct.2 toml .codex/config.toml features.code_mode_host",
            "proxy codex.earlier.direct.catalog file .codex/archestra-direct-model-catalog.json",
            "proxy codex.earlier.sign-in command codex logout",
            "skills codex.marketplace codex marketplace acme-skills",
            "plugins codex.plugin.acme-tools command codex plugin remove acme-tools@acme-skills",
            "plugins codex.plugin.acme-review command codex plugin remove Acme Review@acme-skills",
            "launch codex.earlier.launch.profile.0 block .zshrc (its file)",
            "launch codex.earlier.launch.profile.1 block .bashrc",
            "launch codex.earlier.launch.profile.2 block .bash_profile (its file)",
            "launch codex.earlier.launch.file.0 file .archestra/codex-startup-guard.sh",
            "launch codex.earlier.launch.file.1 file .archestra/codex-startup-guard.sh.handoff.cjs",
            "launch codex.earlier.launch.file.2 file .archestra/codex-startup-guard.sh.instructions-source.json",
            "launch codex.earlier.launch.file.3 file .archestra/codex-startup-guard.sh.prompt.md",
            "launch codex.earlier.launch.file.4 file .archestra/codex-startup-guard.sh.update-lock/pid",
            "launch codex.earlier.launch.file.5 file .archestra/codex-startup-guard.sh.update.cjs",
            "launch codex.earlier.launch.file.6 file .archestra/codex-startup-guard.sh.update.json",
            "launch codex.earlier.launch.file.7 file .archestra/codex-startup-guard.skip",
            "launch codex.earlier.launch.refresh.0 file .local/state/archestra/codex-acme-skills.refresh",
            "- codex.earlier.backup.0 file .codex/config.toml.archestra-backup",
        ]
    );

    let outcome = disconnect(&env, &setup);
    assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
    assert!(outcome.left_behind.is_empty());
    assert!(outcome.receipt.is_none());
    // The user's settings are back, with their own provider selected
    // again, and their comments away from the installer's blocks.
    let config = home.read(".codex/config.toml");
    assert_eq!(toml_value(&config), toml_value(USER_CONFIG), "{config}");
    for comment in ["# My Codex settings", "# quick answers"] {
        assert!(config.contains(comment), "{config}");
    }
    // Without `codex`, the sign-in's key is taken out of `auth.json`.
    assert_eq!(
        serde_json::from_str::<Value>(&home.read(".codex/auth.json")).expect("auth"),
        json!({ "tokens": null, "last_refresh": null })
    );
    let mut after = home.tree();
    for rel in [
        ".codex/config.toml",
        ".codex/auth.json",
        // Codex's clone, which `codex plugin marketplace remove` takes.
        ".codex/.tmp/",
        ".codex/.tmp/marketplaces/",
        ".codex/.tmp/marketplaces/acme-skills/",
        ".codex/.tmp/marketplaces/acme-skills/.agents/",
        ".codex/.tmp/marketplaces/acme-skills/.agents/plugins/",
        ".codex/.tmp/marketplaces/acme-skills/.agents/plugins/marketplace.json",
        // The shared folders of the refresh time stay, empty.
        ".local/",
        ".local/state/",
    ] {
        after.remove(rel);
    }
    let mut before = before;
    before.remove(".codex/config.toml");
    assert_eq!(after, before);
}

/// The settings of a `config.toml`, without its text.
fn toml_value(text: &str) -> Value {
    TomlDoc::parse(text.as_bytes()).expect("toml").value()
}

/// The goal for the text: the user's own, but for their `model_provider`
/// line, which the installer moved to the top of the file. Key by key
/// entries do not get there: the comment above the first table went under
/// the direct tool mode's root block and goes with its first key, and the
/// end markers that are above the next table, or last in the file, stay.
#[test]
fn a_disconnect_leaves_the_users_text_as_it_was() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    let env = Environment::new(home.path());
    disconnect(&env, &found(Os::Unix, &env));
    let expected = USER_CONFIG.replace("model_provider = \"azure\"\n", "");
    assert_eq!(
        home.read(".codex/config.toml"),
        format!("model_provider = \"azure\"\n{expected}")
    );
}

/// The text without the lines of the installer's markers.
fn without_markers(text: &str) -> String {
    let kept: Vec<&str> = text
        .lines()
        .filter(|line| {
            !line.starts_with("# >>> archestra:") && !line.starts_with("# <<< archestra:")
        })
        .collect();
    let mut out = kept.join("\n");
    while out.ends_with('\n') {
        out.pop();
    }
    out.push('\n');
    out
}

#[test]
fn the_users_earlier_lines_come_back() {
    let home = Home::new();
    let user = format!(
        "web_search = \"live\"\n{}\n[features]\ncode_mode_host = true\nunified_exec = true\n",
        USER_CONFIG
    );
    home.write(".codex/config.toml", &user);
    Old {
        proxy: Some(Proxy::Passthrough),
        gateway: false,
        skills: false,
        plugins: Vec::new(),
        ..Old::all()
    }
    .install(&home);
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert_holds_no_value(&setup);
    let proxy: Vec<String> = described(&home, &setup)
        .into_iter()
        .filter(|line| line.starts_with("proxy"))
        .collect();
    assert_eq!(
        proxy,
        [
            "proxy codex.proxy.provider toml .codex/config.toml model_providers.default_proxy",
            "proxy codex.proxy.select toml .codex/config.toml model_provider (back to \"azure\")",
            "proxy codex.earlier.direct.0 toml .codex/config.toml web_search (back to \"live\")",
            "proxy codex.earlier.direct.1 toml .codex/config.toml model_catalog_json",
            "proxy codex.earlier.direct.2 toml .codex/config.toml features.code_mode_host (back to true)",
            "proxy codex.earlier.direct.catalog file .codex/archestra-direct-model-catalog.json",
        ]
    );
    // No `codex login` in passthrough mode: no sign-in to end.
    disconnect(&env, &setup);
    assert_eq!(
        toml_value(&home.read(".codex/config.toml")),
        toml_value(&user)
    );
    assert!(
        !home
            .file(".codex/archestra-direct-model-catalog.json")
            .exists()
    );
}

#[test]
fn a_config_the_installer_made_goes_with_the_setup() {
    let home = Home::new();
    let before = home.tree();
    Old {
        skills: false,
        plugins: Vec::new(),
        ..Old::all()
    }
    .install(&home);
    // No backup: there was no config.toml before.
    assert!(!home.file(".codex/config.toml.archestra-backup").exists());
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    disconnect(&env, &setup);
    // Only the end markers the tables did not take with them are left.
    let config = home.read_or_empty(".codex/config.toml");
    assert_eq!(without_markers(&config).trim(), "", "{config}");
    assert_eq!(toml_value(&config), json!({}));
    let mut after = home.tree();
    for rel in [".codex/", ".codex/config.toml", ".codex/auth.json"] {
        after.remove(rel);
    }
    assert_eq!(after, before);
}

#[test]
fn the_powershell_setup_of_windows_is_found_and_removed() {
    let home = Home::new();
    home.write(
        "Documents/PowerShell/profile.ps1",
        "Set-Alias ll Get-ChildItem\r\n",
    );
    home.write(".codex/config.toml", USER_CONFIG);
    let old = Old {
        windows: true,
        ..Old::all()
    };
    old.install(&home);
    let local = home.file("AppData/Local");
    home.write(
        "AppData/Local/Archestra/codex-acme-skills.refresh",
        "1796900000",
    );
    let env = Environment::new(home.path()).with("LOCALAPPDATA", local);
    let setup = found(Os::Windows, &env);
    assert_eq!(setup.origins, [ORIGIN]);
    assert_holds_no_value(&setup);
    let lines = described(&home, &setup);
    assert!(
        lines.contains(
            &"tools codex.mcp toml .codex/config.toml mcp_servers.prod_gateway".to_owned()
        )
    );
    assert!(
        lines.contains(
            &"plugins codex.plugin.acme-review command codex plugin remove Acme Review@acme-skills"
                .to_owned()
        )
    );
    let launch: Vec<&String> = lines
        .iter()
        .filter(|line| line.starts_with("launch"))
        .collect();
    assert_eq!(
        launch,
        [
            "launch codex.earlier.launch.profile.0 block Documents/WindowsPowerShell/profile.ps1 (its file)",
            "launch codex.earlier.launch.profile.1 block Documents/PowerShell/profile.ps1",
            "launch codex.earlier.launch.file.0 file .archestra/codex-startup-guard.ps1",
            "launch codex.earlier.launch.file.1 file .archestra/codex-startup-guard.ps1.handoff.cjs",
            "launch codex.earlier.launch.file.2 file .archestra/codex-startup-guard.ps1.update.json",
            "launch codex.earlier.launch.refresh.0 file AppData/Local/Archestra/codex-acme-skills.refresh",
        ]
    );
    disconnect(&env, &setup);
    assert!(
        !home
            .file("Documents/WindowsPowerShell/profile.ps1")
            .exists()
    );
    assert_eq!(
        home.read("Documents/PowerShell/profile.ps1"),
        "Set-Alias ll Get-ChildItem\r\n"
    );
    assert!(!home.file("AppData/Local/Archestra").exists());
    assert!(!home.file(".archestra/codex-startup-guard.ps1").exists());
}

#[test]
fn what_another_deployment_or_the_user_set_up_stays() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    // The user pointed the gateway's name at another deployment since, and
    // added a marketplace of their own.
    let config = home.read(".codex/config.toml").replace(
        &format!("{ORIGIN}/v1/mcp/prod-gateway"),
        &format!("{OTHER}/v1/mcp/x"),
    );
    let config = codex_adds(
        &config,
        &["marketplaces", "team"],
        &[
            ("source_type", "git".into()),
            ("source", "https://git.example.com/team.git".into()),
        ],
    );
    let config = codex_adds(
        &config,
        &["plugins", "lint@team"],
        &[("enabled", true.into())],
    );
    home.write(".codex/config.toml", &config);
    // Codex signed in with the user's own key.
    home.write(".codex/auth.json", "{\"OPENAI_API_KEY\": \"sk-user-own\"}");

    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    let lines = described(&home, &setup).join("\n");
    assert!(!lines.contains("mcp_servers"), "{lines}");
    assert!(!lines.contains("team"), "{lines}");
    assert!(!lines.contains("logout"), "{lines}");
    // The proxy at this deployment's address goes.
    assert!(lines.contains("model_providers.default_proxy"), "{lines}");
}

#[test]
fn a_provider_at_another_address_stays() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old {
        origin: OTHER,
        ..Old::all()
    }
    .install(&home);
    // A later run for another deployment, with only the gateway: its guard
    // names only that deployment.
    let guard = Old {
        proxy: None,
        skills: false,
        plugins: Vec::new(),
        ..Old::all()
    }
    .guard_sh();
    home.write(".archestra/codex-startup-guard.sh", &guard);
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    let lines = described(&home, &setup).join("\n");
    assert!(!lines.contains("model_provider"), "{lines}");
    assert!(!lines.contains("direct"), "{lines}");
    assert!(!lines.contains("marketplace"), "{lines}");
}

#[test]
fn a_chatgpt_sign_in_stays() {
    let home = Home::new();
    Old::all().install(&home);
    home.write(
        ".codex/auth.json",
        &format!("{{\"auth_mode\": \"chatgpt\", \"OPENAI_API_KEY\": \"{KEY}\"}}"),
    );
    let env = Environment::new(home.path());
    let lines = described(&home, &found(Os::Unix, &env)).join("\n");
    assert!(!lines.contains("logout"), "{lines}");
}

#[test]
fn without_the_startup_check_the_provider_block_names_the_deployment() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    std::fs::remove_file(home.file(".archestra/codex-startup-guard.sh")).expect("remove");
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    assert_eq!(setup.origins, [ORIGIN]);
    let lines = described(&home, &setup).join("\n");
    assert!(lines.contains("codex.proxy.provider"), "{lines}");
    assert!(lines.contains("codex.marketplace"), "{lines}");
    // The gateway's name was only in the startup check.
    assert!(!lines.contains("codex.mcp"), "{lines}");
}

#[test]
fn the_entries_a_connect_takes_over_have_the_plans_ids_and_targets() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    let plan: Value = serde_json::from_str(include_str!(
        "../../../../tests/fixtures/plans/codex-all-macos.json"
    ))
    .expect("plan");
    let steps = plan["steps"].as_array().expect("steps");
    let mut matched = 0;
    for entry in &setup.entries {
        if entry.step_id.starts_with("codex.earlier.") {
            continue;
        }
        let step = steps
            .iter()
            .find(|step| step["id"] == entry.step_id.as_str())
            .unwrap_or_else(|| panic!("no step {}", entry.step_id));
        assert_eq!(step["part"], entry.part.map(Part::name).unwrap_or_default());
        match &entry.undo {
            Undo::TomlKey(e) => {
                assert_eq!(step["type"], "tomlSet");
                assert_eq!(step["at"], json!(e.at));
            }
            Undo::CodexMarketplace(e) => {
                assert_eq!(step["type"], "codexMarketplace");
                assert_eq!(step["name"], e.name.as_str());
            }
            Undo::Command(e) => {
                assert_eq!(step["undo"]["argv"], json!(e.undo.argv));
                assert_eq!(
                    step["present"]["at"],
                    json!(e.present.as_ref().expect("present").at)
                );
            }
            other => panic!("{other:?}"),
        }
        matched += 1;
    }
    assert_eq!(matched, 6);
}

#[test]
fn direct_blocks_are_read_as_the_helper_wrote_them() {
    let text = "model = \"x\"\n# >>> archestra:codex-direct:root >>>\n# original: web_search = \"live\"\n# original: features.code_mode_host = true\nweb_search = \"disabled\"\nmodel_catalog_json = \"archestra-direct-model-catalog.json\"\nfeatures.code_mode_host = false\n# <<< archestra:codex-direct:root <<<\n[mcp_servers.docs]\nurl = \"https://docs.example.com\"\n\n# >>> archestra:codex-direct:features >>>\n[features]\ncode_mode_host = false\n[plugins.\"x@y\"]\nenabled = true\n# <<< archestra:codex-direct:features <<<\n";
    let blocks = direct_blocks(text);
    let path = |parts: &[&str]| keys(parts);
    assert_eq!(
        blocks,
        [
            DirectBlock {
                managed: vec![
                    (path(&["web_search"]), 0),
                    (path(&["model_catalog_json"]), 0),
                    (path(&["features", "code_mode_host"]), 0),
                ],
                originals: vec![
                    (path(&["web_search"]), json!("live")),
                    (path(&["features", "code_mode_host"]), json!(true)),
                ],
            },
            // A table Codex added inside the block is not the block's.
            DirectBlock {
                managed: vec![(path(&["features", "code_mode_host"]), 1)],
                originals: Vec::new(),
            },
        ]
    );
}

#[test]
fn the_guard_names_what_it_covers() {
    let sh_guard = parse_sh(&Old::all().guard_sh());
    assert_eq!(
        sh_guard,
        Guard {
            mcp_name: Some(GATEWAY.to_owned()),
            mcp_url: Some(format!("{ORIGIN}/v1/mcp/prod-gateway")),
            marketplace: Some(MARKETPLACE.to_owned()),
            plugins: vec!["acme-tools".to_owned(), "Acme Review".to_owned()],
            urls: vec![
                format!("{ORIGIN}/v1/openai/profile-123"),
                format!("{ORIGIN}/v1/mcp/prod-gateway"),
                format!("{ORIGIN}/skill-marketplace"),
                format!("{ORIGIN}/api/connection-health?ref=r1"),
            ],
            kinds: vec!["proxy".to_owned(), "mcp".to_owned(), "skills".to_owned()],
            no_skills: false,
        }
    );
    let ps_text = Old::all().guard_ps1();
    let ps_guard = parse_powershell(ps_text.trim_start_matches('\u{feff}'));
    assert_eq!(ps_guard.mcp_name.as_deref(), Some(GATEWAY));
    assert_eq!(ps_guard.plugins, ["acme-tools", "Acme Review"]);
    assert_eq!(ps_guard.kinds, ["proxy", "mcp"]);
    assert_eq!(ps_guard.origins(), [ORIGIN]);
    assert_eq!(parse_sh("echo nothing\n"), Guard::default());
}

#[test]
fn plugins_get_the_step_ids_of_the_plan() {
    let mut used = BTreeSet::new();
    let ids: Vec<String> = ["acme-tools", "Acme Review", "acme review", "--"]
        .iter()
        .map(|name| plugin_step_id(name, &mut used))
        .collect();
    assert_eq!(
        ids,
        [
            "codex.plugin.acme-tools",
            "codex.plugin.acme-review",
            "codex.plugin.acme-review-2",
            "codex.plugin.plugin",
        ]
    );
}

#[test]
fn a_marketplace_of_plugins_only_belongs_to_the_plugins_part() {
    let home = Home::new();
    Old {
        has_skills: false,
        ..Old::all()
    }
    .install(&home);
    let env = Environment::new(home.path());
    let lines = described(&home, &found(Os::Unix, &env));
    assert!(lines.contains(&"plugins codex.marketplace codex marketplace acme-skills".to_owned()));
}

/// The root block as the installer left it where it wrote the block over
/// its own lines of before: the `# original:` lines hold what it set.
fn over_its_own(config: &str) -> String {
    let start = "# >>> archestra:codex-direct:root >>>\n";
    let written = config.replace(
        start,
        &format!(
            "{start}# original: web_search = \"disabled\"\n# original: model_catalog_json = \"archestra-direct-model-catalog.json\"\n"
        ),
    );
    assert_ne!(written, config, "{config}");
    written
}

/// Put back, `model_catalog_json` would name the model list that the same
/// disconnect deletes, and Codex would end with "Error loading
/// configuration" at each start.
#[test]
fn lines_the_installer_wrote_over_its_own_do_not_come_back() {
    let home = Home::new();
    home.write(".codex/config.toml", USER_CONFIG);
    Old::all().install(&home);
    home.write(
        ".codex/config.toml",
        &over_its_own(&home.read(".codex/config.toml")),
    );
    let env = Environment::new(home.path());
    let setup = found(Os::Unix, &env);
    let direct: Vec<String> = described(&home, &setup)
        .into_iter()
        .filter(|line| line.contains(".direct."))
        .collect();
    assert_eq!(
        direct,
        [
            "proxy codex.earlier.direct.0 toml .codex/config.toml web_search",
            "proxy codex.earlier.direct.1 toml .codex/config.toml model_catalog_json",
            "proxy codex.earlier.direct.2 toml .codex/config.toml features.code_mode_host",
            "proxy codex.earlier.direct.catalog file .codex/archestra-direct-model-catalog.json",
        ]
    );
    disconnect(&env, &setup);
    let config = home.read(".codex/config.toml");
    assert_eq!(toml_value(&config), toml_value(USER_CONFIG), "{config}");
    assert!(!config.contains("codex-direct:root >>>"), "{config}");
    assert!(
        !home
            .file(".codex/archestra-direct-model-catalog.json")
            .exists()
    );
}

/// The user's own line is above the installer's: it comes back. The
/// installer wrote the whole path of its model list at first.
#[test]
fn the_users_line_comes_back_from_under_the_installers_own() {
    let text = "# >>> archestra:codex-direct:root >>>\n# original: web_search = \"live\"\n\n# >>> archestra:codex-direct:root >>>\n# original: web_search = \"disabled\"\n# original: model_catalog_json = 'C:\\Users\\a\\.codex\\archestra-direct-model-catalog.json'\nweb_search = \"disabled\"\nmodel_catalog_json = \"archestra-direct-model-catalog.json\"\n# <<< archestra:codex-direct:root <<<\n";
    let blocks = direct_blocks(text);
    let [block] = blocks.as_slice() else {
        panic!("{blocks:?}");
    };
    let web_search = keys(&["web_search"]);
    let catalog = keys(&["model_catalog_json"]);
    assert_eq!(
        block.earlier(&web_search, Some(&json!("disabled"))),
        Some(&json!("live"))
    );
    assert_eq!(
        block.earlier(
            &catalog,
            Some(&json!("archestra-direct-model-catalog.json"))
        ),
        None
    );
    // The installer's own line stays out when the person changed the key
    // since.
    assert_eq!(
        block.earlier(&web_search, Some(&json!("cached"))),
        Some(&json!("live"))
    );
    let none = direct_blocks(&text.replace("# original: web_search = \"live\"\n", ""));
    assert_eq!(none[0].earlier(&web_search, Some(&json!("cached"))), None);
    // A model list of the user's own comes back, and so does a line that
    // holds what the block sets when no line names the installer's list.
    let own = "# >>> archestra:codex-direct:root >>>\n# original: web_search = \"disabled\"\n# original: model_catalog_json = \"my-models.json\"\nweb_search = \"disabled\"\nmodel_catalog_json = \"archestra-direct-model-catalog.json\"\n# <<< archestra:codex-direct:root <<<\n";
    let blocks = direct_blocks(own);
    assert_eq!(
        blocks[0].earlier(&web_search, Some(&json!("disabled"))),
        Some(&json!("disabled"))
    );
    assert_eq!(
        blocks[0].earlier(
            &catalog,
            Some(&json!("archestra-direct-model-catalog.json"))
        ),
        Some(&json!("my-models.json"))
    );
}

/// `config.toml` as a version from before left it when it took the old
/// setup over: the installer is gone, its model list too, and the root
/// block still names the list.
fn left_behind(home: &Home) -> String {
    let user = "model = \"gpt-5.1-codex\"\napproval_policy = \"on-request\"\n";
    let rest = "\n[mcp_servers.archestra]\nurl = \"https://archestra.example.com/v1/mcp/prod-gateway\"\nrequired = true\n\n[features]\nhooks = true\n";
    let block = "\n# >>> archestra:codex-direct:root >>>\n# original: web_search = \"disabled\"\n# original: model_catalog_json = \"archestra-direct-model-catalog.json\"\nweb_search = \"disabled\"\nmodel_catalog_json = \"archestra-direct-model-catalog.json\"\n# <<< archestra:codex-direct:root <<<\n";
    home.write(".codex/config.toml", &format!("{user}{block}{rest}"));
    format!("{user}{rest}")
}

fn engine<'e>(env: &'e Environment, progress: &'e Recorder) -> Engine<'e> {
    Engine {
        env,
        runner: &NoCodex,
        progress,
        options: Options {
            timings: Timings::default(),
            ..Options::default()
        },
    }
}

fn codex() -> AppSpec {
    AppSpec {
        client_id: CLIENT_ID.to_owned(),
        command: "codex".to_owned(),
    }
}

#[test]
fn a_block_whose_model_list_is_gone_is_a_leftover() {
    use crate::connect::legacy::leftover_on;
    let home = Home::new();
    left_behind(&home);
    let env = Environment::new(home.path());
    // No setup from before is found: its startup check is gone.
    assert_eq!(super::find(Os::Unix, &env), None);
    let entries = leftover_on(Os::Unix, CLIENT_ID, &env);
    let setup = LegacySetup {
        origins: Vec::new(),
        entries,
    };
    assert_eq!(
        described(&home, &setup),
        [
            "proxy codex.earlier.direct.0 toml .codex/config.toml web_search",
            "proxy codex.earlier.direct.1 toml .codex/config.toml model_catalog_json",
        ]
    );
    assert_holds_no_value(&setup);
    // The same with a receipt: it has no entry for the block.
    let receipt = crate::connect::receipt::receipt_path(home.path(), CLIENT_ID);
    std::fs::create_dir_all(receipt.parent().expect("parent")).expect("folder");
    std::fs::write(&receipt, "{}").expect("receipt");
    assert_eq!(leftover_on(Os::Unix, CLIENT_ID, &env).len(), 2);
    assert!(leftover_on(Os::Unix, "claude-code", &env).is_empty());

    // The model list is there: Codex starts, and an installer in WSL can
    // keep the list for a file that Windows shares.
    home.write(".codex/archestra-direct-model-catalog.json", "{}");
    assert!(leftover_on(Os::Unix, CLIENT_ID, &env).is_empty());
    std::fs::remove_file(home.file(".codex/archestra-direct-model-catalog.json")).expect("remove");
    // The installer is still here: its startup check builds the list.
    home.write(".archestra/codex-startup-guard.sh", "#!/bin/bash\n");
    assert!(leftover_on(Os::Unix, CLIENT_ID, &env).is_empty());
}

#[test]
fn a_run_on_the_app_takes_the_leftover_out_first() {
    let home = Home::new();
    let user = left_behind(&home);
    let env = Environment::new(home.path());
    let progress = Recorder::default();
    let engine = engine(&env, &progress);
    drop(engine.open(codex()).expect("open"));
    assert_eq!(home.read(".codex/config.toml"), user);
    // Nothing is left to do, and nothing else changed.
    drop(engine.open(codex()).expect("open"));
    assert_eq!(home.read(".codex/config.toml"), user);
}

#[test]
fn a_launch_takes_the_leftover_out_and_skips_when_a_run_holds_the_app() {
    use crate::connect::leftover::{Swept, sweep};
    let home = Home::new();
    let env = Environment::new(home.path());
    let progress = Recorder::default();
    let engine = engine(&env, &progress);
    assert_eq!(sweep(&engine, &codex()), Swept::Nothing);
    // Another run holds the app: the launch does not wait for it.
    let session = engine.open(codex()).expect("open");
    let user = left_behind(&home);
    let broken = home.read(".codex/config.toml");
    assert_eq!(sweep(&engine, &codex()), Swept::Skipped);
    assert_eq!(home.read(".codex/config.toml"), broken);
    drop(session);

    assert_eq!(sweep(&engine, &codex()), Swept::Changed);
    assert_eq!(home.read(".codex/config.toml"), user);
    assert_eq!(sweep(&engine, &codex()), Swept::Nothing);
    // The lock folders of the sweep are gone with it.
    assert!(!home.file(".archestra/connect").exists());
}

/// A sweep keeps no journal, and the next one looks for the leftover in the
/// file itself: a file that a replace moved away for good would never come
/// back. It uses no replace that can stop halfway.
#[test]
fn a_sweep_leaves_no_file_at_another_name() {
    use crate::connect::files::tests::{REFUSED_MOVES, REPLACE_FAILS};
    use crate::connect::leftover::{Swept, sweep};
    let home = Home::new();
    let env = Environment::new(home.path());
    let progress = Recorder::default();
    let engine = engine(&env, &progress);
    let user = left_behind(&home);
    REPLACE_FAILS.set(true);
    REFUSED_MOVES.set(usize::MAX);
    let swept = sweep(&engine, &codex());
    REPLACE_FAILS.set(false);
    REFUSED_MOVES.set(0);
    assert!(home.file(".codex/config.toml").exists(), "the file is gone");
    assert_eq!(swept, Swept::Changed);
    assert_eq!(home.read(".codex/config.toml"), user);
}
