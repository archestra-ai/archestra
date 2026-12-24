//! What the menu of the tray icon shows, built from plain data ([`State`])
//! with no OS types, so that every system tests it. The drawing of each OS
//! turns the [`Entry`]s into its own menu, and a click gives back the
//! [`Action`] of the entry.

use crate::connect::setup_check::{self, EndedSetup, Remedy};

/// The name of the product, everywhere the program shows one.
pub const PRODUCT: &str = "Archestra";

/// What the menu is built from. [`super::snapshot`] reads it again each
/// time the menu opens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct State {
    pub contexts: Contexts,
    /// Whether the current context's Archestra answered the last check.
    pub reach: Reach,
    /// Every app that the program connects, in the order of the built-in
    /// list.
    pub apps: Vec<AppLine>,
    pub bridge: Bridge,
    /// A switch of the context is in work.
    pub switching: bool,
    /// A run is in work (a connect, a sign-in, a disconnect, the MCP
    /// bridge, an update, a change of the contexts): the contexts are not
    /// renamed or removed meanwhile.
    pub busy: bool,
    /// The Claude Code sessions of the current context. `None`: no
    /// context.
    pub sessions: Option<SessionsLine>,
    /// A run of all clients waits before it works on any client (the
    /// approval in the browser), and a Cancel of it stops it with no harm.
    pub shared_cancel: bool,
    /// The run of all clients, a connect of a host or a sign-in waits for
    /// the approval in the browser: a line opens its page again.
    pub approval_waiting: bool,
    /// The host whose last connect failed: its address, and why
    /// ([`super::actions::Runs::host_failure`]).
    pub host_failure: Option<(String, String)>,
    /// The frame of the pulse of now ([`super::pulse`]): the signs of a
    /// connection in work are faded in it.
    pub faded: bool,
    /// The menu of this desktop draws a picture before a line: a line says
    /// its state with its [`Sign`], and not with words. The renderer sets
    /// it; the words are for a menu that draws no picture.
    pub signs: bool,
    /// The sign-in of this computer to the current deployment
    /// (`archestra login`).
    pub account: Account,
    /// The current deployment said what it offers this computer: in the
    /// last check, or in a manifest of before, kept in its context. Not
    /// so: the menu shows no line that depends on it.
    pub knows_offer: bool,
    /// The last check of the current deployment got an answer that says
    /// what it offers, so "Connect all" can connect it now.
    pub offers_now: bool,
    /// The last check of the current deployment got an answer that offers
    /// the sign-in, so a click on a host with no credential can sign in
    /// now. `account` goes by what the deployment said before as well.
    pub can_sign_in: bool,
    /// This computer has a credential for the current deployment, also
    /// while the run that got it goes on ([`Account::LoggingIn`]).
    pub has_credential: bool,
    /// The parts chosen off for every app ("Choose what to connect").
    pub chosen_off: Vec<crate::connect::plan::Part>,
    /// The person's personal Nocturne proposals not applied yet.
    pub proposals: Vec<ProposalLine>,
    /// The host that a run in work connects, disconnects or removes: its
    /// address, and what the run does to it.
    pub host_run: Option<(String, HostRun)>,
    /// The local app that the tray icon serves on this computer (macOS and
    /// Linux): its "Archestra" line.
    pub local: LocalApp,
}

/// The local app of the tray icon: the Archestra pages served on
/// `127.0.0.1` with no deployment (`crate::local::tray`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub enum LocalApp {
    /// No local app here: Windows, or a tray icon that did not start one.
    #[default]
    None,
    Starting,
    /// It serves: a click opens it.
    Ready,
    /// It did not start, and why: the line shows greyed, with the reason.
    Failed(String),
}

/// What a run in work does to a host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostRun {
    Connecting,
    /// A disconnect, or the removal of the host.
    Disconnecting,
}

/// The Claude Code sessions in the menu.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SessionsLine {
    /// The sessions the next upload sends.
    pub waiting: usize,
    /// The periodic upload: `Some(ask)` when it is on.
    pub periodic: Option<bool>,
    /// An upload runs: how far it is, "Uploading 2 of 5".
    pub uploading: Option<String>,
    /// Of the waiting sessions, the ones Claude checked.
    pub checked: usize,
    pub uploaded: usize,
    /// Left out one by one.
    pub left_out: usize,
    /// The last periodic check did not finish.
    pub failed: bool,
}

/// A personal Nocturne proposal in the menu: a click opens its page, which
/// says the command that applies it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProposalLine {
    /// `rule to ~/.claude/CLAUDE.md`.
    pub label: String,
    pub url: String,
}

/// The credential of this computer for the current deployment
/// (`archestra login`). The menu has no line for it: a connect of a host
/// with no credential gets one, with one approval in the browser.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Account {
    /// The deployment offers no credential, or the tray icon does not know
    /// yet.
    NotOffered,
    /// The deployment offers one, and this computer has none: a click on
    /// the host connects it.
    SignedOut,
    /// A connect that gets the credential is in work. It waits for the
    /// approval in the browser until the deployment drops the request,
    /// which takes minutes: the line of the host opens the approval page
    /// again, and cancels the run.
    LoggingIn {
        /// The run said its approval page: the line can open it again.
        waiting: bool,
    },
    /// The email of the person the credential is for.
    SignedIn(String),
}

/// What the last check of the current context's Archestra said.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reach {
    /// No check of it ended yet: at the start, and after a switch.
    Unknown,
    Reachable,
    Unreachable,
}

/// The connection of this computer to Archestra. The icon shows it, and
/// the first line of the menu and the tooltip say it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Health {
    /// No context: no connection was made yet. Or the current deployment
    /// is disconnected.
    NotConnected,
    /// A context whose Archestra did not answer yet.
    Connecting,
    Connected,
    /// The Archestra of the context does not answer, or the contexts
    /// cannot be read.
    Failed,
}

/// The state of a line of the menu, as a picture before its label: a menu
/// that draws pictures says a state with one, and not with words.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Sign {
    /// Connected, running, done: a green dot.
    On,
    /// Not connected, stopped, not started: a grey ring.
    Off,
    /// It answers, and this computer is signed out of it: the grey ring of
    /// [`Sign::Off`], since nothing failed and not all of it is on (green
    /// says that). Its words tell it apart from "off".
    Reached,
    /// In work: a blue ring with a gap, as a spinner.
    Working,
    /// It needs the person: an amber dot.
    Needs,
    /// It failed, or does not answer: a red dot.
    Failed,
    /// Its connect failed, and it is not connected: the ring of "off", in
    /// red.
    ConnectFailed,
    /// Not on this computer. A logo is faint; a line with no logo has no
    /// picture.
    Missing,
}

/// The contexts, as `contexts::list` gives them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Contexts {
    Ready(Vec<ContextLine>),
    /// `contexts.json` cannot be used: the reason, for a person.
    Unreadable(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ContextLine {
    pub name: String,
    pub base_url: String,
    pub current: bool,
    /// The deployment is connected: the current one, and not
    /// disconnected. At most one is.
    pub connected: bool,
}

impl ContextLine {
    /// What the menu shows for the context: its address form for a
    /// default name (`127.0.0.1:3611`). The actions take the name.
    pub fn shown(&self) -> String {
        crate::contexts::names::shown(&self.name, &self.base_url)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppLine {
    pub id: &'static str,
    pub label: &'static str,
    pub status: AppStatus,
    /// The client is connected to the current context, also while a run
    /// works on it and its status says the run: its line is on.
    pub connected_here: bool,
    /// The setup of an app that is connected, as `connect::status` says it.
    /// `None`: none, or its receipt cannot be read.
    pub setup: Option<Setup>,
    /// The client has no setup of its own, and one of another client on the
    /// same settings reaches it (Codex and ChatGPT).
    pub shared: Option<Shared>,
    /// Why a client that connects on its own has not done so yet.
    pub waits: Option<Waits>,
    /// The steps of the run of the app that is in work, as its status has
    /// them: the app's menu lists them while the run goes on. Empty: no run.
    pub run: Vec<Step>,
    /// A run turns one part of the app's setup on or off. The app keeps its
    /// status and its other parts meanwhile.
    pub part_run: Option<PartRun>,
    /// A Cancel of the run that works on the app stops it with no harm
    /// ([`super::actions::Runs::can_cancel`]).
    pub cancellable: bool,
}

/// How the setup of another client reaches one with none of its own.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Shared {
    /// The client is connected through `setup`, the one of the client
    /// `with`, and is no better off than it.
    Whole {
        with: &'static str,
        setup: Setup,
        /// The Codex of this client is too old for the gateway of that
        /// setup, so it has no tools.
        too_old: bool,
    },
    /// The client is not connected: with the setup of `with` alone, the LLM
    /// proxy does not see each of its tool calls.
    /// `change`: why the client does not take the place of that setup on
    /// its own.
    ToolCallsUnseen {
        with: &'static str,
        change: Option<crate::connect::apps::CodexChange>,
    },
}

/// Why a client that the tray icon connects on its own is not connected yet
/// ([`super::actions::auto_connect`]).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Waits {
    /// Its setup needs the app closed, and the app runs.
    Closed,
    /// Its setup needs the person's sign-in to Claude, in the browser.
    ClaudeSignIn,
    /// The connect failed, as the run said it.
    Failed(String),
}

/// A run that turns one part of an app's setup on or off.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PartRun {
    /// The name of the part (`tools`, `proxy`, …).
    pub part: &'static str,
    /// `true`: the run turns the part on; `false`: off.
    pub on: bool,
    /// The person cancelled the run, and it takes back what it did.
    pub cancelling: bool,
}

/// A step of a run in work or of a setup, in the words of its status.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Step {
    pub label: String,
    pub state: String,
    /// The state as a picture.
    pub sign: Sign,
    /// Under the step: the address to open in the browser, what to do, or
    /// why it failed.
    pub note: Option<String>,
    /// The part of the setup the step is (`tools`, `proxy`, …). `None`: the
    /// sign-in, the approval or an app.
    pub part: Option<String>,
}

impl Step {
    /// A step with nothing under it.
    pub fn of(label: &str, state: &str, sign: Sign) -> Self {
        Self {
            label: label.to_owned(),
            state: state.to_owned(),
            sign,
            note: None,
            part: None,
        }
    }

    /// The step of a part of the setup (`tools`, `proxy`, …).
    pub fn for_part(mut self, part: &str) -> Self {
        self.part = Some(part.to_owned());
        self
    }
}

/// The setup of an app that is connected.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Setup {
    /// Each step, its parts then its sign-in: the name and the state, in the
    /// words of the menu (`status::setup_steps`).
    pub steps: Vec<Step>,
    /// The sign-in to the MCP gateway is not done.
    pub sign_in_needed: bool,
    /// A step needs the person, or failed: the note under it says what to
    /// do.
    pub needs_person: bool,
    /// The setup no longer works in Archestra, and why. It has no steps
    /// then: what they say does not hold.
    pub ended: Option<EndedSetup>,
}

impl Setup {
    /// The state of an ended setup, as the line of its client says it.
    fn ended_words(ended: &EndedSetup) -> &'static str {
        match ended.remedy {
            Remedy::Connect => CONNECT_AGAIN,
            Remedy::Admin => "Ask an admin",
        }
    }
}

/// The state of a client whose setup ended and that the person can connect
/// again, and the line under it that does so.
pub const CONNECT_AGAIN: &str = "Connect again";

/// The line of the sign-in step once it is done: a part of the connection,
/// as the parts above it are, with its sign and a check mark.
pub const GATEWAY_LINE: &str = "MCP gateway";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AppStatus {
    NotConnected,
    /// Disconnected, and the current deployment keeps its setup: a connect
    /// needs no approval.
    Remembered,
    /// Not on this computer: the menu opens the page that installs it.
    NotInstalled,
    /// The Archestra of the context does not offer the app. The menu has
    /// no line for it.
    Disabled,
    /// The Archestra of the context sets the app up on its Connect page
    /// only: the program does not connect it there. The menu has no line
    /// for it.
    PageOnly,
    /// The Archestra of the context has not said yet which apps it offers,
    /// and the app is not connected. The menu has no line for it until
    /// then: a line shown on a guess would go away again.
    NotKnown,
    /// Connected to the current context.
    Connected,
    /// Connected to another context: its name, else the host.
    ConnectedElsewhere(String),
    /// Set up by an earlier version of the program, with no receipt.
    EarlierVersion,
    /// A connect from the tray is in work.
    Connecting,
    /// The person cancelled the run, and it takes back what it did: Cancel
    /// is not offered again.
    Cancelling,
    /// A sign-in from the tray is in work.
    SigningIn,
    /// A disconnect from the tray is in work.
    Disconnecting,
}

/// The MCP bridge of the current context.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Bridge {
    /// This computer is not linked to the current context.
    NotLinked,
    Stopped,
    Running {
        /// One line for each MCP server, in the order of the config file.
        /// `None`: the MCP bridge did not write them yet.
        servers: Option<Vec<McpServer>>,
    },
    /// A stop from the tray is in work, or a run that moves the deployment.
    Busy,
    /// A start from the tray is in work. `linked`: this computer is linked
    /// to the context; one that is not waits for the person, who approves
    /// the link in the browser. Cancel ends it.
    Starting {
        linked: bool,
    },
}

/// One MCP server of the MCP bridge, as its state file says it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpServer {
    pub name: String,
    /// The name of the state in the state file: `running`, `starting`,
    /// `failed`, `no_command` or `stopped`.
    pub state: String,
    /// Why the MCP server failed.
    pub error: Option<String>,
    /// The id of its catalog item in Archestra, from the config file.
    /// `None`: the config file does not name it.
    pub channel: Option<String>,
}

/// What [`Action::Cancel`] names to end a start of the MCP bridge: the
/// start of a computer that is not linked waits for the approval in the
/// browser, and a person who closed that page has no other way out.
pub const BRIDGE_KEY: &str = "(bridge)";

/// What a click does. [`super::actions`] carries it out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Action {
    Connect {
        app: &'static str,
    },
    /// Stops the run of the app that is in work, or the start of the MCP
    /// bridge ([`BRIDGE_KEY`]).
    Cancel {
        app: &'static str,
    },
    Disconnect {
        app: &'static str,
    },
    /// A part row of a connected app: `on` turns the part on
    /// (`connect <app> --part <part>`), else off
    /// (`disconnect <app> --part <part>`). A part that the setup does not
    /// have needs the approval in the browser.
    TogglePart {
        app: &'static str,
        part: &'static str,
        on: bool,
    },
    /// A switch of "Choose what to connect": the part on or off for every
    /// app, `parts on|off <part>`.
    ChooseParts {
        part: &'static str,
        on: bool,
    },
    /// The sign-in of an app that is set up: `connect <app> --sign-in`.
    SignIn {
        app: &'static str,
    },
    /// "Connect" of another deployment: the connected one is disconnected,
    /// and this one is connected with the clients that it remembers.
    UseContext {
        name: String,
    },
    /// "Connect" of the current deployment while it is disconnected: it
    /// is connected again, with the clients that it remembers.
    ConnectContext {
        name: String,
    },
    /// "Disconnect" of the connected deployment: every client that is
    /// connected to it is disconnected, and it remembers them.
    DisconnectContext {
        name: String,
    },
    /// "Connect all": every client on this computer that the current
    /// deployment offers and that is not connected.
    ConnectAll,
    /// "Add from profile" of the hosts window: the dialog that opens the
    /// profile of a deployment, which the Connect page downloads.
    AddContext,
    /// "Manage hosts": the window that adds, renames and removes the
    /// hosts.
    ManageHosts,
    /// The window that asks for the new name of the context.
    RenameContext {
        name: String,
    },
    /// Removes the context from this computer, with no question.
    RemoveContext {
        name: String,
    },
    /// "Revoke" of the hosts window: signs this computer out of the
    /// context's deployment, as `archestra logout --context <name>` does.
    /// The context stays.
    RevokeContext {
        name: String,
    },
    StartBridge,
    /// The page of the app's maker that installs it.
    Install {
        app: &'static str,
    },
    /// A click on the line of a client: opens the client, in a terminal
    /// window that runs its command.
    Open {
        app: &'static str,
    },
    /// The page of a local MCP server in Archestra: the page of its catalog
    /// item, else the MCP registry. `name` keeps the lines of two servers
    /// apart where the menu names a line by its action.
    OpenMcpServer {
        name: String,
        channel: Option<String>,
    },
    /// The Connect page of the current context.
    OpenConnectPage,
    /// "Upload all": uploads every Claude Code session that waits.
    UploadSessions,
    /// "Stop" of the upload that runs.
    StopUpload,
    /// "Upload N checked sessions": the sessions the periodic check kept,
    /// after "Ask before each upload".
    UploadChecked,
    /// "Filter out…": Claude Code in a terminal, with the privacy prompt.
    FilterSessions,
    /// "Edit privacy prompt…": the list of what is private, in the text
    /// editor.
    EditPrivacyPrompt,
    /// "Last check failed · Open log": what Claude said.
    OpenPeriodicLog,
    /// "Periodic upload" and "Ask before each upload".
    PeriodicUpload {
        on: bool,
        ask: bool,
    },
    /// A personal Nocturne proposal: its page in the browser.
    OpenProposal {
        url: String,
    },
    /// Opens again the approval page of the connect in work, with the
    /// code to compare: the person closed it, or lost it.
    OpenApprovalPage,
    /// "Archestra": the local app in the browser, with a new launch link.
    OpenLocalApp,
    Quit,
}

impl Action {
    /// The click only turns a switch of the menu, which has a check mark:
    /// it opens no window, no page and no approval, and the menu shows
    /// what it did. The mark turns at once, before the run of the switch
    /// ends.
    pub fn turns_mark(&self) -> bool {
        matches!(self, Self::ChooseParts { .. } | Self::PeriodicUpload { .. })
    }

    /// The click connects or disconnects a host: on its line, or on "Try
    /// again" behind a connect that failed.
    pub fn moves_host(&self) -> bool {
        matches!(
            self,
            Self::UseContext { .. } | Self::ConnectContext { .. } | Self::DisconnectContext { .. }
        )
    }
}

/// How an item is marked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mark {
    None,
    /// A check mark: on or off.
    Check(bool),
}

/// One line of the menu.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Entry {
    /// A line that only says something.
    Note(String),
    /// A line that only says the counts of something or, in their place
    /// while a run works on them, how far the run is. `room`: the counts.
    /// The menu keeps their room: it is as wide with either text.
    Counts {
        text: String,
        room: String,
    },
    Separator,
    Item {
        label: String,
        /// A second line under the label, in a smaller, secondary text:
        /// macOS draws it under the label (the subtitle of the item); a menu
        /// with no such line (Windows, Linux) shows it as a line of its own
        /// under the item.
        subtitle: Option<String>,
        /// `None`: the click does nothing (a host while a run is in work). Such a line is drawn disabled, but for
        /// one whose picture is a sign ([`draws_disabled`]).
        action: Option<Action>,
        mark: Mark,
        /// The picture before the label: the sign of a host.
        icon: Option<Icon>,
        /// What the picture stands for, in words, when the pointer rests
        /// on the line, on a desktop whose menu shows such a text: the
        /// state of a host. Without it the text is the one of the action
        /// ([`help`]).
        help: Option<String>,
    },
    /// A line that opens more lines. `icon` is the picture before the
    /// label. `detail` shows at its right edge, in the room that the menu
    /// has there: the menu is as wide as its lines are with no detail, and
    /// a detail never makes it wider. With too little room it is cut
    /// ([`fitted`]), so it says the most first: "68 new". An empty
    /// detail: the line has one at other times, and nothing to say now.
    Submenu {
        label: String,
        detail: Option<String>,
        icon: Option<Icon>,
        entries: Vec<Entry>,
    },
    /// A line that only says the state of something, with a picture before
    /// its label: the sign of the state, or the logo of an app with the sign
    /// as its badge. A click does nothing. No desktop draws it disabled: a
    /// disabled line has a grey picture, and the sign is its colour.
    /// `help`: what the sign stands for, in words, when the pointer rests on
    /// the line, on a desktop whose menu shows such a text.
    Stated {
        label: String,
        icon: Icon,
        help: Option<String>,
    },
    /// A part of an app's setup that a click turns on or off: its sign
    /// before its label, and a check mark while it is on. `None`: the check
    /// mark only says the state, and a click does nothing (the MCP gateway
    /// once the app is signed in). Not `enabled`: a run works on the app,
    /// and the line waits, greyed, until it ends.
    Switch {
        label: String,
        sign: Sign,
        on: bool,
        action: Option<Action>,
        enabled: bool,
    },
    /// A step that a click does: its sign before its label, and no check
    /// mark. The sign-in to the MCP gateway while it is needed.
    Act {
        label: String,
        sign: Sign,
        action: Action,
    },
}

/// The picture before the label of a line: the logo of an app, the sign of
/// a state, or the logo with the sign as a badge in its corner.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Icon {
    /// The id of the app whose logo it is.
    pub app: Option<&'static str>,
    pub sign: Option<Sign>,
    /// A pictogram of what the line does, drawn in the colour of the text.
    pub glyph: Option<Glyph>,
    /// The faded frame of a sign that pulses (a connection in work), on the
    /// beat of [`super::pulse`]: the menu shows one frame, then the other.
    pub faded: bool,
}

/// The pictogram of a line that does something to the account.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Glyph {
    /// An arrow that goes into a door.
    LogIn,
    /// An arrow that leaves a door.
    LogOut,
    /// A person: the account that is logged in.
    Account,
}

impl Icon {
    pub fn app(app: &'static str) -> Self {
        Self {
            app: Some(app),
            sign: None,
            glyph: None,
            faded: false,
        }
    }

    pub fn sign(sign: Sign) -> Self {
        Self {
            app: None,
            sign: Some(sign),
            glyph: None,
            faded: false,
        }
    }

    pub fn glyph(glyph: Glyph) -> Self {
        Self {
            app: None,
            sign: None,
            glyph: Some(glyph),
            faded: false,
        }
    }
}

/// The name of the clients in the [`Overview`] (`archestra status`).
pub const CLIENTS: &str = "Clients";

/// The menu, built again each time it opens.
pub fn menu(state: &State) -> Vec<Entry> {
    let mut entries = lines(state);
    if state.faded {
        pulse(&mut entries);
    }
    entries
}

/// The signs of a connection in work, in the faded frame of their pulse:
/// the menu shows one frame, then the other ([`super::pulse`]).
fn pulse(entries: &mut [Entry]) {
    for entry in entries {
        match entry {
            Entry::Item {
                icon: Some(icon), ..
            }
            | Entry::Submenu {
                icon: Some(icon), ..
            }
            | Entry::Stated { icon, .. } => {
                if icon.sign == Some(Sign::Working) {
                    icon.faded = true;
                }
                if let Entry::Submenu { entries, .. } = entry {
                    pulse(entries);
                }
            }
            Entry::Submenu { entries, .. } => pulse(entries),
            _ => {}
        }
    }
}

