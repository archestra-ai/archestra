//! Command claims: `pnpm` and `cargo` invocations a draft states or rests on, resolved against
//! the checkout's package manifests. Resolution only ever turns a claim down on positive
//! absence (a script no selected package has); anything it cannot read is `Unknown`, and the
//! sink falls back to its lexical lookup.
//!
//! The directory a command runs from is not known: a rule file under `platform/` says "run from
//! `platform/`", a skill may say the same in prose. So a command without `--dir` may run in any
//! package, and `--dir D` names a package at `D` or at any `<folder>/D`.

use std::collections::BTreeSet;

use crate::sink::{Checkout, Package, RepoPath};

/// What a command claim comes to in this checkout.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Resolution {
    Resolved,
    Missing { reason: String },
    Unknown,
}

/// pnpm's own commands and their aliases: they run whatever the manifests say. `test`, `t`,
/// `tst` and `start` are left out, as they run the package's script of that name.
const PNPM_BUILTINS: &[&str] = &[
    "add",
    "approve-builds",
    "audit",
    "bin",
    "c",
    "cache",
    "cat-file",
    "cat-index",
    "config",
    "create",
    "dedupe",
    "deploy",
    "dlx",
    "doctor",
    "env",
    "exec",
    "fetch",
    "find-hash",
    "get",
    "help",
    "i",
    "ignored-builds",
    "import",
    "init",
    "install",
    "install-test",
    "it",
    "la",
    "licenses",
    "link",
    "list",
    "ll",
    "ln",
    "ls",
    "outdated",
    "pack",
    "patch",
    "patch-commit",
    "patch-remove",
    "prune",
    "publish",
    "rb",
    "rebuild",
    "remove",
    "rm",
    "root",
    "self-update",
    "server",
    "set",
    "setup",
    "store",
    "un",
    "uninstall",
    "unlink",
    "up",
    "update",
    "upgrade",
    "why",
];

/// cargo's own subcommands and the rustup components every toolchain ships (`clippy`, `fmt`).
/// Any other subcommand may be an installed plugin (`cargo nextest`): never a positive absence.
const CARGO_BUILTINS: &[&str] = &[
    "add",
    "b",
    "bench",
    "build",
    "c",
    "check",
    "clean",
    "clippy",
    "config",
    "d",
    "doc",
    "fetch",
    "fix",
    "fmt",
    "generate-lockfile",
    "help",
    "info",
    "init",
    "install",
    "locate-project",
    "login",
    "logout",
    "metadata",
    "new",
    "owner",
    "package",
    "pkgid",
    "publish",
    "r",
    "remove",
    "report",
    "run",
    "rustc",
    "rustdoc",
    "search",
    "t",
    "test",
    "tree",
    "uninstall",
    "update",
    "vendor",
    "verify-project",
    "version",
    "yank",
];

/// pnpm options that take no value and do not change which package runs.
const PNPM_PLAIN_FLAGS: &[&str] = &["--silent", "-s", "--parallel", "--stream", "--sequential"];

/// Characters that make a word a placeholder or a pattern, not a name: `<pkg>`, `$DIR`, globs.
const NOT_A_NAME: &[char] = &['<', '>', '$', '*', '{', '}', '[', ']', '?', '!', '^', '|'];

/// The `pnpm`/`cargo` commands a text states: inline code spans, lines of fenced code, and
/// plain lines that are a command as a whole (`pnpm --dir backend lint`, not "pnpm is the
/// package manager"). Chains (`cd platform && pnpm lint`) give each of their commands.
pub(crate) fn commands_in(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut fenced = false;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
            fenced = !fenced;
            continue;
        }
        if fenced {
            let shell = trimmed.strip_prefix("$ ").unwrap_or(trimmed);
            out.extend(chained(shell));
            continue;
        }
        // Odd pieces between backticks are code spans.
        out.extend(trimmed.split('`').skip(1).step_by(2).flat_map(chained));
        let plain = strip_list_marker(trimmed);
        if !plain.contains('`') && whole_command(plain) {
            out.push(plain.to_owned());
        }
    }
    out
}

