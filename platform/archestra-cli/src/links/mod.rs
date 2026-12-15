//! `archestra://` links: a page of Archestra asks the program on this
//! computer to connect an app, to disconnect one, or to add its deployment
//! and use it.
//!
//! ```text
//! archestra://connect?url=<origin>[&app=<app id>][&run=<connect run>]
//! archestra://disconnect?app=<app id>
//! archestra://context?url=<origin>
//! ```
//!
//! `run` names the click on the Connect page that made the link (a connect
//! run: 32 lowercase hexadecimal characters). The connect takes it from
//! Archestra, so that the page can follow the connect, and names it at the
//! start of the approval. It is no credential: the approval in the browser
//! stays the consent.
//!
//! The OS starts `archestra link --from-os <link>` ([`register`]). On
//! Windows the tray icon takes the link and shows the run, with no terminal
//! window; on Linux the run is in a terminal window, so the person sees
//! what `connect` and `disconnect` say. [`parse`] and [`intent`] take the
//! link apart and say what it would do, with no printing, so that the tray
//! icon asks in its own dialogs. [`commands`] is the run that the OS
//! starts. [`download`] reads the run that a downloaded program file came
//! with.

pub mod commands;
pub mod download;
pub mod register;

use crate::bridge::config::is_secure_base_url;
use crate::connect::apps::{self, App};
use crate::connect::commands::shell_word;
use crate::connect::legacy;
use crate::connect::paths::Environment;
use crate::connect::receipt;
use crate::contexts::{self, ContextError, Shown, host_of};

/// The scheme of the links.
pub const SCHEME: &str = "archestra";
/// The longest link, in characters.
const MAX_LEN: usize = 2048;

/// What a link asks for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Link {
    /// Connect the apps, or one app, to the Archestra at `base_url`.
    Connect {
        /// The origin of the deployment.
        base_url: String,
        app: Option<&'static App>,
        /// The connect run of the page's click ([`is_run_id`]).
        run: Option<String>,
    },
    /// Disconnect one app.
    Disconnect { app: &'static App },
    /// Use the deployment at `base_url` from now on; one that this computer
    /// does not know is added first.
    Context {
        /// The origin of the deployment.
        base_url: String,
    },
}

/// A connect run: 32 lowercase hexadecimal characters.
pub fn is_run_id(text: &str) -> bool {
    text.len() == 32
        && text
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

/// Why a text is not a link. Nothing changes for one.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum LinkError {
    #[error("it is longer than {MAX_LEN} characters")]
    TooLong,
    #[error("it is not an archestra:// link")]
    NotALink,
    /// A part that a link does not have: "a user part", "a fragment".
    #[error("it has {0}")]
    Extra(&'static str),
    #[error("archestra does not know the action `{0}`")]
    Action(String),
    #[error("archestra does not know `{0}` in a link")]
    Parameter(String),
    #[error("it names `{0}` twice")]
    Twice(String),
    /// "an address", "an app".
    #[error("it names no {0}")]
    Missing(&'static str),
    #[error(
        "`{0}` is not an address archestra can use. It must start with https:// (http:// works only for this computer)"
    )]
    Address(String),
    #[error("archestra does not know the app `{0}`")]
    App(String),
    #[error("its connect run is not one of a Connect page")]
    Run,
}

