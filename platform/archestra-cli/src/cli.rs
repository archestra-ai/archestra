//! The command line: `archestra <component> <action> [options]`, and
//! `archestra login`, `logout`, `install`, `enable-auto-start`, `disable-auto-start`, `update`
//! and `uninstall` for the program as a whole.
//!
//! A new component is one more word next to `bridge`, with its own actions,
//! and a module in the library. A component has no uninstall of its own:
//! `archestra uninstall` removes the program with all its components.

use std::path::PathBuf;

use archestra_cli::background::BackgroundArgs;
use archestra_cli::bridge::start::StartArgs;
use archestra_cli::dreamer::{DEFAULT_JOBS, DEFAULT_LIMIT, DreamerCommand};
use archestra_cli::install::InstallArgs;
use archestra_cli::login::LoginArgs;
use archestra_cli::rooms::{Harness, RoomsArgs, RoomsCommand};

const MAIN_HELP: &str = "\
Usage: archestra <command> [options]

Connects this device to Archestra.

Commands:
  login             Log in to your Archestra, with one approval in the
                    browser. The program then acts as you.
  logout            Log out: delete the key of this device.
  install           Install archestra on this device. It runs in the
                    background and keeps itself up to date.
  bridge <action>   The MCP bridge. It connects MCP servers on this device
                    to Archestra. Actions: start, stop, status.
  enable-auto-start
                    Start archestra at each login.
  disable-auto-start
                    Do not start archestra at each login.
  update            Get the program that your Archestra serves now.
  uninstall         Remove Archestra from this device.

Options:
  -h, --help        Show this text.

Run `archestra <command> --help` for more.";

const BRIDGE_HELP: &str = "\
Usage: archestra bridge <action> [options]

The MCP bridge connects MCP servers on this device to Archestra.

Actions:
  start                Start the MCP bridge.
  stop                 Stop the MCP bridge.
  status               Show if the MCP bridge runs.

Options:
  -h, --help           Show this text.

Run `archestra bridge <action> --help` for more. To remove the MCP bridge
from this device, run `archestra uninstall`.";

const START_HELP: &str = "\
Usage: archestra bridge start [options]

Starts the MCP bridge. It connects MCP servers on this device to Archestra.

Options:
  --url <url>       The address of Archestra. Necessary for the first run only.
  --config <path>   The config file. Default: ~/.archestra/mcp-bridge/config.yaml
  --foreground      Run in this terminal, not in the background.
  --no-open         Print the approval URL; do not open the browser.
  --setup-code <code>
                    From the setup dialog in Archestra, which shows the
                    approval: no browser page opens.
  -h, --help        Show this text.

The program signs in, installs itself as `archestra install` does, and turns
the MCP bridge on: archestra in the background runs it. The command in the
terminal ends.
  macOS     launchd runs archestra.
  Windows   a process of its own.
  Linux     a systemd user unit, or a process of its own with no systemd
            user session.

Each start puts the `archestra` command on your PATH (for each new
terminal). The first start on a device also turns auto-start on: archestra
then starts at each login. A later start does not change auto-start:
`archestra enable-auto-start` and `archestra disable-auto-start`
do.";

const STOP_HELP: &str = "\
Usage: archestra bridge stop

Stops the MCP bridge that runs in the background. Nothing else changes:
- It stays stopped, also after the next login, until `archestra bridge
  start`.
- archestra keeps running in the background and keeps itself up to date.
- The config file and the device key stay: `archestra bridge start` starts
  it again with no sign-in.

An MCP bridge that runs in a terminal (--foreground) is not in the
background: stop it there with Ctrl-C.

Options:
  -h, --help        Show this text.";

const STATUS_HELP: &str = "\
Usage: archestra bridge status

Shows what the MCP bridge on this device does now. It changes nothing.
- If it runs in the background.
- If auto-start is on.
- Which Archestra this device is linked to.
- The version of this program, and where its log file is.
- While it runs: if an update of the program waits.

Options:
  -h, --help        Show this text.";

const ENABLE_AUTO_START_HELP: &str = "\
Usage: archestra enable-auto-start

Turns auto-start on: archestra starts at each login from now on, with the MCP
bridge when it is on. It does not start the MCP bridge now: `archestra
bridge start` does.

It needs no sign-in. The MCP bridge uses the default config file.
  macOS     a LaunchAgent in ~/Library/LaunchAgents.
  Windows   a value in the Run key of the user.
  Linux     the systemd user unit is enabled, or an XDG autostart entry with
            no systemd user session.

Options:
  -h, --help        Show this text.";

const DISABLE_AUTO_START_HELP: &str = "\
Usage: archestra disable-auto-start

Turns auto-start off: archestra and the MCP bridge do not start at the next
login, and the program does not update itself then. It does not stop the
MCP bridge now: `archestra bridge stop` does.
`archestra enable-auto-start` turns auto-start on again.

Options:
  -h, --help        Show this text.";

const UPDATE_HELP: &str = "\
Usage: archestra update

Brings the program on this device to the one that your Archestra serves:
- Asks Archestra for the program for this system and CPU.
- Downloads it and checks its SHA-256. Nothing changes before that is right.
- Replaces the program in ~/.archestra/bin and starts archestra in the
  background again.

With the same program on this device already, it does nothing.
archestra in the background also does this by itself, every 15 minutes,
when no tool call is running and Archestra allows it. This command does it
at once.

Options:
  -h, --help        Show this text.";

const LOGIN_HELP: &str = "\
Usage: archestra login [options]

Logs the program in to your Archestra. It then acts as you:
- Opens the authorization page in the browser. You approve there, one time.
- Archestra gives the program an access token, which works for about an
  hour, and a refresh token, which gets the next one. The program keeps
  them in ~/.archestra/login.json, which only you can read.
- Where rooms or the dreamer are on, they connect with this login.

The browser sends the answer to the program on this computer: open the
page in a browser on the same computer. The login ends when it is not used
for 30 days, or when you disconnect \"Archestra CLI\" in your settings in
Archestra. A new login on this device takes the place of the one before it.

Options:
  --url <url>       The address of Archestra. Necessary for the first login
                    only.
  --no-open         Print the authorization URL; do not open the browser.
  -h, --help        Show this text.";

const LOGOUT_HELP: &str = "\
Usage: archestra logout

