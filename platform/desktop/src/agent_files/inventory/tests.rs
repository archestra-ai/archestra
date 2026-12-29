use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn places(home: &Path) -> Places {
    Places {
        home: home.to_path_buf(),
        claude_dir: home.join(".claude"),
        claude_json: home.join(".claude.json"),
        codex_home: home.join(".codex"),
        archestra: Archestra {
            dir: home.join(".archestra"),
            origins: vec!["https://archestra.example:443".to_owned()],
        },
    }
}

/// The servers as `(harness scope, scope ref, name, enabled)`.
fn servers(inventory: &Inventory) -> Vec<(Value, Option<String>, String, bool)> {
    inventory
        .mcp_servers
        .iter()
        .map(|server| {
            (
                json!([server.harness, server.scope]),
                server.scope_ref.clone(),
                server.name.clone(),
                server.enabled,
            )
        })
        .collect()
}

fn skills(inventory: &Inventory) -> Vec<(Value, Option<String>, String)> {
    inventory
        .skills
        .iter()
        .map(|skill| {
            (
                json!([skill.harness, skill.source]),
                skill.source_ref.clone(),
                skill.name.clone(),
            )
        })
        .collect()
}

fn path(path: &Path) -> String {
    path.display().to_string()
}

#[test]
fn claude_code_reports_every_scope_without_secret_values_or_archestra_plugins() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path().canonicalize().unwrap();
    let project = home.join("code").join("demo");
    let plugins = home.join(".claude").join("plugins");
    let tools = plugins.join("cache/acme/tools/1.0.0");
    let ours = plugins.join("cache/org-skills/org-skills/0.1.0");
    write(
        &home.join(".claude.json"),
        &json!({
            "numStartups": 12,
            "mcpServers": {
                "github": {"type": "http", "url": "https://api.example/mcp",
                    "headers": {"Authorization": "Bearer ghp_secretHEADERvalue1"}},
                "files": {"command": "npx", "args": ["files-mcp", "--api-key", "secretARGvalue2", "--port", "3000"],
                    "env": {"FILES_TOKEN": "secretENVvalue3", "FROM_ENV": "${FILES_REF}"}},
                "gateway": {"type": "http", "url": "https://archestra.example/v1/mcp/default"}
            },
            "projects": {
                path(&project): {
                    "mcpServers": {
                        "sentry": {"type": "sse", "url": "https://sentry.example/sse?token=secretQUERYvalue4&org=demo"},
                        "db": {"command": "db-mcp"}
                    },
                    "disabledMcpServers": ["db"]
                }
            }
        })
        .to_string(),
    );
    write(
        &project.join(".mcp.json"),
        &json!({"mcpServers": {"shared": {"command": "uvx", "args": ["shared-mcp"]}}}).to_string(),
    );
    write(
        &home.join(".claude/settings.json"),
        &json!({"enabledPlugins": {"tools@acme": true, "off@acme": false, "org-skills@org-skills": true}})
            .to_string(),
    );
    write(
        &plugins.join("known_marketplaces.json"),
        &json!({
            "acme": {"source": {"source": "github", "repo": "acme/plugins"}},
            "org-skills": {"source": {"source": "git", "url": "https://user:pw@archestra.example/skills/abc/repo.git"}}
        })
        .to_string(),
    );
    write(
        &plugins.join("installed_plugins.json"),
        &json!({"version": 2, "plugins": {
            "tools@acme": [{"scope": "user", "installPath": path(&tools), "version": "1.0.0"}],
            "org-skills@org-skills": [{"scope": "user", "installPath": path(&ours), "version": "0.1.0"}]
        }})
        .to_string(),
    );
    write(
        &tools.join(".mcp.json"),
        &json!({"lint": {"command": "lint-mcp"}}).to_string(),
    );
    write(&tools.join("skills/fmt/SKILL.md"), "---\nname: fmt\n---\n");
    write(
        &ours.join(".mcp.json"),
        &json!({"org": {"command": "org-mcp"}}).to_string(),
    );
    write(&ours.join("skills/org/SKILL.md"), "---\nname: org\n---\n");
    write(
        &home.join(".claude/skills/investigate/SKILL.md"),
        "---\nname: investigate\ndescription: Find the cause.\n---\nSteps.",
    );
    write(
        &home.join(".claude/skills/investigate/scripts/x.py"),
        "print('x')\n",
    );
    write(
        &home.join(".claude/skills/synced/bucket/morning/SKILL.md"),
        "---\nname: morning\n---\n",
    );
    write(
        &home.join(".claude/skills/synced/bucket/standup/SKILL.md"),
        "---\nname: standup\n---\n",
    );
    write(
        &home.join(".claude/skills/synced/bucket/manifest.json"),
        &json!({"skills": [
            {"skillId": "morning", "name": "morning", "source": "anthropic-example"},
            {"skillId": "skill_01", "name": "standup", "source": "custom"}
        ]})
        .to_string(),
    );
    write(
        &project.join(".agents/skills/deploy/SKILL.md"),
        "---\nname: deploy\n---\n",
    );
    #[cfg(unix)]
    {
        fs::create_dir_all(project.join(".claude")).unwrap();
        std::os::unix::fs::symlink("../.agents/skills", project.join(".claude/skills")).unwrap();
    }

    let inventory = collect(&places(&home));

    let demo = Some(path(&project));
    let tools_ref = Some("tools@acme".to_owned());
    let claude = |scope: &str| json!(["claude_code", scope]);
    assert_eq!(
        servers(&inventory),
        [
            (claude("user"), None, "files".to_owned(), true),
            (claude("user"), None, "gateway".to_owned(), true),
            (claude("user"), None, "github".to_owned(), true),
            (claude("local"), demo.clone(), "db".to_owned(), false),
            (claude("local"), demo.clone(), "sentry".to_owned(), true),
            (claude("project"), demo.clone(), "shared".to_owned(), true),
            (claude("plugin"), tools_ref.clone(), "lint".to_owned(), true),
        ]
    );
    // Once, though `.claude/skills` links to `.agents/skills`.
    assert_eq!(
        skills(&inventory),
        [
            (claude("user"), None, "investigate".to_owned()),
            // Anthropic's own, by the manifest of the sync.
            (claude("system"), None, "morning".to_owned()),
            (claude("synced"), None, "standup".to_owned()),
            (claude("plugin"), tools_ref, "fmt".to_owned()),
            (claude("project"), demo, "deploy".to_owned()),
        ]
    );

    let body = serde_json::to_string(&inventory).unwrap();
    for (index, planted) in [
        "secretHEADERvalue1",
        "secretARGvalue2",
        "secretENVvalue3",
        "secretQUERYvalue4",
    ]
    .into_iter()
    .enumerate()
    {
        assert!(
            !body.contains(planted),
            "planted value {index} is in the report"
        );
    }
    let sent: Value = serde_json::from_str(&body).unwrap();
    let github = &sent["mcpServers"][2];
    assert_eq!(github["headerKeys"], json!(["Authorization"]), "{github}");
    assert_eq!(
        github["inlineSecretKeys"],
        json!(["Authorization"]),
        "{github}"
    );
    let files = &sent["mcpServers"][0];
    assert_eq!(
        files["args"],
        json!(["files-mcp", "--api-key", "<redacted>", "--port", "3000"])
    );
    assert_eq!(files["envKeys"], json!(["FILES_TOKEN", "FROM_ENV"]));
    assert_eq!(files["inlineSecretKeys"], json!(["FILES_TOKEN"]));
    assert_eq!(
        sent["mcpServers"][4]["url"],
        "https://sentry.example/sse?org=demo"
    );
    // A user's own skill goes whole; the others by their digest only.
    let investigate = &sent["skills"][0];
    assert_eq!(investigate["description"], "Find the cause.");
    assert!(investigate["content"].as_str().unwrap().ends_with("Steps."));
    assert_eq!(
        investigate["files"],
        json!([{"path": "scripts/x.py", "content": "print('x')\n", "encoding": "utf8"}])
    );
    assert_eq!(sent["skills"][4].get("content"), None);
    assert_eq!(sent["skills"][4]["digest"].as_str().unwrap().len(), 64);
}