/// Takes a link apart. Anything but the three forms above is refused: another
/// action, another parameter, a parameter twice, a fragment, a user part, a
/// port or a path, a run that is not 32 lowercase hexadecimal characters,
/// or more than 2048 characters.
pub fn parse(text: &str) -> Result<Link, LinkError> {
    if text.chars().count() > MAX_LEN {
        return Err(LinkError::TooLong);
    }
    let url = reqwest::Url::parse(text).map_err(|_| LinkError::NotALink)?;
    if url.scheme() != SCHEME {
        return Err(LinkError::NotALink);
    }
    let action = url.host_str().ok_or(LinkError::NotALink)?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err(LinkError::Extra("a user part"));
    }
    if url.port().is_some() {
        return Err(LinkError::Extra("a port"));
    }
    if url.fragment().is_some() {
        return Err(LinkError::Extra("a fragment"));
    }
    // A browser may add a `/` after the action.
    if !matches!(url.path(), "" | "/") {
        return Err(LinkError::Extra("a path"));
    }
    let allowed: &[&str] = match action {
        "connect" => &["url", "app", "run"],
        "disconnect" => &["app"],
        "context" => &["url"],
        other => return Err(LinkError::Action(other.to_owned())),
    };
    let mut values: Vec<(String, String)> = Vec::new();
    for (name, value) in url.query_pairs() {
        if !allowed.contains(&name.as_ref()) {
            return Err(LinkError::Parameter(name.into_owned()));
        }
        if values.iter().any(|(given, _)| *given == name) {
            return Err(LinkError::Twice(name.into_owned()));
        }
        values.push((name.into_owned(), value.into_owned()));
    }
    let value = |name: &str| {
        values
            .iter()
            .find(|(given, _)| given == name)
            .map(|(_, value)| value.as_str())
    };
    let app = value("app")
        .map(|id| apps::find(id).ok_or_else(|| LinkError::App(id.to_owned())))
        .transpose()?;
    if action == "disconnect" {
        return Ok(Link::Disconnect {
            app: app.ok_or(LinkError::Missing("an app"))?,
        });
    }
    let given = value("url").ok_or(LinkError::Missing("an address"))?;
    if action == "context" {
        return Ok(Link::Context {
            base_url: origin(given)?,
        });
    }
    let run = value("run")
        .map(|run| is_run_id(run).then(|| run.to_owned()).ok_or(LinkError::Run))
        .transpose()?;
    Ok(Link::Connect {
        base_url: origin(given)?,
        app,
        run,
    })
}

/// The origin of the address in a link. It must be a whole address: the
/// page that made the link knows its own.
pub(crate) fn origin(given: &str) -> Result<String, LinkError> {
    let origin = reqwest::Url::parse(given)
        .ok()
        .filter(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
        })
        .map(|url| url.origin().ascii_serialization());
    match origin {
        Some(origin) if is_secure_base_url(&origin) => Ok(origin),
        _ => Err(LinkError::Address(given.to_owned())),
    }
}

/// What a link would do on this computer.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Intent {
    /// The address is a context: `archestra connect [<app>] --context
    /// <name>`. The approval in the browser is the person's consent.
    Connect {
        context: String,
        /// It is the current context.
        current: bool,
        app: Option<&'static App>,
        /// The connect run of the link: the connect takes it at once.
        run: Option<String>,
    },
    /// The address is no context. The first Archestra of a computer is
    /// added with no question: the person pressed the button on its page a
    /// moment ago. With another one there, the person says first if it is
    /// added, and only then is the run taken: a page cannot point this
    /// computer at an Archestra it does not know without a yes.
    Add {
        base_url: String,
        app: Option<&'static App>,
        /// This computer knows no Archestra yet.
        first: bool,
        run: Option<String>,
    },
    /// `archestra disconnect <app>`, after a yes: any page can show a link,
    /// and a disconnect needs no approval in the browser.
    Disconnect {
        app: &'static App,
        /// The context of its setup, else the host. `None`: the setup names
        /// no Archestra (an earlier version made it, or its receipt cannot
        /// be read).
        from: Option<String>,
        /// The app has a setup: with none, there is nothing to ask.
        set_up: bool,
    },
    /// `archestra context use <name>` for an address that is a context;
    /// `archestra context add <address> --use`, after a yes, for one that
    /// is none: a page can send this link, and the host is what the person
    /// checks.
    Use {
        base_url: String,
        /// The context of the address. `None`: this computer does not know
        /// the deployment yet.
        known: Option<Known>,
    },
}

/// A context that a link names.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Known {
    /// Its name, as a command takes it.
    pub name: String,
    /// What a person reads for it ([`contexts::names::shown`]).
    pub shown: String,
    /// It is the current context.
    pub current: bool,
}