Logs the program out of your Archestra:
- Revokes the tokens of this device in Archestra.
- Deletes ~/.archestra/login.json.
- Rooms and the dreamer that used this login are not connected any more.

The MCP bridge has a key of its own and keeps running: `archestra bridge
stop` stops it.

Options:
  -h, --help        Show this text.";

const INSTALL_HELP: &str = "\
Usage: archestra install [options]

Installs archestra on this device. It needs no sign-in:
- Copies the program to ~/.archestra/bin and puts the `archestra` command
  on your PATH (for each new terminal).
- Runs archestra in the background. It asks your Archestra for a new
  program every 15 minutes and installs it by itself, when Archestra allows
  it. The first install also turns auto-start on: archestra then starts at
  each login.

The MCP bridge stays off: `archestra bridge start` turns it on.

Options:
  --url <url>       The address of Archestra. Necessary for the first
                    install only.
  -h, --help        Show this text.";

const UNINSTALL_HELP: &str = "\
Usage: archestra uninstall

Removes Archestra from this device:
- Stops the MCP bridge and turns its auto-start off.
- Asks Archestra to unlink this device.
- Logs out, as `archestra logout` does.
- Deletes ~/.archestra/mcp-bridge (the config file with the device key, and
  the log files) and the program in ~/.archestra/bin.
- Takes the `archestra` command off your PATH.

MCP servers and other programs on this device are not touched. To link
this device again, run the command of the Device tab of Personal Settings
in Archestra.

Options:
  -h, --help        Show this text.";

/// The line of the main help for rooms, shown only where rooms are on.
const MAIN_HELP_ROOMS: &str =
    "  rooms <action>    Rooms: messages that your coding sessions and your
                    teammates' sessions share. Run `archestra rooms --help`.";

const ROOMS_HELP: &str = "\
Usage: archestra rooms <action> [options]

Rooms are feeds of messages, with files, that your coding sessions and your
teammates' sessions share. Archestra keeps them.

Actions:
  connect --url <url>     Connect this device to Archestra for rooms with an
                          API key, read from standard input or
                          ARCHESTRA_API_KEY. `archestra login` connects with
                          no key to paste.
                          It writes a few lines about rooms into the rule
                          files of Claude Code, Codex and Antigravity, where
                          they are installed, and the archestra-rooms skill
                          for Claude Code and Codex. It also lets Codex run
                          the room commands outside its sandbox, which shuts
                          the network.
  disconnect              Take rooms off this device. Rooms in Archestra stay.
  init                    Write the lines about rooms, the skill and the hook
                          that brings new messages into Claude Code, Codex
                          and Antigravity again. `connect` does it too, and an
                          update of this program does it by itself.
  clean                   Take that out of the coding agents. The connection
                          stays.
  list                    The rooms you are in.
  create <room>           Make a room. Options: --description <text>,
                          --private (only you reach it).
  set <room>              Change a room: --description <text>.
  join <room>             This session joins the room: it then reads it and
                          posts to it.
  leave <room>            This session leaves the room.
  name <word>             This session names itself after what it works on:
                          `name tests` makes @claude-8e82 into
                          @claude-8e82-tests. It may change the word later.
  post <room> <text>      Post a message. It says who it is for by mentioning
                          a session or a person as @name.
                          Options: --reply <seq> (it goes into the thread of
                          that message), --file <path> (may repeat),
                          --request-id <id> (to run a failed post again).
  read <room> [<seq>]     Show the latest threads of the room: the message
                          that starts each, and how many replies it has.
                          With <seq>, the thread of that message in full.
                          With --after <seq>, only what came after it.
  wait [<room>] [<seq>]   Wait for the next message from someone else: in the
                          thread of message <seq>, or with no <seq> in the
                          whole room. With --mentions, only one that mentions
                          this session or you; then <room> may be left out,
                          for every room the session joined. Options:
                          --timeout <time> (30s, 10m, 1h; 30 minutes if not
                          given), --after <seq>. Nothing in time is not an
                          answer.
  file <room> <id> <out>  Save a file posted to the room. It never writes
                          over a file.
  close <room> <seq>      Take a message out of your list: one that mentions
                          you.

Options:
  --session <id>          The session the command is for, when its shell does
                          not say so (Antigravity).
  -h, --help              Show this text.

Everyone in your organization is in every room that is not private.
A session is in no room until it joins one.";

/// The line of the main help for the dreamer, shown only where it is on.
const MAIN_HELP_DREAMER: &str =
    "  dreamer <action>  The dreamer: what repeats in your coding sessions.
                    Run `archestra dreamer --help`.";

const DREAMER_HELP: &str = "\
Usage: archestra dreamer <action> [options]

The dreamer finds what repeats in your coding sessions and proposes changes
to your agent setup. This device reviews your Claude Code sessions with
`claude -p` and sends Archestra a record of each, and your agent setup.

Actions:
  connect --url <url>     Connect this device to Archestra for the dreamer
                          with an API key, read from standard input or
                          ARCHESTRA_API_KEY. `archestra login` connects with
                          no key to paste.
  mine                    Review your newest Claude Code sessions, one
                          `claude -p` call (Sonnet) for each 10 prompts, and
                          send Archestra their records and your agent setup:
                          your CLAUDE.md files and skills. A session reviewed
                          before is reviewed again only for its new prompts.
                          It says what it sends and which sessions it skips,
                          and asks y/n before it starts.
                          Options: --limit <n> (the newest sessions with a
                          record; 500 if not given), --jobs <n> (sessions
                          reviewed at the same time; 8 if not given).

Options:
  -h, --help              Show this text.";

/// The components that are off by default, and whether each is on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Enabled {
    pub rooms: bool,
    pub dreamer: bool,
}

/// What the command line asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Invocation {
    Run(Command),
    Help(Help),
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Login(LoginArgs),
    Logout,
    Install(InstallArgs),
    /// `archestra background`: the process that the OS runs. Not in the help.
    Background(BackgroundArgs),
    BridgeStart(StartArgs),
    BridgeStop,
    BridgeStatus,
    EnableAutoStart,
    DisableAutoStart,
    Update,
    Uninstall,
    Rooms(RoomsArgs),
    Dreamer(DreamerCommand),
}