/// The lines of the menu, in the full frame of every pulse.
fn lines(state: &State) -> Vec<Entry> {
    let contexts = match &state.contexts {
        Contexts::Ready(contexts) if !contexts.is_empty() => contexts,
        Contexts::Ready(_) => {
            let mut entries = not_set_up(state);
            switches(&mut entries);
            return entries;
        }
        Contexts::Unreadable(reason) => {
            let mut entries = local_app_entries(&state.local);
            entries.extend([Entry::Note(reason.clone()), Entry::Separator]);
            entries.push(version_note());
            entries.push(quit());
            switches(&mut entries);
            return entries;
        }
    };
    let current = contexts.iter().find(|context| context.current);
    // The line that opens the local app, then the sessions Claude checked,
    // over everything else. Then the hosts, each with its state:
    // a click connects or disconnects it, and the line of the window that
    // manages them.
    let mut entries = local_app_entries(&state.local);
    entries.extend(
        checked_upload(state)
            .into_iter()
            .flat_map(|line| [line, Entry::Separator]),
    );
    let hosts_from = entries.len();
    entries.extend(contexts.iter().map(|context| host_entry(context, state)));
    let hosts = hosts_from..entries.len();
    entries.push(item(
        MANAGE_HOSTS.to_owned(),
        Action::ManageHosts,
        Mark::None,
    ));
    // What to connect, for every app: under the line of the hosts, on a
    // host that signs this computer in.
    if current.is_some() && state.account != Account::NotOffered {
        entries.push(Entry::Submenu {
            label: CHOOSE.to_owned(),
            detail: None,
            icon: None,
            entries: choose_entries(state),
        });
    }
    entries.push(Entry::Separator);
    // Until this computer is connected to the current host, the menu is the
    // hosts and the way to connect one: the clients, the MCP bridge and the
    // uploads have nothing to say before. A run that works on the clients
    // shows them all the same, with how far it is.
    if let Some(current) = current.filter(|current| connected_here(current, state)) {
        // A deployment that signs this computer in connects every app on
        // its own. One of before has "Connect all" instead, once it said
        // that it is one of before. The line stays while it does not
        // answer, greyed ([`connects`]).
        if state.account == Account::NotOffered && state.knows_offer {
            entries.push(connect_all(state));
            entries.push(Entry::Separator);
        }
        // Every client, one line each, in the menu itself: a client line
        // has nothing to click, so a submenu would only hide its state.
        entries.extend(clients_entries(state));
        // The local MCP servers, one line each, in the menu itself as the
        // clients are: a submenu would hide a server that failed.
        // While a run connects or disconnects a host, the MCP bridge
        // follows by itself: the lines that ask the person to set it up
        // or to start it would go away again within the run.
        let local_mcps = local_mcp_entries(&state.bridge, current, state.signs, host_moves(state));
        if !local_mcps.is_empty() {
            separate(&mut entries);
            entries.extend(local_mcps);
        }
        // The upload and the proposals, in a part of their own.
        let sessions = state.sessions.as_ref().filter(|_| current.connected);
        separate(&mut entries);
        if let Some(sessions) = sessions {
            entries.push(Entry::Submenu {
                label: UPLOAD_SESSIONS.to_owned(),
                // Empty with nothing new: the line stays one with a
                // detail, which a menu draws in a way of its own.
                detail: Some(match (&sessions.uploading, sessions.waiting) {
                    (Some(_), _) => "Uploading".to_owned(),
                    (None, 0) => String::new(),
                    (None, waiting) => format!("{waiting} new"),
                }),
                icon: None,
                entries: sessions_entries(sessions),
            });
        }
        // The personal Nocturne proposals, behind one line: each opens its
        // page, which says how to apply it.
        if !state.proposals.is_empty() {
            entries.push(Entry::Submenu {
                label: NOCTURNE_PROPOSALS.to_owned(),
                detail: Some(state.proposals.len().to_string()),
                icon: None,
                entries: state
                    .proposals
                    .iter()
                    .map(|proposal| {
                        item(
                            proposal.label.clone(),
                            Action::OpenProposal {
                                url: proposal.url.clone(),
                            },
                            Mark::None,
                        )
                    })
                    .collect(),
            });
        }
        if sessions.is_some() || !state.proposals.is_empty() {
            entries.push(Entry::Separator);
        }
    } else if let Some(current) = current
        && matches!(state.bridge, Bridge::Busy | Bridge::Starting { .. })
    {
        // A start of the MCP bridge may wait for the person for minutes:
        // its line and its Cancel show before the host connects as well.
        entries.extend(local_mcp_entries(
            &state.bridge,
            current,
            state.signs,
            false,
        ));
        entries.push(Entry::Separator);
    }
    // `archestra` in the background updates the program: no line asks
    // for it.
    entries.push(version_note());
    entries.push(quit());
    // Only the lines of the hosts say that a connection is in work, fails
    // or waits for the person, as the icon does: every other line is on or
    // off.
    for (index, entry) in entries.iter_mut().enumerate() {
        if !hosts.contains(&index) {
            switches(std::slice::from_mut(entry));
        }
    }
    entries
}

/// Gives each line, and each line under it, the sign of a switch:
/// [`Sign::On`], or [`Sign::Off`] for every other state. The logo of a
/// client that is not on this computer stays faint ([`Sign::Missing`]).
fn switches(entries: &mut [Entry]) {
    for entry in entries {
        let icon = match entry {
            Entry::Item { icon, .. } | Entry::Submenu { icon, .. } => icon.as_mut(),
            Entry::Stated { icon, .. } => Some(icon),
            _ => None,
        };
        if let Some(icon) = icon {
            icon.sign = icon.sign.map(|sign| match sign {
                Sign::On | Sign::Missing => sign,
                _ => Sign::Off,
            });
        }
        if let Entry::Submenu { entries, .. } = entry {
            switches(entries);
        }
    }
}

/// This computer is connected to the current host, as far as the menu goes:
/// the host is the connected one, and this computer is not signed out of a
/// deployment that signs it in. Also while a run works on the clients, and
/// while a run that signs this computer in goes on once it has the
/// credential: it ends after its last client, and the clients stay in the
/// menu until then. Not while it waits for the approval, which the person
/// may not give.
fn connected_here(current: &ContextLine, state: &State) -> bool {
    let signed = !matches!(
        state.account,
        Account::SignedOut | Account::LoggingIn { .. }
    );
    let signed =
        signed || (matches!(state.account, Account::LoggingIn { .. }) && state.has_credential);
    (current.connected && signed) || any_in_work(&state.apps)
}

/// The version of the program that the tray icon runs, above Quit: a line
/// with no action. The tray icon starts again from each update, so it is
/// the version on this computer.
fn version_note() -> Entry {
    Entry::Note(format!("Version {}", crate::connect::plan::PROGRAM_VERSION))
}

/// What the menu shows, as a tree with no actions: `archestra status`
/// prints it. Each line has the sign and the words of its line in the menu.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Overview {
    /// Always [`PRODUCT`]: `archestra status --json` keeps the key.
    pub product: &'static str,
    /// The current deployment. `None`: no context, or the contexts cannot
    /// be read ([`Overview::problem`]).
    pub deployment: Option<Line>,
    /// The clients, one line each, with the steps of each one's setup.
    pub clients: Option<Line>,
    /// The local MCP bridge, with its MCP servers.
    pub bridge: Option<Line>,
    /// Why the contexts cannot be read, or that none is set up.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub problem: Option<String>,
}

/// A line of the [`Overview`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct Line {
    /// The id of a client.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<&'static str>,
    pub label: String,
    pub state: String,
    pub sign: Sign,
    /// The part of a setup that the step is (`tools`, `proxy`, …): it
    /// turns on and off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub lines: Vec<Line>,
}

impl Line {
    fn of(label: impl Into<String>, state: impl Into<String>, sign: Sign) -> Self {
        Self {
            id: None,
            label: label.into(),
            state: state.into(),
            sign,
            part: None,
            lines: Vec::new(),
        }
    }
}

/// The [`Overview`] of the state: what [`menu`] shows, in the same words.
pub fn overview(state: &State) -> Overview {
    let none = Overview {
        product: PRODUCT,
        deployment: None,
        clients: None,
        bridge: None,
        problem: None,
    };
    let current = match (&state.contexts, current(state)) {
        (Contexts::Unreadable(reason), _) => {
            return Overview {
                problem: Some(reason.clone()),
                ..none
            };
        }
        (Contexts::Ready(contexts), None) if contexts.is_empty() => {
            return Overview {
                problem: Some(NO_CONTEXT.to_owned()),
                ..none
            };
        }
        (_, None) => {
            return Overview {
                problem: Some(connection(state)),
                ..none
            };
        }
        (_, Some(current)) => current,
    };
    let (sign, words) = host_state(current, state);
    let (clients_sign, clients_words) = clients_state(&state.apps);
    let apps = state
        .apps
        .iter()
        .filter_map(|app| {
            let (sign, words) = app_face(app)?;
            let steps = if app.run.is_empty() {
                app.setup
                    .as_ref()
                    .filter(|_| app.status == AppStatus::Connected)
                    .map(|setup| setup.steps.as_slice())
                    .unwrap_or_default()
            } else {
                app.run.as_slice()
            };
            let mut lines: Vec<Line> = steps
                .iter()
                .map(|step| Line {
                    part: step.part.clone(),
                    ..Line::of(&step.label, &step.state, step.sign)
                })
                .collect();
            if let Some(ended) = app
                .setup
                .as_ref()
                .filter(|_| app.run.is_empty() && app.status == AppStatus::Connected)
                .and_then(|setup| setup.ended.as_ref())
            {
                lines.push(Line::of(
                    "Setup",
                    format!("{}. {}", setup_check::ENDED, ended.reason),
                    Sign::Needs,
                ));
                lines.push(Line::of("What to do", ended.how_to(app.id), Sign::Needs));
            }
            if app.status == AppStatus::Connected
                && matches!(app.shared, Some(Shared::Whole { too_old: true, .. }))
            {
                let tools = crate::connect::plan::Part::Tools.label();
                lines.push(Line::of(tools, too_old_state(app.label), Sign::Needs));
            }
            let state = match (&app.status, &app.shared) {
                (AppStatus::ConnectedElsewhere(context), _) => format!("Connected to {context}"),
                (AppStatus::Connected, Some(Shared::Whole { with, .. })) => {
                    format!("{words}, same setup as {with}")
                }
                _ => words.to_owned(),
            };
            Some(Line {
                id: Some(app.id),
                lines,
                ..Line::of(app.label, state, sign)
            })
        })
        .collect();
    Overview {
        deployment: Some(Line::of(current.shown(), words, sign)),
        clients: Some(Line {
            lines: apps,
            ..Line::of(CLIENTS, clients_words, clients_sign)
        }),
        bridge: Some(bridge_line(&state.bridge, current)),
        ..none
    }
}

/// What the [`Overview`] says with no context.
pub const NO_CONTEXT: &str = "No Archestra is set up on this device. The program from the Connect page of your Archestra sets one up.";

/// The line of the MCP bridge in the [`Overview`], in the words of its
/// lines in the menu.
fn bridge_line(bridge: &Bridge, current: &ContextLine) -> Line {
    let sign = bridge_sign(bridge, current);
    let words = match bridge {
        Bridge::NotLinked => BRIDGE_NOT_SET_UP.to_owned(),
        Bridge::Busy | Bridge::Starting { .. } => bridge_working(bridge).to_owned(),
        _ if !current.connected => BRIDGE_WAITS.to_owned(),
        Bridge::Stopped => "Stopped".to_owned(),
        Bridge::Running { servers } => running_line(servers.as_deref()),
    };
    let servers = match bridge {
        Bridge::Running { servers } if current.connected => servers
            .iter()
            .flatten()
            .map(|server| {
                Line::of(
                    &server.name,
                    server_words(server),
                    server_sign(&server.state),
                )
            })
            .collect(),
        _ => Vec::new(),
    };
    Line {
        lines: servers,
        ..Line::of(LOCAL_MCPS, words, sign)
    }
}

/// The tooltip of the icon: the product, and what the first line of the
/// menu says.
pub fn tooltip(state: &State) -> String {
    let product = PRODUCT;
    match (&state.contexts, health(state)) {
        (Contexts::Unreadable(reason), _) => format!("{product}\n{reason}"),
        (Contexts::Ready(_), Health::NotConnected) if current(state).is_none() => {
            format!("{product}\nNot connected")
        }
        (Contexts::Ready(_), _) => format!("{product}\n{}", connection(state)),
    }
}

/// The connection to Archestra now.
pub fn health(state: &State) -> Health {
    match (&state.contexts, current(state), state.reach) {
        (Contexts::Unreadable(_), ..) => Health::Failed,
        (_, None, _) => Health::NotConnected,
        (_, Some(current), _) if !current.connected => Health::NotConnected,
        (_, Some(_), Reach::Unknown) => Health::Connecting,
        (_, Some(_), Reach::Reachable) => Health::Connected,
        (_, Some(_), Reach::Unreachable) => Health::Failed,
    }
}

/// The line of the connection: its state with the name of the context.
/// With no context it only names what it opens; with contexts and no
/// current one (the current one was removed), it says so.
fn connection(state: &State) -> String {
    let none = matches!(&state.contexts, Contexts::Ready(contexts) if contexts.is_empty());
    match (current(state), state.reach) {
        (None, _) if none => "Connection".to_owned(),
        (None, _) => "Not connected".to_owned(),
        (Some(current), _) if !current.connected => {
            format!("Disconnected from {}", current.shown())
        }
        (Some(current), Reach::Unknown) => format!("Connecting to {}", current.shown()),
        (Some(current), Reach::Reachable) => format!("Connected to {}", current.shown()),
        (Some(current), Reach::Unreachable) => format!("Can't reach {}", current.shown()),
    }
}

fn current(state: &State) -> Option<&ContextLine> {
    match &state.contexts {
        Contexts::Ready(contexts) => contexts.iter().find(|context| context.current),
        Contexts::Unreadable(_) => None,
    }
}

/// The menu of a computer with no context: the window of the hosts adds
/// the first one.
fn not_set_up(state: &State) -> Vec<Entry> {
    let mut entries = local_app_entries(&state.local);
    entries.extend([
        item(MANAGE_HOSTS.to_owned(), Action::ManageHosts, Mark::None),
        Entry::Separator,
    ]);
    entries.push(version_note());
    entries.push(quit());
    entries
}

/// The line of the local app: "Open Archestra", which opens it, at the top
/// of the menu. It needs no host, so every menu has it. One that is starting or
/// that did not start is greyed, with why under it; none on a system with
/// no local app.
fn local_app_entries(local: &LocalApp) -> Vec<Entry> {
    let line = |action, subtitle| Entry::Item {
        label: LOCAL_APP.to_owned(),
        subtitle,
        action,
        mark: Mark::None,
        icon: None,
        help: None,
    };
    let entry = match local {
        LocalApp::None => return Vec::new(),
        LocalApp::Ready => line(Some(Action::OpenLocalApp), None),
        LocalApp::Starting => line(None, Some("Starting".to_owned())),
        LocalApp::Failed(reason) => line(None, Some(reason.clone())),
    };
    vec![entry, Entry::Separator]
}

/// The line of the local app.
pub const LOCAL_APP: &str = "Open Archestra";

/// The line that opens the window of the hosts.
pub const MANAGE_HOSTS: &str = "Manage hosts";

/// The line of a host. A click connects the host, or disconnects the
/// connected one; both ask first. Its sign says its state ([`host_state`]).
/// One state is said in words too, because its sign alone does not tell
/// it: an Archestra that does not answer (the red sign does not say why).
/// A host that a run connects or disconnects keeps its name, with the
/// sign of work in its place; the words of the run show when the pointer
/// rests on it. While a run is in work the line does nothing; with a sign
/// it is not drawn disabled then, because a disabled line has its sign in
/// grey, and the sign is its colour.
fn host_entry(context: &ContextLine, state: &State) -> Entry {
    let (_, action) = host_action(context, state);
    let (sign, words) = host_state(context, state);
    // A connect of the host that Cancel stops: the line says so, and
    // behind it Cancel ends the run. While the run waits for the approval
    // in the browser, a line opens the approval page again.
    if let Some(cancel) = host_cancel(context, state) {
        let connecting = host_run(context, state) == Some(HostRun::Connecting)
            || matches!(state.account, Account::LoggingIn { .. });
        let waiting =
            matches!(state.account, Account::LoggingIn { waiting: true }) || state.approval_waiting;
        let mut entries: Vec<Entry> = (connecting && waiting)
            .then(|| Entry::Item {
                label: APPROVE_CONNECTION.to_owned(),
                subtitle: None,
                action: Some(Action::OpenApprovalPage),
                mark: Mark::None,
                icon: None,
                help: None,
            })
            .into_iter()
            .collect();
        entries.push(item("Cancel".to_owned(), cancel, Mark::None));
        return Entry::Submenu {
            label: if state.signs {
                context.shown()
            } else {
                format!("{} · {words}", context.shown())
            },
            detail: None,
            icon: state.signs.then_some(Icon::sign(sign)),
            entries,
        };
    }
    // A connect of the host that failed: the line says so, and behind it
    // why, as the run said it, and the way to try again. The person clicked
    // the host: its line is where they look, and the menu bar shows no
    // notification.
    if let Some(why) = host_failure(context, state) {
        let mut entries: Vec<Entry> = wrapped(why, WRAP_AT).into_iter().map(Entry::Note).collect();
        entries.push(Entry::Separator);
        entries.push(match in_work(state) {
            false => item(TRY_AGAIN.to_owned(), host_connect(context), Mark::None),
            true => Entry::Note(TRY_AGAIN.to_owned()),
        });
        return Entry::Submenu {
            label: if state.signs {
                context.shown()
            } else {
                format!("{} · {words}", context.shown())
            },
            detail: None,
            icon: state.signs.then_some(Icon::sign(sign)),
            entries,
        };
    }
    let label = match (state.signs, sign, host_run(context, state)) {
        (true, Sign::Failed, None) => format!("Can't reach {}", context.shown()),
        (true, ..) => context.shown(),
        (false, ..) => format!("{} · {words}", context.shown()),
    };
    Entry::Item {
        subtitle: None,
        label,
        action: (!in_work(state)).then_some(action),
        mark: Mark::None,
        icon: state.signs.then_some(Icon::sign(sign)),
        // The sign alone does not say which state it is: the words say it
        // when the pointer rests on the line, with the person the
        // credential of the connected host is for.
        help: state.signs.then(|| match &state.account {
            Account::SignedIn(who) if context.current && sign == Sign::On => {
                format!("{words} as {who}")
            }
            _ => words.to_owned(),
        }),
    }
}

/// The line that opens the approval page of a connect that waits for it
/// again.
const APPROVE_CONNECTION: &str = "Approve connection in the browser";

/// The state of a host whose last connect failed.
pub const CONNECT_FAILED: &str = "Couldn't connect";

/// The line behind a host whose connect failed that connects it again.
const TRY_AGAIN: &str = "Try again";

/// How many characters a line of a reason in the menu has at most: a menu
/// is as wide as its widest line.
const WRAP_AT: usize = 56;

/// Why the last connect of the host of `context` failed, until the next
/// run of a host. Not while a run connects or disconnects it, and not once
/// it is connected all the same (by a command in a terminal): connected, and
/// this computer is not signed out of it.
fn host_failure<'s>(context: &ContextLine, state: &'s State) -> Option<&'s str> {
    if host_run(context, state).is_some() {
        return None;
    }
    if context.connected
        && !matches!(
            state.account,
            Account::SignedOut | Account::LoggingIn { .. }
        )
    {
        return None;
    }
    state
        .host_failure
        .as_ref()
        .filter(|(base_url, _)| *base_url == context.base_url)
        .map(|(_, why)| why.as_str())
}

/// `text` in lines of at most `width` characters, broken between words. A
/// word longer than that (an address) is a line of its own.
fn wrapped(text: &str, width: usize) -> Vec<String> {
    let mut lines: Vec<String> = Vec::new();
    for word in text.split_whitespace() {
        match lines.last_mut() {
            Some(line) if line.chars().count() + 1 + word.chars().count() <= width => {
                line.push(' ');
                line.push_str(word);
            }
            _ => lines.push(word.to_owned()),
        }
    }
    lines
}

/// The Cancel of the run in work, when a Cancel stops it with no harm: the
/// sign-in of `archestra login`, a run over the clients before it works on
/// any of them (the approval in the browser waits), else the client that a
/// run works on now. `None`: no run, or one that a Cancel would stop in the
/// middle of a change.
fn run_cancel(state: &State) -> Option<Action> {
    if matches!(state.account, Account::LoggingIn { .. }) || state.shared_cancel {
        return Some(Action::Cancel {
            app: super::status::NO_APP,
        });
    }
    state
        .apps
        .iter()
        .find(|app| {
            app.cancellable
                && matches!(
                    app.status,
                    AppStatus::Connecting | AppStatus::Disconnecting | AppStatus::SigningIn
                )
        })
        .map(|app| Action::Cancel { app: app.id })
}

/// The Cancel on the line of the host of `context`. Every Cancel is on the
/// line of a host, and none is among the clients: on the host that a run
/// connects or disconnects, else on the current host, whose clients a run
/// connects, disconnects or signs in.
fn host_cancel(context: &ContextLine, state: &State) -> Option<Action> {
    let here = match &state.host_run {
        Some((base_url, _)) => *base_url == context.base_url,
        None => context.current,
    };
    run_cancel(state).filter(|_| here)
}

/// What a click on a host does, in the words of the hosts window: it
/// connects a host that is not connected, and one that is connected with no
/// credential while its deployment offers one; it disconnects the connected
/// host. A connect of a host with no credential gets one first, with one
/// approval in the browser ([`super::actions`]). One that does not answer,
/// or answers in a format that this program does not read, can give none
/// now: the click disconnects it, the one thing that works.
fn host_action(context: &ContextLine, state: &State) -> (&'static str, Action) {
    let name = context.name.clone();
    let needs_credential =
        context.current && state.account == Account::SignedOut && state.can_sign_in;
    if context.connected && !needs_credential {
        ("Disconnect", Action::DisconnectContext { name })
    } else {
        ("Connect", host_connect(context))
    }
}

/// The connect of a host, whatever its state: what "Try again" does behind
/// a connect that failed, also while a click on the host disconnects it.
fn host_connect(context: &ContextLine) -> Action {
    let name = context.name.clone();
    if context.current {
        Action::ConnectContext { name }
    } else {
        Action::UseContext { name }
    }
}

/// Whether a desktop draws an item disabled: one with no action, so that
/// it does not look as if a click did something. A line whose picture is a
/// sign (a host during a run) is not: a disabled line has a grey picture,
/// and the sign is its colour. A line with a pictogram ("Log out" during a
/// run) is, as a line with no picture is.
pub fn draws_disabled(action: Option<&Action>, icon: Option<Icon>) -> bool {
    action.is_none() && !icon.is_some_and(|icon| icon.sign.is_some())
}

/// As much of `detail` as `fits`: what a line shows of its detail in the
/// room that the menu has for it. The whole detail; else fewer of its
/// words, from the first ("68" of "68 new"); else its first word cut
/// ([`cut`]). `None`: there is no room for any of it.
#[cfg(any(target_os = "macos", windows, test))]
pub fn fitted(detail: &str, fits: impl Fn(&str) -> bool) -> Option<String> {
    if fits(detail) {
        return Some(detail.to_owned());
    }
    let words: Vec<&str> = detail.split(' ').collect();
    let fewer = (1..words.len())
        .rev()
        .map(|kept| words[..kept].join(" "))
        .find(|part| fits(part));
    fewer.or_else(|| cut(words.first()?, fits))
}

/// As much of `text` as `fits`, cut at its end with an ellipsis: what a
/// line shows of a label in the room that the menu has for it. `None`:
/// not one character of it fits with the ellipsis.
#[cfg(any(target_os = "macos", windows, test))]
pub fn cut(text: &str, fits: impl Fn(&str) -> bool) -> Option<String> {
    if fits(text) {
        return Some(text.to_owned());
    }
    let characters: Vec<char> = text.chars().collect();
    (1..characters.len())
        .rev()
        .map(|kept| {
            let kept: String = characters[..kept].iter().collect();
            format!("{}…", kept.trim_end())
        })
        .find(|part| fits(part))
}