/// What `link` would do on this computer. It changes nothing.
pub fn intent(env: &Environment, link: &Link) -> Result<Intent, ContextError> {
    let home = env.home();
    match link {
        Link::Connect { base_url, app, run } => {
            let contexts = contexts::load(home).ready()?;
            Ok(match contexts.by_address(base_url) {
                Some(context) => Intent::Connect {
                    context: context.name.clone(),
                    current: contexts.current.as_deref() == Some(context.id.as_str()),
                    app: *app,
                    run: run.clone(),
                },
                None => Intent::Add {
                    base_url: base_url.clone(),
                    app: *app,
                    first: contexts.contexts.is_empty(),
                    run: run.clone(),
                },
            })
        }
        Link::Disconnect { app } => {
            let (from, set_up) = match receipt::load(home, app.id) {
                Ok(Some(receipt)) => (Some(Shown::load(home).of(&receipt.base_url)), true),
                Ok(None) => (None, legacy::find(app.id, env).is_some()),
                Err(_) => (None, true),
            };
            Ok(Intent::Disconnect { app, from, set_up })
        }
        Link::Context { base_url } => {
            let contexts = contexts::load(home).ready()?;
            let known = contexts.by_address(base_url).map(|context| Known {
                name: context.name.clone(),
                shown: contexts::names::shown(&context.name, &context.base_url),
                current: contexts.current.as_deref() == Some(context.id.as_str()),
            });
            Ok(Intent::Use {
                base_url: base_url.clone(),
                known,
            })
        }
    }
}

impl Intent {
    /// The yes-or-no question before the run. `None`: nothing to ask.
    /// `product`: the name of the product on this computer, that of the
    /// current context: the deployment of the link has not said its own
    /// yet.
    pub fn question(&self, product: &str) -> Option<String> {
        match self {
            Self::Connect { .. } | Self::Add { first: true, .. } => None,
            Self::Add { base_url, .. } => Some(format!(
                "A page asks to connect this computer to the {product} at `{}`. Add it?",
                host_of(base_url)
            )),
            Self::Disconnect { set_up: false, .. } => None,
            Self::Disconnect {
                app,
                from: Some(from),
                ..
            } => Some(format!("Disconnect `{}` from `{from}`?", app.label)),
            Self::Disconnect {
                app, from: None, ..
            } => Some(format!("Disconnect `{}` from {product}?", app.label)),
            Self::Use { known: Some(_), .. } => None,
            Self::Use {
                base_url,
                known: None,
            } => Some(format!(
                "Add the {product} deployment `{}`?",
                host_of(base_url)
            )),
        }
    }

