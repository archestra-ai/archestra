//! The command line: `archestra <component> <action> [options]`,
//! `archestra connect` and `archestra disconnect` for the apps of this
//! computer, `archestra context` for the Archestras it knows, `archestra
//! tray` for the tray icon, and `archestra install`, `setup`, `update` and
//! `uninstall` for the program as a whole.
//!
//! A new component is one more word next to `bridge`, with its own actions,
//! and a module in the library. A component has no uninstall of its own:
//! `archestra uninstall` removes the program with all its components.
//!
//! `archestra dev` is only in a build with the Cargo feature `dev-commands`,
//! for tests: a release build does not know the word, and no help names it.

use std::path::PathBuf;

use archestra_desktop::background::BackgroundArgs;
use archestra_desktop::bridge::start::StartArgs;
use archestra_desktop::connect::apps::APPS;
use archestra_desktop::connect::cancel::CANCEL_OPTION;
use archestra_desktop::connect::choice;
use archestra_desktop::connect::commands::{
    ConnectArgs, DisconnectArgs, GatewayArgs, LogoutArgs, PartsArgs, RunAppArgs, TokenArgs,
    TokenFor, TokenFormat,
};
use archestra_desktop::connect::plan::Part;
use archestra_desktop::contexts::commands::ContextCommand;
use archestra_desktop::install::InstallArgs;
use archestra_desktop::local::{DevOptions, Open, RunOptions, ServeOptions};
use archestra_desktop::nocturne::NocturneCommand;
use archestra_desktop::rooms::{Harness, RoomsArgs, RoomsCommand};
use archestra_desktop::sessions::SessionsCommand;
use archestra_desktop::tray::TrayArgs;
use archestra_desktop::update::UpdateArgs;

const MAIN_HELP: &str = "\
Usage: archestra <command> [options]

Connects this device to Archestra.

Commands:
  install           Install archestra on this device. It runs in the
                    background and keeps itself up to date.
  login             Sign this device in to Archestra with one approval in
                    the browser, and connect its apps.
  logout            Sign this device out, and take its apps off.
  parts             Choose what this device connects for every app: the
                    LLM proxy, the MCP gateway, skills and plugins.
  connect [<app>]   Connect the apps on this device to Archestra: Claude
                    Code and more.
  disconnect [<app>]
                    Take those setups off this device again.
  status            What the tray icon shows: the deployment, each app with
                    the parts of its setup, and the MCP bridge.
  context           The Archestras this device knows, and the one that
                    commands use. Actions: list, use, connect, disconnect,
                    add, rename, remove.
  bridge <action>   The MCP bridge. It connects MCP servers on this device
                    to Archestra. Actions: start, stop, status.
  setup             Install this program, so that the Connect page of your
                    Archestra can open it. No app is connected yet.
  update            Get the program that your Archestra serves now.
  uninstall         Remove Archestra from this device.

Options:
  -h, --help        Show this text.
  -V, --version     Show the version of this program.
  --no-llm-proxy claude|codex [<args>]
                    Start Claude Code or Codex with the LLM proxy off, for
                    this session only. The tools stay.

Each Archestra this device knows is a context. Commands use the current
one, so they need no address. The program from the Connect page of your
Archestra brings its context with it.

Run `archestra <command> --help` for more.";

/// The line of the main help for the tray icon, shown only where this
/// computer has one ([`archestra_desktop::tray::offered`]): on Windows, and on a
/// Linux desktop with a tray.
fn main_help_tray() -> String {
    format!(
        "  tray              The icon in {}, with a menu for the
                    apps, the contexts and the MCP bridge.",
        archestra_desktop::tray::PLACE
    )
}

/// Where the help of `connect` lists the apps.
const APPS_PLACE: &str = "{apps}";

const LOGIN_HELP: &str = "\
Usage: archestra login [options]

Signs this device in to Archestra, and connects its apps.
- It finds the apps on this device that Archestra can set up.
- You approve all of them one time in Archestra, in the browser. The
  approval signs this device in. The login command copied from Archestra
  carries a setup code: it signs this device in with no browser.
- It sets the apps up. They get their access from archestra each time they
  start, so no app keeps a key of its own.

The sign-in is kept in the credential store of the system: the macOS
Keychain, the Windows Credential Manager or the Secret Service of the
desktop.

Options:
  --url <url>       The Archestra to sign in to, for this run.
  --context <name>  The context to sign in to, when it is not the current one.
  --host <host>     The context to sign in to, by its host.
  --no-open         Print the approval address; do not open the browser.
                    Open it in a browser on this computer.
  --setup-code <code>
                    Signs this device in with no browser. It works one
                    time. The command copied from Archestra passes it in
                    ARCHESTRA_SETUP_CODE instead.
  -h, --help        Show this text.";

const PARTS_HELP: &str = "\
Usage: archestra parts [on|off <part>] [options]

Shows or chooses what this device connects, for every app and every
Archestra: proxy (the LLM proxy), tools (the MCP gateway), skills and
plugins. With no action it shows the choice.

- off <part>: every app that is connected now loses the part, and no app
  gets it at its next connect.
- on <part>: every app that is connected now gets the part again, and
  the next connects bring it.

Options:
  --url <url>       The Archestra whose connected apps change now.
  --context <name>  The context whose connected apps change now.
  --host <host>     The context whose connected apps change now, by its host.
  -h, --help        Show this text.";

const LOGOUT_HELP: &str = "\
Usage: archestra logout [options]

Signs this device out of Archestra: the apps of the sign-in come off this
device, and the sign-in ends in Archestra too.

Options:
  --url <url>       The Archestra to sign out of.
  --context <name>  The context to sign out of, when it is not the current one.
  --host <host>     The context to sign out of, by its host.
  --local           Forget the sign-in on this device only, with no network.
  -h, --help        Show this text.";

const TOKEN_HELP: &str = "\
Usage: archestra token --url <url> --for mcp|llm|claude-desktop [--resource <url>] [--format headers|raw] [--lasting <seconds>]

Prints a short-lived token of the sign-in, for an app that archestra set
up. Apps run it themselves; you do not need it.

Options:
  --url <url>        The Archestra of the sign-in.
  --for mcp|llm      For the MCP gateway (with --resource), or the LLM proxy.
  --for claude-desktop  Claude Desktop's credential for the LLM proxy, as
                     its credential helper reads it.
  --resource <url>   The address of the MCP gateway.
  --format headers   A JSON object of HTTP headers (the default).
  --format raw       The token alone.
  --lasting <seconds>  A token that lasts that long yet, for an app that
                     keeps it for a while.
  -h, --help         Show this text.";

const MCP_GATEWAY_HELP: &str = "\
Usage: archestra mcp-gateway --url <url> --resource <url>

Serves the MCP gateway of your Archestra as a local MCP server, on the
standard input and output, with the sign-in of this computer. An app that
takes only local MCP servers runs it, after archestra set that app up; you
do not need it.

Options:
  --url <url>        The Archestra of the sign-in.
  --resource <url>   The address of the MCP gateway.
  -h, --help         Show this text.";

const CONNECT_HELP: &str = "\
Usage: archestra connect [<app>] [options]

Connects the apps on this computer to Archestra.
- It finds the apps and shows how each is connected.
- You tick the apps to connect, and approve all of them one time in
  Archestra, in the browser.
- It sets the apps up one after another. The setup of an app is all or
  nothing: when a step does not work, it puts back what it changed for
  that app.
- It signs each app in to the MCP gateway, in the browser, when the app
  needs that. An app whose sign-in did not finish stays set up: the end
  says how to sign in.

With <app>, it connects that app only, with no checklist and no question,
and signs the app in.

An app that was connected before, and that `archestra disconnect` or a
switch of the context took off, connects again with no approval and no
sign-in: Archestra kept its setup, and the app kept its sign-in. So does
an app that is connected (it gets its setup as it is today). Where the app
no longer holds a sign-in, the end says how to sign in.

It connects to the Archestra of the current context (`archestra context`).
One Archestra is connected at a time: a run for another one disconnects
the apps of the one before first, and connects the apps that this one
remembers.

Apps:
{apps}

Options:
  --host <host>     The Archestra at this host, with its port when it has
                    one, for this run: the one whose profile this computer
                    has.
  --context <name>  The Archestra of this context, by the name it has on
                    this computer, for this run.
  --url <url>       The address of Archestra, for this run. It is saved as
                    a context.
  --yes             Show no checklist: connect the apps that it would
                    tick. A run with <app> asks nothing with or without it.
  --all             Connect every app found on this computer that is not
                    connected, with no checklist. The apps that Archestra
                    remembers connect again with no approval; the others
                    get one approval for all of them. When more than one
                    app is connected for the first time, none is signed
                    in to the MCP gateway: you sign in from each app. When
                    an app fails, the run takes back what it did.
  --again           Connect again every app that is connected or that
                    Archestra remembers: each gets its setup as it is
                    today. No approval and no sign-in. An app whose setup
                    Archestra no longer gives is left as it is, and named.
                    When an app fails, the run takes back what it did.
  --list            Show the apps and how each is connected. It changes
                    nothing.
  --json            With --list: as JSON.
  --no-open         Print the approval URL; do not open the browser.
                    Open it in a browser on this computer.
  --no-sign-in      Leave out the sign-in to the MCP gateway.
  --sign-in         With <app>: only the sign-in to the MCP gateway, for
                    an app that is connected.
  --part <part>     With <app>: turn this part of the app's setup on
                    again: tools (the MCP gateway), proxy (the LLM proxy),
                    skills, plugins or launch (the launch check). Repeat it
                    for more parts. A part that the setup has connects with
                    no approval; one that it does not have opens the
                    approval in the browser, with the parts the app has
                    and this one.
  -h, --help        Show this text.

The program copies itself to ~/.archestra/bin/ and puts the `archestra`
command on your PATH (for each new terminal). It starts no app: at the end
it prints the command that does. `archestra disconnect` takes a setup off
again.";

const DISCONNECT_HELP: &str = "\
Usage: archestra disconnect [<app>] [options]

Takes the setups that `archestra connect` made off this computer: each
app is as it was before its first connect.
- Archestra keeps the setup, and the app keeps its sign-in to the MCP
  gateway: `archestra connect` connects the app again with no approval.
  --forget ends the setup for good. An Archestra of before keeps no
  setup: there every disconnect ends it.
- It shows the connected apps, all ticked. You untick the apps to keep.
- It needs no approval in the browser, and no address: each setup names
  its Archestra.
- A value that you changed after the setup is left as it is. The summary
  names it.

With <app>, it disconnects that app only, with no checklist. The ids of the
apps are in `archestra connect --help`.

Options:
  --yes             Ask nothing: disconnect every connected app.
  --all             Disconnect every app of the connected Archestra, with
                    no checklist. The Archestra stays connected, with no
                    app. When an app fails, the ones before it are
                    connected again.
  --forget          End the setups for good: sign each app out of the MCP
                    gateway, revoke its setup in Archestra, and delete
                    what was kept for a later connect. With <app>, also
                    for an app that is disconnected already.
  --part <part>     With <app>: turn only this part of the app's setup off,
                    and keep the rest connected: tools (the MCP gateway),
                    proxy (the LLM proxy), skills, plugins or launch (the
                    launch check). Repeat it for more parts. With no part
                    left, the app is disconnected. `archestra connect <app>
                    --part <part>` turns a part on again.
  --list            Show the connected apps. It changes nothing.
  --json            With --list: as JSON.
  -h, --help        Show this text.

Only this computer changes: your other computers stay connected. To cut an
app off everywhere, use Manage on the Connect page of Archestra.";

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

It links this device to the Archestra of the current context, the one
that commands use (`archestra context`), at the first start there. One MCP
bridge runs at a time.

Options:
  --host <host>     The Archestra at this host. Its context becomes the
                    current context.
  --context <name>  The Archestra of this context. It becomes the current
                    context.
  --url <url>       The address of Archestra, for this run. Another
                    Archestra than the current one becomes the current
                    context.
  --config <path>   The config file. Default: the current context's.
  --foreground      Run in this terminal, not in the background.
  --no-open         Print the approval URL of the sign-in; do not open the
                    browser. Open it in a browser on this computer.
  --setup-code <code>
                    Signs this computer in with no browser. It works one
                    time. The command of the setup dialog in Archestra
                    passes it in ARCHESTRA_SETUP_CODE instead.
  -h, --help        Show this text.

The MCP bridge has no sign-in of its own: it uses the sign-in of this
computer (`archestra login`). With none, the command signs in first, in the
same way, which also connects the apps it finds.

The program signs in, installs itself as `archestra install` does, and turns
the MCP bridge on: archestra in the background runs it. The command in the
terminal ends.
  macOS     launchd runs archestra.
  Windows   a process of its own.
  Linux     a systemd user unit, or a process of its own with no systemd
            user session.

Each start puts the `archestra` command on your PATH (for each new
terminal). archestra in the background starts at each login, and runs the
MCP bridge until you stop it.";

const STOP_HELP: &str = "\
Usage: archestra bridge stop

Stops the MCP bridge that runs in the background. Nothing else changes:
- It stays stopped until `archestra bridge start`, or until the tray icon
  starts again.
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
- Which Archestra this device is linked to.
- The version of this program, and where its log file is.
- While it runs: if an update of the program waits.

Options:
  -h, --help        Show this text.";

const CONTEXT_HELP: &str = "\
Usage: archestra context [<action>] [options]

Each Archestra this device knows is a context: a name, the address, and
the link of this device to that Archestra. Commands use the current one,
so they need no address.

