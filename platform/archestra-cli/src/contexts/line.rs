//! The release line of this program, and the deployments it switches to.
//!
//! A deployment says its release version in its manifest (`platformVersion`:
//! `1.6.0`, `1.6.0-rc.1`), and the version of the program that it serves.
//! The program has its own version, and no release version of its own: it
//! belongs to the line of the newest deployment that served this very
//! program version. `contexts.json` keeps that (`servedBy`).
//!
//! The program switches to a deployment of its own line or of an older
//! one: a program of 1.5 switches to 1.5.3, 1.5.9-rc.2, 1.4.0 and 1.3.0,
//! and not to 1.6.0 or 1.6.0-rc.1. A deployment that serves this very
//! program version is of the program's line by that.
//!
//! Nothing is refused where the answer is not known: a deployment from
//! before the field, a build that is no release, and a program that no
//! deployment it met has served.

use std::fmt;

use super::Contexts;
use super::store::ServedBy;
use crate::connect::manifest::Manifest;
use crate::connect::plan::PROGRAM_VERSION;

/// `major.minor` of a release version.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Line {
    major: u64,
    minor: u64,
}

impl Line {
    /// The line of `major.minor.patch`, with or without a `v` before it and
    /// a pre-release or a build after it. Another text has no line.
    pub fn of(version: &str) -> Option<Self> {
        let text = version.trim();
        let text = text.strip_prefix('v').unwrap_or(text);
        let mut parts = text.splitn(3, '.');
        let number = |part: Option<&str>| {
            part.filter(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))?
                .parse::<u64>()
                .ok()
        };
        let line = Self {
            major: number(parts.next())?,
            minor: number(parts.next())?,
        };
        let rest = parts.next()?;
        let patch = rest.bytes().take_while(u8::is_ascii_digit).count();
        let after = rest[patch..].chars().next();
        (patch > 0 && matches!(after, None | Some('-' | '+'))).then_some(line)
    }
}

impl fmt::Display for Line {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}", self.major, self.minor)
    }
}

/// A deployment of a newer line than this program's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Newer {
    /// The release version of the deployment, as it says it.
    pub theirs: String,
    /// The line of this program.
    pub own: Line,
}

/// The line of this program: of the newest deployment that served this
/// very program version. `None`: no deployment that it met has.
pub fn own(contexts: &Contexts) -> Option<Line> {
    own_of(contexts, PROGRAM_VERSION)
}

/// What the manifest of a deployment says of this program: a deployment
/// that serves this very program version makes its line the program's,
/// when it is a newer one. `true`: the contexts changed, and are to be
/// written.
pub fn note(contexts: &mut Contexts, manifest: &Manifest) -> bool {
    note_of(contexts, manifest, PROGRAM_VERSION)
}

/// Whether this program switches to a deployment of the release version
/// `theirs`.
pub fn check(contexts: &Contexts, theirs: Option<&str>) -> Result<(), Newer> {
    check_of(contexts, theirs, PROGRAM_VERSION)
}

/// [`note`], then [`check`] for the deployment of the manifest.
pub fn admit(contexts: &mut Contexts, manifest: &Manifest) -> Result<(), Newer> {
    note(contexts, manifest);
    check(contexts, manifest.platform_version.as_deref())
}

/// What a command says of a deployment that it does not switch to. `name`:
/// how the person names it; `update`: the option of `archestra update`
/// that names it (`--context staging`).
pub fn refusal(name: &str, update: &str, newer: &Newer) -> String {
    let Newer { theirs, own } = newer;
    format!(
        "`{name}` runs version {theirs}. This archestra is of version {own}: it switches to deployments of version {own} and older. Run `archestra update {update}` to get the program of `{name}`, then try again. Nothing was changed."
    )
}

fn own_of(contexts: &Contexts, program: &str) -> Option<Line> {
    contexts
        .served_by
        .as_ref()
        .filter(|served| served.program_version == program)
        .and_then(|served| Line::of(&served.platform_version))
}

fn note_of(contexts: &mut Contexts, manifest: &Manifest, program: &str) -> bool {
    if manifest.program_version.as_deref() != Some(program) {
        return false;
    }
    let Some(theirs) = manifest.platform_version.as_deref() else {
        return false;
    };
    let Some(line) = Line::of(theirs) else {
        return false;
    };
    if own_of(contexts, program).is_some_and(|own| own >= line) {
        return false;
    }
    contexts.served_by = Some(ServedBy {
        program_version: program.to_owned(),
        platform_version: theirs.to_owned(),
    });
    true
}