    /// With no person at the terminal: why the link is not followed, with
    /// what to do by hand. `None`: it needs no person.
    pub fn without_a_person(&self) -> Option<String> {
        match self {
            // The run names the app: no checklist.
            Self::Connect {
                context,
                current,
                app: None,
                run: None,
            } => {
                let command = if *current {
                    "archestra connect".to_owned()
                } else {
                    format!("archestra connect --context {}", shell_word(context))
                };
                Some(format!(
                    "archestra asks which apps to connect, and no person is at this terminal. Run `{command}` in a terminal."
                ))
            }
            Self::Connect { .. }
            | Self::Add { first: true, .. }
            | Self::Disconnect { set_up: false, .. }
            | Self::Use { known: Some(_), .. } => None,
            // No command here either: it would carry the address.
            Self::Use {
                base_url,
                known: None,
                ..
            } => Some(format!(
                "archestra asks before it adds the deployment `{}`, and no person is at this terminal. Download its profile on its Connect page (\"Download profile\"), then run `archestra context add <the file>`.",
                host_of(base_url)
            )),
            // No command here: one that follows the link would carry the
            // address, and no shown command does.
            Self::Add { base_url, .. } => Some(format!(
                "archestra asks before it adds the Archestra at `{}`, and no person is at this terminal. Press Connect on the Connect page of that Archestra again.",
                host_of(base_url)
            )),
            Self::Disconnect { app, .. } => Some(format!(
                "archestra asks before it disconnects {}, and no person is at this terminal. Run `archestra disconnect {}` in a terminal.",
                app.label, app.id
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claude() -> &'static App {
        apps::find("claude-code").expect("claude-code")
    }

    #[test]
    fn both_actions_are_links() {
        assert_eq!(
            parse("archestra://connect?url=https%3A%2F%2Facme.example.com&app=claude-code"),
            Ok(Link::Connect {
                base_url: "https://acme.example.com".to_owned(),
                app: Some(claude()),
                run: None,
            })
        );
        // The link of the Connect page's button, with its run.
        assert_eq!(
            parse(&format!(
                "archestra://connect?url=https%3A%2F%2Facme.example.com&app=claude-code&run={RUN}"
            )),
            Ok(Link::Connect {
                base_url: "https://acme.example.com".to_owned(),
                app: Some(claude()),
                run: Some(RUN.to_owned()),
            })
        );
        assert_eq!(
            parse(&format!(
                "archestra://connect?run={RUN}&url=https://acme.example.com"
            )),
            Ok(Link::Connect {
                base_url: "https://acme.example.com".to_owned(),
                app: None,
                run: Some(RUN.to_owned()),
            })
        );
        // Encoded or not, with a port, a page of it, and a `/` after the
        // action: the origin.
        for link in [
            "archestra://connect?url=http%3A%2F%2Flocalhost%3A3000",
            "archestra://connect/?url=http://localhost:3000/connection",
            "ARCHESTRA://connect?url=http%3A%2F%2FLocalhost%3A3000%2F",
        ] {
            assert_eq!(
                parse(link),
                Ok(Link::Connect {
                    base_url: "http://localhost:3000".to_owned(),
                    app: None,
                    run: None,
                }),
                "{link}"
            );
        }
        assert_eq!(
            parse("archestra://disconnect?app=claude-code"),
            Ok(Link::Disconnect { app: claude() })
        );
    }

    #[test]
    fn anything_else_is_refused() {
        let long = format!(
            "archestra://connect?url=https%3A%2F%2Fa.example.com&app={}",
            "a".repeat(2048)
        );
        for (text, error) in [
            (long.as_str(), LinkError::TooLong),
            ("https://acme.example.com", LinkError::NotALink),
            (
                "archestra:connect?url=https://a.example.com",
                LinkError::NotALink,
            ),
            ("not a link", LinkError::NotALink),
            (
                "archestra://open?url=https://a.example.com",
                LinkError::Action("open".to_owned()),
            ),
            (
                "archestra://connect?url=https://a.example.com&then=x",
                LinkError::Parameter("then".to_owned()),
            ),
            (
                "archestra://disconnect?app=claude-code&url=https://a.example.com",
                LinkError::Parameter("url".to_owned()),
            ),
            (
                "archestra://connect?url=https://a.example.com&url=https://b.example.com",
                LinkError::Twice("url".to_owned()),
            ),
            (
                "archestra://connect?url=https://a.example.com#x",
                LinkError::Extra("a fragment"),
            ),
            (
                "archestra://someone@connect?url=https://a.example.com",
                LinkError::Extra("a user part"),
            ),
            (
                "archestra://connect:80?url=https://a.example.com",
                LinkError::Extra("a port"),
            ),
            (
                "archestra://connect/now?url=https://a.example.com",
                LinkError::Extra("a path"),
            ),
            (
                "archestra://connect?app=claude-code",
                LinkError::Missing("an address"),
            ),
            ("archestra://disconnect", LinkError::Missing("an app")),
            (
                "archestra://connect?url=http%3A%2F%2Fa.example.com",
                LinkError::Address("http://a.example.com".to_owned()),
            ),
            (
                "archestra://connect?url=a.example.com",
                LinkError::Address("a.example.com".to_owned()),
            ),
            (
                "archestra://connect?url=https%3A%2F%2Fme%40a.example.com",
                LinkError::Address("https://me@a.example.com".to_owned()),
            ),
            (
                "archestra://connect?url=https://a.example.com&app=emacs",
                LinkError::App("emacs".to_owned()),
            ),
        ] {
            assert_eq!(parse(text), Err(error), "{text}");
        }
        // A run: 32 lowercase hexadecimal characters, once, and only in a
        // connect.
        let upper = RUN.to_uppercase();
        let short = &RUN[..31];
        let long = format!("{RUN}0");
        let not_hex = format!("{}g", &RUN[..31]);
        for run in [upper.as_str(), short, &long, &not_hex, "", "%20"] {
            let text = format!("archestra://connect?url=https://a.example.com&run={run}");
            assert_eq!(parse(&text), Err(LinkError::Run), "{text}");
        }
        for (text, error) in [
            (
                format!("archestra://connect?url=https://a.example.com&run={RUN}&run={RUN}"),
                LinkError::Twice("run".to_owned()),
            ),
            (
                format!("archestra://disconnect?app=claude-code&run={RUN}"),
                LinkError::Parameter("run".to_owned()),
            ),
        ] {
            assert_eq!(parse(&text), Err(error), "{text}");
        }
        assert!(is_run_id(RUN));
        assert!(!is_run_id(&upper));
    }

    const RUN: &str = "0123456789abcdef0123456789abcdef";

    #[test]
    fn a_link_names_a_deployment_to_use() {
        for link in [
            "archestra://context?url=https%3A%2F%2Facme.example.com",
            "archestra://context/?url=https://acme.example.com/connection",
        ] {
            assert_eq!(
                parse(link),
                Ok(Link::Context {
                    base_url: "https://acme.example.com".to_owned(),
                }),
                "{link}"
            );
        }
        // An address, and nothing else.
        assert_eq!(
            parse("archestra://context"),
            Err(LinkError::Missing("an address"))
        );
        assert_eq!(
            parse("archestra://context?url=https://acme.example.com&app=claude-code"),
            Err(LinkError::Parameter("app".to_owned()))
        );
        assert_eq!(
            parse(&format!(
                "archestra://context?url=https://acme.example.com&run={RUN}"
            )),
            Err(LinkError::Parameter("run".to_owned()))
        );
        assert_eq!(
            parse("archestra://context?name=acme"),
            Err(LinkError::Parameter("name".to_owned()))
        );
    }

    #[test]
    fn a_context_link_asks_only_before_it_adds_a_deployment() {
        let home = tempfile::tempdir().expect("home");
        let env = Environment::new(home.path());
        let of = |address: &str| {
            let link = parse(&format!("archestra://context?url={address}")).expect("link");
            intent(&env, &link).expect("intent")
        };
        // Not known, also as the first one: a page sent the link.
        let unknown = of("https://new.example.com");
        assert_eq!(
            unknown,
            Intent::Use {
                base_url: "https://new.example.com".to_owned(),
                known: None,
            }
        );
        assert_eq!(
            unknown.question("Acme AI").as_deref(),
            Some("Add the Acme AI deployment `new.example.com`?")
        );
        assert_eq!(
            unknown.without_a_person().as_deref(),
            Some(
                "archestra asks before it adds the deployment `new.example.com`, and no person is at this terminal. Download its profile on its Connect page (\"Download profile\"), then run `archestra context add <the file>`."
            )
        );

        let mut contexts = contexts::Contexts::empty();
        let current = contexts.add("https://acme.example.com", None);
        contexts.add("http://127.0.0.1:3611", Some("My company"));
        contexts.current = Some(current);
        contexts::save(home.path(), &contexts).expect("save");
        // Known: no question, with or without a person.
        let in_use = of("https://acme.example.com");
        assert_eq!(
            in_use,
            Intent::Use {
                base_url: "https://acme.example.com".to_owned(),
                known: Some(Known {
                    name: "acme.example.com".to_owned(),
                    shown: "acme.example.com".to_owned(),
                    current: true,
                }),
            }
        );
        let other = of("http://127.0.0.1:3611");
        assert_eq!(
            other,
            Intent::Use {
                base_url: "http://127.0.0.1:3611".to_owned(),
                known: Some(Known {
                    name: "My company".to_owned(),
                    shown: "My company".to_owned(),
                    current: false,
                }),
            }
        );
        for known in [in_use, other] {
            assert_eq!(known.question("Acme AI"), None);
            assert_eq!(known.without_a_person(), None);
        }
    }

    #[test]
    fn what_a_link_would_do_on_this_computer() {
        let home = tempfile::tempdir().expect("home");
        let env = Environment::new(home.path());
        let link = parse("archestra://connect?url=https://acme.example.com&app=claude-code")
            .expect("link");
        let intent_of = |link: &Link| intent(&env, link).expect("intent");

        // The first Archestra of this computer: added with no question,
        // also with no person there.
        let add = intent_of(&link);
        assert!(matches!(add, Intent::Add { first: true, .. }));
        assert_eq!(add.question("Archestra"), None);
        assert_eq!(add.without_a_person(), None);

        // A context that is not the current one: connect with it.
        let mut contexts = contexts::Contexts::empty();
        let current = contexts.add("https://other.example.com", Some("other"));
        contexts.add("https://acme.example.com", Some("acme"));
        contexts.current = Some(current);
        contexts::save(home.path(), &contexts).expect("save");
        let connect = intent_of(&link);
        assert_eq!(
            connect,
            Intent::Connect {
                context: "acme".to_owned(),
                current: false,
                app: Some(claude()),
                run: None,
            }
        );
        assert_eq!(connect.question("Archestra"), None);
        assert_eq!(connect.without_a_person(), None);
        // Another address while the computer knows one: the one question
        // of a connect.
        let another = intent_of(
            &parse("archestra://connect?url=https%3A%2F%2Fnew.example.com").expect("link"),
        );
        assert_eq!(
            another,
            Intent::Add {
                base_url: "https://new.example.com".to_owned(),
                app: None,
                first: false,
                run: None,
            }
        );
        assert_eq!(
            another.question("Archestra").as_deref(),
            Some(
                "A page asks to connect this computer to the Archestra at `new.example.com`. Add it?"
            )
        );
        assert!(
            another
                .without_a_person()
                .expect("refused")
                .ends_with("Press Connect on the Connect page of that Archestra again.")
        );
        let checklist = intent_of(&Link::Connect {
            base_url: "https://acme.example.com".to_owned(),
            app: None,
            run: None,
        });
        assert!(
            checklist
                .without_a_person()
                .expect("refused")
                .ends_with("Run `archestra connect --context acme` in a terminal.")
        );
        // A run names the app: no checklist, so no person is needed.
        let of_a_run = intent_of(&Link::Connect {
            base_url: "https://acme.example.com".to_owned(),
            app: None,
            run: Some(RUN.to_owned()),
        });
        assert_eq!(
            of_a_run,
            Intent::Connect {
                context: "acme".to_owned(),
                current: false,
                app: None,
                run: Some(RUN.to_owned()),
            }
        );
        assert_eq!(of_a_run.without_a_person(), None);

        // A disconnect of an app with no setup: nothing to ask.
        let disconnect = intent_of(&Link::Disconnect { app: claude() });
        assert_eq!(
            disconnect,
            Intent::Disconnect {
                app: claude(),
                from: None,
                set_up: false,
            }
        );
        assert_eq!(disconnect.question("Archestra"), None);
        let set_up = Intent::Disconnect {
            app: claude(),
            from: Some("acme".to_owned()),
            set_up: true,
        };
        assert_eq!(
            set_up.question("Archestra").as_deref(),
            Some("Disconnect `Claude Code` from `acme`?")
        );
        assert_eq!(
            set_up.without_a_person().as_deref(),
            Some(
                "archestra asks before it disconnects Claude Code, and no person is at this terminal. Run `archestra disconnect claude-code` in a terminal."
            )
        );
    }
}