Actions:
  list [--json]        Show the contexts. The current one has a *. The
                       same with no action.
  use <name>           Switch to this context: the apps of the context
                       before are disconnected, and the apps that this
                       one remembers are connected again, with no
                       approval. Commands use it from now on, and the
                       MCP bridge follows it.
  connect [<name>]     Connect a context that is disconnected (the
                       current one with no name): the same as `use`.
  disconnect [<name>]  Disconnect the connected context: every app that
                       is connected to it is taken off this device, and
                       its MCP bridge stops. Archestra keeps the setups:
                       `connect` brings the apps and the bridge back.
  add <file>           Add the Archestra of a context file, which the
                       Connect page of Archestra downloads.
  add <url>            Add the Archestra at this address.
                       Options of add: --name <name>, --use (switch to it,
                       as `use` does).
  rename <name> <new name>
                       Give a context another name: 1 to 63 characters,
                       not beginning with `-`. Quote a name with a space.
  remove <name>        Forget a context for good. The apps that are
                       connected to it are disconnected and signed out,
                       their setups and the ones that it remembers are
                       revoked, and this device is unlinked from that
                       Archestra. The current context of several is not
                       removed: switch first.

One context is connected at a time. When an app fails in `use`, `connect`
or `disconnect`, the run takes back what it did: every app is as before.

<name> is the name of a context, in any case. The host of its address,
as the list shows it (with the port), names it too. --context takes the
same.

Options:
  -h, --help           Show this text.

A program from the Connect page of your Archestra brings its context: its
first run adds it, and asks before it replaces the current one.";

const UPDATE_HELP: &str = "\
Usage: archestra update [options]

Brings the program on this device to the one that your Archestra serves
(the Archestra of the current context):
- Asks Archestra for the program for this system and CPU.
- Downloads it and checks its SHA-256. Nothing changes before that is right.
- Replaces the program in ~/.archestra/bin and starts archestra in the
  background again.

With the same program on this device already, it does nothing.
archestra in the background also does this by itself: it checks about
every three minutes, and updates when no tool call is running and
Archestra allows it. This command does it at once.

Options:
  --check           Only ask which program Archestra serves. Nothing is
                    downloaded.
  --host <host>     The Archestra at this host, for this run.
  --context <name>  The Archestra of this context, for this run.
  --url <url>       The address of Archestra, for this run.
  --events          Print the steps as JSON lines, for another program.
  --auto            Update only when Archestra allows automatic updates, as
                    the tray icon does.
  -h, --help        Show this text.";

const TRAY_HELP: &str = "\
Usage: archestra tray [options]

Shows Archestra in the notification area of Windows, or in the system
tray of a Linux desktop: an icon with a menu that connects the apps,
switches the context, and shows the MCP bridge. It starts in the
background, and the command ends.

One tray icon runs for each user. It does not start at login. Its start
also starts the MCP bridge of the connected Archestra. Quit leaves the
MCP bridge and the connected apps as they are.

Options:
  --foreground      Run in this process, not in the background.
  -h, --help        Show this text.

Windows, and Linux desktops with a tray, for now.";

const SETUP_HELP: &str = "\
Usage: archestra setup

Sets this device up as a first `archestra connect` does, with no app
connected yet:
- Takes the Archestra of the download: the context file beside this
  program, from the Connect page of your Archestra.
- Installs this program in ~/.archestra/bin, unless the program there is
  the same version or newer, and puts that folder on your PATH.
- Makes archestra:// links open it, so that the Connect buttons of the
  Connect page work. Not on macOS yet.

A second run changes nothing. On Windows, opening the downloaded program
from the folder or from the downloads of the browser runs this.
`archestra uninstall` undoes it.

Options:
  -h, --help        Show this text.";

const INSTALL_HELP: &str = "\
Usage: archestra install [options]

Installs archestra on this device. It needs no sign-in:
- Copies the program to ~/.archestra/bin and puts the `archestra` command
  on your PATH (for each new terminal).
- Runs archestra in the background. It asks your Archestra for a new
  program about every three minutes and installs it by itself, when
  Archestra allows it. It starts at each login.
- With --url, adds that Archestra as a context, so commands can use it.
  It does not switch from another current context.

The MCP bridge stays off: `archestra bridge start` turns it on.

Options:
  --url <url>       The address of Archestra. Necessary for the first
                    install only.
  -h, --help        Show this text.";

const STATUS_OVERVIEW_HELP: &str = "\
Usage: archestra status [--json]

Shows what the menu of the tray icon shows: the current deployment, each app
that archestra connects with the state of each part of its setup (tools, LLM
proxy, skills, plugins, launch check) and its sign-in, and the local MCP
bridge. It asks each connected app whether it is signed in.

A part turns on or off with `archestra connect <app> --part <part>` and
`archestra disconnect <app> --part <part>`.

Options:
  --json            Print the same as JSON, for scripts.
  -h, --help        Show this text.";

const UNINSTALL_HELP: &str = "\
Usage: archestra uninstall

Removes Archestra from this device:
- Disconnects the apps that `archestra connect` set up, for good: their
  setups and the ones kept for a later connect are revoked.
- Closes the tray icon.
- Stops the MCP bridge.
- Asks each Archestra that this device is linked to to unlink it.
- Signs this device out of each Archestra and deletes the saved sign-ins.
  An Archestra that cannot be reached keeps the sign-in until it ends.
- Deletes ~/.archestra/mcp-bridge (the config file with the device key, and
  the log files), ~/.archestra/tray, the contexts (~/.archestra/contexts.json
  and ~/.archestra/contexts), what archestra keeps of the apps
  (~/.archestra/connect), and the program in ~/.archestra/bin.
- Takes the `archestra` command off your PATH.
- Removes the entry that opens archestra:// links.

Your own files in ~/.archestra stay: config.yaml, a privacy.md you changed,
the history of the Nocturne proposals (nocturne) and the local app (local).
MCP servers and other programs on this device are not touched. To link
this device again, run the command of the Device tab of Personal Settings
in Archestra.

Options:
  -h, --help        Show this text.";

#[cfg(feature = "dev-commands")]
const DEV_HELP: &str = "\
Usage: archestra dev <action> <argument>

For tests, in a build with the `dev-commands` feature only. Each action works
on the home folder of this process, asks nothing and sends nothing over the
network.

Actions:
  apply-plan <plan.json>
                    Carry out a plan file as an approved `archestra connect`
                    does, with the same steps and receipt. It installs no
                    program and tells no deployment.
  undo <app>        Take the setup of the app off, as `archestra disconnect
                    <app>` does. It revokes nothing.
  terminal [--wait] Say whether this process runs in a terminal: its input,
                    its output, its size and its echo, then a line with
                    colour and a link in it. With --wait, it then waits
                    until it is ended.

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
  connect                 Connect this device to Archestra for rooms: to the
                          Archestra of the current context (`archestra
                          context`). The API key is read from standard input
                          or ARCHESTRA_API_KEY. Options, for this run:
                          --host <host>     The Archestra at this host.
                          --context <name>  The Archestra of this context.
                          --url <url>       The address of Archestra.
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

/// The line of the main help for `archestra sessions`, shown where it is
/// available: not on Linux yet.
const MAIN_HELP_SESSIONS: &str =
    "  sessions <action> Upload your new Claude Code sessions to Archestra.
                    Run `archestra sessions --help`.";

/// The line of the main help for `archestra app`, where the local app is:
/// macOS and Linux.
const MAIN_HELP_APP: &str = "  app               Open the Archestra app that runs on this computer:
                    in its own window on macOS, in the browser on Linux.";

const APP_HELP: &str = "\
Usage: archestra app

Opens the Archestra app that runs on this computer, the one that the tray
icon serves or `archestra nocturne serve`: on macOS in a window of its own,
titled Archestra; on Linux in the browser. With the window open already,
that window comes to the front. It closes when the app stops.

Links to other sites open in the browser.

Options:
  -h, --help        Show this text.";

/// The line of the main help for `archestra nocturne`.
const MAIN_HELP_NOCTURNE: &str =
    "  nocturne <action>  Nocturne proposals: list yours or the team's, show one,
                    or apply one: yours to your files here, the team's as
                    a pull request. `serve` opens Nocturne on this computer.
                    Run `archestra nocturne --help`.";

const NOCTURNE_HELP: &str = "\
Usage: archestra nocturne <action>

Nocturne in Archestra reads your Claude Code sessions and proposes changes
to your setup. A personal proposal changes your own files in the home
folder: ~/.claude/CLAUDE.md, or a skill in ~/.claude/skills. A team
proposal changes a repo, with a pull request.

Actions:
  list              Show each of your personal proposals that is not applied
                    yet: its id, the file it changes, why, and its page.
  list --team       Show the team's proposals instead, with their repos.
  show <id>         Show one change in full, yours or the team's: the lines
                    it takes out and puts in.
  apply <id>        Apply the proposal, and mark it applied in Archestra.
                    Yours: write the change to your files here. When your
                    file does not have the text the change replaces, the new
                    text goes at its end. A CLAUDE.md you do not have is made.
                    The team's: open a pull request in its repo, and show
                    the link.

An id may be its first characters, as `list` shows them: 3f2a9c1e.

In Archestra, the Apply button on a proposal's page has the tray icon apply
it at once, while the tray icon runs. Its Undo button has the tray icon undo
it, on the computer that applied it, unless you changed the same lines since.

On this computer, with no Archestra (macOS and Linux):
  serve             Serve the Archestra app on 127.0.0.1 until Ctrl-C, and
                    open it: in its own window on macOS (`archestra app`),
                    in the browser on Linux. Nocturne runs there over your
                    own Claude Code sessions with your OpenRouter key, which
                    you save in its Settings, and applies your personal
                    proposals to your files here. The tray icon serves the
                    same app: its Archestra line opens it.
    --port <n>      Listen on this port instead of one the system picks.
    --browser       Open it in the browser instead of its window.
    --no-open       Print the link and open nothing.
    --project <s>   Read only the sessions of project folders whose name
                    has this text.
  run --local       One run from the terminal, with the settings saved in
                    the app, into the same database; the app shows it.
    --sessions <n>  Read only your newest n sessions.
    --project <s>   As above.

  In this app, a personal proposal's Apply button writes it to your files
  at once and its Undo button takes it back, unless you changed the same
  lines since. A team proposal shows its change and has no Apply button.
  Its files are in ~/.archestra/local. Sessions your skip list in
  ~/.archestra/config.yaml leaves out stay out of these runs too.

Each personal proposal you apply is a commit in the git repository
~/.archestra/nocturne/history, with a copy of the files it changed. Your
own edits to those files are a commit before it. See what each proposal
changed with `git -C ~/.archestra/nocturne/history log -p`.

Options:
  -h, --help        Show this text.";

const SESSIONS_HELP: &str = "\
Usage: archestra sessions <action>