/// A line that comes and goes with a count, with the count in its label:
/// the line that sends the sessions that a periodic check kept. It must
/// not make the menu wider while it is there: its label is cut to the room
/// that the other lines of the menu give it ([`cut`]).
#[cfg(any(target_os = "macos", windows, test))]
pub fn comes_and_goes(entry: &Entry) -> bool {
    matches!(
        entry,
        Entry::Item {
            action: Some(Action::UploadChecked),
            ..
        }
    )
}

/// A line that must not make its menu wider: a line with a detail, whose
/// detail is cut to the room of the menu ([`fitted`]), and a line that
/// comes and goes with a count ([`comes_and_goes`]), whose label is.
#[cfg(any(target_os = "macos", test))]
pub fn is_cut(entry: &Entry) -> bool {
    comes_and_goes(entry)
        || matches!(
            entry,
            Entry::Submenu {
                detail: Some(_),
                ..
            }
        )
}

/// The lines of a menu as they count for its width, without what is cut
/// ([`is_cut`]): with no detail, and with no label on a line that comes and
/// goes. Two menus with the same lines here are as wide, so a desktop that
/// measures a menu keeps what it measured for them. They are without what
/// changes no width: the lines behind a line, and the frame of a sign that
/// pulses, which turns at every beat of a run.
#[cfg(any(target_os = "macos", test))]
pub fn width_lines(entries: &[Entry]) -> Vec<Entry> {
    entries
        .iter()
        .map(|entry| {
            let mut line = match entry {
                Entry::Submenu { label, icon, .. } => Entry::Submenu {
                    label: label.clone(),
                    detail: None,
                    icon: *icon,
                    entries: Vec::new(),
                },
                entry => entry.clone(),
            };
            match &mut line {
                Entry::Item { label, icon, .. } => {
                    if comes_and_goes(entry) {
                        label.clear();
                    }
                    if let Some(icon) = icon {
                        icon.faded = false;
                    }
                }
                Entry::Submenu {
                    icon: Some(icon), ..
                }
                | Entry::Stated { icon, .. } => icon.faded = false,
                _ => {}
            }
            line
        })
        .collect()
}

/// A label with its detail at the right end of `room`, the width that the
/// labels of its menu have, as `width` measures a text: for a menu with no
/// place for a detail but a column that makes it wider (Windows). The
/// label, spaces, then as much of the detail as fits after two spaces
/// ([`fitted`]). With room for none of it: the label alone.
#[cfg(any(windows, test))]
pub fn spaced(label: &str, detail: &str, room: f64, width: impl Fn(&str) -> f64) -> String {
    let space = width(" ");
    let free = room - width(label);
    let shown = (space > 0.0)
        .then(|| fitted(detail, |part| width(part) + 2.0 * space <= free))
        .flatten();
    match shown {
        Some(detail) => {
            let spaces = ((free - width(&detail)) / space).floor() as usize;
            format!("{label}{}{detail}", " ".repeat(spaces))
        }
        None => label.to_owned(),
    }
}

/// How many spaces after `text` make it as wide as `room`, as `width`
/// measures a text: for a menu with no other way to keep the room of a
/// line (Windows). The fewest that leave none of the room out: less than
/// one space too many.
#[cfg(any(windows, test))]
pub fn padding(text: &str, room: &str, width: impl Fn(&str) -> f64) -> usize {
    let missing = width(room) - width(text);
    let space = width(" ");
    if missing <= 0.0 || space <= 0.0 {
        return 0;
    }
    (missing / space).ceil() as usize
}

/// A line whose click leaves the menu open, on a system whose menu can
/// (macOS and Windows; on Linux the desktop draws the menu, and closes it
/// at every click). The click turns something on or off that the line
/// itself shows, and the open menu shows what it did: a switch with its
/// check mark ([`Action::turns_mark`]), and a host with its sign, which
/// the click connects or disconnects ([`Action::moves_host`]). A connect
/// that needs the approval in the browser opens its page; the menu then
/// closes when the system closes it for the browser.
///
/// The line is one also while a run is in work and it has no action: a
/// switch keeps its check mark then, and a host its sign. A click on it
/// does nothing then, and the menu stays open.
///
/// "Try again" behind a host whose connect failed is not one, though it
/// connects the host: the lines behind the host change at its click
/// (Cancel comes), and a second click would fall on one of them.
pub fn stays_open(entry: &Entry) -> bool {
    let Entry::Item {
        action, mark, icon, ..
    } = entry
    else {
        return false;
    };
    let switch = matches!(mark, Mark::Check(_));
    let sign = icon.is_some_and(|icon| icon.sign.is_some());
    match action {
        Some(action) => (switch && action.turns_mark()) || (sign && action.moves_host()),
        None => switch || sign,
    }
}

/// The words before the name of a host in its line, on a menu with
/// pictures: what [`host_entry`] says in words. A desktop that names a
/// line by the name of its host takes them off.
pub const HOST_PREFIXES: [&str; 3] = ["Can't reach ", "Connecting to ", "Disconnecting from "];

/// The state of a host whose Archestra answers while this computer has no
/// credential for it: a click connects it.
pub const SIGNED_OUT: &str = "Not connected";

/// What a run in work does to the host of `context`, if one does.
fn host_run(context: &ContextLine, state: &State) -> Option<HostRun> {
    state
        .host_run
        .as_ref()
        .and_then(|(base_url, run)| (*base_url == context.base_url).then_some(*run))
}

/// The state of a host: its sign, and the same in words. Each state is
/// its own: a run that connects or disconnects the host, then, for the
/// connected host, whether its Archestra answers, and whether this
/// computer is logged in to it. A host that answers and that this computer
/// is signed out of is not "Logged in", and it did not fail: it has a sign
/// of its own.
pub fn host_state(context: &ContextLine, state: &State) -> (Sign, &'static str) {
    match host_run(context, state) {
        Some(HostRun::Connecting) => return (Sign::Working, "Connecting"),
        Some(HostRun::Disconnecting) => return (Sign::Working, "Disconnecting"),
        None => {}
    }
    if host_failure(context, state).is_some() {
        return (Sign::ConnectFailed, CONNECT_FAILED);
    }
    match (context.connected, context.current) {
        (false, _) => (Sign::Off, "Disconnected"),
        (true, false) => (Sign::On, "Connected"),
        (true, true) => match (health(state), &state.account) {
            (Health::Connected, Account::SignedIn(_)) => (Sign::On, "Connected"),
            (Health::Connected, Account::SignedOut) => (Sign::Reached, SIGNED_OUT),
            // The connect waits for the approval in the browser.
            (Health::Connected, Account::LoggingIn { .. }) => (Sign::Working, "Connecting"),
            // The host offers no login: connected is all it can be.
            (Health::Connected, Account::NotOffered) => (Sign::On, "Connected"),
            (Health::Connecting, _) => (Sign::Working, "Connecting"),
            (Health::Failed, _) => (Sign::Failed, "Can't reach"),
            (Health::NotConnected, _) => (Sign::Off, "Disconnected"),
        },
    }
}

/// What `archestra status` says of the clients together: a run in work, a
/// sign-in that is needed, else how many are connected. The menu is the
/// current context's: a client that is connected to another context is not
/// connected here, in this line and in its own.
fn clients_state(apps: &[AppLine]) -> (Sign, String) {
    let busy = any_in_work(apps);
    // Connected on this computer, with a setup that no longer works.
    let ended = apps.iter().filter(|app| has_ended(app)).count();
    let connected: Vec<&AppLine> = apps
        .iter()
        .filter(|app| app.status == AppStatus::Connected)
        .collect();
    let sign_in_needed = connected
        .iter()
        .any(|app| app.setup.as_ref().is_some_and(|setup| setup.sign_in_needed));
    // The sign is the one of the client that most needs a look.
    let has = |sign: Sign| connected.iter().any(|app| connected_sign(app) == sign);
    let sign = match connected.len() {
        _ if busy => Sign::Working,
        _ if has(Sign::Failed) => Sign::Failed,
        _ if has(Sign::Needs) => Sign::Needs,
        0 => Sign::Off,
        _ => Sign::On,
    };
    let words = match connected.len() {
        _ if busy => "Working".to_owned(),
        count if ended > 0 => {
            let verb = if ended == 1 { "works" } else { "work" };
            let ended_words = format!("{ended} no longer {verb}");
            match count - ended {
                0 => ended_words,
                count => format!("{count} connected, {ended_words}"),
            }
        }
        _ if sign_in_needed => "Finish connecting".to_owned(),
        0 => "None connected".to_owned(),
        count => format!("{count} connected"),
    };
    (sign, words)
}

/// The setup that a client is connected through: its own, or the one of
/// the client that it shares its settings with.
fn setup_behind(app: &AppLine) -> Option<&Setup> {
    match &app.shared {
        Some(Shared::Whole { setup, .. }) => Some(setup),
        _ => app.setup.as_ref(),
    }
}

/// The client is connected through a setup that no longer works.
fn has_ended(app: &AppLine) -> bool {
    app.status == AppStatus::Connected
        && setup_behind(app).is_some_and(|setup| setup.ended.is_some())
}

/// The sign of a connected client, from its setup: red when a step
/// failed, amber when a step or the sign-in needs the person, else green.
/// It is never greener than the steps behind it.
fn connected_sign(app: &AppLine) -> Sign {
    if let Some(Shared::Whole { setup, too_old, .. }) = &app.shared {
        return match setup_sign(setup) {
            Sign::On if *too_old => Sign::Needs,
            sign => sign,
        };
    }
    app.setup.as_ref().map_or(Sign::On, setup_sign)
}

/// The sign of the setup of a connected client.
pub(super) fn setup_sign(setup: &Setup) -> Sign {
    if setup.steps.iter().any(|step| step.sign == Sign::Failed) {
        Sign::Failed
    } else if setup.needs_person || setup.sign_in_needed {
        Sign::Needs
    } else {
        Sign::On
    }
}

/// "Connect all", at the top: always in its place, greyed with nothing to
/// do and while a run is in work. The click on a host connects and
/// disconnects it; this line connects every client of the current host,
/// the first time too.
///
/// - The host is connected: it connects every client that is not
///   connected.
/// - The host is disconnected: it connects the host with every client.
///
/// Either way, only once a check of the host got an answer ([`connects`]).
fn connect_all(state: &State) -> Entry {
    let action = connects(state).then_some(Action::ConnectAll);
    match action.filter(|_| !in_work(state)) {
        Some(action) => item("Connect all".to_owned(), action, Mark::None),
        None => Entry::Note("Connect all".to_owned()),
    }
}

/// A client is there to connect. Only once a check of the deployment got an
/// answer: until then the menu does not know which clients it sets up on
/// its Connect page only, and "Connect all" would find nothing to do.
fn connects(state: &State) -> bool {
    state.reach == Reach::Reachable
        && state.offers_now
        && state.apps.iter().any(|app| {
            matches!(
                app.status,
                AppStatus::NotConnected
                    | AppStatus::Remembered
                    | AppStatus::ConnectedElsewhere(_)
                    | AppStatus::EarlierVersion
            )
        })
}

/// A run is in work: of a deployment, or of one of the clients.
fn in_work(state: &State) -> bool {
    state.busy || state.switching || any_in_work(&state.apps)
}

/// A run works on one of the clients.
fn any_in_work(apps: &[AppLine]) -> bool {
    apps.iter().any(|app| {
        app.part_run.is_some()
            || matches!(
                app.status,
                AppStatus::Connecting
                    | AppStatus::Cancelling
                    | AppStatus::SigningIn
                    | AppStatus::Disconnecting
            )
    })
}

/// The lines of the clients: one for each client that the program
/// connects here, its sign saying its state, and under it only its
/// sign-in. The Cancel of a run is on the line of its host
/// ([`host_cancel`]), never among the clients. A client
/// that the program cannot connect to the current deployment has no line:
/// one that the deployment does not offer, and one that it sets up on its
/// Connect page only.
fn clients_entries(state: &State) -> Vec<Entry> {
    let mut entries = Vec::new();
    for app in &state.apps {
        let Some(line) = app_line(app, state.signs) else {
            continue;
        };
        entries.push(line);
        // A connected client that waits for its sign-in has the line that
        // the texts of the tray point to.
        if app.status == AppStatus::Connected
            && app.setup.as_ref().is_some_and(|setup| setup.sign_in_needed)
            && !in_work(state)
        {
            entries.push(item(
                SIGN_IN_ITEM.to_owned(),
                Action::SignIn { app: app.id },
                Mark::None,
            ));
        }
        // So has one whose setup ended, when a connect brings it back.
        let ended = app.setup.as_ref().and_then(|setup| setup.ended.as_ref());
        if ended.is_some_and(|ended| ended.remedy == Remedy::Connect)
            && has_ended(app)
            && !in_work(state)
        {
            entries.push(item(
                CONNECT_AGAIN.to_owned(),
                Action::Connect { app: app.id },
                Mark::None,
            ));
        }
    }
    if entries.is_empty() {
        // Until the deployment says what it offers, the menu does not know
        // that no app is there to connect: it says nothing, not a line
        // that goes away at the answer. Nor while a run moves a host, which
        // takes the clients off one host before it lists those of the next.
        if host_moves(state)
            || state.switching
            || state
                .apps
                .iter()
                .any(|app| app.status == AppStatus::NotKnown)
        {
            return Vec::new();
        }
        return vec![Entry::Note(NO_CLIENTS.to_owned())];
    }
    entries
}

/// A run connects a host, which is or becomes the current one, or takes
/// the current one off. Its clients and its MCP bridge follow within the
/// run, so what the menu says of them in between is not what stays. A run
/// that revokes or removes another host leaves them as they are.
fn host_moves(state: &State) -> bool {
    let run = match &state.host_run {
        Some((_, HostRun::Connecting)) => true,
        Some((base_url, HostRun::Disconnecting)) => {
            current(state).is_some_and(|current| current.base_url == *base_url)
        }
        None => false,
    };
    run || matches!(state.account, Account::LoggingIn { .. })
}

/// A separator after the lines so far, unless one ends them already: a
/// part of the menu with no line leaves no second separator.
fn separate(entries: &mut Vec<Entry>) {
    if entries.last() != Some(&Entry::Separator) {
        entries.push(Entry::Separator);
    }
}

/// What the clients say with no app on this computer to connect.
pub const NO_CLIENTS: &str = "No supported app on this computer";

/// The line of "Choose what to connect".
pub const CHOOSE: &str = "Choose what to connect";

/// The lines of "Choose what to connect": each part on or off for every
/// app, with a check mark while it is on. Greyed while a run is in work.
fn choose_entries(state: &State) -> Vec<Entry> {
    crate::connect::choice::CHOOSABLE
        .into_iter()
        .map(|part| {
            let on = !state.chosen_off.contains(&part);
            Entry::Item {
                subtitle: None,
                label: chosen_label(part).to_owned(),
                action: (!in_work(state)).then_some(Action::ChooseParts {
                    part: part.name(),
                    on: !on,
                }),
                mark: Mark::Check(on),
                icon: None,
                help: None,
            }
        })
        .collect()
}

/// The words of a part in "Choose what to connect".
pub fn chosen_label(part: crate::connect::plan::Part) -> &'static str {
    crate::connect::choice::label(part)
}

/// The line of a client that is on this computer: its logo with the sign
/// of its state. A click opens the client ([`Action::Open`]): in a terminal
/// with its command, or as the app it is (Claude Desktop). While a run
/// works on the client, and for a client that the program cannot open (no
/// command, and no app that it starts), the line only says the state: a
/// line of a state then, not an item with no action, which the desktops
/// draw disabled, with its sign in grey.
/// `None`: not installed, or the program cannot connect it to the current
/// deployment.
fn app_line(app: &AppLine, signs: bool) -> Option<Entry> {
    if app.status == AppStatus::NotInstalled {
        return None;
    }
    let (sign, words) = app_face(app)?;
    // The line is a switch: a connected client is on, also while a step of
    // its setup needs the person or a run works on it. Its help says what.
    // One whose setup ended is not: the app gets no answer through it.
    let sign = if has_ended(app) {
        Sign::Needs
    } else if app.status == AppStatus::Connected || app.connected_here {
        Sign::On
    } else {
        sign
    };
    let label = if signs {
        app.label.to_owned()
    } else {
        format!("{} · {words}", app.label)
    };
    let icon = Icon {
        sign: signs.then_some(sign),
        ..Icon::app(app.id)
    };
    let help = Some(app_help(app, words));
    let opens = !any_in_work(std::slice::from_ref(app))
        && crate::connect::apps::find(app.id).is_some_and(crate::connect::apps::App::can_open);
    Some(if opens {
        Entry::Item {
            subtitle: None,
            label,
            action: Some(Action::Open { app: app.id }),
            mark: Mark::None,
            icon: Some(icon),
            help,
        }
    } else {
        Entry::Stated { label, icon, help }
    })
}

/// What the line of a client says when the pointer rests on it: what is
/// wrong with the client, in a few words, because the sign alone does not
/// say why it is amber or red. Each step of its setup that needs the
/// person or failed is one line. A client with nothing wrong says its
/// state.
fn app_help(app: &AppLine, words: &str) -> String {
    // Not while a run works on the client: the line says the run.
    if let (Some(waits), AppStatus::NotConnected) = (&app.waits, &app.status) {
        let why = match waits {
            Waits::Closed => format!("Connects on its own after you quit {}", app.label),
            Waits::ClaudeSignIn => format!(
                "Needs your sign-in to Claude: run archestra connect {}",
                app.id
            ),
            Waits::Failed(said) => said.clone(),
        };
        return format!("{words}\n{why}").trim_end().to_owned();
    }
    match (&app.shared, &app.status) {
        (
            Some(Shared::Whole {
                with,
                setup,
                too_old,
            }),
            AppStatus::Connected,
        ) => {
            let mut lines = vec![words.to_owned(), format!("Uses the same setup as {with}")];
            lines.extend(setup_help(setup));
            if *too_old {
                let tools = crate::connect::plan::Part::Tools.label();
                lines.push(format!("{tools}: {}", too_old_state(app.label)));
            }
            return lines.join("\n");
        }
        (
            Some(Shared::ToolCallsUnseen { with, change }),
            AppStatus::NotConnected | AppStatus::Remembered,
        ) => {
            let mut help = format!(
                "{words}\nWith the setup of {with}, the LLM proxy does not see every tool call"
            );
            // Why it waits for the person.
            if let Some(change) = change {
                help.push_str(&match change {
                    crate::connect::apps::CodexChange::PluginsGo => {
                        format!("\nConnecting it removes the plugins of {with}, so it waits for you")
                    }
                    crate::connect::apps::CodexChange::PartsComeBack => {
                        format!("\nConnecting it turns on parts that are off in {with}, so it waits for you")
                    }
                });
            }
            return help;
        }
        _ => {}
    }
    let Some(setup) = app
        .setup
        .as_ref()
        .filter(|_| app.status == AppStatus::Connected)
    else {
        return words.to_owned();
    };
    let lines = setup_help(setup);
    if lines.is_empty() {
        return words.to_owned();
    }
    lines.join("\n")
}

/// The state of the tools of a client whose Codex is too old for them.
fn too_old_state(label: &str) -> String {
    format!(
        "Needs Codex {} or later. Update {label}",
        crate::connect::apps::CODEX_WITH_HEADERS_HELPER
    )
}

/// The steps of a setup that need the person or failed, one line each.
fn setup_help(setup: &Setup) -> Vec<String> {
    if let Some(ended) = &setup.ended {
        let what_to_do = match ended.remedy {
            Remedy::Connect => format!("Click {CONNECT_AGAIN}"),
            Remedy::Admin => setup_check::ASK_AN_ADMIN.to_owned(),
        };
        return vec![
            format!("Its setup {}", setup_check::ENDED.to_lowercase()),
            ended.reason.clone(),
            what_to_do,
        ];
    }
    let mut lines: Vec<String> = setup
        .steps
        .iter()
        .filter(|step| matches!(step.sign, Sign::Needs | Sign::Failed))
        .map(|step| match (step.label.as_str(), step.sign) {
            (crate::connect::status::SIGN_IN_LABEL, Sign::Needs) => SIGN_IN_HELP.to_owned(),
            _ => format!("{}: {}", step.label, step.state),
        })
        .collect();
    if setup.sign_in_needed && !lines.iter().any(|line| line == SIGN_IN_HELP) {
        lines.insert(0, SIGN_IN_HELP.to_owned());
    }
    lines
}

/// The line under a connected client that finishes its connection to the
/// MCP gateway: a click runs it (`connect <app> --sign-in`).
pub const SIGN_IN_ITEM: &str = "Connect to the MCP gateway";

/// What the line of a client says, when the pointer rests on it, while
/// the client waits for its connection to the MCP gateway.
const SIGN_IN_HELP: &str = "Not connected to the MCP gateway yet";

/// The sign and the words of the line of a client. `None`: the program
/// cannot connect it to the current deployment, so the menu does not list
/// it.
pub fn app_face(app: &AppLine) -> Option<(Sign, &'static str)> {
    Some(match &app.status {
        AppStatus::NotConnected | AppStatus::ConnectedElsewhere(_) => (Sign::Off, "Not connected"),
        AppStatus::Remembered => (Sign::Off, "Disconnected"),
        AppStatus::NotInstalled => (Sign::Missing, "Not installed"),
        AppStatus::Disabled | AppStatus::PageOnly | AppStatus::NotKnown => return None,
        AppStatus::Connected => {
            let words = match setup_behind(app) {
                Some(Setup {
                    ended: Some(ended), ..
                }) => Setup::ended_words(ended),
                Some(setup) if setup.sign_in_needed => "Finish connecting",
                _ => "Connected",
            };
            (connected_sign(app), words)
        }
        AppStatus::EarlierVersion => (Sign::Off, EARLIER_VERSION),
        AppStatus::Connecting => (Sign::Working, "Connecting"),
        AppStatus::SigningIn => (Sign::Working, "Connecting"),
        AppStatus::Disconnecting => (Sign::Working, "Disconnecting"),
        AppStatus::Cancelling => (Sign::Working, "Cancelling"),
    })
}

const EARLIER_VERSION: &str = "Set up by an earlier version";

/// The button of the hosts window that adds a host, from the profile that
/// its Connect page downloads.
pub const ADD_FROM_PROFILE: &str = "Add from profile";

/// The title of the hosts window.
pub const HOSTS_TITLE: &str = "Hosts";

/// The sign-ins of this computer, for the hosts window: when each was last
/// used, by the origin of its deployment, and the time now, in seconds
/// since 1970.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SignIns {
    pub last_used: Vec<(String, u64)>,
    pub now: u64,
}

impl SignIns {
    /// When the sign-in to the deployment of `base_url` was last used.
    /// `None`: this computer is not signed in there.
    fn last_used(&self, base_url: &str) -> Option<u64> {
        let origin = crate::connect::remote::origin_of(base_url);
        self.last_used
            .iter()
            .find(|(of, _)| *of == origin)
            .map(|(_, at)| *at)
    }
}

/// When a sign-in was last used, in words, as the devices table of the
/// Connect page says it of this computer: "Last used 5 minutes ago".
pub fn last_used_words(at: u64, now: u64) -> String {
    const MINUTE: u64 = 60;
    const HOUR: u64 = 60 * MINUTE;
    const DAY: u64 = 24 * HOUR;
    const MONTH: u64 = 30 * DAY;
    const YEAR: u64 = 365 * DAY;
    let ago = now.saturating_sub(at);
    if ago < MINUTE {
        return "Last used just now".to_owned();
    }
    let (count, unit) = if ago < HOUR {
        (ago / MINUTE, "minute")
    } else if ago < DAY {
        (ago / HOUR, "hour")
    } else if ago < MONTH {
        (ago / DAY, "day")
    } else if ago < YEAR {
        (ago / MONTH, "month")
    } else {
        (ago / YEAR, "year")
    };
    let plural = if count == 1 { "" } else { "s" };
    format!("Last used {count} {unit}{plural} ago")
}

