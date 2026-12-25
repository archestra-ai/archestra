//! Claude Code's MCP servers and skills.
//!
//! - `~/.claude.json` (only read: Claude Code rewrites it all the time):
//!   `mcpServers` (user), `projects["<folder>"].mcpServers` (local), with the
//!   project's `disabledMcpServers`; the projects it lists give their
//!   `.mcp.json` (project) and their `.claude/skills` and `.agents/skills`.
//! - The plugins that `settings.json` enables, from
//!   `plugins/installed_plugins.json`: their `.mcp.json`, the `mcpServers` of
//!   `.claude-plugin/plugin.json`, and their `skills/`. A plugin of a
//!   marketplace Archestra installed is left out.
//! - `skills/` of Claude Code's folder (user), but `skills/synced`: what
//!   Claude Code syncs from claude.ai, the person's (synced) and Anthropic's
//!   own (system).

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::server::{self, Origin};
use super::skills::Found;
use super::{HarnessId, Inventory, Places, Scope, SkillSource, manifest_paths, read_json};

const HARNESS: HarnessId = HarnessId::ClaudeCode;
/// How deep the skills that Claude Code syncs are below `skills/synced`.
const SYNCED_DEPTH: usize = 3;

pub(super) fn collect(places: &Places, inventory: &mut Inventory) {
    let state = read_json(&places.claude_json).unwrap_or(Value::Null);
    let projects: Vec<(String, &Value)> = state
        .get("projects")
        .and_then(Value::as_object)
        .map(|projects| {
            projects
                .iter()
                .map(|(folder, project)| (folder.clone(), project))
                .collect()
        })
        .unwrap_or_default();

    let servers = &mut inventory.mcp_servers;
    let user = Origin {
        harness: HARNESS,
        scope: Scope::User,
        scope_ref: None,
    };
    servers.extend(server::all(&user, state.get("mcpServers"), |_| true));
    for (folder, project) in &projects {
        let disabled = names(project.get("disabledMcpServers"));
        let local = Origin {
            harness: HARNESS,
            scope: Scope::Local,
            scope_ref: Some(folder),
        };
        servers.extend(server::all(&local, project.get("mcpServers"), |name| {
            !disabled.iter().any(|off| off == name)
        }));
        let Some(file) = read_json(&Path::new(folder).join(".mcp.json")) else {
            continue;
        };
        let disabled_json = names(project.get("disabledMcpjsonServers"));
        let shared = Origin {
            harness: HARNESS,
            scope: Scope::Project,
            scope_ref: Some(folder),
        };
        servers.extend(server::all(&shared, file.get("mcpServers"), |name| {
            !disabled.iter().chain(&disabled_json).any(|off| off == name)
        }));
    }

    let mut skills = Found::new(HARNESS, &mut inventory.skills);
    let own = places.claude_dir.join("skills");
    skills.folder(&own, SkillSource::User, None, &["synced"]);
    skills.tree(&own.join("synced"), &synced_source, SYNCED_DEPTH);

    for plugin in enabled_plugins(places) {
        let origin = Origin {
            harness: HARNESS,
            scope: Scope::Plugin,
            scope_ref: Some(&plugin.reference),
        };
        let manifest = read_json(&plugin.root.join(".claude-plugin").join("plugin.json"))
            .unwrap_or(Value::Null);
        let mut files = vec![plugin.root.join(".mcp.json")];
        match manifest.get("mcpServers") {
            Some(Value::Object(_)) => inventory.mcp_servers.extend(server::all(
                &origin,
                manifest.get("mcpServers"),
                |_| true,
            )),
            other => files.extend(manifest_paths(&plugin.root, other)),
        }
        files.dedup();
        for file in files {
            let Some(value) = read_json(&file) else {
                continue;
            };
            // `{"mcpServers": {...}}`, or the servers themselves.
            let servers = value.get("mcpServers").unwrap_or(&value);
            inventory
                .mcp_servers
                .extend(server::all(&origin, Some(servers), |_| true));
        }
        let mut folders = vec![plugin.root.join("skills")];
        folders.extend(manifest_paths(&plugin.root, manifest.get("skills")));
        folders.dedup();
        for folder in folders {
            skills.folder(&folder, SkillSource::Plugin, Some(&plugin.reference), &[]);
        }
    }

    for (folder, _) in &projects {
        let root = Path::new(folder);
        for sub in [".claude", ".agents"] {
            skills.folder(
                &root.join(sub).join("skills"),
                SkillSource::Project,
                Some(folder),
                &[],
            );
        }
    }
}

