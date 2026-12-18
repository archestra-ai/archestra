//! The canonical identity of a repository: `host/owner/repo`, lowercase, from any spelling of
//! its git remote. Two people's clones of one repository share it; two repositories with the
//! same name under different owners do not.
//!
//! The backend has the same normalization in TypeScript and in SQL; the cases in
//! `canonical_repo_cases.json` hold all three to the same answers.

use serde::{Deserialize, Serialize};

/// A lowercase `host/owner/repo` (owner may span several segments, like GitLab subgroups).
/// Only `canonical_repo` makes one, and JSON gives one only in canonical form, so a value always
/// is canonical.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "String", into = "String")]
#[cfg_attr(feature = "ts", ts(as = "String"))]
pub struct CanonicalRepo(String);

impl CanonicalRepo {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl From<CanonicalRepo> for String {
    fn from(repo: CanonicalRepo) -> Self {
        repo.0
    }
}

#[derive(Debug, thiserror::Error)]
#[error("not a canonical repository: {0:?}")]
pub struct NotCanonical(String);

impl TryFrom<String> for CanonicalRepo {
    type Error = NotCanonical;

    /// Accepts `host/owner/repo` exactly as `canonical_repo` writes it, not a raw remote.
    fn try_from(value: String) -> Result<Self, Self::Error> {
        match canonical_repo(&format!("https://{value}")) {
            Some(repo) if repo.0 == value => Ok(repo),
            _ => Err(NotCanonical(value)),
        }
    }
}

/// The canonical identity of a git remote, or `None` for what names no `owner/repo` on a host:
/// a bare name, a local path, a `file://` URL.
///
/// - `https://user:token@Host:8443/Owner/Repo.git/` is `host/owner/repo`;
/// - `ssh://git@host:22/owner/repo` and `git@host:owner/repo.git` are `host/owner/repo`.
///
/// A canonical value is itself a remote of no recognized form, so this is not idempotent: keep
/// the raw remote and canonicalize that.
pub fn canonical_repo(raw: &str) -> Option<CanonicalRepo> {
    let raw = raw.trim_matches([' ', '\t', '\n', '\r']);
    if raw.chars().any(char::is_whitespace) {
        return None;
    }
    let (host, path) = match url_parts(raw) {
        Some(Url { scheme, rest }) => {
            if scheme.eq_ignore_ascii_case("file") {
                return None;
            }
            let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
            let host_port = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
            let (host, port) = host_port.split_once(':').unwrap_or((host_port, ""));
            if !port.chars().all(|c| c.is_ascii_digit()) {
                return None;
            }
            (host, path)
        }
        None => {
            // scp-like `[user@]host:path`; a `/` before the `:` makes it a local path.
            let (user_host, path) = raw.split_once(':')?;
            if user_host.contains('/') {
                return None;
            }
            let host = user_host.rsplit_once('@').map_or(user_host, |(_, h)| h);
            // `C:/src/repo` is a Windows path, not a host called `c`.
            if host.chars().count() < 2 {
                return None;
            }
            (host, path)
        }
    };
    if host.is_empty() {
        return None;
    }
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.len() < 2 || segments.iter().any(|s| *s == "." || *s == "..") {
        return None;
    }
    Some(CanonicalRepo(
        format!("{host}/{}", segments.join("/")).to_lowercase(),
    ))
}

struct Url<'a> {
    scheme: &'a str,
    rest: &'a str,
}

/// `scheme://rest`, with a scheme of `[A-Za-z][A-Za-z0-9+.-]*`.
fn url_parts(raw: &str) -> Option<Url<'_>> {
    let (scheme, rest) = raw.split_once("://")?;
    let mut chars = scheme.chars();
    let first = chars.next()?;
    let valid = first.is_ascii_alphabetic()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'));
    valid.then_some(Url { scheme, rest })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Deserialize)]
    struct Case {
        raw: String,
        expected: Option<String>,
    }

    #[test]
    fn remotes_canonicalize_as_the_shared_cases_say() {
        let cases: Vec<Case> = serde_json::from_str(include_str!("canonical_repo_cases.json"))
            .expect("the cases are JSON");
        assert!(!cases.is_empty());
        for case in cases {
            let got = canonical_repo(&case.raw).map(String::from);
            assert_eq!(got, case.expected, "raw: {:?}", case.raw);
        }
    }

    #[test]
    fn only_canonical_values_deserialize() {
        let repo = canonical_repo("git@GitHub.com:Org/Demo.git").unwrap();
        let json = serde_json::to_string(&repo).unwrap();
        assert_eq!(json, "\"github.com/org/demo\"");
        assert_eq!(serde_json::from_str::<CanonicalRepo>(&json).unwrap(), repo);
        for raw in [
            "\"git@github.com:org/demo.git\"",
            "\"GitHub.com/org/demo\"",
            "\"demo\"",
        ] {
            assert!(serde_json::from_str::<CanonicalRepo>(raw).is_err(), "{raw}");
        }
    }
}