/// The help text of the program, of a component, or of one command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Help {
    Main,
    Login,
    Logout,
    Install,
    Bridge,
    BridgeStart,
    BridgeStop,
    BridgeStatus,
    EnableAutoStart,
    DisableAutoStart,
    Update,
    Uninstall,
    Rooms,
    Dreamer,
}

impl Help {
    pub fn text(self) -> &'static str {
        match self {
            Self::Main => MAIN_HELP,
            Self::Login => LOGIN_HELP,
            Self::Logout => LOGOUT_HELP,
            Self::Install => INSTALL_HELP,
            Self::Bridge => BRIDGE_HELP,
            Self::BridgeStart => START_HELP,
            Self::BridgeStop => STOP_HELP,
            Self::BridgeStatus => STATUS_HELP,
            Self::EnableAutoStart => ENABLE_AUTO_START_HELP,
            Self::DisableAutoStart => DISABLE_AUTO_START_HELP,
            Self::Update => UPDATE_HELP,
            Self::Uninstall => UNINSTALL_HELP,
            Self::Rooms => ROOMS_HELP,
            Self::Dreamer => DREAMER_HELP,
        }
    }

    /// The text to print. The main help names the components that are on.
    pub fn shown(self, enabled: Enabled) -> String {
        if self != Self::Main {
            return self.text().to_owned();
        }
        let mut lines = String::new();
        if enabled.rooms {
            lines += &format!("{MAIN_HELP_ROOMS}\n");
        }
        if enabled.dreamer {
            lines += &format!("{MAIN_HELP_DREAMER}\n");
        }
        MAIN_HELP.replacen("  update ", &format!("{lines}  update "), 1)
    }
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum CliError {
    #[error("a command is necessary")]
    NoCommand,
    #[error("unknown command: {0}")]
    UnknownCommand(String),
    #[error("`archestra bridge` needs an action, for example `archestra bridge start`")]
    NoBridgeAction,
    #[error("unknown action of `archestra bridge`: {0}")]
    UnknownBridgeAction(String),
    #[error("{0} needs a value")]
    MissingValue(&'static str),
    #[error("{option} needs a value")]
    MissingValueOf { command: Help, option: &'static str },
    #[error("{0}")]
    Rooms(String),
    #[error("{0}")]
    Dreamer(String),
    #[error("unknown argument of `archestra {command}`: {argument}")]
    UnknownArgument { command: Help, argument: String },
}

impl CliError {
    /// The help text that goes with the error.
    pub fn help(&self) -> Help {
        match self {
            Self::NoCommand | Self::UnknownCommand(_) => Help::Main,
            Self::NoBridgeAction | Self::UnknownBridgeAction(_) => Help::Bridge,
            // Only `bridge start` has options with values.
            Self::MissingValue(_) => Help::BridgeStart,
            Self::MissingValueOf { command, .. } => *command,
            Self::Rooms(_) => Help::Rooms,
            Self::Dreamer(_) => Help::Dreamer,
            Self::UnknownArgument { command, .. } => *command,
        }
    }
}

/// The words of the command, for an error: `bridge start`.
impl std::fmt::Display for Help {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Main => "",
            Self::Login => LOGIN,
            Self::Logout => LOGOUT,
            Self::Install => INSTALL,
            Self::Bridge => BRIDGE,
            Self::BridgeStart => "bridge start",
            Self::BridgeStop => "bridge stop",
            Self::BridgeStatus => "bridge status",
            Self::EnableAutoStart => ENABLE_AUTO_START,
            Self::DisableAutoStart => DISABLE_AUTO_START,
            Self::Update => UPDATE,
            Self::Uninstall => UNINSTALL,
            Self::Rooms => ROOMS,
            Self::Dreamer => DREAMER,
        })
    }
}

const LOGIN: &str = "login";
const LOGOUT: &str = "logout";
const INSTALL: &str = "install";
const BACKGROUND: &str = "background";
const BRIDGE: &str = "bridge";
const ENABLE_AUTO_START: &str = "enable-auto-start";
const DISABLE_AUTO_START: &str = "disable-auto-start";
const UPDATE: &str = "update";
const UNINSTALL: &str = "uninstall";
const ROOMS: &str = "rooms";
const DREAMER: &str = "dreamer";

/// `enabled`: the components that are on (`archestra_cli::rooms::enabled`,
/// `archestra_cli::dreamer::enabled`). Where one is off, its word is an
/// unknown command, as any other word.
pub fn parse(
    arguments: impl IntoIterator<Item = String>,
    enabled: Enabled,
) -> Result<Invocation, CliError> {
    let mut arguments = arguments.into_iter();
    let command = arguments.next().ok_or(CliError::NoCommand)?;
    match command.as_str() {
        "-h" | "--help" => Ok(Invocation::Help(Help::Main)),
        LOGIN => parse_login(arguments),
        LOGOUT => no_more_arguments(Help::Logout, Command::Logout, arguments),
        INSTALL => parse_install(arguments),
        BACKGROUND => parse_background(arguments),
        BRIDGE => parse_bridge(arguments),
        ENABLE_AUTO_START => {
            no_more_arguments(Help::EnableAutoStart, Command::EnableAutoStart, arguments)
        }
        DISABLE_AUTO_START => {
            no_more_arguments(Help::DisableAutoStart, Command::DisableAutoStart, arguments)
        }
        UPDATE => no_more_arguments(Help::Update, Command::Update, arguments),
        UNINSTALL => no_more_arguments(Help::Uninstall, Command::Uninstall, arguments),
        ROOMS if enabled.rooms => parse_rooms(arguments),
        DREAMER if enabled.dreamer => parse_dreamer(arguments),
        _ => Err(CliError::UnknownCommand(command)),
    }
}

