//! One MCP server entry of a harness's config, as the inventory reports it,
//! and what of it is left behind. Claude Code and Codex name the same things
//! differently; one reader takes the fields of both:
//!
//! - stdio: `command`, `args`, `cwd`, `env` (values written in the config),
//!   `env_vars` (Codex: names passed on from the environment);
//! - remote: `url`, `type` (`http`, `streamable-http`, `sse`), `headers`
//!   (Claude Code) or `http_headers` (Codex) with written values,
//!   `env_http_headers` and `bearer_token_env_var` (Codex: from the
//!   environment), `bearer_token` (Codex, written);
//! - `enabled` (Codex).
//!
//! No value of `env` or of a header goes: only its name, and whether the
//! value is written in the config (not `${VAR}`). An address loses its
//! user and password and the query parameters that look like credentials;
//! an argument that looks like one becomes [`REDACTED`].

use std::collections::BTreeSet;

use serde_json::{Map, Value};

use super::{HarnessId, McpServer, Scope, Transport};

/// What a credential in an argument or an address becomes.
pub(super) const REDACTED: &str = "<redacted>";

/// Prefixes of well-known token formats.
const TOKEN_PREFIXES: &[&str] = &[
    "sk-",
    "sk_",
    "ghp_",
    "gho_",
    "ghu_",
    "ghs_",
    "ghr_",
    "github_pat_",
    "glpat-",
    "xoxb-",
    "xoxp-",
    "xoxa-",
    "AKIA",
    "AIza",
    "eyJ",
    "Bearer ",
    "Basic ",
];

/// Where an entry was found.
pub(super) struct Origin<'a> {
    pub harness: HarnessId,
    pub scope: Scope,
    pub scope_ref: Option<&'a str>,
}

/// Every entry of a `name -> entry` map, in name order.
pub(super) fn all(
    origin: &Origin<'_>,
    servers: Option<&Value>,
    enabled: impl Fn(&str) -> bool,
) -> Vec<McpServer> {
    let Some(Value::Object(servers)) = servers else {
        return Vec::new();
    };
    let mut found: Vec<McpServer> = servers
        .iter()
        .filter_map(|(name, entry)| one(origin, name, entry, enabled(name)))
        .collect();
    found.sort_by(|a, b| a.name.cmp(&b.name));
    found
}

/// One entry; `None` when it is not one (no command and no address).
/// `enabled`: what the harness's other files say; an entry's own `enabled
/// = false` turns it off too.
pub(super) fn one(
    origin: &Origin<'_>,
    name: &str,
    entry: &Value,
    enabled: bool,
) -> Option<McpServer> {
    let entry = entry.as_object()?;
    let text = |key: &str| entry.get(key).and_then(Value::as_str);
    let command = text("command").filter(|command| !command.is_empty());
    let url = text("url").filter(|url| !url.is_empty());
    let transport = match text("type") {
        Some("stdio") => Transport::Stdio,
        Some("http" | "streamable-http" | "streamable_http") => Transport::Http,
        Some("sse") => Transport::Sse,
        _ if command.is_some() => Transport::Stdio,
        _ if url.is_some() => Transport::Http,
        _ => return None,
    };

    let mut env_keys = BTreeSet::new();
    let mut header_keys = BTreeSet::new();
    let mut inline = BTreeSet::new();
    for (key, value) in object(entry, "env") {
        env_keys.insert(key.clone());
        if is_written(value) {
            inline.insert(key.clone());
        }
    }
    for value in entry
        .get("env_vars")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        let key = value
            .as_str()
            .or_else(|| value.get("name").and_then(Value::as_str));
        if let Some(key) = key {
            env_keys.insert(key.to_owned());
        }
    }
    for headers in ["headers", "http_headers"] {
        for (key, value) in object(entry, headers) {
            header_keys.insert(key.clone());
            if is_written(value) {
                inline.insert(key.clone());
            }
        }
    }
    for (key, _) in object(entry, "env_http_headers") {
        header_keys.insert(key.clone());
    }
    if entry
        .get("bearer_token_env_var")
        .is_some_and(Value::is_string)
    {
        header_keys.insert("Authorization".to_owned());
    }
    if entry.get("bearer_token").is_some_and(is_written) {
        header_keys.insert("Authorization".to_owned());
        inline.insert("Authorization".to_owned());
    }

    let args: Vec<String> = entry
        .get("args")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    let own_enabled = entry.get("enabled").and_then(Value::as_bool) != Some(false);
    Some(McpServer {
        harness: origin.harness,
        scope: origin.scope,
        scope_ref: origin.scope_ref.map(str::to_owned),
        name: name.to_owned(),
        transport,
        command: command.map(redact_arg),
        args: redact_args(&args),
        cwd: text("cwd").map(str::to_owned),
        url: url.map(redact_url),
        env_keys: env_keys.into_iter().collect(),
        header_keys: header_keys.into_iter().collect(),
        inline_secret_keys: inline.into_iter().collect(),
        enabled: enabled && own_enabled,
    })
}