#[test]
fn codex_reports_its_servers_trusted_projects_and_enabled_plugins() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path().canonicalize().unwrap();
    let codex = home.join(".codex");
    let project = home.join("code").join("demo");
    let untrusted = home.join("code").join("other");
    write(
        &codex.join("config.toml"),
        &format!(
            r#"
model = "gpt"

[mcp_servers.node_repl]
command = "node"
args = ["repl.js", "--token=secretARGvalue5"]
env = {{ NODE_KEY = "secretENVvalue6" }}
env_vars = ["HOME_TOKEN"]

[mcp_servers.docs]
url = "https://user:secretPASSvalue7@docs.example/mcp"
bearer_token_env_var = "DOCS_TOKEN"
http_headers = {{ "X-Api-Key" = "secretHEADERvalue8" }}
env_http_headers = {{ "X-Org" = "DOCS_ORG" }}

[mcp_servers.old]
command = "old-mcp"
enabled = false

[projects.'{demo}']
trust_level = "trusted"

[projects.'{other}']
trust_level = "untrusted"

# The home folder as a project: its `.codex` is Codex's own.
[projects.'{home}']
trust_level = "trusted"

[marketplaces.org-skills]
source_type = "git"
source = "https://archestra.example/skills/abc/repo.git"

[plugins."computer@bundled"]
enabled = true

[plugins."off@bundled"]
enabled = false

[plugins."org@org-skills"]
enabled = true
"#,
            demo = path(&project),
            other = path(&untrusted),
            home = path(&home),
        ),
    );
    let mcp = r#"[mcp_servers.local]