/// The hosts window, ready to draw: one row for each host, then "Add from
/// profile" and "Close". Every desktop draws it from this.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostsView {
    pub hosts: Vec<HostRow>,
    /// A text over the rows: why there are none, or why the hosts cannot
    /// be read.
    pub note: Option<String>,
    /// There is no host, and nothing went wrong: a desktop that draws an
    /// empty state of its own shows [`NO_HOSTS`] and [`NO_HOSTS_HINT`] in
    /// place of the note.
    pub empty: bool,
    /// A run is in work: the buttons of the rows and "Add from profile"
    /// do nothing until it ends.
    pub busy: bool,
}

/// One host of the window: its name, its address under it, its state, and
/// its buttons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostRow {
    pub shown: String,
    pub address: String,
    pub sign: Sign,
    pub state: &'static str,
    /// "Connect" or "Disconnect", as a click on the host in the menu: both
    /// ask first.
    pub toggle: (&'static str, Action),
    pub rename: Action,
    pub remove: Action,
    /// When this computer last used its sign-in to the host
    /// ([`last_used_words`]). `None`: it is not signed in there.
    pub last_used: Option<String>,
    /// "Revoke": signs this computer out of the host, as the Revoke of the
    /// device on its Connect page does from the other side. `None`: it is
    /// not signed in there.
    pub revoke: Option<Action>,
}

impl HostsView {
    /// The two windows differ at most in the words of the last uses, which
    /// change every minute and with each token: a window writes them in
    /// place, and keeps its focus and its tip. A host that gained or lost
    /// its sign-in is another window.
    pub fn same_but_last_used_words(&self, other: &Self) -> bool {
        let without_words = |view: &Self| {
            let mut view = view.clone();
            for host in &mut view.hosts {
                host.last_used = host.last_used.as_ref().map(|_| String::new());
            }
            view
        };
        without_words(self) == without_words(other)
    }
}

/// The title of the button of a host that signs this computer out of it.
pub const REVOKE: &str = "Revoke";

/// The hosts window of `state`, with the sign-ins of this computer.
pub fn hosts_view(state: &State, sign_ins: &SignIns) -> HostsView {
    let busy = in_work(state);
    let contexts = match &state.contexts {
        Contexts::Ready(contexts) => contexts,
        Contexts::Unreadable(reason) => {
            return HostsView {
                hosts: Vec::new(),
                note: Some(reason.clone()),
                empty: false,
                busy,
            };
        }
    };
    let hosts: Vec<HostRow> = contexts
        .iter()
        .map(|context| {
            let name = context.name.clone();
            let (sign, words) = host_state(context, state);
            let toggle = host_action(context, state);
            let last_used = sign_ins.last_used(&context.base_url);
            HostRow {
                shown: context.shown(),
                address: context.base_url.clone(),
                sign,
                state: words,
                toggle,
                rename: Action::RenameContext { name: name.clone() },
                remove: Action::RemoveContext { name: name.clone() },
                last_used: last_used.map(|at| last_used_words(at, sign_ins.now)),
                revoke: last_used.map(|_| Action::RevokeContext { name }),
            }
        })
        .collect();
    let empty = hosts.is_empty();
    let note = empty
        .then(|| format!("{NO_HOSTS}. Add one from its profile. Get it here: {PROFILE_SOURCE}."));
    HostsView {
        hosts,
        note,
        empty,
        busy,
    }
}

/// The empty state of the hosts window: its title, and what to do.
pub const NO_HOSTS: &str = "No hosts yet";
pub const NO_HOSTS_HINT: &str = "Connect a host on its Connect page, and it shows here.";

/// The note of the hosts window under its hosts: where a new one comes
/// from.
pub const NEW_HOST_NOTE: &str = "Connect a new host on its Connect page.";

/// Where a person gets the profile of a deployment, as the path of the
/// clicks. It names no product: the deployment to add has no name here
/// yet.
pub const PROFILE_SOURCE: &str = "web app of the deployment → Connect → Download its profile";

/// What a line says more when the pointer rests on it, on a desktop whose
/// menu shows such a text: what the person needs before the click.
pub fn help(action: &Action) -> Option<String> {
    match action {
        Action::AddContext => Some(format!(
            "A profile is the file of a deployment. Get it here: {PROFILE_SOURCE}."
        )),
        _ => None,
    }
}

/// The lines of the local MCP servers, in the menu itself: one line for
/// each MCP server that the MCP bridge of the connected deployment serves,
/// its sign saying its state. A click opens its page in Archestra, and its
/// state in words, with why it failed, shows when the pointer rests on it.
///
/// The MCP bridge starts when the deployment connects or the tray icon
/// starts, and stops when it disconnects. It has no Stop: while the tray
/// icon runs, the MCP bridge runs. Its own line shows only when it needs the
/// person: to set it up, to start one that stopped, or while a run of the
/// tray icon moves it. One that runs with no MCP server has no line, and
/// neither has the one of a deployment that is disconnected: the line of
/// the host says so. `host_moves`: a run connects or disconnects a host
/// ([`host_moves`]), and the MCP bridge follows it, so no line asks the
/// person for it.
fn local_mcp_entries(
    bridge: &Bridge,
    current: &ContextLine,
    signs: bool,
    host_moves: bool,
) -> Vec<Entry> {
    let working = |words: &str| Entry::Note(format!("{LOCAL_MCPS} · {words}"));
    let cancel = || {
        item(
            "Cancel".to_owned(),
            Action::Cancel { app: BRIDGE_KEY },
            Mark::None,
        )
    };
    match bridge {
        Bridge::Busy => vec![working(bridge_working(bridge))],
        // A start may wait for the person for minutes: Cancel ends it, so
        // that a person who closed the page of the approval can start again.
        Bridge::Starting { .. } => vec![working(bridge_working(bridge)), cancel()],
        _ if !current.connected => Vec::new(),
        Bridge::NotLinked | Bridge::Stopped if host_moves => Vec::new(),
        Bridge::NotLinked => vec![Entry::Item {
            subtitle: None,
            label: SET_UP_LOCAL_MCPS.to_owned(),
            action: Some(Action::StartBridge),
            mark: Mark::None,
            icon: signs.then_some(Icon::sign(Sign::Off)),
            help: Some(SET_UP_LOCAL_MCPS_HELP.to_owned()),
        }],
        // It ended, or `archestra bridge stop` stopped it.
        Bridge::Stopped => vec![Entry::Item {
            subtitle: None,
            label: START_LOCAL_MCPS.to_owned(),
            action: Some(Action::StartBridge),
            mark: Mark::None,
            icon: signs.then_some(Icon::sign(Sign::Off)),
            help: Some(START_LOCAL_MCPS_HELP.to_owned()),
        }],
        Bridge::Running { servers } => servers
            .iter()
            .flatten()
            .map(|server| server_entry(server, signs))
            .collect(),
    }
}

/// The line of a local MCP server: its name with the sign of its state, or
/// on a menu with no pictures its state in words after it.
fn server_entry(server: &McpServer, signs: bool) -> Entry {
    let label = if signs {
        server.name.clone()
    } else {
        format!("{} · {}", server.name, server_state_word(&server.state))
    };
    Entry::Item {
        subtitle: None,
        label,
        action: Some(Action::OpenMcpServer {
            name: server.name.clone(),
            channel: server.channel.clone(),
        }),
        mark: Mark::None,
        icon: signs.then_some(Icon::sign(server_sign(&server.state))),
        help: Some(format!("{}\n{SERVER_HELP}", server_words(server))),
    }
}

/// The line of a local MCP bridge that this computer is not linked to.
const SET_UP_LOCAL_MCPS: &str = "Set up local MCPs";
const SET_UP_LOCAL_MCPS_HELP: &str = "Run the MCP servers that you add in Archestra on this computer. Approve this computer in the browser first.";
/// The line of a local MCP bridge that stopped.
const START_LOCAL_MCPS: &str = "Start local MCPs";
const START_LOCAL_MCPS_HELP: &str = "The local MCP servers stopped. Click to start them again.";
/// The second line of the help of a local MCP server: what it is, and what
/// a click does. A server can have the name of an app ("Chrome").
const SERVER_HELP: &str = "Local MCP server · Click to open it in Archestra";

/// What the MCP bridge says while a run of the tray icon moves it. The
/// start of a computer that is not linked says what it waits for.
fn bridge_working(bridge: &Bridge) -> &'static str {
    match bridge {
        Bridge::Starting { linked: false } => BRIDGE_APPROVAL,
        Bridge::Starting { linked: true } => "Starting",
        _ => "Working",
    }
}

/// The sign of the line of the MCP bridge.
fn bridge_sign(bridge: &Bridge, current: &ContextLine) -> Sign {
    match bridge {
        Bridge::Busy | Bridge::Starting { .. } => Sign::Working,
        Bridge::Running { .. } if current.connected => Sign::On,
        Bridge::Running { .. } | Bridge::Stopped | Bridge::NotLinked => Sign::Off,
    }
}

/// The sign of an MCP server, from the name of its state in the state
/// file.
fn server_sign(state: &str) -> Sign {
    match state {
        "running" => Sign::On,
        "starting" => Sign::Working,
        "failed" => Sign::Failed,
        "no_command" => Sign::Needs,
        _ => Sign::Off,
    }
}

/// What the MCP bridge of a deployment that is disconnected says, and what
/// the one of a computer that was never linked to the deployment says.
const BRIDGE_WAITS: &str = "Stopped · starts when you connect";
const BRIDGE_NOT_SET_UP: &str = "Not set up on this computer";
/// What the MCP bridge says while "Set up" waits for the person.
const BRIDGE_APPROVAL: &str = "Waiting for your approval in the browser";

fn running_line(servers: Option<&[McpServer]>) -> String {
    match servers.map(<[_]>::len) {
        None => "Running".to_owned(),
        Some(0) => "Running · no local MCP servers".to_owned(),
        Some(1) => "Running · 1 local MCP server".to_owned(),
        Some(count) => format!("Running · {count} local MCP servers"),
    }
}

/// The state of an MCP server in words, with why it failed: the words of
/// `archestra bridge status`, with a capital.
fn server_words(server: &McpServer) -> String {
    capitalized(&crate::bridge::status::server_state(
        &server.state,
        server.error.as_deref(),
    ))
}

/// The state of an MCP server in one or two words, after its name on a menu
/// with no pictures.
fn server_state_word(state: &str) -> String {
    match state {
        "no_command" => "No command".to_owned(),
        "stopped" => "Turned off".to_owned(),
        other => capitalized(other),
    }
}

fn capitalized(text: &str) -> String {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) => first.to_uppercase().chain(chars).collect(),
        None => String::new(),
    }
}

fn quit() -> Entry {
    item("Quit".to_owned(), Action::Quit, Mark::None)
}

/// The line that opens the dialog of the upload of the sessions, which
/// the Nocturne of the deployment reads.
pub const UPLOAD_SESSIONS: &str = "Upload sessions";
pub const UPLOAD_ALL: &str = "Upload all";
pub const STOP_UPLOAD: &str = "Stop upload";
pub const FILTER_SESSIONS: &str = "Filter out…";
pub const PERIODIC_UPLOAD: &str = "Periodic upload";
pub const ASK_BEFORE_UPLOAD: &str = "Ask before each upload";
pub const EDIT_PRIVACY_PROMPT: &str = "Edit privacy prompt…";
pub const CHECK_FAILED: &str = "Last check failed · Open log";
/// The line of the personal Nocturne proposals not applied yet.
pub const NOCTURNE_PROPOSALS: &str = "Nocturne proposals";

/// "Upload sessions": the upload, the filter and the periodic upload.
fn sessions_entries(sessions: &SessionsLine) -> Vec<Entry> {
    // One line says where the sessions are, and the line under it starts
    // the upload or stops it: an upload that starts or ends moves no line
    // under the pointer of an open menu. While it runs, how far it is takes
    // the place of the counts, which are the ones of before it, and keeps
    // their room: the menu is as wide as with them.
    let counts = format!(
        "{} new · {} uploaded · {} left out",
        sessions.waiting, sessions.uploaded, sessions.left_out
    );
    let mut entries = vec![
        Entry::Counts {
            text: sessions.uploading.clone().unwrap_or_else(|| counts.clone()),
            room: counts,
        },
        match &sessions.uploading {
            Some(_) => item(STOP_UPLOAD.to_owned(), Action::StopUpload, Mark::None),
            None => item(UPLOAD_ALL.to_owned(), Action::UploadSessions, Mark::None),
        },
    ];
    entries.push(item(
        FILTER_SESSIONS.to_owned(),
        Action::FilterSessions,
        Mark::None,
    ));
    entries.push(Entry::Separator);
    let on = sessions.periodic.is_some();
    // Off, the periodic upload asks first when it is turned on.
    let ask = sessions.periodic.unwrap_or(true);
    entries.push(item(
        PERIODIC_UPLOAD.to_owned(),
        Action::PeriodicUpload { on: !on, ask },
        Mark::Check(on),
    ));
    // Always there, so that the lines do not move under the pointer of an
    // open menu; it turns only while the periodic upload is on.
    entries.push(Entry::Item {
        subtitle: None,
        label: ASK_BEFORE_UPLOAD.to_owned(),
        action: on.then_some(Action::PeriodicUpload { on, ask: !ask }),
        mark: Mark::Check(ask),
        icon: None,
        help: None,
    });
    entries.push(item(
        EDIT_PRIVACY_PROMPT.to_owned(),
        Action::EditPrivacyPrompt,
        Mark::None,
    ));
    if on && sessions.failed {
        entries.push(Entry::Separator);
        entries.push(item(
            CHECK_FAILED.to_owned(),
            Action::OpenPeriodicLog,
            Mark::None,
        ));
    }
    entries
}

/// The first line of the menu after a periodic check that asks first: a
/// click sends the sessions Claude checked.
fn checked_upload(state: &State) -> Option<Entry> {
    let sessions = state.sessions.as_ref()?;
    if sessions.uploading.is_some() || sessions.periodic != Some(true) || sessions.checked == 0 {
        return None;
    }
    current(state).filter(|current| current.connected)?;
    Some(Entry::Item {
        subtitle: None,
        label: match sessions.checked {
            1 => "Upload 1 checked session".to_owned(),
            n => format!("Upload {n} checked sessions"),
        },
        action: Some(Action::UploadChecked),
        mark: Mark::None,
        icon: state.signs.then_some(Icon::sign(Sign::Needs)),
        help: None,
    })
}

/// The line of the MCP bridge of the connected deployment: the MCP servers
/// that run on this computer.
pub const LOCAL_MCPS: &str = "Local MCPs";

