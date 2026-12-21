//! Codex's MCP servers and skills.
//!
//! - `config.toml` of Codex's home: `[mcp_servers.<name>]` (user); the
//!   projects it trusts give their `.codex/config.toml` (project) and their
//!   `.agents/skills` and `.codex/skills`.
//! - The plugins `[plugins."<name>@<marketplace>"]` enables, from
//!   `plugins/cache/<marketplace>/<name>/<version>`: the servers of their
//!   `.mcp.json` (or what `.codex-plugin/plugin.json` names) and their
//!   skills. A plugin of a marketplace Archestra installed is left out.
//! - `~/.agents/skills` and `skills/` of Codex's home (user), but
//!   `skills/.system` (system).

use std::path::Path;

use serde_json::Value;

use super::server::{self, Origin};
use super::skills::Found;
use super::{
    HarnessId, Inventory, Places, Scope, SkillSource, manifest_paths, newest_dir, read_json,
};
use crate::connect::toml_text::TomlDoc;

const HARNESS: HarnessId = HarnessId::Codex;

pub(super) fn collect(places: &Places, inventory: &mut Inventory) {
    let home = &places.codex_home;
    let config = read_toml(&home.join("config.toml")).unwrap_or(Value::Null);
    let projects: Vec<String> = config
        .get("projects")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(_, project)| {
            project.get("trust_level").and_then(Value::as_str) == Some("trusted")
        })
        .map(|(folder, _)| folder.clone())
        .collect();

    let user = Origin {
        harness: HARNESS,
        scope: Scope::User,
        scope_ref: None,
    };
    inventory
        .mcp_servers
        .extend(server::all(&user, config.get("mcp_servers"), |_| true));
    let own_config = super::real(&home.join("config.toml"));
    for folder in &projects {
        let file = Path::new(folder).join(".codex").join("config.toml");
        // The home folder as a project: its `.codex` is Codex's own.
        if super::real(&file) == own_config {
            continue;
        }
        let Some(project) = read_toml(&file) else {
            continue;
        };
        let origin = Origin {
            harness: HARNESS,
            scope: Scope::Project,
            scope_ref: Some(folder),
        };
        inventory
            .mcp_servers
            .extend(server::all(&origin, project.get("mcp_servers"), |_| true));
    }

    let mut skills = Found::new(HARNESS, &mut inventory.skills);
    skills.folder(
        &places.home.join(".agents").join("skills"),
        SkillSource::User,
        None,
        &[],
    );
    skills.folder(&home.join("skills"), SkillSource::User, None, &[]);
    skills.folder(
        &home.join("skills").join(".system"),
        SkillSource::System,
        None,
        &[],
    );

    let marketplaces = config.get("marketplaces");
    for (reference, plugin) in config
        .get("plugins")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
    {
        if plugin.get("enabled").and_then(Value::as_bool) != Some(true) {
            continue;
        }
        let Some((name, marketplace)) = reference.rsplit_once('@') else {
            continue;
        };
        if marketplaces
            .and_then(|all| all.get(marketplace))
            .is_some_and(|entry| places.archestra.owns_entry(entry))
        {
            continue;
        }
        let Some(root) = newest_dir(
            &home
                .join("plugins")
                .join("cache")
                .join(marketplace)
                .join(name),
        ) else {
            continue;
        };
        let origin = Origin {
            harness: HARNESS,
            scope: Scope::Plugin,
            scope_ref: Some(reference),
        };
        let manifest =
            read_json(&root.join(".codex-plugin").join("plugin.json")).unwrap_or(Value::Null);
        let mut files = vec![root.join(".mcp.json")];
        match manifest.get("mcpServers") {
            Some(Value::Object(_)) => inventory.mcp_servers.extend(server::all(
                &origin,
                manifest.get("mcpServers"),
                |_| true,
            )),
            other => files.extend(manifest_paths(&root, other)),
        }
        files.dedup();
        for file in files {
            let Some(value) = read_json(&file) else {
                continue;
            };
            let servers = value.get("mcpServers").unwrap_or(&value);
            inventory
                .mcp_servers
                .extend(server::all(&origin, Some(servers), |_| true));
        }
        let mut folders = vec![root.join("skills")];
        folders.extend(manifest_paths(&root, manifest.get("skills")));
        folders.dedup();
        for folder in folders {
            skills.folder(&folder, SkillSource::Plugin, Some(reference), &[]);
        }
    }

    for folder in &projects {
        let root = Path::new(folder);
        for sub in [".agents", ".codex"] {
            skills.folder(
                &root.join(sub).join("skills"),
                SkillSource::Project,
                Some(folder),
                &[],
            );
        }
    }
}

/// A TOML file as JSON; `None` when it is missing or not TOML.
fn read_toml(path: &Path) -> Option<Value> {
    let bytes = std::fs::read(path).ok()?;
    TomlDoc::parse(&bytes).ok().map(|doc| doc.value())
}