/// A Command or Script grounding value: a command, or a bare script name (`check:layers`),
/// which some package having it resolves.
pub(crate) fn resolve_grounding(value: &str, script_kind: bool, checkout: &Checkout) -> Resolution {
    match (is_command(value), script_kind) {
        (true, _) => resolve(value, checkout),
        (false, true)
            if checkout
                .packages
                .values()
                .any(|p| p.scripts.contains(value)) =>
        {
            Resolution::Resolved
        }
        (false, _) => Resolution::Unknown,
    }
}

/// Resolve one command against the checkout's manifests.
pub(crate) fn resolve(command: &str, checkout: &Checkout) -> Resolution {
    let words: Vec<&str> = command
        .split_whitespace()
        .map(|w| w.trim_matches(['"', '\'']))
        .collect();
    match words.split_first() {
        Some((&"pnpm", rest)) => resolve_pnpm(rest, checkout),
        Some((&"cargo", rest)) => resolve_cargo(rest, checkout),
        _ => Resolution::Unknown,
    }
}

fn resolve_cargo(words: &[&str], checkout: &Checkout) -> Resolution {
    let rust = checkout.files.iter().any(|f| f.file_name() == "Cargo.toml");
    let sub = words.iter().find(|w| !w.starts_with('+'));
    match sub {
        Some(sub) if rust && CARGO_BUILTINS.contains(sub) => Resolution::Resolved,
        _ => Resolution::Unknown,
    }
}

/// Which packages a pnpm command may run in.
enum Select<'a> {
    Any,
    Dir(&'a str),
    Filters(Vec<&'a str>),
}

fn resolve_pnpm(words: &[&str], checkout: &Checkout) -> Resolution {
    if checkout.packages.is_empty() {
        return Resolution::Unknown;
    }
    let mut select = Select::Any;
    let mut filters = Vec::new();
    let mut explicit_run = false;
    let mut recursive = false;
    let mut words = words.iter().copied();
    let script = loop {
        let Some(word) = words.next() else {
            return Resolution::Unknown;
        };
        match word {
            "--dir" | "-C" => match words.next() {
                Some(dir) => select = Select::Dir(dir),
                None => return Resolution::Unknown,
            },
            "--filter" | "-F" => match words.next() {
                Some(filter) => filters.push(filter),
                None => return Resolution::Unknown,
            },
            "-r" | "--recursive" => recursive = true,
            // The workspace root may be any package's folder, as with no selection.
            "-w" | "--workspace-root" => {}
            "run" | "run-script" if !explicit_run => explicit_run = true,
            w if PNPM_PLAIN_FLAGS.contains(&w) => {}
            w => match (w.strip_prefix("--dir="), w.strip_prefix("--filter=")) {
                (Some(dir), _) => select = Select::Dir(dir),
                (_, Some(filter)) => filters.push(filter),
                // An option this does not know may take a value: no word after it is sure to
                // be the script.
                _ if w.starts_with('-') => return Resolution::Unknown,
                _ => break w,
            },
        }
    };
    let script = script.trim_end_matches(['.', ',', ';', ':', ')']);
    if script.is_empty() || script.contains(NOT_A_NAME) {
        return Resolution::Unknown;
    }
    if !explicit_run && PNPM_BUILTINS.contains(&script) {
        return Resolution::Resolved;
    }
    let script = match (explicit_run, script) {
        (false, "t" | "tst") => "test",
        (_, s) => s,
    };
    select = match (filters.is_empty(), recursive) {
        (false, _) => Select::Filters(filters),
        (true, true) => Select::Any,
        (true, false) => select,
    };
    let Some(candidates) = candidates(&select, checkout) else {
        return Resolution::Unknown;
    };
    // `pnpm <name>` runs a binary of node_modules/.bin when no script has the name, and binaries
    // are not indexed; a name with `:` is never one.
    let maybe_binary = !explicit_run && !script.contains(':');
    match (
        candidates.iter().any(|(_, p)| p.scripts.contains(script)),
        maybe_binary,
    ) {
        (true, _) => Resolution::Resolved,
        (false, true) => Resolution::Unknown,
        (false, false) => Resolution::Missing {
            reason: missing_reason(script, &candidates),
        },
    }
}

/// The packages a selection may run in; `None` when it names none this checkout indexes, or
/// cannot be read (globs, dependency selectors, paths leaving the repo).
fn candidates<'a>(
    select: &Select,
    checkout: &'a Checkout,
) -> Option<Vec<(&'a RepoPath, &'a Package)>> {
    let all = checkout.packages.iter();
    let found: Vec<_> = match select {
        Select::Any => all.collect(),
        Select::Dir(dir) => {
            let dir = dir.strip_prefix("./").unwrap_or(dir).trim_end_matches('/');
            if dir.starts_with('/') || dir.split('/').any(|s| s == "..") || dir.contains(NOT_A_NAME)
            {
                return None;
            }
            let dir = if dir == "." { "" } else { dir };
            let exact: Vec<_> = all.clone().filter(|(m, _)| package_dir(m) == dir).collect();
            match exact.is_empty() {
                false => exact,
                true if dir.is_empty() => return None,
                true => all
                    .filter(|(m, _)| package_dir(m).ends_with(&format!("/{dir}")))
                    .collect(),
            }
        }
        Select::Filters(filters) => {
            let mut found = Vec::new();
            for f in filters {
                // Paths, globs and dependency selectors (`...`, `^`, `!`, `{}`, `[]`) select
                // more than a name says.
                if f.starts_with('.') || f.contains("...") || f.contains(NOT_A_NAME) {
                    return None;
                }
                let named: Vec<_> = all
                    .clone()
                    .filter(|(_, p)| p.name.as_deref() == Some(*f))
                    .collect();
                if named.is_empty() {
                    return None;
                }
                found.extend(named);
            }
            found
        }
    };
    (!found.is_empty()).then_some(found)
}

