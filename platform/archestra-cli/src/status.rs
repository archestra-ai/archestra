//! `archestra status`: what the menu of the tray icon shows, in a
//! terminal. The deployment, each client with the parts of its setup, and
//! the local MCP bridge, each with the sign and the words of its line in
//! the menu ([`crate::tray::model::overview`]).

use std::io::IsTerminal;
use std::process::ExitCode;

use crate::connect::{Environment, SystemRunner};
use crate::contexts::{self, OsBridge};
use crate::tray::actions::Runs;
use crate::tray::model::{self, Line, Overview, Sign};
use crate::tray::snapshot::{self, Sources};

/// What a part's line says to turn it on or off, under a connected client.
const PART_HINT: &str = "Turn a part on or off: `archestra connect <app> --part <part>`, `archestra disconnect <app> --part <part>`.";

pub fn run(json: bool) -> Result<ExitCode, String> {
    let home = std::env::home_dir().ok_or("the home folder of this user is not known")?;
    let env = Environment::of_this_process(&home);
    // As the tray icon: a check of the current deployment, and each
    // connected app asked whether it is signed in.
    let current = contexts::list(&home)
        .ok()
        .and_then(|listed| listed.into_iter().find(|context| context.current));
    let check = current
        .as_ref()
        .map(|current| snapshot::check(&home, &current.base_url));
    let asked = snapshot::ask(&env, &SystemRunner);
    let state = snapshot::read(&Sources {
        env: &env,
        runner: &SystemRunner,
        bridge: &OsBridge,
        runs: &Runs::default(),
        check: check.as_ref(),
        asked: &asked,
        at_login: false,
        signs: true,
        // The terminal has no window of the upload of the sessions.
        upload: false,
    });
    let overview = model::overview(&state);
    if json {
        println!(
            "{}",
            serde_json::to_string_pretty(&overview).map_err(|error| error.to_string())?
        );
    } else {
        let colours = std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none();
        println!("{}", text(&overview, colours));
    }
    Ok(ExitCode::SUCCESS)
}

/// The overview as text: one line per line of the menu, indented as its
/// submenus are.
pub fn text(overview: &Overview, colours: bool) -> String {
    let mut out = vec![overview.product.clone()];
    if let Some(problem) = &overview.problem {
        out.push(problem.clone());
        return out.join("\n");
    }
    let lines: Vec<&Line> = [&overview.deployment, &overview.clients, &overview.bridge]
        .into_iter()
        .flatten()
        .collect();
    let width = lines
        .iter()
        .map(|line| widest(line, 0))
        .max()
        .unwrap_or_default();
    for line in lines {
        push(&mut out, line, 0, width, colours);
    }
    let has_parts = overview
        .clients
        .iter()
        .flat_map(|clients| &clients.lines)
        .any(|app| app.lines.iter().any(|step| step.part.is_some()));
    if has_parts {
        out.push(String::new());
        out.push(PART_HINT.to_owned());
    }
    out.join("\n")
}

const INDENT: usize = 4;

/// The widest label with its indent, of the line and the lines under it.
fn widest(line: &Line, depth: usize) -> usize {
    let own = depth * INDENT + label(line).chars().count();
    line.lines
        .iter()
        .map(|inner| widest(inner, depth + 1))
        .fold(own, usize::max)
}

/// The label of a line: a client with its id, as the commands take it.
fn label(line: &Line) -> String {
    match line.id {
        Some(id) => format!("{} ({id})", line.label),
        None => line.label.clone(),
    }
}

fn push(out: &mut Vec<String>, line: &Line, depth: usize, width: usize, colours: bool) {
    let indent = " ".repeat(depth * INDENT);
    let label = label(line);
    let pad = " ".repeat(width.saturating_sub(depth * INDENT + label.chars().count()) + 2);
    out.push(
        format!(
            "{indent}{} {label}{pad}{}",
            sign(line.sign, colours),
            line.state
        )
        .trim_end()
        .to_owned(),
    );
    for inner in &line.lines {
        push(out, inner, depth + 1, width, colours);
    }
}

/// The sign as a character, coloured as the picture in the menu is.
fn sign(sign: Sign, colours: bool) -> String {
    let (character, colour) = match sign {
        Sign::On => ('●', "32"),
        Sign::Off => ('○', "2"),
        Sign::Reached => ('○', "32"),
        Sign::Working => ('◐', "34"),
        Sign::Needs => ('!', "33"),
        Sign::Failed => ('✕', "31"),
        Sign::Missing => ('-', "2"),
    };
    if colours {
        format!("\x1b[{colour}m{character}\x1b[0m")
    } else {
        character.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(label: &str, state: &str, sign: Sign, lines: Vec<Line>) -> Line {
        Line {
            id: None,
            label: label.to_owned(),
            state: state.to_owned(),
            sign,
            part: None,
            lines,
        }
    }

    #[test]
    fn the_text_is_the_tree_of_the_menu_with_a_sign_before_each_line() {
        let part = |label: &str, state: &str, sign: Sign, part: &str| Line {
            part: Some(part.to_owned()),
            ..line(label, state, sign, Vec::new())
        };
        let overview = Overview {
            product: "Acme AI".to_owned(),
            deployment: Some(line("acme.example.com", "Connected", Sign::On, Vec::new())),
            clients: Some(line(
                "Clients",
                "1 connected",
                Sign::On,
                vec![
                    Line {
                        id: Some("claude-code"),
                        ..line(
                            "Claude Code",
                            "Connected",
                            Sign::On,
                            vec![
                                part("Tools", "Connected", Sign::On, "tools"),
                                part("LLM proxy", "Off", Sign::Off, "proxy"),
                                line("Sign-in to the MCP gateway", "Signed in", Sign::On, vec![]),
                            ],
                        )
                    },
                    Line {
                        id: Some("cursor"),
                        ..line("Cursor", "Not installed", Sign::Missing, Vec::new())
                    },
                ],
            )),
            bridge: Some(line("Local MCP bridge", "Stopped", Sign::Off, Vec::new())),
            problem: None,
        };
        assert_eq!(
            text(&overview, false),
            "\
Acme AI
● acme.example.com                    Connected
● Clients                             1 connected
    ● Claude Code (claude-code)       Connected
        ● Tools                       Connected
        ○ LLM proxy                   Off
        ● Sign-in to the MCP gateway  Signed in
    - Cursor (cursor)                 Not installed
○ Local MCP bridge                    Stopped

Turn a part on or off: `archestra connect <app> --part <part>`, `archestra disconnect <app> --part <part>`."
        );
        let json = serde_json::to_value(&overview).expect("json");
        assert_eq!(json["clients"]["lines"][0]["id"], "claude-code");
        assert_eq!(json["clients"]["lines"][0]["lines"][1]["part"], "proxy");
        assert_eq!(json["clients"]["lines"][0]["lines"][1]["sign"], "off");
        assert!(json.get("problem").is_none());
    }

    #[test]
    fn with_no_deployment_the_text_says_so() {
        let overview = Overview {
            product: "Archestra".to_owned(),
            deployment: None,
            clients: None,
            bridge: None,
            problem: Some(model::NO_CONTEXT.to_owned()),
        };
        assert_eq!(
            text(&overview, false),
            format!("Archestra\n{}", model::NO_CONTEXT)
        );
    }
}