Uploads your Claude Code sessions to the Archestra of the current context,
with the rule files (CLAUDE.md, AGENTS.md, CLAUDE.local.md) and the skills
of their folders. An upload sends the sessions that are new or changed
since the last upload. The skip list in ~/.archestra/config.yaml leaves
sessions out, for this upload and the later ones:

  skip:
    - project: sales          # a repo, by its name
    - folder: ~/personal/**   # a folder; /** adds its subfolders
    - session: 7c1e9a52-4b0d-4f8e-9a61-2d3b5c8e0f17

A session left out with `leave-out` stays out too, even when it changes.

Actions:
  upload            Show how many sessions go, then upload when you press
                    Enter. An upload that stops goes on at the next one.
  upload --now      Upload at once. --reviewed sends only the sessions
                    that the periodic upload had Claude read.
  filter            Start Claude Code with the privacy prompt: it reads the
                    sessions, leaves the private ones out, and uploads the
                    rest when you say yes.
  prompt            Show the privacy prompt as Claude gets it. What counts
                    as private is the list in ~/.archestra/privacy.md.
  status            Show how many sessions are uploaded, new and left out,
                    and how the last upload went.
  list              Show each session: its id, state, last activity,
                    project, folder, size and title, and when it was
                    uploaded or why it was left out.
  list --new        Show what the next upload sends, with the path of each
                    transcript.
  leave-out <id>... --why \"<reason>\"
                    Leave sessions out of every upload. --undo takes them
                    back.
  checked <id>...   Mark sessions as checked by Claude as they are now: the
                    periodic upload sends only checked sessions.
  periodic on [--no-ask]
                    Every 12 hours Claude leaves the private sessions out
                    and marks the rest checked. The tray icon then asks you
                    before they go; with --no-ask they go at once.
  periodic off      Stop the periodic upload. It is off at first.

Options:
  -h, --help        Show this text.";

/// The components that are off by default, and whether each is on.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Enabled {
    pub rooms: bool,
}

/// What the command line asks for.
#[derive(Debug, PartialEq, Eq)]
pub enum Invocation {
    Run(Command),
    Help(Help),
    /// `--version`.
    Version,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Install(InstallArgs),
    /// `archestra background`: the process that the OS runs. Not in the help.
    Background(BackgroundArgs),
    Connect(ConnectArgs),
    Disconnect(DisconnectArgs),
    Logout(LogoutArgs),
    /// `archestra parts [on|off <part>]`.
    Parts(PartsArgs),
    /// `archestra token`: what an app runs for a short-lived token.
    Token(TokenArgs),
    /// `archestra mcp-gateway`: what an app runs as its local MCP server.
    McpGateway(GatewayArgs),
    /// `archestra --no-llm-proxy claude|codex [<args>]`.
    RunApp(RunAppArgs),
    BridgeStart(StartArgs),
    BridgeStop,
    BridgeStatus,
    Context {
        command: ContextCommand,
        /// One JSON object per line on stdout, for the tray icon.
        events: bool,
        /// The line `cancel` on stdin asks `use`, `connect` or `disconnect`
        /// to cancel (`--cancel-on-stdin`, for the tray icon).
        cancel_on_stdin: bool,
    },
    Tray(TrayArgs),
    /// `archestra status [--json]`: what the menu of the tray icon shows.
    Status {
        json: bool,
    },
    /// `archestra ended-setups <url>`, for the tray icon: the setups of this
    /// computer that no longer work in the Archestra at the address.
    EndedSetups {
        url: String,
    },
    Update(UpdateArgs),
    Uninstall,
    /// `archestra setup`, or the program opened with a double-click on
    /// Windows (`by_double_click`): that run waits for Enter at the end.
    Setup {
        by_double_click: bool,
    },
    /// `archestra link [--from-os] <link>`: what the OS runs for an
    /// `archestra://` link. The help does not show it.
    Link {
        link: String,
        from_os: bool,
    },
    Rooms(RoomsArgs),
    Sessions(SessionsCommand),
    Nocturne(NocturneCommand),
    /// `archestra app`: the local app in its window.
    App,
    /// `archestra dev apply-plan <plan.json>`.
    #[cfg(feature = "dev-commands")]
    DevApplyPlan(PathBuf),
    /// `archestra dev undo <app>`.
    #[cfg(feature = "dev-commands")]
    DevUndo(String),
    /// `archestra dev terminal [--wait]`.
    #[cfg(feature = "dev-commands")]
    DevTerminal {
        wait: bool,
    },
}

/// The help text of the program, of a component, or of one command.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Help {
    Main,
    Install,
    Login,
    Logout,
    Parts,
    Token,
    McpGateway,
    Connect,
    Disconnect,
    Bridge,
    BridgeStart,
    BridgeStop,
    BridgeStatus,
    Context,
    Tray,
    Status,
    Update,
    Uninstall,
    Setup,
    Rooms,
    Sessions,
    Nocturne,
    App,
    #[cfg(feature = "dev-commands")]
    Dev,
}

impl Help {
    pub fn text(self) -> &'static str {
        match self {
            Self::Main => MAIN_HELP,
            Self::Install => INSTALL_HELP,
            Self::Login => LOGIN_HELP,
            Self::Logout => LOGOUT_HELP,
            Self::Parts => PARTS_HELP,
            Self::Token => TOKEN_HELP,
            Self::McpGateway => MCP_GATEWAY_HELP,
            Self::Connect => CONNECT_HELP,
            Self::Disconnect => DISCONNECT_HELP,
            Self::Bridge => BRIDGE_HELP,
            Self::BridgeStart => START_HELP,
            Self::BridgeStop => STOP_HELP,
            Self::BridgeStatus => STATUS_HELP,
            Self::Context => CONTEXT_HELP,
            Self::Tray => TRAY_HELP,
            Self::Status => STATUS_OVERVIEW_HELP,
            Self::Update => UPDATE_HELP,
            Self::Uninstall => UNINSTALL_HELP,
            Self::Setup => SETUP_HELP,
            Self::Rooms => ROOMS_HELP,
            Self::Sessions => SESSIONS_HELP,
            Self::Nocturne => NOCTURNE_HELP,
            Self::App => APP_HELP,
            #[cfg(feature = "dev-commands")]
            Self::Dev => DEV_HELP,
        }
    }

    /// The text to print. The main help names the components that are on;
    /// where this computer has a tray icon, it names that. The help of
    /// `connect` lists the apps the program knows.
    pub fn shown(self, enabled: Enabled) -> String {
        if self == Self::Connect {
            let apps: Vec<String> = APPS
                .iter()
                .map(|app| format!("  {:<18}{}", app.id, app.label))
                .collect();
            return CONNECT_HELP.replacen(APPS_PLACE, &apps.join("\n"), 1);
        }
        if self != Self::Main {
            return self.text().to_owned();
        }
        let mut lines = String::new();
        if enabled.rooms {
            lines += &format!("{MAIN_HELP_ROOMS}\n");
        }
        lines += &format!("{MAIN_HELP_SESSIONS}\n");
        lines += &format!("{MAIN_HELP_NOCTURNE}\n");
        if cfg!(unix) {
            lines += &format!("{MAIN_HELP_APP}\n");
        }
        let mut text = MAIN_HELP.to_owned();
        if archestra_desktop::tray::offered() {
            text = text.replacen("  setup ", &format!("{}\n  setup ", main_help_tray()), 1);
        }
        text.replacen("  update ", &format!("{lines}  update "), 1)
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
    /// A command line of `connect` or `disconnect` that does not fit.
    #[error("{text}")]
    Apps { command: Help, text: String },
    #[error("{0}")]
    Sessions(String),
    #[error("{0}")]
    Nocturne(String),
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
            Self::Sessions(_) => Help::Sessions,
            Self::Nocturne(_) => Help::Nocturne,
            Self::Apps { command, .. } | Self::UnknownArgument { command, .. } => *command,
        }
    }
}

/// The words of the command, for an error: `bridge start`.
impl std::fmt::Display for Help {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Main => "",
            Self::Install => INSTALL,
            Self::Login => LOGIN,
            Self::Logout => LOGOUT,
            Self::Parts => PARTS,
            Self::Token => TOKEN,
            Self::McpGateway => MCP_GATEWAY,
            Self::Connect => CONNECT,
            Self::Disconnect => DISCONNECT,
            Self::Bridge => BRIDGE,
            Self::BridgeStart => "bridge start",
            Self::BridgeStop => "bridge stop",
            Self::BridgeStatus => "bridge status",
            Self::Context => CONTEXT,
            Self::Tray => TRAY,
            Self::Status => STATUS,
            Self::Update => UPDATE,
            Self::Uninstall => UNINSTALL,
            Self::Setup => SETUP,
            Self::Rooms => ROOMS,
            Self::Sessions => SESSIONS,
            Self::Nocturne => NOCTURNE,
            Self::App => APP,
            #[cfg(feature = "dev-commands")]
            Self::Dev => DEV,
        })
    }
}

const INSTALL: &str = "install";
const LOGIN: &str = "login";
const LOGOUT: &str = "logout";
const PARTS: &str = "parts";
const TOKEN: &str = "token";
const MCP_GATEWAY: &str = "mcp-gateway";
const NO_LLM_PROXY: &str = "--no-llm-proxy";
const BACKGROUND: &str = "background";
const CONNECT: &str = "connect";
const DISCONNECT: &str = "disconnect";
const BRIDGE: &str = "bridge";
const CONTEXT: &str = "context";
const TRAY: &str = "tray";
const STATUS: &str = "status";
const UPDATE: &str = "update";
const UNINSTALL: &str = "uninstall";
const SETUP: &str = "setup";
const LINK: &str = "link";
const ROOMS: &str = "rooms";
const SESSIONS: &str = "sessions";
const NOCTURNE: &str = "nocturne";
const ENDED_SETUPS: &str = archestra_desktop::connect::setup_check::COMMAND;
const APP: &str = "app";
#[cfg(feature = "dev-commands")]
const DEV: &str = "dev";

/// `enabled`: the components that are on (`archestra_desktop::rooms::enabled`).
/// Where one is off, its word is an unknown command, as any other word.
pub fn parse(
    arguments: impl IntoIterator<Item = String>,
    enabled: Enabled,
) -> Result<Invocation, CliError> {
    let mut arguments = arguments.into_iter();
    let command = arguments.next().ok_or(CliError::NoCommand)?;
    match command.as_str() {
        "-h" | "--help" => Ok(Invocation::Help(Help::Main)),
        "-V" | "--version" => Ok(Invocation::Version),
        INSTALL => parse_install(arguments),
        LOGIN => parse_login(arguments),
        LOGOUT => parse_logout(Help::Logout, arguments),
        PARTS => parse_parts(arguments),
        TOKEN => parse_token(arguments),
        MCP_GATEWAY => parse_mcp_gateway(arguments),
        NO_LLM_PROXY => parse_run_app(arguments),
        BACKGROUND => parse_background(arguments),
        CONNECT => parse_connect(arguments),
        DISCONNECT => parse_disconnect(arguments),
        BRIDGE => parse_bridge(arguments),
        CONTEXT => parse_context(arguments),
        TRAY => parse_tray(arguments),
        STATUS => parse_status(arguments),
        // For the tray icon only: not in the help.
        ENDED_SETUPS => match (arguments.next(), arguments.next()) {
            (Some(url), None) => Ok(Invocation::Run(Command::EndedSetups { url })),
            _ => Err(CliError::UnknownCommand(command)),
        },
        UPDATE => parse_update(arguments),
        UNINSTALL => no_more_arguments(Help::Uninstall, Command::Uninstall, arguments),
        SETUP => no_more_arguments(
            Help::Setup,
            Command::Setup {
                by_double_click: false,
            },
            arguments,
        ),
        LINK => parse_link(arguments),
        ROOMS if enabled.rooms => parse_rooms(arguments),
        SESSIONS => parse_sessions(arguments),
        NOCTURNE => parse_nocturne(arguments),
        APP => no_more_arguments(Help::App, Command::App, arguments),
        #[cfg(feature = "dev-commands")]
        DEV => parse_dev(arguments),
        _ => Err(CliError::UnknownCommand(command)),
    }
}

/// `archestra sessions leave-out <id>... (--why <reason> | --undo)`.
fn parse_leave_out(rest: &[String]) -> Result<Invocation, CliError> {
    let error = |text: &str| Err(CliError::Sessions(text.to_owned()));
    let mut ids = Vec::new();
    let mut why = None;
    let mut undo = false;
    let mut words = rest.iter();
    while let Some(word) = words.next() {
        match word.as_str() {
            "--why" => match words.next() {
                Some(reason) => why = Some(reason.clone()),
                None => return error("`--why` needs the reason"),
            },
            "--undo" => undo = true,
            flag if flag.starts_with('-') => {
                return Err(CliError::Sessions(format!(
                    "`archestra sessions leave-out` does not take {flag}"
                )));
            }
            id => ids.push(id.to_owned()),
        }
    }
    if ids.is_empty() {
        return error("`archestra sessions leave-out` needs the id of a session");
    }
    if undo == why.is_some() {
        return error(
            "`archestra sessions leave-out` takes either `--why \"<reason>\"` or `--undo`",
        );
    }
    Ok(Invocation::Run(Command::Sessions(
        SessionsCommand::LeaveOut { ids, why, undo },
    )))
}

/// `archestra sessions <action> [--now]`.
fn parse_sessions(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let error = |text: String| Err(CliError::Sessions(text));
    let Some(action) = arguments.next() else {
        return error(
            "`archestra sessions` needs an action, for example `archestra sessions upload`"
                .to_owned(),
        );
    };
    let rest: Vec<String> = arguments.collect();
    if matches!(action.as_str(), "-h" | "--help")
        || rest
            .iter()
            .any(|argument| argument == "-h" || argument == "--help")
    {
        return Ok(Invocation::Help(Help::Sessions));
    }
    let words: Vec<&str> = rest.iter().map(String::as_str).collect();
    let command = match (action.as_str(), words.as_slice()) {
        ("upload", []) => SessionsCommand::Upload {
            now: false,
            reviewed: false,
        },
        ("upload", ["--now"]) => SessionsCommand::Upload {
            now: true,
            reviewed: false,
        },
        ("upload", ["--now", "--reviewed"]) => SessionsCommand::Upload {
            now: true,
            reviewed: true,
        },
        ("status", []) => SessionsCommand::Status,
        ("filter", []) => SessionsCommand::Filter,
        ("prompt", []) => SessionsCommand::Prompt,
        ("checked", []) => {
            return error("Say which sessions: `archestra sessions checked <id>...`".to_owned());
        }
        ("checked", ids) if ids.iter().all(|id| !id.starts_with('-')) => {
            SessionsCommand::Checked { ids: rest.clone() }
        }
        ("list", []) => SessionsCommand::List {
            new: false,
            unreviewed: false,
        },
        ("list", ["--new"]) => SessionsCommand::List {
            new: true,
            unreviewed: false,
        },
        ("list", ["--new", "--unreviewed"] | ["--unreviewed", "--new"]) => SessionsCommand::List {
            new: true,
            unreviewed: true,
        },
        ("periodic", ["on"] | ["on", "--ask"]) => SessionsCommand::Periodic {
            on: true,
            ask: true,
        },
        ("periodic", ["on", "--no-ask"]) => SessionsCommand::Periodic {
            on: true,
            ask: false,
        },
        ("periodic", ["off"]) => SessionsCommand::Periodic {
            on: false,
            ask: false,
        },
        ("periodic", _) => {
            return error(
                "`archestra sessions periodic` takes `on`, `on --no-ask` or `off`".to_owned(),
            );
        }
        ("leave-out", _) => return parse_leave_out(&rest),
        ("upload" | "status" | "list" | "filter" | "prompt" | "checked", [argument, ..]) => {
            return error(format!(
                "`archestra sessions {action}` does not take {argument}"
            ));
        }
        _ => return error(format!("unknown action of `archestra sessions`: {action}")),
    };
    Ok(Invocation::Run(Command::Sessions(command)))
}

/// `archestra nocturne list [--team]|show <id>|apply <id>`.
fn parse_nocturne(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let error = |text: String| Err(CliError::Nocturne(text));
    let Some(action) = arguments.next() else {
        return error(
            "`archestra nocturne` needs an action, for example `archestra nocturne list`"
                .to_owned(),
        );
    };
    let rest: Vec<String> = arguments.collect();
    if matches!(action.as_str(), "-h" | "--help")
        || rest
            .iter()
            .any(|argument| argument == "-h" || argument == "--help")
    {
        return Ok(Invocation::Help(Help::Nocturne));
    }
    if action == "serve" {
        return parse_local(&rest, true).map(|local| {
            Invocation::Run(Command::Nocturne(NocturneCommand::Serve(ServeOptions {
                port: local.port,
                open: local.open,
                project: local.project,
                dev: local.dev,
            })))
        });
    }
    if action == "run" {
        if !rest.iter().any(|argument| argument == "--local") {
            return error(
                "`archestra nocturne run` needs --local: it runs on this computer, into the local app"
                    .to_owned(),
            );
        }
        let rest: Vec<String> = rest.into_iter().filter(|a| a != "--local").collect();
        return parse_local(&rest, false).map(|local| {
            Invocation::Run(Command::Nocturne(NocturneCommand::RunLocal(RunOptions {
                sessions: local.sessions,
                project: local.project,
                dev: local.dev,
            })))
        });
    }
    let command = match (action.as_str(), rest.as_slice()) {
        ("list", []) => NocturneCommand::List,
        ("list", [flag]) if flag == "--team" => NocturneCommand::ListTeam,
        ("show", [id]) => NocturneCommand::Show { id: id.clone() },
        ("apply", [id]) => NocturneCommand::Apply { id: id.clone() },
        // For the tray icon only: not in the help.
        ("tray-list", []) => NocturneCommand::TrayList,
        ("watch", []) => NocturneCommand::Watch,
        ("show" | "apply", []) => {
            return error(format!(
                "`archestra nocturne {action}` needs the id of a proposal, as `archestra nocturne list` shows it"
            ));
        }
        ("list" | "show" | "apply", [.., argument]) => {
            return error(format!(
                "`archestra nocturne {action}` does not take {argument}"
            ));
        }
        _ => return error(format!("unknown action of `archestra nocturne`: {action}")),
    };
    Ok(Invocation::Run(Command::Nocturne(command)))
}

/// The flags of `archestra nocturne serve` (`serve`) and `run --local`.
#[derive(Default)]
struct LocalFlags {
    port: Option<u16>,
    open: Open,
    sessions: Option<usize>,
    project: Option<String>,
    dev: DevOptions,
}

fn parse_local(arguments: &[String], serve: bool) -> Result<LocalFlags, CliError> {
    let action = if serve { "serve" } else { "run --local" };
    let error = |text: String| Err(CliError::Nocturne(text));
    let mut flags = LocalFlags::default();
    let mut arguments = arguments.iter();
    while let Some(argument) = arguments.next() {
        let (name, inline) = match argument.split_once('=') {
            Some((name, value)) if name.starts_with("--") => (name, Some(value.to_owned())),
            _ => (argument.as_str(), None),
        };
        let mut value = |what: &str| {
            inline
                .clone()
                .or_else(|| arguments.next().cloned())
                .ok_or_else(|| {
                    CliError::Nocturne(format!(
                        "`archestra nocturne {action}` needs {what} after {name}"
                    ))
                })
        };
        let dev_only = |flags: &LocalFlags| {
            if cfg!(feature = "dev-commands") {
                Ok(())
            } else {
                let _ = flags;
                Err(CliError::Nocturne(format!(
                    "`archestra nocturne {action}` does not take {name}"
                )))
            }
        };
        match name {
            "--port" if serve => match value("a port")?.parse::<u16>() {
                Ok(port) if port > 0 => flags.port = Some(port),
                _ => return error("--port needs a number from 1 to 65535".to_owned()),
            },
            "--no-open" if serve && inline.is_none() => flags.open = Open::Nowhere,
            "--browser" if serve && inline.is_none() => flags.open = Open::Browser,
            "--sessions" if !serve => match value("a number")?.parse::<usize>() {
                Ok(n) if n > 0 => flags.sessions = Some(n),
                _ => return error("--sessions needs a number above 0".to_owned()),
            },
            "--project" => flags.project = Some(value("a part of a project folder's name")?),
            "--fake-model" if inline.is_none() => {
                dev_only(&flags)?;
                flags.dev.fake_model = true;
            }
            "--fake-seed" if inline.is_none() => {
                dev_only(&flags)?;
                flags.dev.fake_seed = true;
            }
            "--fake-delay-ms" => {
                dev_only(&flags)?;
                match value("a number")?.parse::<u64>() {
                    Ok(ms) => flags.dev.fake_delay_ms = ms,
                    _ => return error("--fake-delay-ms needs a number".to_owned()),
                }
            }
            _ => {
                return error(format!(
                    "`archestra nocturne {action}` does not take {argument}"
                ));
            }
        }
    }
    Ok(flags)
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
            "--context" => {
                args.context = Some(
                    arguments
                        .next()
                        .ok_or(CliError::MissingValue("--context"))?,
                );
            }
            "--host" => {
                args.host = Some(arguments.next().ok_or(CliError::MissingValue("--host"))?);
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
    if more_than_one(&args.url, &args.context, &args.host) {
        return Err(CliError::Apps {
            command: Help::BridgeStart,
            text: URL_AND_CONTEXT.to_owned(),
        });
    }
    args.setup_code = setup_code_of(
        args.setup_code.take(),
        std::env::var(archestra_desktop::grant::SETUP_CODE_ENV).ok(),
    );
    Ok(Invocation::Run(Command::BridgeStart(args)))
}

/// `archestra tray [--foreground]`. A setup and an update give the tray
/// icon that they start one more option, which the help does not show.
fn parse_tray(arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let mut args = TrayArgs::default();
    for argument in arguments {
        match argument.as_str() {
            "--foreground" => args.foreground = true,
            "--after-setup" => args.after_setup = true,
            "--after-update" => args.after_update = true,
            "--from-menu" => args.from_menu = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Tray)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Tray,
                    argument,
                });
            }
        }
    }
    Ok(Invocation::Run(Command::Tray(args)))
}

/// `archestra link [--from-os] <link>`. `--from-os` is in the entry that
/// the OS runs: the window then stays open at the end.
fn parse_link(arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let (mut link, mut from_os) = (None, false);
    for argument in arguments {
        match argument.as_str() {
            "--from-os" if !from_os => from_os = true,
            _ if link.is_none() && !argument.starts_with('-') => link = Some(argument),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Main,
                    argument,
                });
            }
        }
    }
    let link = link.ok_or_else(|| CliError::Apps {
        command: Help::Main,
        text: "`archestra link` needs a link".to_owned(),
    })?;
    Ok(Invocation::Run(Command::Link { link, from_os }))
}

fn parse_connect(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Connect,
        text: text.to_owned(),
    };
    let mut args = ConnectArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => {
                args.url = Some(arguments.next().ok_or(refuse("--url needs a value"))?);
            }
            "--context" => {
                let name = arguments.next();
                args.context = Some(name.ok_or(refuse("--context needs a name"))?);
            }
            "--host" => {
                args.host = Some(arguments.next().ok_or(refuse("--host needs a host"))?);
            }
            "--yes" | "-y" => args.yes = true,
            "--all" => args.all = true,
            "--again" => args.again = true,
            "--list" => args.list = true,
            "--json" => args.json = true,
            "--no-open" => args.no_open = true,
            // For the tray icon: not in the help.
            "--grant-only" => args.grant_only = true,
            "--unattended" => args.unattended = true,
            "--no-sign-in" => args.no_sign_in = true,
            "--sign-in" => args.sign_in = true,
            "--part" => {
                let name = arguments.next().ok_or(refuse(PART_NEEDS_NAME))?;
                push_part(&mut args.parts, &name).map_err(|text| refuse(&text))?;
            }
            // For the tray icon: not in the help.
            "--events" => args.events = true,
            // For the tray icon: its Cancel asks the run to take itself
            // back. Not in the help.
            CANCEL_OPTION => args.cancel_on_stdin = true,
            // The connect run of a link of the Connect page, for the tray
            // icon: not in the help.
            "--run" => {
                let run = arguments.next().ok_or(refuse("--run needs a value"))?;
                if !archestra_desktop::links::is_run_id(&run) {
                    return Err(refuse("--run takes the connect run of a Connect page"));
                }
                args.run = Some(run);
            }
            "-h" | "--help" => return Ok(Invocation::Help(Help::Connect)),
            app if !app.starts_with('-') && args.app.is_none() => args.app = Some(argument),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Connect,
                    argument,
                });
            }
        }
    }
    if args.json && !args.list {
        return Err(refuse("--json goes with --list"));
    }
    if args.list && args.app.is_some() {
        return Err(refuse("--list shows every app: leave the app out"));
    }
    if more_than_one(&args.url, &args.context, &args.host) {
        return Err(refuse(URL_AND_CONTEXT));
    }
    if args.all && args.again {
        return Err(refuse("--all and --again do not go together"));
    }
    if (args.all || args.again)
        && (args.app.is_some() || args.list || args.sign_in || args.run.is_some())
    {
        return Err(refuse(
            "--all and --again are for every app: leave out the app, --list, --sign-in and --run",
        ));
    }
    if args.list && (args.events || args.no_sign_in || args.sign_in || args.run.is_some()) {
        return Err(refuse(
            "--list only shows the apps: leave out --events, --run, --sign-in and --no-sign-in",
        ));
    }
    if args.sign_in && args.run.is_some() {
        return Err(refuse(
            "--sign-in signs in an app that is set up: leave out --run",
        ));
    }
    if !args.parts.is_empty() {
        if args.app.is_none() {
            return Err(refuse(
                "--part needs the app: archestra connect <app> --part <part>",
            ));
        }
        if args.list || args.all || args.again || args.sign_in || args.run.is_some() {
            return Err(refuse(
                "--part turns on parts of one app: leave out --list, --all, --again, --sign-in and --run",
            ));
        }
    }
    if args.sign_in {
        if args.app.is_none() {
            return Err(refuse(
                "--sign-in needs the app: archestra connect <app> --sign-in",
            ));
        }
        if args.no_sign_in {
            return Err(refuse("--sign-in and --no-sign-in do not go together"));
        }
        if args.url.is_some() || args.context.is_some() || args.host.is_some() || args.no_open {
            return Err(refuse(
                "--sign-in uses the Archestra that the app is connected to: leave out --url, --context, --host and --no-open",
            ));
        }
    }
    Ok(Invocation::Run(Command::Connect(args)))
}

/// `archestra login`: a connect of every app, signed in by its approval.
fn parse_login(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Login,
        text: text.to_owned(),
    };
    let mut args = ConnectArgs {
        login: true,
        yes: true,
        ..ConnectArgs::default()
    };
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => args.url = Some(arguments.next().ok_or(refuse("--url needs a value"))?),
            "--context" => {
                args.context = Some(arguments.next().ok_or(refuse("--context needs a name"))?);
            }
            "--host" => args.host = Some(arguments.next().ok_or(refuse("--host needs a host"))?),
            "--no-open" => args.no_open = true,
            "--setup-code" => {
                args.setup_code = Some(
                    arguments
                        .next()
                        .ok_or(refuse("--setup-code needs the code"))?,
                );
            }
            // For the tray icon: not in the help.
            "--events" => args.events = true,
            CANCEL_OPTION => args.cancel_on_stdin = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Login)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Login,
                    argument,
                });
            }
        }
    }
    if more_than_one(&args.url, &args.context, &args.host) {
        return Err(refuse(URL_AND_CONTEXT));
    }
    args.setup_code = setup_code_of(
        args.setup_code.take(),
        std::env::var(archestra_desktop::grant::SETUP_CODE_ENV).ok(),
    );
    Ok(Invocation::Run(Command::Connect(args)))
}

/// The setup code of `archestra login` and `archestra bridge start`: the one
/// typed with `--setup-code`, else the one in the environment
/// (`ARCHESTRA_SETUP_CODE`), where the command copied from Archestra and a
/// program that runs the login put it, never on the command line.
fn setup_code_of(flag: Option<String>, env: Option<String>) -> Option<String> {
    flag.or(env.filter(|code| !code.is_empty()))
}

/// `archestra logout`.
fn parse_logout(
    command: Help,
    mut arguments: impl Iterator<Item = String>,
) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command,
        text: text.to_owned(),
    };
    let mut args = LogoutArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => args.url = Some(arguments.next().ok_or(refuse("--url needs a value"))?),
            "--context" => {
                args.context = Some(arguments.next().ok_or(refuse("--context needs a name"))?);
            }
            "--host" => args.host = Some(arguments.next().ok_or(refuse("--host needs a host"))?),
            "--local" if command == Help::Logout => args.local = true,
            "-h" | "--help" => return Ok(Invocation::Help(command)),
            _ => return Err(CliError::UnknownArgument { command, argument }),
        }
    }
    if more_than_one(&args.url, &args.context, &args.host) {
        return Err(refuse(URL_AND_CONTEXT));
    }
    Ok(Invocation::Run(Command::Logout(args)))
}

/// `archestra parts [on|off <part>] [--url|--context|--host] [--grant-only]`.
fn parse_parts(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Parts,
        text: text.to_owned(),
    };
    let mut args = PartsArgs {
        set: None,
        url: None,
        context: None,
        host: None,
        grant_only: false,
    };
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "on" | "off" if args.set.is_none() => {
                let named = arguments
                    .next()
                    .ok_or(refuse("name the part: proxy, tools, skills or plugins"))?;
                let part = Part::from_name(&named)
                    .filter(|part| choice::CHOOSABLE.contains(part))
                    .ok_or(refuse("a part is proxy, tools, skills or plugins"))?;
                args.set = Some((part, argument == "on"));
            }
            "--url" => args.url = Some(arguments.next().ok_or(refuse("--url needs a value"))?),
            "--context" => {
                args.context = Some(arguments.next().ok_or(refuse("--context needs a name"))?);
            }
            "--host" => args.host = Some(arguments.next().ok_or(refuse("--host needs a host"))?),
            // For the tray icon: not in the help.
            "--grant-only" => args.grant_only = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Parts)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Parts,
                    argument,
                });
            }
        }
    }
    if more_than_one(&args.url, &args.context, &args.host) {
        return Err(refuse(URL_AND_CONTEXT));
    }
    Ok(Invocation::Run(Command::Parts(args)))
}

/// `archestra token --url <url> --for mcp|llm [--resource <url>] [--format headers|raw]`.
fn parse_token(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Token,
        text: text.to_owned(),
    };
    let (mut url, mut purpose, mut resource, mut lasting) = (None, None, None, None);
    let mut format = TokenFormat::Headers;
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => url = Some(arguments.next().ok_or(refuse("--url needs a value"))?),
            "--for" => {
                purpose = Some(match arguments.next().as_deref() {
                    Some("mcp") => TokenFor::Mcp,
                    Some("llm") => TokenFor::Llm,
                    Some("claude-desktop") => TokenFor::ClaudeDesktop,
                    _ => return Err(refuse("--for takes mcp, llm or claude-desktop")),
                });
            }
            "--resource" => {
                resource = Some(arguments.next().ok_or(refuse("--resource needs a value"))?);
            }
            "--format" => {
                format = match arguments.next().as_deref() {
                    Some("headers") => TokenFormat::Headers,
                    Some("raw") => TokenFormat::Raw,
                    _ => return Err(refuse("--format takes headers or raw")),
                };
            }
            "--lasting" => {
                lasting = Some(
                    arguments
                        .next()
                        .and_then(|seconds| seconds.parse::<u64>().ok())
                        .ok_or(refuse("--lasting takes a number of seconds"))?,
                );
            }
            "-h" | "--help" => return Ok(Invocation::Help(Help::Token)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Token,
                    argument,
                });
            }
        }
    }
    let url = url.ok_or(refuse("--url is necessary"))?;
    let purpose = purpose.ok_or(refuse("--for is necessary"))?;
    if purpose == TokenFor::Mcp && resource.is_none() {
        return Err(refuse("--for mcp needs --resource"));
    }
    Ok(Invocation::Run(Command::Token(TokenArgs {
        url,
        purpose,
        resource,
        format,
        lasting,
    })))
}

/// `archestra mcp-gateway --url <url> --resource <url>`.
fn parse_mcp_gateway(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::McpGateway,
        text: text.to_owned(),
    };
    let (mut url, mut resource) = (None, None);
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => url = Some(arguments.next().ok_or(refuse("--url needs a value"))?),
            "--resource" => {
                resource = Some(arguments.next().ok_or(refuse("--resource needs a value"))?);
            }
            "-h" | "--help" => return Ok(Invocation::Help(Help::McpGateway)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::McpGateway,
                    argument,
                });
            }
        }
    }
    Ok(Invocation::Run(Command::McpGateway(GatewayArgs {
        url: url.ok_or(refuse("--url is necessary"))?,
        resource: resource.ok_or(refuse("--resource is necessary"))?,
    })))
}

/// `archestra --no-llm-proxy claude|codex [<args>]`: every word after the
/// app is the app's.
fn parse_run_app(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    match arguments.next().as_deref() {
        Some(app @ ("claude" | "codex")) => Ok(Invocation::Run(Command::RunApp(RunAppArgs {
            app: app.to_owned(),
            args: arguments.map(Into::into).collect(),
        }))),
        _ => Err(CliError::Apps {
            command: Help::Main,
            text: "--no-llm-proxy needs the app: archestra --no-llm-proxy claude, or archestra --no-llm-proxy codex".to_owned(),
        }),
    }
}

const URL_AND_CONTEXT: &str = "--url, --context and --host do not go together: give one of them";

/// Two or more of `--url`, `--context` and `--host`.
fn more_than_one(url: &Option<String>, context: &Option<String>, host: &Option<String>) -> bool {
    [url, context, host]
        .iter()
        .filter(|value| value.is_some())
        .count()
        > 1
}

/// `archestra status [--json]`.
fn parse_status(arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let mut json = false;
    for argument in arguments {
        match argument.as_str() {
            "--json" => json = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Status)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Status,
                    argument,
                });
            }
        }
    }
    Ok(Invocation::Run(Command::Status { json }))
}

/// `archestra update [--check] [--context <name> | --host <host> | --url <url>]
/// [--events]`.
fn parse_update(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Update,
        text: text.to_owned(),
    };
    let mut args = UpdateArgs::default();
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--url" => args.url = Some(arguments.next().ok_or(refuse("--url needs a value"))?),
            "--context" => {
                args.context = Some(arguments.next().ok_or(refuse("--context needs a name"))?);
            }
            "--host" => args.host = Some(arguments.next().ok_or(refuse("--host needs a host"))?),
            "--check" => args.check = true,
            "--events" => args.events = true,
            "--auto" => args.auto = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Update)),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Update,
                    argument,
                });
            }
        }
    }
    if more_than_one(&args.url, &args.context, &args.host) {
        return Err(refuse(URL_AND_CONTEXT));
    }
    Ok(Invocation::Run(Command::Update(args)))
}

/// `archestra context [list [--json] | use <name> | add <file or url>
/// [--name <name>] [--use] | rename <name> <new name> | remove <name>]`.
fn parse_context(arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: String| CliError::Apps {
        command: Help::Context,
        text,
    };
    let mut words = Vec::new();
    let (mut json, mut name, mut use_it, mut events) = (false, None, false, false);
    let mut cancel_on_stdin = false;
    let mut arguments = arguments;
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "-h" | "--help" => return Ok(Invocation::Help(Help::Context)),
            "--json" => json = true,
            "--use" => use_it = true,
            // For the tray icon: not in the help.
            "--events" => events = true,
            // For the tray icon: its Cancel asks a move of the clients to
            // take itself back. Not in the help.
            CANCEL_OPTION => cancel_on_stdin = true,
            // Accepted, as by the commands that once asked: nothing asks.
            "--yes" | "-y" => {}
            "--name" => {
                let given = arguments.next();
                name = Some(given.ok_or_else(|| refuse("--name needs a name".to_owned()))?);
            }
            option if option.starts_with('-') && option.len() > 1 => {
                return Err(CliError::UnknownArgument {
                    command: Help::Context,
                    argument,
                });
            }
            _ => words.push(argument),
        }
    }
    let mut words = words.into_iter();
    let action = words.next();
    // The words of the action, in order: a missing one is `None`.
    let mut given = [words.next(), words.next()].into_iter();
    let mut needs = |what: &str| {
        given.next().flatten().ok_or_else(|| {
            refuse(format!(
                "`archestra context {}` needs {what}",
                action.as_deref().unwrap_or_default()
            ))
        })
    };
    let command = match action.as_deref() {
        None if json => ContextCommand::List { json },
        None => ContextCommand::Show,
        Some("list") => ContextCommand::List { json },
        Some("use") => ContextCommand::Use {
            name: needs("the name of a context")?,
        },
        Some("connect") => ContextCommand::Connect {
            name: needs("").ok(),
        },
        Some("disconnect") => ContextCommand::Disconnect {
            name: needs("").ok(),
        },
        Some("add") => ContextCommand::Add {
            target: needs("a context file or an address")?,
            name: name.clone(),
            use_it,
        },
        Some("rename") => ContextCommand::Rename {
            name: needs("the name of a context")?,
            new_name: needs("the new name")?,
        },
        Some("remove") => ContextCommand::Remove {
            name: needs("the name of a context")?,
        },
        Some(_) => {
            return Err(CliError::UnknownArgument {
                command: Help::Context,
                argument: action.unwrap_or_default(),
            });
        }
    };
    let used = |given: bool, by: bool| !given || by;
    let moves = matches!(
        command,
        ContextCommand::Use { .. }
            | ContextCommand::Connect { .. }
            | ContextCommand::Disconnect { .. }
            | ContextCommand::Add { .. }
    );
    let cancels = matches!(
        command,
        ContextCommand::Use { .. }
            | ContextCommand::Connect { .. }
            | ContextCommand::Disconnect { .. }
    );
    let fits = used(json, matches!(command, ContextCommand::List { .. }))
        && used(
            name.is_some() || use_it,
            matches!(command, ContextCommand::Add { .. }),
        )
        && used(events, moves)
        && used(cancel_on_stdin, cancels);
    if let Some(extra) = given.flatten().next().or_else(|| words.next()) {
        return Err(CliError::UnknownArgument {
            command: Help::Context,
            argument: extra,
        });
    }
    if !fits {
        return Err(refuse(
            "--json goes with `list`, and --name and --use go with `add`".to_owned(),
        ));
    }
    Ok(Invocation::Run(Command::Context {
        command,
        events,
        cancel_on_stdin,
    }))
}

fn parse_disconnect(arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Disconnect,
        text: text.to_owned(),
    };
    let mut args = DisconnectArgs::default();
    let mut arguments = arguments;
    while let Some(argument) = arguments.next() {
        match argument.as_str() {
            "--yes" | "-y" => args.yes = true,
            "--all" => args.all = true,
            "--forget" => args.forget = true,
            "--part" => {
                let name = arguments.next().ok_or(refuse(PART_NEEDS_NAME))?;
                push_part(&mut args.parts, &name).map_err(|text| refuse(&text))?;
            }
            "--list" => args.list = true,
            "--json" => args.json = true,
            // For the tray icon: not in the help.
            "--events" => args.events = true,
            // For the tray icon: its Cancel asks the run to take itself
            // back. Not in the help.
            CANCEL_OPTION => args.cancel_on_stdin = true,
            "-h" | "--help" => return Ok(Invocation::Help(Help::Disconnect)),
            app if !app.starts_with('-') && args.app.is_none() => args.app = Some(argument),
            _ => {
                return Err(CliError::UnknownArgument {
                    command: Help::Disconnect,
                    argument,
                });
            }
        }
    }
    if args.json && !args.list {
        return Err(refuse("--json goes with --list"));
    }
    if args.list && args.app.is_some() {
        return Err(refuse(
            "--list shows every connected app: leave the app out",
        ));
    }
    if args.all && (args.app.is_some() || args.forget) {
        return Err(refuse(
            "--all disconnects every app of the connected Archestra and keeps the setups: leave out the app and --forget",
        ));
    }
    if args.list && (args.events || args.all || args.forget) {
        return Err(refuse(
            "--list only shows the apps: leave out --events, --all and --forget",
        ));
    }
    if !args.parts.is_empty() {
        if args.app.is_none() {
            return Err(refuse(
                "--part needs the app: archestra disconnect <app> --part <part>",
            ));
        }
        if args.list || args.all || args.forget {
            return Err(refuse(
                "--part turns off parts of one app: leave out --list, --all and --forget",
            ));
        }
    }
    Ok(Invocation::Run(Command::Disconnect(args)))
}

const PART_NEEDS_NAME: &str = "--part needs a part: tools, proxy, skills, plugins or launch";

/// Adds the part that `name` names, once. Besides the names of a plan, the
/// words a person may use for one: `gateway` and `mcp` for the tools of the
/// MCP gateway, `llm-proxy` for the proxy.
fn push_part(parts: &mut Vec<Part>, name: &str) -> Result<(), String> {
    let part = match name.to_ascii_lowercase().as_str() {
        "gateway" | "mcp" | "mcp-gateway" => Some(Part::Tools),
        "llm-proxy" | "llm" => Some(Part::Proxy),
        other => Part::from_name(other),
    }
    .ok_or_else(|| format!("{name} is not a part: use tools, proxy, skills, plugins or launch"))?;
    if !parts.contains(&part) {
        parts.push(part);
    }
    Ok(())
}

/// `archestra dev apply-plan <plan.json>` and `archestra dev undo <app>`.
#[cfg(feature = "dev-commands")]
fn parse_dev(mut arguments: impl Iterator<Item = String>) -> Result<Invocation, CliError> {
    let refuse = |text: &str| CliError::Apps {
        command: Help::Dev,
        text: text.to_owned(),
    };
    let is_help = |word: &str| word == "-h" || word == "--help";
    let action = arguments
        .next()
        .ok_or_else(|| refuse("`archestra dev` needs an action: apply-plan, undo or terminal"))?;
    let (needs, make): (&str, fn(String) -> Command) = match action.as_str() {
        word if is_help(word) => return Ok(Invocation::Help(Help::Dev)),
        "terminal" => {
            let mut arguments = arguments.peekable();
            let wait = arguments.next_if(|word| word == "--wait").is_some();
            return no_more_arguments(Help::Dev, Command::DevTerminal { wait }, arguments);
        }
        "apply-plan" => ("the plan file", |plan| {
            Command::DevApplyPlan(PathBuf::from(plan))
        }),
        "undo" => ("the app", Command::DevUndo),
        _ => {
            return Err(CliError::UnknownArgument {
                command: Help::Dev,
                argument: action,
            });
        }
    };
    match arguments.next() {
        Some(word) if is_help(&word) => Ok(Invocation::Help(Help::Dev)),
        Some(value) => no_more_arguments(Help::Dev, make(value), arguments),
        None => Err(refuse(&format!("`archestra dev {action}` needs {needs}"))),
    }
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
const ROOMS_VALUES: [&str; 10] = [
    "--timeout",
    "--session",
    "--url",
    "--context",
    "--host",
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
        "connect" => {
            let (url, context, host) = (
                words.value("--url"),
                words.value("--context"),
                words.value("--host"),
            );
            if more_than_one(&url, &context, &host) {
                return Err(CliError::Rooms(URL_AND_CONTEXT.to_owned()));
            }
            RoomsCommand::Connect { url, context, host }
        }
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
                ..StartArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["bridge", "start", "--setup-code"]),
            Err(CliError::MissingValue("--setup-code"))
        );
    }

    #[test]
    fn link_takes_one_link_and_the_mark_of_the_os() {
        let link = "archestra://connect?url=https%3A%2F%2Fa.example.com";
        assert_eq!(
            parse_strs(&["link", link]),
            Ok(Invocation::Run(Command::Link {
                link: link.to_owned(),
                from_os: false,
            }))
        );
        assert_eq!(
            parse_strs(&["link", "--from-os", link]),
            Ok(Invocation::Run(Command::Link {
                link: link.to_owned(),
                from_os: true,
            }))
        );
        for wrong in [
            &["link"][..],
            &["link", "--from-os"],
            &["link", link, link],
            &["link", "--help"],
            &["link", "--from-os", "--from-os", link],
        ] {
            assert!(parse_strs(wrong).is_err(), "{wrong:?}");
        }
        // The help does not show it.
        assert!(!Help::Main.shown(ROOMS_ON).contains("  link"));
    }

    #[test]
    fn bridge_start_takes_a_context_or_an_address() {
        assert_eq!(
            parse_strs(&["bridge", "start", "--context", "staging"]),
            Ok(Invocation::Run(Command::BridgeStart(StartArgs {
                context: Some("staging".to_owned()),
                ..StartArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["bridge", "start", "--context"]),
            Err(CliError::MissingValue("--context"))
        );
        let both = parse_strs(&[
            "bridge",
            "start",
            "--url",
            "https://a.example.com",
            "--context",
            "staging",
        ])
        .expect_err("an error");
        assert_eq!(both.to_string(), URL_AND_CONTEXT);
        assert_eq!(both.help(), Help::BridgeStart);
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
    fn there_is_no_auto_start_command() {
        for command in [
            &["enable-auto-start"][..],
            &["disable-auto-start"],
            &["bridge", "enable-auto-start"],
        ] {
            assert!(parse_strs(command).is_err(), "{command:?}");
        }
        assert!(!MAIN_HELP.contains("auto-start"));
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
    fn update_is_for_the_program_and_takes_a_context_or_an_address() {
        assert_eq!(
            parse_strs(&["update"]),
            Ok(Invocation::Run(Command::Update(UpdateArgs::default())))
        );
        assert_eq!(
            parse_strs(&["update", "--context", "staging"]),
            Ok(Invocation::Run(Command::Update(UpdateArgs {
                context: Some("staging".to_owned()),
                ..UpdateArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["update", "--url", "https://a.example.com"]),
            Ok(Invocation::Run(Command::Update(UpdateArgs {
                url: Some("https://a.example.com".to_owned()),
                ..UpdateArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["update", "--check", "--events"]),
            Ok(Invocation::Run(Command::Update(UpdateArgs {
                check: true,
                events: true,
                ..UpdateArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["update", "--events", "--auto"]),
            Ok(Invocation::Run(Command::Update(UpdateArgs {
                events: true,
                auto: true,
                ..UpdateArgs::default()
            })))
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
        for wrong in [
            &["update", "--url", "https://a.example.com", "--context", "a"][..],
            &["update", "--context"],
            &["update", "--url"],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert!(matches!(error, CliError::Apps { .. }), "{wrong:?}");
            assert_eq!(error.help(), Help::Update);
        }
    }

    #[test]
    fn context_takes_each_of_its_actions() {
        let run = |command| {
            Ok(Invocation::Run(Command::Context {
                command,
                events: false,
                cancel_on_stdin: false,
            }))
        };
        assert_eq!(parse_strs(&["context"]), run(ContextCommand::Show));
        assert_eq!(
            parse_strs(&["context", "list"]),
            run(ContextCommand::List { json: false })
        );
        for json in [&["context", "list", "--json"][..], &["context", "--json"]] {
            assert_eq!(parse_strs(json), run(ContextCommand::List { json: true }));
        }
        assert_eq!(
            parse_strs(&["context", "use", "staging"]),
            run(ContextCommand::Use {
                name: "staging".to_owned()
            })
        );
        assert_eq!(
            parse_strs(&["context", "add", "https://staging.example.com"]),
            run(ContextCommand::Add {
                target: "https://staging.example.com".to_owned(),
                name: None,
                use_it: false,
            })
        );
        assert_eq!(
            parse_strs(&[
                "context",
                "add",
                "archestra-context.json",
                "--name",
                "staging",
                "--use"
            ]),
            run(ContextCommand::Add {
                target: "archestra-context.json".to_owned(),
                name: Some("staging".to_owned()),
                use_it: true,
            })
        );
        assert_eq!(
            parse_strs(&["context", "rename", "a", "b"]),
            run(ContextCommand::Rename {
                name: "a".to_owned(),
                new_name: "b".to_owned()
            })
        );
        assert_eq!(
            parse_strs(&["context", "remove", "staging"]),
            run(ContextCommand::Remove {
                name: "staging".to_owned()
            })
        );
        for (words, name) in [
            (&["context", "connect"][..], None),
            (&["context", "connect", "staging"], Some("staging")),
            (&["context", "connect", "staging", "--yes"], Some("staging")),
        ] {
            assert_eq!(
                parse_strs(words),
                run(ContextCommand::Connect {
                    name: name.map(str::to_owned)
                })
            );
        }
        assert_eq!(
            parse_strs(&["context", "disconnect"]),
            run(ContextCommand::Disconnect { name: None })
        );
        assert_eq!(
            parse_strs(&["context", "disconnect", "staging", "--events"]),
            Ok(Invocation::Run(Command::Context {
                command: ContextCommand::Disconnect {
                    name: Some("staging".to_owned())
                },
                events: true,
                cancel_on_stdin: false,
            }))
        );
        for help in [&["context", "--help"][..], &["context", "use", "a", "-h"]] {
            assert_eq!(parse_strs(help), Ok(Invocation::Help(Help::Context)));
        }
        for wrong in [
            &["context", "use"][..],
            &["context", "add"],
            &["context", "rename", "a"],
            &["context", "remove"],
            &["context", "use", "a", "--json"],
            &["context", "list", "--use"],
            &["context", "list", "--events"],
            &["context", "rename", "a", "b", "--events"],
            &["context", "add", "https://a.example.com", "--name"],
            &["context", "list", "--cancel-on-stdin"],
            &["context", "remove", "a", "--cancel-on-stdin"],
            &[
                "context",
                "add",
                "https://a.example.com",
                "--cancel-on-stdin",
            ],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert!(
                matches!(error, CliError::Apps { .. }),
                "{wrong:?}: {error:?}"
            );
            assert_eq!(error.help(), Help::Context);
        }
        for wrong in [
            &["context", "switch", "a"][..],
            &["context", "use", "a", "b"],
            &["context", "connect", "a", "b"],
            &["context", "disconnect", "a", "b"],
            &["context", "list", "--all"],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert!(
                matches!(
                    error,
                    CliError::UnknownArgument {
                        command: Help::Context,
                        ..
                    }
                ),
                "{wrong:?}: {error:?}"
            );
        }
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
    fn setup_takes_no_arguments() {
        assert_eq!(
            parse_strs(&["setup"]),
            Ok(Invocation::Run(Command::Setup {
                by_double_click: false
            }))
        );
        assert_eq!(
            parse_strs(&["setup", "--help"]),
            Ok(Invocation::Help(Help::Setup))
        );
        assert_eq!(
            parse_strs(&["setup", "claude-code"]),
            Err(CliError::UnknownArgument {
                command: Help::Setup,
                argument: "claude-code".to_owned()
            })
        );
        assert!(Help::Main.shown(Enabled::default()).contains("\n  setup "));
    }

    #[test]
    fn tray_starts_the_tray_icon_where_the_system_has_one() {
        assert_eq!(
            parse_strs(&["tray"]),
            Ok(Invocation::Run(Command::Tray(TrayArgs::default())))
        );
        assert_eq!(
            parse_strs(&["tray", "--foreground", "--after-setup"]),
            Ok(Invocation::Run(Command::Tray(TrayArgs {
                foreground: true,
                after_setup: true,
                after_update: false,
                from_menu: false,
            })))
        );
        assert_eq!(
            parse_strs(&["tray", "--foreground", "--after-update"]),
            Ok(Invocation::Run(Command::Tray(TrayArgs {
                foreground: true,
                after_setup: false,
                after_update: true,
                from_menu: false,
            })))
        );
        assert_eq!(
            parse_strs(&["tray", "--foreground", "--from-menu"]),
            Ok(Invocation::Run(Command::Tray(TrayArgs {
                foreground: true,
                from_menu: true,
                ..TrayArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["tray", "-h"]),
            Ok(Invocation::Help(Help::Tray))
        );
        let error = parse_strs(&["tray", "--background"]).expect_err("unknown");
        assert_eq!(
            error.to_string(),
            "unknown argument of `archestra tray`: --background"
        );
        assert_eq!(error.help(), Help::Tray);
        assert!(TRAY_HELP.starts_with("Usage: archestra tray [options]\n"));
        assert!(!TRAY_HELP.contains("--after-"));
        // Only where this computer has a tray icon: Windows, and a Linux
        // desktop with a tray.
        let offered = archestra_desktop::tray::offered();
        assert_eq!(
            Help::Main.shown(Enabled::default()).contains("\n  tray "),
            offered
        );
        assert_eq!(Help::Main.shown(ROOMS_ON).contains("\n  tray "), offered);
        assert!(main_help_tray().contains(archestra_desktop::tray::PLACE));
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
        for word in ["bridge <action>", "start", "stop", "update", "uninstall"] {
            assert!(MAIN_HELP.contains(word), "{word}");
        }
        assert!(UPDATE_HELP.starts_with("Usage: archestra update [options]\n"));
        assert!(CONTEXT_HELP.starts_with("Usage: archestra context"));
        assert!(MAIN_HELP.contains("  context "));
        assert!(BRIDGE_HELP.starts_with("Usage: archestra bridge <action>"));
        assert!(START_HELP.starts_with("Usage: archestra bridge start"));
        assert!(STOP_HELP.starts_with("Usage: archestra bridge stop"));
        assert!(UNINSTALL_HELP.starts_with("Usage: archestra uninstall\n"));
    }

    const ROOMS_ON: Enabled = Enabled { rooms: true };

    /// `--url` is in the help only where the option itself is described:
    /// no help shows a command with an address.
    #[test]
    fn no_help_shows_a_command_with_an_address() {
        for help in [
            Help::Main,
            Help::Connect,
            Help::Disconnect,
            Help::Bridge,
            Help::BridgeStart,
            Help::BridgeStop,
            Help::BridgeStatus,
            Help::Context,
            Help::Tray,
            Help::Status,
            Help::Update,
            Help::Uninstall,
            Help::Setup,
            Help::Rooms,
        ] {
            for line in help.shown(ROOMS_ON).lines() {
                if line.contains("--url") {
                    assert!(
                        line.trim_start().starts_with("--url <url>"),
                        "{help}: {line}"
                    );
                }
                assert!(!line.contains("archestra.example.com"), "{help}: {line}");
            }
        }
    }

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
            &[
                "rooms",
                "connect",
                "--url",
                "https://a.example.com",
                "--context",
                "a",
            ],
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

    #[test]
    fn rooms_connect_uses_the_current_context_unless_told_otherwise() {
        let connect = |url: Option<&str>, context: Option<&str>| {
            rooms(
                RoomsCommand::Connect {
                    url: url.map(str::to_owned),
                    context: context.map(str::to_owned),
                    host: None,
                },
                None,
            )
        };
        assert_eq!(parse_rooms_strs(&["rooms", "connect"]), connect(None, None));
        assert_eq!(
            parse_rooms_strs(&["rooms", "connect", "--context", "staging"]),
            connect(None, Some("staging"))
        );
        assert_eq!(
            parse_rooms_strs(&["rooms", "connect", "--url", "https://a.example.com"]),
            connect(Some("https://a.example.com"), None)
        );
        assert_eq!(
            parse_rooms_strs(&["rooms", "list", "--context", "staging"]),
            Err(CliError::Rooms(
                "`archestra rooms list` does not take --context".to_owned()
            ))
        );
    }

    #[test]
    fn status_prints_the_menu_and_takes_json() {
        assert_eq!(
            parse_strs(&["status"]),
            Ok(Invocation::Run(Command::Status { json: false }))
        );
        assert_eq!(
            parse_strs(&["status", "--json"]),
            Ok(Invocation::Run(Command::Status { json: true }))
        );
        assert_eq!(
            parse_strs(&["status", "--help"]),
            Ok(Invocation::Help(Help::Status))
        );
        assert_eq!(
            parse_strs(&["status", "claude-code"]),
            Err(CliError::UnknownArgument {
                command: Help::Status,
                argument: "claude-code".to_owned(),
            })
        );
    }

    #[test]
    fn part_turns_parts_of_one_app_on_and_off() {
        assert_eq!(
            parse_strs(&["connect", "claude-code", "--part", "proxy", "--part", "MCP"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                app: Some("claude-code".to_owned()),
                parts: vec![Part::Proxy, Part::Tools],
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&[
                "disconnect",
                "claude-code",
                "--part",
                "llm-proxy",
                "--part",
                "proxy"
            ]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                app: Some("claude-code".to_owned()),
                parts: vec![Part::Proxy],
                ..DisconnectArgs::default()
            })))
        );
        let refused = |arguments: &[&str]| match parse_strs(arguments) {
            Err(CliError::Apps { text, .. }) => text,
            other => panic!("{arguments:?}: {other:?}"),
        };
        assert!(refused(&["connect", "--part", "proxy"]).contains("needs the app"));
        assert!(refused(&["disconnect", "--part", "proxy"]).contains("needs the app"));
        assert!(refused(&["connect", "claude-code", "--part"]).contains("needs a part"));
        assert!(
            refused(&["connect", "claude-code", "--part", "mail"]).contains("mail is not a part")
        );
        assert!(
            refused(&["connect", "claude-code", "--part", "tools", "--sign-in"])
                .contains("leave out")
        );
        assert!(
            refused(&["disconnect", "claude-code", "--part", "tools", "--forget"])
                .contains("leave out")
        );
    }

    #[test]
    fn connect_takes_an_app_and_its_options() {
        assert_eq!(
            parse_strs(&["connect"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs::default())))
        );
        assert_eq!(
            parse_strs(&[
                "connect",
                "--url",
                "https://a.example.com",
                "claude-code",
                "--yes",
                "--no-open",
            ]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                app: Some("claude-code".to_owned()),
                url: Some("https://a.example.com".to_owned()),
                yes: true,
                no_open: true,
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["connect", "--context", "staging", "claude-code"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                app: Some("claude-code".to_owned()),
                context: Some("staging".to_owned()),
                ..ConnectArgs::default()
            })))
        );
        // The command of the Connect page names the deployment by its host.
        assert_eq!(
            parse_strs(&["connect", "claude-code", "--host", "127.0.0.1:3611"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                app: Some("claude-code".to_owned()),
                host: Some("127.0.0.1:3611".to_owned()),
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["connect", "--list", "--json"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                list: true,
                json: true,
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["connect", "cursor", "-h"]),
            Ok(Invocation::Help(Help::Connect))
        );
        // What does not fit together is an error, never ignored.
        for wrong in [
            &["connect", "--json"][..],
            &["connect", "claude-code", "--list"],
            &["connect", "--url"],
            &["connect", "--context"],
            &[
                "connect",
                "--url",
                "https://a.example.com",
                "--context",
                "staging",
            ],
            &["connect", "--host"],
            &["connect", "--context", "staging", "--host", "a.example.com"],
            &[
                "connect",
                "--url",
                "https://a.example.com",
                "--host",
                "a.example.com",
            ],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert!(
                matches!(error, CliError::Apps { .. }),
                "{wrong:?}: {error:?}"
            );
            assert_eq!(error.help(), Help::Connect);
        }
        // The setup code of the Connect page is gone: the run opens the
        // approval page.
        for wrong in [
            &["connect", "claude-code", "cursor"][..],
            &["connect", "--force"],
            &[
                "connect",
                "claude-code",
                "--setup-code",
                "AbCdEfGhIjKlMnOpQrSt_-",
            ],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert!(
                matches!(
                    error,
                    CliError::UnknownArgument {
                        command: Help::Connect,
                        ..
                    }
                ),
                "{wrong:?}: {error:?}"
            );
        }
    }

    /// The setup code a program that runs the login hands over in the
    /// environment, where `ps` does not show it.
    #[test]
    fn the_setup_code_of_a_login_comes_typed_or_from_the_environment() {
        let typed = Some("typed".to_owned());
        let handed = Some("handed".to_owned());
        assert_eq!(setup_code_of(typed.clone(), handed.clone()), typed);
        assert_eq!(setup_code_of(None, handed.clone()), handed);
        assert_eq!(setup_code_of(None, Some(String::new())), None);
        assert_eq!(setup_code_of(None, None), None);
    }

    /// The sign-in options, and `--events` for the tray icon (not in the
    /// help).
    #[test]
    fn login_is_a_connect_of_every_app_with_the_sign_in() {
        assert_eq!(
            parse_strs(&["login"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                login: true,
                yes: true,
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["login", "--host", "a.example.com", "--no-open"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                login: true,
                yes: true,
                host: Some("a.example.com".to_owned()),
                no_open: true,
                ..ConnectArgs::default()
            })))
        );
        // The login command copied from Archestra carries a setup code.
        assert_eq!(
            parse_strs(&[
                "login",
                "--url",
                "https://a.example.com",
                "--setup-code",
                "AbCdEfGhIjKlMnOpQrSt_-"
            ]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                login: true,
                yes: true,
                url: Some("https://a.example.com".to_owned()),
                setup_code: Some("AbCdEfGhIjKlMnOpQrSt_-".to_owned()),
                ..ConnectArgs::default()
            })))
        );
        assert!(matches!(
            parse_strs(&["login", "--setup-code"]),
            Err(CliError::Apps {
                command: Help::Login,
                ..
            })
        ));
        assert_eq!(
            parse_strs(&["login", "-h"]),
            Ok(Invocation::Help(Help::Login))
        );
        assert!(matches!(
            parse_strs(&["login", "--url", "https://a.example.com", "--context", "x"]),
            Err(CliError::Apps {
                command: Help::Login,
                ..
            })
        ));
        // An app is not a word of login: it signs in every app.
        assert!(matches!(
            parse_strs(&["login", "claude-code"]),
            Err(CliError::UnknownArgument {
                command: Help::Login,
                ..
            })
        ));
    }

    #[test]
    fn logout_takes_the_deployment() {
        assert_eq!(
            parse_strs(&["logout", "--context", "staging"]),
            Ok(Invocation::Run(Command::Logout(LogoutArgs {
                context: Some("staging".to_owned()),
                ..LogoutArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["logout", "--local"]),
            Ok(Invocation::Run(Command::Logout(LogoutArgs {
                local: true,
                ..LogoutArgs::default()
            })))
        );
    }

    #[test]
    fn parts_shows_or_turns_a_part_on_or_off_for_every_app() {
        let parts = |set: Option<(Part, bool)>| PartsArgs {
            set,
            url: None,
            context: None,
            host: None,
            grant_only: false,
        };
        assert_eq!(
            parse_strs(&["parts"]),
            Ok(Invocation::Run(Command::Parts(parts(None))))
        );
        assert_eq!(
            parse_strs(&["parts", "off", "proxy"]),
            Ok(Invocation::Run(Command::Parts(parts(Some((
                Part::Proxy,
                false
            ))))))
        );
        assert_eq!(
            parse_strs(&["parts", "on", "tools", "--context", "lab", "--grant-only"]),
            Ok(Invocation::Run(Command::Parts(PartsArgs {
                context: Some("lab".to_owned()),
                grant_only: true,
                ..parts(Some((Part::Tools, true)))
            })))
        );
        // The launch check is no choice, and a part needs a name.
        for wrong in [&["parts", "off", "launch"][..], &["parts", "on"]] {
            assert!(
                matches!(
                    parse_strs(wrong),
                    Err(CliError::Apps {
                        command: Help::Parts,
                        ..
                    })
                ),
                "{wrong:?}"
            );
        }
        assert_eq!(
            parse_strs(&["parts", "--help"]),
            Ok(Invocation::Help(Help::Parts))
        );
    }

    #[test]
    fn mcp_gateway_takes_the_deployment_and_the_gateway_and_needs_both() {
        let url = "https://a.example.com";
        let gateway = "https://a.example.com/v1/mcp/1";
        assert_eq!(
            parse_strs(&["mcp-gateway", "--url", url, "--resource", gateway]),
            Ok(Invocation::Run(Command::McpGateway(GatewayArgs {
                url: url.to_owned(),
                resource: gateway.to_owned(),
            })))
        );
        assert_eq!(
            parse_strs(&["mcp-gateway", "--help"]),
            Ok(Invocation::Help(Help::McpGateway))
        );
        for words in [
            &["mcp-gateway"][..],
            &["mcp-gateway", "--url", url],
            &["mcp-gateway", "--resource", gateway],
            &["mcp-gateway", "--url", url, "--resource"],
        ] {
            assert!(
                matches!(
                    parse_strs(words),
                    Err(CliError::Apps {
                        command: Help::McpGateway,
                        ..
                    })
                ),
                "{words:?}"
            );
        }
        // An app runs it: it is not among the commands a person reads.
        assert!(!MAIN_HELP.contains("mcp-gateway"));
    }

    #[test]
    fn token_takes_the_purpose_the_resource_and_the_format() {
        assert_eq!(
            parse_strs(&["token", "--url", "https://a.example.com", "--for", "llm"]),
            Ok(Invocation::Run(Command::Token(TokenArgs {
                url: "https://a.example.com".to_owned(),
                purpose: TokenFor::Llm,
                resource: None,
                format: TokenFormat::Headers,
                lasting: None,
            })))
        );
        assert_eq!(
            parse_strs(&[
                "token",
                "--url",
                "https://a.example.com",
                "--for",
                "mcp",
                "--resource",
                "https://a.example.com/v1/mcp/1",
                "--format",
                "raw",
                "--lasting",
                "420",
            ]),
            Ok(Invocation::Run(Command::Token(TokenArgs {
                url: "https://a.example.com".to_owned(),
                purpose: TokenFor::Mcp,
                resource: Some("https://a.example.com/v1/mcp/1".to_owned()),
                format: TokenFormat::Raw,
                lasting: Some(420),
            })))
        );
        for words in [
            &["token", "--for", "llm"][..],
            &["token", "--url", "https://a.example.com"],
            &["token", "--url", "https://a.example.com", "--for", "mcp"],
            &["token", "--url", "https://a.example.com", "--for", "chat"],
            &[
                "token",
                "--url",
                "https://a.example.com",
                "--for",
                "llm",
                "--format",
                "env",
            ],
        ] {
            assert!(
                matches!(
                    parse_strs(words),
                    Err(CliError::Apps {
                        command: Help::Token,
                        ..
                    })
                ),
                "{words:?}"
            );
        }
    }

    #[test]
    fn no_llm_proxy_passes_every_later_word_to_the_app() {
        assert_eq!(
            parse_strs(&["--no-llm-proxy", "claude", "-p", "--help", "hi"]),
            Ok(Invocation::Run(Command::RunApp(RunAppArgs {
                app: "claude".to_owned(),
                args: vec!["-p".into(), "--help".into(), "hi".into()],
            })))
        );
        assert_eq!(
            parse_strs(&["--no-llm-proxy", "codex"]),
            Ok(Invocation::Run(Command::RunApp(RunAppArgs {
                app: "codex".to_owned(),
                args: Vec::new(),
            })))
        );
        for words in [&["--no-llm-proxy"][..], &["--no-llm-proxy", "cursor"]] {
            assert!(
                matches!(
                    parse_strs(words),
                    Err(CliError::Apps {
                        command: Help::Main,
                        ..
                    })
                ),
                "{words:?}"
            );
        }
    }

    #[test]
    fn connect_takes_the_sign_in_options_and_events() {
        let connect = |words: &[&str]| match parse_strs(words) {
            Ok(Invocation::Run(Command::Connect(args))) => Ok(args),
            other => Err(format!("{other:?}")),
        };
        assert_eq!(
            connect(&[
                "connect",
                "claude-code",
                "--yes",
                "--no-sign-in",
                "--events"
            ]),
            Ok(ConnectArgs {
                app: Some("claude-code".to_owned()),
                yes: true,
                no_sign_in: true,
                events: true,
                ..ConnectArgs::default()
            })
        );
        assert_eq!(
            connect(&["connect", "claude-code", "--sign-in", "--events"]),
            Ok(ConnectArgs {
                app: Some("claude-code".to_owned()),
                sign_in: true,
                events: true,
                ..ConnectArgs::default()
            })
        );
        assert!(CONNECT_HELP.contains("--no-sign-in") && CONNECT_HELP.contains("--sign-in"));
        assert!(!CONNECT_HELP.contains("--events") && !DISCONNECT_HELP.contains("--events"));
        for wrong in [
            &["connect", "--sign-in"][..],
            &["connect", "claude-code", "--sign-in", "--no-sign-in"],
            &[
                "connect",
                "claude-code",
                "--sign-in",
                "--url",
                "https://a.example.com",
            ],
            &["connect", "claude-code", "--sign-in", "--context", "acme"],
            &["connect", "--list", "--events"],
            &["connect", "--list", "--no-sign-in"],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert_eq!(error.help(), Help::Connect, "{wrong:?}");
        }
        assert_eq!(
            parse_strs(&["disconnect", "claude-code", "--yes", "--events"]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                app: Some("claude-code".to_owned()),
                yes: true,
                events: true,
                ..DisconnectArgs::default()
            })))
        );
        assert!(parse_strs(&["disconnect", "--list", "--events"]).is_err());
    }

    /// `--cancel-on-stdin`: the tray icon's Cancel of a connect, a
    /// disconnect, and a move of the clients of a deployment. Not in the
    /// help.
    #[test]
    fn the_runs_of_the_tray_icon_take_the_cancel_on_stdin() {
        assert_eq!(
            parse_strs(&["connect", "claude-code", "--yes", CANCEL_OPTION]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                app: Some("claude-code".to_owned()),
                yes: true,
                cancel_on_stdin: true,
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["disconnect", "claude-code", "--forget", CANCEL_OPTION]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                app: Some("claude-code".to_owned()),
                forget: true,
                cancel_on_stdin: true,
                ..DisconnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["disconnect", "--all", "--yes", CANCEL_OPTION]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                all: true,
                yes: true,
                cancel_on_stdin: true,
                ..DisconnectArgs::default()
            })))
        );
        let staging = || Some("staging".to_owned());
        for (words, command) in [
            (
                &["context", "use", "staging", "--events", CANCEL_OPTION][..],
                ContextCommand::Use {
                    name: "staging".to_owned(),
                },
            ),
            (
                &["context", "connect", "staging", "--events", CANCEL_OPTION],
                ContextCommand::Connect { name: staging() },
            ),
            (
                &[
                    "context",
                    "disconnect",
                    "staging",
                    "--events",
                    CANCEL_OPTION,
                ],
                ContextCommand::Disconnect { name: staging() },
            ),
        ] {
            assert_eq!(
                parse_strs(words),
                Ok(Invocation::Run(Command::Context {
                    command,
                    events: true,
                    cancel_on_stdin: true,
                })),
                "{words:?}"
            );
        }
        for help in [CONNECT_HELP, DISCONNECT_HELP, CONTEXT_HELP] {
            assert!(!help.contains(CANCEL_OPTION), "{help}");
        }
    }

    /// `--run`: the connect run of a link, as the tray icon passes it on.
    /// Not in the help.
    #[test]
    fn connect_takes_the_run_of_a_link() {
        const RUN: &str = "0123456789abcdef0123456789abcdef";
        assert_eq!(
            parse_strs(&["connect", "--yes", "--context", "lab", "--run", RUN]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                context: Some("lab".to_owned()),
                yes: true,
                run: Some(RUN.to_owned()),
                ..ConnectArgs::default()
            })))
        );
        assert!(!CONNECT_HELP.contains("--run"));
        let upper = RUN.to_uppercase();
        for wrong in [
            &["connect", "--run"][..],
            &["connect", "--run", "0123"],
            &["connect", "--run", &upper],
            &["connect", "--list", "--run", RUN],
            &["connect", "claude-code", "--sign-in", "--run", RUN],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert_eq!(error.help(), Help::Connect, "{wrong:?}");
        }
    }

    #[test]
    fn connect_takes_every_client_at_once() {
        assert_eq!(
            parse_strs(&["connect", "--all"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                all: true,
                ..ConnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["connect", "--again", "--context", "staging", "--events"]),
            Ok(Invocation::Run(Command::Connect(ConnectArgs {
                again: true,
                context: Some("staging".to_owned()),
                events: true,
                ..ConnectArgs::default()
            })))
        );
        for wrong in [
            &["connect", "--all", "--again"][..],
            &["connect", "claude-code", "--all"],
            &["connect", "claude-code", "--again"],
            &["connect", "--all", "--list"],
            &["connect", "--again", "--sign-in"],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert_eq!(error.help(), Help::Connect, "{wrong:?}");
        }
        for (help, words) in [
            (Help::Connect, &["--all", "--again"][..]),
            (Help::Disconnect, &["--all", "--forget"]),
            (Help::Context, &["connect [<name>]", "disconnect [<name>]"]),
        ] {
            let text = help.shown(ROOMS_ON);
            for word in words {
                assert!(text.contains(word), "{word} in {text}");
            }
        }
    }

    #[test]
    fn disconnect_takes_an_app_or_a_list() {
        assert_eq!(
            parse_strs(&["disconnect"]),
            Ok(Invocation::Run(Command::Disconnect(
                DisconnectArgs::default()
            )))
        );
        assert_eq!(
            parse_strs(&["disconnect", "claude-code", "--yes"]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                app: Some("claude-code".to_owned()),
                yes: true,
                ..DisconnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["disconnect", "--list", "--json"]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                list: true,
                json: true,
                ..DisconnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["disconnect", "--help"]),
            Ok(Invocation::Help(Help::Disconnect))
        );
        assert_eq!(
            parse_strs(&["disconnect", "--all", "--events"]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                all: true,
                events: true,
                ..DisconnectArgs::default()
            })))
        );
        assert_eq!(
            parse_strs(&["disconnect", "claude-code", "--forget"]),
            Ok(Invocation::Run(Command::Disconnect(DisconnectArgs {
                app: Some("claude-code".to_owned()),
                forget: true,
                ..DisconnectArgs::default()
            })))
        );
        for wrong in [
            &["disconnect", "--json"][..],
            &["disconnect", "claude-code", "--list"],
            &["disconnect", "claude-code", "--all"],
            &["disconnect", "--all", "--forget"],
            &["disconnect", "--list", "--all"],
            &["disconnect", "--list", "--forget"],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert_eq!(error.help(), Help::Disconnect, "{wrong:?}");
        }
        // A disconnect needs no address: each setup names its Archestra.
        assert!(matches!(
            parse_strs(&["disconnect", "--url", "https://a.example.com"]),
            Err(CliError::UnknownArgument {
                command: Help::Disconnect,
                ..
            })
        ));
    }

    /// A release build has no `archestra dev`: the word is an unknown
    /// command, and no help names it.
    #[cfg(not(feature = "dev-commands"))]
    #[test]
    fn dev_is_an_unknown_command_without_the_dev_commands_feature() {
        for words in [
            &["dev", "apply-plan", "plan.json"][..],
            &["dev", "undo", "claude-code"],
            &["dev", "--help"],
        ] {
            assert_eq!(
                parse_strs(words),
                Err(CliError::UnknownCommand("dev".to_owned())),
                "{words:?}"
            );
        }
        assert!(!Help::Main.shown(ROOMS_ON).contains("  dev "));
    }

    #[cfg(feature = "dev-commands")]
    #[test]
    fn dev_takes_a_plan_file_or_an_app() {
        assert_eq!(
            parse_strs(&["dev", "apply-plan", "/tmp/plan.json"]),
            Ok(Invocation::Run(Command::DevApplyPlan(PathBuf::from(
                "/tmp/plan.json"
            ))))
        );
        assert_eq!(
            parse_strs(&["dev", "undo", "claude-code"]),
            Ok(Invocation::Run(Command::DevUndo("claude-code".to_owned())))
        );
        assert_eq!(
            parse_strs(&["dev", "terminal"]),
            Ok(Invocation::Run(Command::DevTerminal { wait: false }))
        );
        assert_eq!(
            parse_strs(&["dev", "terminal", "--wait"]),
            Ok(Invocation::Run(Command::DevTerminal { wait: true }))
        );
        for help in [
            &["dev", "--help"][..],
            &["dev", "apply-plan", "-h"],
            &["dev", "undo", "claude-code", "--help"],
        ] {
            assert_eq!(
                parse_strs(help),
                Ok(Invocation::Help(Help::Dev)),
                "{help:?}"
            );
        }
        for wrong in [
            &["dev"][..],
            &["dev", "apply-plan"],
            &["dev", "undo"],
            &["dev", "connect", "claude-code"],
            &["dev", "undo", "claude-code", "cursor"],
        ] {
            let error = parse_strs(wrong).expect_err("an error");
            assert_eq!(error.help(), Help::Dev, "{wrong:?}");
        }
        // The main help does not name it: it is no command for a person.
        assert!(!Help::Main.shown(ROOMS_ON).contains("  dev "));
    }

    #[test]
    fn the_version_and_the_apps_are_shown() {
        assert_eq!(parse_strs(&["--version"]), Ok(Invocation::Version));
        assert_eq!(parse_strs(&["-V"]), Ok(Invocation::Version));
        let help = Help::Connect.shown(Enabled::default());
        assert!(!help.contains(APPS_PLACE));
        for app in APPS {
            assert!(help.contains(app.id), "{}", app.id);
            assert!(help.contains(app.label), "{}", app.label);
        }
        let main = Help::Main.shown(ROOMS_ON);
        assert!(main.contains("  connect [<app>]"));
        assert!(main.contains("  disconnect [<app>]"));
        assert!(main.contains("  rooms <action>"));
    }

    fn sessions(command: SessionsCommand) -> Result<Invocation, CliError> {
        Ok(Invocation::Run(Command::Sessions(command)))
    }

    #[test]
    fn sessions_actions_parse() {
        for (words, command) in [
            (
                &["sessions", "upload"][..],
                SessionsCommand::Upload {
                    now: false,
                    reviewed: false,
                },
            ),
            (
                &["sessions", "upload", "--now"],
                SessionsCommand::Upload {
                    now: true,
                    reviewed: false,
                },
            ),
            (&["sessions", "status"], SessionsCommand::Status),
            (&["sessions", "filter"], SessionsCommand::Filter),
            (
                &["sessions", "list"],
                SessionsCommand::List {
                    new: false,
                    unreviewed: false,
                },
            ),
            (
                &["sessions", "list", "--new"],
                SessionsCommand::List {
                    new: true,
                    unreviewed: false,
                },
            ),
            (
                &[
                    "sessions",
                    "leave-out",
                    "s1",
                    "s2",
                    "--why",
                    "customer data",
                ],
                SessionsCommand::LeaveOut {
                    ids: vec!["s1".to_owned(), "s2".to_owned()],
                    why: Some("customer data".to_owned()),
                    undo: false,
                },
            ),
            (
                &["sessions", "leave-out", "--undo", "s1"],
                SessionsCommand::LeaveOut {
                    ids: vec!["s1".to_owned()],
                    why: None,
                    undo: true,
                },
            ),
            (
                &["sessions", "periodic", "on"],
                SessionsCommand::Periodic {
                    on: true,
                    ask: true,
                },
            ),
            (
                &["sessions", "periodic", "on", "--no-ask"],
                SessionsCommand::Periodic {
                    on: true,
                    ask: false,
                },
            ),
            (
                &["sessions", "checked", "s1", "s2"],
                SessionsCommand::Checked {
                    ids: vec!["s1".to_owned(), "s2".to_owned()],
                },
            ),
            (&["sessions", "prompt"], SessionsCommand::Prompt),
            (
                &["sessions", "periodic", "off"],
                SessionsCommand::Periodic {
                    on: false,
                    ask: false,
                },
            ),
        ] {
            assert_eq!(parse_strs(words), sessions(command), "{words:?}");
        }
        for help in [&["sessions", "--help"][..], &["sessions", "upload", "-h"]] {
            assert_eq!(parse_strs(help), Ok(Invocation::Help(Help::Sessions)));
        }
        assert!(
            Help::Sessions
                .shown(Enabled::default())
                .contains("upload --now")
        );
        assert!(
            Help::Main
                .shown(Enabled::default())
                .contains("sessions <action>")
        );
    }

    #[test]
    fn sessions_actions_take_only_their_own_arguments() {
        for wrong in [
            &["sessions"][..],
            &["sessions", "send"],
            &["sessions", "review"],
            &["sessions", "mcp"],
            &["sessions", "upload", "--all"],
            &["sessions", "status", "--json"],
            &["sessions", "list", "s1"],
            &["sessions", "filter", "--all"],
            &["sessions", "periodic"],
            &["sessions", "periodic", "on", "--every"],
            &["sessions", "checked"],
            &["sessions", "checked", "--all"],
            &["sessions", "prompt", "--edit"],
            &["sessions", "leave-out", "s1"],
            &["sessions", "leave-out", "--why", "x"],
            &["sessions", "leave-out", "s1", "--why", "x", "--undo"],
        ] {
            let error = parse_strs(wrong).expect_err("not a command");
            assert!(matches!(error, CliError::Sessions(_)), "{wrong:?}");
            assert_eq!(error.help(), Help::Sessions);
        }
    }

    #[test]
    fn nocturne_actions_parse_and_take_only_their_own_arguments() {
        let nocturne = |command| Ok(Invocation::Run(Command::Nocturne(command)));
        assert_eq!(
            parse_strs(&["nocturne", "list"]),
            nocturne(NocturneCommand::List)
        );
        assert_eq!(
            parse_strs(&["nocturne", "list", "--team"]),
            nocturne(NocturneCommand::ListTeam)
        );
        assert_eq!(
            parse_strs(&["nocturne", "show", "3f2a9c1e"]),
            nocturne(NocturneCommand::Show {
                id: "3f2a9c1e".into()
            })
        );
        assert_eq!(
            parse_strs(&["nocturne", "apply", "3f2a9c1e"]),
            nocturne(NocturneCommand::Apply {
                id: "3f2a9c1e".into()
            })
        );
        for help in [&["nocturne", "--help"][..], &["nocturne", "apply", "-h"]] {
            assert_eq!(parse_strs(help), Ok(Invocation::Help(Help::Nocturne)));
        }
        assert!(
            Help::Main
                .shown(Enabled::default())
                .contains("nocturne <action>")
        );
        for wrong in [
            &["nocturne"][..],
            &["nocturne", "run"],
            &["nocturne", "apply"],
            &["nocturne", "list", "--all"],
            &["nocturne", "show", "a", "b"],
        ] {
            let error = parse_strs(wrong).expect_err("not a command");
            assert!(matches!(error, CliError::Nocturne(_)), "{wrong:?}");
            assert_eq!(error.help(), Help::Nocturne);
        }
    }
    #[test]
    fn ended_setups_takes_the_address_of_one_archestra() {
        assert_eq!(
            parse_strs(&["ended-setups", "https://acme.example.com"]),
            Ok(Invocation::Run(Command::EndedSetups {
                url: "https://acme.example.com".to_owned(),
            }))
        );
        assert!(parse_strs(&["ended-setups"]).is_err());
        assert!(parse_strs(&["ended-setups", "https://a.example.com", "more"]).is_err());
    }

    #[test]
    fn serve_and_run_local_parse_their_flags() {
        assert_eq!(
            parse_strs(&["nocturne", "serve"]),
            Ok(Invocation::Run(Command::Nocturne(NocturneCommand::Serve(
                ServeOptions {
                    open: Open::Window,
                    ..ServeOptions::default()
                }
            ))))
        );
        assert_eq!(
            parse_strs(&[
                "nocturne",
                "serve",
                "--port",
                "8123",
                "--no-open",
                "--project=archestra"
            ]),
            Ok(Invocation::Run(Command::Nocturne(NocturneCommand::Serve(
                ServeOptions {
                    port: Some(8123),
                    open: Open::Nowhere,
                    project: Some("archestra".to_owned()),
                    dev: DevOptions::default(),
                }
            ))))
        );
        assert_eq!(
            parse_strs(&["nocturne", "run", "--local", "--sessions", "5"]),
            Ok(Invocation::Run(Command::Nocturne(
                NocturneCommand::RunLocal(RunOptions {
                    sessions: Some(5),
                    ..RunOptions::default()
                })
            )))
        );
        for wrong in [
            &["nocturne", "run", "--sessions", "5"][..],
            &["nocturne", "serve", "--port", "0"],
            &["nocturne", "serve", "--port"],
            &["nocturne", "serve", "--sessions", "5"],
            &["nocturne", "run", "--local", "--no-open"],
            &["nocturne", "run", "--local", "--sessions", "0"],
        ] {
            let error = parse_strs(wrong).expect_err("not a command");
            assert!(matches!(error, CliError::Nocturne(_)), "{wrong:?}");
        }
        assert_eq!(
            parse_strs(&["nocturne", "serve", "--browser"]),
            Ok(Invocation::Run(Command::Nocturne(NocturneCommand::Serve(
                ServeOptions {
                    open: Open::Browser,
                    ..ServeOptions::default()
                }
            ))))
        );
        assert_eq!(
            parse_strs(&["nocturne", "serve", "--help"]),
            Ok(Invocation::Help(Help::Nocturne))
        );
    }

    #[test]
    fn app_opens_the_local_app_and_takes_no_arguments() {
        assert_eq!(parse_strs(&["app"]), Ok(Invocation::Run(Command::App)));
        assert_eq!(
            parse_strs(&["app", "--help"]),
            Ok(Invocation::Help(Help::App))
        );
        assert!(matches!(
            parse_strs(&["app", "--browser"]),
            Err(CliError::UnknownArgument {
                command: Help::App,
                ..
            })
        ));
    }

    #[test]
    fn the_scripted_model_is_only_in_a_test_build() {
        let parsed = parse_strs(&["nocturne", "serve", "--fake-model", "--fake-seed"]);
        if cfg!(feature = "dev-commands") {
            assert!(parsed.is_ok(), "{parsed:?}");
        } else {
            assert!(matches!(parsed, Err(CliError::Nocturne(_))), "{parsed:?}");
        }
    }
}