command = "local-mcp"
"#;
    write(&project.join(".codex/config.toml"), mcp);
    write(&untrusted.join(".codex/config.toml"), mcp);
    let computer = codex.join("plugins/cache/bundled/computer/1.0.0");
    write(
        &computer.join(".codex-plugin/plugin.json"),
        &json!({"name": "computer", "mcpServers": "./.mcp.json", "skills": "./skills/"})
            .to_string(),
    );
    write(
        &computer.join(".mcp.json"),
        &json!({"mcpServers": {"cua": {"command": "cua", "enabled": true}}}).to_string(),
    );
    write(
        &computer.join("skills/click/SKILL.md"),
        "---\nname: click\n---\n",
    );
    let off = codex.join("plugins/cache/bundled/off/1.0.0");
    write(
        &off.join(".mcp.json"),
        &json!({"mcpServers": {"off": {"command": "off"}}}).to_string(),
    );
    let org = codex.join("plugins/cache/org-skills/org/0.1.0");
    write(
        &org.join(".mcp.json"),
        &json!({"mcpServers": {"org": {"command": "org"}}}).to_string(),
    );
    write(&org.join("skills/org/SKILL.md"), "---\nname: org\n---\n");
    write(
        &codex.join("skills/.system/imagegen/SKILL.md"),
        "---\nname: imagegen\n---\n",
    );
    write(
        &home.join(".agents/skills/notes/SKILL.md"),
        "---\nname: notes\n---\n",
    );

    let inventory = collect(&places(&home));

    let codex_in = |scope: &str| json!(["codex", scope]);
    let demo = Some(path(&project));
    let plugin = Some("computer@bundled".to_owned());
    assert_eq!(
        servers(&inventory),
        [
            (codex_in("user"), None, "docs".to_owned(), true),
            (codex_in("user"), None, "node_repl".to_owned(), true),
            (codex_in("user"), None, "old".to_owned(), false),
            (codex_in("project"), demo, "local".to_owned(), true),
            (codex_in("plugin"), plugin.clone(), "cua".to_owned(), true),
        ]
    );
    assert_eq!(
        skills(&inventory),
        [
            (codex_in("user"), None, "notes".to_owned()),
            (codex_in("system"), None, "imagegen".to_owned()),
            (codex_in("plugin"), plugin, "click".to_owned()),
        ]
    );

    let body = serde_json::to_string(&inventory).unwrap();
    for (index, planted) in [
        "secretARGvalue5",
        "secretENVvalue6",
        "secretPASSvalue7",
        "secretHEADERvalue8",
    ]
    .into_iter()
    .enumerate()
    {
        assert!(
            !body.contains(planted),
            "planted value {index} is in the report"
        );
    }
    let sent: Value = serde_json::from_str(&body).unwrap();
    let docs = &sent["mcpServers"][0];
    assert_eq!(docs["transport"], "http");
    assert_eq!(docs["url"], "https://docs.example/mcp");
    assert_eq!(
        docs["headerKeys"],
        json!(["Authorization", "X-Api-Key", "X-Org"])
    );
    assert_eq!(docs["inlineSecretKeys"], json!(["X-Api-Key"]));
    let node = &sent["mcpServers"][1];
    assert_eq!(node["args"], json!(["repl.js", "--token=<redacted>"]));
    assert_eq!(node["envKeys"], json!(["HOME_TOKEN", "NODE_KEY"]));
    assert_eq!(node["inlineSecretKeys"], json!(["NODE_KEY"]));
}