fn missing_reason(script: &str, candidates: &[(&RepoPath, &Package)]) -> String {
    const SHOWN: usize = 3;
    let manifests: BTreeSet<&str> = candidates.iter().map(|(m, _)| m.as_str()).collect();
    let mut listed: Vec<&str> = manifests.iter().copied().take(SHOWN).collect();
    let more = manifests.len().saturating_sub(SHOWN);
    if more > 0 {
        listed.push("...");
    }
    format!("no script {script:?} in {}", listed.join(", "))
}

/// The folder of a `package.json`: "" for the repository root.
fn package_dir(manifest: &RepoPath) -> &str {
    manifest
        .as_str()
        .rsplit_once('/')
        .map_or("", |(dir, _)| dir)
}

fn is_command(text: &str) -> bool {
    matches!(text.split_whitespace().next(), Some("pnpm" | "cargo"))
}

/// The commands of a shell line: each part of a `&&`, `||` or `;` chain that is one.
fn chained(line: &str) -> Vec<String> {
    line.split("&&")
        .flat_map(|s| s.split("||"))
        .flat_map(|s| s.split(';'))
        .map(str::trim)
        .filter(|s| is_command(s))
        .map(str::to_owned)
        .collect()
}

/// A prose line that is a command as a whole: after the command's first plain word, every
/// word is an option or reads as a path or a value (`/`, `.`, `:`, `=`), not as prose.
fn whole_command(line: &str) -> bool {
    if !is_command(line) {
        return false;
    }
    let mut words = line.split_whitespace().skip(1);
    let mut seen_name = false;
    for w in words.by_ref() {
        let option = w.starts_with('-');
        match (seen_name, option) {
            (false, true) => {}
            (false, false) => seen_name = true,
            (true, _) if option || w.contains(['/', '.', ':', '=']) => {}
            (true, _) => return false,
        }
    }
    seen_name
}

/// A line without its list or quote marker: `- `, `* `, `+ `, `> `, `1. `, `1) `.
pub(crate) fn strip_list_marker(line: &str) -> &str {
    let mut rest = line.trim_start();
    loop {
        let next = ["- ", "* ", "+ ", "> "]
            .iter()
            .find_map(|m| rest.strip_prefix(m))
            .or_else(|| {
                let digits =
                    rest.len() - rest.trim_start_matches(|c: char| c.is_ascii_digit()).len();
                (digits > 0)
                    .then(|| {
                        rest[digits..]
                            .strip_prefix(". ")
                            .or(rest[digits..].strip_prefix(") "))
                    })
                    .flatten()
            });
        match next {
            Some(r) => rest = r.trim_start(),
            None => return rest,
        }
    }
}