fn item(label: String, action: Action, mark: Mark) -> Entry {
    Entry::Item {
        subtitle: None,
        label,
        action: Some(action),
        mark,
        icon: None,
        help: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::connect::apps::CodexChange;

    fn context(name: &str, current: bool) -> ContextLine {
        ContextLine {
            name: name.to_owned(),
            base_url: format!("https://{name}"),
            current,
            connected: current,
        }
    }

    fn app(id: &'static str, label: &'static str, status: AppStatus) -> AppLine {
        AppLine {
            id,
            label,
            connected_here: status == AppStatus::Connected,
            status,
            setup: None,
            shared: None,
            waits: None,
            run: Vec::new(),
            part_run: None,
            cancellable: true,
        }
    }

    /// One context, Claude Code connected, Codex not, the MCP bridge
    /// running with one MCP server.
    fn state() -> State {
        State {
            contexts: Contexts::Ready(vec![context("acme.example.com", true)]),
            reach: Reach::Reachable,
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::Connected),
                app("codex", "Codex", AppStatus::NotConnected),
            ],
            bridge: Bridge::Running {
                servers: Some(vec![server("files", "running")]),
            },
            switching: false,
            busy: false,
            sessions: None,
            account: Account::NotOffered,
            knows_offer: true,
            offers_now: true,
            can_sign_in: true,
            has_credential: false,
            chosen_off: Vec::new(),
            proposals: Vec::new(),
            host_run: None,
            signs: false,
            shared_cancel: false,
            approval_waiting: false,
            host_failure: None,
            faded: false,
            local: LocalApp::None,
        }
    }

    /// While a run connects the host, its line says so with the sign of
    /// work, and pulses. Every other line is a switch, on or off: a client
    /// in the run is off, a connected one that waits for its sign-in is on,
    /// a starting or failed MCP server is off.
    #[test]
    fn only_the_host_shows_a_connection_in_work() {
        let mut waits = app("codex", "Codex", AppStatus::Connected);
        waits.setup = Some(Setup {
            sign_in_needed: true,
            ..Setup::default()
        });
        let connecting = |faded: bool| State {
            signs: true,
            faded,
            host_run: Some(("https://acme.example.com".to_owned(), HostRun::Connecting)),
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::Connecting),
                waits.clone(),
                app("opencode", "OpenCode", AppStatus::Connected),
            ],
            bridge: Bridge::Running {
                servers: Some(vec![
                    server("files", "running"),
                    server("git", "starting"),
                    server("web", "failed"),
                    server("shell", "no_command"),
                ]),
            },
            ..state()
        };
        fn signs(entries: &[Entry], found: &mut Vec<(String, Sign, bool)>) {
            for entry in entries {
                let (label, icon) = match entry {
                    Entry::Item { label, icon, .. } | Entry::Submenu { label, icon, .. } => {
                        (label, icon.as_ref())
                    }
                    Entry::Stated { label, icon, .. } => (label, Some(icon)),
                    _ => continue,
                };
                if let Some(Icon {
                    sign: Some(sign),
                    faded,
                    ..
                }) = icon
                {
                    found.push((label.clone(), *sign, *faded));
                }
                if let Entry::Submenu { entries, .. } = entry {
                    signs(entries, found);
                }
            }
        }
        let mut found = Vec::new();
        signs(&menu(&connecting(true)), &mut found);
        assert_eq!(
            found,
            [
                ("acme.example.com".to_owned(), Sign::Working, true),
                ("Claude Code".to_owned(), Sign::Off, false),
                ("Codex".to_owned(), Sign::On, false),
                ("OpenCode".to_owned(), Sign::On, false),
                ("files".to_owned(), Sign::On, false),
                ("git".to_owned(), Sign::Off, false),
                ("web".to_owned(), Sign::Off, false),
                ("shell".to_owned(), Sign::Off, false),
            ]
        );
    }

    /// The menu as text: one line for each entry, submenus indented, the
    /// action after `->`.
    fn drawn(entries: &[Entry]) -> Vec<String> {
        let mut lines = Vec::new();
        draw(entries, "", &mut lines);
        lines
    }

    fn draw(entries: &[Entry], indent: &str, lines: &mut Vec<String>) {
        for entry in entries {
            match entry {
                Entry::Note(text) | Entry::Counts { text, .. } => {
                    lines.push(format!("{indent}{text}"));
                }
                Entry::Separator => lines.push(format!("{indent}---")),
                Entry::Item {
                    label,
                    subtitle,
                    action,
                    mark,
                    icon,
                    ..
                } => {
                    let mark = match mark {
                        Mark::None => "",
                        Mark::Check(true) => " [x]",
                        Mark::Check(false) => " [ ]",
                    };
                    let action = action
                        .as_ref()
                        .map(|action| format!(" -> {action:?}"))
                        .unwrap_or_default();
                    // As a submenu's: "[On] ", "[codex Off] ", and a
                    // pictogram by its name: "[LogIn] ".
                    let icon = icon
                        .map(|icon| {
                            let sign = icon.sign.map(|sign| format!("{sign:?}"));
                            let glyph = icon.glyph.map(|glyph| format!("{glyph:?}"));
                            let parts: Vec<&str> = icon
                                .app
                                .into_iter()
                                .chain(sign.as_deref())
                                .chain(glyph.as_deref())
                                .collect();
                            format!("[{}] ", parts.join(" "))
                        })
                        .unwrap_or_default();
                    lines.push(format!("{indent}{icon}{label}{mark}{action}"));
                    // The second line, under the label.
                    lines.extend(subtitle.as_ref().map(|line| format!("{indent}  {line}")));
                }
                Entry::Submenu {
                    label,
                    detail,
                    icon,
                    entries,
                } => {
                    let detail = detail
                        .as_ref()
                        .filter(|detail| !detail.is_empty())
                        .map(|detail| format!(" | {detail}"))
                        .unwrap_or_default();
                    // The logo, then the sign: "[codex] ", "[On] ",
                    // "[codex On] ".
                    let icon = icon
                        .map(|icon| {
                            let sign = icon.sign.map(|sign| format!("{sign:?}"));
                            let parts: Vec<&str> =
                                icon.app.into_iter().chain(sign.as_deref()).collect();
                            format!("[{}] ", parts.join(" "))
                        })
                        .unwrap_or_default();
                    lines.push(format!("{indent}{icon}{label}{detail} >"));
                    draw(entries, &format!("{indent}    "), lines);
                }
                Entry::Stated { label, icon, .. } => {
                    // As on an item: "[On] ", "[codex On] ", "[codex] ".
                    let sign = icon.sign.map(|sign| format!("{sign:?}"));
                    let parts: Vec<&str> = icon.app.into_iter().chain(sign.as_deref()).collect();
                    lines.push(format!("{indent}[{}] {label}", parts.join(" ")));
                }
                Entry::Switch {
                    label,
                    sign,
                    on,
                    action,
                    enabled,
                } => {
                    let mark = if *on { "[x] " } else { "[ ] " };
                    let action = match action {
                        _ if !*enabled => " (waits)".to_owned(),
                        Some(action) => format!(" -> {action:?}"),
                        None => String::new(),
                    };
                    lines.push(format!("{indent}{mark}[{sign:?}] {label}{action}"));
                }
                Entry::Act {
                    label,
                    sign,
                    action,
                } => {
                    lines.push(format!("{indent}[{sign:?}] {label} -> {action:?}"));
                }
            }
        }
    }

    /// The lines of the clients, drawn.
    fn clients(state: &State) -> Vec<String> {
        drawn(&clients_menu(state))
    }

    #[test]
    fn the_local_app_has_one_open_archestra_line_at_the_top_of_every_menu() {
        let mut connected = state();
        connected.local = LocalApp::Ready;
        let mut no_host = state();
        no_host.contexts = Contexts::Ready(Vec::new());
        no_host.local = LocalApp::Ready;
        let mut unreadable = state();
        unreadable.contexts = Contexts::Unreadable("contexts.json is not JSON".to_owned());
        unreadable.local = LocalApp::Ready;
        for state in [connected, no_host, unreadable] {
            let lines = drawn(&menu(&state));
            assert_eq!(lines[0], "Open Archestra -> OpenLocalApp", "{lines:#?}");
            assert_eq!(lines[1], "---", "{lines:#?}");
            assert_eq!(
                lines
                    .iter()
                    .filter(|line| line.contains("OpenLocalApp"))
                    .count(),
                1
            );
        }
    }

    #[test]
    fn a_local_app_that_did_not_start_greys_its_line_with_why() {
        let mut state = state();
        state.local = LocalApp::Failed("cannot open the database: disk full".to_owned());
        let lines = drawn(&menu(&state));
        let at = lines
            .iter()
            .position(|line| line == "Open Archestra")
            .unwrap_or_else(|| panic!("no Open Archestra line: {lines:#?}"));
        assert_eq!(lines[at + 1], "  cannot open the database: disk full");
        assert!(lines.iter().any(|line| line == "Quit -> Quit"));
        state.local = LocalApp::Starting;
        let lines = drawn(&menu(&state));
        let at = lines
            .iter()
            .position(|line| line == "Open Archestra")
            .unwrap();
        assert_eq!(lines[at + 1], "  Starting");
    }

    #[test]
    fn no_local_app_has_no_line() {
        let lines = drawn(&menu(&state()));
        assert!(
            !lines.iter().any(|line| line.contains("Archestra")),
            "{lines:#?}"
        );
    }

    #[test]
    fn upload_sessions_has_upload_all_filter_out_and_the_periodic_upload() {
        let mut state = state();
        assert!(!top(&state).iter().any(|line| line.contains("Upload")));
        state.sessions = Some(SessionsLine {
            waiting: 3,
            uploaded: 31,
            left_out: 2,
            ..SessionsLine::default()
        });
        let lines = drawn(&menu(&state));
        let bridge = lines
            .iter()
            .position(|line| line.starts_with("files"))
            .expect("the line of the local MCP server");
        let after: Vec<&str> = lines[bridge..]
            .iter()
            .skip_while(|line| !line.starts_with("Upload sessions"))
            .take(8)
            .map(String::as_str)
            .collect();
        assert_eq!(
            after,
            [
                "Upload sessions | 3 new >",
                "    3 new · 31 uploaded · 2 left out",
                "    Upload all -> UploadSessions",
                "    Filter out… -> FilterSessions",
                "    ---",
                "    Periodic upload [ ] -> PeriodicUpload { on: true, ask: true }",
                "    Ask before each upload [x]",
                "    Edit privacy prompt… -> EditPrivacyPrompt",
            ]
        );

        // On, Ask turns; while an upload runs, Stop; a failed check opens
        // its log.
        state.sessions = Some(SessionsLine {
            waiting: 3,
            periodic: Some(false),
            uploading: Some("Uploading 1 of 3".to_owned()),
            failed: true,
            ..SessionsLine::default()
        });
        let lines = drawn(&menu(&state));
        for line in [
            "Upload sessions | Uploading >",
            "    Uploading 1 of 3",
            "    Stop upload -> StopUpload",
            "    Periodic upload [x] -> PeriodicUpload { on: false, ask: false }",
            "    Ask before each upload [ ] -> PeriodicUpload { on: true, ask: true }",
            "    Last check failed · Open log -> OpenPeriodicLog",
        ] {
            assert!(lines.contains(&line.to_owned()), "{line}: {lines:#?}");
        }
        assert!(!lines.iter().any(|line| line.contains("Upload all")));
        let clients = clients(&state);
        assert!(!clients.iter().any(|line| line.contains("Upload")));
    }

    #[test]
    fn after_a_check_that_asks_the_menu_offers_the_checked_sessions_at_its_top() {
        let mut state = state();
        state.sessions = Some(SessionsLine {
            waiting: 575,
            checked: 540,
            periodic: Some(true),
            ..SessionsLine::default()
        });
        assert_eq!(
            top(&state)[..2],
            [
                "Upload 540 checked sessions -> UploadChecked".to_owned(),
                "---".to_owned()
            ]
        );
        // With no asking, the check sends them itself.
        state.sessions.as_mut().unwrap().periodic = Some(false);
        assert!(!top(&state)[0].starts_with("Upload"));
    }

    #[test]
    fn before_the_first_upload_only_upload_sessions_shows_what_is_new() {
        let mut state = state();
        state.sessions = Some(SessionsLine {
            waiting: 12,
            ..SessionsLine::default()
        });
        let lines: Vec<_> = top(&state)
            .into_iter()
            .filter(|line| line.contains("Upload"))
            .collect();
        assert_eq!(lines, ["Upload sessions | 12 new >"]);
    }

    /// A font for the tests: each digit has a width of its own, as in the
    /// font of the menu of macOS, and every other character is 6 wide.
    fn uneven(text: &str) -> f64 {
        text.chars()
            .map(|character| match character.to_digit(10) {
                Some(digit) => 5.0 + f64::from(digit) / 4.0,
                None => 6.0,
            })
            .sum()
    }

    #[test]
    fn a_detail_is_cut_to_the_room_that_the_menu_has_for_it() {
        let shown = |detail: &str, room: f64| fitted(detail, |part| uneven(part) <= room);
        // Room for all of it.
        assert_eq!(shown("68 new", uneven("68 new")).as_deref(), Some("68 new"));
        // Less: the count alone, with no word after it.
        assert_eq!(
            shown("68 new", uneven("68 new") - 1.0).as_deref(),
            Some("68")
        );
        // Less than its first word: as many of its characters as fit, and
        // an ellipsis.
        assert_eq!(
            shown("Uploading", uneven("Uplo…")).as_deref(),
            Some("Uplo…")
        );
        assert_eq!(shown("123456 new", uneven("123…")).as_deref(), Some("123…"));
        // No room for one character and the ellipsis: nothing.
        assert_eq!(shown("68 new", uneven("6…") - 1.0), None);
        assert_eq!(shown("7", 0.0), None);
        // What it gives always fits: the menu never gets wider for it.
        for room in 0..120 {
            let room = f64::from(room);
            for detail in ["1234 new", "Uploading", "7"] {
                if let Some(part) = shown(detail, room) {
                    assert!(uneven(&part) <= room, "{detail} in {room}: {part}");
                }
            }
        }
    }

    #[test]
    fn upload_sessions_is_a_line_with_a_detail_also_with_nothing_new() {
        let line = |sessions: SessionsLine| {
            let mut state = state();
            state.sessions = Some(sessions);
            let detail = menu(&state).into_iter().find_map(|entry| match entry {
                Entry::Submenu { label, detail, .. } if label == UPLOAD_SESSIONS => detail,
                _ => None,
            });
            (detail, top(&state))
        };
        // Nothing new: an empty detail, not none. The line says nothing
        // after its label, and stays the kind of line that it is with a
        // count.
        let (detail, lines) = line(SessionsLine::default());
        assert_eq!(detail.as_deref(), Some(""));
        assert!(
            lines.contains(&"Upload sessions >".to_owned()),
            "{lines:#?}"
        );
        let (detail, _) = line(SessionsLine {
            waiting: 68,
            ..SessionsLine::default()
        });
        assert_eq!(detail.as_deref(), Some("68 new"));
        let (detail, _) = line(SessionsLine {
            waiting: 68,
            uploading: Some("Uploading 2 of 68".to_owned()),
            ..SessionsLine::default()
        });
        assert_eq!(detail.as_deref(), Some("Uploading"));
    }

    #[test]
    fn the_line_of_the_checked_sessions_is_cut_to_the_room_of_the_menu() {
        let mut state = state();
        state.sessions = Some(SessionsLine {
            waiting: 575,
            checked: 540,
            periodic: Some(true),
            ..SessionsLine::default()
        });
        // It comes and goes with its count: it is the one line of the menu
        // whose label is cut.
        let cut: Vec<String> = menu(&state)
            .iter()
            .filter(|entry| comes_and_goes(entry))
            .map(|entry| match entry {
                Entry::Item { label, .. } => label.clone(),
                other => panic!("{other:?}"),
            })
            .collect();
        assert_eq!(cut, ["Upload 540 checked sessions"]);
        // With less room it is cut at its end, with an ellipsis and no
        // space before it.
        let shown = |room: f64| super::cut(&cut[0], |part| uneven(part) <= room);
        assert_eq!(shown(uneven(&cut[0])).as_deref(), Some(cut[0].as_str()));
        assert_eq!(
            shown(uneven("Upload 540 check…")).as_deref(),
            Some("Upload 540 check…")
        );
        assert_eq!(
            shown(uneven("Upload 540 …")).as_deref(),
            Some("Upload 540…")
        );
        assert_eq!(shown(uneven("U…") - 1.0), None);
    }

    #[test]
    fn a_menu_is_measured_for_the_same_lines_whatever_its_counts_and_its_pulse_are() {
        let with = |waiting: usize, checked: usize, faded: bool| {
            menu(&State {
                signs: true,
                faded,
                host_run: Some(("https://acme.example.com".to_owned(), HostRun::Connecting)),
                sessions: Some(SessionsLine {
                    waiting,
                    checked,
                    periodic: Some(true),
                    ..SessionsLine::default()
                }),
                proposals: vec![ProposalLine {
                    label: "rule to ~/.claude/CLAUDE.md".into(),
                    url: "https://acme.example.com/nocturne/proposals/p1".into(),
                }],
                ..state()
            })
        };
        // The two frames of a pulse are two menus, and so are two counts.
        assert_ne!(with(68, 5, false), with(68, 5, true));
        assert_ne!(with(68, 5, false), with(1234, 540, false));
        // They are measured for the same lines: what was measured for one
        // holds for the other.
        let lines = width_lines(&with(68, 5, false));
        assert_eq!(lines, width_lines(&with(68, 5, true)));
        assert_eq!(lines, width_lines(&with(1234, 540, true)));
        // A line that is not cut counts as it is: another host is other
        // lines.
        let mut other = with(68, 5, false);
        for entry in &mut other {
            if let Entry::Item { label, .. } = entry
                && label == "acme.example.com"
            {
                *label = "a-longer-name.example.com".to_owned();
            }
        }
        assert_ne!(with(68, 5, false), other);
        assert_ne!(lines, width_lines(&other));
        // The lines that are cut are the ones with a count.
        let cut: Vec<bool> = with(68, 5, false).iter().map(is_cut).collect();
        assert_eq!(cut.iter().filter(|cut| **cut).count(), 3, "{cut:?}");
    }

    #[test]
    fn a_label_and_its_detail_share_the_room_of_the_labels() {
        // The labels of the menu are 180 wide: the detail ends there.
        let line = spaced("Upload sessions", "68 new", 180.0, uneven);
        assert!(line.starts_with("Upload sessions  "), "{line:?}");
        assert!(line.ends_with(" 68 new"), "{line:?}");
        assert!(uneven(&line) <= 180.0 && uneven(&line) > 180.0 - uneven(" "));
        // Less room: less of the detail, and the line is no wider.
        let line = spaced("Upload sessions", "68 new", 120.0, uneven);
        assert!(line.ends_with(" 68") && uneven(&line) <= 120.0, "{line:?}");
        // The label alone fills the room, or nothing can be measured: no
        // detail.
        for room in [uneven("Upload sessions"), 100.0, 0.0] {
            let line = spaced("Upload sessions", "68 new", room, uneven);
            assert_eq!(line, "Upload sessions");
        }
        assert_eq!(spaced("Upload", "68 new", 180.0, |_| 0.0), "Upload");
    }

    #[test]
    fn spaces_after_a_text_keep_the_room_of_another_and_no_more() {
        let room = "68 new · 31 uploaded · 2 left out";
        for text in ["Uploading", "Uploading 2 of 68"] {
            let padded = format!("{text}{}", " ".repeat(padding(text, room, uneven)));
            assert!(uneven(&padded) >= uneven(room), "{text}");
            assert!(uneven(&padded) < uneven(room) + uneven(" "), "{text}");
        }
        // A text as wide as the room or wider, and a font that cannot be
        // measured, get no space.
        assert_eq!(padding(room, room, uneven), 0);
        assert_eq!(padding("Uploading 2 of 68", "0 new", uneven), 0);
        assert_eq!(padding("Uploading", room, |_| 0.0), 0);
    }

    #[test]
    fn an_upload_that_starts_or_ends_moves_no_line_under_upload_sessions() {
        let idle = SessionsLine {
            waiting: 3,
            uploaded: 31,
            left_out: 2,
            ..SessionsLine::default()
        };
        let uploading = SessionsLine {
            uploading: Some("Uploading 1 of 3".to_owned()),
            ..idle.clone()
        };
        let lines = |sessions: &SessionsLine| drawn(&sessions_entries(sessions));
        assert_eq!(
            lines(&idle)[..2],
            [
                "3 new · 31 uploaded · 2 left out",
                "Upload all -> UploadSessions"
            ]
        );
        // How far the upload is takes the place of the counts, and Stop the
        // place of the upload: every other line is where it was.
        assert_eq!(
            lines(&uploading)[..2],
            ["Uploading 1 of 3", "Stop upload -> StopUpload"]
        );
        assert_eq!(lines(&uploading)[2..], lines(&idle)[2..]);
        // The line keeps the room of the counts, so the menu is as wide as
        // with them. It is the same kind of line with the counts
        // themselves.
        let counts = "3 new · 31 uploaded · 2 left out".to_owned();
        assert_eq!(
            sessions_entries(&uploading)[0],
            Entry::Counts {
                text: "Uploading 1 of 3".to_owned(),
                room: counts.clone(),
            }
        );
        assert_eq!(
            sessions_entries(&idle)[0],
            Entry::Counts {
                text: counts.clone(),
                room: counts,
            }
        );
    }

    #[test]
    fn the_personal_nocturne_proposals_are_behind_one_line_and_each_opens_its_page() {
        let mut state = state();
        assert!(!top(&state).iter().any(|line| line.contains("Nocturne")));
        state.proposals = vec![
            ProposalLine {
                label: "rule to ~/.claude/CLAUDE.md".into(),
                url: "https://acme.example.com/nocturne/proposals/p1".into(),
            },
            ProposalLine {
                label: "new skill to ~/.claude/skills/push/SKILL.md".into(),
                url: "https://acme.example.com/nocturne/proposals/p2".into(),
            },
        ];
        let lines = drawn(&menu(&state));
        let at = lines
            .iter()
            .position(|line| line == "Nocturne proposals | 2 >")
            .expect("the line of the proposals");
        assert_eq!(
            lines[at + 1..at + 3],
            [
                "    rule to ~/.claude/CLAUDE.md -> OpenProposal { url: \"https://acme.example.com/nocturne/proposals/p1\" }",
                "    new skill to ~/.claude/skills/push/SKILL.md -> OpenProposal { url: \"https://acme.example.com/nocturne/proposals/p2\" }",
            ]
        );
    }

    #[test]
    fn a_disconnected_deployment_has_no_upload_line() {
        let mut state = state();
        state.sessions = Some(SessionsLine {
            waiting: 2,
            checked: 2,
            periodic: Some(true),
            ..SessionsLine::default()
        });
        state.contexts = Contexts::Ready(vec![ContextLine {
            connected: false,
            ..context("acme.example.com", true)
        }]);
        assert!(
            !drawn(&menu(&state))
                .iter()
                .any(|line| line.contains("Upload"))
        );
    }

    /// The lines of the top of the menu, with none of what they open.
    fn top(state: &State) -> Vec<String> {
        drawn(&menu(state))
            .into_iter()
            .filter(|line| !line.starts_with(' '))
            .collect()
    }

    /// An MCP server of the MCP bridge with no error and no catalog item.
    fn server(name: &str, state: &str) -> McpServer {
        McpServer {
            name: name.to_owned(),
            state: state.to_owned(),
            error: None,
            channel: None,
        }
    }

    /// The local MCP lines of the menu, drawn.
    fn bridge_lines(state: &State) -> Vec<String> {
        drawn(&local_mcps(state))
    }

    fn local_mcps(state: &State) -> Vec<Entry> {
        let current = current(state).expect("a current context");
        local_mcp_entries(&state.bridge, current, state.signs, false)
    }

    /// A run that signs this computer in connects the clients, and goes on
    /// after the last one. The clients and the uploads are in the menu from
    /// the credential to the end of the run: they do not go away for its
    /// last moments and come back. Before the credential they are not, also
    /// one that is still connected from before: a person who cancels the
    /// approval would see it come and go.
    #[test]
    fn the_clients_stay_in_the_menu_to_the_end_of_a_run_that_signs_in() {
        let shows = |account: Account, has_credential: bool, status: AppStatus| {
            let state = State {
                account,
                has_credential,
                busy: true,
                apps: vec![app("codex", "Codex", status)],
                ..state()
            };
            drawn(&menu(&state))
                .iter()
                .any(|line| line.contains("Codex"))
        };
        for waiting in [false, true] {
            let run = Account::LoggingIn { waiting };
            assert!(!shows(run.clone(), false, AppStatus::NotConnected));
            assert!(!shows(run, false, AppStatus::Connected));
        }
        let run = Account::LoggingIn { waiting: false };
        assert!(shows(run.clone(), true, AppStatus::NotConnected));
        assert!(shows(run.clone(), true, AppStatus::Connecting));
        assert!(shows(run, true, AppStatus::Connected));
        // Signed out, at rest: the hosts.
        assert!(!shows(Account::SignedOut, false, AppStatus::Connected));
    }

    /// A host that this computer is signed out of: a click signs in when
    /// the host can do that now. One that does not answer, or answers in a
    /// format of a newer program, is disconnected by the click.
    #[test]
    fn a_click_on_a_signed_out_host_signs_in_only_when_the_host_offers_it_now() {
        let click = |reach: Reach, can_sign_in: bool| {
            let state = State {
                account: Account::SignedOut,
                reach,
                can_sign_in,
                ..state()
            };
            let host = current(&state).expect("a host").clone();
            host_action(&host, &state).0
        };
        assert_eq!(click(Reach::Reachable, true), "Connect");
        assert_eq!(click(Reach::Reachable, false), "Disconnect");
        assert_eq!(click(Reach::Unreachable, false), "Disconnect");
        assert_eq!(click(Reach::Unknown, false), "Disconnect");

        // "Try again" behind a connect that failed connects, also while the
        // host does not answer: it never takes the clients off.
        let failed = State {
            account: Account::SignedOut,
            reach: Reach::Unreachable,
            can_sign_in: false,
            host_failure: Some((
                "https://acme.example.com".to_owned(),
                "It failed".to_owned(),
            )),
            ..state()
        };
        let again = drawn(&menu(&failed))
            .into_iter()
            .find(|line| line.contains(TRY_AGAIN))
            .expect("Try again");
        assert!(again.contains("ConnectContext"), "{again}");
        assert!(!again.contains("Disconnect"), "{again}");
        // Its click closes the menu, on a menu with pictures too: the lines
        // behind the host change at it. The line of the host itself, which
        // has the sign, leaves the menu open.
        let behind = |entries: &[Entry]| {
            entries.iter().find_map(|entry| match entry {
                Entry::Submenu { entries, .. } => entries
                    .iter()
                    .find(|entry| matches!(entry, Entry::Item { label, .. } if label == TRY_AGAIN))
                    .cloned(),
                _ => None,
            })
        };
        let with_signs = State {
            signs: true,
            ..failed
        };
        let again = behind(&menu(&with_signs)).expect("Try again");
        assert!(
            matches!(&again, Entry::Item { action: Some(action), .. } if action.moves_host()),
            "{again:?}"
        );
        assert!(!stays_open(&again));
    }

    /// While a run connects or disconnects a host, the MCP bridge follows
    /// it: the menu does not ask the person to set it up or to start it,
    /// with a line that the run takes away again. The line is there once
    /// the run ended and the MCP bridge still needs the person. Nor does
    /// the menu say meanwhile that no app is there to connect: the run
    /// takes the clients off one host before it lists those of the next.
    #[test]
    fn no_line_asks_for_the_mcp_bridge_while_a_run_moves_a_host() {
        let asks = |state: &State| {
            drawn(&menu(state))
                .iter()
                .any(|line| line.contains(SET_UP_LOCAL_MCPS) || line.contains(START_LOCAL_MCPS))
        };
        for bridge in [Bridge::NotLinked, Bridge::Stopped] {
            let rests = State {
                bridge: bridge.clone(),
                ..state()
            };
            assert!(asks(&rests), "{bridge:?}");
            for run in [HostRun::Connecting, HostRun::Disconnecting] {
                let moves = State {
                    host_run: Some(("https://acme.example.com".to_owned(), run)),
                    ..rests.clone()
                };
                assert!(!asks(&moves), "{bridge:?} {run:?}");
            }
            let logging_in = State {
                account: Account::LoggingIn { waiting: true },
                apps: vec![app("codex", "Codex", AppStatus::Connecting)],
                ..rests.clone()
            };
            assert!(!asks(&logging_in), "{bridge:?}");
            // A run that connects another host switches to it.
            let other = State {
                host_run: Some((
                    "https://staging.example.com".to_owned(),
                    HostRun::Connecting,
                )),
                ..rests.clone()
            };
            assert!(!asks(&other), "{bridge:?}");
            // One that takes another host off changes nothing here.
            let revoked = State {
                host_run: Some((
                    "https://staging.example.com".to_owned(),
                    HostRun::Disconnecting,
                )),
                ..rests
            };
            assert!(asks(&revoked), "{bridge:?}");
        }
        let none_here = |state: &State| drawn(&menu(state)).iter().any(|line| line == NO_CLIENTS);
        let rests = State {
            apps: vec![app("codex", "Codex", AppStatus::Disabled)],
            ..state()
        };
        assert!(none_here(&rests));
        let moves = State {
            host_run: Some((
                "https://staging.example.com".to_owned(),
                HostRun::Connecting,
            )),
            busy: true,
            ..rests.clone()
        };
        assert!(!none_here(&moves));
        let switching = State {
            switching: true,
            ..rests
        };
        assert!(!none_here(&switching));
    }

    /// The help of each local MCP line: what shows when the pointer rests
    /// on it.
    fn bridge_help(state: &State) -> Vec<String> {
        local_mcps(state)
            .into_iter()
            .filter_map(|entry| match entry {
                Entry::Item { help, .. } => help,
                _ => None,
            })
            .collect()
    }

    /// The lines of the clients: in the menu itself, each with the logo
    /// of its app, or the line that says there is none.
    /// The lines of the clients in the menu, with the steps of a run under
    /// its client.
    fn clients_menu(state: &State) -> Vec<Entry> {
        clients_entries(state)
    }

    /// The credential of the computer has no line of its own: no "Log in",
    /// no "Log out". The line of the host says it, and its click connects a
    /// host that has none.
    #[test]
    fn the_credential_has_no_line_and_the_host_line_says_it() {
        let with = |account: Account| State { account, ..state() };
        // Nothing between the line of the hosts and the clients.
        for (case, state) in [
            ("no credential offered", with(Account::NotOffered)),
            ("no credential", with(Account::SignedOut)),
            (
                "a credential",
                with(Account::SignedIn("ada@example.com".to_owned())),
            ),
            (
                "a connect in work",
                with(Account::LoggingIn { waiting: false }),
            ),
        ] {
            let lines = drawn(&menu(&state));
            let top = lines.iter().position(|line| line == "---").unwrap();
            let next = &lines[top + 1];
            // Signed out, or signing in: nothing but the way to connect
            // until this computer is connected, or the run has the
            // credential
            // ([`the_clients_stay_in_the_menu_to_the_end_of_a_run_that_signs_in`]).
            let connected = !matches!(
                state.account,
                Account::SignedOut | Account::LoggingIn { .. }
            );
            assert!(
                if connected {
                    next.starts_with("Connect all") || next.starts_with("[claude-code]")
                } else {
                    next.starts_with("Version")
                },
                "{case}: {next}"
            );
        }
        // Until the deployment says what it offers, the menu does not take
        // it for one of before: no "Connect all", which only those have.
        let not_known = State {
            reach: Reach::Unknown,
            knows_offer: false,
            ..with(Account::NotOffered)
        };
        assert!(
            !top(&not_known)
                .iter()
                .any(|line| line.starts_with("Connect all"))
        );
        // One that said so keeps the line: greyed before its first answer
        // of this start and while it does not answer, not gone.
        for reach in [Reach::Unknown, Reach::Unreachable] {
            let state = State {
                reach,
                ..with(Account::NotOffered)
            };
            assert!(
                top(&state).iter().any(|line| line == "Connect all"),
                "{reach:?}"
            );
        }
        // An answer that says nothing of the clients (a proxy in its
        // place) connects none either.
        let stray = State {
            offers_now: false,
            ..with(Account::NotOffered)
        };
        assert!(top(&stray).iter().any(|line| line == "Connect all"));
        assert!(
            top(&with(Account::NotOffered))
                .iter()
                .any(|line| line.starts_with("Connect all -> "))
        );
        let host = |state: &State| drawn(&menu(state))[0].clone();
        // A connected host with a credential: a click disconnects it.
        assert_eq!(
            host(&with(Account::SignedIn("ada@example.com".to_owned()))),
            "acme.example.com · Connected -> DisconnectContext { name: \"acme.example.com\" }"
        );
        // One with none, whose deployment gives one: a click connects it.
        assert_eq!(
            host(&with(Account::SignedOut)),
            "acme.example.com · Not connected -> ConnectContext { name: \"acme.example.com\" }"
        );
        // With pictures, the person the credential is for is in the words
        // that show when the pointer rests on the host.
        let signed = State {
            signs: true,
            ..with(Account::SignedIn("ada@example.com".to_owned()))
        };
        let help = menu(&signed).into_iter().find_map(|entry| match entry {
            Entry::Item { help, .. } => help,
            _ => None,
        });
        assert_eq!(help.as_deref(), Some("Connected as ada@example.com"));

        // The connect that gets the credential: the line of its host says
        // "Connecting", and behind it a line opens the approval page
        // again, and Cancel ends the run.
        let connecting = |waiting: bool, signs: bool| State {
            account: Account::LoggingIn { waiting },
            host_run: Some(("https://acme.example.com".to_owned(), HostRun::Connecting)),
            busy: true,
            signs,
            ..state()
        };
        let lines = drawn(&menu(&connecting(true, false)));
        assert_eq!(
            lines[..3],
            [
                "acme.example.com · Connecting >",
                "    Approve connection in the browser -> OpenApprovalPage",
                "    Cancel -> Cancel { app: \"\" }",
            ]
        );
        let lines = drawn(&menu(&connecting(false, true)));
        assert_eq!(
            lines[..2],
            [
                "[Working] acme.example.com >",
                "    Cancel -> Cancel { app: \"\" }",
            ]
        );

        // A connect of the host that is no sign-in (`context use`, as after
        // this computer was revoked while its file still says signed in),
        // which waits for the approval of its clients: the same lines on the
        // host, and no second Cancel under the clients.
        let switching = State {
            account: Account::SignedIn("ada@example.com".to_owned()),
            host_run: Some(("https://acme.example.com".to_owned(), HostRun::Connecting)),
            shared_cancel: true,
            approval_waiting: true,
            busy: true,
            switching: true,
            ..state()
        };
        let lines = drawn(&menu(&switching));
        assert_eq!(
            lines[..3],
            [
                "acme.example.com · Connecting >",
                "    Approve connection in the browser -> OpenApprovalPage",
                "    Cancel -> Cancel { app: \"\" }",
            ]
        );
        assert_eq!(
            lines.iter().filter(|line| line.contains("Cancel")).count(),
            1,
            "{lines:#?}"
        );
        // A connect of the host that failed: the line says so, with why
        // behind it, in lines that keep the menu narrow, and Try again.
        let failed = State {
            account: Account::SignedOut,
            host_failure: Some((
                "https://acme.example.com".to_owned(),
                "https://acme.example.com answered with an error (400): body/programVersion Invalid string. Nothing was changed.".to_owned(),
            )),
            ..state()
        };
        let lines = drawn(&menu(&failed));
        assert_eq!(
            lines[..5],
            [
                "acme.example.com · Couldn't connect >",
                "    https://acme.example.com answered with an error (400):",
                "    body/programVersion Invalid string. Nothing was changed.",
                "    ---",
                "    Try again -> ConnectContext { name: \"acme.example.com\" }",
            ]
        );
        let acme = || match &state().contexts {
            Contexts::Ready(contexts) => contexts[0].clone(),
            Contexts::Unreadable(_) => unreachable!("the contexts of the test"),
        };
        assert_eq!(
            host_state(&acme(), &failed),
            (Sign::ConnectFailed, CONNECT_FAILED)
        );
        // Connected all the same, by a command in a terminal: the failure is
        // old news.
        let connected_since = State {
            account: Account::SignedIn("ada@example.com".to_owned()),
            ..failed.clone()
        };
        assert_eq!(
            host_state(&acme(), &connected_since),
            (Sign::On, "Connected")
        );
        // A run of the host takes it away: the line says what the run does.
        let again = State {
            host_run: Some(("https://acme.example.com".to_owned(), HostRun::Connecting)),
            ..failed
        };
        assert_eq!(host_state(&acme(), &again), (Sign::Working, "Connecting"));

        // A run of all clients with no host to connect: its Cancel is on
        // the line of the current host, as the other Cancels are.
        let all = State {
            host_run: None,
            ..switching
        };
        let lines = drawn(&menu(&all));
        assert_eq!(
            lines[..2],
            [
                "acme.example.com · Connected >",
                "    Cancel -> Cancel { app: \"\" }",
            ]
        );
    }

    /// A connection in work pulses in the menu as on the icon: in the faded
    /// frame of the pulse, the signs of work are faded, and no other sign.
    #[test]
    fn the_signs_of_work_pulse_in_the_menu() {
        let working = State {
            signs: true,
            faded: true,
            host_run: Some(("https://acme.example.com".to_owned(), HostRun::Connecting)),
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::Connected),
                app("codex", "Codex", AppStatus::Connecting),
            ],
            ..state()
        };
        let mut icons = Vec::new();
        fn collect(entries: &[Entry], icons: &mut Vec<Icon>) {
            for entry in entries {
                match entry {
                    Entry::Item {
                        icon: Some(icon), ..
                    }
                    | Entry::Stated { icon, .. } => icons.push(*icon),
                    Entry::Submenu { icon, entries, .. } => {
                        icons.extend(*icon);
                        collect(entries, icons);
                    }
                    _ => {}
                }
            }
        }
        collect(&menu(&working), &mut icons);
        assert!(icons.iter().any(|icon| icon.sign == Some(Sign::Working)));
        for icon in &icons {
            assert_eq!(icon.faded, icon.sign == Some(Sign::Working), "{icon:?}");
        }
        // The full frame: nothing is faded.
        let full = State {
            faded: false,
            ..working
        };
        let mut icons = Vec::new();
        collect(&menu(&full), &mut icons);
        assert!(icons.iter().all(|icon| !icon.faded));
    }

    #[test]
    fn one_context_with_an_app_connected_and_the_bridge_running() {
        assert_eq!(
            drawn(&menu(&state())),
            [
                "acme.example.com · Connected -> DisconnectContext { name: \"acme.example.com\" }",
                "Manage hosts -> ManageHosts",
                "---",
                "Connect all -> ConnectAll",
                "---",
                "[claude-code] Claude Code · Connected -> Open { app: \"claude-code\" }",
                "[codex] Codex · Not connected -> Open { app: \"codex\" }",
                "---",
                "files · Running -> OpenMcpServer { name: \"files\", channel: None }",
                "---",
                concat!("Version ", env!("CARGO_PKG_VERSION")),
                "Quit -> Quit",
            ]
        );
        assert_eq!(
            tooltip(&state()),
            "Archestra\nConnected to acme.example.com"
        );
        assert_eq!(health(&state()), Health::Connected);
    }

    #[test]
    fn no_context_offers_the_set_up_only() {
        let state = State {
            contexts: Contexts::Ready(Vec::new()),
            apps: Vec::new(),
            bridge: Bridge::NotLinked,
            ..state()
        };
        assert_eq!(
            drawn(&menu(&state)),
            [
                "Manage hosts -> ManageHosts",
                "---",
                concat!("Version ", env!("CARGO_PKG_VERSION")),
                "Quit -> Quit",
            ]
        );
        assert_eq!(tooltip(&state), "Archestra\nNot connected");
        assert_eq!(health(&state), Health::NotConnected);
    }

    /// Each host is a line of the menu with its state: a click on the
    /// connected one disconnects it, a click on another connects it. Then
    /// the line of the hosts window.
    #[test]
    fn each_host_is_a_line_that_connects_or_disconnects_it() {
        let state = State {
            contexts: Contexts::Ready(vec![
                context("acme.example.com", true),
                context("staging", false),
            ]),
            ..state()
        };
        let lines = drawn(&menu(&state));
        assert_eq!(
            lines[..4],
            [
                "acme.example.com · Connected -> DisconnectContext { name: \"acme.example.com\" }",
                "staging · Disconnected -> UseContext { name: \"staging\" }",
                "Manage hosts -> ManageHosts",
                "---",
            ]
        );
        // No line disconnects every client besides the host.
        assert!(!lines.iter().any(|line| line.starts_with("Disconnect all")));
        assert!(lines.contains(&"Quit -> Quit".to_owned()));

        // While a switch, or another run, is in work, a host does
        // nothing: a click on one would move the clients under the run.
        // The hosts window opens all the same.
        let switching = State {
            switching: true,
            ..state.clone()
        };
        let busy = State {
            busy: true,
            ..state.clone()
        };
        let connecting = State {
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::Connected),
                app("codex", "Codex", AppStatus::Connecting),
            ],
            ..state
        };
        for waits in [switching, busy] {
            assert_eq!(
                drawn(&menu(&waits))[..3],
                [
                    "acme.example.com · Connected",
                    "staging · Disconnected",
                    "Manage hosts -> ManageHosts",
                ]
            );
            assert!(hosts_view(&waits, &SignIns::default()).busy);
        }
        // A run that works on a client of the current host: the host has
        // its Cancel behind it, and the other host does nothing.
        assert_eq!(
            drawn(&menu(&connecting))[..4],
            [
                "acme.example.com · Connected >",
                "    Cancel -> Cancel { app: \"codex\" }",
                "staging · Disconnected",
                "Manage hosts -> ManageHosts",
            ]
        );
        assert!(hosts_view(&connecting, &SignIns::default()).busy);
    }

    /// The current deployment was removed: no deployment is connected,
    /// the first line says so, and each one that is left has its
    /// "Connect". The clients and the MCP bridge have no line: they are of
    /// a deployment.
    #[test]
    fn with_no_current_deployment_nothing_is_connected() {
        let state = State {
            contexts: Contexts::Ready(vec![context("staging", false)]),
            apps: vec![app("codex", "Codex", AppStatus::NotConnected)],
            ..state()
        };
        assert_eq!(
            drawn(&menu(&state)),
            [
                "staging · Disconnected -> UseContext { name: \"staging\" }",
                "Manage hosts -> ManageHosts",
                "---",
                concat!("Version ", env!("CARGO_PKG_VERSION")),
                "Quit -> Quit",
            ]
        );
        assert_eq!(tooltip(&state), "Archestra\nNot connected");
        assert_eq!(health(&state), Health::NotConnected);
    }

    /// A deployment that was disconnected stays the current one: the
    /// first line and the tooltip say that it is disconnected, the icon
    /// has the badge of no connection, and its "Connect" connects it
    /// again. Its clients say that they are disconnected: the deployment
    /// keeps their setups.
    #[test]
    fn a_disconnected_deployment_says_so_and_its_connect_connects_it_again() {
        let disconnected = State {
            contexts: Contexts::Ready(vec![
                ContextLine {
                    connected: false,
                    ..context("acme.example.com", true)
                },
                context("staging", false),
            ]),
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::Remembered),
                app("codex", "Codex", AppStatus::NotConnected),
            ],
            ..state()
        };
        let lines = drawn(&menu(&disconnected));
        assert_eq!(
            lines[..3],
            [
                "acme.example.com · Disconnected -> ConnectContext { name: \"acme.example.com\" }",
                "staging · Disconnected -> UseContext { name: \"staging\" }",
                "Manage hosts -> ManageHosts",
            ]
        );
        assert_eq!(health(&disconnected), Health::NotConnected);
        assert_eq!(
            tooltip(&disconnected),
            "Archestra\nDisconnected from acme.example.com"
        );
        // An Archestra that does not answer changes none of it.
        let unreachable = State {
            reach: Reach::Unreachable,
            ..disconnected.clone()
        };
        assert_eq!(health(&unreachable), Health::NotConnected);
        assert_eq!(drawn(&menu(&unreachable))[0], lines[0]);
        let lines = clients(&disconnected);
        assert_eq!(
            lines,
            [
                "[claude-code] Claude Code · Disconnected -> Open { app: \"claude-code\" }",
                "[codex] Codex · Not connected -> Open { app: \"codex\" }",
            ]
        );
        // Until this computer connects the host again, the menu is the
        // hosts and the way to connect one: no clients, no "Connect all",
        // no MCP bridge, whether a check answered or not. A click on the
        // host connects it with the clients that it had.
        let version = format!("Version {}", crate::connect::plan::PROGRAM_VERSION);
        for reach in [Reach::Reachable, Reach::Unknown, Reach::Unreachable] {
            let state = State {
                reach,
                ..disconnected.clone()
            };
            assert_eq!(
                drawn(&menu(&state))[3..],
                ["---".to_owned(), version.clone(), "Quit -> Quit".to_owned()],
                "{reach:?}"
            );
        }
        // The MCP bridge of a disconnected deployment, as `archestra status`
        // says it.
        for (bridge, line) in [
            // A connect starts no bridge that was never set up.
            (Bridge::NotLinked, "Not set up on this computer"),
            (Bridge::Stopped, "Stopped · starts when you connect"),
            (
                Bridge::Running { servers: None },
                "Stopped · starts when you connect",
            ),
            (Bridge::Busy, "Working"),
            (Bridge::Starting { linked: true }, "Starting"),
        ] {
            let state = State {
                bridge,
                ..disconnected.clone()
            };
            assert_eq!(overview(&state).bridge.expect("the bridge").state, line);
        }
        // Its MCP bridge has no line in the menu, but while a run moves it:
        // a start that waits for the person can be cancelled.
        for (bridge, lines) in [
            (Bridge::NotLinked, Vec::new()),
            (Bridge::Stopped, Vec::new()),
            (Bridge::Running { servers: None }, Vec::new()),
            (Bridge::Busy, vec!["Local MCPs · Working"]),
            (
                Bridge::Starting { linked: true },
                vec![
                    "Local MCPs · Starting",
                    "Cancel -> Cancel { app: \"(bridge)\" }",
                ],
            ),
        ] {
            let state = State {
                bridge,
                ..disconnected.clone()
            };
            let menu = top(&state);
            let shown: Vec<&str> = menu
                .iter()
                .map(String::as_str)
                .filter(|line| line.starts_with("Local MCPs") || line.contains("(bridge)"))
                .collect();
            assert_eq!(shown, lines, "{:?}", state.bridge);
            // Still the menu of a host that is not connected: no clients.
            assert!(!menu.iter().any(|line| line.contains("codex")), "{menu:?}");
        }
    }

    /// A click on a host, which connects or disconnects it, and a click on
    /// a switch of the menu (a part of "Choose what to connect") leave the
    /// menu open: the menu shows what they did. Every other click opens a
    /// window, a page or a run that the menu cannot show, or ends the tray
    /// icon, and closes it. The lines with a check mark are the switches.
    #[test]
    fn only_the_hosts_and_the_switches_leave_the_menu_open() {
        fn walk(entries: &[Entry], kept: &mut Vec<String>, checked: &mut Vec<String>) {
            for entry in entries {
                match entry {
                    Entry::Item {
                        label,
                        action,
                        mark,
                        ..
                    } => {
                        // Such a line turns a switch, or moves a host.
                        if stays_open(entry) {
                            let action = action.as_ref().expect("no run is in work");
                            assert!(action.turns_mark() || action.moves_host(), "{label}");
                            kept.push(label.clone());
                        }
                        if matches!(mark, Mark::Check(_)) {
                            checked.push(label.clone());
                        }
                    }
                    Entry::Submenu { entries, .. } => {
                        assert!(!stays_open(entry));
                        walk(entries, kept, checked);
                    }
                    _ => assert!(!stays_open(entry), "{entry:?}"),
                }
            }
        }
        let state = State {
            contexts: Contexts::Ready(vec![
                context("acme.example.com", true),
                context("staging.example.com", false),
            ]),
            account: Account::SignedOut,
            signs: true,
            ..state()
        };
        let (mut kept, mut checked) = (Vec::new(), Vec::new());
        walk(&menu(&state), &mut kept, &mut checked);
        let switches = ["LLM proxy", "MCP gateway", "Skills", "Plugins"];
        assert_eq!(
            kept,
            [
                &["acme.example.com", "staging.example.com"][..],
                &switches[..]
            ]
            .concat()
        );
        assert_eq!(checked, switches);
        for action in [
            Action::PeriodicUpload {
                on: true,
                ask: true,
            },
            Action::PeriodicUpload {
                on: false,
                ask: false,
            },
        ] {
            assert!(action.turns_mark() && !action.moves_host(), "{action:?}");
        }
        let name = || "acme.example.com".to_owned();
        for action in [
            Action::UseContext { name: name() },
            Action::ConnectContext { name: name() },
            Action::DisconnectContext { name: name() },
        ] {
            assert!(action.moves_host() && !action.turns_mark(), "{action:?}");
        }
        for action in [
            Action::Cancel {
                app: super::super::status::NO_APP,
            },
            Action::RemoveContext { name: name() },
            Action::RevokeContext { name: name() },
            Action::ManageHosts,
            Action::UploadSessions,
            Action::UploadChecked,
            Action::EditPrivacyPrompt,
            Action::OpenPeriodicLog,
            Action::OpenApprovalPage,
            Action::OpenConnectPage,
            Action::Quit,
        ] {
            assert!(!action.turns_mark() && !action.moves_host(), "{action:?}");
        }
    }

    /// While a run is in work, a host and a switch do nothing, and they
    /// stay the lines that leave the menu open: a menu that is open keeps
    /// them as they are through the run that their click started. A line
    /// that never leaves the menu open is not one while it has no action
    /// either.
    #[test]
    fn a_run_in_work_keeps_the_lines_that_leave_the_menu_open() {
        fn walk(entries: &[Entry], kept: &mut Vec<String>) {
            for entry in entries {
                match entry {
                    Entry::Item { label, action, .. } => {
                        if stays_open(entry) {
                            // The run took its action.
                            assert_eq!(*action, None, "{label}");
                            kept.push(label.clone());
                        }
                    }
                    Entry::Submenu { entries, .. } => walk(entries, kept),
                    _ => {}
                }
            }
        }
        let state = State {
            contexts: Contexts::Ready(vec![
                context("acme.example.com", true),
                context("staging.example.com", false),
            ]),
            account: Account::SignedIn("ada@example.com".to_owned()),
            signs: true,
            busy: true,
            apps: Vec::new(),
            bridge: Bridge::Stopped,
            local: LocalApp::Starting,
            ..state()
        };
        let mut kept = Vec::new();
        let menu = menu(&state);
        walk(&menu, &mut kept);
        assert_eq!(
            kept,
            [
                "acme.example.com",
                "staging.example.com",
                "LLM proxy",
                "MCP gateway",
                "Skills",
                "Plugins"
            ]
        );
        // "Open Archestra" while the local app starts has no action, and
        // is no such line.
        assert!(menu.iter().any(|entry| matches!(
            entry,
            Entry::Item { label, action: None, .. } if label == LOCAL_APP
        )));
    }

    /// "Connect all" stands at the top of the menu, over the line of the
    /// clients, always: with nothing to do it is a line that only says
    /// something, and so it is while a run is in work. No line connects
    /// them again, and no line disconnects them all: the click on the host
    /// does.
    #[test]
    fn a_host_that_signs_in_has_no_connect_all_and_a_choice_of_parts() {
        let connected = || app("claude-code", "Claude Code", AppStatus::Connected);
        let with = |account: Account, apps: Vec<AppLine>| State {
            account,
            apps,
            ..state()
        };
        let has_connect_all = |state: &State| {
            drawn(&menu(state))
                .iter()
                .any(|line| line.starts_with("Connect all"))
        };
        let choose = |state: &State| -> Option<Vec<String>> {
            let lines = drawn(&menu(state));
            let at = lines
                .iter()
                .position(|line| line == &format!("{CHOOSE} >"))?;
            Some(
                lines[at + 1..]
                    .iter()
                    .take_while(|line| line.starts_with("    "))
                    .map(|line| line.trim_start().to_owned())
                    .collect(),
            )
        };
        // A host of before: "Connect all", and no choice.
        let before = with(
            Account::NotOffered,
            vec![app("codex", "Codex", AppStatus::NotConnected)],
        );
        assert!(has_connect_all(&before));
        assert_eq!(choose(&before), None);
        // A host that signs this computer in connects every app itself.
        for account in [
            Account::SignedOut,
            Account::SignedIn("ada@example.com".to_owned()),
        ] {
            let state = with(account, vec![connected()]);
            assert!(!has_connect_all(&state));
            // The choice stands right under the line of the hosts window.
            let lines = top(&state);
            let hosts = lines
                .iter()
                .position(|line| line.starts_with(MANAGE_HOSTS))
                .expect("Manage hosts");
            assert_eq!(lines[hosts + 1], format!("{CHOOSE} >"));
            assert_eq!(
                choose(&state).expect("the choice"),
                [
                    "LLM proxy [x] -> ChooseParts { part: \"proxy\", on: false }",
                    "MCP gateway [x] -> ChooseParts { part: \"tools\", on: false }",
                    "Skills [x] -> ChooseParts { part: \"skills\", on: false }",
                    "Plugins [x] -> ChooseParts { part: \"plugins\", on: false }",
                ]
            );
        }
        // A part chosen off: its switch is off, and a click turns it on.
        let off = State {
            chosen_off: vec![crate::connect::plan::Part::Proxy],
            proposals: Vec::new(),
            ..with(Account::SignedOut, vec![connected()])
        };
        assert_eq!(
            choose(&off).expect("the choice")[0],
            "LLM proxy [ ] -> ChooseParts { part: \"proxy\", on: true }"
        );
        // While a run is in work, the switches only say the state.
        let busy = State {
            busy: true,
            ..with(Account::SignedOut, vec![connected()])
        };
        assert!(
            choose(&busy)
                .expect("the choice")
                .iter()
                .all(|line| !line.contains("->"))
        );
    }

    /// A run that would stop in the middle of a change has no Cancel under
    /// its client; a run of all clients that works on none of them yet has
    /// its Cancel after them.
    #[test]
    fn cancel_shows_only_for_a_run_that_stops_with_no_harm() {
        let cancels = |state: &State| {
            drawn(&menu(state))
                .into_iter()
                .filter(|line| line.contains("Cancel ->"))
                .collect::<Vec<_>>()
        };
        let mut by_itself = app("codex", "Codex", AppStatus::Connecting);
        by_itself.cancellable = false;
        let stopping_in_the_middle = State {
            apps: vec![by_itself],
            ..state()
        };
        assert_eq!(cancels(&stopping_in_the_middle), Vec::<String>::new());
        // A run of all clients that waits, and one that works on a client:
        // one Cancel, on the line of the current host, none among the
        // clients.
        let waiting = State {
            apps: vec![app("codex", "Codex", AppStatus::NotConnected)],
            shared_cancel: true,
            ..state()
        };
        let on_one = State {
            apps: vec![app("codex", "Codex", AppStatus::Connecting)],
            ..state()
        };
        for (state, cancel) in [
            (&waiting, "    Cancel -> Cancel { app: \"\" }"),
            (&on_one, "    Cancel -> Cancel { app: \"codex\" }"),
        ] {
            assert_eq!(cancels(state), [cancel]);
            assert_eq!(drawn(&menu(state))[1], cancel);
            assert!(!clients(state).iter().any(|line| line.contains("Cancel")));
        }
    }

    fn ended(remedy: Remedy) -> Setup {
        Setup {
            needs_person: true,
            ended: Some(EndedSetup {
                setup_id: "setup-1".to_owned(),
                reason: "The key it used for the LLM proxy was deleted.".to_owned(),
                remedy,
            }),
            ..Setup::default()
        }
    }

    /// A client whose setup no longer works in Archestra is not connected in
    /// any word of the menu: its line is amber and says what to do, and a
    /// line under it does it.
    #[test]
    fn a_client_whose_setup_ended_says_what_to_do_and_is_not_connected() {
        let with = |remedy: Remedy| State {
            signs: true,
            apps: vec![
                AppLine {
                    setup: Some(ended(remedy)),
                    ..app("codex", "Codex", AppStatus::Connected)
                },
                app("pi", "Pi", AppStatus::Connected),
            ],
            ..state()
        };
        let help = |state: &State| match &clients_menu(state)[0] {
            Entry::Stated { help, icon, .. } => (help.clone(), icon.sign),
            Entry::Item { help, icon, .. } => (help.clone(), icon.and_then(|icon| icon.sign)),
            other => panic!("{other:?}"),
        };

        let state_again = with(Remedy::Connect);
        assert_eq!(
            help(&state_again),
            (
                Some(
                    "Its setup no longer works\n\
                     The key it used for the LLM proxy was deleted.\n\
                     Click Connect again"
                        .to_owned()
                ),
                Some(Sign::Needs)
            )
        );
        let connect = format!("{CONNECT_AGAIN} -> Connect {{ app: \"codex\" }}");
        assert!(clients(&state_again)[1].ends_with(&connect));
        // Not while a run is in work.
        let busy = State {
            busy: true,
            ..state_again.clone()
        };
        assert!(!clients(&busy).iter().any(|line| line.ends_with(&connect)));

        // An admin has to act: no line that would not help.
        let state_admin = with(Remedy::Admin);
        assert_eq!(
            help(&state_admin).0.as_deref(),
            Some(
                "Its setup no longer works\n\
                 The key it used for the LLM proxy was deleted.\n\
                 Ask an admin of your Archestra to give you access"
            )
        );
        assert!(
            !clients(&state_admin)
                .iter()
                .any(|line| line.contains(CONNECT_AGAIN))
        );

        // `archestra status` says it in words.
        let clients_line = |state: &State| overview(state).clients.expect("clients");
        let line = clients_line(&state_again);
        assert_eq!(
            (line.state.as_str(), line.sign),
            ("1 connected, 1 no longer works", Sign::Needs)
        );
        let codex = &line.lines[0];
        assert_eq!(
            (codex.state.as_str(), codex.sign),
            ("Connect again", Sign::Needs)
        );
        let steps: Vec<(&str, &str)> = codex
            .lines
            .iter()
            .map(|line| (line.label.as_str(), line.state.as_str()))
            .collect();
        assert_eq!(
            steps,
            [
                (
                    "Setup",
                    "No longer works. The key it used for the LLM proxy was deleted."
                ),
                ("What to do", "Connect it again: `archestra connect codex`"),
            ]
        );
        let mut alone = state_admin;
        alone.apps.truncate(1);
        let line = clients_line(&alone);
        assert_eq!(line.state, "1 no longer works");
        assert_eq!(line.lines[0].state, "Ask an admin");
    }

    /// The words of an ended setup take no more room than the longest ones
    /// that the line of a client or the line under it had before.
    #[test]
    fn an_ended_setup_makes_the_menu_no_wider() {
        for remedy in [Remedy::Connect, Remedy::Admin] {
            let words = Setup::ended_words(ended(remedy).ended.as_ref().expect("ended"));
            assert!(words.len() <= "Finish connecting".len(), "{words}");
        }
        assert!(CONNECT_AGAIN.len() <= SIGN_IN_ITEM.len());
    }

    /// ChatGPT, connected through the setup of Codex: as that one ends, so
    /// does it.
    #[test]
    fn a_client_on_the_ended_setup_of_another_is_not_connected() {
        let state = State {
            signs: true,
            apps: vec![AppLine {
                shared: Some(Shared::Whole {
                    with: "Codex",
                    setup: ended(Remedy::Connect),
                    too_old: false,
                }),
                ..app("chatgpt", "ChatGPT", AppStatus::Connected)
            }],
            ..state()
        };
        let line = overview(&state).clients.expect("clients");
        assert_eq!(line.state, "1 no longer works");
        assert_eq!(line.lines[0].state, "Connect again, same setup as Codex");
    }

    /// The texts of the tray say "Sign in to the MCP gateway in the menu"
    /// for a client that waits for its sign-in: the line is under it, and
    /// not while a run is in work.
    #[test]
    fn a_client_that_waits_for_its_sign_in_has_the_line_of_it() {
        let mut waiting = app("codex", "Codex", AppStatus::Connected);
        waiting.setup = Some(Setup {
            sign_in_needed: true,
            ..Setup::default()
        });
        let state = State {
            apps: vec![waiting],
            ..state()
        };
        let lines = clients(&state);
        let at = lines
            .iter()
            .position(|line| line.contains("Codex"))
            .expect("the line of Codex");
        assert_eq!(
            lines[at + 1],
            format!("{SIGN_IN_ITEM} -> SignIn {{ app: \"codex\" }}")
        );
        let busy = State {
            busy: true,
            ..state.clone()
        };
        assert!(
            !clients(&busy)
                .iter()
                .any(|line| line.contains(SIGN_IN_ITEM))
        );
    }

    #[test]
    fn the_line_of_a_client_says_what_its_sign_stands_for_when_the_pointer_rests_on_it() {
        let help_of = |app: AppLine| {
            let state = State {
                signs: true,
                apps: vec![app],
                ..state()
            };
            // The line of the client: the line of a sign-in may follow it.
            match &clients_menu(&state)[..] {
                [Entry::Stated { help, .. } | Entry::Item { help, .. }, ..] => {
                    help.clone().expect("help")
                }
                other => panic!("{other:?}"),
            }
        };
        // A client with nothing to do: its state.
        assert_eq!(
            help_of(app("codex", "Codex", AppStatus::Connected)),
            "Connected"
        );
        assert_eq!(
            help_of(app("codex", "Codex", AppStatus::NotConnected)),
            "Not connected"
        );
        // An amber or red sign: each step behind it, by its name. A step
        // that is done is not named, and neither is the state of the
        // client: the lines say it.
        let needs = AppLine {
            setup: Some(Setup {
                steps: vec![
                    Step::of("Tools", "Connected", Sign::On).for_part("tools"),
                    Step {
                        note: Some("Run 'codex plugin add x'.".to_owned()),
                        ..Step::of("Plugins", "Needs a step", Sign::Needs).for_part("plugins")
                    },
                    Step {
                        note: Some("The marketplace did not answer.".to_owned()),
                        ..Step::of("Skills", "Failed", Sign::Failed).for_part("skills")
                    },
                    Step {
                        note: Some(
                            "Run codex mcp login gw and finish the sign-in in your browser."
                                .to_owned(),
                        ),
                        ..Step::of("Connection to the MCP gateway", "Needed", Sign::Needs)
                    },
                ],
                sign_in_needed: true,
                needs_person: true,
                ended: None,
            }),
            ..app("codex", "Codex", AppStatus::Connected)
        };
        assert_eq!(
            help_of(needs.clone()),
            "Plugins: Needs a step\n\
             Skills: Failed\n\
             Not connected to the MCP gateway yet"
        );
        // The sign-in alone: its name is the whole text.
        let sign_in = AppLine {
            setup: Some(Setup {
                steps: vec![
                    Step::of("Tools", "Connected", Sign::On).for_part("tools"),
                    Step::of("Connection to the MCP gateway", "Needed", Sign::Needs),
                ],
                sign_in_needed: true,
                needs_person: true,
                ended: None,
            }),
            ..app("codex", "Codex", AppStatus::Connected)
        };
        assert_eq!(help_of(sign_in), "Not connected to the MCP gateway yet");
        // A setup of before keeps no steps: the sign-in still has its line.
        let no_steps = AppLine {
            setup: Some(Setup {
                steps: Vec::new(),
                sign_in_needed: true,
                needs_person: true,
                ended: None,
            }),
            ..app("codex", "Codex", AppStatus::Connected)
        };
        assert_eq!(help_of(no_steps), "Not connected to the MCP gateway yet");
        // While a run works on the client, the line says the run: the steps
        // of the setup of before are not what its sign stands for.
        assert_eq!(
            help_of(AppLine {
                status: AppStatus::Connecting,
                ..needs
            }),
            "Connecting"
        );
    }

    /// A client that connects on its own says what it waits for, while it is
    /// not connected.
    #[test]
    fn a_client_that_waits_to_connect_says_for_what() {
        let help = |status: AppStatus, words: &str, waits: Waits| {
            app_help(
                &AppLine {
                    waits: Some(waits),
                    ..app("claude-desktop", "Claude Desktop", status)
                },
                words,
            )
        };
        let off = |waits| help(AppStatus::NotConnected, "Not connected", waits);
        assert_eq!(
            off(Waits::Closed),
            "Not connected\nConnects on its own after you quit Claude Desktop"
        );
        assert_eq!(
            off(Waits::ClaudeSignIn),
            "Not connected\nNeeds your sign-in to Claude: run archestra connect claude-desktop"
        );
        assert_eq!(
            off(Waits::Failed("The deployment said no.".to_owned())),
            "Not connected\nThe deployment said no."
        );
        assert_eq!(off(Waits::Failed(String::new())), "Not connected");
        assert_eq!(
            help(AppStatus::Connecting, "Connecting", Waits::Closed),
            "Connecting"
        );
    }

    /// Codex and ChatGPT read the same settings: a client that the setup of
    /// the other one connects is on, and its texts name the other one.
    #[test]
    fn a_client_connected_through_the_setup_of_another_says_so() {
        let shared = |status: AppStatus, shared: Shared| AppLine {
            shared: Some(shared),
            ..app("codex", "Codex", status)
        };
        let through = |setup: Setup, too_old: bool| {
            shared(
                AppStatus::Connected,
                Shared::Whole {
                    with: "ChatGPT",
                    setup,
                    too_old,
                },
            )
        };
        let whole = |sign| {
            let step = Step::of("LLM proxy", "state", sign);
            let setup = Setup {
                steps: vec![step],
                ..Setup::default()
            };
            through(setup, false)
        };
        assert_eq!(
            app_help(&whole(Sign::On), "Connected"),
            "Connected\nUses the same setup as ChatGPT"
        );
        assert_eq!(
            app_help(&whole(Sign::Failed), "Connected"),
            "Connected\nUses the same setup as ChatGPT\nLLM proxy: state"
        );
        // The setup waits for the person, or gives this client no tools.
        let waiting = through(
            Setup {
                sign_in_needed: true,
                ..Setup::default()
            },
            false,
        );
        assert_eq!(app_face(&waiting), Some((Sign::Needs, "Finish connecting")));
        assert_eq!(
            app_help(&waiting, "Finish connecting"),
            "Finish connecting\nUses the same setup as ChatGPT\nNot connected to the MCP gateway yet"
        );
        let too_old = through(Setup::default(), true);
        assert_eq!(app_face(&too_old), Some((Sign::Needs, "Connected")));
        assert_eq!(
            app_help(&too_old, "Connected"),
            "Connected\nUses the same setup as ChatGPT\nTools: Needs Codex 0.152.0 or later. Update Codex"
        );
        let unseen = shared(
            AppStatus::NotConnected,
            Shared::ToolCallsUnseen {
                with: "Codex",
                change: None,
            },
        );
        const UNSEEN: &str =
            "Not connected\nWith the setup of Codex, the LLM proxy does not see every tool call";
        assert_eq!(app_help(&unseen, "Not connected"), UNSEEN);
        for (change, why) in [
            (
                CodexChange::PluginsGo,
                "Connecting it removes the plugins of Codex, so it waits for you",
            ),
            (
                CodexChange::PartsComeBack,
                "Connecting it turns on parts that are off in Codex, so it waits for you",
            ),
        ] {
            let waits = shared(
                AppStatus::NotConnected,
                Shared::ToolCallsUnseen {
                    with: "Codex",
                    change: Some(change),
                },
            );
            assert_eq!(
                app_help(&waits, "Not connected"),
                format!("{UNSEEN}\n{why}")
            );
        }
        // While a run works on it, the line says the run.
        let connecting = AppLine {
            status: AppStatus::Connecting,
            ..whole(Sign::On)
        };
        assert_eq!(app_help(&connecting, "Connecting"), "Connecting");

        // `archestra status`: the words name the other client, and the sign
        // is no better than the one of the setup.
        let line = |app: AppLine| {
            let state = State {
                apps: vec![app],
                ..state()
            };
            let line = overview(&state).clients.expect("clients").lines.remove(0);
            assert!(line.lines.is_empty(), "the parts are under the other one");
            (line.sign, line.state)
        };
        assert_eq!(
            line(whole(Sign::On)),
            (Sign::On, "Connected, same setup as ChatGPT".to_owned())
        );
        assert_eq!(line(whole(Sign::Failed)).0, Sign::Failed);
        assert_eq!(
            line(waiting),
            (
                Sign::Needs,
                "Finish connecting, same setup as ChatGPT".to_owned()
            )
        );
        // The tools are missing for this client only: its own line says it.
        let state_with = State {
            apps: vec![too_old],
            ..state()
        };
        let codex = overview(&state_with)
            .clients
            .expect("clients")
            .lines
            .remove(0);
        assert_eq!(codex.sign, Sign::Needs);
        assert_eq!(
            codex.lines,
            [Line::of(
                "Tools",
                "Needs Codex 0.152.0 or later. Update Codex".to_owned(),
                Sign::Needs
            )]
        );
        assert_eq!(line(unseen), (Sign::Off, "Not connected".to_owned()));

        // Nothing is left to connect.
        let done = State {
            offers_now: true,
            apps: vec![whole(Sign::On)],
            ..state()
        };
        assert!(!connects(&done));
    }

    #[test]
    fn the_clients_are_the_apps_on_this_computer_and_a_click_opens_one() {
        let with = |apps: Vec<AppLine>| State {
            account: Account::SignedOut,
            apps,
            ..state()
        };
        // Not installed, not offered, or set up on the Connect page only:
        // no line.
        let state = with(vec![
            app("claude-code", "Claude Code", AppStatus::Connected),
            app("codex", "Codex", AppStatus::NotConnected),
            app("cursor", "Cursor", AppStatus::NotInstalled),
            app("pi", "Pi", AppStatus::Disabled),
            app("goose", "Goose", AppStatus::PageOnly),
        ]);
        assert_eq!(
            clients(&state),
            [
                "[claude-code] Claude Code · Connected -> Open { app: \"claude-code\" }",
                "[codex] Codex · Not connected -> Open { app: \"codex\" }"
            ]
        );
        // A click on a client opens it, connected or not, and does nothing
        // else: no line connects, disconnects or signs in.
        assert!(clients_menu(&state).iter().all(|entry| matches!(
            entry,
            Entry::Item {
                action: Some(Action::Open { .. }),
                ..
            }
        )));
        // Claude Desktop has no command for a terminal: a click opens the
        // app itself, connected or not.
        let desktop = with(vec![
            app("claude-desktop", "Claude Desktop", AppStatus::Connected),
            app("claude-desktop", "Claude Desktop", AppStatus::NotConnected),
        ]);
        assert_eq!(
            clients(&desktop),
            [
                "[claude-desktop] Claude Desktop · Connected -> Open { app: \"claude-desktop\" }",
                "[claude-desktop] Claude Desktop · Not connected -> Open { app: \"claude-desktop\" }"
            ]
        );
        // While a run works on a client its line only says the state. It
        // is a line of a state then: an item with no action is drawn
        // disabled, with its logo and sign in grey. So is the line of a
        // client that the program cannot open: no command to run, and no
        // app that it starts.
        let busy = with(vec![
            app("codex", "Codex", AppStatus::Connecting),
            app("claude-code", "Claude Code", AppStatus::Disconnecting),
            app("cursor", "Cursor", AppStatus::Connected),
        ]);
        // The Cancel of a run follows the line of each client in it.
        assert!(
            clients_menu(&busy)
                .iter()
                .filter(|entry| !matches!(
                    entry,
                    Entry::Item {
                        action: Some(Action::Cancel { .. }),
                        ..
                    }
                ))
                .all(|entry| matches!(entry, Entry::Stated { .. }))
        );
        // With pictures, the sign is the badge of the logo, in every state.
        let signed = State {
            signs: true,
            ..with(vec![
                app("claude-code", "Claude Code", AppStatus::Connected),
                app("codex", "Codex", AppStatus::Connecting),
            ])
        };
        assert_eq!(
            clients_menu(&signed),
            [
                Entry::Item {
                    subtitle: None,
                    label: "Claude Code".to_owned(),
                    action: Some(Action::Open { app: "claude-code" }),
                    mark: Mark::None,
                    icon: Some(Icon {
                        sign: Some(Sign::On),
                        ..Icon::app("claude-code")
                    }),
                    help: Some("Connected".to_owned()),
                },
                Entry::Stated {
                    label: "Codex".to_owned(),
                    icon: Icon {
                        sign: Some(Sign::Working),
                        ..Icon::app("codex")
                    },
                    help: Some("Connecting".to_owned()),
                },
            ]
        );
        // None on this computer.
        let none = with(vec![app("cursor", "Cursor", AppStatus::NotInstalled)]);
        assert_eq!(clients(&none), [NO_CLIENTS]);
    }

    /// "Add from profile" says where a profile comes from, for a desktop
    /// that shows a help text; no line of the menu has one. The menu opens
    /// the hosts window, with no context too: that window adds them.
    #[test]
    fn the_button_that_adds_a_host_says_where_a_profile_comes_from() {
        assert_eq!(
            help(&Action::AddContext).as_deref(),
            Some(
                "A profile is the file of a deployment. Get it here: web app of the \
                 deployment → Connect → Download its profile."
            )
        );
        fn actions(entries: &[Entry], found: &mut Vec<Action>) {
            for entry in entries {
                match entry {
                    Entry::Item {
                        action: Some(action),
                        ..
                    } => found.push(action.clone()),
                    Entry::Submenu { entries, .. } => actions(entries, found),
                    _ => {}
                }
            }
        }
        let mut found = Vec::new();
        actions(&menu(&state()), &mut found);
        let with_help: Vec<&Action> = found
            .iter()
            .filter(|action| help(action).is_some())
            .collect();
        assert!(with_help.is_empty());
        assert!(found.contains(&Action::ManageHosts));
        // The first deployment of a computer comes from a profile too.
        let none = State {
            contexts: Contexts::Ready(Vec::new()),
            ..state()
        };
        let mut found = Vec::new();
        actions(&menu(&none), &mut found);
        assert_eq!(found[0], Action::ManageHosts);
    }

    /// Each state of a host is its own, in its sign and in its words:
    /// disconnected, connecting, connected, not connected (its Archestra
    /// answers and this computer has no credential for it), disconnecting,
    /// and an Archestra that does not answer. A host with no credential
    /// does not look connected.
    #[test]
    fn a_host_says_whether_it_is_connected() {
        let host = |state: &State| {
            let Contexts::Ready(contexts) = &state.contexts else {
                panic!("contexts");
            };
            host_state(&contexts[0], state)
        };
        let account = |account: Account| State { account, ..state() };
        let signed_in = || account(Account::SignedIn("ada@example.com".to_owned()));
        assert_eq!(host(&signed_in()), (Sign::On, "Connected"));
        assert_eq!(
            host(&account(Account::SignedOut)),
            (Sign::Reached, SIGNED_OUT)
        );
        // A host that gives no credential: connected is all it can be.
        assert_eq!(host(&account(Account::NotOffered)), (Sign::On, "Connected"));
        // Whether the Archestra answers comes before the credential.
        let reach = |reach: Reach| State {
            reach,
            ..signed_in()
        };
        assert_eq!(host(&reach(Reach::Unknown)), (Sign::Working, "Connecting"));
        assert_eq!(
            host(&reach(Reach::Unreachable)),
            (Sign::Failed, "Can't reach")
        );
        let mut disconnected = signed_in();
        let Contexts::Ready(contexts) = &mut disconnected.contexts else {
            panic!("contexts");
        };
        contexts[0].connected = false;
        assert_eq!(host(&disconnected), (Sign::Off, "Disconnected"));

        // A run that connects or disconnects the host says so, whatever
        // the host was before. A run on another host does not.
        let run = |run: HostRun, state: State| State {
            host_run: Some(("https://acme.example.com".to_owned(), run)),
            switching: true,
            busy: true,
            ..state
        };
        assert_eq!(
            host(&run(HostRun::Disconnecting, signed_in())),
            (Sign::Working, "Disconnecting")
        );
        assert_eq!(
            host(&run(HostRun::Connecting, disconnected.clone())),
            (Sign::Working, "Connecting")
        );
        let other = State {
            host_run: Some(("https://other.example.com".to_owned(), HostRun::Connecting)),
            ..signed_in()
        };
        assert_eq!(host(&other), (Sign::On, "Connected"));

        // The menu with pictures: the sign, and the name alone; a run has
        // the sign of work. The line does nothing during a run, and keeps
        // its sign.
        let first = |state: State| {
            drawn(&menu(&State {
                signs: true,
                ..state
            }))[0]
                .clone()
        };
        let disconnect = " -> DisconnectContext { name: \"acme.example.com\" }";
        // A host with no credential connects at a click.
        let connect = " -> ConnectContext { name: \"acme.example.com\" }";
        assert_eq!(
            first(signed_in()),
            format!("[On] acme.example.com{disconnect}")
        );
        assert_eq!(
            first(account(Account::SignedOut)),
            format!("[Reached] acme.example.com{connect}")
        );
        assert_eq!(
            first(run(HostRun::Disconnecting, signed_in())),
            "[Working] acme.example.com"
        );
        assert_eq!(
            first(run(HostRun::Connecting, disconnected.clone())),
            "[Working] acme.example.com"
        );
        // The menu with no pictures says each state in words.
        let worded = |state: State| drawn(&menu(&state))[0].clone();
        assert_eq!(
            worded(signed_in()),
            format!("acme.example.com · Connected{disconnect}")
        );
        assert_eq!(
            worded(account(Account::SignedOut)),
            format!("acme.example.com · Not connected{connect}")
        );
        assert_eq!(
            worded(run(HostRun::Disconnecting, signed_in())),
            "acme.example.com · Disconnecting"
        );
        // With pictures the sign does not say which state it is: the line
        // says it in words when the pointer rests on it. With no pictures
        // the label has the words.
        let help = |state: State| match &menu(&state)[0] {
            Entry::Item { help, .. } => help.clone(),
            other => panic!("{other:?}"),
        };
        let pictured = |state: State| State {
            signs: true,
            ..state
        };
        assert_eq!(
            help(pictured(account(Account::SignedOut))).as_deref(),
            Some("Not connected")
        );
        assert_eq!(
            help(pictured(signed_in())).as_deref(),
            Some("Connected as ada@example.com")
        );
        assert_eq!(
            help(pictured(disconnected.clone())).as_deref(),
            Some("Disconnected")
        );
        assert_eq!(
            help(pictured(run(HostRun::Disconnecting, signed_in()))).as_deref(),
            Some("Disconnecting")
        );
        assert_eq!(help(account(Account::SignedOut)), None);

        // The hosts window and `archestra status` say the same.
        let row = |state: &State| {
            let view = hosts_view(state, &SignIns::default());
            (view.hosts[0].sign, view.hosts[0].state)
        };
        assert_eq!(row(&signed_in()), (Sign::On, "Connected"));
        assert_eq!(
            row(&account(Account::SignedOut)),
            (Sign::Reached, SIGNED_OUT)
        );
        assert_eq!(
            row(&run(HostRun::Disconnecting, signed_in())),
            (Sign::Working, "Disconnecting")
        );
        let deployment = |state: &State| {
            let line = overview(state).deployment.expect("deployment");
            (line.sign, line.state)
        };
        assert_eq!(deployment(&signed_in()), (Sign::On, "Connected".to_owned()));
        assert_eq!(
            deployment(&account(Account::SignedOut)),
            (Sign::Reached, SIGNED_OUT.to_owned())
        );
    }

    /// During a run a line that does nothing is drawn disabled, so that it
    /// does not look as if a click did something. Only a line whose picture
    /// is a sign keeps its colour then: the host.
    #[test]
    fn a_line_that_does_nothing_is_drawn_disabled_unless_its_picture_is_a_sign() {
        let busy = State {
            account: Account::SignedIn("ada@example.com".to_owned()),
            busy: true,
            signs: true,
            ..state()
        };
        let disabled = |label: &str| {
            let entries = menu(&busy);
            let (action, icon) = entries
                .iter()
                .find_map(|entry| match entry {
                    Entry::Item {
                        label: of,
                        action,
                        icon,
                        ..
                    } if of == label => Some((action.clone(), *icon)),
                    _ => None,
                })
                .unwrap_or_else(|| panic!("no line {label}"));
            assert_eq!(action, None, "{label}");
            draws_disabled(action.as_ref(), icon)
        };
        assert!(!disabled("acme.example.com"));
        // A line with an action is never disabled.
        assert!(!draws_disabled(Some(&Action::Quit), None));
        assert!(draws_disabled(None, None));
    }

    /// The hosts window: each host with its sign and state, its address,
    /// and what its buttons do. During a run its buttons do nothing.
    #[test]
    fn the_hosts_window_lists_each_host_with_its_buttons() {
        let two = State {
            contexts: Contexts::Ready(vec![
                context("acme.example.com", true),
                context("staging", false),
            ]),
            reach: Reach::Unreachable,
            ..state()
        };
        // This computer is signed in to the first host, not to the second.
        let sign_ins = SignIns {
            last_used: vec![("https://acme.example.com".to_owned(), 1_000)],
            now: 1_000 + 5 * 60,
        };
        let view = hosts_view(&two, &sign_ins);
        assert!(!view.busy);
        assert_eq!(view.note, None);
        assert_eq!(
            view.hosts[0],
            HostRow {
                shown: "acme.example.com".to_owned(),
                address: "https://acme.example.com".to_owned(),
                sign: Sign::Failed,
                state: "Can't reach",
                toggle: (
                    "Disconnect",
                    Action::DisconnectContext {
                        name: "acme.example.com".to_owned()
                    }
                ),
                rename: Action::RenameContext {
                    name: "acme.example.com".to_owned()
                },
                remove: Action::RemoveContext {
                    name: "acme.example.com".to_owned()
                },
                last_used: Some("Last used 5 minutes ago".to_owned()),
                revoke: Some(Action::RevokeContext {
                    name: "acme.example.com".to_owned()
                }),
            }
        );
        // Not signed in: nothing to revoke, and no last use.
        assert_eq!(view.hosts[1].last_used, None);
        assert_eq!(view.hosts[1].revoke, None);
        // A minute later only the words of the last use differ: a window
        // writes them in place. A sign-in that ends is another window.
        let later = hosts_view(
            &two,
            &SignIns {
                now: sign_ins.now + 60,
                ..sign_ins.clone()
            },
        );
        assert_ne!(later, view);
        assert!(later.same_but_last_used_words(&view));
        let signed_out = hosts_view(&two, &SignIns::default());
        assert!(!signed_out.same_but_last_used_words(&view));
        assert_eq!(view.hosts[1].sign, Sign::Off);
        assert_eq!(view.hosts[1].state, "Disconnected");
        assert_eq!(
            view.hosts[1].toggle,
            (
                "Connect",
                Action::UseContext {
                    name: "staging".to_owned()
                }
            )
        );
        let busy = State { busy: true, ..two };
        assert!(hosts_view(&busy, &SignIns::default()).busy);
        // No host yet: the window says where one comes from.
        let none = State {
            contexts: Contexts::Ready(Vec::new()),
            ..state()
        };
        let view = hosts_view(&none, &SignIns::default());
        assert!(view.hosts.is_empty());
        assert!(view.empty, "macOS draws its empty state");
        assert_eq!(
            view.note.as_deref(),
            Some(
                "No hosts yet. Add one from its profile. Get it here: web app of the \
                 deployment → Connect → Download its profile."
            )
        );
        // Contexts that cannot be read: the window says why.
        let unreadable = State {
            contexts: Contexts::Unreadable("contexts.json is broken".to_owned()),
            ..state()
        };
        let view = hosts_view(&unreadable, &SignIns::default());
        assert_eq!(view.note.as_deref(), Some("contexts.json is broken"));
        assert!(!view.empty, "an error is no empty state");
    }

    /// The last use of a sign-in in words, as the Connect page says the
    /// last activity of a device.
    #[test]
    fn the_last_use_of_a_sign_in_in_words() {
        let now = 10_000_000_000;
        let words = |ago: u64| last_used_words(now - ago, now);
        assert_eq!(words(0), "Last used just now");
        assert_eq!(words(59), "Last used just now");
        assert_eq!(words(60), "Last used 1 minute ago");
        assert_eq!(words(59 * 60), "Last used 59 minutes ago");
        assert_eq!(words(3600), "Last used 1 hour ago");
        assert_eq!(words(26 * 3600), "Last used 1 day ago");
        assert_eq!(words(3 * 86_400), "Last used 3 days ago");
        assert_eq!(words(65 * 86_400), "Last used 2 months ago");
        assert_eq!(words(800 * 86_400), "Last used 2 years ago");
        // A clock that went back is no use in the future.
        assert_eq!(last_used_words(now + 100, now), "Last used just now");
    }

    #[test]
    fn each_status_of_an_app_has_its_line() {
        let state = State {
            apps: vec![
                app(
                    "claude-code",
                    "Claude Code",
                    AppStatus::ConnectedElsewhere("staging".to_owned()),
                ),
                app("codex", "Codex", AppStatus::Connecting),
                app("cursor", "Cursor", AppStatus::Disconnecting),
                app("pi", "Pi", AppStatus::EarlierVersion),
            ],
            ..state()
        };
        let lines = clients(&state);
        assert_eq!(
            lines,
            [
                "[claude-code] Claude Code · Not connected -> Open { app: \"claude-code\" }",
                "[codex] Codex · Connecting",
                "[cursor] Cursor · Disconnecting",
                "[pi] Pi · Set up by an earlier version -> Open { app: \"pi\" }",
            ]
        );
    }

    /// The menu is the current context's. A client that is connected to
    /// another context is not connected here: the line of the clients and
    /// its own line say the same, and its lines say where it is connected.
    #[test]
    fn a_client_connected_to_another_context_is_not_connected_here() {
        let state = State {
            apps: vec![
                app(
                    "claude-code",
                    "Claude Code",
                    AppStatus::ConnectedElsewhere("127.0.0.1:3611".to_owned()),
                ),
                app("codex", "Codex", AppStatus::NotConnected),
            ],
            ..state()
        };
        let lines = clients(&state);
        // Connected to another host: here, not connected.
        assert_eq!(
            lines[0],
            "[claude-code] Claude Code · Not connected -> Open { app: \"claude-code\" }"
        );
    }

    /// A context with its default name shows as the address has it; its
    /// lines still pass the name.
    #[test]
    fn a_default_name_shows_as_the_host_and_the_port_of_the_address() {
        let local = |current| ContextLine {
            name: "127.0.0.1-3611".to_owned(),
            base_url: "http://127.0.0.1:3611".to_owned(),
            current,
            connected: current,
        };
        let state = State {
            contexts: Contexts::Ready(vec![context("acme.example.com", true), local(false)]),
            ..state()
        };
        let lines = drawn(&menu(&state));
        assert_eq!(
            lines[1],
            "127.0.0.1:3611 · Disconnected -> UseContext { name: \"127.0.0.1-3611\" }"
        );
        assert_eq!(
            hosts_view(&state, &SignIns::default()).hosts[1].address,
            "http://127.0.0.1:3611"
        );
        // A name that a person gave shows as given; the hosts window still
        // says which Archestra it is.
        let named = State {
            contexts: Contexts::Ready(vec![ContextLine {
                name: "My company".to_owned(),
                ..local(true)
            }]),
            ..state.clone()
        };
        assert_eq!(
            drawn(&menu(&named))[0],
            "My company · Connected -> DisconnectContext { name: \"My company\" }"
        );
        assert_eq!(
            hosts_view(&named, &SignIns::default()).hosts[0].address,
            "http://127.0.0.1:3611"
        );
        let state = State {
            contexts: Contexts::Ready(vec![local(true)]),
            ..state
        };
        assert_eq!(tooltip(&state), "Archestra\nConnected to 127.0.0.1:3611");
    }

    /// A menu that draws pictures says each state with its sign, before
    /// the label, and has no word for it: the deployment of the first line
    /// and each deployment, each client, each step, and each server of the
    /// MCP bridge. The line of the MCP bridge has none: it runs while the
    /// tray icon does. One state has words too: an Archestra that does not
    /// answer.
    #[test]
    fn with_pictures_a_state_is_a_sign_and_not_a_word() {
        let signed = |state: State| State {
            signs: true,
            ..state
        };
        assert_eq!(
            drawn(&menu(&signed(state()))),
            [
                "[On] acme.example.com -> DisconnectContext { name: \"acme.example.com\" }",
                "Manage hosts -> ManageHosts",
                "---",
                "Connect all -> ConnectAll",
                "---",
                "[claude-code On] Claude Code -> Open { app: \"claude-code\" }",
                "[codex Off] Codex -> Open { app: \"codex\" }",
                "---",
                "[On] files -> OpenMcpServer { name: \"files\", channel: None }",
                "---",
                concat!("Version ", env!("CARGO_PKG_VERSION")),
                "Quit -> Quit",
            ]
        );

        // The line of the host has the sign of the connection. An
        // Archestra that does not answer is said in words too: the sign
        // alone does not say why it is red.
        let first = |state: State| drawn(&menu(&signed(state)))[0].clone();
        let reach = |reach: Reach| State { reach, ..state() };
        let disconnect = " -> DisconnectContext { name: \"acme.example.com\" }";
        assert_eq!(
            first(reach(Reach::Reachable)),
            format!("[On] acme.example.com{disconnect}")
        );
        assert_eq!(
            first(reach(Reach::Unknown)),
            format!("[Working] acme.example.com{disconnect}")
        );
        assert_eq!(
            first(reach(Reach::Unreachable)),
            format!("[Failed] Can't reach acme.example.com{disconnect}")
        );
        let mut disconnected = state();
        let Contexts::Ready(contexts) = &mut disconnected.contexts else {
            panic!("contexts");
        };
        contexts[0].connected = false;
        let lines = drawn(&menu(&signed(disconnected)));
        assert_eq!(
            lines[0],
            "[Off] acme.example.com -> ConnectContext { name: \"acme.example.com\" }"
        );
        // A disconnected deployment has no line of its MCP bridge, nor of its
        // servers: it waits for the connect.
        assert!(!lines.contains(&"Local MCPs >".to_owned()));
        assert!(!lines.iter().any(|line| line.contains("files")));
        // No deployment is the current one: the host is off, and there
        // are no clients.
        let none = State {
            contexts: Contexts::Ready(vec![context("acme.example.com", false)]),
            ..state()
        };
        assert_eq!(
            first(none),
            "[Off] acme.example.com -> UseContext { name: \"acme.example.com\" }"
        );

        // Each client: its logo with the sign of its state, and no word.
        let line = |status: AppStatus, setup: Option<Setup>| {
            let state = signed(State {
                apps: vec![AppLine {
                    setup,
                    ..app("codex", "Codex", status)
                }],
                ..state()
            });
            // The line of the client, without what a click on it does.
            let line = clients(&state)[0].clone();
            line.split(" -> ").next().unwrap_or_default().to_owned()
        };
        // A connected client is on, also while its sign-in or a step of its
        // setup needs the person, or a step failed: its help says what.
        assert_eq!(line(AppStatus::Connected, None), "[codex On] Codex");
        assert_eq!(
            line(AppStatus::Connected, Some(setup("Needed", false))),
            "[codex On] Codex"
        );
        assert_eq!(
            line(AppStatus::Connected, Some(setup("Signed in", true))),
            "[codex On] Codex"
        );
        let mut failed = setup("Signed in", true);
        failed.steps[0] = Step::of("Tools", "Failed", Sign::Failed);
        assert_eq!(line(AppStatus::Connected, Some(failed)), "[codex On] Codex");
        for status in [
            AppStatus::NotConnected,
            AppStatus::Remembered,
            AppStatus::ConnectedElsewhere("staging".to_owned()),
            AppStatus::EarlierVersion,
        ] {
            assert_eq!(line(status, None), "[codex Off] Codex");
        }
        // Not on this computer: no line.
        assert_eq!(line(AppStatus::NotInstalled, None), NO_CLIENTS);
        for status in [
            AppStatus::Connecting,
            AppStatus::Cancelling,
            AppStatus::SigningIn,
            AppStatus::Disconnecting,
        ] {
            assert_eq!(line(status, None), "[codex Working] Codex");
        }

        // The steps of a setup, and of a run with what is under a step.
        let steps = signed(State {
            apps: vec![
                AppLine {
                    setup: Some(setup("Needed", false)),
                    ..app("claude-code", "Claude Code", AppStatus::Connected)
                },
                AppLine {
                    run: vec![Step {
                        note: Some("Open https://acme.example.com/a in the browser.".to_owned()),
                        ..Step::of("Approval in the browser", "Waiting for you", Sign::Working)
                    }],
                    ..app("codex", "Codex", AppStatus::Connecting)
                },
                app("cursor", "Cursor", AppStatus::EarlierVersion),
            ],
            ..state()
        });
        assert_eq!(
            clients(&steps),
            [
                // Each client is one line: its sign says its state.
                "[claude-code On] Claude Code -> Open { app: \"claude-code\" }",
                "[codex Working] Codex",
                "[cursor Off] Cursor",
            ]
        );

        // The local MCP servers: in the menu itself, a sign for each.
        let bridge = |bridge: Bridge| bridge_lines(&signed(State { bridge, ..state() }));
        let servers = |servers: &[(&str, &str)]| Bridge::Running {
            servers: Some(
                servers
                    .iter()
                    .map(|(name, state)| server(name, state))
                    .collect(),
            ),
        };
        let open = |name: &str| format!(" -> OpenMcpServer {{ name: \"{name}\", channel: None }}");
        assert_eq!(
            bridge(servers(&[
                ("files", "running"),
                ("git", "starting"),
                ("db", "failed"),
                ("mail", "no_command"),
                ("old", "stopped"),
            ])),
            [
                format!("[On] files{}", open("files")),
                format!("[Working] git{}", open("git")),
                format!("[Failed] db{}", open("db")),
                format!("[Needs] mail{}", open("mail")),
                format!("[Off] old{}", open("old")),
            ]
        );
        assert!(bridge(servers(&[])).is_empty());
        assert_eq!(
            bridge(Bridge::Stopped),
            ["[Off] Start local MCPs -> StartBridge"]
        );
        assert_eq!(
            bridge(Bridge::NotLinked),
            ["[Off] Set up local MCPs -> StartBridge"]
        );
        assert_eq!(bridge(Bridge::Busy), ["Local MCPs · Working"]);
        // No submenu hides them.
        assert!(
            !top(&signed(state()))
                .iter()
                .any(|line| line.contains("Local MCPs"))
        );
    }

    /// A local MCP server says its state in words, with why it failed,
    /// when the pointer rests on it, and a click opens its page in
    /// Archestra: the line itself has nothing else to say why it is red.
    #[test]
    fn a_local_mcp_server_says_why_it_failed_and_opens_its_page() {
        let state = State {
            signs: true,
            bridge: Bridge::Running {
                servers: Some(vec![
                    McpServer {
                        error: Some("cannot start the program: file not found".to_owned()),
                        channel: Some("0b6f".to_owned()),
                        ..server("Chrome", "failed")
                    },
                    server("files", "running"),
                    server("notes", "no_command"),
                    server("old", "stopped"),
                ]),
            },
            ..state()
        };
        assert_eq!(
            bridge_help(&state),
            [
                "Failed: cannot start the program: file not found\nLocal MCP server · Click to open it in Archestra",
                "Running\nLocal MCP server · Click to open it in Archestra",
                "No command: set it in Archestra\nLocal MCP server · Click to open it in Archestra",
                "Turned off in Archestra\nLocal MCP server · Click to open it in Archestra",
            ]
        );
        assert_eq!(
            bridge_lines(&state)[0],
            "[Failed] Chrome -> OpenMcpServer { name: \"Chrome\", channel: Some(\"0b6f\") }"
        );
        // `archestra status` says why too.
        let overview = overview(&state).bridge.expect("the MCP bridge");
        assert_eq!(
            overview.lines[0].state,
            "Failed: cannot start the program: file not found"
        );
    }

    /// The clients are the ones that the program connects to the current
    /// deployment. One that this computer does not have opens the page
    /// that installs it. One that the deployment does not offer, or sets up
    /// on its Connect page only, has no line, and neither has one that is
    /// not on this computer.
    #[test]
    fn a_client_that_the_program_cannot_connect_here_has_no_line() {
        let state = State {
            apps: vec![
                app("claude-code", "Claude Code", AppStatus::NotConnected),
                app("opencode", "OpenCode", AppStatus::NotInstalled),
                app("chatgpt", "ChatGPT", AppStatus::PageOnly),
                app("kilo", "Kilo Code", AppStatus::Disabled),
            ],
            ..state()
        };
        assert_eq!(
            clients(&state),
            ["[claude-code] Claude Code · Not connected -> Open { app: \"claude-code\" }",]
        );

        // No client that the program connects here: a line that says so.
        let none = State {
            apps: vec![
                app("chatgpt", "ChatGPT", AppStatus::PageOnly),
                app("kilo", "Kilo Code", AppStatus::Disabled),
            ],
            ..state
        };
        assert_eq!(clients(&none), [NO_CLIENTS]);
    }

    /// A setup whose sign-in has the word `sign_in`; `signed_in` says
    /// whether it is done, apart from its word.
    fn setup(sign_in: &str, signed_in: bool) -> Setup {
        Setup {
            steps: vec![
                Step::of("Tools", "Connected", Sign::On),
                Step::of("Plugins", "Needs a step", Sign::Needs),
                Step::of(
                    "Connection to the MCP gateway",
                    sign_in,
                    if signed_in { Sign::On } else { Sign::Needs },
                ),
            ],
            sign_in_needed: !signed_in,
            needs_person: true,
            ended: None,
        }
    }

    /// On a menu with no pictures, each local MCP server says its state
    /// after its name. The MCP bridge has a line of its own only when the
    /// person can do something with it, or while a run moves it.
    #[test]
    fn the_bridge_running_stopped_not_linked_and_busy() {
        let lines_of = |state: &State| bridge_lines(state);
        let bridge_lines = |bridge: Bridge| lines_of(&State { bridge, ..state() });
        let labels = |bridge: Bridge| -> Vec<String> {
            bridge_lines(bridge)
                .into_iter()
                .map(|line| line.split(" -> ").next().unwrap_or_default().to_owned())
                .collect()
        };
        assert_eq!(
            labels(Bridge::Running {
                servers: Some(vec![
                    server("files", "running"),
                    server("matlab", "failed"),
                    server("notes", "no_command"),
                    server("old", "stopped"),
                ]),
            }),
            [
                "files · Running",
                "matlab · Failed",
                "notes · No command",
                "old · Turned off",
            ]
        );
        // Not written yet, or none: no line.
        assert!(bridge_lines(Bridge::Running { servers: None }).is_empty());
        assert!(
            bridge_lines(Bridge::Running {
                servers: Some(Vec::new())
            })
            .is_empty()
        );
        assert_eq!(
            bridge_lines(Bridge::Stopped),
            ["Start local MCPs -> StartBridge"]
        );
        // Not linked: the set-up links it.
        assert_eq!(
            bridge_lines(Bridge::NotLinked),
            ["Set up local MCPs -> StartBridge"]
        );
        assert_eq!(bridge_lines(Bridge::Busy), ["Local MCPs · Working"]);
        // A deployment that is disconnected: its host says so.
        let disconnected = |bridge: Bridge| {
            let mut context = context("acme.example.com", true);
            context.connected = false;
            lines_of(&State {
                bridge,
                contexts: Contexts::Ready(vec![context]),
                ..state()
            })
        };
        assert!(disconnected(Bridge::Stopped).is_empty());
        assert!(disconnected(Bridge::NotLinked).is_empty());
        assert!(
            disconnected(Bridge::Running {
                servers: Some(vec![server("files", "running")])
            })
            .is_empty()
        );
    }

    /// A start of the MCP bridge has Cancel. "Set up" waits for the person
    /// in the browser, for minutes: its line says so, and Cancel is the way
    /// out for a person who closed that page.
    #[test]
    fn a_start_of_the_bridge_says_what_it_waits_for_and_has_cancel() {
        let bridge_lines = |bridge: Bridge| bridge_lines(&State { bridge, ..state() });
        assert_eq!(
            bridge_lines(Bridge::Starting { linked: false }),
            [
                "Local MCPs · Waiting for your approval in the browser",
                "Cancel -> Cancel { app: \"(bridge)\" }",
            ]
        );
        assert_eq!(
            bridge_lines(Bridge::Starting { linked: true }),
            [
                "Local MCPs · Starting",
                "Cancel -> Cancel { app: \"(bridge)\" }"
            ]
        );
        let starting = State {
            bridge: Bridge::Starting { linked: false },
            ..state()
        };
        assert_eq!(
            overview(&starting)
                .bridge
                .map(|line| (line.sign, line.state)),
            Some((
                Sign::Working,
                "Waiting for your approval in the browser".to_owned()
            ))
        );
    }

    #[test]
    fn an_archestra_that_does_not_answer() {
        let state = State {
            reach: Reach::Unreachable,
            ..state()
        };
        let lines = drawn(&menu(&state));
        assert_eq!(
            lines[0],
            "acme.example.com · Can't reach -> DisconnectContext { name: \"acme.example.com\" }"
        );
        assert_eq!(health(&state), Health::Failed);
        let tail = &lines[lines.len() - 3..];
        assert_eq!(
            tail,
            [
                "---",
                concat!("Version ", env!("CARGO_PKG_VERSION")),
                "Quit -> Quit",
            ]
        );
        assert_eq!(tooltip(&state), "Archestra\nCan't reach acme.example.com");

        // No check of this context ended yet: at the start, after a switch.
        let asking = State {
            reach: Reach::Unknown,
            ..state.clone()
        };
        assert_eq!(
            drawn(&menu(&asking))[0],
            "acme.example.com · Connecting -> DisconnectContext { name: \"acme.example.com\" }"
        );
        assert_eq!(
            tooltip(&asking),
            "Archestra\nConnecting to acme.example.com"
        );
        assert_eq!(health(&asking), Health::Connecting);
    }

    /// The program updates itself: no line of the menu checks for an
    /// update or installs one.
    #[test]
    fn the_menu_has_no_line_that_updates() {
        let update_lines = |state: &State| -> Vec<String> {
            drawn(&menu(state))
                .into_iter()
                .filter(|line| line.to_lowercase().contains("updat"))
                .collect()
        };
        assert_eq!(update_lines(&state()), Vec::<String>::new());
        let none = State {
            contexts: Contexts::Ready(vec![context("staging", false)]),
            ..state()
        };
        assert_eq!(update_lines(&none), Vec::<String>::new());
    }

    #[test]
    fn contexts_that_cannot_be_read_leave_quit() {
        let state = State {
            contexts: Contexts::Unreadable("A newer archestra wrote the contexts.".to_owned()),
            ..state()
        };
        assert_eq!(
            drawn(&menu(&state)),
            [
                "A newer archestra wrote the contexts.",
                "---",
                concat!("Version ", env!("CARGO_PKG_VERSION")),
                "Quit -> Quit",
            ]
        );
        assert_eq!(
            tooltip(&state),
            "Archestra\nA newer archestra wrote the contexts."
        );
        assert_eq!(health(&state), Health::Failed);
    }
}