fn object<'a>(
    entry: &'a Map<String, Value>,
    key: &str,
) -> impl Iterator<Item = (&'a String, &'a Value)> {
    entry
        .get(key)
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
}

/// A value written in the config itself: not empty, and no `${VAR}` that
/// the harness takes from the environment.
fn is_written(value: &Value) -> bool {
    match value {
        Value::String(text) => !text.is_empty() && !text.contains("${"),
        Value::Null => false,
        _ => true,
    }
}

/// Whether a name (a flag, a header, a variable, a query parameter) is
/// that of a credential.
fn is_secret_name(name: &str) -> bool {
    let name: String = name
        .trim_start_matches('-')
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_lowercase())
        .collect();
    const PARTS: &[&str] = &[
        "token",
        "secret",
        "passw",
        "apikey",
        "auth",
        "credential",
        "cookie",
        "privatekey",
        "accesskey",
        "signature",
    ];
    PARTS.iter().any(|part| name.contains(part))
        || name.ends_with("key")
        || matches!(name.as_str(), "pwd" | "pat" | "sig" | "code")
}

/// The arguments with every credential in them replaced: the value of a
/// flag like `--token X` or `--api-key=X`, a header like `Authorization:
/// …`, a variable like `API_KEY=…`, an address's credentials and anything
/// in a well-known token format.
pub(super) fn redact_args(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut next_is_secret = false;
    for arg in args {
        if std::mem::take(&mut next_is_secret) && !arg.starts_with('-') {
            out.push(REDACTED.to_owned());
            continue;
        }
        if arg.starts_with('-') && !arg.contains('=') && is_secret_name(arg) {
            next_is_secret = true;
            out.push(arg.clone());
            continue;
        }
        out.push(redact_arg(arg));
    }
    out
}

/// One argument on its own.
fn redact_arg(arg: &str) -> String {
    if arg.contains("://") && !arg.contains(char::is_whitespace) {
        return redact_url(arg);
    }
    if arg.starts_with('-')
        && let Some((flag, value)) = arg.split_once('=')
    {
        return if is_secret_name(flag) {
            format!("{flag}={REDACTED}")
        } else {
            format!("{flag}={}", redact_arg(value))
        };
    }
    if let Some((name, _)) = arg.split_once(':')
        && is_header_name(name)
        && is_secret_name(name)
    {
        return format!("{name}: {REDACTED}");
    }
    if let Some((name, _)) = arg.split_once('=')
        && !name.is_empty()
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && is_secret_name(name)
    {
        return format!("{name}={REDACTED}");
    }
    if TOKEN_PREFIXES.iter().any(|prefix| arg.starts_with(prefix)) && arg.len() > 12 {
        return REDACTED.to_owned();
    }
    arg.to_owned()
}

fn is_header_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// An address without its user, its password and the query parameters that
/// look like credentials (left out whole). Text that is no address goes as
/// [`REDACTED`] when it could hide one (`@` or `?` in it).
pub(super) fn redact_url(text: &str) -> String {
    let Ok(mut url) = reqwest::Url::parse(text) else {
        return if text.contains(['@', '?']) {
            REDACTED.to_owned()
        } else {
            text.to_owned()
        };
    };
    if !url.username().is_empty() || url.password().is_some() {
        // An address that has a user can lose it; one that cannot (no
        // host) is left out whole.
        if url.set_username("").is_err() || url.set_password(None).is_err() {
            return REDACTED.to_owned();
        }
    }
    let pairs: Vec<(String, String)> = url
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    if pairs.iter().any(|(key, _)| is_secret_name(key)) {
        let kept: Vec<&(String, String)> = pairs
            .iter()
            .filter(|(key, _)| !is_secret_name(key))
            .collect();
        if kept.is_empty() {
            url.set_query(None);
        } else {
            url.query_pairs_mut().clear().extend_pairs(kept);
        }
    }
    url.to_string()
}