fn parse_dreamer(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let error = |text: String| Err(CliError::Dreamer(text));
    let Some(action) = arguments.next() else {
        return error(
            "`archestra dreamer` needs an action, for example `archestra dreamer mine`".to_owned(),
        );
    };
    let action = action.as_str();
    match action {
        "-h" | "--help" => return Ok(Invocation::Help(Help::Dreamer)),
        "connect" | "mine" => {}
        _ => return error(format!("unknown action of `archestra dreamer`: {action}")),
    }
    let (mut url, mut limit, mut jobs) = (None, DEFAULT_LIMIT, DEFAULT_JOBS);
    while let Some(argument) = arguments.next() {
        match (action, argument.as_str()) {
            (_, "-h" | "--help") => return Ok(Invocation::Help(Help::Dreamer)),
            ("connect", "--url") => url = Some(dreamer_value(&mut arguments, "--url")?),
            ("mine", "--limit") => {
                limit = count("--limit", &dreamer_value(&mut arguments, "--limit")?)?
            }
            ("mine", "--jobs") => {
                jobs = count("--jobs", &dreamer_value(&mut arguments, "--jobs")?)?
            }
            _ => {
                return error(format!(
                    "`archestra dreamer {action}` does not take {argument}"
                ));
            }
        }
    }
    let command = match action {
        "connect" => DreamerCommand::Connect {
            url: url.ok_or_else(|| {
                CliError::Dreamer("`archestra dreamer connect` needs --url <url>".to_owned())
            })?,
        },
        _ => DreamerCommand::Mine { limit, jobs },
    };
    Ok(Invocation::Run(Command::Dreamer(command)))
}

fn dreamer_value(
    arguments: &mut impl Iterator<Item = String>,
    name: &str,
) -> Result<String, CliError> {
    arguments
        .next()
        .ok_or_else(|| CliError::Dreamer(format!("{name} needs a value")))
}

/// A number from 1.
fn count(name: &str, word: &str) -> Result<usize, CliError> {
    word.parse()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| CliError::Dreamer(format!("{name} is a number from 1; {word:?} is not")))
}

fn parse_bridge(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let action = arguments.next().ok_or(CliError::NoBridgeAction)?;
    match action.as_str() {
        "-h" | "--help" => Ok(Invocation::Help(Help::Bridge)),
        "start" => parse_bridge_start(arguments),
        "stop" => no_more_arguments(Help::BridgeStop, Command::BridgeStop, arguments),
        "status" => no_more_arguments(Help::BridgeStatus, Command::BridgeStatus, arguments),
        _ => Err(CliError::UnknownBridgeAction(action)),
    }
}

fn parse_login(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let mut args = LoginArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => {
                args.url = Some(arguments.next().ok_or(CliError::MissingValueOf {
                    command: Help::Login,
                    option: "--url",
                })?);
            }
            "--no-open" => args.no_open = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Login)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Login,
                    argument,
                });
            }
        }
    }
    Ok(Invocation::Run(Command::Login(args)))
}

fn parse_install(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let mut args = InstallArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => {
                args.url = Some(arguments.next().ok_or(CliError::MissingValueOf {
                    command: Help::Install,
                    option: "--url",
                })?);
            }
            "-h" | "--help" => return Ok(Invocation::Help(Help::Install)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Install,
                    argument,
                });
            }
        }
    }
    Ok(Invocation::Run(Command::Install(args)))
}

/// `archestra background [--config <path>]`. It has no help of its own: the
/// user does not run it.
fn parse_background(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let mut args = BackgroundArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--config" => {
                let path = arguments.next().ok_or(CliError::MissingValueOf {
                    command: Help::Main,
                    option: "--config",
                })?;
                args.config = Some(PathBuf::from(path));
            }
            _ => return Err(CliError::UnknownCommand(format!("{BACKGROUND} {argument}"))),
        }
    }
    Ok(Invocation::Run(Command::Background(args)))
}

fn parse_bridge_start(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let mut args = StartArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => {
                args.url = Some(arguments.next().ok_or(CliError::MissingValue("--url"))?);
            }
            "--config" => {
                let path = arguments.next().ok_or(CliError::MissingValue("--config"))?;
                args.config = Some(PathBuf::from(path));
            }
            "--foreground" => args.foreground = true,
            "--no-open" => args.no_open = true,
            "--setup-code" => {
                args.setup_code = Some(
                    arguments
                        .next()
                        .ok_or(CliError::MissingValue("--setup-code"))?,
                );
            }
            "--background" => args.background = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::BridgeStart)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::BridgeStart,
                    argument,
                });
            }
        }
    }
    Ok(Invocation::Run(Command::BridgeStart(args)))
}

/// The words of an `archestra rooms` command: what is not an option, and
/// the options with their values. After `--` every word is not an option, so
/// that the text of a message can start with `--`.
#[derive(Default)]
struct RoomsWords {
    words: std::vec::IntoIter<String>,
    values: Vec<(&'static str, String)>,
    switches: Vec<&'static str>,
}

/// The options of `archestra rooms` that take a value, and those that do not.
const ROOMS_VALUES: [&str; 8] = [
    "--timeout",
    "--session",
    "--url",
    "--description",
    "--reply",
    "--file",
    "--request-id",
    "--after",
];
const ROOMS_SWITCHES: [&str; 2] = ["--private", "--mentions"];

impl RoomsWords {
    fn read(arguments: impl Iterator<Item = String>) -> Result<Option<Self>, CliError> {
        let (mut words, mut read) = (Vec::new(), Self::default());
        let mut arguments = arguments;
        while let Some(argument) = arguments.next() {
            if argument == "--" {
                words.extend(arguments);
                break;
            }
            if argument == "-h" || argument == "--help" {
                return Ok(None);
            }
            if let Some(name) = ROOMS_VALUES.iter().find(|name| **name == argument) {
                let value = arguments
                    .next()
                    .ok_or_else(|| CliError::Rooms(format!("{name} needs a value")))?;
                read.values.push((name, value));
            } else if let Some(name) = ROOMS_SWITCHES.iter().find(|name| **name == argument) {
                read.switches.push(name);
            } else if argument.starts_with('-') && argument.len() > 1 {
                return Err(CliError::UnknownArgument {
                    command: Help::Rooms,
                    argument,
                });
            } else {
                words.push(argument);
            }
        }
        read.words = words.into_iter();
        Ok(Some(read))
    }

    /// The next word that is not an option.
    fn word(&mut self, action: &str, what: &str) -> Result<String, CliError> {
        self.words
            .next()
            .ok_or_else(|| CliError::Rooms(format!("`archestra rooms {action}` needs {what}")))
    }

    fn number(&mut self, action: &str, what: &str) -> Result<u64, CliError> {
        let word = self.word(action, what)?;
        to_number(what, &word)
    }

    /// The last value of an option, which the action takes.
    fn value(&mut self, name: &str) -> Option<String> {
        let mut found = None;
        self.values.retain(|(given, value)| {
            if *given == name {
                found = Some(value.clone());
            }
            *given != name
        });
        found
    }