#[test]
fn credentials_in_arguments_and_addresses_are_replaced() {
    let args: Vec<String> = [
        "-y",
        "@acme/mcp",
        "--header",
        "Authorization: Bearer abc",
        "--api-key",
        "k1",
        "--verbose-auth",
        "--port",
        "--client-secret=s2",
        "-e",
        "GITHUB_TOKEN=t3",
        "ghp_0123456789abcdef",
        "https://u:p@host.example/x?key=k4&page=2",
    ]
    .map(str::to_owned)
    .to_vec();
    assert_eq!(
        server::redact_args(&args),
        [
            "-y",
            "@acme/mcp",
            "--header",
            "Authorization: <redacted>",
            "--api-key",
            "<redacted>",
            "--verbose-auth",
            "--port",
            "--client-secret=<redacted>",
            "-e",
            "GITHUB_TOKEN=<redacted>",
            "<redacted>",
            "https://host.example/x?page=2",
        ]
    );
    assert_eq!(
        server::redact_url("https://host.example/mcp?access_token=t5"),
        "https://host.example/mcp"
    );
    assert_eq!(server::redact_url("not a url with @ in it"), "<redacted>");
}

#[test]
fn a_skill_digest_follows_its_files_not_the_order_they_were_written_in() {
    let home = tempfile::tempdir().unwrap();
    let home = home.path().canonicalize().unwrap();
    let digest = |names: &[&str], data: &str| -> String {
        let root: PathBuf = home.join(format!("{}{data}", names.join("")));
        let skills = root.join(".agents/skills");
        write(&skills.join("a/SKILL.md"), "---\nname: a\n---\n");
        for name in names {
            write(&skills.join("a").join(name), data);
        }
        let mut list = Vec::new();
        skills::Found::new(HarnessId::Codex, &mut list).folder(
            &skills,
            SkillSource::Project,
            None,
            &[],
        );
        list.remove(0).digest
    };

    let first = digest(&["x.txt", "y.txt"], "1");
    assert_eq!(first, digest(&["y.txt", "x.txt"], "1"));
    assert_ne!(first, digest(&["x.txt", "y.txt"], "2"));
}