fn check_of(contexts: &Contexts, theirs: Option<&str>, program: &str) -> Result<(), Newer> {
    let (Some(theirs), Some(own)) = (theirs, own_of(contexts, program)) else {
        return Ok(());
    };
    match Line::of(theirs) {
        Some(line) if line > own => Err(Newer {
            theirs: theirs.to_owned(),
            own,
        }),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn manifest(platform: Option<&str>, program: Option<&str>) -> Manifest {
        serde_json::from_value(json!({
            "format": 1, "appName": "Acme AI", "minProgramVersion": "0.2.0",
            "platformVersion": platform, "programVersion": program,
        }))
        .expect("a manifest")
    }

    /// A program of the line `platform`, version 0.2.0.
    fn program_of(platform: &str) -> Contexts {
        let mut contexts = Contexts::empty();
        assert!(note_of(
            &mut contexts,
            &manifest(Some(platform), Some("0.2.0")),
            "0.2.0"
        ));
        contexts
    }

    #[test]
    fn a_release_version_has_a_line() {
        let line = |text| Line::of(text).map(|line| line.to_string());
        for (version, expected) in [
            ("1.5.0", Some("1.5")),
            ("1.5.999-rc55", Some("1.5")),
            ("1.6.0-rc.1", Some("1.6")),
            ("v1.6.2", Some("1.6")),
            ("12.34.5+build.7", Some("12.34")),
            (" 1.4.0 ", Some("1.4")),
            // No release version: a commit, a part of a version, a word.
            ("0c1f3a9d2b7e", None),
            ("1.5", None),
            ("1.5.", None),
            ("1.5.x", None),
            ("1.5.0rc1", None),
            ("1.-5.0", None),
            ("", None),
        ] {
            assert_eq!(line(version), expected.map(str::to_owned), "{version:?}");
        }
        assert!(Line::of("1.10.0") > Line::of("1.9.7"));
        assert!(Line::of("2.0.0") > Line::of("1.99.0"));
    }

    /// The words of the rule: a program of 1.5 switches to every 1.5, to
    /// 1.4 and to 1.3, and not to 1.6.
    #[test]
    fn a_program_switches_to_its_own_line_and_to_older_ones() {
        let contexts = program_of("1.5.2");
        for allowed in ["1.5.0", "1.5.999-rc55", "1.5.2", "1.4.0", "1.3.0", "0.9.9"] {
            assert_eq!(
                check_of(&contexts, Some(allowed), "0.2.0"),
                Ok(()),
                "{allowed}"
            );
        }
        for refused in ["1.6.0", "1.6.0-rc1", "1.6.0-rc.1", "2.0.0"] {
            let newer = check_of(&contexts, Some(refused), "0.2.0").expect_err(refused);
            assert_eq!(
                (newer.theirs.as_str(), newer.own.to_string().as_str()),
                (refused, "1.5")
            );
        }
    }

    /// Where the answer is not known, nothing is refused.
    #[test]
    fn what_is_not_known_refuses_nothing() {
        let contexts = program_of("1.5.2");
        // A deployment from before the field, and a build that is no release.
        assert_eq!(check_of(&contexts, None, "0.2.0"), Ok(()));
        assert_eq!(check_of(&contexts, Some("0c1f3a9d2b7e"), "0.2.0"), Ok(()));
        // A program that no deployment it met has served.
        assert_eq!(check_of(&Contexts::empty(), Some("9.0.0"), "0.2.0"), Ok(()));
        // The record is of another program version: an update replaced it.
        assert_eq!(check_of(&contexts, Some("1.6.0"), "0.3.0"), Ok(()));
    }

    /// A deployment that serves this very program version makes its line
    /// the program's; an older one, and one that serves another program,
    /// change nothing.
    #[test]
    fn a_deployment_that_serves_the_program_gives_it_its_line() {
        let mut contexts = program_of("1.5.2");
        assert!(!note_of(
            &mut contexts,
            &manifest(Some("1.4.9"), Some("0.2.0")),
            "0.2.0"
        ));
        assert!(!note_of(
            &mut contexts,
            &manifest(Some("1.5.7"), Some("0.2.0")),
            "0.2.0"
        ));
        assert!(!note_of(
            &mut contexts,
            &manifest(Some("1.6.0"), Some("0.3.0")),
            "0.2.0"
        ));
        assert!(!note_of(
            &mut contexts,
            &manifest(None, Some("0.2.0")),
            "0.2.0"
        ));
        assert!(!note_of(
            &mut contexts,
            &manifest(Some("main"), Some("0.2.0")),
            "0.2.0"
        ));
        assert_eq!(
            own_of(&contexts, "0.2.0").map(|line| line.to_string()),
            Some("1.5".to_owned())
        );
        assert!(check_of(&contexts, Some("1.6.0"), "0.2.0").is_err());

        // A deployment of 1.6 that still serves the program of 1.5.
        assert!(note_of(
            &mut contexts,
            &manifest(Some("1.6.0-rc.1"), Some("0.2.0")),
            "0.2.0"
        ));
        assert_eq!(check_of(&contexts, Some("1.6.3"), "0.2.0"), Ok(()));
        assert!(check_of(&contexts, Some("1.7.0"), "0.2.0").is_err());

        // A newer program starts with no line, and takes the one of the
        // deployment that serves it.
        assert_eq!(own_of(&contexts, "0.3.0"), None);
        assert!(note_of(
            &mut contexts,
            &manifest(Some("1.4.0"), Some("0.3.0")),
            "0.3.0"
        ));
        assert_eq!(
            own_of(&contexts, "0.3.0").map(|line| line.to_string()),
            Some("1.4".to_owned())
        );
    }

    #[test]
    fn the_refusal_says_what_to_do() {
        let newer = check_of(&program_of("1.5.2"), Some("1.6.0-rc.1"), "0.2.0").expect_err("newer");
        assert_eq!(
            refusal("staging", "--context staging", &newer),
            "`staging` runs version 1.6.0-rc.1. This archestra is of version 1.5: it switches to deployments of version 1.5 and older. Run `archestra update --context staging` to get the program of `staging`, then try again. Nothing was changed."
        );
    }
}