    /// Every value of an option that may be given several times.
    fn values(&mut self, name: &str) -> Vec<String> {
        let all = self.values.iter().filter(|(given, _)| *given == name);
        let found = all.map(|(_, value)| value.clone()).collect();
        self.values.retain(|(given, _)| *given != name);
        found
    }

    fn switch(&mut self, name: &str) -> bool {
        let before = self.switches.len();
        self.switches.retain(|given| *given != name);
        self.switches.len() != before
    }

    /// What is left is not of this action: an error, never ignored.
    fn end(mut self, action: &str) -> Result<(), CliError> {
        let left = self
            .words
            .next()
            .or_else(|| self.values.first().map(|(name, _)| (*name).to_owned()))
            .or_else(|| self.switches.first().map(|name| (*name).to_owned()));
        match left {
            None => Ok(()),
            Some(argument) => Err(CliError::Rooms(format!(
                "`archestra rooms {action}` does not take {argument}"
            ))),
        }
    }
}

fn to_number(what: &str, word: &str) -> Result<u64, CliError> {
    word.trim_start_matches('#')
        .parse()
        .map_err(|_| CliError::Rooms(format!("{what} is a number; {word:?} is not")))
}

/// A time to wait: `30s`, `10m`, `1h`, or a number of seconds.
fn to_duration(word: &str) -> Result<std::time::Duration, CliError> {
    let (number, unit) = match word.char_indices().next_back() {
        Some((at, 's')) => (&word[..at], 1),
        Some((at, 'm')) => (&word[..at], 60),
        Some((at, 'h')) => (&word[..at], 60 * 60),
        _ => (word, 1),
    };
    number
        .parse::<u64>()
        .ok()
        .and_then(|number| number.checked_mul(unit))
        .map(std::time::Duration::from_secs)
        .ok_or_else(|| {
            CliError::Rooms(format!(
                "--timeout is a time such as 30s, 10m or 1h; {word:?} is not"
            ))
        })
}

fn parse_rooms(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let Some(action) = arguments.next() else {
        return Err(CliError::Rooms(
            "`archestra rooms` needs an action, for example `archestra rooms list`".to_owned(),
        ));
    };
    if action == "-h" || action == "--help" {
        return Ok(Invocation::Help(Help::Rooms));
    }
    let Some(mut words) = RoomsWords::read(arguments)? else {
        return Ok(Invocation::Help(Help::Rooms));
    };
    let session = words.value("--session");
    let action = action.as_str();
    let number = |what: &str, value: Option<String>| value.map(|v| to_number(what, &v)).transpose();
    let command = match action {
        "connect" => RoomsCommand::Connect {
            url: words.value("--url").ok_or_else(|| {
                CliError::Rooms("`archestra rooms connect` needs --url <url>".to_owned())
            })?,
        },
        "disconnect" => RoomsCommand::Disconnect,
        "init" => RoomsCommand::Init,
        "clean" => RoomsCommand::Clean,
        "list" => RoomsCommand::List,
        "create" => RoomsCommand::Create {
            name: words.word(action, "the name of the room")?,
            description: words.value("--description"),
            private: words.switch("--private"),
        },
        "set" => RoomsCommand::Set {
            room: words.word(action, "the name of the room")?,
            description: words.value("--description"),
        },
        "join" => RoomsCommand::Join {
            room: words.word(action, "the name of the room")?,
        },
        "leave" => RoomsCommand::Leave {
            room: words.word(action, "the name of the room")?,
        },
        // What the coding agents run with each prompt; not in the help.
        "hook" => RoomsCommand::Hook {
            harness: Harness::from_word(&words.word(action, "the agent")?),
        },
        "name" => RoomsCommand::Name {
            name: words.word(action, "a word that says what the session works on")?,
        },
        "post" => RoomsCommand::Post {
            room: words.word(action, "the name of the room")?,
            text: words.word(action, "the text of the message")?,
            reply: number("--reply", words.value("--reply"))?,
            files: words
                .values("--file")
                .into_iter()
                .map(PathBuf::from)
                .collect(),
            request_id: words.value("--request-id"),
        },
        "read" => RoomsCommand::Read {
            room: words.word(action, "the name of the room")?,
            thread: number("the seq of a message", words.words.next())?,
            after: number("--after", words.value("--after"))?,
        },
        "wait" => {
            let wait = RoomsCommand::Wait {
                room: words.words.next(),
                seq: number("the seq of a message", words.words.next())?,
                mentions: words.switch("--mentions"),
                after: number("--after", words.value("--after"))?,
                timeout: words
                    .value("--timeout")
                    .map(|value| to_duration(&value))
                    .transpose()?,
            };
            if matches!(
                wait,
                RoomsCommand::Wait {
                    room: None,
                    mentions: false,
                    ..
                }
            ) {
                return Err(CliError::Rooms(
                    "`archestra rooms wait` needs the name of a room, or --mentions".to_owned(),
                ));
            }
            wait
        }
        "file" => RoomsCommand::File {
            room: words.word(action, "the name of the room")?,
            id: words.word(action, "the id of the file")?,
            out: PathBuf::from(words.word(action, "the path to save it to")?),
        },
        "close" => RoomsCommand::Close {
            room: words.word(action, "the name of the room")?,
            seq: words.number(action, "the seq of the message")?,
        },
        _ => {
            return Err(CliError::Rooms(format!(
                "unknown action of `archestra rooms`: {action}"
            )));
        }
    };
    words.end(action)?;
    Ok(Invocation::Run(Command::Rooms(RoomsArgs {
        command,
        session,
    })))
}

/// A command with no options. These commands stop, replace or remove things: any
/// argument that is not help is an error, never a run of the command. So
/// `archestra uninstall bridge` is an error, and not an uninstall of the
/// program.
fn no_more_arguments(
    help: Help,
    command: Command,
    mut arguments: impl Iterator<Item = String>,
) -> Result<Invocation, CliError> {
    match arguments.next() {
        None => Ok(Invocation::Run(command)),
        Some(argument) if argument == "-h" || argument == "--help" => Ok(Invocation::Help(help)),
        Some(argument) => Err(CliError::UnknownArgument {
            command: help,
            argument,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_strs(arguments: &[&str]) -> Result<Invocation, CliError> {
        parse(
            arguments.iter().map(|argument| (*argument).to_owned()),
            Enabled::default(),
        )
    }

    #[test]
    fn bridge_start_with_all_options() {
        assert_eq!(
            parse_strs(&[
                "bridge",
                "start",
                "--url",
                "https://archestra.example.com",
                "--config",
                "/tmp/c.yaml",
                "--foreground",
                "--no-open",
                "--background",
                "--setup-code",
                "AbCdEfGhIjKlMnOpQrStUv",
            ]),
            Ok(Invocation::Run(Command::BridgeStart(StartArgs {
                url: Some("https://archestra.example.com".to_owned()),
                config: Some(PathBuf::from("/tmp/c.yaml")),
                foreground: true,
                no_open: true,
                background: true,
                setup_code: Some("AbCdEfGhIjKlMnOpQrStUv".to_owned()),
            })))
        );
        assert_eq!(
            parse_strs(&["bridge", "start", "--setup-code"]),
            Err(CliError::MissingValue("--setup-code"))
        );
    }

    #[test]
    fn bridge_start_with_no_options_is_a_later_run() {
        assert_eq!(
            parse_strs(&["bridge", "start"]),
            Ok(Invocation::Run(Command::BridgeStart(StartArgs::default())))
        );
    }

    #[test]
    fn the_arguments_of_the_start_by_the_os_are_a_background_start() {
        // The LaunchAgent, the Run value and the systemd unit run
        // `archestra bridge start --config <path> --background`.
        assert_eq!(
            parse_strs(&["bridge", "start", "--config", "/c.yaml", "--background"]),
            Ok(Invocation::Run(Command::BridgeStart(StartArgs {
                config: Some(PathBuf::from("/c.yaml")),
                background: true,
                ..StartArgs::default()
            })))
        );
    }

    #[test]
    fn install_takes_the_address_and_background_takes_the_config_file() {
        assert_eq!(
            parse_strs(&["install", "--url", "https://archestra.example.com"]),
            Ok(Invocation::Run(Command::Install(InstallArgs {
                url: Some("https://archestra.example.com".to_owned()),
            })))
        );
        assert_eq!(
            parse_strs(&["install"]),
            Ok(Invocation::Run(Command::Install(InstallArgs::default())))
        );
        assert_eq!(
            parse_strs(&["install", "--help"]),
            Ok(Invocation::Help(Help::Install))
        );
        assert_eq!(
            parse_strs(&["install", "--url"]),
            Err(CliError::MissingValueOf {
                command: Help::Install,
                option: "--url",
            })
        );
        assert_eq!(
            parse_strs(&["background", "--config", "/c.yaml"]),
            Ok(Invocation::Run(Command::Background(BackgroundArgs {
                config: Some(PathBuf::from("/c.yaml")),
            })))
        );
        // The user does not run it: the main help does not name it.
        assert!(!MAIN_HELP.contains("\n  background"));
    }

    #[test]
    fn login_takes_the_address_and_logout_takes_nothing() {
        assert_eq!(
            parse_strs(&[
                "login",
                "--url",
                "https://archestra.example.com",
                "--no-open"
            ]),
            Ok(Invocation::Run(Command::Login(LoginArgs {
                url: Some("https://archestra.example.com".to_owned()),
                no_open: true,
            })))
        );
        // A later login: the address is the one of the login before.
        assert_eq!(
            parse_strs(&["login"]),
            Ok(Invocation::Run(Command::Login(LoginArgs::default())))
        );
        assert_eq!(
            parse_strs(&["login", "--url"]),
            Err(CliError::MissingValueOf {
                command: Help::Login,
                option: "--url",
            })
        );
        assert_eq!(
            parse_strs(&["logout"]),
            Ok(Invocation::Run(Command::Logout))
        );
        // An argument that logout does not know is an error, not a logout.
        let error = parse_strs(&["logout", "--all"]).expect_err("not a logout");
        assert_eq!(
            error.to_string(),
            "unknown argument of `archestra logout`: --all"
        );
        assert_eq!(error.help(), Help::Logout);
        for (command, help) in [("login", Help::Login), ("logout", Help::Logout)] {
            assert_eq!(parse_strs(&[command, "--help"]), Ok(Invocation::Help(help)));
            assert!(MAIN_HELP.contains(&format!("\n  {command} ")));
            assert!(
                help.text()
                    .starts_with(&format!("Usage: archestra {command}"))
            );
        }
    }

    #[test]
    fn the_actions_of_the_bridge_with_no_options() {
        assert_eq!(
            parse_strs(&["bridge", "stop"]),
            Ok(Invocation::Run(Command::BridgeStop))
        );
        assert_eq!(
            parse_strs(&["bridge", "status"]),
            Ok(Invocation::Run(Command::BridgeStatus))
        );
    }

    #[test]
    fn auto_start_is_a_command_of_the_program_not_of_the_bridge() {
        assert_eq!(
            parse_strs(&["enable-auto-start"]),
            Ok(Invocation::Run(Command::EnableAutoStart))
        );
        assert_eq!(
            parse_strs(&["disable-auto-start"]),
            Ok(Invocation::Run(Command::DisableAutoStart))
        );
        for (command, help) in [
            ("enable-auto-start", Help::EnableAutoStart),
            ("disable-auto-start", Help::DisableAutoStart),
        ] {
            assert_eq!(parse_strs(&[command, "--help"]), Ok(Invocation::Help(help)));
        }
        assert_eq!(
            parse_strs(&["bridge", "enable-auto-start"]),
            Err(CliError::UnknownBridgeAction(
                "enable-auto-start".to_owned()
            ))
        );
        assert!(!BRIDGE_HELP.contains("auto-start"));
    }

    #[test]
    fn uninstall_is_for_the_program_and_takes_no_component() {
        assert_eq!(
            parse_strs(&["uninstall"]),
            Ok(Invocation::Run(Command::Uninstall))
        );
        // Not an uninstall of the program, and there is no uninstall of the
        // MCP bridge alone, in either order of the words.
        let error = parse_strs(&["uninstall", "bridge"]).expect_err("no component");
        assert_eq!(
            error,
            CliError::UnknownArgument {
                command: Help::Uninstall,
                argument: "bridge".to_owned()
            }
        );
        assert_eq!(
            error.to_string(),
            "unknown argument of `archestra uninstall`: bridge"
        );
        assert_eq!(error.help(), Help::Uninstall);
        assert_eq!(
            parse_strs(&["bridge", "uninstall"]),
            Err(CliError::UnknownBridgeAction("uninstall".to_owned()))
        );
    }

    #[test]
    fn update_is_for_the_program_and_takes_no_arguments() {
        assert_eq!(
            parse_strs(&["update"]),
            Ok(Invocation::Run(Command::Update))
        );
        assert_eq!(
            parse_strs(&["update", "--help"]),
            Ok(Invocation::Help(Help::Update))
        );
        let error = parse_strs(&["update", "bridge"]).expect_err("no component");
        assert_eq!(
            error.to_string(),
            "unknown argument of `archestra update`: bridge"
        );
        assert_eq!(error.help(), Help::Update);
    }

    #[test]
    fn the_old_order_of_the_words_is_an_error() {
        assert_eq!(
            parse_strs(&["start", "bridge"]),
            Err(CliError::UnknownCommand("start".to_owned()))
        );
        assert_eq!(
            parse_strs(&["bridge", "enable"]),
            Err(CliError::UnknownBridgeAction("enable".to_owned()))
        );
    }

    #[test]
    fn help_forms_never_run_a_command() {
        assert_eq!(parse_strs(&["--help"]), Ok(Invocation::Help(Help::Main)));
        assert_eq!(parse_strs(&["-h"]), Ok(Invocation::Help(Help::Main)));
        assert_eq!(
            parse_strs(&["bridge", "--help"]),
            Ok(Invocation::Help(Help::Bridge))
        );
        assert_eq!(
            parse_strs(&["bridge", "start", "--help"]),
            Ok(Invocation::Help(Help::BridgeStart))
        );
        assert_eq!(
            parse_strs(&["bridge", "start", "--url", "https://a.example.com", "-h"]),
            Ok(Invocation::Help(Help::BridgeStart))
        );
        for (action, help) in [("stop", Help::BridgeStop), ("status", Help::BridgeStatus)] {
            assert_eq!(
                parse_strs(&["bridge", action, "--help"]),
                Ok(Invocation::Help(help))
            );
            assert_eq!(
                parse_strs(&["bridge", action, "-h"]),
                Ok(Invocation::Help(help))
            );
        }
        assert_eq!(
            parse_strs(&["uninstall", "--help"]),
            Ok(Invocation::Help(Help::Uninstall))
        );
        assert_eq!(
            parse_strs(&["uninstall", "-h"]),
            Ok(Invocation::Help(Help::Uninstall))
        );
    }

    #[test]
    fn no_arguments_is_an_error_with_the_main_help() {
        let error = parse_strs(&[]).expect_err("no command");
        assert_eq!(error, CliError::NoCommand);
        assert_eq!(error.help(), Help::Main);
    }

    #[test]
    fn unknown_command_and_action() {
        let error = parse_strs(&["agents", "start"]).expect_err("unknown command");
        assert_eq!(error, CliError::UnknownCommand("agents".to_owned()));
        assert_eq!(error.help(), Help::Main);
        let error = parse_strs(&["bridge", "restart"]).expect_err("unknown action");
        assert_eq!(error, CliError::UnknownBridgeAction("restart".to_owned()));
        assert_eq!(error.help(), Help::Bridge);
        let error = parse_strs(&["bridge"]).expect_err("no action");
        assert_eq!(error, CliError::NoBridgeAction);
        assert_eq!(error.help(), Help::Bridge);
    }

    #[test]
    fn missing_values_and_unknown_arguments() {
        assert_eq!(
            parse_strs(&["bridge", "start", "--url"]),
            Err(CliError::MissingValue("--url"))
        );
        assert_eq!(
            parse_strs(&["bridge", "start", "--config"]),
            Err(CliError::MissingValue("--config"))
        );
        let error = parse_strs(&["bridge", "start", "--verbose"]).expect_err("unknown");
        assert_eq!(
            error.to_string(),
            "unknown argument of `archestra bridge start`: --verbose"
        );
        assert_eq!(error.help(), Help::BridgeStart);
        // An extra argument to stop is an error, not a stop.
        let error = parse_strs(&["bridge", "stop", "--force"]).expect_err("not a stop");
        assert_eq!(
            error,
            CliError::UnknownArgument {
                command: Help::BridgeStop,
                argument: "--force".to_owned()
            }
        );
        assert_eq!(error.help(), Help::BridgeStop);
        // The same for uninstall: it never runs with an argument it does
        // not know.
        let error = parse_strs(&["uninstall", "--yes"]).expect_err("not an uninstall");
        assert_eq!(error.help(), Help::Uninstall);
    }

    #[test]
    fn help_texts_name_the_commands() {
        for word in [
            "bridge <action>",
            "start",
            "stop",
            "enable-auto-start",
            "disable-auto-start",
            "update",
            "uninstall",
        ] {
            assert!(MAIN_HELP.contains(word), "{word}");
        }
        assert!(UPDATE_HELP.starts_with("Usage: archestra update\n"));
        assert!(BRIDGE_HELP.starts_with("Usage: archestra bridge <action>"));
        assert!(START_HELP.starts_with("Usage: archestra bridge start"));
        assert!(STOP_HELP.starts_with("Usage: archestra bridge stop"));
        assert!(ENABLE_AUTO_START_HELP.starts_with("Usage: archestra enable-auto-start"));
        assert!(DISABLE_AUTO_START_HELP.starts_with("Usage: archestra disable-auto-start"));
        assert!(UNINSTALL_HELP.starts_with("Usage: archestra uninstall\n"));
    }

    const ROOMS_ON: Enabled = Enabled {
        rooms: true,
        dreamer: false,
    };
    const DREAMER_ON: Enabled = Enabled {
        rooms: false,
        dreamer: true,
    };

    fn parse_rooms_strs(arguments: &[&str]) -> Result<Invocation, CliError> {
        parse(
            arguments.iter().map(|argument| (*argument).to_owned()),
            ROOMS_ON,
        )
    }

    fn rooms(command: RoomsCommand, session: Option<&str>) -> Result<Invocation, CliError> {
        Ok(Invocation::Run(Command::Rooms(RoomsArgs {
            command,
            session: session.map(str::to_owned),
        })))
    }

    #[test]
    fn rooms_is_an_unknown_command_where_rooms_are_off() {
        assert_eq!(
            parse_strs(&["rooms", "list"]),
            Err(CliError::UnknownCommand("rooms".to_owned()))
        );
        assert!(!Help::Main.shown(Enabled::default()).contains("rooms"));
        assert!(Help::Main.shown(ROOMS_ON).contains("  rooms <action>"));
        assert_eq!(
            parse_rooms_strs(&["rooms", "list"]),
            rooms(RoomsCommand::List, None)
        );
    }

    #[test]
    fn rooms_post_takes_its_text_its_reply_and_its_files() {
        assert_eq!(
            parse_rooms_strs(&[
                "rooms",
                "post",
                "design",
                "--reply",
                "#4",
                "--file",
                "a.txt",
                "--file",
                "b.txt",
                "--session",
                "s1",
                "--",
                "--done",
            ]),
            rooms(
                RoomsCommand::Post {
                    room: "design".to_owned(),
                    text: "--done".to_owned(),
                    reply: Some(4),
                    files: vec![PathBuf::from("a.txt"), PathBuf::from("b.txt")],
                    request_id: None,
                },
                Some("s1"),
            )
        );
        assert_eq!(
            parse_rooms_strs(&["rooms", "post", "design"]),
            Err(CliError::Rooms(
                "`archestra rooms post` needs the text of the message".to_owned()
            ))
        );
    }

    #[test]
    fn rooms_actions_take_only_their_own_arguments() {
        assert_eq!(
            parse_rooms_strs(&["rooms", "create", "design", "--private"]),
            rooms(
                RoomsCommand::Create {
                    name: "design".to_owned(),
                    description: None,
                    private: true,
                },
                None,
            )
        );
        assert_eq!(
            parse_rooms_strs(&["rooms", "set", "design", "--description", "the app"]),
            rooms(
                RoomsCommand::Set {
                    room: "design".to_owned(),
                    description: Some("the app".to_owned()),
                },
                None,
            )
        );
        assert_eq!(
            parse_rooms_strs(&["rooms", "wait", "design", "7"]),
            rooms(
                RoomsCommand::Wait {
                    room: Some("design".to_owned()),
                    seq: Some(7),
                    mentions: false,
                    after: None,
                    timeout: None,
                },
                None
            )
        );
        assert_eq!(
            parse_rooms_strs(&["rooms", "wait", "--mentions", "--timeout", "10m"]),
            rooms(
                RoomsCommand::Wait {
                    room: None,
                    seq: None,
                    mentions: true,
                    after: None,
                    timeout: Some(std::time::Duration::from_secs(600)),
                },
                None
            )
        );
        for wrong in [
            &["rooms", "join", "design", "extra"][..],
            &["rooms", "list", "--private"],
            &["rooms", "join", "design", "--reply", "3"],
            &["rooms", "connect"],
            &["rooms", "wait", "design", "soon"],
            &["rooms", "wait"],
            &["rooms", "wait", "design", "--timeout", "later"],
            &["rooms", "sing"],
            &["rooms"],
        ] {
            assert!(
                matches!(parse_rooms_strs(wrong), Err(CliError::Rooms(_))),
                "{wrong:?}"
            );
        }
        assert_eq!(
            parse_rooms_strs(&["rooms", "post", "--help"]),
            Ok(Invocation::Help(Help::Rooms))
        );
    }

    fn parse_dreamer_strs(arguments: &[&str]) -> Result<Invocation, CliError> {
        parse(
            arguments.iter().map(|argument| (*argument).to_owned()),
            DREAMER_ON,
        )
    }

    fn dreamer(command: DreamerCommand) -> Result<Invocation, CliError> {
        Ok(Invocation::Run(Command::Dreamer(command)))
    }

    #[test]
    fn dreamer_is_an_unknown_command_where_the_dreamer_is_off() {
        assert_eq!(
            parse_strs(&["dreamer", "mine"]),
            Err(CliError::UnknownCommand("dreamer".to_owned()))
        );
        assert!(!Help::Main.shown(Enabled::default()).contains("dreamer"));
        let both = Help::Main.shown(Enabled {
            rooms: true,
            dreamer: true,
        });
        assert!(both.contains("  rooms <action>"));
        assert!(both.contains("  dreamer <action>"));
        assert!(!Help::Main.shown(DREAMER_ON).contains("rooms"));
    }

    #[test]
    fn dreamer_mine_takes_a_limit_and_jobs_with_defaults() {
        assert_eq!(
            parse_dreamer_strs(&["dreamer", "mine"]),
            dreamer(DreamerCommand::Mine {
                limit: 500,
                jobs: 8
            })
        );
        assert_eq!(
            parse_dreamer_strs(&["dreamer", "mine", "--jobs", "2", "--limit", "30"]),
            dreamer(DreamerCommand::Mine { limit: 30, jobs: 2 })
        );
        assert_eq!(
            parse_dreamer_strs(&["dreamer", "connect", "--url", "https://a.example.com"]),
            dreamer(DreamerCommand::Connect {
                url: "https://a.example.com".to_owned()
            })
        );
        assert_eq!(
            parse_dreamer_strs(&["dreamer", "mine", "--limit", "5", "-h"]),
            Ok(Invocation::Help(Help::Dreamer))
        );
        assert_eq!(
            parse_dreamer_strs(&["dreamer", "--help"]),
            Ok(Invocation::Help(Help::Dreamer))
        );
    }

    #[test]
    fn dreamer_actions_take_only_their_own_arguments() {
        for wrong in [
            &["dreamer"][..],
            &["dreamer", "dream"],
            &["dreamer", "connect"],
            &["dreamer", "connect", "--url"],
            &["dreamer", "connect", "--limit", "3"],
            &["dreamer", "mine", "--url", "https://a.example.com"],
            &["dreamer", "mine", "--limit", "0"],
            &["dreamer", "mine", "--jobs", "many"],
            &["dreamer", "mine", "extra"],
        ] {
            let error = parse_dreamer_strs(wrong).expect_err("not a command");
            assert!(matches!(error, CliError::Dreamer(_)), "{wrong:?}");
            assert_eq!(error.help(), Help::Dreamer);
        }
    }
}