/// Whose a synced skill is: the `manifest.json` beside its folder names
/// Anthropic's own (`anthropic`, `anthropic-example`), which every account
/// gets. Any other, or one the manifest does not name, is the person's.
fn synced_source(dir: &Path) -> SkillSource {
    let Some(folder) = dir.file_name().and_then(|name| name.to_str()) else {
        return SkillSource::Synced;
    };
    let manifest = dir
        .parent()
        .and_then(|account| read_json(&account.join("manifest.json")))
        .unwrap_or(Value::Null);
    let shipped = manifest
        .get("skills")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|skill| {
            ["name", "skillId"]
                .iter()
                .any(|key| skill.get(key).and_then(Value::as_str) == Some(folder))
        })
        .filter_map(|skill| skill.get("source").and_then(Value::as_str))
        .any(|source| source.starts_with("anthropic"));
    if shipped {
        SkillSource::System
    } else {
        SkillSource::Synced
    }
}

/// The version of a native install: `~/.local/bin/claude` links to
/// `…/versions/<version>`. `None` for any other install: the version is not
/// known without running Claude Code.
pub(super) fn version(home: &Path) -> Option<String> {
    let target = std::fs::read_link(home.join(".local").join("bin").join("claude")).ok()?;
    let name = target.file_name()?.to_str()?;
    let parts: Vec<&str> = name.split('.').collect();
    (parts.len() == 3
        && parts
            .iter()
            .all(|part| !part.is_empty() && part.chars().all(|c| c.is_ascii_digit())))
    .then(|| name.to_owned())
}

fn names(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

/// An enabled plugin: `name@marketplace` and its installed folder.
struct Plugin {
    reference: String,
    root: PathBuf,
}

/// The plugins enabled in the person's `settings.json`, or in the settings
/// of the project they were installed for, but those of a marketplace that
/// Archestra installed.
fn enabled_plugins(places: &Places) -> Vec<Plugin> {
    let dir = &places.claude_dir;
    let settings = read_json(&dir.join("settings.json")).unwrap_or(Value::Null);
    let installed =
        read_json(&dir.join("plugins").join("installed_plugins.json")).unwrap_or(Value::Null);
    let known =
        read_json(&dir.join("plugins").join("known_marketplaces.json")).unwrap_or(Value::Null);
    let is_archestra = |marketplace: &str| {
        [
            known.get(marketplace),
            settings
                .get("extraKnownMarketplaces")
                .and_then(|extra| extra.get(marketplace)),
        ]
        .into_iter()
        .flatten()
        .any(|entry| places.archestra.owns_entry(entry))
    };
    let enabled_in = |settings: &Value, reference: &str| {
        settings
            .get("enabledPlugins")
            .and_then(|enabled| enabled.get(reference))
            .and_then(Value::as_bool)
            == Some(true)
    };

    let mut plugins = Vec::new();
    let Some(Value::Object(list)) = installed.get("plugins") else {
        return plugins;
    };
    for (reference, installs) in list {
        let Some((_, marketplace)) = reference.rsplit_once('@') else {
            continue;
        };
        if is_archestra(marketplace) {
            continue;
        }
        // Version 2 lists the installs of a plugin; version 1 has one.
        let installs: Vec<&Value> = match installs {
            Value::Array(items) => items.iter().collect(),
            other => vec![other],
        };
        let enabled = installs.iter().find(|install| {
            let project = install.get("projectPath").and_then(Value::as_str);
            match project {
                None => enabled_in(&settings, reference),
                Some(project) => {
                    let claude = Path::new(project).join(".claude");
                    ["settings.json", "settings.local.json"]
                        .iter()
                        .filter_map(|file| read_json(&claude.join(file)))
                        .any(|settings| enabled_in(&settings, reference))
                        || enabled_in(&settings, reference)
                }
            }
        });
        let Some(root) = enabled
            .and_then(|install| install.get("installPath"))
            .and_then(Value::as_str)
            .map(PathBuf::from)
        else {
            continue;
        };
        if places.archestra.owns(&root.to_string_lossy()) {
            continue;
        }
        plugins.push(Plugin {
            reference: reference.clone(),
            root,
        });
    }
    plugins
}
